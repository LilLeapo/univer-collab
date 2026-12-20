/**
 * The hub's ledger of failed appends (06 REQ-S44) against the properties it is built for (REQ-S70 liveness, REQ-S71 a
 * changeset the storage keeps refusing, REQ-S72 an outage; 10 LIM-30, LIM-58), case by case: the guard the hub hands
 * to its rooms driven directly on a clock of the test (the room's side of it is a few lines, `room` below), frames to
 * a hub, and sessions on the in-memory network. The random search over storage models is `hub.ledger.prop.test.ts`.
 * The reviewers' tests that killed mutants of the ledger before round 6 are here too (R6P-A: Y1–Y5, Y9, Y10; R7SB:
 * R1/R2, L4, L8–L11, L14; R7SA: p7, p8), changed where the rules changed, and the findings of round 6 and 7 the
 * rebuild answers (R6P-A2, R6P-A3, R7SA-2, R7SA-3, R7SB-5).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Entry, Limits } from '@univer-collab/protocol';
import type { Outcome, StorageModel, Write } from '../../testkit/src/storages';
import type { AppendGuard, RoomEvent } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { both, ModelStorage, outage, snapshotsRefused } from '../../testkit/src/storages';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;
const MIN = 60 * S;
const { APPEND_RETRY_MS: R, APPEND_RETRY_MAX_MS: M, MAX_APPEND_FAILURES: MAX } = LIMITS;
/** the sessions' longest back-off between two connections (07) */
const B = 30 * S;

type Ledgers = Map<string, { records: Map<string, unknown> }>;
const ledgersOf = (hub: Hub) => (hub as unknown as { ledgers: Ledgers }).ledgers;

/**
 * 06 REQ-S176 (round 16, R16P-A1): a failed append holds every changeset of its author's identity back for a cool-down.
 * The clients of these tests stand for different writers; until round 16 they were all the identity '' (the guard's
 * default). Each is now its own identity unless a test names one: `who` defaults to the client.
 */
function byClient(g: AppendGuard): AppendGuard {
    return {
        ...g,
        // round 17 (R17P-A2): the refusal's number is handed through (`out`)
        verdict: (client, seq, who = client, out) => g.verdict(client, seq, who, out),
        failed: (client, seq, reload, who = client) => g.failed(client, seq, reload, who),
        stored: (client, seq, who = client) => g.stored(client, seq, who),
    };
}

/** the guard a hub hands to the rooms of a document (internal: `roomOptions`), on a clock of the test */
function guarded(limits?: Partial<Limits>) {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, room: limits ? { limits } : undefined });
    const guard = (unit = 'doc') => byClient((hub as unknown as { roomOptions(u: string): { appendGuard: AppendGuard } }).roomOptions(unit).appendGuard);
    return { clock, hub, g: guard(), guard, ledgers: () => ledgersOf(hub) };
}

/**
 * What a room does with a verdict (06 §3.3, steps 1c, 6b, 7), against a storage that answers `append` and `snapshot`:
 * `go` appends, `probe` stores a snapshot first and appends if it was stored, `wait` and `refuse` do nothing here.
 * Returns the verdict and whether the room stopped (a failed append, a refusal with the mark).
 */
function room(g: AppendGuard, storage: { append(c: string): Outcome; snapshot(): Outcome }) {
    return (client: string, seq = 1) => {
        const verdict = g.verdict(client, seq);
        if (verdict === 'wait' || verdict === 'refuse') return { verdict, stopped: false, stored: false };
        if (verdict === 'probe') {
            const s = storage.snapshot();
            g.snapshot(s === 'ok' ? 'stored' : s === 'reload' ? 'reload' : 'refused', true);
            if (s !== 'ok') return { verdict, stopped: s === 'reload', stored: false };
        }
        const a = storage.append(client);
        if (a === 'ok') g.stored(client, seq);
        else g.failed(client, seq, a === 'reload');
        return { verdict, stopped: a !== 'ok', stored: a === 'ok' };
    };
}

/** writer i comes back every 30 s (the longest back-off), at its own second of the half minute */
const turn = (i: number, t: number) => t % B === ((i * 7919) % 30) * S;

