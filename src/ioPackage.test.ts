import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CLIP_DURATION, CLIP_KEEP } from './lib/clip';
import { DEVICE_CHOICES_COMMAND, parseDeviceChoiceRequest } from './lib/deviceChoices';
import { httpsPortProblem } from './lib/go2rtc';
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

    // The Device Manager tab renders the dm-gui-components that admin bundles; before 7.8.21 they
    // lack the card features the cards use.
    it('should require an admin with the Device Manager the cards need', () => {
        expect(ioPackage.common.globalDependencies).to.deep.include({ admin: '>=7.8.21' });
    });

    // admin lists only instances with this flag in its Device Manager (Drawer, ConfigManager).
    it('should announce the Device Manager to admin', () => {
        expect(ioPackage.common.supportedMessages).to.deep.include({ deviceManager: true, health: true });
    });

    it('should open the instance settings on the Device Manager tab', () => {
        const jsonConfig = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const [firstTab] = Object.values<{ items: Record<string, { type: string }> }>(jsonConfig.items);
        expect(Object.values(firstTab.items).map(item => item.type)).to.deep.equal(['deviceManager']);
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

    describe('https player', () => {
        const config = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const fields = config.items.liveTab.items;
        const native = ioPackage.native;
        const otherPorts = (data: Record<string, unknown>): unknown[] => [
            data.go2rtc_api_port,
            data.go2rtc_rtsp_port,
            data.go2rtc_srtp_port,
            data.go2rtc_webrtc_port,
        ];

        it('should ship a default https port that differs from the default go2rtc ports', () => {
            expect(native.go2rtc_https).to.equal(false);
            expect(native.go2rtc_https_port).to.equal(1985);
            expect(httpsPortProblem(native.go2rtc_https_port, otherPorts(native))).to.equal(undefined);
        });

        it('should offer the https port in admin within the limits the runtime enforces', () => {
            expect(fields.go2rtc_https_port).to.include({
                type: 'number',
                min: 1,
                max: 65535,
                validatorNoSaveOnError: true,
            });
            const valid = compileValidator(fields.go2rtc_https_port.validator);
            for (const port of [0, 1, 1984, 1985, 8554, 8443, 8555, 65535, 65536, 1.5, -1, NaN, '1985', '', null]) {
                const data = { ...native, go2rtc_https: true, go2rtc_https_port: port };
                const problem = httpsPortProblem(port, otherPorts(data));
                expect(!!valid(data), String(port)).to.equal(problem === undefined);
            }
            // with https off any port may be saved; the runtime does not use it then
            expect(valid({ ...native, go2rtc_https: false, go2rtc_https_port: 0 })).to.equal(true);
        });

        it('should ship the certificate defaults with the types the adapter configuration declares', () => {
            const declared = readFileSync(join(__dirname, 'lib', 'adapter-config.d.ts'), 'utf-8');
            for (const [key, type] of [
                ['go2rtc_https', 'boolean'],
                ['go2rtc_https_port', 'number'],
                ['certPublic', 'string'],
                ['certPrivate', 'string'],
                ['certChained', 'string'],
            ]) {
                expect(declared, key).to.match(new RegExp(`\\b${key}: ${type};`));
                expect(typeof native[key], key).to.equal(type);
            }
            // no certificate is chosen until the user picks one
            expect([native.certPublic, native.certPrivate, native.certChained]).to.deep.equal(['', '', '']);
            for (const [key, certType] of [
                ['certPublic', 'public'],
                ['certPrivate', 'private'],
                ['certChained', 'chained'],
            ]) {
                expect(fields[key], key).to.include({ type: 'certificate', certType });
            }
        });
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
