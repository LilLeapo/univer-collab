/**
 * Round 11 of the protocol review, the session's side: the hostile-caller harness of round 10
 * (`session.hostile.r10.test.ts`) gets a re-entrancy dimension (record docs/reviews/2026-12-09-r11-triage-protocol.md,
 * R11P-B1; the brief's "re-entrancy as a property").
 *
 * Every place where the session hands control to code of the caller's may call a public method of the session (07
 * §1.2: `pump()`, `close()`, `setPresence()`, `start()`, `tick()`), synchronously, before or after doing its own work:
 * - every event the session emits (`phase`, `resync`, `ready`, `error`, `stopped`, `commit`, `presence`, `refused`);
 * - every call to the editor: `flush()`, `flush(true)`, `load`, `apply`, `digest`;
 * - every call to its options: `token`, `connect`, `random`, `schedule`, `newKey`, `firstSeq`, and the two methods of
 *   the transport's `Wire`, `send` and `close`.
 * A sixth "method" stands for a transport that delivers at once (07 REQ-C58): the frame the network holds next for the
 * session is handed to it there and then (`deliver`).
 * Half the worlds have an editor that fails now and then as 04 REQ-AD59 has it: sticky until the next `load`, every
 * `flush` and `apply` throwing the same object, whose `captured` is what it had taken and not handed out.
 *
 * Properties, checked after every event the session emits and after every step of the world:
 * - T: the phase table of 07 §4 (REQ-C6): every change of phase is one of the table's rows, and in every state
 *   `hellos > 0` means the phase is not `live`, `live` means `opened` and `loaded`, and an unfinished catch-up means
 *   `offline`;
 * - I: 08 INV-10: every local edit is committed or reported, exactly once, never both;
 * - C: INV-C1 for a settled session: once nothing is on its way, the session is settled and the editor holds nothing
 *   it has not handed over, its revision is the room's and its replica the room's state;
 * - E: no exception escapes into the transport's handlers, a timer, the editor or the event loop, and no public method
 *   throws to the code that called it re-entrantly;
 * - P: once the callers behave (after HEAL_AT), the session makes progress (settled) or is in a terminal state
 *   (`closed`: by a `close()` of the caller's, or a fatal error with its `stopped` event).
 *
 * Size: HOSTILE_SEEDS seeds per case (default 1); a case is (entry point x method x editor). Coverage: every
 * (entry, method, editor) must be acted out in at least one of the seeds.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Connect, EditRefusal, Lost, Session as SessionType, SessionEvents, Wire, WireHandlers } from '../src/index';
import type { Storage, StoredSnapshot } from '../../server/src/index';
import type { Link } from '../../testkit/src/net';
import type { Rng } from '../../testkit/src/rng';
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { pick, seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const SEEDS = Number(process.env.HOSTILE_SEEDS ?? 1);
/** re-entrant calls and new failures of the editor only before this */
const HEAL_AT = 60_000;
const EDITS_UNTIL = 120_000;
const END_AT = 15 * 60_000;
const LOOP_AT = 5000;

export const EVENTS = ['phase', 'resync', 'ready', 'error', 'stopped', 'commit', 'presence', 'refused'] as const;
export const EDITOR_CALLS = ['flush', 'flushFinal', 'load', 'apply', 'digest'] as const;
export const OPTION_CALLS = ['token', 'connect', 'random', 'schedule', 'newKey', 'firstSeq', 'send', 'wireClose'] as const;
export type EntryPoint = (typeof EVENTS)[number] | (typeof EDITOR_CALLS)[number] | (typeof OPTION_CALLS)[number];
export const ENTRIES: readonly EntryPoint[] = [...EVENTS, ...EDITOR_CALLS, ...OPTION_CALLS];
/** the entry points with a before and an after (the others are called once, before the session goes on) */
const TWO_SIDED = new Set<EntryPoint>(['flush', 'flushFinal', 'load', 'apply', 'digest', 'connect', 'schedule', 'send', 'wireClose']);
export type Method = 'pump' | 'close' | 'setPresence' | 'start' | 'tick' | 'deliver';
export const METHODS: readonly Method[] = ['pump', 'close', 'setPresence', 'start', 'tick', 'deliver'];

