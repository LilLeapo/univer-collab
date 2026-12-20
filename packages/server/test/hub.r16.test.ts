/**
 * Round 16 of the protocol review (docs/reviews/2026-12-12-r16-triage-protocol.md), the hub and the room; the property is
 * `hub.flood.r16.test.ts`, these are its parts:
 * - R16P-A1 (06 REQ-S176): after a failed append of an identity (each stops the room) its changesets wait, R, then
 *   doubling with each further failed append up to M; it ends after 2M without one (not on a store); while it lasts the
 *   identity is not waiting for the turn, and nobody gives the turn to it;
 * - R16P-A1 (06 REQ-S177, A's QA1): a writer disconnected by a stop, or sent away after its probe was refused, is waiting
 *   for the document's turn;
 * - R16P-A2 (06 REQ-S178): the hub takes no APPEND_WAITER_MS below APPEND_WAITER_LEAST_MS (60 s, twice 07's longest
 *   back-off, REQ-C82);
 * - R16P-A4 (REQ-S154 point 1): a `told` marks only the record the verdict refused; round 17 (R17P-A2): and only for the
 *   refusal it answers, by its number (the new record under the same key was refused too);
 * - R16P-A5 (REQ-S155, 10 LIM-139): a transport `send` that answers false (at once, or as what its promise is fulfilled
 *   with) did not send: the refusal is not told, and the connection is dismissed;
 * - reviewer B's surviving mutants H15, H17 (the ledger's tables of identities are bounded), R05 (a second hello of the
 *   same connection and client id is no join), R09 (a stopped room answers nothing).
 */
import type { Connection, Identity, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { APPEND_WAITER_LEAST_MS, LIMITS, PROTOCOL_VERSION, RECONNECT_MOST_MS } from '@univer-collab/protocol';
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
    away?(who: string): void;
}
interface Ledger {
    up: boolean;
    records: Map<string, { at: number; who: string; refused: boolean; refusal: number }>;
    toldKeys: Set<string>;
    tried: Map<string, { n: number; failed: boolean; stops: number; stopAt: number }>;
    waiters: Map<string, number>;
    waits(c: string, who?: string): boolean;
}
interface HubInside {
    ledgers: Map<string, Ledger>;
    steps: { steps: number; back: number };
    roomOptions(unit: string): RoomOptions & { appendGuard: Guard };
}

function hubAt(room: RoomOptions = {}) {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, onError: () => {}, room: { clientId: (k: string) => k, ...room } });
    const H = hub as unknown as HubInside;
    return { clock, hub, H, guard: (unit = 'doc') => H.roomOptions(unit).appendGuard, ledger: (unit = 'doc') => H.ledgers.get(unit)! };
}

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

/** the cool-down after the n-th failed append of an identity since it was quiet (REQ-S176) */
const cool = (n: number) => Math.min(M, R * 2 ** (n - 1));

