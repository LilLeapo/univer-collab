/**
 * Round 12 of the protocol review, the session's side (R12P-B4; record docs/reviews/2026-12-09-r12-triage-protocol.md,
 * the brief's "values the session took from the editor, as a property"). The hostile-caller harness of rounds 10 and 11
 * (`session.hostile.r10.test.ts`, `session.reentry.r11.test.ts`) gets a read-failure dimension: **a value the session
 * already accepted fails on its n-th read.**
 *
 * The values: every one the session takes from the editor (an operation of what `flush` returns and of a failure's
 * `captured`, the array itself, the thrown failure, what `digest`, `load` and `apply` return, a refusal) and from its
 * options (the options object, the `Wire` that `connect` returns, what `token` and `schedule` return). Each is a `Proxy`
 * of a plain value that answers honestly and counts every operation on it (every trap) as one read; on read `n` it
 * throws, from then on (`from`) or that once (`once`). For each (value, path) a counting run finds R, the reads the value
 * meets on that path; then n is swept from 1 to R.
 *
 * The paths (07): intake (`flush`, `captured`), `takeBatch` and its splits, the send, the transform against remote
 * entries (of the changeset in flight and of the buffer), a catch-up and the resend after it, the ack's hash, `apply`,
 * `unconfirmed()` (close), the reports of REQ-C69 (a snapshot welcome's `discarded`, a stop's `stopped`), the digest
 * check, a refusal, a reconnect (`hello`), a new key.
 *
 * Properties, as in the r11 harness:
 * - E: no exception escapes a step (07 REQ-C68): no public method throws to the code that called it, no transport
 *   handler, timer or the event loop gets one, no rejection is left unhandled;
 * - P: once the value is gone from the world, the session makes progress (settled, an honest edit made afterwards
 *   committed) or is in a stated terminal state (`closed` with its `stopped` event, or by the world's own close());
 * - H: the host is told: every edit is committed or reported once (08 INV-10); an edit the session could not read at
 *   intake is excused only by the `capture-failed` resync that says so (07 REQ-C69 point 1);
 * - T: the phase table of 07 §4 (REQ-C6) after every event and every step.
 *
 * Size: HOSTILE_SEEDS seeds per (value, path) (default 1); a seed changes the operation's shape and cells.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Connect, EditRefusal, Lost, Session as SessionType, SessionOptions, Wire, WireHandlers } from '../src/index';
import type { Storage, StoredSnapshot } from '../../server/src/index';
import type { Link } from '../../testkit/src/net';
import type { Rng } from '../../testkit/src/rng';
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const SEEDS = Number(process.env.HOSTILE_SEEDS ?? 1);
const HEAL_FOR = 10 * 60_000;

type Mode = 'from' | 'once';

/** the reads of one poisoned value (all its members count: one counter for the whole value) */
interface Poison {
    reads: number;
    failAt: number;
    mode: Mode;
    thrown: number;
}

const GONE = 'the value is gone';

/**
 * a Proxy of `plain` (`deep`: and of every object inside it, the same Proxy for the same object) that counts and fails.
 * Shallow for an object of functions the session keeps calling (the options, a Wire): what is read from it is itself
 */
function poisoned<T>(plain: T, p: Poison, deep = true): T {
    const made = new WeakMap<object, object>();
    const read = () => {
        p.reads++;
        if (p.mode === 'from' ? p.reads >= p.failAt : p.reads === p.failAt) {
            p.thrown++;
            throw new Error(GONE);
        }
    };
    const inner = (v: unknown): unknown => (deep ? wrap(v) : v);
    const wrap = (v: unknown): unknown => {
        if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return v;
        const have = made.get(v as object);
        if (have) return have;
        const proxy = new Proxy(v as object, {
            get(t, k, r) {
                read();
                return inner(Reflect.get(t, k, r));
            },
            has(t, k) {
                read();
                return Reflect.has(t, k);
            },
            ownKeys(t) {
                read();
                return Reflect.ownKeys(t);
            },
            getOwnPropertyDescriptor(t, k) {
                read();
                const d = Reflect.getOwnPropertyDescriptor(t, k);
                return d && 'value' in d && d.configurable ? { ...d, value: inner(d.value) } : d;
            },
            getPrototypeOf(t) {
                read();
                return Reflect.getPrototypeOf(t);
            },
            set(t, k, val, r) {
                read();
                return Reflect.set(t, k, val, r);
            },
            defineProperty(t, k, d) {
                read();
                return Reflect.defineProperty(t, k, d);
            },
            deleteProperty(t, k) {
                read();
                return Reflect.deleteProperty(t, k);
            },
            isExtensible(t) {
                read();
                return Reflect.isExtensible(t);
            },
            preventExtensions(t) {
                read();
                return Reflect.preventExtensions(t);
            },
            apply(t, self, args) {
                read();
                return Reflect.apply(t as (...a: unknown[]) => unknown, self, args);
            },
        });
        made.set(v as object, proxy);
        return proxy;
    };
    return wrap(plain) as T;
}

