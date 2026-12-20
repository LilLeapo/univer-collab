/**
 * Round 10 of the protocol review, the hub (record docs/reviews/2026-12-09-r10-triage-protocol.md):
 *
 * - R10P-A1, R10P-A2 (06 REQ-S102, REQ-S125, REQ-S126; 10 LIM-58 (1), LIM-106): more documents down than
 *   MAX_KEPT_ROOMS. Kept rooms evicted each other in a cycle (reviewer A: 0.94 loads per connection at 256 documents),
 *   and the sweeps then forgot the ledgers of writers that never left (REQ-S72 (1) broken: 35 stops against 22). Now
 *   the rooms kept stay kept (once 64 are, a room let go later is unloaded), a writer whose next changeset the ledger
 *   would hold back is told so before anything is loaded, and the ledger of a document with a connection, or one within
 *   M, is not forgotten. A world of 70 documents, each with a lone writer that comes back every 20 s.
 * - R10P-A6 (06 REQ-S127, 10 LIM-58 (4)): the unload snapshot of a document that is up, refused with the mark late: a
 *   writer that comes back meanwhile waits for it and joins a fresh room; it was stopped by the late refusal.
 * - R10P-A4, R10P-B7: the killers of reviewer A's Z2, Z7, Z9 and reviewer B's H13, H17, H19, H23, H24, H26 in our
 *   words. Z9 alone (the kept room does not protect its document's ledger) is equivalent now: REQ-S126 protects the same
 *   ledger for the same M from the same release; the test of Z9 kills the two together (see the record).
 * - 06 REQ-S123: `authenticate` and `create` are called through `settle` (05 REQ-P51).
 */
import type { StorageModel } from '../../testkit/src/storages';
import type { RoomEvent, Storage, StoredSnapshot } from '../src/index';
import type { Entry } from '@univer-collab/protocol';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { ModelStorage, outage } from '../../testkit/src/storages';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;
const MIN = 60 * S;
const M = LIMITS.APPEND_RETRY_MAX_MS;
const R = LIMITS.APPEND_RETRY_MS;
/** the waits of a document shorter than M (06 REQ-S72) */
const J = Math.ceil(Math.log2(M / R)) - 1;

type Frame = { type: string; code?: string; msg?: string; rev?: number };
interface HubInside {
    kept: Map<string, { until: number }>;
    ledgers: Map<string, { up: boolean }>;
    rooms: Map<string, unknown>;
    refs: Map<string, number>;
}
const inside = (hub: Hub) => hub as unknown as HubInside;

/** a hub over a model storage with a test clock; per document: loads, stops (with the connections counted then) */
function hubOver(model: StorageModel, opts: { limits?: Record<string, number>; authenticate?: (token?: string) => unknown; create?: (unit: string) => unknown; onError?: (unit: string, msg: string) => void } = {}) {
    const clock = { t: 0 };
    const storage = new ModelStorage(model, () => clock.t);
    const loads = new Map<string, number>();
    storage.loaded = (unit) => void loads.set(unit, (loads.get(unit) ?? 0) + 1);
    const stops = new Map<string, { t: number; refs: number }[]>();
    let hub!: Hub;
    const onEvent = (e: RoomEvent) => {
        if (e.type === 'failed') stops.set(e.unit, [...(stops.get(e.unit) ?? []), { t: clock.t, refs: inside(hub).refs.get(e.unit) ?? 0 }]);
    };
    hub = new Hub({ anonymousWriters: true,
        storage,
        create: (opts.create ?? (() => book(1, 8, 4))) as never,
        authenticate: opts.authenticate as never,
        onError: opts.onError as never,
        room: { clientId: (k) => k, limits: opts.limits, onEvent },
        now: () => clock.t,
    });
    let conn = 0;
    const join = async (key: string, unit = 'doc', token?: string) => {
        const out: Frame[] = [];
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn: ++conn, ...(token ? { token } : {}) }));
        await hub.idle();
        const welcomed = () => out.some((m) => m.type === 'welcome');
        const told = () => out.filter((m) => m.type === 'ack' || m.type === 'reject' || m.type === 'error').map((m) => (m.type === 'ack' ? 'ack' : m.code!));
        const submit = async (seq: number, base: number, text: string) => {
            await p.message(JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] }));
            await hub.idle();
        };
        return { p, out, welcomed, told, submit };
    };
    return { clock, storage, hub, join, loads, stops };
}