describe('R16P-A1 / 06 REQ-S176: an identity whose append failed cools down', () => {
    it('its changesets wait R after its first failed append, doubling with each further one up to M; another identity\'s do not', () => {
        const w = hubAt();
        const g = w.guard();
        let seq = 0;
        for (let n = 1; n <= 12; n++) {
            expect(attempt(g, 'X', ++seq, 'x', 'refuse'), `X's failed append ${n}`).toBe('failed');
            const at = w.clock.t;
            expect(w.ledger().tried.get('x')).toMatchObject({ stops: n, stopAt: at });
            // a fresh changeset of X, under another client id too, waits for the whole cool-down
            w.clock.t = at + cool(n) - 1;
            expect(g.verdict('X', seq + 1, 'x')).toBe('wait');
            expect(g.verdict(`X${n}`, 1, 'x')).toBe('wait');
            expect(w.ledger().waits('X', 'x')).toBe(true);
            // not waiting for the turn while it cools down (REQ-S177's `waiters`)
            expect(w.ledger().waiters.has('x')).toBe(false);
            // H, another identity, is judged as before (the document is down after X's failure: a probe)
            expect(g.verdict('H', n, 'h')).toBe('probe');
            w.clock.t = at + cool(n);
        }
        expect(cool(9)).toBe(256 * S);
        expect(cool(10)).toBe(M);
        expect(cool(12)).toBe(M);
    });

    it('it ends after 2M without a failed append of the identity, not before, and not on a store', () => {
        const w = hubAt();
        const g = w.guard();
        let seq = 0;
        for (let n = 1; n <= 5; n++) {
            expect(attempt(g, 'X', ++seq, 'x', 'refuse')).toBe('failed');
            w.clock.t += cool(n);
        }
        // X stores: the cool-down goes on counting (an attacker that stores now and then would end it at will)
        expect(attempt(g, 'X', ++seq, 'x', 'ok')).toBe('stored');
        expect(w.ledger().tried.get('x')!.stops).toBe(5);
        expect(attempt(g, 'X', ++seq, 'x', 'refuse')).toBe('failed');
        expect(w.ledger().tried.get('x')!.stops).toBe(6);
        // exactly 2M after it: not quiet for longer than 2M yet
        let last = w.clock.t;
        w.clock.t = last + 2 * M;
        expect(attempt(g, 'X', ++seq, 'x', 'refuse')).toBe('failed');
        expect(w.ledger().tried.get('x')!.stops).toBe(7);
        last = w.clock.t;
        // a millisecond more: quiet, and the next failed append is the first again (H stores just before it, so that the
        // document's own wait, which X's failures in a row lengthen, does not hold X back too)
        w.clock.t = last + 2 * M + 1;
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
        expect(attempt(g, 'X', ++seq, 'x', 'refuse')).toBe('failed');
        expect(w.ledger().tried.get('x')!.stops).toBe(1);
        w.clock.t += R - 1;
        expect(g.verdict('X', ++seq, 'x')).toBe('wait');
        w.clock.t += 1;
        expect(g.verdict('X', seq, 'x')).not.toBe('wait');
    });

    it('nobody gives the turn to an identity that cools down (it could not take it); once it is over, it is given', () => {
        const w = hubAt();
        const g = w.guard();
        // H failed once (a passing failure) and stored since: it has failed here, so it gives way to waiting identities
        // tried before it
        expect(attempt(g, 'H', 1, 'h', 'refuse')).toBe('failed');
        w.clock.t += cool(1);
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
        // X fails: it cools down for R from now
        w.clock.t += 10;
        expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
        const xAt = w.clock.t;
        // H stores again (its own cool-down was over long ago): X's last try is now older than H's
        w.clock.t += 10;
        expect(attempt(g, 'H', 2, 'h', 'ok')).toBe('stored');
        // X is waiting (the stop disconnected it, REQ-S177), but it cools down: H does not yield to it
        w.clock.t += 5;
        g.away!('x');
        expect(w.ledger().waiters.has('x')).toBe(true);
        expect(g.verdict('H', 3, 'h')).toBe('go');
        // X's cool-down is over and X is waiting: H yields to it
        w.clock.t = xAt + cool(1);
        g.away!('x');
        expect(g.verdict('H', 3, 'h')).toBe('wait');
    });

    it('the ledger is kept while a cool-down lasts: an attacker that has its refused seq stored after all does not start again from R', () => {
        const w = hubAt();
        const g = w.guard();
        // X's changeset 1 is refused; after its cool-down X sends seq 1 again with what the storage stores: its record goes,
        // the document is up, nothing else is recorded. The ledger stays (it went at this store), with X's count
        expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
        w.clock.t += cool(1);
        expect(attempt(g, 'X', 1, 'x', 'ok')).toBe('stored');
        expect(w.ledger().records.size).toBe(0);
        expect(w.ledger().up).toBe(true);
        expect(w.ledger().tried.get('x')!.stops).toBe(1);
        w.clock.t += 5;
        expect(attempt(g, 'X', 2, 'x', 'refuse')).toBe('failed');
        expect(w.ledger().tried.get('x')!.stops).toBe(2);
        w.clock.t += cool(2) - 1;
        expect(g.verdict('X', 3, 'x')).toBe('wait');
        // 2M after its last failed append, at the next store, the ledger goes (nothing to remember)
        w.clock.t += cool(2) + 1;
        expect(attempt(g, 'X', 2, 'x', 'ok')).toBe('stored');
        expect(w.H.ledgers.has('doc')).toBe(true);
        w.clock.t += 2 * M;
        expect(attempt(g, 'Y', 1, 'y', 'ok')).toBe('stored');
        expect(w.H.ledgers.has('doc')).toBe(false);
    });

    it('REQ-S153: a clock that steps back takes the stamps of the identities\' failed appends back with it', () => {
        const w = hubAt();
        const g = w.guard();
        w.clock.t = 10 * 60 * S;
        let seq = 0;
        for (let n = 1; n <= 9; n++) {
            expect(attempt(g, 'X', ++seq, 'x', 'refuse')).toBe('failed');
            w.clock.t += cool(n);
        }
        // the 9th stamped at 10 min + 255 s; the clock steps back by an hour (its next reading is lower than the last)
        const stamp = w.ledger().tried.get('x')!.stopAt;
        w.clock.t -= 60 * 60 * S;
        const back = w.clock.t;
        expect(g.verdict('X', ++seq, 'x')).toBe('wait');
        expect(w.ledger().tried.get('x')!.stopAt).toBe(back);
        expect(stamp).toBeGreaterThan(back);
        // the cool-down (256 s) runs from `back`, not from a stamp an hour ahead of now
        w.clock.t = back + cool(9);
        expect(g.verdict('X', seq, 'x')).not.toBe('wait');
    });
});

