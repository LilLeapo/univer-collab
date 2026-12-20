/**
 * Round 14 of the protocol review, R14P-A1 as a property (06 REQ-S153, REQ-S154, REQ-S152; 10 LIM-105, LIM-110): the hub's
 * ledger of failed appends against a clock that lies, many documents, outages that come and go, full ledgers.
 *
 * The real Hub; its ledgers are driven through the guard every room of a document is given (`roomOptions(unit).appendGuard`)
 * and REQ-S125's `waits`, as a room and a hello use them, with the hub's sweep running as it does after every failure. The
 * clock reads, at random moments and in bursts: NaN, ±Infinity, a throw, a string, a time far ahead (a day, 10^12, a
 * few hours), far behind, and it is set back or forward for good by up to three hours. Each document's storage is up,
 * down (refusals plain or with the mark of REQ-S57), or takes appends but refuses snapshots, and changes at random.
 * Writers come and go, each with one changeset in flight (07 REQ-C16); now and then 1 024 writers or more fail in turn
 * on one document (a full ledger, REQ-S154) and leave. A refusal reaches its author or not (the author has gone).
 *
 * Then the clock reads sanely (finite numbers that never go down and advance as real time does) from T_c on, and every
 * document's storage stores everything from T_s on. The hub learns that the clock came back at its first reading after
 * T_c, T_r (in a third of the runs nobody reads it for up to 2M after T_c: a hub nobody uses; else at once). T = max(T_r,
 * T_s). The bound (REQ-S153 point 3, REQ-S167):
 *   C1  from T + 2M on, no writer of any document is sent away: every verdict is `go`, `probe` or `refuse`, and REQ-S125's
 *       `waits` answers false (it was sent away for a reason that held no more: R14P-A1, a full ledger whose first record
 *       was stamped a day ahead held every changeset for the day);
 *   C2  every changeset whose writer keeps coming (every B at most) is stored or refused to its author by T + 2M + B;
 *   C3  after every step: no ledger holds more than APPEND_LEDGER_SIZE records, the hub holds at most MAX_LEDGERS
 *       ledgers (no room, no connection keeps one here), and each of the hub's two queues has at most 2 × its keys + 64
 *       places (REQ-S152, R14P-A4: a sweep that took keys left the places).
 * CLOCK_RUNS (default 120), CLOCK_FIRST (seed of the first run, 1). A run that breaks a property prints its seed.
 */
import type { Rng } from '../../testkit/src/rng';
import { describe, expect, it } from 'vitest';
import { LIMITS } from '@univer-collab/protocol';
import { chance, seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage } from '../src/index';