/**
 * Reviewer A's S1 at the hub: `n` documents, each with one writer and nobody else. Every writer makes its document
 * (stored), then in an outage of `minutes` from TF comes back every 20 s (and a little, by its index) with its one
 * changeset; after the outage until it is acknowledged. What each document cost, and what became of the ledgers.
 */
async function manyDown(n: number, marked: boolean, minutes = 30) {
    const TF = 2 * MIN;
    const D = minutes * MIN;
    const TE = TF + D;
    const w = hubOver(outage(TF, TE, marked));
    const forgotten: string[] = [];
    {
        // a ledger of a document that is down, deleted (a failure moves a ledger: delete, then set the same object)
        const L = inside(w.hub).ledgers;
        const del = L.delete.bind(L);
        const set = L.set.bind(L);
        let last: { k: string; l: unknown } | null = null;
        L.delete = (k: string) => {
            const l = L.get(k);
            last = l?.up === false ? { k, l } : null;
            if (last) forgotten.push(k);
            return del(k);
        };
        L.set = (k: string, l: { up: boolean }) => {
            if (last && last.k === k && last.l === l) forgotten.pop();
            last = null;
            return set(k, l);
        };
    }
    const stored = new Map<string, number>();
    w.storage.stored = (e) => void stored.set(e.client, (stored.get(e.client) ?? 0) + 1);
    const unit = (i: number) => `d${i}`;
    for (let i = 0; i < n; i++) {
        const a = await w.join(`w${i}`, unit(i));
        await a.p.closed();
    }
    const next = Array.from({ length: n }, (_, i) => TF + ((i * 7919) % 60) * S);
    const acked = Array.from({ length: n }, () => false);
    const connects = Array.from({ length: n }, () => 0);
    const loads0 = new Map(w.loads);
    const end = TE + 2 * M;
    for (;;) {
        let i = -1;
        for (let k = 0; k < n; k++) if (!acked[k] && (i < 0 || next[k]! < next[i]!)) i = k;
        if (i < 0 || next[i]! > end) break;
        w.clock.t = Math.max(w.clock.t, next[i]!);
        if (w.clock.t < TE) connects[i]!++;
        const a = await w.join(`w${i}`, unit(i));
        if (a.welcomed()) await a.submit(1, 0, `w${i}`);
        if (a.told().includes('ack')) acked[i] = true;
        await a.p.closed();
        await w.hub.idle();
        next[i] = w.clock.t + 20 * S + (i % 7) * 100;
    }
    const docs = Array.from({ length: n }, (_, i) => {
        const u = unit(i);
        const inOutage = (w.stops.get(u) ?? []).filter((s) => s.t >= TF && s.t < TE);
        return { unit: u, loads: (w.loads.get(u) ?? 0) - (loads0.get(u) ?? 0), stops: inOutage.length, stopsWithConnections: inOutage.filter((s) => s.refs > 0).length };
    });
    await w.hub.close();
    return { docs, forgotten, acked, stored, connects: connects.reduce((x, y) => x + y, 0), D, kept: inside(w.hub).kept.size };
}