const helloOf = (unit: string, key: string, conn: number, token?: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn, ...(token === undefined ? {} : { token }) });
const submitOf = (seq: number, base: number) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(`v${seq}`) })] });

interface Frame {
    type: string;
    code?: string;
    seq?: number;
    rev?: number;
    msg?: string;
}

/** a hub of authenticated writers (token: the user; `r:<user>` a reader) whose storage refuses what `refuse` says */
function world(refuse: { append?: (client: string) => boolean | 'later'; snapshot?: () => boolean } = {}) {
    const clock = { t: 0 };
    const reports: string[] = [];
    const storage = new MemoryStorage();
    const append = storage.append.bind(storage);
    const save = storage.saveSnapshot.bind(storage);
    storage.append = async (unit, entry) => {
        if (refuse.append?.(entry.client) === true) throw new Error(`append of ${entry.client} refused`);
        return append(unit, entry);
    };
    storage.saveSnapshot = async (unit, s) => {
        if (refuse.snapshot?.() === true) throw new Error('snapshot refused');
        return save(unit, s);
    };
    const hub = new Hub({
        storage,
        create: () => book(1, 2, 2),
        now: () => clock.t,
        onError: (_u, m) => void reports.push(m),
        authenticate: (token) => (token === undefined ? null : token.startsWith('r:') ? { user: token.slice(2), role: 'reader' } : { user: token, role: 'writer' }),
        room: { clientId: (k: string) => k },
    });
    const H = hub as unknown as HubInside;
    let conns = 0;
    const connect = (token: string, key: string, send?: (f: Frame) => unknown) => {
        const c = { frames: [] as Frame[], closed: false, closes: 0, peer: null as unknown as ReturnType<Hub['accept']> };
        c.peer = hub.accept({
            send: (raw) => {
                const f = JSON.parse(raw) as Frame;
                c.frames.push(f);
                return send?.(f) as undefined;
            },
            close: () => {
                c.closes++;
                if (c.closed) return;
                c.closed = true;
                void c.peer.closed();
            },
        });
        return {
            c,
            hello: async () => {
                await c.peer.message(helloOf('doc', key, ++conns, token));
                await hub.idle();
                return c.frames.find((f) => f.type === 'welcome');
            },
            submit: async (seq: number, base = 0) => {
                await c.peer.message(submitOf(seq, base));
                await hub.idle();
                await new Promise<void>((r) => setImmediate(r));
            },
        };
    };
    return { clock, hub, H, reports, connect, ledger: () => H.ledgers.get('doc')! };
}

