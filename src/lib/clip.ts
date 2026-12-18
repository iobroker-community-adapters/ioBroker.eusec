import { spawn as nodeSpawn } from 'node:child_process';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_OPTIONS } from './ondemand';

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

/**
 * Whether a serial number is safe as a folder and file name: eufy serial numbers are letters and digits.
 *
 * @param serial Serial number of a device
 * @returns True for 1 to 32 letters and digits
 */
export const isSafeSerial = (serial: unknown): serial is string =>
    typeof serial === 'string' && /^[A-Za-z0-9]{1,32}$/.test(serial);

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * File name of a clip, sortable by time.
 *
 * Known limit: local time, so during the hour the clocks go back (DST) a name can repeat (the later
 * clip replaces the earlier one) or sort before an older clip.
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
 * ffmpeg arguments that record a clip from go2rtc's MP4 output. go2rtc starts that output at a
 * video keyframe and drops the audio before it, so a clip of a livestream that is already running
 * starts with picture and sound together; over RTSP it began with seconds of sound only. The API
 * listens without a login, so the URL carries no credentials. Video is copied; audio is converted
 * to AAC.
 *
 * @param input API port of go2rtc, stream name, length and output file
 * @param input.apiPort API port of go2rtc
 * @param input.stream Stream name in go2rtc
 * @param input.duration Clip length in seconds
 * @param input.output Output file path
 * @returns Arguments for spawn()
 */
export const buildClipArgs = (input: {
    apiPort: number;
    stream: string;
    duration: number;
    output: string;
}): string[] => {
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        `http://127.0.0.1:${input.apiPort}/api/stream.mp4?src=${encodeURIComponent(input.stream)}`,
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
 * Files to delete from a device's clip folder: clips beyond the newest `keep`, and leftover files of a
 * crash or kill: partial files (`.part`) and raw video/audio files (`.video`, `.audio`) of a mux.
 * Files of other devices and other names are never selected.
 *
 * @param names File names in the folder
 * @param serial Serial number of the device
 * @param keep Number of clips to keep
 * @param protect A clip that is never selected and counts as one of the kept: the one just published.
 *     A HomeBase recording is named after the event, so it can sort before a clip recorded since.
 * @returns File names to delete
 */
export const selectClipsToDelete = (names: string[], serial: string, keep: number, protect?: string): string[] => {
    const pattern = new RegExp(
        `^${serial.replace(/[^A-Za-z0-9]/g, '\\$&')}_\\d{8}-\\d{6}\\.mp4(\\.part|\\.video|\\.audio)?$`,
    );
    const own = names.filter(name => pattern.test(name));
    const clips = own
        .filter(name => name.endsWith('.mp4') && name !== protect)
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const kept = protect !== undefined && own.includes(protect) ? Math.max(0, keep - 1) : keep;
    return [...own.filter(name => !name.endsWith('.mp4')), ...clips.slice(kept)];
};

/**
 * Age from which a partial or raw file counts as left over. Younger ones may belong to a clip or a
 * recording of the same device that is still running: a livestream clip runs at most 150 s, a mux 65 s.
 */
export const LEFTOVER_AGE_MS = 10 * 60_000;

/**
 * Deletes clips beyond the newest `keep` and leftover partial and raw files older than
 * LEFTOVER_AGE_MS from a device's clip folder. Failures are logged at debug level only: a clip that
 * stays is no fault worth a warning.
 *
 * @param folder Clip folder of the device
 * @param serial Serial number of the device
 * @param keep Number of clips to keep
 * @param debug Debug logger
 * @param protect File name of the clip just published, never deleted
 */
export const pruneClips = async (
    folder: string,
    serial: string,
    keep: number,
    debug: (message: string) => void,
    protect?: string,
): Promise<void> => {
    try {
        for (const name of selectClipsToDelete(await fs.readdir(folder), serial, keep, protect)) {
            const file = path.join(folder, name);
            if (!name.endsWith('.mp4')) {
                const stat = await fs.stat(file).catch(() => undefined);
                if (!stat || Date.now() - stat.mtimeMs < LEFTOVER_AGE_MS) {
                    continue;
                }
            }
            await fs.unlink(file).catch((error: Error) => {
                debug(`Cannot delete old clip ${name}: ${error.message}`);
            });
        }
    } catch (error) {
        debug(`Cannot clean up the clips of device ${serial}: ${(error as Error).message}`);
    }
};

/**
 * Applies the keep setting to the clip folder of every device, run at start: a lowered setting
 * otherwise applied only at a device's next clip, and never to a device no longer listed. Only
 * folders named like a serial number are looked into, only files named like a clip of that device
 * are deleted (see pruneClips), and a symbolic link is never followed.
 *
 * @param dir Folder that holds one sub folder of clips per device
 * @param keep Number of clips to keep per device
 * @param debug Debug logger
 */
export const pruneAllClips = async (dir: string, keep: number, debug: (message: string) => void): Promise<void> => {
    let entries: Dirent[];
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            debug(`Cannot clean up the clips: ${(error as Error).message}`);
        }
        return;
    }
    for (const entry of entries) {
        // isDirectory() is false for a link: the entry comes from readdir, which does not follow it.
        if (entry.isDirectory() && isSafeSerial(entry.name)) {
            await pruneClips(path.join(dir, entry.name), entry.name, keep, debug);
        }
    }
};

