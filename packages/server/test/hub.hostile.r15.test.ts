/**
 * Round 15 of the protocol review, R15P-A1 as a property (06 REQ-S168, REQ-S154, REQ-S71 (2), REQ-S167; 10 LIM-30,
 * LIM-146): writers whose appends the storage always refuses, against the hub's ledger of failed appends.
 *
 * The hostile writers ("attackers") are authenticated writers of up to three identities per document (five in all, some
 * on several documents). Their appends are refused, plainly, with the mark of REQ-S57, or either at random; some are
 * stored now and then. They send fresh changesets (a new seq, under one client id or a new one each time: client ids are
 * free, 05 REQ-P22), now and then one sent before again, and they know the ledger: when sent away they come back just
 * after the moment something could change (the oldest record expires, the document's wait ends, the forced append is
 * due), else after a gap of their own; they pause and come back. A's `r15a-hostile` is one of them (plain, one identity,
 * fresh seqs timed to the expiry of its records). Honest writers come and go, each with one changeset in flight
 * (07 REQ-C16), most under an identity of their own, some sharing one; while they want something stored they come back
 * within B. Up to four documents; in two thirds of the runs an outage first (honest appends refused plainly, with the
 * mark, appends only, snapshots only, changing at random) under the lying clock of `hub.clock.r14.test.ts`, then from T_c
 * the clock reads sanely and from T_s the storage stores every snapshot and every honest append. T = max(T_r, T_s) as in
 * REQ-S167 (T = 0 in the runs without an outage).
 *
 * The real Hub's ledgers, driven through each document's `appendGuard` and REQ-S125's `waits` (the hello's check, on half
 * of the documents), as `hub.clock.r14.test.ts` does, with the author's identity as the room and the hub give it.
 *   A1  every changeset of an honest writer is stored, or refused to its author, by S + max(2, k + 1) × M + (j + 1) × B,
 *       where S is the latest of T, when it was first sent, and when its writer last came back after a break of more
 *       than B, k the number of hostile identities on its document, and j the number of other honest identities on it
 *       that wanted something stored at some time while it did (REQ-S168: each may be tried first, and the writer, sent
 *       away for it, comes back within B; 10 LIM-147). Round 15: the bound was S + max(2, k + 1) × M + B; on today's code 3 runs of
 *       seeds 1..5 000 broke it (seed 639: five writers on d1, the latest 32.7 s past it; 1512: 9.5 s; 1573: 4.8 s), and
 *       none breaks it with j (the longest wait 96 % of it);
 *   A2  no ledger holds more than APPEND_LEDGER_SIZE records, the hub no more than MAX_LEDGERS ledgers (REQ-S154, S129).
 * It prints the room stops the attackers cause per hour after T (each failed append stops the room, and so does a probe
 * refused with the mark).
 *
 * Then the same at the hub's level, with rooms, a storage and connections: A's case (one identity, fresh seqs timed to
 * expiry, plain and with the mark), and the limitation of the trust model (LIM-146): the honest writer under the
 * attacker's own identity (without `authenticate`, `anonymousWriters: true` gives everyone the same one, 06 REQ-S169) is
 * not covered.
 *
 * HOSTILE_LEDGER_RUNS (default 40), HOSTILE_LEDGER_FIRST (seed of the first run, 1). A run that breaks prints its seed.
 */
