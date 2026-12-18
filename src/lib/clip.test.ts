import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect } from 'chai';

import {
    CLIP_DURATION,
    CLIP_KEEP,
    CLIP_START_MARGIN_S,
    ClipRecorder,
    CONSUMER_RECHECK_MS,
    CONSUMER_RECHECKS,
    CONSUMER_SETTLE_MS,
    HARD_LIMIT_EXTRA_MS,
    KILL_GRACE_MS,
    PRODUCER_WAIT_MS,
    buildClipArgs,
    clipFileName,
    fetchStreamCounts,
    isClipTrigger,
    normalizeClipConfig,
    protectClipFolder,
    pruneAllClips,
    pruneClips,
    removeClipFolder,
    selectClipsToDelete,
    isSafeSerial,
    LEFTOVER_AGE_MS,
    type ClipHooks,
    type ClipOptions,
    type ClipProcess,
} from './clip';
import { DEFAULT_OPTIONS } from './ondemand';

const posix = process.platform !== 'win32';

describe('clip => normalizeClipConfig', () => {
    it('should keep valid values', () => {
        expect(normalizeClipConfig({ devices: ['A'], duration: 20, keep: 5 })).to.deep.equal({
            devices: ['A'],
            duration: 20,
            keep: 5,
        });
    });

    it('should use the defaults for missing and non-numeric values', () => {
        for (const value of [undefined, null, '', 'abc', NaN, {}]) {
            expect(normalizeClipConfig({ devices: [], duration: value, keep: value })).to.deep.equal({
                devices: [],
                duration: CLIP_DURATION.default,
                keep: CLIP_KEEP.default,
            });
        }
    });

    it('should clamp to the limits, including negative values', () => {
        expect(normalizeClipConfig({ devices: [], duration: -3, keep: 0 })).to.include({ duration: 5, keep: 1 });
        expect(normalizeClipConfig({ devices: [], duration: 61, keep: 101 })).to.include({ duration: 60, keep: 100 });
        expect(normalizeClipConfig({ devices: [], duration: 5, keep: 1 })).to.include({ duration: 5, keep: 1 });
        expect(normalizeClipConfig({ devices: [], duration: 60, keep: 100 })).to.include({ duration: 60, keep: 100 });
    });

    it('should accept numeric strings and round fractions', () => {
        expect(normalizeClipConfig({ devices: [], duration: '30', keep: '7.6' })).to.include({ duration: 30, keep: 8 });
    });
});

describe('clip => isClipTrigger', () => {
    const names = [
        'motionDetected',
        'personDetected',
        'petDetected',
        'soundDetected',
        'cryingDetected',
        'radarMotionDetected',
        'identityPersonDetected',
        'strangerPersonDetected',
        'vehicleDetected',
        'dogDetected',
        'ringing',
    ];

    it('should trigger on every detection and ringing turning true', () => {
        for (const name of names) {
            expect(isClipTrigger(name, true), name).to.equal(true);
        }
    });

    it('should not trigger when the value is not true', () => {
        for (const value of [false, 1, 'true', undefined, null]) {
            expect(isClipTrigger('personDetected', value)).to.equal(false);
        }
    });

    it('should not trigger on other properties', () => {
        for (const name of ['battery', 'enabled', 'motionDetection', 'personName', 'picture', '']) {
            expect(isClipTrigger(name, true), name).to.equal(false);
        }
    });
});

describe('clip => clipFileName', () => {
    it('should name the clip after the serial and the local time', () => {
        expect(clipFileName('T84A1P1025022A63', new Date(2026, 11, 9, 7, 20, 18))).to.equal(
            'T84A1P1025022A63_20261209-072018.mp4',
        );
    });

    it('should pad every field', () => {
        expect(clipFileName('X', new Date(2027, 0, 2, 3, 4, 5))).to.equal('X_20270102-030405.mp4');
    });

    it('should roll over at the end of a day', () => {
        expect(clipFileName('X', new Date(2026, 11, 31, 23, 59, 59))).to.equal('X_20261231-235959.mp4');
        expect(clipFileName('X', new Date(2026, 11, 31, 23, 59, 60))).to.equal('X_20270101-000000.mp4');
    });
});

describe('clip => buildClipArgs', () => {
    const base = { apiPort: 1984, stream: 'T84A1P1025022A63', duration: 15, output: '/data/c.mp4.part' };

    // go2rtc's MP4 output starts the video at a keyframe and drops the audio before it. Over RTSP a
    // clip of a running livestream began with up to two seconds of sound and no picture.
    it('should read the MP4 output of go2rtc and write a fast-start MP4', () => {
        expect(buildClipArgs(base)).to.deep.equal([
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            'http://127.0.0.1:1984/api/stream.mp4?src=T84A1P1025022A63',
            '-t',
            '15',
            '-c:v',
            'copy',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
            '-f',
            'mp4',
            '-y',
            '/data/c.mp4.part',
        ]);
    });

    it('should use the compatibility stream name it is given, URL-encoded', () => {
        expect(buildClipArgs({ ...base, stream: 'T84A1P1025022A63_compat' })).to.include(
            'http://127.0.0.1:1984/api/stream.mp4?src=T84A1P1025022A63_compat',
        );
        expect(buildClipArgs({ ...base, stream: 'a&b c' })).to.include(
            'http://127.0.0.1:1984/api/stream.mp4?src=a%26b%20c',
        );
    });
});

describe('clip => selectClipsToDelete', () => {
    const clip = (n: number): string => `S_20261209-0700${String(n).padStart(2, '0')}.mp4`;

    it('should keep the newest clips', () => {
        const names = [clip(3), clip(1), clip(4), clip(2)];
        expect(selectClipsToDelete(names, 'S', 2).sort()).to.deep.equal([clip(1), clip(2)]);
        expect(selectClipsToDelete(names, 'S', 1).sort()).to.deep.equal([clip(1), clip(2), clip(3)]);
    });

    it('should delete nothing while there are not more clips than kept', () => {
        expect(selectClipsToDelete([clip(1), clip(2)], 'S', 2)).to.deep.equal([]);
        expect(selectClipsToDelete([], 'S', 10)).to.deep.equal([]);
    });

    it('should delete leftover partial files of the device', () => {
        expect(selectClipsToDelete([clip(1), `${clip(2)}.part`], 'S', 5)).to.deep.equal([`${clip(2)}.part`]);
    });

    it('should delete leftover raw video and audio files of the device only', () => {
        const names = [
            clip(1),
            `${clip(2)}.video`,
            `${clip(2)}.audio`,
            'OTHER_20261209-070000.mp4.video',
            'OTHER_20261209-070000.mp4.audio',
            'S_20261209-070000.mp4.audio.x',
            'S_20261209-070000.video',
            'S_20261209-0700.mp4.video',
        ];
        expect(selectClipsToDelete(names, 'S', 5).sort()).to.deep.equal([`${clip(2)}.audio`, `${clip(2)}.video`]);
        expect(selectClipsToDelete([`${clip(2)}.video`], 'S', 0)).to.deep.equal([`${clip(2)}.video`]);
    });

    it('should not touch files of other devices or other files', () => {
        const names = ['OTHER_20261209-070000.mp4', 'notes.txt', 'S_latest.mp4', clip(1), clip(2)];
        expect(selectClipsToDelete(names, 'S', 1)).to.deep.equal([clip(1)]);
    });

    it('should never select the protected clip and count it as one of the kept', () => {
        // A HomeBase recording is named after the event, so it can be the oldest name in the folder.
        const names = [clip(1), clip(2), clip(3)];
        expect(selectClipsToDelete(names, 'S', 1, clip(1)).sort()).to.deep.equal([clip(2), clip(3)]);
        expect(selectClipsToDelete(names, 'S', 2, clip(1))).to.deep.equal([clip(2)]);
        expect(selectClipsToDelete(names, 'S', 3, clip(1))).to.deep.equal([]);
        expect(selectClipsToDelete(names, 'S', 1, 'S_20261209-070009.mp4').sort()).to.deep.equal([clip(1), clip(2)]);
    });
});

