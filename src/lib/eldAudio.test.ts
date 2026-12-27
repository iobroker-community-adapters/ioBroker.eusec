import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { expect } from 'chai';
import { AudioCodec } from 'eufy-security-client';
import pathToFfmpeg from 'ffmpeg-for-homebridge';

import { type EldProcess, createEldMuxer, decodeEldAudio, isEldAudio } from './eldAudio';
import { buildMuxArgs } from './recording';

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

const collect = async (source: Readable): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of source) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
};

/** Ffmpeg replaced by streams the test controls. */
const fakeProcess = (): EldProcess & EventEmitter & { stdin: PassThrough; stdout: PassThrough; killed: boolean } => {
    const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        killed: false,
        kill: (): boolean => {
            child.killed = true;
            return true;
        },
    });
    return child;
};

describe('eldAudio => isEldAudio', () => {
    it('should only pick AAC-ELD', () => {
        expect(isEldAudio(AudioCodec.AAC_ELD)).to.equal(true);
        for (const codec of [AudioCodec.UNKNOWN, AudioCodec.NONE, AudioCodec.AAC, AudioCodec.AAC_LC, undefined, NaN]) {
            expect(isEldAudio(codec), String(codec)).to.equal(false);
        }
    });
});

describe('eldAudio => createEldMuxer', () => {
    it('should put the header in front of the first unit only and count 30 ms per unit', () => {
        const mux = createEldMuxer();
        const [first, second] = [mux(Buffer.from('aa', 'hex')), mux(Buffer.from('bbcc', 'hex'))];
        expect(first.subarray(0, 4).toString('hex')).to.equal('1a45dfa3');
        expect(first.includes(Buffer.from('f8f03000', 'hex'))).to.equal(true);
        expect(second.toString('hex')).to.equal(
            '1f43b675' +
                '010000000000001c' +
                'e7' +
                '0100000000000004' +
                '0000001e' +
                'a3' +
                '0100000000000006' +
                '81000080bbcc',
        );
    });

    it('should take an empty unit', () => {
        expect(createEldMuxer()(Buffer.alloc(0)).length).to.be.greaterThan(0);
    });
});

describe('eldAudio => decodeEldAudio', () => {
    it('should end the output once ffmpeg wrote the rest after the camera ended', async () => {
        const child = fakeProcess();
        const source = new PassThrough();
        const warnings: string[] = [];
        const output = decodeEldAudio(
            source,
            'ffmpeg',
            message => warnings.push(message),
            () => child,
        );
        const result = collect(output);
        source.end('unit');
        await tick();
        await tick();
        child.stdout.write('late');
        await tick();
        child.emit('close', 0);
        expect((await result).toString()).to.equal('late');
        expect(child.stdin.writableEnded).to.equal(true);
        expect(warnings).to.deep.equal([]);
    });

    it('should stay silent, warn once and end with the camera when ffmpeg fails', async () => {
        for (const fail of [
            (child: EventEmitter): boolean => child.emit('error', new Error('spawn ENOENT')),
            (child: EventEmitter): boolean => child.emit('close', 8),
        ]) {
            const child = fakeProcess();
            const source = new PassThrough();
            const warnings: string[] = [];
            const output = decodeEldAudio(
                source,
                'ffmpeg',
                message => warnings.push(message),
                () => child,
            );
            let ended = false;
            const result = collect(output).finally(() => (ended = true));
            fail(child);
            child.emit('close', -2);
            source.write('unit');
            await tick();
            expect(warnings).to.have.lengthOf(1);
            expect(ended, 'the livestream goes on').to.equal(false);
            source.end();
            expect((await result).length).to.equal(0);
        }
    });

    it('should end ffmpeg when the library destroys the audio stream', async () => {
        const child = fakeProcess();
        const source = new PassThrough();
        const result = collect(
            decodeEldAudio(
                source,
                'ffmpeg',
                () => {},
                () => child,
            ),
        );
        source.destroy();
        await tick();
        expect(child.stdin.writableEnded).to.equal(true);
        child.emit('close', 0);
        await result;
    });

    it('should kill ffmpeg when nobody takes the output any more', async () => {
        const child = fakeProcess();
        decodeEldAudio(
            new PassThrough(),
            'ffmpeg',
            () => {},
            () => child,
        ).destroy();
        await tick();
        expect(child.killed).to.equal(true);
    });

    it('should drop audio while ffmpeg does not take any', async () => {
        const child = fakeProcess();
        const source = new PassThrough();
        decodeEldAudio(
            source,
            'ffmpeg',
            () => {},
            () => child,
        ).resume();
        for (let i = 0; i < 100; i++) {
            source.write(Buffer.alloc(16 * 1024));
            await tick();
        }
        expect(child.stdin.writableLength + child.stdin.readableLength).to.be.lessThan(512 * 1024);
        source.destroy();
    });
});

