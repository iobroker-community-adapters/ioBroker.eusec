import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CLIP_DURATION, CLIP_KEEP } from './lib/clip';
import { DEVICE_CHOICES_COMMAND, parseDeviceChoiceRequest } from './lib/deviceChoices';
import { pollingIntervalMinutes } from './lib/utils';

/**
 * Compiles a jsonConfig validator the way admin does: `return` is put in front unless the
 * expression contains it anywhere.
 *
 * @param code The validator expression
 */
const compileValidator = (code: string): ((data: Record<string, unknown>) => unknown) =>
    new Function('data', code.includes('return') ? code : `return ${code}`) as (
        data: Record<string, unknown>,
    ) => unknown;

describe('io-package.json', () => {
    const ioPackage = JSON.parse(readFileSync(join(__dirname, '..', 'io-package.json'), 'utf-8'));

    // The host sends SIGKILL after stopTimeout, 1000 ms when it is missing. The adapter core alone
    // waits a fixed 500 ms after the unload and then closes its database clients, so a busy states
    // database (host shutdown, a stop right after the start) pushed the exit past 1000 ms.
    it('should give the instance more than the adapter core needs to shut down', () => {
        expect(ioPackage.common.stopTimeout).to.be.a('number').and.to.be.at.least(3000);
    });

    // js-controller replaces array attributes of an instance's common with the ones from
    // io-package.json on every upgrade. That is what removes --security-revert=CVE-2023-46809,
    // which adapter 2.x and older set and which keeps node 22 and newer from starting the instance.
    it('should clear the node process parameters of every instance on upgrade', () => {
        expect(ioPackage.common.nodeProcessParams).to.deep.equal([]);
    });

    it('should ship the event clip defaults the runtime uses', () => {
        expect(ioPackage.native.clipDevices).to.deep.equal([]);
        expect(ioPackage.native.clipDuration).to.equal(CLIP_DURATION.default);
        expect(ioPackage.native.clipKeep).to.equal(CLIP_KEEP.default);
    });

    it('should offer the clip settings in admin within the limits the runtime enforces', () => {
        const config = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const items = config.items.clipsTab.items;
        expect(items.clipDuration).to.include({ type: 'number', min: CLIP_DURATION.min, max: CLIP_DURATION.max });
        expect(items.clipKeep).to.include({ type: 'number', min: CLIP_KEEP.min, max: CLIP_KEEP.max });
    });

    // Every field of jsonConfig with the hidden expression of the panel it sits in
    interface Field {
        schema: Record<string, unknown>;
        panelHidden: unknown;
    }
    const collectFields = (
        node: { items?: Record<string, unknown> },
        panelHidden: unknown,
        fields: Map<string, Field[]>,
    ): void => {
        for (const [attr, child] of Object.entries(node.items ?? {})) {
            const schema = child as Record<string, unknown> & { items?: Record<string, unknown> };
            if (schema.type === 'panel' || schema.type === 'tabs') {
                collectFields(schema, schema.hidden ?? panelHidden, fields);
            } else {
                fields.set(attr, [...(fields.get(attr) ?? []), { schema, panelHidden }]);
            }
        }
    };

    it('should let admin save only the polling intervals the runtime uses unchanged', () => {
        const config = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const field = config.items.mainTab.items.pollingInterval;
        expect(field).to.include({ type: 'number', min: 1, max: 1440, validatorNoSaveOnError: true });
        expect(ioPackage.native.pollingInterval).to.equal(10);
        const valid = compileValidator(field.validator);
        for (const value of [-1, 0, 0.5, 1, 2.5, 10, 1440, 1441, NaN, Infinity, '10', '', null, undefined]) {
            let warned = false;
            pollingIntervalMinutes(value, () => (warned = true));
            expect(!!valid({ pollingInterval: value }), String(value)).to.equal(!warned);
        }
    });

    it('should let admin pick every serial number list from the devices while the instance runs', () => {
        const config = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const fields = new Map<string, Field[]>();
        collectFields(config, undefined, fields);
        for (const field of ['keepConnectedStations', 'excludedDevices', 'compatStreamDevices', 'clipDevices']) {
            const running = fields.get(field)?.find(({ panelHidden }) => panelHidden === '!_alive');
            expect(running?.schema, field).to.deep.include({
                type: 'selectSendTo',
                command: DEVICE_CHOICES_COMMAND,
                multiple: true,
                data: { field },
            });
            expect(parseDeviceChoiceRequest({ field }), field).to.not.equal(undefined);
        }
    });

    // A selectSendTo list with multiple only says "Cannot retrieve options, as instance is offline"
    // while the instance is stopped, and excluding a device is needed exactly when it misbehaves.
    it('should let every serial number list be typed in while the instance is stopped', () => {
        const config = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const fields = new Map<string, Field[]>();
        collectFields(config, undefined, fields);
        for (const field of ['keepConnectedStations', 'excludedDevices', 'compatStreamDevices', 'clipDevices']) {
            const twins = fields.get(field) ?? [];
            expect(twins.map(({ panelHidden }) => panelHidden).sort(), field).to.deep.equal(['!_alive', '_alive']);
            const [running, stopped] = ['!_alive', '_alive'].map(hidden => twins.find(t => t.panelHidden === hidden)!);
            // chips without a delimiter store an array of strings, like the list does
            expect(stopped.schema, field).to.deep.include({ type: 'chips' });
            expect(stopped.schema, field).to.not.have.property('delimiter');
            expect(stopped.schema.label, field).to.equal(running.schema.label);
            expect(stopped.schema.help, field).to.equal(running.schema.help);
            expect(ioPackage.native[field], field).to.deep.equal([]);
        }
    });

    it('should not show any other setting twice', () => {
        const config = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const fields = new Map<string, Field[]>();
        collectFields(config, undefined, fields);
        const twice = [...fields].filter(([, found]) => found.length > 1).map(([attr]) => attr);
        expect(twice.sort()).to.deep.equal([
            'clipDevices',
            'compatStreamDevices',
            'excludedDevices',
            'keepConnectedStations',
        ]);
    });
});