import type { Rng } from '../../testkit/src/rng';
import type { Entry } from '@univer-collab/protocol';
import type { Peer, RoomEvent, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { chance, seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage } from '../src/index';

const RUNS = Number(process.env.HOSTILE_LEDGER_RUNS ?? 40);
const FIRST = Number(process.env.HOSTILE_LEDGER_FIRST ?? 1);
const { APPEND_RETRY_MAX_MS: M, APPEND_RETRY_MS: R } = LIMITS;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** an honest writer that has something in flight comes back within this (07: the session's longest back-off) */
const B = 30 * S;
const LEDGER_SIZE = 1024;
const MAX_LEDGERS = 1024;

type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
interface Guard {
    verdict(c: string, s: number, who?: string, out?: { refusal?: number }): Verdict;
    failed(c: string, s: number, reload: boolean, who?: string): void;
    stored(c: string, s: number, who?: string): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
    told?(c: string, s: number, refusal?: number): void;
}
interface Ledger {
    up: boolean;
    records: Map<string, { at: number }>;
    fails: number;
    failedAt: number;
    stoppedAt: number;
    waits(c: string, who?: string): boolean;
}
interface HubInside {
    ledgers: Map<string, Ledger>;
    rooms: Map<string, Promise<unknown>>;
    roomOptions(unit: string): { appendGuard: Guard };
    sweepLedgers(): void;
}

type Fault = 'nan' | 'inf' | 'throw' | 'ahead' | 'behind';
const FAULTS: Fault[] = ['nan', 'inf', 'throw', 'ahead', 'ahead', 'behind'];

/** real time, and what the clock reads (as in `hub.clock.r14.test.ts`): faults in bursts and shifts until made sane */
class LyingClock {
    real = 0;
    offset = 0;
    sane = false;
    saneFrom = Infinity;
    private burst: { kind: Fault; left: number; by: number } | null = null;
    constructor(
        private readonly rng: Rng,
        private readonly per10k: number
    ) {}

    read(): number {
        const base = this.real + this.offset;
        if (this.sane) {
            if (this.saneFrom === Infinity) this.saneFrom = this.real;
            return base;
        }
        if (!this.burst && this.per10k > 0 && chance(this.rng, this.per10k, 10_000)) {
            const kind = FAULTS[this.rng.int(0, FAULTS.length - 1)]!;
            const far = [DAY, 1e12, this.rng.int(1, 5) * HOUR, 2 * M + this.rng.int(1, 60) * S][this.rng.int(0, 3)]!;
            this.burst = { kind, left: this.rng.int(1, this.rng.int(0, 3) === 0 ? 400 : 6), by: far };
        }
        const b = this.burst;
        if (!b) return base;
        if (--b.left <= 0) this.burst = null;
        switch (b.kind) {
            case 'nan':
                return Number.NaN;
            case 'inf':
                return Infinity;
            case 'throw':
                throw new Error('the clock is down');
            case 'ahead':
                return base + b.by;
            case 'behind':
                return base - b.by;
        }
    }
}

/** how the storage treats a document's snapshots and honest appends (before T_s; from T_s on, `up`) */
type Mode = 'up' | 'plain' | 'marked' | 'snapshots' | 'appends';

interface Honest {
    who: string;
    unit: string;
    client: string;
    seq: number;
    pending: boolean;
    /** real time the bound runs from (first sent, or back after a break) */
    since: number;
    /** real time the changeset in flight was first sent */
    sent: number;
    next: number;
    gone: boolean;
    goneAt?: number;
}

interface Attacker {
    who: string;
    unit: string;
    kind: 'plain' | 'marked' | 'mixed';
    /** stores one of this many of its appends (0: never) */
    storesOneIn: number;
    gap: number;
    freshClients: boolean;
    seq: number;
    clients: number;
    sent: [string, number][];
    next: number;
    tries: number;
}

interface Outcome {
    seed: number;
    broken: string[];
    stops: number;
    hours: number;
    worst: number;
    stored: number;
}

function run(seed: number): Outcome {
    const rng = seeded(seed);
    const chaos = rng.int(0, 2) > 0;
    const per10k = chaos ? [0, 20, 100, 400][rng.int(0, 3)]! : 0;
    const clock = new LyingClock(rng, per10k);
    if (!chaos) clock.sane = true;
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.read(), onError: () => {}, room: { clientId: (k: string) => k } });
    const H = hub as unknown as HubInside;
    const nDocs = rng.int(1, 4);
    const units = Array.from({ length: nDocs }, (_, i) => `d${i}`);
    const mode = new Map<string, Mode>(units.map((u) => [u, 'up' as Mode]));
    const guards = new Map<string, Guard>(units.map((u) => [u, H.roomOptions(u).appendGuard]));
    const helloCheck = new Map<string, boolean>(units.map((u) => [u, chance(rng, 1, 2)]));
    const ROOM = Promise.resolve(null);
    const broken: string[] = [];
    const breaks = (what: string) => {
        if (broken.length < 6) broken.push(`${what} (real ${(clock.real / MIN).toFixed(2)} min)`);
    };

    // the attackers: five identities, one to three on each document
    const pool = ['x0', 'x1', 'x2', 'x3', 'x4'];
    const attackers: Attacker[] = [];
    const k = new Map<string, number>();
    for (const u of units) {
        const n = rng.int(1, 3);
        const mine = new Set<string>();
        while (mine.size < n) mine.add(pool[rng.int(0, pool.length - 1)]!);
        k.set(u, n);
        for (const who of mine) {
            attackers.push({
                who,
                unit: u,
                kind: (['plain', 'marked', 'mixed'] as const)[rng.int(0, 2)]!,
                storesOneIn: chance(rng, 1, 4) ? rng.int(5, 40) : 0,
                gap: rng.int(500, 5000),
                freshClients: chance(rng, 1, 2),
                seq: 0,
                clients: 0,
                sent: [],
                next: rng.int(0, 10 * S),
                tries: 0,
            });
        }
    }
    const honest: Honest[] = [];
    let nextHonest = 0;
    const newHonest = (unit: string, at: number) => {
        const shared = chance(rng, 1, 5);
        const n = nextHonest++;
        honest.push({ who: shared ? `s-${unit}` : `h${n}`, unit, client: `h${n}`, seq: 1, pending: true, since: at, sent: at, next: at, gone: false });
    };
    for (const u of units) for (let i = rng.int(1, 4); i > 0; i--) newHonest(u, rng.int(0, B));

    let T = chaos ? Infinity : 0;
    let Ts = chaos ? Infinity : 0;
    const chaosEnd = chaos ? rng.int(10, 60) * MIN : 0;
    const kmax = Math.max(...k.values());
    // the longest bound with j up to 10, and 2B more
    let end = chaos ? Infinity : (Math.max(2, kmax + 1) * M + 13 * B);
    let stops = 0;
    let worst = 0;
    let storedCount = 0;
    const done: { h: Honest; at: number }[] = [];

    /** a visit: the hello's check (REQ-S125) where the document's room would not be loaded, then the room's verdict */
    const visit = (unit: string, client: string, who: string, seq: number, append: 'ok' | 'refuse' | 'reload', delivered: boolean, attacker: boolean): 'stored' | 'failed' | 'refused' | 'wait' => {
        const l = H.ledgers.get(unit);
        if (helloCheck.get(unit) && l && !l.up && l.waits(client, who)) return 'wait';
        H.rooms.set(unit, ROOM);
        const g = guards.get(unit)!;
        const out: { refusal?: number } = {};
        const verdict = g.verdict(client, seq, who, out);
        if (verdict === 'wait') return 'wait';
        if (verdict === 'refuse') {
            if (!delivered) return 'wait';
            g.told?.(client, seq, out.refusal);
            return 'refused';
        }
        const m = clock.real >= Ts ? 'up' : mode.get(unit)!;
        if (verdict === 'probe') {
            if (m === 'up' || m === 'appends') g.snapshot('stored', true);
            else {
                const reload = m === 'marked' || (m === 'snapshots' && chance(rng, 1, 2));
                g.snapshot(reload ? 'reload' : 'refused', true);
                if (reload && attacker && clock.real >= T) stops++;
                return 'wait';
            }
        }
        if (append === 'ok') {
            g.stored(client, seq, who);
            return 'stored';
        }
        g.failed(client, seq, append === 'reload', who);
        if (attacker && clock.real >= T) stops++;
        return 'failed';
    };

    /** the attacker knows the ledger: the next moment something could change for it, as real time */
    const soon = (a: Attacker): number => {
        const l = H.ledgers.get(a.unit);
        const fallback = clock.real + a.gap;
        if (!l || !clock.sane) return fallback;
        const now = clock.real + clock.offset;
        const at: number[] = [];
        const first = l.records.values().next().value;
        if (first) at.push(first.at + 2 * M);
        if (l.fails > 1) at.push(l.failedAt + Math.min(M, R * 2 ** (l.fails - 1)));
        if (l.fails > 0) at.push(l.stoppedAt + M);
        let best = fallback;
        for (const c of at) if (c >= now && c - now + clock.real < best) best = c - now + clock.real;
        return best + rng.int(0, 1);
    };

    const attack = (a: Attacker) => {
        a.tries++;
        let client: string;
        let seq: number;
        if (a.sent.length > 0 && chance(rng, 1, 8)) [client, seq] = a.sent[rng.int(0, a.sent.length - 1)]!;
        else {
            seq = ++a.seq;
            client = a.freshClients ? `${a.who}.${a.unit}.${a.clients++}` : `${a.who}.${a.unit}`;
            if (a.sent.length >= 16) a.sent.shift();
            a.sent.push([client, seq]);
        }
        const m = clock.real >= Ts ? 'up' : mode.get(a.unit)!;
        const storable = m === 'up' || m === 'snapshots';
        const append = a.storesOneIn > 0 && storable && chance(rng, 1, a.storesOneIn) ? 'ok' : a.kind === 'marked' || (a.kind === 'mixed' && chance(rng, 1, 2)) ? 'reload' : 'refuse';
        const r = visit(a.unit, client, a.who, seq, append, chance(rng, 1, 2), true);
        if (r === 'wait') a.next = soon(a);
        else a.next = clock.real + rng.int(1, 5);
        // attackers come and go too
        if (chance(rng, 1, 3000)) a.next = clock.real + rng.int(1, 20) * MIN;
    };

    const come = (h: Honest) => {
        if (!h.pending) {
            // something new to store
            h.seq++;
            h.pending = true;
            h.since = clock.real;
            h.sent = clock.real;
        }
        const m = clock.real >= Ts ? 'up' : mode.get(h.unit)!;
        const append = m === 'up' || m === 'snapshots' ? 'ok' : m === 'marked' ? 'reload' : 'refuse';
        const r = visit(h.unit, h.client, h.who, h.seq, append, true, false);
        if (r === 'stored' || r === 'refused') {
            h.pending = false;
            done.push({ h: { ...h }, at: clock.real });
            if (r === 'stored') storedCount++;
            h.next = clock.real + rng.int(1, 8) * MIN;
            return;
        }
        h.next = clock.real + rng.int(1, B);
        if (chance(rng, 1, 150)) {
            // a break longer than B: the bound runs again from when it comes back
            h.next = clock.real + rng.int(B + 1, 20 * MIN);
            h.since = Infinity;
        }
    };

    const bounded = () => {
        for (const [u, l] of H.ledgers) if (l.records.size > LEDGER_SIZE) breaks(`A2: ledger ${u} holds ${l.records.size} records`);
        if (H.ledgers.size > MAX_LEDGERS) breaks(`A2: ${H.ledgers.size} ledgers`);
    };

    /**
     * j: the other honest identities on its document that wanted something stored at some time while it did (REQ-S168:
     * each may be tried first, the one tried least recently first, and the writer comes back within B to find out)
     */
    const others = (h: Honest, from: number, to: number): number => {
        const who = new Set<string>();
        for (const d of done) if (d.h.unit === h.unit && d.h.who !== h.who && d.h.sent <= to && d.at >= from) who.add(d.h.who);
        for (const o of honest) if (o.unit === h.unit && o.who !== h.who && o.pending && o.sent <= to && (o.goneAt ?? Infinity) >= from) who.add(o.who);
        return who.size;
    };
    /** the bound of an honest changeset whose bound runs from `since`, j others wanting the document meanwhile */
    const bound = (h: Honest, j: number) => Math.max(2, k.get(h.unit)! + 1) * M + (j + 1) * B;
    const deadline = (h: Honest, to: number) => Math.max(h.since, T) + bound(h, others(h, Math.max(h.since, T), to));

    let nextWorld = 0;
    let steps = 0;
    while (clock.real < end) {
        // the next thing to happen
        let t = nextWorld;
        for (const a of attackers) if (a.next < t) t = a.next;
        for (const h of honest) if (!h.gone && h.next < t) t = h.next;
        clock.real = Math.max(clock.real, t);
        if (++steps > 400_000) {
            breaks('the run took more than 400 000 steps');
            break;
        }
        if (chaos && clock.real >= chaosEnd && !clock.sane) {
            clock.sane = true;
            Ts = clock.real + (chance(rng, 1, 2) ? 0 : rng.int(0, 2 * M));
        }
        if (T === Infinity && clock.saneFrom < Infinity && Ts < Infinity) {
            T = Math.max(clock.saneFrom, Ts);
            end = T + Math.max(2, kmax + 1) * M + 13 * B;
        }
        if (clock.real >= nextWorld) {
            nextWorld = clock.real + rng.int(1, 60) * S;
            const u = units[rng.int(0, units.length - 1)]!;
            const r = rng.int(0, 99);
            if (r < 20 && !clock.sane) mode.set(u, (['up', 'plain', 'marked', 'snapshots', 'appends'] as const)[rng.int(0, 4)]!);
            else if (r < 25 && !clock.sane) clock.offset += rng.int(1, 3 * 3600) * S * (chance(rng, 1, 3) ? 1 : -1);
            else if (r < 40) newHonest(u, clock.real);
            else if (r < 50) H.sweepLedgers();
            else if (r < 55) {
                // one leaves for good
                const h = honest[rng.int(0, honest.length - 1)];
                if (h && !h.gone) {
                    h.gone = true;
                    h.goneAt = clock.real;
                }
            }
            continue;
        }
        const a = attackers.find((x) => x.next <= clock.real);
        if (a) attack(a);
        else {
            const h = honest.find((x) => !x.gone && x.next <= clock.real)!;
            if (h.since === Infinity) h.since = clock.real;
            come(h);
        }
        bounded();
    }
    // A1: every honest changeset stored or refused by its deadline
    for (const { h, at } of done) {
        if (h.since === Infinity) continue;
        const from = Math.max(h.since, T);
        const j = others(h, from, at);
        const late = at - (from + bound(h, j));
        if (at >= T) worst = Math.max(worst, (at - from) / bound(h, j));
        if (late > 0) breaks(`A1: ${h.client} (${h.who}) on ${h.unit} (k ${k.get(h.unit)}, j ${j}) stored ${((at - Math.max(h.since, T)) / S).toFixed(1)} s after ${h.since >= T ? 'it was first sent' : 'T'}, ${(late / S).toFixed(1)} s past the bound`);
    }
    for (const h of honest) {
        if (h.gone || !h.pending || h.since === Infinity) continue;
        if (clock.real > deadline(h, clock.real)) breaks(`A1: ${h.client} (${h.who}) on ${h.unit} (k ${k.get(h.unit)}, j ${others(h, Math.max(h.since, T), clock.real)}) still waiting ${((clock.real - Math.max(h.since, T)) / S).toFixed(1)} s after ${h.since >= T ? 'it was first sent' : 'T'}`);
    }
    return { seed, broken, stops, hours: (clock.real - T) / HOUR, worst, stored: storedCount };
}

