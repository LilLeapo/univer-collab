/**
 * Round 9 of the ledger of failed appends (06 REQ-S44, REQ-S71, REQ-S72, REQ-S91, REQ-S92, REQ-S101, REQ-S102; 10
 * LIM-58, LIM-86, LIM-95), the findings of reviewer A (R9P-A1..A6, QA2):
 *   - R9P-A1: a changeset the storage refuses with the mark of REQ-S57 every time, while it stores the others after
 *     each load, was never refused: a failure after a store is a strike now, with the mark or without it (REQ-S71 (1));
 *     a storage that refuses everything with the mark until a load stores nothing between two tries (R6SA-3: no strike)
 *   - R9P-A2..A4: the room of a document that is down is unloaded without a snapshot (REQ-S101), and kept
 *     APPEND_RETRY_MAX_MS after its last member left (REQ-S102): a reader whose link drops for a moment keeps the
 *     document's ledger, a lone writer reconnecting in an outage no longer loads the document each time, and a slow
 *     refusal of an unload's snapshot no longer stops the room a writer joined again
 *   - R9P-A5: REQ-S91's `late()` and its exception, against a reference written from the text of REQ-S44 as it is now
 *   - H59 (LIM-86) and QA2 (the sweep looks at every ledger)
 * The guard a hub hands to its rooms is driven on a clock of the test, as in `hub.ledger.test.ts`; the hub with frames;
 * sessions on the in-memory network where the storage answers at once.
 */
import type { Op } from '@univer-collab/ot';
import type { Limits } from '@univer-collab/protocol';
import type { StorageModel } from '../../testkit/src/storages';
import type { AppendGuard, RoomEvent } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelStorage, outage } from '../../testkit/src/storages';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;
const MIN = 60 * S;
const { APPEND_RETRY_MS: R, APPEND_RETRY_MAX_MS: M, MAX_APPEND_FAILURES: MAX } = LIMITS;
/** the sessions' longest back-off between two connections (07) */
const B = 30 * S;
/** J of REQ-S72 (1): the document's waits shorter than M */
const J = Math.ceil(Math.log2(M / R)) - 1;

type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
interface HubInside {
    ledgers: Map<string, { stale: boolean; up: boolean; records: Map<string, unknown> }>;
    /** REQ-S141 (round 12): the order of the last failures, which the sweep goes by */
    order: { list(): string[] };
    rooms: Map<string, Promise<unknown>>;
    kept: Map<string, unknown>;
    roomOptions(u: string): { appendGuard: AppendGuard };
    sweepLedgers(): void;
}
const inside = (hub: Hub) => hub as unknown as HubInside;

/** the guard a hub hands to the rooms of a document (internal: `roomOptions`), on a clock of the test */
function guarded(limits?: Partial<Limits>) {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, room: limits ? { limits } : undefined });
    return { clock, hub, g: inside(hub).roomOptions('doc').appendGuard, guard: (u: string) => inside(hub).roomOptions(u).appendGuard };
}

// ---- R9P-A1: REQ-S71 (1) with the mark ------------------------------------------------------------------------------

/**
 * Reviewer A's G1: X ('p', seq 1) is refused at every try (`mark`: whether the n-th refusal carries the mark of
 * REQ-S57); another writer 'o' sends a changeset every B, which the storage takes (a probe too). X's author asks every
 * second. The times X was tried, when it was refused for good, and the longest wait of o's changesets.
 */
function poisoned(mark: (n: number) => boolean, until: number) {
    const { clock, g } = guarded();
    const tries: number[] = [];
    let refusedAt: number | null = null;
    let oSeq = 0;
    let oSent = -1;
    let oLatest = 0;
    for (clock.t = 0; clock.t <= until; clock.t += S) {
        if (refusedAt === null) {
            const verdict = g.verdict('p', 1);
            if (verdict === 'refuse') refusedAt = clock.t;
            else if (verdict === 'go' || verdict === 'probe') {
                if (verdict === 'probe') g.snapshot('stored', true);
                tries.push(clock.t);
                g.failed('p', 1, mark(tries.length - 1));
            }
        }
        if (clock.t % B === 0 && oSent < 0) {
            oSeq++;
            oSent = clock.t;
        }
        if (oSent >= 0) {
            const verdict = g.verdict('o', oSeq);
            expect(verdict).not.toBe('refuse');
            if (verdict === 'go' || verdict === 'probe') {
                if (verdict === 'probe') g.snapshot('stored', true);
                g.stored('o', oSeq);
                oLatest = Math.max(oLatest, clock.t - oSent);
                oSent = -1;
            }
        }
    }
    return { tries, refusedAt, oLatest };
}

