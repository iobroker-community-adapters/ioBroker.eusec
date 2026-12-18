import { expect } from 'chai';
import { DeviceType, EufySecurity } from 'eufy-security-client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildSerialOptions, deviceListsLoaded, offersStation, parseDeviceChoiceRequest } from './deviceChoices';

describe('deviceChoices => deviceListsLoaded', () => {
    // The library's constructor is private; initialize() would log in to the cloud.
    const newClient = (): EufySecurity =>
        new (EufySecurity as unknown as new (config: unknown) => EufySecurity)({ country: 'DE' });

    it('should report a client before its first cloud list as not loaded', async () => {
        // getDevices() of such a client waits until the cloud list arrives, so admin's lists spun
        // forever while a captcha or 2FA code was pending or the cloud was unreachable.
        const client = newClient();
        expect(deviceListsLoaded(client)).to.equal(false);
        let answered = false;
        void client.getDevices().then(() => (answered = true));
        await new Promise(resolve => setImmediate(resolve));
        expect(answered).to.equal(false);
    });

    it('should report the client loaded once the library cleared both promises', async () => {
        const client = newClient();
        // what handleHubs() and handleDevices() do once the lists are in
        Object.assign(client, { stationsLoaded: undefined });
        expect(deviceListsLoaded(client), 'stations only').to.equal(false);
        Object.assign(client, { devicesLoaded: undefined });
        expect(deviceListsLoaded(client)).to.equal(true);
        expect(await client.getDevices()).to.deep.equal([]);
        expect(await client.getStations()).to.deep.equal([]);
    });

    it('should report no client and a list still loading as not loaded', () => {
        for (const client of [undefined, null, { devicesLoaded: Promise.resolve() }, { stationsLoaded: 1 }]) {
            expect(deviceListsLoaded(client), JSON.stringify(client)).to.equal(false);
        }
        expect(deviceListsLoaded({})).to.equal(true);
    });
});

describe('deviceChoices => buildSerialOptions', () => {
    const door = { serial: 'T84A1P1025022A63', name: 'Front door', model: 'T84A1' };
    const garden = { serial: 'T8134P202340790E', name: 'Garden', model: 'T8134' };

    it('should label every device with name, model and serial, sorted by name', () => {
        expect(buildSerialOptions([garden, door], [], [])).to.deep.equal([
            { label: { en: 'Front door (T84A1, T84A1P1025022A63)' }, value: 'T84A1P1025022A63' },
            { label: { en: 'Garden (T8134, T8134P202340790E)' }, value: 'T8134P202340790E' },
        ]);
    });

    it('should hand every label over as a text per language, never as a plain text', () => {
        // Admin evaluates ${...} in a plain text label as JavaScript; a device name comes from the
        // eufy cloud, for a shared device from its owner's account.
        const name = '${_socket.sendTo("system.adapter.admin.0", "x")}';
        const options = buildSerialOptions(
            [
                { serial: 'T1', name, model: '' },
                { ...door, name: '' },
            ],
            ['${x}'],
            [],
        );
        expect(options).to.have.length(3);
        for (const { label } of options) {
            expect(label).to.be.an('object').and.to.have.property('en').that.is.a('string');
        }
        expect(options.map(option => option.label.en)).to.include(`${name} (T1)`);
    });

    it('should list a device once even when it is both a station and a device', () => {
        expect(buildSerialOptions([door, { ...door }], [], [])).to.have.length(1);
    });

    it('should keep a saved serial the adapter does not know, so it can still be removed', () => {
        const options = buildSerialOptions([door], ['t8010p0000000001', 'T84A1P1025022A63'], []);
        expect(options.map(option => option.value)).to.deep.equal(['T84A1P1025022A63', 'T8010P0000000001']);
        expect(options[1].label).to.include({ en: 'T8010P0000000001 (not connected)' });
    });

    it('should mark the saved serials in every admin language, not in English only', () => {
        const languages = Object.keys(
            JSON.parse(readFileSync(join(__dirname, '..', '..', 'io-package.json'), 'utf-8')).common.titleLang,
        );
        for (const excluded of [[], ['T8010P0000000001']]) {
            const [{ label }] = buildSerialOptions([], ['T8010P0000000001'], excluded);
            expect(label, JSON.stringify(excluded)).to.be.an('object').with.all.keys(languages);
            for (const text of Object.values(label)) {
                expect(text).to.match(/^T8010P0000000001 \(.+\)$/);
            }
        }
    });

    it('should mark a saved serial that is excluded as excluded, since the adapter never sees it', () => {
        // The library never gets an excluded device, so "not connected" was wrong for all of them.
        const label = (saved: unknown, excluded: unknown): unknown => buildSerialOptions([], saved, excluded)[0]?.label;
        expect(label(['T1'], ['t1'])).to.include({ en: 'T1 (excluded)', de: 'T1 (ausgeschlossen)' });
        expect(label('T1', 'T2, T1')).to.include({ en: 'T1 (excluded)' });
        expect(label(['T1'], ['T2'])).to.include({ en: 'T1 (not connected)', de: 'T1 (nicht verbunden)' });
        for (const excluded of [undefined, null, 42, {}, [null, 7, '']]) {
            expect(label(['T1'], excluded), JSON.stringify(excluded)).to.include({ en: 'T1 (not connected)' });
        }
    });

    it('should accept a saved comma separated string and ignore invalid saved values', () => {
        expect(buildSerialOptions([], 'A1, ,B2', []).map(option => option.value)).to.deep.equal(['A1', 'B2']);
        for (const saved of [undefined, null, 42, {}, [null, 7, '']]) {
            expect(buildSerialOptions([], saved, saved)).to.deep.equal([]);
        }
    });

    it('should fall back to the serial when a device has no name or model', () => {
        expect(buildSerialOptions([{ serial: 'X1', name: '', model: '' }], [], [])).to.deep.equal([
            { label: { en: 'X1' }, value: 'X1' },
        ]);
    });
});