describe('R10P-A1, R10P-A2: 70 and 128 documents down at once, each with a lone writer (REQ-S102, REQ-S125, REQ-S126)', () => {
    it('a marked outage of 30 minutes with 128 documents: no ledger of a document whose writer keeps coming back is forgotten (REQ-S126), REQ-S72 (1) for every document', async () => {
        const r = await manyDown(128, true);
        expect(r.forgotten, 'REQ-S126').toEqual([]);
        const stopBound = 2 + J + Math.floor(r.D / M);
        expect(r.docs.filter((d) => d.stopsWithConnections > stopBound), `REQ-S72 (1): at most ${stopBound} stops with somebody connected`).toEqual([]);
        expect(r.acked.every(Boolean)).toBe(true);
    }, 120_000);

    for (const marked of [true, false]) {
        it(`a ${marked ? 'marked' : 'plain'} outage of 30 minutes: REQ-S72 (1) for every document, its ledger never forgotten, its loads within LIM-106; every edit stored once after it`, async () => {
            const r = await manyDown(70, marked);
            const stopBound = 2 + (marked ? J : 0) + Math.floor(r.D / M);
            const over = r.docs.filter((d) => d.stopsWithConnections > stopBound);
            expect(over, `REQ-S72 (1): at most ${stopBound} stops with somebody connected`).toEqual([]);
            expect(r.forgotten, 'REQ-S126: no ledger of a document that is down and whose writer keeps coming back is forgotten').toEqual([]);
            // L8 (REQ-S102) for every document when every try stops the room (the mark); without it, a document
            // whose room is not kept is loaded once more for each probe the ledger lets through (LIM-106)
            const loadBound = (d: { stops: number }) => 2 + d.stops + (marked ? 0 : J + 2 + Math.ceil(r.D / M));
            expect(r.docs.filter((d) => d.loads > loadBound(d)), 'loads per document').toEqual([]);
            const loads = r.docs.reduce((x, d) => x + d.loads, 0);
            expect(loads / r.connects, `loads per connection (${loads} for ${r.connects}; it was 0.67 at 80 documents)`).toBeLessThan(0.15);
            expect(r.acked.every(Boolean), 'every writer is acknowledged after the outage').toBe(true);
            expect([...r.stored.values()].every((k) => k === 1), 'each edit stored once').toBe(true);
            expect(r.stored.size).toBe(70);
        }, 120_000);
    }
});

describe('REQ-S125: while 64 rooms are kept, a writer whose next changeset would wait is told so before anything is loaded', () => {
    it('the 65th document: the waiting writer costs no load, a reader is served, and once the wait is over the writer is loaded for its try', async () => {
        const w = hubOver(outage(10 * S, Infinity), { authenticate: (token) => (token === 'reader' ? { user: 'r', role: 'reader' } : { user: 'w', role: 'writer' }) });
        for (let i = 0; i <= 64; i++) {
            const a = await w.join(`w${i}`, `d${i}`);
            await a.p.closed();
        }
        // at 20 s the first try of each fails and stops its room; at 22 s the second, a probe refused without the
        // mark, sends its writer away and leaves the room kept, while fewer than 64 are
        for (const t of [20 * S, 22 * S]) {
            w.clock.t = t;
            for (let i = 0; i <= 64; i++) {
                const a = await w.join(`w${i}`, `d${i}`);
                await a.submit(1, 0, 'a');
                await a.p.closed();
            }
        }
        expect(inside(w.hub).kept.size).toBe(64);
        expect(inside(w.hub).kept.has('d64'), 'the 65th is not kept').toBe(false);
        expect(inside(w.hub).kept.has('d0'), 'the first stays kept').toBe(true);
        const loads = () => w.loads.get('d64') ?? 0;
        const before = loads();
        // two failures: the document waits 2 s from the last (22 s)
        w.clock.t = 23 * S;
        const a = await w.join('w64', 'd64');
        expect(a.welcomed()).toBe(false);
        expect(a.told()).toEqual(['UNAVAILABLE']);
        expect(loads(), 'nothing loaded for a changeset that would only be sent away').toBe(before);
        await a.p.closed();
        // so is a writer that has sent nothing yet: the document's wait holds every changeset back
        const x = await w.join('x', 'd64');
        expect(x.told()).toEqual(['UNAVAILABLE']);
        await x.p.closed();
        expect(loads()).toBe(before);
        // a reader is served
        const reader = await w.join('r1', 'd64', 'reader');
        expect(reader.welcomed()).toBe(true);
        expect(loads()).toBe(before + 1);
        await reader.p.closed();
        // the wait is over: the writer's changeset is tried, so the document is loaded for it
        w.clock.t = 83 * S;
        const b = await w.join('w64', 'd64');
        expect(b.welcomed()).toBe(true);
        expect(loads()).toBe(before + 2);
        await b.p.closed();
        await w.hub.close();
    });
});

