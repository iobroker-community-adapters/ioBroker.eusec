/**
 * Helpers around the go2rtc stream pipelines. Deliberately free of imports so they stay testable:
 * lib/utils.ts pulls in \@iobroker/adapter-core and main.ts, which needs a running js-controller.
 */

/**
 * Name of the player page in the www directory, which go2rtc serves from api.static_dir. It keeps
 * the name of the stream page of go2rtc on purpose, so links that were built by hand keep working.
 */
export const PLAYER_PAGE = 'stream.html';

/**
 * Query of the player page for the livestream state. `background=false` lets the player disconnect
 * while its page is not visible - the built-in default keeps decoding behind a switched off display
 * and leaves a consumer attached that never recovers once the producer is gone.
 */
export const PLAYER_QUERY = 'background=false';

/** A go2rtc process that ran this long (ms) was healthy: its restart backoff starts over. */
export const GO2RTC_HEALTHY_RUNTIME = 60000;

/**
 * go2rtc answers with "EOF" when a stream is torn down in the regular way (livestream stopped,
 * maximum duration reached). That is not a failure and must not trigger any error handling.
 *
 * @param error The rejection reason of a stream pipeline
 * @returns true if the stream simply ended instead of breaking
 */
export const isRegularStreamEnd = (error: unknown): boolean => {
    const body = (error as { response?: { body?: unknown } })?.response?.body;
    return typeof body === 'string' && body.startsWith('EOF');
};

/**
 * Tells whether at least one of the stream pipelines ended in an actual failure, so callers can
 * tear the livestream down instead of leaving the camera streaming into nothing.
 *
 * @param results The settled results returned by streamToGo2rtc()
 * @returns true if at least one pipeline broke
 */
export const streamToGo2rtcFailed = (results: Array<PromiseSettledResult<void>>): boolean =>
    results.some(result => result.status === 'rejected' && !isRegularStreamEnd(result.reason));

/**
 * Suffix of the transcoded stream go2rtc registers next to the untouched one for a device that is
 * listed in the compatibility setting.
 */
export const COMPAT_STREAM_SUFFIX = '_compat';

/**
 * Name of the go2rtc stream a player is pointed at. The cameras send up to 2048x1536 High Profile,
 * which old WebViews and kiosk tablets decode as green macroblocks or not at all, so a device
 * listed in the compatibility setting is played from the transcoded stream instead.
 *
 * The device always keeps pushing into the stream named after its serial - only the consumer side
 * changes.
 *
 * @param serial Serial of the device
 * @param compatSerials Serials configured for the compatibility stream
 * @returns The stream name to play from
 */
export const go2rtcStreamName = (serial: string, compatSerials: string[]): string =>
    compatSerials.includes(serial) ? `${serial}${COMPAT_STREAM_SUFFIX}` : serial;

/**
 * go2rtc source of the compatibility stream: the untouched stream of the device, re-encoded to
 * 720p H.264. Audio is copied, so it stays what the camera sent. go2rtc starts one ffmpeg per
 * viewer of this stream, which is why it is opt-in per device.
 *
 * Only the height is fixed. go2rtc 1.9.4 turns width and height into `scale=<width>:<height>`,
 * so a fixed 1280x720 stretched the 4:3 picture of the cameras (2048x1536, 1600x1200) to 16:9.
 * A width of -2 lets ffmpeg keep the aspect ratio and round the width to an even number, which
 * the H.264 encoder requires; -1 could produce an odd width.
 *
 * `-fps_mode passthrough` keeps the timestamps of the incoming video. For RTSP output ffmpeg
 * otherwise picks a constant frame rate and fills the start with repeated frames, so the video ran
 * 2-4 s ahead of the copied audio and VLC dropped all sound. Known limit: `-fps_mode` needs
 * ffmpeg 5.1 or newer; ffmpeg-for-homebridge ships 8.0, only a system ffmpeg fallback can be older.
 *
 * `timeout=30` lets ffmpeg wait for the camera. go2rtc answers ffmpeg's request for the device
 * stream only once the first picture arrived, and its default of 5 seconds failed every on-demand
 * start of a camera that takes longer. Known limit: go2rtc gives up an ffmpeg that has not
 * delivered after 30 seconds ("[exec] timeout"), and an `ffmpeg:` source cannot change that - a
 * camera that takes longer only works once its livestream runs.
 *
 * @param serial Serial of the device
 * @returns The source string for the go2rtc configuration
 */
export const compatStreamSource = (serial: string): string =>
    `ffmpeg:${serial}#video=h264#width=-2#height=720#audio=copy#timeout=30#raw=-fps_mode passthrough`;

/**
 * Builds the URL of the livestream player page. The page is served by go2rtc itself, because
 * go2rtc answers a WebSocket from a different origin with "403 Forbidden".
 *
 * https only when go2rtc really serves the API over TLS: go2rtc ignores api.tls_listen without a
 * certificate, so an https URL could not work then.
 *
 * @param hostname Host go2rtc is reachable at
 * @param port Port of the go2rtc API, or of its TLS listener when secure
 * @param stream Name of the go2rtc stream to play, see go2rtcStreamName()
 * @param secure Whether the player is served over https
 * @returns The URL of the player page for that stream
 */
