/**
 * Device Manager of admin: one card per station and device of the instance. Cards are planned
 * from the objects (deviceCards.ts); actions write the existing command states unacknowledged, so
 * onStateChange runs them as for a write in the object tree. No state of its own.
 */
import * as I18n from '@iobroker/adapter-core/i18n';
import type { AdapterInstance } from '@iobroker/adapter-core';
import {
    DeviceManagement,
    type ActionContext,
    type ControlState,
    type DeviceAction,
    type DeviceControl,
    type DeviceDetails,
    type DeviceInfo,
    type DeviceLoadContext,
    type DeviceRefreshResponse,
    type ErrorResponse,
    type InstanceDetails,
    type JsonFormSchema,
} from '@iobroker/dm-utils';

import { guardOptions, planCards, type CardPlan, type ObjectEntry, type ObjectSnapshot } from './deviceCards';

/** What the device manager needs from the adapter besides the adapter API. */
export interface DeviceHost {
    /** The device lists are loaded from the eufy cloud, so a command can run. */
    cloudReady(): boolean;
    /** Livestreams start on demand: the player starts them itself. */
    onDemandStreams(): boolean;
    /** Player URL of a device, undefined without go2rtc. */
    playerUrlOf(serial: string): string | undefined;
    /** RTSP URL of a device, undefined without go2rtc. */
    rtspUrlOf(serial: string): string | undefined;
}

/**
 * Translated text of an admin/i18n key. Always call it with a string literal: the i18n test finds
 * the keys by scanning the calls of this function.
 *
 * @param key Key in admin/i18n
 * @returns The text in all languages
 */
export function ui(key: string): ioBroker.Translated {
    return I18n.getTranslatedObject(key);
}

const NONE: DeviceRefreshResponse<string> = { refresh: 'none' };
const FULL = { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 } as const;

function message(err: unknown): string {
    return (err instanceof Error ? err.message : String(err)) || 'unknown error';
}

type ViewRow = { id: string; value?: { common?: { name?: ioBroker.StringOrTranslated } } | null };

export class EusecDeviceManager extends DeviceManagement<AdapterInstance & DeviceHost> {
    protected getInstanceInfo(): InstanceDetails {
        return { apiVersion: 'v3' };
    }

    protected async loadDevices(context: DeviceLoadContext<string>): Promise<void> {
        let cards: CardPlan[] = [];
        try {
            cards = await this.plan();
        } catch (err) {
            this.log.warn(`Device manager: loading the devices failed: ${message(err)}`);
        }
        context.setTotalDevices(cards.length);
        for (const card of cards) {
            try {
                context.addDevice(await this.card(card));
            } catch (err) {
                this.log.warn(`Device manager: card of ${card.id} failed: ${message(err)}`);
                context.addDevice({ id: card.id, name: card.name, identifier: card.id });
            }
        }
    }

    /**
     * The details dialog. Always a schema: dm-gui renders the answer as a form. No `data`: a `name`
     * there would rename the card.
     *
     * @param id Card ID
     * @returns The schema
     */
    protected async getDeviceDetails(id: string): Promise<DeviceDetails<string>> {
        const items: JsonFormSchema['items'] = {};
        try {
            const card = (await this.plan()).find(entry => entry.id === id);
            if (!card) {
                items._error = { type: 'staticText', text: ui('deviceNotFound'), ...FULL };
                return { id, schema: { type: 'panel', items } };
            }
            items._name = { type: 'header', text: card.name, size: 4, ...FULL };
            const rows: [string, ioBroker.Translated, ioBroker.StringOrTranslated | undefined][] = [
                ['serial', ui('Serial number'), card.id],
                ['model', ui('Model'), await this.text(`${card.object}.model`)],
                ['hardware', ui('Hardware version'), await this.text(`${card.object}.hardware_version`)],
                ['software', ui('Software version'), await this.text(`${card.object}.software_version`)],
            ];
            if (card.homebase !== undefined) {
                rows.push(['homebase', ui('HomeBase'), this.plainText(card.homebase)]);
            }
            if (card.livestream) {
                rows.push(['player', ui('Player URL'), this.adapter.playerUrlOf(card.id)]);
                rows.push(['rtsp', ui('RTSP URL'), this.adapter.rtspUrlOf(card.id)]);
            }
            for (const [key, label, value] of rows) {
                items[key] = { type: 'staticInfo', label, data: value ?? '—', ...FULL };
            }
        } catch (err) {
            this.log.warn(`Device manager: details of ${id} failed: ${message(err)}`);
            items._error = { type: 'staticText', text: ui('commandFailed'), ...FULL };
        }
        return { id, schema: { type: 'panel', items } };
    }

    /** Reads the objects and plans the cards. */
    private async plan(): Promise<CardPlan[]> {
        const prefix = `${this.adapter.namespace}.`;
        const range = { startkey: prefix, endkey: `${prefix}\u9999` };
        const entry = (row: ViewRow): ObjectEntry => ({
            id: row.id.slice(prefix.length),
            name: row.value?.common?.name,
        });
        const [folders, devices, states] = await Promise.all([
            this.adapter.getObjectViewAsync('system', 'folder', range),
            this.adapter.getObjectViewAsync('system', 'device', range),
            this.adapter.getObjectViewAsync('system', 'state', range),
        ]);
        const snapshot: ObjectSnapshot = {
            folders: (folders.rows as ViewRow[]).map(entry),
            devices: (devices.rows as ViewRow[]).map(entry),
            states: new Set((states.rows as ViewRow[]).map(row => row.id.slice(prefix.length))),
        };
        return planCards(snapshot, this.adapter.onDemandStreams());
    }