const marksOf = (ops: unknown): string[] => {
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

/**
 * A ModelEditor that calls `hook` at the start and at the end of each of the five methods, and that fails as 04 REQ-AD59
 * has it when told to (`fail`): what it had taken and not handed out goes into `captured`, and every `flush` and `apply`
 * throws that same object until the next `load`.
 */
class ReentryEditor extends ModelEditor {
    failure: Error | null = null;
    hook: ((where: EntryPoint, when: 'pre' | 'post') => void) | null = null;
    readonly refusedCbs = new Set<(r: EditRefusal) => void>();
    /** marks a load dropped from what the editor had not handed out (its own loss, 04 LIM-AD13) */
    readonly dropped: string[] = [];
    private pendingOps(): Op[] {
        return (this as unknown as { pending: Op[] }).pending;
    }
    get holds(): number {
        return this.pendingOps().length;
    }
    fail(): void {
        if (this.failure) return;
        const taken = ModelEditor.prototype.flush.call(this);
        this.failure = Object.assign(new Error('the editor could not capture'), { captured: taken });
    }
    override flush(final?: boolean): Op[] {
        const where: EntryPoint = final ? 'flushFinal' : 'flush';
        this.hook?.(where, 'pre');
        if (this.failure) throw this.failure;
        const out = super.flush(final);
        this.hook?.(where, 'post');
        return out;
    }
    override apply(ops: readonly Op[]): void {
        this.hook?.('apply', 'pre');
        if (this.failure) throw this.failure;
        super.apply(ops);
        this.hook?.('apply', 'post');
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        this.hook?.('load', 'pre');
        this.failure = null;
        this.dropped.push(...marksOf(this.pendingOps()));
        super.load(b);
        this.hook?.('load', 'post');
    }
    override digest(): string {
        this.hook?.('digest', 'pre');
        const d = super.digest();
        this.hook?.('digest', 'post');
        return d;
    }
    onRefused(cb: (r: EditRefusal) => void): () => void {
        this.refusedCbs.add(cb);
        return () => this.refusedCbs.delete(cb);
    }
}

export interface CaseResult {
    escapes: Escapes;
    /** T: the phase table broken (the first few) */
    table: string[];
    inv10: string[];
    /** C: a settled session whose replica is not the room's */
    replica: string[];
    lostAcked: string[];
    stuck: string | null;
    /** P: the session went on calling back with the clock standing still (a loop the harness cut off) */
    loop: string | null;
    /** re-entrant calls made */
    acted: number;
    phase: string;
}

/** 07 §4, REQ-C6: the changes of phase the table allows (`closed` from anywhere) */
const ALLOWED = new Set(['connecting>live', 'live>offline', 'live>resyncing', 'resyncing>live', 'resyncing>offline', 'offline>live', 'offline>resyncing']);

interface Internals {
    hellos: number;
    opened: boolean;
    loaded: boolean;
    catchup: unknown;
    started: boolean;
}

export async function runCase(entry: EntryPoint, method: Method, failing: boolean, seed: number): Promise<CaseResult> {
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
        return await runCaseInner(entry, method, failing, seed, escapes);
    } finally {
        for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
        process.removeListener('unhandledRejection', onUnhandled);
        process.removeListener('uncaughtException', onUncaught);
        for (const l of savedR) process.on('unhandledRejection', l as never);
        for (const l of savedU) process.on('uncaughtException', l as never);
    }
}

