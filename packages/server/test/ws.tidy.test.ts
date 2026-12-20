/**
 * The wrap-up tidy of the storage and transport (docs/reviews/2026-12-14-wrapup-triage-server.md), `serveWebSocket`, point
 * tests:
 *
 * - Frames delivered together (round 23 A's QA1, round 24 A's QA2; 06 REQ-S41, REQ-S188 point 1): ws emits every complete
 *   message of one read before the pause takes effect, and `serveWebSocket` handed them all to the hub at once, so REQ-S40
 *   counted them together (a lowered `maxPendingFrames` could refuse an honest session after a stall). Now the transport
 *   keeps them in order and hands the next once the one before it is dealt with: one frame of a connection at a time.
 * - R19SB-1 (06 REQ-S99, REQ-S160 point 1): a `serveWebSocket` that throws after its dispatcher is in the server's `emit` (a
 *   `Proxy` server that refuses or throws at `emit` or `shouldUpgradeCallback`) leaves nothing (reviewer B's `s1`).
 * - R19SB-3 (06 REQ-S112 point 1, REQ-S117): a healthy upgrade sent in one write with the request before it, on TLS, while the
 *   caller's answer to that request is still in the write buffer, is answered 101 (reviewer B's `u3`).
 * - The numeric options and `host` (06 REQ-S55, 05 REQ-P50; as R20P-A2 in the hub): a value that is no number is named by
 *   `shownValue`, nothing of it called.
 * - R19SB-2 (06 REQ-S183 point 1, 10 LIM-172 (6); the text corrected, the behaviour kept): the caller's own
 *   `shouldUpgradeCallback` is not asked about a WebSocket upgrade to the transport's path, which the transport answers
 *   (its gate is `verify`); it is asked about the rest as before (reviewer B's `v2`, `v4`).
 * - R19SA-3, R19SB-4 (test gaps; 06 REQ-S183, REQ-S88, REQ-S68; 10 LIM-172): reviewer A's `p6` and reviewer B's `kb5`, `kb6`,
 *   `kb7`, `kb10` and `v1` (groups 3, 7, 7b), ported: the Upgrade list, the pathless transport's claim, a closed dispatcher's
 *   decision, what cannot be counted, and which `shouldUpgradeCallback` is swapped and put back.
 */
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Entry } from '@univer-collab/protocol';
import type { Identity, Peer, Sink } from '../src/index';
import { createServer } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { createSecureServer, createServer as createH2c, connect as h2connect } from 'node:http2';
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

/** a masked client frame (text, or `opcode` 2 for binary) */
function clientFrame(text: string, opcode = 1): Buffer {
    const payload = Buffer.from(text);
    const mask = Buffer.from([1, 2, 3, 4]);
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n]) : Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 255]);
    return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))]);
}

/** the server's (unmasked) frames in `buf`, and what is left of it */
function serverFrames(buf: Buffer): { frames: { opcode: number; payload: Buffer }[]; rest: Buffer } {
    const frames: { opcode: number; payload: Buffer }[] = [];
    for (;;) {
        if (buf.length < 2) break;
        let n = buf[1]! & 127;
        let at = 2;
        if (n === 126) {
            if (buf.length < 4) break;
            n = buf.readUInt16BE(2);
            at = 4;
        } else if (n === 127) {
            if (buf.length < 10) break;
            n = Number(buf.readBigUInt64BE(2));
            at = 10;
        }
        if (buf.length < at + n) break;
        frames.push({ opcode: buf[0]! & 15, payload: buf.subarray(at, at + n) });
        buf = buf.subarray(at + n);
    }
    return { frames, rest: buf };
}

const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: 1 });
const ping = (t: number) => JSON.stringify({ type: 'ping', t });

/** appends wait while `stuck` */
class Stuck extends MemoryStorage {
    stuck = false;
    private gos: (() => void)[] = [];
    override async append(unit: string, entry: Entry) {
        if (this.stuck) await new Promise<void>((r) => this.gos.push(r));
        return super.append(unit, entry);
    }
    go() {
        this.stuck = false;
        for (const g of this.gos.splice(0)) g();
    }
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
});

