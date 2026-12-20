/**
 * Round 17 of the protocol review, R17P-A1 as a property (06 REQ-S168 point 3, REQ-S177, REQ-S179; 10 LIM-180): the
 * storage takes time. Round 16's property (`hub.flood.r16.test.ts`) had a storage that settles in a microtask, so no
 * `hello` was ever queued behind an append: reviewer A's world (a refusal that takes 120 s, two attacking identities
 * each coming back as soon as its cool-down allows) held an honest writer of another identity back 2.1 to 3 times past
 * the bound, and for ever once (k − 1) × L ≥ M. Here every call of the storage (a load, a create, an append, a snapshot)
 * settles at a later moment of the world's clock, and nothing waits for the hub to be idle (a room whose queue waits for
 * a slow append never is): after each event the world yields once to the macrotask queue, which drains every microtask
 * the event set off.
 *
 * - The storage of a world: each kind of call (loads and creates, refused appends, stored appends, snapshots) is fast
 *   (0 to 5 ms) or slow: 10 s, 45 s, 61 s, 120 s, 300 s or 400 s, below and above the session's ACK_TIMEOUT_MS and up to
 *   and beyond M; slow always, or only sometimes (one call in ten, or in three). Profiles: slow refusals, slow
 *   snapshots (the probe of REQ-S44 point 5 among them), slow loads, slow stores, everything slow, sometimes slow.
 * - Attackers, as in round 16 (one to three identities per document, some on several documents, one to three agents
 *   each; refused plainly, with the mark of REQ-S57, or either; some stored now and then): pollers (a connection every
 *   100 ms to 3 s, `hello` and `submit` at once), lurkers (members that submit when another member joins), and reviewer A's
 *   X (`cool`): a visit is a new connection with `hello` and `submit`; it knows REQ-S176 and comes back the moment its
 *   identity's cool-down ends, 100 ms after it is sent away or disconnected by another's stop.
 * - Honest writers and readers are sessions as 07 times them: a tick every PING_INTERVAL_MS gives the connection up when
 *   the `hello` or the changeset in flight has had no answer for ACK_TIMEOUT_MS, or a ping none for PING_TIMEOUT_MS
 *   (anything that arrives answers a ping); a ping on every other tick; after any close the next connection follows 07
 *   §5.4's back-off (`min(maxMs, minMs × 2^n) × (0.5 + r/2)`, the first at once; `n` back to 0 at an ack, and at a tick
 *   15 s after a welcome). Every back-off 07 allows (REQ-C82). One changeset in flight, sent again after every welcome.
 *   Honest appends are stored (after the storage's time).
 *
 * Checked: REQ-S168 point 3 for every honest writer whose identity no attacker has: each changeset is stored within
 * S + c + r × (max(2, k + 1) × M + (j + 1) × B + k × L_k) + L_k + (n + 1) × L_j (06, round 17), where L_k is the
 * longest the storage takes for one try of an attacker (the probe snapshot made for it, its append, and the load of the
 * next room after its stop, or the snapshot after it when it is stored), L_j for one store of an honest writer (its
 * probe snapshot, its append, and the snapshot or load after it), n the number of changesets of other writers (not the
 * k identities') stored while it waits, and r the rounds of the turn: 1, and one more for each of those of its own
 * identity (another session of the same user). r = 1 and n = j when each of the others stores one: the bound is then
 * S + c + max(2, k + 1) × M + (j + 1) × B + (k + 1) × L_k + (j + 1) × L_j. The author's first runs: seed 5 (stores of
 * 300 s) had h2 wait 2 198.8 s while H3 and H4, whose sessions came back sooner, stored eight (an identity that has
 * never failed gives way to nobody); seed 8 (refusals of 120 s) had h5 wait 1 741.3 s while h3, of its own identity,
 * stored six, each followed by a try of each of the three attacking identities (10 LIM-181). c = 0 (honest appends are
 * stored). Every entry is stored at most once, no honest
 * changeset is refused, and no identity stops a room more than 45 times in any hour (REQ-S176).
 *
 * Round 18 (R18P-A1): a busy writer (`Busy`), of an identity that never fails and always has something to store (10
 * LIM-181): one to four connections, each sending a fresh changeset as soon as the last one is acknowledged, its stores
 * slow. It is one of the j identities while it is there, and its stores are among the n. Next to it the attackers'
 * tries stop the room seldom enough that the document goes 2M without a failed append while an honest writer waits:
 * the hub forgets the ledger at the next store (`empty`), the turn ends (2M + APPEND_WAITER_MS after the last failure),
 * and every attacking identity has a first failure again. Round 17's bound counted those once (reviewer A, `r18a-slow`:
 * H0 waited 7 122.9 s against 5 942.7 s, 119.9 %; four hours 134.8 %), so the bound is now 06's restated one: plus
 * e × ((k + 1) × L_k + B), e the failed appends of the k identities while it waits that came more than 2M after the
 * document's previous failed append. `renewed` counts the ledgers made again after one was forgotten (a deletion inside
 * the run). BUSY_RUNS (default 6) random worlds with a busy writer, from SLOW_FIRST.
 *
 * Round 19 (R19P-A1, 06 REQ-S129): in every world, no ledger is forgotten within 2M of a failed append of its document
 * (the hub's `forget`, watched). CAP_RUNS (default 4) random worlds under MAX_LEDGERS pressure from ledgers REQ-S126
 * protects (`capPressure`: 1 025 to 1 500 documents made to fail once by an identity F that keeps a connection to each,
 * a third of them leaving later; resetters that store after each stop and leave; no readers, no busy writers), from
 * SLOW_FIRST. On the round-18 hub seeds 3, 4 and 8 of 1–8 forgot d0's or d1's ledger 0.1 s to 520 s after a failed
 * append (`logs/cap-old.log` of the round-19 fix); the bound itself held there (A's worlds, `hub.r19.test.ts`, are
 * where it did not).
 *
 * Round 20 (R20P-A1, the user's decision: per-identity fair queueing, 06 REQ-S181): the bound is the one 06 restates
 * (REQ-S168 point 3): of the n stores of other writers while it waits, at most q = 2 × (j + 1) × (r × (j + 1) + e + 1)
 * hold it back (each frame it takes, and each of the frames of the writers whose turn it waits for, waits for at most
 * one changeset of each identity), so the term is (min(n, q) + 1) × L_j (SLOW_BOUND=r18: round 18's (n + 1) × L_j).
 * MANY_RUNS (default 8) random worlds whose busy writer has 4, 13, 30 or 70 connections (reviewer A's a7-busy) and
 * stores of 1 s to 45 s, next to the attackers, honest writers and readers, from SLOW_FIRST; every reader that came is
 * welcomed at least once where no one storage call takes longer than ACK_TIMEOUT_MS (10 LIM-45). Before round 20 seed 7 of 1–12 broke the bound (h1, j 2, n 731: still waiting 738.5 s, bound
 * 736.5 s; Z1 with 70 connections, stores of 1 s): `logs/many-old-12.log` of the round-20 fix.
 *
 * SLOW_RUNS (default 6), SLOW_FIRST (1), SLOW_VERBOSE. A run that breaks prints its seed; SLOW_TRACE=<seed> (with
 * SLOW_TRACE_UNIT, default d0, and SLOW_TRACE_LINES, default 400) prints the end of what happened on that document.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Peer, Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage } from '../src/index';

const RUNS = Number(process.env.SLOW_RUNS ?? 6);
const BUSY_RUNS = Number(process.env.BUSY_RUNS ?? 6);
/**
 * SLOW_BOUND=r17: check round 17's bound instead of the restated one (e left out). It broke on round 18's code (R18P-A1);
 * since round 19 (`failedLately`, `unfailed`) e stays 0 in these worlds and it passes, as does a bound without the
 * (min(n, q) + 1) × L_j term: these busy-writer worlds reach neither term (round 24 reviewer A's QA4; the tidy fix's record,
 * docs/reviews/2026-12-14-wrapup-triage-server.md, says where e > 0 is reached)
 */
const OLD_BOUND = process.env.SLOW_BOUND === 'r17';
/** SLOW_BOUND=r18: round 18's bound, with n where round 20's has min(n, q) (06 REQ-S168 point 3, REQ-S181) */
const N_BOUND = OLD_BOUND || process.env.SLOW_BOUND === 'r18';
/** round 20 (R20P-A1): worlds whose busy writer has many connections (`many`), from SLOW_FIRST */
const MANY_RUNS = Number(process.env.MANY_RUNS ?? 8);
/** round 19: worlds under MAX_LEDGERS pressure from ledgers REQ-S126 protects (`capPressure`), from SLOW_FIRST */
const CAP_RUNS = Number(process.env.CAP_RUNS ?? 4);
const FIRST = Number(process.env.SLOW_FIRST ?? 1);
const { APPEND_RETRY_MAX_MS: M, APPEND_RETRY_MS: R, ACK_TIMEOUT_MS: ACK, PING_INTERVAL_MS: TICK, PING_TIMEOUT_MS: SILENCE } = LIMITS;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
/** the longest one way delay of a connection here */
const D_MOST = 100;
/** 07 REQ-C82: the longest back-off (RECONNECT_MOST_MS, 30 s), and two round trips for the hello and the changeset */
const B = 30 * S + 4 * D_MOST;
const FAST = 5;

type Outcome = 'ok' | 'refuse' | 'reload';
/** the kinds of storage calls whose time a world sets: loads (and creates), refused appends, stored appends, snapshots */
type Kind = 'load' | 'refuse' | 'ok' | 'snapshot';
/** round 18: and the stored appends of a busy writer, timed on their own */
type Call = Kind | 'busy';

