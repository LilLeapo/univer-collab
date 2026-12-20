/**
 * Round 17 of the protocol review (docs/reviews/2026-12-12-r17-triage-protocol.md), the hub and the room; the property is
 * `hub.slow.r17.test.ts`, these are its parts:
 * - R17P-A1 (06 REQ-S179): a writer whose `join` waits in the room's queue when a failed append stops the room is
 *   disconnected by the stop as much as a member is, and is waiting for the document's turn (REQ-S177);
 * - R17P-A1, A's QA4 (06 REQ-S180): while a room of the document waits for its storage (a load, a create, an append, a
 *   snapshot), the time a writer waiting for the turn has to come back (APPEND_WAITER_MS) does not run;
 * - R17P-A2 (06 REQ-S154 point 1): the room hands the verdict's refusal number back with `told` (the ledger's side is in
 *   `hub.r16.test.ts`, "R16P-A4");
 * - A's doubts: QA1 (REQ-S71 (1): a changeset's own wait and its identity's cool-down end together), QA2 (a periodic
 *   snapshot refused with the mark cools nobody down, 10 LIM-30 (6)), QA3 (a member whose connection was given up, its
 *   `closed` queued behind the append, is registered at the stop).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Connection, Identity, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../src/index';

const M = LIMITS.APPEND_RETRY_MAX_MS;
const R = LIMITS.APPEND_RETRY_MS;
const W = LIMITS.APPEND_WAITER_MS;
const S = 1000;

type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
interface Guard {
    verdict(c: string, s: number, who?: string, out?: { refusal?: number }): Verdict;
    failed(c: string, s: number, r: boolean, who?: string): void;
    stored(c: string, s: number, who?: string): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
    told?(c: string, s: number, refusal?: number): void;
    away?(who: string, stop?: boolean): void;
    busy?(on: boolean): void;
}
interface Ledger {
    up: boolean;
    waiters: Map<string, number>;
    tried: Map<string, { n: number; failed: boolean; stops: number; stopAt: number }>;
}
interface HubInside {
    ledgers: Map<string, Ledger>;
    roomOptions(unit: string): RoomOptions & { appendGuard: Guard };
}

/** the cool-down after the n-th failed append of an identity since it was quiet (REQ-S176) */
const cool = (n: number) => Math.min(M, R * 2 ** (n - 1));

/** a storage call held until the test settles it (`release`: stored or loaded; `refuse`: refused) */
class Held {
    readonly promise: Promise<void>;
    release!: () => void;
    refuse!: (e: Error) => void;
    constructor() {
        this.promise = new Promise<void>((resolve, reject) => {
            this.release = resolve;
            this.refuse = reject;
        });
    }
}

const helloOf = (key: string, conn: number, token: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn, token });
const submitOf = (seq: number, base: number) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(`v${seq}`) })] });

interface Frame {
    type: string;
    code?: string;
    seq?: number;
    msg?: string;
}

/**
 * a hub of authenticated writers (token: the user; `r:<user>` a reader) on a memory storage; `rules` says, for a call,
 * whether it is refused (an append), or held until the test settles it
 */
