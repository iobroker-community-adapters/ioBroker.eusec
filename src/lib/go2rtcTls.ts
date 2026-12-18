/**
 * Certificate files for the https listener of go2rtc. They are files and not part of the go2rtc
 * configuration, because the adapter hands that configuration over on the command line
 * ("-config <JSON>"), where every user of the host can read it in the process list.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const CERT_FILE = 'go2rtc-cert.pem';
const KEY_FILE = 'go2rtc-key.pem';

/** Certificate, private key and chained certificates, as getCertificatesAsync() returns them. */
export interface TlsCertificates {
    cert: string;
    key: string;
    ca?: string;
}

/**
 * Writes the data into a new file only the owner can read and moves it over the target. Writing
 * into the target itself would put the key into a file that may still be readable by everyone,
 * until a chmod afterwards - and into every hard link of it.
 *
 * @param file Path of the file
 * @param data Content of the file
 */
const writePrivate = async (file: string, data: string): Promise<void> => {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
        // "wx" refuses an existing file, so the mode really applies.
        await fs.writeFile(temp, data, { mode: 0o600, flag: 'wx' });
        await fs.rename(temp, file);
    } catch (error) {
        await fs.rm(temp, { force: true });
        throw error;
    }
};

/**
 * Writes certificate and key into files only the owner can read. go2rtc reads a value without a
 * line break as a file path, so the paths must never contain one.
 *
 * @param dir Directory of the files, created when missing
 * @param certs The certificates; the chained ones are appended to the certificate
 * @returns The paths for api.tls_cert and api.tls_key
 */
export const writeTlsFiles = async (dir: string, certs: TlsCertificates): Promise<{ cert: string; key: string }> => {
    if (!certs.cert?.trim() || !certs.key?.trim()) {
        throw new Error('certificate or private key is empty');
    }
    await fs.mkdir(dir, { recursive: true });
    const files = { cert: path.join(dir, CERT_FILE), key: path.join(dir, KEY_FILE) };
    const chain = certs.ca?.trim() ? `${certs.cert.trimEnd()}\n${certs.ca.trim()}\n` : certs.cert;
    await writePrivate(files.key, certs.key);
    await writePrivate(files.cert, chain);
    return files;
};

/**
 * Removes the certificate files, so no private key stays on disk once https is switched off.
 *
 * @param dir Directory of the files
 */
export const removeTlsFiles = async (dir: string): Promise<void> => {
    await fs.rm(path.join(dir, CERT_FILE), { force: true });
    await fs.rm(path.join(dir, KEY_FILE), { force: true });
};
