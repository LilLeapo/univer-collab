/**
 * Round 7 of the ledger of failed appends (06 REQ-S44; the review `2026-12-07-impl-r7-protocol-a.md`, R7P-A1, A2, A5;
 * the record `2026-12-08-r7-triage-ledger.md`):
 *   - REQ-S77 (R7P-A1): a snapshot no verdict asked for (periodic, `flush`, `close`) tried nobody's changeset. Refused,
 *     with the mark of REQ-S57 or without it, it is no try of the document: it stops the room if it carries the mark,
 *     but starts no wait and holds back no forced append. Before, a refused unload snapshot with the mark was a timed
 *     failure: a lone writer sent away by the document's wait emptied the room, its unload moved the wait on, and the
 *     writer came back inside it, for hours.
 *   - REQ-S78 (R7P-A2): after two probes refused with the mark (the second by a room loaded after the first), a
 *     changeset that failed since the last store is appended instead of probed again. Before, every refused probe
 *     moved the document's wait and the forced append on, and a lone writer was committed only about 3M after its
 *     failure (REQ-S70 says 2M + B).
 *   - REQ-S18 / REQ-S10 (R7P-A5): the snapshot of an unload, which no test fixed (the reviewer's mutant X16).
 * The guard is driven directly on a clock of the test, with frames to a hub, and with sessions on the network.
 */
import type { Op } from '@univer-collab/ot';
import type { Limits } from '@univer-collab/protocol';
import type { Outcome, StorageModel, Write } from '../../testkit/src/storages';
import type { AppendGuard } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { chance, ModelStorage, snapshotsRefused } from '../../testkit/src/storages';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;
const { APPEND_RETRY_MAX_MS: M } = LIMITS;
/** the sessions' longest back-off between two connections (07) */
const B = 30 * S;

type Ledgers = Map<string, { records: Map<string, unknown> }>;
const ledgersOf = (hub: Hub) => (hub as unknown as { ledgers: Ledgers }).ledgers;

/** the guard a hub hands to the rooms of a document (internal: `roomOptions`), on a clock of the test */
function guarded() {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t });
    const g = (hub as unknown as { roomOptions(u: string): { appendGuard: AppendGuard } }).roomOptions('doc').appendGuard;
    return { clock, hub, g, ledgers: () => ledgersOf(hub) };
}

/** Frames to a hub over a storage whose answer to each write the test sets (`rule`), on a clock of the test. */
function frames(limits?: Partial<Limits>) {
    const clock = { t: 0 };
    const stops: number[] = [];
    const w = { clock, stops, rule: ((_x: Write): Outcome => 'ok') as (x: Write) => Outcome };
    const storage = new ModelStorage({ name: 'scripted', write: (x) => w.rule(x) }, () => clock.t);
    const hub = new Hub({ anonymousWriters: true,
        storage,
        create: () => book(1, 8, 4),
        room: { clientId: (k) => k, limits, onEvent: (e) => void (e.type === 'failed' && stops.push(clock.t)) },
        now: () => clock.t,
    });
    let conn = 0;
    const join = async (key: string) => {
        const out: { type: string; code?: string }[] = [];
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw)), close: () => {} });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: ++conn }));
        await hub.idle();
        return { p, out };
    };
    /** send a changeset; what the connection was told about it: 'ack', or the code of the error or reject */
    const submit = async (c: Awaited<ReturnType<typeof join>>, seq: number, base: number, row = 0) => {
        const n = c.out.length;
        await c.p.message(JSON.stringify({ type: 'submit', seq, base, ops: [setCell(row, 0, { c: v(`${seq}`) })] }));
        await hub.idle();
        const m = c.out.slice(n).find((x) => ['ack', 'error', 'reject'].includes(x.type));
        return m?.type === 'ack' ? 'ack' : (m?.code ?? 'nothing');
    };
    /** the connection goes; the hub unloads the room when it was the last */
    const leave = async (c: Awaited<ReturnType<typeof join>>) => {
        await c.p.closed();
        await hub.idle();
    };
    return Object.assign(w, { storage, hub, join, submit, leave });
}

/** Sessions on the in-memory network to a hub over a model storage, on a fake clock. */
function sessions(model: StorageModel, limits?: Partial<Limits>) {
    const clock = new FakeClock();
    const storage = new ModelStorage(model, () => clock.t);
    const stops: number[] = [];
    const net = new Net(new Hub({ anonymousWriters: true, storage, create: () => book(1, 40, 4), room: { clientId: (k) => k, limits, onEvent: (e) => void (e.type === 'failed' && stops.push(clock.t)) }, now: () => clock.t }));
    /** a member that never edits is a reader as far as the room's unload goes */
    const join = (name: string) => {
        let n = 0;
        const editor = new ModelEditor(emptyBook());
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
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
        run: async (seconds: number, each?: () => boolean | void) => {
            for (let s = 1; s <= seconds; s++) {
                clock.advance(S);
                for (let i = net.links.length - 1; i >= 0; i--) {
                    const l = net.links[i]!;
                    if (!l.alive && !l.closing && l.up.length === 0 && l.down.length === 0) net.links.splice(i, 1);
                }
                await net.settle();
                if (each?.()) return;
            }
        },
    };
}