/** a MemoryStorage whose snapshots, while `hold` is set, wait for the test to settle them */
class LateSnapshots implements Storage {
    readonly inner = new MemoryStorage();
    hold = false;
    readonly waiting: { take: () => void; refuse: (e: unknown) => void }[] = [];
    loads = 0;
    load(u: string) {
        this.loads++;
        return this.inner.load(u);
    }
    create(u: string, s: StoredSnapshot) {
        return this.inner.create(u, s);
    }
    append(u: string, e: Entry) {
        return this.inner.append(u, e);
    }
    saveSnapshot(u: string, s: StoredSnapshot): Promise<void> {
        if (!this.hold) return this.inner.saveSnapshot(u, s);
        return new Promise((resolve, reject) => this.waiting.push({ take: () => resolve(this.inner.saveSnapshot(u, s)), refuse: reject }));
    }
}

describe('R10P-A6 / REQ-S127 / LIM-58 (4): the unload snapshot of a document that is up, refused with the mark late', () => {
    it('a writer that comes back while it is pending waits for it, then joins a fresh room: the refusal stops no room it is in (it was stopped)', async () => {
        const storage = new LateSnapshots();
        const events: RoomEvent[] = [];
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: { clientId: (k) => k, limits: { SNAPSHOT_EVERY: 1000 }, onEvent: (e) => events.push(e) } });
        let conn = 0;
        const open = () => {
            const out: Frame[] = [];
            const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
            const hello = p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: ++conn }));
            return { p, out, hello };
        };
        const a = open();
        await a.hello;
        await hub.idle();
        await a.p.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('a') })] }));
        await hub.idle();
        expect(a.out.map((m) => m.type)).toContain('ack');
        storage.hold = true;
        const loads = storage.loads;
        const left = a.p.closed();
        for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
        expect(storage.waiting.length, 'the unload snapshot is pending').toBe(1);
        // the writer comes back before the storage answers
        const b = open();
        for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
        storage.hold = false;
        storage.waiting.shift()!.refuse(Object.assign(new Error('load the document again'), { reload: true }));
        await left;
        await b.hello;
        await hub.idle();
        expect(events.filter((e) => e.type === 'failed').length, 'the room it left stopped').toBe(1);
        expect(b.out.filter((m) => m.type === 'error'), 'the writer that came back is not stopped').toEqual([]);
        expect(b.out.map((m) => m.type)).toContain('welcome');
        expect(b.out.find((m) => m.type === 'welcome')!.rev, 'what was acknowledged is there').toBe(1);
        expect(storage.loads - loads, 'loaded afresh after the stop').toBe(1);
        await b.p.closed();
        await hub.close();
    });
});

/** a lone writer that fails in an outage (from 10 s), then comes back every 30 s with the same changeset; its room kept */
async function keptLoneWriter(w: ReturnType<typeof hubOver>) {
    const a0 = await w.join('A');
    await a0.p.closed();
    w.clock.t = 20 * S;
    for (let i = 0; i < 3; i++) {
        const a = await w.join('A');
        await a.submit(1, 0, 'a');
        await a.p.closed();
        await w.hub.idle();
        if (i < 2) w.clock.t += 30 * S;
    }
    return w.clock.t;
}

