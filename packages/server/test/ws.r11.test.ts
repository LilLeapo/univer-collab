/**
 * Round 11 of the transport review (spec 06 §7, REQ-S30, REQ-S31, REQ-S87, REQ-S89, REQ-S112, REQ-S117, REQ-S118,
 * LIM-52; findings R11SA-1, R11SA-2, R11SA-6, R11SB-1, R11SB-2, R11SB-4, R11SB-5). What "taken" means now: changed
 * since the socket was last at rest (REQ-S117). A connection kept alive has answered requests before its upgrade; a
 * TLS socket and a monitored one have `'error'` listeners before anybody takes them; neither is somebody else's.
 * Real loopback sockets (TLS with a certificate made for these tests); the observers' thenables run in child
 * processes, where a rejection nobody handles ends the process and its exit code is the observation.
 */
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request, Server as HttpServer, createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex as DuplexStream, PassThrough } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

import { KEY, CERT } from './loopback-tls';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

let keys = 0;
const hello = () => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: `k${keys++}` });
const hub = () => new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TAKEN = /taken by somebody else/;
const BYPASSED = /no longer passed through the transports' dispatcher \(somebody put back an emit taken before it\?\): it is put on again/;
const UNREADABLE = /could not be looked at or answered/;
const ANSWER = 'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p.then(() => 'resolved'), sleep(ms).then(() => `not resolved after ${ms} ms`)]);

type Kind = 'http' | 'https';

/** a server of the caller (TLS for `https`), listening; its sockets are destroyed and it is closed after the test */
async function callersServer(kind: Kind = 'http', handler: RequestListener = (_q, res) => res.end('ok')): Promise<{ http: Server; port: number; connections: () => number }> {
    const http = (kind === 'https' ? createHttpsServer({ key: KEY, cert: CERT }, handler) : createServer(handler)) as unknown as Server;
    const sockets = new Set<Duplex>();
    let connections = 0;
    http.on('connection', (s: Duplex) => {
        connections++;
        sockets.add(s);
        s.once('close', () => sockets.delete(s));
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        http.closeAllConnections();
        http.close(() => r());
    }));
    return { http, port: (http.address() as { port: number }).port, connections: () => connections };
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

/** A WebSocket client: the type of the first message after a hello, or how it ended ('refused <status>', 'closed <code>', 'error: …') */
function client(url: string, opts: { agent?: Agent; ms?: number } = {}): Promise<string> {
    return new Promise((resolve) => {
        const ws = new WebSocket(url, { handshakeTimeout: opts.ms ?? 1500, rejectUnauthorized: false, ...(opts.agent ? { agent: opts.agent } : {}) });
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
        setTimeout(() => end('open, nothing yet'), (opts.ms ?? 1500) + 200);
    });
}

/** a masked text frame, as a client sends one */
function textFrame(text: string): Buffer {
    const payload = Buffer.from(text);
    const mask = Buffer.from([1, 2, 3, 4]);
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x81, 0x80 | n]) : Buffer.from([0x81, 0x80 | 126, n >> 8, n & 255]);
    return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))]);
}

/** the first frame's text in what a server sent after its 101, or null while it is not all there */
function firstFrame(buf: Buffer): string | null {
    if (buf.length < 2) return null;
    let n = buf[1]! & 127;
    let at = 2;
    if (n === 126) {
        if (buf.length < 4) return null;
        n = buf.readUInt16BE(2);
        at = 4;
    } else if (n === 127) {
        if (buf.length < 10) return null;
        n = Number(buf.readBigUInt64BE(2));
        at = 10;
    }
    return buf.length < at + n ? null : buf.subarray(at, at + n).toString();
}

interface Talk {
    /** the status line of each answer to a GET */
    answers: string[];
    /** the status line of the answer to the upgrade ('' when none came) */
    upgrade: string;
    /** the type of the first message after a hello on the WebSocket connection */
    first: string;
}

/**
 * One connection (TLS for `https`): `gets` requests, each answered before the next is sent, then an upgrade for
 * `path` on the same connection; then a hello, as the hub's clients send one.
 */
