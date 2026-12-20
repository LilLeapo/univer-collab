/**
 * Round 8 of the transport review (spec 06 §7, REQ-S31, REQ-S55, REQ-S68, REQ-S69, REQ-S87 to REQ-S89, LIM-52;
 * findings R8SB-1, R8SB-2, R8SB-3, R8SB-4, doubts QB3, QB4): the caller's own 'upgrade' listeners next to the
 * transports on one HTTP server, on real loopback sockets; and the protections the reviewer's mutants showed
 * untested.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';

/** every WebSocketServer the transport makes, to reach the sockets on the server's side */
const made = vi.hoisted(() => ({ wss: [] as import('ws').WebSocketServer[] }));
vi.mock('ws', async (original) => {
    const ws = await original<typeof import('ws')>();
    class Watched extends ws.WebSocketServer {
        constructor(...a: ConstructorParameters<typeof ws.WebSocketServer>) {
            super(...a);
            made.wss.push(this);
        }
    }
    return { ...ws, WebSocketServer: Watched };
});

const { Hub, MemoryStorage, serveWebSocket } = await import('../src/index');

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
        await sleep(5);
    }
}

let keys = 0;
const hello = (key = `k${keys++}`) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
const hub = (opts: Partial<ConstructorParameters<typeof Hub>[0]> = {}) => new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2), ...opts });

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
        // an upgrade left to a listener of the caller that does not answer stays open (QB4): ended here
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

/**
 * How an attempt to connect to `path` ends: the type of the first frame of the hub; 'caller-hello' when the caller's
 * endpoint answered and the connection then went on working (an echo came back: nobody else wrote on it);
 * 'refused <status>'; 'closed <code>'; or 'error: ...'.
 */
function tryPath(port: number, path: string): Promise<string> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { handshakeTimeout: 3000 });
        cleanup.push(() => ws.terminate());
        let done = false;
        const end = (s: string) => {
            if (done) return;
            done = true;
            ws.terminate();
            resolve(s);
        };
        ws.once('open', () => ws.send(hello()));
        ws.once('message', (d) => {
            const text = d.toString();
            if (text !== 'caller-hello') return end(text.startsWith('{') ? (JSON.parse(text) as { type: string }).type : text);
            ws.on('message', (e) => void (e.toString() === 'echo' && end(text)));
            ws.send('echo');
        });
        ws.once('unexpected-response', (_req, res) => {
            res.resume();
            end(`refused ${res.statusCode}`);
        });
        ws.once('close', (code) => end(`closed ${code}`));
        ws.once('error', (e) => end(`error: ${e.message}`));
    });
}

type How = 'on' | 'once' | 'prepend' | 'prependOnce';
type Tail = 'destroy' | 'end404' | 'ignore';

/**
 * The caller's own WebSocket endpoint on `/foo`, routed as the README of ws routes several endpoints on one server:
 * by the path, and with what the caller does to an upgrade for a path it does not know at the end (`else
 * socket.destroy()` in the README).
 */
function readmeEndpoint(http: Server, how: How, tail: Tail): void {
    const own = new WebSocketServer({ noServer: true });
    own.on('connection', (s) => {
        s.send('caller-hello');
        s.on('message', (d) => s.send(d.toString()));
    });
    const route = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const pathname = (req.url ?? '').split('?')[0];
        if (pathname === '/foo') own.handleUpgrade(req, socket, head, (s) => own.emit('connection', s, req));
        else if (tail === 'destroy') socket.destroy();
        else if (tail === 'end404') socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    };
    if (how === 'on') http.on('upgrade', route);
    else if (how === 'once') http.once('upgrade', route);
    else if (how === 'prepend') http.prependListener('upgrade', route);
    else http.prependOnceListener('upgrade', route);
    cleanup.push(() => void own.close());
}

