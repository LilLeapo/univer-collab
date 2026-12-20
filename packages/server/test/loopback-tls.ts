import { execFileSync } from 'node:child_process';

// Generate credentials for this test process only. OpenSSL writes both PEM blocks to stdout.
const pem = execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout', '-', '-out', '-',
], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const certStart = pem.indexOf('-----BEGIN CERTIFICATE-----');
if (certStart <= 0) throw new Error('OpenSSL did not return a key followed by a certificate');
export const KEY = pem.slice(0, certStart);
export const CERT = pem.slice(certStart);
