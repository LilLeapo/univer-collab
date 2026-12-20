/**
 * Round 13 of the transport review (spec 06 §7, REQ-S55, REQ-S89, REQ-S112, REQ-S136, REQ-S150; 10 LIM-52; findings
 * R13SB-1, R13SB-2, R13SB-4, the reviewers' surviving mutants (B's B1 to B3, B10, B11, B13 to B15, B20, B21, B25 to
 * B35; A's MW1), the coordinator's W73; doubts QA4, QA5 of reviewer A, QB2, QB3, QB5 of reviewer B). An HTTP/2 server
 * that allows HTTP/1.1; events emitted by hand whose request or answer cannot be looked at; what `close()` does with
 * the upgrades the transport left alone; the life of such an upgrade, with sockets made by hand; the functions a
 * `server` must have; the order of the dispatcher's listeners.
 */
import type { Duplex } from 'node:stream';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { connect as h2connect, createSecureServer } from 'node:http2';
import { connect, Socket } from 'node:net';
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
const TAKEN = /taken by somebody else/;
const ENDED = /that was left alone was taken up by nobody \(not read, nor written to\) for \d+ ms: its connection is ended \(REQ-S136, LIM-52\)/;
const SWITCHING = /HTTP\/1\.1 101 Switching Protocols/;
const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

/** a raw TCP client: what the server sends, as text */
function raw(port: number): Promise<{ got: () => string; send: (t: string) => void; until: (re: RegExp, ms?: number) => Promise<boolean> }> {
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
                until: async (re, ms = 1500) => {
                    const end = Date.now() + ms;
                    while (!re.test(buf) && !closed && Date.now() < end) await sleep(10);
                    return re.test(buf);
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

describe('R13SB-1 / REQ-S150 / REQ-S136: an HTTP/2 server that allows HTTP/1.1', () => {
    /** one HTTP/2 request with an `Expect` header, on an http2 server, with or without the transport */
    async function h2(withTransport: boolean, expectHeader: string, mine?: (server: ReturnType<typeof createSecureServer>) => void) {
        const told: string[] = [];
        let requests = 0;
        const server = createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true }, (_req, res) => {
            requests++;
            res.end('ok');
        });
        mine?.(server);
        const port = await listening(server);
        cleanup.push(() => new Promise<void>((r) => void server.close(() => r())));
        if (withTransport) {
            const t = await serveWebSocket(hub(), { server, path: '/ws', onError: (_u, m) => void told.push(m) });
            cleanup.push(() => t.close());
        }
        const client = h2connect(`https://127.0.0.1:${port}`, { ca: CERT });
        client.on('error', () => {});
        cleanup.push(() => void client.destroy());
        const answer = await new Promise<{ status: number | string; body: string }>((resolve) => {
            const req = client.request({ ':method': 'POST', ':path': '/x', expect: expectHeader });
            let status: number | string = 'none';
            let body = '';
            req.setEncoding('utf8');
            req.on('response', (h) => void (status = h[':status'] as number));
            req.on('data', (d: string) => void (body += d));
            req.on('end', () => resolve({ status, body }));
            req.on('error', (e) => resolve({ status: `error ${e.message}`, body }));
            req.end('abc');
            setTimeout(() => resolve({ status, body: `${body}(no end in 2 s)` }), 2000).unref();
        });
        return { ...answer, requests, told };
    }

    it('a stream with Expect: 100-continue is answered as Node answers it without the transport: 100, then the request listener', async () => {
        const without = await h2(false, '100-continue');
        expect(without).toEqual({ status: 200, body: 'ok', requests: 1, told: [] });
        expect(await h2(true, '100-continue')).toEqual(without);
    });

    it('a stream with an Expect Node does not know is answered 417, as without the transport', async () => {
        const without = await h2(false, 'foo');
        expect(without).toEqual({ status: 417, body: '', requests: 0, told: [] });
        expect(await h2(true, 'foo')).toEqual(without);
    });

    it('with a \'checkExpectation\' listener of the caller\'s, the caller answers it, and the transport does not', async () => {
        const mine = (server: ReturnType<typeof createSecureServer>) =>
            void server.on('checkExpectation', (_req, res) => {
                res.statusCode = 403;
                res.end('mine');
            });
        expect(await h2(true, 'foo', mine)).toEqual({ status: 403, body: 'mine', requests: 0, told: [] });
    });

    it('an HTTP/1.1 WebSocket upgrade over TLS on that server is served', async () => {
        const server = createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true }, (_q, res) => res.end('ok'));
        const port = await listening(server);
        cleanup.push(() => new Promise<void>((r) => void server.close(() => r())));
        const told: string[] = [];
        const t = await serveWebSocket(hub(), { server, path: '/ws', onError: (_u, m) => void told.push(m) });
        cleanup.push(() => t.close());
        const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { ca: CERT });
        cleanup.push(() => void ws.terminate());
        const opened = await new Promise<string>((resolve) => {
            ws.on('open', () => resolve('open'));
            ws.on('error', (e) => resolve(`error ${e.message}`));
            setTimeout(() => resolve('no open in 2 s'), 2000).unref();
        });
        expect({ opened, told }).toEqual({ opened: 'open', told: [] });
    });
});

