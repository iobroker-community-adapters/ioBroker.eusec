/**
 * Event clips: a few seconds of a camera's livestream, recorded by ffmpeg from go2rtc after a
 * detection or on request, so a script can send them on (e.g. with the telegram adapter).
 *
 * Deliberately free of adapter imports, so it stays testable without a running js-controller.
 */

/** Length of a clip in seconds. */
export const CLIP_DURATION = { min: 5, max: 60, default: 15 } as const;
/** Clips kept per device. */
export const CLIP_KEEP = { min: 1, max: 100, default: 10 } as const;

export interface ClipConfig {
    /** Devices that record a clip on every detection. */
    devices: string[];
    duration: number;
    keep: number;
}

type Limits = { readonly min: number; readonly max: number; readonly default: number };

const clampInteger = (value: unknown, limits: Limits): number => {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isFinite(number)) {
        return limits.default;
    }
    return Math.min(limits.max, Math.max(limits.min, Math.round(number)));
};

/**
 * Validates the clip settings of the instance; admin validates as well, but the runtime decides.
 *
 * @param input Device list (already parsed) and the raw duration and keep settings
 * @param input.devices Devices that record a clip
 * @param input.duration Raw clip length, any type
 * @param input.keep Raw number of clips to keep, any type
 * @returns Settings within their limits, defaults for missing or unusable values
 */
export const normalizeClipConfig = (input: { devices: string[]; duration: unknown; keep: unknown }): ClipConfig => ({
    devices: input.devices,
    duration: clampInteger(input.duration, CLIP_DURATION),
    keep: clampInteger(input.keep, CLIP_KEEP),
});

/**
 * Whether a device property change is a detection that starts a clip.
 *
 * @param name Property name as eufy-security-client reports it
 * @param value New value of the property
 * @returns True for any "...Detected" property and "ringing" turning true
 */
export const isClipTrigger = (name: string, value: unknown): boolean =>
    value === true && (name.endsWith('Detected') || name === 'ringing');

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * File name of a clip, sortable by time.
 *
 * @param serial Serial number of the device
 * @param date Start of the clip, formatted in the host's local time
 * @returns e.g. "T84A1P1025022A63_20261209-072018.mp4"
 */
export const clipFileName = (serial: string, date: Date): string =>
    `${serial}_${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(
        date.getMinutes(),
    )}${pad(date.getSeconds())}.mp4`;

/**
 * ffmpeg arguments that record a clip from go2rtc's RTSP server. Video is copied; audio is
 * converted to AAC so that a camera sending PCMA still gives a playable MP4.
 *
 * @param input RTSP port and credentials of go2rtc, stream name, length and output file
 * @param input.rtspPort RTSP port of go2rtc
 * @param input.stream Stream name in go2rtc
 * @param input.username Optional RTSP user, used only together with the password
 * @param input.password Optional RTSP password
 * @param input.duration Clip length in seconds
 * @param input.output Output file path
 * @returns Arguments for spawn()
 */
export const buildClipArgs = (input: {
    rtspPort: number;
    stream: string;
    username?: string;
    password?: string;
    duration: number;
    output: string;
}): string[] => {
    const auth =
        input.username && input.password
            ? `${encodeURIComponent(input.username)}:${encodeURIComponent(input.password)}@`
            : '';
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-rtsp_transport',
        'tcp',
        '-i',
        `rtsp://${auth}127.0.0.1:${input.rtspPort}/${input.stream}`,
        '-t',
        String(input.duration),
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        '-y',
        input.output,
    ];
};

/**
 * Hides the credentials of RTSP URLs, for log lines and error texts.
 *
 * @param text Any text, e.g. an ffmpeg error line
 * @returns The text with "rtsp://user:pass@" replaced by "rtsp://***@"
 */
export const redactUrl = (text: string): string => text.replace(/rtsp:\/\/[^@\s/]+@/g, 'rtsp://***@');

/**
 * Files to delete from a device's clip folder: clips beyond the newest `keep`, and partial files
 * left over from a crash. Files of other devices and other names are never selected.
 *
 * @param names File names in the folder
 * @param serial Serial number of the device
 * @param keep Number of clips to keep
 * @returns File names to delete
 */
export const selectClipsToDelete = (names: string[], serial: string, keep: number): string[] => {
    const pattern = new RegExp(`^${serial.replace(/[^A-Za-z0-9]/g, '\\$&')}_\\d{8}-\\d{6}\\.mp4(\\.part)?$`);
    const own = names.filter(name => pattern.test(name));
    const clips = own.filter(name => name.endsWith('.mp4')).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    return [...own.filter(name => name.endsWith('.part')), ...clips.slice(keep)];
};

export interface StreamCounts {
    producers: number;
    consumers: number;
}

/**
 * Producers and consumers of go2rtc streams, from its unauthenticated API on the loopback interface.
 *
 * @param apiPort API port of go2rtc
 * @param names Stream names to report
 * @param fetchImpl fetch, replaceable in tests
 * @returns Counts per requested name; a stream go2rtc does not list counts as idle
 */
export const fetchStreamCounts = async (
    apiPort: number,
    names: string[],
    fetchImpl: typeof fetch = fetch,
): Promise<Record<string, StreamCounts>> => {
    const response = await fetchImpl(`http://127.0.0.1:${apiPort}/api/streams`, {
        signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
        throw new Error(`go2rtc answered ${response.status}`);
    }
    const body = (await response.json()) as Record<
        string,
        { producers?: unknown[] | null; consumers?: unknown[] | null } | null
    > | null;
    const result: Record<string, StreamCounts> = {};
    for (const name of names) {
        const stream = body?.[name];
        result[name] = {
            producers: Array.isArray(stream?.producers) ? stream.producers.length : 0,
            consumers: Array.isArray(stream?.consumers) ? stream.consumers.length : 0,
        };
    }
    return result;
};
