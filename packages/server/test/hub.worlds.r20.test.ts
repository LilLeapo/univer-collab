/**
 * Round 20 of the protocol review (docs/reviews/2026-12-13-r20-triage-protocol.md): worlds of a real Hub and its Rooms on
 * a simulated clock, with a storage whose calls take simulated time (reviewer A's `world19.ts`, trimmed). Kept out of
 * the files every mutant of the protocol runs (scripts/mutants.ts): only the mutants these worlds kill list this file.
 *
 * - Moved here unchanged from hub.r19.test.ts (they took about 29 s there): round 19's R19P-A1, R19P-A2 worlds, reviewer
 *   A's `a1-reset` (the slow-refusal cases, two controls, one identity, fast stops an hour) and `churn`.
 * - R20P-A1 (the user's decision: per-identity fair queueing; 06 REQ-S181, REQ-S168 point 3; 10 LIM-181, LIM-22): reviewer
 *   A's `a7-busy`. One identity Z that never fails keeps `conns` connections, each sending its next changeset as soon as
 *   the last is acknowledged; each of Z's appends takes `zAppend` ms. Before round 20 the room's queue held one changeset
 *   of each of Z's connections, every hello waited behind all of them, and once conns × zAppend > ACK_TIMEOUT_MS (60 s)
 *   nobody else was ever welcomed: H0 stored nothing and the reader R0 was never welcomed, in 46 connections each, in the
 *   five cases past 60 s (the two controls, 2 × 20 s and 50 × 1 s, were welcomed late). Now of one identity one
 *   changeset is in the queue at a time: every hello is answered within one append of each identity that has one in
 *   the queue (here Z's and H0's), and so is each of H0's changesets. Ten simulated minutes each (A's were an hour).
 * - R20P-A1 with attackers: A's `a1-worlds` case "k 2, refusals 120 s, 1 025 fillers stay, Z 4 conns 40 s appends, H"
 *   (before: H0 stored nothing in three hours, 140 of its 141 connections ended before a welcome), and the same world
 *   with Z's appends refused one time in five (Z fails sometimes: it is one of the k identities for its tries and one of
 *   the j for its stores, 06 REQ-S168 point 3). H0's changesets within REQ-S168 point 3's bound as restated in round 20.
 *
 * Each case prints its numbers and its thread CPU.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Peer, Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;
const M = LIMITS.APPEND_RETRY_MAX_MS;
const MAX_LEDGERS = 1024;

/** a small seeded random source (xorshift) */
function rng(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        return s / 4294967296;
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// reviewer A's world (`world19.ts`, trimmed): a real Hub and its Rooms on a simulated clock, a storage that takes time

class Sim {
    t = 0;
    private n = 0;
    private q: { t: number; n: number; run: () => void }[] = [];
    at(t: number, run: () => void): void {
        const e = { t: Math.max(t, this.t), n: this.n++, run };
        let lo = 0;
        let hi = this.q.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            const m = this.q[mid]!;
            if (m.t < e.t || (m.t === e.t && m.n < e.n)) lo = mid + 1;
            else hi = mid;
        }
        this.q.splice(lo, 0, e);
    }
    async run(end: number): Promise<void> {
        while (this.q.length > 0 && this.q[0]!.t <= end) {
            const e = this.q.shift()!;
            this.t = e.t;
            e.run();
            await new Promise<void>((r) => setImmediate(r));
        }
        this.t = end;
    }
}

type Outcome = 'ok' | 'refuse';
interface StorageModel {
    append(entry: Entry, unit: string): { outcome: Outcome; after: number };
}

/** every call settles later on the simulated clock: loads and snapshots after 5 ms, appends as the model says */
class SlowStorage implements Storage {
    readonly inner = new MemoryStorage();
    readonly held = new Map<string, number>();
    readonly refusals: { unit: string; who: string; t: number }[] = [];
    /** round 20: every append stored, when */
    readonly stores: { unit: string; who: string; t: number }[] = [];
    readonly longest = { load: 0, append: 0, refusal: 0, snapshot: 0 };
    /** called right after a failed append has stopped the room (the same moment, a later event) */
    readonly onStop: ((unit: string, who: string, t: number) => void)[] = [];
    constructor(private readonly sim: Sim, private readonly model: StorageModel) {}
    private later<T>(after: number, run: () => Promise<T>): Promise<T> {
        return new Promise<T>((res, rej) => this.sim.at(this.sim.t + after, () => void run().then(res, rej)));
    }
    load(unit: string) {
        this.longest.load = Math.max(this.longest.load, 5);
        return this.later(5, () => this.inner.load(unit));
    }
    create(unit: string, s: StoredSnapshot) {
        return this.inner.create(unit, s);
    }
    append(unit: string, entry: Entry) {
        const { outcome, after } = this.model.append(entry, unit);
        if (outcome === 'ok') this.longest.append = Math.max(this.longest.append, after);
        else this.longest.refusal = Math.max(this.longest.refusal, after);
        return this.later(after, async () => {
            if (outcome !== 'ok') {
                const t = this.sim.t;
                this.refusals.push({ unit, who: entry.user, t });
                this.sim.at(t, () => {
                    for (const f of this.onStop) f(unit, entry.user, t);
                });
                throw new Error('append refused');
            }
            const k = `${unit} ${entry.client} ${entry.seq}`;
            this.held.set(k, (this.held.get(k) ?? 0) + 1);
            this.stores.push({ unit, who: entry.user, t: this.sim.t });
            return this.inner.append(unit, entry);
        });
    }
    saveSnapshot(unit: string, s: StoredSnapshot) {
        this.longest.snapshot = Math.max(this.longest.snapshot, 5);
        return this.later(5, () => this.inner.saveSnapshot(unit, s));
    }
}