function keptAlive(port: number, path: string, gets: number, kind: Kind = 'http', before?: (s: Duplex) => Promise<void>): Promise<Talk> {
    return new Promise((resolve) => {
        const s: Duplex = kind === 'https' ? tlsConnect({ port, host: '127.0.0.1', rejectUnauthorized: false }) : connect({ port, host: '127.0.0.1' });
        cleanup.push(() => void s.destroy());
        const talk: Talk = { answers: [], upgrade: '', first: '' };
        let buf = Buffer.alloc(0);
        let left = gets;
        let phase: 'get' | 'upgrade' | 'ws' = gets > 0 ? 'get' : 'upgrade';
        let done = false;
        const end = () => {
            if (done) return;
            done = true;
            s.destroy();
            resolve(talk);
        };
        const send = () => s.write(phase === 'get' ? 'GET /page HTTP/1.1\r\nHost: x\r\n\r\n' : upgradeText(path));
        s.on('error', end);
        s.on('close', end);
        s.on('data', (d: Buffer) => {
            buf = Buffer.concat([buf, d]);
            for (;;) {
                if (phase === 'ws') {
                    const t = firstFrame(buf);
                    if (t !== null) {
                        talk.first = t.startsWith('{') ? (JSON.parse(t) as { type: string }).type : t;
                        end();
                    }
                    return;
                }
                const i = buf.indexOf('\r\n\r\n');
                if (i < 0) return;
                const head = buf.subarray(0, i).toString('latin1');
                const status = head.split('\r\n')[0]!;
                if (phase === 'get') {
                    const m = /content-length: *(\d+)/i.exec(head);
                    const need = i + 4 + (m ? Number(m[1]) : 0);
                    if (buf.length < need) return;
                    buf = buf.subarray(need);
                    talk.answers.push(status);
                    if (--left > 0) {
                        send();
                        continue;
                    }
                    phase = 'upgrade';
                    if (before) void before(s).then(send);
                    else send();
                    continue;
                }
                talk.upgrade = status;
                buf = buf.subarray(i + 4);
                if (!status.includes(' 101 ')) return end();
                phase = 'ws';
                s.write(textFrame(hello()));
            }
        });
        send();
        setTimeout(end, 2000);
    });
}