describe('R9P-A1: a changeset the storage refuses with the mark every time, while it stores the others (REQ-S71 (1))', () => {
    const bound = M + (2 * MAX - 1) * B;
    for (const [name, mark, hours] of [
        ['without the mark (as before)', () => false, 1],
        ['with the mark every time', () => true, 1],
        ['with the mark every time, 4 hours', () => true, 4],
        ['with the mark but every third time', (n: number) => n % 3 !== 2, 1],
    ] as [string, (n: number) => boolean, number][]) {
        it(`REQ-S71 (1) / REQ-S103 / REQ-S57: refused ${name}: tried at most MAX_APPEND_FAILURES times and refused within M + (2 MAX − 1) B; the other writer within M + MAX × B (it was: tried, and the room stopped, for ever)`, () => {
            const r = poisoned(mark, hours * 60 * MIN);
            expect(r.refusedAt, 'refused UNSTORABLE').not.toBeNull();
            expect(r.refusedAt!).toBeLessThanOrEqual(bound);
            expect(r.tries.length).toBeLessThanOrEqual(MAX);
            expect(r.oLatest).toBeLessThanOrEqual(M + MAX * B);
        });
    }

    it('R9P-A1 / REQ-S103 / REQ-S71 / REQ-S72 (2): an outage with the mark gives a changeset at most one strike (its try when the outage began), as without it: a storage that refuses everything with the mark for an hour refuses nothing UNSTORABLE', () => {
        const { clock, g } = guarded();
        const verdicts = new Set<Verdict>();
        const seq = [1, 1, 1];
        for (clock.t = 0; clock.t < 60 * MIN; clock.t += S) {
            for (let i = 0; i < 3; i++) {
                if ((clock.t / S + i * 7) % 30 !== 0) continue;
                const verdict = g.verdict(`w${i}`, seq[i]!);
                verdicts.add(verdict);
                if (verdict === 'probe') g.snapshot('reload', true);
                else if (verdict === 'go') g.failed(`w${i}`, seq[i]!, true);
            }
        }
        expect(verdicts.has('refuse')).toBe(false);
    });
});

// ---- R9P-A5: the reference ledger, written from the text of REQ-S44 ---------------------------------------------------

interface Rec {
    tries: number;
    strikes: number;
    storedSince: boolean;
    at: number;
}

/**
 * 06 REQ-S44 points 1–3, REQ-S77 and REQ-S91 as they are written (round 9: a failure after a store is a strike); round
 * 16, REQ-S176: the cool-down of the one identity every writer of these worlds is (''), after the refusal and before
 * everything else
 */
