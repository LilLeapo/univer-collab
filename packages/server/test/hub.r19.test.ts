/**
 * Round 19 of the protocol review (docs/reviews/2026-12-13-r19-triage-protocol.md), the hub:
 *
 * - R19P-A1 (06 REQ-S129, REQ-S44 point 4, REQ-S168 point 3; 10 LIM-110, LIM-166): the ledgers set aside because REQ-S126
 *   keeps them counted towards MAX_LEDGERS. With 1 025 of them (documents an attacker made fail once each and kept a
 *   connection to) the cap was exceeded for ever, and the ledger of a document the attacker kept failing went whenever
 *   it was up and had no room, a minute or two after its last failure: every failure of the attacking identities was a
 *   first one (a cool-down of R, nobody registered as waiting, REQ-S176, REQ-S177), and an honest writer of another
 *   identity stored nothing for two hours (reviewer A's `a1-reset`). Now (1) the ledgers set aside do not count towards
 *   the cap (A's F1), and (2) the cap does not forget a ledger whose document had a failed append within 2M: without (2),
 *   1 025 fresh documents made to fail after each stop and left up did what the parked ones did (`churn`).
 *   Reviewer A's worlds (the slow-refusal cases, the two controls, the one-identity case, the fast stops-an-hour case
 *   and `churn`), on a world copied from A's `world19.ts` (trimmed), moved in round 20 to hub.worlds.r20.test.ts, unchanged:
 *   they took about 29 s, in the list every mutant of the protocol runs (scripts/mutants.ts); the mutants they kill list
 *   that file.
 * - R19P-A1, 10 LIM-166 (1): past APPEND_LEDGER_SIZE identities on a document, one that never failed there is forgotten
 *   first: 1 024 identities that stored once each took an attacker's cool-down and its "failed before" away.
 * - R19P-A2 (06 REQ-S176, 10 LIM-146 (3)): the same cause let one identity stop the document 3 189 times in an hour; at
 *   most 45 (the fast case, hub.worlds.r20.test.ts; its thread CPU a stop is printed).
 * - R19P-A3 (05 REQ-P50, 06 REQ-S55): `functionOption` called `Array.isArray` on the deployment's value: a revoked Proxy
 *   threw the engine's TypeError instead of REQ-S55's (A's `a2-options`).
 */
import type { RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { LIMITS } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../src/index';

const M = LIMITS.APPEND_RETRY_MAX_MS;
const R = LIMITS.APPEND_RETRY_MS;
const MAX_LEDGERS = 1024;
/** the cool-down after the n-th failed append of an identity since it was quiet (REQ-S176) */
const cool = (n: number) => Math.min(M, R * 2 ** (n - 1));

// ---------------------------------------------------------------------------------------------------------------------
// the guard and the ledgers, without rooms

interface Guard {
    verdict(c: string, s: number, who?: string): string;
    failed(c: string, s: number, r: boolean, who?: string): void;
    stored(c: string, s: number, who?: string): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
}
interface Ledger {
    up: boolean;
    tried: Map<string, { n: number; failed: boolean; stops: number; stopAt: number }>;
}
interface HubInside {
    ledgers: Map<string, Ledger>;
    parked: Set<string>;
    refs: Map<string, number>;
    rooms: Map<string, Promise<unknown>>;
    roomOptions(unit: string): RoomOptions & { appendGuard: Guard };
    sweepLedgers(): void;
}

/**
 * Round 21 (B's H04 of round 20, mutant H277): a sweep of the ledgers that looks at one again for ever is stopped with
 * an error. A mutant of `sweepLedgers` that never ends the sweep (`continue` for `break`) ran this file's worker in an
 * endless loop, and the vitest process ran until the mutant runner's timeout (120 s), after hub.r20's killer had failed
 * in 9 ms. A sweep looks at a ledger at most twice, and at SWEEP_STEPS more: far below the bound here.
 */
function sweepsEnd(hub: Hub): void {
    const h = hub as unknown as { sweepLedgers(): void; ledgers: Map<string, unknown> };
    const ledgers = h.ledgers;
    const sweep = h.sweepLedgers.bind(hub);
    const get = ledgers.get.bind(ledgers);
    let reads = -1;
    ledgers.get = (k: string) => {
        if (reads >= 0 && ++reads > 4 * ledgers.size + 10_000) throw new Error('the sweep did not end');
        return get(k);
    };
    h.sweepLedgers = () => {
        reads = 0;
        try {
            sweep();
        } finally {
            reads = -1;
        }
    };
}

function hubAt() {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, onError: () => {}, room: { clientId: (k: string) => k } });
    sweepsEnd(hub);
    const H = hub as unknown as HubInside;
    return { clock, H, guard: (unit = 'doc') => H.roomOptions(unit).appendGuard, ledger: (unit = 'doc') => H.ledgers.get(unit) };
}

