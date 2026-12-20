/**
 * Round 15 of the transport review (spec 06 §7, REQ-S112, REQ-S117, REQ-S118, REQ-S136, REQ-S150, REQ-S159, REQ-S160; 10
 * LIM-52; findings R15SB-2, R15SB-4, R15SB-5, R15SB-6, R15SA-5 (MA2); doubts QB1 and QB3 of reviewer B). The listeners
 * the transport puts on a server, and takes off, whatever the caller's 'newListener' and 'removeListener' listeners
 * throw; whether anybody heard an upgrade that comes through a closed dispatcher; the period of an upgrade whose
 * transports were closed; what the hub is asked once; the error a hub's accept throws; a frame that comes with the
 * upgrade when the hub's accept throws; the second period on TLS.
 */
import type { Duplex } from 'node:stream';
import type { Hub as HubType } from '../src/index';
import { constants } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { connect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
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
function raw(port: number): Promise<{ sock: Socket; got: () => string; send: (t: string | Buffer) => void; closed: () => boolean; until: (re: RegExp | null, ms?: number) => Promise<boolean> }> {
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
                sock,
                got: () => buf,
                send: (t) => void sock.write(t),
                closed: () => closed,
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
async function listening(given: Server | ReturnType<typeof createHttps>): Promise<number> {
    const server = given as Server;
    await new Promise<void>((r) => void server.listen(0, '127.0.0.1', r));
    cleanup.push(
        () =>
            new Promise<void>((r) => {
                server.closeAllConnections();
                server.close(() => r());
                // a socket nobody reads (one left alone, on the code before the fix) would hold the close for its life
                setTimeout(r, 500).unref();
            }),
    );
    return (server.address() as { port: number }).port;
}

/** a socket of no connection: what the dispatcher looks at, and whether it was destroyed (ws.r14.test.ts) */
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

/** every event the transport puts a listener on, and the one a caller's observer of removals listens for */
const EVENTS = ['upgrade', 'connection', 'secureConnection', 'request', 'checkContinue', 'checkExpectation', 'newListener'] as const;
type Event = (typeof EVENTS)[number];
/** the listeners on the server that are not in `mine` (Node's own, the caller's), by event: what the transport has on it */
function theirs(server: Server, mine: Set<unknown>): string {
    const out: string[] = [];
    for (const e of [...EVENTS, 'removeListener']) {
        const n = server.listeners(e).filter((l) => !mine.has(l)).length;
        if (n > 0) out.push(`${e}:${n}`);
    }
    return out.length ? out.join(' ') : 'none';
}
const emitOf = (server: Server) => (Object.prototype.hasOwnProperty.call(server, 'emit') ? 'emit wrapped' : 'emit its own');
const settled = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error) => `rejected: ${e.message}`);
const called = <T>(f: () => T): { ok: T } | { threw: string } => {
    try {
        return { ok: f() };
    } catch (e) {
        return { threw: (e as Error).message };
    }
};

/**
 * A server with a caller's observer of 'newListener' or 'removeListener' that throws, while armed, for every listener
 * of `event` it does not know (the transport's), as the caller's code might for listeners it does not expect.
 */
function observed(kind: 'newListener' | 'removeListener', event: Event, withApp: boolean) {
    const server = createServer();
    const app = (_q: unknown, res: { end: (s: string) => void }) => res.end('app');
    const logger = () => {};
    const state = { armed: false, threw: 0 };
    const observer = (e: string | symbol, listener: unknown) => {
        if (state.armed && e === event && !mine.has(listener)) {
            state.threw++;
            throw new Error(`observer refuses ${event}`);
        }
    };
    // Node's own listeners (an HTTP server's 'connection'), and the caller's
    const mine = new Set<unknown>([app, logger, observer]);
    for (const e of [...EVENTS, 'removeListener']) for (const l of server.listeners(e)) mine.add(l);
    server.on(kind, observer);
    if (withApp) server.on('request', app);
    return { server, app, logger, state, mine };
}

