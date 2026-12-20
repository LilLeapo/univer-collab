/**
 * Round 18 of the transport review (06 §7: REQ-S183, REQ-S68, REQ-S87, REQ-S112 point 3, REQ-S118, REQ-S136 point 1,
 * REQ-S150, REQ-S159; 10 LIM-52, LIM-172; findings R18SB-2, R18SB-4, R18SB-7 (B's WX5); B's QB2).
 *
 * - R18SB-2 (REQ-S183): a request with an `Upgrade` header that is not a WebSocket upgrade a transport serves (`curl
 *   --http2` sends `Upgrade: h2c`; `Upgrade: TLS/1.0`) is, on the caller's server, what it is without the transports: Node
 *   takes it for an upgrade only when its `shouldUpgradeCallback` says so, which the dispatcher answers as Node would
 *   without its own 'upgrade' listener. Plain HTTP, HTTPS, and HTTP/1.1 on an HTTP/2 server that allows it; with the
 *   caller's own 'upgrade' listeners and its own `shouldUpgradeCallback`; a real `curl --http2`.
 * - R18SB-4 (REQ-S136 point 1): the dispatcher's 417 has the bytes of Node's own: HTTP/1.1 `writeHead(417)` and `end()`
 *   (an empty chunked body), the HTTP/2 compatibility layer `statusCode = 417` and `end()` (the head ends the stream).
 * - R18SB-7 (REQ-S112 point 3, REQ-S118): an upgrade whose listeners cannot be counted, through a closed dispatcher, is
 *   taken for heard: no life is given to it (B's kb4).
 */
import type { Duplex } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as h2connect, createSecureServer, type ServerHttp2Stream } from 'node:http2';
import { createServer as createHttps } from 'node:https';
import { connect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

import { KEY, CERT } from './loopback-tls';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
const hub = () => {
    const h = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
    cleanup.push(() => h.close());
    return h;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** a server listening on a free port of 127.0.0.1; every connection it had is destroyed at the end (an upgrade nobody ends, LIM-52) */
async function listening(given: unknown): Promise<number> {
    const server = given as Server;
    const sockets = new Set<Duplex>();
    server.on('connection', (s: Duplex) => void sockets.add(s));
    await new Promise<void>((r) => void server.listen(0, '127.0.0.1', r));
    cleanup.push(
        () =>
            new Promise<void>((r) => {
                for (const s of sockets) s.destroy();
                server.close(() => r());
                setTimeout(r, 500).unref();
            }),
    );
    return (server.address() as { port: number }).port;
}

/** one request on a connection of its own (TLS with ALPN http/1.1 for `tls`): the first line of the answer, or '' when the server ended the connection without one */
function ask(port: number, text: string, tls = false): Promise<string> {
    return new Promise((resolve) => {
        const sock: Socket = tls ? tlsConnect({ port, host: '127.0.0.1', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] }) : connect(port, '127.0.0.1');
        let buf = '';
        const done = () => {
            clearTimeout(timer);
            sock.destroy();
            resolve(buf.split('\r\n')[0]!);
        };
        const timer = setTimeout(done, 2000);
        sock.on('data', (d) => {
            buf += d.toString('latin1');
            if (buf.includes('\r\n')) done();
        });
        sock.on('error', () => {});
        sock.on('close', done);
        sock.once(tls ? 'secureConnect' : 'connect', () => void sock.write(text));
    });
}

const H2C = 'GET /index HTTP/1.1\r\nHost: x\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAoAAAAAIAAAAA\r\n\r\n';
const H2C_WS = 'GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAoAAAAAIAAAAA\r\n\r\n';
const TLS10 = 'GET /index HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: TLS/1.0\r\n\r\n';
const PLAIN = 'GET /index HTTP/1.1\r\nHost: x\r\n\r\n';
const websocket = (target: string, name = 'websocket') => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: ${name}\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
const REQUESTS: Record<string, string> = { h2c: H2C, 'TLS/1.0': TLS10, plain: PLAIN, 'websocket /ws': websocket('/ws'), 'WebSocket /ws': websocket('/ws', 'WebSocket'), 'websocket /other': websocket('/other') };

const OK = 'HTTP/1.1 200 OK';
const SWITCHING = 'HTTP/1.1 101 Switching Protocols';
const BAD = 'HTTP/1.1 400 Bad Request';
const TEAPOT = "HTTP/1.1 418 I'm a teapot";

type Kind = 'http' | 'https' | 'http2 allowHTTP1';
/** the caller's server of `kind`, which answers every request it is given with a page */
function server(kind: Kind): Server {
    const page = (_q: unknown, r: ServerResponse) => void r.end('the page');
    if (kind === 'http') return createServer(page);
    if (kind === 'https') return createHttps({ key: KEY, cert: CERT }, page) as unknown as Server;
    const s = createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true });
    s.on('request', page as never);
    return s as unknown as Server;
}