describe('clip => isSafeSerial', () => {
    it('should accept letters and digits only', () => {
        expect(isSafeSerial('T84A1P1025022A63')).to.equal(true);
        expect(isSafeSerial('A')).to.equal(true);
        expect(isSafeSerial('A'.repeat(32))).to.equal(true);
    });

    it('should refuse anything that could leave the clip folder or is no serial number', () => {
        for (const value of ['', '..', '../T8', 'T8/x', 'T8\\x', 'T8 x', 'A'.repeat(33), 'Täst', undefined, null, 42]) {
            expect(isSafeSerial(value), String(value)).to.equal(false);
        }
    });
});

describe('clip => fetchStreamCounts', () => {
    const answer =
        (body: unknown, status = 200): typeof fetch =>
        (input: unknown) => {
            expect(String(input)).to.equal('http://127.0.0.1:1984/api/streams');
            return Promise.resolve(new Response(JSON.stringify(body), { status }));
        };

    it('should count producers and consumers of the named streams', async () => {
        const body = {
            S: { producers: [{}], consumers: [{}, {}] },
            S_compat: { producers: [], consumers: null },
            OTHER: { producers: [{}], consumers: [{}] },
        };
        expect(await fetchStreamCounts(1984, ['S', 'S_compat'], answer(body))).to.deep.equal({
            S: { producers: 1, consumers: 2 },
            S_compat: { producers: 0, consumers: 0 },
        });
    });

    it('should count a stream go2rtc does not list as idle', async () => {
        expect(await fetchStreamCounts(1984, ['S'], answer({}))).to.deep.equal({ S: { producers: 0, consumers: 0 } });
        expect(await fetchStreamCounts(1984, ['S'], answer({ S: null }))).to.deep.equal({
            S: { producers: 0, consumers: 0 },
        });
    });

    it('should reject when go2rtc answers with an error', async () => {
        let error: Error | undefined;
        await fetchStreamCounts(1984, ['S'], answer({}, 500)).catch(e => (error = e as Error));
        expect(error?.message).to.equal('go2rtc answered 500');
    });

    it('should count every stream as idle when the body is not an object of streams', async () => {
        for (const body of [null, 'S', ['S'], 42]) {
            expect(await fetchStreamCounts(1984, ['S'], answer(body)), JSON.stringify(body)).to.deep.equal({
                S: { producers: 0, consumers: 0 },
            });
        }
    });

    it('should count producers and consumers that are not arrays as none', async () => {
        for (const value of [null, 3, 'x', {}, { length: 2 }]) {
            const body = { S: { producers: value, consumers: value } };
            expect(await fetchStreamCounts(1984, ['S'], answer(body)), JSON.stringify(value)).to.deep.equal({
                S: { producers: 0, consumers: 0 },
            });
        }
    });

    it('should reject when go2rtc answers with malformed JSON', async () => {
        const broken: typeof fetch = () => Promise.resolve(new Response('{"S": {', { status: 200 }));
        let error: Error | undefined;
        await fetchStreamCounts(1984, ['S'], broken).catch(e => (error = e as Error));
        expect(error).to.be.instanceOf(SyntaxError);
    });

    it('should reject when go2rtc does not answer', async () => {
        const refused: typeof fetch = () => Promise.reject(new Error('connect ECONNREFUSED'));
        let error: Error | undefined;
        await fetchStreamCounts(1984, ['S'], refused).catch(e => (error = e as Error));
        expect(error?.message).to.equal('connect ECONNREFUSED');
    });
});

export const flushAll = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
};

/** A spawned ffmpeg that only moves when the test says so. Its last argument is the output file. */
export class FakeProcess extends EventEmitter implements ClipProcess {
    public readonly stderr = new PassThrough();
    public readonly signals: NodeJS.Signals[] = [];
    public constructor(public readonly args: string[]) {
        super();
    }
    public get output(): string {
        return this.args[this.args.length - 1];
    }
    public async succeed(content: string | Buffer = 'mp4 data'): Promise<void> {
        await fs.writeFile(this.output, content);
        this.emit('close', 0, null);
    }
    public async fail(line: string, code = 1): Promise<void> {
        await fs.writeFile(this.output, 'partial');
        this.stderr.write(`${line}\n`);
        await flushAll();
        this.emit('close', code, null);
    }
    public kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
        this.signals.push(signal);
        setImmediate(() => this.emit('close', null, signal));
        return true;
    }
}

/** Timers that only fire when advance() passes their due time. */
export class FakeClock {
    private time = 0;
    public get now(): number {
        return this.time;
    }
    public get pending(): number {
        return this.timers.length;
    }
    private timers: { at: number; callback: () => void; id: number }[] = [];
    private next = 1;
    public setTimeout = (callback: () => void, ms: number): unknown => {
        const id = this.next++;
        this.timers.push({ at: this.time + ms, callback, id });
        return id;
    };
    public clearTimeout = (id: unknown): void => {
        this.timers = this.timers.filter(timer => timer.id !== id);
    };
    public async advance(ms: number): Promise<void> {
        await flushAll();
        const end = this.time + ms;
        for (;;) {
            const due = this.timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
            if (!due) {
                break;
            }
            this.timers = this.timers.filter(timer => timer !== due);
            this.time = due.at;
            due.callback();
            await flushAll();
        }
        this.time = end;
    }
    /** Advances exactly to the earliest pending timer and fires it. */
    public async advanceToNext(): Promise<void> {
        const next = Math.min(...this.timers.map(timer => timer.at));
        await this.advance(Number.isFinite(next) ? Math.max(0, next - this.time) : 0);
    }
}

/**
 * Waits for real work (file system calls run on the thread pool), so it counts time, not ticks.
 * Throws when the condition does not come true in time, so a test cannot pass by running out of time.
 */
export const until = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 1500;
    while (!condition()) {
        if (Date.now() >= deadline) {
            throw new Error(`timed out waiting for ${condition.toString()}`);
        }
        await new Promise(resolve => setImmediate(resolve));
    }
};

