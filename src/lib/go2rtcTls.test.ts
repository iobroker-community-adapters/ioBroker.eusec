import { expect } from 'chai';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { removeTlsFiles, writeTlsFiles } from './go2rtcTls';

const CERT = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
const CA = '-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----\n';
const KEY = '-----BEGIN PRIVATE KEY-----\nCCCC\n-----END PRIVATE KEY-----\n';
const posix = process.platform !== 'win32';

describe('go2rtcTls', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eusec-tls-'));
    });

    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it('should write certificate and key to files whose paths go2rtc reads as paths', async () => {
        const files = await writeTlsFiles(dir, { cert: CERT, key: KEY });
        // go2rtc takes a value with a line break as the PEM text itself, without as a file path.
        expect(files.cert).to.not.contain('\n');
        expect(files.key).to.not.contain('\n');
        expect(await fs.readFile(files.cert, 'utf8')).to.equal(CERT);
        expect(await fs.readFile(files.key, 'utf8')).to.equal(KEY);
    });

    it('should append the chained certificates after the certificate', async () => {
        const files = await writeTlsFiles(dir, { cert: CERT.trimEnd(), key: KEY, ca: CA });
        expect(await fs.readFile(files.cert, 'utf8')).to.equal(`${CERT}${CA}`);
    });

    it('should create the directory when it does not exist yet', async () => {
        const files = await writeTlsFiles(path.join(dir, 'missing'), { cert: CERT, key: KEY });
        expect(await fs.readFile(files.key, 'utf8')).to.equal(KEY);
    });

    (posix ? it : it.skip)('should make both files readable by the owner only, also when they existed', async () => {
        await fs.writeFile(path.join(dir, 'go2rtc-key.pem'), 'old', { mode: 0o644 });
        const files = await writeTlsFiles(dir, { cert: CERT, key: KEY });
        expect((await fs.stat(files.key)).mode & 0o777).to.equal(0o600);
        expect((await fs.stat(files.cert)).mode & 0o777).to.equal(0o600);
    });

    it('should not write the key into the file that existed, which others may be able to read', async () => {
        const key = path.join(dir, 'go2rtc-key.pem');
        await fs.writeFile(key, 'old', { mode: 0o644 });
        // A second name of the old file shows whether the key went into it.
        await fs.link(key, path.join(dir, 'old-name'));
        await writeTlsFiles(dir, { cert: CERT, key: KEY });
        expect(await fs.readFile(key, 'utf8')).to.equal(KEY);
        expect(await fs.readFile(path.join(dir, 'old-name'), 'utf8')).to.equal('old');
        expect((await fs.readdir(dir)).sort()).to.deep.equal(['go2rtc-cert.pem', 'go2rtc-key.pem', 'old-name']);
    });

    it('should fail and leave no temporary file when the key cannot be put in place', async () => {
        await fs.mkdir(path.join(dir, 'go2rtc-key.pem'));
        let error: unknown;
        try {
            await writeTlsFiles(dir, { cert: CERT, key: KEY });
        } catch (e) {
            error = e;
        }
        expect(error).to.be.instanceOf(Error);
        expect(await fs.readdir(dir)).to.deep.equal(['go2rtc-key.pem']);
    });

    for (const certs of [
        { cert: '', key: KEY },
        { cert: CERT, key: '' },
        { cert: '  \n', key: KEY },
        { cert: undefined, key: KEY },
    ]) {
        it(`should refuse to write an empty certificate or key ${JSON.stringify(certs)}`, async () => {
            let error: unknown;
            try {
                await writeTlsFiles(dir, certs as { cert: string; key: string });
            } catch (e) {
                error = e;
            }
            expect(error).to.be.instanceOf(Error);
            expect(await fs.readdir(dir)).to.deep.equal([]);
        });
    }

    it('should remove both files, and not fail when they are missing', async () => {
        await writeTlsFiles(dir, { cert: CERT, key: KEY });
        await removeTlsFiles(dir);
        expect(await fs.readdir(dir)).to.deep.equal([]);
        await removeTlsFiles(dir);
        await removeTlsFiles(path.join(dir, 'missing'));
    });
});