interface Frame {
    type: string;
    code?: string;
    seq?: number;
    rev?: number;
    msg?: string;
}
const helloText = (unit: string, key: string, conn: number, token: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn, token });
const submitText = (seq: number, base: number, text: string) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] });

/** a connection seen from the client: frames take `ow` ms each way, the close too */
interface Wire {
    peer: Peer;
    gone: boolean;
    send(raw: string): void;
    close(): void;
}

interface World {
    sim: Sim;
    hub: Hub;
    storage: SlowStorage;
    connNo: number;
    ledgers: Map<string, { tried: Map<string, { stops: number }>; waiters: Map<string, number> }>;
    open(ow: number, onFrame: (f: Frame) => void, onClose: () => void): Wire;
}

function world(model: StorageModel): World {
    const sim = new Sim();
    const storage = new SlowStorage(sim, model);
    const hub = new Hub({
        storage,
        create: () => book(1, 2, 2),
        // round 20: a token 'r:<name>' is the reader <name>
        authenticate: (token) => (token === undefined ? null : token.startsWith('r:') ? { user: token.slice(2), role: 'reader' } : { user: token, role: 'writer' }),
        room: { clientId: (k: string) => k },
        now: () => sim.t,
    });
    const w: World = {
        sim,
        hub,
        storage,
        connNo: 0,
        ledgers: (hub as unknown as { ledgers: World['ledgers'] }).ledgers,
        open(ow, onFrame, onClose) {
            let serverClosed = false;
            const wire: Wire = {
                peer: null as unknown as Peer,
                gone: false,
                send(raw) {
                    if (wire.gone) return;
                    sim.at(sim.t + ow, () => {
                        if (!serverClosed) void wire.peer.message(raw);
                    });
                },
                close() {
                    if (wire.gone) return;
                    wire.gone = true;
                    sim.at(sim.t + ow, () => {
                        if (!serverClosed) {
                            serverClosed = true;
                            void wire.peer.closed();
                        }
                    });
                },
            };
            wire.peer = hub.accept({
                send: (raw) => {
                    const f = JSON.parse(raw) as Frame;
                    sim.at(sim.t + ow, () => {
                        if (!wire.gone) onFrame(f);
                    });
                },
                close: () => {
                    if (serverClosed) return;
                    serverClosed = true;
                    void wire.peer.closed();
                    sim.at(sim.t + ow, () => {
                        if (!wire.gone) {
                            wire.gone = true;
                            onClose();
                        }
                    });
                },
            });
            return wire;
        },
    };
    return w;
}

interface HonestStats {
    stored: number;
    /** round 20: connections given up or closed before a welcome; for each welcome, how long after its hello */
    beforeWelcome: number;
    helloWaits: number[];
    /** per changeset: when first sent, when stored */
    waits: { from: number; to: number }[];
    pendingSince: number | null;
    connections: number;
}

/**
 * an honest writer modelled on 07: on a welcome it sends its changeset in flight (or counts it stored when the welcome
 * names it); after an ack the next one `think` ms later; a hello or a changeset without an answer for 60 s gives the
 * connection up; after any close it reconnects after 07 §5.4's back-off (the first at once; back to 0 at an ack, or when
 * the connection held 15 s after its welcome)
 */