describe('R16P-A1 / 06 REQ-S177: a writer disconnected by a stop is waiting for the document\'s turn', () => {
    it('every writer member of a room stopped by a failed append of an identity that had failed here before is waiting (each identity once; 10 LIM-168: whether or not it has anything to send); readers are not; the next try is theirs', async () => {
        const w = world({ append: (client) => client.startsWith('X') });
        const members = async () => {
            const all = [w.connect('h', 'H1'), w.connect('h', 'H2'), w.connect('r:r', 'R1'), w.connect('x', 'X1')];
            for (const k of all) expect(await k.hello()).toBeDefined();
            return all;
        };
        // X's first failed append: the room stops, every member is disconnected; nobody is waiting (an honest writer whose
        // append failed once gives the others no turn: they may have nothing to send, LIM-147)
        const first = await members();
        await first[3]!.submit(1);
        for (const k of first) expect(k.c.closed).toBe(true);
        const L = w.ledger();
        expect([...L.waiters.keys()]).toEqual([]);
        // after its cool-down X fails again, the others connected: now they are waiting
        w.clock.t += cool(1);
        const again = await members();
        await again[3]!.submit(2);
        for (const k of again) expect(k.c.closed).toBe(true);
        expect([...L.waiters.keys()].sort()).toEqual(['h', 'x']);
        // X comes back after its cool-down, first: H (waiting, never tried) has the turn; X is sent away, nothing stops
        w.clock.t += cool(2);
        const x2 = w.connect('x', 'X1');
        expect(await x2.hello()).toBeDefined();
        await x2.submit(3);
        expect(x2.c.frames.some((f) => f.type === 'error' && f.code === 'UNAVAILABLE' && f.msg === 'this changeset could not be stored; try again later')).toBe(true);
        expect(x2.c.closed).toBe(true);
        // H comes back within W: stored
        w.clock.t += 2 * S;
        const h3 = w.connect('h', 'H1');
        expect(await h3.hello()).toBeDefined();
        await h3.submit(1);
        expect(h3.c.frames.some((f) => f.type === 'ack' && f.seq === 1)).toBe(true);
    });

    it('A\'s QA1: a writer sent away because its probe was refused is waiting for the turn too', async () => {
        let snapshots = true;
        const w = world({ append: (client) => client.startsWith('X'), snapshot: () => !snapshots });
        const x = w.connect('x', 'X1');
        await x.hello();
        await x.submit(1);
        expect(w.ledger().up).toBe(false);
        // the storage refuses snapshots now: P's changeset is probed first, the probe is refused, P is sent away
        snapshots = false;
        w.clock.t += 5;
        const p = w.connect('p', 'P1');
        await p.hello();
        await p.submit(1);
        expect(p.c.frames.some((f) => f.type === 'error' && f.msg === 'the storage is unavailable; try again later')).toBe(true);
        expect(w.ledger().waiters.has('p')).toBe(true);
    });
});

describe('R16P-A2 / 06 REQ-S178: APPEND_WAITER_MS is at least twice the longest back-off', () => {
    it('the constants: 07\'s longest back-off 30 s, the least and the default APPEND_WAITER_MS 60 s', () => {
        expect(RECONNECT_MOST_MS).toBe(30_000);
        expect(APPEND_WAITER_LEAST_MS).toBe(2 * RECONNECT_MOST_MS);
        expect(W).toBe(APPEND_WAITER_LEAST_MS);
    });

    it('the hub refuses less (A\'s 10 s), Infinity, and what is no whole number; takes 60 s and more', () => {
        const make = (APPEND_WAITER_MS: unknown) => () => new Hub({ storage: new MemoryStorage(), room: { limits: { APPEND_WAITER_MS } as unknown as RoomOptions['limits'] } });
        for (const bad of [10_000, 30_000, 59_999, Infinity, 0]) expect(make(bad), String(bad)).toThrow(`Hub: room.limits.APPEND_WAITER_MS must be a whole number, ${APPEND_WAITER_LEAST_MS} or more, got ${String(bad)}`);
        // what is no whole number at all is refused by the check every limit has (REQ-S55)
        for (const bad of [60_000.5, Number.NaN, -1]) expect(make(bad), String(bad)).toThrow(/^Hub: room\.limits\.APPEND_WAITER_MS must be a whole number/);
        expect(make('60000')).toThrow(RangeError);
        for (const good of [undefined, 60_000, 90_000, 3_600_000]) expect(make(good), String(good)).not.toThrow();
    });
});

