/**
 * The ledger of failed appends (06 REQ-S44) after round 8 of the protocol review: the bounds it states, against a
 * storage that marks only some of its refusals of snapshots (R8P-A1, 06 REQ-S70, REQ-S78, REQ-S91), and against
 * writers who come and go during an outage while a reader stays (R8P-A2, REQ-S72 (1), REQ-S92). Reviewer A's
 * deterministic probe (`r8a-guard.test.ts`) is here grown to every pattern of marks, with a second changeset that
 * never failed (REQ-S70's T + M + B); the worlds with sessions are smaller versions of A's `r8a-alt-mark` and
 * `r8a-visits`. The random search over storage models, with the mixed marks of this round, is `hub.ledger.prop.test.ts`.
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
const { APPEND_RETRY_MS: R, APPEND_RETRY_MAX_MS: M } = LIMITS;
/** the sessions' longest back-off between two connections (07) */
const B = 30 * S;
/** J of REQ-S72 (1): the document's waits shorter than M */
const J = Math.ceil(Math.log2(M / R)) - 1;
/** what the bounds leave for steps of one second, a hello, a probe and an answer (the property test's SLACK) */
const SLACK = 5 * S;

type Ledgers = Map<string, unknown>;
const ledgersOf = (hub: Hub) => (hub as unknown as { ledgers: Ledgers }).ledgers;
const guardOf = (hub: Hub, unit = 'doc') => (hub as unknown as { roomOptions(u: string): { appendGuard: AppendGuard } }).roomOptions(unit).appendGuard;

/** the guard a hub hands to the rooms of a document, on a clock of the test */
function guarded() {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t });
    return { clock, hub, g: guardOf(hub) };
}

/**
 * R8P-A1: `c` fails by chance at 0 (plainly); from then on the storage takes every append and refuses every snapshot,
 * the i-th refused probe with the mark when bit (i mod 10) of `marks` is set. `d`, a changeset that never failed, asks
 * from `dFrom` on (undefined: there is none). Each asks every second (B = 0), in the order given; a 'go' is stored,
 * and the document is up again. Returns when each was first told 'go', and the probes made.
 */
function afterChance(marks: number, dFrom?: number, dFirst = false) {
    const { clock, g } = guarded();
    g.failed('c', 1, false);
    let probes = 0;
    const got: Record<string, number> = {};
    const ask = (who: string) => {
        const verdict = g.verdict(who, 1);
        if (verdict === 'refuse') throw new Error(`${who} refused`);
        if (verdict === 'probe') g.snapshot(((marks >> (probes++ % 10)) & 1) === 1 ? 'reload' : 'refused', true);
        if (verdict !== 'go') return;
        got[who] = clock.t;
        g.stored(who, 1);
    };
    const order = dFirst ? ['d', 'c'] : ['c', 'd'];
    for (clock.t = S; clock.t <= 4 * M; clock.t += S) {
        for (const who of order) {
            if (got[who] !== undefined) continue;
            if (who === 'd' && (dFrom === undefined || clock.t < dFrom)) continue;
            ask(who);
        }
        if (got.c !== undefined && (dFrom === undefined || got.d !== undefined)) break;
    }
    return { c: got.c ?? Infinity, d: got.d ?? Infinity, probes };
}