/**
 * A real Hub behind a wrapper that records what the transport hands it (the most frames of one connection outstanding at
 * once, every frame, whether it came after `closed()`), served by `serveWebSocket` on the loopback interface
 */
async function served(opts: { maxPendingFrames?: number; storage?: MemoryStorage } = {}) {
    const hub = new Hub({ storage: opts.storage ?? new MemoryStorage(), create: () => book(1, 4, 4), anonymousWriters: true, authenticate: () => ({ user: 'u', role: 'writer' }) as Identity, room: { clientId: (k: string) => k }, ...(opts.maxPendingFrames !== undefined ? { maxPendingFrames: opts.maxPendingFrames } : {}) });
    const seen = { mostAtOnce: 0, handed: [] as string[], afterClose: 0, closed: 0 };
    let heardClose = () => {};
    const closedOnce = new Promise<void>((r) => (heardClose = r));
    const wrapper = {
        maxFrameChars: hub.maxFrameChars,
        accept(sink: Sink): Peer {
            const p = hub.accept(sink);
            let outstanding = 0;
            let closed = false;
            return {
                message: (raw: unknown) => {
                    if (closed) seen.afterClose++;
                    seen.handed.push(String(raw));
                    outstanding++;
                    seen.mostAtOnce = Math.max(seen.mostAtOnce, outstanding);
                    return p.message(raw).finally(() => outstanding--);
                },
                closed: () => {
                    closed = true;
                    seen.closed++;
                    heardClose();
                    return p.closed();
                },
            };
        },
    };
    const handle = await serveWebSocket(wrapper as unknown as Hub, { port: 0 });
    cleanups.push(() => handle.close());
    return { hub, handle, seen, closedOnce };
}

/** `p`, or nothing after `ms` (a guard: the case then fails on its expectations) */
const within = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise<void>((r) => setTimeout(r, ms))]);

/** a bare TCP client: upgrades, then writes `burst` in ONE write; collects the server's frames */
function rawClient(port: number) {
    const s = connect({ port, host: '127.0.0.1' });
    cleanups.push(() => void s.destroy());
    let buf: Buffer = Buffer.alloc(0);
    let upgraded = false;
    const got: { opcode: number; text: string }[] = [];
    const waiters: (() => void)[] = [];
    let ended = false;
    const wake = () => {
        for (const w of waiters.splice(0)) w();
    };
    const opened = new Promise<void>((resolve, reject) => {
        s.on('data', (d: Buffer) => {
            buf = Buffer.concat([buf, d]);
            if (!upgraded) {
                const i = buf.indexOf('\r\n\r\n');
                if (i < 0) return;
                const status = buf.subarray(0, i).toString('latin1');
                buf = buf.subarray(i + 4);
                if (!status.includes(' 101 ')) return reject(new Error(status));
                upgraded = true;
                resolve();
            }
            const r = serverFrames(buf);
            buf = r.rest;
            for (const f of r.frames) got.push({ opcode: f.opcode, text: f.opcode === 8 ? String(f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 0) : f.payload.toString() });
            wake();
        });
        s.on('error', () => {});
        s.on('close', () => {
            ended = true;
            wake();
        });
    });
    s.write(upgradeText('/'));
    /** resolves once `done()` holds or the socket closed, or after `ms` (a guard: the case then fails on its expectations) */
    const until = (done: () => boolean, ms = 5000) =>
        new Promise<void>((resolve) => {
            const t = setTimeout(resolve, ms);
            const check = () => {
                if (done() || ended) {
                    clearTimeout(t);
                    resolve();
                } else waiters.push(check);
            };
            check();
        });
    return { s: s as Duplex, opened, got, until, texts: () => got.filter((f) => f.opcode === 1).map((f) => JSON.parse(f.text) as { type: string; msg?: string; t?: number }) };
}

