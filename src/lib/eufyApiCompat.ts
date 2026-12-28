/**
 * Compatibility shims for the Eufy Mega/v6 backend.
 *
 * Development of eufy-security-client has ended (bropat/eufy-security-client#965), so defects that
 * only show up against the migrated v6 backend have to be corrected here. Every shim in this file
 * patches a prototype before EufySecurity.initialize() runs and documents the condition under which
 * it can be deleted again.
 *
 * 1. Success code (see below): the v6 backend answers 200 where the library expects 0.
 * 2. Legacy push check: a migrated account is rejected by the legacy push endpoint forever, but the
 *    rejection is logged as an error on every push reconnect - see applyEufyApiCompatibility().
 * 3. Stale v6 identity: a rejected identity is evicted but the failed call is not retried - same.
 * 4. RSA PKCS#1 v1.5 decryption: a client option, see eufyClientOptions.
 * 5. Unknown device types: devices the library does not know get no states - see applyEufyApiCompatibility().
 * 6. Kept P2P connection: battery devices on permanent power can opt out of the 30s disconnect - same.
 * 7. Floodlight Cam E30: defined like the Floodlight Cam E340, but its commands take another route - same.
 * 8. Excluded devices: devices and stations the instance ignores, as configured - same.
 * 9. P2P event pictures: rebuilt at a fixed 288x176, which turns larger ones into grey streaks - same.
 * 10. P2P send queue: a command that aged out stops the queue, so no later command is sent - same.
 * 11. Empty station list: the cloud can answer a stored login with empty lists instead of an error - same.
 * 12. HomeBase 3 download: the library sends a request the station refuses (-104) - same.
 * 13. Event picture size: the library's size detection misses the width of stacked and portrait pictures - same.
 * 14. RTSP livestream status: a station reports it for a channel without device, logged as an error each time - same.
 * 15. HomeBase chime: a doorbell that is its own station gets chime states that it refuses or ignores - same.
 * 16. Local lookup: the answer of another device ends the search for a station without a new attempt - same.
 *
 * ## 1. Success code
 *
 * Eufy started answering with the HTTP style code 200 in the JSON body of endpoints that used to
 * return the legacy application code 0. eufy-security-client accepts only 0
 * (`ResponseErrorCode.CODE_OK`) and therefore reports perfectly valid answers as failures:
 *
 *     [http] [HTTPApi.getPassportProfile] Get passport profile - Response code not ok
 *     [{"code":200,"msg":"","data":{...}}]
 *
 * The login never completes after that, and the house, station and device lists stay empty.
 *
 * Upstream carries the fix in bropat/eufy-security-client#975, but development of that library has
 * ended (bropat/eufy-security-client#965), so it will most likely never be released. 21 of the 22
 * affected comparisons read `response.data` of the public `HTTPApi.request()`, so normalizing the
 * code in that single funnel repairs all of them at once.
 *
 * The 22nd is the static `HTTPApi.getApiBaseFromCloud()`, which calls got directly and talks to a
 * different host (extend.eufylife.com). It is deliberately left untouched: a failure there aborts
 * the login with an ApiBaseLoadError long before a profile is ever requested, which is not the
 * behaviour reported in the field.
 *
 * Remove this shim once the adapter depends on a library version that accepts both codes.
 *
 * ## 2. Legacy push check
 *
 * `EufySecurity` registers the FCM token on the legacy and on the v6 backend independently and
 * treats push as established if EITHER accepted it. Its own comment states that "a migrated account
 * is rejected by the legacy endpoint", yet `HTTPApi.checkPushToken()` logs that expected rejection
 * at error level:
 *
 *     [http] [HTTPApi.checkPushToken] Check push token - Response code not ok
 *     [{"code":10003,"msg":"Anfrage fehlgeschlagen.",...}]
 *
 * For a migrated account the check can never succeed, but it runs again on every push reconnect,
 * which is what iobroker-community-adapters/ioBroker.eusec#173 reports. The results are not used
 * anywhere either: the library assigns them to `pushCloudRegistered`/`pushCloudChecked` and never
 * reads those again. So the check is made by the adapter itself, the first rejection is logged once
 * at info level and remembered, and the endpoint is not asked a second time - that saves two HTTP
 * round trips per reconnect.
 *
 * Whether a rejection matters shows only once the v6 backend has answered too, and the library
 * reports push failing on both at info level only. watchPushConnection() warns about that instead.
 *
 * Remove this shim once the library stops asking the legacy endpoint for migrated accounts.
 *
 * ## 3. Stale v6 identity
 *
 * The v6 session persists the per-cluster ECDH identities, so after a restart the first signed call
 * can be made with an identity the backend has already dropped. `MegaHTTPApi.signedPost()` detects
 * that (`CODE_NEED_NEGOTIATE_KEY`), evicts the cached identities - and then returns the failure to
 * the caller instead of repeating the call, so the re-handshake it just triggered is wasted:
 *
 *     [http] [MegaHTTPApi.signedPost] MegaApi identity rejected - evicting cached identities [{"code":4404}]
 *     [main] [MegaTransition.registerMegaPushToken] v6 push: register_push_token returned a non-zero code
 *     [main] Push notification connection closed
 *
 * On every adapter start push therefore reports itself closed first and only establishes ~10s later,
 * on the next attempt. `MegaHTTPApi.call()` is the single funnel every signed v6 request goes
 * through, so retrying there once - after the eviction, with a freshly negotiated identity - covers
 * push registration and every other v6 call.
 *
 * Remove this shim once the library retries an evicted identity itself.
 *
 * ## 4. RSA PKCS#1 v1.5 decryption
 *
 * Unlike the shims above this one is a client option, see eufyClientOptions. A camera hands out the
 * AES key of its P2P stream RSA-encrypted with PKCS#1 v1.5 padding. node-rsa decrypts that with
 * node's `crypto.privateDecrypt()`, which node builds without implicit rejection refuse since the
 * fix for CVE-2023-46809:
 *
 *     [p2p] [P2PClientProtocol.handleDataBinaryAndVideo] Error: AES key could not be decrypted!
 *     ... TypeError: RSA_PKCS1_PADDING is no longer supported for private decryption
 *
 * The whole stream is discarded then (iobroker-community-adapters/ioBroker.eusec#144). The old
 * workaround, `--security-revert=CVE-2023-46809`, is rejected by node 22 and later.
 * `enableEmbeddedPKCS1Support` makes node-rsa use its own JavaScript implementation instead, which
 * works on every node build. The keys are 1024 bit and decrypted once per stream, so the slower
 * implementation costs nothing noticeable.
 *
 * ## 5. Unknown device types
 *
 * The library creates an `UnknownDevice` without any states for device types it does not know. The
 * eufyCam C31 (T817L, type 10031, iobroker-community-adapters/ioBroker.eusec#156) is one of them.
 * Its owner reports that livestream, motion and person detection, light and alarm work once the type
 * is replaced by 60 (`SOLO_CAMERA_SPOTLIGHT_1080`). The device and the station list are the only
 * places the type comes from, so both are rewritten right after they are fetched. The raw params of
 * such a device are logged once, since the library no longer logs it as unknown.
 *
 * Known limit: type 60 has no pan/tilt command and carries battery states the wired C31 lacks. A
 * type of its own needs a C31 on the bench.
 *
 * The eufyCam C37 (T814X, type 10037, iobroker-community-adapters/ioBroker.eusec#198) is another
 * one: a battery camera with solar panel, light and 360 degree pan and tilt that connects to a
 * HomeBase. Of all known types, the eufyCam S4 (type 89, `CAMERA_S4`) maps the most of its params:
 * the C37 reports a param for every S4 property except `enabled` (6250), and the library treats the
 * S4 as a battery and an outdoor pan and tilt camera.
 *
 * Its owner confirms one lens, and livestream, motion detection, light, pan and tilt and the battery
 * states working. The two S4 properties the C37 has no param for are dropped from its metadata, which
 * the adapter creates its states from: the second lens (`dualCamWatchViewMode`) and `enabled`, which
 * would show the default `true` forever. The device list keeps the model (`T814X`) after the type
 * was replaced, so the model is what identifies a C37.
 *
 * Known limit: person and vehicle detection are unconfirmed. Settings are sent the way the library
 * sends them to an S4, which for detection types is the SoloCam S340 route
 * (`isOutdoorPanAndTiltCamera()`). Its params for notification types (6027), motion detection type
 * (1252) and auto night vision (1013) have no state.
 *
 * The Video Doorbell S4 (T8215, type 97, iobroker-community-adapters/ioBroker.eusec#217) is handled
 * as a Video Doorbell C31 (type 96). Behind a HomeBase 3 the library starts the livestream of a C31
 * with the generic request, and another project reports livestream, ring and battery of an S4 working
 * with exactly that request (keesmod/ha-eufy-cam#252). The E340 (type 94) would get a different one.
 *
 * Its owner confirms livestream with sound, ring, motion and person detection on a HomeBase 3. Its
 * AAC-ELD sound is converted, see eldAudio.ts.
 *
 * The S4 has no param for the two quality properties of a C31 (2730 and 2731), so their states stayed
 * empty. It reports the older ones instead: 1705 for streaming, which is also the command the library
 * sets the quality of a C31 with, and 1286 for recording. The library has no command for the recording
 * quality of a battery doorbell, so that property is read-only.
 *
 * Known limit: the quality labels are those of the C31 and unconfirmed for the S4. The recording
 * quality is a plain number, because the value of the S4 (4) has no label in the library.
 *
 * ## 6. Kept P2P connection
 *
 * The library marks every device type with a battery as an energy saving device and closes its P2P
 * connection 30 seconds after the last command, whether the device runs on its battery or on a power
 * supply or solar panel (iobroker-community-adapters/ioBroker.eusec#33). Every later command and
 * stream has to reconnect first. `P2PClientProtocol.updateRawStation()` is where the flag is set,
 * from the station list, so the stations configured in `keepConnectedStations` get it cleared right
 * after. The library then treats them like a mains powered station: no 30 second disconnect, and a
 * reconnect whenever the connection drops.
 *
 * This is an opt-in, not a correction: on a device that really runs on its battery it drains the
 * battery. Remove it once the library offers such an option itself.
 *
 * ## 7. Floodlight Cam E30
 *
 * The library defines the Floodlight Cam E30 (T8426, type 87) with exactly the properties of the
 * Floodlight Cam E340 (T8425, type 47), down to the T8425 specific command codes, and with its
 * commands. But `Device.isFloodLightT8425()`, which every station command and setter asks to pick
 * the payload, does not include it, so the E30 lands in branches written for older floodlights:
 * the preset commands are never sent, and the livestream start is rejected with
 * ERROR_INVALID_ACCOUNT (-104) (both reported in the forum). bropat/eufy-security-client#948 made
 * four E30 stream by sending them the T8425 payload. Every caller goes through the static
 * classifier, so it is widened there once.
 *
 * Known limit: only the livestream is confirmed on real cameras. Presets, talkback, calibration and
 * the light and detection settings now take the T8425 route as well, and so does pan and tilt, which
 * worked on the generic route before.
 *
 * ## 8. Excluded devices
 *
 * An instance gets every device and station of the account it logs in with. Two ioBroker
 * installations that share an account, one of them on a mobile data connection, both fetch the
 * events and pictures of every camera and connect to every station (forum topic 85382). The
 * serial numbers in `excludedDevices` are removed from the device and the station list right after
 * they are fetched, so the library never creates them: no states, no push events, no picture
 * downloads, no P2P connection. A device whose station is excluded goes with it, so excluding a
 * HomeBase excludes every device connected to it. A standalone device is its own station, so its
 * serial number removes both entries. The adapter deletes the states of a device that is no longer
 * in the lists on the next connect, as it does for one removed from the account.
 *
 * Known limit: a HomeBase that stays included still reports its excluded devices, for example their
 * battery level, and the library logs an error for each such report since it does not know the device.
 * Excluding the HomeBase as well, or not sharing the device with the account, avoids that.
 *
 * This is an option, not a correction; the library has no such filter.
 *
 * ## 9. P2P event pictures
 *
 * Newer firmware sends event pictures as `v2_eufysecurity` blobs: a JPEG whose header, with the
 * picture size in it, is encrypted. The library replaces that header with a standard one, so it has
 * to know the size. A picture downloaded from the cloud gets it by trial decoding
 * (`decodeImageAsync()`). A picture the station sends over P2P, which is how a device on a HomeBase
 * whose `picture_url` is a local path gets its picture, goes through the synchronous
 * `decodeImage()` instead, which assumes 288x176 4:2:0. An 800x600 picture of a Video Doorbell
 * (T8210) on a HomeBase 3 came out as a grey area with diagonal streaks (forum topic 85382). The
 * library hands the result to `EufySecurity.onStationImageDownload()`, where such a picture is
 * recognized by that fixed header and rebuilt with the trial decoding before anything stores it.
 *
 * Remove this shim once the library decodes P2P pictures at their real size.
 *
 * ## 10. P2P send queue
 *
 * The library queues every P2P command and sends the next one when the previous one is
 * acknowledged, when a new command is queued, or when the connection comes up. A command that has
 * waited longer than 120 seconds is dropped with ERROR_CONNECT_TIMEOUT instead of being sent, but
 * `_sendCommand()` then returns without moving on to the next command in the queue. Commands pile
 * up while a station is unreachable, so after the reconnect only the first stale one is dropped and
 * the rest stay. From then on every new command drops exactly one stale command and queues itself
 * behind the others, so it never goes out either - the queue does not drain until the adapter
 * restarts. On a live host a wired camera stopped streaming for two days after a 10-minute outage:
 * every livestream request logged only `Command aged out from send queue` for an older command.
 * The adapter moves on to the next queued command after each one that aged out.
 *
 * Remove this shim once the library continues with the queue after dropping a stale command.
 *
 * ## 11. Empty station list
 *
 * The library keeps its login token in driver.json and reuses it after a restart. From 2026-12-01 the
 * cloud answered such a stored login of one account with code 0 and empty lists instead of an error,
 * on two installations at once, while the Eufy app on the same account showed every camera:
 *
 *     [http] [HTTPApi.refreshStationData] No stations found.
 *     [http] [HTTPApi.refreshDeviceData] No devices found.
 *
 * Without an error the library never logs in again. Livestreams then fail with "no connection to
 * station" in the log and "mse: streams: unknown error" in the player, and an instance restarted in
 * that state deletes the states of every device it no longer gets. Deleting driver.json, which
 * forces a new login, fixed it (forum topic 85382).
 *
 * The station list is fetched before the device list and every device has a station, so an empty
 * station list is where the adapter logs in again and fetches the list once more. It uses the forced
 * login of the library's own token renewal, which keeps the stored login in use if the new one
 * fails. The library returns the same empty list when the request fails or the cloud answers with an
 * error code, so the adapter remembers the answer code of the station list request and logs in again
 * only after code 0: an outage or a refused request must not cost a login. It does that once until
 * a list with stations arrives, so an account without any device costs one extra login per adapter
 * start. Excluded stations do not count: the check runs before they are removed.
 *
 * Known limit: only the legacy login is renewed, and the library saves the new token only on the
 * next connect, so a restart reuses the stale one and logs in again once more. driver.json also
 * holds the v6 session and the device id; if a new legacy login does not bring the stations back,
 * deleting driver.json is still the way out, as the log message says. Until then an instance that
 * starts in this state still deletes the states of its devices, because the adapter removes every
 * device the lists no longer contain.
 *
 * This guards against a backend behaviour, not a library defect; keep it as long as the library
 * reuses stored tokens.
 *
 * ## 12. HomeBase 3 download
 *
 * `Station.startDownload()` sends a HomeBase 3 (T8030) download as `CMD_SET_PAYLOAD` JSON with an
 * RSA key, which the station answers with -104; the library itself marks the branch
 * `TODO: Implement HB3 Support!`. The HomeBase 3 takes the plain `CMD_DOWNLOAD_VIDEO` string pair
 * (path and account id), the same request other stations get, and sends its recordings
 * unencrypted, so no cipher is needed. Proven in forum topic 85382 (#109): every download on three
 * cameras answered 0. For a HomeBase 3 the shim sends that request; the library's check that the
 * camera has a download command is skipped, because the recording lives on the station and camera
 * types the library does not know have none. Every other station gets the library's method.
 *
 * Remove this shim once the library downloads from a HomeBase 3 itself; development has ended, so
 * most likely never.
 *
 * ## 13. Event picture size
 *
 * The library finds the size of a `v2_eufysecurity` picture (see 9.) by trial decoding with
 * `decodeV2ImageAuto()`: it tries a list of standard sizes, then widths within 25 % of the best
 * one. The picture of a Video Doorbell E340 (T8214) shows its two cameras one above the other,
 * 640x864; the detection settled on 720x768, which turns it into horizontal stripes of shifted
 * blocks (#212). Portrait pictures fail the same way. The shim runs the detection in a worker, where
 * `detectV2Picture()` checks the width against half to twice the detected one; that also keeps the
 * seconds of trial decoding off the adapter's main thread. Shim 9 uses the same function for P2P
 * pictures. The detections run one at a time with a time limit (`DETECT_LIMITS` in picture.ts): a
 * HomeBase 3 hands out the picture of every camera again after any event. A picture whose detection
 * is skipped keeps the size the library gives it; the first skip is logged.
 *
 * Remove this shim once the library finds the width of such pictures itself; development has ended,
 * so most likely never.
 *
 * ## 14. RTSP livestream status
 *
 * A station reports the number of RTSP viewers of a channel (P2P notification 6246), and the library
 * turns it into the events `station rtsp livestream start` and `stop` of the device on that channel.
 * A HomeBase 2 (T8010) sent it for channel 0 after every doorbell event, though none of its devices
 * uses that channel any more; the library logged `Station stop rtsp livestream error` with a
 * `DeviceNotFoundError` each time (#212). The adapter does not use these events. The shim hands on
 * the status of a channel with a device and drops the rest, saying so once.
 *
 * Remove this shim once the library ignores the status of a channel without device; development has
 * ended, so most likely never.
 *
 * ## 15. HomeBase chime of a doorbell that is its own station
 *
 * The library gives every battery doorbell the states `chimeHomebase`, `chimeHomebaseRingtoneType`
 * and `chimeHomebaseRingtoneVolume`, reads them from the doorbell's params and sends them to its
 * station. A doorbell that is its own station, such as a Video Doorbell E340 (T8214) linked to a
 * HomeBase 3, gets them sent to itself: it refuses ringtone and volume (-1), accepts the switch
 * without effect, and the values never follow what the eufy app sets on the HomeBase (#211). The
 * command the app sends to the HomeBase is unknown, so the shim drops the three states for such a
 * doorbell. A doorbell behind a HomeBase keeps them.
 *
 * Remove this shim once the HomeBase chime of such a doorbell can be set; that needs the app's
 * command to the HomeBase 3.
 *
 * ## 16. Local lookup answered by another device
 *
 * To connect to a station, the library also asks the local network for it, by broadcast when it has
 * no address, and every Eufy device there answers with its own P2P ID. The library clears the 20
 * second timeout of the search on any answer and compares the ID only afterwards. After the answer
 * of another device nothing ends the search any more: the session counts as connecting for good,
 * and connect() does nothing while it does. Only the cloud lookup goes on, and it cannot succeed
 * with an expired DSK key that could not be renewed. After a network outage at night a camera so
 * stayed without connection until the adapter restarted 17 hours later, while detections still
 * arrived by push (forum topic 85382 #117). The shim drops the answers of other devices, so the
 * timeout ends the search and the library schedules the next attempt, which also renews the key.
 *
 * Remove this shim once the library compares the ID before it clears the timeout; development has
 * ended, so most likely never.
 *
 * ## 17. Siren T8970
 *
 * The library creates an `UnknownDevice` for the siren (type 21, #217) and knows none of its
 * commands. The shim gives it the command to trigger and reset an alarm sound, which the adapter
 * creates two buttons from, and sends the commands of the eufy app for them, see siren.ts. The
 * device stays an `UnknownDevice`. Its params, their changes and what the station reports about it
 * are logged, because states for alarm, battery and volume need values from a real siren.
 *
 * Confirmed on a HomeBase 3 by the owner in #217, and by another project on a HomeBase 2.
 */

