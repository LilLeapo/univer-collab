/**
 * Family transport-close (R3P-own4, R4S-6, R6SB-1, R6SB-3, R6S-QA1, R6S-QB5, R7SB-2, R7SB-6): what is left of a connection,
 * a server and a transport once one of them is done.
 *
 * - REQ-S31 (behaviour: "after the hub called Sink.close, or the transport closed the connection for a binary message,
 *   what arrives is dropped"), REQ-S15, REQ-S41: messages written in bursts (each burst one write, the next written once
 *   the previous was dealt with, also after the server sent its close frame), texts the hub closes the connection on and
 *   binary messages among them: the hub is handed exactly the texts up to the first one it closed on, or before the first
 *   binary message, in order; nothing after, from the same read or a later one.
 * - REQ-S31 (`port`, `close()`; QA1, QB5, R6SB-1, R7SB-6): a transport with a server of its own, connections in every state
 *   (connected and silent, half a request, a keep-alive request answered 426, a WebSocket connection, half an upgrade):
 *   once listening, the server has no `'error'` listener and an error emitted on it is thrown, `port` is its port;
 *   `close()` resolves within a bound, the server listens no more, every connection is ended, `port` is 0 and no
 *   connection counted. A port that is taken: the promise is rejected with EADDRINUSE and no interval the call started
 *   is left running.
 * - REQ-S31 (`server`, `port`, `close()`; R6SB-1, R7SB-6): a caller's server that listens before the transport or later,
 *   stops and listens again: `port` is each time the port it listens on, or 0; `close()` ends the transport's WebSocket
 *   connections and leaves the server listening and its other connections open.
 * - REQ-S31 (`server`; R6SB-3, R7SB-2): the caller's server's errors with one to three transports on it (`error-routing.ts`).
 *
 * Generated: the messages, the bursts, how the hub settles; the connections and their states, a taken port; whether and
 * when the caller's server listens; the transports and the caller's `'error'` listeners.
 */
import { describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { connect, type Socket } from 'node:net';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { errorRouting } from './error-routing';
import { frame, rawUpgrade, stubHub, until, type Raw, type Settle } from './ws-wire';

/** every HTTP server made in this file, the transport's own among them */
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

const { createServer } = await import('node:http');
const { serveWebSocket } = await import('../../src/index');

const SEED = propsSeed(20270118);

type Msg = { kind: 'text' | 'closing'; how: Settle } | { kind: 'binary' };

describe('transport-close: nothing is handed, left running or kept after the end', () => {
    it('REQ-S31 / REQ-S15 / REQ-S41: after the hub closed a connection, or the transport closed it for a binary message, nothing more is handed, from the same read or a later one', async () => {
        const IDS = 'REQ-S31 / REQ-S15 / REQ-S41';
        const tally = new Map<string, number>();
        const count = (k: string) => void tally.set(k, (tally.get(k) ?? 0) + 1);
        const settles = fc.oneof({ weight: 3, arbitrary: fc.constantFrom<Settle>('micro', 'immediate', 'timer') }, { weight: 1, arbitrary: fc.constantFrom<Settle>('resolved', 'reject') });
        const msg: fc.Arbitrary<Msg> = fc.oneof({ weight: 4, arbitrary: fc.record({ kind: fc.constant<'text'>('text'), how: settles }) }, { weight: 1, arbitrary: fc.record({ kind: fc.constant<'closing'>('closing'), how: settles }) }, { weight: 1, arbitrary: fc.constant<Msg>({ kind: 'binary' }) });
        await checkAsync(
            SEED,
            120,
            fc.asyncProperty(fc.array(fc.tuple(msg, fc.boolean()), { minLength: 1, maxLength: 8 }), async (items) => {
                const msgs = items.map(([m]) => m);
                const texts = msgs.map((m, i) => (m.kind === 'closing' ? `close ${i}` : `text ${i}`));
                const settleOf = new Map(msgs.flatMap((m, i) => (m.kind === 'binary' ? [] : [[texts[i]!, m.how] as const])));
                const { hub, ledger } = stubHub(100, (text) => ({ how: settleOf.get(text) ?? 'resolved', close: text.startsWith('close') }));
                const t = await serveWebSocket(hub, { port: 0, idleTimeoutMs: 10_000 });
                const raw = await rawUpgrade(t.port);
                try {
                    // bursts: a message starts a new one when its flag says so (the first always does)
                    const bursts: number[][] = [];
                    items.forEach(([, fresh], i) => (i === 0 || fresh ? bursts.push([i]) : bursts.at(-1)!.push(i)));
                    const end = msgs.findIndex((m) => m.kind !== 'text');
                    const expected = msgs.flatMap((m, i) => (m.kind !== 'binary' && (end < 0 || i <= end) ? [texts[i]!] : []));
                    const code = end < 0 ? 0 : msgs[end]!.kind === 'binary' ? 1003 : 1005;
                    for (const burst of bursts) {
                        raw.write(Buffer.concat(burst.map((i) => (msgs[i]!.kind === 'binary' ? frame(2, Buffer.from([1, 2, 3])) : frame(1, Buffer.from(texts[i]!))))));
                        const upTo = expected.filter((x) => Number(x.split(' ')[1]) <= burst.at(-1)!).length;
                        await until(() => ledger.handed.length >= upTo && ledger.inFlight === 0 && (end < 0 || end > burst.at(-1)! || raw.closeCode() !== 0), 1000);
                        await new Promise((r) => setTimeout(r, 3));
                    }
                    await new Promise((r) => setTimeout(r, 10));
                    if (end >= 0 && bursts.some((b) => b[0]! > end)) count('a read after the end');
                    if (end >= 0 && bursts.some((b) => b[0]! <= end && b.at(-1)! > end)) count('the same read after the end');
                    count(`ends ${code}`);
                    const where = (): string => `messages ${show(msgs.map((m, i) => (m.kind === 'binary' ? 'binary' : `${texts[i]} ${m.how}`)))} in bursts ${show(bursts)}: handed ${show(ledger.handed)}, closed with ${raw.closeCode()}`;
                    holds(show(ledger.handed) === show(expected), IDS, () => `${where()}; the spec: handed ${show(expected)}, nothing after the hub's close or a binary message`);
                    holds(raw.closeCode() === code, IDS, () => `${where()}; the spec: closed with ${code || 'nothing'} (1005: a close frame without a code, the hub's Sink.close)`);
                } finally {
                    raw.end();
                    await t.close();
                }
            }),
        );
        coverage((tally.get('a read after the end') ?? 0) > 10 && (tally.get('the same read after the end') ?? 0) > 5 && (tally.get('ends 1003') ?? 0) > 5 && (tally.get('ends 1005') ?? 0) > 5, 'generator', () => show([...tally]));
    });

    it('REQ-S31: a server of its own: no error listener once listening, port read when asked, close() ends the server and every connection in a bounded time; a taken port leaves nothing running', async () => {
        const IDS = 'REQ-S31';
        type Conn = 'silent' | 'half-request' | 'keep-alive' | 'websocket' | 'half-upgrade';
        await checkAsync(
            SEED + 1,
            40,
            fc.asyncProperty(fc.array(fc.constantFrom<Conn>('silent', 'half-request', 'keep-alive', 'websocket', 'half-upgrade'), { maxLength: 4 }), fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }), async (conns, taken) => {
                const { hub } = stubHub(100, () => ({ how: 'resolved' }));
                if (taken) {
                    const other = createServer();
                    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
                    const port = (other.address() as { port: number }).port;
                    const set = vi.spyOn(globalThis, 'setInterval');
                    const clear = vi.spyOn(globalThis, 'clearInterval');
                    let outcome = 'resolved';
                    try {
                        const h = await serveWebSocket(hub, { port, idleTimeoutMs: 5 }).catch((e: NodeJS.ErrnoException) => {
                            outcome = `rejected ${e.code}`;
                            return undefined;
                        });
                        await h?.close();
                        const started = set.mock.results.map((r) => r.value as unknown);
                        const stopped = new Set(clear.mock.calls.map((c) => c[0] as unknown));
                        const left = started.filter((x) => !stopped.has(x)).length;
                        holds(outcome === 'rejected EADDRINUSE', IDS, () => `a port that is taken: ${outcome}; the spec: the promise is rejected with EADDRINUSE`);
                        holds(left === 0, IDS, () => `a port that is taken: ${started.length} interval(s) started, ${left} left running; the spec: nothing is left running (QB5)`);
                    } finally {
                        set.mockRestore();
                        clear.mockRestore();
                        await new Promise<void>((r) => other.close(() => r()));
                    }
                    return;
                }
                const before = made.servers.length;
                const t = await serveWebSocket(hub, { port: 0, idleTimeoutMs: 10_000 });
                const own = made.servers[before]!;
                const sockets: Socket[] = [];
                const raws: Raw[] = [];
                const ends: boolean[] = [];
                try {
                    const where = (): string => `a server of its own with connections ${show(conns)}`;
                    holds(own !== undefined && own.listening, IDS, () => `${where()}: the server it made does not listen; the spec: resolved once listening`);
                    holds(own.listenerCount('error') === 0, IDS, () => `${where()}: ${own.listenerCount('error')} 'error' listener(s) on it once listening; the spec: none (QA1)`);
                    const e = new Error('accept failed');
                    let thrown: unknown = 'nothing';
                    try {
                        own.emit('error', e);
                    } catch (x) {
                        thrown = x;
                    }
                    holds(thrown === e, IDS, () => `${where()}: an error emitted on it ${thrown === 'nothing' ? 'was swallowed' : `threw ${String(thrown)}`}; the spec: nobody listens, it is thrown (QA1)`);
                    holds(t.port === (own.address() as { port: number }).port, IDS, () => `${where()}: port ${t.port}; the spec: the port it listens on`);
                    for (const kind of conns) {
                        const i = ends.length;
                        ends.push(false);
                        if (kind === 'websocket') {
                            const r = await rawUpgrade(t.port);
                            raws.push(r);
                            continue;
                        }
                        const s = connect(t.port, '127.0.0.1');
                        sockets.push(s);
                        s.on('error', () => {});
                        s.on('close', () => (ends[i] = true));
                        let got = '';
                        s.on('data', (d: Buffer) => void (got += d.toString('latin1')));
                        await new Promise((r) => s.once('connect', r));
                        if (kind === 'half-request') s.write('GET / HTTP/1.1\r\nHost: x\r\n');
                        if (kind === 'half-upgrade') s.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n');
                        if (kind === 'keep-alive') {
                            s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
                            await until(() => got.includes('\r\n\r\n'), 1000);
                        }
                    }
                    await new Promise((r) => setTimeout(r, 5));
                    const outcome = await Promise.race([t.close().then(() => 'resolved', (x: unknown) => `rejected ${String(x)}`), new Promise<string>((r) => setTimeout(() => r('not settled within 3 s'), 3000))]);
                    const allEnded = await until(() => conns.every((c, j) => c === 'websocket' || ends[j]) && raws.every((r) => r.ended()), 1000);
                    holds(outcome === 'resolved', IDS, () => `${where()}: close() ${outcome}; the spec: resolves within a bounded time (R6SB-1)`);
                    holds(!own.listening, IDS, () => `${where()}: the server still listens after close(); the spec: a server of its own is closed`);
                    holds(allEnded, IDS, () => `${where()}: connections still open after close(): ${show(conns.map((c, j) => `${c} ${c === 'websocket' ? raws[conns.slice(0, j).filter((x) => x === 'websocket').length]!.ended() : ends[j]}`))}; the spec: every connection is ended`);
                    holds(t.port === 0 && t.connections === 0, IDS, () => `${where()}: after close() port ${t.port}, connections ${t.connections}; the spec: 0 (it listens no more), none`);
                } finally {
                    for (const s of sockets) s.destroy();
                    for (const r of raws) r.end();
                    await t.close().catch(() => {});
                    if (own?.listening) await new Promise<void>((r) => own.close(() => r()));
                }
            }),
        );
    });

    it('REQ-S31: on a caller\'s server, port follows the server as it listens and stops; close() ends the WebSocket connections and leaves the server and its other connections alone', async () => {
        const IDS = 'REQ-S31';
        type Step = 'listen' | 'stop';
        await checkAsync(
            SEED + 2,
            40,
            fc.asyncProperty(fc.boolean(), fc.array(fc.constantFrom<Step>('listen', 'stop'), { maxLength: 4 }), fc.integer({ min: 0, max: 2 }), async (listeningFirst, steps, wsClients) => {
                const server = createServer((_q, r) => r.end('A'));
                const listen = () => new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
                const stop = () => new Promise<void>((r) => server.close(() => r()));
                const seen: string[] = [];
                const portNow = () => {
                    const a = server.address();
                    return typeof a === 'object' && a ? a.port : 0;
                };
                if (listeningFirst) await listen();
                const { hub } = stubHub(100, () => ({ how: 'resolved' }));
                const t = await serveWebSocket(hub, { server, path: '/ws', idleTimeoutMs: 10_000 });
                const sockets: Socket[] = [];
                const raws: Raw[] = [];
                try {
                    const look = (when: string) => {
                        seen.push(`${when}: port ${t.port}, listening on ${portNow()}`);
                        holds(t.port === portNow(), IDS, () => `a caller's server ${listeningFirst ? 'listening' : 'not listening'} when the transport came, steps ${show(steps)}: ${show(seen)}; the spec: port is each time the port the server listens on, 0 when it does not`);
                    };
                    look('at first');
                    for (const s of steps) {
                        if (s === 'listen' && !server.listening) await listen();
                        if (s === 'stop' && server.listening) await stop();
                        look(`after ${s}`);
                    }
                    if (!server.listening) await listen();
                    look('listening for the end');
                    // a keep-alive connection of the caller's, and WebSocket connections of the transport
                    const keep = connect(portNow(), '127.0.0.1');
                    sockets.push(keep);
                    keep.on('error', () => {});
                    let keepClosed = false;
                    keep.on('close', () => (keepClosed = true));
                    let got = '';
                    keep.on('data', (d: Buffer) => void (got += d.toString('latin1')));
                    await new Promise((r) => keep.once('connect', r));
                    keep.write('GET /a HTTP/1.1\r\nHost: x\r\n\r\n');
                    await until(() => got.includes('\r\n\r\nA'), 1000);
                    for (let k = 0; k < wsClients; k++) raws.push(await rawUpgrade(portNow(), '/ws'));
                    await until(() => t.connections === wsClients, 1000);
                    const port = portNow();
                    await t.close();
                    await until(() => raws.every((r) => r.ended()), 1000);
                    await new Promise((r) => setTimeout(r, 20));
                    const where = (): string => `a caller's server ${listeningFirst ? 'listening' : 'not listening'} when the transport came, steps ${show(steps)}, ${wsClients} WebSocket connection(s): after close() the server ${server.listening ? 'listens' : 'listens no more'}, its keep-alive connection ${keepClosed ? 'ended' : 'open'}, WebSocket connections ended ${show(raws.map((r) => r.ended()))}, port ${t.port}`;
                    holds(server.listening && !keepClosed, IDS, () => `${where()}; the spec: the caller's server and its other connections are left alone`);
                    holds(raws.every((r) => r.ended()) && t.connections === 0, IDS, () => `${where()}; the spec: the transport's WebSocket connections are ended`);
                    holds(t.port === port, IDS, () => `${where()}; the spec: port is still the port the server listens on (${port})`);
                } finally {
                    for (const s of sockets) s.destroy();
                    for (const r of raws) r.end();
                    await t.close().catch(() => {});
                    server.closeAllConnections();
                    if (server.listening) await stop();
                }
            }),
        );
    });

    it('REQ-S31: the errors of a caller\'s server go to its own listeners alone, as without transports, with one to three transports on it', async () => {
        await errorRouting(SEED + 3, 120, 'REQ-S31', 1);
    });
});