describe('R16P-A4 / 06 REQ-S154 point 1: a `told` marks only the record the verdict refused', () => {
    /** X's changeset 1: two strikes (an append of H stored between its failures), so its next verdict is `refuse` */
    const struck = () => {
        const w = hubAt();
        const g = w.guard();
        expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
        w.clock.t += cool(1);
        expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
        expect(attempt(g, 'H', 2, 'h', 'ok')).toBe('stored');
        w.clock.t += cool(2);
        expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
        expect(attempt(g, 'H', 3, 'h', 'ok')).toBe('stored');
        w.clock.t += cool(3);
        return { w, g };
    };

    it('told before any refusal: nothing; told after the refusal: the record is told', () => {
        const { w, g } = struck();
        g.told!('X', 1, 1);
        expect(w.ledger().toldKeys.has('1 X')).toBe(false);
        const out: { refusal?: number } = {};
        expect(g.verdict('X', 1, 'x', out)).toBe('refuse');
        // round 17 (R17P-A2): without the refusal's number a told answers none
        g.told!('X', 1);
        expect(w.ledger().toldKeys.has('1 X')).toBe(false);
        g.told!('X', 1, out.refusal);
        expect(w.ledger().toldKeys.has('1 X')).toBe(true);
    });

    it('A\'s r16a-told-late: the refused record expired, the same changeset failed again (a new record); the late told records nothing', () => {
        const { w, g } = struck();
        const out: { refusal?: number } = {};
        expect(g.verdict('X', 1, 'x', out)).toBe('refuse');
        const refused = w.ledger().records.get('1 X')!;
        expect(refused.refused).toBe(true);
        // the refused record expires; X's changeset 1 is sent again and fails: a new record under the same key
        w.clock.t = refused.at + 2 * M + 1;
        expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
        const fresh = w.ledger().records.get('1 X')!;
        expect(fresh).not.toBe(refused);
        expect(fresh.refused).toBe(false);
        const before = w.ledger().waits('X', 'x');
        // the old send settles now
        g.told!('X', 1, out.refusal);
        expect(w.ledger().toldKeys.has('1 X')).toBe(false);
        expect(w.ledger().waits('X', 'x')).toBe(before);
    });

    it("round 17, R17P-A2 (A's r17a-told-again): the new record was refused too, its reject not handed over; the old told records nothing, the new one's does", () => {
        const { w, g } = struck();
        const old: { refusal?: number } = {};
        expect(g.verdict('X', 1, 'x', old)).toBe('refuse');
        const refused = w.ledger().records.get('1 X')!;
        // the refused record expires; X's changeset 1 is sent again and fails three times with stores between: refused again
        w.clock.t = refused.at + 2 * M + 1;
        let hs = 3;
        for (let n = 1; n <= 3; n++) {
            expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
            expect(attempt(g, 'H', ++hs, 'h', 'ok')).toBe('stored');
            w.clock.t += cool(n);
        }
        const fresh = w.ledger().records.get('1 X')!;
        expect(fresh).not.toBe(refused);
        const now: { refusal?: number } = {};
        expect(g.verdict('X', 1, 'x', now)).toBe('refuse');
        expect(fresh.refused).toBe(true);
        expect(now.refusal).not.toBe(old.refusal);
        // the new reject's send was rejected (no told for it); the old send settles now: it answers the old refusal only
        g.told!('X', 1, old.refusal);
        expect(w.ledger().toldKeys.has('1 X')).toBe(false);
        g.told!('X', 1, now.refusal);
        expect(w.ledger().toldKeys.has('1 X')).toBe(true);
    });
});