import {
    CommandName,
    CommandType,
    Device,
    DeviceType,
    EufySecurity,
    HTTPApi,
    MegaHTTPApi,
    P2PClientProtocol,
    P2PDataType,
    PropertyName,
    ResponseErrorCode,
    Station,
    WrongStationError,
} from 'eufy-security-client';
import type {
    ApiResponse,
    DeviceListResponse,
    EufySecurityConfig,
    HTTPApiRequest,
    IndexedProperty,
    MegaResult,
    StationListResponse,
} from 'eufy-security-client';

import { SirenLog, buildSirenCommand, isSiren, type SirenMessage } from './siren';
import { V2_DECODER, detectV2Picture, isFixedSizeV2Picture, redecodeV2Picture } from './picture';

/** Client options the adapter always passes to EufySecurity.initialize() - see section 4 above. */
export const eufyClientOptions: Pick<EufySecurityConfig, 'enableEmbeddedPKCS1Support'> = {
    enableEmbeddedPKCS1Support: true,
};

/** A known device type that serves an unknown one best, with the issue that tracks the unknown one. */
interface DeviceTypeSubstitute {
    type: DeviceType;
    issue: number;
}

/** Device types the library does not know, mapped to the known type that serves them best. */
const DEVICE_TYPE_SUBSTITUTES: Readonly<Record<number, DeviceTypeSubstitute>> = {
    10031: { type: DeviceType.SOLO_CAMERA_SPOTLIGHT_1080, issue: 156 }, // eufyCam C31 (T817L)
    10037: { type: DeviceType.CAMERA_S4, issue: 198 }, // eufyCam C37 (T814X)
    97: { type: DeviceType.BATTERY_DOORBELL_C31, issue: 217 }, // Video Doorbell S4 (T8215)
};

