import type { Readable } from 'node:stream';
import { type StreamMetadata, VideoCodec } from 'eufy-security-client';

import stream from 'node:stream';
import { pipeline as streamPipeline } from 'node:stream/promises';

import type { ioBrokerLogger } from './log';
import { isRegularStreamEnd } from './go2rtc';
import { createKeyframeGate, createSpsLevelPatcher } from './h264';
import { getShortUrl } from './utils';

/**
 * Resolution the last livestream of each device ran at, by serial. A livestream that starts in
 * another one is held back by the keyframe gate. Known limit: kept in memory only, so the first
 * livestream of each device after an adapter start is always held back.
 */
const geometries = new Map<string, string>();

/**
 * Builds the filter the video of a livestream passes on its way to go2rtc.
 *
 * Both steps keep green macroblocks away from the player. A livestream can begin in another
 * resolution or with unreadable pictures, which the keyframe gate holds back. The cameras declare a
 * fixed level 4.2 in their SPS, which makes decoders that stop at a lower level fail - the level
 * patcher fixes that. Only H.264 has that layout, anything else is handed to go2rtc untouched - also
 * H.265 that the library reports as H.264.
 *
 * @param camera Serial of the device, for the log and the resolution of its last livestream
 * @param metadata Metadata of the livestream
 * @param log Logger
 * @returns The filter to put in front of go2rtc
 */
export const createVideoFilter = (camera: string, metadata: StreamMetadata, log: ioBrokerLogger): stream.Duplex => {
    if (metadata.videoCodec !== VideoCodec.H264) {
        return new stream.PassThrough();
    }
    const expected = geometries.get(camera);
    const gate = createKeyframeGate(
        expected,
        (geometry, dropped) => {
            if (geometry) {
                geometries.set(camera, geometry);
            }
            if (dropped > 0) {
                log.info(
                    `streamToGo2rtc(): ${camera} - Livestream did not start with a clean keyframe at ${expected ?? 'a known resolution'}, dropped ${dropped} bytes up to the second keyframe (${geometry ?? 'resolution unknown'})`,
                );
            }
        },
        headers =>
            log.info(
                `streamToGo2rtc(): ${camera} - The camera sends video, but no keyframe a player can start with (NAL units ${headers.join(', ') || 'none'})`,
            ),
    );
    const patcher = createSpsLevelPatcher(metadata.videoFPS, (from, to) =>
        log.info(
            `streamToGo2rtc(): ${camera} - Declared H.264 level ${(from / 10).toFixed(1)} replaced with ${(to / 10).toFixed(1)}`,
        ),
    );
    gate.pipe(patcher);
    return stream.Duplex.from({ writable: gate, readable: patcher });
};

/**
 * Holds the audio of a livestream back until its first picture is on the way to go2rtc.
 *
 * Audio and video reach go2rtc as two separate streams, and the keyframe gate can hold the video
 * back for seconds while the audio already flows. Recordings and players then start with sound and
 * no picture. The audio of that time is dropped, not buffered, so both start at the same moment.
 *
 * @returns A filter to put at the end of the video path, and one for the audio path
 */
export const createAudioHold = (): { video: stream.Transform; audio: stream.Transform } => {
    let pictureStarted = false;
    return {
        video: new stream.Transform({
            transform(chunk: Buffer, _encoding, callback): void {
                pictureStarted = true;
                callback(null, chunk);
            },
        }),
        audio: new stream.Transform({
            transform(chunk: Buffer, _encoding, callback): void {
                callback(null, pictureStarted ? chunk : undefined);
            },
        }),
    };
};

export const streamToGo2rtc = async (
    camera: string,
    videoStream: Readable,
    audioStream: Readable,
    log: ioBrokerLogger,
    config: ioBroker.AdapterConfig,
    _namespace: string,
    metadata: StreamMetadata,
): Promise<Array<PromiseSettledResult<void>>> => {
    const { default: got } = await import('got');
    const api = got.extend({
        hooks: {
            beforeError: [
                error => {
                    const { response, options } = error;
                    const { method, url, prefixUrl } = options;
                    const shortUrl = getShortUrl(
                        typeof url === 'string' ? new URL(url) : url === undefined ? new URL('') : url,
                        prefixUrl,
                    );
                    const body = response?.body ? response.body : error.message;
                    error.message = `${error.message} | method: ${method} url: ${shortUrl}`;
                    if (response?.body) {
                        // eslint-disable-next-line @typescript-eslint/no-base-to-string
                        error.message = `${error.message} body: ${typeof body === 'object' ? JSON.stringify(body) : body?.toString()}`;
                    }
                    return error;
                },
            ],
        },
    });
    videoStream.on('error', error => {
        log.error('streamToGo2rtc(): Videostream Error', error);
    });

    audioStream.on('error', error => {
        log.error('streamToGo2rtc(): Audiostream Error', error);
    });
    const videoFilter = createVideoFilter(camera, metadata, log);
    const audioHold = createAudioHold();

    const ingestUrl = `http://localhost:${config.go2rtc_api_port}/api/stream?dst=${camera}`;
    // Node only sends the request header together with the first chunk of the body. The camera may
    // take longer than 5 seconds to deliver its first audio (or video) data, and go2rtc drops every
    // connection whose header did not arrive within its ReadHeaderTimeout of 5 seconds - the POST
    // then fails with "socket hang up" and the stream stays without that track.
    const ingest = (): ReturnType<typeof api.stream.post> =>
        api.stream.post(ingestUrl).on('request', request => request.flushHeaders());
    const results = await Promise.allSettled([
        streamPipeline(
            videoStream,
            videoFilter,
            audioHold.video,
            ingest().on('error', (error: any) => {
                if (!isRegularStreamEnd(error)) {
                    log.error(`streamToGo2rtc(): Got Videostream Error: ${error.message}`);
                }
            }),
            new stream.PassThrough(),
        ),
        streamPipeline(
            audioStream,
            audioHold.audio,
            ingest().on('error', (error: any) => {
                if (!isRegularStreamEnd(error)) {
                    log.error(`streamToGo2rtc(): Got Audiostream Error: ${error.message}`);
                }
            }),
            new stream.PassThrough(),
        ),
    ]);

    // Without this the rejection is swallowed by allSettled and a dead pipeline stays invisible,
    // while the camera keeps streaming until the maximum livestream duration expires.
    for (const result of results) {
        if (result.status === 'rejected' && !isRegularStreamEnd(result.reason)) {
            log.error(`streamToGo2rtc(): Stream to go2rtc failed: ${result.reason}`);
        }
    }

    return results;
};