describe('R15P-A1 / 06 REQ-S168, REQ-S154, REQ-S71 (2): hostile writers and the ledger, as a property', () => {
    it(`A1, A2 over ${RUNS} runs (seeds ${FIRST}..${FIRST + RUNS - 1})`, async () => {
        const failures: Outcome[] = [];
        let stops = 0;
        let hours = 0;
        let worst = 0;
        let stored = 0;
        for (let s = FIRST; s < FIRST + RUNS; s++) {
            const o = run(s);
            stops += o.stops;
            hours += o.hours;
            worst = Math.max(worst, o.worst);
            stored += o.stored;
            if (o.broken.length > 0) failures.push(o);
            await new Promise<void>((r) => setImmediate(r));
        }
        console.log(`R15P-A1 property: ${RUNS} runs, ${stored} honest changesets stored; attackers' room stops after T: ${(stops / hours).toFixed(0)} an hour of all documents; the longest honest wait was ${(worst * 100).toFixed(0)} % of its bound; ${failures.length} run(s) broke a property`);
        for (const f of failures.slice(0, 6)) console.log(`  seed ${f.seed}: ${f.broken.join(' | ')}`);
        expect(failures.map((f) => `seed ${f.seed}: ${f.broken[0]}`)).toEqual([]);
    });
});

