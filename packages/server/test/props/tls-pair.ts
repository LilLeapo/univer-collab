/**
 * The servers a caller may give the transport, for the property files: plain HTTP, HTTPS and HTTP/2 allowing HTTP/1.1
 * (REQ-S150), listening on 127.0.0.1, and a connection to one that speaks HTTP/1.1 (TLS with ALPN http/1.1 for the two
 * secure kinds). Each test process uses a temporary, self-signed loopback certificate.
 */
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { createServer } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { createSecureServer } from 'node:http2';
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

import { KEY, CERT } from '../loopback-tls';
export { KEY, CERT };

export type Kind = 'http' | 'https' | 'h2';

/** A server of `kind`, not listening yet. */
export function serverOf(kind: Kind): Server {
    return (kind === 'http' ? createServer() : kind === 'https' ? createHttps({ key: KEY, cert: CERT }) : createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true })) as unknown as Server;
}

/** Makes `s` listen on 127.0.0.1, port 0; resolves with the port and a function that ends its connections and closes it. */
export async function listening(s: Server, kind: Kind): Promise<{ port: number; shut: () => Promise<void> }> {
    const sockets = new Set<Duplex>();
    s.on(kind === 'http' ? 'connection' : 'secureConnection', (x: Duplex) => void sockets.add(x));
    await new Promise<void>((r) => void s.listen(0, '127.0.0.1', r));
    return {
        port: (s.address() as { port: number }).port,
        shut: () =>
            new Promise<void>((r) => {
                for (const x of sockets) x.destroy();
                if (!s.listening) return r();
                s.close(() => r());
                setTimeout(r, 500).unref();
            }),
    };
}

/** A connection to a server of `kind` on `port`, speaking HTTP/1.1; `ready` is the event to write after. */
export function connectTo(kind: Kind, port: number): { sock: Duplex & { destroy(): void }; ready: string } {
    const sock = kind === 'http' ? connect(port, '127.0.0.1') : tlsConnect({ port, host: '127.0.0.1', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    return { sock, ready: kind === 'http' ? 'connect' : 'secureConnect' };
}