function world(rules: { append?: (e: Entry) => 'ok' | 'refuse' | 'reload' | Held; load?: () => Held | undefined; snapshot?: () => 'ok' | 'reload' } = {}, room: RoomOptions = {}) {
    const clock = { t: 0 };
    const storage = new MemoryStorage();
    const append = storage.append.bind(storage);
    const load = storage.load.bind(storage);
    const save = storage.saveSnapshot.bind(storage);
    storage.append = async (unit, entry) => {
        const r = rules.append?.(entry) ?? 'ok';
        if (r === 'refuse') throw new Error(`append of ${entry.client} refused`);
        if (r === 'reload') throw Object.assign(new Error(`append of ${entry.client} refused; load again`), { reload: true });
        if (r instanceof Held) await r.promise;
        return append(unit, entry);
    };
    storage.load = async (unit) => {
        const h = rules.load?.();
        if (h) await h.promise;
        return load(unit);
    };
    storage.saveSnapshot = async (unit, s) => {
        if (rules.snapshot?.() === 'reload') throw Object.assign(new Error('snapshot refused; load again'), { reload: true });
        return save(unit, s);
    };
    const hub = new Hub({
        storage,
        create: () => book(1, 2, 2),
        now: () => clock.t,
        onError: () => {},
        authenticate: (token) => (token === undefined ? null : token.startsWith('r:') ? { user: token.slice(2), role: 'reader' } : { user: token, role: 'writer' }),
        room: { clientId: (k: string) => k, ...room },
    });
    const H = hub as unknown as HubInside;
    let conns = 0;
    /** a connection; nothing waits for the hub to be idle (a room waiting for a held call never is) */
    const connect = (token: string, key: string) => {
        const c = { frames: [] as Frame[], closed: false, peer: null as unknown as ReturnType<Hub['accept']> };
        c.peer = hub.accept({
            send: (raw) => void c.frames.push(JSON.parse(raw) as Frame),
            close: () => {
                if (c.closed) return;
                c.closed = true;
                void c.peer.closed();
            },
        });
        return {
            c,
            hello: () => void c.peer.message(helloOf(key, ++conns, token)),
            submit: (seq: number, base = 0) => void c.peer.message(submitOf(seq, base)),
            welcomed: () => c.frames.some((f) => f.type === 'welcome'),
            acked: (seq: number) => c.frames.some((f) => f.type === 'ack' && f.seq === seq),
            sentAway: () => c.frames.some((f) => f.type === 'error' && f.msg === 'this changeset could not be stored; try again later'),
            /** the transport is gone (a session that gave the connection up) */
            gone: () => {
                c.closed = true;
                void c.peer.closed();
            },
        };
    };
    return { clock, hub, H, connect, ledger: () => H.ledgers.get('doc')!, guard: () => H.roomOptions('doc').appendGuard };
}

/** let every step that can go on go on (a held call stays held) */
async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
}

/** X's first failed append: the room stops; nobody is waiting yet (REQ-S177: X had not failed here before) */
async function firstFailure(w: ReturnType<typeof world>) {
    const x = w.connect('x', 'X1');
    x.hello();
    await settle();
    x.submit(1);
    await settle();
    expect(x.c.closed).toBe(true);
    expect([...w.ledger().waiters.keys()]).toEqual([]);
}

describe("R17P-A1 / 06 REQ-S179: a writer whose join waits in the queue at a stop is waiting for the document's turn", () => {
    it("A's case: H's hello waits behind X's append in flight (a slow refusal); X fails again, the room stops: H is waiting, the reader is not; X yields to H", async () => {
        let held: Held | null = null;
        const w = world({ append: (e) => (e.client.startsWith('X') ? (held ?? 'refuse') : 'ok') });
        await firstFailure(w);
        // after its cool-down X comes again; its append is in flight
        w.clock.t += cool(1);
        held = new Held();
        const x = w.connect('x', 'X1');
        x.hello();
        await settle();
        x.submit(2);
        await settle();
        // H (a writer) and Q (a reader) say hello meanwhile: their joins wait in the queue
        const h = w.connect('h', 'H1');
        const q = w.connect('r:q', 'Q1');
        h.hello();
        q.hello();
        await settle();
        expect([h.welcomed(), q.welcomed()]).toEqual([false, false]);
        // the refusal comes back (120 s later in A's case): the room stops
        w.clock.t += 120 * S;
        held.refuse(new Error('append of X1 refused'));
        await settle();
        expect(h.c.closed).toBe(true);
        expect([...w.ledger().waiters.keys()].sort()).toEqual(['h', 'x']);
        // X comes back after its cool-down, first: the turn is H's; X is sent away, nothing stops
        held = null;
        w.clock.t += cool(2);
        const x2 = w.connect('x', 'X1');
        x2.hello();
        await settle();
        x2.submit(3);
        await settle();
        expect(x2.sentAway()).toBe(true);
        // H comes back within APPEND_WAITER_MS: stored
        w.clock.t += 5 * S;
        const h2 = w.connect('h', 'H1');
        h2.hello();
        await settle();
        h2.submit(1);
        await settle();
        expect(h2.acked(1)).toBe(true);
    });

    it('a queued join at the stop of a first failed append registers nobody (LIM-147), as a member does not', async () => {
        const held = new Held();
        const w = world({ append: (e) => (e.client.startsWith('X') ? held : 'ok') });
        const x = w.connect('x', 'X1');
        x.hello();
        await settle();
        x.submit(1);
        await settle();
        const h = w.connect('h', 'H1');
        h.hello();
        await settle();
        held.refuse(new Error('append of X1 refused'));
        await settle();
        expect(h.c.closed).toBe(true);
        expect([...w.ledger().waiters.keys()]).toEqual([]);
    });

    it('counted per join (the room alone, whose caller may queue a leave right after a join): one join of an identity served and left while another still waits, the stop registers it', async () => {
        const away: string[] = [];
        const guard = { verdict: () => 'go' as const, failed: () => {}, stored: () => {}, snapshot: () => {}, away: (who: string) => void away.push(who) };
        const storage = new MemoryStorage();
        const append = storage.append.bind(storage);
        const y = new Held();
        const x = new Held();
        storage.append = async (unit, entry) => {
            await (entry.client === 'Y' ? y : x).promise;
            return append(unit, entry);
        };
        const room = await Room.create('u', storage, book(1, 2, 2), { clientId: (k: string) => k, appendGuard: guard } as RoomOptions);
        const conn = (): Connection => ({ send: () => {}, close: () => {} });
        const hello = (key: string, n: number) => ({ type: 'hello' as const, v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'u', key, conn: n });
        const submit = (seq: number) => ({ type: 'submit' as const, seq, base: 0, ops: [setCell(0, 0, { c: v(`v${seq}`) })] });
        const [cy, cx, h1, h2] = [conn(), conn(), conn(), conn()];
        await room.join(cy, hello('Y', 1), { user: 'y', role: 'writer' });
        await room.join(cx, hello('X', 1), { user: 'x', role: 'writer' });
        // queued behind Y's append in flight: H joins on H1 and leaves, X's changeset, H joins on H2
        const done = [room.receive(cy, submit(1)), room.join(h1, hello('H1', 1), { user: 'h', role: 'writer' }), room.leave(h1), room.receive(cx, submit(1)), room.join(h2, hello('H2', 1), { user: 'h', role: 'writer' })];
        await settle();
        y.release();
        await settle();
        x.refuse(new Error('append of X refused'));
        await Promise.all(done);
        expect(away.sort()).toEqual(['h', 'x', 'y']);
    });
});

