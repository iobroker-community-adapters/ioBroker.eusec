import path from 'node:path';
import util from 'node:util';

import type { ioBrokerLogger } from './log';
import { RoleMapping } from './types';

/**
 * Writes a status value if it changed. A failed write is ignored, as it always was meant to be:
 * the value is written again with the next change.
 *
 * @param adapter The adapter instance
 * @param id The state id
 * @param value The value, null or undefined clear the state
 */
export const setStateChangedAsync = async function (adapter: ioBroker.Adapter, id: string, value: any): Promise<void> {
    await adapter
        .setStateChangedAsync(id, value === undefined || value === null ? null : { val: value, ack: true })
        .catch(() => {});
};

/**
 * Converts a property value to what its state stores: objects become JSON for string and object
 * states, everything else is passed through.
 *
 * @param type common.type of the state
 * @param value The property value
 * @returns The state value
 */
export const toStateValue = (type: string | undefined, value: unknown): unknown =>
    (type === 'string' || type === 'object') && typeof value === 'object' ? JSON.stringify(value) : value;

/**
 * Writes a changed property of a device or station to its state. The state is addressed by id, so
 * a state that exists without a value yet - one whose property had no value when it was created -
 * receives the update too.
 *
 * @param adapter The adapter instance
 * @param id The id of the property state
 * @param name The property name, it has to match native.name of the state
 * @param value The new property value
 * @returns true if the state was written, false if the adapter has no state for that property
 */
export const setPropertyState = async function (
    adapter: ioBroker.Adapter,
    id: string,
    name: string,
    value: unknown,
): Promise<boolean> {
    const obj = await adapter.getObjectAsync(id);
    if (obj?.native?.name !== name) {
        return false;
    }
    await setStateChangedAsync(adapter, id, toStateValue(obj.common.type, value));
    return true;
};

/** How long a written device or station setting may stay unacknowledged before eusec warns. */
export const WRITE_CONFIRM_TIMEOUT_MS = 60_000;

/**
 * Checks a written setting once {@link WRITE_CONFIRM_TIMEOUT_MS} has passed. The library confirms a
 * setting by updating the property, which eusec stores with ack. A rejected or timed out command is
 * logged, but the library drops a command without any result when the P2P session resets while the
 * command is in flight, and it reports no change when the property already had the written value.
 * In both cases nothing would ever acknowledge the state.
 *
 * @param adapter The adapter instance
 * @param id The id of the written state
 * @param written The state as written, its ts identifies the write
 * @param propertyValue The current property value of the device or station, as state value
 * @returns confirmed: acknowledged or deleted meanwhile; superseded: written again since, that
 *     write has its own check; unchanged: the property already had the value, now acknowledged;
 *     unconfirmed: the command got lost or the device ignored it
 */
export const checkWriteConfirmation = async (
    adapter: Pick<ioBroker.Adapter, 'getStateAsync' | 'setStateAsync'>,
    id: string,
    written: ioBroker.State,
    propertyValue: unknown,
): Promise<'confirmed' | 'superseded' | 'unchanged' | 'unconfirmed'> => {
    const current = await adapter.getStateAsync(id);
    if (!current || current.ack) {
        return 'confirmed';
    }
    if (current.ts !== written.ts) {
        return 'superseded';
    }
    if (propertyValue === current.val) {
        await adapter.setStateAsync(id, { val: current.val, ack: true });
        return 'unchanged';
    }
    return 'unconfirmed';
};

/** Parts of common that js-controller keeps on setObject() and that other adapters or the user own. */
const PRESERVED_COMMON = ['custom', 'smartName', 'material', 'habpanel', 'mobile'];

/**
 * Tells whether the stored common of an object differs from the one the adapter would write. The
 * stored one comes from the database, which drops every key whose value is undefined, so the
 * wanted one is compared as it would be stored.
 *
 * @param stored common as read from the objects database
 * @param wanted common as built by the adapter
 * @returns true if the object has to be written
 */
export const commonChanged = (stored: object, wanted: object): boolean => {
    const comparable = (common: object): Record<string, unknown> =>
        Object.fromEntries(
            Object.entries(JSON.parse(JSON.stringify(common)) as Record<string, unknown>).filter(
                ([key]) => !PRESERVED_COMMON.includes(key),
            ),
        );
    return !util.isDeepStrictEqual(comparable(stored), comparable(wanted));
};

export const getImageAsHTML = function (data: Buffer, mime = 'image/jpg'): string {
    if (data && data.length > 0) {
        return `<img src="data:${mime};base64,${data.toString('base64')}" style="width: auto ;height: 100%;" />`;
    }
    return '';
};

