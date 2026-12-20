/**
 * Families hostile-host-value and listener-lifecycle (R19SB-1, R20-NUMBEROPTION, R15SB-4): what the host hands the
 * server package (option values, servers, the caller's listeners) never makes it fail otherwise than the spec says, nor
 * leave anything of a transport behind.
 *
 * - REQ-S55: a numeric option of `FileStorage` or of `serveWebSocket`, or the `host`, given as a value that cannot be made
 *   a string (a revoked Proxy, an object without a prototype, one whose `toString`, `valueOf` or `Symbol.toPrimitive`
 *   throws, a Proxy whose traps throw, a symbol): a RangeError of the option's message, and none of those functions run.
 * - REQ-S99, REQ-S160 (point 1), REQ-S183: a server (a Proxy) that throws at the emit put on it or refuses it, that reads
 *   back another emit than the one put on it, that throws at or refuses the swap of its `shouldUpgradeCallback`, or whose
 *   descriptors throw: `serveWebSocket` throws, and the server is left as it was (its own `emit` and
 *   `shouldUpgradeCallback`, its listeners of every event); a server that does none of this takes the transport and has
 *   all of it back after `close()`.
 * - REQ-S160 (point 1), REQ-S99: the caller's `'newListener'` listener throws at one of the listeners the first transport
 *   puts on (`'connection'`, `'secureConnection'`, `'request'` or the hook that waits for it, `'checkExpectation'`,
 *   `'checkContinue'`, `'upgrade'`): `serveWebSocket` throws that, and leaves the server as it was; the next one attaches
 *   from scratch, and its `close()` leaves the server as it was.
 * - REQ-S160 (point 3): the caller's `'removeListener'` listener throws at one of them when the last transport closes:
 *   every step is taken all the same (every listener off, the emit back, the connections ended), and `close()` rejects
 *   with what was thrown; a transport that is not the last takes nothing off; a second `close()` resolves.
 * - REQ-S159 (point 3), REQ-S160 (point 2): the caller's first `'request'` listeners, on a server that had none, while a
 *   `'newListener'` listener throws at the dispatcher's: the caller's are put on, every transport's `onError` is told
 *   each time, and the hook stays; once it no longer throws, the dispatcher's goes on before the caller's, and the hook
 *   comes off.
 *
 * Generated: each hostile value at each option; eight server shapes, with a path or none, with caller's listeners or
 * none; each of the seven events at which an observer throws, an Error or another value, with a caller's `'request'`
 * listener or none, one transport or two, a WebSocket connection open; the number of caller's `'request'` listeners put
 * on, how (`on`, `once`, `prependListener`, `prependOnceListener`), and how many of them while the observer throws.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { createServer, type Server as HttpServer } from 'node:http';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { FileStorage, serveWebSocket, type Hub, type WsHandle } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { withDir } from './tmp';

const SEED = propsSeed(20270114);

const hub = (): Hub => ({ maxFrameChars: 1000, accept: () => ({ message: async () => {}, closed: () => {} }) }) as unknown as Hub;
type Fn = (...args: never[]) => unknown;
const EVENTS = ['upgrade', 'request', 'connection', 'secureConnection', 'checkExpectation', 'checkContinue', 'newListener', 'removeListener', 'listening', 'close', 'error', 'clientError'];
const listenersOf = (s: HttpServer): Fn[][] => EVENTS.map((e) => s.listeners(e) as Fn[]);
const sameListeners = (a: Fn[][], b: Fn[][]): boolean => a.every((l, i) => l.length === b[i]!.length && l.every((f, j) => f === b[i]![j]));
const shownListeners = (a: Fn[][], known: Map<Fn, string>): string => show(Object.fromEntries(EVENTS.map((e, i) => [e, a[i]!.map((f) => known.get(f) ?? 'the transport\'s')]).filter(([, l]) => (l as string[]).length > 0)));
const ownOf = (s: object, k: string): string => {
    const p = Object.getOwnPropertyDescriptor(s, k);
    return p === undefined ? 'none' : 'value' in p ? `value ${typeof p.value === 'function' ? (p.value as Fn).name || 'a function' : String(p.value)}` : 'accessor';
};
const listen = (s: HttpServer): Promise<number> =>
    new Promise((resolve) => {
        s.listen(0, '127.0.0.1', () => resolve((s.address() as { port: number }).port));
    });
const shut = (s: HttpServer): Promise<void> =>
    new Promise((resolve) => {
        if (!s.listening) return resolve();
        s.close(() => resolve());
        s.closeAllConnections();
    });
/** Whether `p` settles within `ms`, and how. */
const settled = <T>(p: Promise<T>, ms: number): Promise<{ value: T } | { error: unknown } | null> =>
    new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), ms);
        p.then(
            (value) => {
                clearTimeout(t);
                resolve({ value });
            },
            (error: unknown) => {
                clearTimeout(t);
                resolve({ error });
            },
        );
    });