describe('R10P-A4, R10P-B7: the kept room\'s time and its ledger (A\'s Z2, Z7, Z9; B\'s H13, H17, H26)', () => {
    it('Z7 / H26 (REQ-S102): a room is kept for the hub\'s own APPEND_RETRY_MAX_MS (2 M here): still there M + 1 s after its writer left, gone after 2 M', async () => {
        const w = hubOver(outage(10 * S, Infinity), { limits: { APPEND_RETRY_MAX_MS: 2 * M } });
        const left = await keptLoneWriter(w);
        expect(inside(w.hub).kept.has('doc')).toBe(true);
        w.clock.t = left + M + S;
        await (await w.join('X', 'other')).p.closed();
        expect(inside(w.hub).kept.has('doc'), 'the hub\'s limit, not the default').toBe(true);
        w.clock.t = left + 2 * M + S;
        await (await w.join('Y', 'other')).p.closed();
        expect(inside(w.hub).kept.has('doc')).toBe(false);
        await w.hub.close();
    });

    it('Z2 / H17 (REQ-S102): a release that finds the room kept does not keep it longer (a hello refused before it looks for the room, half-way)', async () => {
        const w = hubOver(outage(10 * S, Infinity), { authenticate: (token) => (token === 'bad' ? null : { user: 'u', role: 'writer' }) });
        const left = await keptLoneWriter(w);
        expect(inside(w.hub).kept.get('doc')?.until).toBe(left + M);
        w.clock.t = left + M / 2;
        const bad = await w.join('X', 'doc', 'bad');
        expect(bad.told()).toEqual(['AUTH']);
        await bad.p.closed();
        await w.hub.idle();
        expect(inside(w.hub).kept.get('doc')?.until, 'the end has not moved').toBe(left + M);
        w.clock.t = left + M;
        await (await w.join('Y', 'other')).p.closed();
        expect(inside(w.hub).kept.has('doc'), 'unloaded M after the writer left').toBe(false);
        await w.hub.close();
    });

    it('H13 (REQ-S102, LIM-95): the release of a connection whose own document has no room unloads a kept room whose time is up', async () => {
        let jump = 0;
        let clock: { t: number } | null = null;
        const w = hubOver(outage(10 * S, Infinity), {
            // the document Q does not exist; while the hub looks for it the clock passes the end of the kept room's time
            create: (unit) => {
                if (unit !== 'Q') return book(1, 8, 4);
                clock!.t += jump;
                return null;
            },
        });
        clock = w.clock;
        await keptLoneWriter(w);
        expect(await w.hub.peek('doc')).not.toBe(null);
        w.clock.t += M - 1;
        jump = 2;
        const q = await w.join('Q', 'Q');
        expect(q.told()).toEqual(['NOT_FOUND']);
        await q.p.closed();
        await w.hub.idle();
        expect(await w.hub.peek('doc'), 'unloaded by that release').toBe(null);
        await w.hub.close();
    });

    it('Z9 (REQ-S92, REQ-S102, REQ-S126): the ledger of a document whose room is kept is not forgotten by another document\'s sweep, though its last failure is 2 M old', async () => {
        const w = hubOver(outage(10 * S, Infinity));
        await (await w.join('A')).p.closed();
        await (await w.join('B', 'other')).p.closed();
        w.clock.t = 20 * S;
        const a = await w.join('A');
        await a.submit(1, 0, 'a');
        await a.p.closed();
        await w.hub.idle();
        expect(inside(w.hub).ledgers.get('doc')?.up, 'the document is down').toBe(false);
        // the writer comes back and stays, sending nothing, until the failure is 2 M old; then it leaves
        w.clock.t = 21 * S;
        const back = await w.join('A');
        expect(back.welcomed()).toBe(true);
        w.clock.t = 20 * S + 2 * M + 10 * S;
        await back.p.closed();
        await w.hub.idle();
        expect(inside(w.hub).kept.has('doc'), 'its room is kept').toBe(true);
        // another document is loaded and unloaded meanwhile: the sweeps that come with that pass this ledger by
        w.clock.t += S;
        const b = await w.join('B', 'other');
        expect(b.welcomed()).toBe(true);
        await b.p.closed();
        await w.hub.idle();
        expect(inside(w.hub).ledgers.get('doc')?.up, 'the ledger of the document is still there, and down').toBe(false);
        await w.hub.close();
    });
});