/** the events of the world, by time (and in the order they were made, at the same time) */
class Events {
    private readonly heap: { at: number; n: number; run: () => unknown }[] = [];
    private made = 0;
    get size(): number {
        return this.heap.length;
    }
    get next(): number {
        return this.heap[0]?.at ?? Infinity;
    }
    push(at: number, run: () => unknown): void {
        const h = this.heap;
        const e = { at, n: this.made++, run };
        h.push(e);
        let i = h.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (!this.before(e, h[p]!)) break;
            h[i] = h[p]!;
            i = p;
        }
        h[i] = e;
    }
    pop(): { at: number; run: () => unknown } {
        const h = this.heap;
        const top = h[0]!;
        const last = h.pop()!;
        if (h.length > 0) {
            let i = 0;
            for (;;) {
                const l = 2 * i + 1;
                if (l >= h.length) break;
                const r = l + 1;
                const c = r < h.length && this.before(h[r]!, h[l]!) ? r : l;
                if (!this.before(h[c]!, last)) break;
                h[i] = h[c]!;
                i = c;
            }
            h[i] = last;
        }
        return top;
    }
    private before(a: { at: number; n: number }, b: { at: number; n: number }): boolean {
        return a.at < b.at || (a.at === b.at && a.n < b.n);
    }
}

interface World {
    t: number;
    q: Events;
    hub: Hub;
    storage: SlowStorage;
    stops: Map<string, number>;
    lines: string[];
    /** round 18: the identities of the busy writers (their stored appends are timed as `busy`) */
    busyWho: Set<string>;
    /** round 18: the ledger each document had at its last failure, and how often it was a new one (the last forgotten) */
    ledgerAt: Map<string, object>;
    renewed: Map<string, number>;
    /** SLOW_TRACE=<seed>: what happened on SLOW_TRACE_UNIT (default d0), for the author's diagnosis */
    trace?: { unit: string; lines: string[] };
}

function note(w: World, unit: string, text: string): void {
    if (w.trace && w.trace.unit === unit) w.trace.lines.push(`${(w.t / S).toFixed(3)} ${text}`);
}

/**
 * A storage whose every call settles `delay(kind)` ms after it was made (an event of the world), with what the rule
 * says for an append. It keeps every refusal (the attackers that know REQ-S176 read their stops from it, as the hub's
 * ledger stamps them: when the refusal comes back) and how often each entry was stored (at most once: safety).
 */
class SlowStorage implements Storage {
    readonly inner = new MemoryStorage();
    readonly held = new Map<string, number>();
    readonly refusals: { unit: string; who: string; t: number }[] = [];
    /** every append stored, when it was (n of the bound counts those of other writers while one waits) */
    readonly stores: { unit: string; who: string; client: string; t: number }[] = [];
    /** round 19: the last refused append of each document, and who hears of each refusal (the cap worlds' resetters) */
    readonly lastRefusal = new Map<string, number>();
    readonly onRefusal: ((unit: string, who: string) => void)[] = [];
    calls = 0;
    constructor(
        private readonly w: World,
        private readonly rule: (unit: string, entry: Entry) => Outcome,
        private readonly delay: (kind: Call) => number
    ) {}
    private later<T>(unit: string, kind: Call, run: () => T | Promise<T>): Promise<T> {
        this.calls++;
        const d = this.delay(kind);
        note(this.w, unit, `storage ${kind} called, ${d} ms`);
        return new Promise<T>((resolve, reject) =>
            this.w.q.push(this.w.t + d, () => {
                try {
                    Promise.resolve(run()).then(resolve, reject);
                } catch (e) {
                    reject(e);
                }
            })
        );
    }
    load(unit: string) {
        return this.later(unit, 'load', () => this.inner.load(unit));
    }
    create(unit: string, s: StoredSnapshot) {
        return this.later(unit, 'load', () => this.inner.create(unit, s));
    }
    append(unit: string, entry: Entry) {
        const o = this.rule(unit, entry);
        note(this.w, unit, `append of ${entry.client} (${entry.user}) seq ${entry.seq}: ${o}`);
        return this.later(unit, o !== 'ok' ? 'refuse' : this.w.busyWho.has(entry.user) ? 'busy' : 'ok', () => {
            if (o !== 'ok') {
                this.refusals.push({ unit, who: entry.user, t: this.w.t });
                this.lastRefusal.set(unit, this.w.t);
                for (const f of this.onRefusal) f(unit, entry.user);
                throw o === 'reload' ? Object.assign(new Error(`append of ${entry.client} refused; load the document again`), { reload: true }) : new Error(`append of ${entry.client} refused`);
            }
            const k = `${unit} ${entry.client} ${entry.seq}`;
            this.held.set(k, (this.held.get(k) ?? 0) + 1);
            this.stores.push({ unit, who: entry.user, client: entry.client, t: this.w.t });
            return this.inner.append(unit, entry);
        });
    }
    saveSnapshot(unit: string, s: StoredSnapshot) {
        return this.later(unit, 'snapshot', () => this.inner.saveSnapshot(unit, s));
    }
}

interface Frame {
    type: string;
    code?: string;
    seq?: number;
    rev?: number;
    client?: string;
    leave?: boolean;
    msg?: string;
}

const hello = (unit: string, key: string, conn: number, token: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn, token });
const submit = (seq: number, base: number, text: string) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] });
const ping = (t: number, rev?: number) => JSON.stringify(rev === undefined ? { type: 'ping', t } : { type: 'ping', t, rev });

/** a connection: frames take `d` ms each way; either side may close it */
class Link {
    readonly peer: Peer;
    private serverGone = false;
    private clientGone = false;
    constructor(
        private readonly w: World,
        private readonly d: number,
        private readonly onFrame: (f: Frame) => void,
        private readonly onClose: () => void
    ) {
        this.peer = w.hub.accept({
            send: (raw) => {
                if (this.clientGone) return;
                const f = JSON.parse(raw) as Frame;
                w.q.push(w.t + d, () => {
                    if (!this.clientGone) this.onFrame(f);
                });
            },
            close: () => {
                if (this.serverGone) return;
                this.serverGone = true;
                void this.peer.closed();
                w.q.push(w.t + d, () => {
                    if (this.clientGone) return;
                    this.clientGone = true;
                    this.onClose();
                });
            },
        });
    }
    send(text: string): void {
        if (this.clientGone) return;
        this.w.q.push(this.w.t + this.d, () => (this.serverGone ? undefined : void this.peer.message(text)));
    }
    close(): void {
        if (this.clientGone) return;
        this.clientGone = true;
        this.w.q.push(this.w.t + this.d, () => {
            if (this.serverGone) return;
            this.serverGone = true;
            void this.peer.closed();
        });
    }
}

interface Rand {
    int(a: number, b: number): number;
    chance(p: number): boolean;
    pick<T>(xs: readonly T[]): T;
    fraction(): number;
}
function rand(seed: number): Rand {
    const r = seeded(seed);
    return {
        int: (a, b) => r.int(a, b),
        chance: (p) => r.int(0, 999_999) < p * 1_000_000,
        pick: (xs) => xs[r.int(0, xs.length - 1)]!,
        fraction: () => r.int(0, 999_999) / 1_000_000,
    };
}

interface Waited {
    since: number;
    until: number;
}

/**
 * A session as 07 times it (see the header): a writer with one changeset in flight, or a reader. It is present (started)
 * or away (closed); `edit` makes something to store.
 */
