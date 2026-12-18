import { expect } from 'chai';
import { PropertyName } from 'eufy-security-client';

import type { ioBrokerLogger } from './log';
import {
    checkWriteConfirmation,
    commonChanged,
    compareVersions,
    deleteDeviceObjects,
    deleteEmptyUnknownChannels,
    deleteObjectTree,
    ensureObject,
    findObsoleteStations,
    handleUpdate,
    hasCustomSettings,
    pollingIntervalMinutes,
    propertyRole,
    setPropertyState,
    setStateChangedAsync,
} from './utils';

const silentLog = { error: () => {} } as unknown as ioBrokerLogger;

describe('utils => compareVersions', () => {
    it('should compare parts as numbers, not as decimal fractions', () => {
        // The former parseFloat("3.100") made 3.10.0 older than 3.9.0.
        expect(compareVersions('3.10.0', '3.9.0')).to.be.greaterThan(0);
        expect(compareVersions('3.9.0', '3.10.0')).to.be.lessThan(0);
    });

    it('should treat equal versions as equal', () => {
        expect(compareVersions('3.2.1', '3.2.1')).to.equal(0);
    });

    it('should count a missing part as 0', () => {
        expect(compareVersions('1.0', '1.0.0')).to.equal(0);
        expect(compareVersions('1', '1.0.1')).to.be.lessThan(0);
    });

    it('should ignore a pre-release suffix', () => {
        expect(compareVersions('3.3.0-alpha.0', '3.3.0')).to.equal(0);
    });

    it('should read an unparsable part as 0', () => {
        expect(compareVersions('x.y.z', '0.0.0')).to.equal(0);
        expect(compareVersions('', '0.0.1')).to.be.lessThan(0);
    });
});

describe('utils => commonChanged', () => {
    const wanted = { name: 'Battery', type: 'number', role: 'value.battery', unit: '%', min: undefined };

    it('should not report a change for keys the database drops because they are undefined', () => {
        expect(commonChanged({ name: 'Battery', type: 'number', role: 'value.battery', unit: '%' }, wanted)).to.equal(
            false,
        );
    });

    it('should drop undefined values in nested objects too', () => {
        expect(commonChanged({ states: { 0: 'Off' } }, { states: { 0: 'Off', 1: undefined } })).to.equal(false);
    });

    it('should ignore the parts js-controller preserves', () => {
        const stored = { ...wanted, custom: { 'history.0': { enabled: true } }, smartName: 'Akku' };
        expect(commonChanged(stored, wanted)).to.equal(false);
    });

    it('should report a changed value', () => {
        expect(commonChanged({ ...wanted, unit: 'V' }, wanted)).to.equal(true);
    });

    it('should report a key that is no longer wanted', () => {
        expect(
            commonChanged({ name: 'Battery', type: 'number', role: 'value.battery', unit: '%', max: 100 }, wanted),
        ).to.equal(true);
    });
});

/** A fake adapter that knows a set of objects and records the state writes. */
const fakeAdapter = (
    objects: Record<string, ioBroker.Object>,
    setStateChanged: (id: string, state: unknown) => Promise<unknown> = () => Promise.resolve({}),
): {
    adapter: ioBroker.Adapter;
    writes: [string, unknown][];
    extended: [string, unknown][];
    created: [string, unknown][];
    deleted: string[];
} => {
    const writes: [string, unknown][] = [];
    const extended: [string, unknown][] = [];
    const created: [string, unknown][] = [];
    const deleted: string[] = [];
    const adapter = {
        namespace: 'eusec.0',
        getObjectAsync: (id: string) => Promise.resolve(objects[id] ?? null),
        getAdapterObjectsAsync: () => Promise.resolve(objects),
        getStatesAsync: () => Promise.resolve({}),
        getChannelsOfAsync: () => Promise.resolve([]),
        getDevicesAsync: () => Promise.resolve([]),
        setObjectAsync: (id: string, obj: unknown) => {
            created.push([id, obj]);
            return Promise.resolve({ id });
        },
        setObjectNotExistsAsync: (id: string, obj: unknown) => {
            created.push([id, obj]);
            return Promise.resolve({ id });
        },
        delObjectAsync: (id: string) => {
            deleted.push(id);
            return Promise.resolve();
        },
        extendObjectAsync: (id: string, obj: unknown) => {
            extended.push([id, obj]);
            return Promise.resolve({ id });
        },
        setStateChangedAsync: async (id: string, state: unknown) => {
            writes.push([id, state]);
            return setStateChanged(id, state);
        },
    } as unknown as ioBroker.Adapter;
    return { adapter, writes, extended, created, deleted };
};

