/**
 * Round 10 of the protocol review, the session's side: the hostile-caller harness (record
 * docs/reviews/2026-12-09-r10-triage-protocol.md, R10P-B1, B2, B3, B6, QB1).
 *
 * Every value the session takes from outside, from every callback it is given (the token function, `connect` and the
 * transport's events, the editor's methods and what they return or throw, the listeners, `random`, `schedule`, `newKey`
 * and `firstSeq`), is made hostile in turn: a synchronous throw of any value (`undefined`, a symbol, a BigInt, a revoked
 * Proxy, an object whose getters or `toString` throw), a rejected promise, a thenable whose `then` throws, rejects later
 * or returns a rejected promise, a value of the wrong type (a symbol, a BigInt, NaN, a negative number, Infinity), an
 * object whose members cannot be read. Each is hostile for its first call (`once`) or for the first 30 s of the session's
 * clock (`window`), and then behaves. 07 REQ-C63..C67 and 05 REQ-P50..P53 say what the session does with each; the
 * properties checked are:
 *
 * - E: no exception escapes into a transport handler, a timer, the editor's call of a session callback, or the event
 *   loop (uncaught exception), and no promise rejection is left unhandled;
 * - I: 08 INV-10: every local edit is committed or reported exactly once (`uncertain` may also be committed);
 * - A: no acknowledged edit is lost (every edit of an own `commit` event is in the stored history);
 * - P: once the caller behaves again, the session makes progress (it is live with nothing unconfirmed), or it is in the
 *   terminal state 07 REQ-C63 names for that callback (closed, with its `stopped` event).
 *
 * The size: HOSTILE_SEEDS seeds per case (default 1); every case is (callback x behaviour x mode). Round 11: a case counts
 * as acted out when one of its seeds acts it out (the check was made seed by seed, and failed at 20 seeds for worlds
 * that gave one seed no occasion).
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Connect, EditRefusal, Lost, Session as SessionType, SessionOptions } from '../src/index';
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import type { Storage, StoredSnapshot } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const SEEDS = Number(process.env.HOSTILE_SEEDS ?? 1);
const HEAL_AT = 30_000;
const END_AT = 15 * 60_000;

// ---- hostile values -------------------------------------------------------------------------------------------

const revoked = (): object => {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
};
const trapAll = (): object => {
    const no = () => {
        throw new Error('trap');
    };
    return new Proxy({}, { get: no, has: no, getOwnPropertyDescriptor: no, ownKeys: no, getPrototypeOf: no, defineProperty: no, set: no });
};
const badToString = (): object => ({
    toString() {
        throw new Error('toString threw');
    },
    valueOf() {
        throw new Error('valueOf threw');
    },
});
const capturedGetterThrows = (): Error =>
    Object.defineProperty(new Error('flush failed'), 'captured', {
        get() {
            throw new Error('captured getter threw');
        },
    });

export const VALUES: readonly [string, () => unknown][] = [
    ['undefined', () => undefined],
    ['null', () => null],
    ['a string', () => 'text'],
    ['NaN', () => NaN],
    ['-1', () => -1],
    ['Infinity', () => Infinity],
    ['1e9', () => 1e9],
    ['a symbol', () => Symbol('s')],
    ['a BigInt', () => 10n],
    ['a revoked proxy', revoked],
    ['a proxy whose every trap throws', trapAll],
    ['an object whose toString throws', badToString],
    ['an object without prototype', () => Object.create(null)],
    ['an Error', () => new Error('plain')],
    ['an Error whose captured getter throws', capturedGetterThrows],
    ['an Error whose captured is a revoked proxy', () => Object.assign(new Error('flush failed'), { captured: revoked() })],
];

type Behaviour = { name: string; act: () => unknown };

export const BEHAVIOURS: readonly Behaviour[] = [
    ...VALUES.map(([n, v]): Behaviour => ({
        name: `throws ${n}`,
        act: () => {
            throw v();
        },
    })),
    ...VALUES.map(([n, v]): Behaviour => ({ name: `returns ${n}`, act: () => v() })),
    ...VALUES.filter((_, i) => i % 3 === 0 || i >= 9).map(([n, v]): Behaviour => ({ name: `rejects with ${n}`, act: () => Promise.reject(v()) })),
    {
        name: 'returns a thenable whose then throws',
        act: () => ({
            then() {
                throw new Error('then threw');
            },
        }),
    },
    { name: 'returns a thenable that rejects later', act: () => ({ then: (_ok: unknown, fail: (e: unknown) => void) => queueMicrotask(() => fail(revoked())) }) },
    // it settles (rejects) too: a thenable that never settles is a callback that never returns (10 LIM-107)
    {
        name: 'returns a thenable whose then rejects it and returns a rejected promise',
        act: () => ({
            then: async (_ok: unknown, fail: (e: unknown) => void) => {
                fail(new Error('rejected'));
                return Promise.reject(new Error('then returned a rejection'));
            },
        }),
    },
    {
        name: 'returns a thenable whose then getter throws',
        act: () => ({
            get then() {
                throw new Error('then getter threw');
            },
        }),
    },
];

// ---- the world ------------------------------------------------------------------------------------------------

const marksOf = (ops: readonly Op[] | unknown): string[] => {
    const out: string[] = [];
    if (!Array.isArray(ops)) return out;
    for (const op of ops) {
        let text = '';
        try {
            text = JSON.stringify(op) ?? '';
        } catch {
            continue;
        }
        for (const m of text.matchAll(/"(m_[A-Za-z0-9_]+)"/g)) out.push(m[1]!);
    }
    return out;
};

class Recording implements Storage {
    readonly appended: Entry[] = [];
    constructor(readonly inner: MemoryStorage = new MemoryStorage()) {}
    load(u: string) {
        return this.inner.load(u);
    }
    create(u: string, s: StoredSnapshot) {
        return this.inner.create(u, s);
    }
    async append(u: string, e: Entry) {
        await this.inner.append(u, e);
        this.appended.push(JSON.parse(JSON.stringify(e)) as Entry);
    }
    saveSnapshot(u: string, s: StoredSnapshot) {
        return this.inner.saveSnapshot(u, s);
    }
}

/** what escaped from the session into code that called it: a transport handler, a timer, the editor, the event loop */
interface Escapes {
    sync: string[];
    unhandled: string[];
    uncaught: string[];
}