class Session {
    link: Link | null = null;
    live = false;
    present = false;
    leftAt = -Infinity;
    pending: { seq: number; since: number } | null = null;
    edits = 0;
    seq = 0;
    attempts = 0;
    rev = 0;
    conn = 0;
    wake = 0;
    private ticks = 0;
    private helloAt: number | null = null;
    private sentAt = 0;
    private pingAt: number | null = null;
    private welcomedAt: number | null = null;
    /** when it wanted something stored: [from, to) */
    readonly wanted: [number, number][] = [];
    readonly done: Waited[] = [];
    connections = 0;
    giveUps = 0;
    /** round 20: welcomes, and how long each took after its hello */
    welcomes = 0;
    readonly helloWaits: number[] = [];
    constructor(
        private readonly w: World,
        readonly name: string,
        readonly who: string,
        readonly unit: string,
        readonly d: number,
        readonly minMs: number,
        readonly maxMs: number,
        private readonly r: Rand,
        private readonly bad: (why: string) => void,
        readonly reader = false
    ) {}
    /** 07 §5.4 */
    private backoff(n: number): number {
        return Math.min(this.maxMs, this.minMs * 2 ** Math.min(n, 20)) * (0.5 + this.r.fraction() / 2);
    }
    arrive(): void {
        if (this.present) return;
        this.present = true;
        // REQ-S168: back after a break longer than B, the bound runs from now
        if (this.pending && this.w.t - this.leftAt > B) this.pending.since = this.w.t;
        this.attempts = 0;
        this.connect();
        const tick = ++this.ticks;
        const go = () => {
            if (tick !== this.ticks) return;
            this.tickNow();
            this.w.q.push(this.w.t + TICK, go);
        };
        this.w.q.push(this.w.t + TICK, go);
    }
    leave(): void {
        if (!this.present) return;
        this.present = false;
        this.leftAt = this.w.t;
        this.wake++;
        this.ticks++;
        const l = this.link;
        this.drop();
        l?.close();
    }
    edit(): void {
        if (!this.present || this.reader) return;
        this.edits++;
        this.take();
    }
    private take(): void {
        if (this.pending || this.edits === 0) return;
        this.edits = 0;
        this.pending = { seq: ++this.seq, since: this.w.t };
        this.wanted.push([this.w.t, Infinity]);
        if (this.live) this.send();
    }
    private send(): void {
        note(this.w, this.unit, `${this.name} sends seq ${this.pending!.seq}`);
        this.sentAt = this.w.t;
        this.link!.send(submit(this.pending!.seq, this.rev, `${this.name}x${this.pending!.seq}`));
    }
    /** 07 `tickNow` */
    private tickNow(): void {
        const link = this.link;
        if (!link) return;
        const now = this.w.t;
        if (this.helloAt !== null && now - this.helloAt > ACK) return this.giveUp();
        if (this.pending && this.live && now - this.sentAt > ACK) return this.giveUp();
        if (this.pingAt !== null) {
            if (now - this.pingAt > SILENCE) this.giveUp();
            return;
        }
        if (this.welcomedAt !== null && now - this.welcomedAt >= TICK) this.attempts = 0;
        this.pingAt = now;
        link.send(ping(now, this.live && !this.pending ? this.rev : undefined));
    }
    private giveUp(): void {
        note(this.w, this.unit, `${this.name} gives up (hello ${this.helloAt !== null}, pending ${this.pending?.seq})`);
        this.giveUps++;
        const l = this.link;
        this.drop();
        l?.close();
        this.afterClose();
    }
    private drop(): void {
        this.link = null;
        this.live = false;
        this.helloAt = null;
        this.pingAt = null;
        this.welcomedAt = null;
    }
    private afterClose(): void {
        if (!this.present) return;
        const wake = ++this.wake;
        const delay = this.attempts === 0 ? 0 : Math.max(1, Math.round(this.backoff(this.attempts - 1)));
        this.attempts++;
        this.w.q.push(this.w.t + delay, () => {
            if (wake === this.wake && this.present) this.connect();
        });
    }
    private connect(): void {
        note(this.w, this.unit, `${this.name} connects (pending ${this.pending?.seq})`);
        this.connections++;
        const link = new Link(
            this.w,
            this.d,
            (f) => this.frame(link, f),
            () => this.closed(link)
        );
        this.link = link;
        this.helloAt = this.w.t;
        link.send(hello(this.unit, this.name, ++this.conn, this.reader ? `r:${this.who}` : this.who));
    }
    private frame(link: Link, f: Frame): void {
        if (link !== this.link) return;
        this.pingAt = null;
        if (f.type !== 'presence' && f.type !== 'pong' && f.type !== 'op') note(this.w, this.unit, `${this.name} hears ${f.type}${f.code ? ` ${f.code}` : ''}${f.seq !== undefined ? ` seq ${f.seq}` : ''}${f.msg ? ` (${f.msg.slice(0, 40)})` : ''}`);
        if (f.type === 'welcome') {
            this.welcomes++;
            if (this.helloAt !== null) this.helloWaits.push(this.w.t - this.helloAt);
            this.helloAt = null;
            this.live = true;
            this.welcomedAt = this.w.t;
            this.rev = f.rev!;
            if (this.pending && f.seq! >= this.pending.seq) this.stored();
            if (this.pending) this.send();
        } else if (f.type === 'ack') {
            this.rev = f.rev!;
            if (this.pending && f.seq === this.pending.seq) {
                this.attempts = 0;
                this.stored();
            }
        } else if (f.type === 'op') this.rev = f.rev!;
        else if (f.type === 'reject') this.bad(`${this.name} (${this.who}) on ${this.unit}: its changeset ${f.seq} was refused: ${f.code} ${f.msg}`);
        else if (f.type === 'error') {
            // 07 `onError`: not fatal, the connection is dropped at once
            this.drop();
            link.close();
            this.afterClose();
        }
    }
    private stored(): void {
        const p = this.pending!;
        this.done.push({ since: p.since, until: this.w.t });
        this.wanted.at(-1)![1] = this.w.t;
        this.pending = null;
        this.take();
    }
    private closed(link: Link): void {
        if (link !== this.link) return;
        this.drop();
        this.afterClose();
    }
}

/** one of an attacker's changesets, as it sees it */
interface Mine {
    seq: number;
    key: string;
    tries: number;
    last: number;
    refused: boolean;
}

/**
 * a hostile agent: round 16's poller and lurker, and reviewer A's X (`cool`, see the header). Like A's X it keeps its
 * records few: it sends again its oldest changeset that is not refused once that changeset's own wait has passed, so
 * that it is refused after MAX tries (told: its record makes room) and the ledger does not fill; else a fresh seq (now
 * and then under a new client id).
 */
class Attacker {
    private link: Link | null = null;
    private live = false;
    private rev = 0;
    private conn = 0;
    private key: string;
    private keys = 0;
    private seq = 0;
    private readonly mine: Mine[] = [];
    private refusedLast = false;
    private fired: Mine | null = null;
    visits = 0;
    readonly answers = new Map<string, number>();
    constructor(
        private readonly w: World,
        private readonly name: string,
        readonly who: string,
        readonly unit: string,
        readonly kind: 'poll' | 'lurk' | 'cool',
        readonly every: number,
        private readonly gap: number,
        private readonly d: number,
        private readonly r: Rand
    ) {
        this.key = `${name}k0`;
    }
    start(at: number): void {
        this.w.q.push(at, () => (this.kind === 'poll' ? this.poll() : this.kind === 'lurk' ? this.lurk() : this.cool()));
    }
    private heard(c: Mine | null, f: Frame): void {
        if (f.type === 'welcome' || f.type === 'ack' || f.type === 'op') this.rev = Math.max(this.rev, f.rev!);
        if (f.type !== 'welcome' && f.type !== 'op' && f.type !== 'presence' && f.type !== 'check' && f.type !== 'pong') {
            const k = `${f.type}${f.code ? `:${f.code}` : ''}${f.type === 'error' ? `:${f.msg?.slice(0, 20)}` : ''}`;
            this.answers.set(k, (this.answers.get(k) ?? 0) + 1);
        }
        if (!c) return;
        if (f.type === 'reject' && f.seq === c.seq) c.refused = this.refusedLast = true;
        else if (f.type === 'ack' && f.seq === c.seq) c.refused = true;
        else if (f.type === 'error' && f.msg?.startsWith('the server could not continue') === true) {
            c.tries++;
            c.last = this.w.t;
        }
        if (c.refused) this.mine.splice(this.mine.indexOf(c) >>> 0, 1);
    }
    private next(key?: string): Mine {
        const t = this.w.t;
        const after = this.refusedLast;
        this.refusedLast = false;
        const due = this.mine.find((c) => !c.refused && c.tries > 0 && (!after || c.tries < 2) && (key === undefined || c.key === key) && t - c.last >= R * 2 ** (c.tries - 1));
        if (due && !this.r.chance(0.1)) return due;
        if (key === undefined && this.r.chance(0.02)) this.key = `${this.name}k${++this.keys}`;
        const c: Mine = { seq: ++this.seq, key: key ?? this.key, tries: 0, last: 0, refused: false };
        this.mine.push(c);
        return c;
    }
    private poll(): void {
        this.visits++;
        const c = this.next();
        const link = new Link(
            this.w,
            this.d,
            (f) => this.heard(c, f),
            () => {}
        );
        link.send(hello(this.unit, c.key, ++this.conn, this.who));
        link.send(submit(c.seq, this.rev, `${this.name}y${c.seq}`));
        // gone after a round trip: a `hello` that waits in a busy room is dropped with its connection
        this.w.q.push(this.w.t + 2 * this.d + 1, () => link.close());
        this.w.q.push(this.w.t + this.every, () => this.poll());
    }
    private lurk(): void {
        this.visits++;
        const link = new Link(
            this.w,
            this.d,
            (f) => {
                if (link !== this.link) return;
                this.heard(this.fired, f);
                if (f.type === 'welcome') this.live = true;
                else if (f.type === 'presence' && f.leave !== true && f.client !== this.key && this.live) this.fire();
            },
            () => {
                if (link !== this.link) return;
                this.link = null;
                this.live = false;
                this.w.q.push(this.w.t + this.gap, () => this.lurk());
            }
        );
        this.link = link;
        this.live = false;
        link.send(hello(this.unit, this.key, ++this.conn, this.who));
        const tick = () => {
            if (link !== this.link) return;
            if (this.live) this.fire();
            this.w.q.push(this.w.t + this.every, tick);
        };
        this.w.q.push(this.w.t + this.every, tick);
    }
    private fire(): void {
        const c = this.next(this.key);
        this.fired = c;
        this.link?.send(submit(c.seq, this.rev, `${this.name}y${c.seq}`));
    }
    /** REQ-S176 as its identity's refusals on this document give it: when the cool-down after the last one ends */
    private cooledAt(): number {
        let stops = 0;
        let at = -Infinity;
        for (const x of this.w.storage.refusals) {
            if (x.who !== this.who || x.unit !== this.unit) continue;
            stops = x.t - at > 2 * M ? 1 : stops + 1;
            at = x.t;
        }
        return stops === 0 ? -Infinity : at + Math.min(M, R * 2 ** (stops - 1));
    }
    private cool(): void {
        this.visits++;
        const since = this.w.t;
        const c = this.next();
        let done = false;
        const again = (at: number) => {
            done = true;
            this.w.q.push(Math.max(at, this.w.t + 1), () => this.cool());
        };
        const link = new Link(
            this.w,
            this.d,
            (f) => {
                this.heard(c, f);
                if (done) return;
                if (f.type === 'error' && f.msg?.startsWith('the server could not continue') === true && this.w.storage.refusals.some((x) => x.who === this.who && x.unit === this.unit && x.t >= since)) {
                    link.close();
                    return again(this.cooledAt() + 1);
                }
                if (f.type === 'error' || f.type === 'reject' || f.type === 'ack') {
                    link.close();
                    again(this.w.t + this.gap);
                }
            },
            () => {
                if (!done) again(this.w.t + this.gap);
            }
        );
        link.send(hello(this.unit, c.key, ++this.conn, this.who));
        link.send(submit(c.seq, this.rev, `${this.name}y${c.seq}`));
    }
}

