import { expect } from 'chai';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as I18n from '@iobroker/adapter-core/i18n';
import type { AdapterInstance } from '@iobroker/adapter-core';
import type { ActionContext, DeviceDetails, DeviceInfo, DeviceLoadContext, MessageContext } from '@iobroker/dm-utils';

import { EusecDeviceManager, type DeviceHost } from './deviceManager';

const ADMIN = join(__dirname, '..', '..', 'admin');

before(() => I18n.init(ADMIN, 'en'));

const NS = 'eusec.0';

function state(val: ioBroker.StateValue, ack = true): ioBroker.State {
    return { val, ack, ts: 1, lc: 1, from: 'system.adapter.eusec.0', q: 0 };
}

type Obj = { type: string; common: Record<string, unknown> };

/** HomeBase T8010 with camera T8114; doorbell T8210 is its own station. */
function objects(): Record<string, Obj> {
    const st = (common: Record<string, unknown> = {}): Obj => ({ type: 'state', common });
    return {
        [`${NS}.T8010`]: { type: 'folder', common: { name: 'HomeBase' } },
        [`${NS}.T8010.station`]: { type: 'device', common: { name: 'station' } },
        [`${NS}.T8010.station.connection`]: st(),
        [`${NS}.T8010.station.guard_mode`]: st({ type: 'number', states: { 0: 'Away', 1: 'Home' } }),
        [`${NS}.T8010.station.reboot`]: st(),
        [`${NS}.T8010.station.model`]: st(),
        [`${NS}.T8010.cameras.T8114`]: { type: 'device', common: { name: 'Garden' } },
        [`${NS}.T8010.cameras.T8114.battery`]: st(),
        [`${NS}.T8010.cameras.T8114.wifi_rssi`]: st(),
        [`${NS}.T8010.cameras.T8114.picture_url`]: st(),
        [`${NS}.T8010.cameras.T8114.livestream`]: st(),
        [`${NS}.T8010.cameras.T8114.start_stream`]: st(),
        [`${NS}.T8010.cameras.T8114.stop_stream`]: st(),
        [`${NS}.T8010.cameras.T8114.model`]: st(),
        [`${NS}.T8010.cameras.T8114.software_version`]: st(),
        [`${NS}.T8210`]: { type: 'folder', common: { name: 'Doorbell' } },
        [`${NS}.T8210.station`]: { type: 'device', common: { name: 'station' } },
        [`${NS}.T8210.station.connection`]: st(),
        [`${NS}.T8210.station.reboot`]: st(),
        [`${NS}.T8210.cameras.T8210`]: { type: 'device', common: { name: 'Front door' } },
    };
}

class FakeHost implements DeviceHost {
    public readonly namespace = NS;
    public language = 'en';
    public objects = objects();
    public readonly states: Record<string, ioBroker.State> = {
        'T8010.station.guard_mode': state(1),
        'T8010.cameras.T8114.software_version': state('3.2.1'),
        'T8010.cameras.T8114.model': state('T8114'),
    };
    public readonly writes: { id: string; state: ioBroker.SettableState }[] = [];
    public readonly warns: string[] = [];
    public ready = true;
    public onDemand = false;
    public go2rtc = true;
    public failView = false;
    public failWrite = false;
    public failRead = false;
    public readonly log = {
        warn: (m: string): void => void this.warns.push(m),
        error: (): void => undefined,
        info: (): void => undefined,
        debug: (): void => undefined,
        silly: (): void => undefined,
        level: 'info',
    };
    public on(): void {}
    public cloudReady(): boolean {
        return this.ready;
    }
    public onDemandStreams(): boolean {
        return this.onDemand;
    }
    public playerUrlOf(serial: string): string | undefined {
        return this.go2rtc ? `http://host:1984/stream.html?src=${serial}` : undefined;
    }
    public rtspUrlOf(serial: string): string | undefined {
        return this.go2rtc ? `rtsp://host:8554/${serial}` : undefined;
    }
    public getObjectViewAsync(
        _design: string,
        type: string,
        params: { startkey: string; endkey: string },
    ): Promise<{ rows: { id: string; value: Obj }[] }> {
        if (this.failView) {
            return Promise.reject(new Error('db down'));
        }
        const rows = Object.entries(this.objects)
            .filter(([id, obj]) => obj.type === type && id >= params.startkey && id <= params.endkey)
            .map(([id, value]) => ({ id, value }));
        return Promise.resolve({ rows });
    }
    public getObjectAsync(id: string): Promise<Obj | undefined> {
        return Promise.resolve(this.objects[`${NS}.${id}`]);
    }
    public getStateAsync(id: string): Promise<ioBroker.State | null | undefined> {
        return this.failRead ? Promise.reject(new Error('db down')) : Promise.resolve(this.states[id]);
    }
    public setStateAsync(id: string, value: ioBroker.SettableState): Promise<string> {
        if (this.failWrite) {
            return Promise.reject(new Error('db down'));
        }
        this.writes.push({ id, state: value });
        this.states[id] = state(value.val as ioBroker.StateValue, value.ack ?? false);
        return Promise.resolve(id);
    }
}

