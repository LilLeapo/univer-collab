/**
 * pw3, the protocol's wrap-up tidy after rounds 30 and 31 (docs/reviews/2026-12-16-pw3-triage-protocol.md): 05 REQ-P75,
 * the transport contract, on the project's own pair. A connection delivers the frames the other end sent, each exactly
 * once, in the order sent, until it closes; a transport that cannot keep this closes the connection rather than skipping
 * a frame. The pair is serveWebSocket (06 REQ-S210) and webSocketConnect (07 REQ-C111, REQ-C30) with the `ws` package's
 * client, WebSocket over TCP on the loopback (L6). Where the other end has to break the WebSocket rules, it is written by
 * hand on a raw socket.
 *
 * No outcome is read off the wall clock: each test waits for the event it needs (`GUARD_MS` only bounds a hang).
 */
import type { Socket } from 'node:net';
import type { Hub as HubType, Peer, Sink, WsHandle } from '../src/index';
import type { Wire, WireHandlers } from '../../client/src/session';
import { createHash } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { type SocketConstructor, webSocketConnect } from '../../client/src/ws';
import { serveWebSocket } from '../src/index';

const GUARD_MS = 30_000;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** a promise and the function that settles it */
function signal<T = void>(): { promise: Promise<T>; done: (v: T) => void } {
    let done!: (v: T) => void;
    const promise = new Promise<T>((r) => {
        done = r;
    });
    return { promise, done };
}

