/**
 * Round 10 of the transport review (spec 06 §7, REQ-S68, REQ-S87, REQ-S89, REQ-S98, REQ-S99, REQ-S112, LIM-52;
 * findings R10SB-2, R10SB-3 (W3); doubts QB2, QB4). The state of REQ-S89 point 2: somebody put back the `emit` the
 * server had before the transport, so the upgrades reach the listeners without passing the dispatcher, and the
 * dispatcher's own listener sees them among the caller's. Real loopback sockets; one test runs the situation in a
 * child process, where an exception nobody catches ends the process and its exit code is the observation.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

let keys = 0;
const hello = () => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: `k${keys++}` });
const hub = () => new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/**
 * A WebSocket client of `path`: the first message it gets (the hub's first frame is a JSON object: its type), or how
 * it ended: 'refused <status>', 'closed <code>', 'error: …', or 'open, nothing yet' when it is still open after `ms`.
 */
function client(port: number, path: string, ms = 800): Promise<string> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { handshakeTimeout: ms });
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
            end(text.startsWith('{') ? (JSON.parse(text) as { type: string }).type : text);
        });
        ws.once('unexpected-response', (_req, res) => {
            res.resume();
            end(`refused ${res.statusCode}`);
        });
        ws.once('close', (code) => end(`closed ${code}`));
        ws.once('error', (e) => end(`error: ${e.message}`));
        setTimeout(() => end('open, nothing yet'), ms);
    });
}

/**
 * A WebSocket client of the caller's endpoint, watched for `ms`: the first message, and then whatever ended the
 * connection (bytes of somebody else written into it read as a bad frame, a close): '' when it is still open.
 */
function callerClient(port: number, path: string, ms = 600): Promise<{ first: string; then: string }> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { handshakeTimeout: ms });
        cleanup.push(() => ws.terminate());
        let first = '';
        let then = '';
        // a hello, as the hub's clients send one: a transport that took the connection answers it with a welcome
        ws.once('open', () => ws.send(hello()));
        ws.on('message', (d) => void (first ||= d.toString()));
        ws.once('unexpected-response', (_req, res) => {
            res.resume();
            then ||= `refused ${res.statusCode}`;
        });
        ws.once('error', (e) => void (then ||= `error: ${e.message}`));
        ws.once('close', (code) => void (then ||= `closed ${code}`));
        setTimeout(() => {
            ws.terminate();
            resolve({ first, then });
        }, ms);
    });
}

/** an upgrade request for `target` on a bare TCP socket: everything the server sends in `ms` */
function rawUpgrade(port: number, target: string, ms = 300): Promise<string> {
    return new Promise((resolve) => {
        const s = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        let text = '';
        s.on('data', (d) => void (text += d.toString('latin1')));
        s.on('error', () => {});
        s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
        setTimeout(() => {
            s.destroy();
            resolve(text);
        }, ms);
    });
}

/** a WebSocket endpoint of the caller's, as ws's README writes one: it greets every connection it takes */
function callersEndpoint(): WebSocketServer {
    const own = new WebSocketServer({ noServer: true });
    own.on('connection', (ws) => ws.send('caller-hello'));
    cleanup.push(() => new Promise<void>((r) => own.close(() => r())));
    return own;
}