describe('R10P-B7: the hub names a value that is no Error in its reports (B\'s H19, H23, H24; 05 REQ-P46)', () => {
    it('H19: a send that throws null', async () => {
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), onError: (_u, m) => reports.push(m), room: { clientId: (k) => k } });
        const p = hub.accept({
            send: () => {
                throw null; // eslint-disable-line no-throw-literal
            },
            close: () => {},
        });
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', conn: 1 }));
        await hub.idle();
        expect(reports).toContain('the transport could not send: null');
        expect(reports.filter((m) => m.startsWith('unexpected error'))).toEqual([]);
        await hub.close();
    });

    it('H24: a close that throws undefined', async () => {
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), onError: (_u, m) => reports.push(m), room: { clientId: (k) => k } });
        const p = hub.accept({
            send: () => {},
            close: () => {
                throw undefined; // eslint-disable-line no-throw-literal
            },
        });
        await p.message('this is not json');
        await hub.idle();
        expect(reports).toContain('the transport could not close: undefined');
        await hub.close();
    });

    it('H23: what reaches the catch-all of a frame (round 12: a fault of the hub itself, here put in by the test; the clock no longer gets there, 06 REQ-S142) is named in its own words, and the connection refused with INTERNAL', async () => {
        const reports: string[] = [];
        let broken = false;
        const hub = new Hub({ anonymousWriters: true,
            storage: new MemoryStorage(),
            create: () => book(1, 8, 4),
            onError: (_u, m) => reports.push(m),
            room: { clientId: (k) => k },
            now: () => 0,
        });
        // the hub's own map of pending unloads, read by every hello outside any other guard
        const inner = hub as unknown as { unloading: Map<string, unknown> };
        const unloading = inner.unloading;
        inner.unloading = { get: (u: string) => {
            if (broken) throw 'clock broke'; // eslint-disable-line no-throw-literal
            return unloading.get(u);
        } } as unknown as Map<string, unknown>;
        const out: Frame[] = [];
        const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
        broken = true;
        await p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', conn: 1 }));
        broken = false;
        await hub.idle();
        expect(reports).toEqual(['unexpected error: clock broke']);
        expect(out.map((m) => m.code)).toEqual(['INTERNAL']);
        await hub.close();
    });
});

describe('REQ-S123: authenticate and create are called through settle (05 REQ-P51)', () => {
    const hello = JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', conn: 1 });
    for (const [name, opts, code, report] of [
        ['authenticate throws undefined', { authenticate: () => { throw undefined; } }, 'INTERNAL', 'authentication is unavailable: undefined'], // eslint-disable-line no-throw-literal
        ['authenticate returns a thenable whose then throws', { authenticate: () => ({ then: () => { throw 'then'; } }) }, 'INTERNAL', 'authentication is unavailable: then'], // eslint-disable-line no-throw-literal
        ['create throws a number', { create: () => { throw 7; } }, 'INTERNAL', 'the document could not be loaded: 7'], // eslint-disable-line no-throw-literal
        ['create returns a thenable whose then is async and throws after fulfilling with null', { create: () => ({ async then(ok: (v: unknown) => void) { ok(null); throw new Error('after'); } }) }, 'NOT_FOUND', null],
    ] as const) {
        it(`${name}: refused with ${code}${report ? ', reported' : ''}, nothing unhandled`, async () => {
            const unhandled: unknown[] = [];
            const on = (e: unknown) => void unhandled.push(e);
            process.on('unhandledRejection', on);
            try {
                const reports: string[] = [];
                const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), onError: (_u: unknown, m: string) => reports.push(m), room: { clientId: (k: string) => k }, ...(opts as object) } as never);
                const out: Frame[] = [];
                const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
                await p.message(hello);
                await hub.idle();
                for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
                expect(out.map((m) => m.code)).toEqual([code]);
                if (report) expect(reports).toEqual([report]);
                await hub.close();
            } finally {
                process.off('unhandledRejection', on);
            }
            expect(unhandled).toEqual([]);
        });
    }
});
