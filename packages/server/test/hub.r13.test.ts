/**
 * Round 13 of the protocol review, the hub and the room (record docs/reviews/2026-12-10-r13-triage-protocol.md):
 *
 * - R13P-A1 (06 REQ-S151, 05 §14): one commit was written as JSON once per member (`conn.send` stringified the frame for
 *   each): a 4 MB commit with 400 readers cost 6.5 s of thread CPU, 0.37 s with none. Now each message is written once,
 *   however many members it goes to, and the `op` frame reuses the text of the entry the room measured (step 5e).
 * - R13P-A2, R13P-A6 (06 REQ-S152): the hub's queues (`seen`, the ledgers' order) left a place behind for every move and
 *   cut them only when a sweep walked the front: a hub that does not sweep (hellos refused before a room is looked for)
 *   grew without bound. Now a queue is cut when it moves, whatever walks it (A's Z1 is killed here).
 * - R13P-A5 (06 REQ-S153, REQ-S142; 10 LIM-105): one reading of the clock that is no finite number, or one far ahead,
 *   blocked the front of `seen` for ever (or for the jump) after the clock had recovered: ledgers set aside never came
 *   back, nothing was forgotten. Now a reading that is no finite number is a throw (the last time stands in, told), and a
 *   time stamped later than the hub's time is taken as the time it is next looked at (in a sweep, a verdict, a kept room).
 * - R13P-A3 (06 REQ-S154, REQ-S71; 10 LIM-30): with more than APPEND_LEDGER_SIZE changesets failing in turn on one
 *   document, the records evicted each other and nobody was ever refused. Now a full ledger makes room only from records
 *   that expired or were refused for good; while none can go, a changeset without a record waits and is not tried.
 * - R13P-B5 (06 REQ-S155, REQ-S32): the transport's `send` and `close` were called inside try/catch and what they returned
 *   was ignored: an `async` send that rejects ended the process. Now a rejection is a failure as a throw is.
 * - R13P-B3, the server's side (06 REQ-S74): a rejected promise as `user` or `role` of `authenticate`'s result is refused
 *   as before and its rejection handled.
 * - B's killers K-B58 and K-B62 (`.review-scratch/r13-protocol-b/k2-server-killers.test.ts`), in our words.
 */
import type { Entry } from '@univer-collab/protocol';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../src/index';

const M = LIMITS.APPEND_RETRY_MAX_MS;
const DAY = 86_400_000;
type Frame = { type: string; code?: string; msg?: string; seq?: number; digest?: string };
type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
type Guard = { verdict(c: string, s: number, who?: string, out?: { refusal?: number }): Verdict; failed(c: string, s: number, r: boolean, who?: string): void; stored(c: string, s: number): void; snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void; told?(c: string, s: number, refusal?: number): void };
type Ledger = { up: boolean; records: Map<string, unknown>; waits(c: string, who?: string): boolean };
interface HubInside {
    ledgers: Map<string, Ledger>;
    rooms: Map<string, unknown>;
    kept: Map<string, unknown>;
    seen: Map<string, number>;
    seenOrder: { keys: string[]; size: number };
    order: { keys: string[] };
    roomOptions(unit: string): { appendGuard: Guard };
    sweepLedgers(): void;
    dropKept(): boolean;
}
const inside = (hub: Hub) => hub as unknown as HubInside;
const hello = (unit: string, key: string, conn: number, extra: object = {}) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key, conn, ...extra });
const later = () => new Promise((r) => setTimeout(r, 5));

