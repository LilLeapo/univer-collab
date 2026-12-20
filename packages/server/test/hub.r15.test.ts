/**
 * Round 15 of the protocol review (docs/reviews/2026-12-11-r15-triage-protocol.md), the hub and the room:
 * - R15P-A1 (06 REQ-S168): the ledger shares its records out by identity when it is full, and the document's tries go
 *   first to the identity that failed least recently (the property is `hub.hostile.r15.test.ts`; these are its parts);
 * - R15P-A2 (REQ-S154 point 1, REQ-S155): a refusal whose transport `send` returned a promise that was rejected is not
 *   told; one fulfilled is;
 * - R15P-A3 (REQ-S167): the bound's boundary as REQ-S167 now states it, after T + 2M and by T + 2M + B inclusive;
 * - R15P-A5 (REQ-S125): `waits` answers for a client whose latest record was refused and told as for one without a record;
 * - R15P-A6 (REQ-S142, REQ-S55): `room: { now: undefined }` is not given; the rooms use the hub's clock;
 * - REQ-S169 (the user's decision after LIM-146): without `authenticate` a connection is a reader unless the hub is made
 *   with `anonymousWriters: true`; a reader's changeset is refused before the ledger is asked.
 */
import type { Connection, HubOptions, Identity, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../src/index';

const M = LIMITS.APPEND_RETRY_MAX_MS;
const W = LIMITS.APPEND_WAITER_MS;
const S = 1000;

type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
interface Guard {
    verdict(c: string, s: number, who?: string, out?: { refusal?: number }): Verdict;
    failed(c: string, s: number, r: boolean, who?: string): void;
    stored(c: string, s: number, who?: string): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
    told?(c: string, s: number, refusal?: number): void;
    /** 06 REQ-S177 (round 16): a writer the room sent away otherwise (here: after its probe was refused) */
    away?(who: string, stop?: boolean): void;
}
interface Ledger {
    up: boolean;
    records: Map<string, { at: number; who: string }>;
    toldKeys: Set<string>;
    /** REQ-S168 point 2: the writers waiting for the document's turn, and when they were sent away */
    waiters: Map<string, number>;
    waits(c: string, who?: string): boolean;
    /** REQ-S168's share (round 16: asked directly where the identity is in its cool-down, REQ-S176, whatever the share) */
    full(now: number, who: string): boolean;
}
interface HubInside {
    now: () => number;
    ledgers: Map<string, Ledger>;
    roomOptions(unit: string): RoomOptions & { appendGuard: Guard };
}

function hubAt(room: RoomOptions = {}) {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, onError: () => {}, room: { clientId: (k: string) => k, ...room } });
    const H = hub as unknown as HubInside;
    return { clock, hub, H, guard: (unit = 'doc') => H.roomOptions(unit).appendGuard, ledger: (unit = 'doc') => H.ledgers.get(unit)! };
}

/** the writers waiting for the turn of the document `doc` */
const waitersOf = (w: ReturnType<typeof hubAt>, unit = 'doc'): string[] => [...(w.ledger(unit)?.waiters.keys() ?? [])];

/** a try at the guard: the probe as `snapshot` says, the append as `append` says; what it came to */
function attempt(g: Guard, client: string, seq: number, who: string, append: 'ok' | 'refuse' | 'reload', snapshot: 'stored' | 'refused' | 'reload' = 'stored'): Verdict | 'failed' | 'stored' {
    const verdict = g.verdict(client, seq, who);
    if (verdict === 'wait' || verdict === 'refuse') return verdict;
    if (verdict === 'probe') {
        g.snapshot(snapshot, true);
        if (snapshot !== 'stored') return 'wait';
    }
    if (append === 'ok') {
        g.stored(client, seq, who);
        return 'stored';
    }
    g.failed(client, seq, append === 'reload', who);
    return 'failed';
}