/** a request and an answer of Node's own, on a socket that is connected to nothing */
function pair(): { req: IncomingMessage; res: ServerResponse } {
    const req = new IncomingMessage(new Socket());
    return { req, res: new ServerResponse(req) };
}
/** a transport on a caller's server that is not listening, and the 'request' events after it */
async function attached(): Promise<{ server: ReturnType<typeof createServer>; requests: () => number }> {
    const server = createServer();
    const t = await serveWebSocket(hub(), { server, path: '/ws' });
    cleanup.push(() => t.close());
    let n = 0;
    server.on('request', () => void n++);
    return { server, requests: () => n };
}
const boom = () => {
    throw new Error('hostile');
};

describe('R13SB-2 / REQ-S112 point 6 / REQ-S136: \'checkExpectation\' and \'checkContinue\' emitted by hand', () => {
    const hostile: [string, () => [unknown, unknown]][] = [
        ['an answer whose headersSent getter throws', () => {
            const { req, res } = pair();
            Object.defineProperty(res, 'headersSent', { get: boom });
            return [req, res];
        }],
        ['an answer whose writableEnded getter throws', () => {
            const { req, res } = pair();
            Object.defineProperty(res, 'writableEnded', { get: boom });
            return [req, res];
        }],
        ['an answer that is a Proxy whose getPrototypeOf throws', () => {
            const { req, res } = pair();
            return [req, new Proxy(res, { getPrototypeOf: boom })];
        }],
        ['a request that is a Proxy whose getPrototypeOf throws', () => {
            const { req, res } = pair();
            return [new Proxy(req, { getPrototypeOf: boom }), res];
        }],
        ['a request whose socket getter throws (B13, B14)', () => {
            const req = Object.create(null) as Record<string, unknown>;
            Object.defineProperty(req, 'socket', { get: boom });
            return [req, {}];
        }],
    ];
    for (const event of ['checkExpectation', 'checkContinue'] as const) {
        for (const [what, make] of hostile) {
            it(`${event}: ${what}: nothing is thrown out of the server's emit, and nothing is answered`, async () => {
                const { server, requests } = await attached();
                const [req, res] = make();
                let thrown = '';
                try {
                    server.emit(event, req, res);
                } catch (e) {
                    thrown = (e as Error).message;
                }
                expect({ thrown, requests: requests() }).toEqual({ thrown: '', requests: 0 });
            });
        }
        it(`${event}: B15: an answer that is no object (5, null, a string, undefined): nothing is thrown`, async () => {
            const { server } = await attached();
            const thrown: string[] = [];
            for (const res of [5, null, 'x', undefined]) {
                try {
                    server.emit(event, {}, res);
                } catch (e) {
                    thrown.push((e as Error).message);
                }
            }
            expect(thrown).toEqual([]);
        });
        it(`${event}: B1: an answer begun already, or ended, is not answered over`, async () => {
            const { server, requests } = await attached();
            const begun = pair();
            begun.res.writeHead(200);
            begun.res.flushHeaders();
            server.emit(event, begun.req, begun.res);
            const ended = pair();
            ended.res.statusCode = 204;
            ended.res.end();
            server.emit(event, ended.req, ended.res);
            expect({ begun: begun.res.statusCode, ended: ended.res.statusCode, requests: requests() }).toEqual({ begun: 200, ended: 204, requests: 0 });
        });
        it(`${event}: B2, B3: a request that is no request of Node's, or an answer that is no answer of Node's, is not answered`, async () => {
            const { server, requests } = await attached();
            const one = pair();
            server.emit(event, {}, one.res);
            const calls: string[] = [];
            const fake = { headersSent: false, writableEnded: false, statusCode: 200, writeHead: () => void calls.push('writeHead'), end: () => void calls.push('end'), writeContinue: () => void calls.push('writeContinue') };
            server.emit(event, pair().req, fake);
            expect({ sent: one.res.headersSent, calls, status: fake.statusCode, requests: requests() }).toEqual({ sent: false, calls: [], status: 200, requests: 0 });
        });
        it(`${event}: an answer of Node's whose end throws (a subclass): thrown as from Node's own call (REQ-S136 point 1)`, async () => {
            const { server } = await attached();
            const { req, res } = pair();
            (res as unknown as { end: () => void }).end = () => {
                throw new Error('the caller\'s end threw');
            };
            (res as unknown as { writeContinue: () => void }).writeContinue = () => {
                throw new Error('the caller\'s end threw');
            };
            let thrown = '';
            try {
                server.emit(event, req, res);
            } catch (e) {
                thrown = (e as Error).message;
            }
            expect(thrown).toBe('the caller\'s end threw');
        });
    }
});