function honest(w: World, unit: string, name: string, o: { ow: number; minMs: number; maxMs: number; think: number; start: number; seed: number }): HonestStats {
    let s = o.seed >>> 0 || 1;
    const random = () => {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        return s / 4294967296;
    };
    const st: HonestStats = { stored: 0, waits: [], pendingSince: null, connections: 0, beforeWelcome: 0, helloWaits: [] };
    let helloAt = 0;
    let seq = 1;
    let sentFirst: number | null = null;
    let attempts = 0;
    let wire: Wire | null = null;
    let rev = 0;
    let welcomedAt: number | null = null;
    let waitingFor: 'welcome' | 'ack' | null = null;
    let timer = 0;
    const backoff = (n: number) => Math.min(o.maxMs, o.minMs * 2 ** Math.min(n, 20)) * (0.5 + random() / 2);
    const stored = () => {
        st.stored++;
        st.waits.push({ from: sentFirst!, to: w.sim.t });
        seq++;
        sentFirst = null;
        st.pendingSince = null;
        attempts = 0;
    };
    const sendInflight = () => {
        if (!wire || wire.gone) return;
        if (sentFirst === null) {
            sentFirst = w.sim.t;
            st.pendingSince = w.sim.t;
        }
        waitingFor = 'ack';
        const my = ++timer;
        wire.send(submitText(seq, rev, `${name}x${seq}`));
        w.sim.at(w.sim.t + 60 * S, () => {
            if (my === timer && waitingFor === 'ack') giveUp();
        });
    };
    const disconnected = () => {
        if (welcomedAt === null) st.beforeWelcome++;
        wire = null;
        waitingFor = null;
        timer++;
        if (welcomedAt !== null && w.sim.t - welcomedAt >= 15 * S) attempts = 0;
        const delay = attempts === 0 ? 0 : backoff(attempts - 1);
        attempts++;
        w.sim.at(w.sim.t + delay, connect);
    };
    const giveUp = () => {
        const c = wire;
        if (!c) return;
        c.close();
        disconnected();
    };
    const connect = () => {
        st.connections++;
        welcomedAt = null;
        const c = w.open(
            o.ow,
            (f) => {
                if (wire !== c) return;
                if (f.type === 'welcome') {
                    welcomedAt = w.sim.t;
                    st.helloWaits.push(w.sim.t - helloAt);
                    rev = f.rev!;
                    if (sentFirst !== null && (f.seq ?? 0) >= seq) stored();
                    if (sentFirst === null) sentFirst = w.sim.t;
                    sendInflight();
                    return;
                }
                if (f.type === 'ack' && f.seq === seq) {
                    rev = f.rev!;
                    stored();
                    waitingFor = null;
                    timer++;
                    w.sim.at(w.sim.t + o.think, () => {
                        if (wire === c && !c.gone) sendInflight();
                    });
                    return;
                }
                if (f.type === 'op') {
                    rev = f.rev!;
                    return;
                }
                if (f.type === 'reject') throw new Error(`${name}: an honest changeset was refused ${f.code}: ${f.msg}`);
                if (f.type === 'error') {
                    c.close();
                    disconnected();
                }
            },
            () => {
                if (wire === c) disconnected();
            }
        );
        wire = c;
        waitingFor = 'welcome';
        const my = ++timer;
        helloAt = w.sim.t;
        c.send(helloText(unit, name, ++w.connNo, name));
        w.sim.at(w.sim.t + 60 * S, () => {
            if (my === timer && waitingFor === 'welcome' && wire === c) giveUp();
        });
    };
    w.sim.at(o.start, connect);
    return st;
}

/** the most stops of one identity on one document in any hour (from the storage's refusals) */
function mostStops(w: World, unit: string): number {
    const by = new Map<string, number[]>();
    for (const r of w.storage.refusals) {
        if (r.unit !== unit) continue;
        const l = by.get(r.who) ?? [];
        l.push(r.t);
        by.set(r.who, l);
    }
    let most = 0;
    for (const ts of by.values()) {
        let j = 0;
        for (let i = 0; i < ts.length; i++) {
            while (ts[i]! - ts[j]! >= 3600 * S) j++;
            most = Math.max(most, i - j + 1);
        }
    }
    return most;
}

const threadMs = () => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

// ---------------------------------------------------------------------------------------------------------------------
// reviewer A's `a1-reset`: X0, X1 (k = 2, or X0 alone) whose large changesets the storage refuses (on D after `refuse`
// ms) and whose small ones it stores. Before the attack X0 makes `fillers` other documents fail once each and keeps a
// connection to each (REQ-S126: set aside, kept beyond the cap). On D: X_i's large changeset fails (a stop); at once
// X_{1-i} stores a small one, leaves (the room unloads: D is up and has no room) and sends a large one. H0 (07-like)
// wants to store one changeset after another.

interface ACase {
    name: string;
    fillers: number;
    refuse: number;
    minutes: number;
    honest: boolean;
    seed: number;
    maxMs?: number;
    k?: 1 | 2;
    /**
     * round 20 (R20P-A1): Z, an identity of its own on D, `conns` connections each sending its next changeset as soon as
     * the last is acknowledged (`busy`), from 10 s into the attack; each of its appends takes `append` ms and, with
     * probability `p` (0: never), is refused
     */
    z?: { conns: number; append: number; p: number; backoff?: boolean };
    /** round 20: a reader R0 on D (07's hello timeout and back-off), from 37 s into the attack */
    reader?: boolean;
}

const A_CASES: ACase[] = [
    { name: 'slow refusals 120 s, 1 025 fillers, H', fillers: MAX_LEDGERS + 1, refuse: 120 * S, minutes: 120, honest: true, seed: 1 },
    { name: 'slow refusals 120 s, 1 025 fillers, H seed 2, maxMs 10 s', fillers: MAX_LEDGERS + 1, refuse: 120 * S, minutes: 120, honest: true, seed: 2, maxMs: 10 * S },
    { name: 'slow refusals 70 s, 1 025 fillers, H', fillers: MAX_LEDGERS + 1, refuse: 70 * S, minutes: 120, honest: true, seed: 3 },
    { name: 'slow refusals 61 s, 1 025 fillers, H', fillers: MAX_LEDGERS + 1, refuse: 61 * S, minutes: 120, honest: true, seed: 5 },
    { name: 'slow refusals 45 s, 1 025 fillers, H', fillers: MAX_LEDGERS + 1, refuse: 45 * S, minutes: 120, honest: true, seed: 6 },
    { name: 'control: slow refusals 120 s, no fillers, H', fillers: 0, refuse: 120 * S, minutes: 120, honest: true, seed: 1 },
    { name: 'control: slow refusals 120 s, 1 000 fillers, H', fillers: 1000, refuse: 120 * S, minutes: 120, honest: true, seed: 1 },
    { name: 'one identity: slow refusals 120 s, 1 025 fillers, H', fillers: MAX_LEDGERS + 1, refuse: 120 * S, minutes: 120, honest: true, seed: 1, k: 1 },
    { name: 'fast refusals, 1 025 fillers, no H (stops an hour)', fillers: MAX_LEDGERS + 1, refuse: 5, minutes: 60, honest: false, seed: 4 },
];