describe('R15P-A1 / 06 REQ-S168: the ledger is shared out by identity', () => {
    /**
     * X's appends are refused (plainly); it fills the ledger with fresh changesets. Round 16 (REQ-S176): through a room
     * one identity no longer can (after each failed append its cool-down holds it back: at most a dozen failures within
     * 2M), so X's failures are reported to the guard as a room reported them before (the probe's snapshot stored, then
     * the append refused): the share of REQ-S168 holds whoever filled the ledger
     */
    const filled = () => {
        const w = hubAt();
        const g = w.guard();
        for (let i = 1; i <= 1024; i++) {
            w.clock.t += 5;
            if (i > 1) g.snapshot('stored', true);
            g.failed('X', i, false, 'x');
        }
        return { w, g };
    };

    it('full with one identity\'s records: another identity\'s changeset is tried (it would take one of them), X\'s waits', () => {
        const { w, g } = filled();
        expect(w.ledger().records.size).toBe(1024);
        // round 16: past X's cool-down (REQ-S176), which would send it away whatever the share; no record expires
        w.clock.t += M;
        // X holds them all: none may go, and X takes none from itself (round 16: `waits` answers for X's changeset in flight,
        // seq 1 024, whose own wait is over after M: the share is asked of the ledger)
        expect(g.verdict('X', 1025, 'x')).toBe('wait');
        expect(w.ledger().full(w.clock.t, 'x')).toBe(true);
        // H holds none, two fewer than X: tried, and stored
        expect(w.ledger().waits('H', 'h')).toBe(false);
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
        // the ledger as it was (H's append was stored: it took nothing)
        expect(w.ledger().records.size).toBe(1024);
    });

    it('a failure of an identity holding two fewer takes the oldest record of the one holding the most', () => {
        const { w, g } = filled();
        w.clock.t += 5;
        expect(attempt(g, 'P', 1, 'p', 'refuse')).toBe('failed');
        const L = w.ledger();
        expect(L.records.size).toBe(1024);
        expect(L.records.has('1 X')).toBe(false);
        expect(L.records.get('1 P')?.who).toBe('p');
        // p holds 1, x 1023: p's second changeset is tried too, and so on until they are two apart no more (round 16: P
        // is in its cool-down after each failure, REQ-S176, so the share is asked of the ledger and the failures reported)
        for (let s = 2; s <= 511; s++) {
            w.clock.t += 5;
            expect(L.full(w.clock.t, 'p')).toBe(false);
            g.snapshot('stored', true);
            g.failed('P', s, false, 'p');
        }
        // past every cool-down (no record expires): p 511, x 513: one more for p would leave them 512 each
        w.clock.t += M;
        expect(attempt(g, 'P', 512, 'p', 'refuse')).toBe('failed');
        // past the document's wait (that try was the forced append, with no probe: two failures in a row, 2 s)
        w.clock.t += 2 * S;
        // 512 each: neither takes from the other (P in its cool-down again: the share asked of the ledger)
        expect(L.full(w.clock.t, 'p')).toBe(true);
        expect(g.verdict('P', 513, 'p')).toBe('wait');
        expect(g.verdict('X', 2000, 'x')).toBe('wait');
        // a third identity holding none takes from one of them
        expect(g.verdict('Q', 1, 'q')).not.toBe('wait');
    });

    it('records of 1 024 identities, one each: a changeset of a new identity waits (REQ-S154, the limit of REQ-S168: LIM-146)', () => {
        const w = hubAt();
        const g = w.guard();
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 5;
            attempt(g, `c${i}`, 1, `u${i}`, 'refuse');
        }
        w.clock.t += 5;
        expect(g.verdict('H', 1, 'h')).toBe('wait');
    });

    it('under one identity (left out: \'\'), nothing changes: the 1 025th changeset waits (REQ-S154)', () => {
        const w = hubAt();
        const g = w.guard();
        // round 16: reported as in `filled` (through a room the cool-down of REQ-S176 held all but a few back: this test
        // passed since then only because H was in that cool-down), then past the cool-down
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 5;
            if (i > 0) g.snapshot('stored', true);
            g.failed(`c${i}`, 1, false, '');
        }
        expect(w.ledger().records.size).toBe(1024);
        w.clock.t += M;
        expect(g.verdict('H', 1)).toBe('wait');
        expect(w.ledger().full(w.clock.t, '')).toBe(true);
    });

    /** X's appends are refused with the mark until the document's wait is M */
    const marked = () => {
        const w = hubAt();
        const g = w.guard();
        let seq = 0;
        let r: string;
        for (let i = 0; i < 40; i++) {
            w.clock.t += M;
            r = attempt(g, 'X', ++seq, 'x', 'reload');
            expect(r).toBe('failed');
        }
        return { w, g, seq: () => ++seq };
    };

    it('the document\'s turn: an identity that never failed, sent away by the document\'s wait, is tried before X, which comes first', () => {
        const { w, g, seq } = marked();
        // H is sent away by the document's wait, 10 s before it ends
        w.clock.t += M - 10 * S;
        expect(g.verdict('H', 1, 'h')).toBe('wait');
        // the wait ends; X comes first, H within W
        w.clock.t += 10 * S;
        expect(g.verdict('X', seq(), 'x')).toBe('wait');
        expect(w.ledger().waits('X', 'x')).toBe(true);
        w.clock.t += W - 10 * S - 1;
        expect(g.verdict('X', seq(), 'x')).toBe('wait');
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
        expect(w.ledger().up).toBe(true);
        // stored: X is tried again
        expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
    });

    it('a writer sent away more than APPEND_WAITER_MS ago is waiting no more; X takes the try', () => {
        const { w, g, seq } = marked();
        w.clock.t += M - 10 * S;
        expect(g.verdict('H', 1, 'h')).toBe('wait');
        w.clock.t += W;
        expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
    });

    it('the one that failed less recently goes first: H failed before X did, and is tried before X', () => {
        const { w, g, seq } = marked();
        // H failed once (with X's mark: the storage refused it then), long ago
        w.clock.t += M;
        expect(attempt(g, 'H', 1, 'h', 'reload')).toBe('failed');
        for (let i = 0; i < 3; i++) {
            w.clock.t += M;
            expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
        }
        // H, back with its changeset (its record now expired: 3M), is sent away by the document's wait; X then waits for it
        w.clock.t += M - 10 * S;
        expect(g.verdict('H', 1, 'h')).toBe('wait');
        w.clock.t += 10 * S;
        expect(g.verdict('X', seq(), 'x')).toBe('wait');
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
    });

    it('a writer whose changeset was stored waits for nothing: after the next failure another identity is not held back for it', () => {
        const w = hubAt();
        const g = w.guard();
        // round 16: H is sent away after its probe was refused, and so waits for the document's turn (REQ-S177 (1): the
        // room tells the guard, `away`). Before, H was sent away at 100 ms by its changeset's own wait after a failed
        // append; that is now its cool-down (REQ-S176), and one cooling down is not waiting for the turn, so the test no
        // longer saw a waiter (mutant H210 survived)
        expect(attempt(g, 'z', 1, 'Z', 'refuse')).toBe('failed');
        w.clock.t = 10;
        expect(attempt(g, 'h', 1, 'H', 'ok', 'refused')).toBe('wait');
        g.away!('H');
        expect(waitersOf(w), 'H waits for the turn').toEqual(['H']);
        // H's changeset is stored once the document's wait is over (the probe's snapshot, then the append)
        w.clock.t = 2100;
        expect(attempt(g, 'h', 1, 'H', 'ok')).toBe('stored');
        expect(waitersOf(w), 'stored: H waits for nothing').toEqual([]);
        // Y fails, and comes back after its own wait (and its cool-down), 3.3 s after H was sent away (well within
        // APPEND_WAITER_MS): nobody is waiting, so it is tried
        w.clock.t = 2200;
        expect(attempt(g, 'y', 1, 'Y', 'refuse')).toBe('failed');
        w.clock.t = 3300;
        expect(g.verdict('y', 1, 'Y')).toBe('probe');
    });

    it('under one identity, its own waiting holds nothing back (A\'s case without `authenticate` and with `anonymousWriters: true`: LIM-146)', () => {
        const { w, g, seq } = marked();
        w.clock.t += M - 10 * S;
        expect(g.verdict('H', 1, 'x')).toBe('wait');
        w.clock.t += 10 * S;
        expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
    });
});

