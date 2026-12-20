/**
 * Round 14 of the protocol review (docs/reviews/2026-12-10-r14-triage-protocol.md), the hub and the room:
 * - R14P-A1 (06 REQ-S153, REQ-S154; 10 LIM-105): reviewer A's case, a full ledger whose first record was stamped a day
 *   ahead, and a clock set back for good before a full ledger is next used, at guard level. The property, over random
 *   clocks, outages and documents, is `hub.clock.r14.test.ts`. The cost of `spare` and `waits` on a full ledger
 *   (REQ-S154 point 3, REQ-S125; A's QA2).
 * - R14P-A2 (REQ-S154 point 1): a record counts as told when the refusal was handed to its author's connection; the
 *   hub's `Connection.send` answers false when it was not.
 * - R14P-A4 (REQ-S152): the queue's bound after every move.
 * - R14P-A5 (REQ-S153 point 2): `downAt` and `stoppedAt` stamped ahead (A's mutants m1 and m2), and `failedAt` (B's H14).
 * - REQ-S45 with REQ-S153: the room's digest time stamped ahead.
 */
import type { Connection, Identity, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { identityOf } from '../src/identity';
import { Hub, MemoryStorage, Room } from '../src/index';
import { seeded } from '../../testkit/src/rng';

const M = LIMITS.APPEND_RETRY_MAX_MS;
const MAX = LIMITS.MAX_APPEND_FAILURES;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
interface Guard {
    verdict(c: string, s: number, who?: string, out?: { refusal?: number }): Verdict;
    failed(c: string, s: number, r: boolean): void;
    stored(c: string, s: number): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
    told?(c: string, s: number, refusal?: number): void;
}
interface Ledger {
    up: boolean;
    records: Map<string, { at: number }>;
    waits(c: string, who?: string): boolean;
}
interface QueueLike {
    keys: string[];
    size: number;
    has(k: string): boolean;
    touch(k: string): void;
    drop(k: string): void;
    first(): string | undefined;
    shift(): void;
    list(): string[];
}
interface HubInside {
    ledgers: Map<string, Ledger>;
    rooms: Map<string, Promise<unknown>>;
    seen: Map<string, number>;
    order: QueueLike;
    roomOptions(unit: string): { appendGuard: Guard };
    sweepLedgers(): void;
}

/**
 * 06 REQ-S176 (round 16, R16P-A1): a failed append holds every changeset of its author's identity back for a cool-down.
 * The clients of these tests stand for different writers; until round 16 they were all the identity '' (the guard's
 * default). Each is now its own identity: `who` is the client.
 */
function byClient(g: Guard): Guard {
    const w = g as unknown as { verdict(c: string, s: number, who: string, out?: { refusal?: number }): Verdict; failed(c: string, s: number, r: boolean, who: string): void; stored(c: string, s: number, who: string): void };
    // round 17 (R17P-A2): the refusal's number is handed through (`out`)
    return { ...g, verdict: (c, s, _who, out) => w.verdict(c, s, c, out), failed: (c, s, r) => w.failed(c, s, r, c), stored: (c, s) => w.stored(c, s, c) };
}

/** a hub on a test clock (`t`), and the guard of a document */
function hubAt() {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, onError: () => {}, room: { clientId: (k: string) => k } });
    const H = hub as unknown as HubInside;
    return { clock, hub, H, guard: (unit = 'doc') => byClient(H.roomOptions(unit).appendGuard), ledger: (unit = 'doc') => H.ledgers.get(unit)! };
}

/** LIM-30 (2)'s storage at the guard: the probe is stored, the append refused. What the try came to */
function tryOnce(g: Guard, client: string): Verdict | 'failed' {
    const verdict = g.verdict(client, 1);
    if (verdict === 'wait' || verdict === 'refuse') return verdict;
    if (verdict === 'probe') g.snapshot('stored', true);
    g.failed(client, 1, false);
    return 'failed';
}

/** thread CPU of `run`, in µs, the least of `rounds` */
function cpu(run: () => void, rounds = 3): number {
    let best = Infinity;
    for (let r = 0; r < rounds; r++) {
        const t = process.threadCpuUsage();
        run();
        const d = process.threadCpuUsage(t);
        best = Math.min(best, d.user + d.system);
    }
    return best;
}