class Reference {
    recs = new Map<string, Rec>();
    fails = 0;
    failedAt: number;
    stoppedAt = -Infinity;
    downAt = -Infinity;
    markedSince = false;
    markedProbes = 0;
    /** REQ-S176: the identity's failed appends in a row (none more than 2M apart), and the last of them */
    stops = 0;
    stopAt = -Infinity;
    constructor(private readonly now: () => number) {
        this.failedAt = now();
    }
    /** REQ-S176: "min(M, R × 2^(s − 1)) after its last failed append" */
    private cooling(): boolean {
        return this.stops > 0 && this.now() - this.stopAt < Math.min(M, R * 2 ** (this.stops - 1));
    }
    private rec(key: string): Rec | undefined {
        const l = this.recs.get(key);
        return l && this.now() - l.at > 2 * M ? undefined : l;
    }
    late(): boolean {
        return this.fails > 0 && this.now() + Math.min(M, R * 2 ** this.fails) > this.downAt + M;
    }
    verdict(key: string): Verdict {
        const now = this.now();
        const l = this.rec(key);
        if (l && l.strikes >= Math.max(1, MAX - 1)) return 'refuse';
        if (this.cooling()) return 'wait';
        if (l && now - l.at < Math.min(M, R * 2 ** (l.tries - 1))) return 'wait';
        if (this.fails === 0) return 'go';
        const free = !l || l.storedSince;
        if (free && now - this.stoppedAt >= M) return 'go';
        if (this.fails > 1 && now - this.failedAt < Math.min(M, R * 2 ** (this.fails - 1))) return 'wait';
        if (free ? this.markedSince : this.markedProbes >= 2) return 'go';
        if (this.markedSince && this.late()) return 'wait';
        return 'probe';
    }
    /** "记一次失败（F）"; `timed`: 计时的 F */
    private F(timed: boolean, marked: boolean, append: boolean): void {
        if (this.fails === 0) this.downAt = this.now();
        this.fails += 1;
        this.failedAt = this.now();
        if (marked) this.markedSince = true;
        if (append) this.markedProbes = 0;
        else if (marked) this.markedProbes += 1;
        if (timed) this.stoppedAt = this.now();
    }
    appendRefused(key: string, marked: boolean): void {
        let l = this.rec(key);
        this.recs.delete(key);
        if (!l) l = { tries: 0, strikes: 0, storedSince: false, at: 0 };
        this.recs.set(key, l);
        l.tries += 1;
        l.at = this.now();
        // REQ-S176: "s = 1 if its last failed append is more than 2M ago, else s + 1"
        this.stops = this.now() - this.stopAt > 2 * M ? 1 : this.stops + 1;
        this.stopAt = this.now();
        // "若 storedSince 则 strikes += 1（带不带标记都一样）；storedSince = false"
        const strike = l.storedSince;
        if (strike) l.strikes += 1;
        l.storedSince = false;
        // "例外：是 strike、并且失败之前 fails = 0（文档 up）时是 F"
        this.F(!(strike && this.fails === 0), marked, true);
    }
    probeRefused(marked: boolean): void {
        if (marked && !this.markedSince && this.late()) {
            this.markedSince = true;
            this.markedProbes += 1;
            return;
        }
        this.F(marked, marked, false);
    }
    stored(key?: string): void {
        if (key !== undefined) this.recs.delete(key);
        this.fails = 0;
        this.markedSince = false;
        this.markedProbes = 0;
        for (const [k, l] of this.recs) {
            if (this.now() - l.at > 2 * M) this.recs.delete(k);
            else l.storedSince = true;
        }
    }
}

type Answer = 'ok' | 'plain' | 'marked';
interface Behaviour {
    name: string;
    append(key: string): Answer;
    snapshot(): Answer;
}

/** reviewer A's ten storages, and one more: plain for a while, then marked (the shape of Z5) */
function behaviour(r: ReturnType<typeof seeded>, t: () => number): Behaviour {
    const coin = (): Answer => (r.int(0, 1) === 1 ? 'marked' : 'plain');
    const chance = (): Answer => (r.int(0, 9) < 3 ? coin() : 'ok');
    const switchAt = t() + r.int(0, 15) * MIN;
    switch (r.int(0, 10)) {
        case 0: return { name: 'up', append: () => 'ok', snapshot: () => 'ok' };
        case 1: return { name: 'down-plain', append: () => 'plain', snapshot: () => 'plain' };
        case 2: return { name: 'down-marked', append: () => 'marked', snapshot: () => 'marked' };
        case 3: return { name: 'down-mixed', append: coin, snapshot: coin };
        case 4: return { name: 'appends-only-plain', append: () => 'ok', snapshot: () => 'plain' };
        case 5: return { name: 'appends-only-marked', append: () => 'ok', snapshot: () => 'marked' };
        case 6: return { name: 'poison-plain', append: (key) => (key.endsWith(' w0') ? 'plain' : 'ok'), snapshot: () => 'ok' };
        case 7: return { name: 'poison-marked', append: (key) => (key.endsWith(' w0') ? 'marked' : 'ok'), snapshot: () => 'ok' };
        case 8: return { name: 'chance', append: chance, snapshot: chance };
        case 9: return { name: 'snapshots-marked-appends-mixed', append: () => (r.int(0, 1) === 1 ? 'ok' : coin()), snapshot: () => 'marked' };
        default: return { name: 'plain-then-marked', append: () => (t() < switchAt ? 'plain' : 'marked'), snapshot: () => (t() < switchAt ? 'plain' : 'marked') };
    }
}

