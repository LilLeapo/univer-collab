/**
 * Round 20 of the protocol review (docs/reviews/2026-12-13-r20-triage-protocol.md), the room:
 * - R20P-A1 (the user's decision: per-identity fair queueing; 06 REQ-S181, REQ-S33, REQ-S168 point 3; 10 LIM-181): of one
 *   identity (`identity.user`) at most one changeset is in the room's queue. Its further changesets are held outside the
 *   queue, in the order they came, and the next goes in at the end of the queue once the one ahead is done, whatever
 *   became of it (stored, rejected, sent away, refused, the room stopped, its connection gone, an unexpected error). So a
 *   `hello` waits for at most one changeset of each identity, not for every changeset one identity keeps sending from
 *   many connections (reviewer A's a7-busy: c connections of one identity that never fails, each sending again on every
 *   ack, kept c appends ahead of every hello: once c × L_j > ACK_TIMEOUT_MS nobody else was ever welcomed).
 *   A `join` is not held (10 LIM-185: a welcome per connection, as before). The worlds are in hub.worlds.r20.test.ts; the hub's side (frames of one connection in order, anonymous writers one
 *   identity, REQ-S40's bounds on what waits behind a held changeset) in hub.r20.test.ts.
 */
import type { ClientMessage, Entry, ServerMessage } from '@univer-collab/protocol';
import type { AppendGuard, Connection, Identity, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

interface Conn extends Connection {
    name: string;
    sent: ServerMessage[];
    closed: boolean;
    all: <T extends ServerMessage['type']>(type: T) => Extract<ServerMessage, { type: T }>[];
}

/** what happened, in order, across every connection and the storage */
const log: string[] = [];

function conn(name: string): Conn {
    const c: Conn = {
        name,
        sent: [],
        closed: false,
        send: (m) => {
            if (c.closed) return;
            c.sent.push(m);
            if (m.type === 'welcome' || m.type === 'ack' || m.type === 'reject' || m.type === 'error' || m.type === 'pong') log.push(`${name} ${m.type}${'rev' in m && m.rev !== undefined ? ` ${m.rev}` : ''}`);
            if (m.type === 'presence' && !m.leave && m.state) log.push(`${name} hears ${m.client}'s presence`);
        },
        close: () => {
            c.closed = true;
        },
        all: (type) => c.sent.filter((m) => m.type === type) as never,
    };
    return c;
}

/** A storage whose appends each wait until `release` lets the oldest go; `refuse`: the clients whose appends fail */
class Gate extends MemoryStorage {
    readonly refuse = new Set<string>();
    private readonly waiting: (() => void)[] = [];
    open = false;
    override async append(unit: string, entry: Entry) {
        log.push(`append ${entry.client}:${entry.seq}`);
        if (!this.open) await new Promise<void>((r) => this.waiting.push(r));
        if (this.refuse.has(entry.client)) throw new Error('refused');
        return super.append(unit, entry);
    }
    get inFlight(): number {
        return this.waiting.length;
    }
    release(): void {
        this.waiting.shift()?.();
    }
}

const U: Identity = { user: 'u', role: 'writer' };
const V: Identity = { user: 'v', role: 'writer' };
const READER: Identity = { user: 'r', role: 'reader' };
let number = 0;
const hello = (key: string): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: ++number });
const change = (seq: number, base: number, text: string): Extract<ClientMessage, { type: 'submit' }> => ({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] });
/** a few turns of the event loop: whatever can run without the storage runs */
const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
};
/** a promise's state, without waiting for it */
function track(p: Promise<unknown>): { done: boolean } {
    const s = { done: false };
    void p.then(() => (s.done = true));
    return s;
}

async function world(opts: RoomOptions = {}) {
    log.length = 0;
    const storage = new Gate();
    storage.open = true;
    const room = await Room.create('doc', storage, book(1, 4, 4), { clientId: (k) => k, ...opts });
    // (none before round 20: an empty map, so that the old code fails on what it does, not on this)
    const turns = (room as unknown as { turns?: Map<string, unknown[]> }).turns ?? new Map<string, unknown[]>();
    const join = async (name: string, identity: Identity) => {
        const c = conn(name);
        await room.join(c, hello(name), identity);
        return c;
    };
    return { storage, room, turns, join };
}

