import { createWriteStream, type WriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { DeviceType, VideoCodec } from 'eufy-security-client';

import {
    CLIP_FOLDER_MODE,
    clipFileName,
    defaultSpawn,
    isSafeSerial,
    pruneClips,
    runFfmpeg,
    type ClipProcess,
} from './clip';
import { ELD_INPUT_ARGS, createEldMuxer, isEldAudio } from './eldAudio';

/**
 * HomeBase 3 recordings: after a detection push, the station's own recording of the event is
 * downloaded over P2P and published like an event clip (clip_path). It is complete from the start
 * of the event; a livestream clip misses the first seconds. Only the HomeBase 3 stores unencrypted,
 * so only its cameras get this; shim 12 in eufyApiCompat.ts makes the library send the request.
 *
 * Deliberately free of adapter imports, so it stays testable without a running js-controller.
 */

/** Wait between push and download, in ms. */
export const RECORDING_WAIT = { min: 30_000, max: 180_000, fallback: 90_000, margin: 15_000 } as const;

/**
 * How long to wait after the push until the recording is finished on the HomeBase. Recordings that
 * end early because motion stopped are covered, the clip length is an upper bound.
 *
 * @param clipLength The camera's recordingClipLength property in seconds, any type
 * @returns Wait in ms
 */
export const recordingWaitMs = (clipLength: unknown): number => {
    if (typeof clipLength !== 'number' || !Number.isFinite(clipLength) || clipLength <= 0) {
        return RECORDING_WAIT.fallback;
    }
    return Math.min(RECORDING_WAIT.max, Math.max(RECORDING_WAIT.min, clipLength * 1000 + RECORDING_WAIT.margin));
};

/**
 * The recording a push message names. The path is sent to the station as it is, so only a plain
 * absolute path is accepted: letters, digits, `_`, `-`, `.` and `/`, no `..` segment, at most 256
 * characters.
 *
 * @param push Push message of the library
 * @param push.file_path Path of the recording on the station, if any
 * @returns e.g. "/zx/hdd_data1/Camera06/202612/20261210082348/20261210082348.zxvideo", undefined if none
 */
export const recordingPathOf = (push: { file_path?: unknown }): string | undefined => {
    const filePath = push.file_path;
    return typeof filePath === 'string' &&
        filePath.length <= 256 &&
        /^\/[\w./-]+\.zxvideo$/.test(filePath) &&
        !filePath.split('/').includes('..')
        ? filePath
        : undefined;
};

/**
 * File name of a downloaded recording, in the scheme of the event clips so their pruning covers it.
 *
 * @param serial Serial number of the camera
 * @param filePath Path of the recording on the station
 * @param now Fallback time when the path holds no valid 14-digit stamp
 * @returns e.g. "T8113P0000000000_20261210-082348.mp4"
 */
export const recordingFileName = (serial: string, filePath: string, now: Date): string => {
    const stamp = /(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.zxvideo$/.exec(filePath);
    if (stamp) {
        const [year, month, day, hour, minute, second] = stamp.slice(1).map(Number);
        const date = new Date(year, month - 1, day, hour, minute, second);
        // new Date() rolls invalid parts over (month 13 becomes January); such a stamp is not used.
        if (
            date.getFullYear() === year &&
            date.getMonth() === month - 1 &&
            date.getDate() === day &&
            date.getHours() === hour &&
            date.getMinutes() === minute &&
            date.getSeconds() === second
        ) {
            return clipFileName(serial, date);
        }
    }
    return clipFileName(serial, now);
};

/**
 * Where the clip of a detection of a listed camera comes from.
 *
 * @param stationType Device type of the camera's station, -1 if unknown
 * @param hasLivestream Whether the camera has a livestream
 * @returns 'recording' on a HomeBase 3, 'livestream' elsewhere, undefined if neither is possible
 */
export const detectionClipSource = (
    stationType: number,
    hasLivestream: boolean,
): 'recording' | 'livestream' | undefined =>
    stationType === DeviceType.HB3 ? 'recording' : hasLivestream ? 'livestream' : undefined;

/**
 * ffmpeg arguments that mux the raw streams of a download into an MP4. The HomeBase sends Annex B
 * video and ADTS AAC audio, so both are copied.
 *
 * @param input Raw files, codec, frame rate and output file
 * @param input.video Raw video file
 * @param input.audio Raw audio file, undefined if the recording has no audio
 * @param input.eld Whether the audio file is AAC-ELD wrapped by createEldMuxer(), which is converted
 * @param input.h265 Whether the video is H.265
 * @param input.fps Frame rate from the download's metadata; 15 if not a number from 1 to 60
 * @param input.output Output file
 * @returns Arguments for spawn()
 */
export const buildMuxArgs = (input: {
    video: string;
    audio?: string;
    eld?: boolean;
    h265: boolean;
    fps?: number;
    output: string;
}): string[] => {
    const fps = typeof input.fps === 'number' && input.fps >= 1 && input.fps <= 60 ? input.fps : 15;
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        input.h265 ? 'hevc' : 'h264',
        '-r',
        String(fps),
        '-i',
        input.video,
        ...(input.audio ? [...(input.eld ? ELD_INPUT_ARGS : ['-f', 'aac']), '-i', input.audio] : []),
        '-c',
        'copy',
        ...(input.audio && input.eld ? ['-c:a', 'aac', '-b:a', '48k'] : []),
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        '-y',
        input.output,
    ];
};

/**
 * Duration of an MP4 from its mvhd box, for the log line that shows whether a download was cut short.
 *
 * Known limit: `indexOf('mvhd')` relies on +faststart putting the header first; without it, bytes
 * in the media data could match.
 *
 * @param data MP4 file content (with +faststart the header is at the start)
 * @returns Seconds, undefined if no usable header is found
 */
export const mp4Duration = (data: Buffer): number | undefined => {
    const at = data.indexOf('mvhd');
    if (at < 0) {
        return undefined;
    }
    const version = data[at + 4];
    const end = version === 1 ? at + 36 : at + 24;
    if (end > data.length) {
        return undefined;
    }
    const timescale = data.readUInt32BE(version === 1 ? at + 24 : at + 16);
    const duration = version === 1 ? Number(data.readBigUInt64BE(at + 28)) : data.readUInt32BE(at + 20);
    return timescale > 0 ? duration / timescale : undefined;
};

/**
 * Duration of the MP4 file, read from its first 64 KB.
 *
 * @param file Path of the MP4 file
 * @returns Seconds, undefined if the file cannot be read or has no usable header
 */
export const readMp4Duration = async (file: string): Promise<number | undefined> => {
    const handle = await fs.open(file, 'r').catch(() => undefined);
    if (!handle) {
        return undefined;
    }
    try {
        const buffer = Buffer.alloc(65_536);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return mp4Duration(buffer.subarray(0, bytesRead));
    } catch {
        return undefined;
    } finally {
        await handle.close().catch(() => undefined);
    }
};

/** The P2P command that asks a HomeBase 3 for a recording. */
export const DOWNLOAD_COMMAND = 1024;
/** Return code of the HomeBase when it has no such recording (yet). */
export const MISSING_CODE = -111;
/** Pause before the one retry after MISSING_CODE, in ms. */
export const RETRY_MS = 30_000;
/** Longest wait for a disconnected station to connect, in ms. */
export const CONNECT_MS = 20_000;
/** Interval of the connection check, in ms. */
export const CONNECT_POLL_MS = 250;
/** Longest wait for the first answer to the download request, in ms. */
export const FIRST_ANSWER_MS = 30_000;
/** Longest wait for the end of the download, in ms. */
export const TRANSFER_MS = 180_000;
/** Time after the end of the download for the last chunks to arrive, in ms. */
export const FINISH_DRAIN_MS = 500;
/** Longest run of ffmpeg, in ms. */
export const MUX_LIMIT_MS = 60_000;
/**
 * Largest recording written to disk, in bytes; a HomeBase that sends more until TRANSFER_MS is cut
 * off. The test recordings took 2-4 MB for 7-14 s, at most about 0.6 MB/s. The longest recording the
 * downloader waits for is 165 s (RECORDING_WAIT.max less the margin), about 95 MB at that rate; the
 * cap leaves a third more for cameras with a higher bit rate.
 */
export const MAX_RECORDING_BYTES = 128 * 1024 * 1024;
/** Number of recordings remembered to skip duplicate pushes. */
export const SEEN_LIMIT = 100;

/** The camera, as far as a download needs it. */
export interface RecordingDevice {
    getSerial(): string;
    getStationSerial(): string;
}
/** The station, as far as a download needs it. */
export interface RecordingStation {
    getSerial(): string;
    isConnected(): boolean;
    connect(): Promise<void>;
    startDownload(device: RecordingDevice, path: string): Promise<void>;
    cancelDownload(device: RecordingDevice): void;
}
/** Metadata the station sends before the streams. */
export interface RecordingMetadata {
    videoCodec: number;
    audioCodec?: number;
    videoFPS: number;
}
/** Listener of the library's events. */
export type RecordingListener = (...args: never[]) => void;
/** The library's event source, as far as a download needs it. */
export interface RecordingEvents {
    on(event: string, listener: RecordingListener): unknown;
    off(event: string, listener: RecordingListener): unknown;
}
/** Everything the downloader needs from outside, replaced in tests. */
export interface RecordingHooks {
    getDevice(serial: string): Promise<RecordingDevice>;
    getStation(serial: string): Promise<RecordingStation>;
    /** recordingClipLength of the camera, undefined if it has none. */
    clipLength(serial: string): Promise<unknown>;
    events: RecordingEvents;
    publish(serial: string, file: string): Promise<void>;
    spawn?: (command: string, args: string[]) => ClipProcess;
    setTimeout?: (callback: () => void, ms: number) => unknown;
    clearTimeout?: (timer: unknown) => void;
    now?: () => Date;
    log: { debug: (m: string) => void; info: (m: string) => void; warn: (m: string) => void };
}
/** Settings of the downloader. */
export interface RecordingOptions {
    dir: string;
    ffmpeg: string;
    keep: number;
    /** Size limit of a download in bytes, MAX_RECORDING_BYTES if not given; replaced in tests. */
    maxBytes?: number;
}

/** The raw files a download is written to. */
interface RawFiles {
    video: string;
    audio: string;
}

interface Transfer {
    code: number;
    meta?: RecordingMetadata;
    /** Bytes written to the raw files. */
    video: number;
    audio: number;
}

/**
 * Ends or destroys a file stream and waits until its file is closed: Windows refuses to delete an
 * open file.
 *
 * @param out The file stream
 * @param destroy Whether to drop what is not written yet
 */
const closeFile = (out: WriteStream, destroy: boolean): Promise<void> =>
    new Promise(resolve => {
        if (out.closed) {
            resolve();
            return;
        }
        out.once('close', () => resolve());
        if (destroy || out.destroyed) {
            out.destroy();
        } else {
            out.end();
        }
    });

/**
 * Downloads HomeBase 3 recordings after detection pushes and publishes them like event clips. A
 * failed download logs one line and leaves neither a partial file nor a changed clip_path.
 */
export class RecordingDownloader {
    private readonly timers = new Set<unknown>();
    private readonly cancels = new Set<() => void>();
    private readonly processes = new Set<ClipProcess>();
    private readonly seen = new Set<string>();
    private readonly queues = new Map<string, Promise<void>>();
    private closed = false;

    public constructor(
        private readonly hooks: RecordingHooks,
        private readonly options: RecordingOptions,
    ) {}

    /**
     * Fetches the recording a push named once it should be finished. Each path is fetched once, however
     * many pushes name it.
     *
     * @param serial Serial number of the camera
     * @param filePath Path of the recording on the HomeBase
     */
    public schedule(serial: string, filePath: string): void {
        if (this.closed) {
            return;
        }
        if (!isSafeSerial(serial)) {
            this.hooks.log.warn(`No recording of device "${String(serial)}": not a valid serial number`);
            return;
        }
        // Each event arrives as two pushes (legacy and v6) naming the same recording.
        if (this.seen.has(filePath)) {
            this.hooks.log.debug(`Recording ${filePath} of device ${serial} is already scheduled`);
            return;
        }
        this.seen.add(filePath);
        if (this.seen.size > SEEN_LIMIT) {
            this.seen.delete(this.seen.values().next().value as string);
        }
        void this.hooks
            .clipLength(serial)
            .catch(() => undefined)
            .then(clipLength => {
                const delayMs = recordingWaitMs(clipLength);
                this.hooks.log.debug(`Recording ${filePath} of device ${serial} is fetched in ${delayMs / 1000} s`);
                this.later(delayMs, () => this.enqueue(serial, filePath, delayMs, true));
            });
    }

    /**
     * Queues a download behind the other downloads of the camera's station: a station sends one
     * recording at a time.
     *
     * @param serial Serial number of the camera
     * @param filePath Path of the recording on the HomeBase
     * @param waited ms since the push
     * @param retryMissing Whether a -111 answer gets one more attempt
     */
    private enqueue(serial: string, filePath: string, waited: number, retryMissing: boolean): void {
        void (async () => {
            let station: string;
            try {
                station = (await this.hooks.getDevice(serial)).getStationSerial();
            } catch (error) {
                this.hooks.log.warn(`Recording ${filePath} of device ${serial} failed: ${(error as Error).message}`);
                return;
            }
            const job = (this.queues.get(station) ?? Promise.resolve()).then(async () => {
                if (this.closed) {
                    return;
                }
                const code = await this.fetch(serial, filePath, waited);
                if (code !== MISSING_CODE) {
                    return;
                }
                if (retryMissing) {
                    this.hooks.log.debug(
                        `Recording ${filePath} of device ${serial} is not on the HomeBase yet, asking again in ${RETRY_MS / 1000} s`,
                    );
                    this.later(RETRY_MS, () => this.enqueue(serial, filePath, waited + RETRY_MS, false));
                } else {
                    this.hooks.log.info(
                        `Recording ${filePath} of device ${serial} is not on the HomeBase (answer ${MISSING_CODE}), no clip`,
                    );
                }
            });
            this.queues.set(station, job);
            void job.then(() => {
                if (this.queues.get(station) === job) {
                    this.queues.delete(station);
                }
            });
        })();
    }

    /** Ends every waiting and running download without waiting for it; called on unload. */
    public close(): void {
        this.closed = true;
        for (const timer of [...this.timers]) {
            this.clear(timer);
        }
        for (const cancel of [...this.cancels]) {
            cancel();
        }
        for (const child of this.processes) {
            child.kill('SIGTERM');
        }
    }

    private later(ms: number, callback: () => void): unknown {
        // A promise that settles after close() must not start new work. Known limit: a pending
        // delay() then never resolves; the adapter is stopping, so nothing waits for it.
        if (this.closed) {
            return undefined;
        }
        const timer = (this.hooks.setTimeout ?? setTimeout)(() => {
            this.timers.delete(timer);
            callback();
        }, ms);
        this.timers.add(timer);
        return timer;
    }

    private clear(timer: unknown): void {
        if (timer === undefined) {
            return;
        }
        this.timers.delete(timer);
        (this.hooks.clearTimeout ?? (t => clearTimeout(t as NodeJS.Timeout)))(timer);
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => this.later(ms, resolve));
    }

    /**
     * One download attempt; never rejects.
     *
     * @param serial Serial number of the camera
     * @param filePath Path of the recording on the HomeBase
     * @param waited ms since the push, for the log
     * @returns The answer code of the HomeBase, undefined if the attempt failed before or after it
     */
    private async fetch(serial: string, filePath: string, waited: number): Promise<number | undefined> {
        const { hooks } = this;
        const folder = path.join(this.options.dir, serial);
        const file = path.join(folder, recordingFileName(serial, filePath, (hooks.now ?? (() => new Date()))()));
        const raw: RawFiles = { video: `${file}.video`, audio: `${file}.audio` };
        const part = `${file}.part`;
        try {
            const device = await hooks.getDevice(serial);
            const station = await hooks.getStation(device.getStationSerial());
            await this.connect(station);
            if (this.closed) {
                throw new Error('the adapter is stopping');
            }
            await fs.mkdir(folder, { recursive: true, mode: CLIP_FOLDER_MODE });
            const transfer = await this.transfer(station, device, filePath, raw);
            if (transfer.code !== 0) {
                if (transfer.code === MISSING_CODE) {
                    return transfer.code;
                }
                throw new Error(`the HomeBase answered ${transfer.code}`);
            }
            if (transfer.video === 0) {
                throw new Error('the HomeBase sent no video');
            }
            await this.save(raw, part, file, transfer);
            const seconds = await readMp4Duration(file);
            const saved = `Recording of device ${serial} saved to ${file} (${
                seconds === undefined ? 'length unknown' : `${Math.round(seconds)} s long`
            }, fetched ${Math.round(waited / 1000)} s after the event)`;
            // The file is saved at this point: a failed publish is no failed recording, and the
            // pruning below still has to run.
            try {
                await hooks.publish(serial, file);
                hooks.log.info(saved);
            } catch (error) {
                hooks.log.warn(`${saved}, but clip_path was not written: ${(error as Error).message}`);
            }
            await pruneClips(
                folder,
                serial,
                this.options.keep,
                message => hooks.log.debug(message),
                path.basename(file),
            );
            return 0;
        } catch (error) {
            const message = `Recording ${filePath} of device ${serial} failed: ${(error as Error).message}`;
            if (this.closed) {
                hooks.log.debug(message);
            } else {
                hooks.log.warn(message);
            }
            return undefined;
        } finally {
            // A failed delete (a virus scanner holding the file on Windows) must not turn a saved
            // recording into a failed one; pruneClips removes the leftover once it is 10 min old.
            for (const leftover of [raw.video, raw.audio, part]) {
                await fs.rm(leftover, { force: true }).catch((error: Error) => {
                    hooks.log.debug(`Cannot delete ${leftover}: ${error.message}`);
                });
            }
        }
    }

    private async connect(station: RecordingStation): Promise<void> {
        if (station.isConnected()) {
            return;
        }
        await station.connect();
        for (let waited = 0; waited < CONNECT_MS; waited += CONNECT_POLL_MS) {
            if (station.isConnected()) {
                return;
            }
            await this.delay(CONNECT_POLL_MS);
        }
        if (!station.isConnected()) {
            throw new Error(`station ${station.getSerial()} not connected within ${CONNECT_MS / 1000} s`);
        }
    }

    private transfer(
        station: RecordingStation,
        device: RecordingDevice,
        filePath: string,
        raw: RawFiles,
    ): Promise<Transfer> {
        const { events } = this.hooks;
        const maxBytes = this.options.maxBytes ?? MAX_RECORDING_BYTES;
        return new Promise((resolve, reject) => {
            const files: WriteStream[] = [];
            const written = { video: 0, audio: 0 };
            let meta: RecordingMetadata | undefined;
            let timer: unknown;
            let done = false;
            let transferring = false;
            let started = false;
            let bytes = 0;
            let writeError: Error | undefined;
            const cancelDownload = (): void => {
                try {
                    station.cancelDownload(device);
                } catch (error) {
                    // Known limit: for camera types the library does not know, cancelDownload throws and the
                    // HomeBase keeps sending until the library's own data timeout.
                    this.hooks.log.debug(
                        `Cannot cancel the download of device ${device.getSerial()}: ${(error as Error).message}`,
                    );
                }
            };
            const end = (error: Error | undefined, code = 0): void => {
                if (done) {
                    return;
                }
                done = true;
                this.clear(timer);
                // The handlers call end() themselves; they only run after all are defined.
                /* eslint-disable @typescript-eslint/no-use-before-define */
                events.off('station command result', onCommand);
                events.off('station download start', onStart);
                events.off('station download finish', onFinish);
                this.cancels.delete(cancel);
                /* eslint-enable @typescript-eslint/no-use-before-define */
                // The files are closed before the caller muxes or deletes them.
                void Promise.all(files.map(out => closeFile(out, error !== undefined))).then(() => {
                    const failure = error ?? writeError;
                    if (failure) {
                        reject(failure);
                    } else {
                        resolve({ code, meta, ...written });
                    }
                });
            };
            const cancel = (): void => {
                cancelDownload();
                end(new Error('the adapter is stopping'));
            };
            const arm = (ms: number, what: string): void => {
                this.clear(timer);
                timer = this.later(ms, () => {
                    cancelDownload();
                    end(new Error(`${what} within ${ms / 1000} s`));
                });
            };
            // Once the HomeBase accepted the request or started sending, the whole download gets one
            // TRANSFER_MS; the second of the two signals must not restart it.
            const armTransfer = (): void => {
                if (!transferring) {
                    transferring = true;
                    arm(TRANSFER_MS, 'no end of the download');
                }
            };
            // Each stream goes straight to its raw file, opened with the first chunk, so a download never
            // sits in memory. The library's streams are never paused: it pushes into them regardless and
            // destroys them right after the download ends, so a paused stream would lose the end of the
            // recording. The file stream buffers instead while the disk is slower than the HomeBase, which
            // MAX_RECORDING_BYTES bounds.
            const store = (source: Readable, kind: keyof RawFiles, wrap = (chunk: Buffer): Buffer => chunk): void => {
                let out: WriteStream | undefined;
                source.on('data', (chunk: Buffer) => {
                    if (done) {
                        return;
                    }
                    bytes += chunk.length;
                    if (bytes > maxBytes) {
                        cancelDownload();
                        end(new Error(`the recording is larger than ${maxBytes / 1024 / 1024} MB`));
                        return;
                    }
                    if (!out) {
                        out = createWriteStream(raw[kind]);
                        out.on('error', (error: Error) => {
                            writeError ??= error;
                            if (!done) {
                                cancelDownload();
                                end(error);
                            }
                        });
                        files.push(out);
                    }
                    written[kind] += chunk.length;
                    out.write(wrap(chunk));
                });
            };
            const onCommand = (
                s: { getSerial(): string },
                result: { command_type: number; return_code: number },
            ): void => {
                if (s.getSerial() !== station.getSerial() || result.command_type !== DOWNLOAD_COMMAND) {
                    return;
                }
                if (result.return_code !== 0) {
                    end(undefined, result.return_code);
                } else {
                    armTransfer();
                }
            };
            const onStart = (
                _s: unknown,
                d: RecordingDevice,
                metadata: RecordingMetadata,
                videoStream: Readable,
                audioStream: Readable,
            ): void => {
                // A second start for the same camera would write into the same files.
                if (d.getSerial() !== device.getSerial() || started) {
                    return;
                }
                started = true;
                meta = metadata;
                armTransfer();
                store(videoStream, 'video');
                // Only the chunks tell where a unit of AAC-ELD ends, so it is wrapped before it is stored.
                store(audioStream, 'audio', isEldAudio(metadata.audioCodec) ? createEldMuxer() : undefined);
            };
            const onFinish = (_s: unknown, d: RecordingDevice): void => {
                if (d.getSerial() !== device.getSerial()) {
                    return;
                }
                // The streams may still hold the last chunks.
                this.clear(timer);
                timer = this.later(FINISH_DRAIN_MS, () => end(undefined, 0));
            };
            events.on('station command result', onCommand);
            events.on('station download start', onStart);
            events.on('station download finish', onFinish);
            this.cancels.add(cancel);
            arm(FIRST_ANSWER_MS, 'no answer from the HomeBase');
            station.startDownload(device, filePath).catch((error: Error) => end(error));
        });
    }

    private async save(raw: RawFiles, part: string, file: string, transfer: Transfer): Promise<void> {
        if (this.closed) {
            throw new Error('the adapter is stopping');
        }
        const eld = isEldAudio(transfer.meta?.audioCodec);
        const args = (audio?: string): string[] =>
            buildMuxArgs({
                video: raw.video,
                audio,
                eld,
                h265: transfer.meta?.videoCodec === VideoCodec.H265,
                fps: transfer.meta?.videoFPS,
                output: part,
            });
        if (transfer.audio > 0 && eld) {
            try {
                await this.mux(args(raw.audio));
            } catch (error) {
                if (this.closed) {
                    throw error;
                }
                // The picture must not be lost with sound ffmpeg cannot convert.
                this.hooks.log.warn(
                    `The sound of a recording cannot be converted, it is saved without: ${String(error)}`,
                );
                await this.mux(args());
            }
        } else {
            await this.mux(args(transfer.audio > 0 ? raw.audio : undefined));
        }
        if ((await fs.stat(part)).size === 0) {
            throw new Error('ffmpeg wrote an empty file');
        }
        await fs.rename(part, file);
    }

    private mux(args: string[]): Promise<void> {
        return runFfmpeg({
            spawn: this.hooks.spawn ?? defaultSpawn,
            ffmpeg: this.options.ffmpeg,
            args,
            limitMs: MUX_LIMIT_MS,
            setTimer: (callback, ms) => this.later(ms, callback),
            clearTimer: timer => this.clear(timer),
            isClosed: () => this.closed,
            processes: this.processes,
        });
    }
}
