/**
 * Round 11 of the protocol review, the hub (record docs/reviews/2026-12-09-r11-triage-protocol.md):
 *
 * - R11P-A1 (06 REQ-S44 point 4, REQ-S126, REQ-S129; 10 LIM-106, LIM-110): beyond MAX_LEDGERS the sweep forgot the
 *   ledgers REQ-S126 protects (reviewer A: 86 stops against 16 with 1 200 documents down). Now it forgets only the ones
 *   nothing protects; each ledger holds at most APPEND_LEDGER_SIZE records (the memory beyond the cap: 10 LIM-110).
 * - R11P-A2 (REQ-S125, REQ-S130; 10 LIM-112): an append stored and reported refused left a record the next room never
 *   cleared, neither at step 1 nor at the welcome that tells the session (which then sends the changeset no more);
 *   REQ-S125 now looks only at a document that is down, as its text says. With no room between, the hub cannot tell
 *   (LIM-112).
 * - R11P-A3 (05 REQ-P50 narrowed, 06 REQ-S94): what `load` gives is read by the room's own copy; a value that cannot be
 *   read fails the open, in the hub's words.
 * - R11P-A4 (REQ-S128): the hub's options are read once, at construction.
 * - R11P-A5: reviewer A's Z2, Z4, Z6; the "refs in the sweep" family (H126, reviewer B's H08, H10, H12) with a
 *   connection that stays longer than M; the coordinator's survivors H2 and H19.
 * - R11P-B8: reviewer B's H07, H16, H19 (here "B-H19"), H27, H29, I01, I03, I04, in our words.
 */
import type { StorageModel } from '../../testkit/src/storages';
import type { RoomEvent, StoredSnapshot } from '../src/index';
import type { Entry } from '@univer-collab/protocol';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { seeded } from '../../testkit/src/rng';
import { ModelStorage, outage } from '../../testkit/src/storages';
import { identityOf } from '../src/identity';
import { Hub, MemoryStorage, Room } from '../src/index';

const S = 1000;
const M = LIMITS.APPEND_RETRY_MAX_MS;

type Frame = { type: string; code?: string; msg?: string; fatal?: boolean; peers?: { client: string }[] };
type Guard = { failed(c: string, s: number, r: boolean): void; stored(c: string, s: number): void; snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void };
type Ledger = { waits(c: string): boolean; verdict(c: string, s: number): string; up: boolean; stale(now: number): boolean };
interface HubInside {
    kept: Map<string, { p: Promise<unknown>; until: number }>;
    ledgers: Map<string, Ledger>;
    rooms: Map<string, unknown>;
    refs: Map<string, number>;
    seen: Map<string, number>;
    /** round 12 (REQ-S141): a connection counted or let go at `at` (what `seen.set` was, with its place in the order) */
    see(unit: string, at: number): void;
    roomOptions(unit: string): { appendGuard: Guard };
    sweepLedgers(): void;
}
const inside = (hub: Hub) => hub as unknown as HubInside;
const recordsOf = (l: Ledger | undefined) => (l as unknown as { records: Map<string, unknown> } | undefined)?.records;
/** stand-ins for kept rooms: REQ-S125 and REQ-S102 look only at how many there are */
const fillKept = (hub: Hub, n: number) => {
    for (let i = 0; i < n; i++) inside(hub).kept.set(`kept${i}`, { p: Promise.resolve(null), until: Infinity });
};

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

function hubOver(model: StorageModel | MemoryStorage, opts: { authenticate?: (token?: string) => unknown; create?: (unit: string) => unknown; onError?: (unit: string | undefined, msg: string) => void } = {}) {
    const clock = { t: 0 };
    const storage = model instanceof MemoryStorage ? model : new ModelStorage(model, () => clock.t);
    const hub = new Hub({ anonymousWriters: true,
        storage,
        create: (opts.create ?? (() => book(1, 8, 4))) as never,
        authenticate: opts.authenticate as never,
        onError: opts.onError as never,
        room: { clientId: (k) => k },
        now: () => clock.t,
    });
    sweepsEnd(hub);
    let conn = 0;
    /** a connection; its hello is sent, and awaited unless `wait` is false */
    const join = async (key: string, unit = 'doc', o: { token?: string; wait?: boolean } = {}) => {
        const out: Frame[] = [];
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
        const hello = p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn: ++conn, ...(o.token ? { token: o.token } : {}) }));
        if (o.wait !== false) {
            await hello;
            await hub.idle();
        }
        const welcomed = () => out.some((m) => m.type === 'welcome');
        const told = () => out.filter((m) => m.type === 'ack' || m.type === 'reject' || m.type === 'error').map((m) => (m.type === 'ack' ? 'ack' : m.code!));
        const submit = async (seq: number, base: number, text: string) => {
            await p.message(JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] }));
            await hub.idle();
        };
        return { p, out, hello, welcomed, told, submit };
    };
    return { clock, storage, hub, join };
}