interface Internals {
    loadDevices(context: DeviceLoadContext<string>): Promise<void>;
    getDeviceDetails(id: string): Promise<DeviceDetails<string>>;
}

function setup(): { host: FakeHost; dm: Internals } {
    const host = new FakeHost();
    const dm = new EusecDeviceManager(host as unknown as AdapterInstance & DeviceHost) as unknown as Internals;
    return { host, dm };
}

async function load(dm: Internals): Promise<{ total: number; cards: DeviceInfo<string>[] }> {
    const result = { total: -1, cards: [] as DeviceInfo<string>[] };
    await dm.loadDevices({
        addDevice: card => void result.cards.push(card),
        setTotalDevices: count => void (result.total = count),
    });
    return result;
}

function cardOf(cards: DeviceInfo<string>[], id: string): DeviceInfo<string> {
    const card = cards.find(entry => entry.id === id);
    expect(card, id).to.not.equal(undefined);
    return card!;
}

function fakeContext(): { ctx: ActionContext; shown: unknown[] } {
    const shown: unknown[] = [];
    const ctx = {
        showMessage: (text: unknown) => {
            shown.push(text);
            return Promise.resolve();
        },
        showConfirmation: () => Promise.resolve(true),
        showForm: () => Promise.reject(new Error('not used')),
        openProgress: () => Promise.reject(new Error('not used')),
    } satisfies ActionContext;
    return { ctx, shown };
}

type Handler = (id: string, ctx: ActionContext) => Promise<unknown>;
type ControlHandler = (id: string, control: string, value: unknown, ctx: MessageContext<string>) => Promise<unknown>;
type StateHandler = (id: string, control: string, ctx: MessageContext<string>) => Promise<unknown>;

function action(card: DeviceInfo<string>, id: string): { handler?: Handler; url?: unknown; confirmation?: unknown } {
    const found = (card.actions ?? []).find(entry => entry.id === id);
    expect(found, id).to.not.equal(undefined);
    return found as { handler?: Handler; url?: unknown; confirmation?: unknown };
}

function control(
    card: DeviceInfo<string>,
    id: string,
): { handler: ControlHandler; getStateHandler: StateHandler } & Record<string, unknown> {
    const found = (card.controls ?? []).find(entry => entry.id === id);
    expect(found, id).to.not.equal(undefined);
    return found as unknown as { handler: ControlHandler; getStateHandler: StateHandler } & Record<string, unknown>;
}

const noContext = {} as MessageContext<string>;

