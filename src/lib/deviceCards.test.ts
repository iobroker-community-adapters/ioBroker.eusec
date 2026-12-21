import { expect } from 'chai';

import { cardName, guardOptions, planCards, type ObjectSnapshot } from './deviceCards';

// HomeBase T8010 with camera T8114 and sensor T8900; doorbell T8210 is its own station.
const home = (): ObjectSnapshot => ({
    folders: [
        { id: 'T8010', name: 'HomeBase' },
        { id: 'T8010.cameras', name: 'cameras' },
        { id: 'T8210', name: 'Doorbell' },
    ],
    devices: [
        { id: 'T8010.station', name: 'station' },
        { id: 'T8010.cameras.T8114', name: 'Garden' },
        { id: 'T8010.sensors.T8900', name: 'Door' },
        { id: 'T8210.station', name: 'station' },
        { id: 'T8210.cameras.T8210', name: 'Front door' },
    ],
    states: new Set([
        'T8010.station.connection',
        'T8010.station.model',
        'T8010.station.guard_mode',
        'T8010.station.reboot',
        'T8010.cameras.T8114.model',
        'T8010.cameras.T8114.battery',
        'T8010.cameras.T8114.picture_url',
        'T8010.cameras.T8114.livestream',
        'T8010.cameras.T8114.start_stream',
        'T8010.cameras.T8114.stop_stream',
        'T8010.sensors.T8900.battery',
        'T8210.station.connection',
        'T8210.station.guard_mode',
        'T8210.station.reboot',
        'T8210.cameras.T8210.picture_url',
        'T8210.cameras.T8210.livestream',
        'T8210.cameras.T8210.start_stream',
        'T8210.cameras.T8210.stop_stream',
    ]),
});

const card = (cards: ReturnType<typeof planCards>, id: string): ReturnType<typeof planCards>[number] => {
    const found = cards.find(entry => entry.id === id);
    expect(found, id).to.not.equal(undefined);
    return found!;
};

describe('deviceCards => planCards', () => {
    it('should plan the HomeBases first, then one card per device', () => {
        expect(planCards(home(), false).map(entry => entry.id)).to.deep.equal(['T8010', 'T8114', 'T8900', 'T8210']);
    });

    it('should give a HomeBase its name, group, connection, model, guard mode and restart', () => {
        expect(card(planCards(home(), false), 'T8010')).to.deep.equal({
            id: 'T8010',
            kind: 'homebase',
            name: 'HomeBase',
            stationSerial: 'T8010',
            object: 'T8010.station',
            group: { key: 'T8010', name: 'HomeBase' },
            connection: 'T8010.station.connection',
            model: 'T8010.station.model',
            guardMode: 'T8010.station.guard_mode',
            reboot: 'T8010.station.reboot',
        });
    });

    it('should put a camera of a HomeBase into its group and bind its states', () => {
        expect(card(planCards(home(), false), 'T8114')).to.deep.equal({
            id: 'T8114',
            kind: 'device',
            name: 'Garden',
            stationSerial: 'T8010',
            object: 'T8010.cameras.T8114',
            homebase: 'HomeBase',
            group: { key: 'T8010', name: 'HomeBase' },
            connection: 'T8010.station.connection',
            model: 'T8010.cameras.T8114.model',
            battery: 'T8010.cameras.T8114.battery',
            rssi: undefined,
            picture: 'T8010.cameras.T8114.picture_url',
            livestream: 'T8010.cameras.T8114.livestream',
            startStream: 'T8010.cameras.T8114.start_stream',
            stopStream: 'T8010.cameras.T8114.stop_stream',
            guardMode: undefined,
            reboot: undefined,
        });
    });

    it('should bind the Wi-Fi signal when the state exists', () => {
        const snapshot = home();
        snapshot.states.add('T8010.cameras.T8114.wifi_rssi');
        expect(card(planCards(snapshot, false), 'T8114').rssi).to.equal('T8010.cameras.T8114.wifi_rssi');
    });

    it('should give a sensor only its connection and battery', () => {
        const sensor = card(planCards(home(), false), 'T8900');
        expect(sensor).to.include({ battery: 'T8010.sensors.T8900.battery', connection: 'T8010.station.connection' });
        expect(sensor.picture).to.equal(undefined);
        expect(sensor.livestream).to.equal(undefined);
        expect(sensor.startStream).to.equal(undefined);
        expect(sensor.guardMode).to.equal(undefined);
    });

    it('should merge a device that is its own station into one card with the station controls', () => {
        const cards = planCards(home(), false);
        expect(cards.filter(entry => entry.id === 'T8210')).to.have.length(1);
        expect(card(cards, 'T8210')).to.include({
            kind: 'device',
            name: 'Front door',
            object: 'T8210.cameras.T8210',
            connection: 'T8210.station.connection',
            guardMode: 'T8210.station.guard_mode',
            reboot: 'T8210.station.reboot',
            livestream: 'T8210.cameras.T8210.livestream',
        });
        expect(card(cards, 'T8210').group).to.equal(undefined);
        expect(card(cards, 'T8210').homebase).to.equal(undefined);
    });

    it('should leave out start and stop when livestreams start on demand', () => {
        const camera = card(planCards(home(), true), 'T8114');
        expect(camera.livestream).to.equal('T8010.cameras.T8114.livestream');
        expect(camera.startStream).to.equal(undefined);
        expect(camera.stopStream).to.equal(undefined);
    });

    it('should plan a card without any state for a device whose states are missing', () => {
        const cards = planCards(
            { folders: [], devices: [{ id: 'T8010.unknown.X1', name: '' }], states: new Set() },
            false,
        );
        expect(cards).to.deep.equal([
            {
                id: 'X1',
                kind: 'device',
                name: 'X1',
                stationSerial: 'T8010',
                object: 'T8010.unknown.X1',
                homebase: undefined,
                group: undefined,
                connection: undefined,
                model: undefined,
                battery: undefined,
                rssi: undefined,
                picture: undefined,
                livestream: undefined,
                startStream: undefined,
                stopStream: undefined,
                guardMode: undefined,
                reboot: undefined,
            },
        ]);
    });

    it('should not group a device whose station has no objects', () => {
        const cards = planCards(
            { folders: [], devices: [{ id: 'T8010.cameras.T8114', name: 'Garden' }], states: new Set() },
            false,
        );
        expect(cards[0].group).to.equal(undefined);
        expect(cards[0].homebase).to.equal(undefined);
    });

    it('should name a HomeBase without folder name by its serial', () => {
        const cards = planCards(
            { folders: [], devices: [{ id: 'T8010.station', name: 'station' }], states: new Set() },
            false,
        );
        expect(cards[0]).to.include({ id: 'T8010', name: 'T8010' });
        expect(cards[0].group).to.deep.equal({ key: 'T8010', name: 'T8010' });
    });

    it('should keep the device of the station that still has a station object when a serial is listed twice', () => {
        const snapshot = (devices: string[]): ObjectSnapshot => ({
            folders: [],
            devices: devices.map(id => ({ id, name: id })),
            states: new Set(),
        });
        // OLD is a leftover without station object, NEW still exists
        const kept = planCards(snapshot(['NEW.station', 'NEW.cameras.X', 'OLD.cameras.X']), false);
        expect(kept.map(entry => entry.id)).to.deep.equal(['NEW', 'X']);
        expect(card(kept, 'X').object).to.equal('NEW.cameras.X');
        // the order of the objects must not matter
        const reversed = planCards(snapshot(['OLD.cameras.X', 'NEW.cameras.X', 'NEW.station']), false);
        expect(card(reversed, 'X').object).to.equal('NEW.cameras.X');
        // both with a station object: the first by object ID wins
        const both = planCards(snapshot(['B.station', 'B.cameras.X', 'A.station', 'A.cameras.X']), false);
        const ids = both.map(entry => entry.id);
        expect(new Set(ids).size).to.equal(ids.length);
        expect(card(both, 'X').object).to.equal('A.cameras.X');
        // neither with a station object: the first by object ID wins
        const neither = planCards(snapshot(['B.cameras.X', 'A.cameras.X']), false);
        expect(neither.map(entry => entry.object)).to.deep.equal(['A.cameras.X']);
    });

    it('should ignore device objects at other depths', () => {
        const cards = planCards(
            {
                folders: [],
                devices: [
                    { id: 'T8010', name: 'x' },
                    { id: 'T8010.station.extra', name: 'x' },
                    { id: 'T8010.cameras.T8114.deep', name: 'x' },
                ],
                states: new Set(),
            },
            false,
        );
        expect(cards).to.deep.equal([]);
    });
});