async function runCaseInner(entry: EntryPoint, method: Method, failing: boolean, seed: number, escapes: Escapes): Promise<CaseResult> {
    const rng: Rng = seeded(seed * 7919 + ENTRIES.indexOf(entry) * 131 + METHODS.indexOf(method) * 17 + (failing ? 5 : 0));
    const clock = new GuardedClock(escapes);
    const storage = new Recording();
    // a check (a digest for the session to compare, REQ-C17) every few entries
    const hub = new Hub({ anonymousWriters: true, storage, create: () => genBook(seeded(seed)), now: () => clock.t, room: { limits: { SNAPSHOT_EVERY: 4 } } });
    const net = new Net(hub);
    const tasks: (() => void)[] = [];
    const editor = new ReentryEditor(emptyBook());
    const reports: Lost[] = [];
    const acked: string[] = [];
    const table: string[] = [];
    let stopped = 0;
    let closedByCaller = false;
    let acted = 0;
    let depth = 0;
    /** calls of the entry point at one instant of the clock: past LOOP_AT the session is in a loop, and the harness stops re-entering */
    let at = -1;
    let atCalls = 0;
    let loop: string | null = null;
    // `close` is made once, at one of the first calls of the entry point (`ready` and `stopped` come once a world)
    const closeAt = entry === 'ready' || entry === 'stopped' ? 1 : rng.int(1, 2);
    let calls = 0;
    let presenceN = 0;
    let session: SessionType | undefined;

    const internals = (): Internals => session as unknown as Internals;
    const checkTable = (where: string) => {
        const s = session;
        if (!s || table.length >= 5) return;
        const i = internals();
        const p = s.phase;
        if (p === 'live' && i.hellos > 0) table.push(`${where}: live with ${i.hellos} hello(s) unanswered`);
        if (p === 'live' && (!i.opened || !i.loaded)) table.push(`${where}: live, opened ${i.opened}, loaded ${i.loaded}`);
        if (i.catchup !== null && p !== 'offline') table.push(`${where}: a catch-up unfinished in phase ${p}`);
    };
    const link = (): Link | undefined => net.live('a')[0];

    /** the re-entrant call itself */
    const call = (where: string) => {
        const s = session;
        if (!s) return;
        acted++;
        try {
            switch (method) {
                case 'pump':
                    s.pump();
                    break;
                case 'close':
                    closedByCaller = true;
                    reports.push(s.close());
                    break;
                case 'setPresence':
                    s.setPresence({ n: presenceN++ });
                    break;
                case 'start':
                    s.start();
                    break;
                case 'tick':
                    s.tick();
                    break;
                case 'deliver': {
                    const l = link();
                    const ev = l?.down.find((d) => d.kind === 'frame');
                    if (l && ev && ev.kind === 'frame') {
                        l.down.splice(l.down.indexOf(ev), 1);
                        l.seen.down.push(ev.raw);
                        l.handlers.message(ev.raw);
                    }
                    break;
                }
            }
        } catch (e) {
            escapes.sync.push(`${method}() called from ${where} threw: ${shown(e)}`);
        }
    };
    /** at `where`, before (`pre`) or after (`post`) its own work: the method, now and then, while the callers misbehave */
    const reenter = (where: EntryPoint, when: 'pre' | 'post') => {
        if (where !== entry || !session || clock.t >= HEAL_AT || depth > 1 || loop) return;
        if (clock.t !== at) {
            at = clock.t;
            atCalls = 0;
        }
        if (++atCalls > LOOP_AT) {
            loop = `more than ${LOOP_AT} calls of ${where} at t=${clock.t}, the clock standing still`;
            return;
        }
        if (method === 'close') {
            if (closedByCaller || ++calls !== closeAt) return;
        } else if (TWO_SIDED.has(where) && (when === 'pre') !== (rng.int(0, 1) === 0)) return;
        depth++;
        try {
            call(`${where} (${when})`);
        } finally {
            depth--;
        }
    };
    editor.hook = reenter;

    // the transport: handlers guarded (what escapes is counted), the Wire's methods may re-enter
    const inner = net.connector('a');
    const guard = (where: string, fn: (...a: unknown[]) => void) => (...a: unknown[]) => {
        try {
            fn(...a);
        } catch (e) {
            escapes.sync.push(`${where} handler: ${shown(e)}`);
        }
    };
    const connect: Connect = (h: WireHandlers): Wire => {
        reenter('connect', 'pre');
        const w = inner({ open: guard('open', () => h.open()), message: guard('message', (raw) => h.message(raw)), close: guard('close', () => h.close()) });
        reenter('connect', 'post');
        return {
            send: (raw) => {
                reenter('send', 'pre');
                w.send(raw);
                reenter('send', 'post');
            },
            close: () => {
                reenter('wireClose', 'pre');
                w.close();
                reenter('wireClose', 'post');
            },
        };
    };
    let keys = 0;
    try {
        session = new Session({
            unit: 'doc',
            editor,
            connect,
            clock,
            token: () => {
                reenter('token', 'pre');
                return 'token';
            },
            random: () => {
                reenter('random', 'pre');
                return 0.5;
            },
            schedule: (fn) => {
                reenter('schedule', 'pre');
                tasks.push(fn);
                reenter('schedule', 'post');
            },
            newKey: () => {
                reenter('newKey', 'pre');
                return `a.${seed}.${keys++}`;
            },
            firstSeq: () => {
                reenter('firstSeq', 'pre');
                return keys * 1000;
            },
        });
    } catch (e) {
        escapes.sync.push(`constructor: ${shown(e)}`);
        return { escapes, table, inv10: [], replica: [], lostAcked: [], stuck: null, loop, acted, phase: 'constructor threw' };
    }
    const s = session;
    // first the checks (they see the state the event was emitted in), then the re-entrant listeners
    let last = s.phase as string;
    s.on('phase', (p) => {
        if (last !== 'closed' && p !== 'closed' && !ALLOWED.has(`${last}>${p}`) && table.length < 5) table.push(`phase ${last} -> ${p}, which 07 §4 does not have`);
        last = p;
    });
    for (const ev of EVENTS) s.on(ev, (() => checkTable(`event ${ev}`)) as SessionEvents[typeof ev]);
    s.on('resync', (i) => void reports.push({ discarded: i.discarded, uncertain: i.uncertain }));
    s.on('stopped', (i) => {
        stopped++;
        reports.push({ discarded: i.discarded, uncertain: i.uncertain });
    });
    s.on('commit', (c) => {
        if (c.own) acked.push(...marksOf(c.ops));
    });
    for (const ev of EVENTS) s.on(ev, (() => reenter(ev, 'pre')) as SessionEvents[typeof ev]);

    // a healthy peer: remote entries (apply), presence, digests through the room's checks
    const peerEditor = new ModelEditor(emptyBook());
    const peerTasks: (() => void)[] = [];
    const peer = new Session({ unit: 'doc', editor: peerEditor, connect: net.connector('b'), clock, random: () => 0.5, schedule: (fn) => peerTasks.push(fn), newKey: () => `b.${seed}`, firstSeq: () => 0 });
    peer.start();
    try {
        s.start();
    } catch (e) {
        escapes.sync.push(`start: ${shown(e)}`);
    }

    let n = 0;
    const taken = new Set<string>();
    const replica: string[] = [];
    const step = async () => {
        for (let k = 0; k < 50 && (tasks.length || peerTasks.length); k++) {
            for (const t of [...tasks.splice(0), ...peerTasks.splice(0)]) {
                try {
                    t();
                } catch (e) {
                    escapes.sync.push(`scheduled task: ${shown(e)}`);
                }
            }
        }
        try {
            await net.settle();
        } catch (e) {
            escapes.sync.push(`net: ${shown(e)}`);
        }
        checkTable('step');
    };
    /** C: everything delivered and handled, the session settled, the editor holding nothing: the room's state */
    const checkReplica = async (where: string) => {
        if (replica.length >= 3 || !s.settled || editor.holds > 0 || tasks.length > 0 || link()?.down.length || link()?.up.length) return;
        const room = await hub.peek('doc');
        if (!room) return;
        if (s.revision !== room.head || editor.digest() !== room.digest()) replica.push(`${where}: settled at revision ${s.revision}, the room at ${room.head}; digests ${editor.digest() === room.digest() ? 'equal' : 'differ'}`);
    };
    const hooked = () => {
        const h = editor.hook;
        editor.hook = null;
        return () => void (editor.hook = h);
    };

    const fatalAt = entry === 'stopped' ? rng.int(10_000, HEAL_AT - 5000) : -1;
    /** what the server (or a broken one) says now and then before HEAL_AT: each makes the session renew, reconnect or resync */
    const DISRUPT = [
        JSON.stringify({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false }),
        JSON.stringify({ type: 'error', code: 'PROTOCOL', msg: 'the server will not go on', fatal: false }),
        JSON.stringify({ type: 'error', code: 'UNAVAILABLE', msg: 'the server could not store', fatal: false }),
        '{"type":"no such frame"}',
    ];
    while (clock.t < END_AT) {
        const r = rng.int(0, 99);
        if (r < 35 && clock.t < EDITS_UNTIL && s.phase !== 'closed' && !editor.failure) {
            const tag = `m_${n++}`;
            const op = { t: 'cells.set', sheet: 's1', cells: { [rng.int(0, 2)]: { [rng.int(0, 2)]: { c: { v: tag, t: 1 } } } } } as unknown as Op;
            try {
                if (editor.local(op) === null) taken.add(tag);
            } catch (e) {
                escapes.sync.push(`editor.local: ${shown(e)}`);
            }
            // 04 REQ-AD59: a failure takes what the editor holds
            if (failing && clock.t < HEAL_AT && rng.int(0, 5) === 0) editor.fail();
        } else if (r < 45 && entry === 'refused' && clock.t < HEAL_AT && s.phase !== 'closed') {
            // an edit the editor refused before it happened (REQ-C47): no op, a `refused` event
            for (const cb of [...editor.refusedCbs]) cb({ reason: 'too many rows' });
        } else if (r < 52 && clock.t < EDITS_UNTIL) {
            peerEditor.local({ t: 'cells.set', sheet: 's1', cells: { [rng.int(0, 2)]: { [rng.int(0, 2)]: { c: { v: `p_${n++}`, t: 1 } } } } } as unknown as Op);
        } else if (r < 56 && clock.t < EDITS_UNTIL) {
            try {
                peer.setPresence({ at: clock.t });
            } catch (e) {
                escapes.sync.push(`peer.setPresence: ${shown(e)}`);
            }
        } else if (r < 60) {
            const l = link();
            if (l) await net.cut(l).catch((e: unknown) => void escapes.sync.push(`cut: ${shown(e)}`));
        }
        if (clock.t < HEAL_AT && s.phase !== 'closed' && rng.int(0, 5) === 0) link()?.down.push({ kind: 'frame', raw: entry === 'newKey' || entry === 'firstSeq' ? DISRUPT[0]! : pick(rng, DISRUPT) });
        // the fatal frame again on the next connection, if what came before it on this one dropped it
        const l = link();
        if (fatalAt >= 0 && clock.t >= fatalAt && s.phase !== 'closed' && l && !l.down.some((d) => d.kind === 'frame' && d.raw.includes('"AUTH"'))) {
            l.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'error', code: 'AUTH', msg: 'the token expired', fatal: true }) });
        }
        await step();
        const restore = hooked();
        await checkReplica(`t=${clock.t}`);
        restore();
        try {
            clock.advance(clock.t < HEAL_AT ? rng.int(50, 1500) : rng.int(50, 3000));
        } catch (e) {
            escapes.sync.push(`clock: ${shown(e)}`);
        }
        await step();
        if (clock.t > 180_000 && (s.settled || s.phase === 'closed') && peer.settled) break;
    }
    await step();
    editor.hook = null;
    const phase = s.phase;
    const settled = s.settled;
    let stuck: string | null = null;
    if (!(settled || (phase === 'closed' && (stopped > 0 || closedByCaller)))) stuck = `phase ${phase}, settled ${settled}, stopped events ${stopped}`;
    await checkReplica('at the end');
    try {
        reports.push(s.close());
    } catch (e) {
        escapes.sync.push(`close(): ${shown(e)}`);
    }
    peer.close();
    await step();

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
        if (!taken.has(m)) continue;
        const h = hist.get(m) ?? 0;
        const d = disc.get(m) ?? 0;
        const u = unc.get(m) ?? 0;
        // what an editor's load dropped of what it had not handed out is the editor's (04 LIM-AD13)
        if (h + d + u === 0 && dropped.has(m)) continue;
        const ok = h > 1 ? false : h === 1 ? d === 0 && u <= 1 : d + u === 1;
        if (!ok) inv10.push(`${m}: history ${h}, discarded ${d}, uncertain ${u}`);
    }
    const lostAcked = acked.filter((m) => !hist.has(m));
    return { escapes, table, inv10, replica, lostAcked, stuck, loop, acted, phase };
}