describe('R15P-A1, the author\'s further runs of the property (seeds 1043 and 3105 of 1 001–5 000): the turn\'s order, and when it holds', () => {
    /** X's appends are refused with the mark until the document's wait is M */
    const marked = () => {
        const w = hubAt();
        const g = w.guard();
        let seq = 0;
        for (let i = 0; i < 40; i++) {
            w.clock.t += M;
            expect(attempt(g, 'X', ++seq, 'x', 'reload')).toBe('failed');
        }
        return { w, g, seq: () => ++seq };
    };

    it('the order is of tries, not of the clock: H failed before X, a step of the clock made both failures one moment, and X still waits for H (seed 1043)', () => {
        const { w, g, seq } = marked();
        const t0 = w.clock.t;
        // the forced appends: H's, then X's
        w.clock.t = t0 + M;
        expect(attempt(g, 'H', 1, 'h', 'reload')).toBe('failed');
        w.clock.t = t0 + 2 * M;
        expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
        // the clock steps back to t0: both failures are stamped t0 when the ledger is next used (REQ-S153 point 2); H,
        // with its next changeset, is sent away by the document's wait, then and 10 s before the forced append
        w.clock.t = t0;
        expect(g.verdict('H', 2, 'h')).toBe('wait');
        w.clock.t = t0 + M - 10 * S;
        expect(g.verdict('H', 2, 'h')).toBe('wait');
        // the forced append is due; X comes first, and waits for H, whose last try came first (before: a tie, and X took it)
        w.clock.t = t0 + M;
        expect(g.verdict('X', seq(), 'x')).toBe('wait');
        expect(attempt(g, 'H', 2, 'h', 'ok')).toBe('stored');
    });

    it('a store moves its identity behind: G failed before H and has been stored since; back, it does not hold H back (seed 1043: G took the turn twice)', () => {
        const { w, g, seq } = marked();
        const t0 = w.clock.t;
        // the forced appends: G's, then H's
        w.clock.t = t0 + M;
        expect(attempt(g, 'G', 1, 'g', 'reload')).toBe('failed');
        w.clock.t = t0 + 2 * M;
        expect(attempt(g, 'H', 1, 'h', 'reload')).toBe('failed');
        const t1 = w.clock.t;
        // G, sent away by the document's wait, takes the next forced append and is stored
        w.clock.t = t1 + M - 20 * S;
        expect(g.verdict('G', 2, 'g')).toBe('wait');
        w.clock.t = t1 + M;
        expect(attempt(g, 'G', 2, 'g', 'ok')).toBe('stored');
        // X fails, and Y at once (the document's wait is 2 s); G comes back with its next changeset within it (round 16:
        // X's cool-down, REQ-S176, sends its second at once away; it was X twice)
        w.clock.t += S;
        expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
        expect(attempt(g, 'Y', 1, 'y', 'reload')).toBe('failed');
        w.clock.t += S;
        expect(g.verdict('G', 3, 'g')).toBe('wait');
        // the document's wait is over: H (its last failure within 2M, its last try before G's store) does not wait for G
        w.clock.t += S + 1;
        expect(g.verdict('H', 2, 'h')).not.toBe('wait');
    });

    it('the turn holds while the document is up: G is stored, and X, which failed within 2M, waits for H, sent away by the document\'s wait (seed 3105)', () => {
        const { w, g, seq } = marked();
        const t0 = w.clock.t;
        // H and G (neither has failed) are sent away by the document's wait; G takes the forced append and is stored
        w.clock.t = t0 + M - 20 * S;
        expect(g.verdict('H', 1, 'h')).toBe('wait');
        w.clock.t = t0 + M - 15 * S;
        expect(g.verdict('G', 1, 'g')).toBe('wait');
        w.clock.t = t0 + M;
        expect(attempt(g, 'G', 1, 'g', 'ok')).toBe('stored');
        expect(w.ledger().up).toBe(true);
        // X comes first and waits for H (before, the document up let it go, and its failures held H back again). An honest
        // identity that has failed gives way the same, up or down: the cost of 10 LIM-147
        w.clock.t += 1;
        expect(g.verdict('X', seq(), 'x')).toBe('wait');
        // G has never failed: it gives way to none, and its next changeset is stored before H comes
        expect(attempt(g, 'G', 2, 'g', 'ok')).toBe('stored');
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
        // H stored: nobody waits for anything, and X is tried
        expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
    });

    it('a writer sent away for the turn waits for it too: H, held back by G, which then left, is not overtaken by X (seed 1043: H lost its place after 30 s)', () => {
        const { w, g, seq } = marked();
        const t0 = w.clock.t;
        // H's forced append fails, then X's: H's last try came before X's
        w.clock.t = t0 + M;
        expect(attempt(g, 'H', 1, 'h', 'reload')).toBe('failed');
        w.clock.t = t0 + 2 * M;
        expect(attempt(g, 'X', seq(), 'x', 'reload')).toBe('failed');
        const t1 = w.clock.t;
        // G (never failed) is sent away by the document's wait and leaves; H, back, waits for G's turn (round 16: G is
        // sent away W + 10 s before the forced append, W now 60 s, REQ-S178; it was 40 s, W 30 s)
        w.clock.t = t1 + M - W - 10 * S;
        expect(g.verdict('G', 1, 'g')).toBe('wait');
        w.clock.t = t1 + M - 20 * S;
        expect(g.verdict('H', 2, 'h')).toBe('wait');
        // G is waiting no more (APPEND_WAITER_MS); the forced append is due; X comes first, and waits for H
        w.clock.t = t1 + M;
        expect(g.verdict('X', seq(), 'x')).toBe('wait');
        w.clock.t += S;
        expect(attempt(g, 'H', 2, 'h', 'ok')).toBe('stored');
    });
});