/** one world: a document with a room all along (REQ-S92 keeps its ledger), 1 to 4 writers; the first verdict that differs */
function world(seed: number, steps: number): string | null {
    const r = seeded(seed);
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t });
    inside(hub).rooms.set('doc', Promise.resolve(null));
    const g = inside(hub).roomOptions('doc').appendGuard;
    const ref = new Reference(() => clock.t);
    const writers = r.int(1, 4);
    const seq = Array.from({ length: writers }, () => 1);
    let storage = behaviour(r, () => clock.t);
    const log: string[] = [];
    for (let i = 0; i < steps; i++) {
        // whole seconds, mostly short steps (late()'s boundary is hit at whole seconds)
        const u = r.int(0, 99);
        clock.t += (u < 60 ? r.int(0, 5) : u < 90 ? r.int(6, 70) : r.int(100, 700)) * S;
        if (r.int(0, 99) < 3) storage = behaviour(r, () => clock.t);
        if (r.int(0, 99) < 5) {
            // a periodic or unload snapshot (REQ-S77): stored, a store; refused, nothing
            const o = storage.snapshot();
            if (o === 'ok') {
                g.snapshot('stored', false);
                ref.stored();
            } else g.snapshot(o === 'marked' ? 'reload' : 'refused', false);
            continue;
        }
        const w = r.int(0, writers - 1);
        const key = `${seq[w]} w${w}`;
        const hv = g.verdict(`w${w}`, seq[w]!);
        const rv = ref.verdict(key);
        log.push(`${clock.t / S} s, ${storage.name}, ${key}: hub ${hv}, text ${rv}`);
        if (hv !== rv) return log.slice(-12).join('\n');
        if (hv === 'wait') continue;
        if (hv === 'refuse') {
            seq[w]!++;
            continue;
        }
        if (hv === 'probe') {
            const o = storage.snapshot();
            if (o !== 'ok') {
                g.snapshot(o === 'marked' ? 'reload' : 'refused', true);
                ref.probeRefused(o === 'marked');
                continue;
            }
            g.snapshot('stored', true);
            ref.stored();
        }
        const a = storage.append(key);
        if (a === 'ok') {
            g.stored(`w${w}`, seq[w]!);
            ref.stored(key);
            seq[w]!++;
        } else {
            g.failed(`w${w}`, seq[w]!, a === 'marked');
            ref.appendRefused(key, a === 'marked');
        }
    }
    return null;
}

describe('R9P-A5: the ledger decides as REQ-S44 is written (round 9)', () => {
    it('REQ-S44 / REQ-S71 / REQ-S77 / REQ-S91 / REQ-S103: every verdict of the hub is the one the text gives, in 3 000 random worlds of 400 steps (eleven storages, among them plain then marked)', () => {
        const bad: string[] = [];
        for (let seed = 1; seed <= 3000 && bad.length < 3; seed++) {
            const d = world(seed, 400);
            if (d !== null) bad.push(`seed ${seed}:\n${d}`);
        }
        expect(bad).toEqual([]);
    });

    it('REQ-S91: late() is strict: with the mark since the last store, a probe whose refusal would make the document\'s wait end exactly M after it went down is made; one a millisecond later is not (its wait is R × 2^fails, not 2^(fails − 1))', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, true); // down at 0, one failure, with the mark: X's next try is after the document's wait
        clock.t = M - R * 2; // now + min(M, R × 2^1) = downAt + M
        expect(g.verdict('X', 1)).toBe('probe');
        clock.t += 1;
        expect(g.verdict('X', 1)).toBe('wait');
        clock.t = M - R; // with 2^(fails − 1) this would still be early
        expect(g.verdict('X', 1)).toBe('wait');
    });

    it('REQ-S91: a late probe refused with the mark after a plain outage (the first mark since the last store) is no failure, but from it on no late probe is made: the changeset that failed waits for its record to expire (it was not pinned: without `markedSince` there every late probe stopped the room, 58 stops in an hour)', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false); // down at 0, plainly
        clock.t = M;
        expect(g.verdict('X', 1)).toBe('probe');
        g.snapshot('reload', true); // late, the first mark: REQ-S91's exception
        clock.t = M + S;
        expect(g.verdict('X', 1), 'no late probe once there was a mark').toBe('wait');
        clock.t = 2 * M + S; // X's record has expired: it is the forced append
        expect(g.verdict('X', 1)).toBe('go');
    });
});