/**
 * Round 18 (R18P-A1): a busy writer (see the header), as reviewer A's Z: an identity of its own whose appends are always
 * stored, `conns` connections each with one changeset in flight, the next sent `think` ms after the last is acknowledged
 * (or named by a welcome), back `gap` ms after any disconnection; there from `from` to `to`
 */
class Busy {
    stored = 0;
    private conn = 0;
    constructor(
        private readonly w: World,
        readonly name: string,
        readonly who: string,
        readonly unit: string,
        readonly conns: number,
        private readonly d: number,
        private readonly think: number,
        private readonly gap: number,
        readonly from: number,
        readonly to: number,
        private readonly bad: (why: string) => void
    ) {}
    start(): void {
        for (let i = 0; i < this.conns; i++) {
            const st = { seq: 0, rev: 0 };
            this.w.q.push(this.from + i, () => this.visit(i, st));
        }
    }
    private visit(i: number, st: { seq: number; rev: number }): void {
        if (this.w.t > this.to) return;
        const key = `${this.name}c${i}`;
        let done = false;
        const next = () => {
            if (this.w.t > this.to) {
                done = true;
                link.close();
                return;
            }
            const send = () => {
                if (!done) link.send(submit(st.seq, st.rev, `${key}z${st.seq}`));
            };
            if (this.think > 0) this.w.q.push(this.w.t + this.think, send);
            else send();
        };
        const link = new Link(
            this.w,
            this.d,
            (f) => {
                if (f.type === 'welcome' || f.type === 'ack' || f.type === 'op') st.rev = Math.max(st.rev, f.rev!);
                if (done) return;
                if (f.type === 'welcome') {
                    if (st.seq === 0) st.seq = 1;
                    else if (f.seq! >= st.seq) {
                        this.stored++;
                        st.seq++;
                    }
                    next();
                } else if (f.type === 'ack' && f.seq === st.seq) {
                    this.stored++;
                    st.seq++;
                    next();
                } else if (f.type === 'reject') this.bad(`busy ${key} (${this.who}) on ${this.unit}: its changeset ${f.seq} was refused: ${f.code} ${f.msg}`);
                else if (f.type === 'error') {
                    done = true;
                    link.close();
                    this.w.q.push(this.w.t + this.gap, () => this.visit(i, st));
                }
            },
            () => {
                if (done) return;
                done = true;
                this.w.q.push(this.w.t + this.gap, () => this.visit(i, st));
            }
        );
        link.send(hello(this.unit, key, ++this.conn, this.who));
    }
}

interface Config {
    docs: string[];
    hostile: Map<string, Set<string>>;
    honest: Session[];
    readers: Session[];
    attackers: Attacker[];
    /** round 18: busy writers (none in round 17's worlds) */
    busy: Busy[];
    lastLeave: number;
    /** the longest the storage takes for one try of an attacker (L_k) and one store of an honest writer (L_j) */
    lk: number;
    lj: number;
    /** round 20: the longest one storage call may take (10 LIM-45: a hello behind one longer than ACK_TIMEOUT_MS is given up) */
    call?: number;
    what: string;
}

interface Timing {
    slow: Record<Kind, number>;
    /** the chance a call of the kind is slow */
    p: Record<Kind, number>;
    /** round 18: how long a busy writer's append takes to be stored (FAST when there is none) */
    busy?: number;
}

/**
 * L_k and L_j of the bound (see the header) for a storage timed so; `stores`: the attackers' appends are stored now and
 * then. Round 18: L_j is for a store of any writer outside the k identities, a busy writer's too
 */
function tries(t: Timing, stores: boolean): { lk: number; lj: number } {
    const most = (k: Kind) => (t.p[k] > 0 ? Math.max(t.slow[k], FAST) : FAST);
    const failed = most('snapshot') + most('refuse') + most('load');
    const store = most('snapshot') + Math.max(most('ok'), t.busy ?? FAST) + Math.max(most('snapshot'), most('load'));
    return { lk: stores ? Math.max(failed, store) : failed, lj: store };
}

function timedDelay(t: Timing, r: Rand): (k: Call) => number {
    return (k) => (k === 'busy' ? (t.busy ?? FAST) : t.p[k] > 0 && r.chance(t.p[k]) ? t.slow[k] : r.int(0, FAST));
}

function makeWorld(rule: (unit: string, e: Entry) => Outcome, delay: (k: Call) => number): World {
    const w = { t: 0, q: new Events(), stops: new Map<string, number>(), lines: [] as string[], busyWho: new Set<string>(), ledgerAt: new Map(), renewed: new Map() } as World;
    w.storage = new SlowStorage(w, rule, delay);
    w.hub = new Hub({
        storage: w.storage,
        create: () => book(1, 2, 2),
        authenticate: (token: string | undefined) => (token === undefined ? null : token.startsWith('r:') ? { user: token.slice(2), role: 'reader' as const } : { user: token, role: 'writer' as const }),
        room: {
            clientId: (k: string) => k,
            onEvent: (e) => {
                if (e.type === 'failed') w.stops.set(e.unit, (w.stops.get(e.unit) ?? 0) + 1);
                // round 18: the ledger at this failure (the room told it before the event); another object than at the last
                // one: the hub forgot that one meanwhile
                if (e.type === 'failed') {
                    const l = (w.hub as unknown as { ledgers: Map<string, object> }).ledgers.get(e.unit);
                    const was = w.ledgerAt.get(e.unit);
                    if (l !== undefined) {
                        if (was !== undefined && was !== l) w.renewed.set(e.unit, (w.renewed.get(e.unit) ?? 0) + 1);
                        w.ledgerAt.set(e.unit, l);
                    }
                }
                // the waiters once the stop has registered those it disconnected (after the event)
                if (w.trace && e.type === 'failed')
                    queueMicrotask(() => {
                        const l = (w.hub as unknown as { ledgers: Map<string, { waiters: Map<string, number> }> }).ledgers.get(e.unit);
                        note(w, e.unit, `STOP: ${e.msg.slice(0, 50)}; waiters ${l ? [...l.waiters].map(([k, t]) => `${k}@${(t / S).toFixed(1)}`).join(' ') : '-'}`);
                    });
            },
        },
        now: () => w.t,
    });
    // round 19 (R19P-A1, 06 REQ-S129): no ledger goes within 2M of a failed append of its document (the hub stamps the
    // stop when the refusal comes back, at this same moment); one that went, under MAX_LEDGERS pressure, began the
    // attackers' cool-downs again at R and registered nobody (reviewer A's a1-reset)
    const inside = w.hub as unknown as { forget(unit: string): void; ledgers: Map<string, unknown> };
    const forget = inside.forget;
    inside.forget = function (this: unknown, unit: string) {
        const at = w.storage.lastRefusal.get(unit);
        if (at !== undefined && w.t - at <= 2 * M) w.lines.push(`the ledger of ${unit} forgotten ${((w.t - at) / S).toFixed(1)} s after a failed append (${inside.ledgers.size} ledgers)`);
        return forget.call(this, unit);
    };
    return w;
}

const SLOW = [10 * S, 45 * S, 61 * S, 120 * S, 300 * S, 400 * S];

/**
 * a random world (see the header). Round 18 (`busy`): and on each document, three times in four, a busy writer `Z<i>`
 * (1 to 4 connections, one way 1 ms or 50 ms, the next changeset at once or 1 s or 5 s after the ack), there from the
 * first minute to the last honest writer's leaving or for 30 minutes; its stores take 5 s to 45 s. Drawn from a
 * random source of their own, after the rest: without `busy` every seed is the world round 17 drew
 */