/** `instanceof` asks a Proxy for its prototype, which a revoked one refuses */
const isPromise = (v: unknown): boolean => {
    try {
        return v instanceof Promise;
    } catch {
        return false;
    }
};

const shown = (e: unknown): string => {
    try {
        return e instanceof Error ? `${e.name}: ${e.message}` : typeof e === 'symbol' ? 'a symbol' : String(e);
    } catch {
        return 'an unreadable value';
    }
};

class GuardedClock extends FakeClock {
    constructor(private readonly escapes: Escapes) {
        super();
    }
    override setTimeout(fn: () => void, ms: number): unknown {
        return super.setTimeout(() => {
            try {
                fn();
            } catch (e) {
                this.escapes.sync.push(`timer: ${shown(e)}`);
            }
        }, ms);
    }
}

/** hostile for the first call (`once`) or while the clock is before HEAL_AT (`window`), then `healthy` */
type Mode = 'once' | 'window';
/** how many times a hostile behaviour was acted out in the case that runs */
let acted = 0;
function hostile<A extends unknown[], R>(mode: Mode, clock: FakeClock, b: Behaviour, healthy: (...a: A) => R, effect = false): (...a: A) => R {
    let calls = 0;
    return (...a: A) => {
        calls++;
        if (mode === 'once' ? calls === 1 : clock.t < HEAL_AT) {
            acted++;
            // `effect`: a method called for what it does (apply, load, send, schedule, a listener): it does it, unless it
            // throws, and returns the hostile value
            const r = b.act();
            if (effect) healthy(...a);
            return r as R;
        }
        return healthy(...a);
    };
}