/** a hub on a test clock: `t`, or the readings in `next` first, one per read */
function hubOver(opts: { authenticate?: (token: string | undefined) => unknown; create?: () => unknown; storage?: MemoryStorage; room?: object } = {}) {
    const clock = { t: 0, next: [] as number[] };
    const reports: string[] = [];
    const events: string[] = [];
    const hub = new Hub({ anonymousWriters: true,
        storage: opts.storage ?? new MemoryStorage(),
        create: (opts.create ?? (() => book(1, 8, 4))) as never,
        onError: (_u, m) => void reports.push(m),
        ...(opts.authenticate ? { authenticate: opts.authenticate as never } : {}),
        room: { clientId: (k: string) => k, onEvent: (e: { type: string; msg?: string }) => void events.push(`${e.type}${e.msg ? `: ${e.msg}` : ''}`), ...opts.room } as never,
        now: () => (clock.next.length > 0 ? clock.next.shift()! : clock.t),
    });
    let conn = 0;
    const join = async (key: string, unit = 'doc', extra: object = {}, sink?: { send(raw: string): unknown; close(): unknown }) => {
        const out: Frame[] = [];
        const texts: string[] = [];
        const p = hub.accept(
            (sink as never) ?? {
                send: (raw: string) => {
                    texts.push(raw);
                    out.push(JSON.parse(raw) as Frame);
                },
                close: () => {},
            }
        );
        await p.message(hello(unit, key, ++conn, extra));
        await hub.idle();
        const send = async (msg: object) => {
            await p.message(JSON.stringify(msg));
            await hub.idle();
        };
        return { p, out, texts, send };
    };
    return { clock, hub, reports, events, join, H: inside(hub) };
}

/** the characters JSON.stringify writes while `run` runs */
async function stringified(run: () => Promise<void>): Promise<number> {
    const real = JSON.stringify;
    let chars = 0;
    JSON.stringify = ((...a: Parameters<typeof JSON.stringify>) => {
        const t = real(...a);
        if (typeof t === 'string') chars += t.length;
        return t;
    }) as typeof JSON.stringify;
    try {
        await run();
    } finally {
        JSON.stringify = real;
    }
    return chars;
}

/** the rejections nobody handled while `run` ran (and a few turns after) */
async function unhandled(run: () => Promise<unknown>): Promise<unknown[]> {
    const seen: unknown[] = [];
    const on = (e: unknown) => void seen.push(e);
    process.on('unhandledRejection', on);
    try {
        await run();
        for (let i = 0; i < 4; i++) await later();
    } finally {
        process.off('unhandledRejection', on);
    }
    return seen;
}

describe('R13P-A1 / 06 REQ-S151: one message is written once, however many members it goes to', () => {
    /** a changeset of `rows` rows × 20 cells, about 520 characters a row */
    const big = (rows: number) => {
        const ops: unknown[] = [];
        for (let r = 0; r < rows; r++) {
            const row: Record<string, unknown> = {};
            for (let c = 0; c < 20; c++) row[c] = { c: { v: 'ab', t: 1 } };
            ops.push({ t: 'cells.set', sheet: 's1', cells: { [r]: row } });
        }
        return { type: 'submit', seq: 1, base: 0, ops };
    };
    const world = async (readers: number) => {
        const w = hubOver({ create: () => book(1, 60, 20), authenticate: (token) => ({ user: token ?? 'w', role: token === 'reader' ? 'reader' : 'writer' }) });
        const writer = await w.join('W');
        const members = [];
        for (let i = 0; i < readers; i++) members.push(await w.join(`r${i}`, 'doc', { token: 'reader' }));
        return { ...w, writer, members };
    };

    it('a commit with 40 readers writes no more JSON than one with none (it wrote the entry once per reader)', async () => {
        const counts: number[] = [];
        let size = 0;
        for (const readers of [0, 40]) {
            const w = await world(readers);
            counts.push(await stringified(() => w.writer.send(big(50))));
            const entry = (await w.hub.peek('doc'))!.entries().at(-1)!;
            size = JSON.stringify(entry).length;
            expect(entry.rev).toBe(1);
        }
        expect(size).toBeGreaterThan(25_000);
        // the entry is written once in step 5e (its size); the ack and the rest are small
        expect(counts[1]! - counts[0]!, `the 40 readers' share, the entry being ${size} characters`).toBeLessThan(size / 4);
    });

    // 10 LIM-116: what a real transport then does with that one text for each member (encode it, buffer it) is its own
    it('every member gets the text JSON.stringify writes for the op frame, the same for each', async () => {
        const w = await world(5);
        await w.writer.send(big(30));
        const entry = (await w.hub.peek('doc'))!.entries().at(-1)! as Entry;
        const expected = JSON.stringify({ type: 'op', ...entry });
        for (const m of w.members) expect(m.texts.filter((t) => t.startsWith('{"type":"op"'))).toEqual([expected]);
        expect(w.writer.out.at(-1)).toMatchObject({ type: 'ack', seq: 1, rev: 1 });
    });

    it('a presence state broadcast to 40 members is written once', async () => {
        const counts: number[] = [];
        const state = { note: 'x'.repeat(4000) };
        for (const readers of [1, 40]) {
            const w = await world(readers);
            counts.push(await stringified(() => w.writer.send({ type: 'presence', state })));
            for (const m of w.members) expect(m.out.at(-1)).toMatchObject({ type: 'presence', client: 'W', state });
        }
        expect(counts[1]! - counts[0]!).toBeLessThan(4000);
    });
});

