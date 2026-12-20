/**
 * The protocol after its failed wrap-up round (record docs/reviews/2026-12-15-pw2-triage-protocol.md): 06 REQ-S206 at its
 * edges, raw frames on the real Hub, a fake clock (reviewer A's harness of the wrap-up round, copied).
 *
 * RWP-A1 (REQ-S206, 10 LIM-58 (1)): `release` read whether the ledger had sent a writer away after its own `flush`: a
 * snapshot that flush stores is a store, and a ledger with nothing left goes (`success`), so the room of a writer the
 * turn had sent away a moment before was unloaded, and its next hello loaded the document (A's p1 B3). Now it is read
 * when the count reaches 0, before the flush (REQ-S207).
 *
 * RWP-A2 (REQ-S206 point 2, text): the room is kept until the last send-away plus 2W, not "then plus W": the last
 * member may leave up to W after the send-away (`holdsBack` is still true), and the keep lasts W from then; so at the
 * latest 2M + 3W after the document's last failure (A's p1 B1 with M = 30 s, B2 with the default limits).
 *
 * RWP-A4: killers for reviewer A's one-line mutants that survived the project's tests: the window of `holdsBack` (MA1:
 * A's B2), the full ledger counted as a send-away (MA2: built here, the ledger filled through its own `failed`), the cap of
 * 64 for the rooms kept for W (MA7: A's K3), the clock stepping back over a ledger that never sent anybody away (MA10:
 * A's K2) and over a room kept for W (MA13: A's K1).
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
const M = LIMITS.APPEND_RETRY_MAX_MS;

/** a storage whose appends (all, or a client's) and snapshots can be refused; it counts its loads */
class TestStorage extends MemoryStorage {
    appendsFail = false;
    snapshotsFail = false;
    readonly refuse = new Set<string>();
    loads = 0;
    override async load(unit: string) {
        this.loads++;
        return super.load(unit);
    }
    override async append(unit: string, e: Entry) {
        if (this.appendsFail || this.refuse.has(e.client)) throw new Error('append refused');
        return super.append(unit, e);
    }
    override async saveSnapshot(unit: string, s: StoredSnapshot) {
        if (this.snapshotsFail) throw new Error('snapshot refused');
        return super.saveSnapshot(unit, s);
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

const hello = (key: string, conn: number, token: string, unit = 'doc') => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn, token, families: [] });
const submit = (seq: number, base: number, r: number, text: string) => ({ type: 'submit', seq, base, ops: [setCell(r, 0, { c: v(text) })] });

/** every promise chain runs (no timers) */
async function turn(n = 20): Promise<void> {
    for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}

/** the client closes its side (the hub's finish waits for the connection's frames, REQ-S15: not awaited) */
async function closeConn(c: RawConn): Promise<void> {
    if (c.closed) return;
    c.closed = true;
    void c.peer.closed();
    await turn(5);
}

type Internals = {
    kept: Map<string, { until: number; ms: number }>;
    rooms: Map<string, unknown>;
    ledgers: Map<string, { up: boolean; sentAwayAt: number; lastFailure: number; failed: (client: string, seq: number, reload: boolean, who: string) => void; snapshot: (o: 'stored') => void; holdsBack: () => boolean }>;
};
const internals = (hub: HubT) => hub as unknown as Internals;

function makeHub(storage: TestStorage, now: () => number, extra: Partial<HubOptions> = {}): HubT {
    return new Hub({
        storage,
        authenticate: (token) => ({ user: token ?? 'nobody', role: token === 'reader' ? 'reader' : 'writer' }),
        create: () => book(1, 20, 5),
        room: { clientId: (k: string) => k },
        now,
        ...extra,
    });
}

/** A's p1 world: writers named by their identity, each sending one changeset in flight (a new one once the last was acked) */
function world(limits: Record<string, number>) {
    const clock = new FakeClock();
    const storage = new TestStorage();
    const hub = makeHub(storage, () => clock.t, { room: { clientId: (k: string) => k, limits } });
    const h = internals(hub);
    const seqs = new Map<string, { seq: number; acked: boolean }>();
    let conns = 0;
    const visit = async (name: string, opts: { stay?: boolean; token?: string } = {}): Promise<RawConn> => {
        const c = connect(hub);
        const token = opts.token ?? name;
        await c.send(hello(name, ++conns, token));
        await turn();
        const w = c.last('welcome');
        if (w && token !== 'reader') {
            let s = seqs.get(name);
            if (!s || s.acked) s = { seq: (s?.seq ?? 0) + 1, acked: false };
            seqs.set(name, s);
            await c.send(submit(s.seq, Number(w.rev), s.seq, `${name}${s.seq}`));
            await turn();
            if (c.frames.some((f) => f.type === 'ack' && f.seq === s.seq)) s.acked = true;
        }
        if (!opts.stay && !c.closed) await closeConn(c);
        await turn();
        return c;
    };
    const at = (s: number) => clock.advance(s * 1000 - clock.t);
    return { clock, storage, hub, h, visit, at };
}