describe("R17P-A1, A's QA4 / 06 REQ-S180: while the document waits for its storage, a writer waiting for the turn loses no time", () => {
    /** X failed twice (the second time H was connected): H is waiting from `at` */
    const waiting = () => {
        const w = world();
        const g = w.guard();
        g.verdict('X1', 1, 'x');
        g.failed('X1', 1, false, 'x');
        w.clock.t += cool(1);
        g.verdict('X1', 2, 'x');
        g.failed('X1', 2, false, 'x');
        g.away!('h', true);
        g.away!('x', true);
        const at = w.clock.t;
        expect(w.ledger().waiters.get('h')).toBe(at);
        w.clock.t += cool(2);
        return { w, g, at };
    };

    it('a call that takes longer than APPEND_WAITER_MS: H is waiting from as much later; X yields to it until then', () => {
        const { w, g, at } = waiting();
        g.busy!(true);
        w.clock.t += 90 * S;
        // while the call is in flight H's time stands still
        expect(g.verdict('X1', 3, 'x')).toBe('wait');
        g.busy!(false);
        const moved = at + 90 * S;
        expect(w.ledger().waiters.get('h')).toBe(moved);
        w.clock.t = moved + W - 1;
        expect(g.verdict('X1', 3, 'x')).toBe('wait');
        w.clock.t = moved + W;
        expect(g.verdict('X1', 3, 'x')).not.toBe('wait');
    });

    it('calls that overlap: the time from the first one called to the last one settled, once', () => {
        const { w, g, at } = waiting();
        g.busy!(true);
        w.clock.t += 10 * S;
        g.busy!(true);
        w.clock.t += 40 * S;
        g.busy!(false);
        expect(w.ledger().waiters.get('h')).toBe(at);
        w.clock.t += 40 * S;
        g.busy!(false);
        expect(w.ledger().waiters.get('h')).toBe(at + 90 * S);
        // a settlement the ledger did not see begin changes nothing
        g.busy!(false);
        expect(w.ledger().waiters.get('h')).toBe(at + 90 * S);
    });

    it('the turn still ends 2M + APPEND_WAITER_MS after the last failure, however long the storage takes', () => {
        const { w, g } = waiting();
        const failedAt = w.ledger().tried.get('x')!.stopAt;
        g.busy!(true);
        w.clock.t = failedAt + 2 * M + W + 1;
        expect(g.verdict('X1', 3, 'x')).not.toBe('wait');
    });

    it("A's QA4 at the hub: after X's second stop the next load takes 90 s; X's changeset, served first, waits for H's turn; H's is stored", async () => {
        let loading: Held | null = null;
        const w = world({ append: (e) => (e.client.startsWith('X') ? 'refuse' : 'ok'), load: () => loading ?? undefined });
        await firstFailure(w);
        w.clock.t += cool(1);
        const h = w.connect('h', 'H1');
        h.hello();
        const x = w.connect('x', 'X1');
        x.hello();
        await settle();
        x.submit(2);
        await settle();
        expect([...w.ledger().waiters.keys()].sort()).toEqual(['h', 'x']);
        // both come back at once; the load takes 90 s
        loading = new Held();
        w.clock.t += cool(2);
        const x2 = w.connect('x', 'X1');
        x2.hello();
        x2.submit(3);
        const h2 = w.connect('h', 'H1');
        h2.hello();
        await settle();
        w.clock.t += 90 * S;
        const held = loading;
        loading = null;
        held.release();
        await settle();
        expect(x2.sentAway()).toBe(true);
        h2.submit(1);
        await settle();
        expect(h2.acked(1)).toBe(true);
    });

    it("another writer's append that takes 90 s: X's changeset, queued behind it, waits for H's turn; H's is stored", async () => {
        let slow: Held | null = null;
        const w = world({ append: (e) => (e.client.startsWith('X') ? 'refuse' : e.client.startsWith('Y') && slow ? slow : 'ok') });
        await firstFailure(w);
        w.clock.t += cool(1);
        const h = w.connect('h', 'H1');
        h.hello();
        const x = w.connect('x', 'X1');
        x.hello();
        await settle();
        x.submit(2);
        await settle();
        expect([...w.ledger().waiters.keys()].sort()).toEqual(['h', 'x']);
        // Y's append is in flight for 90 s; X's changeset waits behind it
        w.clock.t += cool(2);
        slow = new Held();
        const y = w.connect('y', 'Y1');
        y.hello();
        await settle();
        y.submit(1);
        await settle();
        const x2 = w.connect('x', 'X1');
        x2.hello();
        x2.submit(3);
        await settle();
        w.clock.t += 90 * S;
        slow.release();
        slow = null;
        await settle();
        expect(y.acked(1)).toBe(true);
        expect(x2.sentAway()).toBe(true);
        const h2 = w.connect('h', 'H1');
        h2.hello();
        await settle();
        h2.submit(1, 1);
        await settle();
        expect(h2.acked(1)).toBe(true);
    });

    it('once every call has settled, the time runs again (the room tells the ledger, mutant S217): H, who never comes back, is waited for APPEND_WAITER_MS and no longer', async () => {
        const w = world({ append: (e) => (e.client.startsWith('X') ? 'refuse' : 'ok') });
        await firstFailure(w);
        w.clock.t += cool(1);
        const h = w.connect('h', 'H1');
        h.hello();
        const x = w.connect('x', 'X1');
        x.hello();
        await settle();
        x.submit(2);
        await settle();
        expect([...w.ledger().waiters.keys()].sort()).toEqual(['h', 'x']);
        // H does not come back; the loads after the stops settled at once
        w.clock.t += cool(2);
        const x2 = w.connect('x', 'X1');
        x2.hello();
        await settle();
        x2.submit(3);
        await settle();
        expect(x2.sentAway(), 'within APPEND_WAITER_MS of the stop, X yields to H').toBe(true);
        w.clock.t += W;
        const x3 = w.connect('x', 'X1');
        x3.hello();
        await settle();
        x3.submit(4);
        await settle();
        expect(x3.sentAway(), 'H did not come back within APPEND_WAITER_MS: X is tried').toBe(false);
        expect([...w.ledger().waiters.keys()]).not.toContain('h');
    });

    it('the clock steps back while a call is in flight (REQ-S153): the time from when it began, as the ledger caught up, still stands still', () => {
        const { w, g } = waiting();
        g.busy!(true);
        w.clock.t -= 60 * 60 * S;
        // the ledger reads the clock: every stamp later than the reading is taken as it (X's stop too: it cools down
        // again), the call's beginning too
        expect(g.verdict('X1', 3, 'x')).toBe('wait');
        w.clock.t += 90 * S;
        g.busy!(false);
        expect(g.verdict('X1', 3, 'x')).toBe('wait');
    });
});