/** an upgrade request for `target` on a bare TCP socket: everything the server sends in `ms` */
function rawUpgrade(port: number, target: string, ms = 300): Promise<string> {
    return new Promise((resolve) => {
        const s = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
        let text = '';
        s.on('data', (d) => void (text += d.toString('latin1')));
        s.on('error', () => {});
        s.write(upgradeText(target));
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

/** a transport on the caller's server, in the state given: as attached, or with the emit taken before it put back (REQ-S89 point 2) */
async function transport(http: Server, state: 'normal' | 'put back', opts: { path?: string } = { path: '/ws' }): Promise<{ t: Awaited<ReturnType<typeof serveWebSocket>>; told: string[] }> {
    const before = http.emit;
    const told: string[] = [];
    const t = await serveWebSocket(hub(), { server: http, ...opts, onError: (_u, m) => void told.push(m) });
    cleanup.push(() => t.close());
    if (state === 'put back') http.emit = before;
    return { t, told };
}

describe('R11SA-1 / R11SB-2 / REQ-S112 / REQ-S117: an upgrade on a connection that answered requests before is answered', () => {
    for (const gets of [1, 3]) {
        it(`the transport's own server: ${gets} request(s), each answered 426, then an upgrade on the same connection gets 101 and a welcome; close() resolves`, async () => {
            const told: string[] = [];
            const t = await serveWebSocket(hub(), { onError: (_u, m) => void told.push(m) });
            const talk = await keptAlive(t.port, '/', gets);
            expect(talk).toEqual({ answers: Array<string>(gets).fill('HTTP/1.1 426 Upgrade Required'), upgrade: 'HTTP/1.1 101 Switching Protocols', first: 'welcome' });
            expect(told).toEqual([]);
            expect(await within(t.close(), 3000)).toBe('resolved');
        });

        for (const kind of ['http', 'https'] as const) {
            for (const state of ['normal', 'put back'] as const) {
                it(`a caller's ${kind} server${state === 'put back' ? ', its emit put back (REQ-S89 point 2)' : ''}: ${gets} request(s) answered 200, then an upgrade on the same connection gets 101 and a welcome`, async () => {
                    const got = uncaught();
                    const { http, port } = await callersServer(kind);
                    const { told } = await transport(http, state);
                    const talk = await keptAlive(port, '/ws', gets, kind);
                    expect(talk).toEqual({ answers: Array<string>(gets).fill('HTTP/1.1 200 OK'), upgrade: 'HTTP/1.1 101 Switching Protocols', first: 'welcome' });
                    expect(told.filter((m) => !BYPASSED.test(m))).toEqual([]);
                    expect(got).toEqual([]);
                });
            }
        }
    }

    it('ws\'s client with a keep-alive agent (one socket): two pages, then the WebSocket on the same connection gets a welcome', async () => {
        const { http, port, connections } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        cleanup.push(() => agent.destroy());
        const get = () => new Promise<number>((resolve) => {
            request({ host: '127.0.0.1', port, path: '/page', agent }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode ?? 0));
            }).end();
        });
        expect([await get(), await get()]).toEqual([200, 200]);
        await sleep(20);
        expect(await client(`ws://127.0.0.1:${port}/ws`, { agent })).toBe('welcome');
        expect(connections()).toBe(1);
        expect(told).toEqual([]);
    });

    it('Node\'s default agent (it keeps connections alive since Node 19): a page, then an upgrade request on the same socket gets 101', async () => {
        const { http, port, connections } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        await new Promise<void>((res) => request({ port, host: '127.0.0.1', path: '/page' }, (r) => {
            r.resume();
            r.on('end', () => res());
        }).end());
        await sleep(20);
        const outcome = await new Promise<string>((res) => {
            const q = request({ port, host: '127.0.0.1', path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } });
            q.on('upgrade', (r, s) => {
                s.destroy();
                res(`upgrade ${r.statusCode} reused ${q.reusedSocket}`);
            });
            q.on('response', (r) => {
                r.resume();
                res(`response ${r.statusCode}`);
            });
            q.on('error', (e) => res(`error ${e.message}`));
            q.end();
            setTimeout(() => res('no answer'), 1500);
        });
        expect(outcome).toBe('upgrade 101 reused true');
        expect(connections()).toBe(1);
        expect(told).toEqual([]);
    });

    it('a connection opened before the transport was attached that answers a request after it: its upgrade is answered (the dispatcher sees it at rest at that request)', async () => {
        const { http, port } = await callersServer('http');
        let told: string[] | null = null;
        let pages = 0;
        // the transport is attached while the first page is answered: it saw neither the connection nor that page
        http.prependListener('request', () => {
            if (++pages === 1) void transport(http, 'normal').then((x) => void (told = x.told));
        });
        const talk = await keptAlive(port, '/ws', 2, 'http');
        expect(talk).toEqual({ answers: ['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK'], upgrade: 'HTTP/1.1 101 Switching Protocols', first: 'welcome' });
        expect(told).toEqual([]);
    });

    it('a request answered later than its request event (after the dispatcher saw it): the upgrade after it on that connection is answered (the dispatcher sees the socket at rest when the answer is finished)', async () => {
        const { http, port } = await callersServer('http', (_q, res) => void setTimeout(() => res.end('ok'), 5));
        const { told } = await transport(http, 'normal');
        expect(await keptAlive(port, '/ws', 2)).toEqual({ answers: ['HTTP/1.1 200 OK', 'HTTP/1.1 200 OK'], upgrade: 'HTTP/1.1 101 Switching Protocols', first: 'welcome' });
        expect(told).toEqual([]);
    });

    it('a request answered at once and an upgrade sent with it (pipelined): the upgrade is answered after the page', async () => {
        const { http, port } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        const got = await new Promise<{ text: string; first: string }>((resolve) => {
            const s = connect({ port, host: '127.0.0.1' });
            cleanup.push(() => void s.destroy());
            let buf = Buffer.alloc(0);
            let sent = false;
            const end = (first: string) => {
                s.destroy();
                resolve({ text: buf.toString('latin1').split('\r\n\r\n').slice(0, 3).join(' | ').replace(/\r\n/g, ' / '), first });
            };
            s.on('error', () => end('error'));
            s.on('data', (d: Buffer) => {
                buf = Buffer.concat([buf, d]);
                const at = buf.indexOf('101 Switching Protocols');
                if (at < 0) return;
                const head = buf.indexOf('\r\n\r\n', at);
                if (head < 0) return;
                if (!sent) {
                    sent = true;
                    s.write(textFrame(hello()));
                }
                const t = firstFrame(buf.subarray(head + 4));
                if (t !== null) end((JSON.parse(t) as { type: string }).type);
            });
            s.write(`GET /page HTTP/1.1\r\nHost: x\r\n\r\n${upgradeText('/ws')}`);
            setTimeout(() => end('nothing'), 1500);
        });
        expect(got.first).toBe('welcome');
        expect(got.text.startsWith('HTTP/1.1 200 OK')).toBe(true);
        expect(told).toEqual([]);
    });

    it('LIM-52: a connection that answered its requests before any transport was attached, and is upgraded after: it is taken for taken, left alone, and onError is told', async () => {
        const { http, port } = await callersServer('http');
        let told: string[] = [];
        const talk = await keptAlive(port, '/ws', 1, 'http', async () => {
            told = (await transport(http, 'normal')).told;
        });
        expect(talk).toEqual({ answers: ['HTTP/1.1 200 OK'], upgrade: '', first: '' });
        expect(told.filter((m) => TAKEN.test(m))).toHaveLength(1);
    });
});