/**
 * Fires the recorder's timers one by one until its clip is done: the next timer is only set after
 * real file system work, so each step waits for that timer instead of advancing blindly.
 */
const settle = async (clock: FakeClock, result: Promise<unknown>): Promise<void> => {
    let done = false;
    void result.then(
        () => (done = true),
        () => (done = true),
    );
    for (let step = 0; step < 100; step++) {
        await until(() => done || clock.pending > 0);
        if (done) {
            return;
        }
        await clock.advanceToNext();
    }
    throw new Error('the clip did not end within 100 timers');
};

interface Harness {
    recorder: ClipRecorder;
    clock: FakeClock;
    spawned: FakeProcess[];
    published: { serial: string; file: string }[];
    warnings: string[];
    debugs: string[];
    infos: string[];
    calls: string[];
    dir: string;
}

/** Makes a file older than the age from which pruneClips treats it as left over. */
const makeOld = async (file: string): Promise<void> => {
    const old = new Date(Date.now() - LEFTOVER_AGE_MS - 60_000);
    await fs.utimes(file, old, old);
};

const tempDirs: string[] = [];

const makeHarness = async (options: Partial<ClipOptions> = {}, hooks: Partial<ClipHooks> = {}): Promise<Harness> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eusec-clip-'));
    tempDirs.push(dir);
    const clock = new FakeClock();
    const spawned: FakeProcess[] = [];
    const published: { serial: string; file: string }[] = [];
    const warnings: string[] = [];
    const debugs: string[] = [];
    const infos: string[] = [];
    const calls: string[] = [];
    const recorder = new ClipRecorder(
        {
            streamName: serial => serial,
            stationOf: () => undefined,
            busyWith: () => Promise.resolve(undefined),
            isStreaming: () => Promise.resolve(true),
            startLivestream: serial => {
                calls.push(`start ${serial}`);
                return Promise.resolve('started');
            },
            stopLivestream: serial => {
                calls.push(`stop ${serial}`);
                return Promise.resolve();
            },
            streamCounts: names =>
                Promise.resolve(Object.fromEntries(names.map(name => [name, { producers: 1, consumers: 0 }]))),
            publish: (serial, file) => {
                // clip_path may only point at a complete clip: renamed, no partial file left.
                if (!existsSync(file) || existsSync(`${file}.part`)) {
                    return Promise.reject(new Error(`published before the rename: ${file}`));
                }
                published.push({ serial, file });
                return Promise.resolve();
            },
            spawn: (_command, args) => {
                const child = new FakeProcess(args);
                spawned.push(child);
                return child;
            },
            setTimeout: clock.setTimeout,
            clearTimeout: clock.clearTimeout,
            now: () => new Date(new Date(2026, 11, 9, 7, 20, 18).getTime() + clock.now),
            log: {
                debug: message => debugs.push(message),
                info: message => infos.push(message),
                warn: message => warnings.push(message),
            },
            ...hooks,
        },
        {
            dir,
            ffmpeg: 'ffmpeg',
            apiPort: 1984,
            duration: 15,
            keep: 10,
            maxLivestreamDuration: 0,
            onDemand: true,
            ...options,
        },
    );
    return { recorder, clock, spawned, published, warnings, debugs, infos, calls, dir };
};

