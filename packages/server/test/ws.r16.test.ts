/**
 * Round 16 of the transport review (06 §7, REQ-S175, REQ-S112, REQ-S118, REQ-S136, REQ-S159, REQ-S160; 10 LIM-52;
 * findings R16SB-3, R16SB-4). Every socket the transport holds (one it leaves alone and gives a life, one its dispatcher's
 * listener decides on at the next turn) has an `'error'` listener while it holds it: a peer that resets the connection
 * does not end the process, plain or TLS. The transport's own listener is not taken for somebody else's, and comes off
 * when the socket is handed on or taken up. The killers of B's WB1, WB5 and WB13, and of WB15 (QB2: only `true` is heard).
 */
import type { IncomingMessage } from 'node:http';
import { type Duplex, PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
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
const turn = () => new Promise((r) => setImmediate(r));
const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
async function listening(server: Server): Promise<number> {
    await new Promise<void>((r) => void server.listen(0, '127.0.0.1', r));
    cleanup.push(
        () =>
            new Promise<void>((r) => {
                server.closeAllConnections();
                server.close(() => r());
                setTimeout(r, 500).unref();
            }),
    );
    return (server.address() as { port: number }).port;
}
/** a raw TCP client that sends an upgrade for `target`: what the server sent back */
async function upgrade(port: number, target: string): Promise<{ sock: Socket; got: () => string }> {
    const sock = connect(port, '127.0.0.1');
    let buf = '';
    sock.on('data', (d) => void (buf += d.toString('latin1')));
    sock.on('error', () => {});
    cleanup.push(() => void sock.destroy());
    await new Promise((r) => sock.once('connect', r));
    sock.write(upgradeText(target));
    return { sock, got: () => buf };
}
const IDLE = 120;
type Emit = (this: unknown, event: string | symbol, ...args: unknown[]) => boolean;

/**
 * The ways a socket comes to be held by the transport (REQ-S175), each made by the caller's own code around the server's
 * emit: `before` is the emit taken before the transport (put back, the dispatcher's listener sees the upgrade and decides
 * at the next turn), `below` the dispatcher's.
 */
const PATHS = {
    // dispatch: somebody wrote to the socket since its request came (it was taken), and nobody else is there: a life
    taken: (t: { close(): Promise<void> }, before: Emit, below: Emit): Emit =>
        function (this: unknown, event, ...args) {
            if (event === 'upgrade') (args[1] as Duplex).write('X');
            return below.call(this, event, ...args);
        },
    // dispatch: the request cannot be looked at (a getter of the caller's throws): left alone, a life
    unreadable: (t: { close(): Promise<void> }, before: Emit, below: Emit): Emit =>
        function (this: unknown, event, ...args) {
            if (event === 'upgrade')
                Object.defineProperty(args[0] as IncomingMessage, 'url', {
                    get() {
                        throw new Error('no url');
                    },
                });
            return below.call(this, event, ...args);
        },
    // the closed dispatcher's emit (none && heard !== true): the last transport closed above it, a life
    closed: (t: { close(): Promise<void> }, before: Emit, below: Emit): Emit =>
        function (this: unknown, event, ...args) {
            if (event === 'upgrade') void t.close();
            return below.call(this, event, ...args);
        },
    // the dispatcher's listener (an emit put back): held until the next turn, then taken: a life
    'next turn, taken': (t: { close(): Promise<void> }, before: Emit): Emit =>
        function (this: unknown, event, ...args) {
            if (event === 'upgrade') (args[1] as Duplex).write('X');
            return before.call(this, event, ...args);
        },
    // the dispatcher's listener, and the last transport closed before the next turn: a life
    'next turn, closed': (t: { close(): Promise<void> }, before: Emit): Emit =>
        function (this: unknown, event, ...args) {
            const heard = before.call(this, event, ...args);
            if (event === 'upgrade') void t.close();
            return heard;
        },
} as const;

describe('R16SB-3 / REQ-S175: a socket the transport holds has an \'error\' listener, on every path', () => {
    for (const [name, make] of Object.entries(PATHS)) {
        it(`${name}: right after the emit, and at the next turn`, async () => {
            const server = createServer();
            const port = await listening(server);
            const before = server.emit as Emit;
            const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
            cleanup.push(() => t.close());
            const below = server.emit as Emit;
            const counts: number[] = [];
            let socket: Duplex | undefined;
            const wrapped = make(t, before, below);
            server.emit = function (this: unknown, event: string | symbol, ...args: unknown[]) {
                const heard = wrapped.call(this, event, ...args);
                if (event === 'upgrade') {
                    socket = args[1] as Duplex;
                    counts.push(socket.listenerCount('error'));
                }
                return heard;
            } as typeof server.emit;
            await upgrade(port, '/ws');
            for (let i = 0; i < 100 && socket === undefined; i++) await sleep(5);
            await turn();
            await turn();
            counts.push(socket!.listenerCount('error'));
            expect({ counts, destroyed: socket!.destroyed }).toEqual({ counts: [1, 1], destroyed: false });
        });
    }

    it('the dispatcher\'s listener, and nobody else at the next turn: its own listener is not taken for somebody else\'s (the upgrade is served), and comes off when it is handed on', async () => {
        const server = createServer();
        const port = await listening(server);
        const sockets: Socket[] = [];
        server.on('connection', (s) => void sockets.push(s));
        const before = server.emit as Emit;
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
        cleanup.push(() => t.close());
        // the first one through the dispatcher's emit, the second past it (an emit put back)
        const direct = await upgrade(port, '/ws');
        for (let i = 0; i < 100 && !/101 Switching/.test(direct.got()); i++) await sleep(5);
        server.emit = before as typeof server.emit;
        const next = await upgrade(port, '/ws');
        for (let i = 0; i < 100 && !/101 Switching/.test(next.got()); i++) await sleep(5);
        expect([direct.got(), next.got()].map((g) => g.split('\r\n')[0])).toEqual(['HTTP/1.1 101 Switching Protocols', 'HTTP/1.1 101 Switching Protocols']);
        expect(sockets.map((s) => s.listenerCount('error'))).toEqual([1, 1]);
    });

    it('a socket left alone that somebody takes up (reads it) is theirs: the transport\'s listener comes off, and it is not ended', async () => {
        const server = createServer();
        const port = await listening(server);
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
        cleanup.push(() => t.close());
        const below = server.emit as Emit;
        let socket: Duplex | undefined;
        server.emit = function (this: unknown, event: string | symbol, ...args: unknown[]) {
            if (event === 'upgrade') {
                socket = args[1] as Duplex;
                socket.write('X');
                // the caller's code reads it, a while later
                setTimeout(() => socket!.resume(), IDLE / 2);
            }
            return below.call(this, event, ...args);
        } as typeof server.emit;
        await upgrade(port, '/ws');
        for (let i = 0; i < 100 && socket === undefined; i++) await sleep(5);
        const held = socket!.listenerCount('error');
        await sleep(IDLE * 3);
        expect({ held, after: socket!.listenerCount('error'), destroyed: socket!.destroyed }).toEqual({ held: 1, after: 0, destroyed: false });
    });

    it('a peer that resets the connection while the transport holds its socket, on every path, plain and TLS: the process lives (a child process, which counts what escapes)', async () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r16w-')));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const repo = fileURLToPath(new URL('../../../', import.meta.url));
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
        for (const f of ['storage.ts', 'ws.ts']) if (swap && url.endsWith('/packages/server/src/' + f)) code = readFileSync(swap + '/' + f, 'utf8');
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
import { createServer as createHttps } from 'node:https';
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { Hub, MemoryStorage, serveWebSocket } from ${JSON.stringify(`${repo}packages/server/src/index.ts`)};
const KEY = ${JSON.stringify(KEY)};
const CERT = ${JSON.stringify(CERT)};
const escaped = [];
process.on('uncaughtException', (e) => void escaped.push(String(e?.code ?? e?.message ?? e)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const upgradeText = ${JSON.stringify(upgradeText('/ws'))};
const PATHS = {
    taken: (t, before, below) => function (event, ...a) { if (event === 'upgrade') a[1].write('X'); return below.call(this, event, ...a); },
    unreadable: (t, before, below) => function (event, ...a) { if (event === 'upgrade') Object.defineProperty(a[0], 'url', { get() { throw new Error('no url'); } }); return below.call(this, event, ...a); },
    closed: (t, before, below) => function (event, ...a) { if (event === 'upgrade') void t.close(); return below.call(this, event, ...a); },
    'next turn, taken': (t, before) => function (event, ...a) { if (event === 'upgrade') a[1].write('X'); return before.call(this, event, ...a); },
    'next turn, closed': (t, before) => function (event, ...a) { const heard = before.call(this, event, ...a); if (event === 'upgrade') void t.close(); return heard; },
};
async function run(name, tls) {
    const server = tls ? createHttps({ key: KEY, cert: CERT }) : createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const before = server.emit;
    const hub = new Hub({ storage: new MemoryStorage() });
    const t = await serveWebSocket(hub, { server, path: '/ws', idleTimeoutMs: 400, onError: () => {} });
    server.emit = PATHS[name](t, before, server.emit);
    let held = false;
    const inner = server.emit;
    server.emit = function (event, ...a) { const heard = inner.call(this, event, ...a); if (event === 'upgrade') held = true; return heard; };
    const from = escaped.length;
    const tcp = connect(server.address().port, '127.0.0.1');
    tcp.on('error', () => {});
    await new Promise((r) => tcp.once('connect', r));
    let wire = tcp;
    if (tls) {
        wire = tlsConnect({ socket: tcp, rejectUnauthorized: false, servername: 'localhost' });
        wire.on('error', () => {});
        await new Promise((r) => wire.once('secureConnect', r));
    }
    wire.write(upgradeText);
    for (let i = 0; i < 100 && !held; i++) await sleep(5);
    await sleep(60);
    tcp.resetAndDestroy();
    await sleep(150);
    server.closeAllConnections();
    await t.close().catch(() => {});
    hub.close();
    await new Promise((r) => server.close(() => r()));
    return { held, escaped: escaped.slice(from) };
}
const out = {};
for (const tls of [false, true]) for (const name of Object.keys(PATHS)) out[(tls ? 'TLS / ' : 'plain / ') + name] = await run(name, tls);
console.log(JSON.stringify(out));
process.exit(0);
`);
        const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts')], { timeout: 60_000 }, (e, out, err) => {
                resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out: String(out).trim(), err: String(err).split('\n').filter((l) => /Error/.test(l)).slice(0, 1).join('') });
            });
        });
        expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: '' });
        const all = JSON.parse(r.out) as Record<string, { held: boolean; escaped: string[] }>;
        const want: Record<string, { held: boolean; escaped: string[] }> = {};
        for (const tls of ['plain', 'TLS']) for (const name of Object.keys(PATHS)) want[`${tls} / ${name}`] = { held: true, escaped: [] };
        expect(all).toEqual(want);
    }, 90_000);
});

/** an observer of `kind` that, while armed, throws `refuses <event>` for each listener of `events` that is not the caller's (`mine`) */
function observer(server: Server, kind: 'newListener' | 'removeListener', events: readonly string[]) {
    const state = { armed: false, mine: new Set<unknown>() };
    server.on(kind, (event: string | symbol, listener: unknown) => {
        if (state.armed && typeof event === 'string' && events.includes(event) && !state.mine.has(listener)) throw new Error(`refuses ${event}`);
    });
    return state;
}
const settled = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error) => `rejected: ${e.message}`);
function opens(port: number, path: string): Promise<boolean> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        const timer = setTimeout(() => {
            ws.terminate();
            resolve(false);
        }, 1500);
        ws.on('open', () => {
            clearTimeout(timer);
            ws.close();
            resolve(true);
        });
        ws.on('error', () => {
            clearTimeout(timer);
            resolve(false);
        });
    });
}

describe('R16SB-4 / REQ-S159, REQ-S160: the killers of B\'s WB1, WB5, WB13', () => {
    it('WB1 / REQ-S160 point 3: a \'removeListener\' observer that refuses each of the transport\'s listeners: close() rejects with what it threw first (the \'upgrade\' listener, taken off first), and every listener is off', async () => {
        const server = createServer();
        server.on('request', () => {});
        const watch = observer(server, 'removeListener', ['upgrade', 'checkContinue', 'checkExpectation', 'request', 'newListener', 'secureConnection', 'connection']);
        const t = await serveWebSocket(hub(), { server, path: '/ws', onError: () => {} });
        const theirs = (e: string) => server.listeners(e).length;
        const counts = { upgrade: theirs('upgrade'), connection: theirs('connection') };
        watch.armed = true;
        const got = await settled(t.close());
        watch.armed = false;
        expect({ got, upgrade: theirs('upgrade'), connection: theirs('connection') }).toEqual({ got: 'rejected: refuses upgrade', upgrade: counts.upgrade - 1, connection: counts.connection - 1 });
    });

    it('WB5 / REQ-S160 point 1: a second transport whose \'upgrade\' listener a \'newListener\' observer refuses fails, and leaves the dispatcher of the first one on the server: its path is served', async () => {
        const server = createServer();
        const port = await listening(server);
        const first = await serveWebSocket(hub(), { server, path: '/a', onError: () => {} });
        cleanup.push(() => first.close());
        // the caller takes every 'upgrade' listener off (the dispatcher's too, REQ-S89 point 1)
        server.removeAllListeners('upgrade');
        const watch = observer(server, 'newListener', ['upgrade']);
        watch.armed = true;
        const second = await settled(Promise.resolve().then(() => serveWebSocket(hub(), { server, path: '/b', onError: () => {} })));
        watch.armed = false;
        // an 'upgrade' listener of the caller's own (that does nothing): Node hands upgrades over again
        const mine = () => {};
        server.on('upgrade', mine);
        expect({ second, a: await opens(port, '/a') }).toEqual({ second: 'rejected: refuses upgrade', a: true });
    });

    it('WB13 / REQ-S159 point 3: the dispatcher\'s \'request\' listener refused beside the caller\'s first one: every transport on the server is told, once', async () => {
        const server = createServer();
        const told: Record<string, string[]> = { a: [], b: [] };
        const a = await serveWebSocket(hub(), { server, path: '/a', onError: (_u, m) => void told.a!.push(m) });
        const b = await serveWebSocket(hub(), { server, path: '/b', onError: (_u, m) => void told.b!.push(m) });
        cleanup.push(() => a.close(), () => b.close());
        const watch = observer(server, 'newListener', ['request']);
        const mine = () => {};
        watch.mine.add(mine);
        watch.armed = true;
        server.on('request', mine);
        watch.armed = false;
        expect({ a: told.a!.map((m) => m.slice(0, 66)), b: told.b!.map((m) => m.slice(0, 66)) }).toEqual({
            a: ['the dispatcher\'s \'request\' listener could not be put on beside the'],
            b: ['the dispatcher\'s \'request\' listener could not be put on beside the'],
        });
    });
});

describe('QB2 (B\'s WB15) / REQ-S112 point 3: an upgrade through a closed dispatcher is heard when the emit below returns true, and only then', () => {
    it('no listener, and the wrapper below takes the upgrade itself and returns true, or 1: true is heard (no life), 1 is not (the life of REQ-S136)', async () => {
        const rows: Record<string, boolean> = {};
        for (const says of [true, 1] as const) {
            const server = createServer();
            const own = server.emit;
            // the caller's wrapper under the transport: it handles upgrades itself, without a listener
            server.emit = function (this: unknown, event: string, ...a: unknown[]) {
                if (event === 'upgrade') return says as boolean;
                return (own as (...b: unknown[]) => boolean).call(this, event, ...a);
            } as typeof server.emit;
            const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
            // a monitor above the dispatcher keeps the closed dispatcher in the emit (REQ-S89 point 3)
            const dispatcher = server.emit;
            server.emit = function (this: unknown, ...a: unknown[]) {
                return (dispatcher as (...b: unknown[]) => boolean).apply(this, a);
            } as typeof server.emit;
            await t.close();
            const s = new PassThrough();
            cleanup.push(() => void s.destroy());
            server.emit('upgrade', { url: '/ws', headers: {} }, s, Buffer.alloc(0));
            await sleep(IDLE * 4);
            rows[String(says)] = s.destroyed;
        }
        expect(rows).toEqual({ true: false, 1: true });
    });
});