describe('B10 / B11 / REQ-S136 / REQ-S117: the dispatcher\'s \'checkExpectation\' and \'checkContinue\' listeners come first', () => {
    const cases = [
        ['checkExpectation', 'POST /x HTTP/1.1\r\nHost: x\r\nExpect: foo\r\nContent-Length: 0\r\n\r\n', (res: ServerResponse) => {
            res.writeHead(417);
            res.flushHeaders();
        }],
        ['checkContinue', 'POST /x HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 0\r\n\r\n', (res: ServerResponse) => void res.writeContinue()],
    ] as const;
    for (const [event, request, begin] of cases) {
        for (const state of ['usual', 'put back'] as const) {
            it(`${event}, the server's emit ${state}: a caller's listener (added before the transport) begins its answer in the event: the upgrade pipelined behind it is the caller's, not answered 101`, async () => {
                const server = createServer((_q, res) => res.end('page'));
                server.on(event, (req: IncomingMessage, res: ServerResponse) => {
                    begin(res);
                    setTimeout(() => {
                        if (event === 'checkContinue') server.emit('request', req, res);
                        else res.end();
                    }, 150);
                });
                const port = await listening(server);
                cleanup.push(() => {
                    server.closeAllConnections();
                    return new Promise<void>((r) => void server.close(() => r()));
                });
                const before = server.emit;
                const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: 200 });
                cleanup.push(() => t.close());
                if (state === 'put back') server.emit = before;
                const c = await raw(port);
                c.send(request + upgradeText('/ws'));
                await sleep(400);
                expect(c.got()).not.toMatch(SWITCHING);
            });
        }
    }
});