/** `p`, or a failure naming `what` when it has not settled within GUARD_MS (a hang, never an outcome) */
async function within<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no ${what} within ${GUARD_MS} ms`)), GUARD_MS);
    });
    try {
        return await Promise.race([p, guard]);
    } finally {
        clearTimeout(timer);
    }
}

/** the label of a frame: what comes before its first `|` (the rest is padding) */
const label = (raw: string): string => {
    const i = raw.indexOf('|');
    return i < 0 ? raw : raw.slice(0, i);
};
const isPrefix = (got: readonly string[], of: readonly string[]): boolean => got.length <= of.length && got.every((x, i) => x === of[i]);

/** a hub that records what the transport hands it, and does what the test says with each frame */
function recordingHub(onFrame: (raw: string, sink: Sink) => unknown) {
    const got: string[] = [];
    const closed = signal();
    let closes = 0;
    const hub = {
        accept: (sink: Sink): Peer => ({
            message: async (raw) => {
                got.push(String(raw));
                await onFrame(String(raw), sink);
            },
            closed: async () => {
                closes++;
                closed.done();
            },
        }),
    } as unknown as HubType;
    return { hub, got, closed: closed.promise, closes: () => closes };
}

async function serve(hub: HubType, opts: Parameters<typeof serveWebSocket>[1] = {}): Promise<WsHandle> {
    const server = await serveWebSocket(hub, { port: 0, ...opts });
    cleanup.push(() => server.close());
    return server;
}

/** a session's end of a connection made by webSocketConnect, recording what it is told */
function client(url: string, onMessage: (raw: string, wire: Wire) => void = () => {}) {
    const got: string[] = [];
    const events: string[] = [];
    const opened = signal();
    const closed = signal();
    let wire!: Wire;
    const handlers: WireHandlers = {
        open: () => {
            events.push('open');
            opened.done();
        },
        message: (raw) => {
            got.push(String(raw));
            onMessage(String(raw), wire);
        },
        close: () => {
            events.push('close');
            closed.done();
        },
    };
    wire = webSocketConnect(url, WebSocket as unknown as SocketConstructor)(handlers);
    cleanup.push(() => wire.close());
    return { wire, got, events, opened: opened.promise, closed: closed.promise };
}

/** a frame of `n` characters, of which the label is the start */
const padded = (name: string, n: number): string => `${name}|`.padEnd(n, 'x');
/** sizes from a few bytes to several reads of 64 KiB, so that some frames span reads and dozens come in one */
const size = (i: number): number => (i % 50 === 7 ? 150_000 : 20 + ((i * 37) % 180));

describe('pw3, 05 REQ-P75 / 06 REQ-S210 / 07 REQ-C111: serveWebSocket and webSocketConnect keep the transport contract', () => {
    it('every frame arrives exactly once and in the order sent, both ways at once (400 each way, a few of 150 000 characters); the hub takes its time with each', async () => {
        const N = 400;
        const up = Array.from({ length: N }, (_, i) => padded(`c:${i}`, size(i)));
        const down = Array.from({ length: N }, (_, i) => padded(`s:${i}`, size(i + 3)));
        const h = recordingHub(async (raw, sink) => {
            // the hub deals with a frame in a later turn: the transport pauses, and what it read meanwhile waits (REQ-S41)
            await new Promise((r) => setImmediate(r));
            if (raw === up[0]) for (const f of down) sink.send(f);
            if (raw === 'end') sink.send('end');
        });
        const server = await serve(h.hub);
        const end = signal();
        const c = client(`ws://127.0.0.1:${server.port}`, (raw, wire) => {
            if (raw === down[N - 1]) wire.send('end');
            if (raw === 'end') end.done();
        });
        await within(c.opened, 'open');
        for (const f of up) c.wire.send(f);
        await within(end.promise, 'end of the exchange');
        // what each side was handed is exactly what the other sent, in order, once (the labels, and every character)
        expect(h.got.map(label)).toEqual([...up.map(label), 'end']);
        expect(h.got).toEqual([...up, 'end']);
        expect(c.got.map(label)).toEqual([...down.map(label), 'end']);
        expect(c.got).toEqual([...down, 'end']);
        expect(c.events).toEqual(['open']);
        c.wire.close();
        await within(h.closed, 'the hub to be told of the close');
        expect(h.closes()).toBe(1);
        expect(h.got).toHaveLength(N + 1); // nothing after the close either
    });

    it('more than maxBufferedBytes waiting to be sent: the connection is ended, the peer gets a prefix and then the close, never a frame after a missing one', async () => {
        const sent = ['s:0', 's:1', ...Array.from({ length: 8 }, (_, i) => `s:${i + 2}`), 's:later'];
        const h = recordingHub((raw, sink) => {
            if (raw === 'go') {
                // one burst: the second frame (16 MiB) cannot all be written at once, so the third finds bytes waiting
                sink.send('s:0');
                sink.send(padded('s:1', 16 * 1024 * 1024));
                for (let i = 2; i < 10; i++) sink.send(`s:${i}`);
            }
            // a transport that skipped the frames it could not send and stayed open would deliver this one next
            if (raw === 'more') sink.send('s:later');
        });
        const server = await serve(h.hub, { maxBufferedBytes: 0 });
        const done = signal();
        const c = client(`ws://127.0.0.1:${server.port}`, (raw, wire) => {
            if (label(raw) === 's:1') wire.send('more');
            if (raw === 's:later') done.done();
        });
        await within(c.opened, 'open');
        c.wire.send('go');
        await within(Promise.race([c.closed, done.promise]), 'the close (or a frame after the burst)');
        const got = c.got.map(label);
        expect(isPrefix(got, sent), `received ${JSON.stringify(got)}`).toBe(true);
        expect(got.length).toBeLessThan(2); // the 16 MiB frame never arrived whole: the connection was ended under it
        expect(c.events).toEqual(['open', 'close']);
        await within(h.closed, 'the hub to be told of the close');
        expect(() => c.wire.send('late')).toThrow(); // 07 §1.1: a frame that cannot be handed over throws
    });

    it('a frame the transport cannot read ends the connection: the hub has a prefix of what came before it, nothing after it', async () => {
        const h = recordingHub(() => new Promise((r) => setImmediate(r)));
        const server = await serve(h.hub);
        const raw = connect(server.port, '127.0.0.1');
        cleanup.push(() => void raw.destroy());
        raw.on('error', () => {});
        const upgraded = signal();
        let answer = '';
        raw.on('data', (d) => {
            answer += d.toString('latin1');
            if (answer.includes('\r\n\r\n')) upgraded.done();
        });
        raw.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
        await within(upgraded.promise, 'the upgrade');
        expect(answer).toMatch(/^HTTP\/1\.1 101/);
        // a client's frame is masked (a zero mask here); opcode 3 is reserved: ws refuses it (1002) and emits 'error'
        const masked = (text: string) => Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);
        raw.write(Buffer.concat([masked('c:0'), masked('c:1'), Buffer.from([0x83, 0x80, 0, 0, 0, 0]), masked('c:3'), masked('c:4')]));
        await within(h.closed, 'the hub to be told of the close');
        expect(isPrefix(h.got, ['c:0', 'c:1']), `handed ${JSON.stringify(h.got)}`).toBe(true);
        expect(h.got).not.toContain('c:3');
        expect(h.closes()).toBe(1);
    });

    it("07 REQ-C111 on the session's side: a frame from the server that webSocketConnect cannot read ends the connection; what came after it is never handed over, and Wire.send throws from then on", async () => {
        // a server by hand: the handshake of RFC 6455, then a good frame, a frame with a reserved opcode, a good frame
        const accept = (key: string) => createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        const text = (t: string) => Buffer.concat([Buffer.from([0x81, t.length]), Buffer.from(t)]);
        const sockets: Socket[] = [];
        const srv = createServer((s) => {
            sockets.push(s);
            s.on('error', () => {});
            let req = '';
            s.on('data', (d) => {
                if (req.includes('\r\n\r\n')) return; // the client's frames after the handshake are not read
                req += d.toString('latin1');
                if (!req.includes('\r\n\r\n')) return;
                const key = /sec-websocket-key: *([^\r\n]+)/i.exec(req)![1]!.trim();
                s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(key)}\r\n\r\n`);
                s.write(Buffer.concat([text('s:0'), Buffer.from([0x83, 0x00]), text('s:2')]));
            });
        });
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
        cleanup.push(() => new Promise<void>((r) => {
            for (const s of sockets) s.destroy();
            srv.close(() => r());
        }));
        const port = (srv.address() as { port: number }).port;
        const c = client(`ws://127.0.0.1:${port}`);
        await within(c.closed, 'the close');
        expect(c.got).toEqual(['s:0']);
        expect(c.events).toEqual(['open', 'close']); // the close once (REQ-C30 point 4)
        expect(() => c.wire.send('late')).toThrow(); // not handed over: the session gives the connection up (07 §5.3)
    });
});