describe('R15SB-4 / REQ-S160, REQ-S99, REQ-S159, §7 close(): the listeners of the transport, whatever the caller\'s observers throw', () => {
    // a row per event: what the caller's call did, and what of the transport is left on the server
    it('attach, an observer of new listeners that refuses the transport\'s for one event: serveWebSocket throws, and leaves nothing; a second one is attached and closed whole', async () => {
        const rows: string[] = [];
        for (const event of EVENTS) {
            const o = observed('newListener', event, event === 'request');
            await listening(o.server);
            o.state.armed = true;
            const first = await settled(Promise.resolve().then(() => serveWebSocket(hub(), { server: o.server, path: '/ws', onError: () => {} })));
            o.state.armed = false;
            const left = `${theirs(o.server, o.mine)}, ${emitOf(o.server)}`;
            const t = await serveWebSocket(hub(), { server: o.server, path: '/ws', onError: () => {} });
            const attached = theirs(o.server, o.mine);
            await t.close();
            rows.push(`${event}: ${first}; left ${left}; again ${attached}, closed: ${theirs(o.server, o.mine)}, ${emitOf(o.server)}`);
        }
        const all = (request: boolean) => `upgrade:1 connection:1 secureConnection:1 ${request ? 'request:1' : ''}${request ? ' ' : ''}checkContinue:1 checkExpectation:1${request ? '' : ' newListener:1'}`;
        expect(rows).toEqual(EVENTS.map((event) => `${event}: rejected: observer refuses ${event}; left none, emit its own; again ${all(event === 'request')}, closed: none, emit its own`));
    });

    it('attach, an observer of removed listeners that refuses: nothing is removed at attach; the transport is attached and closed whole', async () => {
        const rows: string[] = [];
        for (const event of EVENTS) {
            const o = observed('removeListener', event, event === 'request');
            await listening(o.server);
            o.state.armed = true;
            const first = await settled(Promise.resolve().then(() => serveWebSocket(hub(), { server: o.server, path: '/ws', onError: () => {} })));
            o.state.armed = false;
            rows.push(`${event}: ${first}; threw ${o.state.threw}`);
        }
        expect(rows).toEqual(EVENTS.map((event) => `${event}: resolved; threw 0`));
    });

    it('a failed attach takes off what it put on, the last first, and puts the server\'s emit back after', async () => {
        const server = createServer();
        const put: string[] = [];
        const taken: string[] = [];
        const known = new Set<unknown>();
        for (const e of [...EVENTS, 'removeListener']) for (const l of server.listeners(e)) known.add(l);
        const seenPut = (e: string | symbol, l: unknown) => {
            if (known.has(l)) return;
            if (e === 'upgrade') throw new Error('observer refuses upgrade');
            put.push(String(e));
        };
        const seenTaken = (e: string | symbol, l: unknown) => {
            if (!known.has(l)) taken.push(`${String(e)}${Object.prototype.hasOwnProperty.call(server, 'emit') ? '' : ' (emit back already)'}`);
        };
        known.add(seenPut);
        known.add(seenTaken);
        server.on('newListener', seenPut);
        server.on('removeListener', seenTaken);
        expect(called(() => serveWebSocket(hub(), { server, path: '/ws' }))).toEqual({ threw: 'observer refuses upgrade' });
        expect(put).toEqual(['connection', 'secureConnection', 'newListener', 'checkExpectation', 'checkContinue']);
        expect(taken).toEqual(['checkContinue', 'checkExpectation', 'newListener', 'secureConnection', 'connection']);
        expect(emitOf(server)).toBe('emit its own');
    });

    it('the caller\'s first request listener, an observer of new listeners that refuses the transport\'s: the caller\'s is put on, onError is told; the next one of the caller\'s puts the transport\'s on', async () => {
        const rows: string[] = [];
        for (const event of EVENTS) {
            const o = observed('newListener', event, false);
            await listening(o.server);
            const told: string[] = [];
            const t = await serveWebSocket(hub(), { server: o.server, path: '/ws', onError: (_u, m) => void told.push(m) });
            o.state.armed = true;
            const first = called(() => o.server.on('request', o.app));
            o.state.armed = false;
            const after = theirs(o.server, o.mine);
            const second = called(() => o.server.on('request', o.logger));
            const afterSecond = theirs(o.server, o.mine);
            const caller = o.server.listeners('request').filter((l) => l === o.app || l === o.logger).length;
            await t.close();
            rows.push(`${event}: ${'ok' in first ? 'put on' : `threw ${first.threw}`}, ${'ok' in second ? 'put on' : `threw ${second.threw}`}; ${after}; told ${told.length}; then ${afterSecond}; the caller's ${caller}; closed: ${theirs(o.server, o.mine)}`);
        }
        const rest = 'upgrade:1 connection:1 secureConnection:1';
        const tail = 'checkContinue:1 checkExpectation:1';
        expect(rows).toEqual(
            EVENTS.map((event) =>
                event === 'request'
                    ? `request: put on, put on; ${rest} ${tail} newListener:1; told 1; then ${rest} request:1 ${tail}; the caller's 2; closed: none`
                    : `${event}: put on, put on; ${rest} request:1 ${tail}; told 0; then ${rest} request:1 ${tail}; the caller's 2; closed: none`,
            ),
        );
    });

    it('the caller\'s first request listener, an observer of removed listeners that refuses the hook\'s removal: the transport\'s request listener is on all the same', async () => {
        const rows: string[] = [];
        for (const event of EVENTS) {
            const o = observed('removeListener', event, false);
            await listening(o.server);
            const t = await serveWebSocket(hub(), { server: o.server, path: '/ws', onError: () => {} });
            o.state.armed = true;
            const first = called(() => o.server.on('request', o.app));
            o.state.armed = false;
            rows.push(`${event}: ${'ok' in first ? 'put on' : `threw ${first.threw}`}; ${theirs(o.server, o.mine)}`);
            await t.close();
        }
        expect(rows).toEqual(EVENTS.map((event) => `${event}: put on; upgrade:1 connection:1 secureConnection:1 request:1 checkContinue:1 checkExpectation:1`));
    });

    for (const kind of ['removeListener', 'newListener'] as const) {
        it(`close, an observer of ${kind === 'removeListener' ? 'removed' : 'new'} listeners that refuses: every step of close() is taken (the connections ended, every listener off, the emit back)${kind === 'removeListener' ? ', and it rejects with what was thrown' : ''}; a second close() resolves`, async () => {
            const rows: string[] = [];
            for (const event of EVENTS) {
                const o = observed(kind, event, event !== 'newListener');
                const port = await listening(o.server);
                const t = await serveWebSocket(hub(), { server: o.server, path: '/ws', onError: () => {} });
                const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
                const shut = new Promise<void>((r) => ws.once('close', () => r()));
                ws.on('error', () => {});
                await new Promise<void>((r, j) => {
                    ws.once('open', () => r());
                    ws.once('error', j);
                });
                o.state.armed = true;
                const first = await settled(t.close());
                o.state.armed = false;
                const ended = await Promise.race([shut.then(() => 'ended'), sleep(1000).then(() => 'still open')]);
                const left = `${theirs(o.server, o.mine)}, ${emitOf(o.server)}`;
                const second = await settled(t.close());
                rows.push(`${event}: ${first}; the connection ${ended}; left ${left}; again ${second}`);
            }
            expect(rows).toEqual(EVENTS.map((event) => `${event}: ${kind === 'removeListener' ? `rejected: observer refuses ${event}` : 'resolved'}; the connection ended; left none, emit its own; again resolved`));
        });
    }

    it('(a) refused once, put on at the caller\'s next request listener: an upgrade after an answer on a connection kept alive is served (REQ-S117)', async () => {
        const o = observed('newListener', 'request', false);
        const port = await listening(o.server);
        const told: string[] = [];
        await serveWebSocket(hub(), { server: o.server, path: '/ws', onError: (_u, m) => void told.push(m) }).then((t) => cleanup.push(() => t.close()));
        o.state.armed = true;
        o.server.on('request', o.app);
        o.state.armed = false;
        o.server.on('request', o.logger);
        const c = await raw(port);
        c.send('GET /page HTTP/1.1\r\nHost: x\r\n\r\n');
        expect(await c.until(/\r\n\r\napp$/)).toBe(true);
        c.send(upgradeText('/ws'));
        expect(await c.until(/101 Switching Protocols/)).toBe(true);
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/^the dispatcher's 'request' listener could not be put on beside the caller's \('newListener' listeners threw: observer refuses request\)/);
    });

    it('(c) a failed attach leaves no listener of \'checkExpectation\' behind: the next transport answers an Expect it does not know with 417 (REQ-S150)', async () => {
        const o = observed('newListener', 'checkContinue', true);
        const port = await listening(o.server);
        o.state.armed = true;
        expect(called(() => serveWebSocket(hub(), { server: o.server, path: '/ws' }))).toEqual({ threw: 'observer refuses checkContinue' });
        o.state.armed = false;
        await serveWebSocket(hub(), { server: o.server, path: '/ws' }).then((t) => cleanup.push(() => t.close()));
        const c = await raw(port);
        c.send('GET /page HTTP/1.1\r\nHost: x\r\nExpect: foo\r\nContent-Length: 0\r\n\r\n');
        expect(await c.until(/^HTTP\/1\.1 417 /)).toBe(true);
    });
});