describe('deviceCards => cardName', () => {
    it('should keep a non-empty name', () => {
        expect(cardName('Garden', 'T8114')).to.equal('Garden');
        expect(cardName({ en: 'Garden', de: 'Garten' }, 'T8114')).to.deep.equal({ en: 'Garden', de: 'Garten' });
    });

    it('should fall back to the serial for a missing or empty name', () => {
        expect(cardName(undefined, 'T8114')).to.equal('T8114');
        expect(cardName('  ', 'T8114')).to.equal('T8114');
        expect(cardName({ en: '', de: ' ' }, 'T8114')).to.equal('T8114');
    });
});

describe('deviceCards => guardOptions', () => {
    it('should turn the states of a number state into numeric options', () => {
        expect(guardOptions({ 0: 'Away', 1: 'Home', 63: 'Disarmed' }, 'number')).to.deep.equal([
            { label: 'Away', value: 0 },
            { label: 'Home', value: 1 },
            { label: 'Disarmed', value: 63 },
        ]);
    });

    it('should keep the keys of a string state', () => {
        expect(guardOptions({ away: 'Away' }, 'string')).to.deep.equal([{ label: 'Away', value: 'away' }]);
    });

    it('should keep a key that is no number as text', () => {
        expect(guardOptions({ x: 'Other' }, 'number')).to.deep.equal([{ label: 'Other', value: 'x' }]);
    });

    it('should drop entries without a label', () => {
        expect(guardOptions({ 0: '', 1: 'Home', 2: 5 }, 'number')).to.deep.equal([{ label: 'Home', value: 1 }]);
    });

    it('should answer no options for states that are no object', () => {
        expect(guardOptions('0:Away;1:Home', 'number')).to.deep.equal([]);
        expect(guardOptions(['Away'], 'number')).to.deep.equal([]);
        expect(guardOptions(null, 'number')).to.deep.equal([]);
        expect(guardOptions(undefined, 'number')).to.deep.equal([]);
    });
});
