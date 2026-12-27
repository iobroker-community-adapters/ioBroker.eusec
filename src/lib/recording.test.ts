import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { expect } from 'chai';
import { AudioCodec, DeviceType } from 'eufy-security-client';

import { FakeClock, FakeProcess, flushAll, until } from './clip.test';
import { selectClipsToDelete } from './clip';
import {
    CONNECT_MS,
    FINISH_DRAIN_MS,
    FIRST_ANSWER_MS,
    MAX_RECORDING_BYTES,
    RETRY_MS,
    RecordingDownloader,
    SEEN_LIMIT,
    TRANSFER_MS,
    type RecordingDevice,
    type RecordingEvents,
    RECORDING_WAIT,
    buildMuxArgs,
    detectionClipSource,
    mp4Duration,
    readMp4Duration,
    recordingFileName,
    recordingPathOf,
    recordingWaitMs,
} from './recording';

const PATH = '/zx/hdd_data1/Camera06/202612/20261210082348/20261210082348.zxvideo';

/** A moov box holding only an mvhd box of the given version, as ffmpeg's faststart writes it first. */
export const mp4WithDuration = (seconds: number, version: 0 | 1 = 0, timescale = 1000): Buffer => {
    const body = Buffer.alloc(version === 0 ? 100 : 112);
    body[0] = version;
    if (version === 0) {
        body.writeUInt32BE(timescale, 12);
        body.writeUInt32BE(seconds * timescale, 16);
    } else {
        body.writeUInt32BE(timescale, 20);
        body.writeBigUInt64BE(BigInt(seconds * timescale), 24);
    }
    const mvhd = Buffer.concat([Buffer.alloc(4), Buffer.from('mvhd'), body]);
    mvhd.writeUInt32BE(mvhd.length, 0);
    const moov = Buffer.concat([Buffer.alloc(4), Buffer.from('moov'), mvhd]);
    moov.writeUInt32BE(moov.length, 0);
    return moov;
};

describe('recording => recordingWaitMs', () => {
    it('should wait the clip length plus the margin', () => {
        expect(recordingWaitMs(20)).to.equal(35_000);
        expect(recordingWaitMs(60)).to.equal(75_000);
        expect(recordingWaitMs(120)).to.equal(135_000);
    });

    it('should clamp to the limits, exactly at the edges', () => {
        expect(recordingWaitMs(15)).to.equal(RECORDING_WAIT.min);
        expect(recordingWaitMs(14)).to.equal(RECORDING_WAIT.min);
        expect(recordingWaitMs(5)).to.equal(RECORDING_WAIT.min);
        expect(recordingWaitMs(165)).to.equal(RECORDING_WAIT.max);
        expect(recordingWaitMs(166)).to.equal(RECORDING_WAIT.max);
        expect(recordingWaitMs(100_000)).to.equal(RECORDING_WAIT.max);
    });

    it('should fall back to 90 s for unusable values', () => {
        const values: unknown[] = [undefined, null, 0, -5, NaN, Infinity, '60', true, {}];
        for (const value of values) {
            expect(recordingWaitMs(value), String(value)).to.equal(RECORDING_WAIT.fallback);
        }
    });
});

describe('recording => recordingPathOf', () => {
    it('should return a recording path', () => {
        expect(recordingPathOf({ file_path: PATH })).to.equal(PATH);
    });

    it('should ignore pushes without a recording path', () => {
        for (const value of [undefined, null, '', 42, '/userdata/push/Camera_06.jpg', `${PATH}.tmp`]) {
            expect(recordingPathOf({ file_path: value }), String(value)).to.equal(undefined);
        }
        expect(recordingPathOf({})).to.equal(undefined);
    });

    it('should refuse paths that are not plain absolute paths, it sends them to the station', () => {
        for (const value of [
            '20261210082348.zxvideo',
            'zx/hdd_data1/20261210082348.zxvideo',
            '/zx/../etc/20261210082348.zxvideo',
            '/zx/hdd_data1/a b.zxvideo',
            '/zx/hdd_data1/a\n.zxvideo',
            '/zx/hdd_data1/a;rm.zxvideo',
            '/.zxvideo',
            `/${'a'.repeat(250)}.zxvideo`,
        ]) {
            expect(recordingPathOf({ file_path: value }), value).to.equal(undefined);
        }
        expect(recordingPathOf({ file_path: `/${'a'.repeat(247)}.zxvideo` })).to.have.length(256);
        expect(recordingPathOf({ file_path: '/zx/hdd_data1/x..y.zxvideo' })).to.equal('/zx/hdd_data1/x..y.zxvideo');
    });
});

