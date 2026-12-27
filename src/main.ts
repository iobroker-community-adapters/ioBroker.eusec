/*
 * Created with @iobroker/create-adapter v2.5.0
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
import { Adapter, type AdapterOptions, getAbsoluteInstanceDataDir } from '@iobroker/adapter-core';
import * as I18n from '@iobroker/adapter-core/i18n';
import * as path from 'node:path';
import {
    type Camera,
    type Device,
    type Station,
    type EufySecurityConfig,
    type CommandResult,
    type PropertyValue,
    type StreamMetadata,
    type PropertyMetadataNumeric,
    VideoCodec,
    type PropertyMetadataAny,
    type LoginOptions,
    type Picture,
    P2PConnectionType,
    EufySecurity,
    CommandType,
    PropertyName,
    CommandName,
    PanTiltDirection,
    PresetPositionType,
    DeviceNotFoundError,
    StationNotFoundError,
    ensureError,
    LogLevel,
    UnknownDevice,
    type PushMessage,
} from 'eufy-security-client';
import { getAlpha2Code as getCountryCode } from 'i18n-iso-countries';
import { isValid as isValidLanguageCode } from '@cospired/i18n-iso-languages';
import type { Readable, Writable } from 'node:stream';
import childProcess from 'node:child_process';
import pathToGo2rtc from 'go2rtc-static';
import pathToFfmpeg from 'ffmpeg-for-homebridge';

import { DeviceStateID, DataLocation, StationStateID } from './lib/types';
import {
    checkWriteConfirmation,
    commonChanged,
    compareVersions,
    convertCamelCaseToSnakeCase,
    deleteDeviceObjects,
    deleteEmptyUnknownChannels,
    deleteObjectTree,
    ensureObject,
    findObsoleteStations,
    getImageAsHTML,
    handleUpdate,
    pollingIntervalMinutes,
    propertyRole,
    removeFiles,
    setPropertyState,
    setStateChangedAsync,
    toStateValue,
    WRITE_CONFIRM_TIMEOUT_MS,
} from './lib/utils';
import { handleMessage, isDeviceManagerCommand } from './lib/messages';
import type { PersistentData } from './lib/interfaces';
import { describePictureData, getPictureExtension, isStoredPicture, schedulePictureOverP2P } from './lib/picture';
import { ioBrokerLogger } from './lib/log';
import {
    applyEufyApiCompatibility,
    eufyClientOptions,
    keepStationsConnected,
    excludeDevices,
    parseSerialList,
    watchPushConnection,
} from './lib/eufyApiCompat';
import {
    buildPlayerUrl,
    buildRtspUrl,
    compatStreamSource,
    GO2RTC_HEALTHY_RUNTIME,
    go2rtcStreamName,
    httpsPortProblem,
    pickHostAddress,
    rememberRefusedClient,
    TLS_REFUSED_CLIENTS_MAX,
    streamToGo2rtcFailed,
    tlsHandshakeClient,
} from './lib/go2rtc';
import { removeTlsFiles, writeTlsFiles } from './lib/go2rtcTls';
import { createLineSplitter } from './lib/lines';
import { commandResultError } from './lib/commandResult';
import { renderStreamOverview, type StreamInfo } from './lib/overview';
import {
    fixedStreamingQualities,
    isAutoStreamingQuality,
    LIVESTREAM_QUALITY_LABELS,
    type QualityStates,
    resolveStreamingQuality,
} from './lib/quality';
import { createVideoFilter, streamToGo2rtc } from './lib/video';
import { decodeEldAudio, isEldAudio } from './lib/eldAudio';
import { OnDemandStreams, startUntilDelivered } from './lib/ondemand';
import { RecordingDownloader, detectionClipSource, recordingPathOf } from './lib/recording';
import {
    ClipRecorder,
    fetchStreamCounts,
    isClipTrigger,
    normalizeClipConfig,
    protectClipFolder,
    pruneAllClips,
    removeClipFolder,
    type ClipConfig,
    type LivestreamStart,
} from './lib/clip';
import { canGetClip, livestreamBusyWith } from './lib/clipDevices';
import {
    buildSerialOptions,
    DEVICE_CHOICES_COMMAND,
    deviceListsLoaded,
    offersStation,
    parseDeviceChoiceRequest,
    type DeviceChoice,
    type DeviceChoiceKind,
} from './lib/deviceChoices';
import { EusecDeviceManager } from './lib/deviceManager';
import { GO2RTC_VERSION, provideGo2rtc } from './lib/go2rtcBinary';
import { healthFindings, recentlyRefused, type HealthStatus } from './lib/health';
import { parseTalkbackSource, pipeToTalkback, talkbackFfmpegArgs, waitForDeviceEvent } from './lib/talkback';
import { registerUsedResource } from './lib/usedResources';

/** Restart backoff for go2rtc: 1s, 2s, 4s ... capped, reset once it stayed up for a while. */
const GO2RTC_RESTART_DELAY_MIN = 1000;
const GO2RTC_RESTART_DELAY_MAX = 30000;

/** Default of the setting "Wait for camera data (sec)" - the library gives up after 5 seconds. */
const LIVESTREAM_DATA_WAIT_DEFAULT = 15;
/**
 * Time a camera gets to deliver its first picture on top of the maximum livestream duration. The
 * library counts that duration from the start command, the adapter from the first picture, and
 * the library's timer stays as a safety net for starts that never deliver.
 */
const LIVESTREAM_START_ALLOWANCE = 120;
/** sendTo command of the "Streams" tab in the instance settings. */
const STREAM_OVERVIEW_COMMAND = 'streamOverview';

export class euSec extends Adapter {
    private eufy!: EufySecurity;

