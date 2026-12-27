import path from 'node:path';
import { CommandType } from 'eufy-security-client';

/**
 * Siren T8970 (type 21, #217). The library does not know the device. The eufy app sounds it with a
 * short alarm test of 5 to 6 seconds and stops it with a second command, which also ends an alarm
 * that an automation of the eufy app started on the siren. Both are confirmed by another project on
 * a HomeBase 2 (alaraun/python-eufy-home-security#255).
 *
 * Known limit: there is no known command for a longer alarm. The timed command of the cameras (1202)
 * is accepted by the station, but the siren stays silent.
 */
export const SIREN_TYPE = 21;
export const SIREN_ISSUE = 217;

/** The app's alarm test and its stop. */
export const SIREN_START = 1826;
export const SIREN_STOP = 1871;

/** Log lines per adapter run, so a chatty station cannot fill the log. */
const MAX_LINES = 300;
/** Longest part of a message that is logged, in bytes. */
const MAX_DATA = 64;

/**
 * Whether an entry of the device list, or the raw data of a device, is a siren.
 *
 * @param entry The entry
 */
export const isSiren = (entry: unknown): boolean =>
    (entry as { device_type?: unknown } | null | undefined)?.device_type === SIREN_TYPE;

/**
 * Builds the command for a siren in the form the eufy app sends it: the transaction is part of the
 * payload.
 *
 * @param account Admin user ID of the station
 * @param channel Channel of the siren
 * @param start true for the alarm test, false to stop
 * @param now Time in ms, the transaction
 */
export const buildSirenCommand = (
    account: string,
    channel: number,
    start: boolean,
    now = Date.now(),
): { commandType: CommandType; value: string; channel: number } => ({
    commandType: CommandType.CMD_SET_PAYLOAD,
    value: JSON.stringify({
        account_id: account,
        cmd: start ? SIREN_START : SIREN_STOP,
        mChannel: channel,
        mValue3: 0,
        payload: { transaction: `${now}` },
    }),
    channel,
});

/** A P2P message as the library hands it to its handlers. */
export interface SirenMessage {
    commandId: number;
    channel: number;
    signCode: number;
    type: number;
    data: Buffer;
}

// The key helpers are not exported by the package, so they are loaded from its build.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const p2pUtils = require(path.join(path.dirname(require.resolve('eufy-security-client')), 'p2p', 'utils.js')) as {
    decryptP2PData: (data: Buffer, key: Buffer) => Buffer;
    getP2PCommandEncryptionKey: (serial: string, p2pDid: string) => string;
};

/**
 * Collects what is needed to support the siren properly: its params and their changes, and what the
 * station reports on its channel. Nothing is logged without a siren.
 */
export class SirenLog {
    /** Station serial, then channel, to the name of the siren. */
    private readonly channels = new Map<string, Map<number, string>>();
    /** Siren serial to its params by type. */
    private readonly params = new Map<string, Map<number, string>>();
    private lines = 0;

    /**
     * @param log Writes one line
     */
    public constructor(private readonly log: (message: string) => void) {}

    /**
     * Takes a fetched device list.
     *
     * @param list The decrypted device list
     */
    public devices(list: unknown): void {
        for (const entry of Array.isArray(list) ? (list as Record<string, unknown>[]) : []) {
            if (!isSiren(entry)) {
                continue;
            }
            const station = String(entry.station_sn);
            const name = String(entry.device_name);
            if (typeof entry.device_channel === 'number') {
                const channels = this.channels.get(station) ?? new Map<number, string>();
                channels.set(entry.device_channel, name);
                this.channels.set(station, channels);
            }
            this.updateParams(entry, name);
        }
    }

    /**
     * Takes a command before it is sent.
     *
     * @param name Name of the siren
     * @param start Whether it is the alarm test
     * @param channel Channel of the siren
     */
    public command(name: string, start: boolean, channel: number): void {
        this.write(
            `Siren ${name}: sending ${start ? `alarm test (${SIREN_START})` : `stop (${SIREN_STOP})`} on channel ${channel}`,
        );
    }

    /**
     * Takes a P2P message: every one on the channel of a siren, and the alarm of the station (1201) on
     * any channel.
     *
     * @param station The station it came from
     * @param station.station_sn Serial number
     * @param station.p2p_did P2P ID
     * @param message The message as received
     * @param kind How the library classified it
     */
    public message(
        station: { station_sn: string; p2p_did: string } | undefined,
        message: SirenMessage,
        kind: 'result' | 'report',
    ): void {
        const channels = station && this.channels.get(station.station_sn);
        if (!station || !channels) {
            return;
        }
        const name = channels.get(message.channel);
        if (name === undefined && message.commandId !== (CommandType.CMD_SET_TONE_FILE as number)) {
            return;
        }
        let { data } = message;
        let encrypted = message.signCode > 0;
        // The library uses this key for reports only; results come with the key of the session.
        if (encrypted && kind === 'report' && data.length > 0 && data.length % 16 === 0) {
            data = p2pUtils.decryptP2PData(
                data,
                Buffer.from(p2pUtils.getP2PCommandEncryptionKey(station.station_sn, station.p2p_did)),
            );
            encrypted = false;
        }
        const values =
            !encrypted && data.length >= 8 ? ` values (${data.readUInt32LE(0)}, ${data.readUInt32LE(4)})` : '';
        this.write(
            `Siren ${name ?? '(station alarm)'}: ${kind} ${message.commandId} on channel ${message.channel}, type ${message.type}, sign ${message.signCode},` +
                `${values} data ${data.subarray(0, MAX_DATA).toString('hex')}${data.length > MAX_DATA ? '…' : ''}${encrypted ? ' (encrypted)' : ''}`,
        );
    }

    /**
     * Takes a push message.
     *
     * @param message The message from the library
     */
    public push(message: unknown): void {
        const { device_sn, type, event_type, msg_type, alarm_type } = (message ?? {}) as Record<string, unknown>;
        if (type !== SIREN_TYPE && !(typeof device_sn === 'string' && this.params.has(device_sn))) {
            return;
        }
        this.write(`Siren push: ${JSON.stringify({ type, event_type, msg_type, alarm_type })}`);
    }

    private updateParams(entry: Record<string, unknown>, name: string): void {
        const serial = String(entry.device_sn);
        const list = Array.isArray(entry.params) ? (entry.params as Record<string, unknown>[]) : [];
        const current = new Map(list.map(param => [Number(param?.param_type), String(param?.param_value)]));
        const previous = this.params.get(serial);
        this.params.set(serial, current);
        if (!previous) {
            this.write(
                `Parameters of ${name} (type ${SIREN_TYPE}, model ${String(entry.device_model)}, firmware ${String(entry.main_sw_version)}, ` +
                    `hardware ${String(entry.main_hw_version)}, channel ${String(entry.device_channel)}) - please post them in #${SIREN_ISSUE} ` +
                    `with serial numbers, IP addresses, WLAN names, keys and tokens replaced by xxx: ${JSON.stringify(Object.fromEntries(current))}`,
            );
            return;
        }
        for (const [type, value] of current) {
            if (previous.get(type) !== value) {
                this.write(
                    `Siren ${name}: parameter ${type} changed from ${previous.get(type) ?? 'nothing'} to ${value}`,
                );
            }
        }
    }

    private write(line: string): void {
        if (this.lines >= MAX_LINES) {
            return;
        }
        this.lines++;
        this.log(this.lines === MAX_LINES ? `${line} - further lines about the siren are not logged` : line);
    }
}