describe('recording => recordingFileName', () => {
    const now = new Date(2026, 11, 10, 9, 0, 0);

    it('should name the clip after the recording time', () => {
        expect(recordingFileName('CAM', PATH, now)).to.equal('CAM_20261210-082348.mp4');
    });

    it('should fall back to now without a valid 14-digit stamp', () => {
        for (const value of [
            '/zx/hdd_data1/Camera06/202612/x/x.zxvideo',
            '/zx/hdd_data1/Camera06/202612/20261310082348/20261310082348.zxvideo',
            '/zx/hdd_data1/Camera06/202612/20261210256000/20261210256000.zxvideo',
            '/zx/hdd_data1/Camera06/202612/20261210082348/20261210082348.mp4',
            '',
        ]) {
            expect(recordingFileName('CAM', value, now), value).to.equal('CAM_20261210-090000.mp4');
        }
    });

    it('should give names the clip pruning recognises', () => {
        const names = ['CAM_20261210-082348.mp4', recordingFileName('CAM', PATH.replace(/082348/g, '082400'), now)];
        expect(selectClipsToDelete(names, 'CAM', 1)).to.deep.equal(['CAM_20261210-082348.mp4']);
    });
});

describe('recording => detectionClipSource', () => {
    it('should use the recording for a camera on a HomeBase 3, livestream or not', () => {
        expect(detectionClipSource(DeviceType.HB3, true)).to.equal('recording');
        expect(detectionClipSource(DeviceType.HB3, false)).to.equal('recording');
    });

    it('should use a livestream clip on every other station, if the camera has a livestream', () => {
        expect(detectionClipSource(DeviceType.STATION, true)).to.equal('livestream');
        expect(detectionClipSource(DeviceType.CAMERA2C, true)).to.equal('livestream');
        expect(detectionClipSource(-1, true)).to.equal('livestream');
        expect(detectionClipSource(DeviceType.STATION, false)).to.equal(undefined);
    });
});

describe('recording => buildMuxArgs', () => {
    it('should copy H.264 video and AAC audio into an MP4', () => {
        expect(buildMuxArgs({ video: 'v', audio: 'a', h265: false, fps: 15, output: 'o.mp4.part' })).to.deep.equal([
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'h264',
            '-r',
            '15',
            '-i',
            'v',
            '-f',
            'aac',
            '-i',
            'a',
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            '-f',
            'mp4',
            '-y',
            'o.mp4.part',
        ]);
    });

    it('should read H.265, leave audio out when there is none and default to 15 fps', () => {
        const args = buildMuxArgs({ video: 'v', h265: true, output: 'o' });
        expect(args.slice(3, 9)).to.deep.equal(['-f', 'hevc', '-r', '15', '-i', 'v']);
        expect(args).to.not.include('aac');
        for (const fps of [0, -1, NaN, Infinity]) {
            expect(buildMuxArgs({ video: 'v', h265: false, fps, output: 'o' })[6], String(fps)).to.equal('15');
        }
        expect(buildMuxArgs({ video: 'v', h265: false, fps: 25, output: 'o' })[6]).to.equal('25');
    });
});

describe('recording => buildMuxArgs frame rate', () => {
    const fpsOf = (fps: number | undefined): string => {
        const args = buildMuxArgs({ video: 'v', h265: false, fps, output: 'o' });
        return args[args.indexOf('-r') + 1];
    };

    it('should keep a frame rate from 1 to 60', () => {
        expect(fpsOf(1)).to.equal('1');
        expect(fpsOf(25)).to.equal('25');
        expect(fpsOf(60)).to.equal('60');
    });

    it('should fall back to 15 for anything else', () => {
        for (const fps of [undefined, 0, 0.5, -15, 61, 1e9, NaN, Infinity]) {
            expect(fpsOf(fps), String(fps)).to.equal('15');
        }
    });
});