const stateObject = (name: string, type: ioBroker.CommonType, commonName = name): ioBroker.Object =>
    ({ type: 'state', common: { name: commonName, type }, native: { name } }) as unknown as ioBroker.Object;

describe('utils => setStateChangedAsync', () => {
    it('should swallow a failed write instead of rejecting', async () => {
        const { adapter } = fakeAdapter({}, () => Promise.reject(new Error('DB closed')));
        await setStateChangedAsync(adapter, 'eusec.0.x', 1);
    });

    it('should clear the state for null and undefined', async () => {
        const { adapter, writes } = fakeAdapter({});
        await setStateChangedAsync(adapter, 'a', undefined);
        await setStateChangedAsync(adapter, 'b', null);
        expect(writes).to.deep.equal([
            ['a', null],
            ['b', null],
        ]);
    });
});

describe('utils => setPropertyState', () => {
    const id = 'eusec.0.T1.cameras.T2.battery';

    it('should write a state that has no value yet', async () => {
        // The former lookup only saw states with a value, so this update was dropped.
        const { adapter, writes } = fakeAdapter({ [id]: stateObject('battery', 'number') });
        expect(await setPropertyState(adapter, id, 'battery', 80)).to.equal(true);
        expect(writes).to.deep.equal([[id, { val: 80, ack: true }]]);
    });

    it('should write an object value as JSON to a string state', async () => {
        const { adapter, writes } = fakeAdapter({ [id]: stateObject('battery', 'string') });
        await setPropertyState(adapter, id, 'battery', { a: 1 });
        expect(writes).to.deep.equal([[id, { val: '{"a":1}', ack: true }]]);
    });

    it('should report a property without state', async () => {
        const { adapter, writes } = fakeAdapter({});
        expect(await setPropertyState(adapter, id, 'battery', 80)).to.equal(false);
        expect(writes).to.deep.equal([]);
    });

    it('should not write a state that belongs to another property', async () => {
        const { adapter, writes } = fakeAdapter({ [id]: stateObject('batteryTemp', 'number') });
        expect(await setPropertyState(adapter, id, 'battery', 80)).to.equal(false);
        expect(writes).to.deep.equal([]);
    });

    it('should not write a state without native name', async () => {
        const { adapter } = fakeAdapter({
            [id]: { type: 'state', common: { type: 'string' }, native: {} } as unknown as ioBroker.Object,
        });
        expect(await setPropertyState(adapter, id, 'battery', 80)).to.equal(false);
    });
});

describe('utils => handleUpdate', () => {
    const privacy = 'eusec.0.T1.cameras.T2.set_privacy_angle';
    const objects = (name: string): Record<string, ioBroker.Object> => ({
        [privacy]: stateObject('', 'boolean', name),
        'eusec.0.T1.cameras.T2.set_default_angle': stateObject('', 'boolean', 'Set Default Angle'),
    });

    it('should correct the name of set_privacy_angle when updating from 3.2.1', async () => {
        const { adapter, extended } = fakeAdapter(objects('Set Default Angle'));
        await handleUpdate(adapter, silentLog, '3.2.1');
        expect(extended).to.deep.equal([[privacy, { common: { name: 'Set Privacy Angle' } }]]);
    });

    it('should leave a name the user changed', async () => {
        const { adapter, extended } = fakeAdapter(objects('Kamera wegdrehen'));
        await handleUpdate(adapter, silentLog, '3.2.0');
        expect(extended).to.deep.equal([]);
    });

    it('should not migrate when updating from a newer version', async () => {
        const { adapter, extended } = fakeAdapter(objects('Set Default Angle'));
        await handleUpdate(adapter, silentLog, '3.10.0');
        expect(extended).to.deep.equal([]);
    });

    it('should not migrate a fresh installation', async () => {
        const { adapter, extended } = fakeAdapter(objects('Set Default Angle'));
        await handleUpdate(adapter, silentLog, '');
        expect(extended).to.deep.equal([]);
    });
});