describe('the ledger: REQ-S70, from the moment the storage takes every append', () => {
    it('REQ-S70: a storage that takes appends and refuses snapshots: after a failed append the other writers are sent to probes that fail, and APPEND_RETRY_MAX_MS after the stop one of them is appended (the forced append); stored, everybody goes', () => {
        const { clock, g } = guarded();
        const storage = { append: () => 'ok' as Outcome, snapshot: () => 'refuse' as Outcome };
        const submit = room(g, storage);
        clock.t = 0;
        g.failed('X', 1, false); // the one append that failed by chance: the room stopped
        clock.t = M - 1;
        expect(submit('Y')).toEqual({ verdict: 'probe', stopped: false, stored: false });
        clock.t = M;
        expect(submit('X').verdict, 'the changeset that failed is not the forced append').not.toBe('go');
        expect(submit('Y')).toEqual({ verdict: 'go', stopped: false, stored: true });
        expect(submit('X')).toEqual({ verdict: 'go', stopped: false, stored: true });
    });

    it('REQ-S70: a changeset that failed is the forced append too once something was stored after its failure', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = 10 * S;
        g.stored('Z', 1); // stored after X's failure
        clock.t = 20 * S;
        g.failed('W', 1, false); // the document is down again (W had not failed: the room stops, the wait runs from now)
        clock.t = 20 * S + M - 1;
        g.snapshot('refused', true);
        clock.t = 20 * S + M;
        expect(g.verdict('X', 1)).toBe('go');
        expect(g.verdict('W', 1), 'W failed after the last store').not.toBe('go');
    });

    it('REQ-S70: a changeset that failed after the last store is not the forced append (it may be the one the storage refuses)', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = 10 * S;
        g.stored('Z', 1);
        clock.t = 20 * S;
        g.failed('X', 1, false); // a strike: X failed again after a store
        clock.t = 30 * S;
        g.failed('W', 1, false);
        clock.t = 30 * S + M;
        expect([g.verdict('X', 1), g.verdict('W', 1), g.verdict('V', 1)]).toEqual(['probe', 'probe', 'go']);
    });

    it('REQ-S70 / LIM-58: alone in a document whose snapshots are refused, the changeset that failed is appended again once its record is forgotten, twice APPEND_RETRY_MAX_MS after its failure', () => {
        const { clock, g } = guarded();
        const submit = room(g, { append: () => 'ok', snapshot: () => 'refuse' });
        g.failed('X', 1, false);
        const tried: string[] = [];
        let stored = -1;
        for (clock.t = S; clock.t <= 2 * M + B && stored < 0; clock.t += S) {
            const r = submit('X');
            if (r.verdict !== 'wait') tried.push(r.verdict);
            if (r.stored) stored = clock.t;
        }
        expect(stored).toBe(2 * M + S);
        expect(tried.at(-1)).toBe('go');
        expect(tried.slice(0, -1).every((t) => t === 'probe')).toBe(true);
    });

    it('REQ-S70: in an outage the storage is tried at doubling gaps (a probe at once after the first failure, then after 2 s, 4 s …), and at least once per APPEND_RETRY_MAX_MS (a probe, or a forced append); once it is back, a changeset is stored within APPEND_RETRY_MAX_MS', () => {
        const { clock, g } = guarded();
        let down = true;
        const submit = room(g, { append: () => (down ? 'refuse' : 'ok'), snapshot: () => (down ? 'refuse' : 'ok') });
        const tries: { t: number; verdict: string }[] = [];
        g.failed('X', 1, false);
        for (clock.t = 0; clock.t < 20 * MIN; clock.t += S) {
            const r = submit('Y');
            if (r.verdict !== 'wait') tries.push({ t: clock.t, verdict: r.verdict });
        }
        const gaps = tries.slice(1).map((x, i) => x.t - tries[i]!.t);
        expect(tries[0]).toEqual({ t: 0, verdict: 'probe' });
        expect(gaps.slice(0, 7)).toEqual([2, 4, 8, 16, 32, 64, 128].map((s) => s * S));
        expect(tries.find((x) => x.verdict === 'go')?.t, 'the forced append').toBe(M);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(M);
        down = false;
        const back = clock.t;
        let stored = -1;
        for (; stored < 0 && clock.t < back + 2 * M; clock.t += S) if (submit('Y').stored) stored = clock.t;
        expect(stored - back).toBeLessThanOrEqual(M);
    });

    it('REQ-S70 / REQ-S57: a storage that refuses every snapshot with the mark and takes appends: after the mark a probe would stop the room as an append does, so the next try is the append; every changeset is stored at its first try, though each periodic snapshot after it stops the room', () => {
        const { clock, g } = guarded();
        const submit = room(g, { append: () => 'ok', snapshot: () => 'reload' });
        g.snapshot('reload', false); // the periodic snapshot: the room stops
        const verdicts: string[] = [];
        const seqs = [0, 0];
        for (clock.t = S; clock.t < 30 * MIN; clock.t += S) {
            for (const i of [0, 1]) {
                if (!turn(i, clock.t)) continue;
                const r = submit(`w${i}`, ++seqs[i]!);
                verdicts.push(r.verdict);
                // the room that stored it was loaded again after the last stop: its first commit is followed by a
                // snapshot (REQ-S10), refused with the mark, and the room stops again
                if (r.stored) g.snapshot('reload', false);
            }
        }
        expect(verdicts.length).toBe(119);
        expect(verdicts.filter((v) => v !== 'go').length, 'probes and waits').toBe(0);
    });

    it('REQ-S70 / REQ-S57: after a failure with the mark the next try is the append only for a changeset that may be the forced one: one that failed without the mark after the last store is probed (the mark: a probe refused with it; it was a periodic snapshot, no try since REQ-S77); a failure without the mark after it changes nothing until a store (R8P-A1: it sent everybody to probes again)', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = 10 * S;
        g.snapshot('reload', true);
        clock.t = 20 * S;
        expect([g.verdict('X', 1), g.verdict('Y', 1)]).toEqual(['probe', 'go']);
        g.failed('Y', 1, false); // without the mark: the storage refused with it since the last store all the same
        clock.t = 30 * S;
        expect([g.verdict('X', 1), g.verdict('Z', 1)]).toEqual(['probe', 'go']);
        g.failed('Z', 1, true); // with it
        clock.t = 40 * S;
        expect([g.verdict('X', 1), g.verdict('V', 1)]).toEqual(['probe', 'go']);
        // a store: no mark since; a failure without it sends everybody to probes
        g.stored('V', 1);
        g.failed('W', 1, false);
        clock.t = 50 * S;
        expect([g.verdict('W', 1), g.verdict('U', 1)]).toEqual(['probe', 'probe']);
    });

    it('R7SB-5 / REQ-S70: a storage that takes appends and refuses every snapshot, the periodic snapshot refused and the next append failing by chance before any append was stored after it: a writer is committed within APPEND_RETRY_MAX_MS and a back-off (it was: never, in two hours)', async () => {
        for (const writers of [['A', 'B'], ['A']]) {
            const w = frames({ SNAPSHOT_EVERY: 2 });
            w.rule = (x) => (x.kind === 'snapshot' ? 'refuse' : 'ok');
            const a = await w.join('A');
            expect(await w.submit(a, 1, 0)).toBe('ack');
            expect(await w.submit(a, 2, 1), 'the periodic snapshot after it is refused').toBe('ack');
            let once = true;
            w.rule = (x) => (x.kind === 'snapshot' ? 'refuse' : x.kind === 'append' && once ? ((once = false), 'refuse') : 'ok');
            expect(await w.submit(a, 3, 2)).toBe('UNAVAILABLE');
            const failed = w.clock.t;
            // every writer comes back every 30 s and sends its changeset again until it is acknowledged
            const seqs: Record<string, number> = { A: 3, B: 1 };
            let base = 2;
            let committed = -1;
            for (let t = 0; t < 2 * 3600 && committed < 0; t += 30) {
                w.clock.t += B;
                for (const key of writers) {
                    const c = await w.join(key);
                    const got = await w.submit(c, seqs[key]!, base, key === 'A' ? 0 : 1);
                    if (got === 'ack') {
                        committed = w.clock.t - failed;
                        base++;
                    }
                }
            }
            expect(committed, `${writers.length} writers`).toBeGreaterThan(0);
            expect(committed, `${writers.length} writers`).toBeLessThanOrEqual((writers.length > 1 ? M : 2 * M) + B);
        }
    });
});