describe('R14P-A1 / 06 REQ-S153, REQ-S154: a full ledger and stamps later than now', () => {
    for (const ahead of [false, true]) {
        it(`A's case: 1 024 changesets fail in turn and their writers leave, the first ${ahead ? 'while the clock read a day ahead' : '(control: no bad reading)'}; 2M later a new changeset is tried`, () => {
            const w = hubAt();
            const g = w.guard();
            w.clock.t = ahead ? DAY : 0;
            expect(tryOnce(g, 'w0')).toBe('failed');
            w.clock.t = 0;
            for (let i = 1; i < 1024; i++) {
                w.clock.t += 10;
                expect(tryOnce(g, `w${i}`)).toBe('failed');
            }
            expect(w.ledger().records.size).toBe(1024);
            // full, nothing expired, nobody told: a new changeset waits
            expect(g.verdict('fresh', 1)).toBe('wait');
            // REQ-S153 point 3: 2M after the clock came back (here 0), every record has expired: one may go
            w.clock.t = 2 * M + 10 * S + 1;
            expect(g.verdict('fresh', 1)).not.toBe('wait');
            expect(w.ledger().waits('fresh')).toBe(false);
        });
    }

    it('the clock is set back three hours for good after 1 024 failures, and the ledger is next used 2M after that: nothing waits', () => {
        const w = hubAt();
        const g = w.guard();
        w.clock.t = 4 * HOUR;
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 10;
            tryOnce(g, `w${i}`);
        }
        expect(w.ledger().records.size).toBe(1024);
        // set back: the hub reads the clock (another document's failure, a hello); nobody uses this ledger meanwhile
        w.clock.t = HOUR;
        w.guard('other').failed('x', 1, false);
        // 2M later the first look at the ledger: every stamp was later than where the clock stepped back to (1 h), and is
        // taken as that, so every record has expired. Taken as now when first looked at, each waited 2M more (R14P-A1)
        w.clock.t = HOUR + 2 * M + 1;
        expect(g.verdict('fresh', 1)).toBe('go');
        expect(g.verdict('w5', 1)).toBe('go');
        expect(w.ledger().waits('w5')).toBe(false);
    });

    it('a step back to a time between the stamps lowers only the stamps above it; the records stay in the order of their stamps', () => {
        const w = hubAt();
        const g = w.guard();
        for (let i = 0; i < 6; i++) {
            w.clock.t = (i + 1) * MIN;
            g.failed(`w${i}`, 1, false);
        }
        w.clock.t = 3.5 * MIN;
        g.verdict('w0', 1);
        const ats = [...w.ledger().records.values()].map((r) => r.at / MIN);
        expect(ats).toEqual([1, 2, 3, 3.5, 3.5, 3.5]);
    });

    it("REQ-S154 point 3, A's QA2: on a full ledger `waits` and the verdict for a changeset without a record cost what they cost on a small one", () => {
        const sized = (n: number) => {
            const w = hubAt();
            const g = w.guard();
            for (let i = 0; i < n; i++) {
                w.clock.t += 10;
                tryOnce(g, `w${i}`);
            }
            return { w, g, L: w.ledger() };
        };
        const big = sized(1024);
        const small = sized(2);
        const N = 20_000;
        const waitsBig = cpu(() => {
            for (let i = 0; i < N; i++) big.L.waits('w1');
        });
        const waitsSmall = cpu(() => {
            for (let i = 0; i < N; i++) small.L.waits('w1');
        });
        // full and nothing may go: the verdict for a changeset without a record looks for one that may (`spare`)
        expect(big.g.verdict('fresh', 1)).toBe('wait');
        const spareBig = cpu(() => {
            for (let i = 0; i < N; i++) big.g.verdict('fresh', 1);
        });
        const verdictSmall = cpu(() => {
            for (let i = 0; i < N; i++) small.g.verdict('fresh', 1);
        });
        const per = (us: number) => `${((us * 1000) / N).toFixed(0)} ns`;
        console.log(`R14P-A1 cost, thread CPU a call: waits ${per(waitsBig)} on 1 024 records, ${per(waitsSmall)} on 2; verdict without a record ${per(spareBig)} on a full ledger, ${per(verdictSmall)} on 2`);
        // constant time: within 4 × (and 1 µs) of the small ledger's; the walk of 1 024 keys was 60 × and more
        expect(waitsBig).toBeLessThan(4 * waitsSmall + N);
        expect(spareBig).toBeLessThan(4 * verdictSmall + N);
    });

    it('REQ-S125: a client with two records: `waits` answers for the later seq (the changeset in flight), then, that one stored, for the other', () => {
        // Round 16 (REQ-S176): the cool-down of the client's identity outlasts the own wait of each of its records (it
        // counts every failed append of the identity, and goes on from the last), so the case before (seq 1 failed three
        // times and waiting, seq 2 free) is no more: both waited. The case here: seq 1 failed and has been stored since
        // (free), seq 2 failed with the mark after it; near the end of M a probe would be late (REQ-S91): seq 2 waits, seq
        // 1 goes (it may be the forced append, without a probe). `waits` answers for seq 2
        const w = hubAt();
        const g = w.guard();
        g.failed('c', 1, false);
        w.clock.t = 10 * S;
        g.stored('z', 1);
        w.clock.t = 20 * S;
        g.failed('c', 2, true);
        w.clock.t = 20 * S + M - S;
        expect([g.verdict('c', 1), g.verdict('c', 2)]).toEqual(['go', 'wait']);
        expect(w.ledger().waits('c', 'c')).toBe(true);
        // seq 2 stored: the document is up, and `waits` answers for seq 1, which goes
        g.stored('c', 2);
        expect(w.ledger().waits('c', 'c')).toBe(false);
        g.stored('c', 1);
        expect(w.ledger()?.waits('c', 'c') ?? false).toBe(false);
    });
});