function randomWorld(seed: number, busy = false, cap = false, many = false): { w: World; c: Config } {
    const r = rand(seed);
    const zr = rand(seed * 104_729 + 7);
    const kinds: Kind[] = ['load', 'refuse', 'ok', 'snapshot'];
    const timing: Timing = { slow: { load: FAST, refuse: FAST, ok: FAST, snapshot: FAST }, p: { load: 0, refuse: 0, ok: 0, snapshot: 0 } };
    // round 20 (`many`): as many connections as reviewer A's a7-busy (each draw takes one number, as before: the rest of
    // the world is the busy world of the same seed)
    const zs = Array.from({ length: 2 }, () => ({ on: zr.chance(0.75), conns: many ? zr.pick([4, 13, 30, 70]) : zr.int(1, 4), d: zr.pick([1, 1, 50]), think: zr.pick([0, 0, 0, 1000, 5000]), from: zr.int(0, 60 * S), long: zr.chance(0.5) }));
    if (busy) timing.busy = many ? zr.pick([1 * S, 1 * S, 5 * S, 20 * S, 45 * S]) : zr.pick([5 * S, 10 * S, 20 * S, 30 * S, 45 * S]);
    const profile = r.pick(['refusals', 'refusals', 'snapshots', 'loads', 'stores', 'everything', 'sometimes'] as const);
    const slowOnes: Kind[] = profile === 'refusals' ? ['refuse'] : profile === 'snapshots' ? ['snapshot'] : profile === 'loads' ? ['load'] : profile === 'stores' ? ['ok'] : kinds;
    for (const k of slowOnes) {
        // everything slow: up to 120 s each (a try is three calls)
        timing.slow[k] = profile === 'everything' ? r.pick(SLOW.slice(0, 4)) : r.pick(SLOW);
        timing.p[k] = profile === 'sometimes' ? r.pick([0.1, 0.3]) : r.chance(0.2) ? 0.5 : 1;
    }
    const owner = new Map<string, { mode: 'plain' | 'marked' | 'mixed'; store: number }>();
    const modes = new Map<string, { mode: 'plain' | 'marked' | 'mixed'; store: number }>();
    const rule = (_unit: string, e: Entry): Outcome => {
        // round 19 (`cap`): the fillers' appends are refused, the resetters' stored
        if (e.client.startsWith('fz')) return 'refuse';
        if (e.client.startsWith('ss')) return 'ok';
        const o = owner.get(e.client.replace(/k\d+$/, ''));
        if (!o) return 'ok';
        if (o.store > 0 && r.chance(o.store)) return 'ok';
        return o.mode === 'plain' ? 'refuse' : o.mode === 'marked' ? 'reload' : r.chance(0.5) ? 'refuse' : 'reload';
    };
    const w = makeWorld(rule, timedDelay(timing, rand(seed * 7919 + 1)));
    const docs = Array.from({ length: r.int(1, 2) }, (_, i) => `d${i}`);
    const pool = ['X0', 'X1', 'X2', 'X3', 'X4'];
    const hostile = new Map<string, Set<string>>();
    const attackers: Attacker[] = [];
    let a = 0;
    let stores = false;
    for (const doc of docs) {
        const ids = new Set<string>();
        const k = r.int(1, 3);
        while (ids.size < k) ids.add(r.pick(pool));
        hostile.set(doc, ids);
        for (const who of ids) {
            if (!modes.has(who)) modes.set(who, { mode: r.pick(['plain', 'plain', 'plain', 'marked', 'mixed'] as const), store: r.pick([0, 0, 0, 0.05, 0.25]) });
            if (modes.get(who)!.store > 0) stores = true;
            for (let n = r.int(1, 2); n > 0; n--) {
                const name = `x${a++}`;
                owner.set(name, modes.get(who)!);
                const kind = r.pick(['poll', 'lurk', 'cool', 'cool'] as const);
                // pollers no faster than every 100 ms (round 16's property has them every 10 ms, with a storage that answers
                // at once): every visit waits in the queue while a call is in flight, and a poller every 10 ms cost 46 s of
                // CPU a world (the author's seed 8)
                const every = kind === 'poll' ? r.pick([100, 100, 300, 1000, 3000]) : r.pick([200, 1000, 5000, 30_000]);
                const gap = kind === 'cool' ? r.pick([100, 100, 5000]) : r.pick([5, 50, 500]);
                const at = new Attacker(w, name, who, doc, kind, every, gap, r.pick([1, 2, 5, 20]), r);
                at.start(r.int(0, 20 * S));
                attackers.push(at);
            }
        }
    }
    const { lk, lj } = tries(timing, stores);
    const call = Math.max(timing.busy ?? 0, ...(Object.keys(timing.slow) as Kind[]).filter((k) => timing.p[k] > 0).map((k) => timing.slow[k]));
    const honest: Session[] = [];
    let h = 0;
    let lastLeave = 0;
    const bad = (why: string) => w.lines.push(`honest changeset refused: ${why}`);
    for (const doc of docs) {
        const n = r.int(1, 3);
        const k = hostile.get(doc)!.size;
        // long enough to see the bound broken: present for 4 to 24 minutes, or for the bound and more
        const est = Math.max(2, k + 1) * M + (n + 1) * B + (k + 1) * lk + (n + 1) * lj;
        for (let i = 0; i < n; i++) {
            const name = `h${h}`;
            const shared = honest.length > 0 && r.chance(0.2) ? r.pick(honest).who : null;
            const who = shared ?? `H${h}`;
            h++;
            const maxMs = r.pick([1000, 5000, 15_000, 30_000]);
            const minMs = r.pick([1, 250, 1000, 60_000]);
            const d = r.pick([2, 5, 25, 50, 100]);
            const hw = new Session(w, name, who, doc, d, minMs, maxMs, r, bad);
            honest.push(hw);
            let from = r.int(0, 60 * S);
            for (let visits = r.chance(0.25) ? 2 : 1; visits > 0; visits--) {
                const to = from + (r.chance(0.5) ? r.int(4 * MIN, 24 * MIN) : est + r.int(1, 10) * MIN);
                w.q.push(from, () => hw.arrive());
                for (let t = from + r.int(0, 10 * S); t < to; t += r.pick([5, 20, 60, 90]) * S) w.q.push(t, () => hw.edit());
                w.q.push(to, () => hw.leave());
                lastLeave = Math.max(lastLeave, to);
                from = to + r.pick([10 * S, 25 * S, 3 * MIN]);
            }
        }
    }
    const readers: Session[] = [];
    // round 19 (`cap`): no readers, whose connections kept every room loaded
    for (const doc of cap ? [] : docs) {
        for (let n = r.int(0, 2); n > 0; n--) {
            const rd = new Session(w, `r${readers.length}`, `r${readers.length}`, doc, r.pick([2, 50]), 250, 30_000, r, bad, true);
            w.q.push(r.int(0, 30 * S), () => rd.arrive());
            readers.push(rd);
        }
    }
    const busyWriters: Busy[] = [];
    if (busy) {
        docs.forEach((doc, i) => {
            const z = zs[i]!;
            if (!z.on) return;
            const who = `Z${i}`;
            w.busyWho.add(who);
            const zw = new Busy(w, `z${i}`, who, doc, z.conns, z.d, z.think, 100, z.from, z.long ? lastLeave : z.from + 30 * MIN, bad);
            zw.start();
            busyWriters.push(zw);
        });
    }
    const capText = cap ? capPressure(w, seed, docs, hostile, lastLeave) : '';
    const slowText = slowOnes.map((k) => `${k} ${timing.slow[k] / S} s${timing.p[k] < 1 ? ` (p ${timing.p[k]})` : ''}`).join(', ');
    const busyText = busy ? `; busy writers' stores ${(timing.busy ?? 0) / S} s (${busyWriters.map((z) => `${z.who} on ${z.unit} ${z.conns} conns`).join(', ') || 'none'})` : '';
    return { w, c: { docs, hostile, honest, readers, attackers, busy: busyWriters, lastLeave, lk, lj, call, what: `${profile}: ${slowText}${busyText}${capText}` } };
}

/**
 * Round 19 (R19P-A1, 06 REQ-S129, REQ-S126): the sweep under MAX_LEDGERS pressure from ledgers REQ-S126 protects, as in
 * reviewer A's a1-reset. A filler identity F makes 1 025, 1 100 or 1 500 documents fail once each (its appends refused)
 * in the first seconds and keeps a connection to each after the stop (a member of the reloaded room: the document down,
 * a connection counted); a third of those connections leave at a random moment (10 to 60 minutes later: protected no
 * more, and gone within 2M). On each document, three times in four, a resetter: after each refused append of an
 * attacking identity there, one of them stores a small changeset (the document up again) and leaves, so that the
 * document is up with no room whenever the honest writers are away or sent away (A's choreography; its stores are of
 * the k identities and count in no bound). Drawn from a random source of its own, after the rest
 */
function capPressure(w: World, seed: number, docs: string[], hostile: Map<string, Set<string>>, lastLeave: number): string {
    const cr = rand(seed * 15_485_863 + 11);
    const fillers = cr.pick([1025, 1100, 1500]);
    let conn = 0;
    let leaving = 0;
    for (let i = 0; i < fillers; i++) {
        const unit = `f${i}`;
        const leaves = cr.chance(1 / 3) ? cr.int(10, 60) * MIN : null;
        if (leaves !== null) leaving++;
        const stay = () => {
            const link = new Link(
                w,
                1,
                () => {},
                () => {}
            );
            link.send(hello(unit, `fz${i}b`, ++conn, 'F'));
            if (leaves !== null) w.q.push(w.t + leaves, () => link.close());
        };
        w.q.push(i, () => {
            let after = false;
            const link = new Link(
                w,
                1,
                (f) => {
                    if (f.type !== 'error' || after) return;
                    after = true;
                    link.close();
                    w.q.push(w.t + S, stay);
                },
                () => {
                    if (after) return;
                    after = true;
                    w.q.push(w.t + S, stay);
                }
            );
            link.send(hello(unit, `fz${i}a`, ++conn, 'F'));
            link.send(submit(1, 0, `F${i}`));
        });
    }
    const resetters: string[] = [];
    for (const doc of docs) {
        if (!cr.chance(0.75)) continue;
        const who = cr.pick([...hostile.get(doc)!]);
        resetters.push(`${who} on ${doc}`);
        let gen = 0;
        let n = 0;
        const reset = (g: number) => {
            if (g !== gen || w.t > lastLeave) return;
            let done = false;
            const key = `ss${doc}n${++n}`;
            const link = new Link(
                w,
                1,
                (f) => {
                    if (done) return;
                    if (f.type === 'welcome') link.send(submit(1, f.rev!, `${key}s`));
                    else if (f.type === 'ack') {
                        done = true;
                        link.close();
                    } else if (f.type === 'error' || f.type === 'reject') {
                        done = true;
                        link.close();
                        w.q.push(w.t + cr.pick([200, 1000]), () => reset(g));
                    }
                },
                () => {
                    if (done) return;
                    done = true;
                    w.q.push(w.t + cr.pick([200, 1000]), () => reset(g));
                }
            );
            link.send(hello(doc, key, ++conn, who));
        };
        w.storage.onRefusal.push((unit, by) => {
            if (unit !== doc || !hostile.get(doc)!.has(by)) return;
            const g = ++gen;
            w.q.push(w.t + 40, () => reset(g));
        });
    }
    return `; cap pressure: ${fillers} fillers (${leaving} leaving), resetters ${resetters.join(', ') || 'none'}`;
}

