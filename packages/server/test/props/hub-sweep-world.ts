/**
 * Worlds of many documents on one hub (06 §2.8 REQ-S44 point 4, REQ-S92, REQ-S102, REQ-S125, REQ-S126, REQ-S129,
 * REQ-S141, REQ-S206): which ledgers the sweep keeps, which rooms are kept, and who is let in while the kept rooms are
 * full. Each world returns the first invariant it saw broken (with its spec ids) and tallies of what came up.
 *
 * - `keptWorld`: 65 to 68 documents fail, their writers come back and leave, so that MAX_KEPT_ROOMS (64) rooms are kept
 *   and the later ones are unloaded, the kept ones staying (REQ-S102); then a reader and a writer of another document that
 *   is down and has no room come (REQ-S125: the reader is served; the writer is sent away before the load, or let in and
 *   not sent away to wait), and the hub is left quiet, the sweep looking now and then, until everything has expired
 *   (REQ-S44 point 4, REQ-S126, REQ-S141: every ledger goes, those set aside included, and every kept room is unloaded).
 * - `capWorld`: more than MAX_LEDGERS (1 024) documents without a room fail, some protected by REQ-S126; they store,
 *   connections come and go, probes are refused late with the mark, everything goes stale: after each step the ledgers,
 *   those set aside and the order are those of REQ-S141 point 2's sweep, written from the text (`SweepModel`).
 * - `heldBackWorld`: a document whose turn (REQ-S168) sends a writer away while it is up; its last member leaves, the
 *   release's flush stores a snapshot and the ledger goes: the room is kept for APPEND_WAITER_MS all the same (REQ-S206,
 *   REQ-S207), and the writer that comes back joins it without a load.
 */
import type { Rng } from '../../../testkit/src/rng';
import type { Entry } from '@univer-collab/protocol';
import type { AppendGuard, Identity, StoredSnapshot } from '../../src/index';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../src/index';
import { flushAll, helloFrame, submitFrame, wire, type Wire } from './hub-world';
import { inside } from './ledger-world';

const MAX_KEPT_ROOMS = 64;
const MAX_LEDGERS = 1024;
const SWEEP_STEPS = 32;

export interface SweepResult {
    bad: string | null;
    tally: Record<string, number>;
}

/** a memory storage that refuses the appends (and snapshots) of the documents that are down, and counts its loads */
class DownStorage extends MemoryStorage {
    readonly down = new Set<string>();
    appendsFail = false;
    snapshotsFail = false;
    readonly loads = new Map<string, number>();
    override async load(unit: string) {
        this.loads.set(unit, (this.loads.get(unit) ?? 0) + 1);
        return super.load(unit);
    }
    override async append(unit: string, e: Entry) {
        if (this.appendsFail || this.down.has(unit)) throw new Error('the storage refuses');
        return super.append(unit, e);
    }
    override async saveSnapshot(unit: string, s: StoredSnapshot) {
        if (this.snapshotsFail || this.down.has(unit)) throw new Error('the storage refuses');
        return super.saveSnapshot(unit, s);
    }
}

interface Inside {
    ledgers: Map<string, { up: boolean; holdsBack(): boolean }>;
    order: { list(): string[] };
    kept: Map<string, { until: number; ms: number }>;
    rooms: Map<string, unknown>;
    parked: Set<string>;
    sweepLedgers(): void;
    roomOptions(u: string): { appendGuard: Required<Pick<AppendGuard, 'snapshot' | 'failed' | 'stored'>> };
}
const deep = (hub: Hub): Inside => inside(hub) as unknown as Inside;

const who = (token: string | undefined): Identity | null => (token === undefined ? null : token.startsWith('r') ? { user: token, role: 'reader' } : { user: token, role: 'writer' });

/** a session's visit: a hello, its pending changeset sent again if it has one (07 REQ-C16), and its leave unless it stays */
async function visitOf(hub: Hub, unit: string, key: string, token: string, seq: number | null, stay = false): Promise<Wire> {
    const w = wire(hub, `${key}@${unit}`);
    await w.peer.message(helloFrame(key, { unit, token }));
    const welcome = w.frames.find((f) => f.type === 'welcome') as { rev: number } | undefined;
    if (seq !== null && welcome && w.closes === 0) await w.peer.message(submitFrame(seq, welcome.rev, [setCell(seq % 4, key.length % 4, { c: v(`${key}.${seq}`) })]));
    await flushAll(1);
    if (!stay) {
        await w.peer.closed();
        await flushAll(1);
    }
    return w;
}

