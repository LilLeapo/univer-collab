/**
 * The wrap-up of rounds 25 and 26 of the protocol review (record docs/reviews/2026-12-15-wrapup-triage-protocol.md).
 *
 * R26P-A1 = R26P-B1 (06 REQ-S102, REQ-S206, 10 LIM-58 (1), LIM-106): after an outage the turn of REQ-S168 (or a cool-down,
 * REQ-S176) sends a writer away while the document is up, and the room was unloaded when that writer left, as for any
 * document that is up: it loaded the whole document again at every reconnect until the turn ended (reviewer A's a1: 10
 * loads in 40 s; `hub.ledger.prop.test.ts`'s L8 under `LEDGER_IDENTITY=own`, seed 1047: 9 loads with 3 stops). Now the
 * room of a document whose ledger sent a writer away within APPEND_WAITER_MS is kept for APPEND_WAITER_MS (REQ-S206):
 * the turn stays in force, the writer joins the same room. A's world, raw frames, a fake clock.
 *
 * R26P-A4 (06 REQ-S205, REQ-S15): reviewer A's mutant RA1 (the waiting join's promise settles when its second try is
 * queued, not once it was served) survived every test: the hub then hands the new connection's next changeset to the
 * room before the join is served, and it goes into the queue ahead of its identity's changesets held before it. A's
 * `s3-ra1-killer.test.ts`.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Hub as HubT, HubOptions, Peer, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock } from '../../testkit/src/net';
import { Hub, MemoryStorage } from '../src/index';

const W = LIMITS.APPEND_WAITER_MS;

/** a storage whose appends and snapshots can be refused, or held until the test lets them go; it counts its loads */
class TestStorage extends MemoryStorage {
    appendsFail = false;
    snapshotsFail = false;
    holdAppends = false;
    /** the clients whose appends are refused */
    readonly refuse = new Set<string>();
    readonly held: (() => void)[] = [];
    loads = 0;
    readonly tries: string[] = [];
    override async load(unit: string) {
        this.loads++;
        return super.load(unit);
    }
    override async append(unit: string, e: Entry) {
        this.tries.push(`${e.client}:${e.seq}`);
        if (this.holdAppends) await new Promise<void>((r) => this.held.push(r));
        if (this.appendsFail || this.refuse.has(e.client)) throw new Error('append refused');
        return super.append(unit, e);
    }
    override async saveSnapshot(unit: string, s: StoredSnapshot) {
        if (this.snapshotsFail) throw new Error('snapshot refused');
        return super.saveSnapshot(unit, s);
    }
    release(): void {
        this.held.shift()!();
    }
}

interface RawConn {
    frames: Record<string, unknown>[];
    closed: boolean;
    peer: Peer;
    send: (o: unknown) => Promise<void>;
    types: () => string[];
    last: (type: string) => Record<string, unknown> | undefined;
}

function connect(hub: HubT): RawConn {
    const c: RawConn = {
        frames: [],
        closed: false,
        peer: undefined as unknown as Peer,
        send: (o) => c.peer.message(JSON.stringify(o)),
        types: () => c.frames.map((f) => (f.type === 'error' ? `error:${String(f.code)}` : String(f.type))),
        last: (type) => [...c.frames].reverse().find((f) => f.type === type),
    };
    c.peer = hub.accept({
        send: (raw) => {
            if (!c.closed) c.frames.push(JSON.parse(raw) as Record<string, unknown>);
        },
        close: () => {
            if (c.closed) return;
            c.closed = true;
            void c.peer.closed();
        },
    });
    return c;
}

function makeHub(storage: TestStorage, clock: FakeClock, extra: Partial<HubOptions> = {}): HubT {
    return new Hub({
        storage,
        authenticate: (token) => ({ user: token ?? 'nobody', role: 'writer' }),
        create: () => book(1, 20, 5),
        room: { clientId: (k: string) => k },
        now: () => clock.t,
        ...extra,
    });
}

const hello = (key: string, conn: number, token: string, have?: { rev: number; h: string }) => ({
    type: 'hello',
    v: PROTOCOL_VERSION,
    ot: OT_VERSION,
    unit: 'doc',
    key,
    conn,
    token,
    ...(have ? { have } : {}),
    families: [],
});
const submit = (seq: number, base: number, r: number, c: number, text: string) => ({ type: 'submit', seq, base, ops: [setCell(r, c, { c: v(text) })] });