describe('R11SB-1 / REQ-S112 / REQ-S117: in the state of REQ-S89 point 2, a socket whose error listeners were there at rest is answered', () => {
    for (const when of ['before', 'after'] as const) {
        it(`a monitor that puts an error listener on every connection, attached ${when} the transport: the first upgrade and the next are served`, async () => {
            const { http, port } = await callersServer('http');
            const monitor = (s: Duplex) => void s.on('error', () => {});
            if (when === 'before') http.on('connection', monitor);
            const { told } = await transport(http, 'put back');
            if (when === 'after') http.on('connection', monitor);
            expect(await client(`ws://127.0.0.1:${port}/ws`)).toBe('welcome');
            expect(await client(`ws://127.0.0.1:${port}/ws`)).toBe('welcome');
            expect(told.filter((m) => TAKEN.test(m))).toEqual([]);
        });
    }

    it('a TLS socket (it has an error listener of its own): served on a fresh connection', async () => {
        const { http, port } = await callersServer('https');
        const { told } = await transport(http, 'put back');
        expect(await client(`wss://127.0.0.1:${port}/ws`)).toBe('welcome');
        expect(await client(`wss://127.0.0.1:${port}/ws`)).toBe('welcome');
        expect(told.filter((m) => TAKEN.test(m))).toEqual([]);
    });

    it('a request handler that puts an error listener on its connection: the upgrade after it on that connection is served', async () => {
        const { http, port } = await callersServer('http', (req, res) => {
            req.socket.on('error', () => {});
            res.end('ok');
        });
        const { told } = await transport(http, 'put back');
        expect(await keptAlive(port, '/ws', 1)).toEqual({ answers: ['HTTP/1.1 200 OK'], upgrade: 'HTTP/1.1 101 Switching Protocols', first: 'welcome' });
        expect(told.filter((m) => TAKEN.test(m))).toEqual([]);
    });
});

