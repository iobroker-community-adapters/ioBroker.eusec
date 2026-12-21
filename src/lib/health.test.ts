import { expect } from 'chai';

import { GO2RTC_HEALTHY_RUNTIME } from './go2rtc';
import {
    CERTIFICATE_REFUSED_WINDOW,
    GO2RTC_FAILING_RESTARTS,
    healthFindings,
    recentlyRefused,
    REFUSED_CLIENTS_NAMED,
    type HealthStatus,
} from './health';

const healthy: HealthStatus = {
    namespace: 'eusec.0',
    credentialsMissing: false,
    verification: undefined,
    go2rtc: 'current',
    go2rtcRestarts: 0,
    go2rtcRunningForMs: GO2RTC_HEALTHY_RUNTIME,
    onDemandError: undefined,
    clipsWithoutGo2rtc: false,
    refusedClients: [],
};

const checks = (status: Partial<HealthStatus>): string[] =>
    healthFindings({ ...healthy, ...status }).map(finding => finding.check);

describe('health => healthFindings', () => {
    it('should report nothing for a healthy instance', () => {
        expect(healthFindings(healthy)).to.deep.equal([]);
    });

    it('should report only the missing login when username or password is empty', () => {
        const findings = healthFindings({
            ...healthy,
            credentialsMissing: true,
            go2rtc: 'missing',
            refusedClients: ['192.168.1.5'],
        });
        expect(findings.map(finding => finding.check)).to.deep.equal(['credentialsMissing']);
        expect(findings[0]).to.include({ severity: 'error', lens: 'config' });
        expect(findings[0].link).to.equal(undefined);
    });

    it('should link a pending verification code to its state', () => {
        const [finding] = healthFindings({ ...healthy, verification: 'code' });
        expect(finding).to.include({
            check: 'verificationPending',
            severity: 'error',
            lens: 'config',
            link: '#tab-objects/select/eusec.0.verify_code',
        });
    });

    it('should link a pending captcha to its state and name the picture', () => {
        const [finding] = healthFindings({ ...healthy, verification: 'captcha' });
        expect(finding).to.include({ check: 'verificationPending', link: '#tab-objects/select/eusec.0.captcha' });
        expect(finding.message.en).to.contain('eusec.0.received_captcha_html');
    });

    it('should report nothing about go2rtc while the adapter has not looked for it yet', () => {
        expect(checks({ go2rtc: 'pending', go2rtcRunningForMs: undefined })).to.deep.equal([]);
    });

    it('should warn when go2rtc is missing and not report it as failing', () => {
        const findings = healthFindings({
            ...healthy,
            go2rtc: 'missing',
            go2rtcRestarts: GO2RTC_FAILING_RESTARTS,
            go2rtcRunningForMs: undefined,
        });
        expect(findings.map(finding => finding.check)).to.deep.equal(['go2rtcUnavailable']);
        expect(findings[0]).to.include({ severity: 'warning', lens: 'running' });
    });

    it('should warn when only the bundled go2rtc is available', () => {
        expect(checks({ go2rtc: 'bundled' })).to.deep.equal(['go2rtcBundled']);
    });

    it('should report go2rtc as failing from the configured number of restarts on', () => {
        expect(checks({ go2rtcRestarts: GO2RTC_FAILING_RESTARTS - 1, go2rtcRunningForMs: undefined })).to.deep.equal(
            [],
        );
        expect(checks({ go2rtcRestarts: GO2RTC_FAILING_RESTARTS, go2rtcRunningForMs: undefined })).to.deep.equal([
            'go2rtcFailing',
        ]);
    });

    it('should report go2rtc as failing while it runs shorter than the healthy runtime', () => {
        expect(
            checks({ go2rtcRestarts: GO2RTC_FAILING_RESTARTS, go2rtcRunningForMs: GO2RTC_HEALTHY_RUNTIME - 1 }),
        ).to.deep.equal(['go2rtcFailing']);
    });

    it('should no longer report go2rtc as failing once it has run for the healthy runtime', () => {
        expect(
            checks({ go2rtcRestarts: GO2RTC_FAILING_RESTARTS + 5, go2rtcRunningForMs: GO2RTC_HEALTHY_RUNTIME }),
        ).to.deep.equal([]);
    });

    it('should report livestreams on demand that could not start, with the reason', () => {
        const [finding] = healthFindings({ ...healthy, onDemandError: 'listen EADDRINUSE: address already in use' });
        expect(finding).to.include({ check: 'onDemandUnavailable', severity: 'error', lens: 'running' });
        expect(finding.message.de).to.contain('EADDRINUSE');
    });

    it('should report nothing for an empty on demand error', () => {
        expect(checks({ onDemandError: '' })).to.deep.equal([]);
    });

    it('should warn when clips are configured without go2rtc', () => {
        expect(checks({ go2rtc: 'missing', clipsWithoutGo2rtc: true })).to.deep.equal([
            'go2rtcUnavailable',
            'clipsWithoutGo2rtc',
        ]);
    });

    it('should name every client that refused the certificate in one finding', () => {
        const findings = healthFindings({ ...healthy, refusedClients: ['192.168.1.5', 'fe80::1'] });
        expect(findings).to.have.length(1);
        expect(findings[0]).to.include({ check: 'certificateRefused', severity: 'warning', lens: 'config' });
        expect(findings[0].message.en).to.contain('192.168.1.5, fe80::1.');
    });

    it('should name only the first clients and count the rest', () => {
        const clients = Array.from({ length: REFUSED_CLIENTS_NAMED + 3 }, (_, index) => `10.0.0.${index}`);
        const [finding] = healthFindings({ ...healthy, refusedClients: clients });
        expect(finding.message.en).to.contain(`10.0.0.${REFUSED_CLIENTS_NAMED - 1} and 3 more.`);
        expect(finding.message.en).not.to.contain(`10.0.0.${REFUSED_CLIENTS_NAMED},`);
        expect(finding.message.de).to.contain('und 3 weitere.');
    });

    it('should report errors before warnings and give every finding English and German texts', () => {
        const findings = healthFindings({
            ...healthy,
            verification: 'code',
            go2rtc: 'bundled',
            go2rtcRestarts: GO2RTC_FAILING_RESTARTS,
            go2rtcRunningForMs: 0,
            onDemandError: 'boom',
            clipsWithoutGo2rtc: true,
            refusedClients: ['192.168.1.5'],
        });
        expect(findings.map(finding => finding.check)).to.deep.equal([
            'verificationPending',
            'go2rtcFailing',
            'onDemandUnavailable',
            'go2rtcBundled',
            'clipsWithoutGo2rtc',
            'certificateRefused',
        ]);
        for (const finding of findings) {
            for (const text of [finding.title, finding.message]) {
                expect(text.en, finding.check).to.be.a('string').and.not.equal('');
                expect(text.de, finding.check).to.be.a('string').and.not.equal('');
            }
        }
    });
});

describe('health => recentlyRefused', () => {
    const now = 10_000_000;
    const refused = (...times: number[]): Map<string, number> =>
        new Map(times.map((time, index) => [`client${index}`, time]));

    it('should report a refusal one millisecond inside the window', () => {
        expect(recentlyRefused(refused(now - CERTIFICATE_REFUSED_WINDOW + 1), now)).to.deep.equal(['client0']);
    });

    it('should not report a refusal exactly at the window', () => {
        expect(recentlyRefused(refused(now - CERTIFICATE_REFUSED_WINDOW), now)).to.deep.equal([]);
    });

    it('should report only the recent clients', () => {
        expect(recentlyRefused(refused(now - 1000, now - CERTIFICATE_REFUSED_WINDOW - 1), now)).to.deep.equal([
            'client0',
        ]);
    });

    it('should report nothing for an empty map', () => {
        expect(recentlyRefused(new Map(), now)).to.deep.equal([]);
    });

    it('should report a refusal in the future (clock jump)', () => {
        expect(recentlyRefused(refused(now + 60_000), now)).to.deep.equal(['client0']);
    });
});
