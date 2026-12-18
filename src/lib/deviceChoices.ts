/**
 * The choices admin offers for the settings that hold lists of serial numbers, so nobody has to
 * copy serial numbers out of the object tree. Admin asks the running instance with `selectSendTo`.
 */
import { Device } from 'eufy-security-client';

import { parseSerialList } from './eufyApiCompat';

/** The `sendTo` command admin's `selectSendTo` fields use. */
export const DEVICE_CHOICES_COMMAND = 'getDeviceChoices';

/**
 * Which devices a list may hold; `clip` adds cameras on a HomeBase 3 without a livestream,
 * `batteryStation` are the standalone battery devices, each its own station.
 */
export type DeviceChoiceKind = 'livestream' | 'clip' | 'batteryStation' | 'any';

/** The settings admin may ask about, and which devices each of them offers. */
const FIELDS = {
    clipDevices: 'clip',
    compatStreamDevices: 'livestream',
    keepConnectedStations: 'batteryStation',
    excludedDevices: 'any',
} as const satisfies Record<string, DeviceChoiceKind>;

export type DeviceChoiceField = keyof typeof FIELDS;

/** A device or station the adapter knows. */
export interface DeviceChoice {
    serial: string;
    name: string;
    model: string;
}

/**
 * One entry of a `selectSendTo` list. The label is always a text per language, also for a device
 * name: admin evaluates `${…}` in a plain text label as JavaScript in the admin page, and the
 * name of a device comes from the eufy cloud, for a shared device from its owner's account.
 * Admin shows a text per language as it is, the English one when its language is missing.
 */
export interface SerialOption {
    label: ioBroker.Translated;
    value: string;
}

/** Why a saved serial number has no device in the list. */
const STATUS = {
    notConnected: {
        en: 'not connected',
        de: 'nicht verbunden',
        ru: 'не подключено',
        pt: 'não conectado',
        nl: 'niet verbonden',
        fr: 'non connecté',
        it: 'non connesso',
        es: 'no conectado',
        pl: 'niepołączone',
        uk: 'не підключено',
        'zh-cn': '未连接',
    },
    excluded: {
        en: 'excluded',
        de: 'ausgeschlossen',
        ru: 'исключено',
        pt: 'excluído',
        nl: 'uitgesloten',
        fr: 'exclu',
        it: 'escluso',
        es: 'excluido',
        pl: 'wykluczone',
        uk: 'виключено',
        'zh-cn': '已排除',
    },
} as const satisfies Record<string, ioBroker.Translated>;

/**
 * Whether a list offers a station. `keepConnectedStations` only acts on a station the library
 * closes the P2P connection of after 30 seconds: one whose type has a battery, which is a
 * standalone battery device (shim 6). A HomeBase or a mains powered device keeps its connection
 * anyway.
 *
 * @param kind The devices the list offers
 * @param stationType The station's device type
 */
export const offersStation = (kind: DeviceChoiceKind, stationType: number): boolean =>
    kind === 'any' || (kind === 'batteryStation' && Device.hasBattery(stationType));

/**
 * Whether the library has its device and station lists, so asking for them answers at once.
 * `getDevices()` and `getStations()` wait for the promises `devicesLoaded` and `stationsLoaded`,
 * which the library sets while a list is loading and clears once it is in. Before the first cloud
 * list (captcha or 2FA pending, cloud unreachable, a failed refresh after the login) they wait
 * forever, and admin's lists would spin until the page is closed. `isConnected()` does not tell:
 * it turns true before the first list arrives.
 *
 * @param eufy The library client, undefined without login data
 * @returns True when both lists can be read without waiting
 */
export const deviceListsLoaded = (eufy: unknown): boolean => {
    const client = eufy as { devicesLoaded?: unknown; stationsLoaded?: unknown } | null | undefined;
    return !!client && client.devicesLoaded === undefined && client.stationsLoaded === undefined;
};

/**
 * Reads the message admin sends with the command. Only the four lists are answered, so the command
 * cannot be used to read any other setting.
 *
 * @param message The `data` of the `selectSendTo` field
 * @returns The field and the devices it offers, or undefined for anything else
 */
export const parseDeviceChoiceRequest = (
    message: unknown,
): { field: DeviceChoiceField; kind: DeviceChoiceKind } | undefined => {
    const field = (message as { field?: unknown } | null | undefined)?.field;
    if (typeof field !== 'string' || !Object.hasOwn(FIELDS, field)) {
        return undefined;
    }
    return { field: field as DeviceChoiceField, kind: FIELDS[field as DeviceChoiceField] };
};

/**
 * Builds the list admin shows: every known device once, sorted by name, then the saved serial
 * numbers the adapter does not know (an excluded device, a device that is gone). Those stay in the
 * list so they can be removed; without them admin would show them but not let them be unticked.
 * The library never sees an excluded device, so such a serial is marked as excluded, any other
 * one as not connected, in the language admin shows.
 *
 * @param choices The devices or stations the field offers
 * @param saved The saved value of the setting
 * @param excluded The saved value of `excludedDevices`
 * @returns The `{ label, value }` pairs `selectSendTo` expects
 */
export const buildSerialOptions = (choices: DeviceChoice[], saved: unknown, excluded: unknown): SerialOption[] => {
    const known = new Map<string, DeviceChoice>();
    for (const choice of choices) {
        if (!known.has(choice.serial)) {
            known.set(choice.serial, choice);
        }
    }
    const options: SerialOption[] = [...known.values()]
        .sort((a, b) => (a.name || a.serial).localeCompare(b.name || b.serial))
        .map(({ serial, name, model }) => ({
            label: { en: name ? `${name} (${model ? `${model}, ` : ''}${serial})` : serial },
            value: serial,
        }));
    const excludedSerials = new Set(parseSerialList(excluded));
    for (const serial of parseSerialList(saved)) {
        if (!known.has(serial)) {
            const status = excludedSerials.has(serial) ? STATUS.excluded : STATUS.notConnected;
            const label: Record<string, string> = {};
            for (const [language, text] of Object.entries(status)) {
                label[language] = `${serial} (${text})`;
            }
            options.push({ label: label as ioBroker.Translated, value: serial });
        }
    }
    return options;
};