describe('R15P-A2 / 06 REQ-S154 point 1, REQ-S155: told once the send is done, not when it is rejected', () => {
    /** a room whose guard refuses every changeset, and a member whose connection's `send` answers `answer` */
    const roomWith = async (answer: () => unknown) => {
        const told: string[] = [];
        const guard = { verdict: () => 'refuse' as const, failed: () => {}, stored: () => {}, snapshot: () => {}, told: (c: string, s: number) => void told.push(`${c} ${s}`) };
        const room = (await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: (k: string) => k, appendGuard: guard } as RoomOptions))!;
        const conn: Connection = { send: (m) => (m.type === 'reject' ? answer() : undefined), close: () => {} };
        await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: 1 }, { user: 'u', role: 'writer' } as Identity);
        await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
        return told;
    };

    it('the room: a promise fulfilled is told, one fulfilled with false or rejected is not', async () => {
        expect(await roomWith(() => Promise.resolve(true))).toEqual(['A 1']);
        expect(await roomWith(() => Promise.resolve(undefined))).toEqual(['A 1']);
        expect(await roomWith(() => Promise.resolve(false))).toEqual([]);
        expect(await roomWith(() => Promise.reject(new Error('the socket closed')))).toEqual([]);
        expect(await roomWith(() => ({ then: (_ok: unknown, no: (e: unknown) => void) => no(new Error('gone')) }))).toEqual([]);
    });

    /** the hub, a transport whose `send` answers `answer` for the reject: is the record told? */
    const throughHub = async (answer: () => unknown) => {
        const clock = { t: 0 };
        const storage = new (class extends MemoryStorage {
            override async append(): Promise<void> {
                throw new Error('this entry is too large');
            }
        })();
        const hub = new Hub({ anonymousWriters: true, storage, now: () => clock.t, onError: () => {}, create: () => book(1, 4, 4), room: { clientId: (k: string) => k } });
        const H = hub as unknown as HubInside;
        const come = async (rejecting: boolean) => {
            let peer: ReturnType<Hub['accept']> | null = null;
            let closed = false;
            const frames: string[] = [];
            peer = hub.accept({
                send: (raw) => {
                    frames.push(raw);
                    return rejecting && raw.includes('UNSTORABLE') ? answer() : undefined;
                },
                close: () => {
                    if (closed) return;
                    closed = true;
                    void peer!.closed();
                },
            });
            await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: 1 }));
            await hub.idle();
            if (!closed) await peer.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] }));
            for (let i = 0; i < 4; i++) {
                await hub.idle();
                await new Promise<void>((r) => setImmediate(r));
            }
            if (!closed) {
                closed = true;
                await peer.closed();
            }
            await hub.idle();
            return frames.join('\n');
        };
        // three failures (each after a stored probe), then the refusal
        for (const wait of [0, 1.1 * S, 2.1 * S]) {
            clock.t += wait;
            await come(false);
        }
        clock.t += 4.1 * S;
        const last = await come(true);
        expect(last).toContain('UNSTORABLE');
        return H.ledgers.get('doc')!.toldKeys.has('1 A');
    };

    it('the hub: a transport `send` whose promise is rejected (an `async` send on a dropped connection) leaves the record untold', async () => {
        expect(await throughHub(() => Promise.reject(new Error('the socket closed before the frame went out')))).toBe(false);
    });

    it('control: fulfilled, or no promise at all, it is told', async () => {
        expect(await throughHub(() => Promise.resolve())).toBe(true);
        expect(await throughHub(() => undefined)).toBe(true);
    });

    it('told after its record went (the send\'s promise settled later, B\'s T6): nothing is marked, and the full ledger still holds a new changeset back', () => {
        const w = hubAt();
        const g = w.guard();
        // round 16: 1 024 writers, each its own identity (under one identity its cool-down, REQ-S176, held all but one back)
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 1;
            attempt(g, `c${i}`, 1, `u${i}`, 'refuse');
        }
        const L = w.ledger();
        expect(L.records.size).toBe(1024);
        // Z's changeset has no record (stored, or its record expired and went, before the answer's send settled)
        g.told!('Z', 9, 1);
        expect(L.toldKeys.size).toBe(0);
        // a mark with no record would be a record that may go (`spare`) and is none: the ledger would grow past its size
        expect(g.verdict('H', 1)).toBe('wait');
        expect(attempt(g, 'H', 1, '', 'refuse')).toBe('wait');
        expect(L.records.size).toBe(1024);
    });
});