/** a masked client frame (RFC 6455) */
function frame(opcode: number, payload: Buffer): Buffer {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n]) : Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 255]);
    const mask = Buffer.from([7, 1, 3, 9]);
    const body = Buffer.alloc(n);
    for (let i = 0; i < n; i++) body[i] = payload[i]! ^ mask[i & 3]!;
    return Buffer.concat([head, mask, body]);
}

const upgradeRequest = (target: string) =>
    `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

/** a WebSocket client on a bare TCP socket: the request target is sent as it is; frames can be sent as bytes */
async function rawClient(port: number, target: string) {
    const s = connect(port, '127.0.0.1');
    cleanup.push(() => void s.destroy());
    let buf = Buffer.alloc(0);
    let status = '';
    let ended = false;
    const texts: string[] = [];
    let close: { code: number; reason: string } | null = null;
    s.on('error', () => {});
    s.on('close', () => (ended = true));
    s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!status) {
            const i = buf.indexOf('\r\n\r\n');
            if (i < 0) return;
            status = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
            buf = buf.subarray(i + 4);
        }
        // server frames are not masked
        while (buf.length >= 2) {
            let len = buf[1]! & 0x7f;
            let at = 2;
            if (len === 126) {
                if (buf.length < 4) return;
                len = buf.readUInt16BE(2);
                at = 4;
            }
            if (buf.length < at + len) return;
            const opcode = buf[0]! & 15;
            const payload = buf.subarray(at, at + len);
            if (opcode === 1) texts.push(payload.toString());
            if (opcode === 8) close = { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString() };
            buf = buf.subarray(at + len);
        }
    });
    s.write(upgradeRequest(target));
    await until(() => status !== '' || ended, 'an answer to the upgrade');
    return { status: () => status, texts, closed: () => close, ended: () => ended, send: (b: Buffer) => void s.write(b) };
}

describe('R8SB-1 / REQ-S87: an upgrade a transport claims is handled by the transport alone; the caller\'s listeners keep the others', () => {
    for (const how of ['on', 'once', 'prepend', 'prependOnce'] as const) {
        for (const when of ['before', 'after'] as const) {
            for (const tail of ['destroy', 'end404', 'ignore'] as const) {
                it(`R8SB-1 / REQ-S87 / REQ-S68: a transport on /ws next to the caller's endpoint on /foo (${how}, ${when} the transport) that ${tail === 'ignore' ? 'ignores' : tail === 'end404' ? 'answers 404 to' : 'destroys'} the paths it does not know: both are served`, async () => {
                    const thrown = uncaught();
                    const { http, port } = await callersServer();
                    if (when === 'before') readmeEndpoint(http, how, tail);
                    const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
                    cleanup.push(() => h.close());
                    if (when === 'after') readmeEndpoint(http, how, tail);
                    // the transport's path first: a listener added with once is still there for its own path after it
                    expect(await tryPath(port, '/ws')).toBe('welcome');
                    expect(await tryPath(port, '/foo')).toBe('caller-hello');
                    if (how === 'on' || how === 'prepend') expect(await tryPath(port, '/ws?token=x')).toBe('welcome');
                    expect(thrown).toEqual([]);
                });
            }
        }
    }

    it('R8SB-1 / REQ-S87: the caller\'s listeners are not even called for an upgrade a transport claims, whatever their place among the listeners', async () => {
        const { http, port } = await callersServer();
        const seen: string[] = [];
        http.prependListener('upgrade', (req: IncomingMessage) => void seen.push(`first ${req.url}`));
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => h.close());
        http.prependListener('upgrade', (req: IncomingMessage) => void seen.push(`prepended after ${req.url}`));
        http.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
            seen.push(`last ${req.url}`);
            if (req.url === '/other') socket.destroy();
        });
        expect(await tryPath(port, '/ws')).toBe('welcome');
        expect(seen).toEqual([]);
        expect(await tryPath(port, '/other')).toMatch(/^(closed|error)/);
        expect(seen).toEqual(['prepended after /other', 'first /other', 'last /other']);
    });
});