describe('recording => mp4Duration', () => {
    it('should read the duration of version 0 and version 1 headers', () => {
        expect(mp4Duration(mp4WithDuration(17))).to.equal(17);
        expect(mp4Duration(mp4WithDuration(17, 1))).to.equal(17);
        expect(mp4Duration(mp4WithDuration(15, 0, 90_000))).to.equal(15);
    });

    it('should return undefined for data without a usable header', () => {
        expect(mp4Duration(Buffer.alloc(0))).to.equal(undefined);
        expect(mp4Duration(Buffer.from('mp4 data'))).to.equal(undefined);
        expect(mp4Duration(mp4WithDuration(17).subarray(0, 30))).to.equal(undefined);
        expect(mp4Duration(mp4WithDuration(17, 0, 0))).to.equal(undefined);
    });
});

describe('recording => readMp4Duration', () => {
    let dir: string;
    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eusec-dur-'));
    });
    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it('should read the header from the start of the file', async () => {
        const file = path.join(dir, 'a.mp4');
        await fs.writeFile(file, Buffer.concat([mp4WithDuration(17), Buffer.alloc(200_000)]));
        expect(await readMp4Duration(file)).to.equal(17);
    });

    it('should not search beyond the first 64 KB', async () => {
        const file = path.join(dir, 'b.mp4');
        await fs.writeFile(file, Buffer.concat([Buffer.alloc(70_000), mp4WithDuration(17)]));
        expect(await readMp4Duration(file)).to.equal(undefined);
    });

    it('should give undefined for a file that cannot be read', async () => {
        expect(await readMp4Duration(path.join(dir, 'missing.mp4'))).to.equal(undefined);
        expect(await readMp4Duration(dir)).to.equal(undefined);
    });
});

const STATION = 'T8030P0000000000';

class FakeStation {
    public connected = true;
    public connects = 0;
    public cancels = 0;
    public downloads: string[] = [];
    public startError: Error | undefined;
    public getSerial(): string {
        return STATION;
    }
    public isConnected(): boolean {
        return this.connected;
    }
    public connect(): Promise<void> {
        this.connects++;
        return Promise.resolve();
    }
    public startDownload(_device: RecordingDevice, filePath: string): Promise<void> {
        this.downloads.push(filePath);
        return this.startError ? Promise.reject(this.startError) : Promise.resolve();
    }
    public cancelDownload(): void {
        this.cancels++;
    }
}

const camera = (serial: string): RecordingDevice => ({ getSerial: () => serial, getStationSerial: () => STATION });

interface RecordingHarness {
    downloader: RecordingDownloader;
    clock: FakeClock;
    events: EventEmitter;
    station: FakeStation;
    spawned: FakeProcess[];
    published: { serial: string; file: string }[];
    logs: { debug: string[]; info: string[]; warn: string[] };
    dir: string;
    /** Set publishError to make publish() reject. */
    control: { publishError?: Error };
}

/** An EventEmitter takes listeners with any arguments, the interface only never[]: adapt it. */
const asRecordingEvents = (emitter: EventEmitter): RecordingEvents => ({
    on: (event, listener) => emitter.on(event, listener as (...args: unknown[]) => void),
    off: (event, listener) => emitter.off(event, listener as (...args: unknown[]) => void),
});

const harnesses: RecordingHarness[] = [];

