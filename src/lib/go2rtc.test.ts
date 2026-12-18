import { expect } from 'chai';

import {
    buildPlayerUrl,
    buildRtspUrl,
    compatStreamSource,
    go2rtcStreamName,
    httpsPortProblem,
    pickHostAddress,
    rememberRefusedClient,
    streamToGo2rtcFailed,
    TLS_REFUSED_CLIENTS_MAX,
    tlsHandshakeClient,
} from './go2rtc';

const fulfilled = (): PromiseSettledResult<void> => ({ status: 'fulfilled', value: undefined });
const rejected = (reason: unknown): PromiseSettledResult<void> => ({ status: 'rejected', reason });

describe('go2rtc => streamToGo2rtcFailed', () => {
    it('should report no failure when both pipelines finished', () => {
        expect(streamToGo2rtcFailed([fulfilled(), fulfilled()])).to.equal(false);
    });

    it('should treat the EOF answer of go2rtc as a regular stream end', () => {
        expect(streamToGo2rtcFailed([rejected({ response: { body: 'EOF' } }), fulfilled()])).to.equal(false);
    });

    it('should report a failure when a pipeline broke', () => {
        expect(streamToGo2rtcFailed([rejected(new Error('connect ECONNREFUSED')), fulfilled()])).to.equal(true);
    });

    it('should report a failure for rejections without a response body', () => {
        expect(streamToGo2rtcFailed([fulfilled(), rejected(undefined)])).to.equal(true);
    });
});