/**
 * Mode of the clip folder: clips show the inside and the surroundings of a home, so only the user
 * the adapter runs as may open them. The files inside keep the default mode; the folder guards them.
 */
export const CLIP_FOLDER_MODE = 0o700;

/**
 * Creates the clip folder readable by the adapter's user only, and takes the rights of others
 * from a folder created by an earlier version. Run at start. Errors are logged at debug level:
 * Windows knows no such mode, and a folder that cannot be created fails the first clip anyway.
 *
 * @param dir Folder that holds one sub folder of clips per device
 * @param debug Debug logger
 */
export const protectClipFolder = async (dir: string, debug: (message: string) => void): Promise<void> => {
    try {
        await fs.mkdir(dir, { recursive: true, mode: CLIP_FOLDER_MODE });
        // mkdir leaves an existing folder as it is.
        await fs.chmod(dir, CLIP_FOLDER_MODE);
    } catch (error) {
        debug(`Cannot restrict the access to the clip folder: ${(error as Error).message}`);
    }
};

/**
 * Deletes the clip folder of a device that was removed from the account. Never throws.
 *
 * @param dir Folder that holds one sub folder of clips per device
 * @param serial Serial number of the removed device; nothing is deleted unless it is a safe one
 * @param log Logger
 * @param log.debug Debug logger
 * @param log.warn Warning logger
 */