export const removeFiles = async function (
    adapter: ioBroker.Adapter,
    stationSerial: string,
    folderName: string,
    device_sn: string,
): Promise<void> {
    try {
        const dir_path = path.join(stationSerial, folderName);
        if (await adapter.fileExistsAsync(adapter.namespace, dir_path)) {
            const files = (await adapter.readDirAsync(adapter.namespace, dir_path)).filter(fn =>
                fn.file.startsWith(device_sn),
            );
            try {
                for (const filename of files) {
                    await adapter.delFileAsync(adapter.namespace, path.join(dir_path, filename.file));
                }
            } catch {
                // ignore
            }
        }
    } catch (error) {
        throw new Error(`Failed to remove files: ${error as Error}`);
    }
};

/**
 * Compares two adapter versions part by part. A pre-release suffix ("-alpha.0") is ignored and a
 * missing part counts as 0.
 *
 * @param a A version like "3.10.0"
 * @param b A version like "3.9.0"
 * @returns A negative number if a is older, 0 if both are equal, a positive number if a is newer
 */
export const compareVersions = (a: string, b: string): number => {
    const parts = (version: string): number[] =>
        version
            .split('-')[0]
            .split('.')
            .map(part => Number.parseInt(part, 10) || 0);
    const pa = parts(a);
    const pb = parts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
};

const POLLING_INTERVAL_DEFAULT = 10;
const POLLING_INTERVAL_MIN = 1;
// one day; far below 35791 minutes, where the timer of eufy-security-client overflows and fires every millisecond
const POLLING_INTERVAL_MAX = 1440;

/**
 * The cloud polling interval from the configuration, as whole minutes from 1 to 1440. The admin
 * page enforces this range, but the value can also be edited in the instance object. 0 or less
 * switched polling off in adapter 3.6.6 and older; it gets the default, like any other value
 * that is no usable interval, and a warning.
 *
 * @param value The configured value
 * @param warn Receives a message when the value had to be changed
 * @returns The interval to use
 */
export const pollingIntervalMinutes = (value: unknown, warn: (message: string) => void): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        warn(
            `Polling interval ${JSON.stringify(value) ?? String(value)} is not a number of minutes above 0, using the default of ${POLLING_INTERVAL_DEFAULT} minutes.`,
        );
        return POLLING_INTERVAL_DEFAULT;
    }
    const minutes = Math.min(POLLING_INTERVAL_MAX, Math.max(POLLING_INTERVAL_MIN, Math.round(value)));
    if (minutes !== value) {
        warn(
            `Polling interval ${value} is outside ${POLLING_INTERVAL_MIN} to ${POLLING_INTERVAL_MAX} whole minutes, using ${minutes} minutes.`,
        );
    }
    return minutes;
};

export const deleteStates = async function (adapter: ioBroker.Adapter, property: string): Promise<void> {
    const states = await adapter.getStatesAsync(`*.${property}`);
    if (states) {
        const ids = Object.keys(states);
        for (const id of ids) {
            await adapter.delObjectAsync(id).catch(() => {});
        }
    }
};

/**
 * Runs the migrations between two adapter versions.
 *
 * @param adapter The adapter instance
 * @param log The logger
 * @param oldVersion The version that ran before, "" on a fresh installation
 */