describe('R16P-A5 / 06 REQ-S155, 10 LIM-139: a transport that answers false did not send', () => {
    /** X's changeset 1 to be refused (two strikes), X back on a connection whose transport answers the reject with `answer` */
    async function refusedWith(answer: () => unknown) {
        const w = world({ append: (client) => client === 'X1' });
        const L = () => w.ledger();
        const h = w.connect('h', 'H1');
        await h.hello();
        let hs = 0;
        for (let n = 1; n <= 3; n++) {
            const x = w.connect('x', 'X1');
            await x.hello();
            await x.submit(1);
            w.clock.t += 5;
            const h2 = w.connect('h', 'H1');
            await h2.hello();
            await h2.submit(++hs);
            w.clock.t += cool(n);
        }
        const x = w.connect('x', 'X1', (f) => (f.type === 'reject' ? answer() : undefined));
        await x.hello();
        await x.submit(1);
        await new Promise<void>((r) => setImmediate(r));
        return { w, x, told: L().toldKeys.has('1 X1') };
    }

    it('false at once: not told; the connection is dismissed, nothing reported', async () => {
        const { w, x, told } = await refusedWith(() => false);
        expect(x.c.frames.some((f) => f.type === 'reject' && f.code === 'UNSTORABLE')).toBe(true);
        expect(told).toBe(false);
        expect(x.c.closed).toBe(true);
        expect(w.reports.filter((m) => m.startsWith('the transport'))).toEqual([]);
    });

    it('a promise fulfilled with false: the same', async () => {
        const { w, x, told } = await refusedWith(() => Promise.resolve(false));
        expect(told).toBe(false);
        expect(x.c.closed).toBe(true);
        expect(w.reports.filter((m) => m.startsWith('the transport'))).toEqual([]);
    });

    it('controls: nothing, true, a promise fulfilled with undefined: told, the connection stays', async () => {
        for (const answer of [() => undefined, () => true, () => Promise.resolve(undefined)]) {
            const { x, told } = await refusedWith(answer);
            expect(told).toBe(true);
            expect(x.c.closed).toBe(false);
        }
    });
});

describe('reviewer B\'s surviving mutants H15, H17: the ledger\'s tables of identities are bounded (06 REQ-S168)', () => {
    it('H17: 2 500 identities each fail once: the order of tries keeps the 1 024 tried most recently', () => {
        const w = hubAt();
        const g = w.guard();
        for (let i = 0; i < 2500; i++) {
            w.clock.t += 2;
            g.failed(`c${i}`, 1, false, `u${i}`);
        }
        const tried = w.ledger().tried;
        expect(tried.size).toBe(1024);
        expect(tried.has('u2499')).toBe(true);
        expect(tried.has('u1475')).toBe(false);
    });

    it('H15: 300 identities are sent away: at most MAX_WAITERS (64) are waiting, the ones tried least recently kept', () => {
        const w = hubAt();
        const g = w.guard();
        // the document is down with its wait at M: everyone is sent away
        for (let n = 1; n <= 12; n++) {
            w.clock.t += M;
            g.failed('X', n, true, `x${n}`);
        }
        w.clock.t += 5;
        for (let i = 0; i < 300; i++) expect(g.verdict(`c${i}`, 1, `u${i}`)).toBe('wait');
        expect(w.ledger().waiters.size).toBe(64);
    });
});

describe('R16P-A7 / 06 REQ-S168, REQ-S153: the turn\'s state (reviewer A\'s mutants n1, n2, n5; n3 and n4 are H15 and H17 above)', () => {
    it('n5 / 10 LIM-167: past MAX_WAITERS the waiter tried most recently is forgotten, not the one sent away first', () => {
        const w = hubAt();
        const g = w.guard();
        // `late` was tried (stored) most recently of the waiters; then the document's wait (two failures of X) sends
        // everyone away (`late` has not failed: no cool-down, it is waiting as the others are)
        g.failed('X', 0, false, 'x');
        w.clock.t = 15;
        g.stored('Y', 1, 'late');
        w.clock.t = 16;
        g.failed('X', 1, false, 'x');
        w.clock.t = 17;
        g.failed('X', 2, false, 'x');
        w.clock.t = 20;
        for (let i = 0; i < 64; i++) expect(g.verdict(`c${i}`, 1, `w${i}`)).toBe('wait');
        expect(g.verdict('Y', 2, 'late')).toBe('wait');
        const L = w.ledger();
        expect([L.waiters.size, L.waiters.has('late'), L.waiters.has('w0')]).toEqual([64, false, true]);
    });

    it('n2: a store moves an identity behind, but it has failed here all the same: it still gives way to a waiter tried less recently', () => {
        const w = hubAt();
        const g = w.guard();
        g.failed('X', 1, false, 'x');
        w.clock.t = 1000;
        g.failed('X', 2, false, 'x');
        // H is sent away by the document's wait (two failures: 2 s): it waits for the turn
        w.clock.t = 1010;
        expect(g.verdict('H', 1, 'h')).toBe('wait');
        // X's changeset is stored (the document is up), and X comes again after its cool-down (2 s after its second
        // failure), within APPEND_WAITER_MS: it gives way to H
        w.clock.t = 3000;
        g.stored('X', 3, 'x');
        w.clock.t = 3010;
        expect(w.ledger().up).toBe(true);
        expect(g.verdict('X', 4, 'x')).toBe('wait');
        // H comes back: stored
        expect(attempt(g, 'H', 1, 'h', 'ok')).toBe('stored');
        expect(attempt(g, 'X', 4, 'x', 'ok')).toBe('stored');
    });

    it('n1: a step back of the clock lowers the times of the waiters too: one sent away while the clock read a day ahead stops holding a failed identity back APPEND_WAITER_MS after the step', () => {
        const w = hubAt();
        const g = w.guard();
        const DAY = 86_400_000;
        w.clock.t = DAY;
        g.failed('X', 1, false, 'x');
        w.clock.t = DAY + 10;
        g.failed('X', 2, false, 'x');
        w.clock.t = DAY + 20;
        expect(g.verdict('H', 1, 'h')).toBe('wait');
        // the step back; H does not come back
        w.clock.t = S;
        g.verdict('Z', 1, 'z');
        expect(w.ledger().waiters.get('h')).toBe(S);
        w.clock.t = S + W + S;
        expect(g.verdict('X', 3, 'x')).not.toBe('wait');
    });
});