export const removeClipFolder = async (
    dir: string,
    serial: unknown,
    log: { debug: (message: string) => void; warn: (message: string) => void },
): Promise<void> => {
    if (!isSafeSerial(serial)) {
        log.debug(`No clip folder removed for device "${String(serial)}": not a valid serial number`);
        return;
    }
    try {
        // rm removes a link itself, not what it points to.
        await fs.rm(path.join(dir, serial), { recursive: true, force: true });
    } catch (error) {
        log.warn(`Cannot delete the clips of removed device ${serial}: ${(error as Error).message}`);
    }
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

/**
 * How long a clip waits for the camera's first picture: in push mode for go2rtc to list a producer
 * of the device's stream, on demand as a share of ffmpeg's hard limit. The same time an on-demand
 * start keeps the station, taken from there: the slowest start that still delivered took 62 seconds.
 */
export const PRODUCER_WAIT_MS = DEFAULT_OPTIONS.startBlock;
export const PRODUCER_POLL_MS = 250;
/**
 * go2rtc leaves a consumer attached and silent when the producer ends, so ffmpeg can wait forever
 * for data that never comes. A clip that is not done this long after its duration is given up.
 */
export const HARD_LIMIT_EXTRA_MS = 15000;
/** How long an ffmpeg stopped at the hard limit gets to end before it is killed and given up. */
export const KILL_GRACE_MS = 5000;
/**
 * Seconds a livestream runs before ffmpeg records its first frame (producer poll, spawn, RTSP
 * handshake, keyframe). The adapter counts maxLivestreamDuration from the first picture.
 */
export const CLIP_START_MARGIN_S = 3;
/** Time for go2rtc to drop ffmpeg from its consumers before the recorder asks who still watches. */
export const CONSUMER_SETTLE_MS = 1000;
/** How often and how far apart the recorder asks again while go2rtc still lists a consumer. */
export const CONSUMER_RECHECKS = 5;
export const CONSUMER_RECHECK_MS = 5000;

export interface ClipProcess {
    readonly stderr: NodeJS.ReadableStream | null;
    on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    kill(signal?: NodeJS.Signals): boolean;
}

/**
 * Runs ffmpeg, kills it after the limit and settles in every case, also when it does not end.
 * Shared by event clips and recording downloads.
 *
 * @param input Everything the run needs
 * @param input.spawn Starts the process
 * @param input.ffmpeg The ffmpeg command
 * @param input.args Arguments for ffmpeg
 * @param input.limitMs Time after which ffmpeg is killed, in ms
 * @param input.setTimer Timer of the caller
 * @param input.clearTimer Clears a timer of the caller
 * @param input.isClosed Whether the caller is stopping
 * @param input.processes Running processes of the caller, for its close()
 * @returns Resolves when ffmpeg ended with 0, rejects otherwise
 */
export const runFfmpeg = (input: {
    spawn: (command: string, args: string[]) => ClipProcess;
    ffmpeg: string;
    args: string[];
    limitMs: number;
    setTimer: (callback: () => void, ms: number) => unknown;
    clearTimer: (timer: unknown) => void;
    isClosed: () => boolean;
    processes: Set<ClipProcess>;
}): Promise<void> =>
    new Promise((resolve, reject) => {
        const { limitMs: limit, processes } = input;
        const child = input.spawn(input.ffmpeg, input.args);
        processes.add(child);
        let lastLine = '';
        let pending = '';
        let timedOut = false;
        let settled = false;
        child.stderr?.on('data', (chunk: Buffer) => {
            // A line can arrive in several chunks; keep the unfinished part so the warning gets the whole line.
            const lines = (pending + chunk.toString()).split(/\r?\n/);
            pending = lines.pop() ?? '';
            for (const line of lines) {
                if (line.trim() !== '') {
                    lastLine = line;
                }
            }
        });
        // The hard limit, and after it the kill timer.
        const timers: unknown[] = [];
        const done = (error?: Error): void => {
            if (settled) {
                return;
            }
            settled = true;
            for (const timer of timers) {
                input.clearTimer(timer);
            }
            processes.delete(child);
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        };
        timers.push(
            input.setTimer(() => {
                timedOut = true;
                child.kill('SIGTERM');
                // Without 'close' the caller would wait forever.
                timers.push(
                    input.setTimer(() => {
                        child.kill('SIGKILL');
                        done(new Error(`ffmpeg did not finish within ${limit / 1000} seconds`));
                    }, KILL_GRACE_MS),
                );
            }, limit),
        );
        child.on('error', error => done(error));
        // 'close', not 'exit': only 'close' guarantees that stderr is drained, so lastLine is complete.
        child.on('close', (code, signal) => {
            const last = pending.trim() === '' ? lastLine : pending.trim();
            if (code === 0 && !timedOut && !input.isClosed()) {
                done();
            } else if (timedOut) {
                done(new Error(`ffmpeg did not finish within ${limit / 1000} seconds`));
            } else if (input.isClosed()) {
                done(new Error('the adapter is stopping'));
            } else {
                done(new Error(`ffmpeg ended with ${code ?? signal}${last ? `: ${last}` : ''}`));
            }
        });
    });

export interface ClipOptions {
    /** Folder that holds one sub folder of clips per device. */
    dir: string;
    ffmpeg: string;
    /** API port of go2rtc. */
    apiPort: number;
    /** Seconds, already validated by normalizeClipConfig(). */
    duration: number;
    keep: number;
    /** maxLivestreamDuration of the instance in seconds, 0 for unlimited. */
    maxLivestreamDuration: number;
    /** Livestreams start when go2rtc is asked for them (livestreamOnDemand). */
    onDemand: boolean;
}

/**
 * Outcome of a livestream start: started now, already running (somebody else started it in the
 * meantime, so it is not the clip's to stop), or refused (and logged).
 */
export type LivestreamStart = 'started' | 'running' | 'refused';

export interface ClipHooks {
    /** go2rtc stream to record, the compatibility stream for devices that have one. */
    streamName: (serial: string) => string;
    /** Serial of the device's station, undefined when unknown (the device then counts as its own station). */
    stationOf: (serial: string) => string | undefined;
    /**
     * Another device of the same station whose livestream the clip would end, because a station
     * carries only one livestream; undefined when the station is free.
     */
    busyWith: (serial: string) => Promise<string | undefined>;
    isStreaming: (serial: string) => Promise<boolean>;
    /** Starts the livestream like start_stream. */
    startLivestream: (serial: string) => Promise<LivestreamStart>;
    stopLivestream: (serial: string) => Promise<void>;
    streamCounts: (names: string[]) => Promise<Record<string, StreamCounts>>;
    /** Makes a finished clip known, i.e. writes clip_path. */
    publish: (serial: string, file: string) => Promise<void>;
    spawn?: (command: string, args: string[]) => ClipProcess;
    setTimeout?: (callback: () => void, ms: number) => unknown;
    clearTimeout?: (timer: unknown) => void;
    now?: () => Date;
    log: {
        debug: (message: string) => void;
        info: (message: string) => void;
        warn: (message: string) => void;
    };
}

export const defaultSpawn = (command: string, args: string[]): ClipProcess =>
    nodeSpawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });

/**
 * Records clips, at most one per station at a time: a station carries one livestream. A failed clip
 * logs one warning and leaves neither a partial file nor a changed clip_path.
 */
export class ClipRecorder {
    private readonly running = new Map<string, Promise<string | undefined>>();
    /**
     * Station serial to the device whose clip holds it. Claimed before the first await: the
     * station's own livestream state turns true only once the start command went out, too late for
     * a second clip triggered in the same moment.
     */
    private readonly stations = new Map<string, string>();
    private readonly processes = new Set<ClipProcess>();
    /** Pending delays and how to end them early, for close(). */
    private readonly delays = new Map<unknown, () => void>();
    private closed = false;

    public constructor(
        private readonly hooks: ClipHooks,
        private readonly options: ClipOptions,
    ) {}

    /**
     * Records a clip of a device.
     *
     * @param serial Serial number of the device
     * @param reason What triggered the clip, for the log
     * @returns The absolute path of the clip, undefined if none was recorded
     */
    public record(serial: string, reason: string): Promise<string | undefined> {
        if (this.closed) {
            return Promise.resolve(undefined);
        }
        if (!isSafeSerial(serial)) {
            this.hooks.log.warn(`No clip of device "${String(serial)}": not a valid serial number`);
            return Promise.resolve(undefined);
        }
        if (this.running.has(serial)) {
            this.hooks.log.debug(`Clip of device ${serial} is already being recorded, ${reason} ignored`);
            return Promise.resolve(undefined);
        }
        const job = this.run(serial, reason).finally(() => this.running.delete(serial));
        this.running.set(serial, job);
        return job;
    }

    /** Ends every running recording without waiting for it; called on unload. */
    public close(): void {
        this.closed = true;
        for (const child of this.processes) {
            child.kill('SIGTERM');
        }
        // A waiting clip goes on at once and finds the recorder closed.
        for (const [timer, resolve] of this.delays) {
            this.clearTimer(timer);
            resolve();
        }
        this.delays.clear();
    }