describe('the ledger: REQ-S71, a changeset the storage keeps refusing while it takes other writes', () => {
    it('REQ-S71: refused once MAX_APPEND_FAILURES − 1 of its failures came after a store; a failure with nothing stored since the one before is no strike', () => {
        const { clock, g } = guarded();
        for (let i = 0; i < 5; i++) {
            clock.t = i * 10 * MIN;
            g.failed('X', 1, false); // nothing stored in between (the guard is driven directly here)
        }
        expect(g.verdict('X', 1), 'failures alone are not enough').not.toBe('refuse');
        g.stored('Z', 1);
        clock.t += 10 * MIN;
        g.failed('X', 1, false);
        for (let strikes = 1; strikes < MAX - 1; strikes++) {
            expect(g.verdict('X', 1)).not.toBe('refuse');
            g.stored('Z', 1 + strikes);
            g.failed('X', 1, false);
        }
        expect(g.verdict('X', 1)).toBe('refuse');
    });

    it('REQ-S71: the forced append is not held back by a strike while the document was up: that failure was the changeset\'s, the others are stored at once (a storage that refuses snapshots, LIM-58)', () => {
        const { clock, g } = guarded();
        const submit = room(g, { append: (c) => (c === 'P' ? 'refuse' : 'ok'), snapshot: () => 'refuse' });
        expect(submit('P').stopped).toBe(true); // at 0: P fails (no strike), the document is down
        clock.t = M;
        expect(submit('Y').stored, 'the forced append').toBe(true);
        clock.t = M + 5 * S;
        expect(submit('P')).toEqual({ verdict: 'go', stopped: true, stored: false }); // a strike, while the document was up
        clock.t = M + 6 * S;
        expect(submit('Z').stored, 'not M after that stop: it was the changeset\'s').toBe(true);
        clock.t = M + 10 * S;
        expect(submit('P').stopped).toBe(true);
        clock.t = M + 30 * S;
        expect(submit('P').verdict).toBe('refuse');
    });

    it('REQ-S71: a strike while the document was already down holds the others back as any failure does (the storage may be down)', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = M;
        g.stored('Y', 1); // X: stored since
        clock.t = M + S;
        g.failed('W', 1, false); // down again: the room stopped
        clock.t = M + 2 * S;
        g.failed('X', 1, false); // a strike, but the document was down
        clock.t = M + 5 * S;
        expect(g.verdict('Z', 1)).toBe('probe');
        clock.t = 2 * M + S;
        expect(g.verdict('Z', 1), 'not M after the last stop').toBe('probe');
        clock.t = 2 * M + 2 * S;
        expect(g.verdict('Z', 1)).toBe('go');
    });

    it('REQ-S71: with the others writing, the changeset is refused after MAX_APPEND_FAILURES tries and within (M + B) of its first failure, and every other changeset is stored within M + B of being sent, whether or not snapshots are stored', () => {
        for (const snapshots of ['ok', 'refuse'] as const) {
            const { clock, g } = guarded();
            let tries = 0;
            const submit = room(g, { append: (c) => (c === 'P' ? (tries++, 'refuse') : 'ok'), snapshot: () => snapshots });
            const sent = new Map<string, number>();
            const seqs = new Map<string, number>();
            const waited: number[] = [];
            let refused = -1;
            for (clock.t = 0; clock.t < 2 * MIN + 3 * (M + B); clock.t += S) {
                const t = clock.t;
                if (refused < 0 && turn(0, t) && submit('P').verdict === 'refuse') refused = t;
                for (let i = 1; i <= 3; i++) {
                    const key = `w${i}`;
                    // a new changeset every 40 s once the last one was stored
                    if (!sent.has(key) && t % (40 * S) === i * S) {
                        sent.set(key, t);
                        seqs.set(key, (seqs.get(key) ?? 0) + 1);
                    }
                    if (sent.has(key) && turn(i, t) && submit(key, seqs.get(key)).stored) {
                        waited.push(t - sent.get(key)!);
                        sent.delete(key);
                    }
                }
            }
            // its first failure at 0; then a store (a probe at once, or the forced append M after the stop), and a
            // try of it after each: it comes back every B, and the others send a changeset every 40 s. A strike while
            // the document is up does not hold the forced append back (REQ-S71): otherwise M more for each
            expect(refused, `snapshots ${snapshots}`).toBeGreaterThan(0);
            expect(refused, `snapshots ${snapshots}`).toBeLessThanOrEqual(snapshots === 'ok' ? MAX * B : M + (MAX + 1) * B);
            expect(tries, `snapshots ${snapshots}`).toBe(MAX);
            expect(Math.max(...waited), `snapshots ${snapshots}`).toBeLessThanOrEqual(M + B);
        }
    });

    it('p7 (1) / R9P-A1 / REQ-S57 / REQ-S71: refused twice with the mark and once without it, others storing in between: every failure after a store is a strike, with the mark or without it, and the next try is refused (it was: no strike for the marked ones, and a changeset the storage refuses with the mark every time was tried for ever)', () => {
        const { clock, g } = guarded();
        const answers: string[] = [];
        for (const outcome of ['reload', 'reload', 'refuse', 'ok'] as const) {
            const verdict = g.verdict('X', 1);
            answers.push(verdict);
            if (verdict !== 'go') break;
            if (outcome === 'ok') g.stored('X', 1);
            else g.failed('X', 1, outcome === 'reload');
            g.stored('C', answers.length); // the other writer
            clock.t += MIN;
        }
        expect(answers).toEqual(['go', 'go', 'go', 'refuse']);
    });

    it('R6SA-3 / R9P-A1 / REQ-S71: refused with the mark again and again, nothing stored between its tries (a storage that refuses everything until a load, and after it): no strike, never refused; stored once the storage takes it', () => {
        const { clock, g } = guarded();
        const submit = room(g, { append: () => 'reload', snapshot: () => 'reload' });
        const verdicts: string[] = [];
        for (let i = 0; i < 60; i++) {
            clock.t += 30 * S;
            verdicts.push(submit('X').verdict);
        }
        expect(verdicts).not.toContain('refuse');
        expect(verdicts.filter((x) => x === 'go').length, 'appends refused with the mark').toBeGreaterThan(MAX);
        const healthy = room(g, { append: () => 'ok', snapshot: () => 'ok' });
        let stored = false;
        for (let i = 0; i < 40 && !stored; i++) {
            clock.t += 30 * S;
            stored = healthy('X').stored;
        }
        expect(stored).toBe(true);
    });

    it('R1/R2 / REQ-S57: a refusal whose `reload` is inherited, or only truthy, is no request to load again: a failure of the changeset, which after enough of them is refused for good', async () => {
        for (const mk of [() => Object.assign(new Error('x'), { reload: 1 }), () => Object.assign(Object.create({ reload: true }) as Error, { message: 'x' })]) {
            const w = frames();
            w.error = mk;
            w.rule = (x) => (x.kind === 'append' ? 'refuse' : 'ok');
            let got = '';
            for (let i = 0; i < 8 && got !== 'UNSTORABLE'; i++) {
                w.clock.t += 6 * MIN;
                got = await w.submit(await w.join('A'), 1, 0);
            }
            expect(got).toBe('UNSTORABLE');
        }
    });
});