const deferred = () => {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { p, open };
};
const turns = async (n = 20) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
};

describe('R11P-A1 / REQ-S129: beyond MAX_LEDGERS only the ledgers nothing protects go', () => {
    it('1 100 documents down, each with a connection, and 100 that nobody visits: the 1 100 stay, the 100 go', async () => {
        const w = hubOver(new MemoryStorage());
        const H = inside(w.hub);
        for (let i = 0; i < 100; i++) H.roomOptions(`alone${i}`).appendGuard.failed('w', 1, false);
        for (let i = 0; i < 1100; i++) {
            H.refs.set(`d${i}`, 1);
            H.roomOptions(`d${i}`).appendGuard.failed('w', 1, false);
        }
        // their last failures long ago: every ledger is stale, and the sweep looks at all of them
        w.clock.t = 3 * M;
        H.sweepLedgers();
        expect([...H.ledgers.keys()].filter((u) => u.startsWith('d')).length, 'REQ-S126 protects them all').toBe(1100);
        expect([...H.ledgers.keys()].filter((u) => u.startsWith('alone')).length).toBe(0);
    });

    it('a ledger REQ-S126 keeps by its `seen` (the writer left within M) is not forgotten beyond MAX_LEDGERS either', async () => {
        const w = hubOver(new MemoryStorage());
        const H = inside(w.hub);
        // 1 100 writers that left just now (their `seen`), each document down
        for (let i = 0; i < 1100; i++) {
            H.see(`d${i}`, 0);
            H.roomOptions(`d${i}`).appendGuard.failed('w', 1, false);
        }
        w.clock.t = M / 2;
        H.roomOptions('another').appendGuard.failed('w', 1, false);
        // round 12 (REQ-S141, R12P-A1): the 1 100 that REQ-S126 keeps are set aside by the sweeps, once. Round 19 (R19P-A1,
        // REQ-S129): nor is one whose document had a failed append within 2M (`another` went at once)
        expect(H.ledgers.size).toBe(1101);
        expect(H.ledgers.has('another')).toBe(true);
        // round 19: their writers were there until 1.5 M, and their probes were refused then (their ledgers are not stale)
        w.clock.t = 1.5 * M;
        for (let i = 0; i < 1100; i++) {
            H.see(`d${i}`, w.clock.t);
            H.roomOptions(`d${i}`).appendGuard.snapshot('refused', true);
        }
        // M after they left, nothing protects them, and their failed appends are older than 2M: the cap applies again
        // (`another`, stale, goes)
        w.clock.t = 2.5 * M + 1;
        H.sweepLedgers();
        expect(H.ledgers.size).toBe(1024);
        expect(H.ledgers.has('another')).toBe(false);
    });

    it('the memory of one ledger: at most APPEND_LEDGER_SIZE (1 024) records, whatever fails', () => {
        const w = hubOver(new MemoryStorage());
        const H = inside(w.hub);
        const g = H.roomOptions('doc').appendGuard;
        for (let i = 0; i < 3000; i++) g.failed(`w${i % 7}`, i, i % 2 === 0);
        expect(recordsOf(H.ledgers.get('doc'))!.size).toBe(1024);
    });

    it('H29 (reviewer B): exactly MAX_LEDGERS ledgers that nothing protects all stay; one more and one goes', () => {
        const w = hubOver(new MemoryStorage());
        const H = inside(w.hub);
        for (let i = 0; i < 1024; i++) H.roomOptions(`d${i}`).appendGuard.failed('w', 1, false);
        // round 19 (R19P-A1, REQ-S129): the cap forgets no ledger whose document had a failed append within 2M; here their
        // probes were refused at 1.5 M (not stale), and their failed appends are older than 2M
        w.clock.t = 1.5 * M;
        for (let i = 0; i < 1024; i++) H.roomOptions(`d${i}`).appendGuard.snapshot('refused', true);
        w.clock.t = 2 * M + 1;
        H.sweepLedgers();
        expect(H.ledgers.size).toBe(1024);
        H.roomOptions('one more').appendGuard.failed('w', 1, false);
        expect(H.ledgers.size).toBe(1024);
        expect(H.ledgers.has('d0'), 'the one that failed longest ago').toBe(false);
    });

    it('H58 (REQ-S44 point 4): beyond MAX_LEDGERS the ledger of a document with a room stays, also once the document is up again (REQ-S126 no longer protects it then)', async () => {
        const w = hubOver(new MemoryStorage());
        const H = inside(w.hub);
        const a = await w.join('A', 'X');
        expect(a.welcomed()).toBe(true);
        const g = H.roomOptions('X').appendGuard;
        g.failed('A', 1, false);
        // somebody else's changeset is stored: the document is up, A's record stays (its next failure is a strike)
        g.stored('B', 1);
        expect([H.ledgers.get('X')?.up, H.rooms.has('X')]).toEqual([true, true]);
        // 1 100 documents fail after it
        for (let i = 0; i < 1100; i++) H.roomOptions(`d${i}`).appendGuard.failed('w', 1, false);
        // round 19 (R19P-A1, REQ-S129): the cap forgets no ledger whose document had a failed append within 2M. At 1.5 M a
        // probe of each is refused (X first: its ledger is the one that failed longest ago), and X is up again
        w.clock.t = 1.5 * M;
        g.snapshot('refused', true);
        g.stored('B', 2);
        for (let i = 0; i < 1100; i++) H.roomOptions(`d${i}`).appendGuard.snapshot('refused', true);
        expect(H.ledgers.size, 'all within 2M of their failed appends').toBe(1101);
        // their failed appends are older than 2M, none is stale: only X's room keeps it beyond the cap
        w.clock.t = 2 * M + 1;
        H.sweepLedgers();
        expect(H.ledgers.get('X')?.up).toBe(true);
        expect(H.ledgers.has('X')).toBe(true);
        expect(H.ledgers.size, 'MAX_LEDGERS in all: X and the 1 023 that failed last').toBe(1024);
        await a.p.closed();
    });
});