describe('R11SB-1 / REQ-S112 point 2 / REQ-S118: a caller\'s listener that answers or takes the upgrade, at once or in the same turn, keeps it', () => {
    type Taker = (socket: Duplex, req: IncomingMessage, head: Buffer, own: WebSocketServer, caller: string[]) => void;
    const takers: Record<string, { take: Taker; sees: 'answer' | 'nothing' | 'caller-hello' }> = {
        'answers 503 at once': { take: (s) => void s.end(ANSWER), sees: 'answer' },
        'destroys it at once': { take: (s) => void s.destroy(), sees: 'nothing' },
        'answers 503 at the next tick': { take: (s) => process.nextTick(() => s.end(ANSWER)), sees: 'answer' },
        'destroys it in a promise': { take: (s) => queueMicrotask(() => s.destroy()), sees: 'nothing' },
        'hands it to its own WebSocket server in a promise': {
            take: (s, req, head, own, caller) =>
                void Promise.resolve().then(() => {
                    try {
                        own.handleUpgrade(req, s, head, (ws) => own.emit('connection', ws, req));
                    } catch (e) {
                        caller.push((e as Error).message);
                    }
                }),
            sees: 'caller-hello',
        },
    };
    const places = {
        'a once listener before the dispatcher\'s': (http: Server, f: (...a: unknown[]) => void) => http.prependOnceListener('upgrade', f),
        'a once listener after it': (http: Server, f: (...a: unknown[]) => void) => http.once('upgrade', f),
        'a listener before it': (http: Server, f: (...a: unknown[]) => void) => http.prependListener('upgrade', f),
        'a listener after it': (http: Server, f: (...a: unknown[]) => void) => http.on('upgrade', f),
    };
    for (const [place, put] of Object.entries(places)) {
        for (const [what, { take, sees }] of Object.entries(takers)) {
            it(`${place} that ${what}: the caller's answer and nothing else, nothing thrown, onError told at most once that it was taken`, async () => {
                const got = uncaught();
                const { http, port } = await callersServer('http');
                const { t, told } = await transport(http, 'put back');
                const own = callersEndpoint();
                const caller: string[] = [];
                put(http, ((req: IncomingMessage, socket: Duplex, head: Buffer) => take(socket, req, head, own, caller)) as (...a: unknown[]) => void);
                const text = await rawUpgrade(port, '/ws', 400);
                if (sees === 'answer') expect(text).toBe(ANSWER);
                if (sees === 'nothing') expect(text).toBe('');
                if (sees === 'caller-hello') {
                    expect(text.match(/HTTP\/1\.1 101 /g) ?? []).toHaveLength(1);
                    expect(text).toContain('caller-hello');
                }
                expect(caller).toEqual([]);
                expect(got).toEqual([]);
                expect(t.connections).toBe(0);
                expect(told.filter((m) => TAKEN.test(m)).length).toBeLessThanOrEqual(1);
                expect(told.filter((m) => BYPASSED.test(m))).toHaveLength(1);
                expect(told.filter((m) => !TAKEN.test(m) && !BYPASSED.test(m))).toEqual([]);
            });
        }
    }

    it('REQ-S118: a once listener before the dispatcher\'s that closes the last transport at the next tick and leaves the socket to somebody else: nothing is written into it', async () => {
        const got = uncaught();
        const { http, port } = await callersServer('http');
        const { t } = await transport(http, 'put back');
        http.prependOnceListener('upgrade', () => process.nextTick(() => void t.close()));
        expect(await rawUpgrade(port, '/ws')).toBe('');
        expect(got).toEqual([]);
    });

    it('a once listener before the dispatcher\'s that takes it at the next tick: the transport is told once, and serves the next upgrade', async () => {
        const { http, port } = await callersServer('http');
        const { told } = await transport(http, 'put back');
        http.prependOnceListener('upgrade', (_req: IncomingMessage, socket: Duplex) => process.nextTick(() => socket.end(ANSWER)));
        expect(await rawUpgrade(port, '/ws')).toBe(ANSWER);
        expect(told.filter((m) => TAKEN.test(m))).toHaveLength(1);
        expect(await client(`ws://127.0.0.1:${port}/ws`)).toBe('welcome');
    });
});

describe('R11SA-1 / R11SB-2 / REQ-S31: close() of a transport with a server of its own resolves, whatever its sockets are', () => {
    it('a socket the dispatcher left alone (written to by a function above it in the server\'s emit) is ended by close()', async () => {
        // the server of the transport's own, as it is made: nothing else hands it over
        const listen = HttpServer.prototype.listen;
        let own: Server | undefined;
        HttpServer.prototype.listen = function (this: Server, ...a: unknown[]) {
            own = this;
            return Reflect.apply(listen, this, a) as Server;
        } as typeof listen;
        let t: Awaited<ReturnType<typeof serveWebSocket>>;
        const told: string[] = [];
        try {
            t = await serveWebSocket(hub(), { onError: (_u, m) => void told.push(m) });
        } finally {
            HttpServer.prototype.listen = listen;
        }
        const dispatcher = own!.emit;
        own!.emit = function (this: unknown, event: string | symbol, ...a: unknown[]) {
            if (event === 'upgrade') (a[1] as Duplex).write('x');
            return Reflect.apply(dispatcher, this, [event, ...a]) as boolean;
        } as typeof dispatcher;
        const s = connect({ port: t.port, host: '127.0.0.1' });
        s.on('error', () => {});
        let closed = false;
        s.on('close', () => void (closed = true));
        // read, so that the end of the connection is seen
        s.resume();
        s.write(upgradeText('/'));
        await sleep(100);
        expect(told.filter((m) => TAKEN.test(m))).toHaveLength(1);
        expect(closed).toBe(false);
        expect(await within(t.close(), 3000)).toBe('resolved');
        for (let i = 0; i < 100 && !closed; i++) await sleep(10);
        expect(closed).toBe(true);
    });

    it('A\'s t2 and B\'s p2b: a request and an upgrade on one connection, the peer gone or not: close() resolves', async () => {
        for (const peer of ['stays', 'leaves']) {
            const t = await serveWebSocket(hub(), {});
            const s = connect({ port: t.port, host: '127.0.0.1' });
            s.on('error', () => {});
            let n = 0;
            s.on('data', () => {
                if (++n === 1) s.write(upgradeText('/'));
            });
            s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
            await sleep(200);
            if (peer === 'leaves') s.destroy();
            expect({ peer, closed: await within(t.close(), 3000) }).toEqual({ peer, closed: 'resolved' });
            s.destroy();
        }
    });
});