/** Properties of the substitute type that a device model has no param for, by model. */
const PROPERTIES_WITHOUT_PARAM: ReadonlyMap<unknown, readonly string[]> = new Map([
    ['T814X', [PropertyName.DeviceDualCamWatchViewMode, PropertyName.DeviceEnabled]], // eufyCam C37, #198
]);

/** Properties of the substitute type that a device model reports in another param, by model. */
const PROPERTIES_WITH_OTHER_PARAM: ReadonlyMap<unknown, Readonly<Record<string, object>>> = new Map([
    [
        'T8215', // Video Doorbell S4, #217
        {
            [PropertyName.DeviceVideoStreamingQuality]: {
                key: CommandType.CMD_BAT_DOORBELL_VIDEO_QUALITY,
                commandId: CommandType.CMD_BAT_DOORBELL_VIDEO_QUALITY,
            },
            [PropertyName.DeviceVideoRecordingQuality]: {
                key: CommandType.CMD_SET_RECORD_QUALITY,
                commandId: CommandType.CMD_SET_RECORD_QUALITY,
                writeable: false,
                states: undefined,
            },
        },
    ],
]);

/** The HomeBase chime settings the library gives every battery doorbell - see section 15 above. */
const HOMEBASE_CHIME_PROPERTIES: readonly string[] = [
    PropertyName.DeviceChimeHomebase,
    PropertyName.DeviceChimeHomebaseRingtoneType,
    PropertyName.DeviceChimeHomebaseRingtoneVolume,
];