describe('R11P-A2 / REQ-S130, REQ-S125: an append stored and reported refused', () => {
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

    it('the next room acknowledges it by its seq, and that clears its record: REQ-S125 answers for the next changeset', async () => {
        const storage = new Ghost();
        const w = hubOver(storage);
        const a = await w.join('A');
        expect(a.welcomed()).toBe(true);
        storage.ghost = true;
        await a.submit(1, 0, 'x');
        await w.hub.idle();
        const ledger = inside(w.hub).ledgers.get('doc');
        expect(recordsOf(ledger)!.has('1 A'), 'the refusal made a record').toBe(true);
        // the session comes back and sends the changeset again: the room found it in the log
        w.clock.t = 10 * S;
        const again = await w.join('A');
        await again.submit(1, 0, 'x');
        expect(again.told()).toEqual(['ack']);
        expect(recordsOf(inside(w.hub).ledgers.get('doc'))?.has('1 A') ?? false, 'known: the record is gone').toBe(false);
    });

    it('REQ-S130 (1): a record that comes after the welcome (an earlier room\'s append of the changeset refused late) is cleared by the copy the session sends', async () => {
        const w = hubOver(new MemoryStorage());
        const H = inside(w.hub);
        const a = await w.join('A');
        await a.submit(1, 0, 'x');
        expect(a.told()).toEqual(['ack']);
        // the refusal of an append of the same changeset, made by a room before this one, comes in now (REQ-S21: the
        // changeset is in the log all the same); no welcome follows it
        H.roomOptions('doc').appendGuard.failed('A', 1, false);
        expect(recordsOf(H.ledgers.get('doc'))!.has('1 A'), 'the late refusal made a record').toBe(true);
        await a.submit(1, 0, 'x');
        expect(a.told()).toEqual(['ack', 'ack']);
        expect(recordsOf(H.ledgers.get('doc'))?.has('1 A') ?? false, 'known at step 1: the record is gone').toBe(false);
    });

    it('the next room\'s welcome tells the session the changeset is in the log (07 REQ-C16: it sends it no more): that clears its record too', async () => {
        const storage = new Ghost();
        const w = hubOver(storage);
        const a = await w.join('A');
        expect(a.welcomed()).toBe(true);
        storage.ghost = true;
        await a.submit(1, 0, 'x');
        await w.hub.idle();
        expect(recordsOf(inside(w.hub).ledgers.get('doc'))!.has('1 A'), 'the refusal made a record').toBe(true);
        w.clock.t = 10 * S;
        const again = await w.join('A');
        expect(again.out.map((f) => [f.type, (f as { seq?: number }).seq])).toEqual([['welcome', 1]]);
        expect(recordsOf(inside(w.hub).ledgers.get('doc'))?.has('1 A') ?? false, 'known at the welcome: the record is gone').toBe(false);
    });

    it('10 LIM-112: with 64 rooms kept and none for the document, the hub cannot tell: the record sends the writer away until its wait ends, and the next welcome clears it', async () => {
        const storage = new Ghost();
        const w = hubOver(storage);
        const H = inside(w.hub);
        fillKept(w.hub, 64);
        const a = await w.join('A');
        expect(a.welcomed()).toBe(true);
        storage.ghost = true;
        await a.submit(1, 0, 'x');
        // the refusal stopped the room; the session's connection goes (as a session's does), and with 64 kept the room
        // is unloaded (REQ-S102)
        await a.p.closed();
        await w.hub.idle();
        expect([H.rooms.has('doc'), recordsOf(H.ledgers.get('doc'))!.has('1 A')], 'no room; the record').toEqual([false, true]);
        // its changeset is in the log, but nothing that could say so is loaded: REQ-S125 answers by the record (its own
        // wait after one failure: R; in a long outage with the mark, until it expires, 2M: reviewer A's seed 3, 577 s)
        w.clock.t = 500;
        const early = await w.join('A');
        expect(early.out.map((f) => [f.type, (f as { code?: string }).code])).toEqual([['error', 'UNAVAILABLE']]);
        w.clock.t = 1500;
        const later = await w.join('A');
        expect(later.out.map((f) => [f.type, (f as { seq?: number }).seq])).toEqual([['welcome', 1]]);
        expect(recordsOf(H.ledgers.get('doc'))?.has('1 A') ?? false).toBe(false);
    });

    it('a document that is up (stored since) is loaded for a writer with a record in its own wait, though 64 rooms are kept', async () => {
        const w = hubOver(new MemoryStorage(), {});
        const H = inside(w.hub);
        fillKept(w.hub, 64);
        const g = H.roomOptions('X').appendGuard;
        g.failed('w', 1, false);
        w.clock.t += 1500;
        g.failed('w', 1, false);
        w.clock.t += 2500;
        g.failed('w', 1, false);
        w.clock.t += 100;
        g.stored('o', 1);
        expect(H.ledgers.get('X')!.up).toBe(true);
        expect(H.ledgers.get('X')!.verdict('w', 1)).toBe('wait');
        const a = await w.join('w', 'X');
        expect(a.out.map((f) => f.type)).toEqual(['welcome']);
    });
});