describe('the ledger: REQ-S72, while the storage refuses everything', () => {
    /** writers that come back every 30 s to a storage that refuses everything for `ms`; the room stops counted */
    function outageOf(writers: number, ms: number, marked = false, before?: (g: AppendGuard, clock: { t: number }) => void) {
        const { clock, g } = guarded();
        before?.(g, clock);
        const start = clock.t;
        const answer: Outcome = marked ? 'reload' : 'refuse';
        const submit = room(g, { append: () => answer, snapshot: () => answer });
        const stops: number[] = [];
        let refused = 0;
        for (clock.t = start; clock.t < start + ms; clock.t += S) {
            for (let i = 0; i < writers; i++) {
                if (!turn(i, clock.t - start)) continue;
                const r = submit(`w${i}`, 1);
                if (r.stopped) stops.push(clock.t - start);
                if (r.verdict === 'refuse') refused++;
            }
        }
        return { stops, refused };
    }

    it('REQ-S72: in an outage of an hour the room stops at most 2 + ⌊D / APPEND_RETRY_MAX_MS⌋ times (the first failure, then a forced append every 5 minutes: 12 with 65 writers; alone, every 10), whatever the number of writers; nothing is refused', () => {
        const counts = [1, 2, 65].map((n) => outageOf(n, 60 * MIN));
        for (const [k, { stops, refused }] of counts.entries()) {
            expect(stops.length, `${[1, 2, 65][k]} writers`).toBeLessThanOrEqual(2 + Math.floor((60 * MIN) / M));
            expect(stops.length, `${[1, 2, 65][k]} writers`).toBeGreaterThan(1);
            expect(stops.slice(1).every((s, i) => s - stops[i]! >= M)).toBe(true);
            expect(refused).toBe(0);
        }
        // alone, the changeset that failed is the forced append only once its record is forgotten (2M)
        expect(counts[0]!.stops.slice(1).every((s, i) => s - counts[0]!.stops[i]! > 2 * M)).toBe(true);
        expect(counts[2]!.stops.length).toBe(Math.floor((60 * MIN) / M));
    });

    it('REQ-S72: the 2 of the bound: an outage that starts with a strike (a changeset that failed before and was not refused) stops the room twice at once, then once per APPEND_RETRY_MAX_MS: one stop more than the same outage without it', () => {
        const plain = outageOf(65, 20 * MIN);
        const { stops } = outageOf(65, 20 * MIN, false, (g, clock) => {
            g.failed('w0', 1, false);
            clock.t = 2 * M;
            g.stored('z', 1); // stored after w0's failure: its next failure is a strike
        });
        expect(stops.length).toBe(plain.stops.length + 1);
        expect(stops.length).toBeLessThanOrEqual(2 + Math.floor((20 * MIN) / M));
        expect(stops[1]! - stops[0]!).toBeLessThan(B);
        expect(stops.slice(2).every((s, i) => s - stops[i + 1]! >= M)).toBe(true);
    });

    it('REQ-S72 / REQ-S57 / LIM-58: a storage that marks every refusal in an outage stops the room at every probe too; the document\'s wait paces them: at most 2 + RAMP + ⌊D / APPEND_RETRY_MAX_MS⌋ (RAMP: the waits shorter than M, 8 by default)', () => {
        const ramp = Math.ceil(Math.log2(M / R)) - 1;
        expect(ramp).toBe(8);
        for (const n of [1, 2, 65]) {
            const { stops, refused } = outageOf(n, 60 * MIN, true);
            expect(stops.length, `${n} writers`).toBeLessThanOrEqual(2 + ramp + Math.floor((60 * MIN) / M));
            expect(refused).toBe(0);
        }
    });

    it('LIM-30 (2): a storage that takes snapshots and refuses every append (only its log is broken) is taken for one that refuses these changesets: each is refused after MAX_APPEND_FAILURES tries, and each try stops the room', () => {
        const { clock, g } = guarded();
        const submit = room(g, { append: () => 'refuse', snapshot: () => 'ok' });
        const tries = [0, 0, 0];
        const refused = [-1, -1, -1];
        let stops = 0;
        for (clock.t = 0; clock.t < 10 * MIN; clock.t += S) {
            for (const i of [0, 1, 2]) {
                if (!turn(i, clock.t) || refused[i]! >= 0) continue;
                const r = submit(`w${i}`, 1);
                if (r.verdict === 'refuse') refused[i] = clock.t;
                if (r.verdict === 'go' || r.verdict === 'probe') tries[i]!++;
                if (r.stopped) stops++;
            }
        }
        expect(tries).toEqual([MAX, MAX, MAX]);
        expect(refused.every((t) => t >= 0 && t < M + MAX * B)).toBe(true);
        expect(stops).toBe(3 * MAX);
    });

    it('REQ-S72 / LIM-30 (3): a changeset that already had MAX_APPEND_FAILURES − 2 strikes before the outage gets its last one from the outage\'s first failure and is refused in the outage', () => {
        const { refused } = outageOf(2, 10 * MIN, false, (g, clock) => {
            g.failed('w0', 1, false);
            for (let i = 1; i < MAX - 1; i++) {
                clock.t += M;
                g.stored('z', i);
                g.failed('w0', 1, false);
            }
            clock.t += M;
            g.stored('z', MAX); // and the storage stored something after it: the outage begins
        });
        expect(refused).toBeGreaterThan(0);
    });

    it('REQ-S72: the limits as a deployment sets them: with MAX_APPEND_FAILURES 1 or 2 a single strike is enough; with 1 it still takes one (a single failure may be the start of an outage)', () => {
        for (const max of [1, 2]) {
            const { clock, g } = guarded({ MAX_APPEND_FAILURES: max });
            g.failed('X', 1, false);
            clock.t = MIN;
            expect(g.verdict('X', 1), `MAX_APPEND_FAILURES ${max}`).not.toBe('refuse');
            g.stored('Z', 1);
            g.failed('X', 1, false);
            expect(g.verdict('X', 1), `MAX_APPEND_FAILURES ${max}`).toBe('refuse');
        }
    });

    it('p7 (2) / REQ-S57 / REQ-S72: a periodic snapshot refused with the mark, then the disk is full: the next submit is appended (after the mark a probe would stop the room as well), the ones after it are probed; then one forced append per APPEND_RETRY_MAX_MS (it was: none in ten minutes; the forced append is REQ-S70\'s price)', async () => {
        const w = frames({ SNAPSHOT_EVERY: 2 });
        const a = await w.join('A');
        expect(await w.submit(a, 1, 0)).toBe('ack');
        w.rule = (x) => (x.kind === 'snapshot' ? 'reload' : 'ok');
        expect(await w.submit(a, 2, 1), 'stored; the snapshot after it is refused with the mark').toBe('ack');
        expect(w.stops.length).toBe(1);
        const mark = w.clock.t;
        w.rule = () => 'refuse';
        const appends = w.storage.counts.appends;
        for (let i = 0; i < 20; i++) {
            w.clock.t += B;
            for (const key of ['A', 'C']) await w.submit(await w.join(key), 3, 2, key === 'A' ? 0 : 1);
        }
        const stops = w.stops.slice(1).map((t) => t - mark);
        expect(stops[0], 'the first submit after the mark').toBe(B);
        expect(stops.slice(1).every((t, i) => t - stops[i]! >= M)).toBe(true);
        expect(stops.length).toBe(1 + Math.floor((20 * B - B) / M));
        expect(w.storage.counts.appends - appends).toBe(stops.length);
    });

    it('L9 / REQ-S57 / REQ-S77: a periodic snapshot refused with the mark stops the room but is no failure of the document (it was one, R7P-A1): the next changeset is appended without a probe, and if that fails it is the first failure, after which the next changeset is probed at once (it was: the second, inside the document\'s wait of 2 s)', async () => {
        const w = frames({ SNAPSHOT_EVERY: 1 });
        w.rule = (x) => (x.kind === 'snapshot' && w.storage.counts.snapshots === 1 ? 'reload' : 'ok');
        const a = await w.join('A');
        expect(await w.submit(a, 1, 0)).toBe('ack');
        expect(w.stops.length).toBe(1);
        expect(ledgersOf(w.hub).size, 'no ledger: it tried nobody\'s changeset').toBe(0);
        const before = w.storage.counts.snapshots;
        w.rule = (x) => (x.kind === 'append' ? 'refuse' : 'ok');
        expect(await w.submit(await w.join('A'), 2, 1)).toBe('UNAVAILABLE');
        expect(w.storage.counts.snapshots - before, 'no probe: the document was up').toBe(0);
        w.rule = () => 'ok';
        w.clock.t += S;
        expect(await w.submit(await w.join('C'), 1, 1, 1), 'one failure: no document wait').toBe('ack');
        expect(w.storage.counts.snapshots - before, 'probed first, then the periodic snapshot after the commit').toBe(2);
    });

    it('Y10 / REQ-S57: after a probe refused with the mark, the next submit is appended, and the document is down: a failure of it starts the document\'s wait (it was any snapshot refused with the mark; one no verdict asked for is no try, REQ-S77)', () => {
        const { clock, g, ledgers } = guarded();
        g.snapshot('reload', false);
        expect(ledgers().size, 'a snapshot no verdict asked for makes no ledger').toBe(0);
        g.snapshot('reload', true);
        expect(g.verdict('X', 1)).toBe('go');
        g.failed('X', 1, true);
        clock.t = S;
        expect(g.verdict('Y', 1)).toBe('wait');
        clock.t = 2 * S;
        expect(g.verdict('Y', 1)).toBe('go');
    });

    it('L14 / REQ-S57: an append refused with the mark is a failure of the document too: the next try of it is probed first', async () => {
        const w = frames();
        w.rule = (x) => (x.kind === 'append' && w.storage.counts.appends === 1 ? 'reload' : 'ok');
        expect(await w.submit(await w.join('A'), 1, 0)).toBe('UNAVAILABLE');
        const before = w.storage.counts.snapshots;
        w.clock.t += 1500;
        expect(await w.submit(await w.join('A'), 1, 0)).toBe('ack');
        expect(w.storage.counts.snapshots - before).toBe(1);
    });
});

