/**
 * Round 27 of the protocol review (docs/reviews/2026-12-15-r27-triage-protocol.md), the Hub:
 * - R27P-A2 (06 REQ-S206 point 2, REQ-S207, 10 LIM-58 (1)): `release` reads `holdsBack()` before its flush and keeps the
 *   room APPEND_WAITER_MS (W) from the END of the flush: the room is kept until the last send-away + 2W + D, D the flush's
 *   own time (the text said 2W). The text is corrected; the code is kept (counted from the read, a flush longer than W
 *   would let the room go the moment it ended, and the writer sent away would load the document again: what REQ-S207 is
 *   for). Reviewer A's h1 world with D = 30 s and D = 0, pinned.
 * - Reviewer A's QA3, B's QB3 (REQ-S207): the second read of `holdsBack()`, after the flush, is what the stepped-back
 *   clock needs (REQ-S153 point 2: the last send-away later than where the clock stepped back to is taken as then, so
 *   the ledger sent a writer away "now"): kills A's MH1.
 * - R27P-B1 (05 REQ-P71) at the Hub: the first frame of a connection, before any hello (so before any authentication),
 *   of objects with a key `length`, makes no brand check (reviewer B's p6: 1.35 to 1.65 s of CPU for a 3.9 MB frame).
 *   Counted, as in `protocol.p27.test.ts`: the intrinsics are wrapped before this file loads the protocol module.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Hub as HubT, Peer, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { book, setCell, v } from '../../ot/test/helpers';

const real = { String: String.prototype.valueOf, Number: Number.prototype.valueOf, Boolean: Boolean.prototype.valueOf } as const;
let counting = false;
let checks = 0;
for (const brand of ['String', 'Number', 'Boolean'] as const) {
    const intrinsic = real[brand] as (this: unknown) => unknown;
    (globalThis[brand].prototype as { valueOf: unknown }).valueOf = function (this: unknown): unknown {
        if (counting) checks++;
        return intrinsic.call(this);
    };
}
// the protocol module takes the intrinsics when it loads (the wrapped ones): nothing of this file loaded it before
const { LIMITS, PROTOCOL_VERSION } = await import('@univer-collab/protocol');
const { Hub, MemoryStorage } = await import('../src/index');
const { FakeClock } = await import('../../testkit/src/net');
String.prototype.valueOf = real.String;
Number.prototype.valueOf = real.Number;
Boolean.prototype.valueOf = real.Boolean;

const W = LIMITS.APPEND_WAITER_MS;

type Gate = { resolve: () => void; reject: (e: unknown) => void };
/** a storage whose appends and snapshots can be refused, and whose snapshots can be held until the test lets them go; it counts its loads */
class TestStorage extends MemoryStorage {
    appendsFail = false;
    snapshotsFail = false;
    holdSnapshots = false;
    readonly held: Gate[] = [];
    loads = 0;
    override async load(unit: string) {
        this.loads++;
        return super.load(unit);
    }
    override async append(unit: string, e: Entry) {
        if (this.appendsFail) throw new Error('append refused');
        return super.append(unit, e);
    }
    override async saveSnapshot(unit: string, s: StoredSnapshot) {
        if (this.holdSnapshots) await new Promise<void>((resolve, reject) => this.held.push({ resolve, reject }));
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
        send: (o) => c.peer.message(typeof o === 'string' ? o : JSON.stringify(o)),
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

const hello = (key: string, conn: number, token: string, unit: string | undefined = 'doc') => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: unit ?? 'doc', key, conn, token, families: [] });
const submit = (seq: number, base: number, r: number, text: string) => ({ type: 'submit', seq, base, ops: [setCell(r, 0, { c: v(text) })] });

async function turn(n = 20): Promise<void> {
    for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}

async function closeConn(c: RawConn): Promise<void> {
    if (c.closed) return;
    c.closed = true;
    void c.peer.closed();
    await turn(5);
}

type Internals = {
    kept: Map<string, { until: number; ms: number }>;
    rooms: Map<string, unknown>;
    ledgers: Map<string, { up: boolean; sentAwayAt: number; holdsBack: () => boolean }>;
};