describe('R10SB-2 / REQ-S112 / REQ-S89: in the state of REQ-S89 point 2, a socket the caller took is the caller\'s', () => {
    for (const path of ['/ws', '/foo', undefined] as const) {
        const which = path === undefined ? 'a transport without a path' : path === '/foo' ? 'a transport for the path of the request' : 'a transport for another path';
        it(`R10SB-2 / REQ-S112: a caller's once listener before the dispatcher's takes the upgrade with its own WebSocket server; with ${which}, nothing else answers it, nothing is thrown, and the transport's onError is told`, async () => {
            const got = uncaught();
            const { http, port } = await callersServer();
            const before = http.emit;
            const errors: string[] = [];
            const t = await serveWebSocket(hub(), { server: http, ...(path ? { path } : {}), onError: (_u, m) => void errors.push(m) });
            cleanup.push(() => t.close());
            http.emit = before;
            const own = callersEndpoint();
            http.prependOnceListener('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => own.handleUpgrade(req, socket, head, (ws) => own.emit('connection', ws, req)));
            expect(await callerClient(port, '/foo')).toEqual({ first: 'caller-hello', then: '' });
            expect(got).toEqual([]);
            expect(t.connections).toBe(0);
            expect(errors.some((m) => /taken by somebody else/.test(m)), errors.join(' / ')).toBe(true);
            // the once listener is gone: the next upgrade is the transport's (the dispatcher is on again, REQ-S89)
            expect(await client(port, path ?? '/foo')).toBe('welcome');
        });
    }

    it('R10SB-2 / REQ-S112 / LIM-52: a caller\'s listener that takes the socket later, as ws\'s README does with an asynchronous authentication (an error listener first): the transport leaves it alone', async () => {
        const got = uncaught();
        const { http, port } = await callersServer();
        const before = http.emit;
        const errors: string[] = [];
        const t = await serveWebSocket(hub(), { server: http, path: '/foo', onError: (_u, m) => void errors.push(m) });
        cleanup.push(() => t.close());
        http.emit = before;
        const own = callersEndpoint();
        http.prependOnceListener('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            const onSocketError = () => socket.destroy();
            socket.on('error', onSocketError);
            setTimeout(() => {
                socket.removeListener('error', onSocketError);
                own.handleUpgrade(req, socket, head, (ws) => own.emit('connection', ws, req));
            }, 20);
        });
        expect(await callerClient(port, '/foo')).toEqual({ first: 'caller-hello', then: '' });
        expect(got).toEqual([]);
        expect(t.connections).toBe(0);
        expect(errors.some((m) => /taken by somebody else/.test(m))).toBe(true);
    });

    it('LIM-52: a caller\'s listener that takes the socket later without touching it first cannot be seen: the transport takes it, and the caller\'s own handleUpgrade then throws in the caller\'s code', async () => {
        const got = uncaught();
        const { http, port } = await callersServer();
        const before = http.emit;
        const t = await serveWebSocket(hub(), { server: http, path: '/foo' });
        cleanup.push(() => t.close());
        http.emit = before;
        const own = callersEndpoint();
        const caller: string[] = [];
        http.prependOnceListener('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            setTimeout(() => {
                try {
                    own.handleUpgrade(req, socket, head, () => void caller.push('took it'));
                } catch (e) {
                    caller.push((e as Error).message);
                }
            }, 20);
        });
        // the connection is kept open while the caller's listener comes back to it
        expect((await callerClient(port, '/foo', 300)).first).toMatch(/^\{"type":"welcome"/);
        expect(caller).toEqual(['server.handleUpgrade() was called more than once with the same socket, possibly due to a misconfiguration']);
        expect(got).toEqual([]);
    });

    it('R10SB-2 / REQ-S112: a function above the dispatcher in the server\'s emit that answers the upgrade itself and passes it on: the transport does not write after it, and its onError is told', async () => {
        const got = uncaught();
        const { http, port } = await callersServer();
        const errors: string[] = [];
        const t = await serveWebSocket(hub(), { server: http, path: '/ws', onError: (_u, m) => void errors.push(m) });
        cleanup.push(() => t.close());
        const dispatcher = http.emit;
        http.emit = function (this: unknown, event: string | symbol, ...a: unknown[]) {
            if (event === 'upgrade') (a[1] as Duplex).write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            return Reflect.apply(dispatcher, this, [event, ...a]) as boolean;
        } as typeof http.emit;
        // what the server sends on that connection: the answer of the function above, and nothing after it
        const sent = await rawUpgrade(port, '/ws');
        expect(sent.startsWith('HTTP/1.1 503 Service Unavailable\r\n'), sent).toBe(true);
        expect(sent).not.toContain('101 Switching Protocols');
        expect(got).toEqual([]);
        expect(errors.some((m) => /taken by somebody else/.test(m))).toBe(true);
    });

    it('R10SB-2 / REQ-S89 (X1): the last transport closed by a caller\'s listener during an upgrade that went around the dispatcher: the dispatcher\'s listener does nothing, and the server\'s emit is the one the caller put back', async () => {
        const { http, port } = await callersServer();
        const before = http.emit;
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        http.emit = before;
        http.prependListener('upgrade', (_req: IncomingMessage, socket: Duplex) => {
            void t.close();
            socket.destroy();
        });
        expect(await client(port, '/foo')).toMatch(/^(error|closed)/);
        await sleep(20);
        expect(http.emit).toBe(before);
        expect(http.listenerCount('upgrade')).toBe(1);
    });

    it('R10SB-2 / REQ-S89 (X1c): the same with a once listener that takes the upgrade with its own WebSocket server: nothing is written into the caller\'s connection', async () => {
        const got = uncaught();
        const { http, port } = await callersServer();
        const before = http.emit;
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        http.emit = before;
        const own = callersEndpoint();
        http.prependOnceListener('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            own.handleUpgrade(req, socket, head, (ws) => own.emit('connection', ws, req));
            void t.close();
        });
        expect(await callerClient(port, '/foo')).toEqual({ first: 'caller-hello', then: '' });
        expect(got).toEqual([]);
        expect(http.emit).toBe(before);
    });

    it('R10SB-2 / REQ-S112: B\'s x1e in a child process: the process is not ended by the transport (exit code 0), and the caller\'s endpoint greets its connection', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'univer-collab-ws-r10-'));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const repo = fileURLToPath(new URL('../../../', import.meta.url));
        // Node runs the sources itself (types taken out); these hooks resolve the workspace's names and paths without
        // extensions, and (R12SB-7) apply a mutant (UC_MUTANT, as the vitest plugin does) and, with UC_SWAP_DIR, run the
        // server's storage.ts, ws.ts and room.ts from that directory instead, as those of ws.r11.test.ts do: a mutant run
        // reached the vitest process only, and this child ran the sources unchanged
        writeFileSync(join(dir, 'hooks.mjs'), `
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
registerHooks({
    resolve(spec, ctx, next) {
        const m = /^@univer-collab\\/(\\w+)$/.exec(spec);
        if (m) return { url: pathToFileURL(${JSON.stringify(repo)} + 'packages/' + m[1] + '/src/index.ts').href, shortCircuit: true };
        if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.endsWith('.ts') && !/\\.[cm]?[jt]s$/.test(spec)) {
            const p = fileURLToPath(new URL(spec, ctx.parentURL));
            for (const c of [p + '.ts', p + '/index.ts']) if (existsSync(c)) return { url: pathToFileURL(c).href, shortCircuit: true };
        }
        return next(spec, ctx);
    },
    load(url, ctx, next) {
        const r = next(url, ctx);
        let code = String(r.source);
        const swap = process.env.UC_SWAP_DIR;
        for (const f of ['storage.ts', 'ws.ts', 'room.ts']) if (swap && url.endsWith('/packages/server/src/' + f)) code = readFileSync(swap + '/' + f, 'utf8');
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (m && url.endsWith(m.file)) {
            if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
            code = code.replace(m.find, m.replace);
        }
        return { ...r, source: code };
    },
});
`);
        writeFileSync(join(dir, 'child.ts'), `
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { Hub, MemoryStorage, serveWebSocket } from ${JSON.stringify(`${repo}packages/server/src/index.ts`)};
import { book } from ${JSON.stringify(`${repo}packages/ot/test/helpers.ts`)};
const { WebSocket, WebSocketServer } = createRequire(${JSON.stringify(`${repo}package.json`)})('ws');
const kind = process.argv[2];
const http = createServer();
const before = http.emit;
const reports: string[] = [];
await serveWebSocket(new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) }), { server: http, ...(kind === 'path' ? { path: '/foo' } : {}), onError: (_u: unknown, m: string) => void reports.push(m) });
http.emit = before;
const own = new WebSocketServer({ noServer: true });
own.on('connection', (ws: { send(s: string): void }) => ws.send('caller-hello'));
http.prependOnceListener('upgrade', (req: unknown, socket: unknown, head: unknown) => own.handleUpgrade(req, socket, head, (ws: unknown) => own.emit('connection', ws, req)));
await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
const ws = new WebSocket('ws://127.0.0.1:' + (http.address() as { port: number }).port + '/foo');
let first = '';
ws.on('message', (d: Buffer) => (first ||= d.toString()));
ws.on('error', () => {});
await new Promise((r) => setTimeout(r, 400));
console.log(JSON.stringify({ first, reports: reports.length }));
process.exit(0);
`);
        const run = (kind: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), kind], { timeout: 60_000 }, (e, out, err) => {
                resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out: String(out), err: String(err).slice(0, 300) });
            });
        });
        for (const kind of ['pathless', 'path']) {
            const r = await run(kind);
            expect({ kind, code: r.code, err: r.code === 0 ? '' : r.err }).toEqual({ kind, code: 0, err: '' });
            expect(JSON.parse(r.out.trim().split('\n').at(-1)!)).toMatchObject({ first: 'caller-hello' });
        }
    });
});

