import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CLIP_DURATION, CLIP_KEEP } from './lib/clip';
import { DEVICE_CHOICES_COMMAND, parseDeviceChoiceRequest } from './lib/deviceChoices';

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

    it('should let admin pick every serial number list from the devices the instance knows', () => {
        const config = JSON.parse(readFileSync(join(__dirname, '..', 'admin', 'jsonConfig.json'), 'utf-8'));
        const fields: Record<string, unknown> = {};
        for (const tab of Object.values<{ items?: Record<string, unknown> }>(config.items)) {
            Object.assign(fields, tab.items);
        }
        for (const field of ['keepConnectedStations', 'excludedDevices', 'compatStreamDevices', 'clipDevices']) {
            expect(fields[field], field).to.deep.include({
                type: 'selectSendTo',
                command: DEVICE_CHOICES_COMMAND,
                multiple: true,
                data: { field },
            });
            expect(parseDeviceChoiceRequest({ field }), field).to.not.equal(undefined);
        }
    });
});