describe('REQ-S18 / REQ-S10: the snapshot of an unload (R7P-A5)', () => {
    it('REQ-S18 / REQ-S10: the last connection of a document goes: the room stores a snapshot at its head before it is unloaded (the reviewer\'s X16: only while somebody is in); with nothing new since the last, none', async () => {
        for (const commits of [0, 3]) {
            const w = frames({ SNAPSHOT_EVERY: 100 });
            const a = await w.join('A');
            for (let i = 1; i <= commits; i++) expect(await w.submit(a, i, i - 1, i)).toBe('ack');
            const before = w.storage.counts.snapshots;
            await w.leave(a);
            expect(await w.hub.peek('doc'), 'unloaded').toBe(null);
            expect(w.storage.counts.snapshots - before, `${commits} commits: a snapshot at the unload`).toBe(commits ? 1 : 0);
            const loaded = await w.storage.inner.load('doc');
            expect(loaded!.snapshot.rev).toBe(commits);
            expect(loaded!.entries).toHaveLength(0);
        }
    });
});

describe('REQ-S77: a snapshot no verdict asked for is no try of the document (R7P-A1)', () => {
    it('REQ-S77 / REQ-S70: the snapshot of an unload refused with the mark three times in a row (a lone writer whose connection drops three times): the room stops, but the writer that comes back a second later is appended at once (it was: UNAVAILABLE, inside the document\'s wait the refusals started, again at every unload)', async () => {
        const w = frames({ SNAPSHOT_EVERY: 100 });
        w.rule = (x) => (x.kind === 'snapshot' ? 'reload' : 'ok');
        let a = await w.join('A');
        expect(await w.submit(a, 1, 0)).toBe('ack');
        for (let i = 0; i < 3; i++) {
            const snapshots = w.storage.counts.snapshotsRefused;
            await w.leave(a);
            expect(w.storage.counts.snapshotsRefused - snapshots, 'the unload snapshot, refused with the mark').toBe(1);
            w.clock.t += S;
            a = await w.join('A');
        }
        expect(ledgersOf(w.hub).size, 'no ledger: nobody\'s changeset was tried').toBe(0);
        expect(await w.submit(a, 2, 1)).toBe('ack');
    });

    it('REQ-S77 / REQ-S70: unloads refused with the mark do not hold back the forced append: a changeset failed at 0, the room unloaded and refused every 30 s, another changeset is appended at APPEND_RETRY_MAX_MS (it was: each unload moved the stop it waits from)', () => {
        const { clock, g, ledgers } = guarded();
        g.failed('X', 1, false);
        for (clock.t = 30 * S; clock.t < M; clock.t += 30 * S) g.snapshot('reload', false);
        clock.t = M;
        expect(g.verdict('Y', 1)).toBe('go');
        expect(ledgers().size).toBe(1);
    });

    it('REQ-S77: a periodic snapshot refused, with the mark or without it, makes no ledger; one stored is a store all the same (the document is up again)', () => {
        const { clock, g, ledgers } = guarded();
        g.snapshot('reload', false);
        g.snapshot('refused', false);
        expect(ledgers().size).toBe(0);
        g.failed('X', 1, false);
        clock.t = S;
        expect(g.verdict('Y', 1), 'down: probe').toBe('probe');
        g.snapshot('stored', false);
        expect(g.verdict('Y', 1), 'up again').toBe('go');
    });
});

describe('the doubts of round 7 (QA3, QA4): limitations, with the cases they name', () => {
    it('LIM-66 (QA3): a storage that refuses every snapshot (plainly) and takes appends: what a load replays grows with every commit, at each unload and load alike (nothing bounds it but a stored snapshot)', async () => {
        const w = frames({ SNAPSHOT_EVERY: 2 });
        w.rule = (x) => (x.kind === 'snapshot' ? 'refuse' : 'ok');
        let rev = 0;
        for (const round of [1, 2, 3]) {
            const a = await w.join('A');
            for (let i = 0; i < 6; i++, rev++) expect(await w.submit(a, rev + 1, rev, i)).toBe('ack');
            await w.leave(a);
            const loaded = await w.storage.inner.load('doc');
            expect(loaded!.snapshot.rev, 'no snapshot stored').toBe(0);
            expect(loaded!.entries, `round ${round}: every entry since the start is replayed at the next load`).toHaveLength(6 * round);
        }
        expect(ledgersOf(w.hub).size, 'and no ledger: the refusals were of snapshots no verdict asked for').toBe(0);
    });

    it('LIM-30 (7) (QA4): a storage that refuses one client\'s appends (its quota, its partition) and takes everything else: alone in the document, that client\'s changeset is refused UNSTORABLE after MAX_APPEND_FAILURES tries, each after a probe that was stored (the inference of LIM-30 (2))', async () => {
        const w = frames();
        w.rule = (x) => (x.kind === 'append' && x.entry.client === 'A' ? 'refuse' : 'ok');
        const got: string[] = [];
        for (let i = 0; i < 6 && got.at(-1) !== 'UNSTORABLE'; i++) {
            got.push(await w.submit(await w.join('A'), 1, 0));
            w.clock.t += 10 * S;
        }
        expect(got).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNSTORABLE']);
        expect(w.storage.counts.snapshots, 'a probe before the second and the third try').toBe(2);
        // another client of the same document is stored at once
        const b = await w.join('B');
        expect(await w.submit(b, 1, 0)).toBe('ack');
    });
});