async function turn(n = 20): Promise<void> {
    for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}

async function closeConn(c: RawConn): Promise<void> {
    if (c.closed) return;
    c.closed = true;
    void c.peer.closed();
    await turn(5);
}

const internals = (hub: HubT) => hub as unknown as { kept: Map<string, { until: number }>; rooms: Map<string, unknown> };

/**
 * Reviewer A's a1: two writers of their own identities A and B; an outage in which both fail (two stops) and A's probe is
 * refused; B is sent away by the document's wait; the storage recovers, A's changeset is stored (the document is up), and
 * A's next changeset is sent away by the turn, which is B's (B was sent away within W and tried before A). A then
 * reconnects every 4 s for 40 s while B is away. Returns the world at that point.
 */
async function aloneInTheTurn() {
    const clock = new FakeClock();
    const storage = new TestStorage();
    let stops = 0;
    /** what the hub's clock reads is the fake clock's time plus this (REQ-S153: a clock that steps back) */
    const skew = { ms: 0 };
    const hub = makeHub(storage, clock, {
        now: () => clock.t + skew.ms,
        room: {
            clientId: (k: string) => k,
            onEvent: (e) => {
                if (e.type === 'failed') stops++;
            },
        },
    });
    const a1 = connect(hub);
    await a1.send(hello('a', 1, 'A'));
    await turn();
    storage.appendsFail = true;
    await a1.send(submit(1, 0, 0, 0, 'a1'));
    await turn();
    expect(stops).toBe(1);
    clock.advance(100);
    const b1 = connect(hub);
    await b1.send(hello('b', 1, 'B'));
    await b1.send(submit(1, 0, 1, 0, 'b1'));
    await turn();
    expect(stops).toBe(2);
    await closeConn(b1);
    storage.snapshotsFail = true;
    clock.advance(1_000);
    const a2 = connect(hub);
    await a2.send(hello('a', 2, 'A'));
    await a2.send(submit(1, 0, 0, 0, 'a1'));
    await turn();
    await closeConn(a2);
    clock.advance(100);
    const b2 = connect(hub);
    await b2.send(hello('b', 2, 'B'));
    await b2.send(submit(1, 0, 1, 0, 'b1'));
    await turn();
    expect(b2.types()).toContain('error:UNAVAILABLE');
    await closeConn(b2);
    await turn();
    storage.appendsFail = false;
    storage.snapshotsFail = false;
    clock.advance(2_000);
    const a3 = connect(hub);
    await a3.send(hello('a', 3, 'A'));
    await a3.send(submit(1, 0, 0, 0, 'a1'));
    await turn();
    expect(a3.types()).toContain('ack');
    const loadsAtLastStop = storage.loads;
    const stopsAtLastStop = stops;
    const ack = a3.last('ack')!;
    const rev = ack.rev as number;
    clock.advance(100);
    await a3.send(submit(2, rev, 0, 1, 'a2'));
    await turn();
    expect(a3.types()).toContain('error:UNAVAILABLE');
    await closeConn(a3);
    await turn();
    let sentAway = 0;
    let lastAway = -Infinity;
    for (let k = 0; k < 10; k++) {
        clock.advance(4_000);
        const a = connect(hub);
        await a.send(hello('a', k + 4, 'A', { rev, h: ack.h as string }));
        await a.send(submit(2, rev, 0, 1, 'a2'));
        await turn();
        if (a.types().includes('error:UNAVAILABLE')) {
            sentAway++;
            lastAway = clock.t;
        }
        await closeConn(a);
        await turn();
    }
    return { clock, skew, storage, hub, rev, h: ack.h as string, stops: () => stops, stopsAtLastStop, loadsAtLastStop, sentAway, lastAway };
}

