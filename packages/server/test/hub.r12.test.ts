/**
 * Round 12 of the protocol review, the hub and the room (record docs/reviews/2026-12-09-r12-triage-protocol.md):
 *
 * - R12P-A1 (06 REQ-S141, REQ-S129; 10 LIM-110): every sweep walked every ledger REQ-S126 or a room keeps, and all of
 *   `seen`: the hub's CPU grew with N² (N documents down). Now a sweep's work is bounded, amortized: what is kept is set
 *   aside, what a room keeps moves at most SWEEP_STEPS a sweep.
 * - R12P-A5, QA3 (06 REQ-S142; 10 LIM-105): a clock that throws. The hub's: in `release` the connection was counted
 *   for ever (its room never unloaded, its ledger protected) and nobody was told; the room's: a pong or a snapshot
 *   stopped the room. Now both are read through a guard: told, and the last time stands in. What `finish` catches is
 *   told too.
 * - R12P-A4 (05 REQ-P50): the Book `create` gives is read by `Room.create` directly (the second exception REQ-P50 names).
 * - R12P-A6, R12P-B9: reviewer A's Z3, Z7 (Z4 is in `protocol.r12.test.ts`) and reviewer B's H03, H06, in our words.
 */
import type { Entry } from '@univer-collab/protocol';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../src/index';

const M = LIMITS.APPEND_RETRY_MAX_MS;
type Frame = { type: string; code?: string; msg?: string; seq?: number; ops?: unknown[]; snapshot?: unknown; rev?: number; h?: string };
type Guard = { failed(c: string, s: number, r: boolean): void; stored(c: string, s: number): void };
type Ledger = { up: boolean; stale: boolean; records: Map<string, unknown> };
interface HubInside {
    ledgers: Map<string, Ledger>;
    rooms: Map<string, unknown>;
    refs: Map<string, number>;
    parked: Set<string>;
    keepMs: number;
    unloading: unknown;
    keeps(...a: unknown[]): boolean;
    roomOptions(unit: string): { appendGuard: Guard; now?: () => number };
    sweepLedgers(): void;
}
const inside = (hub: Hub) => hub as unknown as HubInside;
const hello = (unit: string, key: string, conn: number, extra: object = {}) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn, ...extra });

function hubOver(storage = new MemoryStorage(), opts: { now?: () => number; create?: () => unknown; room?: object } = {}) {
    const clock = { t: 0 };
    const reports: string[] = [];
    const events: string[] = [];
    const hub = new Hub({ anonymousWriters: true,
        storage,
        create: (opts.create ?? (() => book(1, 8, 4))) as never,
        onError: (_u, m) => void reports.push(m),
        room: { clientId: (k: string) => k, onEvent: (e: { type: string; msg?: string }) => void events.push(`${e.type}${e.msg ? `: ${e.msg}` : ''}`), ...opts.room } as never,
        now: opts.now ?? (() => clock.t),
    });
    let conn = 0;
    const join = async (key: string, unit = 'doc', extra: object = {}) => {
        const out: Frame[] = [];
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
        await p.message(hello(unit, key, ++conn, extra));
        await hub.idle();
        const send = async (msg: object) => {
            await p.message(JSON.stringify(msg));
            await hub.idle();
        };
        return { p, out, send };
    };
    return { clock, hub, reports, events, join };
}