// ---- the hub with frames: REQ-S101, REQ-S102, H59, QA2 ---------------------------------------------------------------

type Frame = { type: string; code?: string; msg?: string };

function hubOver(model: StorageModel, limits?: Partial<Limits>) {
    const clock = { t: 0 };
    const storage = new ModelStorage(model, () => clock.t);
    const unloadSnapshots: number[] = [];
    const stops: number[] = [];
    const onEvent = (e: RoomEvent) => {
        if (e.type === 'error' && e.msg.startsWith('snapshot failed')) unloadSnapshots.push(clock.t);
        if (e.type === 'failed') stops.push(clock.t);
    };
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: { clientId: (k) => k, limits, onEvent }, now: () => clock.t });
    let conn = 0;
    const join = async (key: string, unit = 'doc') => {
        const out: Frame[] = [];
        const state = { closed: false };
        const p = hub.accept({ send: (raw) => out.push(JSON.parse(raw) as Frame), close: () => void (state.closed = true) });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn: ++conn }));
        await hub.idle();
        const told = () => out.filter((m) => m.type === 'ack' || m.type === 'reject' || m.type === 'error').map((m) => (m.type === 'ack' ? 'ack' : m.code!));
        const submit = async (seq: number, base: number, text: string) => {
            await p.message(JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] }));
            await hub.idle();
        };
        return { p, out, state, told, submit };
    };
    return { clock, storage, hub, join, unloadSnapshots, stops };
}

/** a lone writer that fails in an outage (from 10 s), then comes back every 30 s with the same changeset */
async function loneWriter(model: StorageModel, cycles: number) {
    const w = hubOver(model);
    const a0 = await w.join('A');
    await a0.p.closed();
    w.clock.t = 20 * S;
    const loads0 = w.storage.counts.loads;
    const told: string[] = [];
    const loads: number[] = [];
    for (let i = 0; i < cycles; i++) {
        const a = await w.join('A');
        await a.submit(1, 0, 'a');
        told.push(a.told().join());
        await a.p.closed();
        await w.hub.idle();
        loads.push(w.storage.counts.loads - loads0);
        w.clock.t += 30 * S;
    }
    return { w, told, loads };
}