// ---- at the hub's level: rooms, a storage, connections ----

class RuleStorage extends MemoryStorage {
    readonly tries = new Map<string, number>();
    constructor(private readonly refuse: (client: string) => 'ok' | 'refuse' | 'reload') {
        super();
    }

    override async append(unit: string, entry: Entry): Promise<void> {
        this.tries.set(entry.client, (this.tries.get(entry.client) ?? 0) + 1);
        const o = this.refuse(entry.client);
        if (o !== 'ok') throw Object.assign(new Error(`append of ${entry.client} refused`), o === 'reload' ? { reload: true } : {});
        await super.append(unit, entry);
    }

    override async saveSnapshot(unit: string, s: StoredSnapshot): Promise<void> {
        await super.saveSnapshot(unit, s);
    }
}

interface Frame {
    type: string;
    code?: string;
    seq?: number;
    rev?: number;
}

async function settled(hub: Hub): Promise<void> {
    for (let i = 0; i < 4; i++) {
        await hub.idle();
        await new Promise<void>((r) => setImmediate(r));
    }
}

/** a writer comes with its token (its identity), says hello and sends its changeset in flight; the frames it got */
async function come(hub: Hub, unit: string, key: string, token: string, seq: number, conn: number): Promise<Frame[]> {
    const frames: Frame[] = [];
    let closed = false;
    let peer: Peer | null = null;
    peer = hub.accept({
        send: (raw) => void frames.push(JSON.parse(raw) as Frame),
        close: () => {
            if (closed) return;
            closed = true;
            void peer!.closed();
        },
    });
    await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn, token }));
    await settled(hub);
    const welcome = frames.find((f) => f.type === 'welcome');
    if (welcome && !closed) {
        await peer.message(JSON.stringify({ type: 'submit', seq, base: welcome.rev, ops: [setCell(0, 0, { c: v(`${key}-${seq}`) })] }));
        await settled(hub);
    }
    if (!closed) {
        closed = true;
        await peer.closed();
        await settled(hub);
    }
    return frames;
}

