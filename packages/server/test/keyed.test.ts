/**
 * Objects keyed by row or column index, end to end on a room with the default limits (02 REQ-M40, round 4 of the
 * OT review: R4T-A1, A2, A3). Built by assignment, an object whose only key is an index near 1 000 holds about
 * 12 KB in V8, where the same object read from JSON holds about 200 B. The transform, the JSON form of the state
 * and the diff built such objects one per row, or one per operation; these tests measure what the room holds and
 * spends for operations and documents of that shape, against the same characters elsewhere.
 * Operations come from JSON text, as from the network. Heap is measured after a full collection.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ClientMessage, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity } from '../src/index';
import { describe, expect, it } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const heap = (): number => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
};
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

interface Conn extends Connection {
    /** what the room sent, as it sent it (not copied: a copy through JSON would hide what the room built) */
    sent: ServerMessage[];
}
const WRITER: Identity = { user: 'u', role: 'writer' };

async function setup(initial: Book) {
    const room = await Room.create('doc', new MemoryStorage(), initial, { clientId: (key) => key });
    const join = async (client: string): Promise<Conn> => {
        const c: Conn = { sent: [], send: (m) => void c.sent.push(m), close: () => {} };
        const hello: Extract<ClientMessage, { type: 'hello' }> = { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: client };
        await room.join(c, hello, WRITER);
        return c;
    };
    return { room, join };
}
const answer = (c: Conn): ServerMessage | undefined => c.sent.filter((m) => m.type === 'ack' || m.type === 'reject').at(-1);
/** a submit frame read from its text */
const frame = (seq: number, base: number, ops: string[]): Extract<ClientMessage, { type: 'submit' }> =>
    JSON.parse(`{"type":"submit","seq":${seq},"base":${base},"ops":[${ops.join(',')}]}`) as Extract<ClientMessage, { type: 'submit' }>;
const range = (n: number, f: (i: number) => string): string[] => Array.from({ length: n }, (_, i) => f(i));

describe('the heap of a transformed entry (06 REQ-S43, R4T-A2)', () => {
    /**
     * The heap a room grows by for a submit read from its text, per JSON character of the entry it commits:
     * transformed by one concurrent structural operation, and with nothing concurrent (the control, which keeps the
     * operations it read). Both are applied to the state as well, which grows the same way in both.
     */
    async function perChar(initial: Book, concurrent: string, ops: (i: number) => string[], M = 3): Promise<{ transformed: number; control: number }> {
        const { room, join } = await setup(initial);
        const x = await join('x');
        const control: number[] = [];
        const transformed: number[] = [];
        for (let i = 0; i < M; i++) {
            const y = await join(`c${i}`);
            const ts = ops(2 * i);
            const h0 = heap();
            await room.receive(y, frame(1, room.head, ts));
            const h1 = heap();
            expect(answer(y)).toMatchObject({ type: 'ack' });
            control.push((h1 - h0) / JSON.stringify(room.entries().at(-1)).length);
        }
        for (let i = 0; i < M; i++) {
            await room.receive(x, frame(i + 1, room.head, [concurrent]));
            const y = await join(`t${i}`);
            const ts = ops(2 * i + 1);
            const h0 = heap();
            await room.receive(y, frame(1, room.head - 1, ts));
            const h1 = heap();
            expect(answer(y)).toMatchObject({ type: 'ack' });
            transformed.push((h1 - h0) / JSON.stringify(room.entries().at(-1)).length);
        }
        const mean = (a: number[]) => a.reduce((s, n) => s + n, 0) / a.length;
        return { transformed: mean(transformed), control: mean(control) };
    }
    const CELL = '{"c":{"v":1,"t":2}}';

    it('R4T-A2 / REQ-M40 / REQ-S43: a cells.set of 20 000 rows, one cell each at column 1 000, moved by a concurrent column insert, holds the heap of the same entry not moved, per character, within 3 times', async () => {
        const R = 20_000;
        const r = await perChar(book(1, R + 10, 1100), '{"t":"cols.insert","sheet":"s1","at":0,"n":1}', () => [`{"t":"cells.set","sheet":"s1","cells":{${range(R, (i) => `"${i}":{"1000":${CELL}}`).join(',')}}}`]);
        // before: 324 and 332 bytes a character against 18.4 and 11.7 (the reviewer's probe, 50 000 rows)
        expect(r.transformed, JSON.stringify(r)).toBeLessThan(3 * r.control + 8);
    }, 60_000);

    it('R4T-A2 / REQ-M40 / REQ-S43: 2 000 rows.set, each of one row between 600 and 1 023, moved by a concurrent row insert, hold the heap of the same entry not moved, per character, within 3 times', async () => {
        const r = await perChar(book(1, 1100, 4), '{"t":"rows.insert","sheet":"s1","at":0,"n":1}', (k) => range(2000, (i) => `{"t":"rows.set","sheet":"s1","rows":{"${600 + ((i * 7 + k) % 424)}":{"hd":${(i + k) % 2}}}}`));
        expect(r.transformed, JSON.stringify(r)).toBeLessThan(3 * r.control + 8);
    }, 60_000);

    it('R4T-A2 / REQ-M40 / REQ-S43: 2 000 cells.set, each of one cell in a row between 600 and 1 023, moved by a concurrent row insert, hold the heap of the same entry not moved, per character, within 3 times', async () => {
        const r = await perChar(book(1, 1100, 4), '{"t":"rows.insert","sheet":"s1","at":0,"n":1}', (k) => range(2000, (i) => `{"t":"cells.set","sheet":"s1","cells":{"${600 + ((i * 7 + k) % 424)}":{"1":{"c":{"v":${i},"t":2}}}}}`));
        expect(r.transformed, JSON.stringify(r)).toBeLessThan(3 * r.control + 8);
    }, 60_000);
});