describe('R11P-A3 / REQ-P50, REQ-S94: a load result that cannot be read fails the open, in the hub\'s words', () => {
    const revoked = () => {
        const r = Proxy.revocable({}, {});
        r.revoke();
        return r.proxy;
    };
    for (const [name, odd] of [
        ['the snapshot is a revoked Proxy', (l: { snapshot: StoredSnapshot; entries: Entry[] }) => ({ ...l, snapshot: revoked() })],
        ['a getter of `forgot` that throws', (l: { snapshot: StoredSnapshot; entries: Entry[] }) => ({ ...l, snapshot: Object.defineProperty({ ...l.snapshot }, 'forgot', { get: () => { throw new Error('lazy row gone'); }, enumerable: true }) })],
    ] as const) {
        it(`${name}: INTERNAL "the document could not be loaded", the operator told why, nothing escapes`, async () => {
            const inner = new MemoryStorage();
            await Room.create('doc', inner, book(1, 2, 2), { clientId: (k) => k });
            const storage = Object.assign(new MemoryStorage(), {
                load: async (u: string) => odd((await inner.load(u))! as never) as never,
            });
            const told: string[] = [];
            const w = hubOver(storage, { onError: (_u, m) => void told.push(m) });
            const a = await w.join('A');
            expect(a.out.map((f) => `${f.code}: ${f.msg}`)).toEqual(['INTERNAL: the document could not be loaded']);
            expect(told.length).toBe(1);
            expect(told[0]).toMatch(/^the document could not be loaded: /);
        });
    }
});