describe('R10SB-3 (W3) / REQ-S98: an older function of the dispatcher is the server\'s emit again', () => {
    it('a caller\'s listener that takes /api off the path and emits the upgrade again reaches the transport, also when an older function of the same dispatcher passed it on', async () => {
        const { http, port } = await callersServer();
        const before = http.emit;
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        const first = http.emit;
        http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            if (req.url?.startsWith('/api/')) {
                req.url = req.url.slice('/api'.length);
                http.emit('upgrade', req, socket, head);
            } else socket.destroy();
        });
        expect(await client(port, '/api/ws')).toBe('welcome');
        // REQ-S89 point 2: the dispatcher is put on again by the next upgrade, as a second function
        http.emit = before;
        expect(await client(port, '/foo')).toMatch(/^(error|closed)/);
        expect(http.emit).not.toBe(first);
        // and somebody puts back the first function of the dispatcher (the dispatcher's, not its latest)
        http.emit = first;
        expect(await client(port, '/api/ws')).toBe('welcome');
        expect(await client(port, '/ws')).toBe('welcome');
    });
});

describe('QB2 / QB4: an emit that keeps nothing, an upgrade whose url is not a string', () => {
    it('QB2 / REQ-S99: on a server whose emit takes an assignment and keeps nothing, serveWebSocket throws and leaves nothing', async () => {
        const { http } = await callersServer();
        const proto = (Object.getPrototypeOf(http) as { emit: typeof http.emit }).emit;
        Object.defineProperty(http, 'emit', { configurable: true, get: () => proto, set: () => {} });
        expect(() => serveWebSocket(hub(), { server: http, path: '/ws' })).toThrow(TypeError);
        expect(http.listenerCount('upgrade')).toBe(0);
        // the server is the caller's again: once its emit can be replaced, a transport goes on it as on any other
        Object.defineProperty(http, 'emit', { configurable: true, writable: true, value: proto });
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        expect(http.emit).not.toBe(proto);
    });

    it('QA4 / REQ-S99: an emit that is an accessor whose getter wraps what was set (a monitor) is not taken for the dispatcher\'s: serveWebSocket throws and leaves nothing, so no layer is stacked that the next transport cannot see', async () => {
        const { http } = await callersServer();
        let kept = (Object.getPrototypeOf(http) as { emit: typeof http.emit }).emit;
        const seen: string[] = [];
        const monitor = function (this: unknown, event: string | symbol, ...args: unknown[]) {
            seen.push(String(event));
            return Reflect.apply(kept, this, [event, ...args]) as boolean;
        };
        Object.defineProperty(http, 'emit', { configurable: true, get: () => monitor, set: (f: typeof kept) => void (kept = f) });
        const before = kept;
        expect(() => serveWebSocket(hub(), { server: http, path: '/ws' })).toThrow(/is an accessor/);
        expect(http.listenerCount('upgrade')).toBe(0);
        // nothing was set: nothing of the transport runs below the monitor (one that did, reading the monitor as what
        // it passes on to, would call the monitor from below it, for ever)
        expect(kept).toBe(before);
        http.emit('listening');
        expect(seen).toEqual(['listening']);
    });

    it('QB2 / REQ-S99: an emit that is a data property and still not what was set (a Proxy of the server) is refused too', async () => {
        const { http } = await callersServer();
        const proto = (Object.getPrototypeOf(http) as { emit: typeof http.emit }).emit;
        const server = new Proxy(http, { set: () => true, get: (t, k) => (k === 'emit' ? proto : Reflect.get(t, k)) });
        expect(() => serveWebSocket(hub(), { server, path: '/ws' })).toThrow(/kept something else/);
        expect(http.listenerCount('upgrade')).toBe(0);
    });

    it('QB4 / REQ-S87: an upgrade emitted by hand whose url is not a string is taken for one without a path; nothing is thrown', async () => {
        const { http } = await callersServer();
        const t = await serveWebSocket(hub(), { server: http, path: '/ws' });
        cleanup.push(() => t.close());
        for (const url of [5, {}, null, Symbol('x')]) {
            const socket = new PassThrough();
            expect(() => http.emit('upgrade', { url, headers: {} }, socket, Buffer.alloc(0))).not.toThrow();
            expect(String(socket.read() ?? '')).toMatch(/^HTTP\/1\.1 400 Bad Request/);
        }
    });
});

