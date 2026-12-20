/**
 * The WebSocket transport of the server (spec 06, `serveWebSocket`), against raw sockets: what a peer that
 * does not follow the rules can and cannot cause.
 */
import type { IncomingMessage } from 'node:http';
import type { Hub as HubType, Peer, Sink, WsHandle } from '../src/index';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { WebSocket } from 'ws';
import { applied, OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

/** every HTTP server made in this file, the transport's own among them (QA1, R6SB-1, R6SB-2) */
const made = vi.hoisted(() => ({ servers: [] as import('node:http').Server[] }));
vi.mock('node:http', async (original) => {
    const http = await original<typeof import('node:http')>();
    return {
        ...http,
        createServer: (...a: unknown[]) => {
            const s = (http.createServer as (...x: unknown[]) => import('node:http').Server)(...a);
            made.servers.push(s);
            return s;
        },
    };
});

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 5));
    }
}

const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });

async function serve(opts: Parameters<typeof serveWebSocket>[1] = {}, cells = 0): Promise<WsHandle> {
    // a document whose state is about `cells` x 10 kB on the wire
    const ops = Array.from({ length: cells }, (_, i) => setCell(i, 0, { c: v(`${i}:`.padEnd(10_000, 'x')) }));
    const initial = applied(book(1, Math.max(cells, 4), 2), ops);
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => initial });
    const server = await serveWebSocket(hub, { port: 0, ...opts });
    cleanup.push(() => server.close());
    return server;
}

function open(server: WsHandle): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    cleanup.push(() => ws.terminate());
    return new Promise((resolve, reject) => {
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
    });
}