describe('REQ-S70 whatever the storage does with snapshots: some refusals marked, some not (R8P-A1)', () => {
    it('REQ-S91: the window ends M after the document went down (its first failure since the last store), not M after its last failure', () => {
        const { clock, g } = guarded();
        g.failed('w', 1, true); // down at 0, with the mark
        clock.t = 290 * S;
        expect(g.verdict('w', 1), 'a refusal now ends the wait at 292 s, within M of 0').toBe('probe');
        g.snapshot('reload', true);
        clock.t = 292 * S;
        expect(g.verdict('w', 1), 'at 296 s').toBe('probe');
        g.snapshot('reload', true);
        clock.t = 296 * S;
        expect(g.verdict('w', 1), 'two probes refused with the mark (REQ-S78)').toBe('go');
        g.failed('w', 1, true);
        clock.t = 304 * S;
        expect(g.verdict('w', 1), 'a refusal now would end the wait at 320 s, past 0 + M: the changeset waits for its record').toBe('wait');
        clock.t = 296 * S + 2 * M + S;
        expect(g.verdict('w', 1), 'its record expired: the forced append').toBe('go');
    });

    it('REQ-S70 / REQ-S78 / REQ-S91: alone, the changeset that failed by chance is appended by T + 2M for every pattern of marks on its probes (it was 811 s when the mark alternated, marked first: reviewer A\'s probe)', () => {
        const late: string[] = [];
        let worst = 0;
        for (let marks = 0; marks < 1024; marks++) {
            const r = afterChance(marks);
            worst = Math.max(worst, r.c);
            if (r.c > 2 * M + SLACK) late.push(`${marks.toString(2).padStart(10, '0')}: ${r.c / S} s`);
        }
        console.log(`R8P-A1 alone: worst ${worst / S} s over 1024 patterns; late: ${late.length}`);
        expect(late.slice(0, 8)).toEqual([]);
    });

    it('REQ-S70 / REQ-S91: with another writer whose changeset never failed, that one is appended within M of the later of T and its first ask, and the one that failed with it, for every pattern of marks (it was up to T + 511 s)', () => {
        const late: string[] = [];
        let worst = 0;
        for (const dFrom of [S, 130 * S, 250 * S]) {
            for (const dFirst of [false, true]) {
                for (let marks = 0; marks < 1024; marks++) {
                    const r = afterChance(marks, dFrom, dFirst);
                    worst = Math.max(worst, r.d - dFrom);
                    if (r.d > dFrom + M + SLACK || r.c > 2 * M + SLACK) late.push(`${marks.toString(2).padStart(10, '0')} from ${dFrom / S} s${dFirst ? ', d first' : ''}: d ${r.d / S} s, c ${r.c / S} s`);
                }
            }
        }
        console.log(`R8P-A1 with a second writer: worst ${worst / S} s after its first ask; late: ${late.length}`);
        expect(late.slice(0, 8)).toEqual([]);
    });

    it('REQ-S78: probes refused with the mark are counted since the last failed append or store, an unmarked refusal in between counts nothing (it reset the count: R8P-A1); two of them let the changeset that failed be appended', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = S;
        expect(g.verdict('X', 1)).toBe('probe');
        g.snapshot('reload', true);
        clock.t = 3 * S;
        expect(g.verdict('X', 1)).toBe('probe');
        g.snapshot('refused', true);
        clock.t = 7 * S;
        expect(g.verdict('X', 1), 'one refused with the mark so far').toBe('probe');
        g.snapshot('reload', true);
        clock.t = 15 * S;
        expect(g.verdict('X', 1), 'two refused with the mark since the failure, one without in between').toBe('go');
    });

    it('REQ-S44 point 1 / REQ-S57 (H65): a probe refused with the mark is a timed failure even after a strike while the document was up (which is not): a changeset that never failed waits out the document\'s wait, then goes, rather than stopping the room again at once', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = S;
        g.stored('Y', 1); // up again; X's record has storedSince
        clock.t = 400 * S; // X's record has not expired (2M); the forced append's clock (stoppedAt, 0) is more than M old
        expect(g.verdict('X', 1)).toBe('go');
        g.failed('X', 1, false); // a strike while up: not timed, stoppedAt stays at 0
        clock.t = 402 * S;
        expect(g.verdict('X', 1)).toBe('probe');
        g.snapshot('reload', true); // the room stops; the forced append counts from now
        clock.t = 403 * S;
        expect(g.verdict('Z', 1), 'within the document\'s wait (2 s) after the stop').toBe('wait');
        clock.t = 404 * S;
        expect(g.verdict('Z', 1), 'after it: refused with the mark since the last store').toBe('go');
    });
});

/**
 * The guard alone in random worlds: an outage of D0 (everything refused, each refusal with the mark at random, the
 * share of marks drawn per world), then from T = D0 the storage takes every append and still refuses every snapshot,
 * marks at random. 1 to 4 writers, each asking every `period` seconds (its back-off, at most B) at its own phase, each
 * making a new changeset some time after its last was stored. Checked: REQ-S70 (a changeset pending at T that failed
 * before is appended by T + 2M + its period; one that never failed by the later of T and its making + M + its period),
 * REQ-S72 (1) for the outage (stops: a failed append, or a refusal with the mark), REQ-S72 (2) (nothing refused).
 */