describe('W73 / REQ-S89 point 2 / LIM-52: the server\'s emit put back', () => {
    it('a caller\'s once listener for upgrades, added before the transport, that answers later: the upgrade is the caller\'s (the dispatcher\'s listener is the first, and counts it)', async () => {
        const server = createServer();
        server.once('upgrade', (_req: IncomingMessage, socket: Duplex) => {
            setTimeout(() => socket.end('HTTP/1.1 418 I\'m a Teapot\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'), 100);
        });
        const port = await listening(server);
        cleanup.push(() => {
            server.closeAllConnections();
            return new Promise<void>((r) => void server.close(() => r()));
        });
        const before = server.emit;
        const told: string[] = [];
        const t = await serveWebSocket(hub(), { server, path: '/ws', onError: (_u, m) => void told.push(m) });
        cleanup.push(() => t.close());
        server.emit = before;
        const c = await raw(port);
        c.send(upgradeText('/ws'));
        expect(await c.until(/418/)).toBe(true);
        expect(c.got()).not.toMatch(SWITCHING);
    });

    it('LIM-52 (4) / QB5: a caller\'s \'checkExpectation\' listener put first with prependOnceListener answers after the dispatcher answered 417: its writeHead throws ERR_HTTP_HEADERS_SENT in its own timer', async () => {
        const server = createServer((_q, res) => res.end('page'));
        const port = await listening(server);
        cleanup.push(() => {
            server.closeAllConnections();
            return new Promise<void>((r) => void server.close(() => r()));
        });
        const before = server.emit;
        const t = await serveWebSocket(hub(), { server, path: '/ws' });
        cleanup.push(() => t.close());
        server.emit = before;
        let thrown = 'nothing';
        server.prependOnceListener('checkExpectation', (_req: IncomingMessage, res: ServerResponse) => {
            setTimeout(() => {
                // the caller's own code: what it does not catch here ends the process, as any exception in a timer does
                try {
                    res.writeHead(200);
                    res.end('late');
                } catch (e) {
                    thrown = (e as NodeJS.ErrnoException).code ?? String(e);
                }
            }, 50);
        });
        const c = await raw(port);
        c.send('POST /x HTTP/1.1\r\nHost: x\r\nExpect: foo\r\nContent-Length: 0\r\n\r\n');
        expect(await c.until(/HTTP\/1\.1 417/)).toBe(true);
        await sleep(200);
        expect(thrown).toBe('ERR_HTTP_HEADERS_SENT');
    });
});

const IDLE = 100;
/** a socket made by hand: REQ-S136 point 3 looks at what it gives exactly (readableFlowing, 'readable' listeners, bytesWritten, writableLength, destroyed) */
class Fake {
    destroyed = false;
    destroyCalls = 0;
    destroyedAt = 0;
    writableEnded = false;
    readableFlowing: boolean | null = null;
    bytesWritten = 100;
    readers = 0;
    constructor(private readonly backlog: () => number) {}
    get writableLength(): number {
        return this.backlog();
    }
    on() {
        return this;
    }
    once() {
        return this;
    }
    end() {
        return this;
    }
    listenerCount(name?: string) {
        return name === 'readable' ? this.readers : 0;
    }
    listeners() {
        return [];
    }
    destroy() {
        this.destroyed = true;
        this.destroyCalls++;
        this.destroyedAt ||= performance.now();
        return this;
    }
}
/** an upgrade with a socket made by hand (taken: something waits to be sent) emitted on a caller's server with a transport */
async function leftAlone(f: Fake, idleTimeoutMs = IDLE) {
    const server = createServer();
    const told: string[] = [];
    const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs, onError: (_u, m) => void told.push(m) });
    cleanup.push(() => t.close());
    server.emit('upgrade', { url: '/ws', headers: {} }, f, Buffer.alloc(0));
    return { t, told, ended: () => told.filter((m) => ENDED.test(m)).length };
}