describe('REQ-S112: nothing is thrown out of the server\'s \'upgrade\' event', () => {
    it('point 2: an upgrade ws cannot take (emitted by hand, without headers) is reported to onError and left alone; the transport serves the next one', async () => {
        const { http, port } = await callersServer();
        const told: [unknown, string, unknown][] = [];
        const t = await serveWebSocket(hub(), { server: http, path: '/ws', onError: (u, m, e) => void told.push([u, m, e]) });
        cleanup.push(() => t.close());
        const socket = new PassThrough();
        expect(() => http.emit('upgrade', { url: '/ws' }, socket, Buffer.alloc(0))).not.toThrow();
        expect(told.map(([u, m]) => [u, m.replace(/: .*\(REQ-S112\)$/, ': … (REQ-S112)')])).toEqual([[undefined, 'an upgrade for "/ws" could not be handed to the WebSocket server, and is left alone: … (REQ-S112)']]);
        expect(told[0]![2]).toBeInstanceOf(Error);
        expect(socket.destroyed).toBe(false);
        expect(await client(port, '/ws')).toBe('welcome');
    });

    it('point 4: an emit put back over the dispatcher that can no longer be replaced: the listener reports it and throws nothing; the upgrade is the caller\'s', async () => {
        const { http, port } = await callersServer();
        const errors = uncaught();
        const before = http.emit;
        const told: string[] = [];
        const t = await serveWebSocket(hub(), { server: http, path: '/ws', onError: (_u, m) => void told.push(m) });
        cleanup.push(() => t.close());
        // somebody puts back the emit taken before the transport, and makes it read-only
        Object.defineProperty(http, 'emit', { value: before, writable: false, configurable: true });
        cleanup.push(() => void Object.defineProperty(http, 'emit', { value: before, writable: true, configurable: true }));
        const own = callersEndpoint();
        http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => own.handleUpgrade(req, socket, head, (ws) => own.emit('connection', ws, req)));
        expect(await callerClient(port, '/ws')).toEqual({ first: 'caller-hello', then: '' });
        expect(errors).toEqual([]);
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/^the 'upgrade' events of this server no longer passed through the transports' dispatcher, and it could not be put on again \(REQ-S89, REQ-S99\): /);
    });

    it('QA6 (A\'s W3) / REQ-S98: an upgrade the caller emits again from a listener before the dispatcher\'s, under a monitor above the dispatcher: the dispatcher\'s listener sees the mark (no report, no layer added)', async () => {
        const { http, port } = await callersServer();
        const told: string[] = [];
        const t = await serveWebSocket(hub(), { server: http, path: '/ws', onError: (_u, m) => void told.push(m) });
        cleanup.push(() => t.close());
        // a monitor wraps the server's emit above the dispatcher
        const below = http.emit;
        const monitor = function (this: unknown, ...args: Parameters<typeof http.emit>) {
            return Reflect.apply(below, this, args) as boolean;
        } as typeof http.emit;
        http.emit = monitor;
        // the caller's endpoint at /api/… hands its upgrades on again without /api, from a listener put before the
        // dispatcher's; /x is the caller's own, refused by it
        http.prependListener('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            if (req.url?.startsWith('/api/')) {
                req.url = req.url.slice('/api'.length);
                http.emit('upgrade', req, socket, head);
            } else if (req.url === '/x') socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        });
        expect(await client(port, '/api/ws')).toBe('welcome');
        // W133: the inner emit passes /x on to the listeners too; the mark the outer one set outlives the inner one
        expect(await client(port, '/api/x')).toBe('refused 404');
        expect(told).toEqual([]);
        expect(http.emit).toBe(monitor);
    });

    it('W110 / REQ-S98 / REQ-S112: a caller\'s once listener before the dispatcher\'s that hands the upgrade on later (on the next turn, without /api): the dispatcher\'s listener, after which no listener of the caller\'s is left, sees the mark and does not answer it 400', async () => {
        const { http, port } = await callersServer();
        const told: string[] = [];
        const t = await serveWebSocket(hub(), { server: http, path: '/ws', onError: (_u, m) => void told.push(m) });
        cleanup.push(() => t.close());
        http.prependOnceListener('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            setImmediate(() => {
                req.url = (req.url ?? '').replace(/^\/api/, '');
                http.emit('upgrade', req, socket, head);
            });
        });
        expect(await client(port, '/api/ws')).toBe('welcome');
        expect(told).toEqual([]);
    });
});