describe('R9P-A2..A4: the room of a document that is down (REQ-S101, REQ-S102)', () => {
    it('REQ-S101 / REQ-S102 / LIM-58 (1) (R9P-A3): a lone writer that reconnects every 30 s in an outage joins the room kept for it: the document is loaded once after the stop, not at every reconnect, and no snapshot of an unload is made (it was: a load, a read-back and a refused snapshot at every one)', async () => {
        const { w, told, loads } = await loneWriter(outage(10 * S, Infinity), 20);
        expect(told[0], 'the first try fails: the room stops').toBe('UNAVAILABLE');
        // the stop of the first try and the forced append of every M stop the room; each stop costs one load
        expect(loads.at(-1)!, 'loads').toBeLessThanOrEqual(1 + w.stops.length);
        expect(w.unloadSnapshots, 'snapshots of an unload').toEqual([]);
        expect(await w.hub.peek('doc'), 'kept').not.toBe(null);
    });

    it('REQ-S102 / LIM-95: the kept room is unloaded, without a snapshot, APPEND_RETRY_MAX_MS after its last member left, at the next hello or release in the hub; the writer that comes back later loads the document again', async () => {
        const { w } = await loneWriter(outage(10 * S, Infinity), 3);
        const loads = w.storage.counts.loads;
        const snapshots = w.storage.counts.snapshots;
        w.clock.t += M - 30 * S - 1; // M after the last member left, but a millisecond
        const x = await w.join('X', 'other');
        await x.p.closed();
        expect(inside(w.hub).kept.has('doc'), 'still kept').toBe(true);
        w.clock.t += 1;
        const y = await w.join('Y', 'other');
        await y.p.closed();
        expect(inside(w.hub).kept.has('doc')).toBe(false);
        expect(await w.hub.peek('doc'), 'unloaded').toBe(null);
        expect(w.storage.counts.snapshots - snapshots, 'no snapshot of an unload').toBe(0);
        const a = await w.join('A');
        expect(w.storage.counts.loads - loads, 'loaded again (with the other document twice)').toBe(3);
        await a.p.closed();
    });

    it('REQ-S102 / LIM-95: the writer that comes back to its own document APPEND_RETRY_MAX_MS after it left, with nothing in the hub in between, does not join the room whose time is up: its hello unloads it, and the document is loaded again', async () => {
        const { w } = await loneWriter(outage(10 * S, Infinity), 3);
        const loads = w.storage.counts.loads;
        const snapshots = w.storage.counts.snapshots;
        w.clock.t += M - 30 * S; // M after the last member left
        const a = await w.join('A');
        expect(w.storage.counts.loads - loads, 'loaded again').toBe(1);
        expect(w.storage.counts.snapshots - snapshots, 'no snapshot of an unload').toBe(0);
        expect(inside(w.hub).kept.has('doc')).toBe(false);
        await a.p.closed();
    });

    it('REQ-S102: once the document is up again its room is unloaded as before, with a snapshot (REQ-S18)', async () => {
        const end = 15 * MIN;
        const { w } = await loneWriter(outage(10 * S, end), 2);
        w.clock.t = end + M + S; // the record has expired: the next try is the append, and the storage takes it
        const a = await w.join('A');
        await a.submit(1, 0, 'a');
        expect(a.told()).toEqual(['ack']);
        const snapshots = w.storage.counts.snapshots;
        await a.p.closed();
        await w.hub.idle();
        expect(await w.hub.peek('doc'), 'unloaded').toBe(null);
        expect(w.storage.counts.snapshots - snapshots, 'the snapshot of the unload').toBe(1);
    });

    it('REQ-S102 (R10P-A1): at most 64 rooms are kept; once 64 are, a room let go later is unloaded (without a snapshot), and none of the kept ones is', async () => {
        const w = hubOver(outage(10 * S, Infinity));
        for (let i = 0; i <= 64; i++) {
            const d = `d${i}`;
            const a0 = await w.join('A', d);
            await a0.p.closed();
        }
        w.clock.t = 20 * S;
        for (let i = 0; i <= 64; i++) {
            const d = `d${i}`;
            // the first try stops the room; the second is a probe, refused: the writer is sent away, the room kept
            for (let k = 0; k < 2; k++) {
                const a = await w.join('A', d);
                await a.submit(1, 0, 'a');
                await a.p.closed();
                w.clock.t += 2 * S;
            }
        }
        await w.hub.idle();
        expect(inside(w.hub).kept.size).toBe(64);
        expect(await w.hub.peek('d0'), 'the one kept longest stays').not.toBe(null);
        expect(await w.hub.peek('d64'), 'the one let go when 64 were kept').toBe(null);
        expect(w.unloadSnapshots).toEqual([]);
        // a hub that shuts down closes the kept rooms too (REQ-S29)
        await w.hub.close();
        expect(await w.hub.peek('d0')).toBe(null);
    });

    it('REQ-S101 (R9P-A4): an unload while the document is down makes no snapshot, so a refusal of it that comes back late cannot stop the room a writer joined again meanwhile (it was: 59 stops in an hour with refusals 40 s late, 22 allowed)', async () => {
        const w = hubOver({ name: 'outage-marked', write: (_x, now) => (now >= 10 * S ? 'reload' : 'ok') });
        const a0 = await w.join('A');
        await a0.submit(1, 0, 'a0'); // revision 1, after the stored snapshot (revision 0)
        expect(a0.told()).toEqual(['ack']);
        w.clock.t = 20 * S;
        await a0.submit(2, 1, 'a1'); // refused with the mark: the room stops
        await a0.p.closed();
        const a1 = await w.join('A'); // loaded again: revision 1, the document down
        // from now on the storage holds every snapshot until the test lets it go
        let release: () => void = () => {};
        let asked = 0;
        const save = w.storage.saveSnapshot.bind(w.storage);
        w.storage.saveSnapshot = async (u, s) => {
            asked++;
            await new Promise<void>((r) => (release = r));
            return save(u, s);
        };
        const stops = w.stops.length;
        const leaving = a1.p.closed();
        // until the unload asks for its snapshot (it never does now)
        for (let i = 0; i < 20 && asked === 0; i++) await new Promise((r) => setImmediate(r));
        const back = w.join('A'); // back while the unload is under way
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        release();
        await leaving;
        const a2 = await back;
        await w.hub.idle();
        expect(asked, 'snapshots of the unload').toBe(0);
        expect(w.stops.length - stops, 'stops').toBe(0);
        expect(a2.state.closed).toBe(false);
    });

    it('H59 / REQ-S92 / LIM-86: a ledger is kept twice APPEND_RETRY_MAX_MS after its last failure, not once: a writer back between M and 2M after it, the document\'s room unloaded meanwhile, finds the ledger (its changeset is probed, not appended at once)', async () => {
        const { w } = await loneWriter(outage(10 * S, Infinity), 2);
        const last = w.clock.t - 30 * S; // the probe refused in the last cycle
        w.clock.t = last + M + 60 * S;
        // the kept room is unloaded at this sweep, and the ledger is 2M old only later
        inside(w.hub).roomOptions('other').appendGuard.failed('q', 1, false);
        expect(await w.hub.peek('doc')).toBe(null);
        expect(inside(w.hub).ledgers.has('doc'), 'M + 60 s after the last failure').toBe(true);
        const appends = w.storage.counts.appends;
        const a = await w.join('A');
        await a.submit(1, 0, 'a');
        expect(w.storage.counts.appends - appends, 'probed, not appended').toBe(0);
        await a.p.closed();
        w.clock.t += 2 * M + S;
        inside(w.hub).roomOptions('other').appendGuard.failed('q', 2, false);
        expect(inside(w.hub).ledgers.has('doc'), '2M after the last failure, no room').toBe(false);
    });

    it('QA2 / LIM-86: a refusal that is no failure (REQ-S91) moves a ledger to the end of the hub\'s list without moving its last failure; the sweep still forgets it once its last failure is 2M old and its document has no room', () => {
        const { clock, hub } = guarded();
        const h = inside(hub);
        h.rooms.set('A', Promise.resolve(null));
        h.rooms.set('B', Promise.resolve(null));
        const a = h.roomOptions('A').appendGuard;
        const b = h.roomOptions('B').appendGuard;
        a.failed('x', 1, false);
        clock.t = 100 * S;
        b.failed('y', 1, false);
        clock.t = M - S; // late: 299 + 2 > 0 + 300
        expect(a.verdict('x', 1)).toBe('probe');
        a.snapshot('reload', true); // REQ-S91's exception: its last failure stays at 0
        // round 12 (REQ-S141): the sweep goes by the order of the last failures, which this refusal does not move
        expect(h.order.list()).toEqual(['A', 'B']);
        h.rooms.delete('A');
        h.rooms.delete('B');
        clock.t = 2 * M + S;
        h.sweepLedgers();
        expect([...h.ledgers.keys()]).toEqual(['B']);
    });
});