const RUNS = Number(process.env.CLOCK_RUNS ?? 120);
const FIRST = Number(process.env.CLOCK_FIRST ?? 1);
const { APPEND_RETRY_MAX_MS: M } = LIMITS;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** a writer that has something in flight comes back within this (07: the session's longest back-off) */
const B = 30 * S;
const LEDGER_SIZE = 1024;
const MAX_LEDGERS = 1024;

type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
interface Guard {
    verdict(c: string, s: number, who?: string, out?: { refusal?: number }): Verdict;
    failed(c: string, s: number, reload: boolean): void;
    stored(c: string, s: number): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
    told?(c: string, s: number, refusal?: number): void;
}
interface Ledger {
    up: boolean;
    records: Map<string, { at: number }>;
    waits(c: string): boolean;
}
interface QueueInside {
    keys: string[];
    size: number;
}
interface HubInside {
    ledgers: Map<string, Ledger>;
    rooms: Map<string, Promise<unknown>>;
    seenOrder: QueueInside;
    order: QueueInside;
    roomOptions(unit: string): { appendGuard: Guard };
    sweepLedgers(): void;
}

type Fault = 'nan' | 'inf' | 'ninf' | 'throw' | 'string' | 'ahead' | 'behind';
const FAULTS: Fault[] = ['nan', 'inf', 'ninf', 'throw', 'string', 'ahead', 'ahead', 'ahead', 'behind'];

/** real time, and what the clock reads: faults in bursts, and lasting shifts, until it is made sane */
class LyingClock {
    real = 0;
    offset = 0;
    sane = false;
    /** T_r: the real time of the first reading once the clock is sane */
    saneFrom = Infinity;
    reads = 0;
    faults = 0;
    private burst: { kind: Fault; left: number; by: number } | null = null;
    constructor(
        private readonly rng: Rng,
        /** per 10 000 reads: the chance a burst starts */
        private readonly per10k: number
    ) {}

    read(): number {
        this.reads++;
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
        this.faults++;
        switch (b.kind) {
            case 'nan':
                return Number.NaN;
            case 'inf':
                return Infinity;
            case 'ninf':
                return -Infinity;
            case 'throw':
                throw new Error('the clock is down');
            case 'string':
                return String(base) as unknown as number;
            case 'ahead':
                return base + b.by;
            case 'behind':
                return base - b.by;
        }
    }

    /** a burst of one kind begins now (the driver puts one where it does something) */
    startBurst(kind: Fault, reads: number, by: number): void {
        if (!this.sane) this.burst = { kind, left: reads, by };
    }

    /** set back (negative) or forward for good */
    shift(by: number): void {
        this.offset += by;
    }
}

/** `snapshots`: takes appends, refuses snapshots; `appends`: takes snapshots, refuses appends (10 LIM-30 (2)) */
type Mode = 'up' | 'plain' | 'marked' | 'snapshots' | 'appends';
interface Writer {
    unit: string;
    client: string;
    seq: number;
    /** comes back while pending */
    pending: boolean;
    stored: boolean;
    refused: boolean;
    /** real time of its next visit */
    next: number;
}

interface Outcome {
    seed: number;
    broken: string[];
    sentAwayAfter: number;
    fills: number;
    faults: number;
    setbacks: number;
}

function run(seed: number): Outcome {
    const rng = seeded(seed);
    const per10k = [0, 20, 100, 400, 1500][rng.int(0, 4)]!;
    const clock = new LyingClock(rng, per10k);
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.read(), onError: () => {}, room: { clientId: (k: string) => k } });
    const H = hub as unknown as HubInside;
    const nDocs = rng.int(1, 30);
    const units = Array.from({ length: nDocs }, (_, i) => `d${i}`);
    const mode = new Map<string, Mode>(units.map((u) => [u, 'up' as Mode]));
    const guards = new Map<string, Guard>(units.map((u) => [u, H.roomOptions(u).appendGuard]));
    const anyUnit = () => units[rng.int(0, units.length - 1)]!;
    // a document a writer comes to has a room (the hello loads it); one nobody is in is unloaded now and then. Only
    // whether there is one matters to the ledgers (REQ-S92: a stale ledger of a document that is down and has a room stays)
    const ROOM = Promise.resolve(null);
    const writers: Writer[] = [];
    let nextClient = 0;
    const broken: string[] = [];
    const breaks = (what: string) => {
        if (broken.length < 8) broken.push(`${what} (real ${(clock.real / MIN).toFixed(2)} min)`);
    };
    let bound = Infinity; // T + 2M, once the clock and the storage are both well
    let sentAwayAfter = 0;
    let fills = 0;
    let setbacks = 0;

    const bounded = (step: string) => {
        for (const [u, l] of H.ledgers) if (l.records.size > LEDGER_SIZE) breaks(`C3 ${step}: ledger ${u} holds ${l.records.size} records`);
        if (H.ledgers.size > MAX_LEDGERS) breaks(`C3 ${step}: ${H.ledgers.size} ledgers`);
        for (const [name, q] of [['seen', H.seenOrder], ['order', H.order]] as const) {
            const places = q.keys.length;
            if (places > 2 * q.size + 64) breaks(`C3 ${step}: the queue ${name} has ${places} places for ${q.size} keys`);
        }
    };

    /** a writer comes with its changeset: the hello's check (REQ-S125) and the room's verdict (06 §3.10 step 1c) */
    const visit = (w: Writer, delivered = true) => {
        H.rooms.set(w.unit, ROOM);
        const g = guards.get(w.unit)!;
        const l = H.ledgers.get(w.unit);
        const waits = l && !l.up ? l.waits(w.client) : false;
        const out: { refusal?: number } = {};
        const v = g.verdict(w.client, w.seq, undefined, out);
        if (clock.real >= bound && (v === 'wait' || waits)) {
            sentAwayAfter++;
            const first = l?.records.values().next().value;
            const ahead = first ? ` (ledger of ${l!.records.size} records, the first stamped ${((first.at - clock.real - clock.offset) / MIN).toFixed(1)} min from now)` : '';
            breaks(`C1: ${w.client}'s changeset on ${w.unit} is ${v === 'wait' ? 'sent away by the verdict' : 'sent away by waits (REQ-S125)'} ${((clock.real - bound) / S).toFixed(1)} s after T + 2M${ahead}`);
        }
        const m = mode.get(w.unit)!;
        if (v === 'wait') return;
        if (v === 'refuse') {
            // the room hands the reject to the author's connection; one that has gone does not hear it (R14P-A2)
            if (delivered) {
                g.told?.(w.client, w.seq, out.refusal);
                w.refused = true;
                w.pending = false;
            }
            return;
        }
        if (v === 'probe') {
            if (m === 'up' || m === 'appends') g.snapshot('stored', true);
            else {
                g.snapshot(m === 'marked' || (m === 'snapshots' && chance(rng, 1, 2)) ? 'reload' : 'refused', true);
                return;
            }
        }
        if (m === 'up' || m === 'snapshots') {
            g.stored(w.client, w.seq);
            w.stored = true;
            w.pending = false;
        } else g.failed(w.client, w.seq, m === 'marked');
    };

    const newWriter = (unit: string, at: number): Writer => {
        const w: Writer = { unit, client: `c${nextClient++}`, seq: 1, pending: true, stored: false, refused: false, next: at };
        writers.push(w);
        return w;
    };

    // ---- the chaos: up to three hours of it ----
    const chaosEnd = rng.int(10, 180) * MIN;
    for (let i = 0; i < 4 * nDocs; i++) newWriter(anyUnit(), rng.int(0, B));
    while (clock.real < chaosEnd) {
        clock.real += rng.int(0, 19) === 0 ? rng.int(1, 600) * S : rng.int(1, 5000);
        const r = rng.int(0, 999);
        if (r < 30) {
            // a document's storage changes, or its room is unloaded
            const u = anyUnit();
            if (chance(rng, 1, 3)) H.rooms.delete(u);
            else mode.set(u, (['up', 'up', 'plain', 'marked', 'snapshots', 'appends'] as const)[rng.int(0, 5)]!);
        } else if (r < 36) {
            // the clock is set back or forward for good
            const by = rng.int(1, 3 * 3600) * S * (rng.int(0, 2) === 0 ? 1 : -1);
            if (by < 0) setbacks++;
            clock.shift(by);
        } else if (r < 38 && fills < 3) {
            // R14P-A1, REQ-S154: more writers than a ledger holds fail in turn on a new document, and leave (all of them, or
            // all but a few that come back)
            const u = `f${fills++}`;
            units.push(u);
            guards.set(u, H.roomOptions(u).appendGuard);
            mode.set(u, 'appends');
            const stay = chance(rng, 1, 2) ? 0 : 1;
            // now and then while the clock is ahead (R14P-A1: the first record stamped a day ahead)
            if (per10k > 0 && chance(rng, 1, 3)) clock.startBurst('ahead', rng.int(1, 20), [DAY, 1e12, rng.int(1, 5) * HOUR][rng.int(0, 2)]!);
            const n = LEDGER_SIZE + rng.int(0, 40);
            for (let k = 0; k < n; k++) {
                clock.real += rng.int(1, 20);
                const w = newWriter(u, Infinity);
                visit(w);
                // most leave; a few come back later
                w.pending = !w.stored && !w.refused && stay > 0 && chance(rng, 1, 50);
                if (w.pending) w.next = clock.real + rng.int(1, B);
            }
            bounded('fill');
        } else if (r < 45) {
            // a snapshot nobody's verdict asked for (periodic, flush, close): only while the document is up (a periodic
            // one follows a commit; flush and close make none while it is down, REQ-S101)
            const u = anyUnit();
            const m = mode.get(u)!;
            if (H.ledgers.get(u)?.up === false) continue;
            guards.get(u)!.snapshot(m === 'up' || m === 'appends' ? 'stored' : m === 'marked' ? 'reload' : 'refused', false);
        } else if (r < 60) {
            newWriter(anyUnit(), clock.real);
        } else if (r < 70) {
            H.sweepLedgers();
        } else {
            // writers due come back (some have gone and do not hear what they are told)
            for (const w of writers) {
                if (!w.pending || w.next > clock.real) continue;
                visit(w, chance(rng, 9, 10));
                w.next = clock.real + rng.int(1, B);
            }
        }
        bounded('chaos');
    }

    // ---- the clock reads sanely from T_c, the storage stores everything from T_s ----
    const Tc = clock.real;
    clock.sane = true;
    const Ts = Tc + (chance(rng, 1, 2) ? 0 : rng.int(0, 2 * M));
    // a hub nobody uses for a while reads its clock first when somebody comes (T_r, the bound's start: LIM-105)
    if (chance(rng, 1, 3)) clock.real += rng.int(1, 2 * M);
    // writers still pending keep coming, every B at most; newcomers come too, and one to every document after T + 2M
    let each = false;
    while (bound === Infinity || clock.real < bound + 2 * B) {
        clock.real += rng.int(1, 5000);
        if (bound === Infinity && clock.saneFrom < Infinity) bound = Math.max(clock.saneFrom, Ts) + 2 * M + 1;
        if (!each && clock.real >= bound) {
            each = true;
            for (const u of units) newWriter(u, clock.real);
        }
        if (clock.real >= Ts) for (const u of units) mode.set(u, 'up');
        if (chance(rng, 1, 40)) newWriter(anyUnit(), clock.real);
        if (chance(rng, 1, 50)) H.sweepLedgers();
        for (const w of writers) {
            if (!w.pending || w.next > clock.real) continue;
            visit(w);
            w.next = clock.real + rng.int(1, B);
        }
        bounded('after');
    }
    // C2: whoever kept coming is stored or refused
    const left = writers.filter((w) => w.pending);
    if (left.length > 0) breaks(`C2: ${left.length} changeset(s) neither stored nor refused by T + 2M + 2B, e.g. ${left[0]!.client} on ${left[0]!.unit}`);
    return { seed, broken, sentAwayAfter, fills, faults: clock.faults, setbacks };
}

describe('R14P-A1 / 06 REQ-S153, REQ-S167, REQ-S154, REQ-S152; 10 LIM-105: the ledger and a clock that lies, as a property', () => {
    it(`C1–C3 over ${RUNS} runs (seeds ${FIRST}..${FIRST + RUNS - 1})`, async () => {
        const failures: Outcome[] = [];
        let fills = 0;
        let faults = 0;
        let setbacks = 0;
        for (let s = FIRST; s < FIRST + RUNS; s++) {
            const o = run(s);
            fills += o.fills;
            faults += o.faults;
            setbacks += o.setbacks;
            if (o.broken.length > 0) failures.push(o);
            // keep each synchronous stretch short
            if (s % 10 === 0) await new Promise<void>((r) => setImmediate(r));
        }
        console.log(`R14P-A1 property: ${RUNS} runs, ${fills} full ledgers, ${faults} bad readings, ${setbacks} setbacks; ${failures.length} run(s) broke a property`);
        for (const f of failures.slice(0, 6)) console.log(`  seed ${f.seed}: ${f.broken.join(' | ')}`);
        expect(failures.map((f) => `seed ${f.seed}: ${f.broken[0]}`)).toEqual([]);
    });
});