/**
 * REQ-S168 point 3's bound (06, round 17) for a changeset of `h` waiting from `since` to `until`: n is the number of
 * changesets of writers other than `h` and the k identities stored meanwhile (one store of each of j identities: n = j;
 * an identity that has never failed gives way to nobody, so with a storage that takes time one whose `submit`s reach the
 * room first stores several, 10 LIM-181); r the rounds of the turn, 1 and one more for each changeset of its own
 * identity another writer stored meanwhile (the turn is the identity's: after that store the k identities are tried
 * before it again, the author's seed 8 with refusals of 120 s).
 *
 * Round 18 (R18P-A1, 06 as restated): plus e × ((k + 1) × L_k + B), e the failed appends of the k identities in
 * (since, until] that came more than 2M after the document's previous failed append (the ledger may have been
 * forgotten and the turn has ended: each of the k identities fails once more registering nobody, one more failure
 * registers the writer, which may be away for up to B). A busy writer there meanwhile is one of the j identities.
 * `old`: round 17's bound (e left out), to show it broken
 */
function bound(w: World, c: Config, h: Session, since: number, until: number, old = false): { ms: number; k: number; j: number; n: number; r: number; e: number } {
    const hostile = c.hostile.get(h.unit)!;
    const k = hostile.size;
    const others = new Set<string>();
    for (const o of c.honest) {
        if (o.unit !== h.unit || o.who === h.who || hostile.has(o.who)) continue;
        if (o.wanted.some(([a, b]) => a <= until && b >= since)) others.add(o.who);
    }
    for (const z of c.busy) if (z.unit === h.unit && z.who !== h.who && z.from <= until && z.to >= since) others.add(z.who);
    const j = others.size;
    let n = 0;
    let r = 1;
    for (const x of w.storage.stores) {
        if (x.unit !== h.unit || x.t <= since || x.t > until || x.client === h.name || hostile.has(x.who)) continue;
        n++;
        if (x.who === h.who) r++;
    }
    let e = 0;
    let prev = -Infinity;
    for (const x of w.storage.refusals) {
        if (x.unit !== h.unit) continue;
        if (x.t > until) break;
        if (x.t > since && hostile.has(x.who) && prev !== -Infinity && x.t - prev > 2 * M) e++;
        prev = x.t;
    }
    if (old) e = 0;
    // round 20 (R20P-A1, 06 REQ-S181): each of the frames it takes waits for at most one changeset of each identity, so of
    // the n stores at most q = 2 × (j + 1) × (r × (j + 1) + e + 1) hold it back (round 18: n, SLOW_BOUND=r18)
    const q = 2 * (j + 1) * (r * (j + 1) + e + 1);
    const held = N_BOUND ? n : Math.min(n, q);
    return { ms: r * (Math.max(2, k + 1) * M + (j + 1) * B + k * c.lk) + c.lk + (held + 1) * c.lj + e * ((k + 1) * c.lk + B), k, j, n, r, e };
}

/** honest writers REQ-S168 point 3 covers: an identity no attacker has on any document (LIM-146: not a shared one) */
const covered = (c: Config, h: Session) => ![...c.hostile.values()].some((ids) => ids.has(h.who));

interface RunResult {
    broke: string[];
    worst: number;
    stored: number;
    stopsPerHour: number;
    mostAnHour: number;
    /** round 18: ledgers made again after the last was forgotten */
    renewed: number;
    cpuMs: number;
    summary: string;
}

/** the most stops one identity caused on one document in any hour (from the storage's refusals; REQ-S176: 45) */
function mostStops(w: World): number {
    const by = new Map<string, number[]>();
    for (const x of w.storage.refusals) {
        const k = `${x.unit} ${x.who}`;
        const l = by.get(k) ?? [];
        l.push(x.t);
        by.set(k, l);
    }
    let most = 0;
    for (const ts of by.values()) {
        let j = 0;
        for (let i = 0; i < ts.length; i++) {
            while (ts[i]! - ts[j]! >= HOUR) j++;
            most = Math.max(most, i - j + 1);
        }
    }
    return most;
}

async function runWorld(w: World, c: Config, until: number, seed: number | string): Promise<RunResult> {
    const cpu0 = process.threadCpuUsage();
    const broke: string[] = [];
    let steps = 0;
    while (w.q.size > 0 && w.q.next <= until) {
        const e = w.q.pop();
        w.t = e.at;
        e.run();
        await new Promise<void>((r) => setImmediate(r));
        if (++steps % 256 === 0) {
            for (const h of c.honest) {
                const p = h.pending;
                if (!p || !covered(c, h) || (!h.present && w.t - h.leftAt > B)) continue;
                const b = bound(w, c, h, p.since, w.t, OLD_BOUND);
                if (w.t - p.since > b.ms) broke.push(`${h.name} (${h.who}) on ${h.unit} (k ${b.k}, j ${b.j}, n ${b.n}, r ${b.r}, e ${b.e}, one way ${h.d} ms, backoff ${h.minMs}/${h.maxMs}): still waiting ${((w.t - p.since) / S).toFixed(1)} s after S = ${(p.since / S).toFixed(1)} s (bound ${(b.ms / S).toFixed(1)} s); ${h.connections} connections, ${h.giveUps} given up`);
            }
            if (broke.length > 0) break;
            if (w.t > c.lastLeave && c.honest.every((h) => !h.present)) break;
        }
    }
    let worst = 0;
    let stored = 0;
    let longest = 0;
    for (const h of c.honest) {
        if (!covered(c, h)) continue;
        for (const d of h.done) {
            stored++;
            const b = bound(w, c, h, d.since, d.until, OLD_BOUND);
            worst = Math.max(worst, (d.until - d.since) / b.ms);
            longest = Math.max(longest, d.until - d.since);
            if (d.until - d.since > b.ms) broke.push(`${h.name} (${h.who}) on ${h.unit} (k ${b.k}, j ${b.j}, n ${b.n}, r ${b.r}, e ${b.e}): stored ${((d.until - d.since) / S).toFixed(1)} s after S (bound ${(b.ms / S).toFixed(1)} s)`);
        }
    }
    for (const [k, n] of w.storage.held) if (n > 1) broke.push(`entry ${k} stored ${n} times`);
    const mostAnHour = mostStops(w);
    if (mostAnHour > 45) broke.push(`an identity stopped a room ${mostAnHour} times in an hour (REQ-S176: 45)`);
    broke.push(...w.lines);
    const u = process.threadCpuUsage(cpu0);
    let stops = 0;
    for (const n of w.stops.values()) stops += n;
    const simulated = Math.max(w.t, 1);
    const stopsPerHour = (stops * HOUR) / simulated / c.docs.length;
    let renewed = 0;
    for (const n of w.renewed.values()) renewed += n;
    const busyText = c.busy.length > 0 ? `, busy ${c.busy.map((z) => `${z.who} (${z.conns} connections, stored ${z.stored})`).join(' ')}` : '';
    // round 20: the readers' welcomes (connections, the longest a hello waited)
    const readerText = c.readers.map((x) => `${x.name} ${x.welcomes}/${x.connections}${x.helloWaits.length ? ` ${(Math.max(...x.helloWaits) / S).toFixed(1)} s` : ''}`).join(', ');
    const summary = `seed ${seed}: ${c.what}; L_k ${(c.lk / S).toFixed(1)} s, L_j ${(c.lj / S).toFixed(1)} s; ${c.docs.length} document(s), ${[...c.hostile.values()].map((s) => s.size).join('/')} hostile identities, ${c.attackers.length} agents (${c.attackers.map((x) => (x.kind === 'poll' ? `poll ${x.every}` : x.kind)).join(',')}), ${c.honest.length} honest, ${c.readers.length} readers${readerText ? ` (welcomes/connections: ${readerText})` : ''}${busyText}; ${(simulated / S).toFixed(0)} s simulated; ledgers made again ${renewed}; ${stored} honest changesets stored, the longest wait ${(longest / S).toFixed(1)} s, ${(worst * 100).toFixed(1)} % of its bound; ${stopsPerHour.toFixed(0)} stops an hour a document, one identity at most ${mostAnHour} in an hour; ${w.storage.calls} storage calls; thread CPU ${((u.user + u.system) / 1000).toFixed(0)} ms`;
    return { broke, worst, stored, stopsPerHour, mostAnHour, renewed, cpuMs: (u.user + u.system) / 1000, summary };
}