describe('clip => ClipRecorder', () => {
    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    const serial = 'T84A1P1025022A63';
    const finalFile = (dir: string): string => path.join(dir, serial, `${serial}_20261209-072018.mp4`);

    it('should record, rename and publish the clip', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'personDetected');
        await until(() => h.spawned.length === 1);
        expect(h.spawned[0].args).to.include('http://127.0.0.1:1984/api/stream.mp4?src=T84A1P1025022A63');
        expect(h.spawned[0].output).to.equal(`${finalFile(h.dir)}.part`);
        expect(h.published).to.deep.equal([]);
        await h.spawned[0].succeed();
        expect(await result).to.equal(finalFile(h.dir));
        expect(h.published).to.deep.equal([{ serial, file: finalFile(h.dir) }]);
        expect(await fs.readFile(finalFile(h.dir), 'utf8')).to.equal('mp4 data');
        expect(await fs.readdir(path.join(h.dir, serial))).to.deep.equal([`${serial}_20261209-072018.mp4`]);
        expect(h.warnings).to.deep.equal([]);
    });

    it('should keep and prune a saved clip when clip_path cannot be written', async () => {
        const h = await makeHarness({ keep: 1 }, { publish: () => Promise.reject(new Error('DB closed')) });
        const folder = path.join(h.dir, serial);
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, `${serial}_20261208-070000.mp4`), 'older clip');
        const result = h.recorder.record(serial, 'personDetected');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        expect(await result).to.equal(finalFile(h.dir));
        expect(await fs.readdir(folder)).to.deep.equal([`${serial}_20261209-072018.mp4`]);
        expect(h.warnings).to.deep.equal([
            `Clip of device ${serial} saved to ${finalFile(h.dir)} (personDetected), but clip_path could not be written: DB closed`,
        ]);
        expect(h.infos).to.deep.equal([]);
    });

    it('should ignore a trigger while a clip of the device runs', async () => {
        const h = await makeHarness();
        const first = h.recorder.record(serial, 'motionDetected');
        await until(() => h.spawned.length === 1);
        expect(await h.recorder.record(serial, 'personDetected')).to.equal(undefined);
        expect(h.spawned.length).to.equal(1);
        expect(h.debugs).to.include(`Clip of device ${serial} is already being recorded, personDetected ignored`);
        await h.spawned[0].succeed();
        await first;
    });

    it('should record two devices at the same time', async () => {
        const h = await makeHarness();
        const a = h.recorder.record('A', 'x');
        const b = h.recorder.record('B', 'x');
        await until(() => h.spawned.length === 2);
        await h.spawned[0].succeed();
        await h.spawned[1].succeed();
        expect((await a)?.endsWith('A_20261209-072018.mp4')).to.equal(true);
        expect((await b)?.endsWith('B_20261209-072018.mp4')).to.equal(true);
    });

    it('should warn once with the last ffmpeg error line and leave no partial file', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'record_clip');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].fail('http://127.0.0.1:1984/api/stream.mp4?src=X: Server returned 404 Not Found');
        expect(await result).to.equal(undefined);
        expect(h.published).to.deep.equal([]);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain('src=X: Server returned 404 Not Found');
        expect(await fs.readdir(path.join(h.dir, serial))).to.deep.equal([]);
    });

    it('should report the whole last line when it arrives in two chunks', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await fs.writeFile(h.spawned[0].output, 'partial');
        h.spawned[0].stderr.write('src=S: Server returned 4');
        await flushAll();
        h.spawned[0].stderr.write('04 Not Found');
        await flushAll();
        h.spawned[0].emit('close', 1, null);
        expect(await result).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain('src=S: Server returned 404 Not Found');
    });

    it('should not spawn ffmpeg when the recorder is closed before it starts', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'x');
        h.recorder.close();
        expect(await result).to.equal(undefined);
        await flushAll();
        expect(h.spawned).to.have.length(0);
        expect(h.published).to.deep.equal([]);
        expect(await fs.readdir(path.join(h.dir, serial))).to.deep.equal([]);
        expect(h.warnings).to.deep.equal([]);
        expect(h.debugs).to.include(`Clip of device ${serial} failed: the adapter is stopping`);
    });

    it('should treat an empty output as a failure', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed('');
        expect(await result).to.equal(undefined);
        expect(h.warnings[0]).to.contain('empty');
        expect(await fs.readdir(path.join(h.dir, serial))).to.deep.equal([]);
    });

    it('should treat a missing output as a failure', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        h.spawned[0].emit('close', 0, null);
        expect(await result).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
    });

    it('should treat a spawn error as a failure', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        h.spawned[0].emit('error', new Error('spawn ffmpeg ENOENT'));
        h.spawned[0].emit('close', null, null);
        expect(await result).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain('ENOENT');
    });

    it('should give a hanging ffmpeg the start-up time of the camera on top of the hard limit on demand', async () => {
        // On demand ffmpeg itself starts the livestream, so waking the camera runs inside its time.
        const h = await makeHarness({ duration: 15, onDemand: true });
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.clock.advance(15000 + HARD_LIMIT_EXTRA_MS + PRODUCER_WAIT_MS - 1);
        expect(h.spawned[0].signals).to.deep.equal([]);
        await h.clock.advance(1);
        expect(h.spawned[0].signals).to.deep.equal(['SIGTERM']);
        expect(await result).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain(
            `did not finish within ${15 + HARD_LIMIT_EXTRA_MS / 1000 + PRODUCER_WAIT_MS / 1000} seconds`,
        );
    });

    it('should kill and give up an ffmpeg that does not end after the hard limit', async () => {
        /** An ffmpeg that never reports 'close', whatever it is sent. */
        class DeafProcess extends FakeProcess {
            public override kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
                this.signals.push(signal);
                return true;
            }
        }
        const spawned: FakeProcess[] = [];
        const h = await makeHarness(
            { duration: 15, onDemand: false },
            {
                spawn: (_command, args) => {
                    const child = spawned.length === 0 ? new DeafProcess(args) : new FakeProcess(args);
                    spawned.push(child);
                    return child;
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => spawned.length === 1);
        await fs.writeFile(spawned[0].output, 'partial');
        await h.clock.advance(15000 + HARD_LIMIT_EXTRA_MS);
        expect(spawned[0].signals).to.deep.equal(['SIGTERM']);
        await h.clock.advance(KILL_GRACE_MS - 1);
        expect(spawned[0].signals).to.deep.equal(['SIGTERM']);
        await h.clock.advance(1);
        expect(spawned[0].signals).to.deep.equal(['SIGTERM', 'SIGKILL']);
        expect(await result).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain('did not finish within 30 seconds');
        expect(await fs.readdir(path.join(h.dir, serial))).to.deep.equal([]);
        // The device is free again: the next clip records.
        const next = h.recorder.record(serial, 'y');
        await until(() => spawned.length === 2);
        await spawned[1].succeed();
        expect(await next).to.equal(finalFile(h.dir).replace('072018', '072053'));
    });

    it('should stop a hanging ffmpeg after the duration plus the hard limit in push mode', async () => {
        // In push mode the picture is already there when ffmpeg starts.
        const h = await makeHarness({ duration: 15, onDemand: false });
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.clock.advance(15000 + HARD_LIMIT_EXTRA_MS - 1);
        expect(h.spawned[0].signals).to.deep.equal([]);
        await h.clock.advance(1);
        expect(h.spawned[0].signals).to.deep.equal(['SIGTERM']);
        expect(await result).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain('did not finish within 30 seconds');
        // The kill timer goes with the 'close' that came in time.
        expect(h.clock.pending).to.equal(0);
        expect(h.spawned[0].signals).to.deep.equal(['SIGTERM']);
    });

    it('should shorten the clip to end before the maximum livestream duration', async () => {
        // [clip length, maximum livestream duration, recorded length]; the livestream counts from
        // its first picture, ffmpeg connects a few seconds later.
        const cases = [
            [30, 20, 20 - CLIP_START_MARGIN_S],
            [15, 15, 15 - CLIP_START_MARGIN_S],
            [15, 15 + CLIP_START_MARGIN_S - 1, 14],
            [15, CLIP_START_MARGIN_S + 1, 1],
            [15, CLIP_START_MARGIN_S, 1],
            [15, 1, 1],
        ];
        for (const onDemand of [true, false]) {
            for (const [duration, max, expected] of cases) {
                const label = `${duration}/${max} on demand ${onDemand}`;
                const h = await makeHarness({ duration, maxLivestreamDuration: max, onDemand });
                const result = h.recorder.record(serial, 'x');
                await until(() => h.spawned.length === 1);
                const args = h.spawned[0].args;
                expect(args[args.indexOf('-t') + 1], label).to.equal(String(expected));
                expect(h.infos, label).to.deep.equal([
                    `Clip of device ${serial} shortened to ${expected} seconds, the maximum livestream duration`,
                ]);
                await h.spawned[0].succeed();
                expect(await result, label).to.not.equal(undefined);
            }
        }
    });

    it('should not shorten the clip when the maximum livestream duration is off or long enough', async () => {
        for (const max of [0, 15 + CLIP_START_MARGIN_S, 120]) {
            const h = await makeHarness({ duration: 15, maxLivestreamDuration: max });
            const result = h.recorder.record(serial, 'x');
            await until(() => h.spawned.length === 1);
            const args = h.spawned[0].args;
            expect(args[args.indexOf('-t') + 1], String(max)).to.equal('15');
            expect(
                h.infos.filter(line => line.includes('shortened')),
                String(max),
            ).to.deep.equal([]);
            await h.spawned[0].succeed();
            await result;
        }
    });

    it('should keep the newest clips and delete leftover partial files', async () => {
        const h = await makeHarness({ keep: 2 });
        const folder = path.join(h.dir, serial);
        await fs.mkdir(folder, { recursive: true });
        for (const name of [
            `${serial}_20261208-070000.mp4`,
            `${serial}_20261208-080000.mp4`,
            `${serial}_20261208-090000.mp4.part`,
            'readme.txt',
        ]) {
            await fs.writeFile(path.join(folder, name), 'x');
        }
        await makeOld(path.join(folder, `${serial}_20261208-090000.mp4.part`));
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await result;
        expect((await fs.readdir(folder)).sort()).to.deep.equal([
            `${serial}_20261208-080000.mp4`,
            `${serial}_20261209-072018.mp4`,
            'readme.txt',
        ]);
    });

    it('should refuse a serial number that is not one, without starting anything', async () => {
        const h = await makeHarness();
        expect(await h.recorder.record('../evil', 'record_clip')).to.equal(undefined);
        expect(h.spawned).to.deep.equal([]);
        expect(h.warnings).to.deep.equal(['No clip of device "../evil": not a valid serial number']);
    });

    it('should kill running ffmpeg processes on close, publish nothing and remove the partial file', async () => {
        const h = await makeHarness();
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await fs.writeFile(h.spawned[0].output, 'partial');
        h.recorder.close();
        expect(h.spawned[0].signals).to.deep.equal(['SIGTERM']);
        expect(await result).to.equal(undefined);
        expect(h.published).to.deep.equal([]);
        expect(await fs.readdir(path.join(h.dir, serial))).to.deep.equal([]);
        expect(h.warnings).to.deep.equal([]);
        expect(h.debugs).to.include(`Clip of device ${serial} failed: the adapter is stopping`);
        expect(await h.recorder.record(serial, 'x')).to.equal(undefined);
        expect(h.spawned.length).to.equal(1);
    });

    it('should warn when the clip folder cannot be created', async () => {
        const h = await makeHarness();
        await fs.writeFile(path.join(h.dir, serial), 'a file where the folder should be');
        expect(await h.recorder.record(serial, 'x')).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
        expect(h.spawned).to.have.length(0);
    });
});