const WAIT_AWAY = 'this changeset could not be stored; try again later';
const S125_AWAY = 'the document cannot store anything right now; reconnect later';
const errorOf = (w: Wire, msg: string) => w.frames.some((f) => f.type === 'error' && (f as { msg?: string }).msg === msg);

export async function keptWorld(r: Rng): Promise<SweepResult> {
    const tally: Record<string, number> = {};
    const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
    const M = 30_000;
    const W = 60_000;
    const R = 1000;
    const storage = new DownStorage();
    let t = 1_000_000;
    const hub = new Hub({
        storage,
        now: () => t,
        onError: () => undefined,
        create: () => book(1, 4, 4),
        authenticate: who,
        room: { clientId: (k: string) => k, limits: { APPEND_RETRY_MS: R, APPEND_RETRY_MAX_MS: M, MAX_APPEND_FAILURES: 2, APPEND_WAITER_MS: W, SNAPSHOT_EVERY: 1000 } },
    });
    const h = deep(hub);
    const fail = (ids: string, msg: string): SweepResult => ({ bad: `violated ${ids}: ${msg}`, tally });
    try {
        // the fillers fail, and their writers come back M and more later and leave: the rooms of the first 64 are kept
        const K = MAX_KEPT_ROOMS + r.int(1, 4);
        const fillers = Array.from({ length: K }, (_, i) => `f${i}`);
        const t0 = t;
        for (const f of fillers) {
            storage.down.add(f);
            await visitOf(hub, f, `k${f}`, `u${f}`, 1);
            t += r.int(0, 20);
        }
        t = t0 + M + r.int(M / 4 + 1, M / 2);
        const back = t;
        for (const [i, f] of fillers.entries()) {
            const before = new Set(h.kept.keys());
            await visitOf(hub, f, `k${f}`, `u${f}`, null);
            // REQ-S102 (R10P-A1): once 64 are kept, a room let go later is unloaded; the kept ones stay
            const now = [...h.kept.keys()];
            if (i < MAX_KEPT_ROOMS && !h.kept.has(f)) return fail('REQ-S102', `the room of ${f}, down, let go while ${before.size} rooms were kept, was not kept`);
            if (i >= MAX_KEPT_ROOMS && (h.kept.has(f) || now.length !== before.size || now.some((u) => !before.has(u)))) return fail('REQ-S102 / R10P-A1', `the room of ${f} was let go while ${before.size} rooms were kept: kept now ${now.length} (${h.kept.has(f) ? 'it among them' : 'others changed'})`);
            if (h.rooms.has(f) && !h.kept.has(f)) return fail('REQ-S102', `the room of ${f} was let go and not kept, yet it is still loaded`);
        }
        count(`kept ${h.kept.size}`);
        // REQ-S125 only while the document is down (R11P-A2): E fails (its cool-down, REQ-S176), the document stores
        // again (up; E's record stays), and E comes back while it cools down: the document is loaded for it
        if (r.int(0, 1) === 0) {
            storage.down.add('e');
            await visitOf(hub, 'e', 'ke', 'ue', 1);
            storage.down.delete('e');
            const le = h.ledgers.get('e');
            if (le !== undefined && !h.rooms.has('e')) {
                h.roomOptions('e').appendGuard.snapshot('stored', false);
                t += r.int(0, R / 2);
                if (h.ledgers.get('e')?.up === true) {
                    const e = await visitOf(hub, 'e', 'ke', 'ue', 1);
                    if (errorOf(e, S125_AWAY)) return fail('REQ-S125 / R11P-A2', `a writer of a document that is up (its ledger has stored since) was sent away for REQ-S125 while ${h.kept.size} rooms were kept`);
                    count('a writer of a document up again let in');
                }
            }
        }
        // REQ-S125: a writer of a document that is down and has no room, while 64 rooms are kept. A fails; once its record's
        // wait is over its probe is refused too, and the document's wait holds every changeset back for a while (REQ-S44)
        storage.down.add('d');
        await visitOf(hub, 'd', 'ka', 'ua', 1);
        t += R + r.int(1, R / 2);
        await visitOf(hub, 'd', 'ka', 'ua', 1);
        t += pick(r, [0, r.int(1, R / 2), r.int(R / 2, R)]);
        const reader = await visitOf(hub, 'd', 'kr', 'rd', null);
        if (!reader.frames.some((f) => f.type === 'welcome')) return fail('REQ-S125', `a reader of a document down without a room, while ${h.kept.size} rooms were kept, was not served: ${JSON.stringify(reader.frames)}`);
        t += pick(r, [0, r.int(1, R / 2), r.int(R, 4 * R)]);
        const loads = storage.loads.get('d') ?? 0;
        const a = await visitOf(hub, 'd', 'ka', 'ua', 1);
        if (errorOf(a, S125_AWAY)) {
            count('a writer sent away before the load (REQ-S125)');
            if ((storage.loads.get('d') ?? 0) !== loads) return fail('REQ-S125', 'the writer was sent away for REQ-S125, after the document had been loaded for it');
        } else if (errorOf(a, WAIT_AWAY)) return fail('REQ-S125 / R10P-A1', `the document was loaded for a writer (${(storage.loads.get('d') ?? 0) - loads} loads) whose changeset was then sent away to wait, while ${h.kept.size} rooms were kept`);
        else count('a writer let in');
        // quiet: the sweep looks now and then; once everything has expired, no ledger is left and no room kept
        void back;
        const end = t + 2 * M + M + W;
        while (t < end) {
            t += M / 4;
            h.sweepLedgers();
        }
        const z = await visitOf(hub, 'zz', 'kz', 'uz', null);
        void z;
        const left = [...h.ledgers.keys()];
        if (left.length > 0) return fail('REQ-S44 point 4 / REQ-S126 / REQ-S141', `${3 * M + W} ms after the last failure, with nobody connected, the ledgers of ${left.slice(0, 5).join(', ')} (${left.length}) are still there (${h.parked.size} set aside)`);
        if (h.kept.size > 0) return fail('REQ-S102', `${3 * M + W} ms later, ${h.kept.size} rooms are still kept`);
        return { bad: null, tally };
    } finally {
        await hub.close();
    }
}

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