describe('R14P-A1 / 06 REQ-S153 point 2, REQ-S142: what the hub takes before the clock has given anything is a reading too', () => {
    it("a clock that throws until it first reads four hours below 0 (the property's seed 520): the failure stamped with the stand-in 0 is caught up with", () => {
        const clock: { t: number | null } = { t: null };
        const now = () => {
            if (clock.t === null) throw new Error('the clock is down');
            return clock.t;
        };
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now, onError: () => {}, room: { clientId: (k: string) => k } });
        const g = (hub as unknown as HubInside).roomOptions('doc').appendGuard;
        // the clock throws: the hub takes 0 (REQ-S142), and the failure is stamped 0
        g.failed('A', 1, false);
        clock.t = -4 * HOUR;
        expect(g.verdict('A', 1)).toBe('wait');
        // its own wait (APPEND_RETRY_MS after one failure) runs from where the clock came in, not from 0, four hours on
        clock.t = -4 * HOUR + LIMITS.APPEND_RETRY_MS + 1;
        expect(g.verdict('A', 1)).toBe('probe');
    });
});

describe('R14P-A5 / 06 REQ-S153 point 2: downAt, stoppedAt and failedAt stamped ahead are taken as where the clock stepped back to', () => {
    const T0 = 10 * S;
    for (const ahead of [false, true]) {
        it(`stoppedAt: the forced append (REQ-S70) M after the clock came back${ahead ? ' (the failure stamped a day ahead)' : ' (control)'}`, () => {
            const w = hubAt();
            const g = w.guard();
            w.clock.t = ahead ? DAY : T0;
            g.failed('A', 1, false);
            w.clock.t = T0;
            expect(g.verdict('n1', 1)).toBe('probe');
            w.clock.t = T0 + M + S;
            expect(g.verdict('n2', 1)).toBe('go');
        });
        it(`downAt: no late probe (REQ-S91) once the storage refused with the mark${ahead ? ' (the failure stamped a day ahead)' : ' (control)'}`, () => {
            const w = hubAt();
            const g = w.guard();
            w.clock.t = ahead ? DAY : T0;
            g.failed('A', 1, true);
            w.clock.t = T0;
            expect(g.verdict('A', 1)).toBe('wait');
            w.clock.t = T0 + 100 * S;
            expect(g.verdict('A', 1)).toBe('probe');
            w.clock.t = T0 + M - S;
            expect(g.verdict('A', 1)).toBe('wait');
        });
        it(`failedAt (B's H14): the document's wait after three failed tries (4 s) runs from where the clock came back${ahead ? ' (the failures stamped a day ahead)' : ' (control)'}`, () => {
            const w = hubAt();
            const g = w.guard();
            w.clock.t = ahead ? DAY : T0;
            for (const c of ['A', 'B', 'C']) g.failed(c, 1, false);
            w.clock.t = T0;
            // stamped ahead: the wait begins now, where the clock came back; else it began when they failed, just now
            expect(g.verdict('n1', 1)).toBe('wait');
            w.clock.t = T0 + 4 * S + 1;
            expect(g.verdict('n2', 1)).toBe('probe');
        });
    }
});

