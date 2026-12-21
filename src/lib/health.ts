/**
 * Findings for the page "Health" of admin 8.4.0 and later, the answer to its message getHealth. A
 * finding is a condition: it is built from what the instance keeps in memory, without a request to
 * the eufy cloud, and it is gone as soon as it is no longer true. A lost connection is not reported
 * here, admin reports info.connection itself. Free of imports from the adapter, so it stays testable.
 */

import { GO2RTC_HEALTHY_RUNTIME } from './go2rtc';

/** Restarts of go2rtc in a row, each shorter than GO2RTC_HEALTHY_RUNTIME, from which it counts as failing. */
export const GO2RTC_FAILING_RESTARTS = 3;
/** Clients named in the finding about the https certificate; the rest are counted. */
export const REFUSED_CLIENTS_NAMED = 5;
/** A refusal of the https certificate counts for this long; later the client has accepted it or stopped asking. */
export const CERTIFICATE_REFUSED_WINDOW = 15 * 60 * 1000;

/**
 * @param lastRefusal Time of the last refusal per client
 * @param now Current time in ms
 * @returns The clients that refused within CERTIFICATE_REFUSED_WINDOW; a time in the future counts as recent
 */
export function recentlyRefused(lastRefusal: ReadonlyMap<string, number>, now: number): string[] {
    return [...lastRefusal].filter(([, time]) => now - time < CERTIFICATE_REFUSED_WINDOW).map(([client]) => client);
}

interface Text {
    en: string;
    de: string;
}

/** One finding as admin expects it in the answer to getHealth. */
export interface HealthFinding {
    /** Kind of finding; findings of one kind are shown together. */
    check:
        | 'credentialsMissing'
        | 'verificationPending'
        | 'go2rtcFailing'
        | 'onDemandUnavailable'
        | 'go2rtcUnavailable'
        | 'go2rtcBundled'
        | 'clipsWithoutGo2rtc'
        | 'certificateRefused';
    /** admin raises its notification "New errors in the system" for every error. */
    severity: 'error' | 'warning';
    /** Area of the score in admin. */
    lens: 'config' | 'running';
    /** Heading of the findings of this kind. */
    title: Text;
    /** What is wrong. */
    message: Text;
    /** Where it is repaired; the instance settings when not set. */
    link?: string;
}

/** What the instance keeps in memory about the conditions admin is told about. */
export interface HealthStatus {
    /** Namespace of the instance, e.g. eusec.0. */
    namespace: string;
    /** Username or password is empty in the instance settings. */
    credentialsMissing: boolean;
    /** The eufy cloud waits for a two-factor code or a captcha. */
    verification: 'code' | 'captcha' | undefined;
    /** The go2rtc binary: not looked for yet, none at all, the bundled 1.9.4, or the pinned release. */
    go2rtc: 'pending' | 'missing' | 'bundled' | 'current';
    /** Restarts of go2rtc since it last ran for GO2RTC_HEALTHY_RUNTIME. */
    go2rtcRestarts: number;
    /** How long the current go2rtc process runs (ms), undefined while none runs. */
    go2rtcRunningForMs: number | undefined;
    /** Why livestreams on demand could not start, undefined when they run or are switched off. */
    onDemandError: string | undefined;
    /** Clip devices are configured, but go2rtc is not available. */
    clipsWithoutGo2rtc: boolean;
    /** Clients that refused the certificate of the https player recently (see recentlyRefused). */
    refusedClients: string[];
}

const objectLink = (id: string): string => `#tab-objects/select/${id}`;

const clientList = (clients: string[], and: string, more: string): string => {
    const named = clients.slice(0, REFUSED_CLIENTS_NAMED).join(', ');
    const rest = clients.length - REFUSED_CLIENTS_NAMED;
    return rest > 0 ? `${named} ${and} ${rest} ${more}` : named;
};

/**
 * @param status What the instance keeps in memory
 * @returns The findings, errors first; empty when nothing is wrong
 */