/** a ledger as REQ-S141's sweep reads it: when it last failed, when an append last failed, its records, whether it is down */
interface ModelLedger {
    failedAt: number;
    latestStop: number;
    fails: number;
    downAt: number;
    markedSince: boolean;
    /** the failed appends' records, by key, oldest stamp first */
    records: Map<string, number>;
}

/**
 * 06 REQ-S141 point 2's sweep written from the text, for a hub whose documents have no room and whose clock only moves on:
 * the ledgers in the order of their last failure (a refusal that is no failure, REQ-S91, does not move one); from the
 * oldest, while it is stale or the ledgers not set aside are more than MAX_LEDGERS (REQ-S129, round 19): one REQ-S126
 * keeps (down, and a connection counted or one let go within M) is set aside until its `seen` passes M, its document is
 * up again or it fails again, then put back at the end; one whose document has a room stays (stale: while it is down,
 * REQ-S92; over the cap: always) and moves to the end, at most SWEEP_STEPS a sweep; one whose document had a failed append
 * within 2M ends the sweep over the cap (round 19); any other goes. REQ-S44 point 4: a store forgets a ledger with
 * nothing left.
 */
class SweepModel {
    readonly ledgers = new Map<string, ModelLedger>();
    /** the order (insertion order: the front first) */
    readonly order = new Map<string, true>();
    readonly parked = new Set<string>();
    /** REQ-S126's `seen`, in the order they were stamped */
    readonly seen = new Map<string, number>();
    readonly refs = new Map<string, number>();
    /** documents whose room is loaded (a member connected throughout) */
    readonly rooms = new Set<string>();
    readonly tally: Record<string, number> = {};
    constructor(private readonly M: number, private readonly R: number) {}
    private count(k: string) {
        this.tally[k] = (this.tally[k] ?? 0) + 1;
    }
    private touch(u: string) {
        this.order.delete(u);
        this.order.set(u, true);
    }
    private forget(u: string) {
        this.ledgers.delete(u);
        this.order.delete(u);
        this.parked.delete(u);
    }
    private unpark(u: string, why: string) {
        if (this.parked.delete(u) && this.ledgers.has(u)) {
            this.touch(u);
            this.count(`put back (${why})`);
        }
    }
    private expired(at: number, now: number) {
        return now - at > 2 * this.M;
    }
    private keeps(u: string, l: ModelLedger, now: number) {
        if (l.fails === 0) return false;
        if (this.refs.has(u)) return true;
        const at = this.seen.get(u);
        return at !== undefined && now - at < this.M;
    }
    /** REQ-S91: the document's wait would end later than M after it went down, were a probe refused now */
    private late(l: ModelLedger, now: number) {
        return l.fails > 0 && now + Math.min(this.M, this.R * 2 ** l.fails) > l.downAt + this.M;
    }
    /** a connection counted (a hello), or let go (its `seen` stamped when the document has a ledger) */
    counted(u: string) {
        this.refs.set(u, (this.refs.get(u) ?? 0) + 1);
    }
    letGo(u: string, now: number) {
        const n = (this.refs.get(u) ?? 1) - 1;
        if (n > 0) this.refs.set(u, n);
        else this.refs.delete(u);
        if (this.ledgers.has(u)) {
            this.seen.delete(u);
            this.seen.set(u, now);
        }
    }
    /** an append failed (`append`), a probe was refused without the mark (`probe`) or with it (`marked`); then a sweep */
    fail(u: string, kind: 'append' | 'probe' | 'marked', now: number, key: string) {
        let l = this.ledgers.get(u);
        const made = !l;
        if (!l) {
            l = { failedAt: now, latestStop: -Infinity, fails: 0, downAt: now, markedSince: false, records: new Map() };
            this.ledgers.set(u, l);
        }
        const before = l.failedAt;
        if (kind === 'marked' && !l.markedSince && this.late(l, now)) {
            // REQ-S91: the first refusal with the mark of a late probe is no failure
            l.markedSince = true;
            this.count('a late refusal with the mark (no failure)');
        } else {
            if (l.fails === 0) l.downAt = now;
            l.fails++;
            l.failedAt = now;
            if (kind === 'marked') l.markedSince = true;
            if (kind === 'append') {
                l.records.delete(key);
                l.records.set(key, now);
                if (now > l.latestStop) l.latestStop = now;
            }
        }
        if (made || l.failedAt !== before) {
            if (!made && this.parked.has(u)) this.count('put back (a failure)');
            this.touch(u);
            this.parked.delete(u);
        }
        this.sweep(now);
    }
    /** something was stored: an append (its record goes), or a snapshot */
    stored(u: string, now: number, key: string | null) {
        const l = this.ledgers.get(u);
        if (!l) return;
        if (key !== null) l.records.delete(key);
        l.fails = 0;
        l.markedSince = false;
        for (const [k, at] of l.records) if (this.expired(at, now)) l.records.delete(k);
        if (l.records.size === 0 && (l.latestStop === -Infinity || this.expired(l.latestStop, now))) {
            this.forget(u);
            this.count('a store forgot it');
        } else this.unpark(u, 'a store');
    }
    sweep(now: number) {
        for (;;) {
            const first = this.seen.entries().next();
            if (first.done) break;
            const [u, at] = first.value;
            if (now - at < this.M) break;
            this.seen.delete(u);
            this.unpark(u, 'its seen passed M');
        }
        let moved = 0;
        for (;;) {
            const first = this.order.keys().next();
            if (first.done) break;
            const u = first.value;
            const l = this.ledgers.get(u)!;
            const over = this.ledgers.size - this.parked.size > MAX_LEDGERS;
            const stale = this.expired(l.failedAt, now);
            if (!stale && !over) break;
            if (this.keeps(u, l, now)) {
                this.order.delete(u);
                this.parked.add(u);
                this.count('set aside');
                continue;
            }
            const room = this.rooms.has(u);
            const lately = l.latestStop !== -Infinity && !this.expired(l.latestStop, now);
            if (stale ? !(l.fails > 0 && room) : !room && !lately) {
                this.forget(u);
                this.count(stale ? 'forgotten stale' : 'forgotten over the cap');
                continue;
            }
            if (!room) {
                this.count('the cap stopped at a failed append');
                break;
            }
            if (++moved > SWEEP_STEPS) {
                this.count('a sweep moved SWEEP_STEPS');
                break;
            }
            this.touch(u);
            this.count('moved for its room');
        }
    }
}