const createHarness = async (clipLength: unknown = 20, keep = 10, maxBytes?: number): Promise<RecordingHarness> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eusec-recording-'));
    const clock = new FakeClock();
    const events = new EventEmitter();
    const station = new FakeStation();
    const spawned: FakeProcess[] = [];
    const published: { serial: string; file: string }[] = [];
    const logs = { debug: [] as string[], info: [] as string[], warn: [] as string[] };
    const control: RecordingHarness['control'] = {};
    const downloader = new RecordingDownloader(
        {
            getDevice: serial => Promise.resolve(camera(serial)),
            getStation: () => Promise.resolve(station),
            clipLength: () => Promise.resolve(clipLength),
            events: asRecordingEvents(events),
            publish: (serial, file) => {
                if (control.publishError) {
                    return Promise.reject(control.publishError);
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
            now: () => new Date(2026, 11, 10, 9, 0, 0),
            log: {
                debug: m => logs.debug.push(m),
                info: m => logs.info.push(m),
                warn: m => logs.warn.push(m),
            },
        },
        { dir, ffmpeg: 'ffmpeg', keep, maxBytes },
    );
    const harness = { downloader, clock, events, station, spawned, published, logs, dir, control };
    harnesses.push(harness);
    return harness;
};

/** The station's answer to the download request. */
const answer = (h: RecordingHarness, code: number): void => {
    h.events.emit('station command result', h.station, { command_type: 1024, return_code: code });
};

/**
 * Advances the clock to the next download request and waits for it: the clip folder is created on
 * the thread pool before the request goes out.
 */
const request = async (h: RecordingHarness, ms = 35_000): Promise<void> => {
    const count = h.station.downloads.length + 1;
    await h.clock.advance(ms);
    await until(() => h.station.downloads.length >= count);
};

/** Files in the camera's clip folder once the cleanup after a download is through. */
const settledFiles = async (h: RecordingHarness, expected: string[]): Promise<string[]> => {
    let names: string[] = [];
    for (let i = 0; i < 50; i++) {
        names = await fs.readdir(path.join(h.dir, 'CAM'));
        if (names.length === expected.length) {
            break;
        }
        await flushAll();
    }
    return names;
};

/** The station sends a recording and ends the download. */
const send = (
    h: RecordingHarness,
    serial: string,
    video = Buffer.from('video'),
    audio = Buffer.from('audio'),
    meta: { videoCodec: number; audioCodec?: number; videoFPS: number } = { videoCodec: 0, videoFPS: 15 },
): void => {
    const videoStream = new PassThrough();
    const audioStream = new PassThrough();
    h.events.emit('station download start', h.station, camera(serial), meta, videoStream, audioStream);
    videoStream.write(video);
    audioStream.write(audio);
    h.events.emit('station download finish', h.station, camera(serial));
};

describe('recording => RecordingDownloader', () => {
    afterEach(async () => {
        for (const h of harnesses.splice(0)) {
            h.downloader.close();
            await fs.rm(h.dir, { recursive: true, force: true });
        }
    });

    it('should download after the wait, mux, publish and log the length', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await h.clock.advance(34_999);
        expect(h.station.downloads).to.deep.equal([]);
        await request(h, 1);
        expect(h.station.downloads).to.deep.equal([PATH]);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        expect(h.spawned[0].args).to.include('h264');
        expect(h.spawned[0].args).to.include('aac');
        // The raw files are complete and closed when ffmpeg reads them.
        const [video, audio] = h.spawned[0].args.flatMap((arg, i, args) => (arg === '-i' ? [args[i + 1]] : []));
        expect(await fs.readFile(video, 'latin1')).to.equal('video');
        expect(await fs.readFile(audio, 'latin1')).to.equal('audio');
        await h.spawned[0].succeed(mp4WithDuration(17));
        await until(() => h.published.length === 1);
        const file = path.join(h.dir, 'CAM', 'CAM_20261210-082348.mp4');
        expect(h.published).to.deep.equal([{ serial: 'CAM', file }]);
        expect(await settledFiles(h, ['CAM_20261210-082348.mp4'])).to.deep.equal(['CAM_20261210-082348.mp4']);
        expect(h.logs.info.some(l => l.includes('saved') && l.includes('17 s long') && l.includes('35 s'))).to.equal(
            true,
        );
        expect(h.logs.warn).to.deep.equal([]);
    });

    (process.platform === 'win32' ? it.skip : it)(
        'should create the camera folder for the owner only, like the clip recorder',
        async () => {
            const h = await createHarness(20);
            h.downloader.schedule('CAM', PATH);
            await request(h);
            expect((await fs.stat(path.join(h.dir, 'CAM'))).mode & 0o777).to.equal(0o700);
        },
    );

    it('should mux H.265 without audio when the recording has none', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM', Buffer.from('video'), Buffer.alloc(0), { videoCodec: 1, videoFPS: 20 });
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        expect(h.spawned[0].args).to.include('hevc');
        expect(h.spawned[0].args).to.not.include('aac');
        expect(h.spawned[0].args).to.include('20');
    });

    it('should convert the sound of a recording with AAC-ELD audio', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM', undefined, undefined, { videoCodec: 1, audioCodec: AudioCodec.AAC_ELD, videoFPS: 15 });
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        expect(h.spawned[0].args).to.include('libfdk_aac');
        const audio = h.spawned[0].args.filter((_arg, i, args) => args[i - 1] === '-i')[1];
        expect((await fs.readFile(audio)).subarray(0, 4).toString('hex'), 'wrapped').to.equal('1a45dfa3');
    });

    it('should save a recording without its sound when that cannot be converted', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM', undefined, undefined, { videoCodec: 1, audioCodec: AudioCodec.AAC_ELD, videoFPS: 15 });
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].fail('Unknown decoder');
        await until(() => h.spawned.length === 2);
        expect(h.spawned[1].args.filter(arg => arg === '-i')).to.have.lengthOf(1);
        await h.spawned[1].succeed(mp4WithDuration(17));
        await until(() => h.published.length === 1);
        expect(h.logs.warn).to.have.lengthOf(1);
        expect(h.logs.warn[0]).to.include('saved without');
    });

    it('should warn and publish nothing for an error answer', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, -104);
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('-104');
        expect(h.published).to.deep.equal([]);
        expect(h.spawned).to.deep.equal([]);
    });

    it('should cancel and warn without an answer within 30 s', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        await h.clock.advance(FIRST_ANSWER_MS - 1);
        expect(h.logs.warn).to.deep.equal([]);
        await h.clock.advance(1);
        await until(() => h.logs.warn.length === 1);
        expect(h.station.cancels).to.equal(1);
        expect(h.logs.warn[0]).to.include('no answer');
    });

    it('should cancel and warn when the download does not end within 180 s', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        h.events.emit(
            'station download start',
            h.station,
            camera('CAM'),
            { videoCodec: 0, videoFPS: 15 },
            new PassThrough(),
            new PassThrough(),
        );
        await h.clock.advance(TRANSFER_MS);
        await until(() => h.logs.warn.length === 1);
        expect(h.station.cancels).to.equal(1);
        expect(h.logs.warn[0]).to.include('no end of the download');
        expect(h.published).to.deep.equal([]);
    });

    it('should give the whole download 180 s from the accepted request, not again from its start', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        await h.clock.advance(100_000);
        h.events.emit(
            'station download start',
            h.station,
            camera('CAM'),
            { videoCodec: 0, videoFPS: 15 },
            new PassThrough(),
            new PassThrough(),
        );
        await h.clock.advance(TRANSFER_MS - 100_000);
        await until(() => h.logs.warn.length === 1);
        expect(h.station.cancels).to.equal(1);
        expect(h.logs.warn[0]).to.include('no end of the download within 180 s');
    });

    it('should save a recording of exactly the size limit', async () => {
        const h = await createHarness(20, 10, 10);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM', Buffer.from('vvvvvv'), Buffer.from('aaaa'));
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed(mp4WithDuration(17));
        await until(() => h.published.length === 1);
        expect(h.station.cancels).to.equal(0);
        expect(h.logs.warn).to.deep.equal([]);
        expect(await settledFiles(h, ['CAM_20261210-082348.mp4'])).to.deep.equal(['CAM_20261210-082348.mp4']);
    });

    it('should cancel a recording one byte beyond the size limit and leave no files', async () => {
        const h = await createHarness(20, 10, 10);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM', Buffer.from('vvvvvv'), Buffer.from('aaaaa'));
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('larger than');
        expect(h.station.cancels).to.equal(1);
        await h.clock.advance(FINISH_DRAIN_MS);
        expect(h.spawned).to.deep.equal([]);
        expect(h.published).to.deep.equal([]);
        expect(await settledFiles(h, [])).to.deep.equal([]);
    });

    it('should name the real size limit in the warning', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        const videoStream = new PassThrough();
        h.events.emit(
            'station download start',
            h.station,
            camera('CAM'),
            { videoCodec: 0, videoFPS: 15 },
            videoStream,
            new PassThrough(),
        );
        // One chunk beyond the limit is refused before anything of it is written.
        videoStream.write(Buffer.alloc(MAX_RECORDING_BYTES + 1));
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('larger than 128 MB');
        expect(await settledFiles(h, [])).to.deep.equal([]);
    });

    it('should cancel the download and leave no files when a raw file cannot be written', async () => {
        const h = await createHarness(20);
        // A directory in place of the raw video file makes opening it fail.
        const blocked = path.join(h.dir, 'CAM', 'CAM_20261210-082348.mp4.video');
        await fs.mkdir(blocked, { recursive: true });
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        const videoStream = new PassThrough();
        const audioStream = new PassThrough();
        h.events.emit(
            'station download start',
            h.station,
            camera('CAM'),
            { videoCodec: 0, videoFPS: 15 },
            videoStream,
            audioStream,
        );
        videoStream.write(Buffer.from('video'));
        audioStream.write(Buffer.from('audio'));
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('failed');
        expect(h.station.cancels).to.equal(1);
        // Chunks after the failure are dropped.
        videoStream.write(Buffer.from('more'));
        h.events.emit('station download finish', h.station, camera('CAM'));
        await h.clock.advance(FINISH_DRAIN_MS);
        expect(h.spawned).to.deep.equal([]);
        expect(h.published).to.deep.equal([]);
        // Only the directory stays; the raw audio file is gone.
        expect(await settledFiles(h, ['CAM_20261210-082348.mp4.video'])).to.deep.equal([
            'CAM_20261210-082348.mp4.video',
        ]);
    });

    it('should delete the raw files of a download cut off by close', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        const videoStream = new PassThrough();
        const audioStream = new PassThrough();
        h.events.emit(
            'station download start',
            h.station,
            camera('CAM'),
            { videoCodec: 0, videoFPS: 15 },
            videoStream,
            audioStream,
        );
        videoStream.write(Buffer.from('video'));
        audioStream.write(Buffer.from('audio'));
        expect(
            await settledFiles(h, ['CAM_20261210-082348.mp4.audio', 'CAM_20261210-082348.mp4.video']),
            'written while the download runs',
        ).to.deep.equal(['CAM_20261210-082348.mp4.audio', 'CAM_20261210-082348.mp4.video']);
        h.downloader.close();
        await until(() => h.logs.debug.some(l => l.includes('stopping')));
        expect(h.station.cancels).to.equal(1);
        expect(await settledFiles(h, [])).to.deep.equal([]);
        expect(h.logs.warn).to.deep.equal([]);
        expect(h.spawned).to.deep.equal([]);
    });

    it('should refuse a serial number that is not one', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('../CAM', PATH);
        await h.clock.advance(RECORDING_WAIT.max);
        expect(h.station.downloads).to.deep.equal([]);
        expect(h.logs.warn).to.deep.equal(['No recording of device "../CAM": not a valid serial number']);
    });

    it('should keep a recording whose name sorts before a newer clip', async () => {
        const h = await createHarness(20, 1);
        await fs.mkdir(path.join(h.dir, 'CAM'), { recursive: true });
        await fs.writeFile(path.join(h.dir, 'CAM', 'CAM_20261210-082400.mp4'), 'x');
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed(mp4WithDuration(17));
        await until(() => h.published.length === 1);
        // The pruning runs after the publish.
        let names: string[] = [];
        for (let i = 0; i < 50 && (names = await fs.readdir(path.join(h.dir, 'CAM'))).length !== 1; i++) {
            await flushAll();
        }
        expect(names).to.deep.equal(['CAM_20261210-082348.mp4']);
    });

    it('should ignore answers and downloads of other stations and cameras', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        h.events.emit(
            'station command result',
            { getSerial: () => 'OTHER' },
            { command_type: 1024, return_code: -104 },
        );
        h.events.emit('station command result', h.station, { command_type: 1103, return_code: -104 });
        send(h, 'OTHERCAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        expect(h.spawned).to.deep.equal([]);
        expect(h.logs.warn).to.deep.equal([]);
    });

    it('should leave no file and keep clip_path when ffmpeg fails', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].fail('Invalid data found when processing input');
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('Invalid data found');
        expect(await settledFiles(h, [])).to.deep.equal([]);
        expect(h.published).to.deep.equal([]);
    });

    it('should report a saved recording as saved when a raw file cannot be deleted', async () => {
        const h = await createHarness(20);
        // A directory in place of the raw audio file makes its delete fail, as a virus scanner
        // holding the file does on Windows (EBUSY, EPERM).
        const blocked = path.join(h.dir, 'CAM', 'CAM_20261210-082348.mp4.audio');
        await fs.mkdir(blocked, { recursive: true });
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM', Buffer.from('video'), Buffer.alloc(0));
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed(mp4WithDuration(17));
        await until(() => h.logs.info.length === 1);
        const file = path.join(h.dir, 'CAM', 'CAM_20261210-082348.mp4');
        expect(h.published).to.deep.equal([{ serial: 'CAM', file }]);
        expect(h.logs.info[0]).to.include('saved');
        expect(h.logs.warn).to.deep.equal([]);
        await until(() => h.logs.debug.some(l => l.startsWith(`Cannot delete ${blocked}`)));
        expect(h.logs.debug.some(l => l.startsWith(`Cannot delete ${blocked}`))).to.equal(true);
        expect(existsSync(file)).to.equal(true);
    });

    it('should keep a saved recording and prune when clip_path cannot be written', async () => {
        const h = await createHarness(20, 1);
        h.control.publishError = new Error('Object eusec.0.T8030P0000000000.cameras.CAM.clip_path not found');
        await fs.mkdir(path.join(h.dir, 'CAM'), { recursive: true });
        await fs.writeFile(path.join(h.dir, 'CAM', 'CAM_20261210-080000.mp4'), 'older clip');
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed(mp4WithDuration(17));
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('saved to');
        expect(h.logs.warn[0]).to.include('17 s long');
        expect(h.logs.warn[0]).to.include('clip_path was not written: Object');
        expect(h.logs.warn[0]).to.not.include('failed');
        expect(h.logs.info).to.deep.equal([]);
        // The older clip goes, keep is 1; the saved recording stays.
        expect(await settledFiles(h, ['CAM_20261210-082348.mp4'])).to.deep.equal(['CAM_20261210-082348.mp4']);
    });

    it('should warn when the HomeBase sends no video', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM', Buffer.alloc(0), Buffer.alloc(0));
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('no video');
        expect(h.spawned).to.deep.equal([]);
    });

    it('should connect a disconnected station and warn when it stays disconnected', async () => {
        const h = await createHarness(20);
        h.station.connected = false;
        h.downloader.schedule('CAM', PATH);
        await h.clock.advance(35_000);
        expect(h.station.connects).to.equal(1);
        await h.clock.advance(CONNECT_MS);
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('not connected');
        expect(h.station.downloads).to.deep.equal([]);
    });

    it('should warn when the library refuses the request', async () => {
        const h = await createHarness(20);
        h.station.startError = new Error('cannot send the HomeBase 3 download command: x');
        h.downloader.schedule('CAM', PATH);
        await request(h);
        await until(() => h.logs.warn.length === 1);
        expect(h.logs.warn[0]).to.include('cannot send the HomeBase 3 download command');
    });

    it('should drop a waiting download on close', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        h.downloader.close();
        await h.clock.advance(200_000);
        expect(h.station.downloads).to.deep.equal([]);
        expect(h.clock.pending).to.equal(0);
    });

    it('should cancel a running download on close without a warning', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        h.downloader.close();
        await until(() => h.logs.debug.some(l => l.includes('stopping')));
        expect(h.station.cancels).to.equal(1);
        expect(h.logs.warn).to.deep.equal([]);
        expect(h.published).to.deep.equal([]);
    });

    it('should end ffmpeg on close', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        h.downloader.close();
        expect(h.spawned[0].signals).to.deep.equal(['SIGTERM']);
        await until(() => h.logs.debug.some(l => l.includes('failed')));
        expect(h.logs.warn).to.deep.equal([]);
        expect(existsSync(path.join(h.dir, 'CAM', 'CAM_20261210-082348.mp4'))).to.equal(false);
    });

    it('should start no download when the adapter stops while the station is looked up', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await h.clock.advance(34_999);
        let release: (() => void) | undefined;
        h.station.connect = (): Promise<void> => new Promise(resolve => (release = resolve));
        h.station.connected = false;
        await h.clock.advance(1);
        await until(() => release !== undefined);
        h.downloader.close();
        h.station.connected = true;
        release?.();
        await flushAll();
        expect(h.station.downloads).to.deep.equal([]);
        expect(h.events.eventNames()).to.deep.equal([]);
        expect(h.logs.warn).to.deep.equal([]);
    });

    it('should kill a hanging ffmpeg, warn once and leave no files', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        // This ffmpeg ignores SIGTERM and never closes.
        h.spawned[0].kill = (signal = 'SIGTERM'): boolean => {
            h.spawned[0].signals.push(signal);
            return true;
        };
        await h.clock.advance(60_000);
        expect(h.spawned[0].signals).to.deep.equal(['SIGTERM']);
        await h.clock.advance(5_000);
        await until(() => h.logs.warn.length === 1);
        expect(h.spawned[0].signals).to.deep.equal(['SIGTERM', 'SIGKILL']);
        expect(h.logs.warn[0]).to.include('did not finish within 60 seconds');
        expect(h.published).to.deep.equal([]);
        expect(await settledFiles(h, [])).to.deep.equal([]);
    });

    const PATH2 = PATH.replace(/082348/g, '082400');

    it('should download a path named by two pushes once', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        expect(h.station.downloads).to.deep.equal([PATH]);
        expect(h.logs.debug.some(l => l.includes('already'))).to.equal(true);
    });

    it('should download two recordings of one station one after the other', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        h.downloader.schedule('CAM2', PATH2);
        await request(h);
        expect(h.station.downloads).to.deep.equal([PATH]);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed(mp4WithDuration(17));
        await until(() => h.station.downloads.length === 2);
        expect(h.station.downloads).to.deep.equal([PATH, PATH2]);
    });

    it('should go on with the queue after a failed download', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        h.downloader.schedule('CAM2', PATH2);
        await request(h);
        answer(h, -104);
        await until(() => h.station.downloads.length === 2);
        expect(h.station.downloads).to.deep.equal([PATH, PATH2]);
    });

    it('should ask once more 30 s after -111, then succeed', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, -111);
        await until(() => h.logs.debug.some(l => l.includes('asking again')));
        await h.clock.advance(RETRY_MS - 1);
        expect(h.station.downloads).to.deep.equal([PATH]);
        await request(h, 1);
        expect(h.station.downloads).to.deep.equal([PATH, PATH]);
        answer(h, 0);
        send(h, 'CAM');
        await h.clock.advance(FINISH_DRAIN_MS);
        await until(() => h.spawned.length === 1);
        await h.spawned[0].succeed(mp4WithDuration(17));
        await until(() => h.published.length === 1);
        expect(h.logs.info.some(l => l.includes('65 s after the event'))).to.equal(true);
    });

    it('should log at info level and give up after -111 twice', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        await request(h);
        answer(h, -111);
        await until(() => h.logs.debug.some(l => l.includes('asking again')));
        await request(h, RETRY_MS);
        answer(h, -111);
        await until(() => h.logs.info.length === 1);
        expect(h.logs.info[0]).to.include('not on the HomeBase');
        expect(h.logs.warn).to.deep.equal([]);
        await h.clock.advance(200_000);
        expect(h.station.downloads).to.deep.equal([PATH, PATH]);
    });

    it('should forget the oldest paths beyond the limit', async () => {
        const h = await createHarness(20);
        h.downloader.schedule('CAM', PATH);
        for (let i = 0; i < SEEN_LIMIT; i++) {
            h.downloader.schedule('CAM', `/zx/x/${i}.zxvideo`);
        }
        h.downloader.schedule('CAM', PATH);
        expect(h.logs.debug.filter(l => l.includes('already'))).to.deep.equal([]);
    });
});
