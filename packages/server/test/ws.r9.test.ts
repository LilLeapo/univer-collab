/**
 * Round 9 of the transport review (spec 06 §7, REQ-S68, REQ-S87 to REQ-S89, REQ-S98 to REQ-S100, LIM-52; findings
 * R9SB-1, R9SB-2, R9SB-3, R9SB-4, doubt QB5): an upgrade emitted again by the caller, a server whose `emit` cannot be
 * replaced, the dispatcher's functions of closed transports under a wrapper that comes and goes; and what the
 * reviewer's mutants of ws.ts showed untested. Real loopback sockets.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { WebSocket } from 'ws';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let keys = 0;
const hello = (key = `k${keys++}`) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
const hub = () => new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });

/** an HTTP server of the caller, listening; its sockets are destroyed and it is closed after the test */
async function callersServer(): Promise<{ http: Server; port: number }> {
    const http = createServer();
    const sockets = new Set<Duplex>();
    http.on('connection', (s) => {
        sockets.add(s);
        s.once('close', () => sockets.delete(s));
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        http.closeAllConnections();
        http.close(() => r());
    }));
    return { http, port: (http.address() as { port: number }).port };
}

/** what uncaught exceptions reach the process during the test, instead of ending the run */
function uncaught(): unknown[] {
    const others = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    const got: unknown[] = [];
    process.on('uncaughtException', (e) => void got.push(e));
    cleanup.push(() => {
        process.removeAllListeners('uncaughtException');
        for (const l of others) process.on('uncaughtException', l);
    });
    return got;
}

/** how an attempt to connect to `path` ends: the type of the hub's first frame, 'refused <status>', 'closed <code>' or 'error: ...' */
function tryPath(port: number, path: string, timeout = 1500): Promise<string> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { handshakeTimeout: timeout });
        cleanup.push(() => ws.terminate());
        let done = false;
        const end = (s: string) => {
            if (done) return;
            done = true;
            ws.terminate();
            resolve(s);
        };
        ws.once('open', () => ws.send(hello()));
        ws.once('message', (d) => end((JSON.parse(d.toString()) as { type: string }).type));
        ws.once('unexpected-response', (_req, res) => {
            res.resume();
            end(`refused ${res.statusCode}`);
        });
        ws.once('close', (code) => end(`closed ${code}`));
        ws.once('error', (e) => end(`error: ${e.message}`));
    });
}