describe('deviceChoices => offersStation', () => {
    it('should offer only standalone battery devices to keep connected', () => {
        // The list offered every station, though the setting acts on battery devices only.
        expect(offersStation('batteryStation', DeviceType.SOLO_CAMERA)).to.equal(true);
        expect(offersStation('batteryStation', DeviceType.BATTERY_DOORBELL_PLUS_E340)).to.equal(true);
        for (const type of [DeviceType.STATION, DeviceType.HB3, DeviceType.FLOODLIGHT, DeviceType.INDOOR_CAMERA]) {
            expect(offersStation('batteryStation', type), String(type)).to.equal(false);
        }
    });

    it('should offer every station to exclude and none to the camera lists', () => {
        for (const type of [DeviceType.STATION, DeviceType.SOLO_CAMERA, -1, NaN]) {
            expect(offersStation('any', type), String(type)).to.equal(true);
            expect(offersStation('livestream', type), String(type)).to.equal(false);
            expect(offersStation('clip', type), String(type)).to.equal(false);
        }
        for (const type of [-1, NaN, 99999]) {
            expect(offersStation('batteryStation', type), String(type)).to.equal(false);
        }
    });
});

describe('deviceChoices => parseDeviceChoiceRequest', () => {
    it('should accept the four lists admin asks for', () => {
        expect(parseDeviceChoiceRequest({ field: 'clipDevices' })).to.deep.equal({
            field: 'clipDevices',
            kind: 'clip',
        });
        expect(parseDeviceChoiceRequest({ field: 'compatStreamDevices' })?.kind).to.equal('livestream');
        expect(parseDeviceChoiceRequest({ field: 'keepConnectedStations' })?.kind).to.equal('batteryStation');
        expect(parseDeviceChoiceRequest({ field: 'excludedDevices' })?.kind).to.equal('any');
    });

    it('should refuse anything else, so admin cannot read other settings through it', () => {
        for (const message of [undefined, null, 'clipDevices', {}, { field: 'password' }, { field: 7 }]) {
            expect(parseDeviceChoiceRequest(message)).to.equal(undefined);
        }
    });
});