/** An entry of a device or station list whose type was replaced, with the type it had before. */
export interface SubstitutedEntry {
    type: number;
    entry: Record<string, unknown>;
}

/**
 * Replaces unknown device types in a device or station list, in place.
 *
 * @param list The decrypted device or station list
 * @returns The entries that were changed, each with its original type
 */
export const substituteDeviceTypes = (list: unknown): SubstitutedEntry[] => {
    if (!Array.isArray(list)) {
        return [];
    }
    const replaced: SubstitutedEntry[] = [];
    for (const entry of list as Record<string, unknown>[]) {
        const type = entry?.device_type;
        const substitute = typeof type === 'number' ? DEVICE_TYPE_SUBSTITUTES[type] : undefined;
        if (substitute !== undefined) {
            replaced.push({ type: type as number, entry });
            entry.device_type = substitute.type;
        }
    }
    return replaced;
};

/**
 * Describes a substituted device the way the library describes an unknown one, so its owner can
 * post the parameters needed to give it a type of its own.
 *
 * @param substituted A device list entry returned by substituteDeviceTypes()
 * @returns A log line with the identifying fields and the raw params
 */
export const describeSubstitutedDevice = (substituted: SubstitutedEntry): string => {
    const { type, entry } = substituted;
    return (
        `Parameters of ${String(entry.device_name)} (type ${type}, model ${String(entry.device_model)}, ` +
        `firmware ${String(entry.main_sw_version)}, hardware ${String(entry.main_hw_version)}) - please post them ` +
        `in #${DEVICE_TYPE_SUBSTITUTES[type].issue} with serial numbers, IP addresses, WLAN names, keys and tokens replaced by xxx: ${JSON.stringify(
            entry.params,
        )}`
    );
};