/**
 * A's `r15a-hostile`, one simulated half hour: X's appends are refused (`refusal`); X sends a fresh changeset every 5 ms
 * until it has APPEND_LEDGER_SIZE failures that have not expired, then one just after the oldest of them expires, and
 * 5 ms later again whenever it is sent away. H comes every 30 s from 120 s on, 17 ms past, with its changeset in flight.
 * `same`: H authenticates as X's identity.
 */
async function hostile(refusal: 'refuse' | 'reload', same: boolean) {
    const now = { t: 0 };
    const storage = new RuleStorage((c) => (c === 'X' ? refusal : 'ok'));
    let stops = 0;
    const hub = new Hub({
        storage,
        create: () => book(1, 2, 2),
        authenticate: (token) => ({ user: same ? 'x' : String(token), role: 'writer' }),
        onError: () => {},
        now: () => now.t,
        room: { clientId: (k: string) => k, onEvent: (e: RoomEvent) => void (e.type === 'failed' && stops++) },
    });
    const end = 30 * MIN;
    let conn = 0;
    let xSeq = 0;
    const mine: number[] = [];
    let xNext = 0;
    let hNext = 120 * S + 17;
    let hSeq = 1;
    let hSince = -1;
    let longest = 0;
    let hStored = 0;
    let xTried = 0;
    while (xNext < end || hNext < end) {
        if (xNext <= hNext) {
            now.t = xNext;
            const before = storage.tries.get('X') ?? 0;
            await come(hub, 'D', 'X', 'x', ++xSeq, ++conn);
            if ((storage.tries.get('X') ?? 0) > before) {
                xTried++;
                mine.push(now.t);
                while (mine.length > 0 && now.t - mine[0]! >= 2 * M) mine.shift();
                xNext = mine.length >= LEDGER_SIZE ? mine[mine.length - LEDGER_SIZE]! + 2 * M + 1 : now.t + 5;
            } else xNext += 200;
            if (xSeq % 256 === 0) await new Promise<void>((r) => setImmediate(r));
        } else {
            now.t = hNext;
            hNext += B;
            if (hSince < 0) hSince = now.t;
            const frames = await come(hub, 'D', 'H', 'h', hSeq, ++conn);
            if (frames.some((f) => f.type === 'ack' && f.seq === hSeq)) {
                longest = Math.max(longest, now.t - hSince);
                hStored++;
                hSeq++;
                hSince = -1;
            }
        }
    }
    if (hSince >= 0) longest = Math.max(longest, end - hSince);
    return { longest, hStored, stopsPerHour: stops * (HOUR / end), xTried };
}