describe('utils => handleUpdate titl_down', () => {
    const old = 'eusec.0.T1.cameras.T2.titl_down';
    const renamed = 'eusec.0.T1.cameras.T2.tilt_down';
    const button = {
        _id: old,
        type: 'state',
        common: {
            name: 'Nach unten',
            type: 'boolean',
            role: 'button.start',
            custom: { 'history.0': { enabled: true } },
        },
        native: {},
    } as unknown as ioBroker.Object;

    it('should move the object to tilt_down with name and custom settings', async () => {
        const { adapter, created, deleted } = fakeAdapter({ [old]: button });
        await handleUpdate(adapter, silentLog, '3.2.1');
        expect(created).to.deep.equal([[renamed, { ...button, _id: renamed }]]);
        expect(deleted).to.deep.equal([old]);
    });

    it('should only delete the old object when tilt_down exists already', async () => {
        const existing = { ...button, _id: renamed } as ioBroker.Object;
        const { adapter, created, deleted } = fakeAdapter({ [old]: button, [renamed]: existing });
        await handleUpdate(adapter, silentLog, '3.2.1');
        expect(created).to.deep.equal([]);
        expect(deleted).to.deep.equal([old]);
    });

    it('should not touch an id that only contains titl_down', async () => {
        const { adapter, created, deleted } = fakeAdapter({ 'eusec.0.T1.cameras.T2.titl_down_x': button });
        await handleUpdate(adapter, silentLog, '3.2.1');
        expect(created).to.deep.equal([]);
        expect(deleted).to.deep.equal([]);
    });

    it('should not migrate when updating from a newer version', async () => {
        const { adapter, deleted } = fakeAdapter({ [old]: button });
        await handleUpdate(adapter, silentLog, '3.3.0');
        expect(deleted).to.deep.equal([]);
    });
});

describe('utils => deleteEmptyUnknownChannels', () => {
    const channel = (name: string): ioBroker.Object =>
        ({ type: 'channel', common: { name }, native: {} }) as unknown as ioBroker.Object;

    it('should keep an unknown channel whose state has no value', async () => {
        // The former check looked for states with a value and deleted such a channel.
        const { adapter, deleted } = fakeAdapter({
            'eusec.0.T1.unknown': channel('unknown'),
            'eusec.0.T1.unknown.T2': stateObject('name', 'string'),
        });
        await deleteEmptyUnknownChannels(adapter);
        expect(deleted).to.deep.equal([]);
    });

    it('should delete an empty unknown channel', async () => {
        const { adapter, deleted } = fakeAdapter({
            'eusec.0.T1.unknown': channel('unknown'),
            'eusec.0.T1.unknownx.T2': stateObject('name', 'string'),
        });
        await deleteEmptyUnknownChannels(adapter);
        expect(deleted).to.deep.equal(['eusec.0.T1.unknown']);
    });

    it('should delete an empty unknown folder', async () => {
        // Device containers are folders since the object structure follows the repository rules.
        const { adapter, deleted } = fakeAdapter({
            'eusec.0.T1.unknown': { type: 'folder', common: { name: 'unknown' }, native: {} } as ioBroker.Object,
        });
        await deleteEmptyUnknownChannels(adapter);
        expect(deleted).to.deep.equal(['eusec.0.T1.unknown']);
    });

    it('should keep an empty unknown device', async () => {
        const { adapter, deleted } = fakeAdapter({
            'eusec.0.T1.unknown': { type: 'device', common: { name: 'unknown' }, native: {} } as ioBroker.Object,
        });
        await deleteEmptyUnknownChannels(adapter);
        expect(deleted).to.deep.equal([]);
    });

    it('should keep an empty channel with another name', async () => {
        const { adapter, deleted } = fakeAdapter({ 'eusec.0.T1.cameras': channel('cameras') });
        await deleteEmptyUnknownChannels(adapter);
        expect(deleted).to.deep.equal([]);
    });

    it('should do nothing without objects', async () => {
        const { adapter, deleted } = fakeAdapter({});
        await deleteEmptyUnknownChannels(adapter);
        expect(deleted).to.deep.equal([]);
    });
});

