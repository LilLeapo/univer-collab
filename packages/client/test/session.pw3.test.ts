/**
 * pw3, the protocol's wrap-up tidy after rounds 30 and 31 (docs/reviews/2026-12-16-pw3-triage-protocol.md): what happens
 * when a transport breaks 05 REQ-P75 (a connection delivers the frames the other end sent, each exactly once, in the order
 * sent, until it closes; one that cannot closes the connection). Each test states its premise and the consequence:
 * - premise kept (the control): the world comes to rest with every replica equal to the room (08 INV-1) and every edit
 *   with one account (INV-10);
 * - premise broken (one frame lost or delivered twice inside one open connection): the replica diverges as 10 LIM-234,
 *   LIM-235, LIM-236 say, until the room's next entry.
 * The worlds are round 31's probes, ported: reviewer B's p1-tail-loss (R31P-B1: LIM-234) and reviewer A's p1-stale-welcome
 * (R31P-A1: LIM-235) and p2-dup-rejected (R31P-A2: LIM-236). A real Hub and MemoryStorage, the model editor, the testkit's
 * Net (each link in order; nothing moves by itself) and FakeClock: deterministic, a few hundred milliseconds of CPU. The
 * only thing the network does that WebSocket over TCP does not (06 REQ-S210, 07 REQ-C111) is the one frame named.
 * When the hardening a row names is made, its test here fails, and the row is retired (10, preamble).
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/session';
import { describe, expect, it } from 'vitest';
import { MAX_ROWS } from '@univer-collab/ot';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { replicatedState } from '../../testkit/src/sim';
import { ModelEditor } from '../src/editor';
import { Session } from '../src/session';

type Entry = { rev: number; client: string; seq: number; ops: Op[] };
type Report = Lost & { ev: string };
const marks = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const cell = (m: string, row: number, col: number): Op => ({ t: 'cells.set', sheet: 's1', cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;

/** a real Hub on a recording MemoryStorage, client ids readable (the key itself), sessions on the testkit's Net */
function world(rows: number, cols: number) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const committed: Entry[] = [];
    const append = storage.append.bind(storage);
    storage.append = async (unit, entry) => {
        await append(unit, entry);
        committed.push(JSON.parse(JSON.stringify(entry)) as Entry);
    };
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, rows, cols), room: { clientId: (key: string) => key }, now: () => clock.t });
    const net = new Net(hub);
    const mk = (name: string) => {
        const editor = new ModelEditor(book(1, rows, cols));
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, schedule: (f) => void clock.setTimeout(f, 0), random: () => 0.5, newKey: () => name, firstSeq: () => 0 });
        const reports: Report[] = [];
        session.on('resync', (i) => void reports.push({ ev: `resync:${i.reason}`, discarded: i.discarded, uncertain: i.uncertain }));
        session.on('stopped', (i) => void reports.push({ ev: `stopped:${i.code}`, discarded: i.discarded, uncertain: i.uncertain }));
        return { name, editor, session, reports };
    };
    /** the network settles and the clock moves on: heartbeats, pings, checks (`seconds` of it, in steps of five) */
    const rest = async (seconds = 150) => {
        for (let i = 0; i < seconds / 5; i++) {
            await net.settle();
            clock.advance(5000);
        }
        await net.settle();
    };
    const room = async () => (await hub.peek('doc'))!;
    return { clock, hub, net, committed, mk, rest, room };
}
type World = ReturnType<typeof world>;
type Member = ReturnType<World['mk']>;

/** where a session stands against the room */
async function standing(w: World, m: Member) {
    const room = await w.room();
    return { phase: m.session.phase, settled: m.session.settled, rev: m.session.revision, head: room.head, equal: replicatedState(m.editor.book) === replicatedState(room.state()) };
}

/** the accounts of the edits that match: how often in the room's history (by the author), how often reported to the host */
function accounts(w: World, m: Member, lost: Lost, match: (op: Op) => boolean) {
    const committed = w.committed.filter((e) => e.client === m.name).flatMap((e) => e.ops.filter(match)).length;
    const reported = [...m.reports.flatMap((r) => [...r.discarded, ...r.uncertain]), ...lost.discarded, ...lost.uncertain].filter(match).length;
    return { committed, reported };
}