describe('the welcome of a document of sparse rows (REQ-M40, R4T-A3)', () => {
    /** a room whose sheet has `N` rows of one cell each in column `col`, written in changesets of 40 000 rows; and what a welcome with the state holds */
    async function welcome(N: number, col: number): Promise<{ heapMB: number; cpuMs: number; chars: number }> {
        const { room, join } = await setup(book(1, N + 10, 1100));
        const x = await join('x');
        for (let r0 = 0, seq = 1; r0 < N; r0 += 40_000, seq++) {
            const rows = range(Math.min(40_000, N - r0), (i) => `"${r0 + i}":{"${col}":{"c":{"v":${r0 + i},"t":2}}}`);
            await room.receive(x, frame(seq, room.head, [`{"t":"cells.set","sheet":"s1","cells":{${rows.join(',')}}}`]));
            expect(answer(x)).toMatchObject({ type: 'ack', seq });
        }
        x.sent.length = 0;
        const h0 = heap();
        const t0 = cpuMs();
        // no `have`: the welcome carries the state
        const y = await join('y');
        const cpu = cpuMs() - t0;
        const heapMB = (heap() - h0) / 2 ** 20;
        const w = y.sent.find((m) => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }> | undefined;
        expect(w?.snapshot).toBeDefined();
        return { heapMB, cpuMs: cpu, chars: JSON.stringify(w!.snapshot).length };
    }

    it('R4T-A3 / REQ-M40: a join without `have` to a document of 100 000 rows, one cell each at column 1 000, holds and costs what the same document at column 1 does, within 3 times', async () => {
        const near = await welcome(100_000, 1);
        const far = await welcome(100_000, 1000);
        const what = JSON.stringify({ near, far });
        // before: 1 165 MB against 22 MB (the reviewer's probe); 400 000 rows ran the process out of memory
        expect(far.heapMB, what).toBeLessThan(3 * near.heapMB + 4);
        expect(far.cpuMs, what).toBeLessThan(3 * near.cpuMs + 50);
    }, 120_000);
});

describe('the meter, end to end (05 REQ-P25, R4T-A1)', () => {
    it('R4T-A1 / REQ-P25 / REQ-P34: the reviewer\'s submit of 36 863 characters, a cells.set of 1 000 rows one cell each at column 1 000, against 36 000 concurrent column inserts and removes, is refused by the meter within the bound (TOO_OLD); it was admitted at 3.96e7 units and took 181 s', async () => {
        const K = 36_000;
        const { room, join } = await setup(book(1, 1000, 1100));
        const x = await join('x');
        const columns = range(2000, (i) => `{"t":"cols.${i % 2 ? 'remove' : 'insert'}","sheet":"s1","at":0,"n":1}`);
        for (let i = 0; i < K / 2000; i++) await room.receive(x, frame(i + 1, room.head, columns));
        expect(room.head).toBe(K / 2000);
        const y = await join('y');
        const f = frame(1, 0, [`{"t":"cells.set","sheet":"s1","cells":{${range(1000, (r) => `"${r}":{"1000":{"c":{"v":${r},"t":2}}}`).join(',')}}}`]);
        expect(JSON.stringify(f).length).toBe(36_863);
        const t0 = cpuMs();
        await room.receive(y, f);
        const ms = cpuMs() - t0;
        expect(answer(y), `${Math.round(ms)} ms of CPU`).toEqual({ type: 'reject', seq: 1, code: 'TOO_OLD', msg: 'too much work to transform over what has changed since base' });
        // refused by the meter (there is no estimate before it, REQ-P35): every pair is charged 16 + 1 000 x (10 + 8)
        // units (a column insert or remove rebuilds every row with its cell, REQ-P34), so it stops after 2 220 of the
        // 36 000 pairs, at about 0.45 of the yardstick a unit (05 §14): well under a second where the bound is 3 s
        expect(K * (16 + 1000 * (10 + 8))).toBeGreaterThan(16 * LIMITS.MAX_TRANSFORM_WORK);
        console.log(`R4T-A1: refused after ${Math.round(ms)} ms of CPU`);
        expect(ms).toBeLessThan(4000);
        expect(room.head).toBe(K / 2000);
    }, 120_000);
});
