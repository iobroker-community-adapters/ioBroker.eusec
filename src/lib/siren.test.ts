import { expect } from 'chai';
import { createCipheriv } from 'node:crypto';
import { CommandType } from 'eufy-security-client';

import { SirenLog, type SirenMessage, buildSirenCommand, isSiren } from './siren';

const station = { station_sn: 'T8030P0000000000', p2p_did: 'SECCAMA-012345-ABCDE' };
const siren = (params: unknown = [], more: object = {}): Record<string, unknown> => ({
    device_sn: 'T8970P0000000000',
    station_sn: station.station_sn,
    device_type: 21,
    device_channel: 36,
    device_name: 'Hof',
    device_model: 'T8970',
    params,
    ...more,
});
const values = (...numbers: number[]): Buffer =>
    Buffer.concat(
        numbers.map(value => {
            const data = Buffer.alloc(4);
            data.writeUInt32LE(value);
            return data;
        }),
    );
const report = (channel: number, data: Buffer, commandId = 1202, signCode = 0): SirenMessage => ({
    commandId,
    channel,
    signCode,
    type: 0,
    data,
});

describe('siren => isSiren', () => {
    it('should only accept the number 21', () => {
        expect(isSiren({ device_type: 21 })).to.equal(true);
        for (const entry of [
            undefined,
            null,
            {},
            21,
            { device_type: '21' },
            { device_type: 20 },
            { device_type: 22 },
        ]) {
            expect(isSiren(entry), JSON.stringify(entry)).to.equal(false);
        }
    });
});

describe('siren => buildSirenCommand', () => {
    it('should send the request of the eufy app, with the transaction inside the payload', () => {
        for (const [start, cmd] of [
            [true, 1826],
            [false, 1871],
        ] as const) {
            const command = buildSirenCommand('admin', 36, start, 1700000000000);
            expect(command.commandType).to.equal(CommandType.CMD_SET_PAYLOAD);
            expect(command.channel).to.equal(36);
            expect(JSON.parse(command.value)).to.deep.equal({
                account_id: 'admin',
                cmd,
                mChannel: 36,
                mValue3: 0,
                payload: { transaction: '1700000000000' },
            });
        }
    });
});

describe('siren => SirenLog', () => {
    let lines: string[];
    let log: SirenLog;
    beforeEach(() => {
        lines = [];
        log = new SirenLog(line => lines.push(line));
    });

    it('should log the params once, then only changes', () => {
        log.devices([siren([{ param_type: 1101, param_value: '49' }])]);
        expect(lines).to.have.lengthOf(1);
        expect(lines[0]).to.include('Parameters of Hof').and.to.include('#217').and.to.include('{"1101":"49"}');
        log.devices([siren([{ param_type: 1101, param_value: '49' }])]);
        expect(lines).to.have.lengthOf(1);
        log.devices([
            siren([
                { param_type: 1101, param_value: '48' },
                { param_type: 1230, param_value: '2' },
            ]),
        ]);
        expect(lines.slice(1)).to.deep.equal([
            'Siren Hof: parameter 1101 changed from 49 to 48',
            'Siren Hof: parameter 1230 changed from nothing to 2',
        ]);
    });

    it('should cope with broken lists and entries', () => {
        for (const list of [undefined, null, {}, [], [null, 'x', {}, { device_type: 60 }]]) {
            log.devices(list);
        }
        expect(lines).to.deep.equal([]);
        log.devices([siren(undefined, { device_channel: undefined }), siren([null], { device_sn: 'T8970X' })]);
        expect(lines).to.have.lengthOf(2);
    });

    it('should log what the station reports on the channel of the siren, and nothing else', () => {
        log.message(station, report(36, values(53, 0)), 'report');
        expect(lines, 'no siren known yet').to.deep.equal([]);
        log.devices([siren()]);
        lines.length = 0;
        log.message(station, report(36, values(53, 0)), 'report');
        log.message(station, report(2, values(25, 30)), 'report');
        log.message({ ...station, station_sn: 'T8010P0000000000' }, report(36, values(53, 0)), 'report');
        log.message(undefined, report(36, values(53, 0)), 'report');
        expect(lines).to.have.lengthOf(1);
        expect(lines[0]).to.include('report 1202 on channel 36').and.to.include('values (53, 0)');
    });

    it('should log the alarm of the station on any channel', () => {
        log.devices([siren()]);
        lines.length = 0;
        log.message(station, report(255, values(16, 0), 1201), 'report');
        expect(lines[0]).to.include('(station alarm)').and.to.include('values (16, 0)');
    });

    it('should decrypt a report, and mark a result it cannot read', () => {
        log.devices([siren()]);
        lines.length = 0;
        const cipher = createCipheriv(
            'aes-128-ecb',
            '0000000-012345-ABCDE'.slice(0, 7) + '-012345-A'.slice(0, 9),
            null,
        );
        cipher.setAutoPadding(false);
        const data = Buffer.concat([cipher.update(values(53, 0, 0, 0)), cipher.final()]);
        log.message(station, report(36, data, 1202, 1), 'report');
        expect(lines[0]).to.include('values (53, 0)').and.not.to.include('encrypted');
        log.message(station, report(36, data, 1350, 1), 'result');
        expect(lines[1]).to.include('(encrypted)').and.not.to.include('values');
    });

    it('should take empty, short, unaligned and long data', () => {
        log.devices([siren()]);
        lines.length = 0;
        for (const data of [Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(17), Buffer.alloc(5000)]) {
            log.message(station, report(36, data, 1202, 1), 'report');
        }
        expect(lines).to.have.lengthOf(4);
        expect(lines[3].length).to.be.lessThan(300);
    });

    it('should log pushes of the siren without names and pictures', () => {
        log.devices([siren()]);
        lines.length = 0;
        log.push({ device_sn: 'T8970P0000000000', type: 18, event_type: 7, pic_url: 'secret', user_name: 'me' });
        log.push({ device_sn: 'T8113P0000000000', type: 9 });
        for (const message of [undefined, null, {}, 'x']) {
            log.push(message);
        }
        expect(lines).to.deep.equal(['Siren push: {"type":18,"event_type":7}']);
    });

    it('should stop after 300 lines', () => {
        for (let i = 0; i < 400; i++) {
            log.command('Hof', true, 36);
        }
        expect(lines).to.have.lengthOf(300);
        expect(lines[299]).to.include('not logged');
    });
});