/** what one case broke, one line per property (the letter first) */
export function failuresOf(what: string, r: CaseResult): string[] {
    const out: string[] = [];
    const all = [...r.escapes.sync, ...r.escapes.unhandled.map((x) => `unhandled rejection: ${x}`), ...r.escapes.uncaught.map((x) => `uncaught: ${x}`)];
    if (all.length) out.push(`E ${what}: ${all.slice(0, 2).join(' | ')}${all.length > 2 ? ` (+${all.length - 2})` : ''}`);
    if (r.table.length) out.push(`T ${what}: ${r.table.slice(0, 2).join(' | ')}`);
    if (r.inv10.length) out.push(`I ${what}: ${r.inv10.slice(0, 2).join(' | ')}`);
    if (r.replica.length) out.push(`C ${what}: ${r.replica.slice(0, 2).join(' | ')}`);
    if (r.lostAcked.length) out.push(`A ${what}: ${r.lostAcked.join(', ')}`);
    if (r.stuck) out.push(`P ${what}: ${r.stuck}`);
    if (r.loop) out.push(`P ${what}: ${r.loop}`);
    return out;
}

describe('the session under re-entrant callers (07 §1.2, §4 REQ-C6, REQ-C68; 08 INV-10, INV-C1)', () => {
    for (const entry of ENTRIES) {
        it(`${entry}: every public method called from it, with a healthy and with a failing editor`, async () => {
            const failures: string[] = [];
            let cases = 0;
            const notActed: string[] = [];
            for (const method of METHODS) {
                for (const failing of [false, true]) {
                    let acted = 0;
                    for (let seed = 1; seed <= SEEDS; seed++) {
                        cases++;
                        const r = await runCase(entry, method, failing, seed);
                        acted += r.acted;
                        failures.push(...failuresOf(`${entry} -> ${method}() (${failing ? 'failing' : 'healthy'} editor, seed ${seed})`, r));
                    }
                    // coverage over all the seeds: the call was made at least once
                    if (acted === 0) notActed.push(`${method} (${failing ? 'failing' : 'healthy'})`);
                }
            }
            const kinds = { E: 0, T: 0, I: 0, C: 0, A: 0, P: 0 };
            for (const f of failures) kinds[f[0] as keyof typeof kinds]++;
            const line = `reentry ${entry}: ${cases} cases, failed E ${kinds.E}, T ${kinds.T}, I ${kinds.I}, C ${kinds.C}, A ${kinds.A}, P ${kinds.P}, never acted out: ${notActed.length ? notActed.join(', ') : 'none'}`;
            console.log(`${line}${failures.length ? `\n  ${failures.slice(0, 12).join('\n  ')}` : ''}`);
            if (process.env.HOSTILE_OUT) appendFileSync(process.env.HOSTILE_OUT, `${line}\n${failures.map((f) => `  ${f}\n`).join('')}`);
            expect(notActed, 'every method is called from this entry point in some seed').toEqual([]);
            expect(failures, failures.slice(0, 5).join('\n')).toEqual([]);
        });
    }
});