const shown = (e: unknown): string => {
    try {
        return e instanceof Error ? `${e.name}: ${e.message}` : typeof e === 'symbol' ? 'a symbol' : String(e);
    } catch {
        return 'an unreadable value';
    }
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

interface Escapes {
    sync: string[];
    unhandled: string[];
    uncaught: string[];
}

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

/** what the editor hands over in place of its plain values (the twin of a plain op, of an array, ...) */
type Twin = (plain: unknown) => unknown;

/**
 * A ModelEditor that applies each edit itself (its state is the plain op's) and hands the session a twin of it (a
 * poisoned Proxy, for the value under test). It fails as 04 REQ-AD59 has it when told to: what it had not handed out goes
 * into `captured`, and every `flush` and `apply` throws that same object until the next `load`.
 */
class TwinEditor extends ModelEditor {
    failure: unknown = null;
    /** the twin of each value the editor hands over (identity: the plain value itself) */
    twinOp: Twin = (x) => x;
    twinArray: Twin = (x) => x;
    twinCaptured: Twin = (x) => x;
    twinFailure: Twin = (x) => x;
    digestValue: (() => unknown) | null = null;
    loadReturn: unknown = undefined;
    applyReturn: unknown = undefined;
    readonly refusedCbs = new Set<(r: EditRefusal) => void>();
    /** marks a load dropped from what the editor had not handed out (its own loss, 04 LIM-AD13) */
    readonly dropped: string[] = [];
    private pendingOps(): Op[] {
        return (this as unknown as { pending: Op[] }).pending;
    }
    fail(): void {
        if (this.failure) return;
        const taken = ModelEditor.prototype.flush.call(this);
        this.failure = this.twinFailure(Object.assign(new Error('the editor could not capture'), { captured: this.twinCaptured(taken.map((op) => this.twinOp(op))) }));
    }
    override flush(final?: boolean): Op[] {
        if (this.failure) throw this.failure;
        const out = super.flush(final);
        return this.twinArray(out.map((op) => this.twinOp(op))) as Op[];
    }
    override apply(ops: readonly Op[]): void {
        if (this.failure) throw this.failure;
        super.apply(ops);
        return this.applyReturn as void;
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        this.failure = null;
        this.dropped.push(...marksOf(this.pendingOps()));
        super.load(b);
        return this.loadReturn as void;
    }
    override digest(): string {
        return (this.digestValue ? this.digestValue() : super.digest()) as string;
    }
    onRefused(cb: (r: EditRefusal) => void): () => void {
        this.refusedCbs.add(cb);
        return () => this.refusedCbs.delete(cb);
    }
}

/** the marks of plain values; a poisoned twin is known by its identity and never read here */
const twinMark = new WeakMap<object, string>();
function marksOf(ops: unknown): string[] {
    const out: string[] = [];
    if (!Array.isArray(ops)) return out;
    for (const op of ops) {
        if (op !== null && typeof op === 'object' && twinMark.has(op)) {
            out.push(twinMark.get(op)!);
            continue;
        }
        let text = '';
        try {
            text = JSON.stringify(op) ?? '';
        } catch {
            continue;
        }
        for (const m of text.matchAll(/"(m_[A-Za-z0-9_]+)"/g)) out.push(m[1]!);
    }
    return out;
}

export const VALUES = ['op', 'captured op', 'flush array', 'captured array', 'failure', 'digest', 'load result', 'apply result', 'refusal', 'options', 'wire', 'token result', 'schedule result'] as const;
export type Value = (typeof VALUES)[number];
export const PATHS = ['send', 'split', 'buffered', 'in flight', 'catch-up', 'close', 'resync', 'stop', 'captured', 'close failing', 'check', 'refused', 'renew'] as const;
export type Path = (typeof PATHS)[number];
/** where each value meets the session */
export const CASES: readonly [Value, Path][] = [
    ['op', 'send'], ['op', 'split'], ['op', 'buffered'], ['op', 'in flight'], ['op', 'catch-up'], ['op', 'close'], ['op', 'resync'], ['op', 'stop'],
    ['captured op', 'captured'], ['captured op', 'close failing'],
    ['flush array', 'send'], ['flush array', 'buffered'],
    ['captured array', 'captured'], ['captured array', 'close failing'],
    ['failure', 'captured'], ['failure', 'close failing'],
    ['digest', 'check'],
    ['load result', 'resync'], ['load result', 'captured'],
    ['apply result', 'buffered'],
    ['refusal', 'refused'],
    ['options', 'send'], ['options', 'catch-up'], ['options', 'renew'],
    ['wire', 'send'], ['wire', 'catch-up'],
    ['token result', 'send'],
    ['schedule result', 'send'],
];

export interface RunResult {
    escapes: Escapes;
    table: string[];
    inv10: string[];
    replica: string[];
    stuck: string | null;
    /** reads of the poisoned value, and how many of them threw */
    reads: number;
    thrown: number;
    phase: string;
    constructorThrew: boolean;
}

/** 07 §4, REQ-C6: the changes of phase the table allows (`closed` from anywhere) */
const ALLOWED = new Set(['connecting>live', 'live>offline', 'live>resyncing', 'resyncing>live', 'resyncing>offline', 'offline>live', 'offline>resyncing']);

interface Internals {
    hellos: number;
    opened: boolean;
    loaded: boolean;
    catchup: unknown;
}

export async function runOne(value: Value, path: Path, seed: number, mode: Mode, failAt: number): Promise<RunResult> {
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
        return await runInner(value, path, seed, mode, failAt, escapes);
    } finally {
        for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
        process.removeListener('unhandledRejection', onUnhandled);
        process.removeListener('uncaughtException', onUncaught);
        for (const l of savedR) process.on('unhandledRejection', l as never);
        for (const l of savedU) process.on('uncaughtException', l as never);
    }
}

