import { spawn as nodeSpawn } from 'node:child_process';
import { PassThrough, type Readable } from 'node:stream';
import { AudioCodec } from 'eufy-security-client';

/**
 * AAC-ELD audio of a camera.
 *
 * The Video Doorbell S4 (#217) sends its sound as AAC-ELD: 16 kHz, mono, 30 ms per unit, one unit per
 * P2P message. The units have no header, and nothing in the bytes tells where one ends, so go2rtc
 * and ffmpeg cannot read them. The library hands out every unit as one chunk, which is the only
 * place the boundary is known. The muxer below puts each chunk into a Matroska cluster, and the
 * bundled ffmpeg turns that into ordinary AAC. ffmpeg's own decoder does not support the
 * format; the decoder libfdk_aac does.
 */

/** AudioSpecificConfig: AAC-ELD, 16 kHz, mono, 480 samples per unit, no SBR. */
const ELD_CONFIG = Buffer.from('f8f03000', 'hex');
const SAMPLE_RATE = 16000;
/** Duration of one unit: 480 samples. */
const UNIT_MS = 30;
/** How much may wait for ffmpeg before audio is dropped, about a minute of sound. */
const MAX_BUFFERED = 256 * 1024;

/** Options ffmpeg needs in front of `-i` to read the output of createEldMuxer(). */
export const ELD_INPUT_ARGS: readonly string[] = ['-f', 'matroska', '-c:a', 'libfdk_aac'];

/**
 * Whether the audio needs this module.
 *
 * @param audioCodec Audio codec from the metadata of a livestream or download
 */
export const isEldAudio = (audioCodec: number | undefined): boolean => audioCodec === (AudioCodec.AAC_ELD as number);

/** A Matroska element with an eight byte size. */
const element = (id: string, ...content: Buffer[]): Buffer => {
    const data = Buffer.concat(content);
    const size = Buffer.alloc(8);
    size.writeUInt32BE(0x01000000, 0);
    size.writeUInt32BE(data.length, 4);
    return Buffer.concat([Buffer.from(id, 'hex'), size, data]);
};
const uint = (value: number): Buffer => {
    const data = Buffer.alloc(4);
    data.writeUInt32BE(value);
    return data;
};
const float = (value: number): Buffer => {
    const data = Buffer.alloc(8);
    data.writeDoubleBE(value);
    return data;
};

/** File header, the start of a segment of unknown size, and one AAC track. */
const matroskaHeader = (): Buffer =>
    Buffer.concat([
        element(
            '1a45dfa3', // EBML
            element('4282', Buffer.from('matroska')), // DocType
            element('4287', uint(4)), // DocTypeVersion
            element('4285', uint(2)), // DocTypeReadVersion
        ),
        Buffer.from('1853806701ffffffffffffff', 'hex'), // Segment, live
        element('1549a966', element('2ad7b1', uint(1_000_000))), // Info: timestamps in ms
        element(
            '1654ae6b', // Tracks
            element(
                'ae', // TrackEntry
                element('d7', uint(1)), // TrackNumber
                element('73c5', uint(1)), // TrackUID
                element('83', uint(2)), // TrackType: audio
                element('86', Buffer.from('A_AAC')), // CodecID
                element('63a2', ELD_CONFIG), // CodecPrivate
                element('e1', element('b5', float(SAMPLE_RATE)), element('9f', uint(1))), // Audio
            ),
        ),
    ]);

/**
 * Wraps AAC-ELD units into Matroska.
 *
 * @returns Function that takes one unit and returns the bytes to write for it; the first call puts
 *     the header in front
 */
export const createEldMuxer = (): ((unit: Buffer) => Buffer) => {
    let units = 0;
    return unit => {
        const cluster = element(
            '1f43b675', // Cluster
            element('e7', uint(units * UNIT_MS)), // Timestamp
            element('a3', Buffer.from('81000080', 'hex'), unit), // SimpleBlock: track 1, keyframe
        );
        return units++ === 0 ? Buffer.concat([matroskaHeader(), cluster]) : cluster;
    };
};

/** The part of a child process the decoder uses. */
export interface EldProcess {
    readonly stdin: NodeJS.WritableStream & { readonly writableLength: number };
    readonly stdout: NodeJS.ReadableStream;
    readonly stderr: NodeJS.ReadableStream;
    on(event: 'close', listener: (code: number | null) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    kill(signal?: NodeJS.Signals): boolean;
}

/**
 * Converts the AAC-ELD audio of a livestream to AAC with ADTS headers.
 *
 * The livestream does not depend on it: when ffmpeg is missing, has no libfdk_aac or ends early, the
 * returned stream stays silent like the one of a mute camera and still ends with the camera.
 *
 * @param source Audio stream from the library, one unit per chunk
 * @param ffmpeg The ffmpeg command
 * @param warn Called once when the livestream stays without sound
 * @param spawn Starts the process, replaced in tests
 * @returns AAC with ADTS headers
 */
export const decodeEldAudio = (
    source: Readable,
    ffmpeg: string,
    warn: (message: string) => void,
    spawn: (command: string, args: string[]) => EldProcess = (command, args) =>
        nodeSpawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] }),
): Readable => {
    const output = new PassThrough();
    const mux = createEldMuxer();
    const child = spawn(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        // The header names everything there is to know; probing would only delay the sound.
        '-probesize',
        '32',
        '-analyzeduration',
        '0',
        ...ELD_INPUT_ARGS,
        '-i',
        'pipe:0',
        '-c:a',
        'aac',
        '-b:a',
        '48k',
        '-flush_packets',
        '1',
        '-f',
        'adts',
        'pipe:1',
    ]);
    let sourceEnded = false;
    let running = true;
    let stderr = '';

    const stopped = (reason: string): void => {
        if (!running) {
            return;
        }
        running = false;
        if (sourceEnded) {
            output.end();
        } else {
            warn(`The sound of the camera cannot be converted, the livestream stays without it: ${reason}`);
        }
    };
    const finish = (): void => {
        if (sourceEnded) {
            return;
        }
        sourceEnded = true;
        if (running) {
            // ffmpeg writes what it still holds, then ends; its close event ends the output.
            child.stdin.end();
        } else {
            output.end();
        }
    };

    // Writing to a process that is gone fails here; its close event says why.
    child.stdin.on('error', () => {});
    child.stderr.on('data', (data: Buffer) => {
        stderr = (stderr + data.toString()).slice(-300);
    });
    child.stdout.on('data', (data: Buffer) => {
        if (!output.destroyed) {
            output.write(data);
        }
    });
    child.on('error', error => stopped(error.message));
    child.on('close', code => stopped(`ffmpeg ended with code ${String(code)} ${stderr.trim()}`.trim()));

    source.on('data', (unit: Buffer) => {
        // The camera does not wait, so a stalled ffmpeg must not collect audio without limit.
        if (running && !sourceEnded && child.stdin.writableLength < MAX_BUFFERED) {
            child.stdin.write(mux(unit));
        }
    });
    source.on('end', finish);
    source.on('close', finish);
    source.on('error', finish);
    output.on('close', () => {
        if (running) {
            running = false;
            child.kill('SIGKILL');
        }
    });
    return output;
};