function aWorld(c: ACase) {
    const zr = rng(c.seed + 100);
    const w = world({
        append: (entry, unit) => {
            if (JSON.stringify(entry.ops).includes('BIG')) return { outcome: 'refuse', after: unit === 'D' ? c.refuse : 5 };
            if (c.z && unit === 'D' && entry.user === 'Z') return { outcome: zr() < c.z.p ? 'refuse' : 'ok', after: c.z.append };
            return { outcome: 'ok', after: 5 };
        },
    });
    let fillerSeq = 0;
    for (let i = 0; i < c.fillers; i++) {
        const unit = `F${i}`;
        const t0 = 10 + i;
        w.sim.at(t0, () => {
            const a = w.open(1, () => {}, () => {});
            a.send(helloText(unit, `X0f${i}a`, ++w.connNo, 'X0'));
            a.send(submitText(++fillerSeq, 0, `X0BIGf${i}`));
        });
        // after the stop, a connection that stays (a member of the reloaded room)
        w.sim.at(t0 + 2 * S, () => w.open(1, () => {}, () => {}).send(helloText(unit, `X0f${i}b`, ++w.connNo, 'X0')));
    }
    const attackFrom = (c.fillers ? c.fillers + 10 : 0) + 5 * S;
    const seqs = [0, 0];
    let rev = 0;
    let last: unknown = null;
    const stats = { stops: 0, resets: 0, again: 0 };
    const big = (i: number) => {
        const name = `X${i}`;
        const conn = w.open(
            1,
            (f) => {
                if (f.type === 'welcome' || f.type === 'op' || f.type === 'ack') rev = f.rev ?? rev;
                if (f.type === 'error' && f.code === 'UNAVAILABLE' && f.msg === 'this changeset could not be stored; try again later') {
                    // sent away (cool-down or the turn): again a little later
                    conn.close();
                    w.sim.at(w.sim.t + 200, () => big(i));
                }
            },
            () => {}
        );
        conn.send(helloText('D', `${name}k${seqs[i]}`, ++w.connNo, name));
        conn.send(submitText(++seqs[i]!, rev, `${name}BIG${seqs[i]}`));
    };
    const small = (i: number, then: () => void) => {
        const name = `X${i}`;
        let done = false;
        const conn = w.open(
            1,
            (f) => {
                if (f.type === 'welcome' || f.type === 'op' || f.type === 'ack') rev = f.rev ?? rev;
                if (done) return;
                if (f.type === 'ack') {
                    done = true;
                    conn.close();
                    // after the unload (its flush snapshot): a hello during it keeps the room (REQ-S127)
                    w.sim.at(w.sim.t + 100, then);
                } else if (f.type === 'error' || f.type === 'reject') {
                    done = true;
                    conn.close();
                    w.sim.at(w.sim.t + 200, () => small(i, then));
                }
            },
            () => {}
        );
        conn.send(helloText('D', `${name}s${seqs[i]}`, ++w.connNo, name));
        conn.send(submitText(++seqs[i]!, rev, `${name}small${seqs[i]}`));
    };
    const k = c.k ?? (c.honest ? 2 : 1);
    w.storage.onStop.push((unit, who, t) => {
        if (unit !== 'D' || !who.startsWith('X')) return;
        const l = w.ledgers.get('D');
        if (l !== last && last !== null) stats.resets++;
        last = l;
        stats.stops++;
        if ((l?.tried.get(who)?.stops ?? 0) > 1) stats.again++;
        const i = Number(who.slice(1));
        if (k === 2) small(1 - i, () => big(1 - i));
        // one identity: X0 takes its ledger as forgotten (a cool-down of R); sent away while it cools, again 200 ms later
        else w.sim.at(t + S + 1, () => small(0, () => big(0)));
    });
    w.sim.at(attackFrom, () => big(0));
    const h = c.honest ? honest(w, 'D', 'H0', { ow: 50, minMs: 250, maxMs: c.maxMs ?? 30 * S, think: 5 * S, start: attackFrom + 30 * S, seed: c.seed }) : null;
    const z = c.z ? busy(w, 'D', 'Z', { ow: 50, conns: c.z.conns, start: attackFrom + 10 * S, backoff: c.z.backoff }) : null;
    const rd = c.reader ? reader(w, 'D', 'R0', { ow: 50, start: attackFrom + 37 * S, seed: c.seed + 200 }) : null;
    return { w, h, z, rd, stats, attackFrom };
}