describe('pw3, 10 LIM-234: a frame lost inside a connection that stays open (R31P-B1, reviewer A\'s QA2; breaks 05 REQ-P75)', () => {
    async function tailLoss(how: 'lose' | 'delay', after: 'none' | 'b-commits' = 'none') {
        const w = world(20, 10);
        const a = w.mk('a');
        const b = w.mk('b');
        a.session.start();
        b.session.start();
        await w.net.settle();
        expect(b.editor.local(cell('m_b1', 1, 1))).toBe(null);
        b.session.pump();
        for (const l of w.net.live('b')) while (await w.net.stepUp(l));
        // the hub committed B's edit and put the op for A on A's link; it is the last entry of the history
        const la = w.net.live('a')[0]!;
        const i = la.down.findIndex((e) => e.kind === 'frame' && e.raw.startsWith('{"type":"op"'));
        expect(i).toBeGreaterThanOrEqual(0);
        if (how === 'lose') la.down.splice(i, 1); // the link stays open
        let plainPongs = 0;
        w.net.onDown = (link, raw) => {
            if (link.name === 'a' && raw.startsWith('{"type":"pong"') && !raw.includes('"digest"')) plainPongs++;
        };
        await w.rest(1800); // half an hour: 120 heartbeats
        const quiet = await standing(w, a);
        if (after === 'b-commits') {
            expect(b.editor.local(cell('m_b2', 2, 1))).toBe(null);
            b.session.pump();
            await w.rest(30);
        }
        const end = await standing(w, a);
        const inHistory = w.committed.flatMap((e) => marks(e.ops));
        a.session.close();
        b.session.close();
        await w.hub.close();
        return { quiet, end, plainPongs, events: a.reports.map((r) => r.ev), inHistory };
    }

    it('premise kept (the op is only late): A catches up and is equal to the room', async () => {
        const r = await tailLoss('delay');
        expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 1, head: 1, equal: true });
        expect(r.events).toEqual([]);
    });

    it('premise broken (the last op is lost, the link stays open): A stays live and settled at revision 0 through half an hour of heartbeats, unequal; the next entry ends it with a protocol resync, nothing lost or committed twice', async () => {
        const r = await tailLoss('lose', 'b-commits');
        // nothing notices: its pings carry rev 0, the hub answers them without a digest, the check of rev 1 is ignored
        expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 0, head: 1, equal: false });
        expect(r.plainPongs).toBeGreaterThanOrEqual(100);
        // the room's next entry: rev 2 after 0 is a gap (05 REQ-P1), A resyncs and is equal again
        expect(r.end).toEqual({ phase: 'live', settled: true, rev: 2, head: 2, equal: true });
        expect(r.events).toEqual(['resync:protocol']);
        expect(r.inHistory).toEqual(['m_b1', 'm_b2']);
    });
});

describe('pw3, 10 LIM-235: a welcome or a hello delivered twice inside one connection (R31P-A1; breaks 05 REQ-P75)', () => {
    /** reviewer A's p1-stale-welcome: an honest conflict makes A ask for a snapshot on the same connection (its second hello) */
    async function staleWelcome(variant: 'none' | 'down' | 'up') {
        const w = world(60, 40);
        const a = w.mk('a');
        const b = w.mk('b');
        a.session.start();
        const la = w.net.live('a')[0]!;
        await w.net.stepDown(la); // open: A sends hello 1
        const hello1 = la.up[0]!;
        await w.net.stepUp(la); // hello 1 -> W0 (rev 0)
        const w0 = la.down[0]!;
        await w.net.stepDown(la); // W0 taken: A live at rev 0
        b.session.start();
        await w.net.settle();
        expect([a.session.phase, b.session.phase]).toEqual(['live', 'live']);
        expect(a.editor.local(cell('m_a1', 0, 0))).toBe(null);
        a.session.pump(); // in flight
        if (variant === 'up') la.up.unshift(hello1); // the network delivers hello 1 again, before A's submit: the hub answers it
        expect(b.editor.local({ t: 'rows.insert', sheet: 's1', at: 5, n: 1 } as Op)).toBe(null);
        b.session.pump();
        const lb = w.net.live('b')[0]!;
        while (lb.up.length) await w.net.stepUp(lb); // rev 1: B's insert
        while (la.up.length) await w.net.stepUp(la); // rev 2: m_a1, transformed after it (the ack is on A's link)
        expect(a.editor.local({ t: 'rows.move', sheet: 's1', from: 10, n: 1, to: 20 } as Op)).toBe(null); // buffered
        await w.net.stepDown(la); // B's insert against the buffered move: no rule, a conflict; hello 2 on the same connection
        if (variant === 'down' && w0.kind === 'frame') la.down.push({ kind: 'frame', raw: w0.raw }); // W0 again, before hello 2's answer
        await w.rest();
        const quiet = await standing(w, a);
        const told = () => a.reports.map((r) => `${r.ev}[${marks(r.discarded)}|${marks(r.uncertain)}]`);
        const quietEvents = told();
        // the room's next entry
        expect(b.editor.local(cell('m_b2', 30, 1))).toBe(null);
        b.session.pump();
        await w.rest(30);
        const end = await standing(w, a);
        const events = told();
        const lost = a.session.close();
        const m = accounts(w, a, lost, (op) => marks([op]).includes('m_a1'));
        b.session.close();
        await w.hub.close();
        return { quiet, end, m, quietEvents, events };
    }

    it('premise kept: m_a1 has one account (committed), A comes to rest equal to the room', async () => {
        const r = await staleWelcome('none');
        expect(r.m).toEqual({ committed: 1, reported: 0 });
        expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 2, head: 2, equal: true });
        expect(r.end).toEqual({ phase: 'live', settled: true, rev: 3, head: 3, equal: true });
        expect(r.events).toEqual(['resync:conflict[|]']);
    });

    for (const [variant, at] of [['down', 0], ['up', 1]] as const) {
        it(`premise broken (${variant === 'down' ? 'the first welcome delivered again' : "the first hello delivered again, the hub's real answer to it"}): m_a1 committed and reported discarded; A live and settled at revision ${at} until the room's next entry`, async () => {
            const r = await staleWelcome(variant);
            // two accounts (08 INV-10): a host that redoes what it was told it lost (07 §8) commits it twice
            expect(r.m).toEqual({ committed: 1, reported: 1 });
            expect(r.quietEvents).toEqual(['resync:conflict[m_a1|]']);
            expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: at, head: 2, equal: false });
            // the next entry is a gap: A resyncs (protocol) and is equal again; the two accounts stay
            expect(r.end).toEqual({ phase: 'live', settled: true, rev: 3, head: 3, equal: true });
            expect(r.events).toEqual(['resync:conflict[m_a1|]', 'resync:protocol[|]']);
        });
    }
});