describe('tidy, REQ-S41: the frames of one read are handed to the hub one at a time (round 23 A\'s QA1, round 24 A\'s QA2)', () => {
    it('a hello and 20 pings in one write, maxPendingFrames 2: never two frames with the hub at once, all answered, none refused', async () => {
        const { handle, seen } = await served({ maxPendingFrames: 2 });
        const c = rawClient(handle.port);
        await c.opened;
        c.s.write(Buffer.concat([clientFrame(hello('k1')), ...Array.from({ length: 20 }, (_, i) => clientFrame(ping(i + 1)))]));
        await c.until(() => c.texts().filter((m) => m.type === 'pong').length === 20 || c.texts().some((m) => m.type === 'error'));
        expect(c.texts().filter((m) => m.type === 'error')).toEqual([]);
        expect(c.texts().filter((m) => m.type === 'pong').map((m) => m.t)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        expect(seen.handed.length).toBe(21);
        expect(seen.mostAtOnce).toBe(1);
    });
    it('a binary frame among them is closed for in its turn: what came before it is handed, nothing after it', async () => {
        const { handle, seen } = await served();
        const c = rawClient(handle.port);
        await c.opened;
        c.s.write(Buffer.concat([clientFrame(hello('k1')), clientFrame(ping(1)), clientFrame('x', 2), clientFrame(ping(2))]));
        await c.until(() => c.got.some((f) => f.opcode === 8));
        expect(c.got.filter((f) => f.opcode === 8).map((f) => f.text)).toEqual(['1003']);
        expect(seen.handed).toEqual([hello('k1'), ping(1)]);
    });
    it('frames waiting behind a submit when the connection closes are not handed on after the close (REQ-S15)', async () => {
        const storage = new Stuck();
        const { hub, handle, seen, closedOnce } = await served({ storage });
        const c = rawClient(handle.port);
        await c.opened;
        c.s.write(clientFrame(hello('k1')));
        await c.until(() => c.texts().some((m) => m.type === 'welcome'));
        storage.stuck = true;
        const submit = JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('a') })] });
        c.s.write(Buffer.concat([clientFrame(submit), clientFrame(ping(1)), clientFrame(ping(2)), clientFrame(ping(3))]));
        await c.until(() => seen.handed.length >= 2, 2000);
        expect(seen.handed.slice(1)).toEqual([submit]);
        c.s.destroy();
        await within(closedOnce, 2000);
        expect(seen.closed).toBe(1);
        storage.go();
        await hub.idle();
        for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
        expect(seen.afterClose).toBe(0);
        expect(seen.handed.slice(1)).toEqual([submit]);
    });
});

import { KEY, CERT } from './loopback-tls';

type Kind = 'http' | 'https' | 'h2';
type Decide = { shouldUpgradeCallback: unknown };
const plainHub = () => new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
const H2C = 'GET /a HTTP/1.1\r\nHost: x\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA\r\n\r\n';
const upgradeAs = (target: string, name: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: ${name}\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

/** a server of the caller's of `kind`, answering 'A' to every request, listening; its sockets destroyed and it closed after the test */
async function callers(kind: Kind = 'http', opts: { shouldUpgradeCallback?: (req: IncomingMessage) => boolean } = {}): Promise<{ s: Server; port: number }> {
    const s = (kind === 'http' ? createServer(opts) : kind === 'https' ? createHttps({ key: KEY, cert: CERT, ...opts }) : createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true })) as unknown as Server;
    s.on('request', (q: IncomingMessage, r: ServerResponse) => {
        q.resume();
        r.end('A');
    });
    const sockets = new Set<Duplex>();
    s.on(kind === 'http' ? 'connection' : 'secureConnection', (x: Duplex) => void sockets.add(x));
    await new Promise<void>((r) => void s.listen(0, '127.0.0.1', r));
    cleanups.push(
        () =>
            new Promise<void>((r) => {
                for (const x of sockets) x.destroy();
                s.close(() => r());
                setTimeout(r, 500).unref();
            })
    );
    return { s, port: (s.address() as { port: number }).port };
}