    private full(id: string): string {
        return `${this.adapter.namespace}.${id}`;
    }

    private async card(card: CardPlan): Promise<DeviceInfo<string>> {
        const actions: DeviceAction<string>[] = [];
        const player = card.livestream ? this.adapter.playerUrlOf(card.id) : undefined;
        if (player) {
            actions.push({ id: 'player', icon: 'web', description: ui('Open player'), url: player });
        }
        const startStream = card.startStream;
        if (startStream) {
            actions.push({
                id: 'startStream',
                icon: 'play',
                description: ui('Start livestream'),
                handler: (_id, context) => this.write(context, startStream),
            });
        }
        const stopStream = card.stopStream;
        if (stopStream) {
            actions.push({
                id: 'stopStream',
                icon: 'stop',
                description: ui('Stop livestream'),
                handler: (_id, context) => this.write(context, stopStream),
            });
        }
        const reboot = card.reboot;
        if (reboot) {
            actions.push({
                id: 'reboot',
                icon: 'refresh',
                description: ui('Restart station'),
                confirmation: ui('restartConfirm'),
                handler: (_id, context) => this.write(context, reboot),
            });
        }

        const controls: DeviceControl<string>[] = [];
        const guardMode = card.guardMode;
        if (guardMode) {
            // Only a state has common.states; the union of all object types does not know it.
            const common = (await this.adapter.getObjectAsync(guardMode))?.common as
                | Partial<ioBroker.StateCommon>
                | undefined;
            const options = guardOptions(common?.states, common?.type);
            if (options.length > 0) {
                controls.push({
                    id: 'guardMode',
                    type: 'select',
                    label: ui('Guard mode'),
                    noTranslation: true,
                    stateId: this.full(guardMode),
                    state: (await this.adapter.getStateAsync(guardMode)) ?? undefined,
                    options,
                    handler: (_id, _control, value: ControlState) => this.control(guardMode, value),
                    getStateHandler: () => this.current(guardMode),
                });
            }
        }

        return {
            id: card.id,
            name: card.name,
            identifier: card.id,
            manufacturer: 'eufy',
            ...(card.model ? { model: { stateId: this.full(card.model) } } : {}),
            ...(card.picture ? { icon: { stateId: this.full(card.picture) } } : {}),
            status: {
                ...(card.connection
                    ? {
                          connection: {
                              stateId: this.full(card.connection),
                              mapping: { true: 'connected', false: 'disconnected' },
                          },
                      }
                    : {}),
                ...(card.battery ? { battery: { stateId: this.full(card.battery) } } : {}),
                ...(card.rssi ? { rssi: { stateId: this.full(card.rssi) } } : {}),
            },
            ...(card.group ? { group: card.group } : {}),
            hasDetails: true,
            actions,
            controls,
        };
    }

    /**
     * Runs a card action: writes the command state unacknowledged. Answers at once; the bound states
     * show whether it worked.
     *
     * @param context Action context of the GUI
     * @param id State ID without the namespace
     */
    private async write(context: ActionContext, id: string): Promise<DeviceRefreshResponse<string>> {
        try {
            if (!this.adapter.cloudReady()) {
                await context.showMessage(ui('notConnected'));
                return NONE;
            }
            await this.adapter.setStateAsync(id, { val: true, ack: false });
        } catch (err) {
            this.log.warn(`Device manager: writing ${id} failed: ${message(err)}`);
            await context.showMessage(ui('commandFailed')).catch(() => undefined);
        }
        return NONE;
    }

    private async control(id: string, value: ControlState): Promise<ioBroker.State | ErrorResponse> {
        try {
            if (!this.adapter.cloudReady()) {
                return this.failure(ui('notConnected'));
            }
            await this.adapter.setStateAsync(id, { val: value, ack: false });
            return (await this.adapter.getStateAsync(id)) ?? this.failure(ui('noValue'));
        } catch (err) {
            this.log.warn(`Device manager: writing ${id} failed: ${message(err)}`);
            return this.failure(ui('commandFailed'));
        }
    }

    private async current(id: string): Promise<ioBroker.State | ErrorResponse> {
        try {
            return (await this.adapter.getStateAsync(id)) ?? this.failure(ui('noValue'));
        } catch (err) {
            this.log.warn(`Device manager: reading ${id} failed: ${message(err)}`);
            return this.failure(ui('commandFailed'));
        }
    }

    private async text(id: string): Promise<string | undefined> {
        const val = (await this.adapter.getStateAsync(id))?.val;
        return val === null || val === undefined || val === '' ? undefined : String(val);
    }

    /** A name as plain text: the system language, else English, else the first non-empty text. */
    private plainText(value: ioBroker.StringOrTranslated): string {
        if (typeof value === 'string') {
            return value;
        }
        const texts = value as Record<string, string | undefined>;
        return (
            [texts[this.adapter.language ?? 'en'], texts.en, ...Object.values(texts)].find(
                text => typeof text === 'string' && text.trim(),
            ) ?? ''
        );
    }

    /** An error answer for a control, in the system language: dm-gui shows a plain text there. */
    private failure(text: ioBroker.Translated): ErrorResponse {
        return { error: { code: 1, message: text[this.adapter.language ?? 'en'] ?? text.en } };
    }
}