export function healthFindings(status: HealthStatus): HealthFinding[] {
    if (status.credentialsMissing) {
        // The adapter does nothing else without a login, so nothing else can be wrong yet.
        return [
            {
                check: 'credentialsMissing',
                severity: 'error',
                lens: 'config',
                title: { en: 'No eufy login', de: 'Keine eufy-Anmeldung' },
                message: {
                    en: 'Username or password of the eufy account is missing in the instance settings. The adapter does nothing until both are entered.',
                    de: 'In den Instanz-Einstellungen fehlen Benutzername oder Passwort des eufy-Kontos. Der Adapter tut nichts, bis beides eingetragen ist.',
                },
            },
        ];
    }

    const findings: HealthFinding[] = [];

    if (status.verification === 'code') {
        findings.push({
            check: 'verificationPending',
            severity: 'error',
            lens: 'config',
            title: { en: 'eufy login waits for a verification', de: 'eufy-Anmeldung wartet auf eine Bestätigung' },
            message: {
                en: `The eufy cloud has sent a verification code by email. Enter it in the state ${status.namespace}.verify_code; until then the adapter loads no devices.`,
                de: `Die eufy-Cloud hat einen Bestätigungscode per E-Mail geschickt. Er gehört in den Datenpunkt ${status.namespace}.verify_code; bis dahin lädt der Adapter keine Geräte.`,
            },
            link: objectLink(`${status.namespace}.verify_code`),
        });
    } else if (status.verification === 'captcha') {
        findings.push({
            check: 'verificationPending',
            severity: 'error',
            lens: 'config',
            title: { en: 'eufy login waits for a verification', de: 'eufy-Anmeldung wartet auf eine Bestätigung' },
            message: {
                en: `The eufy cloud asks for a captcha. The picture is in the state ${status.namespace}.received_captcha_html; enter its characters in the state ${status.namespace}.captcha. Until then the adapter loads no devices.`,
                de: `Die eufy-Cloud verlangt ein Captcha. Das Bild steht im Datenpunkt ${status.namespace}.received_captcha_html, seine Zeichen gehören in den Datenpunkt ${status.namespace}.captcha. Bis dahin lädt der Adapter keine Geräte.`,
            },
            link: objectLink(`${status.namespace}.captcha`),
        });
    }

    // A missing go2rtc has nothing to restart; it gets its own finding below.
    if (
        status.go2rtc !== 'missing' &&
        status.go2rtcRestarts >= GO2RTC_FAILING_RESTARTS &&
        (status.go2rtcRunningForMs === undefined || status.go2rtcRunningForMs < GO2RTC_HEALTHY_RUNTIME)
    ) {
        findings.push({
            check: 'go2rtcFailing',
            severity: 'error',
            lens: 'running',
            title: { en: 'go2rtc keeps stopping', de: 'go2rtc beendet sich immer wieder' },
            message: {
                en: `go2rtc, which serves the livestreams, has stopped ${status.go2rtcRestarts} times in a row shortly after its start, so livestreams do not work. The log of the instance names the reason, often a port that another program already uses.`,
                de: `go2rtc, das die Livestreams ausliefert, hat sich ${status.go2rtcRestarts}-mal hintereinander kurz nach dem Start beendet, Livestreams funktionieren deshalb nicht. Das Log der Instanz nennt den Grund, oft einen Port, den schon ein anderes Programm belegt.`,
            },
        });
    }

    if (status.onDemandError) {
        findings.push({
            check: 'onDemandUnavailable',
            severity: 'error',
            lens: 'running',
            title: {
                en: 'Livestreams on demand are unavailable',
                de: 'Livestreams bei Bedarf sind nicht verfügbar',
            },
            message: {
                en: `The setting "Start livestreams on demand" is on, but could not start: ${status.onDemandError}. go2rtc gets no livestream until the adapter is restarted.`,
                de: `Die Einstellung "Livestreams bei Bedarf starten" ist an, konnte aber nicht starten: ${status.onDemandError}. go2rtc bekommt keinen Livestream, bis der Adapter neu gestartet wird.`,
            },
        });
    }

    if (status.go2rtc === 'missing') {
        findings.push({
            check: 'go2rtcUnavailable',
            severity: 'warning',
            lens: 'running',
            title: { en: 'No go2rtc on this host', de: 'Kein go2rtc auf diesem Host' },
            message: {
                en: 'There is no go2rtc for the system of this host, and it could not be downloaded. Livestreams, the player and clips from the livestream do not work; states and event pictures do.',
                de: 'Für das System dieses Hosts gibt es kein go2rtc, und es ließ sich nicht herunterladen. Livestreams, der Player und Clips aus dem Livestream funktionieren nicht; Datenpunkte und Ereignisbilder schon.',
            },
        });
    } else if (status.go2rtc === 'bundled') {
        findings.push({
            check: 'go2rtcBundled',
            severity: 'warning',
            lens: 'running',
            title: { en: 'Old go2rtc in use', de: 'Altes go2rtc in Verwendung' },
            message: {
                en: 'The current go2rtc could not be downloaded, so the adapter uses the bundled go2rtc 1.9.4. Its compatibility streams can stop answering until the adapter is restarted. The adapter tries the download again at its next start.',
                de: 'Das aktuelle go2rtc ließ sich nicht herunterladen, der Adapter verwendet deshalb das mitgelieferte go2rtc 1.9.4. Seine Kompatibilitäts-Streams können hängen bleiben, bis der Adapter neu gestartet wird. Der Adapter versucht den Download beim nächsten Start erneut.',
            },
        });
    }

    if (status.clipsWithoutGo2rtc) {
        findings.push({
            check: 'clipsWithoutGo2rtc',
            severity: 'warning',
            lens: 'config',
            title: { en: 'Event clips without go2rtc', de: 'Ereignis-Clips ohne go2rtc' },
            message: {
                en: 'Devices for event clips are configured, but clips from the livestream need go2rtc, which is not available on this host. Only cameras on a HomeBase 3 get clips, from the recording of the HomeBase.',
                de: 'Es sind Geräte für Ereignis-Clips eingestellt, Clips aus dem Livestream brauchen aber go2rtc, das auf diesem Host nicht verfügbar ist. Nur Kameras an einer HomeBase 3 bekommen Clips, aus der Aufnahme der HomeBase.',
            },
        });
    }

    if (status.refusedClients.length > 0) {
        findings.push({
            check: 'certificateRefused',
            severity: 'warning',
            lens: 'config',
            title: {
                en: 'Certificate of the https player refused',
                de: 'Zertifikat des https-Players abgelehnt',
            },
            message: {
                en: `These devices refused the certificate of the https player in the last 15 minutes: ${clientList(status.refusedClients, 'and', 'more')}. Open a player URL once in the browser of each device and accept the certificate, or choose a certificate the devices trust.`,
                de: `Diese Geräte haben in den letzten 15 Minuten das Zertifikat des https-Players abgelehnt: ${clientList(status.refusedClients, 'und', 'weitere')}. Abhilfe: auf jedem Gerät einmal eine Player-URL im Browser öffnen und das Zertifikat akzeptieren, oder ein Zertifikat wählen, dem die Geräte vertrauen.`,
            },
        });
    }

    return findings;
}