/** a hub whose clock is the fake clock plus `skew`; writers named by their identity, one changeset in flight each */
function world(limits: Record<string, number> = {}) {
    const clock = new FakeClock();
    const skew = { ms: 0 };
    const storage = new TestStorage();
    const hub = new Hub({
        storage,
        authenticate: (token) => ({ user: token ?? 'nobody', role: token?.startsWith('reader') ? 'reader' : 'writer' }),
        create: () => book(1, 20, 5),
        room: { clientId: (k: string) => k, limits },
        now: () => clock.t + skew.ms,
    });
    const h = hub as unknown as Internals;
    const seqs = new Map<string, { seq: number; acked: boolean }>();
    let conns = 0;
    const visit = async (name: string, opts: { stay?: boolean; token?: string; unit?: string } = {}): Promise<RawConn> => {
        const c = connect(hub);
        const token = opts.token ?? name;
        await c.send(hello(name, ++conns, token, opts.unit));
        await turn();
        const w = c.last('welcome');
        if (w && !token.startsWith('reader')) {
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
    const at = (sec: number) => clock.advance(sec * 1000 - clock.t);
    return { clock, skew, storage, hub, h, visit, at };
}

/**
 * reviewer A's h1 world (the wrap-up round's B2 with the default SNAPSHOT_EVERY, so the last release's flush has a snapshot
 * to store): A's append fails, D stores (up), A fails again, D stores again, a reader R stays, E stores a plain append, A
 * is sent away by its cool-down at `s`
 */
async function h1World() {
    const x = world();
    const { storage, visit, at, h } = x;
    storage.appendsFail = true;
    at(0);
    await visit('A');
    storage.appendsFail = false;
    at(2);
    await visit('D');
    storage.appendsFail = true;
    at(4);
    await visit('A');
    storage.appendsFail = false;
    at(5);
    await visit('D');
    const r = await visit('R', { stay: true, token: 'reader' });
    at(5.2);
    await visit('E');
    at(5.5);
    const a = await visit('A');
    expect(a.types()).toContain('error:UNAVAILABLE');
    const s = h.ledgers.get('doc')!.sentAwayAt;
    expect(s).toBe(5500);
    return { ...x, r, s };
}

describe('R27P-A2 / 06 REQ-S206 point 2, REQ-S207: the room kept for a writer sent away is kept W from the end of the release\'s flush', () => {
    for (const D of [0, 30]) {
        it(`reviewer A's h1, the release's snapshot held ${D} s: kept until the leave + ${D} s + W, within the last send-away + 2W + D; a reader then joins it, and after it loads the document`, async () => {
            const x = await h1World();
            // R leaves W − 1 s after the send-away (`holdsBack` is still true at the read, before the flush)
            x.at(x.s / 1000 + 59);
            const left = x.clock.t;
            x.storage.holdSnapshots = D > 0;
            await closeConn(x.r);
            await turn();
            if (D > 0) {
                expect(x.storage.held.length).toBe(1);
                expect(x.h.kept.has('doc'), 'not kept before its flush has ended').toBe(false);
                x.at(x.clock.t / 1000 + D);
                x.storage.holdSnapshots = false;
                x.storage.held.shift()!.resolve();
                await turn();
            }
            const kept = x.h.kept.get('doc');
            expect(kept?.ms).toBe(W);
            expect(kept!.until, 'W from the end of the flush').toBe(left + D * 1000 + W);
            expect(kept!.until - x.s).toBeLessThanOrEqual(2 * W + D * 1000);
            if (D > 0) expect(kept!.until - x.s, 'past the old text\'s 2W').toBeGreaterThan(2 * W);
            const loads = x.storage.loads;
            x.at(kept!.until / 1000 - 0.5);
            await x.visit('R2', { token: 'reader2' });
            expect(x.storage.loads - loads, 'joined the kept room').toBe(0);
            x.at(kept!.until / 1000 + 0.5);
            await x.visit('R3', { token: 'reader3' });
            expect(x.storage.loads - loads, 'its keep was over: loaded').toBe(1);
        });
    }
});

describe("reviewer A's QA3, B's QB3 / 06 REQ-S207, REQ-S153 point 2, 10 LIM-58 (1): the reads of holdsBack", () => {
    it('the clock steps back during the release\'s flush to before the last send-away: that send-away is taken as now, and the room is kept W from the end of the flush (it was not at the read before it)', async () => {
        const x = await h1World();
        // R leaves W + 1 s after the send-away: `holdsBack` is false at the read before the flush
        x.at(x.s / 1000 + 61);
        expect(x.h.ledgers.get('doc')!.holdsBack()).toBe(false);
        x.storage.holdSnapshots = true;
        await closeConn(x.r);
        await turn();
        expect(x.storage.held.length).toBe(1);
        // the clock steps back 100 s meanwhile (to 33.5 s below the send-away)
        x.skew.ms = -100_000;
        x.storage.holdSnapshots = false;
        x.storage.held.shift()!.resolve();
        await turn();
        const kept = x.h.kept.get('doc');
        expect(kept?.ms).toBe(W);
        expect(kept!.until).toBe(x.clock.t + x.skew.ms + W);
    });

    it('control: without the step back the same release unloads the room', async () => {
        const x = await h1World();
        x.at(x.s / 1000 + 61);
        await closeConn(x.r);
        await turn();
        expect(x.h.kept.has('doc')).toBe(false);
        expect(x.h.rooms.has('doc')).toBe(false);
    });

    for (const sweep of [false, true]) {
        it(`QB3, 10 LIM-58 (1): a chain of turns (M = 30 s, hub.pw2's B1), ${sweep ? 'another document loads after the ledger expired (a sweep forgets it): the room is not kept, and the writer sent away loads once more, then is stored' : 'no sweep: the room is kept, the writer joins it'}`, async () => {
            const { storage, visit, at, h } = world({ APPEND_RETRY_MAX_MS: 30_000, APPEND_WAITER_MS: W, SNAPSHOT_EVERY: 1 });
            storage.appendsFail = true;
            at(0);
            await visit('A');
            at(2);
            await visit('B');
            at(4);
            await visit('C');
            storage.snapshotsFail = true;
            at(6);
            await visit('A');
            storage.snapshotsFail = false;
            storage.appendsFail = false;
            at(8);
            await visit('D');
            const r = await visit('R', { stay: true, token: 'reader' });
            at(64);
            await visit('B');
            at(122);
            await visit('C'); // gives the turn to B: sent away (the ledger expired at 66 s, 2M after its last failure)
            expect(h.ledgers.get('doc')!.holdsBack()).toBe(true);
            if (sweep) {
                at(150);
                await visit('Y', { unit: 'other', token: 'reader-y' });
            }
            expect(h.ledgers.has('doc')).toBe(!sweep);
            at(181);
            await closeConn(r);
            await turn();
            expect(h.kept.has('doc')).toBe(!sweep);
            const before = storage.loads;
            at(182);
            const back = await visit('B');
            expect(storage.loads - before).toBe(sweep ? 1 : 0);
            expect(back.types()).toContain('ack');
        });
    }
});

describe('R27P-B1 / 05 REQ-P71 at the Hub: a first frame before any hello makes no brand check', () => {
    it("reviewer B's p6 shape: a ping of 20 000 {\"length\":1} objects, a submit and a presence frame of them, before the hello", async () => {
        const storage = new TestStorage();
        const hub = new Hub({ storage, authenticate: () => ({ user: 'u', role: 'writer' }), create: () => book(1, 5, 3) });
        const objs = Array.from({ length: 20_000 }, () => '{"length":1}').join(',');
        for (const frame of [`{"type":"ping","t":1,"x":[${objs}]}`, `{"type":"submit","seq":1,"base":0,"ops":[${objs}]}`, `{"type":"presence","state":{"a":[${objs}]}}`]) {
            const c = connect(hub);
            checks = 0;
            counting = true;
            try {
                await c.send(frame);
            } finally {
                counting = false;
            }
            await turn();
            expect(checks).toBe(0);
            await closeConn(c);
        }
    });
});