describe('the ledger: its waits and its memory (REQ-S44)', () => {
    it('L4 / Y9 / REQ-S57: a refusal with the mark doubles the changeset\'s own wait as a failure does', async () => {
        const w = frames();
        w.rule = (x) => (x.kind === 'append' && w.storage.counts.appends === 1 ? 'reload' : 'ok');
        expect(await w.submit(await w.join('A'), 1, 0)).toBe('UNAVAILABLE');
        w.clock.t += 700;
        expect(await w.submit(await w.join('A'), 1, 0), 'within APPEND_RETRY_MS of the refusal').toBe('UNAVAILABLE');
        const { clock, g } = guarded();
        for (let i = 0; i < 3; i++) {
            clock.t = i * MIN;
            g.failed('X', 1, true);
        }
        g.stored('Z', 1); // the document is up; X's own wait remains: 4 s after three refusals
        clock.t = 2 * MIN + 3999;
        expect(g.verdict('X', 1)).toBe('wait');
        clock.t = 2 * MIN + 4 * S;
        expect(g.verdict('X', 1)).toBe('go');
    });

    it('REQ-S44: the changeset\'s own wait doubles with every failure up to APPEND_RETRY_MAX_MS, whatever the document does', () => {
        const { clock, g } = guarded({ MAX_APPEND_FAILURES: 100 });
        const waits: number[] = [];
        for (let i = 0; i < 11; i++) {
            const at = clock.t;
            g.failed('X', 1, false);
            g.stored('Z', i + 1); // the document is up: only the changeset's own wait holds it
            while (g.verdict('X', 1) === 'wait') clock.t += 500;
            waits.push(clock.t - at);
        }
        expect(waits).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((s) => s * R));
    });

    it('Y1 / L8 / REQ-S44 / REQ-S92: a failure after the ledger went stale continues it (R8P-A2: it started afresh, and the document\'s wait began again at R, every try of which stops the room in an outage with the mark); a ledger forgotten while its document had no room starts afresh: no document wait before the first probe', async () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = 5 * S;
        expect(g.verdict('X', 1)).toBe('probe');
        g.snapshot('refused', true); // a failed probe: the document's wait starts
        clock.t = 6 * S;
        expect(g.verdict('Y', 1), 'the document\'s wait (2 s)').toBe('wait');
        clock.t = 7 * S;
        expect(g.verdict('Y', 1)).toBe('probe');
        clock.t = 300 * S;
        g.snapshot('refused', false); // a periodic snapshot refused: no try, the ledger does not hear of it
        clock.t = 5 * S + 2 * M + 1; // the ledger is stale
        g.failed('Y', 1, false);
        clock.t += 500;
        expect(g.verdict('Z', 1), 'three failures: the document\'s wait (4 s) goes on').toBe('wait');
        clock.t += 4 * S;
        expect(g.verdict('Z', 1)).toBe('probe');
        // forgotten: the document had no room when a sweep came (here a load of another document)
        const w = frames();
        const guard = (unit: string) => byClient((w.hub as unknown as { roomOptions(u: string): { appendGuard: AppendGuard } }).roomOptions(unit).appendGuard);
        guard('doc').failed('X', 1, false);
        guard('doc').snapshot('refused', true);
        w.clock.t = 2 * M + 1;
        await w.join('A', 'other');
        expect(ledgersOf(w.hub).has('doc')).toBe(false);
        guard('doc').failed('Y', 1, false);
        w.clock.t += 500;
        expect(guard('doc').verdict('Z', 1), 'one failure: no document wait').toBe('probe');
    });

    it('Y2 / L10 / REQ-S44: a refused periodic snapshot makes no ledger and an append stored after it changes nothing: the next failure is followed by a probe (no appendsOnly)', async () => {
        const { clock, g, ledgers } = guarded();
        g.snapshot('refused', false);
        expect(ledgers().size, 'a refused periodic snapshot is no try').toBe(0);
        clock.t = 10 * S;
        g.stored('A', 1);
        g.failed('X', 1, false);
        clock.t = 11 * S;
        expect(g.verdict('Y', 1)).toBe('probe');
        const w = frames({ SNAPSHOT_EVERY: 1 });
        w.rule = (x) => (x.kind === 'snapshot' ? 'refuse' : 'ok');
        const a = await w.join('A');
        expect(await w.submit(a, 1, 0)).toBe('ack');
        expect(await w.submit(a, 2, 1)).toBe('ack');
        expect(ledgersOf(w.hub).size).toBe(0);
        w.clock.t += 11 * MIN;
        w.rule = (x) => (x.kind === 'snapshot' || w.storage.counts.appendsRefused === 0 ? 'refuse' : 'ok');
        expect(await w.submit(a, 3, 2)).toBe('UNAVAILABLE');
        w.clock.t += 1500;
        expect(await w.submit(await w.join('A'), 3, 2), 'probed: the probe is refused').toBe('UNAVAILABLE');
    });

    it('Y4 / REQ-S44: a record not tried for twice APPEND_RETRY_MAX_MS is forgotten: a changeset refused for good 10 minutes ago is not refused again', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        for (let i = 1; i < MAX; i++) {
            g.stored('Z', i);
            clock.t += 2 * S;
            g.failed('X', 1, false);
        }
        expect(g.verdict('X', 1)).toBe('refuse');
        clock.t += 2 * M;
        expect(g.verdict('X', 1)).toBe('refuse');
        clock.t += 1;
        expect(g.verdict('X', 1)).toBe('go');
    });

    it('Y5 / REQ-S70: twice APPEND_RETRY_MAX_MS after the last failure, a submit goes without a probe', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = 5 * S;
        g.snapshot('refused', true);
        clock.t = 5 * S + 2 * M + 1;
        expect(g.verdict('Y', 1)).toBe('go');
        expect(g.verdict('X', 1)).toBe('go');
    });

    it('REQ-S44 / R5P-B6 / REQ-S176: a ledger with nothing in it goes at once once no cool-down can be left in it (2M after its last failed append); one whose last failure is twice APPEND_RETRY_MAX_MS old goes at the next load', () => {
        const { clock, g, ledgers, guard } = guarded();
        g.failed('X', 1, false);
        expect(ledgers().size).toBe(1);
        g.stored('X', 1);
        // round 16 (REQ-S176): it went here; it now stays, with no record, for X's cool-down
        expect([ledgers().size, ledgers().get('doc')!.records.size], 'stored: no record left').toEqual([1, 0]);
        g.failed('X', 2, false);
        g.stored('Y', 1);
        expect(ledgers().get('doc')!.records.size, 'X\'s record is left').toBe(1);
        clock.t = 2 * M + 1;
        guard('other').failed('Q', 1, false); // a failure elsewhere sweeps
        expect([...ledgers().keys()]).toEqual(['other']);
        // round 16: a ledger with no record goes at the first store once no cool-down can be on in it
        const third = guard('third');
        third.failed('X', 1, false);
        third.stored('X', 1);
        clock.t = 4 * M + 1;
        third.stored('Y', 1);
        expect(ledgers().has('third'), 'stored at 2M after the failure: the cool-down may still be on').toBe(true);
        clock.t = 4 * M + 2;
        third.stored('Y', 2);
        expect(ledgers().has('third'), 'stored after that: nothing left').toBe(false);
    });

    it('R5P-B6 / REQ-S71: a ledger is kept for twice APPEND_RETRY_MAX_MS after its last failure, and so are its records: a changeset tried every 1.5 APPEND_RETRY_MAX_MS is refused all the same', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        for (let i = 1; i < MAX; i++) {
            clock.t += S;
            g.stored('Z', i);
            clock.t = i * 1.5 * M;
            g.failed('X', 1, false);
        }
        clock.t += 5 * S;
        expect(g.verdict('X', 1)).toBe('refuse');
    });

    it('R5P-B6 / REQ-S44: a store forgets the records that expired: a ledger left with nothing else goes', () => {
        const { clock, g, ledgers } = guarded();
        g.failed('X', 1, false);
        clock.t = M;
        g.failed('Y', 1, false);
        clock.t = 2 * M + 1;
        g.stored('Y', 1);
        // round 16 (REQ-S176): Y's cool-down (its failure at M) may last until 3M; the ledger goes at the first store after
        expect([ledgers().size, ledgers().get('doc')!.records.size]).toEqual([1, 0]);
        clock.t = 3 * M + 1;
        g.stored('Z', 1);
        expect(ledgers().size).toBe(0);
    });

    it('Y3 / L11 / R5P-B6: beyond MAX_LEDGERS only the ledgers of documents that have no room go', async () => {
        const w = frames();
        const a = await w.join('A');
        expect(await w.submit(a, 1, 0)).toBe('ack');
        const guard = (unit: string) => (w.hub as unknown as { roomOptions(u: string): { appendGuard: AppendGuard } }).roomOptions(unit).appendGuard;
        guard('doc').failed('X', 1, false); // the loaded document's ledger is the oldest
        for (let i = 0; i < 1100; i++) {
            w.clock.t += 1;
            guard(`u${i}`).failed('c', 1, false);
        }
        // round 19 (R19P-A1, REQ-S129): the cap forgets no ledger whose document had a failed append within 2M (at most 1 025
        // were kept): each of these did (`hub.r11.test.ts`'s H58 has the cap forget those whose failed appends are older)
        expect(ledgersOf(w.hub).size).toBe(1101);
        expect(ledgersOf(w.hub).has('doc')).toBe(true);
        expect(guard('doc').verdict('X', 1), 'the loaded document still remembers its failed changeset').not.toBe('go');
    });

    it('p8 / R5P-B6 / REQ-S70: 1 100 documents fail once each and their writers leave: the ledgers of writers gone within M are all kept, beyond MAX_LEDGERS (round 11, REQ-S129), the one with a room is kept, and every changeset is committed once when its writer comes back', async () => {
        const N = 1100;
        const w = frames();
        const keeper = await w.join('r', 'd0');
        const failing = new Set<string>();
        w.rule = (x) => (x.kind === 'append' && failing.delete(x.unit) ? 'refuse' : 'ok');
        let most = 0;
        for (let i = 0; i < N; i++) {
            const unit = `d${i}`;
            failing.add(unit);
            const c = await w.join(`w${i}`, unit);
            expect(await w.submit(c, 1, 0)).toBe('UNAVAILABLE');
            await c.p.closed();
            most = Math.max(most, ledgersOf(w.hub).size);
            w.clock.t += 100;
        }
        // round 11 (R11P-A1, REQ-S129): each writer left within M (110 s in all), so REQ-S126 keeps every ledger beyond
        // MAX_LEDGERS (10 LIM-110; it was at most 1 025, the one with a room included). M later the cap applies again
        // (hub.r11.test.ts, "R11P-A1")
        expect(most).toBe(N);
        expect(ledgersOf(w.hub).has('d0')).toBe(true);
        w.clock.t += MIN;
        let acked = 0;
        for (let i = 0; i < N; i++) {
            const c = await w.join(`w${i}`, `d${i}`);
            if ((await w.submit(c, 1, 0)) === 'ack') acked++;
            await c.p.closed();
        }
        expect(acked).toBe(N);
        expect(keeper.closed).toBe(true); // its room stopped at the failed append
    });
});