describe('utils => checkWriteConfirmation', () => {
    const id = 'eusec.0.T1.cameras.T2.notification_motion';
    const written = {
        val: true,
        ack: false,
        ts: 1000,
        lc: 1000,
        from: 'system.adapter.admin.0',
        q: 0,
    } as ioBroker.State;
    const stateAdapter = (
        current: ioBroker.State | null,
    ): { adapter: Pick<ioBroker.Adapter, 'getStateAsync' | 'setStateAsync'>; writes: [string, unknown][] } => {
        const writes: [string, unknown][] = [];
        const adapter = {
            getStateAsync: () => Promise.resolve(current),
            setStateAsync: (stateId: string, state: unknown) => {
                writes.push([stateId, state]);
                return Promise.resolve(stateId);
            },
        } as unknown as Pick<ioBroker.Adapter, 'getStateAsync' | 'setStateAsync'>;
        return { adapter, writes };
    };

    it('should report a write the device confirmed', async () => {
        const { adapter, writes } = stateAdapter({ ...written, ack: true, ts: 2000 });
        expect(await checkWriteConfirmation(adapter, id, written, true)).to.equal('confirmed');
        expect(writes).to.deep.equal([]);
    });

    it('should count a value the cloud corrected as confirmed', async () => {
        // The cloud poll wrote the real value back with ack, so the state shows the truth again.
        const { adapter } = stateAdapter({ ...written, val: false, ack: true, ts: 2000 });
        expect(await checkWriteConfirmation(adapter, id, written, false)).to.equal('confirmed');
    });

    it('should treat a deleted state as settled', async () => {
        const { adapter, writes } = stateAdapter(null);
        expect(await checkWriteConfirmation(adapter, id, written, true)).to.equal('confirmed');
        expect(writes).to.deep.equal([]);
    });

    it('should leave a newer write to its own check', async () => {
        const { adapter, writes } = stateAdapter({ ...written, val: false, ts: 1500 });
        expect(await checkWriteConfirmation(adapter, id, written, true)).to.equal('superseded');
        expect(writes).to.deep.equal([]);
    });

    it('should report a write that was never confirmed', async () => {
        // forum 85382 #87: notification_motion stayed unacknowledged from admin.0, nothing in the log.
        const { adapter, writes } = stateAdapter({ ...written });
        expect(await checkWriteConfirmation(adapter, id, written, false)).to.equal('unconfirmed');
        expect(writes).to.deep.equal([]);
    });

    it('should report a write whose property value is unknown', async () => {
        const { adapter } = stateAdapter({ ...written });
        expect(await checkWriteConfirmation(adapter, id, written, undefined)).to.equal('unconfirmed');
    });

    it('should acknowledge a write the property already had', async () => {
        // The library reports no property change when the value stays the same, so nothing acks it.
        const { adapter, writes } = stateAdapter({ ...written });
        expect(await checkWriteConfirmation(adapter, id, written, true)).to.equal('unchanged');
        expect(writes).to.deep.equal([[id, { val: true, ack: true }]]);
    });

    it('should acknowledge a falsy value the property already had', async () => {
        const off = { ...written, val: false };
        const { adapter, writes } = stateAdapter({ ...off });
        expect(await checkWriteConfirmation(adapter, id, off, false)).to.equal('unchanged');
        expect(writes).to.deep.equal([[id, { val: false, ack: true }]]);
    });

    it('should not take 0 for false', async () => {
        const off = { ...written, val: false };
        const { adapter } = stateAdapter({ ...off });
        expect(await checkWriteConfirmation(adapter, id, off, 0)).to.equal('unconfirmed');
    });
});

describe('utils => propertyRole', () => {
    it('should give a writable number the role level', () => {
        // role "value" is read-only in the repository rules (E1011).
        expect(propertyRole('speakerVolume', 'number', true)).to.equal('level');
    });

    it('should give a read-only number the role value', () => {
        expect(propertyRole('wifiRssi', 'number', false)).to.equal('value');
    });

    it('should prefer the mapped role over the default', () => {
        expect(propertyRole(PropertyName.DeviceBattery, 'number', false)).to.equal('value.battery');
        expect(propertyRole(PropertyName.DeviceMotionDetected, 'boolean', false)).to.equal('sensor.motion');
        expect(propertyRole(PropertyName.Name, 'string', true)).to.equal('info.name');
    });

    it('should give strings text and booleans switch.enable or state', () => {
        expect(propertyRole('nightvision', 'string', true)).to.equal('text');
        expect(propertyRole('enabled', 'boolean', true)).to.equal('switch.enable');
        expect(propertyRole('enabled', 'boolean', false)).to.equal('state');
    });

    it('should give any other type the role state', () => {
        expect(propertyRole('pictureUrl', 'object', true)).to.equal('state');
        expect(propertyRole('', '', false)).to.equal('state');
    });
});