describe('R15P-A1 at the hub: one writer whose appends are refused, fresh seqs timed to the expiry of its records', () => {
    for (const refusal of ['refuse', 'reload'] as const) {
        it(`${refusal === 'refuse' ? 'plain refusals' : 'refusals with the mark of REQ-S57'}: the other writer's changesets are stored within max(2, k + 1) × M + B (k = 1)`, async () => {
            const r = await hostile(refusal, false);
            console.log(`R15P-A1 at the hub (${refusal}): H stored ${r.hStored}, its longest wait ${(r.longest / S).toFixed(1)} s (bound ${(2 * M + B) / S} s); X's appends tried ${r.xTried}, room stops ${r.stopsPerHour.toFixed(0)} an hour`);
            expect(r.longest).toBeLessThanOrEqual(2 * M + B);
            expect(r.hStored).toBeGreaterThan(10);
        });
    }
    it('LIM-146: under the attacker\'s own identity (without `authenticate`, `anonymousWriters: true` gives everybody one) there is no such bound', async () => {
        const r = await hostile('refuse', true);
        console.log(`LIM-146 (one identity): H stored ${r.hStored}, its longest wait ${(r.longest / S).toFixed(1)} s`);
        expect(r.longest).toBeGreaterThan(2 * M + B);
    });
});