describe('the ledger with sessions: the findings of rounds 6 and 7', () => {
    it('R6P-A2 / R7SA-3 / REQ-S70 / REQ-S102: a storage that takes appends and refuses snapshots, one append failing by chance: the writers are committed within APPEND_RETRY_MAX_MS and a back-off, whether or not everybody leaves meanwhile (the room of the document, which is down, is kept APPEND_RETRY_MAX_MS: R9P-A3), and whether or not they stay away longer (the room is unloaded, without a snapshot, and loaded again) (it was: sent away for an hour, unload or not)', async () => {
        for (const unload of [false, 'kept', 'longer'] as const) {
            let once = true;
            const model: StorageModel = { name: 'one-failure', write: (x) => (x.kind === 'snapshot' ? 'refuse' : x.kind === 'append' && x.entry.rev === 2 && once ? ((once = false), 'refuse') : 'ok') };
            const w = sessions(model, { initial: book(1, 40, 4) });
            const a = w.join('A');
            const b = w.join('B');
            await w.net.settle();
            a.edit(setCell(0, 0, { c: v('a0') }));
            await w.run(2);
            a.edit(setCell(1, 0, { c: v('a1') }));
            b.edit(setCell(2, 0, { c: v('b1') }));
            await w.run(1);
            let failed = w.clock.t;
            let a2 = a;
            let b2 = b;
            if (unload) {
                await w.run(30);
                a.session.close();
                b.session.close();
                await w.net.settle();
                // REQ-S102: the document is down; its room is kept, and unloaded APPEND_RETRY_MAX_MS later (without a
                // snapshot, REQ-S101) at the next hello or release
                expect(await w.net.hub.peek('doc'), 'kept').not.toBe(null);
                const loads = w.storage.counts.loads;
                await w.run(unload === 'kept' ? 60 : M / S + 60);
                a2 = w.join('A2');
                await w.net.settle();
                expect(w.storage.counts.loads - loads, unload === 'kept' ? 'the kept room' : 'loaded again after M away').toBe(unload === 'kept' ? 0 : 1);
                // away longer than M: measured from the return
                if (unload === 'longer') failed = w.clock.t;
                b2 = w.join('B2');
                await w.run(5);
                a2.edit(setCell(3, 0, { c: v('a2') }));
                b2.edit(setCell(4, 0, { c: v('b2') }));
            }
            let done = -1;
            await w.run((M + B) / S + 10, () => {
                if (done < 0 && a2.session.settled && b2.session.settled) done = w.clock.t;
            });
            expect(done, unload ? `away (${unload})` : 'loaded').toBeGreaterThan(0);
            expect(done - failed).toBeLessThanOrEqual(M + B + 10 * S);
            expect(w.stops.length, 'the room stopped at the failed append only').toBe(1);
            // sent away and back every B at most, after a back-off doubling from 1 s (it was 141 times in an hour)
            const sentAway = a2.session.stats.connects + b2.session.stats.connects;
            expect(sentAway).toBeLessThanOrEqual(2 * ((M + B) / B + 12));
            await w.converged(a2, b2);
        }
    }, 60_000);

    it('R6P-A3 / R7SA-2 / REQ-S72: a disk that fills up (the large snapshots refused first, appends a little later) stops the room as often in the hour of outage as an outage without the refused snapshots, at most 2 + ⌊60 / 5⌋, with 2 writers or 10 (it was 9 to 15: appendsOnly let every append through)', async () => {
        const count = async (snapshotFirst: boolean, writers: number) => {
            const from = 2 * MIN;
            const end = from + 60 * MIN;
            const model = snapshotFirst ? both('nearly-full', snapshotsRefused(MIN), outage(from, end)) : outage(from, end);
            const w = sessions(model, { initial: book(1, 40, 4), limits: { SNAPSHOT_EVERY: 3 } });
            const cs = Array.from({ length: writers }, (_, i) => w.join(`w${i}`));
            const r = w.join('r');
            await w.net.settle();
            let n = 0;
            await w.run(end / S + 10 * MIN / S, (s) => {
                // before the outage, after the snapshots stopped fitting: a few commits (a periodic snapshot refused, an
                // append stored after it: what made the document appendsOnly)
                if (s >= 70 && s <= 110 && s % 10 === 0) cs[0]!.edit(setCell(0, n++ % 4, { c: v(`early-${s}`) }));
                if (s % 60 === 7 && s * S < end) for (const [i, c] of cs.entries()) if (s % (60 * (i + 2)) === 7) c.edit(setCell(i, n++ % 4, { c: v(`${c.name}-${s}`) }));
            });
            const inside = w.stops.filter((t) => t >= from && t < end).length;
            const settled = [...cs, r].every((c) => c.session.settled);
            return { inside, settled, resyncs: cs.flatMap((c) => c.resyncs), converged: () => w.converged(...cs, r) };
        };
        const results: Record<string, unknown> = {};
        for (const writers of [2, 10]) {
            const control = await count(false, writers);
            const filling = await count(true, writers);
            results[writers] = { control: control.inside, filling: filling.inside };
            expect(filling.inside, `${writers} writers`).toBe(control.inside);
            for (const x of [control, filling]) {
                expect(x.inside).toBeLessThanOrEqual(2 + Math.floor(60 / 5));
                expect(x.settled).toBe(true);
                expect(x.resyncs).toEqual([]);
                await x.converged();
            }
        }
        console.log(`R6P-A3 / R7SA-2: stops in an hour of outage ${JSON.stringify(results)}`);
    }, 120_000);

    it('LIM-30 (6) / REQ-S10 / REQ-S57: a storage that refuses every snapshot with the mark and takes appends, once SNAPSHOT_EVERY commits are not in a snapshot: each commit is followed by a snapshot that stops the room, so each load commits one changeset; the ledger lets each through at once, but with 65 writers that each have one to send, the last waits longer than REQ-S70\'s 2M + B (the room\'s snapshot, not the ledger)', async () => {
        const w = sessions(snapshotsRefused(0, 0, true), { limits: { SNAPSHOT_EVERY: 1 } });
        const cs = Array.from({ length: 65 }, (_, i) => w.join(`w${i}`));
        await w.net.settle();
        const t0 = w.clock.t;
        for (const [i, c] of cs.entries()) c.edit(setCell(i % 8, 0, { c: v(`w${i}`) }));
        let last = -1;
        await w.run(60 * MIN / S, () => {
            if (last < 0 && cs.every((c) => c.session.settled)) last = w.clock.t - t0;
        });
        const committed = (await w.net.hub.peek('doc'))?.head ?? w.storage.counts.appends;
        console.log(`LIM-30 (6): 65 writers committed in ${last / S} s, ${w.stops.length} stops, ${w.storage.counts.appends} appends`);
        expect(last, 'all committed').toBeGreaterThan(0);
        expect(w.storage.counts.appendsRefused).toBe(0);
        expect(w.storage.counts.appends).toBe(65);
        expect(committed).toBe(65);
        expect(w.stops.length).toBeGreaterThanOrEqual(65);
        expect(last).toBeGreaterThan(2 * M + B);
    }, 120_000);
});