const upgradeRequest = (target: string) =>
    `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

/** an upgrade request on a bare TCP socket: everything the server sends until it ends the socket or `ms` pass */
function rawUpgrade(port: number, target: string, ms = 600): Promise<{ text: string; ended: boolean }> {
    return new Promise((resolve) => {
        const s = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        let text = '';
        let ended = false;
        s.on('data', (d) => (text += d.toString('latin1')));
        s.on('end', () => (ended = true));
        s.on('error', () => (ended = true));
        s.on('close', () => (ended = true));
        s.write(upgradeRequest(target));
        setTimeout(() => {
            s.destroy();
            resolve({ text, ended });
        }, ms);
    });
}

describe('R9SB-1 / REQ-S98: an upgrade the dispatcher left to the caller\'s listeners and that they emit again is dispatched again', () => {
    it('R9SB-1 / REQ-S98 / REQ-S87: a caller\'s listener on server A that hands what A does not serve on to server B (B.emit) reaches the transport of B', async () => {
        const a = await callersServer();
        const b = await callersServer();
        const ta = await serveWebSocket(hub(), { server: a.http, path: '/a' });
        cleanup.push(() => ta.close());
        const tb = await serveWebSocket(hub(), { server: b.http, path: '/b' });
        cleanup.push(() => tb.close());
        a.http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => void b.http.emit('upgrade', req, socket, head));
        expect(await tryPath(b.port, '/b')).toBe('welcome');
        expect(await tryPath(a.port, '/a')).toBe('welcome');
        expect(await tryPath(a.port, '/b')).toBe('welcome');
    });

    for (const how of ['on', 'prepend', 'later'] as const) {
        const said = how === 'on'
            ? 'added with on (after the dispatcher\'s listener)'
            : how === 'prepend'
                ? 'put before the dispatcher\'s listener with prependListener (QB5)'
                : 'that emits it again once the first emit has returned (setImmediate)';
        it(`R9SB-1 / REQ-S98 / QB5 / REQ-S87: a caller's listener ${said} that takes /api off the path and emits the upgrade again on the same server: the transport on /ws serves it, once`, async () => {
            const { http, port } = await callersServer();
            const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
            cleanup.push(() => t.close());
            let rewrites = 0;
            const rewrite = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
                if (!req.url?.startsWith('/api/')) return;
                rewrites++;
                req.url = req.url.slice('/api'.length);
                if (how === 'later') setImmediate(() => http.emit('upgrade', req, socket, head));
                else http.emit('upgrade', req, socket, head);
            };
            if (how === 'prepend') http.prependListener('upgrade', rewrite);
            else http.on('upgrade', rewrite);
            const seen: string[] = [];
            http.on('upgrade', (req: IncomingMessage) => void seen.push(req.url ?? ''));
            expect(await tryPath(port, '/ws')).toBe('welcome');
            expect(seen).toEqual([]);
            expect(await tryPath(port, '/api/ws')).toBe('welcome');
            expect(rewrites).toBe(1);
            expect(t.connections).toBe(1);
            // the first emit went on to the caller's listeners (the path rewritten by then); the one emitted again was the transport's alone
            expect(seen).toEqual(['/ws']);
        });
    }

    it('R9SB-1 / REQ-S98 / REQ-S89: a caller\'s once listener that takes /api off the path and, once the first emit has returned, hands the upgrade to the emit it kept from before the transport (past the dispatcher\'s function): the dispatcher\'s listener, the only one left, serves it', async () => {
        const { http, port } = await callersServer();
        const kept = http.emit;
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        http.once('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            req.url = (req.url ?? '').replace(/^\/api/, '');
            setImmediate(() => Reflect.apply(kept, http, ['upgrade', req, socket, head]));
        });
        expect(await tryPath(port, '/api/ws')).toBe('welcome');
        expect(t.connections).toBe(1);
    });

    it('R9SB-1 / REQ-S98 / REQ-S89: with two functions of the same dispatcher in the server\'s emit (it was put on again above a wrapper), an upgrade the caller takes reaches its listener once, and one a transport claims is served', async () => {
        const { http, port } = await callersServer();
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        const errors: string[] = [];
        const t2 = await serveWebSocket(hub(), { server: http, path: '/ws2', onError: (_u, m) => void errors.push(m) });
        cleanup.push(() => t2.close());
        const dispatcher = http.emit;
        http.emit = function (this: unknown, ...a: unknown[]) {
            return Reflect.apply(dispatcher, this, a) as boolean;
        } as typeof http.emit;
        let seen = 0;
        http.on('upgrade', (_req: IncomingMessage, socket: Duplex) => {
            seen++;
            socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        });
        // an upgrade that does not pass through the server's emit: the dispatcher is put on again, above the wrapper
        const proto = Object.getPrototypeOf(http) as { emit: typeof http.emit };
        const fake = { url: '/elsewhere', headers: {} } as IncomingMessage;
        const sock = { end: () => {}, destroy: () => {}, on: () => sock, once: () => sock } as unknown as Duplex;
        proto.emit.call(http, 'upgrade', fake, sock, Buffer.alloc(0));
        expect(errors).toHaveLength(1);
        seen = 0;
        expect(await tryPath(port, '/zzz')).toBe('refused 404');
        expect(seen).toBe(1);
        expect(await tryPath(port, '/ws')).toBe('welcome');
        expect(seen).toBe(1);
    });
});