describe('utils => ensureObject', () => {
    const folder = { type: 'folder', common: { name: 'Front door' }, native: {} } as ioBroker.SettableObject;
    const connected = {
        type: 'state',
        common: { name: 'Connection', type: 'boolean', role: 'indicator.connected', read: true, write: false },
        native: {},
    } as ioBroker.SettableObject;

    it('should create a missing object', async () => {
        const { adapter, created, extended } = fakeAdapter({});
        await ensureObject(adapter, 'T1', folder);
        expect(created).to.deep.equal([['T1', folder]]);
        expect(extended).to.deep.equal([]);
    });

    it('should turn a device of an older version into a folder and keep its name', async () => {
        const { adapter, created, extended } = fakeAdapter({
            T1: { type: 'device', common: { name: 'Renamed by the user' }, native: {} } as ioBroker.Object,
        });
        await ensureObject(adapter, 'T1', folder);
        expect(extended).to.deep.equal([['T1', { type: 'folder' }]]);
        expect(created).to.deep.equal([]);
    });

    it('should correct the role of a state and nothing else', async () => {
        const { adapter, extended } = fakeAdapter({
            'T1.station.connection': {
                type: 'state',
                common: { name: 'Connection', type: 'boolean', role: 'indicator.connection', read: true, write: false },
                native: {},
            } as ioBroker.Object,
        });
        await ensureObject(adapter, 'T1.station.connection', connected);
        expect(extended).to.deep.equal([
            ['T1.station.connection', { type: 'state', common: { role: 'indicator.connected' } }],
        ]);
    });

    it('should leave an object alone that already has the type and role', async () => {
        const { adapter, created, extended } = fakeAdapter({
            T1: { type: 'folder', common: { name: 'Renamed by the user' }, native: {} } as ioBroker.Object,
            'T1.station.connection': { ...connected, common: { ...connected.common, name: 'x' } } as ioBroker.Object,
        });
        await ensureObject(adapter, 'T1', folder);
        await ensureObject(adapter, 'T1.station.connection', connected);
        expect(created).to.deep.equal([]);
        expect(extended).to.deep.equal([]);
    });

    it('should repair a stored object without common', async () => {
        const { adapter, extended } = fakeAdapter({
            'T1.station.connection': { type: 'state', native: {} } as unknown as ioBroker.Object,
        });
        await ensureObject(adapter, 'T1.station.connection', connected);
        expect(extended).to.deep.equal([
            ['T1.station.connection', { type: 'state', common: { role: 'indicator.connected' } }],
        ]);
    });
});

describe('utils => findObsoleteStations', () => {
    const node = (type: string): ioBroker.Object =>
        ({ type, common: { name: 'x' }, native: {} }) as unknown as ioBroker.Object;

    it('should find station folders and devices of stations the account no longer has', () => {
        const objects = {
            'eusec.0.T8010P1': node('folder'),
            'eusec.0.T8010P2': node('device'),
            'eusec.0.T8010P3': node('folder'),
        };
        expect(findObsoleteStations(objects, 'eusec.0', ['T8010P3'])).to.deep.equal([
            'eusec.0.T8010P1',
            'eusec.0.T8010P2',
        ]);
    });

    it('should ignore nested objects, other types and the instance objects', () => {
        const objects = {
            'eusec.0.T8010P1.station': node('device'),
            'eusec.0.T8010P1.cameras': node('folder'),
            'eusec.0.T8010P4': node('channel'),
            'eusec.0.info': node('channel'),
            'eusec.0.verify_code': node('state'),
            'eusec.1.T8010P5': node('folder'),
        };
        expect(findObsoleteStations(objects, 'eusec.0', [])).to.deep.equal([]);
    });

    it('should find nothing without objects', () => {
        expect(findObsoleteStations({}, 'eusec.0', ['T8010P1'])).to.deep.equal([]);
    });
});

const withCustom = (obj: ioBroker.Object, custom: unknown): ioBroker.Object =>
    ({ ...obj, common: { ...obj.common, custom } }) as unknown as ioBroker.Object;

/**
 * An adapter whose objects change like in js-controller: a delete removes the object, with
 * everything below it when recursive, and a non-recursive delete of a missing object fails with
 * "Not exists". Every read waits a tick and returns a copy, like the database does.
 *
 * @param initial The objects with their full ids
 * @param fail An error to throw instead of deleting the id given
 */