    private setTimer(callback: () => void, ms: number): unknown {
        return (this.hooks.setTimeout ?? setTimeout)(callback, ms);
    }

    private clearTimer(timer: unknown): void {
        (this.hooks.clearTimeout ?? (t => clearTimeout(t as NodeJS.Timeout)))(timer);
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => {
            const timer = this.setTimer(() => {
                this.delays.delete(timer);
                resolve();
            }, ms);
            this.delays.set(timer, resolve);
        });
    }

    private async run(serial: string, reason: string): Promise<string | undefined> {
        const { hooks, options } = this;
        let duration = options.duration;
        let part: string | undefined;
        let startedHere = false;
        const station = hooks.stationOf(serial) ?? serial;
        const holder = this.stations.get(station);
        if (holder !== undefined) {
            hooks.log.info(`Clip of device ${serial} skipped, station busy with ${holder}`);
            return undefined;
        }
        this.stations.set(station, serial);
        try {
            const busy = await hooks.busyWith(serial);
            if (busy) {
                hooks.log.info(`Clip of device ${serial} skipped, station busy with ${busy}`);
                return undefined;
            }
            if (!options.onDemand) {
                if (!(await hooks.isStreaming(serial))) {
                    const start = await hooks.startLivestream(serial);
                    if (start === 'refused') {
                        hooks.log.info(`Clip of device ${serial} skipped, its livestream could not be started`);
                        return undefined;
                    }
                    startedHere = start === 'started';
                }
                await this.waitForProducer(serial);
            }
            // Known limit: the margin counts from the clip's own start. A clip of a livestream that
            // somebody else started a while ago can still end early, at that livestream's maximum.
            const usable = options.maxLivestreamDuration - CLIP_START_MARGIN_S;
            if (options.maxLivestreamDuration > 0 && usable < duration) {
                duration = Math.max(1, usable);
                hooks.log.info(
                    `Clip of device ${serial} shortened to ${duration} seconds, the maximum livestream duration`,
                );
            }
            const folder = path.join(options.dir, serial);
            // Also creates the clip folder itself when it is missing, then with the same mode.
            await fs.mkdir(folder, { recursive: true, mode: CLIP_FOLDER_MODE });
            const file = path.join(folder, clipFileName(serial, (hooks.now ?? (() => new Date()))()));
            part = `${file}.part`;
            if (this.closed) {
                throw new Error('the adapter is stopping');
            }
            await runFfmpeg({
                spawn: hooks.spawn ?? defaultSpawn,
                ffmpeg: options.ffmpeg,
                args: buildClipArgs({
                    apiPort: options.apiPort,
                    stream: hooks.streamName(serial),
                    duration,
                    output: part,
                }),
                // On demand ffmpeg's own request starts the livestream, so the camera's wake-up and the
                // P2P start run inside this time; push mode waited for the producer before.
                limitMs: duration * 1000 + HARD_LIMIT_EXTRA_MS + (options.onDemand ? PRODUCER_WAIT_MS : 0),
                setTimer: (callback, ms) => this.setTimer(callback, ms),
                clearTimer: timer => this.clearTimer(timer),
                isClosed: () => this.closed,
                processes: this.processes,
            });
            if ((await fs.stat(part)).size === 0) {
                throw new Error('ffmpeg wrote an empty file');
            }
            await fs.rename(part, file);
            part = undefined;
            // The clip is saved from here on: a failed publish is no failed clip, and pruning still runs.
            try {
                await hooks.publish(serial, file);
                hooks.log.info(`Clip of device ${serial} saved to ${file} (${reason})`);
            } catch (error) {
                hooks.log.warn(
                    `Clip of device ${serial} saved to ${file} (${reason}), but clip_path could not be written: ${(error as Error).message}`,
                );
            }
            await pruneClips(
                folder,
                serial,
                this.options.keep,
                message => hooks.log.debug(message),
                path.basename(file),
            );
            return file;
        } catch (error) {
            const message = `Clip of device ${serial} failed: ${(error as Error).message}`;
            // A clip ended by the adapter's stop is no fault worth a warning.
            if (this.closed) {
                hooks.log.debug(message);
            } else {
                hooks.log.warn(message);
            }
            // Known limit: on unload the .part is deleted only after ffmpeg's 'close', and the adapter
            // may exit before that; the next successful clip of the device removes the leftover.
            if (part) {
                await fs.unlink(part).catch(() => undefined);
            }
            return undefined;
        } finally {
            if (startedHere && !this.closed) {
                await this.stopIfUnwatched(serial);
            }
            this.stations.delete(station);
        }
    }

    /**
     * Waits until go2rtc lists a producer for the device's stream. Connecting before that, go2rtc
     * answers ffmpeg with HTTP 500 at once.
     *
     * @param serial Serial number of the device, which is also its go2rtc stream name
     */
    private async waitForProducer(serial: string): Promise<void> {
        const now = (): number => (this.hooks.now ?? (() => new Date()))().getTime();
        // Elapsed time, not poll rounds: one poll can take its full request timeout when go2rtc hangs.
        const deadline = now() + PRODUCER_WAIT_MS;
        for (;;) {
            if (this.closed) {
                throw new Error('the adapter is stopping');
            }
            const counts = await this.hooks.streamCounts([serial]).catch(() => undefined);
            if ((counts?.[serial]?.producers ?? 0) > 0) {
                return;
            }
            if (now() >= deadline) {
                break;
            }
            await this.delay(PRODUCER_POLL_MS);
        }
        throw new Error(`no picture within ${PRODUCER_WAIT_MS / 1000} seconds`);
    }

    /**
     * Stops a livestream the clip started, unless go2rtc still lists a consumer. Push mode has no idle
     * stop, and with an unlimited maximum duration a livestream left running would run for good.
     *
     * A consumer still listed is asked about again a few times: after a clip of the compatibility
     * stream go2rtc's transcoding ffmpeg stays a consumer of the device stream until go2rtc has ended
     * it. It is not told apart from a viewer (go2rtc's counts do not say who a consumer is), the
     * re-checks outlast its end. When go2rtc does not answer, the livestream is stopped: in push mode
     * every viewer watches through go2rtc, so nobody can be watching.
     * Known limit: a consumer that stays longer than the re-checks keeps the livestream running.
     *
     * @param serial Serial number of the device
     */
    private async stopIfUnwatched(serial: string): Promise<void> {
        const names = [...new Set([serial, this.hooks.streamName(serial)])];
        for (let check = 0; ; check++) {
            await this.delay(check === 0 ? CONSUMER_SETTLE_MS : CONSUMER_RECHECK_MS);
            if (this.closed) {
                return;
            }
            let counts: Record<string, StreamCounts>;
            try {
                counts = await this.hooks.streamCounts(names);
            } catch (error) {
                this.hooks.log.debug(
                    `go2rtc did not tell who watches device ${serial} (${(error as Error).message}), stopping the livestream of the clip`,
                );
                break;
            }
            if (!names.some(name => (counts[name]?.consumers ?? 0) > 0)) {
                break;
            }
            if (check === CONSUMER_RECHECKS) {
                this.hooks.log.debug(`Livestream of device ${serial} is still watched, left running after the clip`);
                return;
            }
        }
        if (this.closed) {
            return;
        }
        // The livestream may have ended already, e.g. at its maximum duration: nothing to stop, nothing to log.
        if (!(await this.hooks.isStreaming(serial).catch(() => false))) {
            return;
        }
        await this.hooks.stopLivestream(serial).catch((error: Error) => {
            this.hooks.log.warn(`Cannot stop the livestream of device ${serial} after the clip: ${error.message}`);
        });
    }
}
