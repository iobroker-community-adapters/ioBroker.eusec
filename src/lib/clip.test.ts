import { expect } from 'chai';

import {
    CLIP_DURATION,
    CLIP_KEEP,
    buildClipArgs,
    clipFileName,
    fetchStreamCounts,
    isClipTrigger,
    normalizeClipConfig,
    redactUrl,
    selectClipsToDelete,
} from './clip';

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
    const base = { rtspPort: 8554, stream: 'T84A1P1025022A63', duration: 15, output: '/data/c.mp4.part' };

    it('should read the go2rtc RTSP stream and write a fast-start MP4', () => {
        expect(buildClipArgs(base)).to.deep.equal([
            '-hide_banner',
            '-loglevel',
            'error',
            '-rtsp_transport',
            'tcp',
            '-i',
            'rtsp://127.0.0.1:8554/T84A1P1025022A63',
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

    it('should use the compatibility stream name it is given', () => {
        expect(buildClipArgs({ ...base, stream: 'T84A1P1025022A63_compat' })).to.include(
            'rtsp://127.0.0.1:8554/T84A1P1025022A63_compat',
        );
    });

    it('should add credentials only when both are set, URL-encoded', () => {
        expect(buildClipArgs({ ...base, username: 'user', password: '' })).to.include(
            'rtsp://127.0.0.1:8554/T84A1P1025022A63',
        );
        expect(buildClipArgs({ ...base, username: 'us er', password: 'p@ss:/w#rd' })).to.include(
            'rtsp://us%20er:p%40ss%3A%2Fw%23rd@127.0.0.1:8554/T84A1P1025022A63',
        );
    });
});

describe('clip => redactUrl', () => {
    it('should hide RTSP credentials', () => {
        expect(redactUrl('rtsp://us%20er:p%40ss@127.0.0.1:8554/X: 404 Not Found')).to.equal(
            'rtsp://***@127.0.0.1:8554/X: 404 Not Found',
        );
    });

    it('should leave text without credentials alone', () => {
        expect(redactUrl('rtsp://127.0.0.1:8554/X: 404')).to.equal('rtsp://127.0.0.1:8554/X: 404');
        expect(redactUrl('ffmpeg ended with 1')).to.equal('ffmpeg ended with 1');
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

    it('should not touch files of other devices or other files', () => {
        const names = ['OTHER_20261209-070000.mp4', 'notes.txt', 'S_latest.mp4', clip(1), clip(2)];
        expect(selectClipsToDelete(names, 'S', 1)).to.deep.equal([clip(1)]);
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

    it('should reject when go2rtc does not answer', async () => {
        const refused: typeof fetch = () => Promise.reject(new Error('connect ECONNREFUSED'));
        let error: Error | undefined;
        await fetchStreamCounts(1984, ['S'], refused).catch(e => (error = e as Error));
        expect(error?.message).to.equal('connect ECONNREFUSED');
    });
});