describe('R20P-A1 / 06 REQ-S181: of one identity, one changeset in the queue at a time', () => {
    it("three connections of u and one of v, all sent while u's first append is in flight: v's is stored second, u's others after it in the order they came", async () => {
        const { storage, room, turns, join } = await world();
        const [a1, a2, a3] = [await join('A1', U), await join('A2', U), await join('A3', U)];
        const b = await join('B', V);
        storage.open = false;
        log.length = 0;
        const sent = [room.receive(a1, change(1, 0, 'a1')), room.receive(a2, change(1, 0, 'a2')), room.receive(a3, change(1, 0, 'a3')), room.receive(b, change(1, 0, 'b'))];
        await settle();
        expect(log).toEqual(['append A1:1']);
        storage.release();
        await settle();
        // v's is next, not u's second
        expect(log.filter((x) => x.startsWith('append'))).toEqual(['append A1:1', 'append B:1']);
        // one of each identity in the queue: v's in flight, u's in the queue; u's third held outside it
        expect(turns.get('u')?.length).toBe(1);
        expect(turns.get('v')).toEqual([]);
        for (let i = 0; i < 3; i++) {
            storage.release();
            await settle();
        }
        await Promise.all(sent);
        expect(log.filter((x) => x.startsWith('append'))).toEqual(['append A1:1', 'append B:1', 'append A2:1', 'append A3:1']);
        expect([a1, b, a2, a3].map((c) => c.all('ack').map((m) => m.rev))).toEqual([[1], [2], [3], [4]]);
        expect(turns.size).toBe(0);
        // the turn is free again: u's next changeset goes into the queue at once
        storage.open = true;
        await room.receive(a1, change(2, 4, 'again'));
        expect(a1.all('ack').map((m) => m.rev)).toEqual([1, 5]);
        expect(turns.size).toBe(0);
    });

    it('a hello waits only for what is in the queue when it comes: a reader and a writer of another identity are welcomed at revision 1 while u has four more changesets held', async () => {
        const { storage, room, turns, join } = await world();
        const as = [];
        for (let i = 0; i < 5; i++) as.push(await join(`A${i}`, U));
        storage.open = false;
        log.length = 0;
        const sent = as.map((a, i) => room.receive(a, change(1, 0, `a${i}`)));
        await settle();
        const reader = conn('R');
        const writer = conn('W');
        const joins = [room.join(reader, hello('R'), READER), room.join(writer, hello('W'), V)];
        await settle();
        storage.release();
        await settle();
        // the hellos came after u's first changeset and before u's second went into the queue
        expect(log).toEqual(['append A0:1', 'A0 ack 1', 'R welcome 1', 'W welcome 1', 'append A1:1']);
        expect(turns.get('u')?.length).toBe(3);
        expect(reader.all('welcome')[0]?.rev).toBe(1);
        expect(writer.all('welcome')[0]?.rev).toBe(1);
        storage.open = true;
        for (let i = 0; i < 4; i++) storage.release();
        await Promise.all([...sent, ...joins]);
        expect(as.map((a) => a.all('ack')[0]?.rev)).toEqual([1, 2, 3, 4, 5]);
        expect(turns.size).toBe(0);
    });

    it('a held changeset goes in at the end of the queue, behind every task queued while it waited (joins, another identity\'s changeset, a leave)', async () => {
        const { storage, room, join } = await world();
        const a1 = await join('A1', U);
        const a2 = await join('A2', U);
        const b = await join('B', V);
        const gone = await join('G', V);
        storage.open = false;
        log.length = 0;
        const sent = [room.receive(a1, change(1, 0, 'a1')), room.receive(a2, change(1, 0, 'a2'))];
        await settle();
        const c = conn('C');
        const rest = [room.join(c, hello('C'), READER), room.receive(b, change(1, 0, 'b')), room.leave(gone)];
        await settle();
        storage.open = true;
        storage.release();
        await Promise.all([...sent, ...rest]);
        expect(log.filter((x) => !x.includes('hears'))).toEqual(['append A1:1', 'A1 ack 1', 'C welcome 1', 'append B:1', 'B ack 2', 'append A2:1', 'A2 ack 3']);
    });

    it('presence and ping are not held: a presence of u\'s other connection goes before u\'s held changeset (per connection, the hub keeps the order: hub.r20.test.ts)', async () => {
        const { storage, room, turns, join } = await world();
        const a1 = await join('A1', U);
        const a2 = await join('A2', U);
        const a3 = await join('A3', U);
        const b = await join('B', V);
        storage.open = false;
        log.length = 0;
        const sent = [room.receive(a1, change(1, 0, 'a1')), room.receive(a2, change(1, 0, 'a2'))];
        await settle();
        const quick = [room.receive(a3, { type: 'presence', state: { at: 'A1' } }), room.receive(a3, { type: 'ping', t: 1 })];
        await settle();
        storage.release();
        await settle();
        expect(turns.get('u')).toEqual([]);
        storage.open = true;
        storage.release();
        await Promise.all([...sent, ...quick]);
        expect(log.filter((x) => x.startsWith('append') || x.startsWith('A3') || x.startsWith('B'))).toEqual(['append A1:1', "B hears A3's presence", 'A3 pong', 'append A2:1']);
        expect(b.all('op').map((m) => m.rev)).toEqual([1, 2]);
    });

    it('a changeset of a connection that is no member when it comes holds no turn: it is queued as before, and ignored in its turn', async () => {
        const { storage, room, turns, join } = await world();
        const a1 = await join('A1', U);
        const stranger = conn('X');
        storage.open = false;
        log.length = 0;
        const sent = [room.receive(a1, change(1, 0, 'a1')), room.receive(stranger, change(1, 0, 'x'))];
        await settle();
        expect([...turns.keys()]).toEqual(['u']);
        storage.open = true;
        storage.release();
        await Promise.all(sent);
        expect(log).toEqual(['append A1:1', 'A1 ack 1']);
        expect(stranger.sent).toEqual([]);
    });
});