describe('R14P-A2 / 06 REQ-S154 point 1: a record may go once its refusal has reached the author', () => {
    /** 1 022 records, then A fails three times (two strikes): refused from its next try */
    const setup = () => {
        const w = hubAt();
        const g = w.guard();
        for (let i = 0; i < 1022; i++) {
            w.clock.t += 10;
            tryOnce(g, `p${i}`);
        }
        for (const wait of [10, 1.1 * S, 2.1 * S]) {
            w.clock.t += wait;
            expect(tryOnce(g, 'A')).toBe('failed');
        }
        w.clock.t += 4.1 * S;
        return { w, g };
    };

    it('the verdict `refuse`, and `waits` asking it, do not count as told: the record stays when the ledger fills', () => {
        const { w, g } = setup();
        expect(g.verdict('A', 1)).toBe('refuse');
        expect(w.ledger().waits('A')).toBe(false);
        w.clock.t += 10;
        tryOnce(g, 'p1022');
        w.clock.t += 10;
        expect(tryOnce(g, 'p1023')).toBe('wait');
        expect(w.ledger().records.has('1 A')).toBe(true);
        expect(g.verdict('A', 1)).toBe('refuse');
    });

    it('told: the record is the one that makes room', () => {
        const { w, g } = setup();
        const out: { refusal?: number } = {};
        expect(g.verdict('A', 1, undefined, out)).toBe('refuse');
        g.told!('A', 1, out.refusal);
        w.clock.t += 10;
        tryOnce(g, 'p1022');
        w.clock.t += 10;
        expect(tryOnce(g, 'p1023')).toBe('failed');
        expect(w.ledger().records.has('1 A')).toBe(false);
    });

    /** a room whose guard refuses every changeset, and a member whose connection's `send` answers `answer` */
    const roomWith = async (answer: unknown) => {
        const told: string[] = [];
        const guard = { verdict: () => 'refuse' as const, failed: () => {}, stored: () => {}, snapshot: () => {}, told: (c: string, s: number) => void told.push(`${c} ${s}`) };
        const room = (await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: (k: string) => k, appendGuard: guard } as RoomOptions))!;
        const sent: string[] = [];
        const conn: Connection = { send: (m) => (sent.push(m.type), answer), close: () => {} };
        await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: 1 }, { user: 'u', role: 'writer' } as Identity);
        await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        return { told, sent };
    };

    it('the room tells the guard when the connection took the reject (its `send` answered anything but false; 10 LIM-139: a transport answers nothing)', async () => {
        for (const answer of [undefined, true, 0]) {
            const { told, sent } = await roomWith(answer);
            expect(sent).toContain('reject');
            expect(told).toEqual(['A 1']);
        }
    });

    it('and not when it answered false (the connection is gone)', async () => {
        const { told, sent } = await roomWith(false);
        expect(sent).toContain('reject');
        expect(told).toEqual([]);
    });

    it("the hub's connection answers false once it is dismissed, and when the transport throws (even a promise)", async () => {
        const w = hubAt();
        const created = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => 0, create: () => book(1, 4, 4), room: { clientId: (k: string) => k } } as never);
        let mode: 'ok' | 'throw' | 'throwPromise' = 'ok';
        const unhandled: unknown[] = [];
        const on = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', on);
        try {
            const p = created.accept({
                send: () => {
                    if (mode === 'throw') throw new Error('gone');
                    // eslint-disable-next-line no-throw-literal
                    if (mode === 'throwPromise') throw Promise.reject(new Error('gone, as a promise'));
                },
                close: () => {},
            });
            await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: 1 }));
            await created.idle();
            const room = (await (created as unknown as HubInside).rooms.get('doc')) as { members: Map<unknown, { conn: Connection }> };
            const conn = [...room.members.values()][0]!.conn;
            expect(conn.send({ type: 'pong' } as never)).toBe(true);
            mode = 'throwPromise';
            expect(conn.send({ type: 'pong' } as never)).toBe(false);
            // dismissed by the throw: nothing more is handed over
            mode = 'ok';
            expect(conn.send({ type: 'pong' } as never)).toBe(false);
            for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 2));
        } finally {
            process.off('unhandledRejection', on);
        }
        expect(unhandled).toEqual([]);
        void w;
    });
});