describe('R13P-A2, R13P-A6 / 06 REQ-S152: a queue of the hub is bounded by what is in it, whether or not a sweep walks it', () => {
    it('a hub that does not sweep: 5 000 hellos refused before a room is looked for, for a document with a ledger, leave the queue of `seen` short', async () => {
        const w = hubOver({ authenticate: () => null });
        w.H.roomOptions('doc').appendGuard.failed('w', 1, false);
        let longest = 0;
        for (let i = 0; i < 5000; i++) {
            const c = await w.join('A');
            await c.p.closed();
            longest = Math.max(longest, w.H.seenOrder.keys.length);
        }
        expect(c0(w.H.seen)).toBe(1);
        // one key in it: at most 2 × 1 + 64 places, and one more before the cut
        expect(longest).toBeLessThanOrEqual(2 * 1 + 64 + 1);
    });

    it('the order of the ledgers is bounded too: one ledger failing 5 000 times leaves the queue short', () => {
        const w = hubOver();
        const g = w.H.roomOptions('doc').appendGuard;
        let longest = 0;
        for (let i = 0; i < 5000; i++) {
            w.clock.t = i;
            g.failed(`w${i % 7}`, 1, false);
            longest = Math.max(longest, w.H.order.keys.length);
        }
        expect(longest).toBeLessThanOrEqual(2 * 1 + 64 + 1);
    });

    it('QA2: a hello does not stamp `seen` (the connection is counted: REQ-S126 keeps the ledger while it is); its release does', async () => {
        const w = hubOver({ authenticate: () => null });
        w.H.roomOptions('doc').appendGuard.failed('w', 1, false);
        const c = await w.join('A');
        expect(w.H.seen.has('doc')).toBe(false);
        w.clock.t = 7;
        await c.p.closed();
        expect(w.H.seen.get('doc')).toBe(7);
    });
});

const c0 = (m: Map<string, unknown>) => m.size;

