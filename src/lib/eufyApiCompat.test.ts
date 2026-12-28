import { expect } from 'chai';
import crypto from 'node:crypto';
import path from 'node:path';
import {
    CommandName,
    CommandType,
    Device,
    DeviceType,
    EufySecurity,
    HTTPApi,
    MegaHTTPApi,
    NotSupportedError,
    P2PClientProtocol,
    ParamType,
    PresetPositionType,
    PropertyName,
    Station,
    WrongStationError,
} from 'eufy-security-client';
import type { ApiResponse, DeviceListResponse, MegaResult, StationListResponse } from 'eufy-security-client';

import {
    applyEufyApiCompatibility,
    eufyClientOptions,
    isIdentityRejected,
    describeSubstitutedDevice,
    excludeDevices,
    isExcludedEntry,
    keepStationsConnected,
    normalizeSuccessCode,
    parseSerialList,
    substituteDeviceTypes,
    watchPushConnection,
} from './eufyApiCompat';
import { DETECT_LIMITS } from './picture';
import { buildV2Picture, jpegGeometry } from './picture.test';

describe('eufyApiCompat => parseSerialList', () => {
    it('should trim, upper case and deduplicate the serial numbers of an array', () => {
        expect(parseSerialList([' t8113n1234 ', 'T8113N1234', 'T8210P5678'])).to.deep.equal([
            'T8113N1234',
            'T8210P5678',
        ]);
    });

    it('should accept a comma separated string', () => {
        expect(parseSerialList('T8113N1234, t8210p5678,,')).to.deep.equal(['T8113N1234', 'T8210P5678']);
    });

    it('should drop empty entries and entries that are not strings', () => {
        expect(parseSerialList(['', '   ', 42, null, undefined, {}, ['T1'], 'T2'])).to.deep.equal(['T2']);
    });

    it('should return an empty list for a missing or malformed setting', () => {
        expect(parseSerialList(undefined)).to.deep.equal([]);
        expect(parseSerialList(null)).to.deep.equal([]);
        expect(parseSerialList('')).to.deep.equal([]);
        expect(parseSerialList(42)).to.deep.equal([]);
        expect(parseSerialList({ 0: 'T1' })).to.deep.equal([]);
        expect(parseSerialList([])).to.deep.equal([]);
    });
});

describe('eufyApiCompat => isExcludedEntry', () => {
    afterEach(() => excludeDevices([]));

    it('should match an entry by its own serial number or by the one of its station', () => {
        excludeDevices(['T8113N1234', 'T8030P0000']);
        expect(isExcludedEntry({ device_sn: 'T8113N1234', station_sn: 'T8113N1234' }), 'standalone').to.equal(true);
        expect(isExcludedEntry({ device_sn: 'T8114N9999', station_sn: 'T8030P0000' }), 'on a HomeBase').to.equal(true);
        expect(isExcludedEntry({ station_sn: 'T8030P0000' }), 'the HomeBase itself').to.equal(true);
        expect(isExcludedEntry({ device_sn: 'T8210P5678', station_sn: 'T8010P1111' })).to.equal(false);
    });

    it('should exclude nothing without a list', () => {
        expect(isExcludedEntry({ device_sn: 'T8113N1234', station_sn: 'T8113N1234' })).to.equal(false);
    });

    it('should replace the list instead of adding to it', () => {
        excludeDevices(['T8113N1234']);
        excludeDevices(['T8210P5678']);
        expect(isExcludedEntry({ device_sn: 'T8113N1234' })).to.equal(false);
        expect(isExcludedEntry({ device_sn: 'T8210P5678' })).to.equal(true);
    });

    it('should not trip over malformed entries', () => {
        excludeDevices(['T8113N1234']);
        for (const entry of [undefined, null, '', 'T8113N1234', 42, [], {}, { device_sn: 42 }, { station_sn: null }]) {
            expect(isExcludedEntry(entry), JSON.stringify(entry)).to.equal(false);
        }
    });
});

describe('eufyApiCompat => substituteDeviceTypes', () => {
    it('should give the eufyCam C31 the type of the SoloCam Spotlight 1080', () => {
        const list = [{ device_sn: 'T817L', device_type: 10031, params: [] }];
        expect(substituteDeviceTypes(list)).to.deep.equal([{ type: 10031, entry: list[0] }]);
        expect(list[0]).to.deep.equal({ device_sn: 'T817L', device_type: 60, params: [] });
    });

    it('should give the eufyCam C37 the type of the eufyCam S4', () => {
        const list = [{ device_sn: 'T814X', device_type: 10037, params: [] }];
        expect(substituteDeviceTypes(list)).to.deep.equal([{ type: 10037, entry: list[0] }]);
        expect(list[0]).to.deep.equal({ device_sn: 'T814X', device_type: 89, params: [] });
    });

    it('should give the Video Doorbell S4 the type of the Video Doorbell C31', () => {
        const list = [{ device_sn: 'T8215', device_type: 97, params: [] }];
        expect(substituteDeviceTypes(list)).to.deep.equal([{ type: 97, entry: list[0] }]);
        expect(list[0]).to.deep.equal({ device_sn: 'T8215', device_type: 96, params: [] });
        expect(Device.isDoorbell(97), 'unknown to the library').to.equal(false);
        expect(Device.isDoorbell(96)).to.equal(true);
        // The E340 livestream request is not the one reported working on an S4.
        expect(Device.isBatteryDoorbellDualE340(96)).to.equal(false);
    });

    it('should leave the neighbours of the Video Doorbell S4 untouched', () => {
        const list = [{ device_type: 94 }, { device_type: 95 }, { device_type: 96 }, { device_type: 98 }];
        expect(substituteDeviceTypes(list)).to.deep.equal([]);
        expect(list.map(entry => entry.device_type)).to.deep.equal([94, 95, 96, 98]);
    });

    it('should leave known and other unknown types untouched', () => {
        const list = [{ device_type: 60 }, { device_type: 10030 }, { device_type: 0 }, { device_type: -1 }];
        expect(substituteDeviceTypes(list)).to.deep.equal([]);
        expect(list.map(entry => entry.device_type)).to.deep.equal([60, 10030, 0, -1]);
    });

    it('should not treat a type sent as a string as a number', () => {
        const list = [{ device_type: '10031' }];
        expect(substituteDeviceTypes(list)).to.deep.equal([]);
        expect(list[0].device_type).to.equal('10031');
    });

    it('should skip broken entries and ignore values that are not lists', () => {
        expect(substituteDeviceTypes([null, undefined, 'x', {}, { device_type: 10031 }])).to.deep.equal([
            { type: 10031, entry: { device_type: 60 } },
        ]);
        expect(substituteDeviceTypes(undefined)).to.deep.equal([]);
        expect(substituteDeviceTypes(null)).to.deep.equal([]);
        expect(substituteDeviceTypes({ device_type: 10031 })).to.deep.equal([]);
        expect(substituteDeviceTypes([])).to.deep.equal([]);
    });
});

describe('eufyApiCompat => describeSubstitutedDevice', () => {
    it('should name the device and carry its raw params', () => {
        const line = describeSubstitutedDevice({
            type: 10031,
            entry: {
                device_name: 'Einfahrt',
                device_model: 'T817L',
                main_sw_version: '1.0.4',
                main_hw_version: 'P1',
                params: [{ param_type: 1011, param_value: '1' }],
            },
        });
        expect(line).to.include('Einfahrt (type 10031, model T817L, firmware 1.0.4, hardware P1)');
        expect(line).to.include('#156');
        expect(line).to.include('[{"param_type":1011,"param_value":"1"}]');
    });

    it('should point a C37 to its own issue', () => {
        const line = describeSubstitutedDevice({ type: 10037, entry: { device_model: 'T814X' } });
        expect(line).to.include('(type 10037, model T814X');
        expect(line).to.include('#198');
        expect(line).not.to.include('#156');
    });

    it('should not throw on an entry without any fields', () => {
        expect(describeSubstitutedDevice({ type: 10031, entry: {} })).to.include(
            'undefined (type 10031, model undefined',
        );
    });
});