// ---- with sessions: R9P-A2 --------------------------------------------------------------------------------------------

/** Sessions on the in-memory network to a hub over a model storage, on a fake clock; `stops` while somebody is there */
function sessions(model: StorageModel) {
    const clock = new FakeClock();
    const storage = new ModelStorage(model, () => clock.t);
    const stops: number[] = [];
    let hub: Hub;
    const refs = () => (hub as unknown as { refs: Map<string, number> }).refs.get('doc') ?? 0;
    const onEvent = (e: RoomEvent) => void (e.type === 'failed' && refs() > 0 && stops.push(clock.t));
    hub = new Hub({ storage, create: () => book(1, 8, 4), room: { clientId: (k) => k, onEvent }, now: () => clock.t, authenticate: (token) => ({ user: token ?? 'w', role: token === 'reader' ? 'reader' : 'writer' }) });
    const net = new Net(hub);
    const join = (name: string, reader = false) => {
        let n = 0;
        const editor = new ModelEditor(emptyBook());
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0, token: reader ? 'reader' : undefined });
        session.start();
        return { name, editor, session, edit: (op: Op) => expect(editor.local(op), name).toBe(null) };
    };
    const run = async (seconds: number, each?: (s: number) => void | Promise<void>) => {
        for (let s = 1; s <= seconds; s++) {
            clock.advance(S);
            for (let i = net.links.length - 1; i >= 0; i--) {
                const l = net.links[i]!;
                if (!l.alive && !l.closing && l.up.length === 0 && l.down.length === 0) net.links.splice(i, 1);
            }
            await net.settle();
            await each?.(s);
            if (s % 300 === 0) await new Promise((r) => setImmediate(r));
        }
        await net.settle();
    };
    return { clock, storage, net, hub, stops, join, run };
}