describe('R19P-A1, R19P-A2: reviewer A\'s worlds (a1-reset): a ledger forgotten under MAX_LEDGERS pressure within 2M of its last failed append', () => {
    for (const c of A_CASES) {
        it(c.name, async () => {
            const cpu0 = threadMs();
            const { w, h, stats, attackFrom } = aWorld(c);
            const end = attackFrom + c.minutes * 60 * S;
            let cpuAttack = 0;
            w.sim.at(attackFrom, () => void (cpuAttack = threadMs()));
            await w.sim.run(end);
            const cpuEnd = threadMs();
            const most = mostStops(w, 'D');
            const over: string[] = [];
            let worst = 0;
            if (h) {
                // REQ-S168 point 3, every term as 06 states it: n = 0, r = 1, j = 0; e the failed appends of the k identities
                // more than 2M after the document's previous one
                const L = w.storage.longest;
                const B = 30 * S + 2 * 2 * 50;
                const Lk = L.snapshot + L.refusal + L.load;
                const Lj = L.snapshot + L.append + Math.max(L.snapshot, L.load);
                const kk = c.k ?? 2;
                const refusalsD = w.storage.refusals.filter((r) => r.unit === 'D').map((r) => r.t);
                const bound = (from: number, to: number) => {
                    let e = 0;
                    for (let i = 1; i < refusalsD.length; i++) if (refusalsD[i]! > from && refusalsD[i]! <= to && refusalsD[i]! - refusalsD[i - 1]! > 2 * M) e++;
                    return { e, b: from + (Math.max(2, kk + 1) * M + B + kk * Lk) + Lk + Lj + e * ((kk + 1) * Lk + B) };
                };
                // a writer that is never welcomed never sends its changeset: its wait counts from its first hello (QA4)
                const pending = h.pendingSince ?? (h.stored === 0 ? attackFrom + 30 * S : null);
                for (const x of [...h.waits.map((y) => ({ ...y, open: false })), ...(pending !== null ? [{ from: pending, to: end, open: true }] : [])]) {
                    const { e, b } = bound(x.from, x.to);
                    worst = Math.max(worst, (x.to - x.from) / (b - x.from));
                    if (x.to > b) over.push(`H0 from ${(x.from / S).toFixed(1)} s: ${x.open ? 'still waiting after' : 'stored after'} ${((x.to - x.from) / S).toFixed(1)} s > ${((b - x.from) / S).toFixed(1)} s (e ${e})`);
                }
            }
            console.log(
                `${c.name}: X's stops of D ${stats.stops}, D's ledger made again ${stats.resets} times, ${stats.again} stops an identity's second or later; one identity at most ${most} stops of D in an hour; ` +
                    `${h ? `H0 stored ${h.stored} (${h.connections} connections), the longest wait ${(100 * worst).toFixed(1)} % of its bound; ` : ''}ledgers at the end ${w.ledgers.size}; ` +
                    `thread CPU ${((cpuEnd - cpu0) / S).toFixed(1)} s (the attack ${((cpuEnd - cpuAttack) / S).toFixed(1)} s, ${stats.stops ? ((cpuEnd - cpuAttack) / stats.stops).toFixed(1) : '-'} ms a stop of D)`
            );
            expect([...w.storage.held.values()].every((n) => n === 1), 'every entry stored once').toBe(true);
            if (h) {
                expect(h.waits.filter((x) => x.to > end - 3600 * S).length, 'H0 stored something in the last hour').toBeGreaterThan(0);
                expect(over).toEqual([]);
            } else expect(most, 'REQ-S176: at most 45 stops of one identity in an hour').toBeLessThanOrEqual(45);
            if (c.fillers > MAX_LEDGERS) expect(stats.resets, 'D\'s ledger is never forgotten while X keeps failing there').toBe(0);
        }, 600_000);
    }

    it('churn: after each stop of D, X0 makes 1 025 fresh documents fail and X1 brings them up again (nothing protects them): D\'s ledger stays (the 2M rule; F1 alone forgot it each time)', async () => {
        const w = world({ append: (entry, unit) => (JSON.stringify(entry.ops).includes('BIG') ? { outcome: 'refuse', after: unit === 'D' ? 120 * S : 5 } : { outcome: 'ok', after: 5 }) });
        let rev = 0;
        const seqs = [0, 0];
        let round = 0;
        let resets = 0;
        let last: unknown = null;
        let stops = 0;
        const once = (i: number, unit: string, text: string, done: () => void) => {
            let over = false;
            const c = w.open(
                1,
                (f) => {
                    if (unit === 'D' && (f.type === 'welcome' || f.type === 'op' || f.type === 'ack')) rev = f.rev ?? rev;
                    if (over) return;
                    if (f.type === 'ack' || f.type === 'error' || f.type === 'reject') {
                        over = true;
                        c.close();
                        done();
                    }
                },
                () => {}
            );
            c.send(helloText(unit, `X${i}${unit}${seqs[i]}`, ++w.connNo, `X${i}`));
            c.send(submitText(++seqs[i]!, unit === 'D' ? rev : 0, text));
        };
        const big = (i: number) => {
            const c = w.open(
                1,
                (f) => {
                    if (f.type === 'welcome' || f.type === 'op' || f.type === 'ack') rev = f.rev ?? rev;
                    if (f.type === 'error' && f.msg === 'this changeset could not be stored; try again later') {
                        c.close();
                        w.sim.at(w.sim.t + 200, () => big(i));
                    }
                },
                () => {}
            );
            c.send(helloText('D', `X${i}k${seqs[i]}`, ++w.connNo, `X${i}`));
            c.send(submitText(++seqs[i]!, rev, `X${i}BIG${seqs[i]}`));
        };
        w.storage.onStop.push((unit, who) => {
            if (unit !== 'D' || !who.startsWith('X')) return;
            stops++;
            const l = w.ledgers.get('D');
            if (l !== last && last !== null) resets++;
            last = l;
            round++;
            const next = 1 - Number(who.slice(1));
            // the churn first (its failures come after D's), then D up again (40 ms after the stop) and the next large one
            for (let j = 0; j < MAX_LEDGERS + 1; j++) {
                const g = `G${round}_${j}`;
                once(0, g, `X0BIG${g}`, () => w.sim.at(w.sim.t + 10, () => once(1, g, `X1small${g}`, () => {})));
            }
            w.sim.at(w.sim.t + 40, () => once(next, 'D', `X${next}small${seqs[next]! + 1}`, () => w.sim.at(w.sim.t + 100, () => big(next))));
        });
        w.sim.at(5 * S, () => big(0));
        const cpu0 = threadMs();
        await w.sim.run(5 * S + 9 * 60 * S);
        console.log(`churn: X's stops of D ${stops}, D's ledger made again ${resets} times; ledgers at the end ${w.ledgers.size}; thread CPU ${((threadMs() - cpu0) / S).toFixed(1)} s`);
        expect(stops).toBeGreaterThanOrEqual(4);
        expect(resets).toBe(0);
    }, 600_000);
});