describe('R8SB-2 / REQ-S88: a transport without a path next to the caller\'s own endpoint does not let a client end the process', () => {
    /** the caller's endpoint on /foo, as R8SB-2's probe has it: it hands its path to ws without looking at anything else */
    function fooEndpoint(http: Server, how: 'on' | 'once'): void {
        const own = new WebSocketServer({ noServer: true });
        own.on('connection', (s) => {
            s.send('caller-hello');
            s.on('message', (d) => s.send(d.toString()));
        });
        http[how]('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            if (req.url === '/foo') own.handleUpgrade(req, socket, head, (s) => own.emit('connection', s, req));
        });
        cleanup.push(() => void own.close());
    }

    it('R8SB-2 / REQ-S88 / LIM-52: on a server that has upgrade listeners of the caller already, a transport without a path is refused when it is made (a RangeError), and nothing of it is left on the server', async () => {
        const thrown = uncaught();
        const { http, port } = await callersServer();
        fooEndpoint(http, 'on');
        const before = made.wss.length;
        for (const path of [undefined, '']) {
            expect(() => serveWebSocket(hub(), { server: http, path }), String(path)).toThrow(/^serveWebSocket: a transport without a path takes every upgrade, and this server has 'upgrade' listeners of its own, which would see none of them \(REQ-S88, LIM-52\): give it a path$/);
            expect(() => serveWebSocket(hub(), { server: http, path })).toThrow(RangeError);
        }
        expect(made.wss.length).toBe(before);
        expect(http.listenerCount('upgrade')).toBe(1);
        expect(Object.prototype.hasOwnProperty.call(http, 'emit')).toBe(false);
        expect(await tryPath(port, '/foo')).toBe('caller-hello');
        // with a path, it is welcome
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => h.close());
        expect(await tryPath(port, '/ws')).toBe('welcome');
        expect(await tryPath(port, '/foo')).toBe('caller-hello');
        expect(thrown).toEqual([]);
    });

    for (const how of ['on', 'once'] as const) {
        it(`R8SB-2 / REQ-S88 / REQ-S87: the caller's endpoint added (${how}) after a transport without a path: a client of its path is the transport's, the process goes on, and onError is told once that the caller's listeners see none of the upgrades`, async () => {
            const thrown = uncaught();
            const { http, port } = await callersServer();
            const reports: unknown[][] = [];
            const h = await serveWebSocket(hub(), { server: http, onError: (...a) => void reports.push(a) });
            cleanup.push(() => h.close());
            fooEndpoint(http, how);
            expect(await tryPath(port, '/foo')).toBe('welcome');
            expect(await tryPath(port, '/bar')).toBe('welcome');
            expect(await tryPath(port, '/foo')).toBe('welcome');
            expect(thrown).toEqual([]);
            expect(reports).toEqual([[undefined, 'the transport without a path took an upgrade while its server has \'upgrade\' listeners of the caller\'s, which see none of the upgrades it takes (REQ-S88, LIM-52): give it a path', undefined]]);
        });
    }

    it('R8SB-2 / REQ-S88: without listeners of the caller, a transport without a path takes every upgrade and tells nobody anything', async () => {
        const { http, port } = await callersServer();
        const reports: unknown[][] = [];
        const h = await serveWebSocket(hub(), { server: http, onError: (...a) => void reports.push(a) });
        cleanup.push(() => h.close());
        expect(await tryPath(port, '/foo')).toBe('welcome');
        expect(await tryPath(port, '/')).toBe('welcome');
        expect(reports).toEqual([]);
    });
});