describe('R11P-A4 / REQ-S128: the options are read once, when the hub is made', () => {
    it('an `authenticate` getter that throws later changes nothing: the hello is answered by the function read then', async () => {
        const reports: string[] = [];
        const opts = { storage: new MemoryStorage(), create: () => book(1, 2, 2), onError: (_u: unknown, m: string) => void reports.push(m) } as Record<string, unknown>;
        let armed = false;
        Object.defineProperty(opts, 'authenticate', {
            get: () => {
                if (armed) throw new Error('identity service config unreadable');
                return () => ({ user: 'u', role: 'writer' });
            },
        });
        const hub = new Hub(opts as never);
        armed = true;
        const out: Frame[] = [];
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', conn: 1 }));
        expect(out.map((f) => f.type)).toEqual(['welcome']);
        expect(reports).toEqual([]);
    });

    it('room.limits changed after construction (a NaN) reaches no room: REQ-S55 checked the copy every room gets', async () => {
        const events: RoomEvent[] = [];
        const room = { clientId: (k: string) => k, limits: { SNAPSHOT_EVERY: 2 } as Record<string, number>, onEvent: (e: RoomEvent) => void events.push(e) };
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2), room });
        room.limits.MAX_BEHIND = Number(undefined);
        const out: Frame[] = [];
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', conn: 1 }));
        for (let seq = 1; seq <= 3; seq++) await p.message(JSON.stringify({ type: 'submit', seq, base: seq - 1, ops: [setCell(0, 0, { c: v(`x${seq}`) })] }));
        await hub.idle();
        expect(events.filter((e) => e.type === 'failed')).toEqual([]);
        expect(out.filter((f) => f.type === 'ack').length).toBe(3);
    });
});