// ---- helpers ---------------------------------------------------------------------------------------------------

/** Frames to a hub over a storage whose rule the test sets as it goes (a ModelStorage, `testkit/src/storages.ts`). */
/**
 * Round 21 (B's H04 of round 20, mutant H277): a sweep of the ledgers that looks at one again for ever is stopped with
 * an error. A mutant of `sweepLedgers` that never ends the sweep (`continue` for `break`) ran this file's worker in an
 * endless loop, and the vitest process ran until the mutant runner's timeout (120 s), after hub.r20's killer had failed
 * in 9 ms. A sweep looks at a ledger at most twice, and at SWEEP_STEPS more: far below the bound here.
 */
function sweepsEnd(hub: Hub): void {
    const h = hub as unknown as { sweepLedgers(): void; ledgers: Map<string, unknown> };
    const ledgers = h.ledgers;
    const sweep = h.sweepLedgers.bind(hub);
    const get = ledgers.get.bind(ledgers);
    let reads = -1;
    ledgers.get = (k: string) => {
        if (reads >= 0 && ++reads > 4 * ledgers.size + 10_000) throw new Error('the sweep did not end');
        return get(k);
    };
    h.sweepLedgers = () => {
        reads = 0;
        try {
            sweep();
        } finally {
            reads = -1;
        }
    };
}