describe('eufyApiCompat => normalizeSuccessCode', () => {
    it('should rewrite the HTTP style success code to the legacy one', () => {
        const body = { code: 200, msg: '' };
        expect(normalizeSuccessCode(body)).to.equal(true);
        expect(body.code).to.equal(0);
    });

    it('should leave the legacy success code untouched', () => {
        const body = { code: 0, msg: '' };
        expect(normalizeSuccessCode(body)).to.equal(false);
        expect(body.code).to.equal(0);
    });

    it('should leave error codes untouched', () => {
        const body = { code: 26052, msg: 'need verify code' };
        expect(normalizeSuccessCode(body)).to.equal(false);
        expect(body.code).to.equal(26052);
    });

    it('should pass the encrypted payload through untouched', () => {
        const body = { code: 200, data: 'encrypted-payload' };
        normalizeSuccessCode(body);
        expect(body.data).to.equal('encrypted-payload');
    });

    it('should ignore bodies that are not objects', () => {
        expect(normalizeSuccessCode(undefined)).to.equal(false);
        expect(normalizeSuccessCode(null)).to.equal(false);
        expect(normalizeSuccessCode('EOF')).to.equal(false);
    });
});

describe('eufyApiCompat => isIdentityRejected', () => {
    it('should recognise the codes the v6 backend rejects an identity with', () => {
        expect(isIdentityRejected({ code: 4404, msg: 'get identity error' })).to.equal(true);
        expect(isIdentityRejected({ code: 4416, msg: 'signature error' })).to.equal(true);
    });

    it('should leave every other answer alone', () => {
        expect(isIdentityRejected({ code: 0, msg: '' })).to.equal(false);
        expect(isIdentityRejected({ code: 26052, msg: 'need verify code' })).to.equal(false);
        expect(isIdentityRejected({ msg: 'no code at all' })).to.equal(false);
        expect(isIdentityRejected(undefined)).to.equal(false);
        expect(isIdentityRejected(null)).to.equal(false);
        expect(isIdentityRejected('4404')).to.equal(false);
    });
});