describe('RWP-A1 / 06 REQ-S206, REQ-S207: whether the ledger sent a writer away is read when the count reaches 0, before the release\'s flush', () => {
    it("reviewer A's B3: the release's flush stores a snapshot and the ledger goes; the writer the turn sent away a moment before joins the kept room", async () => {
        const Mx = 30_000;
        // the default SNAPSHOT_EVERY: the release's flush stores a snapshot of D's commit
        const { storage, visit, at, h } = world({ APPEND_RETRY_MAX_MS: Mx, APPEND_WAITER_MS: W });
        storage.appendsFail = true;
        at(0);
        await visit('A');
        at(2);
        await visit('B');
        storage.snapshotsFail = true;
        at(6);
        await visit('A'); // A's probe refused: A is waiting for the turn
        storage.snapshotsFail = false;
        storage.appendsFail = false;
        at(8);
        const d = await visit('D', { stay: true }); // D stores (up) and stays
        // B, 63 s after its failed append (its record expired, its last failed append 2M ago), gives the turn to A
        at(65);
        const b = await visit('B');
        expect(b.types()).toContain('error:UNAVAILABLE');
        // D leaves half a second later: the last release; its flush stores D's commit, and the ledger has nothing left
        at(65.5);
        await closeConn(d);
        await turn();
        expect(h.ledgers.has('doc'), 'the flush made the ledger empty, and it went').toBe(false);
        expect(h.kept.get('doc')?.ms).toBe(W);
        const before = storage.loads;
        // B comes back a second later, as its session does (07 REQ-C82: the first reconnect is at once)
        at(66);
        const back = await visit('B');
        expect(storage.loads - before, 'B loaded the document again').toBe(0);
        // the ledger is gone, so is the turn: B's changeset is stored
        expect(back.types()).toContain('ack');
    });
});

describe('RWP-A2 / 06 REQ-S206 point 2 (corrected): kept until the last send-away plus 2W, at the latest 2M + 3W after the last failure', () => {
    it("reviewer A's B1: M = 30 s, a chain of turns: kept past F + 2M + 2W (the old text's bound), within the last send-away + 2W and F + 2M + 3W", async () => {
        const Mx = 30_000;
        // SNAPSHOT_EVERY 1: every commit is snapshotted at once, so the release's flush stores nothing
        const { storage, visit, at, h } = world({ APPEND_RETRY_MAX_MS: Mx, APPEND_WAITER_MS: W, SNAPSHOT_EVERY: 1 });
        storage.appendsFail = true;
        at(0);
        await visit('A');
        at(2);
        await visit('B');
        at(4);
        await visit('C');
        storage.snapshotsFail = true;
        at(6);
        await visit('A'); // A's probe refused: the document's last failure (F); A waits for the turn
        const F = h.ledgers.get('doc')!.lastFailure;
        storage.snapshotsFail = false;
        storage.appendsFail = false;
        at(8);
        await visit('D'); // up
        expect(h.ledgers.get('doc')!.up).toBe(true);
        const r = await visit('R', { stay: true, token: 'reader' });
        at(64);
        await visit('B'); // gives the turn to A
        at(122);
        await visit('C'); // gives it to B
        const last = h.ledgers.get('doc')!.sentAwayAt;
        // the reader leaves 59 s later: `holdsBack` is still true, and the room is kept W from then
        at(181);
        await closeConn(r);
        await turn();
        const kept = h.kept.get('doc');
        expect(kept?.ms).toBe(W);
        expect(kept!.until).toBeGreaterThan(F + 2 * Mx + 2 * W);
        expect(kept!.until).toBeLessThanOrEqual(last + 2 * W);
        expect(kept!.until).toBeLessThanOrEqual(F + 2 * Mx + 3 * W);
    });

    it("reviewer A's B2 (kills MA1, the window W/2): default limits, a reader that stays W − 1 s after a cool-down's send-away keeps the room 2W − 1 s after it", async () => {
        const { storage, visit, at, h, clock } = world({ SNAPSHOT_EVERY: 1 });
        storage.appendsFail = true;
        at(0);
        await visit('A'); // refused: A cools down
        storage.appendsFail = false;
        at(2);
        await visit('D'); // up
        storage.appendsFail = true;
        at(4);
        await visit('A'); // refused again: a cool-down of 2 s
        storage.appendsFail = false;
        at(5);
        await visit('D'); // up
        const r = await visit('R', { stay: true, token: 'reader' });
        at(5.5);
        await visit('A'); // cooling: sent away
        const s = h.ledgers.get('doc')!.sentAwayAt;
        expect(s).toBe(clock.t);
        at(s / 1000 + 59);
        await closeConn(r);
        await turn();
        const kept = h.kept.get('doc');
        expect(kept).toBeDefined();
        expect(kept!.until - s).toBe(2 * W - 1000);
    });
});