// ---------------------------------------------------------------------------------------------------------------------
// round 20 (R20P-A1): reviewer A's `a7-busy` and `a1-worlds` with Z

/**
 * reviewer A's `busyWriter`: an identity `name` with `conns` connections, each sending its next changeset as soon as the
 * last is acknowledged (or named by a welcome); after an error or a close, back 100 ms later with the same one, or, with
 * `backoff`, after 07's back-off (250 ms doubling to 30 s, from the first again once a changeset is acknowledged)
 */
function busy(w: World, unit: string, name: string, o: { ow: number; conns: number; start: number; backoff?: boolean }): { stored: number } {
    const st = { stored: 0 };
    for (let i = 0; i < o.conns; i++) {
        let seq = 0;
        let rev = 0;
        let attempts = 0;
        const key = `${name}c${i}`;
        const later = () => (o.backoff ? Math.min(30 * S, 250 * 2 ** Math.min(attempts++, 20)) : 100);
        const visit = () => {
            let done = false;
            const c = w.open(
                o.ow,
                (f) => {
                    if (f.type === 'welcome' || f.type === 'op' || f.type === 'ack') rev = f.rev ?? rev;
                    if (done) return;
                    if (f.type === 'welcome') {
                        if (seq === 0) seq = 1;
                        else if ((f.seq ?? 0) >= seq) {
                            st.stored++;
                            seq++;
                        }
                        c.send(submitText(seq, rev, `${key}x${seq}`));
                        return;
                    }
                    if (f.type === 'ack' && f.seq === seq) {
                        st.stored++;
                        seq++;
                        attempts = 0;
                        c.send(submitText(seq, rev, `${key}x${seq}`));
                        return;
                    }
                    if (f.type === 'error' || f.type === 'reject') {
                        done = true;
                        c.close();
                        w.sim.at(w.sim.t + later(), visit);
                    }
                },
                () => {
                    if (!done) w.sim.at(w.sim.t + later(), visit);
                    done = true;
                }
            );
            c.send(helloText(unit, key, ++w.connNo, name));
        };
        w.sim.at(o.start + i, visit);
    }
    return st;
}

interface ReaderStats {
    welcomes: number;
    connections: number;
    beforeWelcome: number;
    helloWaits: number[];
}

/**
 * reviewer A's reader (token 'r:<name>'): gives a connection up when its hello has no answer for ACK_TIMEOUT_MS (60 s,
 * 07 REQ-C32), then 07's back-off (250 ms to 30 s, jitter); once welcomed it stays
 */
function reader(w: World, unit: string, name: string, o: { ow: number; start: number; seed: number }): ReaderStats {
    const random = rng(o.seed);
    const st: ReaderStats = { welcomes: 0, connections: 0, beforeWelcome: 0, helloWaits: [] };
    let attempts = 0;
    const connect = () => {
        st.connections++;
        let settled = false;
        const at = w.sim.t;
        const c = w.open(
            o.ow,
            (f) => {
                if (settled) return;
                if (f.type === 'welcome') {
                    settled = true;
                    st.welcomes++;
                    st.helloWaits.push(w.sim.t - at);
                    return;
                }
                if (f.type === 'error') {
                    settled = true;
                    st.beforeWelcome++;
                    c.close();
                    retry();
                }
            },
            () => {
                if (!settled) {
                    settled = true;
                    st.beforeWelcome++;
                    retry();
                }
            }
        );
        c.send(helloText(unit, `${name}k${attempts}`, ++w.connNo, `r:${name}`));
        w.sim.at(w.sim.t + 60 * S, () => {
            if (!settled) {
                settled = true;
                st.beforeWelcome++;
                c.close();
                retry();
            }
        });
    };
    const retry = () => {
        const delay = Math.min(30 * S, 250 * 2 ** Math.min(attempts, 20)) * (0.5 + random() / 2);
        attempts++;
        w.sim.at(w.sim.t + delay, connect);
    };
    w.sim.at(o.start, connect);
    return st;
}