// applyEufyApiCompatibility() patches the prototypes exactly once per process, so the fakes have to
// be in place before it runs and all of it is exercised in a single, ordered describe block.
describe('eufyApiCompat => applyEufyApiCompatibility', () => {
    // Both constructors are private and take a prepared session, but the shims only ever touch the
    // prototypes - a bare instance is enough to call them through.
    const api = Object.create(HTTPApi.prototype) as HTTPApi;
    const mega = Object.create(MegaHTTPApi.prototype) as MegaHTTPApi;
    const messages: string[] = [];
    let pushCheckResponse: ApiResponse | undefined;
    let pushCheckEndpoints: string[] = [];
    let callResults: MegaResult[] = [];
    let callArguments: unknown[][] = [];
    // Pictures that reached the library's handler, in order, with the file name they came with.
    const downloads: { file: string; image: Buffer }[] = [];
    const warnings: string[] = [];
    // What the cloud answers the fake library's station list requests with, one per call, before it
    // falls back to a list with stations. 'outage' is a request that never got an answer, 'refused'
    // an answer with an error code; both end in an empty list in the library.
    let stationAnswers: unknown[] = [];
    // The fake library's cloud session: null once its token is gone, which stops every request.
    let sessionToken: string | null = 'stored';
    let loginWorks = true;
    let logins: unknown[] = [];
    // The answer the fake HTTP layer hands out next.
    let nextResponse: ApiResponse | undefined;

    before(() => {
        (EufySecurity.prototype as unknown as { onStationImageDownload: unknown }).onStationImageDownload = (
            _station: Station,
            file: string,
            image: Buffer,
        ): void => {
            downloads.push({ file, image });
        };
        HTTPApi.prototype.checkPushToken = function (): Promise<boolean> {
            throw new Error('the library check logs its expected rejection as an error and must not run');
        };
        HTTPApi.prototype.makePostRequest = function (endPoint: string): Promise<ApiResponse | undefined> {
            pushCheckEndpoints.push(endPoint);
            return Promise.resolve(pushCheckResponse);
        };
        MegaHTTPApi.prototype.call = function (host: string, path: string, payload: unknown): Promise<MegaResult> {
            callArguments.push([host, path, payload]);
            return Promise.resolve(callResults[callArguments.length - 1]);
        };
        HTTPApi.prototype.getDeviceList = function (): Promise<DeviceListResponse[]> {
            return Promise.resolve([
                { device_sn: 'T8170', station_sn: 'T8170', device_type: 10031, params: [] },
                { device_sn: 'T8000', station_sn: 'T8030', device_type: 1, params: [] },
                { device_sn: 'C37SERIAL', station_sn: 'T8030', device_type: 10037, params: [] },
            ] as unknown as DeviceListResponse[]);
        };
        HTTPApi.prototype.request = function (): Promise<ApiResponse> {
            return Promise.resolve(nextResponse as ApiResponse);
        };
        // Stands in for the library: every failure and every empty answer becomes the same empty list.
        HTTPApi.prototype.getStationList = async function (): Promise<StationListResponse[]> {
            const answer =
                stationAnswers.length > 0
                    ? stationAnswers.shift()
                    : [
                          { station_sn: 'T8170', device_type: 10031 },
                          { station_sn: 'T8030', device_type: 18 },
                      ];
            if (sessionToken === null || answer === 'outage') {
                return [];
            }
            nextResponse = { status: 200, data: { code: answer === 'refused' ? 26006 : 0 } } as ApiResponse;
            await this.request({ method: 'post', endpoint: 'v2/house/station_list' });
            return answer === 'refused' ? [] : (answer as StationListResponse[]);
        };
        (HTTPApi.prototype as unknown as { invalidateToken: () => void }).invalidateToken = function (): void {
            sessionToken = null;
        };
        HTTPApi.prototype.login = function (options?: unknown): Promise<void> {
            logins.push(options);
            if (loginWorks && (sessionToken === null || (options as { force?: boolean } | undefined)?.force)) {
                sessionToken = `fresh ${logins.length}`;
            }
            return Promise.resolve();
        };
        // Stands in for the library: a station list entry with a battery makes it an energy saving device.
        P2PClientProtocol.prototype.updateRawStation = function (value: StationListResponse): void {
            (this as unknown as { energySavingDevice: boolean }).energySavingDevice = (
                value as unknown as { battery: boolean }
            ).battery;
        };
        applyEufyApiCompatibility(
            message => messages.push(message),
            message => warnings.push(message),
        );
    });

    beforeEach(() => {
        callResults = [];
        callArguments = [];
    });

    const pushCheck = (data: unknown): ApiResponse => ({ status: 200, statusText: 'OK', data }) as ApiResponse;

    it('should keep asking the legacy push endpoint while it accepts the token', async () => {
        pushCheckResponse = pushCheck({ code: 0, msg: 'Succeed.' });
        expect(await api.checkPushToken()).to.equal(true);
        expect(await api.checkPushToken()).to.equal(true);
        expect(pushCheckEndpoints).to.deep.equal(['v1/app/review/app_push_check', 'v1/app/review/app_push_check']);
    });

    it('should ask the legacy push endpoint again after it could not be reached', async () => {
        pushCheckEndpoints = [];
        pushCheckResponse = undefined;
        expect(await api.checkPushToken()).to.equal(false);
        expect(await api.checkPushToken()).to.equal(false);
        expect(pushCheckEndpoints.length, 'no answer is no rejection').to.equal(2);
        expect(messages.some(message => message.includes('legacy push endpoint'))).to.equal(false);
    });

    it('should stop asking the legacy push endpoint after it rejected the account', async () => {
        pushCheckEndpoints = [];
        pushCheckResponse = pushCheck({ code: 10003, msg: 'Anfrage fehlgeschlagen.' });
        expect(await api.checkPushToken()).to.equal(false);
        expect(pushCheckEndpoints.length).to.equal(1);

        pushCheckResponse = pushCheck({ code: 0, msg: 'Succeed.' });
        expect(await api.checkPushToken()).to.equal(false);
        expect(pushCheckEndpoints.length, 'the endpoint must not be asked a second time').to.equal(1);
        const reported = messages.filter(message => message.includes('legacy push endpoint'));
        expect(reported).to.have.length(1);
        expect(reported[0]).to.include('code 10003: Anfrage fehlgeschlagen.');
    });

    it('should repeat a v6 call whose identity was rejected', async () => {
        callResults = [
            { code: 4404, msg: 'get identity error' },
            { code: 0, msg: '' },
        ];
        const result = await mega.call('host', '/app/push/register_push_token', { token: 'fcm' });
        expect(result.code).to.equal(0);
        expect(callArguments.length).to.equal(2);
        expect(callArguments[1]).to.deep.equal(['host', '/app/push/register_push_token', { token: 'fcm' }]);
    });

    it('should not repeat a v6 call that was answered', async () => {
        callResults = [{ code: 0, msg: '' }];
        const result = await mega.call('host', '/app/push/register_push_token', { token: 'fcm' });
        expect(result.code).to.equal(0);
        expect(callArguments.length).to.equal(1);
    });

    it('should give up after one repetition', async () => {
        callResults = [
            { code: 4404, msg: 'get identity error' },
            { code: 4404, msg: 'get identity error' },
        ];
        const result = await mega.call('host', '/app/push/register_push_token', { token: 'fcm' });
        expect(result.code).to.equal(4404);
        expect(callArguments.length).to.equal(2);
    });

    it('should substitute unknown device types in the device and the station list', async () => {
        expect((await api.getDeviceList()).map(device => device.device_type)).to.deep.equal([60, 1, 89]);
        expect((await api.getStationList()).map(station => station.device_type)).to.deep.equal([60, 18]);
        await api.getDeviceList();
        expect(messages.filter(message => message.includes('Device type 10031')).length, 'logged once').to.equal(1);
        expect(messages.filter(message => message.includes('Device type 10037')).length, 'logged once').to.equal(1);
        expect(messages.find(message => message.includes('Device type 10037'))).to.include('type 89 - see #198');
        expect(messages.filter(message => message.startsWith('Parameters of')).length, 'once per device').to.equal(2);
    });

    describe('properties of a substituted model', () => {
        // The constructor needs a live session; the metadata only reads the raw device. A C37 connects
        // to a HomeBase.
        const device = (rawDevice: unknown): Device =>
            Object.assign(Object.create(Device.prototype) as object, {
                rawDevice: { station_sn: 'T8030P0000000000', ...(rawDevice as object) },
            }) as unknown as Device;
        const c37Only = [PropertyName.DeviceDualCamWatchViewMode, PropertyName.DeviceEnabled];

        it('should drop the second lens and enabled from a C37', () => {
            const c37 = device({ device_type: DeviceType.CAMERA_S4, device_model: 'T814X' });
            for (const name of c37Only) {
                expect(c37.hasProperty(name), name).to.equal(false);
                expect(c37.hasProperty(name, true), `${name} hidden`).to.equal(false);
            }
            expect(c37.hasProperty(PropertyName.DeviceBattery), 'other S4 properties').to.equal(true);
            expect(c37.hasProperty(PropertyName.DeviceMotionDetection)).to.equal(true);
        });

        it('should keep them for a real S4 and for other model spellings', () => {
            for (const model of ['T8172', 't814x', 'T814X ', 'T814', '', undefined, null, 814]) {
                const s4 = device({ device_type: DeviceType.CAMERA_S4, device_model: model });
                for (const name of c37Only) {
                    expect(s4.hasProperty(name), `${name} for ${String(model)}`).to.equal(true);
                }
            }
        });

        it('should not trip over a model named like an object member', () => {
            for (const model of ['constructor', 'toString', '__proto__']) {
                const s4 = device({ device_type: DeviceType.CAMERA_S4, device_model: model });
                expect(s4.hasProperty(PropertyName.DeviceEnabled), model).to.equal(true);
            }
        });

        it('should not take the properties from the library definition for later devices', () => {
            device({ device_type: DeviceType.CAMERA_S4, device_model: 'T814X' }).getPropertiesMetadata();
            const s4 = device({ device_type: DeviceType.CAMERA_S4, device_model: 'T8172' });
            expect(s4.hasProperty(PropertyName.DeviceDualCamWatchViewMode)).to.equal(true);
        });
    });

    describe('quality of the Video Doorbell S4 (#217)', () => {
        const streaming = PropertyName.DeviceVideoStreamingQuality;
        const recording = PropertyName.DeviceVideoRecordingQuality;
        const doorbell = (model: unknown, type = DeviceType.BATTERY_DOORBELL_C31): Device =>
            Object.assign(Object.create(Device.prototype) as object, {
                rawDevice: { station_sn: 'T8030P0', device_sn: 'T8215P0', device_type: type, device_model: model },
                properties: {},
                rawProperties: {},
            }) as unknown as Device;

        it('should read both from the params the S4 reports', () => {
            const s4 = doorbell('T8215');
            s4.updateRawProperty(1705, '0', 'http');
            s4.updateRawProperty(1286, '4', 'http');
            expect(s4.getPropertyValue(streaming)).to.equal(0);
            expect(s4.getPropertyValue(recording)).to.equal(4);
            s4.updateRawProperty(1705, '3', 'p2p');
            expect(s4.getPropertyValue(streaming), 'a change').to.equal(3);
        });

        it('should keep the streaming quality writable and the recording quality read-only', () => {
            const metadata = doorbell('T8215').getPropertiesMetadata();
            expect(metadata[streaming]).to.include({ writeable: true, key: 1705, commandId: 1705 });
            expect(metadata[streaming]).to.have.property('states').that.includes({ 0: 'Auto', 3: 'High' });
            expect(metadata[recording]).to.include({ writeable: false, key: 1286 });
            expect((metadata[recording] as { states?: unknown }).states).to.equal(undefined);
        });

        it('should leave a real C31 and other model spellings alone, also after an S4', () => {
            doorbell('T8215').getPropertiesMetadata();
            for (const model of ['T8223', 't8215', 'T8215 ', '', undefined, null, 8215, '__proto__', 'constructor']) {
                const metadata = doorbell(model).getPropertiesMetadata();
                expect(metadata[streaming].key, String(model)).to.equal(2730);
                expect(metadata[recording], String(model)).to.include({ key: 2731, writeable: true });
            }
        });

        it('should not add the properties to a type without them', () => {
            const sensor = doorbell('T8215', DeviceType.SENSOR);
            expect(sensor.hasProperty(streaming)).to.equal(false);
            expect(sensor.hasProperty(recording)).to.equal(false);
        });
    });

    describe('HomeBase chime of a doorbell that is its own station (#211)', () => {
        // Same stand-in as above: the metadata only reads the raw device.
        const doorbell = (rawDevice: unknown): Device =>
            Object.assign(Object.create(Device.prototype) as object, {
                rawDevice: { device_type: DeviceType.BATTERY_DOORBELL_PLUS_E340, ...(rawDevice as object) },
            }) as unknown as Device;
        const chime = [
            PropertyName.DeviceChimeHomebase,
            PropertyName.DeviceChimeHomebaseRingtoneType,
            PropertyName.DeviceChimeHomebaseRingtoneVolume,
        ];

        it('should drop the chime states from a doorbell that is its own station', () => {
            const e340 = doorbell({ device_sn: 'T8214P0000000000', station_sn: 'T8214P0000000000' });
            for (const name of chime) {
                expect(e340.hasProperty(name), name).to.equal(false);
                expect(e340.hasProperty(name, true), `${name} hidden`).to.equal(false);
            }
            expect(e340.hasProperty(PropertyName.DeviceRinging), 'other doorbell properties').to.equal(true);
        });

        it('should keep them for a doorbell behind a HomeBase', () => {
            const e340 = doorbell({ device_sn: 'T8214P0000000000', station_sn: 'T8010P0000000000' });
            for (const name of chime) {
                expect(e340.hasProperty(name), name).to.equal(true);
            }
        });

        // The library itself needs device_sn; an empty one must not count as a match.
        it('should keep them when the serials are empty', () => {
            for (const raw of [
                { device_sn: '', station_sn: '' },
                { device_sn: '', station_sn: 'T8214P0000000000' },
            ]) {
                expect(doorbell(raw).hasProperty(PropertyName.DeviceChimeHomebase), JSON.stringify(raw)).to.equal(true);
            }
        });
    });

    describe('excluded devices', () => {
        const serials = (list: { device_sn?: string; station_sn: string }[]): string[] =>
            list.map(entry => entry.device_sn ?? entry.station_sn);
        const excludedMessages = (serial: string): number =>
            messages.filter(message => message.includes(`(${serial}) is excluded`)).length;

        afterEach(() => excludeDevices([]));

        it('should remove an excluded device and keep its station', async () => {
            excludeDevices(['T8000']);
            expect(serials(await api.getDeviceList())).to.deep.equal(['T8170', 'C37SERIAL']);
            expect(serials(await api.getStationList())).to.deep.equal(['T8170', 'T8030']);
            await api.getDeviceList();
            expect(excludedMessages('T8000'), 'after every device list refresh').to.equal(1);
        });

        it('should remove an excluded station with every device connected to it', async () => {
            excludeDevices(['T8030']);
            expect(serials(await api.getDeviceList())).to.deep.equal(['T8170']);
            expect(serials(await api.getStationList())).to.deep.equal(['T8170']);
        });

        it('should remove a standalone device from both lists', async () => {
            excludeDevices(['T8170']);
            expect(serials(await api.getDeviceList())).to.deep.equal(['T8000', 'C37SERIAL']);
            expect(serials(await api.getStationList())).to.deep.equal(['T8030']);
        });

        it('should keep every device without a list', async () => {
            expect(serials(await api.getDeviceList())).to.deep.equal(['T8170', 'T8000', 'C37SERIAL']);
            expect(serials(await api.getStationList())).to.deep.equal(['T8170', 'T8030']);
        });
    });

    describe('empty station list', () => {
        const stations = (list: StationListResponse[]): string[] => list.map(entry => entry.station_sn);
        const reloginWarnings = (): number =>
            warnings.filter(message => message.includes('logs in to the Eufy cloud again')).length;

        // Every test starts with a working session after a list with stations, as on a running instance.
        beforeEach(async () => {
            sessionToken = 'stored';
            loginWorks = true;
            stationAnswers = [];
            await api.getStationList();
            logins = [];
        });

        afterEach(() => excludeDevices([]));

        it('should log in again and fetch the list once more when the cloud answers with an empty list', async () => {
            const before = reloginWarnings();
            stationAnswers = [[]];
            expect(stations(await api.getStationList())).to.deep.equal(['T8170', 'T8030']);
            expect(logins).to.have.length(1);
            expect(sessionToken, 'new login').to.equal('fresh 1');
            expect(reloginWarnings(), 'a warning, not an info line').to.equal(before + 1);
        });

        it('should log in only once while the list stays empty', async () => {
            stationAnswers = [[], [], []];
            expect(await api.getStationList()).to.deep.equal([]);
            expect(await api.getStationList(), 'next refresh').to.deep.equal([]);
            expect(logins).to.have.length(1);
        });

        it('should log in again after the list had stations in between', async () => {
            stationAnswers = [[], [], [{ station_sn: 'T8170', device_type: 10031 }], []];
            await api.getStationList();
            await api.getStationList();
            await api.getStationList();
            expect(logins).to.have.length(2);
        });

        it('should not log in again for a list that the exclusion emptied', async () => {
            excludeDevices(['T8170', 'T8030']);
            expect(await api.getStationList()).to.deep.equal([]);
            expect(logins).to.have.length(0);
        });

        it('should pass an answer that is not a list through without logging in', async () => {
            stationAnswers = [undefined, {}];
            expect(await api.getStationList()).to.equal(undefined);
            expect(await api.getStationList()).to.deep.equal({});
            expect(logins).to.have.length(0);
        });

        it('should not log in again when the request got no answer, and keep the session', async () => {
            stationAnswers = ['outage'];
            expect(await api.getStationList()).to.deep.equal([]);
            expect(logins).to.have.length(0);
            expect(stations(await api.getStationList()), 'after the outage').to.deep.equal(['T8170', 'T8030']);
        });

        it('should not log in again when the cloud refused the request with an error code', async () => {
            stationAnswers = ['refused'];
            expect(await api.getStationList()).to.deep.equal([]);
            expect(logins).to.have.length(0);
        });

        it('should keep the stored session when the new login fails', async () => {
            loginWorks = false;
            stationAnswers = [[], []];
            expect(await api.getStationList()).to.deep.equal([]);
            expect(logins).to.have.length(1);
            expect(sessionToken, 'old login still in use').to.equal('stored');
            expect(stations(await api.getStationList()), 'next refresh').to.deep.equal(['T8170', 'T8030']);
        });
    });

    describe('kept P2P connection', () => {
        const update = (serial: unknown, battery: boolean): boolean => {
            const session = Object.create(P2PClientProtocol.prototype) as P2PClientProtocol;
            session.updateRawStation({ station_sn: serial, battery } as unknown as StationListResponse);
            return session.isEnergySavingDevice();
        };
        const keptMessages = (serial: string): number =>
            messages.filter(message => message.startsWith(`Station ${serial} is a battery device`)).length;

        afterEach(() => keepStationsConnected([]));

        it('should keep a configured battery device connected and say so once', () => {
            keepStationsConnected(['T8113N1234']);
            expect(update('T8113N1234', true)).to.equal(false);
            expect(update('T8113N1234', true), 'after every station list refresh').to.equal(false);
            expect(keptMessages('T8113N1234')).to.equal(1);
        });

        it('should leave battery devices that are not configured alone', () => {
            keepStationsConnected(['T8113N1234']);
            expect(update('T8210P5678', true)).to.equal(true);
            expect(keptMessages('T8210P5678')).to.equal(0);
        });

        it('should not report a configured device that is not an energy saving device', () => {
            keepStationsConnected(['T8030P0000']);
            expect(update('T8030P0000', false)).to.equal(false);
            expect(keptMessages('T8030P0000')).to.equal(0);
        });

        it('should replace the list instead of adding to it', () => {
            keepStationsConnected(['T8113N1234']);
            keepStationsConnected(['T8210P5678']);
            expect(update('T8113N1234', true)).to.equal(true);
            expect(update('T8210P5678', true)).to.equal(false);
        });

        it('should survive a station list entry without a serial number', () => {
            keepStationsConnected(['T8113N1234']);
            expect(update(undefined, true)).to.equal(true);
        });
    });

    describe('siren T8970 (#217)', () => {
        const sent: { command: { commandType: number; value: string; channel: number }; custom: unknown }[] = [];
        const bare = <T>(prototype: T, fields: object): T =>
            Object.assign(Object.create(prototype as object) as object, fields) as unknown as T;
        const station = bare(Station.prototype, {
            rawStation: { station_sn: 'T8030P0000000000', member: { admin_user_id: 'admin' } },
            p2pSession: {
                sendCommandWithStringPayload: (command: (typeof sent)[number]['command'], custom: unknown): void => {
                    sent.push({ command, custom });
                },
            },
        });
        const device = (type: number, station_sn = 'T8030P0000000000'): Device =>
            bare(Device.prototype, {
                rawDevice: {
                    device_sn: 'T8970P0',
                    device_name: 'Hof',
                    station_sn,
                    device_type: type,
                    device_channel: 36,
                },
            });

        beforeEach(() => {
            sent.length = 0;
        });

        it('should give only the siren the alarm command', () => {
            expect(device(21).hasCommand(CommandName.DeviceTriggerAlarmSound)).to.equal(true);
            expect(device(21).hasCommand(CommandName.DeviceStartLivestream)).to.equal(false);
            for (const type of [20, 22, 0, -1]) {
                expect(device(type).hasCommand(CommandName.DeviceTriggerAlarmSound), String(type)).to.equal(false);
            }
        });

        it('should start and stop the alarm test on the channel of the siren', () => {
            station.triggerDeviceAlarmSound(device(21), 10);
            station.resetDeviceAlarmSound(device(21));
            expect(sent.map(({ command }) => (JSON.parse(command.value) as { cmd: number }).cmd)).to.deep.equal([
                1826, 1871,
            ]);
            expect(sent.map(({ command }) => command.channel)).to.deep.equal([36, 36]);
        });

        it('should refuse a siren of another station and leave other devices to the library', () => {
            expect(() => station.triggerDeviceAlarmSound(device(21, 'T8010P0000000000'), 10)).to.throw('not managed');
            expect(() => station.triggerDeviceAlarmSound(device(22), 10)).to.throw('not implemented');
            expect(sent).to.deep.equal([]);
        });
    });

    describe('P2P send queue', () => {
        // A bare session that runs the library's real queue and send code; only the socket is replaced.
        const createSession = (): {
            // sendCommand() and sendQueuedMessage() are private in the typings; they are plain methods at runtime.
            internals: {
                sendQueue: unknown[];
                messageStates: Map<number, { timeout?: unknown; retryTimeout?: unknown }>;
                sendCommand: (command: { commandType: number; channel: number }) => void;
                sendQueuedMessage: () => void;
            };
            sent: Buffer[];
            results: { command_type: number; return_code: number }[];
        } => {
            const sent: Buffer[] = [];
            const results: { command_type: number; return_code: number }[] = [];
            const session = Object.create(P2PClientProtocol.prototype) as P2PClientProtocol;
            const internals = Object.assign(session, {
                connected: true,
                energySavingDevice: false,
                rawStation: { station_sn: 'T84A1P1025022A63' },
                sendQueue: [] as unknown[],
                messageStates: new Map<number, { timeout?: unknown; retryTimeout?: unknown }>(),
                p2pSeqMapping: new Map<number, number>(),
                seqNumber: 0,
                p2pDataSeqNumber: 0,
                encryption: 0,
                MAX_COMMAND_QUEUE_TIMEOUT: 120_000,
                MAX_AKNOWLEDGE_TIMEOUT: 60_000,
                RESEND_NOT_ACKNOWLEDGED_COMMAND: 60_000,
                sendMessage: (
                    _errorSubject: string,
                    _address: unknown,
                    _type: unknown,
                    data: Buffer,
                ): Promise<void> => {
                    sent.push(data);
                    return Promise.resolve();
                },
                emit: (event: string, result: { command_type: number; return_code: number }): boolean => {
                    if (event === 'command') {
                        results.push(result);
                    }
                    return true;
                },
            });
            return { internals: internals, sent, results };
        };
        const queued = (commandType: number, timestamp: number | undefined): unknown => ({
            p2pCommand: { commandType, channel: 0 },
            timestamp,
        });
        const sessions: ReturnType<typeof createSession>[] = [];
        const tracked = (): ReturnType<typeof createSession> => {
            const created = createSession();
            sessions.push(created);
            return created;
        };

        afterEach(() => {
            for (const { internals } of sessions.splice(0)) {
                for (const state of internals.messageStates.values()) {
                    clearTimeout(state.timeout as NodeJS.Timeout);
                    clearTimeout(state.retryTimeout as NodeJS.Timeout);
                }
            }
        });

        it('should send a new command although several commands aged out in the queue before it', async () => {
            const { internals, sent, results } = tracked();
            const old = Date.now() - 15 * 60 * 60 * 1000;
            internals.sendQueue.push(
                queued(CommandType.CMD_DATABASE, old),
                queued(CommandType.CMD_BIND_BROADCAST, old),
                queued(CommandType.CMD_SDINFO_EX, old),
            );

            internals.sendCommand({ commandType: CommandType.CMD_CAMERA_INFO, channel: 255 });
            await Promise.resolve();

            expect(internals.sendQueue, 'queue after the new command').to.deep.equal([]);
            expect(sent).to.have.lengthOf(1);
            expect(sent[0].readUInt16BE(2), 'sequence of the new command').to.equal(0);
            expect(results.map(result => result.command_type)).to.deep.equal([
                CommandType.CMD_DATABASE,
                CommandType.CMD_BIND_BROADCAST,
                CommandType.CMD_SDINFO_EX,
            ]);
            expect(messages.filter(message => message.includes('P2P send queue'))).to.have.lengthOf(1);
        });

        it('should empty a queue that holds only aged commands, aged pings included', () => {
            const { internals, sent, results } = tracked();
            const old = Date.now() - 121_000;
            internals.sendQueue.push(queued(CommandType.CMD_PING, old), queued(CommandType.CMD_DATABASE, old));

            internals.sendQueuedMessage();

            expect(internals.sendQueue).to.deep.equal([]);
            expect(sent).to.deep.equal([]);
            expect(
                results.map(result => result.command_type),
                'pings age out silently',
            ).to.deep.equal([CommandType.CMD_DATABASE]);
        });

        it('should treat a queued command without a timestamp as aged, like the library does', () => {
            const { internals, sent } = tracked();
            internals.sendQueue.push(queued(CommandType.CMD_DATABASE, undefined));

            internals.sendCommand({ commandType: CommandType.CMD_CAMERA_INFO, channel: 255 });

            expect(internals.sendQueue).to.deep.equal([]);
            expect(sent).to.have.lengthOf(1);
        });

        it('should keep a command that is just within the queue timeout and send it first', () => {
            const { internals, sent } = tracked();
            internals.sendQueue.push(queued(CommandType.CMD_DATABASE, Date.now() - 119_000));

            internals.sendCommand({ commandType: CommandType.CMD_CAMERA_INFO, channel: 255 });

            expect(sent, 'only one command may wait for its acknowledgement').to.have.lengthOf(1);
            expect(internals.sendQueue).to.have.lengthOf(1);
            expect(internals.messageStates.size).to.equal(1);
        });
    });

    describe('Floodlight Cam E30', () => {
        const serial = 'T8426P0000000000';
        const sent: { commandType: number; value: string }[] = [];
        // Both constructors need a live session. The commands only read the fields given here, most
        // of them private in the typings, so a bare instance carrying just those is enough.
        const bare = <T>(prototype: T, fields: object): T =>
            Object.assign(Object.create(prototype as object) as object, fields) as unknown as T;
        // A standalone floodlight is its own station. The P2P session records the payload instead of
        // sending it.
        const station = bare(Station.prototype, {
            rawStation: {
                station_sn: serial,
                device_type: DeviceType.FLOODLIGHT_CAMERA_8426,
                main_sw_version: '1.2.1.0',
                member: { admin_user_id: 'admin' },
            },
            p2pSession: {
                sendCommandWithStringPayload: (command: { commandType: number; value: string }): void => {
                    sent.push(command);
                },
                isLiveStreaming: (): boolean => false,
                getRSAPrivateKey: (): undefined => undefined,
            },
        });
        const device = (type: DeviceType): Device =>
            bare(Device.prototype, {
                rawDevice: { device_sn: serial, station_sn: serial, device_type: type, device_channel: 0 },
            });
        const lastPayload = (): { commandType: number; data: Record<string, unknown> } => {
            expect(sent, 'a command must reach the P2P session').to.have.length(1);
            expect(sent[0].commandType).to.equal(CommandType.CMD_DOORBELL_SET_PAYLOAD);
            return JSON.parse(sent[0].value) as { commandType: number; data: Record<string, unknown> };
        };
        const e30Messages = (): number => messages.filter(message => message.includes('(T8426)')).length;

        beforeEach(() => {
            sent.length = 0;
        });

        it('should classify the E30 as the E340 it is defined as, and no other type with it', () => {
            expect(Device.isFloodLightT8425(DeviceType.FLOODLIGHT_CAMERA_8426)).to.equal(true);
            expect(Device.isFloodLightT8425(DeviceType.FLOODLIGHT_CAMERA_8425)).to.equal(true);
            for (const type of [
                DeviceType.FLOODLIGHT,
                DeviceType.FLOODLIGHT_CAMERA_8422,
                DeviceType.FLOODLIGHT_CAMERA_8423,
                DeviceType.FLOODLIGHT_CAMERA_8424,
                DeviceType.SOLO_CAMERA_E30,
                10031,
                0,
                -1,
                NaN,
            ]) {
                expect(Device.isFloodLightT8425(type), `type ${type}`).to.equal(false);
            }
            expect(device(DeviceType.FLOODLIGHT_CAMERA_8426).isFloodLightT8425()).to.equal(true);
        });

        it('should send the preset commands to an E30', () => {
            const commands: [(device: Device, position: PresetPositionType) => void, CommandType][] = [
                [station.presetPosition, CommandType.CMD_FLOODLIGHT_SET_MOTION_PRESET_POSITION],
                [station.savePresetPosition, CommandType.CMD_FLOODLIGHT_SAVE_MOTION_PRESET_POSITION],
                [station.deletePresetPosition, CommandType.CMD_FLOODLIGHT_DELETE_MOTION_PRESET_POSITION],
            ];
            for (const [command, commandType] of commands) {
                for (const position of [PresetPositionType.PRESET_1, PresetPositionType.PRESET_4]) {
                    sent.length = 0;
                    command.call(station, device(DeviceType.FLOODLIGHT_CAMERA_8426), position);
                    expect(lastPayload()).to.deep.equal({ commandType, data: { value: position } });
                }
            }
        });

        it('should still reject a preset the camera does not have', () => {
            expect(() =>
                station.presetPosition(device(DeviceType.FLOODLIGHT_CAMERA_8426), 4 as PresetPositionType),
            ).to.throw('Invalid value for this command');
            expect(sent).to.have.length(0);
        });

        it('should start the livestream of an E30 with the payload of the E340', () => {
            station.startLivestream(device(DeviceType.FLOODLIGHT_CAMERA_8426));
            const { commandType, data } = lastPayload();
            expect(commandType).to.equal(ParamType.COMMAND_START_LIVESTREAM);
            // The E30 rejects the start without these with ERROR_INVALID_ACCOUNT (-104).
            expect(data).to.include({ accountId: 'admin', camera_type: 0, entrytype: 0 });
            expect(data).to.not.have.property('account_id');
        });

        it('should leave the livestream of an older floodlight on its own route', () => {
            station.startLivestream(device(DeviceType.FLOODLIGHT_CAMERA_8422));
            const { data } = lastPayload();
            expect(data).to.include({ account_id: 'admin' });
            expect(data).to.not.have.property('camera_type');
        });

        it('should say once that the E30 is handled like the E340', () => {
            expect(e30Messages()).to.equal(1);
        });
    });

    describe('P2P event pictures', function () {
        // The size detection decodes the picture at up to a hundred sizes.
        this.timeout(30000);
        const station = { getSerial: (): string => 'T8010N0000000000' } as Station;
        const download = (file: string, image: Buffer): void =>
            (
                EufySecurity.prototype as unknown as {
                    onStationImageDownload: (station: Station, file: string, image: Buffer) => void;
                }
            ).onStationImageDownload(station, file, image);
        const until = async (count: number): Promise<void> => {
            while (downloads.length < count) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        };
        const pictureMessages = (): string[] => messages.filter(message => message.includes('fixed 288x176'));

        beforeEach(() => {
            downloads.length = 0;
        });

        it('should hand on a picture rebuilt at 288x176 at its real size (forum topic 85382)', async () => {
            download('/media/a.jpg', buildV2Picture(400, 304).rebuiltAt288x176);
            expect(downloads, 'the handler waits for the rebuild').to.have.length(0);
            await until(1);
            expect(downloads[0].file).to.equal('/media/a.jpg');
            expect(jpegGeometry(downloads[0].image).slice(0, 2)).to.deep.equal([400, 304]);
            expect(pictureMessages()).to.have.length(1);
            expect(pictureMessages()[0]).to.include('/media/a.jpg of station T8010N0000000000');
        });

        it('should hand on other pictures unchanged and at once', () => {
            const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
            const blob = buildV2Picture(400, 304).blob;
            download('/media/b.jpg', jpeg);
            download('/media/c.jpg', blob);
            download('/media/d.jpg', Buffer.alloc(0));
            expect(downloads.map(({ file }) => file)).to.deep.equal(['/media/b.jpg', '/media/c.jpg', '/media/d.jpg']);
            expect(downloads[0].image).to.equal(jpeg);
            expect(downloads[1].image).to.equal(blob);
        });

        it('should hand on the picture as it came when it cannot be rebuilt', async () => {
            const rebuilt = buildV2Picture(400, 304).rebuiltAt288x176;
            const header = rebuilt.subarray(0, rebuilt.indexOf(Buffer.from('ffc4001f01', 'hex')));
            const broken = Buffer.concat([header, Buffer.alloc(64, 0x11)]);
            download('/media/e.jpg', broken);
            await until(1);
            expect(downloads[0].image).to.equal(broken);
        });

        it('should say only once that it rebuilds pictures', async () => {
            download('/media/f.jpg', buildV2Picture(400, 304).rebuiltAt288x176);
            await until(1);
            expect(pictureMessages()).to.have.length(1);
        });
    });

    describe('cloud event pictures', function () {
        // The size detection decodes the picture at up to a hundred sizes.
        this.timeout(30000);
        // The library's decoder of cloud pictures, which calls the size detection through its module.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const utils = require(path.join(path.dirname(require.resolve('eufy-security-client')), 'http', 'utils.js')) as {
            decodeImageAsync: (p2pDid: string, data: Buffer) => Promise<Buffer>;
        };
        const widthMessages = (): string[] => messages.filter(message => message.includes('size of an event picture'));

        it('should rebuild the stacked picture of a dual camera at its real size (#212)', async () => {
            const jpeg = await utils.decodeImageAsync('DID', buildV2Picture(640, 864, 85, true).blob);
            expect(jpegGeometry(jpeg).slice(0, 2)).to.deep.equal([640, 864]);
            expect(widthMessages()).to.have.length(1);
            expect(widthMessages()[0]).to.include('816x672').and.to.include('640x864');
        });

        it('should keep the size of a picture the library detects, without a message', async () => {
            const jpeg = await utils.decodeImageAsync('DID', buildV2Picture(400, 304).blob);
            expect(jpegGeometry(jpeg).slice(0, 2)).to.deep.equal([400, 304]);
            expect(widthMessages()).to.have.length(1);
        });

        it('should leave a picture without a plain scan to the library', async () => {
            const blob = Buffer.from('v2_eufysecurity:T8214P0000000000:0123456789:garbage', 'latin1');
            expect(await utils.decodeImageAsync('DID', blob)).to.equal(blob);
        });

        it('should say only once that it corrected the size', async () => {
            await utils.decodeImageAsync('DID', buildV2Picture(720, 1280).blob);
            expect(widthMessages()).to.have.length(1);
        });

        it('should leave pictures beyond the waiting ones to the library and say so once', async () => {
            const skipMessages = (): string[] => messages.filter(message => message.includes('skipped the size'));
            // Without a plain scan each detection fails at once, so the queue moves fast.
            const blob = Buffer.from('v2_eufysecurity:T8214P0000000000:0123456789:garbage', 'latin1');
            const burst = (): Promise<Buffer[]> =>
                Promise.all(
                    Array.from({ length: DETECT_LIMITS.running + DETECT_LIMITS.waiting + 2 }, () =>
                        utils.decodeImageAsync('DID', blob),
                    ),
                );
            expect(await burst()).to.deep.equal(
                new Array(DETECT_LIMITS.running + DETECT_LIMITS.waiting + 2).fill(blob),
            );
            expect(skipMessages()).to.have.length(1);
            expect(skipMessages()[0]).to.include(`${DETECT_LIMITS.waiting} other pictures wait for it already`);
            await burst();
            expect(skipMessages()).to.have.length(1);
        });
    });

    describe('RTSP livestream status of a channel without device', () => {
        type StatusClient = {
            devices: Record<string, unknown>;
            emit: (event: string, ...args: unknown[]) => boolean;
            onStartStationRTSPLivestream: (station: Station, channel: number) => void;
            onStopStationRTSPLivestream: (station: Station, channel: number) => void;
        };
        const station = { getSerial: (): string => 'T8010P0000000000' } as Station;
        const doorbell = {
            getStationSerial: (): string => 'T8010P0000000000',
            getSerial: (): string => 'T8214P0000000000',
            getChannel: (): number => 2,
        };
        const events: unknown[][] = [];
        const client = Object.create(EufySecurity.prototype) as StatusClient;
        client.devices = { T8214P0000000000: doorbell };
        client.emit = (...args: unknown[]): boolean => events.push(args) > 0;
        const settled = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20));
        const channelMessages = (): string[] => messages.filter(message => message.includes('has no device'));

        beforeEach(() => {
            events.length = 0;
        });

        it('should hand on the status of a channel with a device', async () => {
            client.onStartStationRTSPLivestream(station, 2);
            client.onStopStationRTSPLivestream(station, 2);
            await settled();
            expect(events).to.deep.equal([
                ['station rtsp livestream start', station, doorbell],
                ['station rtsp livestream stop', station, doorbell],
            ]);
            expect(channelMessages()).to.have.length(0);
        });

        it('should drop the status of a channel without device, which the library logs as an error (#212)', async () => {
            client.onStopStationRTSPLivestream(station, 0);
            client.onStartStationRTSPLivestream(station, 0);
            await settled();
            expect(events).to.have.length(0);
            expect(channelMessages()).to.have.length(1);
            expect(channelMessages()[0]).to.include('channel 0 of station T8010P0000000000');
        });

        it('should drop the status of another station and say nothing more', async () => {
            const other = { getSerial: (): string => 'T8010P1111111111' } as Station;
            client.onStopStationRTSPLivestream(other, 2);
            client.onStopStationRTSPLivestream(station, -1);
            await settled();
            expect(events).to.have.length(0);
            expect(channelMessages()).to.have.length(1);
        });
    });

    describe('local lookup answered by another device', () => {
        const OWN = 'AAAAAAA-000001-BBBBB';
        const LOOKUP_TIMEOUT = 40;
        // Runs the library's real connect() and message handler; only the socket is replaced.
        type LookupSession = Pick<P2PClientProtocol, 'connect' | 'isConnecting' | 'on' | 'removeAllListeners'> & {
            handleMsg: (message: Buffer, from: { address: string; port: number }) => void;
            sendMessage: () => Promise<void>;
            _connect: (address: { host: string; port: number }, p2pDid: string) => void;
            _disconnected: () => void;
            _clearLookup2RetryTimeout: () => void;
            socket: object;
            dskKey: string;
            MAX_LOOKUP_TIMEOUT: number;
        };
        const answer = (p2pDid: string): Buffer => {
            const [prefix, number, suffix] = p2pDid.split('-');
            const message = Buffer.alloc(24);
            message.writeUInt16BE(0xf141, 0);
            message.write(prefix, 4);
            message.writeUInt32BE(Number(number), 12);
            message.write(suffix, 16);
            return message;
        };
        const neighbour = { address: '192.0.2.5', port: 32108 };
        const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
        const sessions: LookupSession[] = [];

        const search = async (): Promise<{ session: LookupSession; timeouts: () => number; found: string[] }> => {
            const rawStation = { station_sn: 'T8113N1234', p2p_did: OWN, app_conn: '' };
            const session = new P2PClientProtocol(
                rawStation as unknown as StationListResponse,
                {} as HTTPApi,
            ) as unknown as LookupSession;
            const found: string[] = [];
            let timeouts = 0;
            Object.assign(session, {
                // The library's updateRawStation() is replaced for these tests.
                rawStation,
                dskKey: 'key',
                MAX_LOOKUP_TIMEOUT: LOOKUP_TIMEOUT,
                sendMessage: () => Promise.resolve(),
                _connect: (address: { host: string }) => found.push(address.host),
                socket: {
                    bind: (_port: number, listening: () => void) => listening(),
                    setRecvBufferSize: () => undefined,
                    setBroadcast: () => undefined,
                },
            });
            session.on('timeout', () => timeouts++);
            sessions.push(session);
            await session.connect('192.0.2.255');
            return { session, timeouts: () => timeouts, found };
        };

        afterEach(() => {
            for (const session of sessions.splice(0)) {
                session.removeAllListeners();
                session._disconnected();
                session._clearLookup2RetryTimeout();
            }
        });

        it('should still end the search, so the station reconnects', async () => {
            const { session, timeouts, found } = await search();
            session.handleMsg(answer('CCCCCCC-000002-DDDDD'), neighbour);
            session.handleMsg(answer('AAAAAAA-000002-BBBBB'), neighbour);
            expect(session.isConnecting(), 'while searching').to.equal(true);
            await wait(LOOKUP_TIMEOUT * 3);
            expect(timeouts(), 'timeout events').to.equal(1);
            expect(session.isConnecting(), 'after the timeout').to.equal(false);
            expect(found).to.deep.equal([]);
            await session.connect('192.0.2.255');
            expect(session.isConnecting(), 'next attempt').to.equal(true);
            expect(messages.filter(message => message.includes('answered the local search'))).to.have.length(1);
        });

        it('should connect to the station when it answers after another device', async () => {
            const { session, timeouts, found } = await search();
            session.handleMsg(answer('CCCCCCC-000002-DDDDD'), neighbour);
            session.handleMsg(answer(OWN), { address: '192.0.2.7', port: 32108 });
            await wait(LOOKUP_TIMEOUT * 3);
            expect(found).to.deep.equal(['192.0.2.7']);
            expect(timeouts(), 'the search is over').to.equal(0);
        });

        it('should ignore an answer that is too short to hold an ID', async () => {
            const { session, timeouts, found } = await search();
            for (const length of [4, 12, 15, 23]) {
                session.handleMsg(answer(OWN).subarray(0, length), neighbour);
            }
            await wait(LOOKUP_TIMEOUT * 3);
            expect(found).to.deep.equal([]);
            expect(timeouts()).to.equal(1);
        });

        it('should hand on every other message', async () => {
            const { session } = await search();
            const pong = Buffer.from([0xf1, 0xe1, 0, 0]);
            session.handleMsg(pong, neighbour);
            expect((session as unknown as { lastPong: number | null }).lastPong).to.be.a('number');
            expect(() => session.handleMsg(Buffer.alloc(0), neighbour)).not.to.throw();
        });
    });

    describe('HomeBase 3 download', () => {
        const stationSerial = 'T8030P0000000000';
        const recording = '/zx/hdd_data1/Camera04/202612/20261210082247/20261210082247.zxvideo';
        const sent: { command: unknown; customData: unknown }[] = [];
        const bare = <T>(prototype: T, fields: object): T =>
            Object.assign(Object.create(prototype as object) as object, fields) as unknown as T;
        const station = (type: DeviceType, fields: object = {}): Station =>
            bare(Station.prototype, {
                rawStation: { station_sn: stationSerial, device_type: type, member: { admin_user_id: 'admin-id' } },
                p2pSession: {
                    sendCommandWithString: (command: unknown, customData: unknown): void => {
                        sent.push({ command, customData });
                    },
                },
                ...fields,
            });
        // A type the library does not know (the T8B00 of the forum test): it has no download command.
        const camera = (station_sn = stationSerial): Device =>
            bare(Device.prototype, {
                rawDevice: { device_sn: 'T8B00P0000000000', station_sn, device_type: 9999, device_channel: 4 },
            });

        beforeEach(() => {
            sent.length = 0;
        });

        it('should send a HomeBase 3 the plain download command, also for an unknown camera type', async () => {
            await station(DeviceType.HB3).startDownload(camera(), recording);
            expect(sent).to.deep.equal([
                {
                    command: {
                        commandType: CommandType.CMD_DOWNLOAD_VIDEO,
                        strValue: recording,
                        strValueSub: 'admin-id',
                        channel: 4,
                    },
                    customData: { command: { name: CommandName.DeviceStartDownload, value: { path: recording } } },
                },
            ]);
        });

        it('should refuse a camera of another station', async () => {
            const error = await station(DeviceType.HB3)
                .startDownload(camera('T8030P9999999999'), recording)
                .catch((e: unknown) => e);
            expect(error).to.be.instanceOf(WrongStationError);
            expect(sent).to.deep.equal([]);
        });

        it('should leave every other station to the library', async () => {
            // The library's own checks run: the unknown camera type has no download command.
            const error = await station(DeviceType.STATION)
                .startDownload(camera(), recording)
                .catch((e: unknown) => e);
            expect(error).to.be.instanceOf(NotSupportedError);
            expect(sent).to.deep.equal([]);
        });

        it('should fail with a clear message when the library internals are missing', async () => {
            for (const fields of [
                { p2pSession: undefined },
                { rawStation: { station_sn: stationSerial, device_type: DeviceType.HB3 } },
            ]) {
                const error = (await station(DeviceType.HB3, fields)
                    .startDownload(camera(), recording)
                    .catch((e: unknown) => e)) as Error;
                expect(error.message).to.include('cannot send the HomeBase 3 download command');
            }
            expect(sent).to.deep.equal([]);
        });
    });
});