/** the editor: a ModelEditor whose methods can be made hostile; what a load drops of its pending edits is the editor's loss */
class HostileEditor extends ModelEditor {
    hostileFlush: ((final?: boolean) => Op[]) | null = null;
    hostileApply: ((ops: readonly Op[]) => void) | null = null;
    hostileLoad: (() => void) | null = null;
    hostileDigest: (() => string) | null = null;
    hostileOnDirty: ((cb: () => void) => () => void) | null = null;
    hostileOnRefused: ((cb: (r: unknown) => void) => () => void) | null = null;
    /** a refusal is reported to the session with each edit while this gives one */
    refusal: (() => unknown) | null = null;
    dropped: string[] = [];
    /** a failure kept until the next load (04 REQ-AD59) */
    failure: Error | null = null;
    readonly refusedCbs = new Set<(r: unknown) => void>();
    constructor(private readonly escapes: Escapes) {
        super(emptyBook());
    }
    private peek(): Op[] {
        return (this as unknown as { pending: Op[] }).pending;
    }
    override flush(final?: boolean): Op[] {
        // a hostile flush keeps what it has: a later flush hands it over
        if (this.hostileFlush) return this.hostileFlush(final);
        return super.flush(final);
    }
    override apply(ops: readonly Op[]): void {
        if (this.hostileApply) return this.hostileApply(ops);
        super.apply(ops);
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        const r = this.hostileLoad ? this.hostileLoad() : undefined;
        this.failure = null;
        this.dropped.push(...marksOf(this.peek()));
        (this as unknown as { pending: Op[] }).pending = [];
        super.load(b);
        return r;
    }
    override digest(): string {
        if (this.hostileDigest) return this.hostileDigest();
        return super.digest();
    }
    override onDirty(cb: () => void): () => void {
        const guarded = () => {
            try {
                cb();
            } catch (e) {
                this.escapes.sync.push(`onDirty callback: ${shown(e)}`);
            }
        };
        if (this.hostileOnDirty) return this.hostileOnDirty(guarded);
        return super.onDirty(guarded);
    }
    onRefused(cb: (r: EditRefusal) => void): () => void {
        const guarded = (r: unknown) => {
            try {
                cb(r as EditRefusal);
            } catch (e) {
                this.escapes.sync.push(`onRefused callback: ${shown(e)}`);
            }
        };
        if (this.hostileOnRefused) return this.hostileOnRefused(guarded);
        this.refusedCbs.add(guarded);
        return () => this.refusedCbs.delete(guarded);
    }
    edit(op: Op): string | null {
        const why = this.local(op);
        if (why === null && this.refusal) for (const cb of [...this.refusedCbs]) cb(this.refusal());
        return why;
    }
}

export type Target =
    | 'token'
    | 'connect'
    | 'wire'
    | 'events'
    | 'flush'
    | 'flushTakes'
    | 'apply'
    | 'load'
    | 'digest'
    | 'onDirty'
    | 'unsubscribe'
    | 'onRefused'
    | 'refusal'
    | 'listener'
    | 'random'
    | 'schedule'
    | 'newKey'
    | 'firstSeq';

export interface CaseResult {
    escapes: Escapes;
    /** INV-10 violations */
    inv10: string[];
    /** acknowledged edits not in the history */
    lostAcked: string[];
    /** the session made no progress and is not in a terminal state */
    stuck: string | null;
    phase: string;
    errors: string[];
    stopped: number;
    startThrew: number;
    /** times the hostile behaviour was acted out */
    acted: number;
}

export async function runCase(target: Target, b: Behaviour, mode: Mode, seed: number): Promise<CaseResult> {
    const escapes: Escapes = { sync: [], unhandled: [], uncaught: [] };
    const onUnhandled = (e: unknown) => escapes.unhandled.push(shown(e));
    const onUncaught = (e: unknown) => escapes.uncaught.push(shown(e));
    const savedR = process.listeners('unhandledRejection');
    const savedU = process.listeners('uncaughtException');
    process.removeAllListeners('unhandledRejection');
    process.removeAllListeners('uncaughtException');
    process.on('unhandledRejection', onUnhandled);
    process.on('uncaughtException', onUncaught);
    try {
        return await runCaseInner(target, b, mode, seed, escapes);
    } finally {
        // what rejects late is seen before the listeners are restored
        for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
        process.removeListener('unhandledRejection', onUnhandled);
        process.removeListener('uncaughtException', onUncaught);
        for (const l of savedR) process.on('unhandledRejection', l as never);
        for (const l of savedU) process.on('uncaughtException', l as never);
    }
}