const liveAdapter = (
    initial: Record<string, ioBroker.Object>,
    fail: (id: string) => Error | undefined = () => undefined,
): { adapter: ioBroker.Adapter; objects: Record<string, ioBroker.Object>; deleted: string[] } => {
    const objects = { ...initial };
    const deleted: string[] = [];
    const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const adapter = {
        namespace: 'eusec.0',
        getAdapterObjectsAsync: async () => {
            await tick();
            return { ...objects };
        },
        delObjectAsync: async (id: string, options?: { recursive?: boolean }) => {
            await tick();
            const full = id.startsWith('eusec.0.') ? id : `eusec.0.${id}`;
            const error = fail(id);
            if (error) {
                throw error;
            }
            if (!options?.recursive && !objects[full]) {
                throw new Error('Not exists');
            }
            deleted.push(id);
            for (const other of Object.keys(objects)) {
                if (other === full || (options?.recursive && other.startsWith(`${full}.`))) {
                    delete objects[other];
                }
            }
        },
    } as unknown as ioBroker.Adapter;
    return { adapter, objects, deleted };
};

describe('utils => deleteDeviceObjects', () => {
    const node = (type: string): ioBroker.Object =>
        ({ type, common: { name: 'x' }, native: {} }) as unknown as ioBroker.Object;

    it('should delete only the removed camera and keep the other cameras of its station', async () => {
        // The former code deleted the whole device list T1.cameras, with every camera in it.
        const { adapter, deleted } = liveAdapter({
            'eusec.0.T1.cameras': node('folder'),
            'eusec.0.T1.cameras.T2': node('device'),
            'eusec.0.T1.cameras.T2.name': stateObject('name', 'string'),
            'eusec.0.T1.cameras.T3': node('device'),
            'eusec.0.T1.cameras.T3.name': stateObject('name', 'string'),
        });
        await deleteDeviceObjects(adapter, 'T1.cameras.T2');
        expect(deleted).to.deep.equal(['T1.cameras.T2']);
    });

    it('should delete the device list once its last device is gone', async () => {
        const { adapter, deleted } = liveAdapter({
            'eusec.0.T1.cameras': node('folder'),
            'eusec.0.T1.cameras.T2': node('device'),
            'eusec.0.T1.cameras.T2.name': stateObject('name', 'string'),
            'eusec.0.T1.station': node('device'),
        });
        await deleteDeviceObjects(adapter, 'T1.cameras.T2');
        expect(deleted).to.deep.equal(['T1.cameras.T2', 'T1.cameras']);
    });

    it('should not take a device whose serial starts the same for a sibling', async () => {
        const { adapter, deleted } = liveAdapter({
            'eusec.0.T1.cameras': node('folder'),
            'eusec.0.T1.cameras.T2': node('device'),
            'eusec.0.T1.cameras.T2X': node('device'),
        });
        await deleteDeviceObjects(adapter, 'T1.cameras.T2X');
        expect(deleted).to.deep.equal(['T1.cameras.T2X']);
    });

    it('should delete nothing beyond an id without a device list', async () => {
        const { adapter, deleted } = liveAdapter({});
        await deleteDeviceObjects(adapter, 'T1');
        await deleteDeviceObjects(adapter, '');
        expect(deleted).to.deep.equal(['T1']);
    });

    it('should keep the device list when an object of the device stays for its custom settings', async () => {
        const { adapter, deleted } = liveAdapter({
            'eusec.0.T1.cameras': node('folder'),
            'eusec.0.T1.cameras.T2': node('device'),
            'eusec.0.T1.cameras.T2.battery': withCustom(stateObject('battery', 'number'), { 'history.0': {} }),
            'eusec.0.T1.cameras.T2.name': stateObject('name', 'string'),
        });
        expect(await deleteDeviceObjects(adapter, 'T1.cameras.T2')).to.deep.equal(['eusec.0.T1.cameras.T2.battery']);
        expect(deleted).to.deep.equal(['eusec.0.T1.cameras.T2.name']);
    });

    it('should delete the empty list of devices that were stored under "unknown" before the start', async () => {
        // The cleanup at the start deleted such devices one by one and left their list behind.
        const { adapter, objects } = liveAdapter({
            'eusec.0.T1.unknown': node('folder'),
            'eusec.0.T1.unknown.T5': node('device'),
            'eusec.0.T1.unknown.T5.name': stateObject('name', 'string'),
            'eusec.0.T1.unknown.T6': node('device'),
            'eusec.0.T1.cameras': node('folder'),
            'eusec.0.T1.cameras.T5': node('device'),
        });
        for (const id of ['eusec.0.T1.unknown.T5', 'eusec.0.T1.unknown.T6']) {
            await deleteDeviceObjects(adapter, id.slice('eusec.0.'.length));
        }
        expect(Object.keys(objects)).to.deep.equal(['eusec.0.T1.cameras', 'eusec.0.T1.cameras.T5']);
    });

    it('should delete the device list when two of its devices are removed at the same time', async () => {
        // The library removes the devices of one refresh in a row; each removal read the objects
        // before the other one deleted anything, found the other device, and the list stayed.
        const { adapter, objects, deleted } = liveAdapter({
            'eusec.0.T1.cameras': node('folder'),
            'eusec.0.T1.cameras.T2': node('device'),
            'eusec.0.T1.cameras.T2.name': stateObject('name', 'string'),
            'eusec.0.T1.cameras.T3': node('device'),
            'eusec.0.T1.cameras.T3.name': stateObject('name', 'string'),
            'eusec.0.T1.station': node('device'),
        });
        await Promise.all([
            deleteDeviceObjects(adapter, 'T1.cameras.T2'),
            deleteDeviceObjects(adapter, 'T1.cameras.T3'),
        ]);
        expect(deleted).to.deep.equal(['T1.cameras.T2', 'T1.cameras.T3', 'T1.cameras']);
        expect(Object.keys(objects)).to.deep.equal(['eusec.0.T1.station']);
    });

    it('should not fail when the station of a standalone camera is removed at the same time', async () => {
        const { adapter, objects } = liveAdapter({
            'eusec.0.T2': node('folder'),
            'eusec.0.T2.cameras': node('folder'),
            'eusec.0.T2.cameras.T2': node('device'),
            'eusec.0.T2.cameras.T2.name': stateObject('name', 'string'),
        });
        await Promise.all([deleteObjectTree(adapter, 'T2'), deleteDeviceObjects(adapter, 'T2.cameras.T2')]);
        expect(objects).to.deep.equal({});
    });

    it('should take a device list that is gone at its delete as deleted', async () => {
        const { adapter } = liveAdapter(
            { 'eusec.0.T1.cameras': node('folder'), 'eusec.0.T1.cameras.T2': node('device') },
            id => (id === 'T1.cameras' ? new Error('Not exists') : undefined),
        );
        expect(await deleteDeviceObjects(adapter, 'T1.cameras.T2')).to.deep.equal([]);
    });

    it('should still report any other error, and remove the next device after it', async () => {
        const { adapter, deleted } = liveAdapter(
            {
                'eusec.0.T1.cameras': node('folder'),
                'eusec.0.T1.cameras.T2': node('device'),
                'eusec.0.T1.cameras.T3': node('device'),
                'eusec.0.T1.cameras.T4': node('device'),
            },
            id => (id === 'T1.cameras.T3' ? new Error('permissionError') : undefined),
        );
        const results = await Promise.allSettled([
            deleteDeviceObjects(adapter, 'T1.cameras.T3'),
            deleteDeviceObjects(adapter, 'T1.cameras.T4'),
        ]);
        expect(results.map(result => result.status)).to.deep.equal(['rejected', 'fulfilled']);
        expect(deleted).to.deep.equal(['T1.cameras.T4']);
    });
});