describe('R14P-A4 / 06 REQ-S152: the queue has at most 2 × its keys + 64 places after every move', () => {
    const makeQueue = (): QueueLike => {
        const Q = (hubAt().H.order as object).constructor as new () => QueueLike;
        return new Q();
    };
    const bounded = (q: QueueLike, step: string) => {
        if (q.keys.length > 2 * q.size + 64) throw new Error(`${step}: ${q.keys.length} places for ${q.size} keys`);
    };

    it("A's case: 5 000 keys, then all taken out from the front (the sweep's `shift`) or dropped: a few places left", () => {
        for (const how of ['shift', 'drop'] as const) {
            const q = makeQueue();
            for (let i = 0; i < 5000; i++) q.touch(`k${i}`);
            for (let i = 0; i < 5000; i++) {
                if (how === 'shift') q.shift();
                else q.drop(`k${i}`);
                bounded(q, `${how} ${i}`);
            }
            expect([q.size, q.first()]).toEqual([0, undefined]);
            expect(q.keys.length).toBeLessThanOrEqual(64);
        }
    });

    it('random moves against a model: same keys in the same order, and the bound after each', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const rng = seeded(seed);
            const q = makeQueue();
            const model: string[] = [];
            const span = rng.int(1, 400);
            for (let step = 0; step < 6000; step++) {
                const k = `k${rng.int(0, span)}`;
                const r = rng.int(0, 9);
                if (r < 4) {
                    q.touch(k);
                    const i = model.indexOf(k);
                    if (i >= 0) model.splice(i, 1);
                    model.push(k);
                } else if (r < 7) {
                    q.drop(k);
                    const i = model.indexOf(k);
                    if (i >= 0) model.splice(i, 1);
                } else if (r < 9) {
                    q.shift();
                    model.shift();
                } else expect(q.first()).toBe(model[0]);
                bounded(q, `seed ${seed} step ${step}`);
                expect(q.size).toBe(model.length);
            }
            expect(q.list()).toEqual(model);
        }
    });
});

describe('REQ-S45 with 06 REQ-S153 point 2: the time of the last digest stamped ahead is taken as now', () => {
    it("a pong after a digest computed while the clock read a day ahead: a digest again DIGEST_INTERVAL_MS after the clock came back, not a day", async () => {
        const clock = { t: 0 };
        const room = (await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: (k: string) => k, now: () => clock.t } as RoomOptions))!;
        const sent: { type: string; digest?: string }[] = [];
        const conn: Connection = { send: (m) => void sent.push(m as never), close: () => {} };
        await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: 1 }, { user: 'u', role: 'writer' } as Identity);
        const pong = async () => {
            sent.length = 0;
            await room.receive(conn, { type: 'ping', t: 1, rev: 1 });
            return sent.find((m) => m.type === 'pong');
        };
        clock.t = DAY;
        room.digest();
        // a new revision: the room has no digest of it
        await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        clock.t = 1000;
        expect((await pong())?.digest).toBeUndefined();
        clock.t = 1000 + LIMITS.DIGEST_INTERVAL_MS;
        expect((await pong())?.digest).toEqual(expect.any(String));
    });
});

