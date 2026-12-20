/**
 * Family emit-validation (R13SB-2, R14SB-2, R14S-QB2): whatever reaches the transport by an event (a request, an answer,
 * a socket emitted by hand; a hub that will not take a connection), nothing is thrown out of the event, and the
 * transport does what the spec says with it.
 *
 * - REQ-S112 (point 6), REQ-S136 (point 1): `'checkExpectation'`, `'checkContinue'`, `'upgrade'`, `'request'` and
 *   `'connection'` emitted on the caller's server by hand, with requests, answers and sockets that cannot be looked at
 *   (getters that throw, Proxies whose traps throw, values that are no objects), sockets whose `end` or `destroy` throws,
 *   and plain look-alikes: nothing is thrown out of the server's `emit`, nor out of the `'finish'` and `'error'` events
 *   of a socket answered 400; an answer that is not Node's own is never written to (no 417, no 100 Continue).
 * - REQ-S112 (point 2): a hub whose `accept` throws (an Error, a string, a number, an object): the WebSocket connection is
 *   ended at once, `onError` is told once, `a WebSocket connection could not be handed to the hub, and is ended: <message>
 *   (REQ-S112)` with what was thrown, nothing is thrown out of `ws`'s `'connection'` event, and `connections` does not
 *   count it once it is closed.
 *
 * Generated: the event, the shape of each argument, the path of the request, a transport with a path or none; what
 * `accept` throws, and how many connections come.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { serveWebSocket, type Hub } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';

const SEED = propsSeed(20270116);

type Shape = 'look-alike' | 'end-throws' | 'destroy-throws' | 'getter-throws' | 'trap-proxy' | 'null' | 'number' | 'string';

/** A socket, request or answer of `shape`; `writes` records what was written to it or asked of it. */
function thing(shape: Shape, url: string, writes: string[]): unknown {
    if (shape === 'null') return null;
    if (shape === 'number') return 7;
    if (shape === 'string') return 'a socket';
    if (shape === 'trap-proxy') {
        const no = (): never => {
            throw new Error('a trap of the proxy');
        };
        return new Proxy({}, { get: no, getPrototypeOf: no, has: no, getOwnPropertyDescriptor: no, ownKeys: no, set: no });
    }
    if (shape === 'getter-throws') {
        const o: Record<string, unknown> = {};
        for (const k of ['url', 'headers', 'socket', 'destroyed', 'writableEnded', 'writableLength', 'bytesWritten', 'on', 'once', 'end', 'destroy', 'headersSent', 'statusCode']) {
            Object.defineProperty(o, k, {
                get() {
                    throw new Error(`the getter of ${k}`);
                },
            });
        }
        return o;
    }
    const e = new EventEmitter() as EventEmitter & Record<string, unknown>;
    e.url = url;
    e.headers = { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' };
    e.destroyed = false;
    e.writableEnded = false;
    e.writableLength = 0;
    e.bytesWritten = 0;
    e.headersSent = false;
    e.write = (x: unknown) => (writes.push(`write ${String(x).slice(0, 20)}`), true);
    e.writeHead = (code: number) => void writes.push(`writeHead ${code}`);
    e.writeContinue = () => void writes.push('writeContinue');
    e.end = (x?: unknown) => {
        writes.push(`end ${String(x ?? '').slice(0, 20)}`);
        if (shape === 'end-throws') throw new Error('end throws');
    };
    e.destroy = () => {
        writes.push('destroy');
        if (shape === 'destroy-throws') throw new Error('destroy throws');
    };
    e.setTimeout = () => e;
    e.resume = () => e;
    return e;
}

describe('emit-validation: nothing is thrown out of an event, whatever it carries', () => {
    it('REQ-S112 / REQ-S136: events emitted by hand on the caller\'s server, with what cannot be looked at, throw nothing out of emit or of the socket\'s events, and no answer of another\'s is written', async () => {
        const IDS = 'REQ-S112 / REQ-S136';
        const shapes = fc.oneof({ weight: 4, arbitrary: fc.constant<Shape>('look-alike') }, { weight: 3, arbitrary: fc.constantFrom<Shape>('end-throws', 'destroy-throws') }, { weight: 3, arbitrary: fc.constantFrom<Shape>('getter-throws', 'trap-proxy', 'null', 'number', 'string') });
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(
                fc.constantFrom('checkExpectation', 'checkContinue', 'upgrade', 'upgrade', 'upgrade', 'request', 'connection'),
                shapes,
                shapes,
                fc.constantFrom('/ws', '/other', ''),
                fc.constantFrom<string | undefined>('/ws', undefined),
                async (event, first, second, url, path) => {
                    const server = createServer();
                    const told: string[] = [];
                    const t = await serveWebSocket({ maxFrameChars: 1000, accept: () => ({ message: async () => {}, closed: () => {} }) } as unknown as Hub, { server, idleTimeoutMs: 50, ...(path === undefined ? {} : { path }), onError: (_u, m) => void told.push(m) });
                    const writesA: string[] = [];
                    const writesB: string[] = [];
                    const a = thing(first, url, writesA);
                    const b = thing(second, url, writesB);
                    const thing2 = b;
                    const thrown: string[] = [];
                    const tryIt = (what: string, f: () => unknown): void => {
                        try {
                            f();
                        } catch (e) {
                            thrown.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
                        }
                    };
                    tryIt(`emit ${event}`, () => server.emit(event, a, b, Buffer.alloc(0)));
                    // what Node's own listeners throw (its 'connection' listener reads the socket) is not the transport's: the
                    // same event on a server without a transport
                    const without: string[] = [];
                    try {
                        createServer().emit(event, thing(first, url, []), thing(second, url, []), Buffer.alloc(0));
                    } catch (e) {
                        without.push(`emit ${event}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                    // the turn the dispatcher decides in (REQ-S118)
                    await new Promise((r) => setImmediate(r));
                    // the socket's events after an answer (R14SB-2): what destroy throws stays inside
                    // (only the dispatcher's own 400: a socket handed to ws is ws's to answer and destroy, REQ-S112 point 6)
                    if ((second === 'look-alike' || second === 'end-throws' || second === 'destroy-throws') && writesB.some((w) => w.startsWith('end HTTP/1.1 400'))) {
                        const b = thing2 as EventEmitter;
                        tryIt('the socket\'s finish', () => b.emit('finish'));
                        // (an 'error' nobody listens for is thrown by the emitter itself: only one somebody listens for)
                        if (b.listenerCount('error') > 0) tryIt('the socket\'s error', () => b.emit('error', new Error('reset')));
                    }
                    await new Promise((r) => setTimeout(r, 5));
                    await t.close();
                    const where = (): string => `${event} emitted with a ${first} and a ${second}, url ${show(url)}, a transport ${path === undefined ? 'without a path' : `for ${path}`}: thrown ${show(thrown)}; written to the second ${show(writesB)}; told ${show(told, 400)}`;
                    tally.set(writesB.some((w) => w.startsWith('end HTTP/1.1 400')) ? 'answered 400' : 'not answered', (tally.get(writesB.some((w) => w.startsWith('end HTTP/1.1 400')) ? 'answered 400' : 'not answered') ?? 0) + 1);
                    holds(show(thrown) === show(without), IDS, () => `${where()}; without a transport ${show(without)}; the spec: nothing thrown but that`);
                    // an answer emitted by hand is not Node's: the dispatcher answers it neither 417 nor 100 Continue (REQ-S136 point 1)
                    if (event === 'checkExpectation' || event === 'checkContinue') holds(!writesB.some((w) => w.startsWith('writeHead') || w === 'writeContinue' || w.startsWith('end')), IDS, () => `${where()}; the spec: nothing written to an answer that is not Node's`);
                },
            ),
        );
        coverage((tally.get('answered 400') ?? 0) > 10, 'generator', () => show([...tally]));
    });

    it('REQ-S112: a hub whose accept throws: the connection is ended, onError told once with what was thrown, nothing thrown out of the event', async () => {
        const IDS = 'REQ-S112';
        await checkAsync(
            SEED + 1,
            40,
            fc.asyncProperty(fc.constantFrom<'error' | 'string' | 'number' | 'object'>('error', 'string', 'number', 'object'), fc.integer({ min: 1, max: 3 }), async (kind, n) => {
                const values = { error: new Error('accept throws'), string: 'accept says no', number: 42, object: { why: 'no' } };
                const thrownByAccept = values[kind];
                const told: [unknown, string, unknown][] = [];
                const t = await serveWebSocket(
                    {
                        maxFrameChars: 1000,
                        accept: () => {
                            throw thrownByAccept;
                        },
                    } as unknown as Hub,
                    { port: 0, onError: (u, m, e) => void told.push([u, m, e]) },
                );
                const ends: string[] = [];
                try {
                    for (let i = 0; i < n; i++) {
                        const c = new WebSocket(`ws://127.0.0.1:${t.port}/`);
                        c.on('error', () => {});
                        const end = await new Promise<string>((resolve) => {
                            const timer = setTimeout(() => resolve('still open'), 1500);
                            c.on('close', (code) => (clearTimeout(timer), resolve(`closed ${code}`)));
                            c.on('unexpected-response', () => (clearTimeout(timer), resolve('refused')));
                        });
                        ends.push(end);
                        c.terminate();
                    }
                    await new Promise((r) => setTimeout(r, 20));
                    const shown = thrownByAccept instanceof Error ? thrownByAccept.message : String(thrownByAccept);
                    const message = `a WebSocket connection could not be handed to the hub, and is ended: ${shown} (REQ-S112)`;
                    const where = (): string => `accept throwing ${kind}, ${n} connection(s): ${show(ends)}; told ${show(told.map(([u, m, e]) => [u, m, e === thrownByAccept ? 'what accept threw' : String(e)]))}; connections ${t.connections}`;
                    holds(ends.every((e) => e.startsWith('closed')), IDS, () => `${where()}; the spec: each connection ended`);
                    holds(told.length === n && told.every(([u, m, e]) => u === undefined && m === message && e === thrownByAccept), IDS, () => `${where()}; the spec: onError told once each, "${message}", with what accept threw`);
                    holds(t.connections === 0, IDS, () => `${where()}; the spec: none counted once closed`);
                } finally {
                    await t.close();
                }
            }),
        );
    });
});
