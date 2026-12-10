import { DeviceType } from 'eufy-security-client';

import { clipFileName } from './clip';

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
 * The recording a push message names.
 *
 * @param push Push message of the library
 * @param push.file_path Path of the recording on the station, if any
 * @returns e.g. "/zx/hdd_data1/Camera06/202612/20261210082348/20261210082348.zxvideo", undefined if none
 */
export const recordingPathOf = (push: { file_path?: unknown }): string | undefined =>
    typeof push.file_path === 'string' && push.file_path.endsWith('.zxvideo') ? push.file_path : undefined;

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
 * @param input.h265 Whether the video is H.265
 * @param input.fps Frame rate from the download's metadata; 15 if not a positive number
 * @param input.output Output file
 * @returns Arguments for spawn()
 */
export const buildMuxArgs = (input: {
    video: string;
    audio?: string;
    h265: boolean;
    fps?: number;
    output: string;
}): string[] => {
    const fps = typeof input.fps === 'number' && Number.isFinite(input.fps) && input.fps > 0 ? input.fps : 15;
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
        ...(input.audio ? ['-f', 'aac', '-i', input.audio] : []),
        '-c',
        'copy',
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