export const buildPlayerUrl = (hostname: string, port: number, stream: string, secure = false): string =>
    `${secure ? 'https' : 'http'}://${hostname}:${port}/${PLAYER_PAGE}?src=${encodeURIComponent(stream)}&${PLAYER_QUERY}`;

/**
 * Recognises the line Go's http server writes to stderr when a TLS handshake of the https player
 * fails - typically a browser that does not trust the certificate yet. That is no fault of go2rtc,
 * and browsers retry, so it must not reach the log as an error.
 *
 * @param line One line of go2rtc's stderr
 * @returns The address of the client and whether it refused the certificate (rather than just
 *     closing the connection), or undefined for any other line
 */
export const tlsHandshakeClient = (line: string): { client: string; certificateRefused: boolean } | undefined => {
    const match = /http: TLS handshake error from \[?([^\]\s]+?)\]?:\d+: (.*)$/.exec(line);
    return match
        ? { client: match[1], certificateRefused: /remote error: tls: .*certificate/.test(match[2]) }
        : undefined;
};

/** Clients the log names for refusing the https certificate, at most; the rest stay at debug level. */
export const TLS_REFUSED_CLIENTS_MAX = 100;

/**
 * Remembers a client that refused the certificate of the https player, so the log names each
 * client once and at most `max` of them: a scan of the network must fill neither log nor memory.
 *
 * @param known Clients named so far, the new one is added
 * @param client Address of the client, see tlsHandshakeClient()
 * @param max Most clients to name
 * @returns true when the client is to be named in the log
 */
export const rememberRefusedClient = (known: Set<string>, client: string, max = TLS_REFUSED_CLIENTS_MAX): boolean => {
    if (known.has(client) || known.size >= max) {
        return false;
    }
    known.add(client);
    return true;
};

/**
 * Checks the port of the https player. It gets a listener of its own next to the plain API port,
 * because the adapter, its clips and the livestream ingest talk to go2rtc over plain http there.
 *
 * @param port Configured https port, a number or a numeric string
 * @param usedPorts Ports go2rtc listens on already
 * @returns Why the port cannot be used, or undefined when it can
 */
export const httpsPortProblem = (port: unknown, usedPorts: unknown[]): string | undefined => {
    const value = typeof port === 'number' || (typeof port === 'string' && port.trim() !== '') ? Number(port) : NaN;
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
        return `the https port must be a whole number between 1 and 65535, not "${String(port)}"`;
    }
    if (usedPorts.some(used => Number(used) === value)) {
        return `the https port ${value} is already used by another go2rtc port`;
    }
    return undefined;
};

/**
 * Builds the RTSP URL go2rtc serves a stream at.
 *
 * @param hostname Host go2rtc is reachable at
 * @param rtspPort Port of the go2rtc RTSP server
 * @param stream Name of the go2rtc stream to play, see go2rtcStreamName()
 * @returns The RTSP URL of that stream
 */
export const buildRtspUrl = (hostname: string, rtspPort: number, stream: string): string =>
    `rtsp://${hostname}:${rtspPort}/${encodeURIComponent(stream)}`;

/** One address of a network interface, as os.networkInterfaces() lists it. */
export interface InterfaceAddress {
    address: string;
    family: string | number;
    internal: boolean;
}

/** Interfaces of containers, bridges and tunnels - their addresses are not reachable from the LAN. */
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|lxc|lxd|cni|flannel|cali|tun|tap|wg|zt|tailscale)/i;

const isPrivateIPv4 = (address: string): boolean =>
    /^10\./.test(address) || /^192\.168\./.test(address) || /^172\.(1[6-9]|2\d|3[01])\./.test(address);

/**
 * Picks the address other devices reach the ioBroker host at, for the URLs of the livestreams
 * when no host name is configured. The name of the host ("iobroker") is what the URLs used before,
 * and tablets, phones and dashboards often cannot resolve it.
 *
 * @param interfaces The network interfaces of the host (system.host.*.native.hardware.networkInterfaces)
 * @returns An IPv4 address of the LAN, preferring private ones, or undefined if there is none
 */
export const pickHostAddress = (
    interfaces: Record<string, InterfaceAddress[] | undefined> | undefined,
): string | undefined => {
    const candidates: string[] = [];
    for (const [name, addresses] of Object.entries(interfaces ?? {})) {
        if (VIRTUAL_INTERFACE.test(name)) {
            continue;
        }
        for (const entry of addresses ?? []) {
            const ipv4 = entry.family === 'IPv4' || entry.family === 4;
            if (ipv4 && !entry.internal && !entry.address.startsWith('169.254.')) {
                candidates.push(entry.address);
            }
        }
    }
    return candidates.find(isPrivateIPv4) ?? candidates[0];
};