describe('R11SB-4 / REQ-S112 points 1 and 6: nothing is thrown out of the server\'s events, whatever is emitted by hand', () => {
    const HANDED = /could not be handed to the WebSocket server, and is left alone/;
    /** a socket emitted by hand; what onError is told for an upgrade for /ws (a transport's path) and for /other (none's) */
    const junk: Record<string, { make: () => unknown; ws: RegExp; other: RegExp }> = {
        'undefined': { make: () => undefined, ws: TAKEN, other: TAKEN },
        'null': { make: () => null, ws: TAKEN, other: TAKEN },
        'a number': { make: () => 5, ws: TAKEN, other: TAKEN },
        'an empty object': { make: () => ({}), ws: TAKEN, other: TAKEN },
        'an object without a prototype': { make: () => Object.create(null) as unknown, ws: TAKEN, other: TAKEN },
        'an array': { make: () => [], ws: TAKEN, other: TAKEN },
        'a stream whose destroyed throws': {
            make: () => Object.defineProperty(new PassThrough(), 'destroyed', { get: () => { throw new Error('no'); } }),
            ws: UNREADABLE,
            other: UNREADABLE,
        },
        'a stream whose end throws': { make: () => Object.assign(new PassThrough(), { end: () => { throw new Error('no end'); } }), ws: HANDED, other: UNREADABLE },
    };
    for (const [what, { make, ...expected }] of Object.entries(junk)) {
        for (const target of ['/ws', '/other'] as const) {
            it(`an upgrade for ${target} emitted with ${what} for its socket: nothing thrown, onError told once, no connection`, async () => {
                const { http } = await callersServer('http');
                const { t, told } = await transport(http, 'normal');
                expect(() => http.emit('upgrade', { url: target, headers: {} }, make(), Buffer.alloc(0))).not.toThrow();
                expect(told).toEqual([expect.stringMatching(target === '/ws' ? expected.ws : expected.other) as unknown as string]);
                expect(t.connections).toBe(0);
            });
        }
    }

    it('V5: a socket that is null is taken (no socket at all), not an exception caught', async () => {
        const { http } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        http.emit('upgrade', { url: '/ws', headers: {} }, null, Buffer.alloc(0));
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(TAKEN);
    });

    it('an upgrade whose request has a url that throws: nothing thrown, onError told it could not be looked at', async () => {
        const { http } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        const req = { headers: {}, get url(): string { throw new Error('no url'); } };
        expect(() => http.emit('upgrade', req, new PassThrough(), Buffer.alloc(0))).not.toThrow();
        expect(told).toEqual([expect.stringMatching(UNREADABLE) as unknown as string]);
        expect(told[0]).toContain('no url');
    });

    it('the same in the state of REQ-S89 point 2 (the dispatcher\'s listener): nothing thrown, onError told once the turn is over', async () => {
        const { http } = await callersServer('http');
        const { told } = await transport(http, 'put back');
        for (const s of [null, {}, Object.create(null) as unknown]) expect(() => http.emit('upgrade', { url: '/ws', headers: {} }, s, Buffer.alloc(0))).not.toThrow();
        await new Promise((r) => setImmediate(r));
        expect(told.filter((m) => TAKEN.test(m))).toHaveLength(3);
    });

    it('V12: in that state, an upgrade emitted without a request is none: the dispatcher\'s listener does nothing (it is not put on again, nobody is told)', async () => {
        const { http } = await callersServer('http');
        const before = http.emit;
        const { told } = await transport(http, 'put back');
        const socket = new PassThrough();
        for (const req of [null, undefined, 5]) expect(() => http.emit('upgrade', req, socket, Buffer.alloc(0))).not.toThrow();
        await new Promise((r) => setImmediate(r));
        expect(told).toEqual([]);
        expect(http.emit).toBe(before);
        expect(socket.read()).toBe(null);
    });

    it('the transport\'s listeners of the connections and the requests throw nothing, whatever they are given', async () => {
        const { http } = await callersServer('http');
        const before = new Set([...http.listeners('connection'), ...http.listeners('secureConnection'), ...http.listeners('request')]);
        await transport(http, 'normal');
        const mine = (event: string) => http.listeners(event).filter((f) => !before.has(f)) as ((...a: unknown[]) => void)[];
        expect(mine('connection')).toHaveLength(1);
        expect(mine('secureConnection')).toHaveLength(1);
        expect(mine('request')).toHaveLength(1);
        const odd = [undefined, null, 5, {}, Object.create(null) as unknown, { get socket(): never { throw new Error('no'); } }, { socket: { get bytesWritten(): never { throw new Error('no'); } } }];
        for (const a of odd) {
            for (const b of odd) {
                for (const f of [...mine('connection'), ...mine('secureConnection'), ...mine('request')]) expect(() => f(a, b)).not.toThrow();
            }
        }
        await new Promise((r) => process.nextTick(r));
    });

    it('when the last transport is closed, its listeners are gone with it', async () => {
        const { http } = await callersServer('http');
        const count = () => ['connection', 'secureConnection', 'request', 'upgrade'].map((e) => http.listenerCount(e));
        const was = count();
        const { t } = await transport(http, 'normal');
        const { t: t2 } = await transport(http, 'normal', { path: '/other' });
        expect(count()).toEqual([was[0]! + 1, was[1]! + 1, was[2]! + 1, was[3]! + 1]);
        await t.close();
        expect(count()).toEqual([was[0]! + 1, was[1]! + 1, was[2]! + 1, was[3]! + 1]);
        await t2.close();
        expect(count()).toEqual(was);
    });
});