describe('utils => hasCustomSettings', () => {
    const state = stateObject('battery', 'number');

    it('should see an entry of another adapter', () => {
        expect(hasCustomSettings(withCustom(state, { 'history.0': { enabled: true } }))).to.equal(true);
    });

    it('should not count missing, empty or cleared custom settings', () => {
        // js-controller sets an entry to null when the user switches the adapter off for the object
        expect(hasCustomSettings(state)).to.equal(false);
        expect(hasCustomSettings(withCustom(state, {}))).to.equal(false);
        expect(hasCustomSettings(withCustom(state, { 'history.0': null }))).to.equal(false);
        expect(hasCustomSettings(withCustom(state, null))).to.equal(false);
        expect(hasCustomSettings(null)).to.equal(false);
        expect(hasCustomSettings({ type: 'state' } as unknown as ioBroker.Object)).to.equal(false);
    });
});

describe('utils => deleteObjectTree', () => {
    const node = (type: string): ioBroker.Object =>
        ({ type, common: { name: 'x' }, native: {} }) as unknown as ioBroker.Object;

    it('should delete the whole tree at once when nothing has custom settings', async () => {
        const { adapter, deleted } = fakeAdapter({
            'eusec.0.T1': node('folder'),
            'eusec.0.T1.station': node('device'),
            'eusec.0.T1.station.name': stateObject('name', 'string'),
        });
        expect(await deleteObjectTree(adapter, 'T1')).to.deep.equal([]);
        expect(deleted).to.deep.equal(['T1']);
    });

    it('should keep objects with custom settings and the containers above them', async () => {
        const { adapter, deleted } = fakeAdapter({
            'eusec.0.T1': node('folder'),
            'eusec.0.T1.station': node('device'),
            'eusec.0.T1.station.battery': withCustom(stateObject('battery', 'number'), {
                'influxdb.0': { enabled: true },
            }),
            'eusec.0.T1.station.name': stateObject('name', 'string'),
            'eusec.0.T1.cameras': node('folder'),
            'eusec.0.T1.cameras.T2': node('device'),
            'eusec.0.T1X': node('folder'),
            'eusec.0.T1X.station.battery': withCustom(stateObject('battery', 'number'), { 'history.0': {} }),
        });
        expect(await deleteObjectTree(adapter, 'eusec.0.T1')).to.deep.equal(['eusec.0.T1.station.battery']);
        expect(deleted).to.deep.equal(['eusec.0.T1.station.name', 'eusec.0.T1.cameras', 'eusec.0.T1.cameras.T2']);
    });

    it('should keep a single state with custom settings', async () => {
        const id = 'eusec.0.T1.station.old_property';
        const objects = { [id]: withCustom(stateObject('old_property', 'number'), { 'sql.0': { enabled: true } }) };
        const { adapter, deleted } = fakeAdapter(objects);
        expect(await deleteObjectTree(adapter, id, objects)).to.deep.equal([id]);
        expect(deleted).to.deep.equal([]);
    });

    it('should delete a state whose custom settings were cleared', async () => {
        const id = 'eusec.0.T1.station.old_property';
        const { adapter, deleted } = fakeAdapter({
            [id]: withCustom(stateObject('old_property', 'number'), { 'history.0': null }),
        });
        expect(await deleteObjectTree(adapter, id)).to.deep.equal([]);
        expect(deleted).to.deep.equal([id]);
    });
});