describe('R26P-A1 = R26P-B1 / 06 REQ-S102, REQ-S206, 10 LIM-58 (1): a writer the turn sends away while the document is up joins the same room', () => {
    it('A\'s a1: ten reconnects within the turn, each sent away, none loads the document (before: 10 loads, no stop)', async () => {
        const w = await aloneInTheTurn();
        const loadsAfter = w.storage.loads - w.loadsAtLastStop;
        console.log(JSON.stringify({ stops: w.stops(), loadsTotal: w.storage.loads, loadsAfterLastStop: loadsAfter, sentAway: w.sentAway }));
        // REQ-S168: the turn stays in force while the document is up
        expect(w.sentAway).toBe(10);
        expect(w.stops()).toBe(w.stopsAtLastStop);
        // 10 LIM-58 (1), L8: loaded again only after a stop
        expect(loadsAfter).toBe(0);
        // the room is kept, for W after the release that kept it (the last reconnect's: no clock time passes in between)
        expect(internals(w.hub).kept.get('doc')?.until).toBe(w.lastAway + W);
    });

    it('bounded: once nobody was sent away for W, the room of a document that is up is unloaded at its release, as before', async () => {
        const w = await aloneInTheTurn();
        // B's turn ends (B was sent away more than W ago, and never came back); A comes back within W of its last send-away,
        // goes, and its changeset is stored in the room kept for it: still no load
        w.clock.advance(W - 1_000);
        const a = connect(w.hub);
        await a.send(hello('a', 20, 'A', { rev: w.rev, h: w.h }));
        await a.send(submit(2, w.rev, 0, 1, 'a2'));
        await turn();
        expect(a.types()).toContain('ack');
        expect(w.storage.loads - w.loadsAtLastStop).toBe(0);
        // A stays connected for W: nobody is sent away meanwhile; at its release the room is unloaded (not kept)
        w.clock.advance(W);
        await closeConn(a);
        await turn();
        expect(internals(w.hub).kept.has('doc')).toBe(false);
        expect(internals(w.hub).rooms.has('doc')).toBe(false);
        // and the next hello loads it again (an ordinary load: the document is up, nobody waits)
        const a2 = connect(w.hub);
        await a2.send(hello('a', 21, 'A'));
        await turn();
        expect(a2.types()).toContain('welcome');
        expect(w.storage.loads - w.loadsAtLastStop).toBe(1);
    });

    it('bounded: a room kept for a writer sent away is unloaded W after its release (not M as for a document that is down)', async () => {
        const w = await aloneInTheTurn();
        const until = internals(w.hub).kept.get('doc')!.until;
        expect(until - w.clock.t).toBeLessThanOrEqual(W);
        w.clock.advance(until - w.clock.t);
        // the next hello for any document looks at the kept rooms first: this one's time is up
        const other = connect(w.hub);
        await other.send({ ...hello('o', 1, 'O'), unit: 'other' });
        await turn();
        expect(internals(w.hub).kept.has('doc')).toBe(false);
        expect(internals(w.hub).rooms.has('doc')).toBe(false);
    });
});

describe('R26P-A1 / 06 REQ-S206, REQ-S153: the hub\'s clock steps back after a writer was sent away', () => {
    it('the moment it was sent away is taken as the moment the clock stepped back to: the room is kept W from then, not from the later moment', async () => {
        const w = await aloneInTheTurn();
        // the hub's clock steps back to 0; C (never failed) comes and goes: the ledger sees the step (its sent-away moment
        // becomes 0) and the room is kept, W from now
        w.skew.ms = -w.clock.t;
        const c1 = connect(w.hub);
        await c1.send(hello('c', 1, 'C'));
        await turn();
        expect(c1.types()).toContain('welcome');
        await closeConn(c1);
        await turn();
        expect(internals(w.hub).kept.get('doc')?.until).toBe(W);
        // W later: the kept room's time is up (C loads it again), and nobody was sent away within W: at C's release the
        // room is unloaded. Without the step taken into account, the writer sent away at 43 s of the clock before the step
        // held it back until 103 s of the clock after it
        w.clock.advance(W + 1);
        const c2 = connect(w.hub);
        await c2.send(hello('c', 2, 'C'));
        await turn();
        expect(c2.types()).toContain('welcome');
        await closeConn(c2);
        await turn();
        expect(internals(w.hub).kept.has('doc')).toBe(false);
    });
});