function randomWorld(seed: number) {
    const rng = seeded(seed);
    const { clock, g } = guarded();
    const T = rng.int(0, 3 * (M / S)) * S;
    const share = [0, 1, 2, 3, 4][rng.int(0, 4)]! / 4;
    const mark = () => rng.int(0, 999) < share * 1000;
    const n = rng.int(1, 4);
    const writers = Array.from({ length: n }, (_, i) => ({ key: `w${i}`, seq: 1, period: rng.int(1, B / S) * S, phase: rng.int(0, 29) * S, made: rng.int(0, T / S + 30) * S, failed: false, done: -1 }));
    const bad: string[] = [];
    const stops: number[] = [];
    let marked = 0;
    for (clock.t = 0; clock.t <= T + 3 * M; clock.t += S) {
        for (const w of writers) {
            if (clock.t < w.made || (clock.t - w.phase) % w.period !== 0) continue;
            const verdict = g.verdict(w.key, w.seq);
            if (verdict === 'refuse') bad.push(`${w.key}#${w.seq} refused at ${clock.t / S} s`);
            if (verdict === 'probe') {
                const m = mark();
                if (m) (marked++, clock.t < T && stops.push(clock.t));
                g.snapshot(m ? 'reload' : 'refused', true);
            } else if (verdict === 'go') {
                if (clock.t < T) {
                    const m = mark();
                    if (m) marked++;
                    stops.push(clock.t);
                    g.failed(w.key, w.seq, m);
                    w.failed = true;
                    continue;
                }
                const limit = w.failed ? T + 2 * M : Math.max(T, w.made) + M;
                if (clock.t > limit + w.period + SLACK) bad.push(`${w.key}#${w.seq} (made at ${w.made / S} s, ${w.failed ? 'failed before T' : 'never failed'}, every ${w.period / S} s) appended at ${clock.t / S} s, T = ${T / S} s`);
                g.stored(w.key, w.seq);
                w.seq++;
                w.failed = false;
                w.made = clock.t + rng.int(1, 200) * S;
            }
        }
    }
    // a changeset never appended: was it due?
    for (const w of writers) {
        const limit = w.failed ? T + 2 * M : Math.max(T, w.made) + M;
        if (w.made <= T + 2 * M && limit + w.period + SLACK < clock.t) bad.push(`${w.key}#${w.seq} (made at ${w.made / S} s) never appended`);
    }
    const allowed = 2 + (marked ? J : 0) + Math.floor(T / M);
    if (stops.length > allowed) bad.push(`${stops.length} stops in an outage of ${T / S} s (bound ${allowed})`);
    return bad;
}

/** LEDGER_R8_WORLDS: how many (default 3 000, about a second) */
const WORLDS = Number(process.env.LEDGER_R8_WORLDS ?? 3000);

describe('the guard in random worlds (REQ-S70, REQ-S72)', () => {
    it('REQ-S70 / REQ-S72 / REQ-S91: 3 000 worlds: an outage with marks at random, then appends taken and snapshots refused, marks at random; 1 to 4 writers at their own pace: every changeset within its bound, the outage\'s stops within theirs', () => {
        const bad: string[] = [];
        let worlds = 0;
        for (let seed = 1; seed <= WORLDS; seed++) {
            const found = randomWorld(seed);
            if (found.length) worlds++;
            for (const b of found) bad.push(`#${seed}: ${b}`);
        }
        console.log(`random worlds: ${worlds} of ${WORLDS} broke a bound`);
        expect(bad.slice(0, 10)).toEqual([]);
    });
});

/**
 * R8P-A2: an outage from 0 for `hours` (each refusal with the mark when `mark(i)` says so, for the i-th try); writers
 * (a new client each visit) are there `stay` minutes every `every` minutes and ask every second. Each try the guard
 * allows fails: an append always stops the room, a probe only with the mark. Returns the stops.
 */
function visits(stay: number, every: number, hours = 1, mark: (i: number) => boolean = () => true) {
    const { clock, g } = guarded();
    const at: number[] = [];
    let tries = 0;
    for (clock.t = 0; clock.t < hours * 60 * MIN; clock.t += S) {
        const n = Math.floor(clock.t / (every * MIN));
        if (clock.t - n * every * MIN >= stay * MIN) continue;
        const client = `w${n}`;
        const verdict = g.verdict(client, 1);
        expect(verdict).not.toBe('refuse');
        const marked = mark(tries);
        if (verdict === 'go') {
            tries++;
            g.failed(client, 1, marked);
            at.push(clock.t);
        } else if (verdict === 'probe') {
            tries++;
            g.snapshot(marked ? 'reload' : 'refused', true);
            if (marked) at.push(clock.t);
        }
    }
    return at;
}