describe('R19P-A1 / 06 REQ-S129: the ledgers set aside do not count towards MAX_LEDGERS, and the cap forgets no ledger whose document had a failed append within 2M', () => {
    it('F1: 1 100 documents down with a connection each (set aside, REQ-S126) and one more ledger: nothing that may go goes, because the ones set aside are beyond the cap', () => {
        const w = hubAt();
        for (let i = 0; i < 1100; i++) {
            w.clock.t += 1;
            w.H.refs.set(`d${i}`, 1);
            w.guard(`d${i}`).failed('w', 1, false, 'w');
        }
        // the sweeps set aside the oldest while more than MAX_LEDGERS count
        expect(w.H.ledgers.size).toBe(1100);
        expect(w.H.parked.size).toBeGreaterThan(0);
        // a document whose snapshot (a probe) was refused: down, nobody there, no failed append (it holds no cool-down)
        w.clock.t += 1;
        w.guard('probe').snapshot('refused', true);
        expect(w.ledger('probe')?.up).toBe(false);
        // it failed last of all; MAX_LEDGERS count without the ones set aside, and none of the others may go either
        expect(w.H.ledgers.size - w.H.parked.size, 'the ledgers that count').toBeLessThanOrEqual(MAX_LEDGERS);
        expect(w.H.ledgers.has('probe'), 'one more than MAX_LEDGERS only with the ones set aside counted').toBe(true);
        expect(w.H.ledgers.size).toBe(1101);
    });

    it('the 2M rule: 1 100 documents whose appends failed and that are up again, without a room or a connection: all kept beyond the cap while within 2M of the failed append, with the identity\'s cool-down; gone after 2M', () => {
        const w = hubAt();
        for (let i = 0; i < 1100; i++) {
            w.clock.t += 1;
            const g = w.guard(`d${i}`);
            g.failed('X', 1, false, 'x');
            g.stored('Y', 1, 'y');
        }
        expect(w.H.ledgers.size, 'none set aside (REQ-S126 keeps no document that is up)').toBe(1100);
        expect(w.H.parked.size).toBe(0);
        expect(w.ledger('d0')?.up).toBe(true);
        // d0 is the oldest: x's stop there is still counted, and its next failed append is its second
        expect(w.ledger('d0')?.tried.get('x')?.stops).toBe(1);
        w.clock.t = 1100 + 5;
        expect(1 + cool(1)).toBeLessThan(w.clock.t);
        w.guard('d0').failed('X', 2, false, 'x');
        expect(w.ledger('d0')?.tried.get('x')?.stops).toBe(2);
        // 2M after the last of them failed, all are stale and go at the next sweep but d0 (its failed append is later)
        w.clock.t = 1100 + 2 * M + 1;
        w.H.sweepLedgers();
        expect([...w.H.ledgers.keys()]).toEqual(['d0']);
    });

    it('a document up again whose failed append is older than 2M (a probe refused since keeps the ledger from being stale) is no longer kept by it: beyond the cap it goes', () => {
        const w = hubAt();
        w.guard('old').failed('X', 1, false, 'x');
        w.clock.t = M + M / 2;
        w.guard('old').snapshot('refused', true);
        w.guard('old').stored('Y', 1, 'y');
        expect(w.ledger('old')?.up).toBe(true);
        w.clock.t = 2 * M + 1;
        for (let i = 0; i < MAX_LEDGERS; i++) {
            w.clock.t += 1;
            w.guard(`p${i}`).snapshot('refused', true);
        }
        expect(w.H.ledgers.has('old'), 'up, no room, its failed append 2M ago: the cap forgets it').toBe(false);
        expect(w.H.ledgers.size).toBe(MAX_LEDGERS);
    });

    it('the same document with a room (loading, its promise never settles here): beyond the cap its room keeps it (REQ-S92, REQ-S129), as before', () => {
        const w = hubAt();
        w.guard('old').failed('X', 1, false, 'x');
        w.clock.t = M + M / 2;
        w.guard('old').snapshot('refused', true);
        w.guard('old').stored('Y', 1, 'y');
        w.H.rooms.set('old', new Promise(() => {}));
        w.clock.t = 2 * M + 1;
        for (let i = 0; i < MAX_LEDGERS; i++) {
            w.clock.t += 1;
            w.guard(`p${i}`).snapshot('refused', true);
        }
        expect(w.H.ledgers.has('old'), 'up, a room, its failed append 2M ago: the room keeps it').toBe(true);
        // it counts towards the cap (it is not set aside): the oldest of the others went instead
        expect(w.H.ledgers.size).toBe(MAX_LEDGERS);
        expect(w.H.ledgers.has('p0')).toBe(false);
    });
});