/** Legacy application success code of the Eufy API. */
const LEGACY_SUCCESS_CODE = ResponseErrorCode.CODE_OK;

/** HTTP style success code the Mega/v6 backend returns instead. It is not a member of ResponseErrorCode. */
const HTTP_SUCCESS_CODE = 200;

/** Codes with which the v6 backend rejects an identity; MegaHTTPApi evicts the cache on both. */
const IDENTITY_REJECTED_CODES: readonly number[] = [
    ResponseErrorCode.CODE_NEED_NEGOTIATE_KEY,
    ResponseErrorCode.CODE_SIGNATURE_ERROR,
];

/**
 * Whether a v6 response says the identity it was signed with is no longer accepted. MegaHTTPApi has
 * dropped the cached identities by the time such a response is returned, so repeating the call
 * negotiates a new one.
 *
 * @param result The parsed body of a v6 API response
 * @returns true if the call should be repeated with a freshly negotiated identity
 */
export const isIdentityRejected = (result: unknown): boolean => {
    if (result === null || typeof result !== 'object') {
        return false;
    }
    const { code } = result as { code?: unknown };
    return typeof code === 'number' && IDENTITY_REJECTED_CODES.includes(code);
};

/**
 * Rewrites the HTTP style success code of a response body to the legacy one, in place. Only the
 * code is touched - the encrypted payload in `data` is passed through untouched.
 *
 * @param data The parsed body of an Eufy API response
 * @returns true if the code was rewritten, false if the body was left as it was
 */
export const normalizeSuccessCode = (data: unknown): boolean => {
    if (data === null || typeof data !== 'object') {
        return false;
    }
    const result = data as { code?: unknown };
    if (result.code !== HTTP_SUCCESS_CODE) {
        return false;
    }
    result.code = LEGACY_SUCCESS_CODE;
    return true;
};

/** Serial numbers of the stations whose P2P connection stays open - see section 6 above. */
const keptStations = new Set<string>();

/**
 * Normalizes the `keepConnectedStations` setting to a list of serial numbers. Admin stores it as an
 * array; a comma separated string is accepted as well.
 *
 * @param value The setting as read from the instance configuration
 * @returns The trimmed, upper case serial numbers without duplicates or empty entries
 */
export const parseSerialList = (value: unknown): string[] => {
    const items: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    const serials = items
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim().toUpperCase())
        .filter(item => item !== '');
    return [...new Set(serials)];
};

/**
 * Sets the stations whose P2P connection stays open, replacing the previous list.
 *
 * @param serials Serial numbers as returned by parseSerialList()
 */
export const keepStationsConnected = (serials: string[]): void => {
    keptStations.clear();
    for (const serial of serials) {
        keptStations.add(serial);
    }
};

/** Serial numbers of the devices and stations the instance ignores - see section 8 above. */
const excludedSerials = new Set<string>();

/**
 * Sets the devices and stations the instance ignores, replacing the previous list.
 *
 * @param serials Serial numbers as returned by parseSerialList()
 */
export const excludeDevices = (serials: string[]): void => {
    excludedSerials.clear();
    for (const serial of serials) {
        excludedSerials.add(serial);
    }
};

/**
 * Whether an entry of the device or the station list belongs to an excluded device or station.
 *
 * @param entry An entry of the decrypted device or station list
 * @returns true if its own serial number or the one of its station is excluded
 */
export const isExcludedEntry = (entry: unknown): boolean => {
    if (entry === null || typeof entry !== 'object') {
        return false;
    }
    const { device_sn, station_sn } = entry as { device_sn?: unknown; station_sn?: unknown };
    return [device_sn, station_sn].some(serial => typeof serial === 'string' && excludedSerials.has(serial));
};

/** `HTTPApi.apiPushCheck`, which is private. */
const LEGACY_PUSH_CHECK = 'v1/app/review/app_push_check';
const STATION_LIST = 'v2/house/station_list';

/**
 * Tells a push connection that never came up from one that closed after it was established. The
 * library emits "push close" for both, the first one also when neither backend accepted the token.
 *
 * @param warn Called once per failed attempt series, until push connects again
 * @returns Handlers for the "push connect" and "push close" events of EufySecurity
 */
export const watchPushConnection = (warn: (message: string) => void): { connect: () => void; close: () => void } => {
    let connected = false;
    let warned = false;
    return {
        connect: (): void => {
            connected = true;
            warned = false;
        },
        close: (): void => {
            if (!connected && !warned) {
                warned = true;
                warn(
                    'Push notifications could not be established. Events eufy delivers by push, such as motion and doorbell notifications, do not arrive until it reconnects.',
                );
            }
            connected = false;
        },
    };
};

/** Header of the answer to a local lookup; the library does not export its message types. */
const LOCAL_LOOKUP_RESPONSE = Buffer.from([0xf1, 0x41]);

/**
 * P2P ID in the answer to a local lookup, read like the library does.
 *
 * @param message The message as received
 * @returns e.g. "ABCDEFG-012345-HIJKL", undefined if the message is too short to hold an ID
 */
const lookupResponseId = (message: Buffer): string | undefined => {
    if (message.length < 24) {
        return undefined;
    }
    const text = (start: number, end: number): string => message.toString('utf8', start, end).replace(/\0+$/, '');
    return `${text(4, 12)}-${String(message.readUInt32BE(12)).padStart(6, '0')}-${text(16, 24)}`;
};

let patched = false;

/**
 * Applies every shim described at the top of this module. Must run before
 * EufySecurity.initialize(); applying it more than once is a no-op.
 *
 * @param log Called once per shim, the first time it has to correct something
 * @param warn Called when a shim finds the instance degraded, for example without stations
 */
