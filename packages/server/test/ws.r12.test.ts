/**
 * Round 12 of the transport review (spec 06 §7, REQ-S55, REQ-S112, REQ-S117, REQ-S136, LIM-52; findings R12SB-1,
 * R12SB-4, R12SB-5, R12SB-6 (W7, W21)). Node writes on a connection without a `'request'` event (417 for an `Expect`
 * it does not know; `100 Continue`; what a `'checkContinue'` or `'checkExpectation'` listener answers), and a caller's
 * listener added after the transport answers a request before the upgrade pipelined behind it: the next upgrade looked
 * taken by somebody else, was left alone, and nobody ever read or ended its socket. Real loopback sockets, for the
 * transport's own port and a caller's server, in both states of REQ-S89 (usual; the server's emit put back).
 */
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createServer, Server as HttpServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

const hub = () => new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TAKEN = /taken by somebody else/;
/** what the transports are told in the state of REQ-S89 point 2, at the first upgrade */
const BYPASSED = /no longer passed through the transports' dispatcher/;
const tellings = (told: string[]) => told.filter((m) => !BYPASSED.test(m));
const ENDED = /that was left alone was taken up by nobody \(not read, nor written to\) for \d+ ms: its connection is ended \(REQ-S136, LIM-52\)/;
const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
const getText = (target: string, extra = '') => `GET ${target} HTTP/1.1\r\nHost: x\r\n${extra}\r\n`;
const SWITCHING = /HTTP\/1\.1 101 Switching Protocols/;

interface Raw {
    sock: Socket;
    got: () => string;
    send: (text: string) => void;
    /** whether what came matches `re` within `ms` */
    until: (re: RegExp, ms?: number) => Promise<boolean>;
    /** whether the server ended the connection within `ms` */
    ended: (ms: number) => Promise<boolean>;
}

/** a raw TCP client: what the server sends, as text */
function raw(port: number): Promise<Raw> {
    return new Promise((resolve, reject) => {
        const sock = connect(port, '127.0.0.1');
        let buf = '';
        let closed = false;
        sock.on('data', (d) => void (buf += d.toString('latin1')));
        sock.on('error', () => {});
        sock.on('close', () => void (closed = true));
        cleanup.push(() => void sock.destroy());
        const wait = async (done: () => boolean, ms: number) => {
            const end = Date.now() + ms;
            while (!done() && !closed && Date.now() < end) await sleep(10);
            return done();
        };
        sock.once('connect', () =>
            resolve({
                sock,
                got: () => buf,
                send: (t) => void sock.write(t),
                until: (re, ms = 1500) => wait(() => re.test(buf), ms),
                ended: (ms) => wait(() => closed, ms),
            }),
        );
        sock.once('error', reject);
    });
}

type Where = 'own port' | 'caller, usual' | 'caller, put back';
const WHERE: Where[] = ['own port', 'caller, usual', 'caller, put back'];

interface Setup {
    server: HttpServer;
    port: number;
    /** the path a transport serves */
    target: string;
    told: string[];
    /** how many connections the server has open now */
    open: () => Promise<number>;
}

/**
 * A transport, on a port of its own (its server caught as it starts to listen) or on a caller's server (path `/ws`,
 * the caller's request listener `handler` added before it) in either state of REQ-S89; `idleTimeoutMs` as given.
 */