/** what each request of `asked` gets from a server made by `make`, without a transport and with one on /ws */
async function both(make: () => Server, asked: Record<string, string>, tls: boolean): Promise<{ without: Record<string, string>; with: Record<string, string> }> {
    const out = { without: {} as Record<string, string>, with: {} as Record<string, string> };
    for (const withTransport of [false, true]) {
        const s = make();
        const port = await listening(s);
        const t = withTransport ? await serveWebSocket(hub(), { server: s, path: '/ws', idleTimeoutMs: 200, onError: () => {} }) : undefined;
        for (const [name, text] of Object.entries(asked)) out[withTransport ? 'with' : 'without'][name] = await ask(port, text, tls);
        await t?.close();
    }
    return out;
}

describe('R18SB-2 / REQ-S183, REQ-S68, REQ-S159: a request with an Upgrade header that is no WebSocket upgrade of a transport is what it is without the transports', () => {
    for (const kind of ['http', 'https', 'http2 allowHTTP1'] as const) {
        it(`${kind}, the caller's server answers requests and has no 'upgrade' listener (B's w3, w3c): h2c and TLS/1.0 get the page as without the transport; WebSocket upgrades to /ws are the transport's, to another path 400 (REQ-S68)`, async () => {
            const r = await both(() => server(kind), REQUESTS, kind !== 'http');
            expect(r).toEqual({
                without: { h2c: OK, 'TLS/1.0': OK, plain: OK, 'websocket /ws': OK, 'WebSocket /ws': OK, 'websocket /other': OK },
                with: { h2c: OK, 'TLS/1.0': OK, plain: OK, 'websocket /ws': SWITCHING, 'WebSocket /ws': SWITCHING, 'websocket /other': BAD },
            });
        });
    }

    const curl = spawnSync('curl', ['--version'], { stdio: 'ignore' }).status === 0;
    it.skipIf(!curl)('a real curl --http2 on plain HTTP (B\'s w3b): the page, with and without the transport', async () => {
        const got: string[] = [];
        for (const withTransport of [false, true]) {
            const s = server('http');
            const port = await listening(s);
            const t = withTransport ? await serveWebSocket(hub(), { server: s, path: '/ws', onError: () => {} }) : undefined;
            got.push(
                await new Promise<string>((resolve) => {
                    const c = spawn('curl', ['--http2', '-s', '-o', '/dev/null', '--max-time', '5', '-w', '%{http_code} %{http_version}', `http://127.0.0.1:${port}/index`], { stdio: ['ignore', 'pipe', 'ignore'] });
                    let out = '';
                    c.stdout.on('data', (d) => void (out += d));
                    c.on('close', (code) => resolve(`${out} (exit ${code})`));
                }),
            );
            await t?.close();
        }
        expect(got).toEqual(['200 1.1 (exit 0)', '200 1.1 (exit 0)']);
    });

    it('the caller has an \'upgrade\' listener of its own (it answers 418): every upgrade but the transport\'s path is the caller\'s, as without the transport; one for /ws is the transport\'s whatever it asks for (REQ-S68: by path)', async () => {
        const make = () => {
            const s = server('http');
            s.on('upgrade', (_q: IncomingMessage, socket: Duplex) => void socket.end(`${TEAPOT}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`));
            return s;
        };
        const r = await both(make, { h2c: H2C, 'h2c /ws': H2C_WS, 'TLS/1.0': TLS10, plain: PLAIN, 'websocket /ws': websocket('/ws'), 'websocket /other': websocket('/other') }, false);
        expect(r).toEqual({
            without: { h2c: TEAPOT, 'h2c /ws': TEAPOT, 'TLS/1.0': TEAPOT, plain: OK, 'websocket /ws': TEAPOT, 'websocket /other': TEAPOT },
            with: { h2c: TEAPOT, 'h2c /ws': BAD, 'TLS/1.0': TEAPOT, plain: OK, 'websocket /ws': SWITCHING, 'websocket /other': TEAPOT },
        });
    });

    it('the caller\'s own shouldUpgradeCallback (Node 24) and an \'upgrade\' listener: what it says is what Node does, as without the transport; a WebSocket upgrade to /ws is the transport\'s all the same', async () => {
        const make = () => {
            const s = createServer({ shouldUpgradeCallback: (req: IncomingMessage) => req.headers.upgrade === 'h2c-yes' } as never, (_q, r) => void r.end('the page'));
            s.on('upgrade', (_q: IncomingMessage, socket: Duplex) => void socket.end(`${TEAPOT}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`));
            return s;
        };
        const r = await both(make, { h2c: H2C, 'h2c-yes': H2C.replace('Upgrade: h2c', 'Upgrade: h2c-yes'), 'websocket /ws': websocket('/ws'), 'websocket /other': websocket('/other') }, false);
        expect(r).toEqual({
            without: { h2c: OK, 'h2c-yes': TEAPOT, 'websocket /ws': OK, 'websocket /other': OK },
            with: { h2c: OK, 'h2c-yes': TEAPOT, 'websocket /ws': SWITCHING, 'websocket /other': OK },
        });
    });

    it('LIM-172: the caller\'s own shouldUpgradeCallback that says yes, and no \'upgrade\' listener of the caller\'s: Node would destroy the socket (nobody to hand it to); with the transport it is the request it is otherwise', async () => {
        const make = () => createServer({ shouldUpgradeCallback: () => true } as never, (_q, r) => void r.end('the page'));
        const r = await both(make, { h2c: H2C, 'websocket /ws': websocket('/ws') }, false);
        expect(r).toEqual({ without: { h2c: '', 'websocket /ws': '' }, with: { h2c: OK, 'websocket /ws': SWITCHING } });
    });

    it('the server\'s own shouldUpgradeCallback is put back by the last close(), and only then; a transport\'s own server answers as ws\'s own does (400 to h2c, 426 to a request)', async () => {
        const s = server('http');
        const port = await listening(s);
        const own = (s as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback;
        const a = await serveWebSocket(hub(), { server: s, path: '/a', onError: () => {} });
        const b = await serveWebSocket(hub(), { server: s, path: '/b', onError: () => {} });
        const now = () => (s as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback;
        const dispatcher = now();
        expect([dispatcher === own, Object.hasOwn(s, 'shouldUpgradeCallback')]).toEqual([false, true]);
        await a.close();
        expect([now() === dispatcher, await ask(port, H2C)]).toEqual([true, OK]);
        await b.close();
        expect([now() === own, Object.hasOwn(s, 'shouldUpgradeCallback'), await ask(port, H2C), await ask(port, websocket('/b'))]).toEqual([true, true, OK, OK]);
        const t = await serveWebSocket(hub(), { port: 0, onError: () => {} });
        cleanup.push(() => t.close());
        expect([await ask(t.port, H2C), await ask(t.port, PLAIN), await ask(t.port, websocket('/anything'))]).toEqual([BAD, 'HTTP/1.1 426 Upgrade Required', SWITCHING]);
    });
});

describe('R18SB-4 / REQ-S136 point 1, REQ-S150: the dispatcher answers an Expect it does not know with Node\'s own bytes (B\'s w6, w6b)', () => {
    /** the raw answer to one request with `Expect: something-else`, its Date taken out */
    async function expect417(kind: 'http' | 'http2 allowHTTP1', withTransport: boolean): Promise<string> {
        const s = server(kind);
        const port = await listening(s);
        const t = withTransport ? await serveWebSocket(hub(), { server: s, path: '/ws', onError: () => {} }) : undefined;
        const got = await new Promise<string>((resolve) => {
            const sock: Socket = kind === 'http' ? connect(port, '127.0.0.1') : tlsConnect({ port, host: '127.0.0.1', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
            let buf = '';
            sock.on('data', (d) => void (buf += d.toString('latin1')));
            sock.on('error', () => {});
            sock.on('close', () => resolve(buf));
            sock.once(kind === 'http' ? 'connect' : 'secureConnect', () => void sock.write('GET /x HTTP/1.1\r\nHost: x\r\nExpect: something-else\r\nConnection: close\r\n\r\n'));
        });
        await t?.close();
        return got.replace(/Date: [^\r]*\r\n/g, '');
    }

    for (const kind of ['http', 'http2 allowHTTP1'] as const) {
        it(`HTTP/1.1 (${kind}): the same bytes with and without the transport: writeHead(417), end() (chunked, an empty body)`, async () => {
            const node = await expect417(kind, false);
            expect(node).toBe('HTTP/1.1 417 Expectation Failed\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n');
            expect(await expect417(kind, true)).toBe(node);
        });
    }

    it('HTTP/2 (a stream through the compatibility layer the caller\'s request listener built): 417, and the head ends the stream, with and without the transport (statusCode = 417, end())', async () => {
        const rows: string[] = [];
        for (const withTransport of [false, true]) {
            const s = createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true });
            s.on('request', (_q, r) => void r.end('the page'));
            const ended: unknown[] = [];
            // put first: sees the head the compatibility layer, or the dispatcher in it, sends
            s.prependListener('stream', (st: ServerHttp2Stream) => {
                const respond = st.respond;
                st.respond = function (this: ServerHttp2Stream, ...a: Parameters<ServerHttp2Stream['respond']>) {
                    ended.push(a[1]?.endStream);
                    return Reflect.apply(respond, this, a);
                } as ServerHttp2Stream['respond'];
            });
            const port = await listening(s);
            const t = withTransport ? await serveWebSocket(hub(), { server: s as never, path: '/ws', onError: () => {} }) : undefined;
            const c = h2connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
            const status = await new Promise<unknown>((resolve) => {
                const req = c.request({ ':path': '/x', expect: 'something-else' });
                let st: unknown;
                req.on('response', (h) => void (st = h[':status']));
                req.on('end', () => resolve(st));
                req.on('error', () => resolve('error'));
                req.resume();
                req.end();
            });
            c.close();
            await t?.close();
            rows.push(`${status} ${ended.join(',')}`);
        }
        expect(rows).toEqual(['417 true', '417 true']);
    });
});

describe('R18SB-7 / REQ-S112 point 3, REQ-S118 (B\'s WX5, kb4): an upgrade through a closed dispatcher whose listeners cannot be counted is taken for heard', () => {
    it('the last transport closed by a wrapper of the caller\'s above the dispatcher, and the server\'s listenerCount throwing then: no life is given (the socket is not ended), and close() settles', async () => {
        const s = createServer();
        const port = await listening(s);
        const t = await serveWebSocket(hub(), { server: s, path: '/ws', idleTimeoutMs: 100, onError: () => {} });
        const below = s.emit;
        let closing: Promise<void> | undefined;
        s.emit = function (this: unknown, event: string, ...a: unknown[]) {
            if (event === 'upgrade' && closing === undefined) {
                closing = t.close();
                s.listenerCount = () => {
                    throw new Error('listenerCount throws');
                };
            }
            return Reflect.apply(below, this, [event, ...a]) as boolean;
        } as typeof s.emit;
        const sock = connect(port, '127.0.0.1');
        let closed = false;
        sock.on('error', () => {});
        sock.on('close', () => void (closed = true));
        cleanup.push(() => void sock.destroy());
        await new Promise((r) => sock.once('connect', r));
        sock.write(websocket('/elsewhere'));
        // six periods of the transport that was closed
        await sleep(600);
        Reflect.deleteProperty(s, 'listenerCount');
        expect([closing === undefined, closed]).toEqual([false, false]);
        expect(await Promise.race([closing!.then(() => 'resolved'), sleep(1500).then(() => 'not settled')])).toBe('resolved');
    });
});