async function runCaseInner(target: Target, b: Behaviour, mode: Mode, seed: number, escapes: Escapes): Promise<CaseResult> {
    acted = 0;
    const rng = seeded(seed * 7919 + 13);
    const clock = new GuardedClock(escapes);
    const storage = new Recording();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => genBook(seeded(seed)), now: () => clock.t });
    const net = new Net(hub);
    const tasks: (() => void)[] = [];
    const H = <A extends unknown[], R>(healthy: (...a: A) => R) => hostile(mode, clock, b, healthy);
    const HE = <A extends unknown[], R>(healthy: (...a: A) => R) => hostile(mode, clock, b, healthy, true);

    // the transport: every handler the session gives it is guarded, so that what escapes is counted, not thrown at the test
    const guardHandler = (where: string, fn: (...a: unknown[]) => void) => (...a: unknown[]) => {
        try {
            fn(...a);
        } catch (e) {
            escapes.sync.push(`${where} handler: ${shown(e)}`);
        }
    };
    const inner = net.connector('a');
    const healthyConnect: Connect = (h) =>
        inner({ open: guardHandler('open', () => h.open()), message: guardHandler('message', (raw) => h.message(raw)), close: guardHandler('close', () => h.close()) });
    let connect: Connect = healthyConnect;
    if (target === 'connect') connect = H(healthyConnect) as Connect;
    if (target === 'wire') {
        // the wire's methods are hostile; the connection itself is healthy
        let w: ReturnType<Connect> | null = null;
        const send = HE((raw: string) => w!.send(raw));
        const close = HE(() => w!.close());
        connect = (h) => {
            const mine = healthyConnect(h);
            return {
                // what the hostile method returns is what the wire returns
                send: (raw) => {
                    w = mine;
                    return send(raw);
                },
                close: () => {
                    w = mine;
                    return close();
                },
            };
        };
    }
    if (target === 'events') {
        // the transport calls the handlers in odd ways: at once inside connect, twice, after close, with hostile frames
        let fired = 0;
        connect = (h) => {
            const w = healthyConnect(h);
            if (mode === 'once' ? fired++ === 0 : clock.t < HEAL_AT) {
                acted++;
                const v = (() => {
                    try {
                        return b.act();
                    } catch (e) {
                        return e;
                    }
                })();
                // a frame is data: the session calls nothing of it, so the rejection of a promise handed as one is the transport's
                if (isPromise(v)) (v as Promise<unknown>).catch(() => {});
                guardHandler('message', (raw) => h.message(raw))(v);
                guardHandler('close', () => h.close())();
                guardHandler('open', () => h.open())();
                guardHandler('close', () => h.close())();
            }
            return w;
        };
    }

    const editor = new HostileEditor(escapes);
    const options: SessionOptions = {
        unit: 'doc',
        editor,
        connect,
        clock,
        random: () => 0.5,
        schedule: (fn) => tasks.push(fn),
        newKey: (() => {
            let i = 0;
            return () => `a.${seed}.${i++}`;
        })(),
        firstSeq: () => 0,
    };
    if (target === 'token') options.token = H(() => 'token') as () => string;
    if (target === 'random') options.random = H(() => 0.5) as () => number;
    if (target === 'schedule') options.schedule = HE((fn: () => void) => void tasks.push(fn)) as (fn: () => void) => void;
    if (target === 'newKey' || target === 'firstSeq') {
        // healthy at construction: hostile from the first renewal (a REPLACED below)
        let i = 0;
        let keys = 0;
        let seqs = 0;
        const key = () => `a.${seed}.${i++}`;
        const hk = H(key);
        const hs = H(() => 0);
        if (target === 'newKey') options.newKey = () => (keys++ === 0 ? key() : (hk() as string));
        else options.firstSeq = () => (seqs++ === 0 ? 0 : (hs() as number));
    }
    if (target === 'flush') editor.hostileFlush = H((final?: boolean) => ModelEditor.prototype.flush.call(editor, final)) as never;
    if (target === 'flushTakes') {
        // a flush that takes the editor's edits and then fails (04 REQ-AD59): an `Error` carries them in `captured`; what
        // any other value takes with it cannot be reported by anybody (the editor's loss, 04 LIM-AD13)
        const f = H(() => null);
        editor.hostileFlush = (final?: boolean) => {
            // REQ-AD59: a failure is kept until the next load, and every flush until then throws it again
            if (editor.failure) throw editor.failure;
            let thrown: { e: unknown } | null = null;
            let out: unknown;
            try {
                out = f();
            } catch (e) {
                thrown = { e };
            }
            if (!thrown && out === null) return ModelEditor.prototype.flush.call(editor, final);
            const taken = ModelEditor.prototype.flush.call(editor, final);
            const v = thrown ? thrown.e : out;
            let plain = false;
            try {
                plain = v instanceof Error && v.message === 'plain';
            } catch {
                // a revoked proxy
            }
            if (plain && thrown) editor.failure = Object.assign(v as Error, { captured: taken });
            else editor.dropped.push(...marksOf(taken));
            if (thrown) throw v;
            return v as Op[];
        };
    }
    if (target === 'apply') editor.hostileApply = HE((ops: readonly Op[]) => ModelEditor.prototype.apply.call(editor, ops)) as never;
    if (target === 'load') editor.hostileLoad = H(() => undefined) as never;
    if (target === 'digest') editor.hostileDigest = H(() => ModelEditor.prototype.digest.call(editor)) as never;
    if (target === 'onDirty') editor.hostileOnDirty = HE((cb: () => void) => ModelEditor.prototype.onDirty.call(editor, cb)) as never;
    if (target === 'unsubscribe') {
        editor.hostileOnDirty = (cb) => {
            const un = ModelEditor.prototype.onDirty.call(editor, cb);
            return () => {
                un();
                acted++;
                return b.act() as void;
            };
        };
    }
    if (target === 'onRefused') {
        editor.hostileOnRefused = HE((cb: (r: unknown) => void) => {
            editor.refusedCbs.add(cb);
            return () => editor.refusedCbs.delete(cb);
        }) as never;
        editor.refusal = () => ({ reason: 'too many rows' });
    }
    if (target === 'refusal') {
        // the refusal handed to the session is the hostile value (or what the behaviour throws)
        const r = H(() => ({ reason: 'too many rows' }));
        editor.refusal = () => {
            let v: unknown;
            try {
                v = r();
            } catch (e) {
                v = e;
            }
            // a refusal is data: the session calls nothing of it, so the rejection of a promise handed as one is the editor's
            if (isPromise(v)) (v as Promise<unknown>).catch(() => {});
            return v;
        };
    }

    let session: SessionType;
    try {
        session = new Session(options);
    } catch (e) {
        // a constructor may throw to its caller (07 REQ-C43): not an escape; there is nothing to check
        return { escapes, inv10: [], lostAcked: [], stuck: null, phase: `constructor threw ${shown(e)}`, errors: [], stopped: 0, startThrew: 0, acted };
    }
    const errors: string[] = [];
    const reports: Lost[] = [];
    const acked: string[] = [];
    let stopped = 0;
    session.on('error', (e) => void errors.push(`${e.code}${e.fatal ? ' fatal' : ''}`));
    session.on('resync', (i) => void reports.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.on('stopped', (i) => {
        stopped++;
        reports.push({ discarded: i.discarded, uncertain: i.uncertain });
    });
    session.on('commit', (c) => {
        if (c.own) acked.push(...marksOf(c.ops));
    });
    if (target === 'listener') for (const ev of ['phase', 'resync', 'ready', 'error', 'commit', 'presence', 'refused'] as const) session.on(ev, HE(() => undefined) as never);

    // a healthy peer, so that remote entries, digests and presence reach the session
    const peerEditor = new ModelEditor(emptyBook());
    const peer = new Session({ unit: 'doc', editor: peerEditor, connect: net.connector('b'), clock, random: () => 0.5, schedule: (fn) => tasks.push(fn), newKey: () => `b.${seed}`, firstSeq: () => 0 });
    peer.start();

    let startThrew = 0;
    const start = () => {
        try {
            session.start();
        } catch {
            // 07 REQ-C30 (2), REQ-C64: start() throws to its caller what the editor's registration or the first connect
            // threw, and the session is as before: the application may call it again
            startThrew++;
        }
    };
    start();

    let n = 0;
    const taken = new Set<string>();
    const step = async () => {
        while (tasks.length) {
            const t = tasks.shift()!;
            try {
                t();
            } catch (e) {
                escapes.sync.push(`scheduled task: ${shown(e)}`);
            }
        }
        try {
            await net.settle();
        } catch (e) {
            escapes.sync.push(`net: ${shown(e)}`);
        }
    };
    let replaced = 0;
    let intrudeAt = 0;
    while (clock.t < END_AT) {
        const r = rng.int(0, 99);
        if (session.phase !== 'closed' && (session as unknown as { started: boolean }).started === false) start();
        if (r < 35 && clock.t < 120_000 && session.phase !== 'closed') {
            const tag = `m_${n++}`;
            try {
                if (editor.edit({ t: 'cells.set', sheet: 's1', cells: { [rng.int(0, 2)]: { [rng.int(0, 2)]: { c: { v: tag, t: 1 } } } } } as unknown as Op) === null) taken.add(tag);
            } catch (e) {
                escapes.sync.push(`editor.local: ${shown(e)}`);
            }
        } else if (r < 50 && clock.t < 120_000) {
            peerEditor.local({ t: 'cells.set', sheet: 's1', cells: { [rng.int(0, 2)]: { [rng.int(0, 2)]: { c: { v: `p_${n++}`, t: 1 } } } } } as unknown as Op);
        } else if (r < 53) {
            const l = net.live('a')[0];
            if (l) await net.cut(l).catch((e: unknown) => void escapes.sync.push(`cut: ${shown(e)}`));
        } else if (target === 'random' && clock.t < HEAL_AT + 5000 && r < 70) {
            // reconnects, so that the back-off draws from `random` while it is hostile
            const l = net.live('a')[0];
            if (l) await net.cut(l).catch((e: unknown) => void escapes.sync.push(`cut: ${shown(e)}`));
        } else if ((target === 'newKey' || target === 'firstSeq') && replaced < 4 && clock.t >= intrudeAt && session.phase === 'live') {
            // the server says another connection took over the session's client id (REQ-C21): the session renews its key
            // (newKey, firstSeq)
            replaced++;
            intrudeAt = clock.t + 8000;
            const l = net.live('a')[0];
            if (l) l.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false }) });
        }
        await step();
        try {
            clock.advance(rng.int(50, 3000));
        } catch (e) {
            escapes.sync.push(`clock: ${shown(e)}`);
        }
        await step();
        if (clock.t > 180_000 && (session.settled || session.phase === 'closed') && peer.settled) break;
    }
    await step();
    const phase = session.phase;
    const settled = session.settled;
    let stuck: string | null = null;
    if (!(settled || (phase === 'closed' && stopped > 0))) stuck = `phase ${phase}, settled ${settled}, stopped events ${stopped}`;
    // what is left is reported by close() (INV-10)
    try {
        reports.push(session.close());
    } catch (e) {
        escapes.sync.push(`close(): ${shown(e)}`);
    }
    peer.close();
    await step();

    // accounting
    const hist = new Map<string, number>();
    for (const e of storage.appended) for (const m of marksOf(e.ops)) hist.set(m, (hist.get(m) ?? 0) + 1);
    const disc = new Map<string, number>();
    const unc = new Map<string, number>();
    for (const l of reports) {
        for (const m of marksOf(l.discarded)) disc.set(m, (disc.get(m) ?? 0) + 1);
        for (const m of marksOf(l.uncertain)) unc.set(m, (unc.get(m) ?? 0) + 1);
    }
    const dropped = new Set(editor.dropped);
    const inv10: string[] = [];
    for (let i = 0; i < n; i++) {
        const m = `m_${i}`;
        const h = hist.get(m) ?? 0;
        const d = disc.get(m) ?? 0;
        const u = unc.get(m) ?? 0;
        // refused by the editor (no sheet yet), or dropped by its own load after its final flush failed (04 LIM-AD13)
        if (!taken.has(m) || (h + d + u === 0 && dropped.has(m))) continue;
        // a flush that took it and returned what is no array of operations: the session may take nothing of it
        if (target === 'flushTakes' && h + d + u === 0 && dropped.has(m)) continue;
        const ok = h > 1 ? false : h === 1 ? d === 0 && u <= 1 : d + u === 1;
        if (!ok) inv10.push(`${m}: history ${h}, discarded ${d}, uncertain ${u}`);
    }
    const lostAcked = acked.filter((m) => !hist.has(m));
    return { escapes, inv10, lostAcked, stuck, phase, errors, stopped, startThrew, acted };
}