async function setUp(where: Where, opts: { idleTimeoutMs?: number; handler?: RequestListener } = {}): Promise<Setup> {
    const told: string[] = [];
    const hb = hub();
    cleanup.push(() => hb.close());
    const options = { onError: (_u: string | undefined, m: string) => void told.push(m), ...(opts.idleTimeoutMs ? { idleTimeoutMs: opts.idleTimeoutMs } : {}) };
    let server: HttpServer;
    let port: number;
    let target: string;
    if (where === 'own port') {
        const listen = HttpServer.prototype.listen;
        let own: HttpServer | undefined;
        HttpServer.prototype.listen = function (this: HttpServer, ...a: unknown[]) {
            own = this;
            return Reflect.apply(listen, this, a) as HttpServer;
        } as typeof listen;
        let t: Awaited<ReturnType<typeof serveWebSocket>>;
        try {
            t = await serveWebSocket(hb, options);
        } finally {
            HttpServer.prototype.listen = listen;
        }
        cleanup.push(() => t.close());
        server = own!;
        port = t.port;
        target = '/';
    } else {
        const http = createServer(opts.handler ?? ((_q, res) => res.end('ok')));
        const sockets = new Set<Duplex>();
        http.on('connection', (s: Duplex) => {
            sockets.add(s);
            s.once('close', () => sockets.delete(s));
        });
        await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
        cleanup.push(() => new Promise<void>((r) => {
            for (const s of sockets) s.destroy();
            http.closeAllConnections();
            http.close(() => r());
        }));
        const before = http.emit;
        const t = await serveWebSocket(hb, { server: http, path: '/ws', ...options });
        cleanup.push(() => t.close());
        if (where === 'caller, put back') http.emit = before;
        server = http;
        port = (http.address() as { port: number }).port;
        target = '/ws';
    }
    const open = () => new Promise<number>((r) => server.getConnections((_e, n) => r(n)));
    return { server, port, target, told, open };
}

/** polls until the server has no connection open, for up to `ms`: how many it has then */
async function drained(s: Setup, ms = 3000): Promise<number> {
    const end = Date.now() + ms;
    let n = await s.open();
    while (n > 0 && Date.now() < end) {
        await sleep(25);
        n = await s.open();
    }
    return n;
}

describe('R12SB-1 / REQ-S136, REQ-S117: what Node answers without a \'request\' event leaves the next upgrade on the connection healthy', () => {
    for (const where of WHERE) {
        it(`${where}: an Expect Node does not know is answered 417 as Node answers it; the upgrade after it on the connection is answered 101, and 20 clients that do so and leave leave no connection open`, async () => {
            const s = await setUp(where);
            const c = await raw(s.port);
            c.send(getText('/', 'Expect: foo\r\n'));
            expect(await c.until(/^HTTP\/1\.1 417 Expectation Failed\r\n/)).toBe(true);
            c.send(upgradeText(s.target));
            expect(await c.until(SWITCHING)).toBe(true);
            c.sock.destroy();
            for (let i = 0; i < 20; i++) {
                const k = await raw(s.port);
                k.send(getText('/', 'Expect: foo\r\n'));
                await k.until(/417/);
                k.send(upgradeText(s.target));
                await k.until(SWITCHING);
                k.sock.destroy();
            }
            expect(await drained(s)).toBe(0);
            expect(s.told.filter((m) => TAKEN.test(m))).toEqual([]);
        });

        it(`${where}: a request that expects 100-continue is answered as Node answers it (100 Continue, then the answer to the request, once); the upgrade after it is answered 101`, async () => {
            let answered = 0;
            const s = await setUp(where, {
                handler: (_q, res) => {
                    answered++;
                    res.end('ok');
                },
            });
            const c = await raw(s.port);
            c.send(getText('/', 'Expect: 100-continue\r\nContent-Length: 0\r\n'));
            expect(await c.until(where === 'own port' ? /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 426 / : /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\nok$/)).toBe(true);
            c.send(upgradeText(s.target));
            expect(await c.until(SWITCHING)).toBe(true);
            if (where !== 'own port') expect(answered).toBe(1);
        });
    }

    for (const where of ['caller, usual', 'caller, put back'] as const) {
        for (const event of ['checkExpectation', 'checkContinue'] as const) {
            it(`${where}: a '${event}' listener of the caller's answers the request itself, the dispatcher answers nothing of it, and the upgrade after it on the connection is answered 101`, async () => {
                const s = await setUp(where);
                let calls = 0;
                let requests = 0;
                s.server.on('request', () => void requests++);
                s.server.on(event, (_q: IncomingMessage, res: ServerResponse) => {
                    calls++;
                    // a final status without 100 Continue first would close the connection (Node keeps no such one alive)
                    if (event === 'checkContinue') res.writeContinue();
                    res.writeHead(202, { 'Content-Length': '4' });
                    res.end('mine');
                });
                const c = await raw(s.port);
                c.send(getText('/', `Expect: ${event === 'checkContinue' ? '100-continue' : 'foo'}\r\nContent-Length: 0\r\n`));
                expect(await c.until(/HTTP\/1\.1 202 Accepted\r\n[\s\S]*\r\n\r\nmine$/)).toBe(true);
                c.send(upgradeText(s.target));
                expect(await c.until(SWITCHING)).toBe(true);
                expect([calls, requests]).toEqual([1, 0]);
                expect(c.got().match(/100 Continue/g) ?? []).toHaveLength(event === 'checkContinue' ? 1 : 0);
                expect(c.got()).not.toMatch(/417/);
                expect(tellings(s.told)).toEqual([]);
            });
        }
    }

    for (const event of ['checkExpectation', 'checkContinue'] as const) {
        it(`caller, usual: a '${event}' listener of the caller's put first with once, which answers later, answers alone (Node took it off before the dispatcher's listener counted)`, async () => {
            const s = await setUp('caller, usual');
            const thrown: unknown[] = [];
            s.server.prependOnceListener(event, (_q: IncomingMessage, res: ServerResponse) => {
                setTimeout(() => {
                    try {
                        if (event === 'checkContinue') res.writeContinue();
                        res.writeHead(202, { 'Content-Length': '5' });
                        res.end('later');
                    } catch (e) {
                        thrown.push(e);
                    }
                }, 50);
            });
            const c = await raw(s.port);
            c.send(getText('/', `Expect: ${event === 'checkContinue' ? '100-continue' : 'foo'}\r\nContent-Length: 0\r\n`));
            expect(await c.until(/HTTP\/1\.1 202 Accepted\r\n[\s\S]*\r\n\r\nlater$/)).toBe(true);
            expect(thrown).toEqual([]);
            expect(c.got().match(/HTTP\/1\.1 [2-5]\d\d /g)).toEqual(['HTTP/1.1 202 ']);
            c.send(upgradeText(s.target));
            expect(await c.until(SWITCHING)).toBe(true);
            expect(tellings(s.told)).toEqual([]);
        });
    }

    it('a caller\'s server has no \'checkExpectation\' or \'checkContinue\' listener of the transports\' left once the last transport is closed', async () => {
        const http = createServer();
        const t = await serveWebSocket(hub(), { server: http, path: '/a' });
        const u = await serveWebSocket(hub(), { server: http, path: '/b' });
        expect([http.listenerCount('checkExpectation'), http.listenerCount('checkContinue')]).toEqual([1, 1]);
        await t.close();
        expect([http.listenerCount('checkExpectation'), http.listenerCount('checkContinue')]).toEqual([1, 1]);
        await u.close();
        expect([http.listenerCount('checkExpectation'), http.listenerCount('checkContinue')]).toEqual([0, 0]);
    });
});

