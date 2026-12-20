/**
 * Round 16 of the protocol review, R16P-A1 as a property (06 REQ-S168 point 3, REQ-S176, REQ-S177; 10 LIM-146, LIM-30):
 * writers whose appends the storage refuses stop the room, and every member with it; the honest writers of the other
 * identities must still store within REQ-S168's bound. Round 15's property (`hub.hostile.r15.test.ts`) drives the ledger
 * directly: a visit is an instant, with no room, no stop and no round trip, so it could not see A's case (an honest
 * writer disconnected by a stop before its changeset arrives, every time). Here the world is the real Hub with real
 * rooms, a test clock, a storage behind a rule, and connections whose frames take time each way:
 *
 * - documents: one to three. Per document one to three hostile identities ("attackers", some on several documents),
 *   each with one to three agents. A poller opens a connection every `every` ms (10 ms to 3 s, below and above the
 *   honest round trips) and sends `hello` and `submit` at once, without waiting for the welcome (A's X); a lurker stays a
 *   member, submits the moment another member joins (it sees the presence frame) and every `every` ms besides, and is
 *   back `gap` ms after it is disconnected. Fresh seqs mostly, now and then one sent before, now and then a new client
 *   id. Their appends are refused plainly, with the mark of REQ-S57, or either at random; some are stored now and then.
 * - honest writers, one to four per document, most under an identity of their own, some sharing one, one way delays
 *   of 2 to 100 ms, and every back-off 07 allows them (REQ-C82: `maxMs` 1 000 to 30 000, `minMs` 1 to above `maxMs`):
 *   session-like, one changeset in flight (07 REQ-C16: sent after every welcome until acknowledged or named by a
 *   welcome), reconnecting after its back-off whenever disconnected. They come and go: present for 4 to 24 minutes,
 *   now and then away and back. Their appends and every snapshot are stored.
 * - readers, none to two per document, reconnecting as sessions do.
 *
 * Checked (REQ-S168 point 3): every changeset of an honest writer whose identity no attacker has is stored within
 * S + c + max(2, k + 1) × M + (j + 1) × B of S, the later of when it was first sent and when its writer came back after a
 * break longer than B; c, the rest of its own identity's cool-down (REQ-S176), is 0 here (the honest appends are
 * stored); k the attackers' identities on its document, j the other honest identities on it that wanted something
 * stored while it waited; B the longest gap a session leaves between being disconnected and its changeset
 * arriving again: 07's longest back-off (RECONNECT_MOST_MS, 30 s) and two round trips (four one way delays of at most
 * 100 ms). No honest changeset is refused. The run prints the room stops per hour.
 *
 * FLOOD_RUNS (default 12), FLOOD_FIRST (seed of the first run, 1). A run that breaks prints its seed.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Peer, RoomEvent, Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage } from '../src/index';

const RUNS = Number(process.env.FLOOD_RUNS ?? 12);
const FIRST = Number(process.env.FLOOD_FIRST ?? 1);
const { APPEND_RETRY_MAX_MS: M } = LIMITS;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
/** the longest one way delay of a connection here */
const D_MOST = 100;
/** 07 REQ-C82: the longest back-off (RECONNECT_MOST_MS, 30 s), and two round trips for the hello and the changeset */
const B = 30 * S + 4 * D_MOST;
/** how long the attackers of R16P-A3's measurement go on (FLOOD_STOPS_MIN, default an hour) */
const SPAN = Number(process.env.FLOOD_STOPS_MIN ?? 60) * MIN;

type Outcome = 'ok' | 'refuse' | 'reload';