describe('R11SA-6 / R11SB-5: what makes a socket taken, one thing at a time (the reviewers\' surviving mutants)', () => {
    /** a function above the dispatcher in the server's emit that does `f` to the socket of an upgrade, then passes it on */
    function above(http: Server, f: (s: Duplex) => void): void {
        const dispatcher = http.emit;
        http.emit = function (this: unknown, event: string | symbol, ...a: unknown[]) {
            if (event === 'upgrade') f(a[1] as Duplex);
            return Reflect.apply(dispatcher, this, [event, ...a]) as boolean;
        } as typeof dispatcher;
    }

    it('V1 / WC: a socket destroyed above the dispatcher is taken: not handed to ws, onError told', async () => {
        const { http, port } = await callersServer('http');
        const { t, told } = await transport(http, 'normal');
        above(http, (s) => s.destroy());
        expect(await rawUpgrade(port, '/ws')).toBe('');
        expect(told).toEqual([expect.stringMatching(TAKEN) as unknown as string]);
        expect(t.connections).toBe(0);
    });

    it('V2 / WB: a socket ended above the dispatcher (nothing written) is taken: not handed to ws, onError told', async () => {
        const { http, port } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        above(http, (s) => s.end());
        expect(await rawUpgrade(port, '/ws')).toBe('');
        expect(told).toEqual([expect.stringMatching(TAKEN) as unknown as string]);
    });

    it('V3 / WA: a stream with bytes still waiting to be written is taken (a net.Socket counts them in bytesWritten too; a Duplex need not)', async () => {
        const { http } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        const s = new DuplexStream({ write: () => {}, read: () => {} });
        s.write('x');
        expect(s.writableLength).toBe(1);
        http.emit('upgrade', { url: '/ws', headers: {} }, s, Buffer.alloc(0));
        expect(told).toEqual([expect.stringMatching(TAKEN) as unknown as string]);
    });

    it('V7: a socket taken above the dispatcher, on a server with listeners of the caller\'s, goes on to them as without the transports', async () => {
        const { http, port } = await callersServer('http');
        const { told } = await transport(http, 'normal');
        const seen: string[] = [];
        http.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
            seen.push(req.url ?? '');
            socket.destroy();
        });
        above(http, (s) => s.write(ANSWER));
        expect(await rawUpgrade(port, '/ws')).toBe(ANSWER);
        expect(seen).toEqual(['/ws']);
        expect(told.filter((m) => TAKEN.test(m))).toHaveLength(1);
    });

    it('V8b: of two transports on a server, only the one whose path the taken upgrade has is told', async () => {
        const { http, port } = await callersServer('http');
        const a = await transport(http, 'normal', { path: '/a' });
        const b = await transport(http, 'normal', { path: '/b' });
        above(http, (s) => s.end(ANSWER));
        expect(await rawUpgrade(port, '/a')).toBe(ANSWER);
        expect(a.told.filter((m) => TAKEN.test(m))).toHaveLength(1);
        expect(b.told).toEqual([]);
    });
});