describe('R12P-A1 / 06 REQ-S141: a sweep of the ledgers does a bounded amount of work, whatever the number of documents down', () => {
    /** `keeps` calls of one sweep after the hub has seen N documents down: what a sweep looks at */
    const looks = (n: number, kind: 'connected' | 'room') => {
        const w = hubOver();
        const H = inside(w.hub);
        for (let i = 0; i < n; i++) {
            const unit = `d${i}`;
            if (kind === 'connected') H.refs.set(unit, 1);
            else H.rooms.set(unit, Promise.resolve(null));
            const g = H.roomOptions(unit).appendGuard;
            // kept by its room (REQ-S92: down, and stale below) or by a connection (REQ-S126)
            g.failed('w', 1, false);
        }
        w.clock.t = 3 * M;
        H.sweepLedgers();
        H.sweepLedgers();
        const real = H.keeps.bind(H);
        let calls = 0;
        H.keeps = (...a: unknown[]) => {
            calls++;
            return real(...a);
        };
        const per: number[] = [];
        for (let s = 0; s < 5; s++) {
            calls = 0;
            H.roomOptions(`x${s}`).appendGuard.failed('w', 1, false);
            per.push(calls);
        }
        return { per, kept: [...H.ledgers.keys()].filter((u) => u.startsWith('d')).length };
    };

    for (const kind of ['connected', 'room'] as const) {
        it(`${kind === 'connected' ? 'kept by a connection (REQ-S126)' : 'kept by a room (REQ-S92)'}: 1 000 and 8 000 documents down, a sweep looks at no more than SWEEP_STEPS + 2 ledgers`, () => {
            const small = looks(1000, kind);
            const large = looks(8000, kind);
            // every one of them is still there (REQ-S126, REQ-S129, REQ-S92: nothing that protects them changed)
            expect([small.kept, large.kept]).toEqual([1000, 8000]);
            expect(Math.max(...small.per, ...large.per)).toBeLessThanOrEqual(32 + 2);
        });
    }

    it('a ledger set aside comes back: its writer left M ago (REQ-S126 keeps it no more) and the cap applies to it again', () => {
        const w = hubOver();
        const H = inside(w.hub);
        for (let i = 0; i < 1100; i++) {
            H.refs.set(`d${i}`, 1);
            H.roomOptions(`d${i}`).appendGuard.failed('w', 1, false);
        }
        w.clock.t = 3 * M;
        H.sweepLedgers();
        expect(H.ledgers.size).toBe(1100);
        // the writers leave (release: counted down, `seen`)
        const release = (u: string) => (H as unknown as { release(u: string): Promise<void> }).release(u);
        for (let i = 0; i < 1100; i++) void release(`d${i}`);
        w.clock.t = 3 * M + M / 2;
        H.sweepLedgers();
        expect(H.ledgers.size, 'within M of their leaving: kept').toBe(1100);
        w.clock.t = 4 * M + 1;
        H.sweepLedgers();
        expect(H.ledgers.size, 'stale, down, no room, nobody within M: they go').toBe(0);
    });

    it('a ledger set aside comes back when its document is up again: it goes though its writer is still connected, once nothing else keeps it', () => {
        const w = hubOver();
        const H = inside(w.hub);
        for (let i = 0; i < 1100; i++) {
            H.refs.set(`d${i}`, 1);
            // a failure that may have stored it (`reload`): its record stays after the document is up (REQ-S44)
            H.roomOptions(`d${i}`).appendGuard.failed('w', 1, true);
        }
        w.clock.t = 1000;
        H.sweepLedgers();
        expect(H.ledgers.size, 'down, a connection: kept beyond the cap (set aside)').toBe(1100);
        expect(H.parked.has('d0')).toBe(true);
        // another writer's changeset of d0 is stored: d0 is up, w's record stays; REQ-S126 keeps it no more
        H.roomOptions('d0').appendGuard.stored('y', 1);
        expect(H.ledgers.get('d0')?.up).toBe(true);
        expect(H.parked.has('d0'), 'back in the order').toBe(false);
        H.roomOptions('e').appendGuard.failed('w', 1, false);
        // round 19 (R19P-A1, REQ-S129): the ones set aside do not count towards the cap, and the cap forgets no ledger whose
        // document had a failed append within 2M (it went here, at the next sweep, as one beyond the cap)
        expect(H.ledgers.has('d0'), 'up, no room, its failed append within 2M: kept').toBe(true);
        w.clock.t = 2 * M + 1;
        H.sweepLedgers();
        expect(H.ledgers.has('d0'), 'stale, up, no room: it goes, though its writer is still connected').toBe(false);
        expect(H.ledgers.has('d1'), 'still down and connected: kept').toBe(true);
    });
});