describe('deviceManager => cards', () => {
    it('should load one card per HomeBase and device', async () => {
        const { dm } = setup();
        const { total, cards } = await load(dm);
        expect(total).to.equal(3);
        expect(cards.map(card => card.id)).to.deep.equal(['T8010', 'T8114', 'T8210']);
    });

    it('should bind the status of a camera and group it under its HomeBase', async () => {
        const { dm } = setup();
        const camera = cardOf((await load(dm)).cards, 'T8114');
        expect(camera.status).to.deep.equal({
            connection: {
                stateId: `${NS}.T8010.station.connection`,
                mapping: { true: 'connected', false: 'disconnected' },
            },
            battery: { stateId: `${NS}.T8010.cameras.T8114.battery` },
            rssi: { stateId: `${NS}.T8010.cameras.T8114.wifi_rssi` },
        });
        expect(camera.icon).to.deep.equal({ stateId: `${NS}.T8010.cameras.T8114.picture_url` });
        expect(camera.model).to.deep.equal({ stateId: `${NS}.T8010.cameras.T8114.model` });
        expect(camera.group).to.deep.equal({ key: 'T8010', name: 'HomeBase' });
        expect(camera.identifier).to.equal('T8114');
        expect(camera.hasDetails).to.equal(true);
    });

    it('should offer player, start and stop on a camera in push mode', async () => {
        const { dm } = setup();
        const camera = cardOf((await load(dm)).cards, 'T8114');
        expect((camera.actions ?? []).map(entry => entry.id)).to.deep.equal(['player', 'startStream', 'stopStream']);
        expect(action(camera, 'player').url).to.equal('http://host:1984/stream.html?src=T8114');
    });

    it('should offer only the player when livestreams start on demand', async () => {
        const { host, dm } = setup();
        host.onDemand = true;
        const camera = cardOf((await load(dm)).cards, 'T8114');
        expect((camera.actions ?? []).map(entry => entry.id)).to.deep.equal(['player']);
    });

    it('should offer no player without go2rtc', async () => {
        const { host, dm } = setup();
        host.go2rtc = false;
        const camera = cardOf((await load(dm)).cards, 'T8114');
        expect((camera.actions ?? []).map(entry => entry.id)).to.deep.equal(['startStream', 'stopStream']);
    });

    it('should give the HomeBase a guard mode select and a restart with confirmation', async () => {
        const { dm } = setup();
        const homebase = cardOf((await load(dm)).cards, 'T8010');
        const guard = control(homebase, 'guardMode');
        expect(guard).to.include({ type: 'select', stateId: `${NS}.T8010.station.guard_mode` });
        expect(guard.options).to.deep.equal([
            { label: 'Away', value: 0 },
            { label: 'Home', value: 1 },
        ]);
        expect((guard.state as ioBroker.State).val).to.equal(1);
        expect(action(homebase, 'reboot').confirmation).to.deep.include({
            en: 'Restart the station now? It and its cameras are offline for a few minutes.',
        });
    });

    it('should leave out the guard mode select when the state has no options', async () => {
        const { host, dm } = setup();
        host.objects[`${NS}.T8010.station.guard_mode`].common.states = undefined;
        const homebase = cardOf((await load(dm)).cards, 'T8010');
        expect(homebase.controls ?? []).to.deep.equal([]);
    });

    it('should give a device that is its own station the restart of its station', async () => {
        const { dm } = setup();
        const doorbell = cardOf((await load(dm)).cards, 'T8210');
        expect((doorbell.actions ?? []).map(entry => entry.id)).to.deep.equal(['reboot']);
        expect(doorbell.group).to.equal(undefined);
    });

    it('should load no cards and warn when the objects cannot be read', async () => {
        const { host, dm } = setup();
        host.failView = true;
        const { total, cards } = await load(dm);
        expect(total).to.equal(0);
        expect(cards).to.deep.equal([]);
        expect(host.warns[0]).to.contain('loading the devices failed');
    });
});

describe('deviceManager => actions', () => {
    it('should write the command state unacknowledged and show nothing', async () => {
        const { host, dm } = setup();
        const camera = cardOf((await load(dm)).cards, 'T8114');
        const { ctx, shown } = fakeContext();
        expect(await action(camera, 'startStream').handler!('T8114', ctx)).to.deep.equal({ refresh: 'none' });
        expect(host.writes).to.deep.equal([
            { id: 'T8010.cameras.T8114.start_stream', state: { val: true, ack: false } },
        ]);
        expect(shown).to.deep.equal([]);
    });

    it('should restart the station through its reboot state', async () => {
        const { host, dm } = setup();
        const homebase = cardOf((await load(dm)).cards, 'T8010');
        await action(homebase, 'reboot').handler!('T8010', fakeContext().ctx);
        expect(host.writes).to.deep.equal([{ id: 'T8010.station.reboot', state: { val: true, ack: false } }]);
    });

    it('should refuse while the device lists are not loaded from the cloud', async () => {
        const { host, dm } = setup();
        const camera = cardOf((await load(dm)).cards, 'T8114');
        host.ready = false;
        const { ctx, shown } = fakeContext();
        expect(await action(camera, 'stopStream').handler!('T8114', ctx)).to.deep.equal({ refresh: 'none' });
        expect(host.writes).to.deep.equal([]);
        expect(shown).to.have.length(1);
        expect(shown[0]).to.deep.include({
            en: 'The adapter is not connected to the eufy cloud yet. Try again once the devices are loaded.',
        });
    });

    it('should answer and warn when the write fails', async () => {
        const { host, dm } = setup();
        const camera = cardOf((await load(dm)).cards, 'T8114');
        host.failWrite = true;
        const { ctx, shown } = fakeContext();
        expect(await action(camera, 'startStream').handler!('T8114', ctx)).to.deep.equal({ refresh: 'none' });
        expect(host.warns[0]).to.contain('start_stream');
        expect(shown[0]).to.deep.include({
            en: 'The command could not be sent. The log of the instance names the reason.',
        });
    });
});