describe('10 LIM-166: a cool-down is forgotten with its identity\'s try', () => {
    it('1 024 other identities failed after X on the document: X is forgotten, and its next failed append cools it down R, as a first', () => {
        const w = hubAt();
        const g = w.guard();
        g.failed('X', 1, false, 'x');
        w.clock.t = cool(1);
        g.failed('X', 2, false, 'x');
        expect(w.ledger().tried.get('x')?.stops).toBe(2);
        // round 19 (R19P-A1, LIM-166 (1)): identities that only stored go first (1 024 that stored once each took X's place
        // here; `hub.r19.test.ts`)
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 1;
            g.failed(`c${i}`, 1, false, `u${i}`);
        }
        expect(w.ledger().tried.has('x')).toBe(false);
        w.clock.t += cool(2);
        g.failed('X', 3, false, 'x');
        expect(w.ledger().tried.get('x')?.stops).toBe(1);
        // its cool-down is R (the document, down after 1 027 failures, keeps everyone waiting here: asked of x's own)
        const cooling = (at: number) => (w.ledger() as unknown as { cooling(who: string, now: number): boolean }).cooling('x', at);
        expect([cooling(w.clock.t + cool(1) - 1), cooling(w.clock.t + cool(1))]).toEqual([true, false]);
    });
});

describe('06 REQ-S154, REQ-S168 (round 16, the author\'s): a writer the full ledger sends away is not waiting for the turn', () => {
    it('1 024 identities hold a record each; a new one is sent away untried, and nobody gives way to it', () => {
        const w = hubAt();
        const g = w.guard();
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 2;
            g.snapshot('stored', true);
            g.failed(`c${i}`, 1, false, `u${i}`);
        }
        w.clock.t += 5;
        expect(g.verdict('N', 1, 'n')).toBe('wait');
        const L = w.ledger();
        expect(L.waiters.has('n')).toBe(false);
        expect(L.waits('N', 'n')).toBe(true);
        expect(L.waiters.has('n')).toBe(false);
        // u0 (failed, past its own wait and cool-down) is tried: no full-ledger writer holds it back
        w.clock.t += 2 * S;
        expect(g.verdict('c0', 1, 'u0')).not.toBe('wait');
    });
});

const initial = book(1, 2, 2);
const roomHello = (key: string, conn: number) => ({ type: 'hello' as const, v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn });
const writer = { user: 'u', role: 'writer' } as Identity;
const link = (log: { type: string }[]): Connection => ({ send: (m) => void log.push(m as { type: string }), close: () => {} });
const roomOf = async (opts: Partial<RoomOptions> = {}) => (await Room.create('doc', new MemoryStorage(), initial, { clientId: (k: string) => k, now: () => 0, onEvent: () => {}, ...opts } as RoomOptions))!;