describe('clip => ClipRecorder in push mode', () => {
    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    const serial = 'S';
    const counts = (
        names: string[],
        producers: number,
        consumers = 0,
    ): Record<string, { producers: number; consumers: number }> =>
        Object.fromEntries(names.map(name => [name, { producers, consumers }]));

    it('should start the livestream, wait for the producer and stop it again', async () => {
        let streaming = false;
        let producers = 0;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
                stopLivestream: () => {
                    streaming = false;
                    h.calls.push('stop');
                    return Promise.resolve();
                },
                streamCounts: names => Promise.resolve(counts(names, producers)),
            },
        );
        const result = h.recorder.record(serial, 'x');
        await h.clock.advance(1000);
        expect(h.spawned).to.have.length(0);
        producers = 1;
        await h.clock.advance(250);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await until(() => h.published.length === 1);
        expect(h.calls).to.deep.equal([]);
        await until(() => h.clock.pending === 1);
        await h.clock.advance(CONSUMER_SETTLE_MS - 1);
        expect(h.calls).to.deep.equal([]);
        await h.clock.advance(1);
        await result;
        expect(h.calls).to.deep.equal(['stop']);
    });

    it('should leave a livestream it started running while somebody else still watches it after every re-check', async () => {
        let streaming = false;
        let asked = 0;
        const h = await makeHarness(
            { onDemand: false },
            {
                streamName: name => `${name}_compat`,
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
                streamCounts: names => {
                    asked++;
                    return Promise.resolve(
                        Object.fromEntries(
                            names.map(name => [name, { producers: 1, consumers: name.endsWith('_compat') ? 1 : 0 }]),
                        ),
                    );
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        expect(h.spawned[0].args).to.include('http://127.0.0.1:1984/api/stream.mp4?src=S_compat');
        await h.spawned[0].succeed();
        await until(() => h.published.length === 1);
        const before = asked;
        const at = h.clock.now;
        await settle(h.clock, result);
        await result;
        expect(h.calls.filter(call => call.startsWith('stop'))).to.deep.equal([]);
        expect(asked - before).to.equal(1 + CONSUMER_RECHECKS);
        expect(h.clock.now - at).to.equal(CONSUMER_SETTLE_MS + CONSUMER_RECHECKS * CONSUMER_RECHECK_MS);
        expect(h.debugs).to.include(`Livestream of device ${serial} is still watched, left running after the clip`);
    });

    it('should stop a livestream it started once the last consumer is gone at the last re-check', async () => {
        // Boundary: a consumer listed until the last re-check, e.g. go2rtc's transcoding ffmpeg of
        // the compatibility stream, which consumes the device stream until go2rtc has ended it.
        let streaming = false;
        let asked = 0;
        const h = await makeHarness(
            { onDemand: false },
            {
                streamName: name => `${name}_compat`,
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
                stopLivestream: name => {
                    h.calls.push(`stop ${name}`);
                    return Promise.resolve();
                },
                streamCounts: names => {
                    asked++;
                    // The first ask is the producer wait; then the settle check and the re-checks.
                    const transcoder = asked <= 1 + CONSUMER_RECHECKS ? 1 : 0;
                    return Promise.resolve(
                        Object.fromEntries(
                            names.map(name => [name, { producers: 1, consumers: name === serial ? transcoder : 0 }]),
                        ),
                    );
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await until(() => h.published.length === 1);
        const at = h.clock.now;
        await settle(h.clock, result);
        expect(await result).to.not.equal(undefined);
        expect(h.calls).to.deep.equal([`stop ${serial}`]);
        expect(asked).to.equal(2 + CONSUMER_RECHECKS);
        expect(h.clock.now - at).to.equal(CONSUMER_SETTLE_MS + CONSUMER_RECHECKS * CONSUMER_RECHECK_MS);
        expect(h.warnings).to.deep.equal([]);
    });

    it('should stop a livestream it started when go2rtc does not answer the check', async () => {
        // In push mode every viewer watches through go2rtc: without go2rtc nobody can be watching.
        let streaming = false;
        let answering = true;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
                streamCounts: names =>
                    answering ? Promise.resolve(counts(names, 1)) : Promise.reject(new Error('connect ECONNREFUSED')),
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        answering = false;
        await h.spawned[0].succeed();
        await until(() => h.published.length === 1);
        await settle(h.clock, result);
        await result;
        expect(h.calls).to.deep.equal([`stop ${serial}`]);
        expect(h.warnings).to.deep.equal([]);
    });

    it('should stop a livestream it started when go2rtc stops answering during the re-checks', async () => {
        let streaming = false;
        let asked = 0;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
                streamCounts: names => {
                    asked++;
                    return asked <= 2 ? Promise.resolve(counts(names, 1, 1)) : Promise.reject(new Error('timeout'));
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await settle(h.clock, result);
        await result;
        expect(asked).to.equal(3);
        expect(h.calls).to.deep.equal([`stop ${serial}`]);
    });

    it('should end its re-checks on close without stopping the livestream', async () => {
        let streaming = false;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
                streamCounts: names => Promise.resolve(counts(names, 1, 1)),
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await until(() => h.published.length === 1);
        await until(() => h.clock.pending === 1);
        await h.clock.advanceToNext();
        await until(() => h.clock.pending === 1);
        h.recorder.close();
        expect(h.clock.pending).to.equal(0);
        expect(await result).to.not.equal(undefined);
        expect(h.calls).to.deep.equal([]);
    });

    it('should not stop a livestream somebody else started', async () => {
        const h = await makeHarness({ onDemand: false }, { isStreaming: () => Promise.resolve(true) });
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await settle(h.clock, result);
        await result;
        expect(h.calls).to.deep.equal([]);
    });

    it('should not stop a livestream somebody else started between its check and its start', async () => {
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(h.calls.length > 0),
                startLivestream: name => {
                    // start_stream won the race: the adapter reports the livestream as running.
                    h.calls.push(`start ${name}`);
                    return Promise.resolve('running');
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await settle(h.clock, result);
        expect(await result).to.not.equal(undefined);
        expect(h.calls).to.deep.equal([`start ${serial}`]);
        expect(h.warnings).to.deep.equal([]);
    });

    it('should not try to stop its livestream when it has ended already', async () => {
        let streaming = false;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        // e.g. the maximum livestream duration ended it during the clip.
        streaming = false;
        await h.spawned[0].succeed();
        await settle(h.clock, result);
        expect(await result).to.not.equal(undefined);
        expect(h.calls).to.deep.equal([]);
        expect(h.warnings).to.deep.equal([]);
    });

    it('should not try to stop its livestream when the livestream state cannot be read', async () => {
        let streaming = false;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () =>
                    h.spawned.length === 0
                        ? Promise.resolve(streaming)
                        : Promise.reject(new Error('Device S not found')),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await settle(h.clock, result);
        expect(await result).to.not.equal(undefined);
        expect(h.calls).to.deep.equal([]);
        expect(h.warnings).to.deep.equal([]);
    });

    it('should skip the clip when the livestream start is refused', async () => {
        const h = await makeHarness(
            { onDemand: false },
            { isStreaming: () => Promise.resolve(false), startLivestream: () => Promise.resolve('refused') },
        );
        expect(await h.recorder.record(serial, 'x')).to.equal(undefined);
        expect(h.spawned).to.have.length(0);
        expect(h.warnings).to.deep.equal([]);
        expect(h.infos.some(line => line.includes('skipped'))).to.equal(true);
    });

    it('should wait for the first picture as long as an on-demand start keeps the station', async () => {
        // The slowest start that still delivered took 62 seconds; the wait shares its value with
        // the on-demand station block instead of a number of its own.
        expect(PRODUCER_WAIT_MS).to.equal(DEFAULT_OPTIONS.startBlock);
        expect(PRODUCER_WAIT_MS).to.be.greaterThan(62000);
        // Boundary: a producer that shows up at the deadline itself still gets its clip.
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(true),
                streamCounts: names => Promise.resolve(counts(names, h.clock.now >= PRODUCER_WAIT_MS ? 1 : 0)),
            },
        );
        const result = h.recorder.record(serial, 'x');
        await h.clock.advance(PRODUCER_WAIT_MS - 1);
        expect(h.spawned).to.have.length(0);
        await h.clock.advance(1);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        expect(await result).to.not.equal(undefined);
        expect(h.warnings).to.deep.equal([]);
    });

    it('should give up and stop the livestream when no producer shows up in time', async () => {
        let streaming = false;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
                streamCounts: names => Promise.resolve(counts(names, 0)),
            },
        );
        const result = h.recorder.record(serial, 'x');
        await h.clock.advance(PRODUCER_WAIT_MS - 1);
        expect(h.warnings).to.deep.equal([]);
        await h.clock.advance(1);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain(`no picture within ${PRODUCER_WAIT_MS / 1000} seconds`);
        expect(h.spawned).to.have.length(0);
        expect(h.calls).to.deep.equal([]);
        await h.clock.advance(CONSUMER_SETTLE_MS - 1);
        expect(h.calls).to.deep.equal([]);
        await h.clock.advance(1);
        expect(await result).to.equal(undefined);
        expect(h.calls).to.deep.equal(['stop S']);
    });

    it('should keep polling when go2rtc does not answer while waiting for the producer', async () => {
        let asked = 0;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(true),
                streamCounts: names => {
                    asked++;
                    return asked < 3
                        ? Promise.reject(new Error('connect ECONNREFUSED'))
                        : Promise.resolve(counts(names, 1));
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await h.clock.advance(499);
        expect(asked).to.equal(2);
        expect(h.spawned).to.have.length(0);
        await h.clock.advance(1);
        expect(asked).to.equal(3);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        expect(await result).to.not.equal(undefined);
    });

    it('should give up at the producer deadline even when every poll hangs', async () => {
        const waiting: (() => void)[] = [];
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(true),
                streamCounts: names =>
                    new Promise(resolve => {
                        waiting.push(() => resolve(counts(names, 0)));
                    }),
            },
        );
        const result = h.recorder.record(serial, 'x');
        await flushAll();
        expect(waiting).to.have.length(1);
        // The request answers only after 15 s: the wait must not restart its 20 s after that.
        await h.clock.advance(15000);
        waiting.shift()?.();
        await h.clock.advance(250);
        expect(waiting).to.have.length(1);
        await h.clock.advance(PRODUCER_WAIT_MS - 15250);
        waiting.shift()?.();
        await flushAll();
        expect(await result).to.equal(undefined);
        expect(h.warnings).to.have.length(1);
        expect(h.warnings[0]).to.contain(`no picture within ${PRODUCER_WAIT_MS / 1000} seconds`);
        expect(waiting).to.have.length(0);
    });

    it('should stop waiting for the producer after close', async () => {
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(false),
                startLivestream: () => Promise.resolve('started'),
                streamCounts: names => Promise.resolve(counts(names, 0)),
            },
        );
        const result = h.recorder.record(serial, 'x');
        await h.clock.advance(500);
        h.recorder.close();
        await h.clock.advance(250);
        expect(await result).to.equal(undefined);
        expect(h.spawned).to.have.length(0);
        expect(h.calls).to.deep.equal([]);
        expect(h.clock.pending).to.equal(0);
        expect(h.warnings).to.deep.equal([]);
        expect(h.debugs).to.include(`Clip of device ${serial} failed: the adapter is stopping`);
    });

    it('should not stop the livestream when close comes during the settle time', async () => {
        let streaming = false;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await until(() => h.published.length === 1);
        await until(() => h.clock.pending === 1);
        h.recorder.close();
        await h.clock.advance(CONSUMER_SETTLE_MS);
        await result;
        expect(h.calls).to.deep.equal([]);
    });

    it('should not stop the livestream after close', async () => {
        let streaming = false;
        const h = await makeHarness(
            { onDemand: false },
            {
                isStreaming: () => Promise.resolve(streaming),
                startLivestream: () => {
                    streaming = true;
                    return Promise.resolve('started');
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        h.recorder.close();
        await settle(h.clock, result);
        expect(await result).to.equal(undefined);
        expect(h.calls.filter(call => call.startsWith('stop'))).to.deep.equal([]);
        expect(h.warnings).to.deep.equal([]);
        expect(h.debugs).to.include(`Clip of device ${serial} failed: the adapter is stopping`);
    });

    it('should skip the clip while the station streams another device', async () => {
        for (const onDemand of [false, true]) {
            const asked: string[] = [];
            let counted = 0;
            const h = await makeHarness(
                { onDemand },
                {
                    busyWith: name => {
                        asked.push(name);
                        return Promise.resolve('OTHER');
                    },
                    isStreaming: () => Promise.resolve(false),
                    streamCounts: names => {
                        counted++;
                        return Promise.resolve(counts(names, 1));
                    },
                },
            );
            expect(await h.recorder.record(serial, 'x'), String(onDemand)).to.equal(undefined);
            expect(asked).to.deep.equal([serial]);
            expect(h.infos).to.deep.equal([`Clip of device ${serial} skipped, station busy with OTHER`]);
            expect(h.warnings).to.deep.equal([]);
            expect(h.calls).to.deep.equal([]);
            expect(h.spawned).to.have.length(0);
            expect(counted).to.equal(0);
            // The skip gives the station free again.
            expect(await h.recorder.record(serial, 'y')).to.equal(undefined);
            expect(asked).to.deep.equal([serial, serial]);
        }
    });

    it('should record normally when the station is free', async () => {
        for (const onDemand of [false, true]) {
            const asked: string[] = [];
            const h = await makeHarness(
                { onDemand },
                {
                    busyWith: name => {
                        asked.push(name);
                        return Promise.resolve(undefined);
                    },
                },
            );
            const result = h.recorder.record(serial, 'x');
            await until(() => h.spawned.length === 1);
            await h.spawned[0].succeed();
            expect(await result, String(onDemand)).to.not.equal(undefined);
            expect(asked).to.deep.equal([serial]);
            expect(h.warnings).to.deep.equal([]);
        }
    });

    it('should record only one clip of a station when two of its devices trigger in the same moment', async () => {
        for (const onDemand of [false, true]) {
            const label = `on demand ${onDemand}`;
            const streaming = new Set<string>();
            const asked: string[] = [];
            const h = await makeHarness(
                { onDemand },
                {
                    stationOf: name => (name === 'C' ? 'OTHERSTATION' : 'STATION'),
                    // The library reports the livestream only once the start command went out.
                    busyWith: name => {
                        asked.push(name);
                        return Promise.resolve(undefined);
                    },
                    isStreaming: name => Promise.resolve(streaming.has(name)),
                    startLivestream: name => {
                        h.calls.push(`start ${name}`);
                        streaming.add(name);
                        return Promise.resolve('started');
                    },
                },
            );
            const a = h.recorder.record('A', 'x');
            const b = h.recorder.record('B', 'x');
            const c = h.recorder.record('C', 'x');
            expect(await b, label).to.equal(undefined);
            expect(h.infos, label).to.deep.equal(['Clip of device B skipped, station busy with A']);
            expect(asked, label).to.deep.equal(['A', 'C']);
            await until(() => h.spawned.length === 2);
            for (const child of h.spawned) {
                await child.succeed();
            }
            await settle(h.clock, a);
            await settle(h.clock, c);
            expect(await a, label).to.not.equal(undefined);
            expect(await c, label).to.not.equal(undefined);
            expect(h.warnings, label).to.deep.equal([]);
            expect(
                h.calls.filter(call => call.startsWith('start')),
                label,
            ).to.deep.equal(onDemand ? [] : ['start A', 'start C']);
            // Boundary: once the clip of A is done, the station is free for B.
            const again = h.recorder.record('B', 'y');
            await until(() => h.spawned.length === 3);
            await h.spawned[2].succeed();
            await settle(h.clock, again);
            expect(await again, label).to.not.equal(undefined);
        }
    });

    it('should give the station free again after a clip that failed', async () => {
        let fail = true;
        const h = await makeHarness(
            { onDemand: false },
            {
                stationOf: () => 'STATION',
                busyWith: () => (fail ? Promise.reject(new Error('Device A not found')) : Promise.resolve(undefined)),
            },
        );
        expect(await h.recorder.record('A', 'x')).to.equal(undefined);
        fail = false;
        const next = h.recorder.record('B', 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        expect(await next).to.not.equal(undefined);
        expect(h.infos.filter(line => line.includes('busy'))).to.deep.equal([]);
    });

    it('should warn once when the station check fails', async () => {
        const h = await makeHarness(
            { onDemand: false },
            { busyWith: () => Promise.reject(new Error('Device S not found')) },
        );
        expect(await h.recorder.record(serial, 'x')).to.equal(undefined);
        expect(h.warnings).to.deep.equal(['Clip of device S failed: Device S not found']);
        expect(h.spawned).to.have.length(0);
    });

    it('should not start or poll anything in on-demand mode', async () => {
        let counted = 0;
        const h = await makeHarness(
            { onDemand: true },
            {
                isStreaming: () => Promise.resolve(false),
                streamCounts: names => {
                    counted++;
                    return Promise.resolve(counts(names, 0));
                },
            },
        );
        const result = h.recorder.record(serial, 'x');
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed();
        await settle(h.clock, result);
        await result;
        expect(h.calls).to.deep.equal([]);
        expect(counted).to.equal(0);
    });
});

describe('clip => pruneAllClips and removeClipFolder', () => {
    let root: string;
    let dir: string;
    let outside: string;
    const clips = (serial: string): string[] => [
        `${serial}_20261209-070001.mp4`,
        `${serial}_20261209-070002.mp4`,
        `${serial}_20261209-070003.mp4`,
    ];
    const fill = async (folder: string, names: string[]): Promise<void> => {
        await fs.mkdir(folder, { recursive: true });
        for (const name of names) {
            await fs.writeFile(path.join(folder, name), 'x');
        }
    };
    /** A link to a folder; a junction on Windows, which needs no extra rights there. */
    const link = (target: string, at: string): Promise<void> => fs.symlink(target, at, 'junction');

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'eusec-clips-'));
        dir = path.join(root, 'clips');
        outside = path.join(root, 'outside');
        await fs.mkdir(dir);
        await fill(outside, clips('L'));
    });
    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
        for (const tempDir of tempDirs.splice(0)) {
            await fs.rm(tempDir, { recursive: true, force: true });
        }
    });

    it('should apply the keep setting to the folder of every device, also one no longer listed', async () => {
        await fill(path.join(dir, 'A'), clips('A'));
        await fill(path.join(dir, 'GONE'), clips('GONE'));
        await pruneAllClips(dir, 1, () => undefined);
        expect(await fs.readdir(path.join(dir, 'A'))).to.deep.equal(['A_20261209-070003.mp4']);
        expect(await fs.readdir(path.join(dir, 'GONE'))).to.deep.equal(['GONE_20261209-070003.mp4']);
    });

    it('should leave folders and files alone that are not named like a serial number or a clip', async () => {
        await fill(path.join(dir, 'not-a-serial'), clips('not-a-serial'));
        await fill(path.join(dir, 'A'.repeat(33)), clips('A'.repeat(33)));
        await fill(path.join(dir, 'B'), [...clips('OTHER'), 'notes.txt']);
        await fs.writeFile(path.join(dir, 'C'), 'a file, not a folder');
        await pruneAllClips(dir, 1, () => undefined);
        expect(await fs.readdir(path.join(dir, 'not-a-serial'))).to.have.length(3);
        expect(await fs.readdir(path.join(dir, 'A'.repeat(33)))).to.have.length(3);
        expect(await fs.readdir(path.join(dir, 'B'))).to.have.length(4);
        expect(await fs.readFile(path.join(dir, 'C'), 'utf8')).to.equal('a file, not a folder');
    });

    it('should not follow a link named like a serial number', async () => {
        await link(outside, path.join(dir, 'L'));
        await pruneAllClips(dir, 1, () => undefined);
        expect((await fs.readdir(outside)).sort()).to.deep.equal(clips('L'));
    });

    it('should do nothing without a clip folder and log other read errors at debug level', async () => {
        const debug: string[] = [];
        await pruneAllClips(path.join(root, 'missing'), 1, message => debug.push(message));
        expect(debug).to.deep.equal([]);
        await fs.writeFile(path.join(root, 'file'), 'x');
        await pruneAllClips(path.join(root, 'file'), 1, message => debug.push(message));
        expect(debug).to.have.length(1);
        expect(debug[0]).to.include('Cannot clean up the clips');
    });

    it('should delete the clip folder of a removed device and nothing else', async () => {
        await fill(path.join(dir, 'A'), clips('A'));
        await fill(path.join(dir, 'B'), clips('B'));
        const debug: string[] = [];
        const warn: string[] = [];
        const log = { debug: (m: string) => debug.push(m), warn: (m: string) => warn.push(m) };
        await removeClipFolder(dir, 'A', log);
        expect(await fs.readdir(dir)).to.deep.equal(['B']);
        // A device that never had a clip has no folder: no message either.
        await removeClipFolder(dir, 'NOCLIPS', log);
        expect(debug).to.deep.equal([]);
        expect(warn).to.deep.equal([]);
    });

    it('should refuse a serial number that is not one, without deleting anything', async () => {
        await fill(path.join(dir, 'A'), clips('A'));
        const debug: string[] = [];
        const values = ['', '.', '..', '../outside', 'A/..', 'A'.repeat(33), undefined, null, 42];
        for (const serial of values) {
            await removeClipFolder(dir, serial, { debug: m => debug.push(m), warn: () => undefined });
        }
        expect(debug).to.have.length(values.length);
        expect(await fs.readdir(dir)).to.deep.equal(['A']);
        expect((await fs.readdir(outside)).sort()).to.deep.equal(clips('L'));
    });

    it('should remove a link named like the serial number, not what it points to', async () => {
        await link(outside, path.join(dir, 'L'));
        const warn: string[] = [];
        await removeClipFolder(dir, 'L', { debug: () => undefined, warn: m => warn.push(m) });
        expect(warn).to.deep.equal([]);
        expect(await fs.readdir(dir)).to.deep.equal([]);
        expect((await fs.readdir(outside)).sort()).to.deep.equal(clips('L'));
    });

    (posix ? it : it.skip)('should create the clip folder for the owner only', async () => {
        const created = path.join(root, 'new', 'clips');
        await protectClipFolder(created, () => undefined);
        expect((await fs.stat(created)).mode & 0o777).to.equal(0o700);
    });

    (posix ? it : it.skip)('should take the rights of others from an existing clip folder', async () => {
        await fs.chmod(dir, 0o755);
        await protectClipFolder(dir, () => undefined);
        expect((await fs.stat(dir)).mode & 0o777).to.equal(0o700);
        expect(await fs.readdir(dir)).to.deep.equal([]);
    });

    (posix ? it : it.skip)(
        'should create a missing clip folder for the owner only when a clip is recorded',
        async () => {
            const h = await makeHarness();
            await fs.rm(h.dir, { recursive: true });
            const result = h.recorder.record('A', 'x');
            await until(() => h.spawned.length === 1);
            await h.spawned[0].succeed();
            expect(await result).to.not.equal(undefined);
            expect((await fs.stat(h.dir)).mode & 0o777).to.equal(0o700);
            expect((await fs.stat(path.join(h.dir, 'A'))).mode & 0o777).to.equal(0o700);
        },
    );

    it('should create the clip folder on every platform and not throw when it cannot', async () => {
        const created = path.join(root, 'new', 'clips');
        const debug: string[] = [];
        await protectClipFolder(created, message => debug.push(message));
        expect((await fs.stat(created)).isDirectory()).to.equal(true);
        expect(debug).to.deep.equal([]);
        // Below a file no folder can be created.
        await fs.writeFile(path.join(root, 'file'), 'x');
        await protectClipFolder(path.join(root, 'file', 'clips'), message => debug.push(message));
        expect(debug).to.have.length(1);
        expect(debug[0]).to.include('Cannot restrict the access to the clip folder');
    });
});