class RuleStorage implements Storage {
    readonly inner = new MemoryStorage();
    appends = 0;
    constructor(private readonly rule: (unit: string, entry: Entry) => Outcome) {}
    load(unit: string) {
        return this.inner.load(unit);
    }
    create(unit: string, s: StoredSnapshot) {
        return this.inner.create(unit, s);
    }
    async append(unit: string, entry: Entry) {
        this.appends++;
        const o = this.rule(unit, entry);
        if (o === 'reload') throw Object.assign(new Error(`append of ${entry.client} refused; load the document again`), { reload: true });
        if (o === 'refuse') throw new Error(`append of ${entry.client} refused`);
        await this.inner.append(unit, entry);
    }
    saveSnapshot(unit: string, s: StoredSnapshot) {
        return this.inner.saveSnapshot(unit, s);
    }
}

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

interface World {
    t: number;
    q: Events;
    hub: Hub;
    conns: number;
    stops: Map<string, number>;
    /** room stops whose failed append was an attacker's */
    lines: string[];
}

/** a connection: frames take `d` ms each way; either side may close it */
class Link {
    readonly peer: Peer;
    /** the hub's side is closed (it closed it, or was told) */
    private serverGone = false;
    /** the client's side is closed (it closed it, or was told) */
    private clientGone = false;
    constructor(
        private readonly w: World,
        private readonly d: number,
        private readonly onFrame: (f: Frame) => void,
        private readonly onClose: () => void,
        parse = true
    ) {
        this.peer = w.hub.accept({
            send: (raw) => {
                if (this.clientGone) return;
                const f: Frame = parse ? (JSON.parse(raw) as Frame) : { type: raw.slice(9, raw.indexOf('"', 9)) };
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
    get open(): boolean {
        return !this.clientGone;
    }
    send(text: string): void {
        if (this.clientGone) return;
        this.w.q.push(this.w.t + this.d, () => (this.serverGone ? undefined : this.peer.message(text)));
    }
    close(): void {
        if (this.clientGone) return;
        this.clientGone = true;
        this.w.q.push(this.w.t + this.d, () => {
            if (this.serverGone) return;
            this.serverGone = true;
            return this.peer.closed();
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

/** one changeset an honest writer had to wait for, and how long */
interface Waited {
    writer: Honest;
    since: number;
    until: number;
    stored: boolean;
}

/** a session-like honest writer (07 REQ-C16, §5.4) */
class Honest {
    link: Link | null = null;
    live = false;
    present = false;
    leftAt = -Infinity;
    pending: { seq: number; since: number } | null = null;
    /** local edits not yet in a changeset */
    edits = 0;
    seq = 0;
    attempts = 0;
    rev = 0;
    conn = 0;
    /** the reconnect scheduled, if any (a number: the stale ones are skipped) */
    wake = 0;
    /** when it wanted something stored: [from, to) */
    readonly wanted: [number, number][] = [];
    readonly done: Waited[] = [];
    connections = 0;
    constructor(
        private readonly w: World,
        readonly name: string,
        readonly who: string,
        readonly unit: string,
        readonly d: number,
        readonly minMs: number,
        readonly maxMs: number,
        private readonly r: Rand,
        private readonly bad: (why: string) => void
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
        this.connect();
    }
    leave(): void {
        if (!this.present) return;
        this.present = false;
        this.leftAt = this.w.t;
        this.wake++;
        this.link?.close();
        this.link = null;
        this.live = false;
    }
    edit(): void {
        if (!this.present) return;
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
        this.link!.send(submit(this.pending!.seq, this.rev, `${this.name}x${this.pending!.seq}`));
    }
    private connect(): void {
        this.connections++;
        const link = new Link(
            this.w,
            this.d,
            (f) => this.frame(link, f),
            () => this.closed(link)
        );
        this.link = link;
        link.send(hello(this.unit, this.name, ++this.conn, this.who));
    }
    private frame(link: Link, f: Frame): void {
        if (link !== this.link) return;
        if (f.type === 'welcome') {
            this.live = true;
            this.rev = f.rev!;
            if (this.pending && f.seq! >= this.pending.seq) this.stored();
            if (this.pending) this.send();
        } else if (f.type === 'ack') {
            this.rev = f.rev!;
            if (this.pending && f.seq === this.pending.seq) this.stored();
        } else if (f.type === 'op') this.rev = f.rev!;
        else if (f.type === 'reject') this.bad(`${this.name} (${this.who}) on ${this.unit}: its changeset ${f.seq} was refused: ${f.code} ${f.msg}`);
    }
    private stored(): void {
        const p = this.pending!;
        this.done.push({ writer: this, since: p.since, until: this.w.t, stored: true });
        this.wanted.at(-1)![1] = this.w.t;
        this.pending = null;
        this.attempts = 0;
        this.take();
    }
    private closed(link: Link): void {
        if (link !== this.link) return;
        this.link = null;
        this.live = false;
        if (!this.present) return;
        const wake = ++this.wake;
        this.w.q.push(this.w.t + Math.max(1, Math.round(this.backoff(this.attempts++))), () => {
            if (wake === this.wake && this.present) this.connect();
        });
    }
}

/** a reader: stays, and reconnects as a session does */
class Reader {
    private link: Link | null = null;
    private attempts = 0;
    private conn = 0;
    constructor(
        private readonly w: World,
        private readonly name: string,
        private readonly unit: string,
        private readonly d: number,
        private readonly r: Rand
    ) {}
    connect(): void {
        const link = new Link(
            this.w,
            this.d,
            (f) => {
                if (f.type === 'welcome') this.attempts = 0;
            },
            () => {
                this.link = null;
                const later = Math.round(Math.min(30 * S, 250 * 2 ** Math.min(this.attempts++, 20)) * (0.5 + this.r.fraction() / 2));
                this.w.q.push(this.w.t + Math.max(1, later), () => this.connect());
            },
            false
        );
        this.link = link;
        link.send(hello(this.unit, this.name, ++this.conn, `r:${this.name}`));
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
 * a hostile agent: a poller or a lurker (see the header). Like A's X it keeps its records few: it sends again its
 * oldest changeset that is not refused once that changeset's own wait has passed (REQ-S44 point 3 item 2), so that it
 * is refused after MAX tries (told: its record makes room, REQ-S154) and the ledger does not fill (a full ledger sends
 * its changesets away, REQ-S154 point 2); else a fresh seq (now and then under a new client id). It reads the answers:
 * a stop (`the server could not continue`) is a failed try, `UNSTORABLE` a refusal, an ack a store.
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
    /** its last answer was a refusal */
    private refusedLast = false;
    /** the stops its answers told it of */
    stops = 0;
    /** REQ-S176's best strategy for an attacker: after this many stops, quiet for longer than 2M, and again */
    burst = Infinity;
    private pausedUntil = -Infinity;
    /** the changeset the lurker sent last on its connection */
    private fired: Mine | null = null;
    visits = 0;
    constructor(
        private readonly w: World,
        private readonly name: string,
        readonly who: string,
        readonly unit: string,
        readonly kind: 'poll' | 'lurk',
        readonly every: number,
        private readonly gap: number,
        private readonly d: number,
        private readonly r: Rand
    ) {
        this.key = `${name}k0`;
    }
    start(at: number): void {
        this.w.q.push(at, () => (this.kind === 'poll' ? this.poll() : this.lurk()));
    }
    /** what its submits were answered with */
    readonly answers = new Map<string, number>();
    /** what an answer says of `c` */
    private heard(c: Mine | null, f: Frame): void {
        if (f.type === 'welcome' || f.type === 'ack' || f.type === 'op') this.rev = Math.max(this.rev, f.rev!);
        if (f.type !== 'welcome' && f.type !== 'op' && f.type !== 'presence' && f.type !== 'check') {
            const k = `${f.type}${f.code ? `:${f.code}` : ''}${f.type === 'error' ? `:${f.msg?.slice(0, 20)}` : ''}`;
            this.answers.set(k, (this.answers.get(k) ?? 0) + 1);
        }
        if (!c) return;
        if (f.type === 'reject' && f.seq === c.seq) c.refused = this.refusedLast = true;
        else if (f.type === 'ack' && f.seq === c.seq) c.refused = true;
        else if (f.type === 'error' && f.msg?.startsWith('the server could not continue') === true) {
            c.tries++;
            c.last = this.w.t;
            if (++this.stops % this.burst === 0) this.pausedUntil = this.w.t + 2 * M + 1;
        }
        if (c.refused) this.mine.splice(this.mine.indexOf(c) >>> 0, 1);
    }
    /** the next changeset (see the class) */
    private next(key?: string): Mine {
        const t = this.w.t;
        // as A's X: after a refusal (which stops nothing) one that fails, so that two visits in a row never leave a gap
        const after = this.refusedLast;
        this.refusedLast = false;
        const due = this.mine.find((c) => !c.refused && c.tries > 0 && (!after || c.tries < 2) && (key === undefined || c.key === key) && t - c.last >= 1000 * 2 ** (c.tries - 1));
        if (due && !this.r.chance(0.1)) return due;
        if (key === undefined && this.r.chance(0.02)) this.key = `${this.name}k${++this.keys}`;
        const c: Mine = { seq: ++this.seq, key: key ?? this.key, tries: 0, last: 0, refused: false };
        this.mine.push(c);
        return c;
    }
    private poll(): void {
        if (this.w.t < this.pausedUntil) {
            this.w.q.push(this.pausedUntil, () => this.poll());
            return;
        }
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
        // gone once the answers are in (or before)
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
                // another member joined: it is about to send its changeset; get in first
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
}

interface Config {
    docs: string[];
    /** per document: the attackers' identities */
    hostile: Map<string, Set<string>>;
    honest: Honest[];
    attackers: Attacker[];
    readers: Reader[];
    /** when the last honest writer leaves for good */
    lastLeave: number;
    /** how the storage treats each hostile identity's appends */
    modes?: Map<string, { mode: string; store: number }>;
}

interface RunResult {
    seed: number;
    broke: string[];
    /** the longest honest wait over its bound, as a fraction */
    worst: number;
    stored: number;
    stopsPerHour: number;
    simulated: number;
    cpuMs: number;
    summary: string;
}

function makeWorld(seed: number, rule: (unit: string, e: Entry) => Outcome, events: RoomEvent[] | null): World {
    const w = { t: 0, q: new Events(), conns: 0, stops: new Map<string, number>(), lines: [] as string[] } as World;
    const storage = new RuleStorage(rule);
    w.hub = new Hub({
        storage,
        create: () => book(1, 2, 2),
        authenticate: (token: string | undefined) => (token === undefined ? null : token.startsWith('r:') ? { user: token.slice(2), role: 'reader' as const } : { user: token, role: 'writer' as const }),
        room: {
            clientId: (k: string) => k,
            onEvent: (e: RoomEvent) => {
                if (e.type === 'failed') w.stops.set(e.unit, (w.stops.get(e.unit) ?? 0) + 1);
                events?.push(e);
            },
        },
        now: () => w.t,
    });
    void seed;
    return w;
}

/** a random world (see the header) */
function randomWorld(seed: number): { w: World; c: Config } {
    const r = rand(seed);
    const owner = new Map<string, { mode: 'plain' | 'marked' | 'mixed'; store: number }>();
    const modes = new Map<string, { mode: 'plain' | 'marked' | 'mixed'; store: number }>();
    const rule = (_unit: string, e: Entry): Outcome => {
        const o = owner.get(e.client.replace(/k\d+$/, ''));
        if (!o) return 'ok';
        if (o.store > 0 && r.chance(o.store)) return 'ok';
        return o.mode === 'plain' ? 'refuse' : o.mode === 'marked' ? 'reload' : r.chance(0.5) ? 'refuse' : 'reload';
    };
    const w = makeWorld(seed, rule, null);
    const docs = Array.from({ length: r.int(1, 3) }, (_, i) => `d${i}`);
    const pool = ['X0', 'X1', 'X2', 'X3', 'X4'];
    const hostile = new Map<string, Set<string>>();
    const attackers: Attacker[] = [];
    let fast = false;
    let a = 0;
    for (const doc of docs) {
        const ids = new Set<string>();
        const k = r.int(1, 3);
        while (ids.size < k) ids.add(r.pick(pool));
        hostile.set(doc, ids);
        for (const who of ids) {
            if (!modes.has(who)) modes.set(who, { mode: r.pick(['plain', 'plain', 'plain', 'marked', 'mixed'] as const), store: r.pick([0, 0, 0, 0.05, 0.25]) });
            for (let n = r.int(1, 3); n > 0; n--) {
                const name = `x${a++}`;
                owner.set(name, modes.get(who)!);
                const kind = r.chance(0.5) ? 'poll' : 'lurk';
                // at most one poller faster than 50 ms in a world (the thread CPU of the old code's reloads)
                let every = kind === 'poll' ? r.pick([10, 20, 40, 100, 300, 1000, 3000]) : r.pick([200, 1000, 5000, 30_000]);
                if (kind === 'poll' && every < 50) {
                    if (fast) every = 100;
                    fast = true;
                }
                const at = new Attacker(w, name, who, doc, kind, every, r.pick([5, 50, 500]), r.pick([1, 2, 5, 20]), r);
                at.start(r.int(0, 20 * S));
                attackers.push(at);
            }
        }
    }
    const honest: Honest[] = [];
    let h = 0;
    let lastLeave = 0;
    const bad = (why: string) => w.lines.push(`honest changeset refused: ${why}`);
    for (const doc of docs) {
        for (let n = r.int(1, 4); n > 0; n--) {
            const name = `h${h}`;
            // most under an identity of their own; some share one (on this document, or another's)
            const shared = honest.length > 0 && r.chance(0.25) ? r.pick(honest).who : null;
            const who = shared ?? `H${h}`;
            h++;
            const maxMs = r.pick([1000, 5000, 15_000, 30_000]);
            const minMs = r.pick([1, 250, 1000, 60_000]);
            const d = r.pick([2, 5, 25, 50, 100]);
            const hw = new Honest(w, name, who, doc, d, minMs, maxMs, r, bad);
            honest.push(hw);
            // present for 4 to 24 minutes (REQ-S168's bound is 10.5 minutes and more), editing now and then; a third of
            // them away a while (within B, or longer) and back
            let from = r.int(0, 60 * S);
            for (let visits = r.chance(0.33) ? 2 : 1; visits > 0; visits--) {
                const to = from + r.int(4 * MIN, 24 * MIN);
                w.q.push(from, () => hw.arrive());
                for (let t = from + r.int(0, 10 * S); t < to; t += r.pick([5, 20, 60, 90]) * S) w.q.push(t, () => hw.edit());
                w.q.push(to, () => hw.leave());
                lastLeave = Math.max(lastLeave, to);
                from = to + r.pick([10 * S, 25 * S, 40 * S, 3 * MIN]);
            }
        }
    }
    const readers: Reader[] = [];
    for (const doc of docs) {
        for (let n = r.int(0, 2); n > 0; n--) {
            const rd = new Reader(w, `r${readers.length}`, doc, r.pick([2, 50]), r);
            w.q.push(r.int(0, 30 * S), () => rd.connect());
            readers.push(rd);
        }
    }
    return { w, c: { docs, hostile, honest, attackers, readers, lastLeave, modes } };
}

/** REQ-S168 point 3's bound for a changeset of `h` waiting from `since` to `until` */
function bound(c: Config, h: Honest, since: number, until: number): { ms: number; k: number; j: number } {
    const hostile = c.hostile.get(h.unit)!;
    const k = hostile.size;
    const others = new Set<string>();
    for (const o of c.honest) {
        if (o.unit !== h.unit || o.who === h.who || hostile.has(o.who)) continue;
        if (o.wanted.some(([a, b]) => a <= until && b >= since)) others.add(o.who);
    }
    const j = others.size;
    return { ms: Math.max(2, k + 1) * M + (j + 1) * B, k, j };
}

/** honest writers REQ-S168 point 3 covers: an identity no attacker has on any document (LIM-146: not the shared one) */
const covered = (c: Config, h: Honest) => ![...c.hostile.values()].some((ids) => ids.has(h.who));

async function runWorld(w: World, c: Config, until: number, seed: number): Promise<RunResult> {
    const cpu0 = process.threadCpuUsage();
    const broke: string[] = [];
    let steps = 0;
    const late = (h: Honest, since: number, at: number) => {
        const b = bound(c, h, since, at);
        return at - since > b.ms ? b : null;
    };
    while (w.q.size > 0 && w.q.next <= until) {
        const e = w.q.pop();
        w.t = e.at;
        await e.run();
        await w.hub.idle();
        if (++steps % 256 === 0) {
            await new Promise<void>((r) => setImmediate(r));
            // REQ-S168 point 3, while it waits: a writer present, or away for no longer than B
            for (const h of c.honest) {
                const p = h.pending;
                if (!p || !covered(c, h) || (!h.present && w.t - h.leftAt > B)) continue;
                const b = late(h, p.since, w.t);
                if (b) broke.push(`${h.name} (${h.who}) on ${h.unit} (k ${b.k}, j ${b.j}, one way ${h.d} ms, backoff ${h.minMs}/${h.maxMs}): still waiting ${((w.t - p.since) / S).toFixed(1)} s after S = ${(p.since / S).toFixed(1)} s (bound ${(b.ms / S).toFixed(1)} s); ${h.connections} connections`);
            }
            if (broke.length > 0) break;
            // done: every honest writer gone for good and nothing pending
            if (w.t > c.lastLeave && c.honest.every((h) => !h.present)) break;
        }
    }
    let worst = 0;
    let stored = 0;
    for (const h of c.honest) {
        if (!covered(c, h)) continue;
        for (const d of h.done) {
            stored++;
            const b = bound(c, h, d.since, d.until);
            worst = Math.max(worst, (d.until - d.since) / b.ms);
            if (d.until - d.since > b.ms) broke.push(`${h.name} (${h.who}) on ${h.unit} (k ${b.k}, j ${b.j}): stored ${((d.until - d.since) / S).toFixed(1)} s after S (bound ${(b.ms / S).toFixed(1)} s)`);
        }
    }
    broke.push(...w.lines);
    const u = process.threadCpuUsage(cpu0);
    let stops = 0;
    for (const n of w.stops.values()) stops += n;
    const simulated = Math.max(w.t, 1);
    const stopsPerHour = (stops * HOUR) / simulated / c.docs.length;
    const summary = `seed ${seed}: ${c.docs.length} document(s), ${[...c.hostile.values()].map((s) => s.size).join('/')} hostile identities, ${c.attackers.length} agents (${c.attackers.filter((x) => x.kind === 'poll').map((x) => x.every).join(',')} ms pollers), ${c.honest.length} honest, ${c.readers.length} readers; ${(simulated / S).toFixed(0)} s simulated; ${stored} honest changesets stored, the longest wait ${(worst * 100).toFixed(1)} % of its bound; ${stopsPerHour.toFixed(0)} stops an hour a document; thread CPU ${((u.user + u.system) / 1000).toFixed(0)} ms`;
    return { seed, broke, worst, stored, stopsPerHour, simulated, cpuMs: (u.user + u.system) / 1000, summary };
}

describe('R16P-A1 as a property: attackers stop the room, honest writers of other identities still store (06 REQ-S168 point 3, REQ-S176, REQ-S177)', () => {
    it(`${RUNS} random worlds from seed ${FIRST}`, async () => {
        const broken: string[] = [];
        let worst = 0;
        let cpu = 0;
        let mostStops = 0;
        for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
            const { w, c } = randomWorld(seed);
            const r = await runWorld(w, c, c.lastLeave + 4 * M + 6 * B, seed);
            cpu += r.cpuMs;
            worst = Math.max(worst, r.worst);
            mostStops = Math.max(mostStops, r.stopsPerHour);
            if (r.broke.length > 0) {
                broken.push(`${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
                console.log(`BROKE ${r.summary}\n    ${r.broke.slice(0, 3).join('\n    ')}`);
            } else if (process.env.FLOOD_VERBOSE) console.log(r.summary);
            if (process.env.FLOOD_VERBOSE === '2') for (const h of c.honest) console.log(`  ${h.name} (${h.who}) on ${h.unit}: one way ${h.d} ms, backoff ${h.minMs}/${h.maxMs}, ${h.connections} connections, ${h.done.length} stored, waits ${h.done.map((d) => ((d.until - d.since) / S).toFixed(0)).join(',')}`);
            if (process.env.FLOOD_VERBOSE === '2') for (const x of c.attackers) console.log(`  ${x.who} (${JSON.stringify(c.modes?.get(x.who))}) on ${x.unit}: ${x.kind} every ${x.every} ms, ${x.visits} visits, answers ${JSON.stringify([...x.answers])}`);
        }
        console.log(`${RUNS} worlds from seed ${FIRST}: ${broken.length} broke REQ-S168 point 3; the longest honest wait ${(worst * 100).toFixed(1)} % of its bound; at most ${mostStops.toFixed(0)} room stops an hour a document; thread CPU ${(cpu / 1000).toFixed(1)} s`);
        expect(broken).toEqual([]);
        // a world is 7 to 12 s of thread CPU here (12 of them 81 s, 40 of them 477 s); run with the whole unit project,
        // 12 of them took 164 s of thread CPU and over 360 s of wall time, so the time allowed is generous
    }, Math.max(600_000, RUNS * 75_000));

    it('R16P-A3: the room stops one identity, and k identities, can cause in an hour (REQ-S176: at most 45 each, a document)', async () => {
        const lines: string[] = [];
        for (const [k, burst] of [
            [1, Infinity],
            [1, 8],
            [2, 8],
            [4, Infinity],
            [4, 8],
        ] as const) {
            const r = rand(11);
            const xs = new Set<string>();
            const w = makeWorld(11, (_u, e) => (xs.has(e.client.replace(/k\d+$/, '')) ? 'refuse' : 'ok'), null);
            const attackers: Attacker[] = [];
            for (let i = 0; i < k; i++) {
                xs.add(`x${i}`);
                // every 250 ms: as soon as it may, within a quarter of a second (the cool-downs are whole seconds); a 20 ms
                // poller (A's) costs 6 s of thread CPU for 12 minutes, and gives the same counts
                const x = new Attacker(w, `x${i}`, `X${i}`, 'd0', 'poll', 250, 5, 1, r);
                x.burst = burst;
                x.start(i * 7);
                attackers.push(x);
            }
            const c: Config = { docs: ['d0'], hostile: new Map([['d0', new Set(attackers.map((x) => x.who))]]), honest: [], attackers, readers: [], lastLeave: SPAN };
            const res = await runWorld(w, c, SPAN, 11);
            const stops = w.stops.get('d0') ?? 0;
            lines.push(`${k} identit${k === 1 ? 'y' : 'ies'}, ${burst === Infinity ? 'each going as soon as it may' : `bursts of ${burst} then quiet for 2M`}: ${stops} stops in ${(SPAN / MIN).toFixed(0)} minutes (${((stops * HOUR) / SPAN).toFixed(0)} an hour); ${attackers.reduce((n, x) => n + x.visits, 0)} visits; thread CPU ${res.cpuMs.toFixed(0)} ms`);
            // REQ-S176: at most 45 in any hour for each identity (84 in two hours: the exhaustive search of the record)
            if (SPAN >= HOUR) expect(stops).toBeLessThanOrEqual(45 * k * Math.ceil(SPAN / HOUR));
        }
        console.log(lines.join('\n'));
    }, 1_800_000);

    it("A's turn-gap cases (r16a-turn-gap, R16P-A2): an honest writer with the longest back-off 07 allows, rarely editing, against X refused with the mark", async () => {
        const lines: string[] = [];
        for (const [minMs, maxMs, d] of [
            [250, 30_000, 25],
            [60_000, 30_000, 100],
            [1, 30_000, 100],
        ] as const) {
            const r = rand(3);
            const w = makeWorld(3, (_u, e) => (e.client.startsWith('x') ? 'reload' : 'ok'), null);
            const x = new Attacker(w, 'x0', 'X', 'd0', 'poll', 1000, 5, 1, r);
            x.start(0);
            const hw = new Honest(w, 'h0', 'H', 'd0', d, minMs, maxMs, r, (why) => w.lines.push(why));
            w.q.push(60 * S, () => hw.arrive());
            for (let t = 60 * S; t < 3 * HOUR; t += 15 * MIN) w.q.push(t, () => hw.edit());
            w.q.push(3 * HOUR, () => hw.leave());
            const c: Config = { docs: ['d0'], hostile: new Map([['d0', new Set(['X'])]]), honest: [hw], attackers: [x], readers: [], lastLeave: 3 * HOUR };
            const res = await runWorld(w, c, 3 * HOUR, 3);
            const longest = Math.max(0, ...hw.done.map((dn) => dn.until - dn.since));
            lines.push(`backoff ${minMs}/${maxMs}, one way ${d} ms: ${hw.done.length} stored, the longest wait ${(longest / S).toFixed(1)} s (bound 2M + B = ${((2 * M + B) / S).toFixed(1)} s); ${w.stops.get('d0') ?? 0} stops`);
            expect(res.broke).toEqual([]);
            expect(hw.done.length).toBeGreaterThanOrEqual(11);
            expect(longest).toBeLessThanOrEqual(2 * M + B);
        }
        console.log(lines.join('\n'));
    });

    it("A's case (r16a-flood): X polls every 20 ms with hello and submit at once, H's round trip 50 ms, 12 minutes", async () => {
        const r = rand(7);
        const xs = new Map([['x0', true]]);
        const w = makeWorld(7, (_u, e) => (xs.has(e.client.replace(/k\d+$/, '')) ? 'refuse' : 'ok'), null);
        const x = new Attacker(w, 'x0', 'X', 'd0', 'poll', 20, 5, 1, r);
        x.start(0);
        const hw = new Honest(w, 'h0', 'H', 'd0', 25, 250, 30_000, r, (why) => w.lines.push(why));
        w.q.push(61, () => hw.arrive());
        for (let t = 1000; t < 12 * MIN; t += 20 * S) w.q.push(t, () => hw.edit());
        w.q.push(12 * MIN, () => hw.leave());
        const c: Config = { docs: ['d0'], hostile: new Map([['d0', new Set(['X'])]]), honest: [hw], attackers: [x], readers: [], lastLeave: 12 * MIN };
        const res = await runWorld(w, c, 12 * MIN, 7);
        console.log(`${res.summary}\n  X: ${x.visits} visits, answers ${JSON.stringify([...x.answers])}; H: ${hw.connections} connections, ${hw.done.length} stored\n  ${res.broke.slice(0, 3).join('\n  ')}`);
        expect(res.broke).toEqual([]);
        expect(hw.done.length).toBeGreaterThan(20);
    });
});