/**
 * More than MAX_LEDGERS documents fail (an append, or a probe refused with the mark or without it), some of them protected
 * by a connection held while it is authenticated or one let go (REQ-S126); later, documents store, connections are let
 * go, probes are refused with the mark late in the wait (REQ-S91), more fail, and then everything goes stale. After each
 * step the hub's ledgers, those set aside and the order are the model's (REQ-S44 point 4, REQ-S91, REQ-S126, REQ-S129,
 * REQ-S141). The documents have no room: the guard is called as their rooms call it.
 */
export async function capWorld(r: Rng): Promise<SweepResult> {
    const M = 30_000;
    const R = 1000;
    let t = 1_000_000;
    /** the authentications held, by document; let go, the hello is refused and the transport closes the connection */
    const releases = new Map<string, (() => void)[]>();
    const heldWires = new Map<string, Wire[]>();
    const hub = new Hub({
        storage: new MemoryStorage(),
        now: () => t,
        onError: () => undefined,
        create: () => book(1, 4, 4),
        // `held`: a connection counted while it is being authenticated (REQ-S126); `no`: refused, so let go at once
        authenticate: (token, unit) => (token === 'held' ? new Promise<Identity | null>((ok) => (releases.get(unit) ?? releases.set(unit, []).get(unit)!).push(() => ok(null))) : token === 'no' ? null : who(token)),
        room: { clientId: (k: string) => k, limits: { APPEND_RETRY_MS: R, APPEND_RETRY_MAX_MS: M } },
    });
    const h = deep(hub);
    const model = new SweepModel(M, R);
    const tally = model.tally;
    const fail = (ids: string, msg: string): SweepResult => ({ bad: `violated ${ids}: ${msg}`, tally });
    const wires: Wire[] = [];
    let docs = 0;
    let hellos = 0;
    const appendShare = pick(r, [0, 1, 4, 10]);
    const protectShare = pick(r, [15, 30, 60]);
    const failOf = (u: string, kind: 'append' | 'probe' | 'marked') => {
        t += r.int(1, 3);
        const g = h.roomOptions(u).appendGuard;
        if (kind === 'append') g.failed(`c${u}`, 1, false, `w${u}`);
        else g.snapshot(kind === 'marked' ? 'reload' : 'refused', true);
        model.fail(u, kind, t, `1 c${u}`);
    };
    const kindOf = (): 'append' | 'probe' | 'marked' => (r.int(0, 99) < appendShare * 2 ? 'append' : r.int(0, 3) === 0 ? 'marked' : 'probe');
    const protect = async (u: string) => {
        const w = wire(hub, `h${hellos++}`);
        if (r.int(0, 1) === 0) {
            wires.push(w);
            (heldWires.get(u) ?? heldWires.set(u, []).get(u)!).push(w);
            model.counted(u);
            void w.peer.message(helloFrame(`kh${hellos}`, { unit: u, token: 'held' }));
            await flushAll(1);
            count('a connection held');
        } else {
            model.counted(u);
            await w.peer.message(helloFrame(`kn${hellos}`, { unit: u, token: 'no' }));
            await w.peer.closed();
            await flushAll(1);
            model.letGo(u, t);
            count('a connection let go');
        }
    };
    const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
    const same = (step: string, full: boolean): string | null => {
        if (h.ledgers.size !== model.ledgers.size || h.parked.size !== model.parked.size) return `after ${step}: the hub has ${h.ledgers.size} ledgers, ${h.parked.size} set aside; the model ${model.ledgers.size}, ${model.parked.size}`;
        if (!full) return null;
        for (const u of model.ledgers.keys()) if (!h.ledgers.has(u)) return `after ${step}: the ledger of ${u} is gone (the model keeps it${model.parked.has(u) ? ', set aside' : ''})`;
        for (const u of model.parked) if (!h.parked.has(u)) return `after ${step}: the ledger of ${u} is not set aside (the model's is)`;
        const order = h.order.list();
        const want = [...model.order.keys()];
        const i = want.findIndex((u, j) => order[j] !== u);
        if (i >= 0 || order.length !== want.length) return `after ${step}: the order differs at ${i}: the hub's ${JSON.stringify(order.slice(Math.max(0, i - 1), i + 3))}, the model's ${JSON.stringify(want.slice(Math.max(0, i - 1), i + 3))} (${order.length} and ${want.length})`;
        return null;
    };
    const ids = 'REQ-S44 point 4 / REQ-S91 / REQ-S92 / REQ-S126 / REQ-S129 / REQ-S141';
    try {
        // rooms with a member each, whose documents fail first and store again: up, their ledgers stay (an append failed
        // within 2M), and over the cap each sweep moves at most SWEEP_STEPS of them to the end
        const Q = pick(r, [0, r.int(10, 30), r.int(33, 70)]);
        for (let i = 0; i < Q; i++) {
            const u = `q${i}`;
            const w = await visitOf(hub, u, `kq${i}`, `uq${i}`, null, true);
            if (!w.frames.some((f) => f.type === 'welcome')) return fail('REQ-S44', `the writer of ${u} was not let in: ${JSON.stringify(w.frames)}`);
            model.counted(u);
            model.rooms.add(u);
        }
        for (let i = 0; i < Q; i++) {
            const u = `q${i}`;
            failOf(u, 'append');
            t += 1;
            h.roomOptions(u).appendGuard.snapshot('stored', false);
            model.stored(u, t, null);
        }
        if (Q > 0) count(`rooms ${Q > SWEEP_STEPS ? 'more than' : 'up to'} SWEEP_STEPS`);
        // A: more than MAX_LEDGERS documents fail, some protected
        const n = MAX_LEDGERS + r.int(20, 150);
        const T0 = t;
        for (let i = 0; i < n; i++) {
            const u = `p${docs++}`;
            failOf(u, kindOf());
            if (r.int(1, protectShare) === 1) await protect(u);
            const bad = same(`${u} failed`, i % 64 === 0 || i === n - 1);
            if (bad) return fail(ids, bad);
        }
        // B: around M after the first failures: stores, connections let go, late refusals with the mark, more failures
        t = Math.max(t, T0 + M - 2 * R + r.int(-3000, 3000));
        const steps = r.int(100, 300);
        for (let i = 0; i < steps; i++) {
            t += r.int(0, 80);
            const known = [...model.ledgers.keys()];
            // stores and connections reach the ledgers set aside too, those with a failed append's record most
            const parked = [...model.parked];
            const withRecords = parked.filter((x) => (model.ledgers.get(x)?.records.size ?? 0) > 0);
            const aside = withRecords.length > 0 && r.int(0, 1) === 0 ? withRecords : parked;
            const u = r.int(0, 9) === 0 || known.length === 0 ? `p${docs++}` : aside.length > 0 && r.int(0, 2) === 0 ? pick(r, aside) : pick(r, known);
            const what = withRecords.includes(u) && r.int(0, 1) === 0 ? 4 : r.int(0, 9);
            let step: string;
            if (what <= 3) {
                const kind = what === 0 ? 'marked' : kindOf();
                failOf(u, kind);
                step = `${u} failed (${kind})`;
            } else if (what <= 5) {
                const l = model.ledgers.get(u);
                const key = l?.records.has(`1 c${u}`) && r.int(0, 1) === 0 ? `1 c${u}` : null;
                const g = h.roomOptions(u).appendGuard;
                if (key) g.stored(`c${u}`, 1, `w${u}`);
                else g.snapshot('stored', false);
                model.stored(u, t, key);
                step = `${u} stored (${key ? 'its append' : 'a snapshot'})`;
            } else if (what <= 7) {
                const held = [...releases.keys()].filter((x) => (releases.get(x)?.length ?? 0) > 0);
                if (held.length > 0) {
                    const x = pick(r, held);
                    releases.get(x)!.shift()!();
                    await flushAll(3);
                    await heldWires.get(x)!.shift()!.peer.closed();
                    await flushAll(1);
                    model.letGo(x, t);
                    step = `a connection of ${x} let go`;
                    count('a held connection let go');
                } else {
                    await protect(u);
                    step = `a connection of ${u}`;
                }
            } else {
                await protect(u);
                step = `a connection of ${u}`;
            }
            const bad = same(step, i % 16 === 0 || i === steps - 1);
            if (bad) return fail(ids, bad);
        }
        // C: everything goes stale; each failure sweeps
        t += 2 * M + r.int(1, M);
        for (let i = 0; i < 40; i++) {
            const u = `p${docs++}`;
            failOf(u, kindOf());
            const bad = same(`${u} failed, the rest stale`, true);
            if (bad) return fail(ids, bad);
        }
        for (const go of [...releases.values()].flat()) go();
        releases.clear();
        await flushAll(3);
        void wires;
        return { bad: null, tally };
    } finally {
        for (const go of [...releases.values()].flat()) go();
        await hub.close();
    }
}