describe('R11P-A5: reviewer A\'s Z2, Z4, Z6, and the refs of the sweep', () => {
    it('Z2: for a client without a record, waits() is verdict() === "wait", at every moment of 300 random ledger histories', () => {
        let mismatches = 0;
        let waitsTrue = 0;
        for (let world = 1; world <= 300; world++) {
            const rng = seeded(world);
            let t = 0;
            const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => t });
            const g = inside(hub).roomOptions('X').appendGuard;
            for (let step = 0; step < 120; step++) {
                t += rng.int(0, 90) * 1000 + rng.int(0, 999);
                const x = rng.int(0, 99);
                const c = ['a', 'b', 'c'][rng.int(0, 2)]!;
                const s = rng.int(1, 3);
                if (x < 40) g.failed(c, s, rng.int(0, 1) === 1);
                else if (x < 65) g.snapshot(rng.int(0, 1) ? 'reload' : 'refused', true);
                else if (x < 75) g.snapshot('stored', true);
                else if (x < 85) g.stored(c, s);
                const l = inside(hub).ledgers.get('X');
                if (!l) continue;
                const waits = l.waits('fresh');
                if (waits) waitsTrue++;
                if (waits !== (l.verdict('fresh', 1) === 'wait')) mismatches++;
            }
        }
        expect(waitsTrue, 'the histories reach the wait').toBeGreaterThan(1000);
        expect(mismatches).toBe(0);
    });

    /** a document D down, its room not kept (64 are), its writer A connected and silent for `stay`; then A leaves */
    async function writerStays(stay: number) {
        const w = hubOver(outage(10 * S, Infinity));
        fillKept(w.hub, 64);
        await (await w.join('A', 'D')).p.closed();
        w.clock.t = 20 * S;
        const a = await w.join('A', 'D');
        await a.submit(1, 0, 'a');
        expect(inside(w.hub).ledgers.get('D')?.up).toBe(false);
        w.clock.t = 20 * S + stay;
        await a.p.closed();
        await w.hub.idle();
        return w;
    }

    it('Z4 (reviewer B\'s H11): a writer connected for 3 M leaves; its document\'s ledger stays for M after that (REQ-S126), then goes', async () => {
        const w = await writerStays(3 * M);
        expect(inside(w.hub).rooms.has('D'), 'its room is unloaded (64 kept)').toBe(false);
        inside(w.hub).sweepLedgers();
        expect(inside(w.hub).ledgers.has('D'), 'the writer left just now').toBe(true);
        w.clock.t += M;
        inside(w.hub).sweepLedgers();
        expect(inside(w.hub).ledgers.has('D'), 'M later').toBe(false);
    });

    it('Z6: REQ-S125 from 64 kept rooms, not 63: with 63 the writer is served', async () => {
        for (const kept of [63, 64]) {
            const w = hubOver(outage(10 * S, Infinity));
            fillKept(w.hub, 64);
            // D's writer fails twice while 64 rooms are kept: D's room is not kept, its ledger says wait
            await (await w.join('w', 'D')).p.closed();
            for (const t of [20 * S, 22 * S]) {
                w.clock.t = t;
                const a = await w.join('w', 'D');
                await a.submit(1, 0, 'a');
                await a.p.closed();
            }
            expect(inside(w.hub).rooms.has('D')).toBe(false);
            // one kept room goes (its time is up, say)
            if (kept === 63) inside(w.hub).kept.delete('kept0');
            w.clock.t = 23 * S;
            const a = await w.join('w', 'D');
            if (kept === 63) expect(a.welcomed(), '63 kept: loaded').toBe(true);
            else {
                // reviewer B's H16: the refusal is not fatal, the writer comes back later
                expect(a.told()).toEqual(['UNAVAILABLE']);
                expect(a.out.find((m) => m.type === 'error')?.fatal).toBe(false);
            }
            await a.p.closed();
        }
    });

    it('a hello that waits longer than M (a slow authenticate) keeps the ledger of its document down and stale, while other documents fail', async () => {
        let hold: Promise<unknown> | null = null;
        const w = hubOver(outage(10 * S, Infinity), { authenticate: () => hold ?? { user: 'u', role: 'writer' } });
        fillKept(w.hub, 64);
        await (await w.join('A', 'D')).p.closed();
        w.clock.t = 20 * S;
        const a = await w.join('A', 'D');
        await a.submit(1, 0, 'a');
        await a.p.closed();
        // B's hello waits for its authentication for 3 M; the ledger of D turns stale meanwhile
        const gate = deferred();
        hold = gate.p.then(() => ({ user: 'u', role: 'writer' }));
        const b = await w.join('B', 'D', { wait: false });
        hold = null;
        await turns();
        for (let k = 1; k <= 6; k++) {
            w.clock.t = 20 * S + (k * M) / 2;
            // another document fails: a sweep
            inside(w.hub).roomOptions(`other${k}`).appendGuard.failed('x', 1, false);
        }
        // round 14 (R14P-A1): `stale` is told the time (the sweep reads the clock once)
        expect(inside(w.hub).ledgers.get('D')?.stale(w.clock.t)).toBe(true);
        expect(inside(w.hub).ledgers.has('D'), 'kept while B\'s hello is on its way').toBe(true);
        gate.open();
        await b.hello;
        await b.p.closed();
        await w.hub.close();
    });
});

describe('the coordinator\'s survivors H2 and H19', () => {
    class Gated extends MemoryStorage {
        loads = 0;
        loadGate: Promise<void> | null = null;
        snapshotGate: Promise<void> | null = null;
        override async load(u: string) {
            this.loads++;
            if (this.loadGate) await this.loadGate;
            return super.load(u);
        }
        override async saveSnapshot(u: string, s: StoredSnapshot) {
            if (this.snapshotGate) await this.snapshotGate;
            return super.saveSnapshot(u, s);
        }
    }

    it('H2 (REQ-S18, REQ-S127): a writer that comes while the room\'s unload snapshot is being stored joins that room, not a new load', async () => {
        const storage = new Gated();
        const w = hubOver(storage);
        const a = await w.join('A');
        await a.submit(1, 0, 'x');
        const before = await w.hub.peek('doc');
        const loads = storage.loads;
        const gate = deferred();
        storage.snapshotGate = gate.p;
        const leaving = a.p.closed();
        await turns();
        const b = await w.join('B', 'doc', { wait: false });
        await turns();
        storage.snapshotGate = null;
        gate.open();
        await leaving;
        await b.hello;
        await w.hub.idle();
        expect(b.welcomed()).toBe(true);
        expect(storage.loads, 'not loaded again').toBe(loads);
        expect(await w.hub.peek('doc'), 'the same room').toBe(before);
    });

    it('H19 (R3P-13): a connection closed while its document loads does not join: the next one\'s welcome names no peer', async () => {
        const storage = new Gated();
        const w = hubOver(storage);
        await (await w.join('seed')).p.closed();
        await w.hub.idle();
        expect(inside(w.hub).rooms.has('doc')).toBe(false);
        const gate = deferred();
        storage.loadGate = gate.p;
        const b = await w.join('B', 'doc', { wait: false });
        const c = await w.join('C', 'doc', { wait: false });
        await turns();
        const bGone = b.p.closed();
        await turns();
        storage.loadGate = null;
        gate.open();
        await Promise.all([b.hello, c.hello, bGone]);
        await w.hub.idle();
        const welcome = c.out.find((f) => f.type === 'welcome');
        expect(welcome?.peers?.map((p) => p.client)).toEqual([]);
        expect(b.out.some((f) => f.type === 'welcome'), 'nothing is sent to a connection that is gone').toBe(false);
    });
});