/** A's p4 world: the hub's clock is the fake clock plus a skew, to step it back (REQ-S153) */
function coolWorld() {
    const clock = new FakeClock();
    const storage = new TestStorage();
    const skew = { ms: 0 };
    const now = () => clock.t + skew.ms;
    const hub = makeHub(storage, now);
    /** A fails (its cool-down: R); B is stored (up) and leaves; when `sendAway`, A comes back within its cool-down, is sent away, and leaves */
    async function coolDown(unit: string, sendAway = true): Promise<void> {
        const a = `a-${unit}`;
        const b = `b-${unit}`;
        storage.refuse.add(a);
        const a1 = connect(hub);
        await a1.send(hello(a, 1, 'A', unit));
        await turn();
        await a1.send(submit(1, 0, 0, 'a1'));
        await turn();
        expect(a1.types()).toContain('error:UNAVAILABLE');
        await closeConn(a1);
        storage.refuse.delete(a);
        clock.advance(100);
        const b1 = connect(hub);
        await b1.send(hello(b, 1, 'B', unit));
        await b1.send(submit(1, 0, 1, 'b1'));
        await turn();
        expect(b1.types()).toContain('ack');
        await closeConn(b1);
        await turn();
        expect(internals(hub).rooms.has(unit)).toBe(false);
        if (!sendAway) return;
        clock.advance(400);
        const a2 = connect(hub);
        await a2.send(hello(a, 2, 'A', unit));
        await a2.send(submit(1, 0, 0, 'a1'));
        await turn();
        expect(a2.types()).toContain('error:UNAVAILABLE');
        await closeConn(a2);
        await turn();
    }
    return { clock, storage, skew, hub, now, coolDown };
}

describe('RWP-A4 / 06 REQ-S206: killers for reviewer A\'s mutants MA2, MA7, MA10, MA13', () => {
    it("reviewer A's K1 (kills MA13): a room kept for W, then the clock steps back: kept W from now, not M (REQ-S206 point 3)", async () => {
        const w = coolWorld();
        await w.coolDown('doc');
        expect(internals(w.hub).kept.get('doc')?.until).toBe(w.now() + W);
        w.skew.ms = -1_000_000;
        // the next hello (another document) looks at the kept rooms
        const o = connect(w.hub);
        await o.send(hello('o', 1, 'O', 'other'));
        await turn();
        const k = internals(w.hub).kept.get('doc');
        expect(k).toBeDefined();
        expect(k!.until - w.now(), `kept ${k!.until - w.now()} ms from now (M is ${M})`).toBeLessThanOrEqual(W);
    });

    it("reviewer A's K2 (kills MA10): the clock steps back, nobody was ever sent away: the room of the up document is unloaded at the release", async () => {
        const w = coolWorld();
        await w.coolDown('doc', false);
        w.skew.ms = -1_000_000;
        const b = connect(w.hub);
        await b.send(hello('b-doc', 2, 'B', 'doc'));
        await turn();
        expect(b.types()).toContain('welcome');
        await closeConn(b);
        await turn();
        expect(internals(w.hub).kept.has('doc'), 'kept though nobody was sent away').toBe(false);
        expect(internals(w.hub).rooms.has('doc')).toBe(false);
    });

    it("reviewer A's K3 (kills MA7): 65 documents up, each with a writer sent away: 64 kept for W, the 65th unloaded", async () => {
        const w = coolWorld();
        for (let i = 0; i < 65; i++) await w.coolDown(`d${i}`);
        expect(internals(w.hub).kept.size).toBe(64);
        expect(internals(w.hub).rooms.has('d64')).toBe(false);
        expect([...internals(w.hub).kept.values()].every((k) => k.ms === W)).toBe(true);
    });

    it('MA2: a changeset the full ledger sends away (REQ-S154) on an up document counts as sent away: its room is kept for W', async () => {
        const w = coolWorld();
        // one real failure makes the ledger; the rest of it (APPEND_LEDGER_SIZE records of identities holding one each, none
        // expired, none refused and told) through the ledger's own `failed`, as the room calls it
        w.storage.refuse.add('f');
        const f = connect(w.hub);
        await f.send(hello('f', 1, 'F'));
        await turn();
        await f.send(submit(1, 0, 0, 'f1'));
        await turn();
        expect(f.types()).toContain('error:UNAVAILABLE');
        await closeConn(f);
        const ledger = internals(w.hub).ledgers.get('doc')!;
        for (let i = 1; i < 1024; i++) ledger.failed(`c${i}`, 1, false, `id${i}`);
        // a snapshot stored is a store: the document is up, the records stay (none expired)
        ledger.snapshot('stored');
        expect(ledger.up).toBe(true);
        expect(ledger.holdsBack()).toBe(false);
        w.clock.advance(1000);
        // X never failed and holds no record: no record may go, and none may be taken from an identity holding one
        const x = connect(w.hub);
        await x.send(hello('x', 1, 'X'));
        await turn();
        expect(x.types()).toContain('welcome');
        const rev = Number(x.last('welcome')!.rev);
        await x.send(submit(1, rev, 1, 'x1'));
        await turn();
        expect(x.types()).toContain('error:UNAVAILABLE');
        await closeConn(x);
        await turn();
        const k = internals(w.hub).kept.get('doc');
        expect(k, 'the room of the writer the full ledger sent away is kept').toBeDefined();
        expect(k!.ms).toBe(W);
    });
});