export async function heldBackWorld(r: Rng): Promise<SweepResult> {
    const tally: Record<string, number> = {};
    const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
    const S = 1000;
    const M = pick(r, [20, 30]) * S;
    const W = 60 * S;
    const storage = new DownStorage();
    let t = 0;
    const hub = new Hub({
        storage,
        now: () => t,
        onError: () => undefined,
        create: () => book(1, 20, 5),
        authenticate: who,
        room: { clientId: (k: string) => k, limits: { APPEND_RETRY_MAX_MS: M, APPEND_WAITER_MS: W } },
    });
    const h = deep(hub);
    const seqs = new Map<string, number>();
    const acked = (w: Wire, key: string) => {
        if (w.frames.some((f) => f.type === 'ack')) seqs.set(key, (seqs.get(key) ?? 1) + 1);
    };
    const visit = async (name: string, stay = false) => {
        const key = `k${name}`;
        const w = await visitOf(hub, 'doc', key, `u${name}`, seqs.get(key) ?? 1, stay);
        acked(w, key);
        return w;
    };
    const fail = (ids: string, msg: string): SweepResult => ({ bad: `violated ${ids}: ${msg}`, tally });
    try {
        const at = (s: number) => void (t = Math.max(t, Math.round(s * S)));
        // A and B fail (a cool-down each); A's probe is refused: A waits for the turn (REQ-S168)
        storage.appendsFail = true;
        at(0);
        await visit('A');
        at(r.int(1, 3));
        await visit('B');
        storage.snapshotsFail = r.int(0, 4) !== 0;
        at(r.int(5, 7));
        await visit('A');
        storage.snapshotsFail = false;
        storage.appendsFail = false;
        at(r.int(8, 10));
        const stays = r.int(0, 3) !== 0;
        const d = await visit('D', stays);
        const reader = stays && r.int(0, 2) === 0 ? await visitOf(hub, 'doc', 'kr', 'rr', null, true) : null;
        // B comes back once its record expired: the turn may send it away (the document is up)
        at((2 * M) / S + r.int(3, 8));
        await visit('B');
        at(t / S + pick(r, [0.5, 1, 5]));
        // the last member leaves: whether the ledger sent a writer away within W is read before the release's flush
        // the connections the hub closed meanwhile are let go by their transport first
        const stayed = [d, reader].filter((w): w is Wire => w !== null && stays);
        for (const w of stayed.filter((x) => x.closes > 0)) {
            await w.peer.closed();
            await flushAll(1);
        }
        const last = stayed.filter((w) => w.closes === 0);
        if (stays && last.length > 0) {
            for (const w of last.slice(0, -1)) {
                await w.peer.closed();
                await flushAll(1);
            }
            const ledger = h.ledgers.get('doc');
            const heldBack = ledger?.holdsBack() === true;
            const loaded = await hub.peek('doc');
            await last[last.length - 1]!.peer.closed();
            await flushAll(3);
            // REQ-S206: a room that has not stopped (one that stopped is opened afresh)
            const room = loaded !== null && !loaded.dead;
            if (loaded?.dead) count('the room had stopped');
            count(heldBack ? 'the ledger held a writer back at the last release' : 'it held nobody back');
            if (heldBack && room && !h.ledgers.has('doc')) count('the ledger went in the release');
            if (heldBack && room && h.kept.size < MAX_KEPT_ROOMS && !h.kept.has('doc')) return fail('REQ-S206 / REQ-S207 / RWP-A1', `the ledger had sent a writer away within APPEND_WAITER_MS when the last member left, yet the room was unloaded (the ledger ${h.ledgers.has('doc') ? 'is still there' : 'went in the flush'})`);
            if (heldBack && h.kept.has('doc')) {
                const loads = storage.loads.get('doc') ?? 0;
                at(t / S + 1);
                const b = await visit('B');
                if ((storage.loads.get('doc') ?? 0) !== loads) return fail('REQ-S206', 'the writer the ledger had sent away came back within APPEND_WAITER_MS and the document was loaded again');
                count(b.frames.some((f) => f.type === 'ack') ? 'the writer came back and stored' : 'the writer came back');
            }
        }
        return { bad: null, tally };
    } finally {
        await hub.close();
    }
}