describe('R15P-A3 / 06 REQ-S167: the boundary as stated (after T + 2M; by T + 2M + B inclusive)', () => {
    it('a full ledger whose records failed by T: at exactly T + 2M a new changeset still waits, a millisecond later it is tried', () => {
        const w = hubAt();
        const g = w.guard();
        // round 16: 1 024 writers, each its own identity (REQ-S176)
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 1;
            attempt(g, `c${i}`, 1, `u${i}`, 'refuse');
        }
        const T = w.clock.t;
        w.clock.t = T + 2 * M - 1023;
        // the first record failed at T − 1 023: it expires after T − 1 023 + 2M
        expect(g.verdict('H', 1)).toBe('wait');
        w.clock.t += 1;
        expect(g.verdict('H', 1)).not.toBe('wait');
    });

    it('a writer whose record failed at T, back every B: sent away at T + 2M, stored at T + 2M + B (no later)', () => {
        const w = hubAt();
        const g = w.guard();
        // the storage refuses everything with the mark: the record waits for its expiry (REQ-S91), T its failure
        // round 16: A and B are two identities (REQ-S176: B was held back by A's cool-down)
        w.clock.t = 1000;
        expect(attempt(g, 'A', 1, 'a', 'reload')).toBe('failed');
        w.clock.t += 1;
        expect(attempt(g, 'B', 1, 'b', 'reload')).toBe('failed');
        w.clock.t += 1;
        expect(attempt(g, 'A', 1, 'a', 'reload')).toBe('wait');
        const T = 1000;
        w.clock.t = T + 2 * M;
        // REQ-S167 (1) begins after T + 2M: at it, its record (stamped T) has not expired, and the document's wait holds
        expect(attempt(g, 'A', 1, 'a', 'ok')).toBe('wait');
        w.clock.t = T + 2 * M + 30 * S;
        expect(attempt(g, 'A', 1, 'a', 'ok')).toBe('stored');
    });

    it('REQ-S167 point 1 under several identities (REQ-S168): after T + 2M + APPEND_WAITER_MS nobody is sent away, though writers sent away for the turn wait for it too', () => {
        const w = hubAt();
        const g = w.guard();
        // a marked outage: Z fails at 0, Y at 1 s, H at 4 s, V at 9 s (each after the document's wait); from T = 9 s the
        // storage would store everything, and nobody comes until just before T + 2M
        const fail = (t: number, c: string, who: string) => {
            w.clock.t = t;
            expect(attempt(g, c, 1, who, 'reload')).toBe('failed');
        };
        fail(0, 'z', 'Z');
        fail(S, 'y', 'Y');
        fail(4 * S, 'h', 'H');
        fail(9 * S, 'v', 'V');
        const T = 9 * S;
        // Z comes back 10 s before T + 2M: its record has not expired and its probe would be late (REQ-S91): sent away
        // for that, it waits for the document's turn, with the earliest last try; then it leaves
        w.clock.t = T + 2 * M - 10 * S;
        expect(g.verdict('z', 1, 'Z')).toBe('wait');
        // after T + 2M only the turn sends a writer away: H and Y to Z (sent away within APPEND_WAITER_MS)
        w.clock.t = T + 2 * M + S;
        expect(g.verdict('h', 2, 'H')).toBe('wait');
        w.clock.t = T + 2 * M + 2 * S;
        expect(g.verdict('y', 2, 'Y')).toBe('wait');
        // Z's wait is over, but H, sent away for the turn, is waiting for it too: at T + 2M + APPEND_WAITER_MS V (which
        // failed after H) still yields to H (before, a writer sent away for the turn was not waiting, and lost its place)
        w.clock.t = T + 2 * M + W;
        expect(g.verdict('v', 2, 'V')).toBe('wait');
        // a millisecond later the document's last failure (T) is older than 2M + APPEND_WAITER_MS: nobody yields
        w.clock.t = T + 2 * M + W + 1;
        expect(w.ledger().waits('v', 'V')).toBe(false);
        expect(g.verdict('v', 2, 'V')).not.toBe('wait');
        expect(g.verdict('h', 2, 'H')).not.toBe('wait');
        expect(g.verdict('y', 2, 'Y')).not.toBe('wait');
    });
});