describe('R9SB-2 / REQ-S99: a serveWebSocket that throws leaves nothing behind', () => {
    it('R9SB-2 / REQ-S99 / REQ-S87: on a server whose emit cannot be replaced, serveWebSocket throws, and so does the next one; no listener is left, an upgrade is not an exception', async () => {
        const { http, port } = await callersServer();
        const got = uncaught();
        Object.defineProperty(http, 'emit', { value: http.emit, writable: false, configurable: false });
        expect(() => serveWebSocket(hub(), { server: http, path: '/a' })).toThrow(TypeError);
        expect(http.listenerCount('upgrade')).toBe(0);
        expect(() => serveWebSocket(hub(), { server: http, path: '/b' })).toThrow(TypeError);
        expect(http.listenerCount('upgrade')).toBe(0);
        // without an 'upgrade' listener Node takes it for a request, which this server leaves unanswered
        const r = await rawUpgrade(port, '/b', 300);
        await sleep(50);
        expect(r.text).toBe('');
        expect(got).toEqual([]);
    });
});

describe('R9SB-3 / REQ-S100: the dispatcher\'s function of a closed transport, put back as the server\'s emit by somebody else', () => {
    for (const before of ['the prototype\'s', 'an emit of the caller\'s own'] as const) {
        it(`R9SB-3 / REQ-S100 / REQ-S89: a monitor that wraps the server's emit while a transport is open and puts back what it saw after the transport closed, 200 times: the next transport skips what the closed ones left, and when it is closed the server's emit is ${before} again`, async () => {
            const http = createServer();
            const proto = (Object.getPrototypeOf(http) as { emit: typeof http.emit }).emit;
            let mine: typeof http.emit | undefined;
            const events: string[] = [];
            if (before !== 'the prototype\'s') {
                mine = function (this: unknown, ev: string | symbol, ...a: unknown[]) {
                    events.push(String(ev));
                    return Reflect.apply(proto, this, [ev, ...a]) as boolean;
                } as typeof http.emit;
                http.emit = mine;
            }
            const h0 = hub();
            for (let i = 0; i < 200; i++) {
                const t = await serveWebSocket(h0, { server: http, path: '/ws' });
                const orig = http.emit;
                http.emit = function (this: unknown, ...a: unknown[]) {
                    return Reflect.apply(orig, this, a) as boolean;
                } as typeof http.emit;
                await t.close();
                http.emit = orig;
            }
            const t = await serveWebSocket(h0, { server: http, path: '/ws' });
            await t.close();
            expect(http.emit).toBe(mine ?? proto);
            expect(Object.prototype.hasOwnProperty.call(http, 'emit')).toBe(mine !== undefined);
            events.length = 0;
            http.emit('x-event');
            expect(events).toEqual(mine ? ['x-event'] : []);
        });
    }
});