describe('R19P-A1 / 10 LIM-166 (1): past APPEND_LEDGER_SIZE identities, one that never failed on the document goes first', () => {
    it('1 024 identities store once each after X failed twice: X keeps its cool-down and its "failed before"; one that only stored went', () => {
        const w = hubAt();
        const g = w.guard();
        g.failed('X', 1, false, 'x');
        w.clock.t = cool(1);
        g.failed('X', 2, false, 'x');
        for (let i = 0; i < 1024; i++) {
            w.clock.t += 1;
            g.stored(`c${i}`, 1, `u${i}`);
        }
        const L = w.ledger()!;
        expect(L.tried.size).toBe(1024);
        expect(L.tried.get('x')).toMatchObject({ failed: true, stops: 2 });
        expect(L.tried.has('u0'), 'the identity that stored longest ago').toBe(false);
        // its next failed append is its third (a cool-down of 4 R), not a first one
        w.clock.t = cool(1) + cool(2);
        expect(g.verdict('X', 3, 'x')).not.toBe('wait');
        g.failed('X', 3, false, 'x');
        expect(L.tried.get('x')?.stops).toBe(3);
        w.clock.t += cool(3) - 1;
        expect(g.verdict('X', 4, 'x'), 'cooling down 4 R').toBe('wait');
    });

    it('one that failed goes only when every identity there has failed: S stored after X failed, and 1 022 others fail; the next one to fail takes S\'s place, the one after X\'s (tried longest ago)', () => {
        const w = hubAt();
        const g = w.guard();
        g.failed('X', 1, false, 'x');
        w.clock.t += 2;
        g.stored('S', 1, 's');
        for (let i = 0; i < 1022; i++) {
            w.clock.t += 2;
            g.failed(`c${i}`, 1, false, `u${i}`);
        }
        const L = w.ledger()!;
        expect(L.tried.size).toBe(1024);
        // one more that fails: the one that only stored goes, not X
        w.clock.t += 2;
        g.failed('Z', 1, false, 'z');
        expect([L.tried.has('s'), L.tried.has('x'), L.tried.size]).toEqual([false, true, 1024]);
        // and one more: now every one there has failed, and X goes
        w.clock.t += 2;
        g.failed('Z2', 1, false, 'z2');
        expect([L.tried.has('x'), L.tried.size]).toEqual([false, 1024]);
    });
});

// ---------------------------------------------------------------------------------------------------------------------

const revokedObject = () => {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
};

describe('R19P-A3 / 05 REQ-P50, 06 REQ-S55: authenticate and create are checked without Array.isArray on the deployment\'s value', () => {
    for (const name of ['authenticate', 'create'] as const) {
        it(`${name}: a revoked Proxy is refused with the TypeError REQ-S55 names (A's a2-options)`, () => {
            let thrown: unknown;
            try {
                new Hub({ storage: new MemoryStorage(), [name]: revokedObject() } as never);
            } catch (e) {
                thrown = e;
            }
            expect(thrown).toBeInstanceOf(TypeError);
            expect((thrown as Error).message).toBe(`Hub: ${name} must be a function or left out, got object`);
        });
    }

    it('an array is still named as one', () => {
        expect(() => new Hub({ storage: new MemoryStorage(), create: [] } as never)).toThrow('Hub: create must be a function or left out, got an array');
        expect(() => new Hub({ storage: new MemoryStorage(), authenticate: null } as never)).toThrow('Hub: authenticate must be a function or left out, got null');
    });
});