describe("QB4 (B's H14, H30) / 06 REQ-S141, REQ-S153: a sweep moves each ledger a bounded number of times", () => {
    const LOOP_AT = 10_000;
    /** order.touch counted; past LOOP_AT it throws, so that a sweep that would go on for ever fails here */
    const counting = (H: HubInside) => {
        const q = H.order;
        const touch = q.touch.bind(q);
        const n = { touches: 0 };
        q.touch = (k: string) => {
            if (++n.touches > LOOP_AT) throw new Error(`a sweep moved ledgers ${LOOP_AT} times`);
            touch(k);
        };
        return n;
    };

    it('H14: 50 ledgers whose failures were stamped a day ahead, then the clock steps back: one sweep moves each at most once', () => {
        const w = hubAt();
        // counted from the start: each failure sweeps too, and a sweep that went on for ever there would never return
        const n = counting(w.H);
        w.clock.t = DAY;
        for (let i = 0; i < 50; i++) w.guard(`d${i}`).failed('w', 1, false);
        n.touches = 0;
        w.clock.t = 1000;
        expect(() => w.H.sweepLedgers()).not.toThrow();
        expect(n.touches).toBeLessThanOrEqual(50);
        // and again: nothing more to catch up with
        n.touches = 0;
        w.H.sweepLedgers();
        expect(n.touches).toBe(0);
    });

    it('H30: a stale ledger that REQ-S126 keeps (its document had a connection within M) is set aside, not moved round and round', () => {
        const w = hubAt();
        const n = counting(w.H);
        w.guard('z').failed('w', 1, false);
        w.clock.t = 2 * M + 1;
        w.H.seen.set('z', 2 * M);
        n.touches = 0;
        expect(() => w.H.sweepLedgers()).not.toThrow();
        expect(n.touches).toBe(0);
        expect(w.H.ledgers.has('z')).toBe(true);
    });
});

describe("R14P-B3: reviewer B's killers (k5-room-killers.test.ts, and its H22), in our words", () => {
    it('K-R08 (REQ-S153): a room clock that once gives Infinity does not stop the digests of later pongs', async () => {
        let t = 0;
        const room = (await Room.create('doc', new MemoryStorage(), book(1, 6, 4), { clientId: (k: string) => k, now: () => t, onEvent: () => {} } as RoomOptions))!;
        const sent: { type: string; digest?: string }[] = [];
        const a: Connection = { send: (m) => void sent.push(m as never), close: () => {} };
        const b: Connection = { send: () => {}, close: () => {} };
        await room.join(a, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'a', conn: 1 }, { user: 'u', role: 'writer' } as Identity);
        await room.join(b, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'b', conn: 2 }, { user: 'u', role: 'writer' } as Identity);
        t = Infinity;
        await room.receive(a, { type: 'ping', t: 1, rev: 0 });
        await room.receive(b, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        t = 20_000;
        await room.receive(a, { type: 'ping', t: 2, rev: 1 });
        expect(sent.filter((m) => m.type === 'pong').at(-1)?.digest).toEqual(expect.any(String));
    });

    it('K-I01 (05 REQ-P60): an identity whose user is no string and whose role is a rejected promise leaves no rejection unhandled', async () => {
        const seen: unknown[] = [];
        const on = (r: unknown) => void seen.push(r);
        process.on('unhandledRejection', on);
        try {
            expect('fault' in identityOf({ user: 5, role: Promise.reject(new Error('role down')) })).toBe(true);
            await new Promise((r) => setTimeout(r, 20));
        } finally {
            process.off('unhandledRejection', on);
        }
        expect(seen).toEqual([]);
    });

    it("H22 (06 REQ-S155): a send that rejects after its connection was dismissed is not told to the operator", async () => {
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => 0, create: () => book(1, 4, 4), onError: (_u: unknown, m: string) => void reports.push(m), room: { clientId: (k: string) => k } } as never);
        let fail: (e: unknown) => void = () => {};
        const p = hub.accept({ send: () => new Promise((_, reject) => (fail = reject)), close: () => {} });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: 1 }));
        await hub.idle();
        await p.closed();
        fail(new Error('the link dropped'));
        await new Promise((r) => setTimeout(r, 10));
        expect(reports.filter((m) => m.startsWith('the transport could not send'))).toEqual([]);
    });
});

void MAX;