describe('deviceManager => guard mode control', () => {
    it('should write the chosen mode unacknowledged and answer the written state', async () => {
        const { host, dm } = setup();
        const guard = control(cardOf((await load(dm)).cards, 'T8010'), 'guardMode');
        const answer = await guard.handler('T8010', 'guardMode', 0, noContext);
        expect(host.writes).to.deep.equal([{ id: 'T8010.station.guard_mode', state: { val: 0, ack: false } }]);
        expect(answer).to.deep.include({ val: 0, ack: false });
    });

    it('should answer an error while the device lists are not loaded', async () => {
        const { host, dm } = setup();
        const guard = control(cardOf((await load(dm)).cards, 'T8010'), 'guardMode');
        host.ready = false;
        expect(await guard.handler('T8010', 'guardMode', 0, noContext)).to.deep.equal({
            error: {
                code: 1,
                message: 'The adapter is not connected to the eufy cloud yet. Try again once the devices are loaded.',
            },
        });
        expect(host.writes).to.deep.equal([]);
    });

    it('should answer the current state when the GUI asks for it', async () => {
        const { dm } = setup();
        const guard = control(cardOf((await load(dm)).cards, 'T8010'), 'guardMode');
        expect(await guard.getStateHandler('T8010', 'guardMode', noContext)).to.deep.include({ val: 1 });
    });

    it('should answer an error when the state cannot be read', async () => {
        const { host, dm } = setup();
        const guard = control(cardOf((await load(dm)).cards, 'T8010'), 'guardMode');
        host.failRead = true;
        expect(await guard.getStateHandler('T8010', 'guardMode', noContext)).to.have.property('error');
        expect(host.warns[0]).to.contain('guard_mode');
    });
});

describe('deviceManager => details', () => {
    const items = (details: DeviceDetails<string>): Record<string, Record<string, unknown>> =>
        details.schema.items as Record<string, Record<string, unknown>>;

    it('should show serial, versions, HomeBase and URLs of a camera', async () => {
        const { dm } = setup();
        const shown = items(await dm.getDeviceDetails('T8114'));
        expect(shown.serial.data).to.equal('T8114');
        expect(shown.model.data).to.equal('T8114');
        expect(shown.hardware.data).to.equal('—');
        expect(shown.software.data).to.equal('3.2.1');
        expect(shown.homebase.data).to.equal('HomeBase');
        expect(shown.player.data).to.equal('http://host:1984/stream.html?src=T8114');
        expect(shown.rtsp.data).to.equal('rtsp://host:8554/T8114');
    });

    it('should show the HomeBase name as text when the folder name is translated', async () => {
        const { host, dm } = setup();
        host.objects[`${NS}.T8010`].common.name = { en: 'Home', de: 'Zuhause', fr: '' };
        expect(items(await dm.getDeviceDetails('T8114')).homebase.data).to.equal('Home');
        host.language = 'de';
        expect(items(await dm.getDeviceDetails('T8114')).homebase.data).to.equal('Zuhause');
        host.language = 'fr';
        expect(items(await dm.getDeviceDetails('T8114')).homebase.data).to.equal('Home');
        host.objects[`${NS}.T8010`].common.name = { fr: '', es: 'Casa' };
        expect(items(await dm.getDeviceDetails('T8114')).homebase.data).to.equal('Casa');
    });

    it('should show no HomeBase and no URLs for a HomeBase', async () => {
        const { dm } = setup();
        const shown = items(await dm.getDeviceDetails('T8010'));
        expect(shown.serial.data).to.equal('T8010');
        expect(shown).to.not.have.property('homebase');
        expect(shown).to.not.have.property('player');
    });

    it('should say so for an unknown device', async () => {
        const { dm } = setup();
        const shown = items(await dm.getDeviceDetails('NOPE'));
        expect(shown._error.text).to.deep.include({ en: 'The device was not found. Reload the device list.' });
    });

    it('should answer a schema with the error when reading fails', async () => {
        const { host, dm } = setup();
        host.failView = true;
        const shown = items(await dm.getDeviceDetails('T8114'));
        expect(shown._error.text).to.deep.include({
            en: 'The command could not be sent. The log of the instance names the reason.',
        });
    });
});

describe('deviceManager => i18n', () => {
    it('should have every key of the device manager in every language', () => {
        const source = readFileSync(join(__dirname, 'deviceManager.ts'), 'utf8');
        const keys = [...source.matchAll(/\bui\('([^']+)'\)/g)].map(match => match[1]);
        expect(keys.length).to.be.greaterThan(10);
        for (const file of readdirSync(join(ADMIN, 'i18n')).filter(name => name.endsWith('.json'))) {
            const texts = JSON.parse(readFileSync(join(ADMIN, 'i18n', file), 'utf8')) as Record<string, string>;
            for (const key of keys) {
                expect(texts[key], `${file}: ${key}`).to.be.a('string').and.not.equal('');
            }
        }
    });
});