describe('R12P-A5, QA3 / 06 REQ-S142: a clock that throws', () => {
    it('the hub\'s, while a connection is let go: it is counted down all the same, and the operator is told', async () => {
        let broken = false;
        const w = hubOver(new MemoryStorage(), {
            now: () => {
                if (broken) throw new Error('clock broke');
                return 0;
            },
        });
        const H = inside(w.hub);
        const a = await w.join('A');
        expect(a.out.map((f) => f.type)).toEqual(['welcome']);
        // a ledger: `release` reads the clock for its `seen`
        H.roomOptions('doc').appendGuard.failed('A', 1, false);
        broken = true;
        await a.p.closed();
        await w.hub.idle();
        expect(H.refs.has('doc'), 'the connection is not counted any more').toBe(false);
        expect(w.reports.filter((m) => m.startsWith('the clock threw'))).toHaveLength(1);
        // the clock is read on, each throw counted; told again only every 1 024th
        broken = false;
        const b = await w.join('B');
        expect(b.out.map((f) => f.type)).toEqual(['welcome']);
    });

    it('what letting a connection go throws is told, not swallowed', async () => {
        const w = hubOver();
        const H = inside(w.hub);
        const a = await w.join('A');
        H.unloading = { set: () => { throw new Error('unloading broke'); }, get: () => undefined, delete: () => false, has: () => false, values: () => [][Symbol.iterator](), size: 0 };
        await a.p.closed();
        await w.hub.idle();
        await new Promise((r) => setTimeout(r, 0));
        expect(w.reports.filter((m) => m.startsWith('letting the connection go failed'))).toEqual(['letting the connection go failed: unloading broke']);
    });

    for (const where of ['a ping (its digest)', 'a submit (a snapshot after it)'] as const) {
        it(`the room's (room.now), during ${where}: the room goes on, an error event says so`, async () => {
            let broken = false;
            const w = hubOver(new MemoryStorage(), {
                room: {
                    limits: { SNAPSHOT_EVERY: 1 },
                    now: () => {
                        if (broken) throw new Error('clock broke');
                        return 0;
                    },
                },
            });
            const a = await w.join('A');
            broken = true;
            if (where.startsWith('a ping')) await a.send({ type: 'ping', t: 1, rev: 0 });
            else await a.send({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
            await new Promise((r) => setTimeout(r, 0));
            await w.hub.idle();
            // the digests (`check`, REQ-S45) aside
            const kinds = () => a.out.filter((f) => f.type !== 'check').map((f) => (f.type === 'error' ? `error ${f.code}` : f.type));
            expect(kinds()).toEqual(where.startsWith('a ping') ? ['welcome', 'pong'] : ['welcome', 'ack']);
            expect(w.events.filter((e) => e.startsWith('error: the clock threw'))).toHaveLength(1);
            broken = false;
            const ping = where.startsWith('a ping');
            await a.send({ type: 'submit', seq: ping ? 1 : 2, base: ping ? 0 : 1, ops: [setCell(0, 1, { c: v('y') })] });
            expect(kinds().at(-1)).toBe('ack');
        });
    }
});

describe('R12P-A4 / 05 REQ-P50: the Book `create` gives is read by the room directly (the second exception)', () => {
    it('a getter of it that throws: the hello is refused in the hub\'s words, the operator is told, the next document opens', async () => {
        const good = book(1, 8, 4);
        let first = true;
        const w = hubOver(new MemoryStorage(), {
            create: () => {
                if (!first) return good;
                first = false;
                return Object.defineProperty({ ...good }, 'order', { enumerable: true, get: () => { throw new Error('order is gone'); } });
            },
        });
        const a = await w.join('A', 'bad');
        expect(a.out.map((f) => [f.type, f.code])).toEqual([['error', 'INTERNAL']]);
        expect(a.out[0]!.msg).not.toContain('order is gone');
        expect(w.reports.some((m) => m.includes('order is gone'))).toBe(true);
        const b = await w.join('B', 'good');
        expect(b.out.map((f) => f.type)).toEqual(['welcome']);
    });
});

describe('R12P-A6: reviewer A\'s Z3 and Z7', () => {
    it('Z3 (06 §2.1, `now`): a `room.now` given is the rooms\' clock; the hub\'s goes to the rooms only without it', () => {
        const roomNow = () => 12345;
        const w = hubOver(new MemoryStorage(), { now: () => 0, room: { now: roomNow } });
        expect(inside(w.hub).roomOptions('doc').now).toBe(roomNow);
        const plain = hubOver();
        expect(inside(plain.hub).roomOptions('doc').now?.()).toBe(0);
    });

    it('Z7 (06 REQ-S130 (2)): a welcome with the catch-up (`have`) clears the record of the changeset it says is in the log', async () => {
        class Ghost extends MemoryStorage {
            ghost = false;
            override async append(u: string, e: Entry): Promise<void> {
                await super.append(u, e);
                if (this.ghost) {
                    this.ghost = false;
                    throw Object.assign(new Error('timed out after the write'), { reload: true });
                }
            }
        }
        const storage = new Ghost();
        const w = hubOver(storage);
        const H = inside(w.hub);
        const a = await w.join('A');
        const first = a.out[0]!;
        expect(first.type).toBe('welcome');
        storage.ghost = true;
        await a.send({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        expect(H.ledgers.get('doc')!.records.has('1 A'), 'the refusal made a record').toBe(true);
        await a.p.closed();
        await w.hub.idle();
        w.clock.t = 10_000;
        const again = await w.join('A', 'doc', { have: { rev: first.rev, h: first.h } });
        expect(again.out.map((f) => [f.type, f.seq, Array.isArray(f.ops)])).toEqual([['welcome', 1, true]]);
        expect(H.ledgers.get('doc')?.records.has('1 A') ?? false, 'known at the catch-up welcome: the record is gone').toBe(false);
    });
});

describe('R12P-B9: reviewer B\'s H03 and H06', () => {
    it('H03 (06 REQ-S128): `room.limits` an accessor that answers differently the second time: the hub keeps the first answer', () => {
        let reads = 0;
        const room = {
            get limits() {
                return reads++ === 0 ? { APPEND_RETRY_MAX_MS: 1234 } : { APPEND_RETRY_MAX_MS: 5 };
            },
        };
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), room: room as never });
        expect([inside(hub).keepMs, reads]).toEqual([1234, 1]);
    });

    it('H06 (06 REQ-S126): a stale ledger of a document that is up goes, though a connection of it is open', async () => {
        const w = hubOver();
        const H = inside(w.hub);
        const a = await w.join('A');
        const g = H.roomOptions('doc').appendGuard;
        g.failed('A', 1, false);
        g.stored('B', 1);
        expect([H.ledgers.get('doc')?.up, H.refs.get('doc')]).toEqual([true, 1]);
        w.clock.t = 3 * M;
        // REQ-S126 keeps a ledger only while its document is down; REQ-S92 a stale one with a room, only then too
        H.sweepLedgers();
        expect(H.ledgers.has('doc')).toBe(false);
        await a.p.closed();
    });
});