describe('MA2 (R15SA-5), WM1, WM20 (R15SB-5) / REQ-S159: the caller\'s request listeners', () => {
    it('two of the caller\'s: the transport\'s is on once; after the close the caller\'s two are, and nothing else', async () => {
        const server = createServer();
        const before = { request: server.listenerCount('request'), newListener: server.listenerCount('newListener') };
        const t = await serveWebSocket(hub(), { server, path: '/ws' });
        server.on('request', (_q, res) => res.end('app'));
        server.on('request', () => {});
        expect(server.listenerCount('request')).toBe(3);
        expect(server.listenerCount('newListener')).toBe(before.newListener);
        await t.close();
        expect({ request: server.listenerCount('request'), newListener: server.listenerCount('newListener') }).toEqual({ request: 2, newListener: before.newListener });
    });
});

describe('R15SB-2 / REQ-S112 point 3, REQ-S118, LIM-52: whether anybody heard an upgrade that comes through a closed dispatcher', () => {
    /** a wrapper of the caller's under the transport (put on first) that hands the event on and returns nothing, and a monitor above it */
    async function closedUnderForgetful(callerListens: boolean) {
        const server = createServer();
        const port = await listening(server);
        if (callerListens) {
            // the caller's own endpoint: answers 101 itself, then only writes (a hand-made event stream nobody reads)
            server.on('upgrade', (_req, socket: Duplex) => void socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'));
        }
        const own = server.emit;
        server.emit = function (this: unknown, ...a: unknown[]) {
            (own as (...b: unknown[]) => unknown).apply(this, a);
        } as unknown as typeof server.emit;
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
        const dispatcher = server.emit;
        server.emit = function (this: unknown, event: string, ...a: unknown[]) {
            // without listeners of the caller's, Node would not take the request for an upgrade: the transport is closed here, in the event
            if (event === 'upgrade' && !callerListens) void t.close();
            return (dispatcher as (...b: unknown[]) => boolean).call(this, event, ...a);
        } as typeof server.emit;
        if (callerListens) await t.close();
        return port;
    }

    it('the caller\'s listener heard it, and the wrapper below forgot to say so: the caller\'s connection is the caller\'s, never ended by the transport', async () => {
        const port = await closedUnderForgetful(true);
        const c = await raw(port);
        c.send('GET /mine HTTP/1.1\r\nHost: x\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
        expect(await c.until(/101 Switching Protocols/)).toBe(true);
        await sleep(IDLE * 8);
        expect(c.closed()).toBe(false);
    });

    it('control: nobody heard it, and the wrapper below says nothing: the socket gets the life of REQ-S136', async () => {
        const port = await closedUnderForgetful(false);
        const c = await raw(port);
        c.send(upgradeText('/ws'));
        expect(await c.until(null, IDLE * 12)).toBe(true);
        expect(c.got()).toBe('');
    });

    it('no listener, and the wrapper below takes the upgrade itself: what it returns says whether it was heard (true: no life; nothing: the life)', async () => {
        const rows: Record<string, number> = {};
        for (const says of ['true', 'nothing'] as const) {
            const server = createServer();
            const own = server.emit;
            // the caller's wrapper under the transport: it handles upgrades itself, without a listener
            server.emit = function (this: unknown, event: string, ...a: unknown[]) {
                if (event === 'upgrade') return says === 'true' ? true : undefined;
                return (own as (...b: unknown[]) => boolean).call(this, event, ...a);
            } as typeof server.emit;
            const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
            // a monitor above the dispatcher keeps the closed dispatcher in the emit (REQ-S89 point 3)
            const dispatcher = server.emit;
            server.emit = function (this: unknown, ...a: unknown[]) {
                return (dispatcher as (...b: unknown[]) => boolean).apply(this, a);
            } as typeof server.emit;
            await t.close();
            const f = new Fake();
            server.emit('upgrade', { url: '/ws', headers: {} }, f, Buffer.alloc(0));
            await sleep(IDLE * 4);
            rows[says] = f.destroyCalls;
        }
        expect(rows).toEqual({ true: 0, nothing: 1 });
    });
});

describe('QB1 (WM6) / REQ-S118, REQ-S112 point 3: the period of an upgrade whose transports were closed after the dispatcher\'s listener had it', () => {
    for (const order of ['the long one first', 'the short one first'] as const) {
        it(`two transports (${IDLE} ms and 100 times that), both closed before its next turn, ${order}: the shortest`, async () => {
            const server = createServer();
            const short = await serveWebSocket(hub(), { server, path: '/a', idleTimeoutMs: IDLE });
            const long = await serveWebSocket(hub(), { server, path: '/b', idleTimeoutMs: IDLE * 100 });
            const f = new Fake();
            // emitted past the dispatcher's emit (as an emit put back would): only its listener sees it, and decides at the next turn
            Object.getPrototypeOf(Object.getPrototypeOf(server)).emit.call(server, 'upgrade', { url: '/a', headers: {} }, f, Buffer.alloc(0));
            if (order === 'the long one first') {
                void long.close();
                void short.close();
            } else {
                void short.close();
                void long.close();
            }
            await sleep(IDLE * 6);
            expect(f.destroyCalls).toBe(1);
        });
    }
});

describe('QB3 / REQ-S158, REQ-S69: what the hub is asked when the transport is made', () => {
    it('its maxFrameChars, once', async () => {
        let reads = 0;
        const stub = {
            get maxFrameChars() {
                reads++;
                return reads === 1 ? 1000 : 10;
            },
            accept: () => ({ message: async () => {}, closed: () => {} }),
        } as unknown as HubType;
        const t = await serveWebSocket(stub, { port: 0 });
        await t.close();
        expect(reads).toBe(1);
    });
});

describe('WM10, WM24 (R15SB-5) / REQ-S112 point 2: a hub whose accept throws', () => {
    it('onError gets the error thrown as its third argument', async () => {
        const thrown = new Error('accept throws');
        const told: unknown[][] = [];
        const stub = {
            maxFrameChars: 1000,
            accept: () => {
                throw thrown;
            },
        } as unknown as HubType;
        const server = createServer();
        const port = await listening(server);
        const t = await serveWebSocket(stub, { server, path: '/ws', onError: (...a: unknown[]) => void told.push(a) });
        cleanup.push(() => t.close());
        const c = await raw(port);
        c.send(upgradeText('/ws'));
        expect(await c.until(null)).toBe(true);
        expect(told).toHaveLength(1);
        expect(told[0]![0]).toBeUndefined();
        expect(told[0]![2]).toBe(thrown);
    });

    it('a frame ws refuses, in the very write of the upgrade request: its error is listened for (nothing escapes to the process)', async () => {
        const escaped: string[] = [];
        const had = Object.prototype.hasOwnProperty.call(WebSocket.prototype, 'emit');
        const emit = WebSocket.prototype.emit;
        // an 'error' nobody listens for would end the process: it is caught here, and counted
        WebSocket.prototype.emit = function (this: WebSocket, event: string | symbol, ...args: unknown[]) {
            if (event === 'error' && this.listenerCount('error') === 0) {
                escaped.push((args[0] as Error | undefined)?.message ?? String(args[0]));
                return false;
            }
            return Reflect.apply(emit, this, [event, ...args]) as boolean;
        };
        cleanup.push(() => {
            if (had) WebSocket.prototype.emit = emit;
            else Reflect.deleteProperty(WebSocket.prototype, 'emit');
        });
        const stub = {
            maxFrameChars: 1000,
            accept: () => {
                throw new Error('accept throws');
            },
        } as unknown as HubType;
        const server = createServer();
        const port = await listening(server);
        const t = await serveWebSocket(stub, { server, path: '/ws', onError: () => {} });
        cleanup.push(() => t.close());
        const c = await raw(port);
        // FIN and RSV1 set (no extension was agreed), a text frame, masked, of no bytes
        c.send(Buffer.concat([Buffer.from(upgradeText('/ws'), 'latin1'), Buffer.from([0xc1, 0x80, 1, 2, 3, 4])]));
        expect(await c.until(null)).toBe(true);
        await sleep(50);
        expect(escaped).toEqual([]);
    });
});

describe('R15SB-6 / REQ-S136 point 3, LIM-52 (5): the second period of an upgrade left alone on TLS, and its cause', () => {
    const PERIOD = 200;
    const kinds = {
        'TCP': undefined,
        'TLS 1.2': { maxVersion: 'TLSv1.2' as const },
        'TLS 1.3 without session tickets': { maxVersion: 'TLSv1.3' as const, secureOptions: constants.SSL_OP_NO_TICKET },
    };

    it('a byte written to the socket: TCP has handed it to the system by the next statement, TLS only on a later turn (its backlog is 1 in the turn of the write)', async () => {
        const seen: Record<string, string> = {};
        for (const [name, tls] of Object.entries(kinds)) {
            const server = (tls ? createHttps({ key: KEY, cert: CERT, ...tls }) : createServer()) as Server;
            const done = new Promise<string>((resolve) => {
                server.on(tls ? 'secureConnection' : 'connection', (s: Socket) => {
                    setTimeout(() => {
                        s.write('X');
                        const now = s.writableLength;
                        const until = Date.now() + 1000;
                        const later = () => (s.writableLength === 0 || Date.now() > until ? resolve(`${now} then ${s.writableLength}`) : void setTimeout(later, 5));
                        later();
                    }, 50);
                });
            });
            const port = await listening(server);
            const sock = tls ? tlsConnect({ port, host: '127.0.0.1', ca: CERT, servername: 'localhost', ...tls }) : connect(port, '127.0.0.1');
            sock.on('data', () => {});
            sock.on('error', () => {});
            cleanup.push(() => void sock.destroy());
            seen[name] = await done;
        }
        expect(seen).toEqual({ 'TCP': '0 then 0', 'TLS 1.2': '1 then 0', 'TLS 1.3 without session tickets': '1 then 0' });
    });

    it('an upgrade left alone, written to in the turn it came: about one period on TCP, about two on TLS 1.2 and on TLS 1.3 without session tickets', async () => {
        const lives: Record<string, number> = {};
        for (const [name, tls] of Object.entries(kinds)) {
            const server = (tls ? createHttps({ key: KEY, cert: CERT, ...tls }) : createServer()) as Server;
            server.on('request', (_q, res) => res.end('ok'));
            const port = await listening(server);
            await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: PERIOD }).then((t) => cleanup.push(() => t.close()));
            const inner = server.emit;
            // a monitor that writes to the socket in the upgrade's emit: the dispatcher leaves it alone (REQ-S112 point 1)
            server.emit = function (this: unknown, event: string, ...args: unknown[]) {
                if (event === 'upgrade') (args[1] as Duplex).write('X');
                return (inner as (...a: unknown[]) => boolean).call(this, event, ...args);
            } as typeof server.emit;
            const start = Date.now();
            const sock: Socket | TLSSocket = tls ? tlsConnect({ port, host: '127.0.0.1', ca: CERT, servername: 'localhost', ALPNProtocols: ['http/1.1'], ...tls }) : connect(port, '127.0.0.1');
            cleanup.push(() => void sock.destroy());
            const ended = new Promise<number>((r) => sock.once('close', () => r(Date.now() - start)));
            sock.on('data', () => {});
            sock.on('error', () => {});
            sock.once(tls ? 'secureConnect' : 'connect', () => void sock.write(upgradeText('/elsewhere')));
            lives[name] = await Promise.race([ended, sleep(PERIOD * 6).then(() => -1)]);
        }
        expect(lives['TCP']).toBeGreaterThan(0);
        expect(lives['TCP']).toBeLessThan(PERIOD * 1.5);
        for (const name of ['TLS 1.2', 'TLS 1.3 without session tickets']) {
            expect(lives[name]).toBeGreaterThanOrEqual(PERIOD * 1.5);
            expect(lives[name]).toBeLessThan(PERIOD * 4);
        }
    });
});