function frames(limits?: Partial<Limits>) {
    const clock = { t: 0 };
    const stops: number[] = [];
    const w = {
        clock,
        stops,
        rule: ((_x: Write): Outcome => 'ok') as (x: Write) => Outcome,
        /** what a refusal without the mark is (R1/R2: errors whose `reload` is not the mark) */
        error: null as (() => Error) | null,
    };
    const model: StorageModel = { name: 'scripted', write: (x) => w.rule(x) };
    const storage = new ModelStorage(model, () => clock.t);
    const append = storage.append.bind(storage);
    storage.append = async (unit: string, entry: Entry) => {
        if (w.error && w.rule({ kind: 'append', unit, entry, size: 0 }) === 'refuse') {
            storage.counts.appends++;
            storage.counts.appendsRefused++;
            throw w.error();
        }
        return append(unit, entry);
    };
    const hub = new Hub({ anonymousWriters: true,
        storage,
        create: () => book(1, 8, 4),
        room: { clientId: (k) => k, limits, onEvent: (e: RoomEvent) => void (e.type === 'failed' && stops.push(clock.t)) },
        now: () => clock.t,
    });
    sweepsEnd(hub);
    let conn = 0;
    const join = async (key: string, unit = 'doc') => {
        const out: { type: string; code?: string }[] = [];
        const state = { closed: false };
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw)), close: () => void (state.closed = true) });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn: ++conn }));
        return {
            p,
            out,
            get closed() {
                return state.closed;
            },
        };
    };
    /** send a changeset; what the connection was told about it: 'ack', or the code of the error or reject */
    const submit = async (c: Awaited<ReturnType<typeof join>>, seq: number, base: number, row = 0) => {
        const n = c.out.length;
        await c.p.message(JSON.stringify({ type: 'submit', seq, base, ops: [setCell(row, 0, { c: v(`${seq}`) })] }));
        await hub.idle();
        const m = c.out.slice(n).find((x) => ['ack', 'error', 'reject'].includes(x.type));
        return m?.type === 'ack' ? 'ack' : (m?.code ?? 'nothing');
    };
    return Object.assign(w, { storage, hub, join, submit });
}

/** Sessions on the in-memory network to a hub over a model storage, on a fake clock (as in hub.test.ts). */
function sessions(model: StorageModel, opts: { initial?: Book; limits?: Partial<Limits> } = {}) {
    const clock = new FakeClock();
    const storage = new ModelStorage(model, () => clock.t);
    const stops: number[] = [];
    const initial = opts.initial ?? book(1, 8, 4);
    const net = new Net(new Hub({ anonymousWriters: true, storage, create: () => initial, room: { clientId: (k) => k, limits: opts.limits, onEvent: (e) => void (e.type === 'failed' && stops.push(clock.t)) }, now: () => clock.t }));
    const join = (name: string) => {
        let n = 0;
        const editor = new ModelEditor(emptyBook());
        const session = new Session({
            unit: 'doc',
            editor,
            connect: net.connector(name),
            clock,
            schedule: (fn) => fn(),
            random: () => 0.5,
            newKey: () => (n++ === 0 ? name : `${name}#${n}`),
            firstSeq: () => 0,
        });
        const c = { name, editor, session, resyncs: [] as unknown[], edit: (op: Op) => expect(editor.local(op), name).toBe(null) };
        session.on('resync', (i) => c.resyncs.push(i));
        session.start();
        return c;
    };
    return {
        clock,
        storage,
        net,
        stops,
        join,
        /** let `seconds` pass, a second at a time, delivering everything in between */
        run: async (seconds: number, each?: (s: number) => void) => {
            for (let s = 1; s <= seconds; s++) {
                clock.advance(S);
                for (let i = net.links.length - 1; i >= 0; i--) {
                    const l = net.links[i]!;
                    if (!l.alive && !l.closing && l.up.length === 0 && l.down.length === 0) net.links.splice(i, 1);
                }
                await net.settle();
                each?.(s);
            }
            await net.settle();
        },
        converged: async (...cs: { editor: ModelEditor }[]) => {
            const room = await net.hub.peek('doc');
            if (!room) return;
            for (const c of cs) expect(c.editor.digest()).toBe(room.digest());
        },
    };
}
