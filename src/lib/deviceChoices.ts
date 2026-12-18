/**
 * The choices admin offers for the settings that hold lists of serial numbers, so nobody has to
 * copy serial numbers out of the object tree. Admin asks the running instance with `selectSendTo`.
 */
import { parseSerialList } from './eufyApiCompat';

/** The `sendTo` command admin's `selectSendTo` fields use. */
export const DEVICE_CHOICES_COMMAND = 'getDeviceChoices';

/** Which devices a list may hold; `clip` adds cameras on a HomeBase 3 without a livestream. */
export type DeviceChoiceKind = 'livestream' | 'clip' | 'station' | 'any';

/** The settings admin may ask about, and which devices each of them offers. */
const FIELDS = {
    clipDevices: 'clip',
    compatStreamDevices: 'livestream',
    keepConnectedStations: 'station',
    excludedDevices: 'any',
} as const satisfies Record<string, DeviceChoiceKind>;

export type DeviceChoiceField = keyof typeof FIELDS;

/** A device or station the adapter knows. */
export interface DeviceChoice {
    serial: string;
    name: string;
    model: string;
}

/** One entry of a `selectSendTo` list. */
export interface SerialOption {
    label: string;
    value: string;
    /** Shown as it is: device names and serial numbers are not translation keys. */
    noTranslation: true;
}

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
 *
 * @param choices The devices or stations the field offers
 * @param saved The saved value of the setting
 * @returns The `{ label, value }` pairs `selectSendTo` expects
 */
export const buildSerialOptions = (choices: DeviceChoice[], saved: unknown): SerialOption[] => {
    const known = new Map<string, DeviceChoice>();
    for (const choice of choices) {
        if (!known.has(choice.serial)) {
            known.set(choice.serial, choice);
        }
    }
    const options: SerialOption[] = [...known.values()]
        .sort((a, b) => (a.name || a.serial).localeCompare(b.name || b.serial))
        .map(({ serial, name, model }) => ({
            label: name ? `${name} (${model ? `${model}, ` : ''}${serial})` : serial,
            value: serial,
            noTranslation: true,
        }));
    for (const serial of parseSerialList(saved)) {
        if (!known.has(serial)) {
            options.push({
                // English only: admin texts are either English or translated into all languages
                label: `${serial} (not connected)`,
                value: serial,
                noTranslation: true,
            });
        }
    }
    return options;
};