describe('R13P-A5 / 06 REQ-S153, REQ-S142: one bad reading of the clock costs nothing once the clock has recovered', () => {
    it('a reading that is no finite number is a throw: told, and the last time it gave stands in; the ledger goes as it would have', async () => {
        const w = hubOver({ authenticate: () => null });
        w.H.roomOptions('doc').appendGuard.failed('w', 1, false);
        w.clock.t = 1000;
        const c = await w.join('A');
        w.clock.next = [NaN];
        await c.p.closed();
        expect(w.reports.filter((m) => m.startsWith('the clock gave'))).toEqual(['the clock gave NaN, which is no finite number; the last time it gave (1000) stands in (1 time(s) so far)']);
        expect(w.H.seen.get('doc')).toBe(1000);
        w.clock.t = 3 * M;
        w.H.sweepLedgers();
        expect([w.H.ledgers.size, w.H.seen.size]).toEqual([0, 0]);
    });

    const bad: [unknown, string][] = [
        [Infinity, 'Infinity'],
        [-Infinity, '-Infinity'],
        ['2000', '"2000"'],
        [{ valueOf: () => 2000 }, '{}'],
    ];
    for (const [value, named] of bad) {
        it(`${named} is refused the same way`, () => {
            const w = hubOver();
            w.H.roomOptions('doc').appendGuard.failed('w', 1, false);
            w.clock.t = 1000;
            w.H.sweepLedgers();
            w.clock.next = [value as number];
            w.H.sweepLedgers();
            expect(w.reports).toEqual([`the clock gave ${named}, which is no finite number; the last time it gave (1000) stands in (1 time(s) so far)`]);
        });
    }

    it('a `seen` stamped a day ahead does not hold the others back: a ledger set aside behind it comes back and goes', async () => {
        const w = hubOver({ authenticate: () => null });
        const H = w.H;
        H.roomOptions('z').appendGuard.failed('w', 1, false);
        H.roomOptions('d').appendGuard.failed('w', 1, false);
        w.clock.t = 1.5 * M;
        const z = await w.join('A', 'z');
        w.clock.next = [1.5 * M + DAY];
        await z.p.closed();
        expect(H.seen.get('z')).toBe(1.5 * M + DAY);
        const d = await w.join('B', 'd');
        await d.p.closed();
        // both stale, both protected by their `seen`: set aside
        w.clock.t = 2 * M + 1;
        H.sweepLedgers();
        expect(H.ledgers.size).toBe(2);
        // d's writer left M ago: it goes, though z's `seen` is ahead of it in the queue
        w.clock.t = 2.5 * M + 2;
        H.sweepLedgers();
        expect([...H.ledgers.keys()]).toEqual(['z']);
        // z's `seen` was taken as stamped when the sweep found it ahead (2M + 1): it goes M later, not a day later
        w.clock.t = 3 * M + 2;
        H.sweepLedgers();
        expect([H.ledgers.size, H.seen.size]).toEqual([0, 0]);
    });

    it('a ledger whose failure is stamped a day ahead does not hold back the stale ones behind it', () => {
        const w = hubOver();
        const H = w.H;
        w.clock.t = DAY;
        H.roomOptions('f').appendGuard.failed('w', 1, false);
        w.clock.t = 0;
        H.roomOptions('x').appendGuard.failed('w', 1, false);
        // the sweep after x's failure found f's failure ahead of it, and took it as then (0)
        expect(H.order.keys.at(-1)).toBe('f');
        w.clock.t = 2 * M + 1;
        H.sweepLedgers();
        // both failed 2M ago, nothing keeps them: both go (f stood at the front, not stale, and x stayed behind it)
        expect([...H.ledgers.keys()]).toEqual([]);
    });

    it("a changeset whose failure is stamped a day ahead waits its own wait from when it is next looked at, not a day", () => {
        const w = hubOver();
        const g = w.H.roomOptions('doc').appendGuard;
        w.clock.t = DAY;
        g.failed('A', 1, false);
        w.clock.t = 1000;
        expect(g.verdict('A', 1)).toBe('wait');
        w.clock.t = 1000 + LIMITS.APPEND_RETRY_MS;
        expect(g.verdict('A', 1)).toBe('probe');
    });

    it("the document's wait, after failures stamped a day ahead, runs from when it is next looked at", () => {
        const w = hubOver();
        const g = w.H.roomOptions('doc').appendGuard;
        w.clock.t = DAY;
        g.failed('A', 1, false);
        g.failed('B', 1, false);
        // two failed tries: a changeset that has not failed waits 2 × APPEND_RETRY_MS from the last (REQ-S44 point 3)
        w.clock.t = 1000;
        expect(g.verdict('C', 1)).toBe('wait');
        w.clock.t = 1000 + 2 * LIMITS.APPEND_RETRY_MS;
        expect(g.verdict('C', 1)).toBe('probe');
    });

    it('a room kept at a time a day ahead is unloaded M after the clock recovered', async () => {
        const w = hubOver();
        const H = w.H;
        H.roomOptions('doc').appendGuard.failed('w', 1, false);
        const a = await w.join('A');
        w.clock.t = DAY;
        await a.p.closed();
        await w.hub.idle();
        expect(H.kept.size).toBe(1);
        w.clock.t = 1000;
        H.dropKept();
        w.clock.t = 1000 + M;
        H.dropKept();
        expect([H.kept.size, H.rooms.has('doc')]).toEqual([0, false]);
    });

    it("K-B58 (B's killer): the room's own clock gave 5000 and then throws: the error event names 5000 as the time that stands in", async () => {
        let broken = false;
        const w = hubOver({
            room: {
                now: () => {
                    if (broken) throw new Error('clock broke');
                    return 5000;
                },
            },
        });
        const a = await w.join('A');
        await a.send({ type: 'ping', t: 1, rev: 0 });
        await a.send({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        broken = true;
        await a.send({ type: 'ping', t: 2, rev: 1 });
        await later();
        await w.hub.idle();
        const told = w.events.filter((e) => e.startsWith('error: the clock threw'));
        expect(told).toHaveLength(1);
        expect(told[0]).toContain('the last time it gave (5000) stands in');
    });

    it("K-B62 (B's killer): the hub's clock gave 5000 and then throws while a connection is let go: the operator is told 5000 stands in", async () => {
        let broken = false;
        const w = hubOver();
        w.clock.t = 5000;
        const a = await w.join('A');
        w.H.roomOptions('doc').appendGuard.failed('A', 1, false);
        broken = true;
        w.clock.next = [];
        const real = w.clock;
        Object.defineProperty(real, 't', {
            get: () => {
                if (broken) throw new Error('clock broke');
                return 5000;
            },
        });
        await a.p.closed();
        await w.hub.idle();
        const told = w.reports.filter((m) => m.startsWith('the clock threw'));
        expect(told).toHaveLength(1);
        expect(told[0]).toContain('the last time it gave (5000) stands in');
    });
});

describe('R13P-A3 / 06 REQ-S154, REQ-S71 (1): more changesets failing in turn than a ledger holds records', () => {
    /**
     * LIM-30 (2)'s storage, at the ledger: every try is a probe that is stored and an append that is refused. `n` writers
     * come back in turn, each with its one changeset (07 REQ-C16), 10 s apart a round.
     */
    const rounds = (n: number, count: number) => {
        const w = hubOver();
        const g = w.H.roomOptions('doc').appendGuard;
        const tries = new Array<number>(n).fill(0);
        const refused = new Set<number>();
        let waited = 0;
        for (let r = 0; r < count; r++) {
            w.clock.t += 10_000;
            for (let i = 0; i < n; i++) {
                if (refused.has(i)) continue;
                // round 16: each writer its own identity (REQ-S176: under one, its cool-down held all but one back a round)
                const out: { refusal?: number } = {};
                const verdict = g.verdict(`w${i}`, 1, `w${i}`, out);
                // the room hands the reject to the author's connection, and tells the guard it did (round 14, R14P-A2)
                if (verdict === 'refuse') {
                    refused.add(i);
                    g.told?.(`w${i}`, 1, out.refusal);
                }
                else if (verdict === 'wait') waited++;
                else {
                    if (verdict === 'probe') g.snapshot('stored', true);
                    g.failed(`w${i}`, 1, false, `w${i}`);
                    tries[i]!++;
                }
            }
        }
        return { tries, refused, waited, ledger: w.H.ledgers.get('doc')!, w };
    };

    it('1 100 writers: none tried more than MAX_APPEND_FAILURES times, every one refused', () => {
        const { tries, refused } = rounds(1100, 12);
        expect(Math.max(...tries)).toBeLessThanOrEqual(LIMITS.MAX_APPEND_FAILURES);
        expect(refused.size).toBe(1100);
    });

    it('2 000 writers: the ones beyond the records wait (not tried) until records are refused, then each is tried MAX times', () => {
        const { tries, refused, waited, ledger } = rounds(2000, 8);
        expect(Math.max(...tries)).toBeLessThanOrEqual(LIMITS.MAX_APPEND_FAILURES);
        expect(refused.size).toBe(2000);
        expect(waited).toBeGreaterThan(0);
        expect(ledger.records.size).toBeLessThanOrEqual(1024);
    });

    it("while the records are full and none may go, `waits` (REQ-S125) answers as the verdict does for a client without one", () => {
        const { ledger, w } = rounds(1100, 1);
        const g = w.H.roomOptions('doc').appendGuard;
        expect(ledger.records.size).toBe(1024);
        expect(g.verdict('w1099', 1, 'w1099')).toBe('wait');
        expect(ledger.waits('w1099', 'w1099')).toBe(true);
        expect(ledger.waits('somebody')).toBe(true);
    });

    it('a record that expired makes room: the changeset that comes then is tried', () => {
        const { w } = rounds(1100, 1);
        const g = w.H.roomOptions('doc').appendGuard;
        w.clock.t += 2 * M + 1;
        expect(g.verdict('w1099', 1, 'w1099')).not.toBe('wait');
    });
});

describe("R13P-B5 / 06 REQ-S155: what the transport's send and close return", () => {
    it('an async send that rejects: the operator is told, the connection dismissed once, and nothing is left unhandled', async () => {
        let closes = 0;
        const w = hubOver();
        const seen = await unhandled(async () => {
            await w.join('A', 'doc', {}, {
                send: async () => {
                    throw new Error('the socket is gone');
                },
                close: () => void closes++,
            });
        });
        expect(seen).toEqual([]);
        expect(w.reports.filter((m) => m.startsWith('the transport could not send'))).toEqual(['the transport could not send: the socket is gone']);
        expect(closes).toBe(1);
    });

    it('an async close that rejects: the operator is told, nothing is left unhandled', async () => {
        const w = hubOver();
        const seen = await unhandled(async () => {
            const c = await w.join('A', 'doc', { v: 99 }, {
                send: () => {},
                close: async () => {
                    throw new Error('already closed');
                },
            });
            await c.p.closed();
        });
        expect(seen).toEqual([]);
        expect(w.reports).toEqual(['the transport could not close: already closed']);
    });

    it('a send that returns a promise that fulfils is a send that worked', async () => {
        let frames = 0;
        const w = hubOver();
        await w.join('A', 'doc', {}, { send: async () => void frames++, close: () => {} });
        await later();
        expect([frames, w.reports]).toEqual([1, []]);
    });
});

describe('R13P-B3, the server side / 06 REQ-S74: a rejected promise in the identity authenticate gives', () => {
    for (const member of ['user', 'role'] as const) {
        it(`as its ${member}: refused as before, its rejection handled`, async () => {
            const e = new Error('the directory is down');
            const w = hubOver({ authenticate: () => ({ user: 'u', role: 'writer', [member]: Promise.reject(e) }) });
            let out: Frame[] = [];
            const seen = await unhandled(async () => {
                out = (await w.join('A')).out;
            });
            expect(seen).toEqual([]);
            expect(out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'authentication is unavailable', fatal: false }]);
            expect(w.reports).toEqual([`authentication returned an identity no session could read: ${member} is {}`]);
        });
    }
});