describe('R8SB-3 / REQ-S89: the dispatcher stays usable when the caller rearranges its server', () => {
    it('R8SB-3 / REQ-S89: after the caller takes every upgrade listener off its server, the next transport made on it puts the dispatcher back: it serves its path, and so does the one that was there', async () => {
        const { http, port } = await callersServer();
        const a = await serveWebSocket(hub(), { server: http, path: '/a' });
        cleanup.push(() => a.close());
        expect(await tryPath(port, '/a')).toBe('welcome');
        http.removeAllListeners('upgrade');
        const b = await serveWebSocket(hub(), { server: http, path: '/b' });
        cleanup.push(() => b.close());
        expect(await tryPath(port, '/b')).toBe('welcome');
        expect(await tryPath(port, '/a')).toBe('welcome');
        expect(http.listenerCount('upgrade')).toBe(1);
        await a.close();
        await b.close();
        expect(http.listenerCount('upgrade')).toBe(0);
        expect(Object.prototype.hasOwnProperty.call(http, 'emit')).toBe(false);
    });

    it('REQ-S89: an emit put back by somebody else (one taken before the transport) is noticed at the next upgrade: the dispatcher is put on again and every transport\'s onError is told; that upgrade is left to the caller\'s listeners, the next ones are the transport\'s', async () => {
        const thrown = uncaught();
        const { http, port } = await callersServer();
        const earlier = http.emit;
        const reports: unknown[][] = [];
        const h = await serveWebSocket(hub(), { server: http, path: '/ws', onError: (...a) => void reports.push(a) });
        cleanup.push(() => h.close());
        readmeEndpoint(http, 'on', 'destroy');
        http.emit = earlier;
        expect(await tryPath(port, '/ws')).toMatch(/^(closed|error)/);
        expect(reports).toEqual([[undefined, 'the \'upgrade\' events of this server no longer passed through the transports\' dispatcher (somebody put back an emit taken before it?): it is put on again (REQ-S89)', undefined]]);
        expect(await tryPath(port, '/ws')).toBe('welcome');
        expect(await tryPath(port, '/foo')).toBe('caller-hello');
        expect(reports).toHaveLength(1);
        expect(thrown).toEqual([]);
    });

    it('REQ-S89 / REQ-S87: the upgrade that shows such an emit is the caller\'s alone, also for a listener added with once that takes every path: the caller answers it, nothing is thrown; the next ones are the transport\'s', async () => {
        const thrown = uncaught();
        const { http, port } = await callersServer();
        const earlier = http.emit;
        const own = new WebSocketServer({ noServer: true });
        cleanup.push(() => void own.close());
        own.on('connection', (c) => {
            c.send('caller-hello');
            c.on('message', (d) => c.send(d.toString()));
        });
        // before the transport: the dispatcher's listener must still come first, so that this one is counted when it looks
        http.once('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => own.handleUpgrade(req, socket, head, (c) => own.emit('connection', c, req)));
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => h.close());
        http.emit = earlier;
        expect(await tryPath(port, '/ws')).toBe('caller-hello');
        expect(await tryPath(port, '/ws')).toBe('welcome');
        expect(thrown).toEqual([]);
    });

    it('REQ-S89: with nobody else listening, the upgrade that shows such an emit is handled by the dispatcher all the same: served when claimed, 400 when not', async () => {
        const { http, port } = await callersServer();
        const earlier = http.emit;
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => h.close());
        http.emit = earlier;
        expect(await tryPath(port, '/ws')).toBe('welcome');
        http.emit = earlier;
        expect(await tryPath(port, '/zzz')).toBe('refused 400');
    });

    it('REQ-S87 / REQ-S89: somebody who wraps the server\'s emit after the transport keeps working; the last close leaves that wrapper in place, which goes on passing every event, and a transport made later serves again', async () => {
        const { http, port } = await callersServer();
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        const below = http.emit;
        const counted: string[] = [];
        const theirs = function (this: Server, event: string | symbol, ...args: unknown[]) {
            if (event === 'upgrade') counted.push((args[0] as IncomingMessage).url!);
            return (below as (...a: unknown[]) => boolean).call(this, event, ...args);
        };
        http.emit = theirs as typeof http.emit;
        expect(await tryPath(port, '/ws')).toBe('welcome');
        await h.close();
        expect(http.emit).toBe(theirs);
        expect(http.listenerCount('upgrade')).toBe(0);
        // the dispatcher left under theirs answers nothing any more: an upgrade emitted now reaches nobody, as without the transport
        const socket = new PassThrough();
        const written: Buffer[] = [];
        socket.on('data', (d) => written.push(d));
        expect(http.emit('upgrade', { url: '/ws', headers: {} }, socket, Buffer.alloc(0))).toBe(false);
        await sleep(20);
        expect(written).toEqual([]);
        expect(counted).toEqual(['/ws', '/ws']);
        counted.length = 0;
        const again = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => again.close());
        readmeEndpoint(http, 'on', 'destroy');
        expect(await tryPath(port, '/ws')).toBe('welcome');
        expect(await tryPath(port, '/foo')).toBe('caller-hello');
        // the new transport's dispatcher is above theirs: its own upgrade does not reach them, the caller's does
        expect(counted).toEqual(['/foo']);
    });

    it('REQ-S87 / REQ-S68: when the last transport is closed, the server is as it was: its emit is its own again, no listener of the transports is left, an upgrade reaches only the caller', async () => {
        const { http, port } = await callersServer();
        const mine = (_req: IncomingMessage, socket: Duplex) => void socket.destroy();
        http.on('upgrade', mine);
        const one = await serveWebSocket(hub(), { server: http, path: '/one' });
        const two = await serveWebSocket(hub(), { server: http, path: '/two' });
        expect(Object.prototype.hasOwnProperty.call(http, 'emit')).toBe(true);
        await one.close();
        expect(await tryPath(port, '/two')).toBe('welcome');
        await two.close();
        expect(Object.prototype.hasOwnProperty.call(http, 'emit')).toBe(false);
        expect(http.listeners('upgrade')).toEqual([mine]);
        expect(await tryPath(port, '/two')).toMatch(/^(closed|error)/);
    });
});