describe('pw3, 10 LIM-236: a rejected submit delivered again inside one connection, after the state changed (R31P-A2, reviewer A\'s QA5; breaks 05 REQ-P75)', () => {
    /** reviewer A's p2-dup-rejected: a sheet one row short of MAX_ROWS; two concurrent inserts, the later rejected (APPLY_FAILED) */
    async function dupRejected(variant: 'none' | 'early' | 'dup') {
        const w = world(MAX_ROWS - 1, 10);
        const a = w.mk('a');
        const b = w.mk('b');
        a.session.start();
        await w.net.settle();
        b.session.start();
        await w.net.settle();
        expect([a.session.phase, b.session.phase]).toEqual(['live', 'live']);
        const la = w.net.live('a')[0]!;
        const lb = w.net.live('b')[0]!;
        expect(b.editor.local({ t: 'rows.insert', sheet: 's1', at: 5, n: 1 } as Op)).toBe(null);
        b.session.pump();
        while (lb.up.length) await w.net.stepUp(lb); // rev 1: the sheet has MAX_ROWS rows
        expect(a.editor.local({ t: 'rows.insert', sheet: 's1', at: 10, n: 1 } as Op)).toBe(null);
        a.session.pump();
        const submit = la.up.find((x) => x.startsWith('{"type":"submit"'))!;
        expect(submit).toBeDefined();
        await w.net.settle(); // rejected (too many rows, APPLY_FAILED); A resyncs on the same connection, reports it discarded
        const again = async () => {
            la.up.push(submit); // the network delivers A's submit a second time on the same connection
            await w.net.settle();
        };
        if (variant === 'early') await again();
        expect(b.editor.local({ t: 'rows.remove', sheet: 's1', at: 0, n: 1 } as Op)).toBe(null);
        b.session.pump();
        await w.net.settle(); // rev 2: MAX_ROWS - 1 rows again
        if (variant === 'dup') await again();
        await w.rest();
        const quiet = await standing(w, a);
        // the room's next entry
        expect(b.editor.local(cell('m_b3', 3, 3))).toBe(null);
        b.session.pump();
        await w.rest(30);
        const end = await standing(w, a);
        const lost = a.session.close();
        const m = accounts(w, a, lost, (op) => op.t === 'rows.insert');
        const rows = (await w.room()).state().sheets.get('s1')!.rowCount;
        b.session.close();
        await w.hub.close();
        return { quiet, end, m, rows, events: a.reports.map((r) => r.ev), entries: w.committed.map((e) => `${e.rev}:${e.client}`) };
    }

    for (const variant of ['none', 'early'] as const) {
        it(`premise kept (${variant === 'none' ? 'no copy' : 'a copy before the state changed, rejected again'}): the insert has one account (discarded), A comes to rest equal to the room`, async () => {
            const r = await dupRejected(variant);
            expect(r.m).toEqual({ committed: 0, reported: 1 });
            expect(r.events).toEqual(['resync:APPLY_FAILED']);
            expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 2, head: 2, equal: true });
            expect(r.entries).toEqual(['1:b', '2:b', '3:b']);
        });
    }

    it('premise broken (the copy arrives after the state changed): the insert reported discarded is committed (05 REQ-P16 says it never will be); A lacks it until the room\'s next entry', async () => {
        const r = await dupRejected('dup');
        expect(r.m).toEqual({ committed: 1, reported: 1 });
        expect(r.entries).toEqual(['1:b', '2:b', '3:a', '4:b']);
        expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 2, head: 3, equal: false });
        expect(r.end).toEqual({ phase: 'live', settled: true, rev: 4, head: 4, equal: true });
        expect(r.rows).toBe(MAX_ROWS);
        expect(r.events).toEqual(['resync:APPLY_FAILED', 'resync:protocol']);
    });
});
