/**
 * The errors of a caller's server, with transports on it (transport-error, transport-close): one property, generated
 * over the number of transports, the caller's `'error'` listeners (none to three; `on`, `once`, `prependListener`,
 * `prependOnceListener`; added before the transports, between them or after them), transports closed before the error,
 * and how the error comes (emitted by hand, once or twice; or a real `listen` on a port that is taken).
 *
 * The invariant (06 §7 `server`, REQ-S31; R5SB-5, R6SB-3, R7SB-2): the transports listen to no `'error'` of the caller's
 * server. Its `'error'` listeners are the caller's alone, and an error goes to them exactly as it would without the
 * transports: the same listeners called, in the same order, the same number of times, and thrown out of `emit` exactly
 * when it would be (nobody listening). The reference is the same listeners on a server without transports.
 */
import fc from 'fast-check';
import { createServer, type Server } from 'node:http';
import { serveWebSocket, type Hub, type WsHandle } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { until } from './ws-wire';

type How = 'on' | 'once' | 'prependListener' | 'prependOnceListener';
type When = 'before' | 'between' | 'after';
interface Case {
    transports: number;
    listeners: { how: How; when: When }[];
    closedBefore: boolean[];
    source: 'emit-once' | 'emit-twice' | 'listen';
}

const hub = { maxFrameChars: 1000, accept: () => ({ message: async () => {}, closed: async () => {} }) } as unknown as Hub;

/** a port somebody listens on, and how to let it go */
async function takenPort(): Promise<{ port: number; free: () => Promise<void> }> {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return { port: (s.address() as { port: number }).port, free: () => new Promise<void>((r) => s.close(() => r())) };
}

/** Runs the property from `seed` for `base` runs; `listenWeight` is how often the error is a real failed `listen`. */
export async function errorRouting(seed: number, base: number, ids: string, listenWeight: number): Promise<void> {
    const tally = new Map<string, number>();
    const count = (k: string) => void tally.set(k, (tally.get(k) ?? 0) + 1);
    const cases: fc.Arbitrary<Case> = fc
        .record({
            transports: fc.integer({ min: 1, max: 3 }),
            listeners: fc.array(fc.record({ how: fc.constantFrom<How>('on', 'once', 'prependListener', 'prependOnceListener'), when: fc.constantFrom<When>('before', 'between', 'after') }), { maxLength: 3 }),
            closedBefore: fc.array(fc.oneof({ weight: 3, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }), { minLength: 3, maxLength: 3 }),
            source: fc.oneof({ weight: 3, arbitrary: fc.constantFrom<'emit-once' | 'emit-twice'>('emit-once', 'emit-twice') }, { weight: listenWeight, arbitrary: fc.constant<'listen'>('listen') }),
        })
        // a real error nobody listens for ends the process, with transports or without: that one only by hand
        .map((c) => (c.source === 'listen' && c.listeners.length === 0 ? { ...c, source: 'emit-once' as const } : c));
    await checkAsync(
        seed,
        base,
        fc.asyncProperty(cases, async (c) => {
            const calls: string[] = [];
            const add = (s: Server, log: string[], i: number) => {
                const l = c.listeners[i]!;
                (s[l.how] as (e: string, f: (e: Error & { code?: string }) => void) => Server).call(s, 'error', (e) => void log.push(`listener ${i} (${l.how}): ${e.code ?? e.message}`));
            };
            const server = createServer();
            const handles: WsHandle[] = [];
            let taken: { port: number; free: () => Promise<void> } | undefined;
            try {
                c.listeners.forEach((l, i) => l.when === 'before' && add(server, calls, i));
                for (let k = 0; k < c.transports; k++) {
                    handles.push(await serveWebSocket(hub, { server, path: `/w${k}`, idleTimeoutMs: 1000 }));
                    if (k === 0) c.listeners.forEach((l, i) => l.when === 'between' && add(server, calls, i));
                }
                c.listeners.forEach((l, i) => l.when === 'after' && add(server, calls, i));
                const closed = handles.filter((_h, k) => c.closedBefore[k]);
                for (const h of closed) await h.close();
                const where = (): string => `${c.transports} transport(s) (${closed.length} closed before the error), the caller's listeners ${show(c.listeners)}, the error ${c.source}`;
                holds(server.listenerCount('error') === c.listeners.length, ids, () => `${where()}: ${server.listenerCount('error')} 'error' listener(s) on the server; the spec: the transports add none, the caller's ${c.listeners.length} alone`);
                // the same listeners, in the same order, on a server without transports
                const reference = createServer();
                const expected: string[] = [];
                for (const when of ['before', 'between', 'after'] as const) c.listeners.forEach((l, i) => l.when === when && add(reference, expected, i));
                if (c.source === 'listen') {
                    taken = await takenPort();
                    server.listen(taken.port, '127.0.0.1');
                    reference.emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }));
                    await until(() => calls.length >= expected.length, 1000);
                    await new Promise((r) => setTimeout(r, 5));
                    count('a real listen error');
                    holds(show(calls) === show(expected), ids, () => `${where()}: the listeners heard ${show(calls)}; the spec: as without transports, ${show(expected)}`);
                } else {
                    const n = c.source === 'emit-once' ? 1 : 2;
                    for (let j = 0; j < n; j++) {
                        const e = Object.assign(new Error(`accept failed ${j}`), { code: `E${j}` });
                        const outcome = (s: Server): string => {
                            try {
                                return `returned ${String(s.emit('error', e))}`;
                            } catch (x) {
                                return x === e ? 'threw the error' : `threw ${String(x)}`;
                            }
                        };
                        const got = outcome(server);
                        const want = outcome(reference);
                        count(want === 'threw the error' ? 'thrown: nobody listens' : 'heard');
                        holds(got === want && show(calls) === show(expected), ids, () => `${where()}: emit ${j + 1} ${got}, the listeners heard ${show(calls)}; the spec: as without transports, ${want}, ${show(expected)}`);
                    }
                }
            } finally {
                for (const h of handles) await h.close().catch(() => {});
                await new Promise<void>((r) => (server.listening ? server.close(() => r()) : r()));
                await taken?.free();
            }
        }),
    );
    coverage((tally.get('thrown: nobody listens') ?? 0) > 5 && (tally.get('heard') ?? 0) > 5 && (listenWeight === 0 || (tally.get('a real listen error') ?? 0) > 5), 'generator', () => show([...tally]));
}
