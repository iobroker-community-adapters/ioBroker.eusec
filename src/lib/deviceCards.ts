/**
 * Cards of the Device Manager, planned from the objects of the instance. Pure, without an import
 * of the adapter, so it is testable without js-controller.
 *
 * Object tree: `<station>` folder (name = station name), `<station>.station` device of the
 * station, `<station>.<list>.<serial>` device of a device, e.g. `T8010.cameras.T8114`.
 */

/** The channel of a station below its serial folder. */
const STATION_CHANNEL = 'station';

/** One object of the instance; the ID without the namespace. */
export interface ObjectEntry {
    id: string;
    name: ioBroker.StringOrTranslated | undefined;
}

/** What the cards are planned from. */
export interface ObjectSnapshot {
    /** Folder objects; the station folders `<station>` carry the name of the station. */
    folders: ObjectEntry[];
    /** Device objects: `<station>.station` and `<station>.<list>.<serial>`. */
    devices: ObjectEntry[];
    /** IDs of all states of the instance, without the namespace. */
    states: Set<string>;
}

/** One card. State fields are IDs without the namespace, undefined when the state does not exist. */
export interface CardPlan {
    /** Card ID: serial of the device, or of the station for a HomeBase. */
    id: string;
    /** A HomeBase, or a device (merged with its station if it is its own station). */
    kind: 'homebase' | 'device';
    name: ioBroker.StringOrTranslated;
    stationSerial: string;
    /** Object whose model and versions the details dialog shows. */
    object: string;
    /** Name of the HomeBase of a device on one. */
    homebase?: ioBroker.StringOrTranslated;
    group?: { key: string; name: ioBroker.StringOrTranslated };
    connection?: string;
    model?: string;
    battery?: string;
    rssi?: string;
    picture?: string;
    /** Player URL state; its presence means the device has a livestream. */
    livestream?: string;
    startStream?: string;
    stopStream?: string;
    guardMode?: string;
    reboot?: string;
}

/**
 * @param name common.name of the object
 * @param serial Serial number, the fallback
 * @returns The name, or the serial for a missing or blank one
 */
export function cardName(name: ioBroker.StringOrTranslated | undefined, serial: string): ioBroker.StringOrTranslated {
    if (typeof name === 'string') {
        return name.trim() ? name : serial;
    }
    if (name && typeof name === 'object' && Object.values(name).some(text => typeof text === 'string' && text.trim())) {
        return name;
    }
    return serial;
}

/**
 * @param snapshot Objects of the instance
 * @param onDemand Livestreams start on demand: the player starts them, so no start and stop
 * @returns The cards: HomeBases first, then the devices, each sorted by object ID
 */
export function planCards(snapshot: ObjectSnapshot, onDemand: boolean): CardPlan[] {
    const has = (id: string): string | undefined => (snapshot.states.has(id) ? id : undefined);
    const stationObject = (serial: string): string => `${serial}.${STATION_CHANNEL}`;
    const folderNames = new Map(snapshot.folders.map(entry => [entry.id, entry.name]));

    const stations = new Set<string>();
    const devices: { id: string; station: string; serial: string; name: ObjectEntry['name'] }[] = [];
    for (const entry of snapshot.devices) {
        const parts = entry.id.split('.');
        if (parts.length === 2 && parts[1] === STATION_CHANNEL) {
            stations.add(parts[0]);
        } else if (parts.length === 3 && parts[1] !== STATION_CHANNEL) {
            devices.push({ id: entry.id, station: parts[0], serial: parts[2], name: entry.name });
        }
    }
    const ownStations = new Set(
        devices.filter(device => device.serial === device.station).map(device => device.station),
    );

    const cards: CardPlan[] = [];
    for (const serial of [...stations].sort()) {
        if (ownStations.has(serial)) {
            continue;
        }
        const name = cardName(folderNames.get(serial), serial);
        const station = stationObject(serial);
        cards.push({
            id: serial,
            kind: 'homebase',
            name,
            stationSerial: serial,
            object: station,
            group: { key: serial, name },
            connection: has(`${station}.connection`),
            model: has(`${station}.model`),
            guardMode: has(`${station}.guard_mode`),
            reboot: has(`${station}.reboot`),
        });
    }

    for (const device of devices.sort((a, b) => a.id.localeCompare(b.id))) {
        const own = device.serial === device.station;
        const station = stationObject(device.station);
        const homebase =
            !own && stations.has(device.station)
                ? cardName(folderNames.get(device.station), device.station)
                : undefined;
        const livestream = has(`${device.id}.livestream`);
        const buttons = livestream !== undefined && !onDemand;
        cards.push({
            id: device.serial,
            kind: 'device',
            name: cardName(device.name, device.serial),
            stationSerial: device.station,
            object: device.id,
            homebase,
            group: homebase !== undefined ? { key: device.station, name: homebase } : undefined,
            connection: has(`${station}.connection`),
            model: has(`${device.id}.model`),
            battery: has(`${device.id}.battery`),
            rssi: has(`${device.id}.wifi_rssi`),
            picture: has(`${device.id}.picture_url`),
            livestream,
            startStream: buttons ? has(`${device.id}.start_stream`) : undefined,
            stopStream: buttons ? has(`${device.id}.stop_stream`) : undefined,
            guardMode: own ? has(`${station}.guard_mode`) : undefined,
            reboot: own ? has(`${station}.reboot`) : undefined,
        });
    }
    // dm-utils rejects a card ID twice. Objects of a removed device can stay (custom settings), so
    // a device moved between HomeBases may exist below two stations: prefer the one whose station
    // still has a station object, else the first in the order above.
    const winners = new Map<string, CardPlan>();
    for (const entry of cards) {
        const kept = winners.get(entry.id);
        if (!kept || (!stations.has(kept.stationSerial) && stations.has(entry.stationSerial))) {
            winners.set(entry.id, entry);
        }
    }
    return cards.filter(entry => winners.get(entry.id) === entry);
}

/**
 * Options of the guard mode select from `common.states` of the state `guard_mode`.
 *
 * @param states common.states of the object
 * @param type common.type of the object; the keys of a number state become numbers
 * @returns The options; empty when the states are no object
 */
export function guardOptions(states: unknown, type: unknown): { label: string; value: string | number }[] {
    if (!states || typeof states !== 'object' || Array.isArray(states)) {
        return [];
    }
    return Object.entries(states as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
        .map(([value, label]) => ({
            label,
            value: type === 'number' && value.trim() !== '' && !Number.isNaN(Number(value)) ? Number(value) : value,
        }));
}