describe('REQ-S72 (1) while writers come and go and a reader stays (R8P-A2)', () => {
    const bound = (minutes: number, marked = true) => 2 + (marked ? J : 0) + Math.floor((minutes * MIN) / M);

    it('REQ-S72 / REQ-S92: a marked outage, writers there 9 minutes every 20: at most 2 + J + ⌊D / M⌋ stops in one hour and in four (it was 30 and 120: a ledger whose last failure was 2M old was replaced, and the document\'s wait began again at R)', () => {
        const one = visits(9, 20);
        const four = visits(9, 20, 4);
        console.log(`R8P-A2: visits 9/20: ${one.length} stops in 1 h (bound ${bound(60)}), ${four.length} in 4 h (bound ${bound(240)})`);
        expect(one.length).toBeLessThanOrEqual(bound(60));
        expect(four.length).toBeLessThanOrEqual(bound(240));
        // controls: a writer there all along, and visits less than 2M apart
        expect(visits(60, 60).length).toBeLessThanOrEqual(bound(60));
        expect(visits(15, 20).length).toBeLessThanOrEqual(bound(60));
    });

    it('REQ-S72 / REQ-S91: an outage whose refusals are marked by turns, or at random, stays within the bound with the mark; one without any mark within 2 + ⌊D / M⌋, visits or not', () => {
        let seed = 7;
        const coin = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 1) === 1;
        for (const [stay, every] of [[60, 60], [9, 20], [3, 20]] as const) {
            for (const [name, mark] of [['alternate', (i: number) => i % 2 === 0], ['coin', () => coin()], ['plain first', (i: number) => i % 2 === 1]] as const) {
                const n = visits(stay, every, 2, mark).length;
                expect(n, `${name}, visits ${stay}/${every}`).toBeLessThanOrEqual(bound(120));
            }
            expect(visits(stay, every, 2, () => false).length, `no mark, visits ${stay}/${every}`).toBeLessThanOrEqual(bound(120, false));
        }
    });
});

describe('REQ-S92: the ledger of a document that has a room is not forgotten', () => {
    /** a hub over a storage that takes everything; a reader holds the document's room */
    async function withRoom() {
        const clock = { t: 0 };
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), room: { clientId: (k) => k }, now: () => clock.t, authenticate: () => ({ user: 'r', role: 'reader' }) });
        const state = { closed: false };
        const peer = hub.accept({ send: () => {}, close: () => void (state.closed = true) });
        await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'reader', conn: 1 }));
        await hub.idle();
        expect(await hub.peek('doc')).not.toBe(null);
        return { clock, hub, peer };
    }
    /** ten failures of the document, a second apart: its wait is M from the last */
    const ramp = (clock: { t: number }, g: AppendGuard) => {
        for (let i = 0; i < 10; i++, clock.t += S) g.failed(`w${i}`, 1, true);
    };

    it('REQ-S92 / REQ-S44: 2M after the last failure, a document with a room keeps its ledger through a sweep, and its next failure continues the document\'s wait (it was replaced: a new ledger, no wait, R8P-A2)', async () => {
        const { clock, hub } = await withRoom();
        const g = guardOf(hub);
        ramp(clock, g);
        clock.t += 2 * M + S;
        guardOf(hub, 'other').failed('q', 1, false); // a failure elsewhere sweeps
        expect(ledgersOf(hub).has('doc'), 'kept: the document has a room').toBe(true);
        expect(g.verdict('x', 1), 'the forced append: M since the last stop').toBe('go');
        g.failed('x', 1, true);
        clock.t += 3 * S;
        expect(g.verdict('y', 1), 'the document\'s wait goes on from where it was (M), not from R').toBe('wait');
        clock.t += M;
        expect(g.verdict('y', 1)).toBe('go');
    });

    it('REQ-S92 / REQ-S44 / R5P-B6 / LIM-86: once the document has no room, a ledger whose last failure is 2M old is forgotten at the next sweep (a failure, a load or an unload anywhere in the hub)', async () => {
        const { clock, hub, peer } = await withRoom();
        ramp(clock, guardOf(hub));
        await peer.closed(); // the reader leaves: the document is down, its room is kept M (REQ-S102, R9P-A2)
        expect(await hub.peek('doc')).not.toBe(null);
        clock.t += 2 * M + S;
        // the sweep of a failure elsewhere unloads the kept room (M is over), then forgets the ledger
        guardOf(hub, 'other').failed('q', 1, false);
        expect(await hub.peek('doc')).toBe(null);
        expect([...ledgersOf(hub).keys()]).toEqual(['other']);
    });
});