async function runInner(value: Value, path: Path, seed: number, mode: Mode, failAt: number, escapes: Escapes): Promise<RunResult> {
    const rng: Rng = seeded(seed * 104729 + VALUES.indexOf(value) * 389 + PATHS.indexOf(path) * 31);
    const p: Poison = { reads: 0, failAt, mode, thrown: 0 };
    const clock = new GuardedClock(escapes);
    const storage = new Recording();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => genBook(seeded(seed)), now: () => clock.t, room: { limits: { SNAPSHOT_EVERY: 4 } } });
    const net = new Net(hub);
    const editor = new TwinEditor(emptyBook());
    const reports: Lost[] = [];
    const resyncs: { reason: string; detail?: string }[] = [];
    const table: string[] = [];
    let stopped = 0;
    /** REQ-C71: the error events CAPTURE_FAILED, which tell the host of what the session could not take */
    let told = 0;
    /** REQ-C64 (1): start() threw what the first connect did (a Wire that cannot be read), and the session is as before */
    let startThrew = false;
    let closedByWorld = false;
    let n = 0;
    const taken: string[] = [];
    let session: SessionType | undefined;
    /** the poisoned value is in the world only until the script is done: what is made afterwards is honest */
    let poisoning = true;

    /** the marks of the edits inside the value under test: only these may go unreported, and only as REQ-C69 point 1 says */
    const involved = new Set<string>();
    // what the editor hands over: the value under test poisoned, everything else plain
    const twin = (x: unknown, mark?: string, deep = true): unknown => {
        const t = poisoned(x, p, deep);
        if (mark && t !== null && typeof t === 'object') twinMark.set(t, mark);
        if (mark) involved.add(mark);
        return t;
    };
    /** the op of the next edit that is the value under test */
    let poisonNext = false;
    let lastMark = '';
    if (value === 'op' || value === 'captured op') {
        editor.twinOp = (op) => {
            if (!poisoning || !poisonNext) return op;
            // the edit's own mark (`m_3`, not the `m_3_b` of its second cell, which JSON may put first)
            const mark = marksOf([op]).find((m) => /^m_\d+$/.test(m)) ?? '';
            if (mark !== lastMark) return op;
            return twin(op, mark);
        };
    }
    const inside = (a: unknown) => {
        for (const m of marksOf(a)) involved.add(m);
    };
    if (value === 'flush array') editor.twinArray = (a) => (poisoning && (a as unknown[]).length ? (inside(a), twin(a)) : a);
    if (value === 'captured array') editor.twinCaptured = (a) => (poisoning ? (inside(a), twin(a)) : a);
    if (value === 'failure') editor.twinFailure = (f) => (poisoning ? (inside((f as { captured: unknown }).captured), twin(f)) : f);
    if (value === 'digest') editor.digestValue = () => (poisoning ? twin({ digest: 'not a string' }) : ModelEditor.prototype.digest.call(editor));
    if (value === 'load result') editor.loadReturn = twin({ then: undefined, value: 1 });
    if (value === 'apply result') editor.applyReturn = twin({ then: undefined, value: 1 });

    const internals = (): Internals => session as unknown as Internals;
    const checkTable = (where: string) => {
        const s = session;
        if (!s || table.length >= 5) return;
        const i = internals();
        const ph = s.phase;
        if (ph === 'live' && i.hellos > 0) table.push(`${where}: live with ${i.hellos} hello(s) unanswered`);
        if (ph === 'live' && (!i.opened || !i.loaded)) table.push(`${where}: live, opened ${i.opened}, loaded ${i.loaded}`);
        if (i.catchup !== null && ph !== 'offline') table.push(`${where}: a catch-up unfinished in phase ${ph}`);
    };

    // the transport: handlers guarded (what escapes is counted); the Wire, for that value, poisoned
    const inner = net.connector('a');
    const guard = (where: string, fn: (...a: unknown[]) => void) => (...a: unknown[]) => {
        try {
            fn(...a);
        } catch (e) {
            escapes.sync.push(`${where} handler: ${shown(e)}`);
        }
    };
    const connect: Connect = (h: WireHandlers): Wire => {
        const w = inner({ open: guard('open', () => h.open()), message: guard('message', (raw) => h.message(raw)), close: guard('close', () => h.close()) });
        const plain = { send: (raw: string) => w.send(raw), close: () => w.close() };
        return (value === 'wire' && poisoning ? twin(plain, undefined, false) : plain) as Wire;
    };
    const tasks: (() => void)[] = [];
    let keys = 0;
    const plainOpts: SessionOptions = {
        unit: 'doc',
        editor,
        connect,
        clock,
        token: () => (value === 'token result' && poisoning ? (twin({ token: 't' }) as unknown as string) : 'token'),
        random: () => 0.5,
        schedule: (fn) => {
            tasks.push(fn);
            return (value === 'schedule result' && poisoning ? twin({ then: undefined }) : undefined) as void;
        },
        newKey: () => `a.${seed}.${keys++}`,
        firstSeq: () => keys * 1000,
        ...(path === 'split' ? { limits: { MAX_CELLS_PER_CHANGESET: 2 } } : {}),
    };
    try {
        session = new Session(value === 'options' ? (twin(plainOpts, undefined, false) as SessionOptions) : plainOpts);
    } catch (e) {
        // the caller of `new Session` is told: a stated outcome (07 REQ-C43, REQ-C66)
        if (!(value === 'options' || value === 'token result')) escapes.sync.push(`constructor: ${shown(e)}`);
        return { escapes, table, inv10: [], replica: [], stuck: null, reads: p.reads, thrown: p.thrown, phase: 'constructor threw', constructorThrew: true };
    }
    const s = session;
    let last = s.phase as string;
    s.on('phase', (ph) => {
        if (last !== 'closed' && ph !== 'closed' && !ALLOWED.has(`${last}>${ph}`) && table.length < 5) table.push(`phase ${last} -> ${ph}, which 07 §4 does not have`);
        last = ph;
        checkTable(`event phase ${ph}`);
    });
    s.on('resync', (i) => {
        resyncs.push({ reason: i.reason, ...(i.detail !== undefined ? { detail: i.detail } : {}) });
        reports.push({ discarded: i.discarded, uncertain: i.uncertain });
        checkTable('event resync');
    });
    s.on('error', (i) => {
        if (i.code === 'CAPTURE_FAILED') told++;
    });
    s.on('stopped', (i) => {
        stopped++;
        reports.push({ discarded: i.discarded, uncertain: i.uncertain });
    });
    s.on('commit', () => checkTable('event commit'));

    // a healthy peer: remote entries
    const peerEditor = new ModelEditor(emptyBook());
    const peerTasks: (() => void)[] = [];
    const peer = new Session({ unit: 'doc', editor: peerEditor, connect: net.connector('b'), clock, random: () => 0.5, schedule: (fn) => peerTasks.push(fn), newKey: () => `b.${seed}`, firstSeq: () => 0 });

    /** a public method of the session called by the world (the host): it must not throw (REQ-C68) */
    const act = (what: string, fn: () => void) => {
        try {
            fn();
        } catch (e) {
            escapes.sync.push(`${what}() threw: ${shown(e)}`);
        }
    };
    const runTasks = () => {
        for (let k = 0; k < 50 && (tasks.length || peerTasks.length); k++) {
            for (const t of [...tasks.splice(0), ...peerTasks.splice(0)]) {
                try {
                    t();
                } catch (e) {
                    escapes.sync.push(`scheduled task: ${shown(e)}`);
                }
            }
        }
    };
    const settle = async () => {
        runTasks();
        try {
            await net.settle();
        } catch (e) {
            escapes.sync.push(`net: ${shown(e)}`);
        }
        runTasks();
        checkTable('step');
    };
    const advance = async (ms: number) => {
        try {
            clock.advance(ms);
        } catch (e) {
            escapes.sync.push(`clock: ${shown(e)}`);
        }
        await settle();
    };
    const link = (name = 'a'): Link | undefined => net.live(name)[0];
    const upAll = async (l: Link | undefined) => {
        if (!l) return;
        while (await net.stepUp(l));
    };
    /** an edit of the user's: `poison` makes its op the value under test (for the op values) */
    const edit = (poison = false): string => {
        const tag = `m_${n++}`;
        const r0 = rng.int(0, 2);
        const c0 = rng.int(0, 2);
        const big = path === 'split' && poison;
        const op = (big
            ? { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: tag, t: 1 } }, 1: { c: { v: `${tag}_b`, t: 1 } } }, 1: { 0: { c: { v: `${tag}_c`, t: 1 } }, 1: { c: { v: `${tag}_d`, t: 1 } } }, 2: { 2: { c: { v: `${tag}_e`, t: 1 } } } } }
            : rng.int(0, 1) === 0
                ? { t: 'cells.set', sheet: 's1', cells: { [r0]: { [c0]: { c: { v: tag, t: 1 } }, [(c0 + 1) % 3]: { c: { v: `${tag}_b`, t: 1 } } } } }
                : { t: 'cells.set', sheet: 's1', cells: { [r0]: { [c0]: { c: { v: tag, t: 1 } } } } }) as unknown as Op;
        poisonNext = poison;
        lastMark = tag;
        try {
            if (editor.local(op) === null) taken.push(tag);
        } catch (e) {
            escapes.sync.push(`editor.local: ${shown(e)}`);
        }
        return tag;
    };
    const peerEdit = () => {
        peerEditor.local({ t: 'cells.set', sheet: 's1', cells: { [rng.int(0, 2)]: { [rng.int(0, 2)]: { c: { v: `p_${n++}`, t: 1 } } } } } as unknown as Op);
        peer.pump();
    };
    const inject = (raw: string) => link()?.down.push({ kind: 'frame', raw });

    peer.start();
    try {
        s.start();
    } catch (e) {
        // REQ-C64 (1): the first connect gave no Wire the session can read: start() throws to its caller, which may call
        // it again; a stated outcome for the Wire only
        if (value === 'wire') startThrew = true;
        else escapes.sync.push(`start() threw: ${shown(e)}`);
    }
    await settle();

    const isOp = value === 'op' || value === 'captured op';
    // ---- the path ----
    switch (path) {
        case 'send':
        case 'split': {
            edit(isOp);
            act('pump', () => s.pump());
            await settle();
            break;
        }
        case 'buffered': {
            edit();
            act('pump', () => s.pump());
            edit(isOp);
            act('pump', () => s.pump());
            peerEdit();
            runTasks();
            // the peer's changeset first: its entry reaches the session while one changeset is in flight and one buffered
            await upAll(link('b'));
            await settle();
            break;
        }
        case 'in flight': {
            edit(isOp);
            act('pump', () => s.pump());
            peerEdit();
            runTasks();
            await upAll(link('b'));
            await settle();
            break;
        }
        case 'catch-up': {
            edit(isOp);
            act('pump', () => s.pump());
            // the changeset is lost with the connection; the peer commits meanwhile; the session comes back with `have`
            const l = link();
            if (l) await net.cut(l);
            peerEdit();
            await settle();
            await advance(1000);
            await advance(1000);
            break;
        }
        case 'close': {
            const l = link();
            if (l) await net.cut(l);
            edit(isOp);
            act('pump', () => s.pump());
            closedByWorld = true;
            act('close', () => void reports.push(s.close()));
            break;
        }
        case 'resync': {
            // one changeset in flight, the value under test buffered behind it, and a frame the session cannot read:
            // a snapshot welcome reports the buffer
            edit();
            act('pump', () => s.pump());
            edit(isOp);
            act('pump', () => s.pump());
            inject('{"type":"no such frame"}');
            await settle();
            break;
        }
        case 'stop': {
            edit();
            act('pump', () => s.pump());
            edit(isOp);
            act('pump', () => s.pump());
            inject(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'the token expired', fatal: true }));
            await settle();
            break;
        }
        case 'captured': {
            edit(isOp);
            editor.fail();
            act('pump', () => s.pump());
            await settle();
            break;
        }
        case 'close failing': {
            edit(isOp);
            editor.fail();
            closedByWorld = true;
            act('close', () => void reports.push(s.close()));
            break;
        }
        case 'check': {
            edit();
            act('pump', () => s.pump());
            await settle();
            // a ping with the revision: the room answers with its digest, which the session compares with the editor's
            await advance(16_000);
            await advance(16_000);
            break;
        }
        case 'refused': {
            for (const cb of [...editor.refusedCbs]) {
                try {
                    cb(twin({ reason: 'too many rows', op: { t: 'rows.insert', sheet: 's1', at: 0, n: 1 } }) as EditRefusal);
                } catch (e) {
                    escapes.sync.push(`onRefused callback: ${shown(e)}`);
                }
            }
            await settle();
            break;
        }
        case 'renew': {
            edit();
            act('pump', () => s.pump());
            inject(JSON.stringify({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false }));
            await settle();
            await advance(1000);
            await advance(1000);
            break;
        }
    }
    await settle();
    // ---- the value is gone from the world: an honest edit after it, and time ----
    poisoning = false;
    poisonNext = false;
    editor.digestValue = null;
    editor.loadReturn = undefined;
    editor.applyReturn = undefined;
    // the host calls start() again after it threw (REQ-C64 (1), REQ-C30 point 2)
    if (startThrew) act('start', () => s.start());
    if (s.phase !== 'closed') {
        edit();
        act('pump', () => s.pump());
    }
    for (let t = 0; t < HEAL_FOR; t += 1000) {
        await advance(1000);
        if (t > 30_000 && (s.settled || s.phase === 'closed') && peer.settled) break;
    }
    await settle();
    const phase = s.phase;
    let stuck: string | null = null;
    if (!(s.settled || (phase === 'closed' && (stopped > 0 || closedByWorld)))) stuck = `phase ${phase}, settled ${s.settled}, stopped events ${stopped}`;
    const replica: string[] = [];
    if (s.settled) {
        const room = await hub.peek('doc');
        if (room && (s.revision !== room.head || editor.digest() !== room.digest())) replica.push(`settled at revision ${s.revision}, the room at ${room.head}`);
    }
    act('close', () => void reports.push(s.close()));
    peer.close();
    await settle();

    const hist = new Map<string, number>();
    for (const e of storage.appended) for (const m of marksOf(e.ops)) hist.set(m, (hist.get(m) ?? 0) + 1);
    const disc = new Map<string, number>();
    const unc = new Map<string, number>();
    for (const l of reports) {
        for (const m of marksOf(l.discarded)) disc.set(m, (disc.get(m) ?? 0) + 1);
        for (const m of marksOf(l.uncertain)) unc.set(m, (unc.get(m) ?? 0) + 1);
    }
    const dropped = new Set(editor.dropped);
    // REQ-C42, REQ-C69 point 1, REQ-C71: an edit inside the value under test that the session could not read (it failed
    // while the session took it) is no operation the session holds: dropped, and the host is told so (an error event
    // CAPTURE_FAILED; the failed flush's `capture-failed` resync, when one comes, says it too)
    const unread = p.thrown > 0 && (told > 0 || resyncs.some((r) => r.reason === 'capture-failed'));
    const inv10: string[] = [];
    for (const m of taken) {
        const h = hist.get(m) ?? 0;
        const d = disc.get(m) ?? 0;
        const u = unc.get(m) ?? 0;
        if (h + d + u === 0 && (dropped.has(m) || (unread && involved.has(m)))) continue;
        const ok = h > 1 ? false : h === 1 ? d === 0 && u <= 1 : d + u === 1;
        if (!ok) inv10.push(`${m}: history ${h}, discarded ${d}, uncertain ${u}`);
    }
    return { escapes, table, inv10, replica, stuck, reads: p.reads, thrown: p.thrown, phase, constructorThrew: false };
}