/** writes `text` on a new connection (TLS with ALPN http/1.1 for https and h2); the first line of the answer ('dropped' when closed without one) */
function firstLine(kind: Kind, port: number, text: string): Promise<string> {
    return new Promise((resolve) => {
        const sock = kind === 'http' ? connect(port, '127.0.0.1') : tlsConnect({ port, host: '127.0.0.1', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
        let buf = '';
        const done = (why?: string) => {
            clearTimeout(timer);
            sock.destroy();
            resolve(buf.includes('\r\n') ? buf.split('\r\n')[0]! : (why ?? 'none'));
        };
        const timer = setTimeout(() => done('none'), 2000);
        sock.on('data', (d: Buffer) => {
            buf += d.toString('latin1');
            if (buf.includes('\r\n')) done();
        });
        sock.on('error', () => {});
        sock.on('close', () => done('dropped'));
        sock.once(kind === 'http' ? 'connect' : 'secureConnect', () => void sock.write(text));
    });
}

/** the first line of the second answer on one connection: `GET /a` and an upgrade for /ws in one write, the caller answering /a at once (u3) */
function secondAnswer(kind: Kind, port: number): Promise<string> {
    return new Promise((resolve) => {
        const sock = kind === 'http' ? connect(port, '127.0.0.1') : tlsConnect({ port, host: '127.0.0.1', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
        let buf = '';
        const done = () => {
            clearTimeout(timer);
            sock.destroy();
            const m = /HTTP\/1\.1 101[^\r]*/.exec(buf);
            resolve(m ? m[0] : `no 101: ${JSON.stringify(buf.slice(0, 80))}`);
        };
        const timer = setTimeout(done, 1500);
        sock.on('data', (d: Buffer) => {
            buf += d.toString('latin1');
            if (/HTTP\/1\.1 101/.test(buf)) done();
        });
        sock.on('error', () => {});
        sock.on('close', done);
        sock.once(kind === 'http' ? 'connect' : 'secureConnect', () => void sock.write('GET /a HTTP/1.1\r\nHost: x\r\n\r\n' + upgradeText('/ws')));
    });
}

describe('tidy, R19SB-1 / 06 REQ-S99, REQ-S160: a serveWebSocket that throws leaves nothing (reviewer B\'s s1)', () => {
    const EVENTS = ['upgrade', 'connection', 'secureConnection', 'request', 'checkContinue', 'checkExpectation', 'newListener'];
    const modes = ['none', 'bound-get', 'set-refuses', 'set-throws', 'gopd-throws', 'defineProperty-throws'] as const;
    for (const mode of modes)
        it(`${mode === 'none' ? 'control (no Proxy trap): attached and closed' : `a Proxy server, ${mode}: it throws`}, and the server is as it was`, async () => {
            const real = createServer() as unknown as Server & Record<string, unknown>;
            const emitBefore = real.emit;
            const hadOwnEmit = Object.hasOwn(real, 'emit');
            const callbackBefore = real.shouldUpgradeCallback;
            const handler: ProxyHandler<Server> = {};
            if (mode === 'set-refuses') handler.set = (t, k, v) => (k === 'shouldUpgradeCallback' ? false : Reflect.set(t, k, v, t));
            if (mode === 'set-throws')
                handler.set = (t, k, v) => {
                    if (k === 'shouldUpgradeCallback') throw new Error('no');
                    return Reflect.set(t, k, v, t);
                };
            if (mode === 'gopd-throws')
                handler.getOwnPropertyDescriptor = (t, k) => {
                    if (k === 'shouldUpgradeCallback') throw new Error('no gopd');
                    return Reflect.getOwnPropertyDescriptor(t, k);
                };
            if (mode === 'defineProperty-throws')
                handler.defineProperty = (t, k, d) => {
                    if (k === 'shouldUpgradeCallback') throw new Error('no define');
                    return Reflect.defineProperty(t, k, d);
                };
            if (mode === 'bound-get')
                handler.get = (t, k) => {
                    const v = Reflect.get(t, k, t) as unknown;
                    return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
                };
            const server = new Proxy(real, handler);
            const counts0 = EVENTS.map((e) => real.listenerCount(e));
            let threw = 'none';
            try {
                const handle = await serveWebSocket(plainHub(), { server, path: '/ws' });
                await handle.close();
            } catch (e) {
                threw = e instanceof Error ? e.message : String(e);
            }
            if (mode === 'none') expect(threw).toBe('none');
            else expect(threw).not.toBe('none');
            expect({ emit: real.emit === emitBefore, ownEmit: Object.hasOwn(real, 'emit'), callback: real.shouldUpgradeCallback === callbackBefore }).toEqual({ emit: true, ownEmit: hadOwnEmit, callback: true });
            expect(EVENTS.map((e) => real.listenerCount(e))).toEqual(counts0);
        });
});

describe('tidy, R19SB-3 / 06 REQ-S117: an upgrade sent along with a request whose answer is still in the TLS write buffer (reviewer B\'s u3)', () => {
    for (const kind of ['http', 'https', 'h2'] as const)
        it(`${kind}: GET /a and the upgrade for /ws in one write, /a answered at once: 101 for the upgrade, nobody told it was taken`, async () => {
            const { s, port } = await callers(kind);
            const told: string[] = [];
            const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', idleTimeoutMs: 300, onError: (_u, m) => void told.push(m) });
            cleanups.push(() => t.close());
            expect(await secondAnswer(kind, port)).toBe('HTTP/1.1 101 Switching Protocols');
            expect(told.filter((m) => /taken by somebody else/.test(m))).toEqual([]);
        });
});

describe('tidy, 06 REQ-S55, 05 REQ-P50: the numeric options and host name a value that is no number by shownValue (as R20P-A2)', () => {
    const revoked = () => {
        const r = Proxy.revocable({}, {});
        r.revoke();
        return r.proxy;
    };
    const odd: [string, () => unknown][] = [
        ['a revoked proxy', () => revoked()],
        ['an object without a prototype', () => Object.create(null)],
        [
            'an object whose toString throws',
            () => ({
                toString() {
                    throw new Error('toString was called');
                },
            }),
        ],
        [
            'an object whose Symbol.toPrimitive throws',
            () => ({
                [Symbol.toPrimitive]() {
                    throw new Error('toPrimitive was called');
                },
            }),
        ],
        ['a symbol', () => Symbol('s')],
        ['a plain object (control)', () => ({})],
        ['a string', () => '12'],
    ];
    for (const option of ['port', 'maxPayload', 'idleTimeoutMs', 'maxBufferedBytes', 'host'] as const) {
        it(`${option}: each is refused with RangeError "serveWebSocket: ${option} must be …", nothing of it called`, () => {
            const got = odd.map(([what, value]) => {
                const v = value();
                if (option === 'host' && typeof v === 'string') return `${what}: skipped`;
                try {
                    serveWebSocket(plainHub(), { [option]: v } as never);
                    return `${what}: accepted`;
                } catch (e) {
                    const m = String((e as Error)?.message ?? e);
                    return `${what}: ${(e as Error)?.constructor?.name}${m.startsWith(`serveWebSocket: ${option} must be`) ? '' : ` ${m}`}`;
                }
            });
            expect(got).toEqual(odd.map(([what, value]) => (option === 'host' && typeof value() === 'string' ? `${what}: skipped` : `${what}: RangeError`)));
        });
    }
    it('the message names the value as shownValue does: a string quoted, a symbol by its kind, an object by its members', () => {
        const message = (v: unknown) => {
            try {
                serveWebSocket(plainHub(), { idleTimeoutMs: v } as never);
                return 'accepted';
            } catch (e) {
                return String((e as Error).message);
            }
        };
        expect(message('12')).toBe('serveWebSocket: idleTimeoutMs must be a whole number from 1 to 2^31 - 1, got "12"');
        expect(message(Symbol('s'))).toBe('serveWebSocket: idleTimeoutMs must be a whole number from 1 to 2^31 - 1, got symbol');
        expect(message(0)).toBe('serveWebSocket: idleTimeoutMs must be a whole number from 1 to 2^31 - 1, got 0');
        let hostMessage = '';
        try {
            serveWebSocket(plainHub(), { host: { toString: () => 'evil' } } as never);
        } catch (e) {
            hostMessage = String((e as Error).message);
        }
        expect(hostMessage).toBe('serveWebSocket: host must be a name or an address, not empty, got {}');
    });
});

describe('tidy, R19SA-3 / 06 REQ-S183: the dispatcher\'s shouldUpgradeCallback (reviewer A\'s p6, ported)', () => {
    it('(a) the last close() leaves a function the caller put in place since', async () => {
        const { s } = await callers();
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', onError: () => {} });
        const mine = function (this: unknown) {
            return false;
        };
        (s as unknown as Decide).shouldUpgradeCallback = mine;
        await t.close();
        expect((s as unknown as Decide).shouldUpgradeCallback).toBe(mine);
    });
    it('(b) an own shouldUpgradeCallback that is not writable: serveWebSocket resolves, and close() leaves no emit behind', async () => {
        const { s } = await callers();
        const own = (s as unknown as Decide).shouldUpgradeCallback;
        Object.defineProperty(s, 'shouldUpgradeCallback', { value: own, writable: false, configurable: true, enumerable: true });
        let got = 'resolved';
        let t: Awaited<ReturnType<typeof serveWebSocket>> | undefined;
        try {
            t = await serveWebSocket(plainHub(), { server: s, path: '/ws', onError: () => {} });
        } catch (e) {
            got = (e as Error).message;
        }
        await t?.close();
        expect([got, Object.hasOwn(s, 'emit'), (s as unknown as Decide).shouldUpgradeCallback === own]).toEqual(['resolved', false, true]);
    });
    it('(c) Upgrade: h2c, WebSocket to a path no transport serves, no listener of the caller\'s: answered 400 as Upgrade: websocket is', async () => {
        const { s, port } = await callers();
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', onError: () => {} });
        cleanups.push(() => t.close());
        expect([await firstLine('http', port, upgradeAs('/other', 'websocket')), await firstLine('http', port, upgradeAs('/other', 'h2c, WebSocket'))]).toEqual(['HTTP/1.1 400 Bad Request', 'HTTP/1.1 400 Bad Request']);
    });
});

describe('tidy, R19SB-4 / 06 REQ-S183, REQ-S88: reviewer B\'s kb5, kb6, kb7, kb10 and v1 (groups 3, 7, 7b), ported', () => {
    it('kb5: an Upgrade header that lists websocket (any case, any spaces) asks for WebSocket: 400 from the transport or the dispatcher', async () => {
        const { s, port } = await callers();
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', idleTimeoutMs: 300 });
        cleanups.push(() => t.close());
        const got: string[] = [];
        for (const [up, path] of [['h2c, websocket', '/ws'], ['h2c, websocket', '/other'], ['h2c,websocket', '/other'], ['websocket, h2c', '/other'], ['h2c,  WebSocket ', '/other']] as const) got.push(`${up} ${path}: ${await firstLine('http', port, upgradeAs(path, up))}`);
        expect(got).toEqual(got.map((g) => g.replace(/: .*$/, ': HTTP/1.1 400 Bad Request')));
    });
    it('kb6: a transport without a path takes a WebSocket upgrade of any path, whatever the server\'s own gate and a listener added later say', async () => {
        const { s, port } = await callers('http', { shouldUpgradeCallback: () => false });
        const t = await serveWebSocket(plainHub(), { server: s, idleTimeoutMs: 300, onError: () => {} });
        cleanups.push(() => t.close());
        s.on('upgrade', (_q: IncomingMessage, sock: Duplex) => void sock.destroy());
        expect(await firstLine('http', port, upgradeText('/anything'))).toBe('HTTP/1.1 101 Switching Protocols');
    });
    it('kb7: a closed dispatcher behind a caller\'s wrapper answers as the original: a WebSocket upgrade for its path is an ordinary request', async () => {
        const { s, port } = await callers('http', { shouldUpgradeCallback: (req) => req.headers.upgrade === 'foo' });
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', idleTimeoutMs: 300 });
        const mine = (s as unknown as Decide).shouldUpgradeCallback as (this: unknown, req: IncomingMessage) => boolean;
        (s as unknown as Decide).shouldUpgradeCallback = function (this: unknown, req: IncomingMessage) {
            return mine.call(this, req);
        };
        await t.close();
        expect(await firstLine('http', port, upgradeText('/ws'))).toBe('HTTP/1.1 200 OK');
    });
    it('kb10: what cannot be counted (listenerCount throws) is left to the original function: an h2c request is an ordinary one, nothing thrown', async () => {
        const { s, port } = await callers('http', { shouldUpgradeCallback: () => false });
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', idleTimeoutMs: 200, onError: () => {} });
        cleanups.push(() => t.close());
        const real = s.listenerCount;
        (s as unknown as { listenerCount: unknown }).listenerCount = () => {
            throw new Error('listenerCount throws');
        };
        let line: string;
        try {
            line = await firstLine('http', port, H2C);
        } finally {
            (s as unknown as { listenerCount: unknown }).listenerCount = real;
        }
        expect(line).toBe('HTTP/1.1 200 OK');
    });
    for (const kind of ['http', 'https', 'h2'] as const) {
        it(`v1 group 3, ${kind}: a callback the caller put in place while attached is kept by close()`, async () => {
            const { s } = await callers(kind);
            const a = await serveWebSocket(plainHub(), { server: s, path: '/a' });
            const C = function (this: unknown) {
                return false;
            };
            (s as unknown as Decide).shouldUpgradeCallback = C;
            await a.close();
            expect((s as unknown as Decide).shouldUpgradeCallback).toBe(C);
        });
        it(`v1 groups 7, 7b, ${kind}: a callback that is not writable, or no function, is not swapped, nor changed by close()`, async () => {
            const { s } = await callers(kind);
            const orig = (s as unknown as Decide).shouldUpgradeCallback;
            Object.defineProperty(s, 'shouldUpgradeCallback', { value: orig, writable: false, configurable: true });
            const a = await serveWebSocket(plainHub(), { server: s, path: '/a' });
            expect((s as unknown as Decide).shouldUpgradeCallback).toBe(orig);
            await a.close();
            expect((s as unknown as Decide).shouldUpgradeCallback).toBe(orig);
            const { s: s2 } = await callers(kind);
            Object.defineProperty(s2, 'shouldUpgradeCallback', { value: 'no', writable: true, configurable: true });
            const b = await serveWebSocket(plainHub(), { server: s2, path: '/a' });
            expect((s2 as unknown as Decide).shouldUpgradeCallback).toBe('no');
            await b.close();
        });
    }
});

describe("tidy, R19SB-2 / 06 REQ-S183 point 1, 10 LIM-172 (6): the caller's shouldUpgradeCallback is not asked about the transport's WebSocket upgrades (reviewer B's v2, v4)", () => {
    const withOrigin = (target: string, origin: string) => upgradeText(target).replace('\r\n\r\n', `\r\nOrigin: ${origin}\r\n\r\n`);
    it("v2: a callback that refuses the origin: /ws is answered 101 all the same, /mine is refused as before (the caller's 'request' listener answers it)", async () => {
        const asked: string[] = [];
        const gate = (req: IncomingMessage) => {
            asked.push(String(req.url));
            return req.headers.origin === 'https://ok';
        };
        const { s, port } = await callers('http', { shouldUpgradeCallback: gate });
        s.on('upgrade', (_q: IncomingMessage, sock: Duplex) => void sock.end('HTTP/1.1 418 teapot\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
        const before = await firstLine('http', port, withOrigin('/ws', 'https://evil'));
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', onError: () => {} });
        cleanups.push(() => t.close());
        asked.length = 0;
        const after = [await firstLine('http', port, withOrigin('/ws', 'https://evil')), await firstLine('http', port, withOrigin('/mine', 'https://evil')), await firstLine('http', port, withOrigin('/mine', 'https://ok')), await firstLine('http', port, withOrigin('/ws', 'https://ok'))];
        expect({ before, after, asked }).toEqual({
            before: 'HTTP/1.1 200 OK',
            after: ['HTTP/1.1 101 Switching Protocols', 'HTTP/1.1 200 OK', 'HTTP/1.1 418 teapot', 'HTTP/1.1 101 Switching Protocols'],
            asked: ['/mine', '/mine'],
        });
    });
    it("v4 (a): a callback that throws, no 'upgrade' listener of the caller's: not asked (h2c is an ordinary request, WebSocket elsewhere 400, /ws 101), nothing thrown", async () => {
        const { s, port } = await callers('http', {
            shouldUpgradeCallback: () => {
                throw new Error('gate boom');
            },
        });
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', onError: () => {} });
        cleanups.push(() => t.close());
        expect([await firstLine('http', port, H2C), await firstLine('http', port, upgradeText('/other')), await firstLine('http', port, upgradeText('/ws'))]).toEqual(['HTTP/1.1 200 OK', 'HTTP/1.1 400 Bad Request', 'HTTP/1.1 101 Switching Protocols']);
    });
    it("v4 (a): a callback that throws, with an 'upgrade' listener of the caller's: the WebSocket upgrade to /ws is the transport's, the callback not asked", async () => {
        let asked = 0;
        const { s, port } = await callers('http', {
            shouldUpgradeCallback: () => {
                asked++;
                throw new Error('gate boom');
            },
        });
        s.on('upgrade', (_q: IncomingMessage, sock: Duplex) => {
            sock.on('error', () => {});
            sock.destroy();
        });
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', onError: () => {} });
        cleanups.push(() => t.close());
        expect([await firstLine('http', port, upgradeText('/ws')), asked]).toEqual(['HTTP/1.1 101 Switching Protocols', 0]);
    });
    it('v4 (b): an HTTP/2 server without TLS has no shouldUpgradeCallback: nothing is swapped, a prior-knowledge request is answered, close() leaves it as it was', async () => {
        const s = createH2c() as unknown as Server;
        s.on('request', (_q: unknown, r: ServerResponse) => r.end('A'));
        await new Promise<void>((r) => void s.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise<void>((r) => void s.close(() => r())));
        const events = ['upgrade', 'request', 'stream', 'session'];
        const had = Object.hasOwn(s, 'shouldUpgradeCallback');
        const emitBefore = s.emit;
        const counts = events.map((e) => s.listenerCount(e));
        const t = await serveWebSocket(plainHub(), { server: s, path: '/ws', onError: () => {} });
        const swapped = Object.hasOwn(s, 'shouldUpgradeCallback');
        const c = h2connect(`http://127.0.0.1:${(s.address() as { port: number }).port}`);
        c.on('error', () => {});
        const body = await new Promise<string>((resolve) => {
            const q = c.request({ ':path': '/a' });
            let b = '';
            q.on('data', (d: Buffer) => void (b += d.toString()));
            q.on('end', () => resolve(b));
            q.on('error', () => resolve('error'));
            q.end();
        });
        c.close();
        await t.close();
        const same = s.emit === emitBefore && events.every((e, i) => s.listenerCount(e) === counts[i]) && Object.hasOwn(s, 'shouldUpgradeCallback') === had;
        expect({ had, swapped, body, same }).toEqual({ had: false, swapped: false, body: 'A', same: true });
    });
});