interface BusyCase {
    name: string;
    conns: number;
    zAppend: number;
    /** H0 and R0 members before Z begins */
    hFirst?: boolean;
}

/** A's seven cases; the five past ACK_TIMEOUT_MS (conns × zAppend > 60 s) welcomed nobody else before round 20 */
const BUSY_CASES: BusyCase[] = [
    { name: 'control: Z 2 conns, appends 20 s (queue about 40 s before round 20)', conns: 2, zAppend: 20 * S },
    { name: 'Z 4 conns, appends 20 s (about 80 s)', conns: 4, zAppend: 20 * S },
    { name: 'Z 4 conns, appends 40 s (about 160 s)', conns: 4, zAppend: 40 * S },
    { name: 'control: Z 50 conns, appends 1 s (about 50 s)', conns: 50, zAppend: 1 * S },
    { name: 'Z 70 conns, appends 1 s (about 70 s)', conns: 70, zAppend: 1 * S },
    { name: 'Z 13 conns, appends 5 s (about 65 s)', conns: 13, zAppend: 5 * S },
    { name: 'H0 and the reader already members when Z (4 conns, appends 20 s) begins', conns: 4, zAppend: 20 * S, hFirst: true },
];

describe("R20P-A1 / 06 REQ-S181: reviewer A's a7-busy, one identity that never fails and many connections", () => {
    for (const c of BUSY_CASES) {
        it(c.name, async () => {
            const cpu0 = threadMs();
            const w = world({ append: (entry) => ({ outcome: 'ok', after: entry.user === 'Z' ? c.zAppend : 5 }) });
            const zStart = c.hFirst ? 60 * S : 1 * S;
            const z = busy(w, 'D', 'Z', { ow: 50, conns: c.conns, start: zStart });
            const start = c.hFirst ? 1 * S : 1 * S + c.conns + 30 * S;
            const h = honest(w, 'D', 'H0', { ow: 50, minMs: 250, maxMs: 30 * S, think: 5 * S, start, seed: 1 });
            const rd = reader(w, 'D', 'R0', { ow: 50, start: start + 7 * S, seed: 2 });
            const end = start + 10 * 60 * S;
            await w.sim.run(end);
            const cpu = threadMs() - cpu0;
            // 06 REQ-S181: a frame waits in the queue for at most one changeset of each identity that has one there: Z's
            // and H0's (each an append, and the snapshot that may follow it), and its own one-way trip and the answer's
            const L = w.storage.longest;
            const each = (c.zAppend + L.snapshot) + (5 + L.snapshot);
            const bound = each + 2 * 50;
            const longestH = Math.max(0, ...h.waits.map((x) => x.to - x.from), h.pendingSince !== null ? end - h.pendingSince : 0);
            console.log(
                `${c.name}: in 10 min Z stored ${z.stored}; H0 stored ${h.stored}, the longest wait ${(longestH / S).toFixed(2)} s, its hellos answered in at most ${(Math.max(0, ...h.helloWaits) / S).toFixed(2)} s, ` +
                    `${h.connections} connection(s), ${h.beforeWelcome} ended before a welcome; R0 welcomed ${rd.welcomes} time(s) in ${rd.connections} connection(s), after ${rd.helloWaits.map((x) => (x / S).toFixed(2)).join(', ')} s; ` +
                    `the bound ${(bound / S).toFixed(2)} s; thread CPU ${cpu.toFixed(0)} ms`
            );
            expect([...w.storage.held.values()].every((n) => n === 1), 'every entry stored once').toBe(true);
            expect([rd.connections, rd.welcomes, rd.beforeWelcome], 'R0 welcomed in its first connection').toEqual([1, 1, 0]);
            expect(rd.helloWaits[0]!, "R0's hello answered within the bound").toBeLessThanOrEqual(bound);
            expect([h.connections, h.beforeWelcome], 'H0 welcomed in its first connection, and never sent away').toEqual([1, 0]);
            expect(Math.max(...h.helloWaits), "H0's hello answered within the bound").toBeLessThanOrEqual(bound);
            expect(h.waits.filter((x) => x.to > zStart + 5 * 60 * S).length, 'H0 stored after Z had been at it for five minutes').toBeGreaterThan(0);
            expect(longestH, "each of H0's changesets within the bound").toBeLessThanOrEqual(bound);
            expect(z.stored, 'Z stored too, one at a time').toBeGreaterThan(c.hFirst ? 0.8 * (9 * 60 * S) / (c.zAppend + 15 + 100) : 0.8 * (10 * 60 * S - c.conns - 30 * S) / (c.zAppend + 15 + 100));
        }, 600_000);
    }
});