describe('R11P-B8: reviewer B\'s holes in the hub and in identityOf, in our words', () => {
    it('B-H19 (REQ-S102): a room stopped by a refusal with the mark is dead, and a dead room is not kept', async () => {
        const w = hubOver(outage(10 * S, Infinity, true));
        await (await w.join('A')).p.closed();
        w.clock.t = 20 * S;
        const a = await w.join('A');
        await a.submit(1, 0, 'a');
        await a.p.closed();
        await w.hub.idle();
        expect(inside(w.hub).ledgers.get('doc')?.up).toBe(false);
        expect([inside(w.hub).kept.has('doc'), inside(w.hub).rooms.has('doc')]).toEqual([false, false]);
    });

    it('H27: close() lets go of the kept rooms', async () => {
        const w = hubOver(outage(10 * S, Infinity));
        await (await w.join('A')).p.closed();
        w.clock.t = 20 * S;
        for (let i = 0; i < 3; i++) {
            const a = await w.join('A');
            await a.submit(1, 0, 'a');
            await a.p.closed();
            await w.hub.idle();
            w.clock.t += 30 * S;
        }
        expect(inside(w.hub).kept.has('doc')).toBe(true);
        await w.hub.close();
        expect(inside(w.hub).kept.size).toBe(0);
    });

    it('H07: a release that finds a kept room\'s time up unloads it and sweeps at once: its stale ledger goes with it', async () => {
        // the release that finds it is one of a connection refused at its hello: it has no room of its own to unload (an
        // unload sweeps anyway), so only the sweep after the kept room went shows
        const w = hubOver(outage(10 * S, Infinity), { authenticate: (token) => (token === 'nobody' ? null : { user: 'u', role: 'writer' }) });
        await (await w.join('A')).p.closed();
        w.clock.t = 20 * S;
        const first = await w.join('A');
        await first.submit(1, 0, 'a');
        await first.p.closed();
        await w.hub.idle();
        w.clock.t = 25 * S;
        const a = await w.join('A');
        expect(a.welcomed()).toBe(true);
        // A stays, silent, for three M; then leaves: its room is kept for M
        w.clock.t = 20 * S + 3 * M;
        await a.p.closed();
        await w.hub.idle();
        expect(inside(w.hub).kept.has('doc')).toBe(true);
        // after the kept room's time (and the seen of `doc`) is up, a connection to another document, refused at its hello
        w.clock.t += M + 1;
        const q = await w.join('Q', 'Q', { token: 'nobody' });
        expect(q.told()).toEqual(['AUTH']);
        await q.p.closed();
        await w.hub.idle();
        expect(inside(w.hub).kept.has('doc'), 'unloaded by that release').toBe(false);
        expect(inside(w.hub).ledgers.has('doc'), 'and its stale ledger swept with it').toBe(false);
    });

    it('I01, I03, I04: identityOf turns a revoked Proxy, and getters of user and role that throw, into faults', () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        expect(identityOf(proxy)).toHaveProperty('fault');
        expect(identityOf({ get user(): string { throw new Error('user'); }, role: 'writer' })).toHaveProperty('fault');
        expect(identityOf({ user: 'u', get role(): string { throw new Error('role'); } })).toHaveProperty('fault');
        expect(identityOf({ user: 'u', role: 'writer' })).toEqual({ identity: { user: 'u', role: 'writer' } });
    });
});