describe('R26P-A1 / 06 REQ-S206, REQ-S176: a writer its cool-down sends away while the document is up joins the same room', () => {
    it('A fails (its cool-down: R), B is stored (the document is up), A comes back within its cool-down and again after it: one load', async () => {
        const clock = new FakeClock();
        const storage = new TestStorage();
        const hub = makeHub(storage, clock);
        storage.refuse.add('a');
        const a1 = connect(hub);
        await a1.send(hello('a', 1, 'A'));
        await turn();
        await a1.send(submit(1, 0, 0, 0, 'a1'));
        await turn();
        expect(a1.types()).toContain('error:UNAVAILABLE');
        storage.refuse.clear();
        // B, who never failed, is stored: the document is up; B leaves, nobody was sent away: the room is unloaded
        clock.advance(100);
        const b = connect(hub);
        await b.send(hello('b', 1, 'B'));
        await b.send(submit(1, 0, 1, 0, 'b1'));
        await turn();
        expect(b.types()).toContain('ack');
        await closeConn(b);
        await turn();
        expect(internals(hub).rooms.has('doc')).toBe(false);
        // A within its cool-down (REQ-S176: R after its stop): sent away, though the document is up
        clock.advance(400);
        const loads = storage.loads;
        const a2 = connect(hub);
        await a2.send(hello('a', 2, 'A'));
        await a2.send(submit(1, 0, 0, 0, 'a1'));
        await turn();
        expect(a2.types()).toContain('error:UNAVAILABLE');
        expect(storage.loads).toBe(loads + 1);
        await closeConn(a2);
        await turn();
        // its room is kept for it; after the cool-down A is stored in it
        expect(internals(hub).kept.has('doc')).toBe(true);
        clock.advance(1_000);
        const a3 = connect(hub);
        await a3.send(hello('a', 3, 'A'));
        await a3.send(submit(1, 0, 0, 0, 'a1'));
        await turn();
        expect(a3.types()).toContain('ack');
        expect(storage.loads).toBe(loads + 1);
    });
});

describe('R26P-A4 / 06 REQ-S205, REQ-S15: the replacing join settles only once it was served (reviewer A\'s s3, mutant RA1)', () => {
    it('the new connection\'s next changeset stays behind its identity\'s changesets held before it', async () => {
        const clock = new FakeClock();
        const storage = new TestStorage();
        const hub = makeHub(storage, clock);
        const b = connect(hub);
        const a1 = connect(hub);
        const d = connect(hub);
        const e = connect(hub);
        const vv = connect(hub);
        await b.send(hello('b', 1, 'U'));
        await a1.send(hello('a', 1, 'U'));
        await d.send(hello('d', 1, 'U'));
        await e.send(hello('e', 1, 'U'));
        await vv.send(hello('v', 1, 'V'));
        await turn();
        const rev = b.last('welcome')!.rev as number;
        storage.holdAppends = true;
        // U's b goes into the queue (its append held); a1, d and e are held for U, in that order (REQ-S181)
        void b.send(submit(1, rev, 0, 0, 'b1'));
        await turn();
        void a1.send(submit(1, rev, 1, 0, 'a1'));
        await turn();
        void d.send(submit(1, rev, 2, 0, 'd1'));
        await turn();
        void e.send(submit(1, rev, 4, 0, 'e1'));
        await turn();
        // a's session gives a1 up and says hello on a2 (REQ-S205: the join waits for a1's changeset), its next changeset
        // right behind the hello
        const a2 = connect(hub);
        void a2.send(hello('a', 2, 'U'));
        void a2.send(submit(2, rev, 3, 0, 'a2'));
        await turn();
        // b stored; a1's append now (held); V's changeset goes into the queue behind it, so the join is served after V's
        storage.release();
        await turn();
        void vv.send(submit(1, rev, 5, 0, 'v1'));
        await turn();
        for (let k = 0; k < 8 && storage.held.length > 0; k++) {
            storage.release();
            await turn();
        }
        expect(a2.last('welcome')!.seq).toBe(1);
        // RA1: b, a1, v, d, a2, e (a2's changeset read while the connection was no member: straight into the queue)
        expect(storage.tries).toEqual(['b:1', 'a:1', 'v:1', 'd:1', 'e:1', 'a:2']);
    });
});