describe('QB3 / REQ-S55: a path that no request can have is refused when the transport is made', () => {
    it('QB3 / REQ-S55: a path is a string that begins with / and has no ?; anything else (it would never be served) is a RangeError', async () => {
        const { http } = await callersServer();
        for (const bad of ['ws', '/ws?x=1', '?', '*', 5, {}, null]) {
            expect(() => serveWebSocket(hub(), { server: http, path: bad } as never), String(bad)).toThrow(/^serveWebSocket: path must be a string that begins with \/ and has no \?, got /);
            expect(() => serveWebSocket(hub(), { path: bad } as never)).toThrow(RangeError);
        }
        expect(http.listenerCount('upgrade')).toBe(0);
        const ok = await serveWebSocket(hub(), { server: http, path: '/ws/' });
        cleanup.push(() => ok.close());
    });
});

describe('R8SB-4: what the reviewer\'s mutants of ws.ts showed untested', () => {
    it('R8SB-4 (B2) / REQ-S68: a handle closed a second time, after another transport took its path, takes nothing away: a third transport on that path is refused, an unknown path is answered 400', async () => {
        const { http, port } = await callersServer();
        const a = await serveWebSocket(hub(), { server: http, path: '/a' });
        await a.close();
        const b = await serveWebSocket(hub(), { server: http, path: '/a' });
        cleanup.push(() => b.close());
        await a.close();
        expect(() => serveWebSocket(hub(), { server: http, path: '/a' })).toThrow(/^serveWebSocket: path "\/a" is served by another transport on this server$/);
        expect(await tryPath(port, '/zzz')).toBe('refused 400');
        expect(await tryPath(port, '/a')).toBe('welcome');
        expect(http.listenerCount('upgrade')).toBe(1);
    });

    it('R8SB-4 (B7) / REQ-S31: a path of \'\' is no path: the transport takes every upgrade no other transport takes, and a second one without a path is refused', async () => {
        const { http, port } = await callersServer();
        const a = await serveWebSocket(hub(), { server: http, path: '/a' });
        cleanup.push(() => a.close());
        const any = await serveWebSocket(hub(), { server: http, path: '' });
        cleanup.push(() => any.close());
        expect(await tryPath(port, '/anything')).toBe('welcome');
        expect([a.connections, any.connections]).toEqual([0, 1]);
        expect(() => serveWebSocket(hub(), { server: http })).toThrow(/^serveWebSocket: a transport without a path is attached to this server already$/);
    });

    it('R8SB-4 (B22) / REQ-S68: the path of a request ends at ? only: a request target with a # is not the path before it', async () => {
        const { http, port } = await callersServer();
        const a = await serveWebSocket(hub(), { server: http, path: '/a' });
        cleanup.push(() => a.close());
        expect((await rawClient(port, '/a#f')).status()).toBe('HTTP/1.1 400 Bad Request');
        expect((await rawClient(port, '/a?f')).status()).toBe('HTTP/1.1 101 Switching Protocols');
    });

    it('R8SB-4 (B8) / REQ-S68: after the 400, the socket is ended by the server, also when the client does not close its side', async () => {
        const { http, port } = await callersServer();
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => h.close());
        const s = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        cleanup.push(() => void s.destroy());
        let data = '';
        s.on('data', (d) => (data += d.toString('latin1')));
        s.on('error', () => {});
        s.write(upgradeRequest('/other'));
        await until(() => data.includes('\r\n\r\n'), 'the answer');
        expect(data.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request');
        const open = () => new Promise<number>((r) => http.getConnections((_e, c) => r(c)));
        for (let i = 0; i < 100 && (await open()) > 0; i++) await sleep(20);
        expect(await open()).toBe(0);
    });

    it('R8SB-4 (B9) / REQ-S68: an error of a socket that was answered 400 (its peer reset it) is handled: nothing is thrown, nothing reaches the process', async () => {
        const thrown = uncaught();
        const { http } = await callersServer();
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => h.close());
        const socket = new PassThrough();
        const written: Buffer[] = [];
        socket.on('data', (d) => written.push(d));
        http.emit('upgrade', { url: '/other', headers: {} }, socket, Buffer.alloc(0));
        expect(() => socket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
        await sleep(20);
        expect(Buffer.concat(written).toString()).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
        expect(thrown).toEqual([]);
    });

    it('R8SB-4 (B12) / REQ-S31: a frame ws refuses (a reserved opcode) ends that connection with 1002 and nothing reaches the process; another connection goes on', async () => {
        const thrown = uncaught();
        const h = await serveWebSocket(hub(), { port: 0 });
        cleanup.push(() => h.close());
        const bad = await rawClient(h.port, '/');
        const good = await rawClient(h.port, '/');
        bad.send(frame(3, Buffer.from('x')));
        await until(() => bad.closed() !== null || bad.ended(), 'the bad connection to end');
        good.send(frame(1, Buffer.from(hello())));
        await until(() => good.texts.length > 0, 'the welcome');
        await sleep(20);
        expect(thrown).toEqual([]);
        expect(bad.closed()?.code ?? 1002).toBe(1002);
        expect((JSON.parse(good.texts[0]!) as { type: string }).type).toBe('welcome');
    });

    it('R8SB-4 (B4, B6) / REQ-S69: the 1009 for a message of too many bytes says "message too large", and the messages right behind it are not handed to the hub', async () => {
        const M = 300;
        const told: string[] = [];
        const h = await serveWebSocket(hub({ maxFrameChars: M, authenticate: (_t, unit) => (told.push(unit), { user: 'u', role: 'writer' }) }), { port: 0, maxPayload: 100_000 });
        cleanup.push(() => h.close());
        const c = await rawClient(h.port, '/');
        // in one write, so that ws reads them together
        c.send(Buffer.concat([frame(1, Buffer.from('x'.repeat(3 * M + 1))), frame(1, Buffer.from(hello())), frame(1, Buffer.from(hello())), frame(1, Buffer.from(hello()))]));
        await until(() => c.closed() !== null, 'the close');
        await sleep(50);
        expect(c.closed()).toEqual({ code: 1009, reason: 'message too large' });
        expect(told).toEqual([]);
    });

    it('R8SB-4 (B5) / REQ-S69: after the 1009 for a message that could not be made into a string, a message right behind it is not handed to the hub', async () => {
        const told: string[] = [];
        const h = await serveWebSocket(hub({ authenticate: (_t, unit) => (told.push(unit), { user: 'u', role: 'writer' }) }), { port: 0 });
        cleanup.push(() => h.close());
        const wss = made.wss.at(-1)!;
        const client = new WebSocket(`ws://127.0.0.1:${h.port}`);
        cleanup.push(() => client.terminate());
        let closed: [number, string] | null = null;
        client.on('close', (code, reason) => (closed = [code, reason.toString()]));
        await new Promise((r) => client.once('open', r));
        await until(() => wss.clients.size === 1, 'the connection on the server\'s side');
        const [socket] = [...wss.clients];
        socket!.emit('message', { length: 30, toString: () => { throw new Error('Cannot create a string longer than 0x1fffffe8 characters'); } }, false);
        socket!.emit('message', Buffer.from(hello()), false);
        await until(() => closed !== null, 'the close');
        await sleep(50);
        expect(closed).toEqual([1009, 'message too large']);
        expect(told).toEqual([]);
    });

    it('R8SB-4 (B24) / REQ-S31: the 1003 for a binary message says "text frames only"', async () => {
        const h = await serveWebSocket(hub(), { port: 0 });
        cleanup.push(() => h.close());
        const client = new WebSocket(`ws://127.0.0.1:${h.port}`);
        cleanup.push(() => client.terminate());
        let closed: [number, string] | null = null;
        client.on('close', (code, reason) => (closed = [code, reason.toString()]));
        await new Promise((r) => client.once('open', r));
        client.send(Buffer.from([1, 2, 3]), { binary: true });
        await until(() => closed !== null, 'the close');
        expect(closed).toEqual([1003, 'text frames only']);
    });

    it('R8SB-4 (J1) / REQ-S31: a client that never answers a ping but keeps sending messages is alive; once it is silent it is dropped', async () => {
        const period = 400;
        const h = await serveWebSocket(hub(), { port: 0, idleTimeoutMs: period });
        cleanup.push(() => h.close());
        // ws answers pings by itself unless told not to
        const client = new WebSocket(`ws://127.0.0.1:${h.port}`, { autoPong: false });
        cleanup.push(() => client.terminate());
        let ended = false;
        client.on('close', () => (ended = true));
        await new Promise((r) => client.once('open', r));
        client.send(hello());
        const until5 = Date.now() + 5 * period;
        let sent = 0;
        while (Date.now() < until5 && !ended) {
            client.send(JSON.stringify({ type: 'ping', t: sent++ }));
            await sleep(period / 8);
        }
        expect(ended).toBe(false);
        expect(h.connections).toBe(1);
        await until(() => ended, 'the silent client to be dropped', 20 * period);
    });
});

describe('QB4 / REQ-S68: an upgrade left to the caller\'s listeners is theirs to answer', () => {
    it('QB4 / REQ-S68: the dispatcher does not answer an upgrade it leaves to the caller\'s listeners, even when none of them answers it: the socket stays open until the caller ends it', async () => {
        const { http, port } = await callersServer();
        const left: Duplex[] = [];
        http.on('upgrade', (_req: IncomingMessage, socket: Duplex) => void left.push(socket));
        const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => h.close());
        const c = await new Promise<{ data: () => string }>((resolve) => {
            const s = connect(port, '127.0.0.1');
            cleanup.push(() => void s.destroy());
            let data = '';
            s.on('data', (d) => (data += d.toString('latin1')));
            s.on('error', () => {});
            s.write(upgradeRequest('/other'));
            resolve({ data: () => data });
        });
        await until(() => left.length === 1, 'the caller\'s listener');
        await sleep(100);
        expect(c.data()).toBe('');
        expect(left[0]!.destroyed).toBe(false);
    });
});