describe('serveWebSocket (REQ-S31)', () => {
    it('speaks the protocol in text frames: a hello is answered with a welcome; without `authenticate` and with `anonymousWriters: true` everybody is an anonymous writer (LIM-22, REQ-S169)', async () => {
        const server = await serve();
        const ws = await open(server);
        const frames: { type: string }[] = [];
        ws.on('message', (data, isBinary) => {
            expect(isBinary).toBe(false);
            frames.push(JSON.parse(data.toString()) as { type: string });
        });
        ws.send(hello('k1'));
        await until(() => frames.length > 0, 'the welcome');
        expect(frames[0]).toMatchObject({ type: 'welcome', rev: 0, role: 'writer', user: 'anonymous' });
        expect(server.connections).toBe(1);
        ws.close();
        await until(() => server.connections === 0, 'the connection to be gone');
    });

    it('R2P-8: a peer that asks for the state again and again without reading it is dropped, not buffered for without end', async () => {
        const server = await serve({ maxBufferedBytes: 1_000_000 }, 100); // about 1 MB per welcome
        const ws = await open(server);
        // stops reading; what the server sends from now on stays in the server's buffers
        (ws as unknown as { _socket: { pause(): void } })._socket.pause();
        for (let i = 0; i < 18; i++) ws.send(hello('k1')); // within the hello limit of the hub
        await until(() => server.connections === 0, 'the server to drop the connection');
    });

    it('LIM-15: the whole state travels in one frame, whatever its size; a peer that reads gets it as often as the hub allows', async () => {
        const server = await serve({ maxBufferedBytes: 1_000_000 }, 100);
        const ws = await open(server);
        let welcomes = 0;
        let smallest = Infinity;
        ws.on('message', (data) => {
            const text = data.toString();
            if ((JSON.parse(text) as { type: string }).type !== 'welcome') return;
            welcomes++;
            smallest = Math.min(smallest, text.length);
        });
        for (let i = 0; i < 6; i++) {
            ws.send(hello('k1'));
            await until(() => welcomes === i + 1, `welcome ${i + 1}`);
        }
        expect(smallest).toBeGreaterThan(1_000_000); // 100 cells of 10 kB each, in every welcome
        expect(server.connections).toBe(1);
    });

    it('a binary frame ends the connection with 1003; it is not read as text', async () => {
        const server = await serve();
        const ws = await open(server);
        const got: unknown[] = [];
        ws.on('message', (data) => got.push(data));
        const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
        ws.send(Buffer.from(hello('k1'), 'utf8'), { binary: true });
        expect(await closed).toBe(1003);
        expect(got).toEqual([]);
    });

    it('a frame larger than maxPayload ends the connection with 1009', async () => {
        const server = await serve({ maxPayload: 1000 });
        const ws = await open(server);
        const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
        ws.send(JSON.stringify({ type: 'presence', state: { note: 'x'.repeat(2000) } }));
        expect(await closed).toBe(1009);
    });

    it('`verify` turns a connection away before the protocol starts', async () => {
        const server = await serve({ verify: (req) => req.headers.origin === 'https://app.example' });
        const refused = new WebSocket(`ws://127.0.0.1:${server.port}`, { origin: 'https://evil.example' });
        cleanup.push(() => refused.terminate());
        const outcome = await new Promise<string>((resolve) => {
            refused.once('open', () => resolve('open'));
            refused.once('error', (e) => resolve(e.message));
        });
        expect(outcome).toMatch(/401/);
        const allowed = new WebSocket(`ws://127.0.0.1:${server.port}`, { origin: 'https://app.example' });
        cleanup.push(() => allowed.terminate());
        await new Promise<void>((resolve, reject) => {
            allowed.once('open', () => resolve());
            allowed.once('error', reject);
        });
        expect(server.connections).toBe(1);
    });

    it('a connection that went silent without closing is noticed and dropped', async () => {
        const server = await serve({ idleTimeoutMs: 60 });
        const ws = await open(server);
        // the peer vanishes without a close frame, and does not answer pings any more
        const raw = (ws as unknown as { _socket: { pause(): void } })._socket;
        raw.pause();
        ws.pong = () => {};
        await until(() => server.connections === 0, 'the idle connection to be dropped', 5000);
    });

    const tick = () => new Promise((r) => setTimeout(r, 0));
    const ping = (t: number) => JSON.stringify({ type: 'ping', t });

    /** a hub whose authentication answers when the test says so, and one connection to it without a transport */
    function stalled(opts: { maxPendingFrames?: number; maxPendingChars?: number; maxFrameChars?: number } = {}) {
        let admit!: (who: { user: string; role: 'writer' } | null) => void;
        let asked = 0;
        const hub = new Hub({
            storage: new MemoryStorage(),
            create: () => book(1, 4, 2),
            authenticate: () => new Promise((resolve) => {
                asked++;
                admit = resolve;
            }),
            ...opts,
        });
        const sent: { type: string; code?: string; msg?: string; t?: number }[] = [];
        let closed = 0;
        const peer = hub.accept({ send: (raw) => sent.push(JSON.parse(raw)), close: () => closed++ });
        return { hub, peer, sent, closedTimes: () => closed, asked: () => asked, admit: (who: { user: string; role: 'writer' } | null) => admit(who) };
    }

    it('R3P-10 / REQ-S40: frames that arrive faster than they are dealt with are not kept without end: beyond the allowance the connection is refused, before anybody was authenticated', async () => {
        const c = stalled({ maxPendingFrames: 8 });
        void c.peer.message(hello('k'));
        for (let i = 1; i < 8; i++) void c.peer.message(ping(i));
        await tick();
        expect(c.asked()).toBe(1);
        expect(c.sent).toEqual([]); // eight are waiting: allowed
        void c.peer.message(ping(8));
        expect(c.sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'too many frames waiting', fatal: false }]);
        expect(c.closedTimes()).toBe(1);
        // what comes after that is neither kept nor answered, and what was waiting is not dealt with
        for (let i = 0; i < 100; i++) void c.peer.message(ping(100 + i));
        c.admit({ user: 'u', role: 'writer' });
        await c.peer.closed();
        expect(c.sent).toHaveLength(1);
        expect(c.closedTimes()).toBe(1);
        await c.hub.close();
    });

    it('R3P-10 / REQ-S40: the frames that wait are bounded in characters too, and a frame that is too large is refused when it arrives, not when its turn comes', async () => {
        const c = stalled({ maxFrameChars: 1000 }); // the allowance is twice a frame
        void c.peer.message(hello('k'));
        const pad = (n: number) => JSON.stringify({ type: 'ping', t: 1, pad: 'x'.repeat(n) }).padEnd(n, ' ');
        void c.peer.message(pad(900));
        void c.peer.message(pad(900));
        await tick();
        expect(c.sent).toEqual([]);
        void c.peer.message(pad(200));
        expect(c.sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'too much waiting', fatal: false }]);
        expect(c.closedTimes()).toBe(1);
        c.admit(null);
        await c.peer.closed();
        expect(c.sent).toHaveLength(1);

        // the allowance is for what waits behind something: a frame that finds nothing waiting is taken whatever its size
        const e = stalled({ maxPendingChars: 10 });
        void e.peer.message(hello('k'));
        await tick();
        expect(e.asked()).toBe(1);
        expect(e.sent).toEqual([]);
        void e.peer.message(ping(1));
        expect(e.sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'too much waiting', fatal: false }]);
        e.admit(null);
        await e.peer.closed();

        const d = stalled({ maxFrameChars: 1000 });
        void d.peer.message(hello('k'));
        await tick();
        void d.peer.message('x'.repeat(1001));
        expect(d.sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'frame too large', fatal: false }]);
        expect(d.closedTimes()).toBe(1);
        d.admit(null);
        await d.peer.closed();
        expect(d.sent).toHaveLength(1);
    });

    it('R3P-10 / REQ-S40: a burst within the allowance is dealt with in the order it came, once the wait is over', async () => {
        const c = stalled();
        void c.peer.message(hello('k'));
        for (let i = 1; i <= 500; i++) void c.peer.message(ping(i));
        await tick();
        expect(c.sent).toEqual([]);
        c.admit({ user: 'u', role: 'writer' });
        await until(() => c.sent.length >= 501, 'the answers');
        expect(c.sent[0]!.type).toBe('welcome');
        expect(c.sent.slice(1).map((m) => [m.type, m.t])).toEqual(Array.from({ length: 500 }, (_, i) => ['pong', i + 1]));
        expect(c.closedTimes()).toBe(0);
        await c.peer.closed();
        await c.hub.close();
    });

    /** a transport over something that takes its time with every frame: it records what it is given and when it lets go */
    async function slow(opts: Parameters<typeof serveWebSocket>[1] = {}, byTest = false) {
        const got: string[] = [];
        const release: (() => void)[] = [];
        let closed = 0;
        const peer: Peer = {
            message: (raw) => {
                got.push(String(raw).slice(0, 12));
                return new Promise<void>((done) => release.push(done));
            },
            closed: async () => {
                closed++;
            },
        };
        let dismiss = () => {};
        const accept = (sink: { close(): void }) => {
            dismiss = () => sink.close();
            return peer;
        };
        // `sweep`: one round of the idle check, when the test has it in its hands (`byTest`)
        let sweep = () => {};
        let server: WsHandle;
        if (byTest) ({ server, sweep } = await swept({ accept } as unknown as HubType, opts));
        else {
            server = await serveWebSocket({ accept } as unknown as HubType, { port: 0, ...opts });
            cleanup.push(() => server.close());
        }
        return { server, got, release, closedTimes: () => closed, dismiss: () => dismiss(), sweep };
    }

    it('R3P-10 / REQ-S41: while a frame is being dealt with, the transport does not read the next ones; they wait at the sender and none is lost', async () => {
        const { server, got, release } = await slow();
        const ws = await open(server);
        ws.send('first');
        await until(() => got.length === 1, 'the first frame');
        const big = (i: number) => `${String(i).padStart(4, '0')}:`.padEnd(256 * 1024, 'x');
        for (let i = 0; i < 40; i++) ws.send(big(i)); // 10 MiB
        await new Promise((r) => setTimeout(r, 300));
        expect(got).toEqual(['first']); // before: all 41 were handed over and held
        expect(ws.bufferedAmount).toBeGreaterThan(0); // the rest is still at the sender
        // one frame at a time from here on
        for (let i = 0; i < 40; i++) {
            release[i]!();
            await until(() => got.length === i + 2, `frame ${i}`);
            expect(got[i + 1]).toBe(big(i).slice(0, 12));
        }
        release[40]!();
        await until(() => ws.bufferedAmount === 0, 'everything sent');
        expect(got).toHaveLength(41);
    });

    it('R3P-10 / REQ-S41 / LIM-28: a connection whose frame the server is still dealing with is not taken for a dead one, however long that takes', async () => {
        const { server, got, release, closedTimes, sweep } = await slow({}, true);
        const ws = await open(server);
        let gone = false;
        ws.on('close', () => {
            gone = true;
        });
        ws.send('first');
        await until(() => got.length === 1, 'the first frame');
        // several rounds of the idle check (QB1: run here, not waited for); no pong can be read meanwhile
        for (let i = 0; i < 4; i++) sweep();
        release[0]!();
        // the connection was not dropped: what it sends next arrives
        ws.send('second');
        await until(() => got.length === 2, 'the second frame');
        expect(gone).toBe(false);
        expect(server.connections).toBe(1);
        release[1]!();
        await until(() => server.connections === 1 && got.length === 2, 'the second frame to be dealt with');
        await tick();
        // and it is watched again afterwards: it answers pings, so it stays
        let pings = 0;
        let pongs = 0;
        ws.on('ping', () => pings++);
        ws.on('pong', () => pongs++);
        for (let i = 1; i <= 3 && !gone; i++) {
            sweep();
            await until(() => pings === i || gone, `ping ${i}`);
            // a ping of its own goes out after its answer: when the server's pong to it is back, the answer was read
            ws.ping();
            await until(() => pongs === i || gone, `pong ${i}`);
        }
        expect(gone).toBe(false);
        expect(closedTimes()).toBe(0);
    });

    /** a connection made by hand: frames go out exactly as written, and nothing is answered */
    async function byHand(port: number) {
        const raw = connect(port, '127.0.0.1');
        cleanup.push(() => void raw.destroy());
        let answer = '';
        let ended = false;
        raw.on('data', (d) => {
            answer += d.toString('latin1');
        });
        raw.on('close', () => {
            ended = true;
        });
        raw.on('error', () => {});
        raw.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
        await until(() => answer.includes('\r\n\r\n'), 'the upgrade');
        expect(answer).toMatch(/^HTTP\/1\.1 101/);
        const frame = (text: string) => Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);
        /** everything the server sent so far (latin1), and whether the connection has ended */
        return { raw, frame, received: () => answer, closed: () => ended };
    }

    it('R3P-10 / REQ-S41: what a connection sends after the hub dismissed it is not handed over', async () => {
        const { server, got, release, dismiss } = await slow();
        const { raw, frame } = await byHand(server.port);
        raw.write(frame('a'));
        await until(() => got.length === 1, 'the first frame');
        dismiss();
        raw.write(Buffer.concat([frame('b'), frame('c')]));
        release[0]!();
        await new Promise((r) => setTimeout(r, 200));
        expect(got).toEqual(['a']);
    });

    // the tidy fix (06 REQ-S41, REQ-S188 point 1): frames read in one piece were all handed over at once; now each waits for
    // the one before it to be dealt with, so the hub has one frame of a connection at a time (ws.tidy.test.ts "REQ-S41")
    it('R3P-10 / REQ-S41: frames that were read in one piece are handed over one at a time, and the connection is read again only when the last of them is dealt with', async () => {
        const { server, got, release } = await slow();
        // by hand, so that three frames are certain to travel in one piece
        const { raw, frame } = await byHand(server.port);
        raw.write(Buffer.concat([frame('a'), frame('b'), frame('c')]));
        await until(() => got.length >= 1, 'the first frame');
        await new Promise((r) => setTimeout(r, 100));
        expect(got).toEqual(['a']); // `b` and `c` wait until `a` is dealt with
        release[0]!();
        await until(() => got.length === 2, 'the second frame');
        expect(got).toEqual(['a', 'b']);
        release[1]!();
        await until(() => got.length === 3, 'the third frame');
        raw.write(frame('d'));
        await new Promise((r) => setTimeout(r, 150));
        expect(got).toEqual(['a', 'b', 'c']); // `c` is still being dealt with
        release[2]!();
        await until(() => got.length === 4, 'the fourth frame');
        expect(got).toEqual(['a', 'b', 'c', 'd']);
    });

    it('R3P-10 / REQ-S40: the allowance is for what waits, not for what was ever sent', async () => {
        const c = stalled({ maxPendingFrames: 4, maxFrameChars: 1000 });
        void c.peer.message(hello('k'));
        await tick();
        c.admit({ user: 'u', role: 'writer' });
        await until(() => c.sent.length === 1, 'the welcome');
        const pad = (t: number) => JSON.stringify({ type: 'ping', t }).padEnd(300, ' ');
        // two at a time, forty times: 24 000 characters and 80 frames in all, never more than two waiting
        for (let i = 0; i < 40; i++) {
            void c.peer.message(pad(2 * i));
            await c.peer.message(pad(2 * i + 1));
        }
        expect(c.sent.slice(1).map((m) => [m.type, m.t])).toEqual(Array.from({ length: 80 }, (_, i) => ['pong', i]));
        expect(c.closedTimes()).toBe(0);
        await c.peer.closed();
        await c.hub.close();
    });

    it('R3P-10: a connection that is not authenticated yet cannot make the server hold what it sends meanwhile', async () => {
        let admit!: (who: null) => void;
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2), authenticate: () => new Promise((resolve) => {
            admit = resolve;
        }) });
        const server = await serveWebSocket(hub, { port: 0 });
        cleanup.push(() => server.close());
        const ws = await open(server);
        const frames: { type: string; code?: string }[] = [];
        let gone = false;
        ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string; code?: string }));
        ws.on('close', () => {
            gone = true;
        });
        ws.send(hello('k'));
        await until(() => admit !== undefined, 'the server to ask who this is');
        const big = 'x'.repeat(1024 * 1024);
        for (let i = 0; i < 48; i++) ws.send(big);
        await new Promise((r) => setTimeout(r, 300));
        // before: all 48 MiB were read and kept until the answer came (723 MiB in the reviewer's run)
        expect(ws.bufferedAmount).toBeGreaterThan(24 * 1024 * 1024);
        expect(frames).toEqual([]);
        admit(null);
        await until(() => frames.length > 0, 'the refusal');
        expect(frames).toEqual([{ type: 'error', code: 'AUTH', msg: 'not allowed', fatal: true }]);
        ws.terminate();
        await until(() => gone && server.connections === 0, 'the connection to go');
        await hub.close();
    });

    it('LIM-28: the transport does not limit how many connections there are, nor how many come from one place', async () => {
        const server = await serve();
        const sockets = await Promise.all(Array.from({ length: 40 }, () => open(server)));
        expect(sockets).toHaveLength(40);
        await until(() => server.connections === 40, 'all of them to be counted');
    });

    it('REQ-S40: what a transport hands over that is not text is refused when it arrives: it is not kept to wait, whatever its size', async () => {
        const { peer, sent, closedTimes, asked, admit } = stalled();
        void peer.message(hello('k'));
        await until(() => asked() === 1, 'the hub to ask who this is');
        // a megabyte that is no string: its length in characters is not known, so it cannot be counted towards what waits
        void peer.message(Buffer.alloc(1024 * 1024, 0x78) as unknown as string);
        expect(sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'frame is not text', fatal: false }]);
        expect(closedTimes()).toBe(1);
        admit(null);
        await tick();
        expect(sent).toHaveLength(1);
    });

    /** how an attempt to connect ends: 'open', 'refused <status>', or 'error: ...' */
    function tryOpen(port: number, opts: { path?: string; origin?: string } = {}): Promise<string> {
        return new Promise((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}${opts.path ?? ''}`, { ...(opts.origin ? { origin: opts.origin } : {}), handshakeTimeout: 3000 });
            cleanup.push(() => ws.terminate());
            ws.once('open', () => resolve('open'));
            ws.once('unexpected-response', (_req, res) => resolve(`refused ${res.statusCode}`));
            ws.once('error', (e) => resolve(`error: ${e.message}`));
        });
    }

    it('R4S-5 / REQ-S31: a `verify` that throws refuses that one connection; the process and the other connections go on', async () => {
        // an exception nobody catches ends a server process; here it is caught and counted instead of ending the test run
        const others = process.listeners('uncaughtException');
        process.removeAllListeners('uncaughtException');
        const uncaught: Error[] = [];
        process.on('uncaughtException', (e) => uncaught.push(e));
        cleanup.push(() => {
            process.removeAllListeners('uncaughtException');
            for (const l of others) process.on('uncaughtException', l);
        });
        // `new URL` throws on an origin it cannot parse
        const server = await serve({ verify: (req) => new URL(String(req.headers.origin)).host === 'app.example' });
        expect(await tryOpen(server.port, { origin: 'http://[bad' })).toBe('refused 500');
        expect(uncaught.map((e) => e.message)).toEqual([]);
        expect(await tryOpen(server.port, { origin: 'https://evil.example' })).toBe('refused 401');
        expect(await tryOpen(server.port, { origin: 'https://app.example' })).toBe('open');
        expect(server.connections).toBe(1);
    });

    it('REQ-S31: only a `verify` that answers true lets a connection in: a promise, or anything else that is merely not false, does not', async () => {
        for (const answer of [1, 'yes', {}, Promise.resolve(true), undefined, null, false]) {
            const server = await serve({ verify: (() => answer) as never });
            expect(await tryOpen(server.port), String(answer)).toBe('refused 401');
            expect(server.connections).toBe(0);
        }
        const server = await serve({ verify: () => true });
        expect(await tryOpen(server.port)).toBe('open');
    });

    it('R4S-6 / REQ-S31: after a binary frame the transport is done with the connection: what the peer sends next is not handed to the hub', async () => {
        const created: string[] = [];
        const hub = new Hub({
            storage: new MemoryStorage(),
            create: (unit) => {
                created.push(unit);
                return book(1, 4, 2);
            },
        });
        const server = await serveWebSocket(hub, { port: 0 });
        cleanup.push(() => server.close());
        const { raw, frame } = await byHand(server.port);
        const binary = Buffer.from([0x82, 0x81, 0, 0, 0, 0, 1]);
        // in the piece that carries the binary frame, and in a later one; the close frame (1003) is never answered
        raw.write(Buffer.concat([binary, frame(hello('k1'))]));
        await new Promise((r) => setTimeout(r, 100));
        raw.write(frame(hello('k1')));
        // a second connection is served meanwhile: by the time it is welcomed, the frames above have long been read
        const ws = await open(server);
        const frames: { type: string }[] = [];
        ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string }));
        ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'other', key: 'k2' }));
        await until(() => frames.length > 0, 'the welcome of the other connection');
        await new Promise((r) => setTimeout(r, 100));
        expect(created).toEqual(['other']);
        expect(await hub.peek('doc')).toBeNull();
    });

    it('R4S-8 / REQ-S31: when a socket closes the hub is told, and lets go of the room', async () => {
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
        const server = await serveWebSocket(hub, { port: 0 });
        cleanup.push(() => server.close());
        const ws = await open(server);
        const frames: { type: string }[] = [];
        ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string }));
        ws.send(hello('k'));
        await until(() => frames.some((m) => m.type === 'welcome'), 'the welcome');
        expect(await hub.peek('doc')).not.toBeNull();
        ws.close();
        await until(() => server.connections === 0, 'the socket to be gone');
        // the room is unloaded once its last connection has left
        let room: unknown = 1;
        await until(() => {
            void hub.peek('doc').then((r) => {
                room = r;
            });
            return room === null;
        }, 'the room to be unloaded', 5000);
    });

    it('R4S-8 / REQ-S31: with `path`, only that path is served', async () => {
        const server = await serve({ path: '/collab' });
        expect(await tryOpen(server.port, { path: '/collab' })).toBe('open');
        expect(await tryOpen(server.port, { path: '/collab?token=x' })).toBe('open');
        expect(await tryOpen(server.port, { path: '/other' })).toBe('refused 400');
        expect(await tryOpen(server.port)).toBe('refused 400');
    });

    it('R4S-8 / REQ-S31: without `host`, only the loopback interface listens', async ({ skip }) => {
        const reach = (port: number, address: string) => new Promise<boolean>((resolve) => {
            const s = connect({ port, host: address, timeout: 1500 });
            const done = (ok: boolean) => {
                s.destroy();
                resolve(ok);
            };
            s.once('connect', () => done(true));
            s.once('error', () => done(false));
            s.once('timeout', () => done(false));
        });
        // an address of this machine that is not 127.0.0.1: one of another interface, or (where all of 127/8 is local) 127.0.0.2
        const candidates = [...Object.values(networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a!.address), '127.0.0.2'];
        const everywhere = await serve({ host: '0.0.0.0' });
        let other: string | undefined;
        for (const address of candidates) {
            if (await reach(everywhere.port, address)) {
                other = address;
                break;
            }
        }
        if (!other) skip(); // this machine has no second address to try: the test could not tell the difference
        const server = await serve();
        expect(await reach(server.port, '127.0.0.1')).toBe(true);
        expect(await reach(server.port, other!)).toBe(false);
    });

    it('R4S-8 / REQ-S31: the default payload limit admits a frame of three-byte characters that is within the frame limit in characters', async () => {
        const server = await serve();
        const ws = await open(server);
        let code = 0;
        const frames: { type: string; code?: string }[] = [];
        ws.on('close', (c) => {
            code = c;
        });
        ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string; code?: string }));
        // 2 Mi characters of three bytes each: 6 MiB on the wire, which is more than MAX_FRAME_CHARS bytes but fewer characters
        ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: '\u8868'.repeat(2 * 1024 * 1024) }));
        await until(() => frames.length > 0 || code !== 0, 'an answer or a close');
        expect(code).not.toBe(1009);
        expect(frames[0]).toMatchObject({ type: 'error', code: 'PROTOCOL' }); // the hub read it, and refuses the key
    });

    it('R4S-8 / REQ-S31: attached to an HTTP server that listens, the handle reports that server\'s port, and connections are served', async () => {
        const http = createServer();
        await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>((resolve) => http.close(() => resolve())));
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
        const server = await serveWebSocket(hub, { server: http });
        cleanup.push(() => server.close());
        const port = (http.address() as { port: number }).port;
        expect(port).toBeGreaterThan(0);
        expect(server.port).toBe(port);
        expect(await tryOpen(port)).toBe('open');
        expect(server.connections).toBe(1);
    });

    /**
     * What reaches the process-level handler of `event` during the test: an exception or a rejection nobody
     * handles ends a server process. Here it is caught and counted instead of ending the test run.
     */
    function capture(event: 'uncaughtException' | 'unhandledRejection'): unknown[] {
        const others = process.listeners(event as 'uncaughtException');
        process.removeAllListeners(event);
        const got: unknown[] = [];
        process.on(event as 'uncaughtException', (e: unknown) => void got.push(e));
        cleanup.push(() => {
            process.removeAllListeners(event);
            for (const l of others) process.on(event, l as never);
        });
        return got;
    }

    it('R5SA-5 / REQ-S31 / LIM-41: a `verify` that returns a promise refuses with 401, and a promise that rejects does not end the process: a connection already open stays open', async () => {
        const unhandled = capture('unhandledRejection');
        // an `async` verify: `new URL` throws on an origin it cannot parse, which rejects the promise
        const parse = (async (req: IncomingMessage) => new URL(String(req.headers.origin)).host === 'app.example') as unknown as (req: IncomingMessage) => boolean;
        const a = await serve({ verify: parse });
        expect(await tryOpen(a.port, { origin: 'http://[bad' })).toBe('refused 401');
        expect(await tryOpen(a.port, { origin: 'https://app.example' })).toBe('refused 401');
        // the reviewer's "mixed" one: an origin it knows is answered at once, the others are looked up, and the lookup fails
        const mixed = ((req: IncomingMessage) => (req.headers.origin === 'https://app.example' ? true : Promise.reject(new Error('origin lookup failed')))) as unknown as (req: IncomingMessage) => boolean;
        const b = await serve({ verify: mixed });
        expect(await tryOpen(b.port, { origin: 'https://app.example' })).toBe('open');
        expect(await tryOpen(b.port, { origin: 'https://evil.example' })).toBe('refused 401');
        await new Promise((r) => setImmediate(r));
        expect(unhandled.map(String)).toEqual([]);
        expect(b.connections).toBe(1);
    });

    /** a port of this machine that something else listens on */
    async function takenPort(): Promise<number> {
        const taken = createServer();
        await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>((resolve) => taken.close(() => resolve())));
        return (taken.address() as { port: number }).port;
    }

    it('R5SB-5 / REQ-S31: attached to a server of the caller, an error of that server (its port is taken) goes to the caller\'s own handler and does not end the process', async () => {
        const uncaught = capture('uncaughtException');
        const port = await takenPort();
        const http = createServer();
        const handled: string[] = [];
        http.on('error', (e: NodeJS.ErrnoException) => void handled.push(e.code ?? e.message));
        const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { server: http });
        cleanup.push(() => server.close());
        http.listen(port, '127.0.0.1');
        await until(() => handled.length > 0 || uncaught.length > 0, 'the error');
        await new Promise((r) => setImmediate(r));
        expect(uncaught.map(String)).toEqual([]);
        expect(handled).toEqual(['EADDRINUSE']);
    });

    it('R5SB-5 / REQ-S31: the transport does not hide such an error either: when the caller does not listen for errors of its server, the error ends the process as it would without the transport', async () => {
        const uncaught = capture('uncaughtException');
        const port = await takenPort();
        const http = createServer();
        const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { server: http });
        cleanup.push(() => server.close());
        http.listen(port, '127.0.0.1');
        await until(() => uncaught.length > 0, 'the error to reach the process');
        expect(uncaught.map((e) => (e as NodeJS.ErrnoException).code)).toEqual(['EADDRINUSE']);
    });

    it('R5SA-6 / REQ-S55: a numeric option outside its range is refused when serveWebSocket is called, before anything listens', async () => {
        const hub = new Hub({ storage: new MemoryStorage() });
        const bad: [string, unknown[]][] = [
            // ws truncates it to 32 bits and takes 0 or less as "no limit": 0, NaN, 2^31 (negative), 2^32 (0)
            ['maxPayload', [0, -1, 0.5, 1.5, Number.NaN, 2 ** 31, 2 ** 32, Infinity, '1000', null]],
            // Node's timers take 0, NaN, and anything from 2^31 on, as 1 ms
            ['idleTimeoutMs', [0, -1, 1.5, Number.NaN, 2 ** 31, Infinity, '50', null]],
            ['maxBufferedBytes', [-1, 1.5, Number.NaN, Infinity, '0', null]],
            ['port', [-1, 65_536, 1.5, Number.NaN, '0', null]],
        ];
        const wrong: string[] = [];
        for (const [name, values] of bad) {
            for (const value of values) {
                try {
                    const p = serveWebSocket(hub, { [name]: value } as never);
                    void p.then((h) => h.close(), () => {});
                    wrong.push(`${name}=${String(value)}: accepted`);
                } catch (e) {
                    if (!(e instanceof RangeError) || !e.message.startsWith(`serveWebSocket: ${name} must be`)) wrong.push(`${name}=${String(value)}: ${String(e)}`);
                }
            }
        }
        expect(wrong).toEqual([]);
        // the ends of each range are taken
        for (const opts of [{ maxPayload: 1 }, { maxPayload: 2 ** 31 - 1 }, { idleTimeoutMs: 1 }, { idleTimeoutMs: 2 ** 31 - 1 }, { maxBufferedBytes: 0 }, { maxBufferedBytes: Number.MAX_SAFE_INTEGER }, { port: 0 }]) {
            const server = await serveWebSocket(hub, { port: 0, ...opts });
            await server.close();
        }
    });

    it('QB1 / REQ-S31: by default the payload limit follows the hub\'s frame limit: a hub that takes larger frames gets a frame of that many three-byte characters through a default transport', async () => {
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2), maxFrameChars: 2 * LIMITS.MAX_FRAME_CHARS });
        const server = await serveWebSocket(hub, { port: 0 });
        cleanup.push(() => server.close());
        const ws = await open(server);
        let code = 0;
        const frames: { type: string; code?: string }[] = [];
        ws.on('close', (c) => {
            code = c;
        });
        ws.on('message', (data) => frames.push(JSON.parse(data.toString()) as { type: string; code?: string }));
        // 4.5 Mi characters of three bytes each: 13.5 MiB on the wire, more than 3 × MAX_FRAME_CHARS bytes, fewer characters than the hub takes
        ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: '表'.repeat(4.5 * 1024 * 1024) }));
        await until(() => frames.length > 0 || code !== 0, 'an answer or a close');
        expect(frames.length, `closed with ${code}`).toBe(1);
        expect(frames[0]).toMatchObject({ type: 'error', code: 'PROTOCOL', msg: 'hello: bad unit or key' }); // the hub read it, and refuses the key
        expect(hub.maxFrameChars).toBe(2 * LIMITS.MAX_FRAME_CHARS);
    });

    /**
     * The transport with its idle check in the test's hands: the period is too long ever to come by itself, and
     * `sweep()` runs one round of the check. `timer` is what the transport got from `setInterval`.
     */
    async function swept(hub: HubType, opts: Parameters<typeof serveWebSocket>[1] = {}) {
        const PERIOD = 987_654;
        const spy = vi.spyOn(globalThis, 'setInterval');
        let server: WsHandle;
        let sweep: () => void;
        let timer: NodeJS.Timeout;
        try {
            server = await serveWebSocket(hub, { port: 0, ...opts, idleTimeoutMs: PERIOD });
            const at = spy.mock.calls.findIndex((c) => c[1] === PERIOD);
            expect(at).toBeGreaterThanOrEqual(0);
            sweep = spy.mock.calls[at]![0] as () => void;
            timer = spy.mock.results[at]!.value as NodeJS.Timeout;
        } finally {
            spy.mockRestore(); // this forgets the calls too
        }
        cleanup.push(() => server.close());
        return { server, sweep, timer };
    }

    it('R5SA-10 / REQ-S31: a new connection counts as alive: one that never says anything is pinged at the first idle check and dropped only at the second', async () => {
        const { server, sweep } = await swept(new Hub({ storage: new MemoryStorage() }));
        const c = await byHand(server.port);
        const before = c.received().length;
        sweep();
        await until(() => c.received().length > before || c.closed(), 'a ping or the end');
        expect(c.closed()).toBe(false);
        expect(c.received().slice(before)).toBe('\x89\x00'); // a ping, nothing else
        sweep(); // a connection by hand never answers it
        await until(() => c.closed(), 'the connection to be dropped');
    });

    it('R5SA-10 / REQ-S41: a connection whose frames were all dealt with takes part in the idle check again: a peer that vanishes after its hello is dropped', async () => {
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
        const { server, sweep } = await swept(hub);
        const c = await byHand(server.port);
        c.raw.write(c.frame(hello('k')));
        await until(() => c.received().includes('"welcome"'), 'the welcome');
        // from now on it says nothing and answers nothing (a connection by hand never answers a ping)
        sweep();
        sweep();
        await until(() => c.closed(), 'the silent connection to be dropped', 2000);
    });

    it('R5SA-10 / REQ-S31: the idle check does not keep the process alive, and close() stops it', async () => {
        const { server, timer } = await swept(new Hub({ storage: new MemoryStorage() }));
        expect(timer.hasRef()).toBe(false);
        const clear = vi.spyOn(globalThis, 'clearInterval');
        let cleared: unknown[];
        try {
            await server.close();
            cleared = clear.mock.calls.map((c) => c[0]);
        } finally {
            clear.mockRestore();
        }
        expect(cleared).toContain(timer);
    });

    it('R5SB-11 / REQ-S31: without idleTimeoutMs the idle check runs every PING_TIMEOUT_MS', async () => {
        const spy = vi.spyOn(globalThis, 'setInterval');
        try {
            const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { port: 0 });
            cleanup.push(() => server.close());
            expect(spy.mock.calls.map((c) => c[1])).toContain(LIMITS.PING_TIMEOUT_MS);
        } finally {
            spy.mockRestore();
        }
    });

    it('R5SB-11 / REQ-S41: when the promise the hub returns for a frame rejects, the connection is read again all the same', async () => {
        const got: string[] = [];
        const peer: Peer = {
            message: (raw) => {
                got.push(String(raw));
                return got.length === 1 ? Promise.reject(new Error('boom')) : Promise.resolve();
            },
            closed: async () => {},
        };
        const server = await serveWebSocket({ accept: () => peer } as unknown as HubType, { port: 0 });
        cleanup.push(() => server.close());
        const { raw, frame } = await byHand(server.port);
        raw.write(frame('a'));
        await until(() => got.length === 1, 'the first frame');
        raw.write(frame('b'));
        await until(() => got.length === 2, 'the second frame', 2000);
        expect(got).toEqual(['a', 'b']);
    });

    it('R5SB-11 / REQ-S31: without `port` the transport listens on a port the system chooses', async () => {
        const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }));
        cleanup.push(() => server.close());
        expect(server.port).toBeGreaterThan(1023);
        expect(await tryOpen(server.port)).toBe('open');
    });

    it('R5SB-11 / REQ-S31: a port that is taken makes the promise reject', async () => {
        const port = await takenPort();
        const outcome = await Promise.race([
            serveWebSocket(new Hub({ storage: new MemoryStorage() }), { port }).then((h) => {
                cleanup.push(() => h.close());
                return 'listening';
            }, (e: Error) => e.message),
            new Promise<string>((resolve) => setTimeout(() => resolve('neither listening nor refused'), 2000)),
        ]);
        expect(outcome).toMatch(/EADDRINUSE/);
    });

    it('R5SB-11 / REQ-S31: a connection is dropped only when more than maxBufferedBytes wait to be sent: with 0, a frame is sent while nothing waits', async () => {
        const hub = {
            accept: (sink: Sink): Peer => ({
                message: async () => sink.send('first'),
                closed: async () => {},
            }),
        } as unknown as HubType;
        const server = await serveWebSocket(hub, { port: 0, maxBufferedBytes: 0 });
        cleanup.push(() => server.close());
        const ws = await open(server);
        const got: string[] = [];
        let gone = false;
        ws.on('message', (d) => got.push(d.toString()));
        ws.on('close', () => {
            gone = true;
        });
        ws.send('go');
        await until(() => got.length > 0 || gone, 'the frame or the end');
        expect(got).toEqual(['first']);
    });

    it('R5SB-11 / R2P-8 / REQ-S31: by default a peer that reads slowly is not dropped for a few megabytes it has not read yet', async () => {
        // a state of about 300 kB, asked for 19 times by a peer that reads nothing: about 5.7 MB wait for it
        const ops = Array.from({ length: 30 }, (_, i) => setCell(i, 0, { c: v(`${i}:`.padEnd(10_000, 'x')) }));
        const real = new Hub({ storage: new MemoryStorage(), create: () => applied(book(1, 40, 2), ops) });
        let sent = 0;
        const hub = {
            accept: (sink: Sink) => real.accept({
                send: (raw) => {
                    sent++;
                    sink.send(raw);
                },
                close: () => sink.close(),
            }),
            maxFrameChars: real.maxFrameChars,
        } as unknown as HubType;
        const server = await serveWebSocket(hub, { port: 0 });
        cleanup.push(() => server.close());
        const ws = await open(server);
        (ws as unknown as { _socket: { pause(): void } })._socket.pause();
        for (let i = 0; i < 19; i++) ws.send(hello('k'));
        await until(() => sent === 19 || server.connections === 0, 'nineteen welcomes, or the end');
        expect(server.connections).toBe(1);
        expect(sent).toBe(19);
    });

    it('R5SA-10 / REQ-S40: by default 1024 frames may wait; the 1025th is refused', async () => {
        const c = stalled();
        void c.peer.message(hello('k'));
        for (let i = 1; i < 1024; i++) void c.peer.message(ping(i));
        await tick();
        expect(c.asked()).toBe(1);
        expect(c.sent).toEqual([]);
        void c.peer.message(ping(1024));
        expect(c.sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'too many frames waiting', fatal: false }]);
        c.admit(null);
        await c.peer.closed();
    });

    it('R5SA-10 / REQ-S40: a frame of exactly maxFrameChars characters is not too large; one character more is', async () => {
        const hub = new Hub({ storage: new MemoryStorage(), maxFrameChars: 200 });
        const answers: unknown[] = [];
        for (const n of [200, 201]) {
            const sent: unknown[] = [];
            const peer = hub.accept({ send: (raw) => sent.push(JSON.parse(raw)), close: () => {} });
            await peer.message(ping(1).padEnd(n, ' '));
            answers.push(...sent);
        }
        expect(answers).toEqual([
            { type: 'error', code: 'PROTOCOL', msg: 'hello must come first', fatal: false }, // read, not refused for its size
            { type: 'error', code: 'PROTOCOL', msg: 'frame too large', fatal: false },
        ]);
    });

    it('R5SB-11 / REQ-S40: the frames that wait may hold exactly maxPendingChars characters together; one character more is too much', async () => {
        const c = stalled({ maxFrameChars: 1000, maxPendingChars: 300 });
        void c.peer.message(hello('k').padEnd(100, ' ')); // waits for the authentication: 100 characters
        await tick();
        expect(c.asked()).toBe(1);
        void c.peer.message(ping(1).padEnd(200, ' ')); // 300 together: allowed
        expect(c.sent).toEqual([]);
        void c.peer.message(' ');
        expect(c.sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'too much waiting', fatal: false }]);
        c.admit(null);
        await c.peer.closed();
    });

    it('R5SA-10 / REQ-S40: a frame that is refused is not kept: it does not wait in the chain behind a hello that never ends', async () => {
        const v8 = await import('node:v8');
        const vm = await import('node:vm');
        v8.setFlagsFromString('--expose-gc');
        const gc = vm.runInNewContext('gc') as () => void;
        const c = stalled();
        void c.peer.message(hello('k'));
        await until(() => c.asked() === 1, 'the hub to ask who this is');
        let ref!: WeakRef<object>;
        (() => {
            const notText = { big: new Uint8Array(1 << 20) };
            ref = new WeakRef(notText);
            void c.peer.message(notText as unknown as string);
        })();
        expect(c.sent).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'frame is not text', fatal: false }]);
        // a deref keeps the object until the end of the job: collect in a job of its own each time
        for (let i = 0; i < 5; i++) {
            await new Promise((r) => setTimeout(r, 0));
            gc();
        }
        expect(ref.deref() === undefined, 'the refused frame is still held').toBe(true);
        c.admit(null);
        await c.peer.closed();
    });

    /** a connection that sends half an HTTP request and then nothing (R6SB-1) */
    async function halfRequest(port: number) {
        const raw = connect(port, '127.0.0.1');
        cleanup.push(() => void raw.destroy());
        let ended = false;
        raw.on('close', () => {
            ended = true;
        });
        raw.on('error', () => {});
        await new Promise((r) => raw.once('connect', r));
        raw.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n');
        return { closed: () => ended };
    }
    const within = <T>(p: Promise<T>, ms: number) => Promise.race([p.then(() => 'resolved'), new Promise<string>((r) => setTimeout(() => r(`not within ${ms} ms`), ms))]);

    it('R6SB-1 / REQ-S31: with a port of its own, close() resolves although a peer sent half an HTTP request and stays; that connection is ended too', async () => {
        const servers = made.servers.length;
        const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { port: 0 });
        cleanup.push(() => server.close());
        const own = made.servers[servers]!;
        const ws = await open(server);
        const half = await halfRequest(server.port);
        // the server has the half request: a request after it on another connection is answered
        expect(await tryOpen(server.port)).toBe('open');
        expect(await within(server.close(), 5000)).toBe('resolved');
        expect(own.listening).toBe(false);
        await until(() => half.closed() && ws.readyState === ws.CLOSED, 'both connections to end');
    });

    it('R6SB-1 / REQ-S31: the server of its own answers a request that is not an upgrade with 426, as the one ws would make does', async () => {
        const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { port: 0 });
        cleanup.push(() => server.close());
        const res = await fetch(`http://127.0.0.1:${server.port}/`);
        expect(res.status).toBe(426);
        expect(await res.text()).toBe('Upgrade Required');
    });

    it('R6SB-1 / REQ-S31: with the caller\'s server, close() ends this transport\'s WebSocket connections and leaves the server and its other connections to the caller', async () => {
        const http = createServer();
        await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => new Promise<void>((resolve) => {
            http.closeAllConnections();
            http.close(() => resolve());
        }));
        const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { server: http });
        const ws = await open(server);
        const half = await halfRequest(server.port);
        expect(await within(server.close(), 5000)).toBe('resolved');
        await until(() => ws.readyState === ws.CLOSED, 'the WebSocket connection to end');
        expect(http.listening).toBe(true);
        expect(half.closed()).toBe(false);
    });

    it('R6SB-2 / REQ-S55: a host that is given must be a name or an address: an empty one, or one that is not a string, is refused when serveWebSocket is called, and nothing is made', () => {
        const hub = new Hub({ storage: new MemoryStorage() });
        const servers = made.servers.length;
        for (const host of ['', 0, null, ['127.0.0.1'], false]) {
            expect(() => serveWebSocket(hub, { host } as never), String(host)).toThrow(/^serveWebSocket: host must be a name or an address, not empty, got /);
            expect(() => serveWebSocket(hub, { host } as never)).toThrow(RangeError);
        }
        expect(made.servers.length).toBe(servers);
    });

    it('R6SB-3 / REQ-S31: two transports on one server of the caller: when the caller does not listen for its errors, a failed listen ends the process as without them; when it does, the error is the caller\'s', async () => {
        for (const listens of [false, true]) {
            const uncaught = capture('uncaughtException');
            const port = await takenPort();
            const http = createServer();
            const handled: string[] = [];
            if (listens) http.on('error', (e: NodeJS.ErrnoException) => void handled.push(e.code ?? e.message));
            const hub = new Hub({ storage: new MemoryStorage() });
            const one = await serveWebSocket(hub, { server: http, path: '/one' });
            const two = await serveWebSocket(hub, { server: http, path: '/two' });
            cleanup.push(() => one.close(), () => two.close());
            http.listen(port, '127.0.0.1');
            await until(() => handled.length > 0 || uncaught.length > 0, 'the error');
            await new Promise((r) => setImmediate(r));
            if (listens) {
                expect(handled).toEqual(['EADDRINUSE']);
                expect(uncaught).toEqual([]);
            } else expect(uncaught.map((e) => (e as NodeJS.ErrnoException).code)).toEqual(['EADDRINUSE']);
            // the next round puts its own listener in place
            process.removeAllListeners('uncaughtException');
        }
    });

    it('QA1 / REQ-S31: an error of the transport\'s own server after it listens is not swallowed, the first one no more than any later one', async () => {
        const servers = made.servers.length;
        const server = await serveWebSocket(new Hub({ storage: new MemoryStorage() }), { port: 0 });
        cleanup.push(() => server.close());
        const own = made.servers[servers]!;
        expect(own.listening).toBe(true);
        for (let i = 0; i < 2; i++) expect(() => own.emit('error', Object.assign(new Error(`accept failed ${i}`), { code: 'EPROTO' }))).toThrow(`accept failed ${i}`);
        // and it still serves
        expect(await tryOpen(server.port)).toBe('open');
    });

    it('QB5 / REQ-S31: a port of its own that cannot be listened on leaves nothing running: the idle check is stopped', async () => {
        const port = await takenPort();
        const set = vi.spyOn(globalThis, 'setInterval');
        const clear = vi.spyOn(globalThis, 'clearInterval');
        try {
            await expect(serveWebSocket(new Hub({ storage: new MemoryStorage() }), { port })).rejects.toThrow(/EADDRINUSE/);
            const timer = set.mock.results.at(-1)!.value as NodeJS.Timeout;
            expect(clear.mock.calls.map((c) => c[0])).toContain(timer);
        } finally {
            set.mockRestore();
            clear.mockRestore();
        }
    });

    it('MA6 / R5SA-5 / REQ-S31: a promise of another realm that rejects, returned by verify, refuses with 401 and is no rejection nobody handles', async () => {
        const { runInNewContext } = await import('node:vm');
        const unhandled = capture('unhandledRejection');
        const verify = (() => runInNewContext('Promise.reject(new Error("lookup failed in another realm"))')) as unknown as (req: IncomingMessage) => boolean;
        const server = await serve({ verify });
        expect(await tryOpen(server.port)).toBe('refused 401');
        await new Promise((r) => setImmediate(r));
        expect(unhandled.map(String)).toEqual([]);
    });

    it('N01 / R5SA-5 / REQ-S31: so does a function that is a thenable', async () => {
        const unhandled = capture('unhandledRejection');
        const verify = (() => {
            const p = Promise.reject(new Error('lookup failed'));
            return new Proxy(() => {}, { get: (_t, k) => (k === 'then' ? p.then.bind(p) : undefined) });
        }) as unknown as (req: IncomingMessage) => boolean;
        const server = await serve({ verify });
        expect(await tryOpen(server.port)).toBe('refused 401');
        await new Promise((r) => setImmediate(r));
        expect(unhandled.map(String)).toEqual([]);
    });
});