describe('REQ-S78: after two probes refused with the mark, the changeset that failed is appended (R7P-A2)', () => {
    it('REQ-S78: a changeset that failed without the mark is probed; after one probe refused with the mark it is probed again (the room is loaded again: a storage that only wanted that takes it, REQ-S57); after a second it is appended (it was: probed again and again, each refusal moving the wait and the forced append on)', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        clock.t = S;
        expect(g.verdict('X', 1)).toBe('probe');
        g.snapshot('reload', true);
        clock.t = 3 * S;
        expect(g.verdict('X', 1), 'one probe refused with the mark').toBe('probe');
        g.snapshot('reload', true);
        clock.t = 7 * S;
        expect(g.verdict('X', 1), 'two: the storage refuses snapshots with the mark even after a load').toBe('go');
        // a failure of that append starts over: probes first
        g.failed('X', 1, true);
        clock.t = 25 * S;
        expect(g.verdict('X', 1)).toBe('probe');
    });

    it('REQ-S78 (R8P-A1): a probe refused without the mark in between counts nothing (it started the count again, and a storage whose marks alternate held the changeset back past REQ-S70\'s bound); a failed append or a store starts the count again', () => {
        const { clock, g } = guarded();
        g.failed('X', 1, false);
        g.snapshot('reload', true);
        g.snapshot('refused', true);
        clock.t = 60 * S;
        expect(g.verdict('X', 1), 'one refused with the mark').toBe('probe');
        g.snapshot('reload', true);
        clock.t = 120 * S;
        expect(g.verdict('X', 1), 'two, one refused plainly in between').toBe('go');
        // its append fails: the count starts again
        g.failed('X', 1, false);
        g.snapshot('reload', true);
        clock.t = 160 * S;
        expect(g.verdict('X', 1), 'one since the failed append').toBe('probe');
        g.snapshot('reload', true);
        clock.t = 230 * S;
        expect(g.verdict('X', 1)).toBe('go');
        // two more, then a store (a periodic snapshot taken): the document is up, and X's next failure starts over
        g.snapshot('reload', true);
        g.snapshot('reload', true);
        g.snapshot('stored', false);
        g.failed('X', 1, false);
        g.failed('Y', 1, false);
        clock.t = 240 * S;
        expect(g.verdict('Y', 1), 'two failures since the store, no probe refused since').toBe('probe');
        g.snapshot('reload', true);
        clock.t = 250 * S;
        expect(g.verdict('Y', 1), 'one probe refused since the store').toBe('probe');
    });

    it('REQ-S70 / REQ-S77 / REQ-S78 (R7P-A1, A2): a storage that takes appends and refuses every snapshot with the mark, one append failing by chance (plainly or with the mark): a lone writer, with a reader or without, is committed within 2M + B of the failure (it was: never without a reader; 861 to 883 s with one)', async () => {
        for (const marked of [false, true]) {
            for (const reader of [false, true]) {
                const T = 20 * S;
                const m = chance(snapshotsRefused(0, 0, true), 'append', T, false, marked);
                const w = sessions(m, { SNAPSHOT_EVERY: 200 });
                const a = w.join('A');
                if (reader) w.join('R');
                await w.run(2);
                a.edit(setCell(0, 0, { c: v('before') }));
                await w.run(T / S);
                a.edit(setCell(1, 0, { c: v('fails by chance') }));
                await w.run(2);
                expect(m.at, 'the chance failure').not.toBe(null);
                a.edit(setCell(2, 0, { c: v('after') }));
                let done = -1;
                await w.run((2 * M + B) / S, () => {
                    if (a.session.settled) done = w.clock.t;
                    return done >= 0;
                });
                const what = `${marked ? 'marked' : 'plain'} chance failure, ${reader ? 'a reader' : 'no reader'}`;
                expect(done, what).toBeGreaterThan(0);
                expect(done - m.at!, what).toBeLessThanOrEqual(2 * M + B);
                expect(a.resyncs, what).toEqual([]);
                const room = await w.net.hub.peek('doc');
                if (room) expect(a.editor.digest(), what).toBe(room.digest());
            }
        }
    }, 120_000);
});