describe('utils => pollingIntervalMinutes', () => {
    const run = (value: unknown): { result: number; warnings: string[] } => {
        const warnings: string[] = [];
        const result = pollingIntervalMinutes(value, (message: string) => warnings.push(message));
        return { result, warnings };
    };

    it('should keep valid values without a warning, including both limits', () => {
        for (const value of [1, 10, 1440]) {
            expect(run(value)).to.deep.equal({ result: value, warnings: [] });
        }
    });

    it('should clamp values outside 1 to 1440 and warn', () => {
        // above 35791 minutes the timer overflows and fires every millisecond
        for (const [value, expected] of [
            [0.4, 1],
            [Number.MIN_VALUE, 1],
            [1441, 1440],
            [35792, 1440],
            [Number.MAX_SAFE_INTEGER, 1440],
        ]) {
            const { result, warnings } = run(value);
            expect(result, String(value)).to.equal(expected);
            expect(warnings, String(value)).to.have.length(1);
        }
    });

    it('should round fractions to whole minutes and warn', () => {
        expect(run(2.6).result).to.equal(3);
        expect(run(2.6).warnings).to.have.length(1);
    });

    it('should use the default of 10 minutes for 0 and negative values, not 1 minute', () => {
        // 0 or less switched polling off in 3.6.6; the clamp made it 1 minute, ten times the default
        for (const value of [0, -0, -0.4, -1, -5, -Number.MAX_SAFE_INTEGER]) {
            const { result, warnings } = run(value);
            expect(result, String(value)).to.equal(10);
            expect(warnings, String(value)).to.have.length(1);
        }
    });

    it('should use the default of 10 minutes for values that are not a finite number', () => {
        [NaN, Infinity, -Infinity, '15', '', null, undefined, {}, [5], true].forEach((value, index) => {
            const { result, warnings } = run(value);
            expect(result, `case ${index}`).to.equal(10);
            expect(warnings, `case ${index}`).to.have.length(1);
        });
    });
});