describe('R12SB-1 / REQ-S136, LIM-52: an upgrade left alone with nobody else to take it has a life of idleTimeoutMs', () => {
    for (const where of WHERE) {
        it(`${where}: one whose connection a monitor wrote to on its own is left alone (REQ-S112) and, read by nobody, ended after idleTimeoutMs; the transport is told`, async () => {
            const s = await setUp(where, { idleTimeoutMs: 200 });
            // the monitor listens for the connection's data too: Node feeds that listener nothing after the upgrade
            s.server.on('connection', (sock: Duplex) => void setTimeout(() => {
                sock.write('banner\r\n');
                sock.on('data', () => {});
            }, 20));
            const c = await raw(s.port);
            await sleep(100);
            c.send(upgradeText(s.target));
            expect(await c.ended(3000)).toBe(true);
            expect(c.got()).toBe('banner\r\n');
            expect(s.told.filter((m) => TAKEN.test(m))).toHaveLength(1);
            expect(s.told.filter((m) => ENDED.test(m))).toHaveLength(1);
            expect(await drained(s)).toBe(0);
        });

        it(`${where}: one somebody takes up (reads it) is left alone for good, however long`, async () => {
            const s = await setUp(where, { idleTimeoutMs: 200 });
            s.server.on('connection', (sock: Duplex) => {
                setTimeout(() => sock.write('banner\r\n'), 20);
                // after the upgrade came (at 100 ms) and before its first period is over
                setTimeout(() => sock.on('data', (d: Buffer) => {
                    if (d.toString().includes('ping')) sock.write('pong');
                }), 160);
            });
            const c = await raw(s.port);
            await sleep(100);
            c.send(upgradeText(s.target));
            await sleep(1200);
            expect(c.sock.destroyed).toBe(false);
            c.send('ping');
            expect(await c.until(/pong$/)).toBe(true);
            expect(s.told.filter((m) => ENDED.test(m))).toEqual([]);
        });

        it(`${where}: one somebody goes on writing to is not ended while the writes come, and is ended once they stop`, async () => {
            const s = await setUp(where, { idleTimeoutMs: 150 });
            let writes = 0;
            s.server.on('connection', (sock: Duplex) =>
                void setTimeout(() => {
                    const timer = setInterval(() => {
                        if (++writes > 8 || sock.destroyed) return clearInterval(timer);
                        sock.write('.');
                    }, 60);
                }, 20),
            );
            const c = await raw(s.port);
            await sleep(100);
            c.send(upgradeText(s.target));
            // 8 writes 60 ms apart: more than three periods, every period with a write in it
            expect(await c.ended(400)).toBe(false);
            expect(await c.ended(3000)).toBe(true);
            expect(c.got()).toBe('........');
        });
    }

    it('caller, put back: a once listener of the caller\'s that hands the socket to its own WebSocket server is left alone, its connection works after many periods', async () => {
        const s = await setUp('caller, put back', { idleTimeoutMs: 100 });
        const own = new WebSocketServer({ noServer: true });
        cleanup.push(() => new Promise<void>((r) => own.close(() => r())));
        own.on('connection', (ws) => ws.on('message', (d) => ws.send(`echo ${d.toString()}`)));
        s.server.prependOnceListener('upgrade', (req: IncomingMessage, sock: Duplex, head: Buffer) => own.handleUpgrade(req, sock, head, (ws) => own.emit('connection', ws, req)));
        const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`);
        cleanup.push(() => ws.terminate());
        await new Promise((r, j) => {
            ws.once('open', r);
            ws.once('error', j);
        });
        await sleep(600);
        const echo = new Promise<string>((r) => ws.once('message', (d) => r(d.toString())));
        ws.send('hi');
        expect(await echo).toBe('echo hi');
        expect(s.told.filter((m) => TAKEN.test(m))).toHaveLength(1);
        expect(s.told.filter((m) => ENDED.test(m))).toEqual([]);
    });
});

describe('R12SB-5 / REQ-S117: a request pipelined before an upgrade and answered at once by a listener of the caller\'s added after the transport', () => {
    for (const where of ['caller, usual', 'caller, put back'] as const) {
        it(`${where}: the upgrade is answered 101`, async () => {
            const s = await setUp(where, { handler: () => {} });
            s.server.on('request', (_q: IncomingMessage, res: ServerResponse) => res.end('ok'));
            const c = await raw(s.port);
            c.send(getText('/page') + upgradeText('/ws'));
            expect(await c.until(SWITCHING)).toBe(true);
            expect(c.got()).toMatch(/^HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\nok/);
            expect(tellings(s.told)).toEqual([]);
        });
    }
});

describe('R12SB-4 / REQ-S55: the options, server and verify are checked when serveWebSocket is called', () => {
    for (const verify of [0, '', false, null, Number.NaN, 1, 'yes', {}, []]) {
        it(`verify ${JSON.stringify(verify) ?? String(verify)} (${typeof verify}) is a TypeError, and nothing is made`, () => {
            const http = createServer();
            expect(() => serveWebSocket(hub(), { server: http, path: '/ws', verify: verify as never })).toThrow(new TypeError(`serveWebSocket: verify must be a function, got ${verify === null ? 'null' : typeof verify}`));
            expect(Object.prototype.hasOwnProperty.call(http, 'emit')).toBe(false);
            expect(http.listenerCount('upgrade')).toBe(0);
        });
    }

    const partial = { on() {}, off() {}, prependListener() {}, listenerCount: () => 0, emit: () => false };
    for (const [name, server] of [['null', null], ['0', 0], ['a string', 'server'], ['an empty object', {}], ['an array', []], ['an object without address', partial]] as const) {
        it(`server: ${name} is a TypeError, and nothing is put on it`, () => {
            const before = typeof server === 'object' && server !== null ? Object.keys(server).length : 0;
            expect(() => serveWebSocket(hub(), { server: server as never, path: '/ws' })).toThrow(/^serveWebSocket: server must be an HTTP server \(with on, off, prependListener, listenerCount, emit and address\), got /);
            if (typeof server === 'object' && server !== null) expect(Object.keys(server)).toHaveLength(before);
        });
    }

    for (const opts of [null, 5, 'x']) {
        it(`options ${JSON.stringify(opts)} are a TypeError`, () => {
            expect(() => serveWebSocket(hub(), opts as never)).toThrow(/^serveWebSocket: the options must be an object, got /);
        });
    }

    it('a verify that is a function still decides, and undefined is no verify', async () => {
        const s = await serveWebSocket(hub(), { verify: () => false });
        cleanup.push(() => s.close());
        const refused = await new Promise<number>((r) => {
            const ws = new WebSocket(`ws://127.0.0.1:${s.port}/`);
            ws.on('error', () => {});
            ws.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0));
        });
        expect(refused).toBe(401);
        const t = await serveWebSocket(hub(), { verify: undefined });
        cleanup.push(() => t.close());
        const ws = new WebSocket(`ws://127.0.0.1:${t.port}/`);
        cleanup.push(() => ws.terminate());
        await new Promise((r, j) => {
            ws.once('open', r);
            ws.once('error', j);
        });
    });
});