// The bundled ffmpeg is downloaded when the package is installed, which a host can lack.
(pathToFfmpeg ? describe : describe.skip)('eldAudio => with the bundled ffmpeg', function () {
    this.timeout(30000);
    const ffmpeg = String(pathToFfmpeg);
    let dir: string;
    let units: Buffer[];

    const run = (...args: string[]): string => {
        const result = spawnSync(ffmpeg, ['-hide_banner', '-y', ...args], { cwd: dir });
        expect(result.status, result.stderr.toString()).to.equal(0);
        return result.stderr.toString();
    };
    const samples = (file: string): number =>
        Number(
            /Number of samples: (\d+)/.exec(run('-i', file, '-map', '0:a', '-af', 'astats', '-f', 'null', '-'))?.[1],
        );

    before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eusec-eld-'));
        // Three seconds of what the doorbell sends, cut into units with the sample table of the MP4.
        run(
            '-f',
            'lavfi',
            '-i',
            'sine=f=440:r=16000:d=3',
            '-c:a',
            'libfdk_aac',
            '-profile:a',
            'aac_eld',
            '-frame_length',
            '480',
            '-b:a',
            '32k',
            'eld.mp4',
        );
        const mp4 = fs.readFileSync(path.join(dir, 'eld.mp4'));
        const table = mp4.indexOf('stsz') + 12;
        let offset = mp4.indexOf('mdat') + 4;
        units = Array.from({ length: mp4.readUInt32BE(table) }, (_, i) => {
            const size = mp4.readUInt32BE(table + 4 + 4 * i);
            offset += size;
            return mp4.subarray(offset - size, offset);
        });
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('should convert a livestream to ADTS AAC, also units pushed before anybody reads', async () => {
        // Built like the audio stream of the library.
        const source = new Readable({ read(): void {} });
        units.slice(0, 5).forEach(unit => source.push(unit));
        const warnings: string[] = [];
        const result = collect(decodeEldAudio(source, ffmpeg, message => warnings.push(message)));
        units.slice(5).forEach(unit => source.push(unit));
        source.push(null);
        const aac = await result;
        expect(warnings).to.deep.equal([]);
        expect(aac.readUInt16BE(0) & 0xfff6).to.equal(0xfff0);
        fs.writeFileSync(path.join(dir, 'out.aac'), aac);
        expect(samples('out.aac') / 16000).to.be.closeTo(3, 0.3);
    });

    it('should mux a recording with its sound', () => {
        run('-f', 'lavfi', '-i', 'testsrc=s=320x240:r=15:d=3', '-c:v', 'libx264', '-f', 'h264', 'video');
        const mux = createEldMuxer();
        fs.writeFileSync(path.join(dir, 'audio'), Buffer.concat(units.map(mux)));
        run(...buildMuxArgs({ video: 'video', audio: 'audio', eld: true, h265: false, fps: 15, output: 'clip.mp4' }));
        expect(samples('clip.mp4') / 16000).to.be.closeTo(3, 0.3);
    });
});