describe('R17P-A2 / 06 REQ-S154 point 1: the room hands the refusal number back', () => {
    /** a room whose guard refuses every changeset with refusal number 7, and a member whose `send` answers `answer` */
    async function roomWith(answer: unknown) {
        const told: unknown[][] = [];
        const guard = {
            verdict: (_c: string, _s: number, _w?: string, out?: { refusal?: number }) => {
                if (out) out.refusal = 7;
                return 'refuse' as const;
            },
            failed: () => {},
            stored: () => {},
            snapshot: () => {},
            told: (...a: unknown[]) => void told.push(a),
        };
        const room = (await Room.create('u', new MemoryStorage(), book(1, 2, 2), { clientId: (k: string) => k, appendGuard: guard } as RoomOptions))!;
        const conn: Connection = { send: () => answer as undefined, close: () => {} };
        await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'u', key: 'A', conn: 1 }, { user: 'a', role: 'writer' } as Identity);
        await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('a') })] });
        await settle();
        return told;
    }

    it('with a send that answers at once, and with one whose promise is fulfilled', async () => {
        expect(await roomWith(undefined)).toEqual([['A', 1, 7]]);
        expect(await roomWith(Promise.resolve(true))).toEqual([['A', 1, 7]]);
    });
});

describe("A's doubts", () => {
    it("QA1 (REQ-S71 (1)): before each further try of a changeset the storage keeps refusing, its own wait and its identity's cool-down end together; the refusal is not held", () => {
        const w = world();
        const g = w.guard();
        expect(g.verdict('A1', 1, 'a')).toBe('go');
        g.failed('A1', 1, false, 'a');
        for (const i of [1, 2]) {
            const at = w.clock.t;
            // the i-th failure: the changeset waits R × 2^(i − 1), and so long its identity cools down (the same stamp)
            w.clock.t = at + R * 2 ** (i - 1) - 1;
            expect(g.verdict('A1', 1, 'a')).toBe('wait');
            w.clock.t = at + R * 2 ** (i - 1);
            const tried = g.verdict('A1', 1, 'a');
            expect(['go', 'probe']).toContain(tried);
            // the probe's snapshot is stored: the failure after it is a strike
            if (tried === 'probe') g.snapshot('stored', true);
            g.failed('A1', 1, false, 'a');
        }
        // MAX − 1 strikes: refused at once, though the identity cools down 4R
        expect(g.verdict('A1', 1, 'a')).toBe('refuse');
    });

    it('QA2 (10 LIM-30 (6)): a periodic snapshot refused with the mark stops the room, and cools nobody down: the committer is tried again at once', async () => {
        // the first snapshot (the probe made for H's changeset, the document being down) is stored, every later one
        // refused with the mark
        let snapshots = 0;
        const w = world({ append: (e) => (e.client.startsWith('X') ? 'refuse' : 'ok'), snapshot: () => (++snapshots === 1 ? 'ok' : 'reload') }, { limits: { SNAPSHOT_EVERY: 1 } as RoomOptions['limits'] });
        // a ledger: X failed once
        await firstFailure(w);
        // H's changeset is stored, the periodic snapshot after it refused with the mark: the room stops
        const h = w.connect('h', 'H1');
        h.hello();
        await settle();
        h.submit(1);
        await settle();
        expect(h.acked(1)).toBe(true);
        expect(h.c.closed).toBe(true);
        expect(w.ledger().tried.get('h')!.stops).toBe(0);
        const h2 = w.connect('h', 'H1');
        h2.hello();
        await settle();
        h2.submit(2, 1);
        await settle();
        expect(h2.acked(2)).toBe(true);
    });

    it('QA3: a member whose session gave the connection up while the append was in flight (its `closed` queued behind it) is waiting after the stop', async () => {
        let held: Held | null = null;
        const w = world({ append: (e) => (e.client.startsWith('X') ? (held ?? 'refuse') : 'ok') });
        await firstFailure(w);
        w.clock.t += cool(1);
        const h = w.connect('h', 'H1');
        h.hello();
        const x = w.connect('x', 'X1');
        x.hello();
        await settle();
        held = new Held();
        x.submit(2);
        await settle();
        h.gone();
        await settle();
        held.refuse(new Error('append of X1 refused'));
        await settle();
        expect(w.ledger().waiters.has('h')).toBe(true);
    });
});