describe('R12SB-6: killers of mutants the tests let survive', () => {
    /** a caller's server with a transport on /ws; resets of the clients are no uncaught errors */
    async function plain(add: (http: HttpServer) => void) {
        const http = createServer();
        const told: string[] = [];
        http.on('connection', (s: Duplex) => void s.on('error', () => {}));
        await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
        const hb = hub();
        const t = await serveWebSocket(hb, { server: http, path: '/ws', onError: (_u, m) => void told.push(m) });
        add(http);
        cleanup.push(async () => {
            await t.close();
            await hb.close();
            http.closeAllConnections();
            await new Promise<void>((r) => http.close(() => r()));
        });
        return { port: (http.address() as { port: number }).port, told };
    }

    it('W7 (REQ-S112 point 1): in the usual state, an \'error\' listener a monitor put on the connection after it came does not make the upgrade taken', async () => {
        const { port, told } = await plain((http) => void http.on('connection', (s: Duplex) => void setTimeout(() => s.on('error', () => {}), 20)));
        const c = await raw(port);
        await sleep(80);
        c.send(upgradeText('/ws'));
        expect(await c.until(SWITCHING)).toBe(true);
        expect(told).toEqual([]);
    });

    it('W7: in the usual state, a request listener of the caller\'s (after the transport) that puts an \'error\' listener on the socket and answers later: the upgrade pipelined behind the request is answered', async () => {
        const { port, told } = await plain((http) => void http.on('request', (req: IncomingMessage, res: ServerResponse) => {
            req.socket.on('error', () => {});
            setTimeout(() => res.end('late'), 200);
        }));
        const c = await raw(port);
        c.send(getText('/page') + upgradeText('/ws'));
        expect(await c.until(SWITCHING)).toBe(true);
        expect(told).toEqual([]);
    });

    it('W21 (REQ-S31): a server of the transport\'s own does not keep the sockets of connections that have closed', async () => {
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        const s = await setUp('own port');
        const refs: WeakRef<object>[] = [];
        s.server.on('connection', (sock: Duplex) => void refs.push(new WeakRef(sock)));
        for (let i = 0; i < 25; i++) {
            const c = await raw(s.port);
            c.send(getText('/'));
            await c.until(/426/);
            c.sock.destroy();
        }
        expect(await drained(s)).toBe(0);
        for (let i = 0; i < 20; i++) {
            await new Promise((r) => setImmediate(r));
            gc();
        }
        expect(refs).toHaveLength(25);
        expect(refs.filter((r) => r.deref() !== undefined).length).toBeLessThanOrEqual(1);
    });
});