describe('eufyApiCompat => eufyClientOptions', function () {
    // Every test generates a 1024 bit RSA key in JavaScript, which takes several seconds on a busy
    // machine - more than the 2 seconds mocha allows by default.
    this.timeout(20000);

    // The P2P key helpers are not exported by the package, so they are loaded from its build.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const p2pUtils = require(path.join(path.dirname(require.resolve('eufy-security-client')), 'p2p', 'utils.js')) as {
        getNewRSAPrivateKey: (embedded?: boolean) => {
            encrypt: (data: Buffer) => Buffer;
            decrypt: (data: Buffer) => Buffer;
            exportKey: (format: string) => string;
        };
        getRSAPrivateKey: (pem: string, embedded?: boolean) => { decrypt: (data: Buffer) => Buffer };
    };
    const aesKey = Buffer.from('0123456789abcdef');
    const originalPrivateDecrypt = crypto.privateDecrypt;

    // Simulates a node.js build that refuses PKCS#1 v1.5 private decryption (CVE-2023-46809),
    // with the error text reported in iobroker-community-adapters/ioBroker.eusec#144.
    beforeEach(() => {
        (crypto as { privateDecrypt: unknown }).privateDecrypt = (
            options: { padding?: number },
            buffer: Buffer,
        ): Buffer => {
            if (options.padding === crypto.constants.RSA_PKCS1_PADDING) {
                throw new TypeError('RSA_PKCS1_PADDING is no longer supported for private decryption');
            }
            return originalPrivateDecrypt(options as crypto.RsaPrivateKey, buffer);
        };
    });

    afterEach(() => {
        (crypto as { privateDecrypt: unknown }).privateDecrypt = originalPrivateDecrypt;
    });

    it('should reproduce the failure without the embedded PKCS#1 implementation', () => {
        const key = p2pUtils.getNewRSAPrivateKey(false);
        expect(() => key.decrypt(key.encrypt(aesKey))).to.throw(/RSA_PKCS1_PADDING/);
    });

    it('should decrypt a P2P stream key on such a node.js build', () => {
        const key = p2pUtils.getNewRSAPrivateKey(eufyClientOptions.enableEmbeddedPKCS1Support);
        expect(key.decrypt(key.encrypt(aesKey))).to.deep.equal(aesKey);
    });

    it('should decrypt with a station key imported from the cloud', () => {
        const station = p2pUtils.getNewRSAPrivateKey(true);
        const imported = p2pUtils.getRSAPrivateKey(
            station.exportKey('pkcs8-private-pem'),
            eufyClientOptions.enableEmbeddedPKCS1Support,
        );
        expect(imported.decrypt(station.encrypt(aesKey))).to.deep.equal(aesKey);
    });

    it('should decrypt a key of the minimum and maximum length PKCS#1 v1.5 allows', () => {
        const key = p2pUtils.getNewRSAPrivateKey(eufyClientOptions.enableEmbeddedPKCS1Support);
        // A 1024 bit key carries at most 128 - 11 bytes of payload.
        for (const payload of [Buffer.alloc(1, 0x42), Buffer.alloc(117, 0x42)]) {
            expect(key.decrypt(key.encrypt(payload))).to.deep.equal(payload);
        }
    });

    it('should report a corrupted key instead of returning garbage', () => {
        const key = p2pUtils.getNewRSAPrivateKey(eufyClientOptions.enableEmbeddedPKCS1Support);
        const encrypted = key.encrypt(aesKey);
        encrypted[0] ^= 0xff;
        expect(() => key.decrypt(encrypted)).to.throw();
    });
});

describe('eufyApiCompat => watchPushConnection', () => {
    const watch = (): { push: ReturnType<typeof watchPushConnection>; warnings: string[] } => {
        const warnings: string[] = [];
        return { push: watchPushConnection(message => warnings.push(message)), warnings };
    };

    it('should warn once when push never connects', () => {
        const { push, warnings } = watch();
        push.close();
        push.close();
        push.close();
        expect(warnings).to.have.length(1);
        expect(warnings[0]).to.include('could not be established');
    });

    it('should not warn when an established connection closes', () => {
        const { push, warnings } = watch();
        push.connect();
        push.close();
        push.connect();
        push.close();
        expect(warnings).to.deep.equal([]);
    });

    it('should warn when a reconnect fails, and again after the next one succeeded and failed', () => {
        const { push, warnings } = watch();
        push.connect();
        push.close();
        push.close();
        push.close();
        expect(warnings).to.have.length(1);

        push.connect();
        push.close();
        push.close();
        expect(warnings).to.have.length(2);
    });

    it('should not warn before anything happened or on connect alone', () => {
        const { push, warnings } = watch();
        push.connect();
        push.connect();
        expect(warnings).to.deep.equal([]);
    });
});