/** reviewer A's cases (`r17a-slow`): one document, A's X (`cool`, one way 1 ms), honest sessions editing every 5 s */
interface ACase {
    name: string;
    refuse: number;
    snapshot?: number;
    marked?: boolean;
    k: number;
    honest: number;
    ow: number;
    minutes: number;
    seed: number;
    xRetry?: number;
    minMs?: number;
    /** round 18: a busy writer Z (one way 1 ms) with this many connections, from 12 s, its stores taking `busyOk` */
    busy?: number;
    busyOk?: number;
}
const A_CASES: ACase[] = [
    { name: 'fast', refuse: 5, k: 1, honest: 1, ow: 50, minutes: 60, seed: 1 },
    { name: 'refusal 30 s', refuse: 30 * S, k: 1, honest: 1, ow: 50, minutes: 60, seed: 1 },
    { name: 'refusal 120 s', refuse: 120 * S, k: 1, honest: 1, ow: 50, minutes: 60, seed: 1 },
    { name: 'refusal 120 s marked', refuse: 120 * S, marked: true, k: 1, honest: 1, ow: 50, minutes: 60, seed: 1 },
    { name: 'refusal 120 s, k 2', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 90, seed: 2 },
    { name: 'refusal 120 s, k 2, seed 3', refuse: 120 * S, k: 2, honest: 1, ow: 20, minutes: 90, seed: 3 },
    { name: 'refusal 120 s, k 2, marked', refuse: 120 * S, marked: true, k: 2, honest: 1, ow: 50, minutes: 90, seed: 2 },
    { name: 'refusal 120 s, k 2, two honest', refuse: 120 * S, k: 2, honest: 2, ow: 50, minutes: 90, seed: 4 },
    { name: 'refusal 60 s, k 2', refuse: 60 * S, k: 2, honest: 1, ow: 50, minutes: 90, seed: 2 },
    { name: 'refusal 120 s, k 3', refuse: 120 * S, k: 3, honest: 1, ow: 50, minutes: 120, seed: 2 },
    { name: 'refusal 300 s, k 2, three hours', refuse: 300 * S, k: 2, honest: 1, ow: 50, minutes: 180, seed: 2 },
    { name: 'refusal 120 s, k 2, X slow to react (retry 5 s), H minMs 1', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 90, seed: 5, xRetry: 5 * S, minMs: 1 },
    { name: 'refusal 120 s, k 2, H next to the hub (one way 1 ms)', refuse: 120 * S, k: 2, honest: 1, ow: 1, minutes: 90, seed: 6 },
    { name: 'probe snapshot 120 s, refusal fast, k 1', refuse: 5, snapshot: 120 * S, k: 1, honest: 1, ow: 50, minutes: 60, seed: 2 },
    { name: 'probe snapshot 120 s, refusal fast, k 2', refuse: 5, snapshot: 120 * S, k: 2, honest: 1, ow: 50, minutes: 90, seed: 2 },
];

async function aCase(c: ACase): Promise<{ broke: string[]; line: string; worst: number; renewed: number; longestE: number }> {
    const r = rand(c.seed);
    const timing: Timing = { slow: { load: FAST, refuse: c.refuse, ok: FAST, snapshot: c.snapshot ?? FAST }, p: { load: 0, refuse: 1, ok: 0, snapshot: c.snapshot === undefined ? 0 : 1 }, busy: c.busy ? c.busyOk : undefined };
    const w = makeWorld((_u, e) => (e.client.startsWith('x') ? (c.marked ? 'reload' : 'refuse') : 'ok'), (k) => (k === 'refuse' ? c.refuse : k === 'snapshot' ? (c.snapshot ?? FAST) : k === 'busy' ? c.busyOk! : FAST));
    const end = c.minutes * MIN;
    const honest: Session[] = [];
    for (let i = 0; i < c.honest; i++) {
        const hw = new Session(w, `h${i}`, `H${i}`, 'd0', c.ow, c.minMs ?? 250, 30 * S, r, (why) => w.lines.push(why));
        w.q.push(10 * S + i * S, () => hw.arrive());
        for (let t = 10 * S + i * S + 100; t < end; t += 5 * S) w.q.push(t, () => hw.edit());
        w.q.push(end, () => hw.leave());
        honest.push(hw);
    }
    const attackers = Array.from({ length: c.k }, (_, i) => {
        const x = new Attacker(w, `x${i}`, `X${i}`, 'd0', 'cool', 0, c.xRetry ?? 100, 1, r);
        x.start(15 * S + i * 7 * S);
        return x;
    });
    const busy: Busy[] = [];
    if (c.busy) {
        w.busyWho.add('Z');
        const z = new Busy(w, 'z', 'Z', 'd0', c.busy, 1, 0, 100, 12 * S, end, (why) => w.lines.push(why));
        z.start();
        busy.push(z);
    }
    const { lk, lj } = tries(timing, false);
    const cfg: Config = { docs: ['d0'], hostile: new Map([['d0', new Set(attackers.map((x) => x.who))]]), honest, readers: [], attackers, busy, lastLeave: end, lk, lj, what: c.name };
    const res = await runWorld(w, cfg, end, c.name);
    // the longest wait (stored, or still waiting at the end), its bound and round 17's
    let longest = { ms: 0, since: 0, until: 0, done: true };
    for (const h of honest) {
        for (const d of [...h.done.map((x) => ({ ...x, done: true })), ...(h.pending ? [{ since: h.pending.since, until: w.t, done: false }] : [])]) {
            if (d.until - d.since > longest.ms) longest = { ms: d.until - d.since, since: d.since, until: d.until, done: d.done };
        }
    }
    const b = bound(w, cfg, honest[0]!, longest.since, longest.until);
    const b17 = bound(w, cfg, honest[0]!, longest.since, longest.until, true);
    const zText = busy.length > 0 ? `, Z stored ${busy[0]!.stored}` : '';
    return {
        broke: res.broke,
        worst: res.worst,
        renewed: res.renewed,
        longestE: b.e,
        line: `${c.name}: ${honest.map((h) => `${h.name} stored ${h.done.length} (${h.connections} connections, ${h.giveUps} given up)`).join(', ')}${zText}, the longest wait ${(longest.ms / S).toFixed(1)} s${longest.done ? '' : ' (still waiting)'} (n ${b.n}, r ${b.r}, e ${b.e}), bound ${(b.ms / S).toFixed(1)} s (${((longest.ms / b.ms) * 100).toFixed(1)} %; round 17's ${(b17.ms / S).toFixed(1)} s, ${((longest.ms / b17.ms) * 100).toFixed(1)} %); ${w.stops.get('d0') ?? 0} stops, one identity at most ${res.mostAnHour} in an hour, ledgers made again ${res.renewed}; thread CPU ${res.cpuMs.toFixed(0)} ms`,
    };
}

/**
 * Round 18 (R18P-A1): reviewer A's busy writer (`r18a-slow`, `r18a-z-sweep`): Z of an identity that never fails, one way
 * 1 ms, 2 to 4 connections, its stores 20 s to 55 s; two attacking identities whose appends are refused after 120 s
 * (`cool`), or after 5 ms; or none
 */
const A_BUSY: ACase[] = [
    { name: 'busy writer 4 conns (appends 20 s), refusal 120 s, k 2', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 120, seed: 18, busy: 4, busyOk: 20 * S },
    { name: 'busy writer 4 conns (appends 20 s), refusal 120 s, k 2, four hours', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 240, seed: 18, busy: 4, busyOk: 20 * S },
    { name: 'busy writer 3 conns (appends 30 s), refusal 120 s, k 2, three hours', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 180, seed: 26, busy: 3, busyOk: 30 * S },
    { name: 'busy writer 2 conns (appends 55 s), refusal 120 s, k 2, three hours', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 180, seed: 27, busy: 2, busyOk: 55 * S },
    { name: 'busy writer 4 conns (appends 40 s), refusal 120 s, k 2, three hours', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 180, seed: 28, busy: 4, busyOk: 40 * S },
    { name: 'busy writer 3 conns (appends 20 s), refusal 120 s, k 2, three hours', refuse: 120 * S, k: 2, honest: 1, ow: 50, minutes: 180, seed: 24, busy: 3, busyOk: 20 * S },
    { name: 'busy writer 4 conns (appends 20 s), refusal 120 s, k 1', refuse: 120 * S, k: 1, honest: 1, ow: 50, minutes: 180, seed: 29, busy: 4, busyOk: 20 * S },
    { name: 'busy writer 4 conns (appends 20 s), refusal 120 s, k 3', refuse: 120 * S, k: 3, honest: 1, ow: 50, minutes: 180, seed: 30, busy: 4, busyOk: 20 * S },
    { name: 'busy writer 4 conns (appends 20 s), refusal 5 ms, k 2', refuse: 5, k: 2, honest: 1, ow: 50, minutes: 180, seed: 25, busy: 4, busyOk: 20 * S },
    { name: 'busy writer 4 conns (appends 20 s), no attacker', refuse: 5, k: 0, honest: 1, ow: 50, minutes: 60, seed: 19, busy: 4, busyOk: 20 * S },
];

