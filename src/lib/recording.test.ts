import { expect } from 'chai';
import { DeviceType } from 'eufy-security-client';

import { selectClipsToDelete } from './clip';
import {
    RECORDING_WAIT,
    buildMuxArgs,
    detectionClipSource,
    mp4Duration,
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