export const handleUpdate = async function (
    adapter: ioBroker.Adapter,
    log: ioBrokerLogger,
    oldVersion: string,
): Promise<void> {
    if (oldVersion === '') {
        return;
    }
    if (compareVersions(oldVersion, '0.6.1') <= 0) {
        try {
            const all = await adapter.getStatesAsync('T*');
            if (all) {
                const ids = Object.keys(all);
                for (const id of ids) {
                    await adapter.delObjectAsync(id, { recursive: false }).catch(() => {});
                }
            }
            const channels = await adapter.getChannelsOfAsync();
            if (channels) {
                for (const channel of channels) {
                    if (channel.common.name !== 'info') {
                        await adapter.delObjectAsync(channel._id, { recursive: false }).catch(() => {});
                    }
                }
            }
            const devices = await adapter.getDevicesAsync();
            if (devices) {
                for (const device of devices) {
                    await adapter.delObjectAsync(device._id, { recursive: false }).catch(() => {});
                }
            }
        } catch (error) {
            log.error('Version 0.6.1: Error:', error);
        }
    }
    if (compareVersions(oldVersion, '0.7.4') <= 0) {
        try {
            await adapter.setObjectAsync('verify_code', {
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
        } catch (error) {
            log.error('Version 0.7.4: Error:', error);
        }
    }
    if (compareVersions(oldVersion, '1.0.0') <= 0) {
        for (const state of ['last_event_pic_url', 'last_event_pic_html', 'last_event_video_url']) {
            try {
                await deleteStates(adapter, state);
            } catch (error) {
                log.error(`Version 1.0.0 - ${state}: Error:`, error);
            }
        }
    }
    if (compareVersions(oldVersion, '3.2.1') <= 0) {
        // set_privacy_angle was created with the name of set_default_angle. A name the user changed
        // is left alone.
        try {
            const objects = await adapter.getAdapterObjectsAsync();
            for (const [id, obj] of Object.entries(objects)) {
                if (id.endsWith('.set_privacy_angle') && obj.common?.name === 'Set Default Angle') {
                    await adapter.extendObjectAsync(id, { common: { name: 'Set Privacy Angle' } });
                }
            }
        } catch (error) {
            log.error('Version 3.2.1 - set_privacy_angle: Error:', error);
        }
        // The tilt down button was created as "titl_down". The object moves to "tilt_down" with its
        // name and custom settings; scripts that use the old id have to be adapted.
        try {
            const objects = await adapter.getAdapterObjectsAsync();
            for (const [id, obj] of Object.entries(objects)) {
                if (!id.endsWith('.titl_down')) {
                    continue;
                }
                const newId = `${id.slice(0, -'titl_down'.length)}tilt_down`;
                if (objects[newId] === undefined) {
                    await adapter.setObjectAsync(newId, { ...obj, _id: newId });
                }
                await adapter.delObjectAsync(id);
            }
        } catch (error) {
            log.error('Version 3.2.1 - titl_down: Error:', error);
        }
    }
};

/**
 * Deletes the containers named "unknown" that hold no objects any more. The containers are found
 * among all objects of the instance, so a state without a value still counts as content. Older
 * versions created them as channels, newer ones as folders.
 *
 * @param adapter The adapter instance
 */
export const deleteEmptyUnknownChannels = async function (adapter: ioBroker.Adapter): Promise<void> {
    const objects = await adapter.getAdapterObjectsAsync();
    const ids = Object.keys(objects);
    for (const [id, obj] of Object.entries(objects)) {
        if (
            (obj.type === 'channel' || obj.type === 'folder') &&
            obj.common?.name === 'unknown' &&
            !ids.some(other => other.startsWith(`${id}.`))
        ) {
            await adapter.delObjectAsync(id);
        }
    }
};

/**
 * Whether another adapter (history, SQL, InfluxDB and the like) has settings on the object.
 *
 * @param obj The object
 */
export const hasCustomSettings = (obj: ioBroker.Object | null | undefined): boolean =>
    Object.values(obj?.common?.custom ?? {}).some(Boolean);

/**
 * Ignores the error js-controller reports for deleting an object that is gone already: the station
 * and the device of a standalone camera are removed at the same time, each with its own handler.
 *
 * @param error The error of the delete
 */
const ignoreNotFound = (error: unknown): void => {
    if (!(error instanceof Error ? error.message : String(error)).includes('Not exists')) {
        throw error;
    }
};

/**
 * Deletes an object and everything below it, except the objects with custom settings: deleting
 * them would drop the history, SQL or InfluxDB settings the user made. Those objects stay, with
 * the containers above them, for the user to delete in the object view. An object that is gone
 * already counts as deleted.
 *
 * @param adapter The adapter instance
 * @param id The id, with or without namespace
 * @param objects All objects of the instance, read again when not given
 * @returns The full ids of the objects kept
 */
export const deleteObjectTree = async function (
    adapter: ioBroker.Adapter,
    id: string,
    objects?: Record<string, ioBroker.Object>,
): Promise<string[]> {
    const root = id.startsWith(`${adapter.namespace}.`) ? id : `${adapter.namespace}.${id}`;
    const all = objects ?? (await adapter.getAdapterObjectsAsync());
    const tree = Object.keys(all).filter(other => other === root || other.startsWith(`${root}.`));
    const kept = tree.filter(other => hasCustomSettings(all[other]));
    if (!kept.length) {
        await adapter.delObjectAsync(id, { recursive: true }).catch(ignoreNotFound);
        return [];
    }
    for (const other of tree) {
        if (!kept.some(keep => keep === other || keep.startsWith(`${other}.`))) {
            await adapter.delObjectAsync(other).catch(ignoreNotFound);
        }
    }
    return kept;
};

/** The device removals still running, one after the other - see deleteDeviceObjects(). */
let deviceRemovals: Promise<unknown> = Promise.resolve();

/** One device removal, see deleteDeviceObjects(). */
const deleteDeviceObjectsNow = async function (adapter: ioBroker.Adapter, deviceId: string): Promise<string[]> {
    if (!deviceId) {
        return [];
    }
    const kept = await deleteObjectTree(adapter, deviceId);
    const lastDot = deviceId.lastIndexOf('.');
    if (kept.length || lastDot <= 0) {
        return kept;
    }
    const listId = deviceId.slice(0, lastDot);
    const listPrefix = `${adapter.namespace}.${listId}.`;
    // read after the delete: the device is gone now, and so is any device removed before it
    const objects = await adapter.getAdapterObjectsAsync();
    if (objects[`${adapter.namespace}.${listId}`] && !Object.keys(objects).some(id => id.startsWith(listPrefix))) {
        await adapter.delObjectAsync(listId).catch(ignoreNotFound);
    }
    return kept;
};

/**
 * Deletes the objects of a device the account no longer has, and its device list (such as
 * `<station>.cameras`) once no other device is left in it. Objects with custom settings stay, see
 * deleteObjectTree, and so does the device list above them.
 *
 * The library removes the devices of one refresh in a row, without waiting, so the removals run one
 * after the other, and each one reads the objects after the one before has deleted its own:
 * otherwise each finds the other device still in the list, and the empty list stays forever.
 *
 * @param adapter The adapter instance
 * @param deviceId The device id without namespace, such as `<station>.cameras.<serial>`
 * @returns The full ids of the objects kept
 */
export const deleteDeviceObjects = function (adapter: ioBroker.Adapter, deviceId: string): Promise<string[]> {
    const removal = deviceRemovals.then(() => deleteDeviceObjectsNow(adapter, deviceId));
    deviceRemovals = removal.catch(() => undefined);
    return removal;
};

/**
 * The role of a property state. A mapped role wins; otherwise the default follows the type, and
 * for numbers whether the state is writable: the repository rules allow `value` only read-only.
 *
 * @param name The library's property name
 * @param type The state type
 * @param writeable Whether the property can be written
 */
export const propertyRole = (name: string, type: string, writeable: boolean): string => {
    if (RoleMapping[name] !== undefined) {
        return RoleMapping[name];
    }
    switch (type) {
        case 'number':
            return writeable ? 'level' : 'value';
        case 'string':
            return 'text';
        case 'boolean':
            return writeable ? 'switch.enable' : 'state';
        default:
            return 'state';
    }
};

/**
 * Creates an object, or brings the type and role of an existing one to what this version wants.
 * Everything else of a stored object stays, such as a name the user changed.
 *
 * @param adapter The adapter instance
 * @param id The object id
 * @param obj The object as this version creates it
 */
export const ensureObject = async function (
    adapter: ioBroker.Adapter,
    id: string,
    obj: ioBroker.SettableObject,
): Promise<void> {
    const stored = await adapter.getObjectAsync(id);
    if (!stored) {
        await adapter.setObjectNotExistsAsync(id, obj);
        return;
    }
    const role = (obj.common as { role?: string }).role;
    const storedRole = (stored.common as { role?: string } | undefined)?.role;
    if (stored.type !== obj.type || (role !== undefined && storedRole !== role)) {
        await adapter.extendObjectAsync(
            id,
            (role === undefined ? { type: obj.type } : { type: obj.type, common: { role } }) as ioBroker.PartialObject,
        );
    }
};

/**
 * The top-level station objects whose station the account no longer has. Older versions created
 * them as devices, newer ones as folders.
 *
 * @param objects All objects of the instance
 * @param namespace The instance namespace, such as eusec.0
 * @param stationSerials The serial numbers of the account's stations
 */
export const findObsoleteStations = (
    objects: Record<string, ioBroker.Object>,
    namespace: string,
    stationSerials: string[],
): string[] => {
    const prefix = `${namespace}.`;
    return Object.entries(objects)
        .filter(
            ([id, obj]) =>
                (obj.type === 'device' || obj.type === 'folder') &&
                id.startsWith(prefix) &&
                /^[0-9A-Z]+$/.test(id.slice(prefix.length)) &&
                !stationSerials.includes(id.slice(prefix.length)),
        )
        .map(([id]) => id);
};

export const convertCamelCaseToSnakeCase = function (value: string): string {
    return value.replace(/[A-Z]/g, (letter, index) => {
        return index == 0 ? letter.toLowerCase() : `_${letter.toLowerCase()}`;
    });
};

export function getShortUrl(url: URL, prefixUrl?: string): string {
    if (url.password) {
        url = new URL(url.toString()); // prevent original url mutation
        url.password = '[redacted]';
    }
    let shortUrl = url.toString();
    if (prefixUrl && shortUrl.startsWith(prefixUrl)) {
        shortUrl = shortUrl.slice(prefixUrl.length);
    }

    return shortUrl;
}
