import { expect } from 'chai';
import { DeviceType } from 'eufy-security-client';

import { canGetClip, livestreamBusyWith, type ClipDevice } from './clipDevices';

describe('clipDevices => livestreamBusyWith', () => {
    const device = (serial: string, hasLivestream: boolean, streaming: boolean): ClipDevice => ({
        serial,
        hasLivestream,
        streaming,
    });

    it('should name another device of the station that streams', () => {
        expect(livestreamBusyWith('A', [device('A', true, false), device('B', true, true)])).to.equal('B');
    });

    it('should not count a device without a livestream that the station reports as streaming', () => {
        // A sensor or the station itself, see commit 1dd25e7.
        expect(livestreamBusyWith('A', [device('A', true, false), device('STATION', false, true)])).to.equal(undefined);
    });

    it('should not count the device itself', () => {
        expect(livestreamBusyWith('A', [device('A', true, true)])).to.equal(undefined);
    });

    it('should report a free station for idle devices and an empty device list', () => {
        expect(livestreamBusyWith('A', [device('A', true, false), device('B', true, false)])).to.equal(undefined);
        expect(livestreamBusyWith('A', [])).to.equal(undefined);
        expect(livestreamBusyWith('', [device('B', false, true)])).to.equal(undefined);
    });
});

describe('clipDevices => canGetClip', () => {
    it('should give clips to every device with a livestream, whatever its station', () => {
        for (const stationType of [DeviceType.HB3, DeviceType.STATION, -1]) {
            expect(canGetClip({ hasLivestream: true, camera: true }, stationType), String(stationType)).to.equal(true);
            expect(canGetClip({ hasLivestream: true, camera: false }, stationType), String(stationType)).to.equal(true);
        }
    });

    it('should give clips to a camera without a livestream on a HomeBase 3', () => {
        // The HomeBase's recording, forum topic 85382 #109.
        expect(canGetClip({ hasLivestream: false, camera: true }, DeviceType.HB3)).to.equal(true);
    });

    it('should give no clips to a device without a livestream elsewhere or on an unknown station', () => {
        expect(canGetClip({ hasLivestream: false, camera: true }, DeviceType.STATION)).to.equal(false);
        expect(canGetClip({ hasLivestream: false, camera: true }, -1)).to.equal(false);
        expect(canGetClip({ hasLivestream: false, camera: true }, Number.NaN)).to.equal(false);
    });

    it('should give no clips to a device that is no camera, also on a HomeBase 3', () => {
        expect(canGetClip({ hasLivestream: false, camera: false }, DeviceType.HB3)).to.equal(false);
    });
});
