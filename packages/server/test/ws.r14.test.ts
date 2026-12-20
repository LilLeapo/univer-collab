/**
 * Round 14 of the transport review (spec 06 §7, REQ-S112, REQ-S117, REQ-S118, REQ-S136, REQ-S150, REQ-S159; 10 LIM-52;
 * findings R14SB-1, R14SB-2, R14SB-4 (C4), R14SB-5; doubts QB2 and QB6 of reviewer B). An HTTP/2 server whose streams
 * the caller handles itself; what `refuse` puts on a socket; an upgrade that comes while, or after, the last transport
 * is closed; a hub whose `accept` throws; a request and an answer of two kinds.
 */
import type { Duplex } from 'node:stream';
import type { Hub as HubType } from '../src/index';
import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { connect as h2connect, createSecureServer, Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import type { IncomingHttpHeaders, ServerHttp2Stream } from 'node:http2';
import { connect, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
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
const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

/** a raw TCP client: what the server sends, as text, and whether the server ended the connection */
function raw(port: number): Promise<{ got: () => string; send: (t: string) => void; closed: () => boolean; until: (re: RegExp | null, ms?: number) => Promise<boolean> }> {
    return new Promise((resolve, reject) => {
        const sock = connect(port, '127.0.0.1');
        let buf = '';
        let closed = false;
        sock.on('data', (d) => void (buf += d.toString('latin1')));
        sock.on('error', () => {});
        sock.on('close', () => void (closed = true));
        cleanup.push(() => void sock.destroy());
        sock.once('connect', () =>
            resolve({
                got: () => buf,
                send: (t) => void sock.write(t),
                closed: () => closed,
                // until the text matches (null: until the server ends the connection), at most `ms`
                until: async (re, ms = 1500) => {
                    const end = Date.now() + ms;
                    const done = () => (re === null ? closed : re.test(buf));
                    while (!done() && (re === null || !closed) && Date.now() < end) await sleep(10);
                    return done();
                },
            }),
        );
        sock.once('error', reject);
    });
}
async function listening<T extends { listen: (port: number, host: string, cb: () => void) => unknown; address: () => unknown }>(server: T): Promise<number> {
    await new Promise<void>((r) => void server.listen(0, '127.0.0.1', r));
    return (server.address() as { port: number }).port;
}

describe('R14SB-1 / REQ-S159, REQ-S150: an HTTP/2 server whose streams the caller handles itself (\'stream\')', () => {
    type Answer = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void;
    const answer: Answer = (stream) => {
        stream.respond({ ':status': 200 });
        stream.end('mine');
    };
    /** one stream, the caller's 'stream' listener put on before or after the transport (or no transport at all) */
    async function stream(transport: 'none' | 'before' | 'after' | 'closed', request: Record<string, string>, body?: string) {
        const server = createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true });
        const threw: string[] = [];
        const mine = (s: ServerHttp2Stream, h: IncomingHttpHeaders) => {
            s.on('error', () => {});
            try {
                answer(s, h);
            } catch (e) {
                threw.push((e as Error).message);
            }
        };
        server.on('error', () => {});
        if (transport === 'none' || transport === 'before') server.on('stream', mine);
        const port = await listening(server);
        cleanup.push(() => new Promise<void>((r) => void server.close(() => r())));
        if (transport !== 'none') {
            const t = await serveWebSocket(hub(), { server: server as never, path: '/ws' });
            if (transport === 'closed') await t.close();
            else cleanup.push(() => t.close());
        }
        if (transport === 'after' || transport === 'closed') server.on('stream', mine);
        const client = h2connect(`https://localhost:${port}`, { ca: CERT });
        client.on('error', () => {});
        cleanup.push(() => void client.destroy());
        const got = await new Promise<{ status: number | string; body: string }>((resolve) => {
            const req = client.request(request);
            let status: number | string = 'none';
            let text = '';
            req.setEncoding('utf8');
            req.on('response', (h) => void (status = h[':status'] as number));
            req.on('data', (d: string) => void (text += d));
            req.on('end', () => resolve({ status, body: text }));
            req.on('error', () => resolve({ status, body: text }));
            if (body !== undefined) req.end(body);
            else if (request[':method'] !== 'CONNECT') req.end();
            setTimeout(() => resolve({ status, body: `${text}(no end in 1.5 s)` }), 1500).unref();
        });
        return { ...got, threw };
    }
    const CASES: [string, Record<string, string>, string?][] = [
        ['CONNECT', { ':method': 'CONNECT', ':authority': 'localhost:1' }],
        ['Expect: foo', { ':method': 'POST', ':path': '/x', expect: 'foo' }, 'abc'],
        ['GET', { ':method': 'GET', ':path': '/x' }],
    ];
    for (const [name, request, body] of CASES) {
        for (const transport of ['before', 'after', 'closed'] as const) {
            it(`${name}, the caller's listener put on ${transport === 'closed' ? 'after a transport that was closed again' : `${transport} the transport`}: the caller's answer, as without the transport`, async () => {
                const without = await stream('none', request, body);
                expect(without).toEqual({ status: 200, body: 'mine', threw: [] });
                expect(await stream(transport, request, body)).toEqual(without);
            });
        }
    }

    it('the transport builds no compatibility layer (no \'stream\' or \'request\' listener of Node\'s), and leaves none behind', async () => {
        const server = createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true });
        const count = () => ({ stream: server.listenerCount('stream'), request: server.listenerCount('request'), newListener: server.listenerCount('newListener') });
        const fresh = count();
        expect(fresh).toMatchObject({ stream: 0, request: 0 });
        const t = await serveWebSocket(hub(), { server: server as never, path: '/ws' });
        expect(count()).toMatchObject({ stream: 0, request: 0 });
        await t.close();
        expect(count()).toEqual(fresh);
    });

    it('the exit of B\'s t1c: the caller\'s listener after the transport answers a CONNECT and an Expect: foo, and the process lives (a child process, exit code 0)', async () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r14w-')));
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
import { connect, createSecureServer } from 'node:http2';
import { Hub, MemoryStorage, serveWebSocket } from ${JSON.stringify(`${repo}packages/server/src/index.ts`)};
const KEY = ${JSON.stringify(KEY)};
const CERT = ${JSON.stringify(CERT)};
const server = createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const t = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { server, path: '/ws' });
// the natural order: the transport first, then the caller's own handling of HTTP/2, which answers at once
server.on('stream', (stream) => {
    stream.respond({ ':status': 200 });
    stream.end('mine');
});
const client = connect('https://localhost:' + server.address().port, { ca: CERT });
client.on('error', () => {});
const one = (headers, body) => new Promise((resolve) => {
    const req = client.request(headers);
    let status = 'none';
    req.on('response', (h) => void (status = h[':status']));
    req.on('data', () => {});
    req.on('end', () => resolve(status));
    req.on('error', () => resolve(status));
    if (body !== undefined) req.end(body);
});
const got = [await one({ ':method': 'CONNECT', ':authority': 'localhost:1' }), await one({ ':method': 'POST', ':path': '/x', expect: 'foo' }, 'abc')];
await new Promise((r) => setTimeout(r, 100));
client.close();
await t.close();
server.close();
console.log(JSON.stringify(got));
process.exit(0);
`);
        const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts')], { timeout: 30_000 }, (e, out, err) => {
                resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out: String(out).trim(), err: String(err).split('\n').filter((l) => /Error/.test(l)).slice(0, 1).join('') });
            });
        });
        expect(r).toEqual({ code: 0, out: '[200,200]', err: '' });
    }, 60_000);

    it('a \'request\' listener the caller puts on after the transport: the dispatcher\'s goes on with it, and an upgrade on a connection kept alive after an answer is served (REQ-S117)', async () => {
        const server = createServer();
        const port = await listening(server);
        cleanup.push(() => new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
        }));
        const t = await serveWebSocket(hub(), { server, path: '/ws' });
        cleanup.push(() => t.close());
        expect(server.listenerCount('request')).toBe(0);
        server.on('request', (_q, res) => res.end('ok'));
        expect(server.listenerCount('request')).toBe(2);
        const c = await raw(port);
        c.send('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
        expect(await c.until(/\r\n\r\nok/)).toBe(true);
        c.send(upgradeText('/ws'));
        expect(await c.until(/HTTP\/1\.1 101 Switching Protocols/)).toBe(true);
        await t.close();
        expect(server.listenerCount('request')).toBe(1);
    });
});

describe('R14SB-2 / REQ-S112 point 6: what `refuse` puts on a socket throws nothing out of the socket\'s events', () => {
    it('an upgrade emitted by hand, for a path no transport serves, whose socket\'s destroy throws: answered 400, and its \'finish\' and \'error\' throw nothing', async () => {
        const server = createServer();
        const t = await serveWebSocket(hub(), { server, path: '/ws' });
        cleanup.push(() => t.close());
        const socket = new PassThrough() as PassThrough & { destroy: () => never };
        let written = '';
        // the answer is kept, not sent: 'finish' is emitted by hand below
        (socket as unknown as { end: (t: string) => unknown }).end = (text: string) => {
            written += text;
            return socket;
        };
        socket.destroy = () => {
            throw new Error('destroy threw');
        };
        server.emit('upgrade', { url: '/other', headers: {} }, socket as unknown as Duplex, Buffer.alloc(0));
        expect(written).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
        const escaped: string[] = [];
        for (const event of ['finish', 'error'] as const) {
            try {
                socket.emit(event, new Error('the peer went away'));
            } catch (e) {
                escaped.push(`${event}: ${(e as Error).message}`);
            }
        }
        expect(escaped).toEqual([]);
    });
});

/** a socket made by hand: what `expire` looks at, and how often it was destroyed */
class Fake {
    destroyed = false;
    destroyCalls = 0;
    writableEnded = false;
    readableFlowing: boolean | null = null;
    bytesWritten = 0;
    writableLength = 0;
    on() {
        return this;
    }
    once() {
        return this;
    }
    end() {
        return this;
    }
    listenerCount() {
        return 0;
    }
    listeners() {
        return [];
    }
    destroy() {
        this.destroyed = true;
        this.destroyCalls++;
        return this;
    }
}
const IDLE = 60;

describe('R14SB-5, QB6 / REQ-S118, REQ-S112 point 3: an upgrade that comes while the last transport is closed gets the life of REQ-S136', () => {
    it('R14SB-5: closed after the dispatcher\'s listener had it, before its setImmediate (REQ-S89 point 2): destroyed after a period, nobody told', async () => {
        const server = createServer();
        const told: string[] = [];
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: (_u, m) => void told.push(m) });
        const f = new Fake();
        // emitted past the dispatcher's emit (as an emit put back would): only its listener sees it, and decides at the next turn
        Object.getPrototypeOf(Object.getPrototypeOf(server)).emit.call(server, 'upgrade', { url: '/ws', headers: {} }, f, Buffer.alloc(0));
        await t.close();
        await sleep(IDLE * 5);
        expect({ destroyCalls: f.destroyCalls, told }).toEqual({ destroyCalls: 1, told: [] });
    });

    it('R14SB-5 with a real connection: the socket is ended, and the caller\'s server.close() returns', async () => {
        const server = createServer((_q, res) => res.end('ok'));
        const port = await listening(server);
        const before = server.emit;
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE });
        // an emit taken before the transport, put back with a wrapper that closes the last transport after the event
        server.emit = function (this: unknown, event: string, ...args: unknown[]) {
            const heard = (before as (...a: unknown[]) => boolean).call(this, event, ...args);
            if (event === 'upgrade') void t.close();
            return heard;
        } as typeof server.emit;
        const c = await raw(port);
        c.send(upgradeText('/ws'));
        expect(await c.until(null, IDLE * 12)).toBe(true);
        expect(c.got()).toBe('');
        const closed = await new Promise<boolean>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve(true));
            setTimeout(() => resolve(false), IDLE * 8).unref();
        });
        expect(closed).toBe(true);
    });

    it('QB6: a wrapper above the dispatcher\'s emit closes the last transport before it hands the upgrade on: destroyed after a period', async () => {
        const server = createServer();
        const told: string[] = [];
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: (_u, m) => void told.push(m) });
        const below = server.emit;
        server.emit = function (this: unknown, event: string, ...args: unknown[]) {
            if (event === 'upgrade') void t.close();
            return (below as (...a: unknown[]) => boolean).call(this, event, ...args);
        } as typeof server.emit;
        const f = new Fake();
        server.emit('upgrade', { url: '/ws', headers: {} }, f, Buffer.alloc(0));
        await sleep(IDLE * 5);
        expect({ destroyCalls: f.destroyCalls, told }).toEqual({ destroyCalls: 1, told: [] });
    });

    it('QB6 with a real connection: the socket is ended, and the caller\'s server.close() returns', async () => {
        const server = createServer((_q, res) => res.end('ok'));
        const port = await listening(server);
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE });
        const below = server.emit;
        server.emit = function (this: unknown, event: string, ...args: unknown[]) {
            if (event === 'upgrade') void t.close();
            return (below as (...a: unknown[]) => boolean).call(this, event, ...args);
        } as typeof server.emit;
        const c = await raw(port);
        c.send(upgradeText('/ws'));
        expect(await c.until(null, IDLE * 12)).toBe(true);
        const closed = await new Promise<boolean>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve(true));
            setTimeout(() => resolve(false), IDLE * 8).unref();
        });
        expect(closed).toBe(true);
    });

    it('an upgrade a caller\'s listener takes, after the transport was closed, is the caller\'s: not ended (as without the transport)', async () => {
        const server = createServer();
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE });
        const below = server.emit;
        server.emit = function (this: unknown, event: string, ...args: unknown[]) {
            if (event === 'upgrade') void t.close();
            return (below as (...a: unknown[]) => boolean).call(this, event, ...args);
        } as typeof server.emit;
        server.on('upgrade', () => {});
        const f = new Fake();
        server.emit('upgrade', { url: '/ws', headers: {} }, f, Buffer.alloc(0));
        await sleep(IDLE * 5);
        expect(f.destroyCalls).toBe(0);
    });
});

describe('QB2 / REQ-S112 point 2: a hub whose accept throws', () => {
    it('the connection is ended at once, onError is told, and nothing escapes', async () => {
        const told: string[] = [];
        const broken = { maxFrameChars: 1000, accept: () => { throw new Error('the hub broke'); } } as unknown as HubType;
        const t = await serveWebSocket(broken, { idleTimeoutMs: 60_000, onError: (_u, m) => void told.push(m) });
        cleanup.push(() => t.close());
        const ws = new WebSocket(`ws://127.0.0.1:${t.port}/`);
        ws.on('error', () => {});
        const closed = await new Promise<boolean>((resolve) => {
            ws.once('close', () => resolve(true));
            setTimeout(() => resolve(false), 1500).unref();
        });
        expect(closed).toBe(true);
        expect(told).toEqual(['a WebSocket connection could not be handed to the hub, and is ended: the hub broke (REQ-S112)']);
        expect(t.connections).toBe(0);
    });
});

describe('R14SB-4 (C4) / REQ-S136: a request and an answer of two kinds are not answered', () => {
    for (const event of ['checkExpectation', 'checkContinue'] as const) {
        it(`${event}: an HTTP/2 request with an HTTP/1.1 answer, and an HTTP/1.1 request with an HTTP/2 answer`, async () => {
            const server = createServer();
            const t = await serveWebSocket(hub(), { server, path: '/ws' });
            cleanup.push(() => t.close());
            const h1 = new ServerResponse(new IncomingMessage(new Socket()));
            const pairs: [unknown, unknown][] = [
                [Object.create(Http2ServerRequest.prototype) as unknown, h1],
                [new IncomingMessage(new Socket()), Object.create(Http2ServerResponse.prototype) as unknown],
            ];
            const seen: string[] = [];
            for (const [req, res] of pairs) {
                try {
                    server.emit(event, req, res);
                    seen.push('nothing thrown');
                } catch (e) {
                    seen.push(`threw ${(e as Error).message}`);
                }
            }
            expect(seen).toEqual(['nothing thrown', 'nothing thrown']);
            expect({ status: h1.statusCode, ended: h1.writableEnded, sent: h1.headersSent }).toEqual({ status: 200, ended: false, sent: false });
        });
    }
});