/**
 * 06 REQ-S168 point 3 as restated in round 20: S + c + r × (max(2, k + 1) × M + (j + 1) × B + k × L_k) + L_k +
 * (min(n, q) + 1) × L_j + e × ((k + 1) × L_k + B), q = 2 × (j + 1) × (r × (j + 1) + e + 1). n counts the stores of the j
 * identities (Z) while H0 waits; r = 1 (H0's identity has no other writer); c = 0 (H0 never fails)
 */
function boundR20(w: World, k: number, j: number, from: number, to: number): { b: number; e: number; n: number; q: number } {
    const L = w.storage.longest;
    const B = 30 * S + 2 * 2 * 50;
    const Lk = L.snapshot + Math.max(L.refusal, L.append) + L.load;
    const Lj = L.snapshot + L.append + Math.max(L.snapshot, L.load);
    const refusals = w.storage.refusals.filter((r) => r.unit === 'D').map((r) => r.t);
    let e = 0;
    for (let i = 1; i < refusals.length; i++) if (refusals[i]! > from && refusals[i]! <= to && refusals[i]! - refusals[i - 1]! > 2 * M) e++;
    const n = w.storage.stores.filter((x) => x.unit === 'D' && x.who === 'Z' && x.t > from && x.t <= to).length;
    const r = 1;
    const q = 2 * (j + 1) * (r * (j + 1) + e + 1);
    return { b: from + r * (Math.max(2, k + 1) * M + (j + 1) * B + k * Lk) + Lk + (Math.min(n, q) + 1) * Lj + e * ((k + 1) * Lk + B), e, n, q };
}

const Z_CASES: ACase[] = [
    { name: "A's a1-worlds: k 2, refusals 120 s, 1 025 fillers stay, Z 4 conns 40 s appends, H, R0", fillers: MAX_LEDGERS + 1, refuse: 120 * S, minutes: 180, honest: true, seed: 19, z: { conns: 4, append: 40 * S, p: 0 }, reader: true },
    // Z with 07's back-off: sent away while it cools down (REQ-S176), back every 100 ms it cost 3 s of CPU, a join each time
    { name: "the same, Z's appends refused one time in five (Z fails sometimes; 07's back-off)", fillers: MAX_LEDGERS + 1, refuse: 120 * S, minutes: 180, honest: true, seed: 19, z: { conns: 4, append: 40 * S, p: 0.2, backoff: true }, reader: true },
];

describe("R20P-A1 / 06 REQ-S181, REQ-S168 point 3: Z next to the attackers (A's a1-worlds), and Z failing sometimes", () => {
    for (const c of Z_CASES) {
        it(c.name, async () => {
            const cpu0 = threadMs();
            const { w, h, z, rd, stats, attackFrom } = aWorld(c);
            const end = attackFrom + c.minutes * 60 * S;
            await w.sim.run(end);
            const cpu = threadMs() - cpu0;
            const zFailed = w.storage.refusals.some((r) => r.unit === 'D' && r.who === 'Z');
            // Z is one of the k when it failed (its tries), and one of the j (its stores) either way
            const k = 2 + (zFailed ? 1 : 0);
            const j = 1;
            const pending = h!.pendingSince ?? (h!.stored === 0 ? attackFrom + 30 * S : null);
            const over: string[] = [];
            let worst = 0;
            let worstAt = '';
            for (const x of [...h!.waits.map((y) => ({ ...y, open: false })), ...(pending !== null ? [{ from: pending, to: end, open: true }] : [])]) {
                const { b, e, n, q } = boundR20(w, k, j, x.from, x.to);
                const ratio = (x.to - x.from) / (b - x.from);
                if (ratio > worst) {
                    worst = ratio;
                    worstAt = `${((x.to - x.from) / S).toFixed(1)} s of ${((b - x.from) / S).toFixed(1)} s (e ${e}, n ${n}, q ${q})`;
                }
                if (x.to > b) over.push(`H0 from ${(x.from / S).toFixed(1)} s: ${x.open ? 'still waiting after' : 'stored after'} ${((x.to - x.from) / S).toFixed(1)} s > ${((b - x.from) / S).toFixed(1)} s (e ${e}, n ${n}, q ${q})`);
            }
            const zRefused = w.storage.refusals.filter((r) => r.unit === 'D' && r.who === 'Z').length;
            console.log(
                `${c.name}: ${c.minutes} min; X's stops of D ${stats.stops}, Z stored ${z!.stored} (refused ${zRefused}); H0 stored ${h!.stored} in ${h!.connections} connection(s) (${h!.beforeWelcome} ended before a welcome), the longest wait ${(100 * worst).toFixed(1)} % of its bound (${worstAt}); ` +
                    `R0 welcomed ${rd!.welcomes} time(s) in ${rd!.connections} connection(s) (${rd!.beforeWelcome} ended before a welcome); thread CPU ${cpu.toFixed(0)} ms`
            );
            expect([...w.storage.held.values()].every((n) => n === 1), 'every entry stored once').toBe(true);
            if (c.z!.p > 0) expect(zFailed, 'Z failed sometimes').toBe(true);
            expect(h!.waits.filter((x) => x.to > end - 3600 * S).length, 'H0 stored something in the last hour').toBeGreaterThan(0);
            expect(over).toEqual([]);
            expect(rd!.welcomes, 'R0 welcomed').toBeGreaterThan(0);
        }, 600_000);
    }
});