describe('R17P-A1 as a property: a storage that takes time (06 REQ-S168 point 3, REQ-S177, REQ-S179)', () => {
    it("reviewer A's cases (r17a-slow): two or three attacking identities coming back as soon as they may, refusals or probe snapshots that take 60 s to 300 s", async () => {
        const broken: string[] = [];
        const lines: string[] = [];
        for (const c of A_CASES) {
            const res = await aCase(c);
            lines.push(res.line);
            if (res.broke.length > 0) broken.push(`${c.name}: ${res.broke.slice(0, 2).join('; ')}`);
        }
        console.log(lines.join('\n'));
        expect(broken).toEqual([]);
    }, 600_000);

    it(`${RUNS} random worlds from seed ${FIRST}`, async () => {
        const broken: string[] = [];
        let worst = 0;
        let cpu = 0;
        let mostStops = 0;
        for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
            const { w, c } = randomWorld(seed);
            if (process.env.SLOW_TRACE === String(seed)) w.trace = { unit: process.env.SLOW_TRACE_UNIT ?? 'd0', lines: [] };
            let est = 0;
            for (const doc of c.docs) {
                const k = c.hostile.get(doc)!.size;
                const n = c.honest.filter((h) => h.unit === doc).length;
                est = Math.max(est, Math.max(2, k + 1) * M + (n + 1) * B + (k + 1) * c.lk + (n + 1) * c.lj);
            }
            const r = await runWorld(w, c, c.lastLeave + est + 10 * MIN, seed);
            cpu += r.cpuMs;
            worst = Math.max(worst, r.worst);
            mostStops = Math.max(mostStops, r.mostAnHour);
            if (w.trace) console.log(w.trace.lines.slice(-Number(process.env.SLOW_TRACE_LINES ?? 400)).join('\n'));
            if (r.broke.length > 0) {
                broken.push(`${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
                console.log(`BROKE ${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
            } else if (process.env.SLOW_VERBOSE) console.log(r.summary);
        }
        console.log(`${RUNS} worlds from seed ${FIRST}: ${broken.length} broke REQ-S168 point 3; the longest honest wait ${(worst * 100).toFixed(1)} % of its bound; one identity at most ${mostStops} stops in an hour; thread CPU ${(cpu / 1000).toFixed(1)} s`);
        expect(broken).toEqual([]);
    }, Math.max(600_000, RUNS * 120_000));
});

describe('R18P-A1 as a property: a busy writer next to the attackers, the ledger forgotten while an honest writer waits (06 REQ-S168 point 3 as restated, 10 LIM-181)', () => {
    it("reviewer A's busy writer (r18a-slow, r18a-z-sweep): Z of an identity that never fails keeps the slow storage busy; two attacking identities whose refusals take 120 s", async () => {
        const broken: string[] = [];
        const lines: string[] = [];
        let first: Awaited<ReturnType<typeof aCase>> | null = null;
        for (const c of A_BUSY) {
            const res = await aCase(c);
            first ??= res;
            lines.push(res.line);
            if (res.broke.length > 0) broken.push(`${c.name}: ${res.broke.slice(0, 2).join('; ')}`);
        }
        console.log(lines.join('\n'));
        // A's case: before round 20 the ledger was forgotten and made again inside the run, and the longest wait spanned such
        // resets (e > 0; h0's longest wait 2 440.8 s). Round 20 (R20P-A1, 06 REQ-S181): Z's four connections no longer keep
        // four appends in the queue, the attackers' tries come within 2M of each other, and nothing is forgotten (e = 0;
        // the longest wait 440.3 s, n 4). The random busy worlds below still make ledgers again (`renewed`)
        expect(first!.renewed).toBe(0);
        expect(broken).toEqual([]);
    }, 600_000);

    it(`${BUSY_RUNS} random worlds with busy writers from seed ${FIRST}`, async () => {
        const broken: string[] = [];
        let worst = 0;
        let cpu = 0;
        let mostStops = 0;
        let renewed = 0;
        for (let seed = FIRST; seed < FIRST + BUSY_RUNS; seed++) {
            const { w, c } = randomWorld(seed, true);
            if (process.env.SLOW_TRACE === String(seed)) w.trace = { unit: process.env.SLOW_TRACE_UNIT ?? 'd0', lines: [] };
            let est = 0;
            for (const doc of c.docs) {
                const k = c.hostile.get(doc)!.size;
                const n = c.honest.filter((h) => h.unit === doc).length;
                est = Math.max(est, Math.max(2, k + 1) * M + (n + 1) * B + (k + 1) * c.lk + (n + 1) * c.lj);
            }
            const r = await runWorld(w, c, c.lastLeave + est + 10 * MIN, seed);
            cpu += r.cpuMs;
            worst = Math.max(worst, r.worst);
            mostStops = Math.max(mostStops, r.mostAnHour);
            renewed += r.renewed;
            if (w.trace) console.log(w.trace.lines.slice(-Number(process.env.SLOW_TRACE_LINES ?? 400)).join('\n'));
            if (r.broke.length > 0) {
                broken.push(`${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
                console.log(`BROKE ${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
            } else if (process.env.SLOW_VERBOSE) console.log(r.summary);
        }
        console.log(`${BUSY_RUNS} worlds with busy writers from seed ${FIRST}: ${broken.length} broke REQ-S168 point 3${OLD_BOUND ? " (round 17's bound)" : ''}; the longest honest wait ${(worst * 100).toFixed(1)} % of its bound; ledgers made again ${renewed}; one identity at most ${mostStops} stops in an hour; thread CPU ${(cpu / 1000).toFixed(1)} s`);
        expect(broken).toEqual([]);
        // round 20: the e term is still exercised here (A's case above no longer renews its ledger)
        if (FIRST === 1 && BUSY_RUNS >= 6) expect(renewed).toBeGreaterThan(0);
    }, Math.max(600_000, BUSY_RUNS * 120_000));
});

describe('R20P-A1 as a property: a busy writer with many connections next to the attackers, honest writers and readers (06 REQ-S181, REQ-S168 point 3 as restated in round 20)', () => {
    it(`${MANY_RUNS} random worlds whose busy writers have 4 to 70 connections, from seed ${FIRST}`, async () => {
        const broken: string[] = [];
        let worst = 0;
        let cpu = 0;
        let mostStops = 0;
        const readers: string[] = [];
        for (let seed = FIRST; seed < FIRST + MANY_RUNS; seed++) {
            const { w, c } = randomWorld(seed, true, false, true);
            if (process.env.SLOW_TRACE === String(seed)) w.trace = { unit: process.env.SLOW_TRACE_UNIT ?? 'd0', lines: [] };
            let est = 0;
            for (const doc of c.docs) {
                const k = c.hostile.get(doc)!.size;
                const n = c.honest.filter((h) => h.unit === doc).length;
                est = Math.max(est, Math.max(2, k + 1) * M + (n + 1) * B + (k + 1) * c.lk + (n + 1) * c.lj);
            }
            const r = await runWorld(w, c, c.lastLeave + est + 10 * MIN, seed);
            cpu += r.cpuMs;
            worst = Math.max(worst, r.worst);
            mostStops = Math.max(mostStops, r.mostAnHour);
            // a reader that came is welcomed, where no one storage call takes longer than ACK_TIMEOUT_MS (06 REQ-S181 point 7:
            // behind one such call every hello is given up, 10 LIM-45; the final runs of the round-20 fix found seed 104, a
            // load of 400 s and no busy writer, whose reader's 7 connections all came while such a call was in flight)
            if ((c.call ?? 0) <= LIMITS.ACK_TIMEOUT_MS) for (const x of c.readers) if (x.connections > 0 && x.welcomes === 0) r.broke.push(`reader ${x.name} on ${x.unit}: never welcomed in ${x.connections} connections`);
            readers.push(...c.readers.map((x) => `${x.welcomes}/${x.connections}`));
            if (w.trace) console.log(w.trace.lines.slice(-Number(process.env.SLOW_TRACE_LINES ?? 400)).join('\n'));
            if (r.broke.length > 0) {
                broken.push(`${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
                console.log(`BROKE ${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
            } else if (process.env.SLOW_VERBOSE) console.log(r.summary);
        }
        console.log(`${MANY_RUNS} worlds with busy writers of many connections from seed ${FIRST}: ${broken.length} broke REQ-S168 point 3 or left a reader unwelcomed${N_BOUND ? " (round 18's bound, n)" : ''}; the longest honest wait ${(worst * 100).toFixed(1)} % of its bound; readers' welcomes/connections ${readers.join(' ')}; one identity at most ${mostStops} stops in an hour; thread CPU ${(cpu / 1000).toFixed(1)} s`);
        expect(broken).toEqual([]);
    }, Math.max(600_000, MANY_RUNS * 120_000));
});

describe('R19P-A1 as a property: the sweep under MAX_LEDGERS pressure from ledgers REQ-S126 protects (06 REQ-S129, REQ-S168 point 3)', () => {
    it(`${CAP_RUNS} random worlds with 1 025 to 1 500 protected fillers and resetters, from seed ${FIRST}`, async () => {
        const broken: string[] = [];
        let worst = 0;
        let cpu = 0;
        let mostStops = 0;
        let renewed = 0;
        const sizes: string[] = [];
        for (let seed = FIRST; seed < FIRST + CAP_RUNS; seed++) {
            const { w, c } = randomWorld(seed, false, true);
            if (process.env.SLOW_TRACE === String(seed)) w.trace = { unit: process.env.SLOW_TRACE_UNIT ?? 'd0', lines: [] };
            let est = 0;
            for (const doc of c.docs) {
                const k = c.hostile.get(doc)!.size;
                const n = c.honest.filter((h) => h.unit === doc).length;
                est = Math.max(est, Math.max(2, k + 1) * M + (n + 1) * B + (k + 1) * c.lk + (n + 1) * c.lj);
            }
            const r = await runWorld(w, c, c.lastLeave + est + 10 * MIN, seed);
            cpu += r.cpuMs;
            worst = Math.max(worst, r.worst);
            mostStops = Math.max(mostStops, r.mostAnHour);
            renewed += r.renewed;
            const inside = w.hub as unknown as { ledgers: Map<string, unknown>; parked: Set<string> };
            sizes.push(`${inside.ledgers.size}/${inside.parked.size}`);
            if (w.trace) console.log(w.trace.lines.slice(-Number(process.env.SLOW_TRACE_LINES ?? 400)).join('\n'));
            if (r.broke.length > 0) {
                broken.push(`${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
                console.log(`BROKE ${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
            } else if (process.env.SLOW_VERBOSE) console.log(r.summary);
        }
        console.log(`${CAP_RUNS} worlds under cap pressure from seed ${FIRST}: ${broken.length} broke REQ-S168 point 3 or forgot a ledger within 2M of a failed append; the longest honest wait ${(worst * 100).toFixed(1)} % of its bound; ledgers made again ${renewed}; one identity at most ${mostStops} stops in an hour; ledgers/set aside at the end ${sizes.join(' ')}; thread CPU ${(cpu / 1000).toFixed(1)} s`);
        expect(broken).toEqual([]);
    }, Math.max(600_000, CAP_RUNS * 180_000));
});