// ---- with sessions ------------------------------------------------------------------------------------------------

/** Sessions on the in-memory network to a hub over a model storage, on a fake clock; `stops` while somebody is there */
function sessions(model: StorageModel, limits?: Partial<Limits>) {
    const clock = new FakeClock();
    const storage = new ModelStorage(model, () => clock.t);
    const stops: number[] = [];
    let hub: Hub;
    const refs = () => (hub as unknown as { refs: Map<string, number> }).refs.get('doc') ?? 0;
    const onEvent = (e: RoomEvent) => void (e.type === 'failed' && refs() > 0 && stops.push(clock.t));
    hub = new Hub({ storage, create: () => book(1, 8, 4), room: { clientId: (k) => k, limits, onEvent }, now: () => clock.t, authenticate: (token) => ({ user: token ?? 'w', role: token === 'reader' ? 'reader' : 'writer' }) });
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

describe('with sessions: the worlds of the review, made small', () => {
    it('REQ-S70 / REQ-S91 (R8P-A1, reviewer A\'s alt-mark world): snapshots refused, the mark by turns (marked first) or by coin, one append failing by chance; a lone writer with a reader is committed within 2M + B of the failure (it was 861 to 908 s)', async () => {
        const worst: number[] = [];
        for (const kind of ['alt', 'coin1', 'coin2', 'coin3'] as const) {
            let n = 0;
            let seed = kind.length * 7919;
            const coin = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 7) % 2 === 1;
            let failedAt = -1;
            const model: StorageModel = {
                name: `snapshots-${kind}`,
                write: (x, now) => {
                    if (x.kind === 'snapshot') return (kind === 'alt' ? n++ % 2 === 0 : coin()) ? 'reload' : 'refuse';
                    if (failedAt < 0 && x.entry.rev === 2) return (failedAt = now), 'refuse';
                    return 'ok';
                },
            };
            const w = sessions(model, { SNAPSHOT_EVERY: 200 });
            const a = w.join('A');
            w.join('r', true);
            await w.net.settle();
            a.edit(setCell(0, 0, { c: v('a0') }));
            await w.run(2);
            a.edit(setCell(1, 0, { c: v('fails by chance') }));
            let done = -1;
            await w.run((3 * M + B) / S + 120, (s) => {
                if (s === 20) a.edit(setCell(2, 0, { c: v('after') }));
                if (done < 0 && s > 20 && a.session.settled) done = w.clock.t;
            });
            expect(failedAt, kind).toBeGreaterThan(0);
            expect(done, `${kind}: committed`).toBeGreaterThan(0);
            worst.push((done - failedAt) / S);
            expect(done - failedAt, kind).toBeLessThanOrEqual(2 * M + B + SLACK);
            expect(w.storage.counts.appendsRefused, kind).toBe(1);
        }
        console.log(`R8P-A1 with sessions: committed ${worst.join(', ')} s after the failure`);
    }, 120_000);

    it('REQ-S72 / REQ-S92 (R8P-A2, reviewer A\'s visits world): a marked outage of an hour, a reader there all along, three writers there 9 minutes each, 11 minutes apart, each with an edit: at most 2 + J + ⌊D / M⌋ stops (it was 27)', async () => {
        const TF = MIN;
        const D = 60 * MIN;
        const w = sessions(outage(TF, TF + D, true));
        w.join('r', true);
        await w.net.settle();
        const writers: ReturnType<typeof w.join>[] = [];
        await w.run((TF + D) / S, (s) => {
            const t = s * S - TF;
            if (t < 0) return;
            const i = Math.floor(t / (20 * MIN));
            if (t === i * 20 * MIN) writers.push(w.join(`w${i}`));
            // once it has the document
            if (t === i * 20 * MIN + 5 * S) writers[i]!.edit(setCell(i, 0, { c: v(`w${i}`) }));
            if (t === i * 20 * MIN + 9 * MIN) writers[i]?.session.close();
        });
        const inside = w.stops.filter((t) => t >= TF && t < TF + D);
        console.log(`R8P-A2 with sessions: ${inside.length} stops at ${inside.map((t) => ((t - TF) / MIN).toFixed(1)).join(' ')} (min after the start)`);
        expect(inside.length).toBeLessThanOrEqual(2 + J + Math.floor(D / M));
    }, 120_000);
});