const TARGETS: readonly Target[] = ['token', 'connect', 'wire', 'events', 'flush', 'flushTakes', 'apply', 'load', 'digest', 'onDirty', 'unsubscribe', 'onRefused', 'refusal', 'listener', 'random', 'schedule', 'newKey', 'firstSeq'];

describe('the session under hostile callers (07 REQ-C63..C67, 05 REQ-P50..P53, 08 INV-10)', () => {
    for (const target of TARGETS) {
        it(`${target}: every behaviour, once and for a while`, async () => {
            const failures: string[] = [];
            let cases = 0;
            for (const b of BEHAVIOURS) {
                for (const mode of ['once', 'window'] as const) {
                    // round 11 (the brief's harness gap): coverage is counted over all the seeds of a case: a behaviour that
                    // one seed's world never gives occasion to (an `apply` without a remote entry before the window
                    // closed) is no failure as long as another seed acts it out (at HOSTILE_SEEDS=20, `apply`, `digest`
                    // and `random` failed only through this check, counted seed by seed)
                    let acted = 0;
                    for (let s = 1; s <= SEEDS; s++) {
                        cases++;
                        const r = await runCase(target, b, mode, s);
                        const what = `${target} ${b.name} (${mode}, seed ${s})`;
                        const all = [...r.escapes.sync, ...r.escapes.unhandled.map((x) => `unhandled rejection: ${x}`), ...r.escapes.uncaught.map((x) => `uncaught: ${x}`)];
                        if (all.length) failures.push(`E ${what}: ${all.slice(0, 2).join(' | ')}${all.length > 2 ? ` (+${all.length - 2})` : ''}`);
                        if (r.inv10.length) failures.push(`I ${what}: ${r.inv10.slice(0, 2).join(' | ')}`);
                        if (r.lostAcked.length) failures.push(`A ${what}: ${r.lostAcked.join(', ')}`);
                        acted += r.acted;
                        if (r.stuck) failures.push(`P ${what}: ${r.stuck}; errors ${r.errors.slice(-3).join(',')}`);
                    }
                    if (acted === 0) failures.push(`X ${target} ${b.name} (${mode}): the hostile behaviour was never acted out, in ${SEEDS} seed(s)`);
                }
            }
            const kinds = { E: 0, I: 0, A: 0, P: 0, X: 0 };
            for (const f of failures) kinds[f[0] as keyof typeof kinds]++;
            console.log(`hostile ${target}: ${cases} cases, failed E ${kinds.E}, I ${kinds.I}, A ${kinds.A}, P ${kinds.P}, not exercised ${kinds.X}${failures.length ? `\n  ${failures.slice(0, 12).join('\n  ')}` : ''}`);
            if (process.env.HOSTILE_OUT) appendFileSync(process.env.HOSTILE_OUT, `hostile ${target}: ${cases} cases, failed E ${kinds.E}, I ${kinds.I}, A ${kinds.A}, P ${kinds.P}, X ${kinds.X}\n${failures.map((f) => `  ${f}\n`).join('')}`);
            expect(failures, failures.slice(0, 5).join('\n')).toEqual([]);
        });
    }
});