/** what one run broke, one line per property (the letter first) */
export function failuresOf(what: string, r: RunResult): string[] {
    const out: string[] = [];
    const all = [...r.escapes.sync, ...r.escapes.unhandled.map((x) => `unhandled rejection: ${x}`), ...r.escapes.uncaught.map((x) => `uncaught: ${x}`)];
    if (all.length) out.push(`E ${what}: ${all.slice(0, 2).join(' | ')}${all.length > 2 ? ` (+${all.length - 2})` : ''}`);
    if (r.table.length) out.push(`T ${what}: ${r.table.slice(0, 2).join(' | ')}`);
    if (r.inv10.length) out.push(`H ${what}: ${r.inv10.slice(0, 2).join(' | ')}`);
    if (r.replica.length) out.push(`C ${what}: ${r.replica.slice(0, 2).join(' | ')}`);
    if (r.stuck) out.push(`P ${what}: ${r.stuck}`);
    return out;
}

describe('R12P-B4: a value the session accepted fails on its n-th read (07 REQ-C65, REQ-C68, REQ-C69; 08 INV-10; 07 §4)', () => {
    for (const [value, path] of CASES) {
        it(`${value} / ${path}: every read the value meets, failing from it on and failing once`, async () => {
            const failures: string[] = [];
            let runs = 0;
            let most = 0;
            for (let seed = 1; seed <= SEEDS; seed++) {
                // the counting run: the value never fails
                const count = await runOne(value, path, seed, 'from', Infinity);
                failures.push(...failuresOf(`${value} / ${path} (seed ${seed}, never failing)`, count));
                const reads = count.reads;
                most = Math.max(most, reads);
                for (const mode of ['from', 'once'] as const) {
                    for (let at = 1; at <= reads; at++) {
                        runs++;
                        const r = await runOne(value, path, seed, mode, at);
                        failures.push(...failuresOf(`${value} / ${path} (seed ${seed}, read ${at} of ${reads} fails ${mode === 'from' ? 'from then on' : 'once'})`, r));
                    }
                }
            }
            const kinds = { E: 0, T: 0, H: 0, C: 0, P: 0 };
            for (const f of failures) kinds[f[0] as keyof typeof kinds]++;
            const line = `readfail ${value} / ${path}: ${runs} runs (at most ${most} reads), failed E ${kinds.E}, T ${kinds.T}, H ${kinds.H}, C ${kinds.C}, P ${kinds.P}`;
            console.log(`${line}${failures.length ? `\n  ${failures.slice(0, 8).join('\n  ')}` : ''}`);
            if (process.env.HOSTILE_OUT) appendFileSync(process.env.HOSTILE_OUT, `${line}\n${failures.map((f) => `  ${f}\n`).join('')}`);
            expect(failures, failures.slice(0, 5).join('\n')).toEqual([]);
        }, 1_800_000);
    }
});