describe('clip => pruneClips', () => {
    let dir: string;
    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eusec-prune-'));
    });
    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it('should keep the newest clips and delete partial files, nothing else', async () => {
        const names = [
            'S_20261209-070001.mp4',
            'S_20261209-070002.mp4',
            'S_20261209-070003.mp4',
            'S_20261209-070004.mp4.part',
            'OTHER_20261209-070000.mp4',
            'notes.txt',
        ];
        for (const name of names) {
            await fs.writeFile(path.join(dir, name), 'x');
        }
        await makeOld(path.join(dir, 'S_20261209-070004.mp4.part'));
        await pruneClips(dir, 'S', 2, () => undefined);
        expect((await fs.readdir(dir)).sort()).to.deep.equal([
            'OTHER_20261209-070000.mp4',
            'S_20261209-070002.mp4',
            'S_20261209-070003.mp4',
            'notes.txt',
        ]);
    });

    it('should keep young partial and raw files, they may belong to a recording still running', async () => {
        // A clip and a HomeBase recording of one camera can run at the same time; the one that ends
        // first must not delete the files of the other.
        const young = ['S_20261209-070004.mp4.part', 'S_20261209-070005.mp4.video', 'S_20261209-070005.mp4.audio'];
        for (const name of young) {
            await fs.writeFile(path.join(dir, name), 'x');
        }
        const almostOld = new Date(Date.now() - LEFTOVER_AGE_MS + 60_000);
        await fs.utimes(path.join(dir, young[0]), almostOld, almostOld);
        await pruneClips(dir, 'S', 1, () => undefined);
        expect((await fs.readdir(dir)).sort()).to.deep.equal([...young].sort());
    });

    it('should keep the protected clip even when its name is the oldest', async () => {
        for (const name of ['S_20261209-070001.mp4', 'S_20261209-070002.mp4']) {
            await fs.writeFile(path.join(dir, name), 'x');
        }
        await pruneClips(dir, 'S', 1, () => undefined, 'S_20261209-070001.mp4');
        expect(await fs.readdir(dir)).to.deep.equal(['S_20261209-070001.mp4']);
    });

    it('should log at debug level and not throw when the folder is missing', async () => {
        const debug: string[] = [];
        await pruneClips(path.join(dir, 'missing'), 'S', 2, message => debug.push(message));
        expect(debug).to.have.length(1);
        expect(debug[0]).to.include('Cannot clean up the clips of device S');
    });
});