describe('R15P-A5 / 06 REQ-S125: a latest record refused and told is not what the client sends next', () => {
    it('while the document\'s wait holds, `waits` answers yes for it as for a client without a record', () => {
        const w = hubAt();
        const g = w.guard();
        // W's changeset is refused (three failures after stored probes) and told
        for (const wait of [0, 1.1 * S, 2.1 * S]) {
            w.clock.t += wait;
            expect(attempt(g, 'W', 1, '', 'refuse')).toBe('failed');
        }
        w.clock.t += 4.1 * S;
        const out: { refusal?: number } = {};
        expect(g.verdict('W', 1, undefined, out)).toBe('refuse');
        g.told!('W', 1, out.refusal);
        // an outage: two failed tries, the document's wait holds every changeset
        w.clock.t += 10 * S;
        expect(attempt(g, 'V', 1, '', 'refuse', 'refused')).toBe('wait');
        w.clock.t += 10;
        expect(attempt(g, 'V', 1, '', 'refuse', 'refused')).toBe('wait');
        w.clock.t += 10;
        const L = w.ledger();
        expect(L.up).toBe(false);
        expect(L.waits('U')).toBe(true);
        expect(L.waits('W')).toBe(true);
        // W's next changeset is indeed sent away
        expect(g.verdict('W', 2)).toBe('wait');
    });

    it('control: refused but not told, the session sends it again: `waits` answers for it (`refuse`: no)', () => {
        const w = hubAt();
        const g = w.guard();
        for (const wait of [0, 1.1 * S, 2.1 * S]) {
            w.clock.t += wait;
            attempt(g, 'W', 1, '', 'refuse');
        }
        w.clock.t += 4.1 * S;
        w.clock.t += 10 * S;
        attempt(g, 'V', 1, '', 'refuse', 'refused');
        w.clock.t += 10;
        attempt(g, 'V', 1, '', 'refuse', 'refused');
        w.clock.t += 10;
        expect(w.ledger().waits('W')).toBe(false);
    });
});