describe('R9P-A2 with sessions', () => {
    it('REQ-S72 (1) / REQ-S92 / REQ-S102 (R9P-A2, reviewer A\'s blip world): a marked outage of an hour, three writers there 9 minutes each, 11 minutes apart, the reader there all along but for one dropped link in each gap: at most 2 + J + ⌊D / M⌋ stops, and the document is not loaded again for a drop (it was 23 to 24: the unload\'s sweep forgot the ledger)', async () => {
        const TF = MIN;
        const D = 60 * MIN;
        const w = sessions(outage(TF, TF + D, true));
        w.join('r', true);
        await w.net.settle();
        const writers: ReturnType<typeof w.join>[] = [];
        let loadsAtDrops = 0;
        await w.run((TF + D) / S, async (s) => {
            const t = s * S - TF;
            if (t < 0) return;
            const i = Math.floor(t / (20 * MIN));
            if (t === i * 20 * MIN) writers.push(w.join(`w${i}`));
            if (t === i * 20 * MIN + 5 * S) writers[i]!.edit(setCell(i, 0, { c: v(`w${i}`) }));
            if (t === i * 20 * MIN + 9 * MIN) writers[i]?.session.close();
            if (t === i * 20 * MIN + 19 * MIN) {
                const loads = w.storage.counts.loads;
                for (const l of w.net.live('r')) await w.net.cut(l);
                await w.run(30);
                loadsAtDrops += w.storage.counts.loads - loads;
            }
        });
        const inOutage = w.stops.filter((t) => t >= TF && t < TF + D);
        expect(inOutage.length).toBeLessThanOrEqual(2 + J + Math.floor(D / M));
        expect(loadsAtDrops, 'loads after the drops of the reader').toBe(0);
    }, 120_000);
});

describe('R9P-B9: reviewer B\'s killers of the ledger\'s mutants, and its H13 as the rule now is', () => {
    it('H06 / REQ-S91: only the first refusal with the mark of a late probe is free; the second is a failure of the document (its wait follows)', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = M - 100;
        g.snapshot('reload', true);
        g.snapshot('reload', true);
        clock.t = M - 99;
        expect(g.verdict('Z', 1)).toBe('wait');
    });
    it('H02 / REQ-S91: a probe whose refusal would end the document\'s wait exactly M after it went down is made', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = 1;
        g.snapshot('reload', true);
        clock.t = M - 4 * R;
        expect(g.verdict('X', 1)).toBe('probe');
    });
    it('REQ-S103 (reviewer B\'s H13b, decided otherwise): a strike with the mark while the document was up is the changeset\'s, as one without it: the forced append does not wait M from it', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        g.failed('W', 1, false);
        clock.t = 1;
        g.snapshot('stored', false); // up again; X and W were stored since
        clock.t = 2;
        g.failed('X', 1, true); // a strike with the mark while up: the room stopped, the storage stores others
        clock.t = 3;
        g.snapshot('stored', false);
        clock.t = 4;
        g.failed('W', 1, false); // a strike without the mark while up
        clock.t = M + 1; // M after the last failure that was no strike (at 0)
        expect(g.verdict('Z', 1)).toBe('go');
    });
});
