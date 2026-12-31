import { expect } from 'chai';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { AudioCodec, type StreamMetadata, VideoCodec } from 'eufy-security-client';

import type { ioBrokerLogger } from './log';
import { createVideoFilter, streamToGo2rtc } from './video';

/** Stand-in for go2rtc's ReadHeaderTimeout of 5 seconds, scaled down to keep the tests fast. */
const HEADER_TIMEOUT = 300;

interface Ingest {
    dst: string | null;
    bytes: number;
}

/**
 * Starts a server that, like go2rtc, drops every connection whose request header did not arrive
 * within HEADER_TIMEOUT, reads the body of a stream POST until it ends and then answers.
 */
const startIngestServer = async (): Promise<{ port: number; ingests: Ingest[]; close: () => Promise<void> }> => {
    const ingests: Ingest[] = [];
    const server = http.createServer(
        { headersTimeout: HEADER_TIMEOUT, requestTimeout: 0, connectionsCheckingInterval: 20 },
        (request, response) => {
            const ingest: Ingest = {
                dst: new URL(request.url ?? '', 'http://localhost').searchParams.get('dst'),
                bytes: 0,
            };
            ingests.push(ingest);
            request.on('data', (chunk: Buffer) => (ingest.bytes += chunk.length));
            request.on('end', () => response.end());
        },
    );
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve));
    return {
        port: (server.address() as AddressInfo).port,
        ingests,
        close: () =>
            new Promise<void>(resolve => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
};

const createLog = (): { log: ioBrokerLogger; errors: string[] } => {
    const errors: string[] = [];
    const log = {
        error: (message: string) => errors.push(message),
        warn: () => {},
        info: () => {},
        debug: () => {},
    } as unknown as ioBrokerLogger;
    return { log, errors };
};

// H.265 is handed to go2rtc untouched, so the test data does not have to be a valid H.264 stream.
const metadata = {
    videoCodec: VideoCodec.H265,
    videoFPS: 15,
    videoWidth: 1920,
    videoHeight: 1080,
    audioCodec: AudioCodec.AAC,
} as StreamMetadata;

/** Real SPS of a Wall Light Cam S100 - 1600x1200, declared level 4.2. */
const sps = Buffer.from(
    '000000012764002aad00ce8064025e9a808080f8000003000800000300f18000038f700005572efffe0500',
    'hex',
);
const idr = Buffer.from('0000000165880101', 'hex');
const p = Buffer.from('00000001419a0202', 'hex');
const h264 = { ...metadata, videoCodec: VideoCodec.H264 } as StreamMetadata;

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('video => streamToGo2rtc', () => {
    let server: Awaited<ReturnType<typeof startIngestServer>>;

    beforeEach(async () => {
        server = await startIngestServer();
    });

    afterEach(async () => {
        await server.close();
    });

    const run = (
        video: PassThrough,
        audio: PassThrough,
        log: ioBrokerLogger,
        meta: StreamMetadata = metadata,
    ): Promise<Array<PromiseSettledResult<void>>> =>
        streamToGo2rtc(
            'T8134520241455AC',
            video,
            audio,
            log,
            { go2rtc_api_port: server.port } as ioBroker.AdapterConfig,
            'eusec.0',
            meta,
        );

    it('should keep the ingest open when the first data arrives after the header timeout', async () => {
        const video = new PassThrough();
        const audio = new PassThrough();
        const { log, errors } = createLog();
        const results = run(video, audio, log);

        await delay(HEADER_TIMEOUT * 3);
        video.end(Buffer.alloc(1000, 1));
        await delay(20);
        audio.end(Buffer.alloc(100, 2));

        expect((await results).map(result => result.status)).to.deep.equal(['fulfilled', 'fulfilled']);
        expect(errors).to.deep.equal([]);
        expect(server.ingests.map(ingest => ingest.bytes).sort((a, b) => a - b)).to.deep.equal([100, 1000]);
        expect(server.ingests.every(ingest => ingest.dst === 'T8134520241455AC')).to.equal(true);
    });

    it('should keep the ingest open when the stream ends without any data', async () => {
        const video = new PassThrough();
        const audio = new PassThrough();
        const { log, errors } = createLog();
        const results = run(video, audio, log);

        await delay(HEADER_TIMEOUT * 3);
        // Both requests reached the server although not a single byte of the body was sent.
        expect(server.ingests).to.have.length(2);
        video.end();
        audio.end();

        expect((await results).map(result => result.status)).to.deep.equal(['fulfilled', 'fulfilled']);
        expect(errors).to.deep.equal([]);
        expect(server.ingests.map(ingest => ingest.bytes)).to.deep.equal([0, 0]);
    });

    // The keyframe gate can hold the video back for seconds. Audio that reached go2rtc before the
    // first picture made every recording and player start with seconds of sound and no picture.
    it('should drop the audio that arrives before the first picture reaches go2rtc', async () => {
        const video = new PassThrough();
        const audio = new PassThrough();
        const { log, errors } = createLog();
        const results = run(video, audio, log);

        audio.write(Buffer.alloc(100, 2));
        await delay(20);
        video.write(Buffer.alloc(1000, 1));
        await delay(20);
        audio.end(Buffer.alloc(50, 2));
        video.end();

        expect((await results).map(result => result.status)).to.deep.equal(['fulfilled', 'fulfilled']);
        expect(errors).to.deep.equal([]);
        expect(server.ingests.map(ingest => ingest.bytes).sort((a, b) => a - b)).to.deep.equal([50, 1000]);
    });

    it('should drop the audio while the keyframe gate holds back a cold H.264 start', async () => {
        const gop = Buffer.concat([sps, idr, p]);
        const video = new PassThrough();
        const audio = new PassThrough();
        const { log, errors } = createLog();
        const results = run(video, audio, log, h264);

        audio.write(Buffer.alloc(100, 2));
        video.write(gop);
        await delay(20);
        audio.write(Buffer.alloc(70, 2));
        await delay(20);
        video.write(gop);
        await delay(20);
        audio.end(Buffer.alloc(50, 2));
        video.end();

        expect((await results).map(result => result.status)).to.deep.equal(['fulfilled', 'fulfilled']);
        expect(errors).to.deep.equal([]);
        expect(server.ingests.map(ingest => ingest.bytes).sort((a, b) => a - b)).to.deep.equal([50, gop.length]);
    });
});

describe('video => createVideoFilter', () => {
    // The filter remembers the resolution per serial for the whole process, so every test that
    // depends on it uses a serial of its own.
    const run = async (
        meta: StreamMetadata,
        input: Buffer,
        camera: string,
    ): Promise<{ out: Buffer; infos: string[] }> => {
        const infos: string[] = [];
        const log = { ...createLog().log, info: (message: string) => infos.push(message) } as unknown as ioBrokerLogger;
        const filter = createVideoFilter(camera, meta, log);
        const out: Buffer[] = [];
        filter.on('data', (chunk: Buffer) => out.push(chunk));
        const ended = new Promise(resolve => filter.on('end', resolve));
        filter.end(input);
        await ended;
        return { out: Buffer.concat(out), infos: infos.filter(info => !info.includes('DEBUG')) };
    };
    const gop = Buffer.concat([sps, idr, p]);

    it('should hold back the first H.264 livestream of a device, whose resolution is not known yet', async () => {
        const { out, infos } = await run(h264, Buffer.concat([gop, gop]), 'T8-first');

        expect(out.length).to.equal(gop.length);
        expect(infos[0]).to.equal(
            `streamToGo2rtc(): T8-first - Livestream did not start with a clean keyframe at a known resolution, dropped ${gop.length} bytes up to the second keyframe (1600x1200)`,
        );
    });

    it('should hand on the next warm H.264 start of that device completely, with the level patched', async () => {
        await run(h264, Buffer.concat([gop, gop]), 'T8-warm');
        const { out, infos } = await run(h264, gop, 'T8-warm');

        expect(out.length).to.equal(gop.length);
        expect(out[4 + 3]).to.equal(40);
        expect(infos).to.deep.equal(['streamToGo2rtc(): T8-warm - Declared H.264 level 4.2 replaced with 4.0']);
    });

    it('should keep the known resolution of one device away from another one', async () => {
        await run(h264, Buffer.concat([gop, gop]), 'T8-a');
        const { out } = await run(h264, Buffer.concat([gop, gop]), 'T8-b');

        expect(out.length).to.equal(gop.length);
    });

    it('should drop a cold H.264 start up to its second keyframe', async () => {
        await run(h264, Buffer.concat([gop, gop]), 'T8-cold');
        const { out, infos } = await run(h264, Buffer.concat([p, gop, gop]), 'T8-cold');

        expect(out.length).to.equal(gop.length);
        expect(infos[0]).to.equal(
            `streamToGo2rtc(): T8-cold - Livestream did not start with a clean keyframe at 1600x1200, dropped ${p.length + gop.length} bytes up to the second keyframe (1600x1200)`,
        );
    });

    // The library reports H.264 for every H.265 stream whose first frame does not begin with a VPS.
    const vps = Buffer.from('0000000140010c01ffff', 'hex');
    const hevcIdr = Buffer.from('000000012601af08', 'hex');
    const hevcP = Buffer.from('000000010201d009', 'hex');
    const aud = Buffer.from('00000001460110', 'hex');

    it('should hand on H.265 that the library reports as H.264', async () => {
        const input = Buffer.concat([vps, hevcIdr, hevcP, hevcP]);
        const { out } = await run(h264, input, 'T8-hevc');

        expect(out.equals(input)).to.equal(true);
    });

    it('should hand on H.265 reported as H.264 from its VPS', async () => {
        const input = Buffer.concat([aud, vps, hevcIdr, hevcP]);
        const { out } = await run(h264, input, 'T8-hevc-aud');

        expect(out.equals(input.subarray(aud.length))).to.equal(true);
    });

    it('should hand on H.265 reported as H.264 whose VPS only arrives after much picture data', async () => {
        const start = Buffer.concat([hevcP, Buffer.alloc(100 * 1024, 0xff)]);
        const picture = Buffer.concat([vps, hevcIdr, hevcP]);
        const video = createVideoFilter('T8-hevc-late', h264, createLog().log);
        const chunks: Buffer[] = [];
        video.on('data', (chunk: Buffer) => chunks.push(chunk));
        for (const chunk of [start, picture.subarray(0, 4), picture.subarray(4, 5), picture.subarray(5)]) {
            video.write(chunk);
        }
        video.end();
        await new Promise(resolve => video.once('end', resolve));

        expect(Buffer.concat(chunks).equals(picture)).to.equal(true);
    });

    it('should not take an H.264 P slice for the VPS of H.265', async () => {
        const { out } = await run(h264, Buffer.from('000000014101ffff', 'hex'), 'T8-p-slice');

        expect(out.length).to.equal(0);
    });

    it('should report once which NAL units a stream without any keyframe holds', async () => {
        const slice = Buffer.concat([p, Buffer.alloc(1024 * 1024, 0xff)]);
        const { out, infos } = await run(h264, Buffer.concat(Array(6).fill(slice)), 'T8-no-idr');

        expect(out.length).to.equal(0);
        expect(infos).to.have.length(1);
        expect(infos[0]).to.contain('T8-no-idr').and.to.contain('41');
    });

    it('should hand on H.265 untouched, even when it does not start with parameter sets', async () => {
        const input = Buffer.concat([p, idr]);
        const { out } = await run(metadata, input, 'T8-h265');

        expect(out.equals(input)).to.equal(true);
    });
});