describe('R11SA-2 / REQ-S30: a thenable whose then makes a promise that rejects, returned by verify or an observer, does not end the process', () => {
    it('in a child process (exit code 0) for verify, the transport\'s onError, the hub\'s onError and the room\'s clientId', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'univer-collab-ws-r11-'));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const repo = fileURLToPath(new URL('../../../', import.meta.url));
        // Node runs the sources itself (types taken out); these hooks resolve the workspace's names and paths without
        // extensions, apply a mutant (UC_MUTANT, as the vitest plugin does) and, with UC_SWAP_DIR, run the server's
        // storage.ts, ws.ts and room.ts from that directory instead (how a fix is shown to fail first on the old ones)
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
const { WebSocket } = createRequire(${JSON.stringify(`${repo}package.json`)})('ws');
const [kind, where] = process.argv.slice(2);
let calls = 0;
const thenable = (): any => {
    calls++;
    if (kind === 'async then') return { async then() { throw new Error('async then threw'); } };
    if (kind === 'then returns a rejected promise') return { then() { return Promise.reject(new Error('then made a rejected promise')); } };
    if (kind === 'then throws') return { then() { throw new Error('then threw'); } };
    return Promise.reject(new Error('rejected'));
};
const hello = ${JSON.stringify(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k' }))};
const hub = new Hub({
    storage: new MemoryStorage(),
    create: () => book(1, 2, 2),
    ...(where === 'the hub\\'s onError' ? { authenticate: () => { throw new Error('no authentication'); }, onError: () => thenable() } : {}),
    ...(where === 'clientId' ? { room: { clientId: () => thenable() } } : {}),
});
let result = '';
if (where === 'the transport\\'s onError') {
    const http = createServer();
    await serveWebSocket(hub, { server: http, path: '/ws', onError: () => thenable() });
    http.emit('upgrade', { url: '/ws', headers: {} }, null, Buffer.alloc(0));
    result = 'told';
} else {
    const t = await serveWebSocket(hub, where === 'verify' ? { verify: () => thenable() } : {});
    const ws = new WebSocket('ws://127.0.0.1:' + t.port + '/');
    ws.on('error', () => {});
    ws.on('open', () => ws.send(hello));
    ws.on('message', (d: Buffer) => { result ||= JSON.parse(d.toString()).type; });
    ws.on('unexpected-response', (_q: unknown, res: { statusCode: number }) => { result = 'refused ' + res.statusCode; });
}
await new Promise((r) => setTimeout(r, 300));
console.log(JSON.stringify({ result, calls }));
process.exit(0);
`);
        const run = (kind: string, where: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), kind, where], { timeout: 60_000 }, (e, out, err) => {
                resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out: String(out).trim().split('\n').at(-1) ?? '', err: String(err).split('\n').filter((l) => /Error|rejection/i.test(l)).slice(0, 2).join(' | ').slice(0, 200) });
            });
        });
        const rows: string[] = [];
        for (const where of ['verify', 'the transport\'s onError', 'the hub\'s onError', 'clientId']) {
            for (const kind of ['async then', 'then returns a rejected promise', 'then throws', 'a promise that rejects']) {
                const r = await run(kind, where);
                const seen = r.code === 0 ? (JSON.parse(r.out) as { result: string; calls: number }) : null;
                rows.push(`${where}, ${kind}: exit ${r.code}${r.code === 0 ? `, ${seen!.result}, called ${seen!.calls > 0}` : `: ${r.err}`}`);
            }
        }
        const expected = (where: string) => (where === 'verify' ? 'refused 401' : where === 'the transport\'s onError' ? 'told' : 'error');
        expect(rows).toEqual(['verify', 'the transport\'s onError', 'the hub\'s onError', 'clientId'].flatMap((where) => ['async then', 'then returns a rejected promise', 'then throws', 'a promise that rejects'].map((kind) => `${where}, ${kind}: exit 0, ${expected(where)}, called true`)));
    }, 300_000);
});