describe('R20P-A1 / 06 REQ-S181: a held changeset waits for ever for nothing', () => {
    /**
     * u's first changeset (from A1) waits in the queue behind B's append (identity v) in flight; A2's is held. Then what
     * `ahead` makes of A1's: A2's must go in and be stored (or, when the room stopped, be ignored), every receive settle
     * and nothing be left held
     */
    const CASES: { name: string; ahead: (x: { room: Room; storage: Gate; a1: Conn; plan: Map<string, ReturnType<AppendGuard['verdict']>> }) => Promise<Extract<ClientMessage, { type: 'submit' }>> | Extract<ClientMessage, { type: 'submit' }>; stops?: boolean; want: string }[] = [
        { name: 'stored', ahead: () => change(1, 1, 'a1'), want: 'A1 ack 2' },
        { name: 'rejected (its base is ahead of the server)', ahead: () => change(1, 9, 'a1'), want: 'A1 reject' },
        { name: 'sent away (the ledger says wait)', ahead: ({ plan }) => (plan.set('A1', 'wait'), change(1, 1, 'a1')), want: 'A1 error' },
        { name: 'refused (the ledger says refuse: UNSTORABLE)', ahead: ({ plan }) => (plan.set('A1', 'refuse'), change(1, 1, 'a1')), want: 'A1 reject' },
        { name: 'its append failed (the room stops)', ahead: ({ storage }) => (storage.refuse.add('A1'), change(1, 1, 'a1')), stops: true, want: 'A1 error' },
        {
            name: 'its connection left before its turn',
            ahead: ({ room, a1 }) => {
                void room.leave(a1);
                return change(1, 1, 'a1');
            },
            want: '',
        },
        {
            name: 'its connection was replaced before its turn',
            ahead: ({ room }) => {
                void room.join(conn('A1 again'), hello('A1'), U);
                return change(1, 1, 'a1');
            },
            want: 'A1 error',
        },
        {
            name: 'an unexpected error (the room stops)',
            ahead: ({ room }) => {
                const inside = room as unknown as { submit: (m: { client: string }, msg: unknown) => Promise<void> };
                const real = inside.submit.bind(room);
                inside.submit = async (m, msg) => {
                    if (m.client === 'A1') throw new Error('unexpected');
                    return real(m, msg);
                };
                return change(1, 1, 'a1');
            },
            stops: true,
            want: '',
        },
    ];
    for (const c of CASES) {
        it(`the one ahead ${c.name}`, async () => {
            const plan = new Map<string, ReturnType<AppendGuard['verdict']>>();
            const guard: AppendGuard = { verdict: (client) => plan.get(client) ?? 'go', failed: () => {}, stored: () => {}, snapshot: () => {} };
            const { storage, room, turns, join } = await world({ appendGuard: guard });
            const a1 = await join('A1', U);
            const a2 = await join('A2', U);
            const b = await join('B', V);
            storage.open = false;
            log.length = 0;
            const first = track(room.receive(b, change(1, 0, 'b')));
            await settle();
            const msg = await c.ahead({ room, storage, a1, plan });
            const ahead = track(room.receive(a1, msg));
            const held = track(room.receive(a2, change(1, 1, 'a2')));
            await settle();
            expect(turns.get('u')?.length).toBe(1);
            storage.open = true;
            storage.release();
            await settle();
            expect([first.done, ahead.done, held.done]).toEqual([true, true, true]);
            expect(turns.size).toBe(0);
            if (c.want) expect(log.filter((x) => x.startsWith('A1 ') && !x.includes('hears'))[0]?.startsWith(c.want)).toBe(true);
            if (c.stops) {
                expect(room.dead).toBe(true);
                expect(log.filter((x) => x.startsWith('append A2'))).toEqual([]);
            } else {
                expect(room.dead).toBe(false);
                expect(a2.all('ack').map((m) => m.seq)).toEqual([1]);
            }
        });
    }

    it('close() while changesets are held: none of them is stored after it, every receive settles, nothing is left held', async () => {
        const { storage, room, turns, join } = await world();
        const as = [await join('A1', U), await join('A2', U), await join('A3', U)];
        storage.open = false;
        log.length = 0;
        const sent = as.map((a, i) => track(room.receive(a, change(1, 0, `a${i}`))));
        await settle();
        const closed = track(room.close());
        storage.open = true;
        storage.release();
        await settle();
        expect([...sent.map((s) => s.done), closed.done]).toEqual([true, true, true, true]);
        expect(log.filter((x) => x.startsWith('append'))).toEqual(['append A1:1']);
        expect(turns.size).toBe(0);
    });

    it('idle() resolves once the held changesets are handled too', async () => {
        const { storage, room, join } = await world();
        const as = [await join('A1', U), await join('A2', U), await join('A3', U)];
        storage.open = false;
        for (const [i, a] of as.entries()) void room.receive(a, change(1, 0, `a${i}`));
        await settle();
        const idle = room.idle();
        storage.open = true;
        storage.release();
        await idle;
        expect(as.map((a) => a.all('ack').length)).toEqual([1, 1, 1]);
    });
});