type Hostile = 'revoked' | 'no-prototype' | 'throwing-toString' | 'throwing-toPrimitive' | 'throwing-valueOf' | 'trap-proxy' | 'symbol';
function hostile(h: Hostile, ran: string[]): unknown {
    if (h === 'revoked') {
        const r = Proxy.revocable({}, {});
        r.revoke();
        return r.proxy;
    }
    if (h === 'no-prototype') return Object.create(null) as unknown;
    if (h === 'throwing-toString') return { toString: () => (ran.push('toString'), assertNever()) };
    if (h === 'throwing-toPrimitive') return { [Symbol.toPrimitive]: () => (ran.push('Symbol.toPrimitive'), assertNever()) };
    if (h === 'throwing-valueOf') return { toString: undefined, valueOf: () => (ran.push('valueOf'), assertNever()) };
    if (h === 'trap-proxy')
        return new Proxy(
            {},
            {
                get: () => assertNever(),
                getOwnPropertyDescriptor: () => assertNever(),
                ownKeys: () => assertNever(),
                getPrototypeOf: () => assertNever(),
                has: () => assertNever(),
            },
        );
    return Symbol('hostile');
}
function assertNever(): never {
    throw new Error('a function of the value ran');
}

describe('host-values: what the host hands over, and the listeners of the caller', () => {
    it('REQ-S55: an option value that cannot be made a string is named in the RangeError, and nothing of it runs', async () => {
        const IDS = 'REQ-S55';
        const STORAGE = ['keepTail', 'keepTailBytes', 'compactAboveBytes', 'chunkBytes', 'maxRemembered'];
        const WS = ['port', 'maxPayload', 'idleTimeoutMs', 'maxBufferedBytes', 'host'];
        await checkAsync(
            SEED,
            200,
            fc.asyncProperty(fc.constantFrom(...STORAGE.map((n) => `FileStorage ${n}`), ...WS.map((n) => `serveWebSocket ${n}`)), fc.constantFrom<Hostile>('revoked', 'no-prototype', 'throwing-toString', 'throwing-toPrimitive', 'throwing-valueOf', 'trap-proxy', 'symbol'), async (target, h) =>
                withDir('hostile', async (top) => {
                    const [of, name] = target.split(' ') as [string, string];
                    const ran: string[] = [];
                    const value = hostile(h, ran);
                    const server = createServer();
                    let thrown: unknown;
                    let made: Promise<WsHandle> | undefined;
                    try {
                        if (of === 'FileStorage') new FileStorage(join(top, 'data'), { [name]: value } as never).close();
                        else made = serveWebSocket(hub(), { server, [name]: value } as never);
                    } catch (e) {
                        thrown = e;
                    }
                    if (made) await (await made).close();
                    const e = thrown as Error | undefined;
                    const where = (): string => `${target} given ${h}: ${e === undefined ? 'taken' : `${e?.constructor?.name ?? typeof e}: ${e instanceof Error ? e.message : 'not an Error'}`}; ran ${show(ran)}`;
                    holds(e instanceof RangeError && e.message.startsWith(`${of}: ${name} must be `), IDS, () => `${where()}; the spec: a RangeError, "${of}: ${name} must be …"`);
                    holds(ran.length === 0, IDS, () => `${where()}; the spec: nothing of the value runs`);
                }),
            ),
        );
    });

    it('REQ-S99 / REQ-S160 / REQ-S183: a server that refuses or throws at what the transport puts on it is left as it was', async () => {
        const IDS = 'REQ-S99 / REQ-S160 / REQ-S183';
        type Shape = 'control' | 'emit-reads-back-other' | 'emit-set-throws' | 'emit-set-false' | 'emit-descriptor-throws' | 'suc-set-throws' | 'suc-set-false' | 'suc-descriptor-throws';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED + 1,
            160,
            fc.asyncProperty(
                fc.constantFrom<Shape>('control', 'emit-reads-back-other', 'emit-set-throws', 'emit-set-false', 'emit-descriptor-throws', 'suc-set-throws', 'suc-set-false', 'suc-descriptor-throws'),
                fc.constantFrom<string | undefined>(undefined, '/ws'),
                fc.boolean(),
                fc.boolean(),
                async (shape, path, callerRequest, callerUpgrade) => {
                    const target = createServer();
                    const known = new Map<Fn, string>();
                    if (callerRequest) {
                        const app = (): void => {};
                        known.set(app, 'the caller\'s');
                        target.on('request', app);
                    }
                    if (callerUpgrade && path !== undefined) {
                        const up = (): void => {};
                        known.set(up, 'the caller\'s');
                        target.on('upgrade', up);
                    }
                    const original = target.emit;
                    const refused = new Error('the server refuses');
                    const proxy = new Proxy(target, {
                        get: (t, k) => (k === 'emit' && shape === 'emit-reads-back-other' ? original : Reflect.get(t, k)),
                        set: (t, k, v) => {
                            if (k === 'emit' && shape === 'emit-set-throws') throw refused;
                            if (k === 'emit' && shape === 'emit-set-false') return false;
                            if (k === 'shouldUpgradeCallback' && shape === 'suc-set-throws') throw refused;
                            if (k === 'shouldUpgradeCallback' && shape === 'suc-set-false') return false;
                            return Reflect.set(t, k, v);
                        },
                        getOwnPropertyDescriptor: (t, k) => {
                            if ((k === 'emit' && shape === 'emit-descriptor-throws') || (k === 'shouldUpgradeCallback' && shape === 'suc-descriptor-throws')) throw refused;
                            return Reflect.getOwnPropertyDescriptor(t, k);
                        },
                    });
                    const before = { listeners: listenersOf(target), emit: ownOf(target, 'emit'), decide: ownOf(target, 'shouldUpgradeCallback'), decideValue: (target as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback };
                    const now = () => ({ listeners: listenersOf(target), emit: ownOf(target, 'emit'), decide: ownOf(target, 'shouldUpgradeCallback'), decideValue: (target as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback });
                    const same = (a: typeof before, b: typeof before): boolean => sameListeners(a.listeners, b.listeners) && a.emit === b.emit && a.decide === b.decide && a.decideValue === b.decideValue;
                    let thrown: unknown;
                    let made: Promise<WsHandle> | undefined;
                    try {
                        made = serveWebSocket(hub(), { server: proxy as unknown as HttpServer, ...(path === undefined ? {} : { path }) });
                    } catch (e) {
                        thrown = e;
                    }
                    const after = now();
                    const where = (): string => `a server that ${shape}, path ${show(path)}${callerRequest ? ', a request listener of the caller\'s' : ''}${callerUpgrade && path !== undefined ? ', an upgrade listener of the caller\'s' : ''}: ${thrown === undefined ? 'taken' : `threw ${thrown instanceof Error ? thrown.message : String(thrown)}`}; its emit ${before.emit} → ${after.emit}, shouldUpgradeCallback ${before.decide} → ${after.decide}, listeners ${shownListeners(before.listeners, known)} → ${shownListeners(after.listeners, known)}`;
                    tally.set(thrown === undefined ? 'taken' : 'threw', (tally.get(thrown === undefined ? 'taken' : 'threw') ?? 0) + 1);
                    if (shape === 'control') {
                        holds(thrown === undefined && made !== undefined, IDS, where);
                        await (await made!).close();
                        holds(same(now(), before), IDS, () => `${where()}; after close(): emit ${ownOf(target, 'emit')}, listeners ${shownListeners(listenersOf(target), known)}`);
                        return;
                    }
                    holds(thrown !== undefined, IDS, () => `${where()}; the spec: serveWebSocket throws`);
                    holds(same(after, before), IDS, () => `${where()}; the spec: the server as it was`);
                    // and the server itself, as it is, takes a transport from scratch, and has all back after close()
                    const t = await serveWebSocket(hub(), { server: target, ...(path === undefined ? {} : { path }) });
                    await t.close();
                    holds(same(now(), before), IDS, () => `${where()}; a transport on the server itself, closed, left emit ${ownOf(target, 'emit')}, listeners ${shownListeners(listenersOf(target), known)}`);
                },
            ),
        );
        coverage((tally.get('threw') ?? 0) > 50 && (tally.get('taken') ?? 0) > 5, 'generator', () => show([...tally]));
    });

    const DISPATCHER_EVENTS = ['connection', 'secureConnection', 'request', 'newListener', 'checkExpectation', 'checkContinue', 'upgrade'] as const;
    /** The events the dispatcher puts a listener on (REQ-S117, REQ-S136, REQ-S159, REQ-S89): its 'request' listener beside the caller's only, else the hook that waits for it. */
    const dispatcherOn = (callerRequest: boolean): string[] => ['connection', 'secureConnection', callerRequest ? 'request' : 'newListener', 'checkExpectation', 'checkContinue', 'upgrade'];

    it('REQ-S160 / REQ-S99: a \'newListener\' listener of the caller\'s that throws as the transport attaches: the call throws it, and leaves the server as it was', async () => {
        const IDS = 'REQ-S160 / REQ-S99';
        await checkAsync(
            SEED + 2,
            140,
            fc.asyncProperty(fc.constantFrom(...DISPATCHER_EVENTS), fc.boolean(), fc.boolean(), fc.constantFrom<string | undefined>(undefined, '/ws'), fc.boolean(), async (event, callerRequest, callerUpgrade, path, anError) => {
                const server = createServer();
                const known = new Map<Fn, string>();
                const mine = (f: Fn, what: string): Fn => (known.set(f, what), f);
                if (callerRequest) server.on('request', mine(() => {}, 'the caller\'s request') as never);
                if (callerUpgrade && path !== undefined) server.on('upgrade', mine(() => {}, 'the caller\'s upgrade') as never);
                const thrownByObserver: unknown = anError ? new Error('observer') : 'observer';
                const observer = mine((e: string | symbol, f: Fn) => {
                    if (e === event && !known.has(f)) throw thrownByObserver;
                }, 'the observer');
                server.on('newListener', observer as never);
                const before = listenersOf(server);
                const emitBefore = ownOf(server, 'emit');
                const decideBefore = (server as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback;
                const throws = dispatcherOn(callerRequest).includes(event);
                let thrown: unknown = undefined;
                let threw = false;
                let made: Promise<WsHandle> | undefined;
                try {
                    made = serveWebSocket(hub(), { server, ...(path === undefined ? {} : { path }) });
                } catch (e) {
                    threw = true;
                    thrown = e;
                }
                const after = listenersOf(server);
                const where = (): string => `the observer throwing at '${event}'${callerRequest ? ', a request listener of the caller\'s' : ''}, path ${show(path)}: ${threw ? `threw ${thrown instanceof Error ? thrown.message : String(thrown)}` : 'taken'}; listeners ${shownListeners(before, known)} → ${shownListeners(after, known)}; emit ${emitBefore} → ${ownOf(server, 'emit')}`;
                if (throws) {
                    holds(threw && thrown === thrownByObserver, IDS, () => `${where()}; the spec: the observer's exception, thrown by serveWebSocket`);
                    holds(sameListeners(after, before) && ownOf(server, 'emit') === emitBefore && (server as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback === decideBefore, IDS, () => `${where()}; the spec: nothing left`);
                } else {
                    holds(!threw, IDS, where);
                    await (await made!).close();
                }
                // the observer gone, a transport attaches from scratch, and its close leaves the server as it was
                server.off('newListener', observer as never);
                const base = listenersOf(server);
                const t = await serveWebSocket(hub(), { server, ...(path === undefined ? {} : { path }) });
                const on = listenersOf(server);
                await t.close();
                holds(!sameListeners(on, base), IDS, () => `${where()}; the next transport put nothing on`);
                holds(sameListeners(listenersOf(server), base) && ownOf(server, 'emit') === emitBefore, IDS, () => `${where()}; the next transport, closed, left ${shownListeners(listenersOf(server), known)}, emit ${ownOf(server, 'emit')}`);
            }),
        );
    });

    it('REQ-S160: a \'removeListener\' listener of the caller\'s that throws as the last transport closes stops no step, and the close rejects with it', async () => {
        const IDS = 'REQ-S160';
        await checkAsync(
            SEED + 3,
            60,
            fc.asyncProperty(fc.constantFrom(...DISPATCHER_EVENTS), fc.boolean(), fc.constantFrom(1, 2), fc.boolean(), async (event, callerRequest, n, anError) => {
                const server = createServer();
                const known = new Map<Fn, string>();
                const mine = (f: Fn, what: string): Fn => (known.set(f, what), f);
                if (callerRequest) server.on('request', mine(() => {}, 'the caller\'s request') as never);
                const port = await listen(server);
                const base = listenersOf(server);
                const emitBefore = ownOf(server, 'emit');
                const first = await serveWebSocket(hub(), { server, path: '/a' });
                const second = n === 2 ? await serveWebSocket(hub(), { server, path: '/b' }) : undefined;
                const client = new WebSocket(`ws://127.0.0.1:${port}/a`);
                const opened = await settled(new Promise<void>((resolve, reject) => (client.once('open', () => resolve()), client.once('error', reject))), 2000);
                const clientClosed = new Promise<void>((resolve) => client.once('close', () => resolve()));
                client.on('error', () => {});
                const thrownByObserver: unknown = anError ? new Error('observer') : 'observer';
                const observer = mine((e: string | symbol, f: Fn) => {
                    if (e === event && !known.has(f)) throw thrownByObserver;
                }, 'the observer');
                server.on('removeListener', observer as never);
                const withAll = listenersOf(server);
                const where = (what: string): string => `the observer throwing at '${event}'${callerRequest ? ', a request listener of the caller\'s' : ''}, ${n} transport(s): ${what}`;
                try {
                    holds(opened !== null && 'value' in opened, 'generator', () => where(`the connection did not open: ${show(opened)}`));
                    if (second) {
                        const r = await settled(second.close(), 2000);
                        holds(r !== null && 'value' in r, IDS, () => where(`the close of a transport that is not the last ${show(r)}`));
                        holds(sameListeners(listenersOf(server), withAll), IDS, () => where(`a transport that is not the last took ${shownListeners(withAll, known)} → ${shownListeners(listenersOf(server), known)}`));
                    }
                    const r = await settled(first.close(), 2000);
                    const rejects = dispatcherOn(callerRequest).includes(event);
                    holds(r !== null && (rejects ? 'error' in r && r.error === thrownByObserver : 'value' in r), IDS, () => where(`the last close ${r === null ? 'did not settle' : 'error' in r ? `rejected ${r.error instanceof Error ? r.error.message : String(r.error)}` : 'resolved'}; the spec: ${rejects ? 'rejected with the observer\'s exception' : 'resolved'}`));
                    const left = listenersOf(server);
                    const wanted = listenersOf(server);
                    wanted[EVENTS.indexOf('removeListener')] = [...base[EVENTS.indexOf('removeListener')]!, observer];
                    for (const e of EVENTS) if (e !== 'removeListener') wanted[EVENTS.indexOf(e)] = base[EVENTS.indexOf(e)]!;
                    holds(sameListeners(left, wanted) && ownOf(server, 'emit') === emitBefore, IDS, () => where(`left ${shownListeners(left, known)}, emit ${ownOf(server, 'emit')}; the spec: ${shownListeners(wanted, known)}, emit ${emitBefore}`));
                    holds((await settled(clientClosed, 1000)) !== null, IDS, () => where('the WebSocket connection was not ended'));
                    const again = await settled(first.close(), 2000);
                    holds(again !== null && 'value' in again, IDS, () => where(`a second close ${show(again)}`));
                } finally {
                    client.terminate();
                    server.off('removeListener', observer as never);
                    await shut(server);
                }
            }),
        );
    });

    it('REQ-S159 / REQ-S160: the caller\'s first \'request\' listeners while a \'newListener\' listener throws at the dispatcher\'s: told each time, tried again, put on first once it can be', async () => {
        const IDS = 'REQ-S159 / REQ-S160';
        const NO_REQUEST_HEAD = "the dispatcher's 'request' listener could not be put on beside the caller's ('newListener' listeners threw: ";
        const NO_REQUEST_TAIL = '): it is tried again when the caller puts on another; until then an upgrade that follows an answer on a connection kept alive is taken for one somebody else took (REQ-S159, REQ-S160, LIM-52)';
        await checkAsync(
            SEED + 4,
            120,
            fc.asyncProperty(
                fc.constantFrom(1, 2),
                fc.integer({ min: 1, max: 3 }).chain((k) => fc.tuple(fc.constant(k), fc.integer({ min: 0, max: k }))),
                fc.array(fc.constantFrom<'on' | 'once' | 'prependListener' | 'prependOnceListener'>('on', 'once', 'prependListener', 'prependOnceListener'), { minLength: 3, maxLength: 3 }),
                async (n, [k, f], vias) => {
                    const server = createServer();
                    const known = new Map<Fn, string>();
                    const mine = (fn: Fn, what: string): Fn => (known.set(fn, what), fn);
                    const told: string[][] = [];
                    const ts: WsHandle[] = [];
                    for (let i = 0; i < n; i++) {
                        const mineTold: string[] = [];
                        told.push(mineTold);
                        ts.push(await serveWebSocket(hub(), { server, path: `/p${i}`, onError: (_u, m) => void mineTold.push(m) }));
                    }
                    let throwing = true;
                    const observer = mine((e: string | symbol, fn: Fn) => {
                        if (throwing && e === 'request' && !known.has(fn)) throw new Error('observer');
                    }, 'the observer');
                    server.on('newListener', observer as never);
                    const where = (i: number, what: string): string => `${n} transport(s), ${k} request listeners of the caller's put on (${vias.slice(0, k).join(', ')}), the first ${f} while the observer throws; at the ${i + 1}th: ${what}`;
                    let dispatcherOn = false;
                    for (let i = 0; i < k; i++) {
                        throwing = i < f;
                        const app = mine(() => {}, `the caller's request ${i}`);
                        const toldBefore = told.map((m) => m.length);
                        let threw: unknown;
                        try {
                            (server[vias[i]!] as (e: string, l: Fn) => unknown).call(server, 'request', app);
                        } catch (e) {
                            threw = e;
                        }
                        await new Promise((r) => setImmediate(r));
                        holds(threw === undefined, IDS, () => where(i, `the caller's ${vias[i]} threw ${threw instanceof Error ? threw.message : String(threw)}`));
                        const requests = server.listeners('request') as Fn[];
                        const theirs = requests.filter((l) => !known.has(l));
                        const hooks = (server.listeners('newListener') as Fn[]).filter((l) => !known.has(l));
                        holds(requests.includes(app), IDS, () => where(i, 'the caller\'s listener is not on'));
                        if (!dispatcherOn && throwing) {
                            holds(told.every((m, j) => m.length === toldBefore[j]! + 1 && m[m.length - 1]!.startsWith(NO_REQUEST_HEAD) && m[m.length - 1]!.endsWith(NO_REQUEST_TAIL)), IDS, () => where(i, `onError of each transport told ${show(told)}; the spec: once more, REQ-S159's message`));
                            holds(theirs.length === 0 && hooks.length === 1, IDS, () => where(i, `the dispatcher has ${theirs.length} request listener(s) and ${hooks.length} hook(s); the spec: none, and its hook`));
                        } else {
                            holds(told.every((m, j) => m.length === toldBefore[j]!), IDS, () => where(i, `onError told ${show(told)}`));
                            holds(theirs.length === 1 && hooks.length === 0, IDS, () => where(i, `the dispatcher has ${theirs.length} request listener(s) and ${hooks.length} hook(s); the spec: its own, and no hook`));
                            // (Node emits 'newListener' before it puts the caller's on: put on at the end, the caller's comes after it; one prepended, before)
                            if (!dispatcherOn && (vias[i] === 'on' || vias[i] === 'once')) holds(requests.indexOf(theirs[0]!) < requests.indexOf(app), IDS, () => where(i, 'the dispatcher\'s request listener is not before the caller\'s'));
                            dispatcherOn = true;
                        }
                    }
                    for (const t of ts) await t.close();
                    const left = [...(server.listeners('request') as Fn[]), ...(server.listeners('newListener') as Fn[])].filter((l) => !known.has(l));
                    holds(left.length === 0, IDS, () => where(k - 1, `after the last close the dispatcher left ${left.length} listener(s)`));
                },
            ),
        );
    });
});