describe('reviewer B\'s surviving mutants R05, R09: the room\'s joins and a stopped room', () => {
    it('R05 (05 §presence point 3): a second hello on the same connection with the same client id is no join: the others are told nothing', async () => {
        const room = await roomOf();
        const seenByB: { type: string }[] = [];
        const a = link([]);
        await room.join(a, roomHello('a', 1), writer);
        await room.join(link(seenByB), roomHello('b', 2), writer);
        await room.receive(a, { type: 'presence', state: { n: 1 } });
        seenByB.length = 0;
        await room.join(a, roomHello('a', 1), writer);
        expect(seenByB).toEqual([]);
    });

    it('R09: a room that has stopped answers nothing to a connection that was its member (a stop, and a close)', async () => {
        for (const stop of ['append', 'close'] as const) {
            const storage = new MemoryStorage();
            storage.append = async () => {
                throw new Error('refused');
            };
            const room = (await Room.create('doc', storage, initial, { clientId: (k: string) => k, now: () => 0, onEvent: () => {} } as RoomOptions))!;
            const seen: { type: string }[] = [];
            const a = link(seen);
            await room.join(a, roomHello('a', 1), writer);
            if (stop === 'append') await room.receive(a, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
            else await room.close();
            expect(seen.some((f) => f.type === 'error')).toBe(true);
            seen.length = 0;
            await room.receive(a, { type: 'ping', t: 7 });
            await room.receive(a, { type: 'presence', state: { n: 2 } });
            expect(seen, stop).toEqual([]);
        }
    });
});

describe('06 REQ-S177: what the room tells the guard (`away`), and when', () => {
    /** a room whose guard records `away` and answers `verdict` as told; members a and b writers, r a reader */
    const guarded = async (storage: MemoryStorage, verdict: 'go' | 'probe', limits: object = {}) => {
        const aways: string[] = [];
        const guard = {
            verdict: () => verdict,
            failed: () => {},
            stored: () => {},
            snapshot: () => {},
            away: (who: string, stop?: boolean) => void aways.push(`${who}${stop === true ? ' stop' : ''}`),
        };
        const room = (await Room.create('doc', storage, initial, { clientId: (k: string) => k, now: () => 0, onEvent: () => {}, appendGuard: guard, limits } as RoomOptions))!;
        const a = link([]);
        await room.join(a, roomHello('a', 1), { user: 'ua', role: 'writer' } as Identity);
        await room.join(link([]), roomHello('a2', 2), { user: 'ua', role: 'writer' } as Identity);
        await room.join(link([]), roomHello('b', 3), { user: 'ub', role: 'writer' } as Identity);
        await room.join(link([]), roomHello('r', 4), { user: 'ur', role: 'reader' } as Identity);
        return { room, a, aways };
    };
    const reload = () => Object.assign(new Error('load the document again'), { reload: true });

    it('a failed append: each writer identity once, with `stop`; no reader', async () => {
        const storage = new MemoryStorage();
        storage.append = async () => {
            throw new Error('refused');
        };
        const { room, a, aways } = await guarded(storage, 'go');
        await room.receive(a, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        expect(aways.sort()).toEqual(['ua stop', 'ub stop']);
    });

    it('a refused probe: its author, without `stop`', async () => {
        const storage = new MemoryStorage();
        storage.saveSnapshot = async () => {
            throw new Error('disk full');
        };
        const { room, a, aways } = await guarded(storage, 'probe');
        await room.receive(a, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        expect(aways).toEqual(['ua']);
    });

    it('a stop that is no failed append (a periodic snapshot refused with the mark of REQ-S57, a probe refused with it): nothing', async () => {
        for (const kind of ['periodic', 'probe'] as const) {
            const storage = new MemoryStorage();
            storage.saveSnapshot = async () => {
                throw reload();
            };
            const { room, a, aways } = await guarded(storage, kind === 'probe' ? 'probe' : 'go', { SNAPSHOT_EVERY: 1 });
            await room.receive(a, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
            expect(room.dead, kind).toBe(true);
            expect(aways, kind).toEqual([]);
        }
    });
});