describe('go2rtc => buildPlayerUrl', () => {
    it('should keep the page name of go2rtc so hand made links stay valid, and disable the background mode', () => {
        expect(buildPlayerUrl('iobroker', 1984, 'T8410P00')).to.equal(
            'http://iobroker:1984/stream.html?src=T8410P00&background=false',
        );
    });

    it('should build a plain http URL unless the player is served over https', () => {
        expect(buildPlayerUrl('iobroker', 1984, 'T8410P00')).to.match(/^http:\/\//);
        expect(buildPlayerUrl('iobroker', 1984, 'T8410P00', false)).to.match(/^http:\/\//);
    });

    it('should build an https URL on the given port when the player is served over https', () => {
        expect(buildPlayerUrl('iobroker', 1985, 'T8410P00', true)).to.equal(
            'https://iobroker:1985/stream.html?src=T8410P00&background=false',
        );
    });

    it('should encode a serial that is not URL safe', () => {
        expect(buildPlayerUrl('iobroker', 1984, 'a b&c')).to.contain('?src=a%20b%26c');
    });
});

describe('go2rtc => httpsPortProblem', () => {
    const used = [1984, 8554, 8443, 8555];

    it('should accept a free port', () => {
        expect(httpsPortProblem(1985, used)).to.equal(undefined);
        expect(httpsPortProblem(1, used)).to.equal(undefined);
        expect(httpsPortProblem(65535, used)).to.equal(undefined);
    });

    it('should accept a port stored as a numeric string', () => {
        expect(httpsPortProblem('1985', used)).to.equal(undefined);
    });

    for (const port of [0, -1, 65536, 1985.5, Number.NaN, '', 'abc', null, undefined]) {
        it(`should reject the invalid port ${JSON.stringify(port)}`, () => {
            expect(httpsPortProblem(port, used)).to.be.a('string').and.contain('1 and 65535');
        });
    }

    it('should reject a port go2rtc already listens on, also when stored as a string', () => {
        expect(httpsPortProblem(1984, used)).to.be.a('string').and.contain('1984');
        expect(httpsPortProblem(8555, ['1984', '8554', '8443', '8555']))
            .to.be.a('string')
            .and.contain('8555');
    });
});

describe('go2rtc => tlsHandshakeClient', () => {
    it('should return the IPv4 address of a client that refused the certificate', () => {
        expect(
            tlsHandshakeClient(
                '2026/12/10 08:44:37 http: TLS handshake error from 192.168.178.202:59574: remote error: tls: unknown certificate',
            ),
        ).to.deep.equal({ client: '192.168.178.202', certificateRefused: true });
        expect(
            tlsHandshakeClient(
                '2026/12/10 08:44:37 http: TLS handshake error from 10.0.0.5:1: remote error: tls: bad certificate',
            ),
        ).to.deep.equal({ client: '10.0.0.5', certificateRefused: true });
    });

    it('should not call a connection closed during the handshake a refused certificate', () => {
        expect(
            tlsHandshakeClient('2026/12/10 08:44:37 http: TLS handshake error from [fe80::1]:443: EOF'),
        ).to.deep.equal({
            client: 'fe80::1',
            certificateRefused: false,
        });
        expect(
            tlsHandshakeClient(
                '2026/12/10 08:44:37 http: TLS handshake error from 192.168.178.9:5000: tls: first record does not look like a TLS handshake',
            ),
        ).to.deep.equal({ client: '192.168.178.9', certificateRefused: false });
    });

    it('should ignore every other line of go2rtc', () => {
        expect(tlsHandshakeClient('2026/12/10 08:44:37 panic: runtime error')).to.equal(undefined);
        expect(tlsHandshakeClient('')).to.equal(undefined);
        expect(tlsHandshakeClient('http: TLS handshake error from')).to.equal(undefined);
    });
});

describe('go2rtc => rememberRefusedClient', () => {
    const clients = (count: number): string[] => Array.from({ length: count }, (_, i) => `10.0.${i >> 8}.${i & 255}`);

    it('should name each client once', () => {
        const known = new Set<string>();
        expect(rememberRefusedClient(known, '192.168.1.2')).to.equal(true);
        expect(rememberRefusedClient(known, '192.168.1.2')).to.equal(false);
        expect([...known]).to.deep.equal(['192.168.1.2']);
    });

    it(`should name exactly ${TLS_REFUSED_CLIENTS_MAX} clients and not the next one`, () => {
        const known = new Set<string>();
        const named = clients(TLS_REFUSED_CLIENTS_MAX + 1).map(client => rememberRefusedClient(known, client));
        expect(named.slice(0, TLS_REFUSED_CLIENTS_MAX).every(Boolean)).to.equal(true);
        expect(named[TLS_REFUSED_CLIENTS_MAX]).to.equal(false);
        expect(known.size).to.equal(TLS_REFUSED_CLIENTS_MAX);
    });

    it('should name nobody with a limit of 0 and not grow the set', () => {
        const known = new Set<string>();
        expect(rememberRefusedClient(known, '192.168.1.2', 0)).to.equal(false);
        expect(known.size).to.equal(0);
    });

    it('should name an empty address once like any other', () => {
        const known = new Set<string>();
        expect(rememberRefusedClient(known, '')).to.equal(true);
        expect(rememberRefusedClient(known, '')).to.equal(false);
    });
});

describe('go2rtc => go2rtcStreamName', () => {
    it('should play the untouched stream of a device that is not configured for compatibility', () => {
        expect(go2rtcStreamName('T8410P00', [])).to.equal('T8410P00');
        expect(go2rtcStreamName('T8410P00', ['T84A1P00'])).to.equal('T8410P00');
    });

    it('should play the transcoded stream of a configured device', () => {
        expect(go2rtcStreamName('T84A1P00', ['T8410P00', 'T84A1P00'])).to.equal('T84A1P00_compat');
    });

    it('should build the compatibility stream from the stream the device pushes into', () => {
        expect(compatStreamSource('T84A1P00')).to.match(/^ffmpeg:T84A1P00#video=h264#.*#audio=copy(#|$)/);
    });

    it('should keep the timestamps of the video, so the copied audio stays in sync', () => {
        // With the constant frame rate ffmpeg picks for RTSP output, it filled the start with
        // repeated frames and the video ran 2-4 s ahead of the audio; VLC then played no sound.
        expect(compatStreamSource('T84A1P00')).to.include('#raw=-fps_mode passthrough');
    });

    it('should let ffmpeg wait for a camera that takes longer than 5 seconds to start', () => {
        // go2rtc answers ffmpeg only with the first picture; its default timeout is 5 seconds, and
        // go2rtc itself gives up an ffmpeg after 30 seconds - more than that cannot help.
        const source = compatStreamSource('T84A1P00');
        expect(source).to.include('#timeout=30');
        expect(source.match(/#timeout=/g)).to.have.length(1);
    });

    it('should fix only the height of the compatibility stream, so the aspect ratio is kept', () => {
        // go2rtc makes "scale=<width>:<height>" of these; 1280x720 stretched 4:3 cameras to 16:9.
        const source = compatStreamSource('T84A1P00');
        expect(source).to.include('#height=720');
        expect(source).to.include('#width=-2');
        expect(source).not.to.match(/#width=\d/);
    });
});

describe('go2rtc => buildRtspUrl', () => {
    it('should build the URL of the go2rtc RTSP server', () => {
        expect(buildRtspUrl('192.168.1.2', 8554, 'T8410P00')).to.equal('rtsp://192.168.1.2:8554/T8410P00');
    });

    it('should encode a stream name that is not URL safe', () => {
        expect(buildRtspUrl('iobroker', 8554, 'a b')).to.equal('rtsp://iobroker:8554/a%20b');
    });
});

describe('go2rtc => pickHostAddress', () => {
    const v4 = (address: string, internal = false): { address: string; family: string; internal: boolean } => ({
        address,
        family: 'IPv4',
        internal,
    });

    it('should pick the LAN address instead of loopback and IPv6', () => {
        expect(
            pickHostAddress({
                lo: [v4('127.0.0.1', true), { address: '::1', family: 'IPv6', internal: true }],
                eth0: [v4('192.168.188.40'), { address: 'fe80::1', family: 'IPv6', internal: false }],
            }),
        ).to.equal('192.168.188.40');
    });

    it('should skip container bridges and tunnels', () => {
        expect(
            pickHostAddress({ docker0: [v4('172.17.0.1')], 'br-1234': [v4('172.18.0.1')], ens18: [v4('10.0.0.5')] }),
        ).to.equal('10.0.0.5');
        expect(pickHostAddress({ wg0: [v4('10.8.0.1')], tailscale0: [v4('100.64.0.1')] })).to.equal(undefined);
    });

    it('should prefer a private address and skip link-local ones', () => {
        expect(pickHostAddress({ eth0: [v4('169.254.10.10'), v4('84.1.2.3'), v4('172.20.1.2')] })).to.equal(
            '172.20.1.2',
        );
        expect(pickHostAddress({ eth0: [v4('84.1.2.3')] })).to.equal('84.1.2.3');
    });

    it('should accept the numeric family of older node versions', () => {
        expect(pickHostAddress({ eth0: [{ address: '192.168.1.2', family: 4, internal: false }] })).to.equal(
            '192.168.1.2',
        );
    });

    it('should give up when there is nothing to pick', () => {
        expect(pickHostAddress(undefined)).to.equal(undefined);
        expect(pickHostAddress({ lo: [v4('127.0.0.1', true)] })).to.equal(undefined);
    });
});
