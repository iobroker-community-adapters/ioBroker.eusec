import { expect } from 'chai';

import { buildSerialOptions, parseDeviceChoiceRequest } from './deviceChoices';

describe('deviceChoices => buildSerialOptions', () => {
    const door = { serial: 'T84A1P1025022A63', name: 'Front door', model: 'T84A1' };
    const garden = { serial: 'T8134P202340790E', name: 'Garden', model: 'T8134' };

    it('should label every device with name, model and serial, sorted by name', () => {
        expect(buildSerialOptions([garden, door], [])).to.deep.equal([
            { label: 'Front door (T84A1, T84A1P1025022A63)', value: 'T84A1P1025022A63', noTranslation: true },
            { label: 'Garden (T8134, T8134P202340790E)', value: 'T8134P202340790E', noTranslation: true },
        ]);
    });

    it('should list a device once even when it is both a station and a device', () => {
        expect(buildSerialOptions([door, { ...door }], [])).to.have.length(1);
    });

    it('should keep a saved serial the adapter does not know, so it can still be removed', () => {
        expect(buildSerialOptions([door], ['t8010p0000000001', 'T84A1P1025022A63'])).to.deep.equal([
            { label: 'Front door (T84A1, T84A1P1025022A63)', value: 'T84A1P1025022A63', noTranslation: true },
            {
                label: { en: 'T8010P0000000001 (not connected)', de: 'T8010P0000000001 (nicht verbunden)' },
                value: 'T8010P0000000001',
                noTranslation: true,
            },
        ]);
    });

    it('should accept a saved comma separated string and ignore invalid saved values', () => {
        expect(buildSerialOptions([], 'A1, ,B2').map(option => option.value)).to.deep.equal(['A1', 'B2']);
        for (const saved of [undefined, null, 42, {}, [null, 7, '']]) {
            expect(buildSerialOptions([], saved)).to.deep.equal([]);
        }
    });

    it('should fall back to the serial when a device has no name or model', () => {
        expect(buildSerialOptions([{ serial: 'X1', name: '', model: '' }], [])).to.deep.equal([
            { label: 'X1', value: 'X1', noTranslation: true },
        ]);
    });
});

describe('deviceChoices => parseDeviceChoiceRequest', () => {
    it('should accept the four lists admin asks for', () => {
        expect(parseDeviceChoiceRequest({ field: 'clipDevices' })).to.deep.equal({
            field: 'clipDevices',
            kind: 'livestream',
        });
        expect(parseDeviceChoiceRequest({ field: 'compatStreamDevices' })?.kind).to.equal('livestream');
        expect(parseDeviceChoiceRequest({ field: 'keepConnectedStations' })?.kind).to.equal('station');
        expect(parseDeviceChoiceRequest({ field: 'excludedDevices' })?.kind).to.equal('any');
    });

    it('should refuse anything else, so admin cannot read other settings through it', () => {
        for (const message of [undefined, null, 'clipDevices', {}, { field: 'password' }, { field: 7 }]) {
            expect(parseDeviceChoiceRequest(message)).to.equal(undefined);
        }
    });
});