describe('R9SB-4: what the reviewer\'s mutants of ws.ts showed untested', () => {
    it('R9SB-4 (W2, W22) / REQ-S87: the caller\'s own calls of server.emit(\'upgrade\', …) with arguments that are not an upgrade reach its listener as given, and nothing throws', async () => {
        const { http } = await callersServer();
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        const seen: unknown[][] = [];
        http.on('upgrade', (...a: unknown[]) => void seen.push(a));
        const sock = {} as Duplex;
        for (const args of [[], [null], ['x'], [undefined, sock], [{ url: '/other' }, sock, Buffer.alloc(0), 4, 5]] as unknown[][]) {
            seen.length = 0;
            expect(http.emit('upgrade', ...args), JSON.stringify(args)).toBe(true);
            expect(seen).toHaveLength(1);
            expect(seen[0]).toHaveLength(args.length);
            seen[0]!.forEach((x, i) => expect(x).toBe(args[i]));
        }
        const got: unknown[][] = [];
        http.on('x-event', (...a: unknown[]) => void got.push(a));
        expect(http.emit('x-event', 1, 2, 3, 4, 5)).toBe(true);
        expect(got).toEqual([[1, 2, 3, 4, 5]]);
        expect(http.emit('x-none')).toBe(false);
    });

    it('R9SB-4 (W1) / REQ-S87: for an upgrade the transport took, the server\'s emit returns true (what a wrapper above it sees)', async () => {
        const { http, port } = await callersServer();
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        const dispatcher = http.emit;
        const returns: boolean[] = [];
        http.emit = function (this: unknown, ev: string | symbol, ...a: unknown[]) {
            const r = Reflect.apply(dispatcher, this, [ev, ...a]) as boolean;
            if (ev === 'upgrade') returns.push(r);
            return r;
        } as typeof http.emit;
        expect(await tryPath(port, '/ws')).toBe('welcome');
        expect(await tryPath(port, '/zzz')).toBe('refused 400');
        expect(returns).toEqual([true, true]);
    });

    it('R9SB-4 (W10, W30) / REQ-S89: an emit the caller put on its server before the first transport is the server\'s emit again after the last one is closed', async () => {
        const http = createServer();
        const proto = (Object.getPrototypeOf(http) as { emit: typeof http.emit }).emit;
        const events: string[] = [];
        const mine = function (this: unknown, ev: string | symbol, ...a: unknown[]) {
            events.push(String(ev));
            return Reflect.apply(proto, this, [ev, ...a]) as boolean;
        } as typeof http.emit;
        http.emit = mine;
        const a = await serveWebSocket(hub(), { server: http, path: '/a' });
        const b = await serveWebSocket(hub(), { server: http, path: '/b' });
        await a.close();
        expect(http.emit).not.toBe(mine);
        await b.close();
        expect(http.emit).toBe(mine);
        events.length = 0;
        http.emit('x-event');
        expect(events).toEqual(['x-event']);
    });

    it('R9SB-4 (W7) / REQ-S68: the 400 for an upgrade nobody takes is the one written in REQ-S68: status line, then Connection: close', async () => {
        const { http, port } = await callersServer();
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        const r = await rawUpgrade(port, '/zzz');
        expect(r.text).toBe('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: 11\r\n\r\nBad Request');
        expect(r.ended).toBe(true);
    });

    it('R9SB-4 (W4) / REQ-S88 / REQ-S89: after the caller took every upgrade listener off the server and put one of its own on, a transport without a path is refused, and an upgrade no transport claims is the caller\'s', async () => {
        const { http, port } = await callersServer();
        const a = await serveWebSocket(hub(), { server: http, path: '/a' });
        cleanup.push(() => a.close());
        http.removeAllListeners('upgrade');
        const seen: string[] = [];
        http.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
            seen.push(req.url ?? '');
            socket.destroy();
        });
        expect(() => serveWebSocket(hub(), { server: http })).toThrow(RangeError);
        const r = await rawUpgrade(port, '/zzz', 300);
        expect(r.text).toBe('');
        expect(seen).toEqual(['/zzz']);
    });

    it('R9SB-4 (W16) / REQ-S88 / REQ-S30: an onError that throws when it is told, from inside the dispatch, that the caller\'s listeners see none of what the transport without a path takes: nothing reaches the process, the upgrade is served', async () => {
        const { http, port } = await callersServer();
        const got = uncaught();
        const reports: string[] = [];
        const t = await serveWebSocket(hub(), {
            server: http,
            onError: (_u, m) => {
                reports.push(m);
                throw new Error('boom');
            },
        });
        cleanup.push(() => t.close());
        http.on('upgrade', () => {});
        expect(await tryPath(port, '/x')).toBe('welcome');
        await sleep(50);
        expect(reports).toHaveLength(1);
        expect(got).toEqual([]);
    });

    it('R9SB-4 (W27) / REQ-S68: the path of a request is compared as it is: /WS is not /ws', async () => {
        const { http, port } = await callersServer();
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        expect(await tryPath(port, '/WS')).toBe('refused 400');
        expect(await tryPath(port, '/ws')).toBe('welcome');
    });
});