describe('R13SB-4 / MW1 / REQ-S136 point 3 / LIM-52 (5): the life of an upgrade left alone, with sockets made by hand', () => {
    it('a socket nobody reads or writes, whose backlog stays, is destroyed and told once', async () => {
        const f = new Fake(() => 5);
        const { told, ended } = await leftAlone(f);
        expect(told.filter((m) => TAKEN.test(m))).toHaveLength(1);
        await sleep(IDLE * 4);
        expect({ destroyCalls: f.destroyCalls, ended: ended() }).toEqual({ destroyCalls: 1, ended: 1 });
    });
    it('B20: a socket somebody destroyed during the period is neither destroyed nor told of again', async () => {
        const f = new Fake(() => 5);
        const { ended } = await leftAlone(f);
        setTimeout(() => f.destroy(), IDLE / 2);
        await sleep(IDLE * 4);
        expect({ destroyCalls: f.destroyCalls, ended: ended() }).toEqual({ destroyCalls: 1, ended: 0 });
    });
    it('B21 / B30 / MW1: a backlog that goes out (writableLength falls, bytesWritten the same) is one more period each time', async () => {
        // the backlog falls whenever it is looked at, not by the wall clock (wave 8, the coordinator's flake: a timer
        // counts its period from libuv's loop time in whole milliseconds, so two looks may be a little less than a
        // period apart by performance.now(), and fell on one step of a backlog that fell once per period of it)
        let backlog = 100_000;
        const f = new Fake(() => (backlog -= 10));
        const { ended } = await leftAlone(f);
        await sleep(IDLE * 4.5);
        expect({ destroyCalls: f.destroyCalls, ended: ended() }).toEqual({ destroyCalls: 0, ended: 0 });
        // it was looked at again after a period (each look reads it twice: the first, and at least the one a period on)
        expect(100_000 - backlog).toBeGreaterThanOrEqual(10 * 4);
    });
    it('B25: it is first looked at when the dispatcher leaves it: one nobody touches lives one period, not two', async () => {
        const f = new Fake(() => 5);
        const started = performance.now();
        await leftAlone(f, 400);
        await sleep(1100);
        expect(f.destroyedAt).toBeGreaterThan(0);
        expect(f.destroyedAt - started).toBeLessThan(600);
    });
    it('B26: an upgrade no transport claims lives the shortest of their periods, and every one is told', async () => {
        const server = createServer();
        const told: string[] = [];
        const a = await serveWebSocket(hub(), { server, path: '/a', idleTimeoutMs: 100, onError: (_u, m) => void told.push(m) });
        const b = await serveWebSocket(hub(), { server, path: '/b', idleTimeoutMs: 60_000, onError: (_u, m) => void told.push(m) });
        cleanup.push(() => a.close(), () => b.close());
        const f = new Fake(() => 5);
        server.emit('upgrade', { url: '/c', headers: {} }, f, Buffer.alloc(0));
        await sleep(450);
        expect({ destroyCalls: f.destroyCalls, ended: told.filter((m) => ENDED.test(m)).length }).toEqual({ destroyCalls: 1, ended: 2 });
    });
    it('B27 / QB3: a socket with a \'readable\' listener is taken up (a reader, a monitor\'s too): it is not looked at again', async () => {
        const f = new Fake(() => 5);
        f.readers = 1;
        const { ended } = await leftAlone(f);
        await sleep(IDLE * 4);
        expect({ destroyCalls: f.destroyCalls, ended: ended() }).toEqual({ destroyCalls: 0, ended: 0 });
    });
    it('B28: a socket somebody paused (readableFlowing false) is taken up: it is not looked at again', async () => {
        const f = new Fake(() => 5);
        f.readableFlowing = false;
        const { ended } = await leftAlone(f);
        await sleep(IDLE * 4);
        expect({ destroyCalls: f.destroyCalls, ended: ended() }).toEqual({ destroyCalls: 0, ended: 0 });
    });
    it('B29: the timer that looks at it does not keep the process alive', async () => {
        const timers = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
        const before = timers();
        await leftAlone(new Fake(() => 5), 60_000);
        expect(timers()).toBe(before);
    });
    it('QA4 / QB2: close() leaves such an upgrade its life (it is still ended after its period), and tells onError nothing more', async () => {
        const f = new Fake(() => 5);
        const { t, told } = await leftAlone(f);
        expect(told.filter((m) => TAKEN.test(m))).toHaveLength(1);
        await t.close();
        await sleep(IDLE * 4);
        expect({ destroyCalls: f.destroyCalls, ended: told.filter((m) => ENDED.test(m)).length, told: told.length }).toEqual({ destroyCalls: 1, ended: 0, told: 1 });
    });
});

describe('B31 to B35 / REQ-S55: a server must have each function the transport calls', () => {
    const NAMES = ['on', 'off', 'prependListener', 'listenerCount', 'emit', 'address'] as const;
    for (const missing of NAMES) {
        it(`one without ${missing} is refused with a TypeError, and nothing is put on it`, async () => {
            const real = createServer();
            const listeners = () => real.eventNames().map((n) => `${String(n)}: ${real.listenerCount(n)}`);
            const before = listeners();
            const duck: Record<string, unknown> = {};
            for (const n of NAMES) if (n !== missing) duck[n] = (real[n] as (...a: unknown[]) => unknown).bind(real);
            let thrown = 'accepted';
            try {
                const t = await serveWebSocket(hub(), { server: duck as never, path: '/ws' });
                await t.close();
            } catch (e) {
                thrown = `${(e as Error).name}: ${(e as Error).message}`;
            }
            expect(thrown).toBe('TypeError: serveWebSocket: server must be an HTTP server (with on, off, prependListener, listenerCount, emit and address), got object');
            expect(listeners()).toEqual(before);
        });
    }
});