    private persistentFile: string = 'adapter.json';
    private persistentDriverFile: string = 'driver.json';
    private logger!: ioBrokerLogger;
    private readonly push = watchPushConnection(message => this.logger.warn(message));
    private persistentData: PersistentData = {
        version: '',
    };
    private captchaId: string | null = null;
    private verify_code = false;
    /** The go2rtc binary - the pinned upstream release, or go2rtc-static if that cannot be had. */
    private go2rtcPath: string | undefined = pathToGo2rtc ?? undefined;
    private go2rtcProcess: childProcess.ChildProcess | undefined = undefined;
    private go2rtcRestartTimeout: ioBroker.Timeout | undefined = undefined;
    private go2rtcRestarts = 0;
    /** Start time of the running go2rtc process. */
    private go2rtcStartedAt = 0;
    /** Which go2rtc binary the adapter found, for admin's page "Health". */
    private go2rtcStatus: HealthStatus['go2rtc'] = 'pending';
    /** Why livestreams on demand could not start. */
    private onDemandError: string | undefined = undefined;
    /** Clip devices are configured, but go2rtc is not available. */
    private clipsWithoutGo2rtc = false;
    /** Cards of admin's Device Manager; answers dm:* messages itself. */
    private deviceManager: EusecDeviceManager | undefined = undefined;
    private terminating = false;
    /** Running talkbacks by device serial; aborting one stops its encoder. */
    private readonly talkbacks = new Map<string, AbortController>();
    /** Devices whose event picture is being fetched from the station over P2P (#136). */
    private readonly p2pPictureRequests = new Set<string>();
    /** Maximum livestream duration per device, counted from the first picture. */
    private readonly livestreamTimeouts = new Map<string, ioBroker.Timeout | undefined>();
    /** Devices and qualities the streaming quality hints were logged for in this run. */
    private readonly qualityHints = new Set<string>();
    /** The address the URLs use because no host name is configured. */
    private hostnameAuto: string | undefined = undefined;
    /** Feeds go2rtc on request instead of pushing, see the setting "Start livestreams on demand". */
    private onDemand: OnDemandStreams | undefined = undefined;
    private clips: ClipRecorder | undefined = undefined;
    private recordings: RecordingDownloader | undefined = undefined;
    /** Port of the https listener of go2rtc, set once its certificate files are written. */
    private httpsPort: number | undefined = undefined;
    /** Clients that refused the certificate of the https player, told about once each. */
    private readonly tlsRefusedClients = new Set<string>();
    /** Time of the last refusal per client, for the Health finding; capped like the set. */
    private readonly tlsLastRefusal = new Map<string, number>();
    private clipConfig: ClipConfig = { devices: [], duration: 15, keep: 10 };
    /** Devices whose on-demand stop waits for the end of their talkback. */
    private readonly stopsAfterTalkback = new Set<string>();

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'eusec',
        });

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));

        // Safety net, registered once: onUnload does not run on every way out (uncaught exception),
        // and a surviving go2rtc would hold the configured ports against the next start.
        process.on('exit', () => this.go2rtcProcess?.kill());
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    private async onReady(): Promise<void> {
        this.logger = new ioBrokerLogger(this.log);

        await this.setObjectNotExistsAsync('verify_code', {
            type: 'state',
            common: {
                name: '2FA verification code',
                type: 'string',
                role: 'state',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('received_captcha_html', {
            type: 'state',
            common: {
                name: 'Received captcha image HTML',
                type: 'string',
                role: 'state',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('captcha', {
            type: 'state',
            common: {
                name: 'Enter captcha',
                type: 'string',
                role: 'state',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('info', {
            type: 'channel',
            common: {
                name: 'info',
            },
            native: {},
        });
        await ensureObject(this, 'info.connection', {
            type: 'state',
            common: {
                name: 'Global connection',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateAsync('info.connection', { val: false, ack: true });
        await ensureObject(this, 'info.push_connection', {
            type: 'state',
            common: {
                name: 'Push notification connection',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateAsync('info.push_connection', { val: false, ack: true });
        await ensureObject(this, 'info.mqtt_connection', {
            type: 'state',
            common: {
                name: 'MQTT connection',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateAsync('info.mqtt_connection', { val: false, ack: true });
        // Before the cloud login, so the Device Manager answers while a captcha or code is pending.
        await I18n.init(path.join(__dirname, '..', 'admin'), this);
        this.deviceManager = new EusecDeviceManager(this);

        try {
            const connection = await this.getStatesAsync('*.connection');
            for (const id of Object.keys(connection ?? {})) {
                await this.setStateAsync(id, { val: false, ack: true });
            }
        } catch (error) {
            this.logger.error('Reset connection states - Error', error);
        }

        try {
            const sensorList = [
                PropertyName.DeviceMotionDetected,
                PropertyName.DevicePersonDetected,
                PropertyName.DeviceSoundDetected,
                PropertyName.DeviceCryingDetected,
                PropertyName.DevicePetDetected,
                PropertyName.DeviceRinging,
            ];
            for (const sensorName of sensorList) {
                const sensors = await this.getStatesAsync(`*.${convertCamelCaseToSnakeCase(sensorName)}`);
                for (const id of Object.keys(sensors ?? {})) {
                    await this.setStateAsync(id, { val: false, ack: true });
                }
            }
        } catch (error) {
            this.logger.error('Reset sensor states - Error', error);
        }

        try {
            if (await this.fileExistsAsync(this.namespace, this.persistentFile)) {
                const fileContent = await this.readFileAsync(this.namespace, this.persistentFile);
                this.persistentData = JSON.parse(fileContent.file.toString('utf8')) as PersistentData;
            }
        } catch (error) {
            this.logger.debug('No adapter stored data from last exit found.', error);
        }

        let persistentDriverData = '{}';
        try {
            if (await this.fileExistsAsync(this.namespace, this.persistentDriverFile)) {
                const fileContent = await this.readFileAsync(this.namespace, this.persistentDriverFile);
                persistentDriverData = fileContent.file.toString('utf8');
            }
        } catch (error) {
            this.logger.debug('No driver stored data from last exit found.', error);
        }

        this.subscribeStates('verify_code');
        this.subscribeStates('captcha');

        // The --security-revert=CVE-2023-46809 workaround that used to be applied here is gone:
        // it was only ever needed on node 20.11.1 and later, and node 22 and newer - the adapter
        // declares node 24 in "engines" - reject the flag outright ("Attempt to revert an unknown
        // CVE", exit code 12), which keeps the adapter process from starting at all. Removing a
        // flag left over from an older installation therefore cannot be done from in here; the
        // empty common.nodeProcessParams in io-package.json clears it when the adapter is upgraded.
        const hosts = await this.getForeignObjectsAsync('system.host.*', 'host');
        if (hosts !== undefined && hosts !== null && Object.values(hosts).length !== 0) {
            if (this.config.hostname === '') {
                // The host this instance runs on - with several hosts the first one is any of them.
                const host = hosts[`system.host.${this.host}`] ?? Object.values(hosts)[0];
                // The name of the host is often not resolvable by the devices that play the
                // livestream (tablets, phones, dashboards) - its address in the LAN is.
                this.config.hostname =
                    pickHostAddress(host.native.hardware?.networkInterfaces) ?? host.native.os.hostname;
                this.hostnameAuto = this.config.hostname;
            }
        }

        const systemConfig = await this.getForeignObjectAsync('system.config');
        let countryCode = undefined;
        let languageCode = undefined;
        if (systemConfig) {
            countryCode = getCountryCode(systemConfig.common.country!, 'en');
            if (isValidLanguageCode(systemConfig.common.language)) {
                languageCode = systemConfig.common.language;
            }
        }
        if (this.config.country !== 'iobroker') {
            countryCode = this.config.country;
        }

        // Handling adapter version update
        try {
            const currentVersion = this.version!;
            const previousVersion = this.persistentData.version ?? '';
            if (previousVersion !== currentVersion) {
                this.logger.debug(
                    `Handling of adapter update - currentVersion: ${currentVersion} previousVersion: ${previousVersion}`,
                );
                if (compareVersions(previousVersion, currentVersion) < 0) {
                    await handleUpdate(this, this.logger, previousVersion);
                }
                this.persistentData.version = currentVersion;
                await this.writePersistentData();
            }
        } catch (error) {
            this.logger.error(`Handling of adapter update - Error:`, error);
        }

        let connectionType = P2PConnectionType.QUICKEST;
        if (this.config.p2pConnectionType === 'only_local') {
            connectionType = P2PConnectionType.ONLY_LOCAL;
        }

        if (this.config.username !== '' && this.config.password !== '') {
            const config: EufySecurityConfig = {
                ...eufyClientOptions,
                username: this.config.username,
                password: this.config.password,
                country: countryCode,
                language: languageCode,
                persistentData: persistentDriverData,
                eventDurationSeconds: this.config.eventDuration,
                p2pConnectionSetup: connectionType,
                pollingIntervalMinutes: pollingIntervalMinutes(this.config.pollingInterval, message =>
                    this.log.warn(message),
                ),
                acceptInvitations: this.config.acceptInvitations,
                logging: {
                    level:
                        this.log.level === 'silly'
                            ? LogLevel.Trace
                            : this.log.level === 'debug'
                              ? LogLevel.Debug
                              : this.log.level === 'info'
                                ? LogLevel.Info
                                : this.log.level === 'warn'
                                  ? LogLevel.Warn
                                  : this.log.level === 'error'
                                    ? LogLevel.Error
                                    : LogLevel.Info,
                },
            };

            // Must happen before initialize(), the first API call is made during login.
            keepStationsConnected(parseSerialList(this.config.keepConnectedStations));
            excludeDevices(parseSerialList(this.config.excludedDevices));
            this.clipConfig = normalizeClipConfig({
                devices: parseSerialList(this.config.clipDevices),
                duration: this.config.clipDuration,
                keep: this.config.clipKeep,
            });
            await protectClipFolder(path.join(getAbsoluteInstanceDataDir(this), 'clips'), message =>
                this.logger.debug(message),
            );
            await pruneAllClips(path.join(getAbsoluteInstanceDataDir(this), 'clips'), this.clipConfig.keep, message =>
                this.logger.debug(message),
            );
            applyEufyApiCompatibility(
                message => this.logger.info(message),
                message => this.logger.warn(message),
            );

            this.eufy = await EufySecurity.initialize(config, this.logger);
            this.eufy.on('persistent data', (data: string) => this.onPersistentData(data));
            this.eufy.on('station added', (station: Station) => this.onStationAdded(station));
            this.eufy.on('device added', (device: Device) => this.onDeviceAdded(device));
            this.eufy.on('station removed', (station: Station) => this.onStationRemoved(station));
            this.eufy.on('device removed', (device: Device) => this.onDeviceRemoved(device));
            this.eufy.on('push connect', () => this.onPushConnect());
            this.eufy.on('push close', () => this.onPushClose());
            this.eufy.on('mqtt connect', () => this.onMQTTConnect());
            this.eufy.on('mqtt close', () => this.onMQTTClose());
            this.eufy.on('connect', () => this.onConnect());
            this.eufy.on('close', () => this.onClose());

            this.eufy.on('device property changed', (device: Device, name: string, value: PropertyValue) =>
                this.onDevicePropertyChanged(device, name, value),
            );

            if (this.clipConfig.devices.length > 0) {
                this.recordings = new RecordingDownloader(
                    {
                        getDevice: serial => this.eufy.getDevice(serial),
                        getStation: serial => this.eufy.getStation(serial),
                        clipLength: async serial => {
                            const device = await this.eufy.getDevice(serial);
                            return device.hasProperty(PropertyName.DeviceRecordingClipLength)
                                ? device.getPropertyValue(PropertyName.DeviceRecordingClipLength)
                                : undefined;
                        },
                        // The library's emitter is typed per event; the downloader only needs on/off.
                        events: {
                            on: (event, listener) => this.eufy.on(event as never, listener as never),
                            off: (event, listener) => this.eufy.off(event as never, listener as never),
                        },
                        publish: (serial, file) => this.publishClip(serial, file),
                        setTimeout: (callback, ms) => this.setTimeout(callback, ms),
                        clearTimeout: timer => this.clearTimeout(timer as ioBroker.Timeout | undefined),
                        log: {
                            debug: message => this.logger.debug(message),
                            info: message => this.logger.info(message),
                            warn: message => this.logger.warn(message),
                        },
                    },
                    {
                        dir: path.join(getAbsoluteInstanceDataDir(this), 'clips'),
                        ffmpeg: pathToFfmpeg || 'ffmpeg',
                        keep: this.clipConfig.keep,
                    },
                );
                this.eufy.on('push message', (message: PushMessage) => void this.onRecordingPush(message));
            }

            this.eufy.on('station command result', (station: Station, result: CommandResult) =>
                this.onStationCommandResult(station, result),
            );
            this.eufy.on(
                'station livestream start',
                (
                    station: Station,
                    device: Device,
                    metadata: StreamMetadata,
                    videostream: Readable,
                    audiostream: Readable,
                ) => this.onStationLivestreamStart(station, device, metadata, videostream, audiostream),
            );
            this.eufy.on('station livestream stop', (station: Station, device: Device) =>
                this.onStationLivestreamStop(station, device),
            );
            this.eufy.on('station rtsp url', (station: Station, device: Device, value: string) =>
                this.onStationRTSPUrl(station, device, value),
            );
            this.eufy.on('station property changed', (station: Station, name: string, value: PropertyValue) =>
                this.onStationPropertyChanged(station, name, value),
            );
            this.eufy.on('station connect', (station: Station) => this.onStationConnect(station));
            this.eufy.on('station close', (station: Station) => this.onStationClose(station));
            this.eufy.on('tfa request', () => this.onTFARequest());
            this.eufy.on('captcha request', (captchaId: string, captcha: string) =>
                this.onCaptchaRequest(captchaId, captcha),
            );
            // A camera that has to wake up first takes up to a minute to the first picture, which the
            // library would subtract from the livestream. The adapter counts from the first picture.
            this.eufy.setCameraMaxLivestreamDuration(
                this.config.maxLivestreamDuration > 0
                    ? this.config.maxLivestreamDuration + LIVESTREAM_START_ALLOWANCE
                    : 0,
            );

            await this.eufy.connect();

            this.go2rtcPath =
                (await provideGo2rtc({
                    dir: getAbsoluteInstanceDataDir(this),
                    platform: process.platform,
                    arch: process.arch,
                    // "6" on a Raspberry Pi Zero or 1, a string in config.gypi.
                    armVersion: (process.config.variables as { arm_version?: string }).arm_version,
                    log: {
                        info: message => this.logger.info(message),
                        warn: message => this.logger.warn(message),
                    },
                })) ?? this.go2rtcPath;
            this.go2rtcStatus = !this.go2rtcPath ? 'missing' : this.go2rtcPath === pathToGo2rtc ? 'bundled' : 'current';
            if (this.go2rtcPath && this.go2rtcPath === pathToGo2rtc) {
                this.logger.warn(
                    `Using the bundled go2rtc 1.9.4 instead of ${GO2RTC_VERSION} - its compatibility streams can stop answering until the adapter is restarted`,
                );
            }

            if (this.go2rtcPath) {
                const go2rtcConfig: {
                    [index: string]: {
                        [index: string]: string | string[] | number | null;
                    };
                } = {
                    api: {
                        listen: `:${this.config.go2rtc_api_port}`,
                        // The livestream player has to be served by go2rtc itself: go2rtc
                        // answers a WebSocket from a different origin with "403 Forbidden",
                        // so a page delivered by the web adapter could not play anything.
                        static_dir: path.join(__dirname, '..', 'www'),
                    },
                    rtsp: {
                        listen: `:${this.config.go2rtc_rtsp_port}`,
                    },
                    srtp: {
                        listen: `:${this.config.go2rtc_srtp_port}`,
                    },
                    webrtc: {
                        listen: `:${this.config.go2rtc_webrtc_port}`,
                    },
                    ffmpeg: {
                        bin: pathToFfmpeg !== '' && pathToFfmpeg !== undefined ? pathToFfmpeg : 'ffmpeg',
                    },
                    streams: {},
                };
                const https = await this.prepareHttps();
                if (https) {
                    go2rtcConfig.api.tls_listen = `:${https.port}`;
                    go2rtcConfig.api.tls_cert = https.cert;
                    go2rtcConfig.api.tls_key = https.key;
                    this.httpsPort = https.port;
                    this.logger.info(`Livestream player served over https on port ${https.port}`);
                }
                if (this.config.go2rtc_rtsp_username !== '' && this.config.go2rtc_rtsp_password !== '') {
                    go2rtcConfig.rtsp.username = this.config.go2rtc_rtsp_username;
                    go2rtcConfig.rtsp.password = this.config.go2rtc_rtsp_password;
                }
                if (this.config.livestreamOnDemand) {
                    const stations = new Map<string, string>();
                    const names = new Map<string, string>();
                    for (const device of await this.eufy.getDevices()) {
                        stations.set(device.getSerial(), device.getStationSerial());
                        names.set(device.getSerial(), device.getName());
                    }
                    this.onDemand = new OnDemandStreams({
                        start: serial => this.startOnDemandLivestream(serial),
                        stop: serial => this.stopOnDemandLivestream(serial),
                        // One P2P session per station carries a single livestream: starting a
                        // second device of the station ends the first one.
                        group: serial => stations.get(serial),
                        inUse: serial => this.talkbacks.has(serial),
                        name: serial => names.get(serial),
                        setTimeout: (callback, ms) => this.setTimeout(callback, ms),
                        clearTimeout: timer => this.clearTimeout(timer as ioBroker.Timeout | undefined),
                        log: {
                            debug: message => this.logger.debug(message),
                            info: message => this.logger.info(message),
                            warn: message => this.logger.warn(message),
                        },
                    });
                    try {
                        await this.onDemand.listen();
                    } catch (error) {
                        this.logger.error('Livestreams on demand are unavailable', error);
                        this.onDemandError = (error instanceof Error && error.message) || String(error);
                        this.onDemand = undefined;
                    }
                }
                const compatSerials = parseSerialList(this.config.compatStreamDevices);
                for (const device of await this.eufy.getDevices()) {
                    const serial = device.getSerial();
                    // On demand go2rtc pulls the stream from the adapter whenever it is watched,
                    // otherwise it waits for the adapter to push one.
                    go2rtcConfig.streams[serial] =
                        this.onDemand && device.hasCommand(CommandName.DeviceStartLivestream)
                            ? this.onDemand.sources(serial)
                            : null;
                    const streamName = go2rtcStreamName(serial, compatSerials);
                    if (streamName !== serial) {
                        // go2rtc is started with "-config <JSON>" and then refuses every config
                        // change at runtime ("config file disabled"), so a compatibility stream
                        // can only be part of the configuration built here.
                        go2rtcConfig.streams[streamName] = compatStreamSource(serial);
                    }
                }
                this.startGo2rtc(JSON.stringify(go2rtcConfig));
                // Known limit: a device added later has no go2rtc stream either, it counts as its own station.
                const clipStations = new Map(
                    (await this.eufy.getDevices()).map(device => [device.getSerial(), device.getStationSerial()]),
                );
                this.clips = new ClipRecorder(
                    {
                        streamName: serial => go2rtcStreamName(serial, compatSerials),
                        stationOf: serial => clipStations.get(serial),
                        busyWith: async serial => {
                            if (this.onDemand) {
                                return this.onDemand.stationBusyWith(serial);
                            }
                            // In push mode starting the clip's livestream would end the one of
                            // another device of the station, whoever watches it.
                            const device = await this.eufy.getDevice(serial);
                            const station = await this.eufy.getStation(device.getStationSerial());
                            return livestreamBusyWith(
                                serial,
                                (await this.eufy.getDevicesFromStation(station.getSerial())).map(other => ({
                                    serial: other.getSerial(),
                                    hasLivestream: other.hasCommand(CommandName.DeviceStartLivestream),
                                    streaming: station.isLiveStreaming(other),
                                })),
                            );
                        },
                        isStreaming: async serial => {
                            const device = await this.eufy.getDevice(serial);
                            const station = await this.eufy.getStation(device.getStationSerial());
                            return station.isLiveStreaming(device);
                        },
                        startLivestream: serial => this.startLivestream(serial),
                        stopLivestream: serial => this.stopLivestream(serial),
                        streamCounts: names => fetchStreamCounts(Number(this.config.go2rtc_api_port), names),
                        publish: (serial, file) => this.publishClip(serial, file),
                        setTimeout: (callback, ms) => this.setTimeout(callback, ms),
                        clearTimeout: timer => this.clearTimeout(timer as ioBroker.Timeout | undefined),
                        log: {
                            debug: message => this.logger.debug(message),
                            info: message => this.logger.info(message),
                            warn: message => this.logger.warn(message),
                        },
                    },
                    {
                        dir: path.join(getAbsoluteInstanceDataDir(this), 'clips'),
                        ffmpeg: pathToFfmpeg || 'ffmpeg',
                        apiPort: Number(this.config.go2rtc_api_port),
                        duration: this.clipConfig.duration,
                        keep: this.clipConfig.keep,
                        maxLivestreamDuration: Number(this.config.maxLivestreamDuration) || 0,
                        onDemand: this.onDemand !== undefined,
                    },
                );
                // go2rtc runs as a child process of this instance and listens on these ports.
                for (const [type, port] of [
                    ['tcpPort', this.config.go2rtc_api_port],
                    ['tcpPort', this.config.go2rtc_rtsp_port],
                    ['udpPort', this.config.go2rtc_srtp_port],
                    ['tcpPort', this.config.go2rtc_webrtc_port],
                    ['udpPort', this.config.go2rtc_webrtc_port],
                    ['tcpPort', this.httpsPort ?? 0],
                ] as const) {
                    if (Number(port) > 0) {
                        void registerUsedResource(this, type, { port: Number(port) });
                    }
                }
            }
            if (!this.clips && this.clipConfig.devices.length > 0) {
                this.clipsWithoutGo2rtc = true;
                this.logger.warn(
                    'Clips from the livestream need go2rtc, which is not available on this host - only cameras on a HomeBase 3 get clips (the HomeBase recording)',
                );
            }
        }
        try {
            await deleteEmptyUnknownChannels(this);
        } catch (error) {
            this.logger.error('Delete empty unknown channels - Error', error);
        }
    }

    /**
     * Starts go2rtc and keeps it running. Without this, a crashed go2rtc was only reported with
     * this.log.info() and never restarted, so every livestream failed until the adapter itself was
     * restarted - at the default log level "info" the reason was not even visible.
     *
     * @param go2rtcConfig The serialized go2rtc configuration
     */
    private startGo2rtc(go2rtcConfig: string): void {
        if (!this.go2rtcPath || this.terminating) {
            return;
        }

        const startedAt = Date.now();
        this.go2rtcStartedAt = startedAt;
        const go2rtc = childProcess.spawn(this.go2rtcPath, ['-config', go2rtcConfig], {
            shell: false,
            detached: false,
            windowsHide: true,
        });
        this.go2rtcProcess = go2rtc;

        go2rtc.on('error', error => {
            // While shutting down, the kill() of stopGo2rtc() surfaces here - expected, not a fault.
            this.log[this.terminating ? 'info' : 'error'](`go2rtc error: ${error}`);
        });
        go2rtc.stdout.setEncoding('utf8');
        go2rtc.stdout.on('data', data => {
            this.log.info(`go2rtc: ${data}`);
        });
        go2rtc.stderr.setEncoding('utf8');
        const stderr = createLineSplitter(line => {
            const handshake = tlsHandshakeClient(line);
            if (handshake === undefined) {
                this.log[this.terminating ? 'info' : 'error'](`go2rtc error: ${line}`);
                return;
            }
            this.log.debug(`go2rtc: ${line}`);
            if (handshake.certificateRefused) {
                this.tlsLastRefusal.delete(handshake.client);
                this.tlsLastRefusal.set(handshake.client, Date.now());
                if (this.tlsLastRefusal.size > TLS_REFUSED_CLIENTS_MAX) {
                    this.tlsLastRefusal.delete(this.tlsLastRefusal.keys().next().value as string);
                }
            }
            if (handshake.certificateRefused && rememberRefusedClient(this.tlsRefusedClients, handshake.client)) {
                this.log.warn(
                    `The device at ${handshake.client} does not accept the certificate of the https player. Open a player URL once in the browser of that device and accept the certificate, or choose a certificate it trusts`,
                );
            }
        });
        go2rtc.stderr.on('data', (data: string) => stderr.push(data));
        go2rtc.on('close', exitcode => {
            // The last line of a crash often has no line break.
            stderr.flush();
            this.go2rtcProcess = undefined;
            if (this.terminating) {
                this.log.info(`go2rtc terminated with exitcode ${exitcode}`);
                return;
            }
            // A process that ran for a while was healthy - do not let an old crash shorten the
            // backoff of an unrelated one much later.
            if (Date.now() - startedAt >= GO2RTC_HEALTHY_RUNTIME) {
                this.go2rtcRestarts = 0;
            }
            const delay = Math.min(GO2RTC_RESTART_DELAY_MAX, GO2RTC_RESTART_DELAY_MIN * 2 ** this.go2rtcRestarts);
            this.go2rtcRestarts++;
            this.log.error(
                `go2rtc terminated unexpectedly with exitcode ${exitcode} - livestreaming is unavailable, restarting in ${delay / 1000}s`,
            );
            this.go2rtcRestartTimeout = this.setTimeout(() => {
                this.go2rtcRestartTimeout = undefined;
                this.startGo2rtc(go2rtcConfig);
            }, delay);
        });
    }

    private stopGo2rtc(): void {
        if (this.go2rtcRestartTimeout) {
            this.clearTimeout(this.go2rtcRestartTimeout);
            this.go2rtcRestartTimeout = undefined;
        }
        if (this.go2rtcProcess) {
            this.go2rtcProcess.kill();
            this.go2rtcProcess = undefined;
        }
    }

    public async writePersistentData(): Promise<void> {
        try {
            await this.writeFileAsync(this.namespace, this.persistentFile, JSON.stringify(this.persistentData));
        } catch (error) {
            this.logger.error(`writePersistentData() - Error: ${error as Error}`);
        }
    }

    private onPersistentData(data: string): void {
        this.writeFileAsync(this.namespace, this.persistentDriverFile, data).catch(error => {
            this.logger.error(`writePersistentDriverData() - Error: ${error}`);
        });
    }

    /**
     * Is called when the adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback
     */
    private async onUnload(callback: () => void): Promise<void> {
        try {
            // Before anything else, so the exit of go2rtc is not mistaken for a crash and restarted
            // into a shutting down adapter.
            this.terminating = true;
            this.clips?.close();
            this.recordings?.close();
            this.stopGo2rtc();
            await this.onDemand?.close().catch(() => {});
            for (const talkback of this.talkbacks.values()) {
                talkback.abort();
            }

            // No writePersistentData() here: persistentData only ever changes in the version
            // update path, which writes it itself. Writing it again on unload raced the closing
            // file DB and only ever produced "writePersistentData() - Error: DB closed".

            if (this.eufy) {
                if (this.eufy.isConnected()) {
                    await this.setStateAsync('info.connection', { val: false, ack: true }).catch(() => {});
                }
                this.eufy.removeAllListeners();
                this.eufy.close();
            }

            callback();
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
        } catch (e) {
            callback();
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param id
     * @param state
     */
    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (state) {
            // don't do anything if the state is acked
            if (!id || state.ack) {
                this.logger.debug(
                    `state ${id} changed: ${state.val} (ack = ${state.ack}) was already acknowledged, ignore it...`,
                );
                return;
            }
            this.logger.debug(`state ${id} changed: ${state.val} (ack = ${state.ack})`);

            const values = id.split('.');
            const station_sn = values[2];
            const device_type = values[3];

            if (station_sn == 'verify_code') {
                if (this.eufy && this.verify_code) {
                    this.logger.info(`Verification code received, send it. (verify_code: ${state.val})`);
                    await this.eufy.connect({ verifyCode: state.val as string } as LoginOptions);
                    this.verify_code = false;
                    await this.delStateAsync(id);
                }
            } else if (station_sn == 'captcha') {
                if (this.eufy && this.captchaId) {
                    this.logger.info(`Captcha received, send it. (captcha: ${state.val})`);
                    await this.eufy.connect({
                        captcha: {
                            captchaCode: state.val as string,
                            captchaId: this.captchaId,
                        },
                    } as LoginOptions);
                    this.captchaId = null;
                    await this.delStateAsync(id);
                    await this.delStateAsync('received_captcha_html');
                }
            } else if (device_type == 'station') {
                try {
                    const station_state_name = values[4];
                    if (this.eufy) {
                        const obj = await this.getObjectAsync(id);
                        if (obj) {
                            if (obj.native.name !== undefined) {
                                await this.eufy.setStationProperty(station_sn, obj.native.name, state.val);
                                this.watchWriteConfirmation(id, state, obj, station_sn, () =>
                                    this.eufy.getStation(station_sn),
                                );
                                return;
                            }
                        }

                        const station = await this.eufy.getStation(station_sn);
                        switch (station_state_name) {
                            case StationStateID.REBOOT:
                                station.rebootHUB();
                                break;
                            case StationStateID.TRIGGER_ALARM_SOUND:
                                station.triggerStationAlarmSound(this.config.alarmSoundDuration);
                                break;
                            case StationStateID.RESET_ALARM_SOUND:
                                station.resetStationAlarmSound();
                                break;
                        }
                    }
                } catch (error) {
                    this.logger.error(`station - Error:`, error);
                }
            } else {
                try {
                    const device_sn = values[4];
                    const obj = await this.getObjectAsync(id);
                    if (obj) {
                        if (obj.native.name !== undefined) {
                            try {
                                await this.eufy.setDeviceProperty(
                                    device_sn,
                                    obj.native.name,
                                    obj.common.type === 'object' ? JSON.parse(state.val as string) : state.val,
                                );
                                this.watchWriteConfirmation(id, state, obj, device_sn, () =>
                                    this.eufy.getDevice(device_sn),
                                );
                            } catch (error) {
                                this.logger.error(
                                    `Error in setting property value (property: ${obj.native.name} value: ${state.val})`,
                                    error,
                                );
                            }
                            return;
                        }
                    }

                    const device_state_name = values[5];
                    const station = await this.eufy.getStation(station_sn);
                    const device = await this.eufy.getDevice(device_sn);

                    switch (device_state_name) {
                        case DeviceStateID.START_STREAM:
                            await this.startLivestream(device_sn);
                            break;
                        case DeviceStateID.STOP_STREAM:
                            await this.stopLivestream(device_sn);
                            break;
                        case DeviceStateID.TALKBACK_PLAY:
                            // Runs as long as the audio plays, so it is not awaited here.
                            void this.playTalkback(device_sn, state.val, id);
                            break;
                        case DeviceStateID.RECORD_CLIP:
                            if (this.clips) {
                                // Runs for the length of the clip, so it is not awaited here.
                                void this.clips.record(device_sn, 'record_clip');
                            } else {
                                this.logger.warn(
                                    `No clip of device ${device_sn}: event clips need go2rtc, which is not available on this host`,
                                );
                            }
                            break;
                        case DeviceStateID.TRIGGER_ALARM_SOUND:
                            station.triggerDeviceAlarmSound(device, this.config.alarmSoundDuration);
                            break;
                        case DeviceStateID.RESET_ALARM_SOUND:
                            station.resetDeviceAlarmSound(device);
                            break;
                        case DeviceStateID.ROTATE_360:
                            station.panAndTilt(device, PanTiltDirection.ROTATE360);
                            break;
                        case DeviceStateID.PAN_LEFT:
                            station.panAndTilt(device, PanTiltDirection.LEFT);
                            break;
                        case DeviceStateID.PAN_RIGHT:
                            station.panAndTilt(device, PanTiltDirection.RIGHT);
                            break;
                        case DeviceStateID.TILT_UP:
                            station.panAndTilt(device, PanTiltDirection.UP);
                            break;
                        case DeviceStateID.TILT_DOWN:
                            station.panAndTilt(device, PanTiltDirection.DOWN);
                            break;
                        case DeviceStateID.PRESET_POSITION:
                            station.presetPosition(device, state.val as PresetPositionType);
                            break;
                        case DeviceStateID.SAVE_PRESET_POSITION:
                            station.savePresetPosition(device, state.val as PresetPositionType);
                            break;
                        case DeviceStateID.DELETE_PRESET_POSITION:
                            station.deletePresetPosition(device, state.val as PresetPositionType);
                            break;
                        case DeviceStateID.CALIBRATE:
                            if (device.isLock()) {
                                station.calibrateLock(device);
                            } else {
                                station.calibrate(device);
                            }
                            break;
                        case DeviceStateID.UNLOCK:
                            station.unlock(device);
                            break;
                        case DeviceStateID.SET_DEFAULT_ANGLE:
                            station.setDefaultAngle(device);
                            break;
                        case DeviceStateID.SET_PRIVACY_ANGLE:
                            station.setPrivacyAngle(device);
                            break;
                        case DeviceStateID.OPEN_BOX:
                            station.open(device);
                            break;
                    }
                } catch (error) {
                    this.logger.error(`cameras - Error:`, error);
                }
            }
        } else {
            // The state was deleted
            this.logger.debug(`state ${id} deleted`);
        }
    }

    /**
     * Some message was sent to this instance over the message box. Used by email, pushover, text2speech, ...
     * Using this method requires the "common.message" property to be set to true in io-package.json
     *
     * @param obj
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        // Answered by dm-utils, which listens to the message event itself.
        if (typeof obj === 'object' && isDeviceManagerCommand(obj.command)) {
            return;
        }
        // Page "Health" of admin 8.4.0 and later; answered from memory, admin waits only 10 s.
        if (typeof obj === 'object' && obj.command === 'getHealth') {
            if (obj.callback) {
                const findings = healthFindings({
                    namespace: this.namespace,
                    credentialsMissing: !this.config.username || !this.config.password,
                    verification: this.verify_code ? 'code' : this.captchaId ? 'captcha' : undefined,
                    go2rtc: this.go2rtcStatus,
                    go2rtcRestarts: this.go2rtcRestarts,
                    go2rtcRunningForMs: this.go2rtcProcess ? Date.now() - this.go2rtcStartedAt : undefined,
                    onDemandError: this.onDemandError,
                    clipsWithoutGo2rtc: this.clipsWithoutGo2rtc,
                    refusedClients: recentlyRefused(this.tlsLastRefusal, Date.now()),
                });
                this.sendTo(obj.from, obj.command, { findings }, obj.callback);
            }
            return;
        }
        if (typeof obj === 'object' && obj.command === STREAM_OVERVIEW_COMMAND) {
            const result = renderStreamOverview(await this.collectStreams(), {
                language: this.language ?? 'en',
                onDemand: this.onDemand !== undefined,
                hostnameAuto: this.hostnameAuto,
                noGo2rtc: !this.go2rtcPath,
            });
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }
        if (typeof obj === 'object' && obj.command === DEVICE_CHOICES_COMMAND) {
            const request = parseDeviceChoiceRequest(obj.message);
            const result = request
                ? buildSerialOptions(
                      await this.collectDeviceChoices(request.kind),
                      this.config[request.field],
                      this.config.excludedDevices,
                  )
                : [];
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, result, obj.callback);
            }
            return;
        }
        if (typeof obj === 'object' && obj.message) {
            const response = await handleMessage(this.eufy, obj.command, obj.message, this.log);
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, response, obj.callback);
            }
        }
    }

    /**
     * Collects the devices and stations admin offers for a list of serial numbers.
     *
     * @param kind Devices with a livestream, devices that can get clips, standalone battery devices, or all devices and stations
     * @returns The choices, empty until the adapter has the device lists from the eufy cloud
     */
    private async collectDeviceChoices(kind: DeviceChoiceKind): Promise<DeviceChoice[]> {
        if (!deviceListsLoaded(this.eufy)) {
            return [];
        }
        const choices: DeviceChoice[] = [];
        try {
            if (kind !== 'batteryStation') {
                for (const device of await this.eufy.getDevices()) {
                    if (
                        kind === 'any' ||
                        device.hasCommand(CommandName.DeviceStartLivestream) ||
                        (kind === 'clip' && (await this.canGetClip(device)))
                    ) {
                        choices.push({ serial: device.getSerial(), name: device.getName(), model: device.getModel() });
                    }
                }
            }
            for (const station of await this.eufy.getStations()) {
                if (offersStation(kind, station.getDeviceType())) {
                    choices.push({ serial: station.getSerial(), name: station.getName(), model: station.getModel() });
                }
            }
        } catch (error) {
            this.logger.debug('Device choices - Error', error);
        }
        return choices;
    }

    /**
     * Collects every device with a livestream and the URLs it is played at.
     *
     * @returns The devices, empty until the adapter has the device lists from the eufy cloud
     */
    private async collectStreams(): Promise<StreamInfo[]> {
        // getDevices() waits for the first cloud list, which never comes while a captcha or 2FA
        // code is pending: admin's Streams tab would wait for an answer for good.
        if (!deviceListsLoaded(this.eufy)) {
            return [];
        }
        const compatSerials = parseSerialList(this.config.compatStreamDevices);
        const streams: StreamInfo[] = [];
        try {
            for (const device of await this.eufy.getDevices()) {
                if (!device.hasCommand(CommandName.DeviceStartLivestream)) {
                    continue;
                }
                const serial = device.getSerial();
                const station = await this.eufy.getStation(device.getStationSerial()).catch(() => undefined);
                const streamName = go2rtcStreamName(serial, compatSerials);
                streams.push({
                    serial,
                    name: device.getName(),
                    model: device.getModel(),
                    station: station?.getName() ?? device.getStationSerial(),
                    playerUrl: this.playerUrl(streamName),
                    rtspUrl: buildRtspUrl(this.config.hostname, this.config.go2rtc_rtsp_port, streamName),
                    originalPlayerUrl: streamName !== serial ? this.playerUrl(serial) : undefined,
                });
            }
        } catch (error) {
            this.logger.debug('Streams overview - Error', error);
        }
        return streams;
    }

    private getStateCommon(property: PropertyMetadataAny): ioBroker.StateCommon {
        const state: ioBroker.StateCommon = {
            name: property.label!,
            type: property.type,
            role: 'state',
            read: property.readable,
            write: property.writeable,
            def:
                property.type === 'object' && typeof property.default === 'object'
                    ? JSON.stringify(property.default)
                    : property.default,
        };
        switch (property.type) {
            case 'number': {
                const numberProperty = property as PropertyMetadataNumeric;
                state.min = numberProperty.min;
                state.max = numberProperty.max;
                state.states = numberProperty.states;
                state.unit = numberProperty.unit;
                state.step = numberProperty.steps;
                break;
            }
        }
        state.role = propertyRole(property.name, property.type, property.writeable);
        return state;
    }

    private async createAndSetState(device: Device | Station, property: PropertyMetadataAny): Promise<void> {
        if (property.name !== PropertyName.Type && property.name !== PropertyName.DeviceStationSN) {
            const state = this.getStateCommon(property);
            const id: string = device.getStateID(convertCamelCaseToSnakeCase(property.name));
            const obj = await this.getObjectAsync(id);
            if (obj) {
                let changed = false;
                if (obj.native.name !== undefined && obj.native.name !== property.name) {
                    obj.native.name = property.name;
                    changed = true;
                }
                if (obj.native.key !== undefined && obj.native.key !== property.key) {
                    obj.native.key = property.key;
                    changed = true;
                }
                if (obj.native.commandId !== undefined && obj.native.commandId !== property.commandId) {
                    obj.native.commandId = property.commandId;
                    changed = true;
                }
                if (obj.common !== undefined && commonChanged(obj.common, state)) {
                    changed = true;
                }
                if (changed) {
                    // common.custom and the other settings of other adapters are kept by js-controller.
                    obj.common = state;
                    await this.setObjectAsync(id, obj);
                }
            } else {
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: state,
                    native: {
                        key: property.key,
                        commandId: property.commandId,
                        name: property.name,
                    },
                });
            }
            const value = device.getPropertyValue(property.name);
            if (value !== undefined) {
                await setStateChangedAsync(this, id, toStateValue(property.type, value));
            }
        }
    }

    private async onDeviceAdded(device: Device): Promise<void> {
        this.logger.debug(`onDeviceAdded - device: ${device.getSerial()}`);

        await ensureObject(this, device.getStateID('', 0), {
            type: 'folder',
            common: {
                name: device.getStateChannel(),
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(device.getStateID('', 1), {
            type: 'device',
            common: {
                name: device.getName(),
            },
            native: {},
        });

        const metadata = device.getPropertiesMetadata();
        for (const property of Object.values(metadata)) {
            if (property.name !== PropertyName.DevicePicture) {
                await this.createAndSetState(device, property);
            }
        }

        if (device.hasProperty(PropertyName.DevicePicture)) {
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.PICTURE_URL), {
                type: 'state',
                common: {
                    name: 'Picture URL',
                    type: 'string',
                    role: 'url',
                    read: true,
                    write: false,
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.PICTURE_HTML), {
                type: 'state',
                common: {
                    name: 'Picture HTML image',
                    type: 'string',
                    role: 'html',
                    read: true,
                    write: false,
                },
                native: {},
            });
        }

        // Buttons, in the order they were always created: the first entry for an id wins.
        const buttons: [CommandName, string, string][] = [
            [CommandName.DeviceTriggerAlarmSound, DeviceStateID.TRIGGER_ALARM_SOUND, 'Trigger Alarm Sound'],
            [CommandName.DeviceTriggerAlarmSound, DeviceStateID.RESET_ALARM_SOUND, 'Reset Alarm Sound'],
            [CommandName.DevicePanAndTilt, DeviceStateID.PAN_LEFT, 'Pan Left'],
            [CommandName.DevicePanAndTilt, DeviceStateID.PAN_RIGHT, 'Pan Right'],
            [CommandName.DevicePanAndTilt, DeviceStateID.ROTATE_360, 'Rotate 360°'],
            [CommandName.DevicePanAndTilt, DeviceStateID.TILT_UP, 'Tilt Up'],
            [CommandName.DevicePanAndTilt, DeviceStateID.TILT_DOWN, 'Tilt Down'],
            [CommandName.DeviceLockCalibration, DeviceStateID.CALIBRATE, 'Calibrate Lock'],
            [CommandName.DeviceUnlock, DeviceStateID.UNLOCK, 'Unlock'],
            [CommandName.DeviceSetDefaultAngle, DeviceStateID.SET_DEFAULT_ANGLE, 'Set Default Angle'],
            [CommandName.DeviceSetPrivacyAngle, DeviceStateID.SET_PRIVACY_ANGLE, 'Set Privacy Angle'],
            [CommandName.DeviceCalibrate, DeviceStateID.CALIBRATE, 'Calibrate'],
            [CommandName.DeviceOpen, DeviceStateID.OPEN_BOX, 'Open Box'],
        ];
        for (const [command, stateId, name] of buttons) {
            if (device.hasCommand(command)) {
                await this.setObjectNotExistsAsync(device.getStateID(stateId), {
                    type: 'state',
                    common: {
                        name: name,
                        type: 'boolean',
                        role: 'button.start',
                        read: false,
                        write: true,
                    },
                    native: {},
                });
            }
        }
        const presetPositionCommands: [CommandName, string, string][] = [
            [CommandName.DevicePresetPosition, DeviceStateID.PRESET_POSITION, 'Move to preset position'],
            [
                CommandName.DeviceSavePresetPosition,
                DeviceStateID.SAVE_PRESET_POSITION,
                'Save current position as preset',
            ],
            [CommandName.DeviceDeletePresetPosition, DeviceStateID.DELETE_PRESET_POSITION, 'Delete preset position'],
        ];
        for (const [command, stateId, name] of presetPositionCommands) {
            if (device.hasCommand(command)) {
                await this.setObjectNotExistsAsync(device.getStateID(stateId), {
                    type: 'state',
                    common: {
                        name: name,
                        type: 'number',
                        role: 'level',
                        read: false,
                        write: true,
                        states: {
                            [PresetPositionType.PRESET_1]: 'Preset 1',
                            [PresetPositionType.PRESET_2]: 'Preset 2',
                            [PresetPositionType.PRESET_3]: 'Preset 3',
                            [PresetPositionType.PRESET_4]: 'Preset 4',
                        },
                    },
                    native: {},
                });
            }
        }
        if (device.hasCommand(CommandName.DeviceStartTalkback)) {
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.TALKBACK_PLAY), {
                type: 'state',
                common: {
                    name: 'Play audio through the speaker (http(s) URL or absolute file path)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: true,
                },
                native: {},
            });
        }
        if (device.hasCommand(CommandName.DeviceStartLivestream)) {
            // Start Stream
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.START_STREAM), {
                type: 'state',
                common: {
                    name: 'Start stream',
                    type: 'boolean',
                    role: 'button.start',
                    read: false,
                    write: true,
                },
                native: {},
            });

            // Stop Stream
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.STOP_STREAM), {
                type: 'state',
                common: {
                    name: 'Stop stream',
                    type: 'boolean',
                    role: 'button.stop',
                    read: false,
                    write: true,
                },
                native: {},
            });

            // Livestream URL
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.LIVESTREAM), {
                type: 'state',
                common: {
                    name: 'Livestream URL',
                    type: 'string',
                    role: 'url',
                    read: true,
                    write: false,
                },
                native: {},
            });

            // Livestream RTSP URL
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.LIVESTREAM_RTSP), {
                type: 'state',
                common: {
                    name: 'Livestream RTSP URL',
                    type: 'string',
                    role: 'url',
                    read: true,
                    write: false,
                },
                native: {},
            });

            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.RECORD_CLIP), {
                type: 'state',
                common: {
                    name: 'Record clip',
                    type: 'boolean',
                    role: 'button.start',
                    read: false,
                    write: true,
                },
                native: {},
            });

            // Both states only ever carry a URL while a livestream runs. Without a value they do
            // not exist in the states database at all, and every getState() on them logs
            // "not found (3)" with a stack trace. Nothing is streaming while the adapter starts,
            // so the empty value is also the correct one for a URL left over from the last run.
            // On demand the URLs are always valid: opening them is what starts the livestream.
            await this.setLivestreamStates(device, this.config.livestreamOnDemand);
        }

        if (await this.canGetClip(device)) {
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.CLIP_PATH), {
                type: 'state',
                common: {
                    name: 'Path of the last clip',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
                native: {},
            });
            // Without a value the state does not exist in the states database, and getState() logs
            // "not found (3)"; an existing path from an earlier run is kept.
            if (!(await this.getStateAsync(device.getStateID(DeviceStateID.CLIP_PATH)))) {
                await this.setStateAsync(device.getStateID(DeviceStateID.CLIP_PATH), { val: '', ack: true });
            }
        }

        if (device.hasProperty(PropertyName.DeviceRTSPStream)) {
            // RTSP Stream URL
            await this.setObjectNotExistsAsync(device.getStateID(DeviceStateID.RTSP_STREAM_URL), {
                type: 'state',
                common: {
                    name: 'RTSP stream URL',
                    type: 'string',
                    role: 'url',
                    read: true,
                    write: false,
                },
                native: {},
            });
        }
    }

    /**
     * Tells the user which obsolete objects stayed because another adapter has settings on them.
     *
     * @param kept The full ids of the objects kept
     */
    private logKeptObjects(kept: string[]): void {
        if (kept.length) {
            this.logger.info(
                `Kept ${kept.length} obsolete objects because history or another adapter has settings on them: ${kept.join(', ')}. Delete them in the object view once you no longer need them.`,
            );
        }
    }

    private onDeviceRemoved(device: Device): void {
        deleteDeviceObjects(this as unknown as ioBroker.Adapter, device.getStateID('', 1))
            .then(kept => this.logKeptObjects(kept))
            .catch(error => {
                this.logger.error(`Error deleting states of removed device`, error);
            });
        removeFiles(
            this as unknown as ioBroker.Adapter,
            device.getStationSerial(),
            DataLocation.LAST_EVENT,
            device.getSerial(),
        ).catch(error => {
            this.logger.error(`Error deleting fs contents of removed device`, error);
        });
        void removeClipFolder(path.join(getAbsoluteInstanceDataDir(this), 'clips'), device.getSerial(), this.logger);
    }

    private async onStationAdded(station: Station): Promise<void> {
        this.subscribeStates(`${station.getStateID('', 0)}.*`);

        // The library gives up a livestream when the camera sent nothing for 5 seconds, counted
        // from the moment the station acknowledged the start. A battery camera that first has to
        // wake up often needs longer, and the livestream then never delivers a single frame.
        // Instances from before the setting have no value for it and get the default as well.
        const dataWait = this.config.livestreamDataWait ?? LIVESTREAM_DATA_WAIT_DEFAULT;
        if (dataWait > 0) {
            station.setStreamTimeouts({ streamDataWait: dataWait * 1000 });
        }

        await ensureObject(this, station.getStateID('', 0), {
            type: 'folder',
            common: {
                name: station.getName(),
            },
            native: {},
        });

        await ensureObject(this, station.getStateID('', 1), {
            type: 'device',
            common: {
                name: station.getStateChannel(),
            },
            native: {},
        });

        await ensureObject(this, station.getStateID(StationStateID.CONNECTION), {
            type: 'state',
            common: {
                name: 'Connection',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateAsync(station.getStateID(StationStateID.CONNECTION), { val: false, ack: true });

        const metadata = station.getPropertiesMetadata();
        for (const property of Object.values(metadata)) {
            await this.createAndSetState(station, property);
        }

        // Reboot station
        if (station.hasCommand(CommandName.StationReboot)) {
            await this.setObjectNotExistsAsync(station.getStateID(StationStateID.REBOOT), {
                type: 'state',
                common: {
                    name: 'Reboot station',
                    type: 'boolean',
                    role: 'button.start',
                    read: false,
                    write: true,
                },
                native: {},
            });
        }
        // Alarm Sound
        if (station.hasCommand(CommandName.StationTriggerAlarmSound)) {
            await this.setObjectNotExistsAsync(station.getStateID(StationStateID.TRIGGER_ALARM_SOUND), {
                type: 'state',
                common: {
                    name: 'Trigger Alarm Sound',
                    type: 'boolean',
                    role: 'button.start',
                    read: false,
                    write: true,
                },
                native: {},
            });
            await this.setObjectNotExistsAsync(station.getStateID(StationStateID.RESET_ALARM_SOUND), {
                type: 'state',
                common: {
                    name: 'Reset Alarm Sound',
                    type: 'boolean',
                    role: 'button.start',
                    read: false,
                    write: true,
                },
                native: {},
            });
        }
    }

    private onStationRemoved(station: Station): void {
        deleteObjectTree(this as unknown as ioBroker.Adapter, station.getStateID('', 0))
            .then(kept => this.logKeptObjects(kept))
            .catch(error => {
                this.logger.error(`Error deleting states of removed station`, error);
            });
        this.delFileAsync(this.namespace, station.getSerial()).catch(error => {
            this.logger.error(`Error deleting fs contents of removed station`, error);
        });
    }

    private async onConnect(): Promise<void> {
        await this.setStateAsync('info.connection', { val: true, ack: true });

        const stations = await this.eufy.getStations();
        const stationSerials: string[] = [];
        for (const station of stations) {
            stationSerials.push(station.getSerial());
        }
        const devices = await this.eufy.getDevices();
        const deviceSerials: string[] = [];
        for (const device of devices) {
            deviceSerials.push(device.getSerial());
        }

        // Delete obsolete stations
        try {
            const objects = await this.getAdapterObjectsAsync();
            for (const id of findObsoleteStations(objects, this.namespace, stationSerials)) {
                this.logKeptObjects(await deleteObjectTree(this, id, objects));
            }
        } catch (error) {
            this.logger.error('Delete obsolete stations ERROR', error);
        }

        // Delete obsolete devices
        try {
            const allDevices = await this.getDevicesAsync();
            const reg = new RegExp(`^${this.namespace}\\.[0-9A-Z]+\\.[a-z]+\\.[0-9A-Z]+$`);
            for (const id of allDevices) {
                if (id._id.match(reg)) {
                    const values = id._id.split('.');
                    const stateChannel = values[3];
                    const serial = values[4];
                    if (
                        !deviceSerials.includes(serial) ||
                        (deviceSerials.includes(serial) &&
                            devices[deviceSerials.indexOf(serial)].getStateChannel() !== 'unknown' &&
                            stateChannel === 'unknown')
                    ) {
                        // with its device list once that is empty, like a device removed while running
                        this.logKeptObjects(await deleteDeviceObjects(this, id._id.slice(this.namespace.length + 1)));
                    }
                }
            }
        } catch (error) {
            this.logger.error('Delete obsolete devices ERROR', error);
        }

        // Delete obsolete properties. All objects are read at once: a state that never got a value
        // has to be found as well, and one database call replaces one per state.
        try {
            const objects = await this.getAdapterObjectsAsync();
            for (const [stateid, object] of Object.entries(objects)) {
                const propertyName: unknown = object.native?.name;
                const tmp = stateid.split('.');
                if (object.type !== 'state' || typeof propertyName !== 'string' || tmp.length < 5) {
                    continue;
                }
                const stationSerial = tmp[2];
                const deviceSerial = tmp[4];
                try {
                    const owner = deviceSerial.match(/^[A-Z0-9]+/)
                        ? await this.eufy.getDevice(deviceSerial)
                        : await this.eufy.getStation(stationSerial);
                    if (!owner.hasProperty(propertyName)) {
                        this.logKeptObjects(await deleteObjectTree(this, stateid, objects));
                    }
                } catch (error) {
                    if (!(error instanceof DeviceNotFoundError) && !(error instanceof StationNotFoundError)) {
                        this.logger.error('Delete obsolete properties ERROR', error);
                    }
                }
            }
        } catch (error) {
            this.logger.error('Delete obsolete properties ERROR', error);
        }

        // Delete obsolete directories/files
        try {
            const contents = await this.readDirAsync(this.namespace, '');
            for (const content of contents.filter(fn => fn.file.match('^T[0-9A-Z]+$') !== null && fn.isDir)) {
                if (!stationSerials.includes(content.file)) {
                    await this.delFileAsync(this.namespace, content.file);
                } else {
                    const dirContents = await this.readDirAsync(this.namespace, content.file);
                    for (const dir of dirContents.filter(
                        fn => Object.values(DataLocation).includes(fn.file) && fn.isDir,
                    )) {
                        const files = await this.readDirAsync(this.namespace, path.join(content.file, dir.file));
                        let deletedFiles = 0;
                        for (const file of files.filter(
                            fn => !deviceSerials.includes(fn.file.substring(0, 16)) && !fn.isDir,
                        )) {
                            await this.delFileAsync(this.namespace, path.join(content.file, dir.file, file.file));
                            deletedFiles++;
                        }
                        if (deletedFiles === files.length) {
                            await this.delFileAsync(this.namespace, path.join(content.file, dir.file));
                        }
                    }
                }
            }
        } catch (error) {
            this.log.error(`Delete obsolete directories/files ERROR - ${error as Error}`);
        }
    }

    private async onClose(): Promise<void> {
        await this.setStateAsync('info.connection', { val: false, ack: true }).catch(() => {});
    }

    private async onPushConnect(): Promise<void> {
        this.push.connect();
        await this.setStateAsync('info.push_connection', { val: true, ack: true }).catch(() => {});
    }

    private async onPushClose(): Promise<void> {
        this.push.close();
        await this.setStateAsync('info.push_connection', { val: false, ack: true }).catch(() => {});
    }

    private async onMQTTConnect(): Promise<void> {
        await this.setStateAsync('info.mqtt_connection', { val: true, ack: true }).catch(() => {});
    }

    private async onMQTTClose(): Promise<void> {
        await this.setStateAsync('info.mqtt_connection', { val: false, ack: true }).catch(() => {});
    }

    /**
     * Warns when a written setting is still unacknowledged after {@link WRITE_CONFIRM_TIMEOUT_MS}.
     * Without it, a command the library dropped left no trace in the log (forum 85382 #87).
     *
     * Known limit: object states are skipped, their JSON may differ in key order from the property
     * value, which would turn every unchanged write into a false warning.
     *
     * @param id The id of the written state
     * @param written The state as written
     * @param obj The state object, native.name is the property
     * @param serial Serial of the device or station, for the log
     * @param owner Returns the device or station that has the property
     */
    private watchWriteConfirmation(
        id: string,
        written: ioBroker.State,
        obj: ioBroker.Object,
        serial: string,
        owner: () => Promise<Device | Station>,
    ): void {
        if (obj.common.type === 'object') {
            return;
        }
        const name = obj.native.name as string;
        this.setTimeout(() => {
            void (async () => {
                try {
                    const value = toStateValue(obj.common.type, (await owner()).getPropertyValue(name));
                    if ((await checkWriteConfirmation(this, id, written, value)) === 'unconfirmed') {
                        this.logger.warn(
                            `${serial}: setting ${name} = ${written.val} was not confirmed within ${WRITE_CONFIRM_TIMEOUT_MS / 1000} seconds. The command got lost, most likely because the P2P connection to the station was re-established, or the device ignored it. Please write it again.`,
                        );
                    }
                } catch (error) {
                    this.logger.debug(`Checking the confirmation of ${id} failed`, error);
                }
            })();
        }, WRITE_CONFIRM_TIMEOUT_MS);
    }

    private onStationCommandResult(station: Station, result: CommandResult): void {
        const error = commandResultError(result);
        if (error !== undefined) {
            this.logger.error(
                `Station: ${station.getSerial()} command ${CommandType[result.command_type]} failed with error: ${error}`,
            );
        }
    }

    private async onStationPropertyChanged(station: Station, name: string, value: PropertyValue): Promise<void> {
        if (!(await setPropertyState(this, station.getStateID(convertCamelCaseToSnakeCase(name)), name, value))) {
            this.logger.debug(
                `onStationPropertyChanged(): Property "${name}" not implemented in this adapter (station: ${station.getSerial()} value: ${JSON.stringify(value)})`,
            );
        }
    }

    private async routeDetectionClip(device: Device, name: string): Promise<void> {
        try {
            const source = detectionClipSource(
                await this.stationType(device.getStationSerial()),
                device.hasCommand(CommandName.DeviceStartLivestream),
            );
            if (source === 'livestream' && this.clips) {
                // Runs for the length of the clip, so it is not awaited here.
                void this.clips.record(device.getSerial(), name);
            } else if (source === 'recording') {
                // Without a push that names the recording (push off in the eufy app, push not
                // connected) this line is all the log shows.
                this.logger.debug(
                    `${name} of device ${device.getSerial()}: its clip is the HomeBase 3 recording named by the next push`,
                );
            }
        } catch (error) {
            this.logger.debug(`Routing the clip of device ${device.getSerial()} failed`, error);
        }
    }

    private async onDevicePropertyChanged(device: Device, name: string, value: PropertyValue): Promise<void> {
        if (isClipTrigger(name, value) && this.clipConfig.devices.includes(device.getSerial())) {
            // Not awaited: the state below must be written in the order the changes arrive.
            void this.routeDetectionClip(device, name);
        }
        if (await setPropertyState(this, device.getStateID(convertCamelCaseToSnakeCase(name)), name, value)) {
            if (name === PropertyName.DeviceRTSPStream && value === false) {
                await this.setStateAsync(device.getStateID(DeviceStateID.RTSP_STREAM_URL), { val: '', ack: true });
            }
            return;
        }
        if (name === PropertyName.DevicePicture) {
            try {
                const picture = value as Picture;
                const ext = getPictureExtension(picture);
                if (ext === undefined) {
                    // Keep the last good picture instead of storing a "<serial>.unknown" file and
                    // fetch the picture from the station instead, which sends it decodable (#136).
                    const station = await this.eufy.getStation(device.getStationSerial());
                    const description = describePictureData(picture?.data);
                    if (
                        schedulePictureOverP2P(station, device, this.p2pPictureRequests, (callback, ms) =>
                            this.setTimeout(callback, ms),
                        )
                    ) {
                        this.logger.info(
                            `Event picture of device ${device.getSerial()} could not be decoded (${description}), loading it from the station`,
                        );
                    } else {
                        this.logger.warn(
                            `Event picture of device ${device.getSerial()} could not be decoded, keeping the previous picture (${description})`,
                        );
                    }
                    return;
                }
                const fileName = `${device.getSerial()}.${ext}`;
                const filePath = path.join(device.getStationSerial(), DataLocation.LAST_EVENT);
                const url = `/files/${this.namespace}/${device.getStationSerial()}/${DataLocation.LAST_EVENT}/${fileName}`;
                const urlId = device.getStateID(DeviceStateID.PICTURE_URL);
                const stored = {
                    file: await this.readFileAsync(this.namespace, path.join(filePath, fileName)).then(
                        result => result.file,
                        () => undefined,
                    ),
                    url: (await this.getStateAsync(urlId))?.val,
                };
                if (isStoredPicture(stored, { data: picture.data, url })) {
                    this.logger.debug(`Event picture of device ${device.getSerial()} is unchanged, keeping its time`);
                    return;
                }
                if (!(await this.fileExistsAsync(this.namespace, filePath))) {
                    await this.mkdirAsync(this.namespace, filePath);
                }
                await this.writeFileAsync(this.namespace, path.join(filePath, fileName), picture.data);

                await this.setStateAsync(urlId, url, true);
                await setStateChangedAsync(
                    this,
                    device.getStateID(DeviceStateID.PICTURE_HTML),
                    getImageAsHTML(picture.data, picture.type.mime),
                );
            } catch (err) {
                const error = ensureError(err);
                this.logger.error('onDevicePropertyChanged - Property picture - Error', error);
            }
        } else {
            this.logger.debug(
                `onDevicePropertyChanged(): Property "${name}" not implemented in this adapter (device: ${device.getSerial()} value: ${JSON.stringify(value)})`,
            );
        }
    }

    /**
     * Reads the streaming quality of a device: the states of the property and its current value.
     *
     * @param device The device
     * @returns The states and the value, or undefined if the device has no streaming quality
     */
    private getVideoStreamingQuality(device: Device): { states: QualityStates | undefined; value: number } | undefined {
        if (!device.hasProperty(PropertyName.DeviceVideoStreamingQuality)) {
            return undefined;
        }
        const metadata = device.getPropertyMetadata(
            PropertyName.DeviceVideoStreamingQuality,
        ) as PropertyMetadataNumeric;
        return {
            states: metadata?.states,
            value: device.getPropertyValue(PropertyName.DeviceVideoStreamingQuality) as number,
        };
    }

    /**
     * Sets the streaming quality of a device to the one of the setting "Livestream quality" before
     * its livestream starts.
     *
     * @param device The device whose livestream starts
     * @returns true if the setting decides the quality, so the "Auto" hint does not apply
     */
    private async enforceVideoStreamingQuality(device: Device): Promise<boolean> {
        try {
            const quality = this.getVideoStreamingQuality(device);
            if (!quality) {
                return false;
            }
            const change = resolveStreamingQuality(quality.states, quality.value, this.config.livestreamQuality);
            if (change.kind === 'unavailable') {
                if (!this.qualityHints.has(`${device.getSerial()}:unavailable`)) {
                    this.qualityHints.add(`${device.getSerial()}:unavailable`);
                    this.logger.warn(
                        `Device ${device.getSerial()} offers no streaming quality "${change.wanted}" (${fixedStreamingQualities(quality.states)}) - the setting "Livestream quality" is ignored for it`,
                    );
                }
                return false;
            }
            if (change.kind === 'keep') {
                return LIVESTREAM_QUALITY_LABELS[this.config.livestreamQuality] !== undefined;
            }
            await this.eufy.setDeviceProperty(
                device.getSerial(),
                PropertyName.DeviceVideoStreamingQuality,
                change.value,
            );
            this.logger.info(
                `Device ${device.getSerial()}: setting the streaming quality from "${change.from}" to "${change.to}" (setting "Livestream quality")`,
            );
            return true;
        } catch (error) {
            // A camera that refuses the change still streams - only the quality is not the wanted one.
            this.logger.warn(`Device ${device.getSerial()} - Could not set the streaming quality`, error);
            return false;
        }
    }

    /**
     * Warns once per device, quality and run when a livestream starts at an "Auto" streaming
     * quality, where the camera is free to change the resolution mid-stream.
     *
     * Measured on a T84A1: 2048x1536 -> 800x600 -> 1600x1200 within 20 seconds. Every switch is a
     * new SPS, and go2rtc does not hand out a new MSE init segment for it, so browsers keep
     * decoding against the old one.
     *
     * @param device The device whose livestream starts
     */
    private hintVideoStreamingQuality(device: Device): void {
        try {
            const quality = this.getVideoStreamingQuality(device);
            const label = quality?.states?.[quality.value];
            const key = `${device.getSerial()}:${quality?.value}`;
            if (!quality || !isAutoStreamingQuality(label) || this.qualityHints.has(key)) {
                return;
            }
            this.qualityHints.add(key);
            const stateId = `${this.namespace}.${device.getStateID(convertCamelCaseToSnakeCase(PropertyName.DeviceVideoStreamingQuality))}`;
            this.logger.warn(
                `Device ${device.getSerial()} streams at the quality "${label}": the camera then changes the resolution while the livestream runs, which browsers cannot follow - the picture turns green, shows artifacts or freezes. Set a fixed quality in ${stateId} (${fixedStreamingQualities(quality.states)}), in the eufy app, or for all devices with the setting "Livestream quality" of the adapter.`,
            );
        } catch (error) {
            // Only feeds a warning - it must never keep a livestream from starting.
            this.logger.debug(`Device: ${device.getSerial()} - Could not determine the video streaming quality`, error);
        }
    }

    /** Makes a finished clip or recording known in clip_path. */
    private async publishClip(serial: string, file: string): Promise<void> {
        const device = await this.eufy.getDevice(serial);
        await this.setStateAsync(device.getStateID(DeviceStateID.CLIP_PATH), { val: file, ack: true });
    }

    /**
     * Whether a device can get clips, see canGetClip() in clipDevices.ts.
     *
     * @param device The device
     * @returns True when clip_path and the clip settings apply to it
     */
    private async canGetClip(device: Device): Promise<boolean> {
        return canGetClip(
            {
                hasLivestream: device.hasCommand(CommandName.DeviceStartLivestream),
                camera: device.isCamera() || device instanceof UnknownDevice,
            },
            await this.stationType(device.getStationSerial()),
        );
    }

    /** Device type of a station, -1 if it cannot be determined. */
    private async stationType(stationSerial: string): Promise<number> {
        try {
            return (await this.eufy.getStation(stationSerial)).getDeviceType();
        } catch {
            return -1;
        }
    }

    /** Schedules the HomeBase 3 recording a detection push names, for cameras listed for clips. */
    private async onRecordingPush(push: PushMessage): Promise<void> {
        const serial = push.device_sn;
        if (!this.recordings || !serial || serial === push.station_sn || !this.clipConfig.devices.includes(serial)) {
            return;
        }
        const device = await this.eufy.getDevice(serial).catch(() => undefined);
        if (!device || detectionClipSource(await this.stationType(device.getStationSerial()), false) !== 'recording') {
            return;
        }
        const filePath = recordingPathOf(push);
        if (!filePath) {
            this.logger.debug(`Push of device ${serial} names no recording, nothing to download`);
            return;
        }
        this.recordings.schedule(serial, filePath);
    }

    private async startLivestream(device_sn: string): Promise<LivestreamStart> {
        try {
            const device = await this.eufy.getDevice(device_sn);
            const station = await this.eufy.getStation(device.getStationSerial());

            // start_stream and talkback follow the same rule as a player: the station carries one
            // livestream, and the one somebody already watches is not pushed out.
            const busy = this.onDemand?.stationBusyWith(device_sn);
            if (busy) {
                this.logger.warn(
                    `The stream for the device ${device_sn} cannot be started, because station ${station.getSerial()} is busy with the livestream of ${busy}, which is being watched`,
                );
                return 'refused';
            }

            if (station.isConnected() || station.isEnergySavingDevice()) {
                if (!station.isLiveStreaming(device)) {
                    if (!(await this.enforceVideoStreamingQuality(device))) {
                        this.hintVideoStreamingQuality(device);
                    }
                    // The library would end the livestream of another device of the station only
                    // on its own side, and the station would not send the new one.
                    await this.onDemand?.handOver(device_sn);
                    this.logger.info(`Starting the livestream of device ${device_sn}`);
                    await this.eufy.startStationLivestream(device_sn);
                    return 'started';
                }
                this.logger.warn(
                    `The stream for the device ${device_sn} cannot be started, because it is already streaming!`,
                );
                return 'running';
            }
            this.logger.warn(
                `The stream for the device ${device_sn} cannot be started, because there is no connection to station ${station.getSerial()}!`,
            );
            return 'refused';
        } catch (error) {
            this.logger.error('Start livestream - Error', error);
            return 'refused';
        }
    }

    private async stopLivestream(device_sn: string): Promise<void> {
        try {
            const device = await this.eufy.getDevice(device_sn);
            const station = await this.eufy.getStation(device.getStationSerial());
            if (device.isCamera()) {
                const camera = device as Camera;
                if (
                    (await this.eufy.isStationConnected(device.getStationSerial())) &&
                    station.isLiveStreaming(camera)
                ) {
                    await this.eufy.stopStationLivestream(device_sn);
                } else {
                    this.logger.warn(
                        `The stream for the device ${device_sn} cannot be stopped, because it isn't streaming!`,
                    );
                }
            }
        } catch (error) {
            this.logger.error('Stop livestream - Error', error);
        }
    }

    /**
     * Plays an audio file or URL through the speaker of a device. Starts a livestream first if none
     * is running, because the library only allows talkback during one, and stops it again afterwards.
     *
     * @param device_sn The serial number of the device
     * @param value What was written to the talkback_play state
     * @param stateId The id of that state, acknowledged when the audio was played
     */
    private async playTalkback(device_sn: string, value: ioBroker.StateValue, stateId: string): Promise<void> {
        const source = parseTalkbackSource(value);
        if (source === undefined) {
            this.logger.warn(
                `Talkback for device ${device_sn}: "${String(value)}" is neither an http(s) URL nor an absolute file path.`,
            );
            return;
        }
        if (this.talkbacks.has(device_sn)) {
            this.logger.warn(`Talkback for device ${device_sn} is already playing - "${source}" is ignored.`);
            return;
        }
        const talkback = new AbortController();
        this.talkbacks.set(device_sn, talkback);
        let startedLivestream = false;
        let startedTalkback = false;
        let device: Device | undefined;
        let station: Station | undefined;
        try {
            device = await this.eufy.getDevice(device_sn);
            station = await this.eufy.getStation(device.getStationSerial());
            if (!station.isLiveStreaming(device)) {
                const livestreamStarted = waitForDeviceEvent(this.eufy, 'station livestream start', device_sn, 30000);
                startedLivestream = true;
                await this.startLivestream(device_sn);
                await livestreamStarted;
            }
            const talkbackStarted = waitForDeviceEvent(this.eufy, 'station talkback start', device_sn, 15000);
            await this.eufy.startStationTalkback(device_sn);
            const [, , talkbackStream] = await talkbackStarted;
            startedTalkback = true;
            this.logger.info(`Talkback for device ${device_sn}: playing "${source}"...`);
            await pipeToTalkback(
                pathToFfmpeg || 'ffmpeg',
                talkbackFfmpegArgs(source),
                talkbackStream as Writable,
                talkback.signal,
            );
            await this.setStateAsync(stateId, { val: source, ack: true });
        } catch (error) {
            this.logger.error(`Talkback for device ${device_sn} - Error`, error);
        } finally {
            this.talkbacks.delete(device_sn);
            // Nobody watched the livestream anymore while the talkback played - see stopOnDemandLivestream().
            const stopDeferred = this.stopsAfterTalkback.delete(device_sn) && !this.onDemand?.isWatched(device_sn);
            // The livestream may have ended already, e.g. after maxLivestreamDuration.
            if (!this.terminating && device && station?.isLiveStreaming(device)) {
                if (startedTalkback) {
                    await this.eufy.stopStationTalkback(device_sn).catch(error => {
                        this.logger.error(`Talkback for device ${device_sn} - Error during stopping talkback`, error);
                    });
                }
                if (startedLivestream || stopDeferred) {
                    await this.stopLivestream(device_sn);
                }
            }
        }
    }

    /**
     * Starts counting the maximum livestream duration of a device at its first picture.
     *
     * @param device_sn The serial number of the device
     */
    private startLivestreamTimeout(device_sn: string): void {
        this.clearLivestreamTimeout(device_sn);
        const seconds = this.config.maxLivestreamDuration;
        if (!(seconds > 0)) {
            return;
        }
        this.livestreamTimeouts.set(
            device_sn,
            this.setTimeout(() => {
                this.livestreamTimeouts.delete(device_sn);
                this.logger.info(
                    `Stopping the livestream of device ${device_sn}, because it reached the maximum duration of ${seconds} seconds since the first picture`,
                );
                void this.stopLivestream(device_sn);
            }, seconds * 1000),
        );
    }

    private clearLivestreamTimeout(device_sn: string): void {
        const timeout = this.livestreamTimeouts.get(device_sn);
        if (timeout) {
            this.clearTimeout(timeout);
        }
        this.livestreamTimeouts.delete(device_sn);
    }

    /** Device Manager: the device lists are loaded from the eufy cloud, so a command can run. */
    public cloudReady(): boolean {
        return deviceListsLoaded(this.eufy);
    }

    /**
     * Device Manager: livestreams start on demand, the player starts them itself. Deliberately reads
     * the setting, not `this.onDemand`: without go2rtc there is no player, so hiding start and stop is
     * right, and during startup the buttons do not flicker.
     */
    public onDemandStreams(): boolean {
        return !!this.config.livestreamOnDemand && this.onDemandError === undefined;
    }

    /**
     * Device Manager: player URL of a device, as on the tab "Streams".
     *
     * @param serial Serial number of the device
     * @returns The URL, undefined without go2rtc
     */
    public playerUrlOf(serial: string): string | undefined {
        return !this.go2rtcPath
            ? undefined
            : this.playerUrl(go2rtcStreamName(serial, parseSerialList(this.config.compatStreamDevices)));
    }

    /**
     * Device Manager: RTSP URL of a device, as on the tab "Streams".
     *
     * @param serial Serial number of the device
     * @returns The URL, undefined without go2rtc
     */
    public rtspUrlOf(serial: string): string | undefined {
        return !this.go2rtcPath
            ? undefined
            : buildRtspUrl(
                  this.config.hostname,
                  this.config.go2rtc_rtsp_port,
                  go2rtcStreamName(serial, parseSerialList(this.config.compatStreamDevices)),
              );
    }

    /**
     * Builds the player URL of a go2rtc stream: https when go2rtc serves the player over TLS.
     *
     * @param streamName Name of the go2rtc stream
     * @returns The URL of the player page
     */
    private playerUrl(streamName: string): string {
        return this.httpsPort
            ? buildPlayerUrl(this.config.hostname, this.httpsPort, streamName, true)
            : buildPlayerUrl(this.config.hostname, this.config.go2rtc_api_port, streamName);
    }

    /**
     * Prepares the https listener of go2rtc: checks its port and writes the chosen certificates
     * into files. Any problem leaves the player on plain http with a warning, and a switched off
     * https removes the files, so no private key stays on disk.
     *
     * @returns Port and certificate files for go2rtc, or undefined to serve plain http only
     */
    private async prepareHttps(): Promise<{ port: number; cert: string; key: string } | undefined> {
        const dir = getAbsoluteInstanceDataDir(this);
        const off = async (reason?: string, error?: unknown): Promise<undefined> => {
            if (reason) {
                this.logger.warn(
                    `The livestream player stays on plain http: ${reason}`,
                    ...(error === undefined ? [] : [error]),
                );
            }
            await removeTlsFiles(dir).catch(removeError =>
                this.logger.warn('Could not remove the certificate files of go2rtc', removeError),
            );
            return undefined;
        };
        if (!this.config.go2rtc_https) {
            return off();
        }
        const problem = httpsPortProblem(this.config.go2rtc_https_port, [
            this.config.go2rtc_api_port,
            this.config.go2rtc_rtsp_port,
            this.config.go2rtc_srtp_port,
            this.config.go2rtc_webrtc_port,
        ]);
        if (problem) {
            return off(problem);
        }
        try {
            const [certs] = await this.getCertificatesAsync(
                this.config.certPublic || undefined,
                this.config.certPrivate || undefined,
                this.config.certChained || undefined,
            );
            const files = await writeTlsFiles(dir, certs);
            return { port: Number(this.config.go2rtc_https_port), ...files };
        } catch (error) {
            return off('the certificates chosen in the instance settings cannot be used', error);
        }
    }

    /**
     * Sets the livestream states of a device to the URLs of its go2rtc stream, or clears them.
     *
     * @param device The device
     * @param available Whether the stream can be played
     */
    private async setLivestreamStates(device: Device, available: boolean): Promise<void> {
        const streamName = go2rtcStreamName(device.getSerial(), parseSerialList(this.config.compatStreamDevices));
        await this.setStateAsync(device.getStateID(DeviceStateID.LIVESTREAM), {
            val: available ? this.playerUrl(streamName) : '',
            ack: true,
        });
        await this.setStateAsync(device.getStateID(DeviceStateID.LIVESTREAM_RTSP), {
            val: available ? buildRtspUrl(this.config.hostname, this.config.go2rtc_rtsp_port, streamName) : '',
            ack: true,
        });
    }

    /**
     * Starts a livestream go2rtc asked for, with retries for starts that fail without any event.
     *
     * @param device_sn The serial number of the device
     */
    private async startOnDemandLivestream(device_sn: string): Promise<void> {
        await startUntilDelivered(device_sn, {
            isStreaming: async serial => {
                const device = await this.eufy.getDevice(serial);
                const station = await this.eufy.getStation(device.getStationSerial());
                return station.isLiveStreaming(device);
            },
            start: async serial => {
                await this.startLivestream(serial);
            },
            stop: serial => this.eufy.stopStationLivestream(serial),
            isWaiting: serial => this.onDemand?.isWaiting(serial) ?? false,
            markUnreachable: serial => this.onDemand?.markUnreachable(serial),
            cancelled: () => this.terminating,
            sleep: ms => new Promise(resolve => this.setTimeout(resolve, ms, undefined)),
            log: {
                debug: message => this.logger.debug(message),
                info: message => this.logger.info(message),
                warn: message => this.logger.warn(message),
            },
        });
    }

    /**
     * Stops a livestream nobody watches anymore. A talkback needs the livestream, so the stop then
     * waits for the end of the talkback.
     *
     * @param device_sn The serial number of the device
     */
    private async stopOnDemandLivestream(device_sn: string): Promise<void> {
        if (this.talkbacks.has(device_sn)) {
            this.logger.debug(`On-demand stream ${device_sn}: stopping the livestream after the talkback`);
            this.stopsAfterTalkback.add(device_sn);
            return;
        }
        await this.stopLivestream(device_sn);
    }

    private async onStationLivestreamStart(
        station: Station,
        device: Device,
        metadata: StreamMetadata,
        videostream: Readable,
        audiostream: Readable,
    ): Promise<void> {
        try {
            // The library emits the start with the first data of the camera.
            this.startLivestreamTimeout(device.getSerial());
            await this.setLivestreamStates(device, true);
            const playableAudio = isEldAudio(metadata.audioCodec)
                ? decodeEldAudio(audiostream, pathToFfmpeg || 'ffmpeg', message =>
                      this.logger.warn(`Device: ${device.getSerial()} - ${message}`),
                  )
                : audiostream;
            if (this.onDemand) {
                videostream.on('error', error => {
                    this.logger.error(`Device: ${device.getSerial()} - Videostream Error`, error);
                });
                audiostream.on('error', error => {
                    this.logger.error(`Device: ${device.getSerial()} - Audiostream Error`, error);
                });
                this.onDemand.attach(
                    device.getSerial(),
                    videostream,
                    playableAudio,
                    createVideoFilter(device.getSerial(), metadata, this.logger),
                    metadata.videoCodec === VideoCodec.H265,
                );
                return;
            }
            //await ffmpegStreamToGo2rtc(this.config, this.namespace, device.getSerial(), metadata, videostream, audiostream, this.logger);
            const results = await streamToGo2rtc(
                device.getSerial(),
                videostream,
                playableAudio,
                this.logger,
                this.config,
                this.namespace,
                metadata,
            );
            // The results only settle once both pipelines ended, which is usually because the
            // livestream was stopped already - e.g. by the maximum livestream duration after the
            // audio pipeline broke early. Stopping it a second time only produces a warning.
            if (streamToGo2rtcFailed(results) && station.isLiveStreaming(device)) {
                // streamToGo2rtc() settles instead of rejecting, so a broken pipeline never reached
                // the catch below, and the camera kept streaming into nothing until it timed out.
                this.logger.warn(
                    `Station: ${station.getSerial()} Device: ${device.getSerial()} - Streaming to go2rtc failed - Stopping livestream...`,
                );
                await this.eufy.stopStationLivestream(device.getSerial()).catch(error => {
                    this.logger.error(
                        `Station: ${station.getSerial()} Device: ${device.getSerial()} - Error during stopping livestream...`,
                        error,
                    );
                });
            }
        } catch (error) {
            this.logger.error(
                `Station: ${station.getSerial()} Device: ${device.getSerial()} - Error - Stopping livestream...`,
                error,
            );
            this.eufy.stopStationLivestream(device.getSerial()).catch(error => {
                this.logger.error(
                    `Station: ${station.getSerial()} Device: ${device.getSerial()} - Error during stopping livestream...`,
                    error,
                );
            });
        }
    }

    private async onStationLivestreamStop(_station: Station, device: Device): Promise<void> {
        // Talkback only works during a livestream.
        this.talkbacks.get(device.getSerial())?.abort();
        this.clearLivestreamTimeout(device.getSerial());
        // Ends the requests of go2rtc. A stream that is still watched is requested again right away.
        this.onDemand?.detach(device.getSerial());
        try {
            await this.setLivestreamStates(device, this.onDemand !== undefined);
        } catch (error) {
            this.log.error(`Cannot clear the livestream states: ${error as Error}`);
        }
    }

    private async onStationRTSPUrl(station: Station, device: Device, value: string): Promise<void> {
        await setStateChangedAsync(this, device.getStateID(DeviceStateID.RTSP_STREAM_URL), value);
    }

    private async onStationConnect(station: Station): Promise<void> {
        await ensureObject(this, station.getStateID(StationStateID.CONNECTION), {
            type: 'state',
            common: {
                name: 'Connection',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateAsync(station.getStateID(StationStateID.CONNECTION), { val: true, ack: true });
    }

    private async onStationClose(station: Station): Promise<void> {
        await ensureObject(this, station.getStateID(StationStateID.CONNECTION), {
            type: 'state',
            common: {
                name: 'Connection',
                type: 'boolean',
                role: 'indicator.connected',
                read: true,
                write: false,
            },
            native: {},
        });
        await this.setStateAsync(station.getStateID(StationStateID.CONNECTION), { val: false, ack: true });

        // A station that dropped cannot be feeding go2rtc anymore. Leaving the livestream states
        // in place points every consumer at a producer that no longer exists.
        try {
            for (const device of await this.eufy.getDevicesFromStation(station.getSerial())) {
                // Sensors, locks and the like have no livestream states.
                if (!device.hasCommand(CommandName.DeviceStartLivestream)) {
                    continue;
                }
                this.clearLivestreamTimeout(device.getSerial());
                this.onDemand?.detach(device.getSerial());
                // On demand a request of go2rtc that still waits starts a livestream right away, which
                // only succeeds once the station is back; until then the request waits or times out.
                await this.setLivestreamStates(device, this.onDemand !== undefined);
            }
        } catch (error) {
            this.logger.error(`Station: ${station.getSerial()} - Error while clearing livestream states`, error);
        }
    }

    private onTFARequest(): void {
        this.logger.warn(
            `Two factor authentication request received, please enter valid verification code in state ${this.namespace}.verify_code`,
        );
        this.verify_code = true;
    }

    private async onCaptchaRequest(captchaId: string, captcha: string): Promise<void> {
        this.captchaId = captchaId;
        this.logger.warn(
            `Captcha authentication request received, please enter valid captcha in state ${this.namespace}.captcha`,
        );
        this.logger.warn(`Captcha: <img src="${captcha}">`);
        await this.setStateAsync('received_captcha_html', { val: `<img src="${captcha}">`, ack: true });
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new euSec(options);
} else {
    // otherwise start the instance directly
    (() => new euSec())();
}