describe('R15P-A6 / 06 REQ-S142, REQ-S55: `room.now` given as undefined is not given', () => {
    it('the rooms get the hub\'s clock', () => {
        for (const room of [{}, { now: undefined }] as RoomOptions[]) {
            const w = hubAt(room);
            expect(w.H.roomOptions('doc').now).toBe(w.H.now);
        }
    });

    it('a clock given for the rooms is theirs', () => {
        const own = () => 5;
        const w = hubAt({ now: own });
        expect(w.H.roomOptions('doc').now).toBe(own);
    });
});

describe('REQ-S169 (round 15, the user\'s decision after 10 LIM-146): without `authenticate`, writing is opt-in', () => {
    const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: 1 });
    const submit = JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
    /** a connection that says hello and sends one changeset: the frames it got */
    const visit = async (hub: Hub, key = 'A') => {
        const frames: { type: string; code?: string; role?: string; user?: string }[] = [];
        const peer = hub.accept({ send: (raw) => void frames.push(JSON.parse(raw)), close: () => {} });
        await peer.message(hello(key));
        await hub.idle();
        await peer.message(submit);
        await hub.idle();
        await peer.closed();
        await hub.idle();
        return frames;
    };
    const welcome = (frames: { type: string; role?: string; user?: string }[]) => frames.find((f) => f.type === 'welcome');

    it('no `authenticate`, no option: every connection is the reader `anonymous`; its changeset is refused FORBIDDEN, nothing is appended', async () => {
        const storage = new MemoryStorage();
        const hub = new Hub({ storage, create: () => book(1, 4, 4), onError: () => {} });
        const frames = await visit(hub);
        expect(welcome(frames)).toMatchObject({ user: 'anonymous', role: 'reader' });
        expect(frames.some((f) => f.type === 'reject' && f.code === 'FORBIDDEN')).toBe(true);
        expect(frames.some((f) => f.type === 'ack')).toBe(false);
        expect(storage.appends).toBe(0);
    });

    it('`anonymousWriters: true`: every connection is the writer `anonymous`, as before round 15 (and LIM-146 applies)', async () => {
        const storage = new MemoryStorage();
        const hub = new Hub({ storage, create: () => book(1, 4, 4), onError: () => {}, anonymousWriters: true });
        const frames = await visit(hub);
        expect(welcome(frames)).toMatchObject({ user: 'anonymous', role: 'writer' });
        expect(frames.some((f) => f.type === 'ack')).toBe(true);
        expect(storage.appends).toBe(1);
    });

    it('with `authenticate` the option changes nothing: the identity is the one `authenticate` gives', async () => {
        for (const anonymousWriters of [undefined, false, true]) {
            const hub = new Hub({
                storage: new MemoryStorage(),
                create: () => book(1, 4, 4),
                onError: () => {},
                anonymousWriters,
                authenticate: (token) => ({ user: token ?? 'nobody', role: token === undefined ? 'reader' : 'writer' }),
            });
            expect(welcome(await visit(hub)), `anonymousWriters ${anonymousWriters}`).toMatchObject({ user: 'nobody', role: 'reader' });
        }
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 4), onError: () => {}, anonymousWriters: false, authenticate: () => ({ user: 'w', role: 'writer' }) });
        expect(welcome(await visit(hub))).toMatchObject({ user: 'w', role: 'writer' });
    });

    it('checked when the hub is made (REQ-S55): anything but true, false or undefined is a TypeError, not a writer', () => {
        for (const bad of ['true', 'false', 1, 0, null, {}, () => true]) {
            expect(() => new Hub({ storage: new MemoryStorage(), anonymousWriters: bad as never }), String(bad)).toThrow(TypeError);
            expect(() => new Hub({ storage: new MemoryStorage(), anonymousWriters: bad as never }), String(bad)).toThrow(/^Hub: anonymousWriters must be/);
        }
        for (const ok of [true, false, undefined]) expect(() => new Hub({ storage: new MemoryStorage(), anonymousWriters: ok })).not.toThrow();
    });

    it('read once (REQ-S128): turning it on after the hub was made lets nobody write', async () => {
        let reads = 0;
        let on = false;
        const opts = { storage: new MemoryStorage(), create: () => book(1, 4, 4), onError: () => {} } as HubOptions;
        Object.defineProperty(opts, 'anonymousWriters', { enumerable: true, get: () => (reads++, on) });
        const hub = new Hub(opts);
        expect(reads).toBe(1);
        on = true;
        expect(welcome(await visit(hub))).toMatchObject({ role: 'reader' });
        expect(reads).toBe(1);
    });

    it('a reader\'s changeset is not judged by the ledger (REQ-S44 step 1c): refused FORBIDDEN, never sent away, never waiting for the turn', async () => {
        const asked: string[] = [];
        const guard = { verdict: (c: string) => (asked.push(c), 'wait' as const), failed: () => {}, stored: () => {}, snapshot: () => {} };
        const room = (await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: (k: string) => k, appendGuard: guard } as RoomOptions))!;
        const sent: { type: string; code?: string }[] = [];
        let closed = false;
        const conn: Connection = { send: (m) => void sent.push(m as { type: string; code?: string }), close: () => void (closed = true) };
        await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'R', conn: 1 }, { user: 'r', role: 'reader' } as Identity);
        await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        expect(asked).toEqual([]);
        expect(sent.some((m) => m.type === 'reject' && m.code === 'FORBIDDEN')).toBe(true);
        expect(closed).toBe(false);
        // control: a writer's changeset is judged (and sent away here)
        const conn2: Connection = { send: () => {}, close: () => {} };
        await room.join(conn2, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'W', conn: 1 }, { user: 'w', role: 'writer' } as Identity);
        await room.receive(conn2, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        expect(asked).toEqual(['W']);
    });
});