export const applyEufyApiCompatibility = (log: (message: string) => void, warn: (message: string) => void): void => {
    if (patched) {
        return;
    }
    patched = true;

    // 1. Rewrite the HTTP style success code so the library understands its own responses.
    const originalRequest = HTTPApi.prototype.request;
    let reportedSuccessCode = false;

    HTTPApi.prototype.request = async function (
        request: HTTPApiRequest,
        withoutUrlPrefix?: boolean,
    ): Promise<ApiResponse> {
        const response = await originalRequest.call(this, request, withoutUrlPrefix);
        if (normalizeSuccessCode(response?.data) && !reportedSuccessCode) {
            reportedSuccessCode = true;
            log(
                'The Eufy API answers with the HTTP style code 200 where the legacy code 0 is expected. The adapter normalizes it - see bropat/eufy-security-client#975.',
            );
        }
        return response;
    };

    // 2. Ask the legacy push endpoint once, without the error the library logs for its expected rejection.
    let legacyPushRejected = false;

    HTTPApi.prototype.checkPushToken = async function (): Promise<boolean> {
        if (legacyPushRejected) {
            return false;
        }
        const response = await this.makePostRequest(LEGACY_PUSH_CHECK, {
            app_type: 'eufySecurity',
            transaction: `${Date.now()}`,
        });
        // No response: the library has logged why. Not a rejection, so the next reconnect asks again.
        if (response === undefined) {
            return false;
        }
        const { code, msg } = (response.data ?? {}) as { code?: unknown; msg?: unknown };
        if (code === 0) {
            return true;
        }
        legacyPushRejected = true;
        log(
            `The legacy push endpoint rejected this account (code ${String(code)}: ${String(msg)}), which is expected once it has been migrated to the v6 backend. The adapter stops asking it - push is delivered over v6.`,
        );
        return false;
    };

    // 3. Repeat a v6 call whose identity the backend rejected, using the renegotiated one.
    const originalCall = MegaHTTPApi.prototype.call;
    let reportedIdentityRetry = false;

    MegaHTTPApi.prototype.call = async function (host: string, path: string, payload: unknown): Promise<MegaResult> {
        const result = await originalCall.call(this, host, path, payload);
        if (!isIdentityRejected(result)) {
            return result;
        }
        if (!reportedIdentityRetry) {
            reportedIdentityRetry = true;
            log(
                'The v6 backend rejected a stored identity. The adapter repeats the call with a renegotiated one instead of reporting push as closed.',
            );
        }
        return originalCall.call(this, host, path, payload);
    };

    const sirenLog = new SirenLog(log);

    // 5. Give devices the library does not know a type it can handle.
    const originalGetDeviceList = HTTPApi.prototype.getDeviceList;
    const originalGetStationList = HTTPApi.prototype.getStationList;
    const reportedDeviceTypes = new Set<number>();
    const reportedDevices = new Set<unknown>();
    const reportSubstitutes = (substituted: SubstitutedEntry[]): void => {
        for (const { type } of substituted) {
            if (!reportedDeviceTypes.has(type)) {
                reportedDeviceTypes.add(type);
                log(
                    `Device type ${type} is not known to eufy-security-client. The adapter treats it as type ${DEVICE_TYPE_SUBSTITUTES[type].type} - see #${DEVICE_TYPE_SUBSTITUTES[type].issue}.`,
                );
            }
        }
    };

    // 8. Leave out the excluded devices and stations, before anything else looks at them.
    const reportedExclusions = new Set<string>();
    const removeExcluded = <T>(list: T[]): T[] => {
        if (!Array.isArray(list)) {
            return list;
        }
        return list.filter(entry => {
            if (!isExcludedEntry(entry)) {
                return true;
            }
            const { device_sn, station_sn, device_name, station_name } = entry as Record<string, unknown>;
            const serial = String(device_sn ?? station_sn);
            if (!reportedExclusions.has(serial)) {
                reportedExclusions.add(serial);
                log(
                    `${String(device_name ?? station_name)} (${serial}) is excluded in the instance settings: the adapter creates no states for it and does not connect to it.`,
                );
            }
            return false;
        });
    };

    HTTPApi.prototype.getDeviceList = async function (): Promise<DeviceListResponse[]> {
        const devices = removeExcluded(await originalGetDeviceList.call(this));
        sirenLog.devices(devices);
        const substituted = substituteDeviceTypes(devices);
        reportSubstitutes(substituted);
        for (const device of substituted) {
            if (!reportedDevices.has(device.entry.device_sn)) {
                reportedDevices.add(device.entry.device_sn);
                log(describeSubstitutedDevice(device));
            }
        }
        return devices;
    };

    // 11. Log in again once when the cloud answers the stored session with an empty station list.
    // The library returns the same empty list for a failed request, so the answer code tells them apart.
    const requestBeforeStationCheck = HTTPApi.prototype.request;
    let stationListAnswered = false;
    let reloggedForEmptyList = false;

    HTTPApi.prototype.request = async function (
        request: HTTPApiRequest,
        withoutUrlPrefix?: boolean,
    ): Promise<ApiResponse> {
        const response = await requestBeforeStationCheck.call(this, request, withoutUrlPrefix);
        if (request.endpoint === STATION_LIST) {
            stationListAnswered = response?.status === 200 && (response.data as { code?: unknown })?.code === 0;
        }
        return response;
    };

    const fetchStations = async (api: HTTPApi): Promise<StationListResponse[]> => {
        stationListAnswered = false;
        return originalGetStationList.call(api);
    };

    HTTPApi.prototype.getStationList = async function (): Promise<StationListResponse[]> {
        let fetched = await fetchStations(this);
        if (!Array.isArray(fetched)) {
            return fetched;
        }
        if (fetched.length > 0) {
            reloggedForEmptyList = false;
        } else if (stationListAnswered && !reloggedForEmptyList) {
            reloggedForEmptyList = true;
            warn(
                'The Eufy cloud reports no stations for this account. The adapter logs in to the Eufy cloud again. If the cameras stay missing although the Eufy app shows them, stop the instance, delete the file driver.json of the instance and start it again.',
            );
            // Same call as the library's own token renewal: the stored login stays in use if this one fails.
            await this.login({ force: true });
            fetched = await fetchStations(this);
        }
        const stations = removeExcluded(fetched);
        reportSubstitutes(substituteDeviceTypes(stations));
        return stations;
    };

    // Drop the properties of the substitute type that the real model has no param for, and read those
    // it reports in another param from there.
    const originalGetPropertiesMetadata = Device.prototype.getPropertiesMetadata;

    Device.prototype.getPropertiesMetadata = function (hidden?: boolean): IndexedProperty {
        const metadata = originalGetPropertiesMetadata.call(this, hidden);
        const raw = this.getRawDevice() as DeviceListResponse | undefined;
        // The library returns a fresh object on every call, so deleting from it is safe.
        for (const name of PROPERTIES_WITHOUT_PARAM.get(raw?.device_model) ?? []) {
            delete metadata[name];
        }
        for (const [name, change] of Object.entries(PROPERTIES_WITH_OTHER_PARAM.get(raw?.device_model) ?? {})) {
            if (metadata[name]) {
                // A copy: the property itself belongs to the library and is shared by all devices.
                metadata[name] = { ...metadata[name], ...change };
            }
        }
        // 15. A doorbell that is its own station has no HomeBase chime to set.
        if (raw?.device_sn && raw.device_sn === raw.station_sn) {
            for (const name of HOMEBASE_CHIME_PROPERTIES) {
                delete metadata[name];
            }
        }
        return metadata;
    };

    // 6. Keep the P2P connection of the configured battery devices open.
    const originalUpdateRawStation = P2PClientProtocol.prototype.updateRawStation;
    const reportedKeptStations = new Set<string>();

    P2PClientProtocol.prototype.updateRawStation = function (value: StationListResponse): void {
        originalUpdateRawStation.call(this, value);
        // The flag is private in the typings; it is a plain field at runtime.
        const session = this as unknown as { energySavingDevice: boolean };
        const serial = value?.station_sn;
        if (!session.energySavingDevice || !keptStations.has(serial)) {
            return;
        }
        session.energySavingDevice = false;
        if (!reportedKeptStations.has(serial)) {
            reportedKeptStations.add(serial);
            log(
                `Station ${serial} is a battery device, but it is configured to stay connected: its P2P connection is kept open and reopened when it drops, which drains the battery if the device is not on permanent power.`,
            );
        }
    };

    // 7. Send the Floodlight Cam E30 the commands of the Floodlight Cam E340 it is defined as.
    const originalIsFloodLightT8425 = Device.isFloodLightT8425;
    let reportedFloodlightE30 = false;

    Device.isFloodLightT8425 = function (type: number): boolean {
        if (originalIsFloodLightT8425.call(this, type)) {
            return true;
        }
        if (!Device.isFloodLightT8426(type)) {
            return false;
        }
        if (!reportedFloodlightE30) {
            reportedFloodlightE30 = true;
            log(
                'The library defines the Floodlight Cam E30 (T8426) like the Floodlight Cam E340 (T8425), but sends it the commands of older floodlights. The adapter makes it send the E340 commands.',
            );
        }
        return true;
    };

    // Shims 9 and 13 report the first size detection that was skipped (queue full, time limit, worker error).
    let reportedSkippedDetection = false;
    const skippedDetection = (reason: string): void => {
        if (!reportedSkippedDetection) {
            reportedSkippedDetection = true;
            log(
                `The adapter skipped the size detection of an event picture: ${reason}. Such a picture keeps the size the library gives it; further skips are not logged.`,
            );
        }
    };

    // 9. Rebuild a P2P event picture at its real size instead of the library's fixed 288x176.
    // The handler is private in the typings; the library calls it through `this` on every download.
    const client = EufySecurity.prototype as unknown as {
        onStationImageDownload: (station: Station, file: string, image: Buffer) => void;
    };
    const originalOnStationImageDownload = client.onStationImageDownload;
    let reportedFixedSizePicture = false;

    client.onStationImageDownload = function (station: Station, file: string, image: Buffer): void {
        if (!isFixedSizeV2Picture(image)) {
            originalOnStationImageDownload.call(this, station, file, image);
            return;
        }
        void redecodeV2Picture(image, skippedDetection).then(rebuilt => {
            if (rebuilt && !reportedFixedSizePicture) {
                reportedFixedSizePicture = true;
                log(
                    `The library rebuilt the event picture ${file} of station ${station.getSerial()} at a fixed 288x176. The adapter rebuilds it at its real size.`,
                );
            }
            originalOnStationImageDownload.call(this, station, file, rebuilt ?? image);
        });
    };

    // 10. Continue with the P2P send queue after a command that aged out in it.
    // Queue and send methods are private in the typings; the library calls them through `this`.
    type QueueSession = {
        _sendCommand: (message: { p2pCommand?: unknown; timestamp?: number }) => Promise<void>;
        sendQueuedMessage: () => void;
        MAX_COMMAND_QUEUE_TIMEOUT: number;
        rawStation: { station_sn: string };
    };
    const session = P2PClientProtocol.prototype as unknown as QueueSession;
    const originalSendCommand = session._sendCommand;
    let reportedAgedQueue = false;

    session._sendCommand = function (this: QueueSession, message) {
        const result = originalSendCommand.call(this, message);
        // Same test as the library, after its own, so a command it sent is never counted as aged.
        // An extra call after a sent command is harmless: the queue waits for its acknowledgement.
        const aged =
            message?.p2pCommand !== undefined && !(Date.now() - message.timestamp! <= this.MAX_COMMAND_QUEUE_TIMEOUT);
        if (aged) {
            if (!reportedAgedQueue) {
                reportedAgedQueue = true;
                log(
                    `Commands for station ${this.rawStation?.station_sn} waited too long in the P2P send queue. The adapter drops all of them instead of one per new command, so new commands are sent again.`,
                );
            }
            this.sendQueuedMessage();
        }
        return result;
    };

    // 12. Send a HomeBase 3 the plain download request it answers.
    // Session and raw station are private in the typings; they are plain fields at runtime.
    type DownloadStation = {
        rawStation?: { member?: { admin_user_id?: string } };
        p2pSession?: { sendCommandWithString: (command: object, customData: object) => void };
    };
    const originalStartDownload = Station.prototype.startDownload;

    Station.prototype.startDownload = async function (
        this: Station,
        device: Device,
        path: string,
        cipher_id?: number,
    ): Promise<void> {
        if (this.getDeviceType() !== DeviceType.HB3) {
            return originalStartDownload.call(this, device, path, cipher_id);
        }
        if (device.getStationSerial() !== this.getSerial()) {
            throw new WrongStationError('Device is not managed by this station', {
                context: { device: device.getSerial(), station: this.getSerial() },
            });
        }
        const internal = this as unknown as DownloadStation;
        const account = internal.rawStation?.member?.admin_user_id;
        if (!internal.p2pSession || !account) {
            throw new Error(
                'cannot send the HomeBase 3 download command: the library has no P2P session or account id',
            );
        }
        internal.p2pSession.sendCommandWithString(
            {
                commandType: CommandType.CMD_DOWNLOAD_VIDEO,
                strValue: path,
                strValueSub: account,
                channel: device.getChannel(),
            },
            { command: { name: CommandName.DeviceStartDownload, value: { path } } },
        );
        return Promise.resolve();
    };

    // 13. Find the size of a cloud event picture in a worker, with the width check.
    // The library calls the detection through the decoder's module object, so replacing it there takes effect.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const v2Decoder = require(V2_DECODER) as { decodeV2ImageAuto: (data: Buffer) => Promise<object | null> };
    let reportedPictureSize = false;

    v2Decoder.decodeV2ImageAuto = async function (data: Buffer): Promise<object | null> {
        const picture = await detectV2Picture(data, skippedDetection);
        if (!picture) {
            return null;
        }
        const { jpeg, width, height, subsampling, lowConfidence, detectedWidth, detectedHeight } = picture;
        if (width !== detectedWidth && !reportedPictureSize) {
            reportedPictureSize = true;
            log(
                `The library detected the size of an event picture as ${detectedWidth}x${detectedHeight}, which shears it into stripes. The adapter rebuilds it at ${width}x${height}.`,
            );
        }
        return { jpeg, width, height, subsampling, lowConfidence };
    };

    // 14. Drop the RTSP livestream status of a station channel without device.
    // The handlers and the device lookup are private in the typings; the library calls them through `this`.
    type StatusHandler = (this: StatusClient, station: Station, channel: number) => void;
    type StatusClient = {
        getStationDevice: (stationSN: string, channel: number) => Promise<Device>;
        onStartStationRTSPLivestream: StatusHandler;
        onStopStationRTSPLivestream: StatusHandler;
    };
    const statusClient = EufySecurity.prototype as unknown as StatusClient;
    let reportedChannelWithoutDevice = false;

    for (const name of ['onStartStationRTSPLivestream', 'onStopStationRTSPLivestream'] as const) {
        const originalHandler = statusClient[name];
        statusClient[name] = function (this: StatusClient, station: Station, channel: number): void {
            // The lookup waits for the device list, as the library's own handler does.
            this.getStationDevice(station.getSerial(), channel).then(
                () => originalHandler.call(this, station, channel),
                () => {
                    if (!reportedChannelWithoutDevice) {
                        reportedChannelWithoutDevice = true;
                        log(
                            `The livestream status of channel ${channel} of station ${station.getSerial()} has no device on that channel. The adapter ignores such a status instead of logging an error for it.`,
                        );
                    }
                },
            );
        };
    }

    // 16. Keep the timeout of a station search when another device answers the local lookup.
    // The handler is private in the typings; the library calls it through `this` for every message.
    type LookupSession = {
        connected: boolean;
        handleMsg: (message: Buffer, sender: { address: string; port: number }) => void;
        rawStation: { station_sn: string; p2p_did: string };
    };
    const lookupSession = P2PClientProtocol.prototype as unknown as LookupSession;
    const originalHandleMsg = lookupSession.handleMsg;
    let reportedForeignLookup = false;

    lookupSession.handleMsg = function (this: LookupSession, message, sender): void {
        // A connected session ignores these answers itself.
        if (
            this.connected ||
            !message.subarray(0, 2).equals(LOCAL_LOOKUP_RESPONSE) ||
            lookupResponseId(message) === this.rawStation.p2p_did
        ) {
            originalHandleMsg.call(this, message, sender);
            return;
        }
        if (!reportedForeignLookup) {
            reportedForeignLookup = true;
            log(
                `Another device answered the local search for station ${this.rawStation.station_sn}. The library would stop trying to reach the station; the adapter ignores such answers, so it keeps trying.`,
            );
        }
    };

    // 17. Trigger and stop the siren T8970, and log what is known about it.
    const originalGetCommands = Device.prototype.getCommands;

    Device.prototype.getCommands = function (): CommandName[] {
        return isSiren(this.getRawDevice()) ? [CommandName.DeviceTriggerAlarmSound] : originalGetCommands.call(this);
    };

    // Session and raw station are private in the typings; they are plain fields at runtime.
    type SirenStation = {
        rawStation?: { member?: { admin_user_id?: string } };
        p2pSession?: { sendCommandWithStringPayload: (command: object, customData: object) => void };
    };
    const originalTriggerDeviceAlarmSound = Station.prototype.triggerDeviceAlarmSound;

    // resetDeviceAlarmSound() calls this with 0 seconds.
    Station.prototype.triggerDeviceAlarmSound = function (this: Station, device: Device, seconds: number): void {
        if (!isSiren(device.getRawDevice())) {
            originalTriggerDeviceAlarmSound.call(this, device, seconds);
            return;
        }
        if (device.getStationSerial() !== this.getSerial()) {
            throw new WrongStationError('Device is not managed by this station', {
                context: { device: device.getSerial(), station: this.getSerial() },
            });
        }
        const internal = this as unknown as SirenStation;
        const account = internal.rawStation?.member?.admin_user_id;
        if (!internal.p2pSession || !account) {
            throw new Error('cannot send the siren command: the library has no P2P session or account id');
        }
        const channel = device.getChannel();
        sirenLog.command(device.getName(), seconds > 0, channel);
        internal.p2pSession.sendCommandWithStringPayload(buildSirenCommand(account, channel, seconds > 0), {
            command: { name: CommandName.DeviceTriggerAlarmSound, value: seconds },
        });
    };

    // The handlers are private in the typings; the library calls them through `this`. Logging must
    // never keep a message from them.
    const observe = (action: () => void): void => {
        try {
            action();
        } catch (error) {
            log(`The adapter could not log a message about the siren: ${String(error)}`);
        }
    };
    type MessageSession = {
        handleData: (message: SirenMessage & { dataType: number }) => void;
        rawStation: { station_sn: string; p2p_did: string };
    };
    const messageSession = P2PClientProtocol.prototype as unknown as MessageSession;
    const originalHandleData = messageSession.handleData;

    messageSession.handleData = function (this: MessageSession, message): void {
        // The handler decrypts the message in place, so it is read before.
        if (message.dataType === P2PDataType.CONTROL || message.dataType === P2PDataType.DATA) {
            const kind = message.dataType === P2PDataType.CONTROL ? 'report' : 'result';
            observe(() => sirenLog.message(this.rawStation, message, kind));
        }
        originalHandleData.call(this, message);
    };

    const pushClient = EufySecurity.prototype as unknown as { onPushMessage: (message: unknown) => void };
    const originalOnPushMessage = pushClient.onPushMessage;

    pushClient.onPushMessage = function (message: unknown): void {
        observe(() => sirenLog.push(message));
        originalOnPushMessage.call(this, message);
    };
};
