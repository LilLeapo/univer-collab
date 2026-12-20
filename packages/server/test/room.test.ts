/**
 * The room on its own (spec 06): the submit pipeline, joining and catching up, snapshots, and what happens
 * when the storage fails. Connections are plain objects that record what they were sent.
 */
import type { Book, Op, Rect } from '@univer-collab/ot';
import type { ClientMessage, Entry, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity, RoomEvent, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { applied, bookFromJson, CELL_WORK, createTransformSeq, dedupeName, digestBook, ENTRY_WORK, normalizeBook, OT_VERSION, PAIR_WORK, RECT_PAIR_WORK, RECT_WORK, SEQ_WORK, STYLE_WORK, transform, transformSeq } from '@univer-collab/ot';
import { chainHash, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

interface Conn extends Connection {
    sent: ServerMessage[];
    closed: boolean;
    last: <T extends ServerMessage['type']>(type: T) => Extract<ServerMessage, { type: T }> | undefined;
    all: <T extends ServerMessage['type']>(type: T) => Extract<ServerMessage, { type: T }>[];
}

function conn(): Conn {
    const c: Conn = {
        sent: [],
        closed: false,
        send: (m) => {
            if (!c.closed) c.sent.push(JSON.parse(JSON.stringify(m)) as ServerMessage);
        },
        close: () => {
            c.closed = true;
        },
        all: (type) => c.sent.filter((m) => m.type === type) as never,
        last: (type) => c.all(type).at(-1),
    };
    return c;
}

/** ids are the keys themselves in this file, so that tests can name clients; identity.test.ts covers the real derivation */
const ID: RoomOptions = { clientId: (key) => key };
const WRITER: Identity = { user: 'u', role: 'writer' };
const hello = (client: string, have?: { rev: number; h: string }, number?: number): Extract<ClientMessage, { type: 'hello' }> => ({
    type: 'hello',
    v: PROTOCOL_VERSION,
    ot: OT_VERSION,
    unit: 'doc',
    key: client,
    ...(number !== undefined ? { conn: number } : {}),
    ...(have ? { have } : {}),
});
const submit = (seq: number, base: number, ...ops: Op[]): Extract<ClientMessage, { type: 'submit' }> => ({ type: 'submit', seq, base, ops });
const insertRows = (at: number, n = 1): Op => ({ t: 'rows.insert', sheet: 's1', at, n });
const removeRows = (at: number, n = 1): Op => ({ t: 'rows.remove', sheet: 's1', at, n });
const insertCols = (at: number, n = 1): Op => ({ t: 'cols.insert', sheet: 's1', at, n });

async function setup(opts: RoomOptions = {}, initial: Book = book(1, 6, 4)) {
    const storage = new MemoryStorage();
    const events: RoomEvent[] = [];
    opts = { ...ID, ...opts };
    const room = await Room.create('doc', storage, initial, { ...opts, onEvent: (e) => events.push(e) });
    // every join is a newer connection than the ones before it (REQ-P24)
    let number = 0;
    const join = async (client: string, identity: Identity = WRITER, have?: { rev: number; h: string }) => {
        const c = conn();
        await room.join(c, hello(client, have, ++number), identity);
        return c;
    };
    return { storage, room, events, join, initial };
}

const cellValue = (b: Book, r: number, c: number): unknown => b.sheets.get('s1')?.cells.get(r)?.get(c)?.c?.v;

/**
 * CPU time this thread used, in ms. Unlike the wall clock it does not grow because the machine is busy with
 * something else, and unlike the CPU time of the process it does not count the collector's helper threads.
 */
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

describe('submit pipeline (REQ-S6, REQ-P16)', () => {
    it('REQ-P1: commits, acks the author, tells the others, and chains the history hash', async () => {
        const { room, join, storage } = await setup();
        const a = await join('a');
        const b = await join('b');
        const h0 = room.hash;
        await room.receive(a, submit(1, 0, setCell(0, 0, { c: v(1) })));
        expect(room.head).toBe(1);
        const ack = a.last('ack')!;
        expect(ack).toEqual({ type: 'ack', seq: 1, rev: 1, h: room.hash });
        const op = b.last('op')!;
        expect(op.rev).toBe(1);
        expect(op.client).toBe('a');
        expect(op.h).toBe(chainHash(h0, 'a', 1, op.ops));
        expect(a.all('op')).toHaveLength(0);
        expect(b.all('ack')).toHaveLength(0);
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
    });

    it('REQ-P4: the same seq again gets the same ack and is not committed twice; an older seq is dropped', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        await room.receive(a, submit(1, 0, insertRows(0)));
        await room.receive(a, submit(2, 1, insertRows(0)));
        const rows = room.state().sheets.get('s1')!.rowCount;
        await room.receive(a, submit(2, 1, insertRows(0)));
        expect(room.head).toBe(2);
        expect(room.state().sheets.get('s1')!.rowCount).toBe(rows);
        expect(a.all('ack').map((m) => [m.seq, m.rev])).toEqual([[1, 1], [2, 2], [2, 2]]);
        const before = a.sent.length;
        await room.receive(a, submit(1, 0, insertRows(0)));
        expect(a.sent.length).toBe(before);
        expect(room.head).toBe(2);
    });

    it('REQ-S1: a changeset is transformed against everything after its base, the author\'s own entries included', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        await room.receive(a, submit(1, 0, insertRows(0)));
        // seq 2 was made on revision 0 as well: its cell must follow the row its author inserted
        await room.receive(a, submit(2, 0, setCell(0, 0, { c: v('x') })));
        expect(room.head).toBe(2);
        expect(cellValue(room.state(), 1, 0)).toBe('x');
        expect(cellValue(room.state(), 0, 0)).toBeUndefined();
    });

    it('transforms against concurrent changesets of others and stores the transformed operations', async () => {
        const { room, join, storage } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, insertRows(0, 2)));
        await room.receive(b, submit(1, 0, setCell(3, 1, { c: v(7) })));
        expect(cellValue(room.state(), 5, 1)).toBe(7);
        const stored = (await storage.load('doc'))!.entries[1]!;
        expect(stored.ops).toEqual([setCell(5, 1, { c: v(7) })]);
        expect(a.last('op')!.ops).toEqual(stored.ops);
    });

    it('REQ-S7: a changeset that transforms to nothing is still committed, so that revisions stay dense', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, removeRows(2)));
        await room.receive(b, submit(1, 0, setCell(2, 0, { c: v(1) })));
        expect(room.head).toBe(2);
        expect(b.last('ack')).toMatchObject({ seq: 1, rev: 2 });
        expect(a.last('op')!.ops).toEqual([]);
    });

    it('LIM-2: rejects with CONFLICT when there is no rule, and commits nothing', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 3 }));
        await room.receive(b, submit(1, 0, insertRows(1)));
        expect(b.last('reject')).toMatchObject({ seq: 1, code: 'CONFLICT' });
        expect(room.head).toBe(1);
        expect(a.all('op')).toHaveLength(0);
    });

    it('rejects a reader with FORBIDDEN', async () => {
        const { room, join } = await setup();
        const r = await join('r', { user: 'r', role: 'reader' });
        await room.receive(r, submit(1, 0, insertRows(0)));
        expect(r.last('reject')).toMatchObject({ code: 'FORBIDDEN' });
        expect(room.head).toBe(0);
    });

    it('rejects malformed operations with INVALID', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        await room.receive(a, submit(1, 0, { t: 'rows.insert', sheet: 's1', at: -1, n: 1 } as Op));
        expect(a.last('reject')).toMatchObject({ seq: 1, code: 'INVALID' });
        await room.receive(a, submit(2, 0, { t: 'nope' } as never));
        expect(a.last('reject')).toMatchObject({ seq: 2, code: 'INVALID' });
        await room.receive(a, submit(3, 0, setCell(0, 0, { c: { v: 1 } })));
        expect(a.last('reject'), 'content that is not in normal form').toMatchObject({ seq: 3, code: 'INVALID' });
        expect(room.head).toBe(0);
    });

    it('rejects a base ahead of the server with INVALID', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        await room.receive(a, submit(1, 5, insertRows(0)));
        expect(a.last('reject')).toMatchObject({ code: 'INVALID' });
    });

    it('rejects too many operations and too many cells with TOO_LARGE', async () => {
        const { room, join } = await setup({ limits: { MAX_OPS_PER_CHANGESET: 2, MAX_CELLS_PER_CHANGESET: 3 } });
        const a = await join('a');
        await room.receive(a, submit(1, 0, insertRows(0), insertRows(0), insertRows(0)));
        expect(a.last('reject')).toMatchObject({ seq: 1, code: 'TOO_LARGE' });
        const cells: Op = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: v(1) }, 1: { c: v(1) } }, 1: { 0: { c: v(1) }, 1: { c: v(1) } } } };
        await room.receive(a, submit(2, 0, cells));
        expect(a.last('reject')).toMatchObject({ seq: 2, code: 'TOO_LARGE' });
        expect(room.head).toBe(0);
    });

    it('LIM-6 / LIM-9: rejects uninterpreted operations with UNSUPPORTED unless the room allows them', async () => {
        const exclusive: Op = { t: 'exclusive', sheet: 's1', muts: [{ id: 'x.mutation', params: {} }] };
        const strict = await setup();
        const a = await strict.join('a');
        await strict.room.receive(a, submit(1, 0, exclusive));
        expect(a.last('reject')).toMatchObject({ code: 'UNSUPPORTED' });
        const open = await setup({ allowExclusive: true });
        const b = await open.join('b');
        await open.room.receive(b, submit(1, 0, exclusive));
        expect(b.last('ack')).toMatchObject({ seq: 1, rev: 1 });
    });

    it('LIM-9: rejects an operation of a family the room does not replicate with UNSUPPORTED', async () => {
        const { room, join } = await setup({ families: ['notes'] });
        const c = conn();
        await room.join(c, { ...hello('a'), families: ['notes'] }, WRITER);
        await room.receive(c, submit(1, 0, { t: 'opaque', family: 'other', sheet: 's1', muts: [{ id: 'm', params: {} }] }));
        expect(c.last('reject')).toMatchObject({ code: 'UNSUPPORTED' });
        await room.receive(c, submit(2, 0, { t: 'opaque', family: 'notes', sheet: 's1', muts: [{ id: 'm', params: {} }] }));
        expect(c.last('ack')).toMatchObject({ seq: 2, rev: 1 });
        void join;
    });

    it('APPLY_FAILED: an operation that is not valid on the current state changes nothing', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const before = room.digest();
        await room.receive(a, submit(1, 0, setCell(0, 0, { c: v(1) }), { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] }));
        expect(a.last('reject')).toMatchObject({ seq: 1, code: 'APPLY_FAILED' });
        expect(room.head).toBe(0);
        expect(room.digest(), 'the first operation of the changeset must not stay applied').toBe(before);
    });

    it('LIM-13: APPLY_FAILED when concurrent removals would leave a sheet without rows', async () => {
        const { room, join } = await setup({}, book(1, 4, 2));
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, removeRows(0, 2)));
        await room.receive(b, submit(1, 0, removeRows(2, 2)));
        expect(b.last('reject')).toMatchObject({ code: 'APPLY_FAILED' });
        expect(b.last('reject')!.msg).toMatch(/at least one row/);
        expect(room.state().sheets.get('s1')!.rowCount).toBe(2);
    });

    it('TOO_OLD: a base the room no longer holds, or too much work to transform', async () => {
        const far = await setup({ limits: { MAX_BEHIND: 2, SNAPSHOT_EVERY: 2 } });
        const a = await far.join('a');
        const b = await far.join('b');
        for (let i = 1; i <= 6; i++) await far.room.receive(a, submit(i, i - 1, setCell(0, 0, { c: v(i) })));
        await far.room.receive(b, submit(1, 0, setCell(1, 1, { c: v(1) })));
        expect(b.last('reject')).toMatchObject({ code: 'TOO_OLD' });
        const busy = await setup({ limits: { MAX_TRANSFORM_WORK: 5 } });
        const c = await busy.join('c');
        const d = await busy.join('d');
        await busy.room.receive(c, submit(1, 0, insertRows(0), insertRows(0), insertRows(0)));
        await busy.room.receive(d, submit(1, 0, setCell(0, 0, { c: v(1) }), setCell(0, 1, { c: v(1) })));
        expect(d.last('reject')).toMatchObject({ code: 'TOO_OLD' });
        expect(busy.room.head).toBe(1);
    });

    it('R2P-5 / REQ-P34: the work bound counts the cells an operation touches, not only the operations', async () => {
        const block = (rows: number, cols: number, text: string): Op => {
            const cells: Record<number, Record<number, { c: ReturnType<typeof v> }>> = {};
            for (let r = 0; r < rows; r++) {
                cells[r] = {};
                for (let c = 0; c < cols; c++) cells[r]![c] = { c: v(text) };
            }
            return { t: 'cells.set', sheet: 's1', cells };
        };
        const TOO_MUCH = 'too much work to transform over what has changed since base';
        // many small concurrent operations against one large submitted operation. Units (05 §14, REQ-P34): 500 a
        // transform, 16 a pair, and what the pair's rule walks: a column insert rebuilds every row of a cells.set
        // with every cell in it, 10 a row and 8 a cell
        const s = await setup({ limits: { MAX_TRANSFORM_WORK: 2000 } }, book(1, 60, 30));
        const a = await s.join('a');
        const b = await s.join('b');
        for (let i = 1; i <= 10; i++) await s.room.receive(a, submit(i, i - 1, insertCols(25)));
        await s.room.receive(b, submit(1, 0, block(1, 10, 'small'))); // 500 + 10 x (16 + 10 + 10 x 8) = 1 560
        expect(b.last('ack')).toMatchObject({ seq: 1, rev: 11 });
        // 500 + 10 x (16 + 2 x (10 + 10 x 8)) + the committed row against it (T-C1: 16 + 10 + 10 x 8) = 2 566
        await s.room.receive(b, submit(2, 0, block(2, 10, 'large')));
        expect(b.last('reject')).toMatchObject({ seq: 2, code: 'TOO_OLD', msg: TOO_MUCH });
        expect(s.room.head).toBe(11);
        // one large concurrent operation against one small submitted operation: T-C1 walks every row of the large one
        // (the first side) and the cells of those rows the small one writes too: 500 + 16 + 10 x 10 + 20 x 8 = 776
        for (const limit of [775, 776]) {
            const t = await setup({ limits: { MAX_TRANSFORM_WORK: limit } }, book(1, 60, 30));
            const c = await t.join('c');
            const d = await t.join('d');
            await t.room.receive(c, submit(1, 0, block(10, 20, 'large')));
            await t.room.receive(d, submit(1, 0, setCell(5, 25, { c: v(1) })));
            if (limit === 776) {
                expect(d.last('ack')).toMatchObject({ seq: 1, rev: 2 });
                continue;
            }
            expect(d.last('reject')).toMatchObject({ code: 'TOO_OLD', msg: TOO_MUCH });
            await t.room.receive(d, submit(2, 1, setCell(5, 25, { c: v(1) }))); // nothing concurrent: no work at all
            expect(d.last('ack')).toMatchObject({ seq: 2, rev: 2 });
        }
    });

    it('R2P-5 / REQ-P34: the work bound counts whatever makes an operation large: merged ranges, and rows or columns with properties', async () => {
        const merges = (n: number): Op => ({
            t: 'merges.add',
            sheet: 's1',
            rects: Array.from({ length: n }, (_, i) => ({ r0: Math.floor(i / 100), r1: Math.floor(i / 100), c0: (i % 100) * 2, c1: (i % 100) * 2 + 1 })),
        });
        const heights = (n: number): Op => ({ t: 'rows.set', sheet: 's1', rows: Object.fromEntries(Array.from({ length: n }, (_, i) => [i, { h: 30 }])) });
        const widths = (n: number): Op => ({ t: 'cols.set', sheet: 's1', cols: Object.fromEntries(Array.from({ length: n }, (_, i) => [i, { w: 90 }])) });
        const TOO_MUCH = 'too much work to transform over what has changed since base';
        // a structure operation walks the rectangles of a merges.* (3 units each) and the keys of a rows.set or
        // cols.set on its own axis (10 each); the other axis passes them through as they are
        const cases = [
            ['merges', merges, insertRows(290), { t: 'merges.add', sheet: 's1', rects: [{ r0: 299, r1: 299, c0: 0, c1: 1 }] }],
            ['rows', heights, insertRows(290), { t: 'rows.set', sheet: 's1', rows: { 299: { h: 30 } } }],
            ['cols', widths, insertCols(240), { t: 'cols.set', sheet: 's1', cols: { 249: { w: 90 } } }],
        ] as const;
        for (const [kind, big, across, small] of cases) {
            // many small concurrent operations against one large submitted operation
            const s = await setup({ limits: { MAX_TRANSFORM_WORK: 2000 } }, book(1, 300, 250));
            const a = await s.join('a');
            const b = await s.join('b');
            for (let i = 1; i <= 10; i++) await s.room.receive(a, submit(i, i - 1, across));
            await s.room.receive(b, submit(1, 0, big(2))); // 500 + 10 x (16 + 3 x 2) = 720 (rows, cols: 10 a key, 860)
            expect(b.last('ack'), kind).toMatchObject({ seq: 1, rev: 11 });
            // 500 + 10 x (16 + 3 x 200) = 6 660 before the last pair (rows, cols: 500 + 10 x (16 + 10 x 200) = 20 660)
            await s.room.receive(b, submit(2, 0, big(200)));
            expect(b.last('reject'), kind).toMatchObject({ seq: 2, code: 'TOO_OLD', msg: TOO_MUCH });
            expect(s.room.head, kind).toBe(11);
            // one large concurrent operation against one small submitted operation of its kind: the pair's rule walks
            // both sides' rectangles, 10 units each, 500 + 16 + 10 x 201 = 2 526; or every key of the first side,
            // 500 + 16 + 10 x 200 = 2 516
            const t = await setup({ limits: { MAX_TRANSFORM_WORK: 2500 } }, book(1, 300, 250));
            const c = await t.join('c');
            const d = await t.join('d');
            await t.room.receive(c, submit(1, 0, big(200)));
            expect(c.last('ack'), kind).toMatchObject({ seq: 1, rev: 1 });
            await t.room.receive(d, submit(1, 0, small as Op));
            expect(d.last('reject'), kind).toMatchObject({ code: 'TOO_OLD', msg: TOO_MUCH });
            await t.room.receive(d, submit(2, 1, small as Op));
            expect(d.last('ack'), kind).toMatchObject({ seq: 2, rev: 2 });
        }
    });

    it('R2P-5: with the default limits, one huge cell write against thousands of concurrent inserts is refused at once', async () => {
        const s = await setup({}, book(1, 1500, 100));
        const a = await s.join('a');
        const b = await s.join('b');
        for (let i = 1; i <= 10; i++) await s.room.receive(a, submit(i, i - 1, ...Array.from({ length: 2000 }, () => insertRows(0))));
        expect(s.room.head).toBe(10);
        const cells: Record<number, Record<number, { c: ReturnType<typeof v> }>> = {};
        for (let r = 0; r < 1500; r++) {
            cells[r] = {};
            for (let c = 0; c < 100; c++) cells[r]![c] = { c: v(1) };
        }
        const t0 = cpuMs();
        await s.room.receive(b, submit(1, 0, { t: 'cells.set', sheet: 's1', cells }));
        const took = cpuMs() - t0;
        expect(b.last('reject')).toMatchObject({ code: 'TOO_OLD' });
        // the transform itself took 11-19 s when the bound counted 20 000 x 1 (review r2-protocol)
        expect(took).toBeLessThan(5000);
    }, 60_000);

    it('REQ-P2 [R1P-5]: a connection that was replaced has no say any more', async () => {
        const { room, join } = await setup();
        const old = await join('a');
        const fresh = await join('a');
        expect(old.closed, 'one live connection per client id').toBe(true);
        await room.receive(old, submit(1, 0, insertRows(0)));
        expect(room.head).toBe(0);
        await room.receive(fresh, submit(1, 0, insertRows(0)));
        expect(room.head).toBe(1);
        expect(fresh.last('ack')).toMatchObject({ seq: 1, rev: 1 });
    });
});

describe('the transform budget, metered (REQ-P25, R3P-1, R3P-2)', () => {
    const setCellAt = (r: number, c: number, x: number): Op => setCell(r, c, { c: v(x) });

    it('REQ-P25 / REQ-P34: the meter charges SEQ_WORK a transform, PAIR_WORK plus what its rule walks for every pair (the table of 05 §14, kind by kind), and one unit for every operation passed through; it stops when the work goes over the budget', () => {
        const work = (A: Op[], B: Op[]) => {
            const r = transformSeq(A, B, 1e9);
            expect(r.exceeded, JSON.stringify([A, B])).toBeUndefined();
            expect(r.conflict).toBeUndefined();
            expect([r.A1, r.B1]).toEqual((() => {
                const plain = transformSeq(A, B);
                return [plain.A1, plain.B1];
            })());
            // and exactly that much is enough: one unit less stops it
            expect(transformSeq(A, B, r.work)).toMatchObject({ work: r.work, B1: r.B1 });
            expect(transformSeq(A, B, r.work - 1)).toMatchObject({ exceeded: true });
            return r.work;
        };
        // the weights of 05 §14, numbers both ends must keep (REQ-P25 point 5)
        expect({ SEQ_WORK, PAIR_WORK, ENTRY_WORK, CELL_WORK, STYLE_WORK, RECT_WORK, RECT_PAIR_WORK }).toEqual({ SEQ_WORK: 500, PAIR_WORK: 16, ENTRY_WORK: 10, CELL_WORK: 8, STYLE_WORK: 2, RECT_WORK: 3, RECT_PAIR_WORK: 10 });
        const cell = { c: v(1) };
        const styled = { c: v(1), s: { bl: 1, it: 1, fs: 12 } };
        const cellsOf = (cells: Record<number, Record<number, object>>, sheet = 's1'): Op => ({ t: 'cells.set', sheet, cells } as Op);
        const keys = (axis: 'rows' | 'cols', ks: number[]): Op => ({ t: `${axis}.set`, sheet: 's1', [axis]: Object.fromEntries(ks.map((k) => [k, { hd: 1 }])) } as unknown as Op);
        const rects = (t: 'merges.add' | 'merges.remove', r0: number, k: number): Op => ({ t, sheet: 's1', rects: Array.from({ length: k }, (_, i) => ({ r0: r0 + i, r1: r0 + i, c0: 0, c1: 1 })) });
        const struct = (t: string, x: object = { at: 0, n: 1 }): Op => ({ t, sheet: 's1', ...x } as Op);
        // three rows of two cells, and two rows of three and of one
        const rows3 = cellsOf({ 20: { 0: cell, 1: cell }, 21: { 0: cell, 1: cell }, 22: { 0: cell, 1: cell } });
        const rows2 = cellsOf({ 20: { 0: cell, 3: cell, 7: cell }, 30: { 0: cell } });
        // structure against content (T-S1, remapContent): on the row axis the rows of a cells.set, 10 each; on the
        // column axis every row is built anew, 10 a row and 8 a cell; either order
        expect(work([insertRows(0)], [rows3])).toBe(500 + 16 + 3 * 10);
        expect(work([rows3], [insertRows(0)])).toBe(500 + 16 + 3 * 10);
        expect(work([removeRows(50, 2)], [rows3])).toBe(500 + 16 + 3 * 10);
        expect(work([struct('rows.move', { from: 40, n: 2, to: 0 })], [rows3])).toBe(500 + 16 + 3 * 10);
        expect(work([insertCols(0)], [rows2])).toBe(500 + 16 + 2 * 10 + 4 * 8);
        expect(work([rows2], [insertCols(0)])).toBe(500 + 16 + 2 * 10 + 4 * 8);
        expect(work([struct('cols.remove', { at: 10, n: 2 })], [rows2])).toBe(500 + 16 + 2 * 10 + 4 * 8);
        expect(work([struct('cols.move', { from: 10, n: 2, to: 0 })], [rows2])).toBe(500 + 16 + 2 * 10 + 4 * 8);
        // the keys of a rows.set / cols.set on the structure's axis, 10 each; on the other axis nothing
        expect(work([insertRows(0)], [keys('rows', [1, 2, 3, 64])])).toBe(500 + 16 + 4 * 10);
        expect(work([keys('rows', [1, 2, 3, 64])], [insertCols(0)])).toBe(500 + 16);
        expect(work([keys('cols', [1, 2, 3, 64])], [insertCols(0)])).toBe(500 + 16 + 4 * 10);
        expect(work([insertRows(0)], [keys('cols', [1, 2, 3, 64])])).toBe(500 + 16);
        // the rectangles of a merges.*, 3 each, on either axis
        expect(work([rects('merges.add', 10, 3)], [insertRows(0)])).toBe(500 + 16 + 3 * 3);
        expect(work([insertCols(0)], [rects('merges.remove', 10, 2)])).toBe(500 + 16 + 2 * 3);
        // T-C1, two cells.set: every row of the first side (10), the cells of the rows the second writes too (8),
        // the style entries of the cells it writes too (2 each). The second side is only looked up
        const first = cellsOf({ 0: { 0: styled, 1: styled, 2: styled }, 1: { 0: styled } });
        const second = cellsOf({ 0: { 0: cell, 1: { s: { bl: 0 } } }, 5: { 0: cell } });
        expect(work([first], [second])).toBe(500 + 16 + 2 * 10 + 3 * 8 + 2 * 3 * 2);
        expect(work([second], [first])).toBe(500 + 16 + 2 * 10 + 2 * 8 + 1 * 2);
        // T-C2, two rows.set or two cols.set: every key of the first side (10), once more for a key both set
        expect(work([keys('rows', [1, 2, 3])], [keys('rows', [2, 9])])).toBe(500 + 16 + 3 * 10 + 10);
        expect(work([keys('cols', [2, 9])], [keys('cols', [1, 2, 3])])).toBe(500 + 16 + 2 * 10 + 10);
        // two merges.add or two merges.remove compare every rectangle of one side with the other's: 10 each
        expect(work([rects('merges.add', 0, 3)], [rects('merges.add', 10, 2)])).toBe(500 + 16 + 10 * (3 + 2));
        expect(work([rects('merges.remove', 0, 3)], [rects('merges.remove', 10, 2)])).toBe(500 + 16 + 10 * (3 + 2));
        // every other pair walks nothing of what its operations carry: PAIR_WORK alone
        expect(work([rects('merges.add', 0, 3)], [rects('merges.remove', 10, 2)])).toBe(500 + 16);
        expect(work([keys('rows', [0, 1, 2])], [rows3])).toBe(500 + 16);
        expect(work([rows3], [rects('merges.add', 0, 3)])).toBe(500 + 16);
        expect(work([insertRows(0)], [insertCols(0)])).toBe(500 + 16);
        expect(work([insertCols(0)], [cellsOf({ 0: { 0: cell } }, 's2')])).toBe(500 + 16);
        expect(work([{ t: 'opaque', family: 'cf', sheet: 's1', muts: [] }], [rows3])).toBe(500 + 16);
        // the cell is removed with its row (16 + 10); the insert after it passes the empty side through: 1 unit
        expect(work([setCellAt(2, 0, 1)], [removeRows(0, 5), insertRows(0)])).toBe(500 + 26 + 1);
        expect(work([removeRows(0, 5), insertRows(0)], [setCellAt(2, 0, 1)])).toBe(500 + 26 + 1);
        // the removal is split by the insert (16) into rows 6-10, then 0-4; the first piece removes the cell (26),
        // the second passes (1)
        expect(work([removeRows(0, 10)], [insertRows(5), setCellAt(8, 0, 1)])).toBe(500 + 16 + 26 + 1);
        // a cell in the second piece meets both: 16 + 26 + 26
        expect(work([removeRows(0, 10)], [insertRows(5), setCellAt(2, 0, 1)])).toBe(500 + 16 + 26 + 26);
        expect(transformSeq([insertRows(0)], [setCellAt(5, 0, 1)], 526).exceeded).toBeUndefined();
        expect(transformSeq([insertRows(0)], [setCellAt(5, 0, 1)], 525)).toMatchObject({ exceeded: true });
        // a transform with nothing on one side is charged SEQ_WORK and one unit for every operation of the other
        expect(transformSeq([], [insertRows(0), insertRows(1)], 1e9).work).toBe(500);
        expect(transformSeq([insertRows(0), insertRows(1)], [], 1e9).work).toBe(500 + 2);
        // a conflict ends the transform after its pair was charged
        expect(transformSeq([{ t: 'exclusive', sheet: 's1', muts: [] }, insertRows(0)], [rows3], 1e9)).toMatchObject({ conflict: { rule: expect.any(String) }, work: 500 + 16 });
        // what a pair is charged is known before its rule runs: one unit short, the rule is never called
        let calls = 0;
        const counted = createTransformSeq((a, b) => {
            calls++;
            return transform(a, b);
        });
        expect(counted([insertRows(0)], [setCellAt(5, 0, 1)], 525)).toMatchObject({ exceeded: true });
        expect(calls).toBe(0);
        expect(counted([insertRows(0)], [setCellAt(5, 0, 1)], 526)).toMatchObject({ work: 526 });
        expect(calls).toBe(1);
    });

    /** 10 000 merges of one row each, and one merge over all of them */
    const rowMerges = (n: number): Rect[] => Array.from({ length: n }, (_, i) => ({ r0: i, r1: i, c0: 0, c1: 1 }));
    const overAll = (n: number): Op => ({ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: n - 1, c0: 0, c1: 2 }] });

    it('R4P-A1 / REQ-P25: an operation a pair produces is charged from then on at its own size: the merges.remove that T-M2 fills with the displaced rectangles of the other side costs every later pair all of them', () => {
        const n = 10_000;
        const K = 20;
        const concurrent: Op[] = [{ t: 'merges.add', sheet: 's1', rects: rowMerges(n) }, ...Array.from({ length: K }, () => insertRows(0))];
        const ops: Op[] = [overAll(n)];
        const r = transformSeq(concurrent, ops, 1e12);
        const plain = transformSeq(concurrent, ops);
        expect([r.A1, r.B1]).toEqual([plain.A1, plain.B1]);
        expect(r.B1!.map((o) => [o.t, (o as { rects: Rect[] }).rects.length])).toEqual([['merges.remove', n], ['merges.add', 1]]);
        // the first pair, two merges.add: 16 + 10 x (10 000 + 1). Then every insert meets the merges.remove
        // (16 + 3 x 10 000) and the merges.add (16 + 3 x 1): a pair is charged for its operations as they are, not
        // as they were where they came from (R4P-A1, REQ-P34)
        expect(r.work).toBe(500 + 16 + 10 * (n + 1) + K * (16 + 3 * n + 16 + 3));
        expect(r.work).toBeGreaterThanOrEqual(K * n);
        // and an operation a pair made smaller is charged for what is left: of 4 rows of 5 cells the second side
        // writes 3 (T-C1 walks the 4 rows and the 15 cells of the 3: 16 + 4 x 10 + 15 x 8), the row of 5 cells left
        // meets the insert at 16 + 1 x 10 (not 16 + 4 x 10)
        const cells = (rows: number): Op => ({ t: 'cells.set', sheet: 's1', cells: Object.fromEntries(Array.from({ length: rows }, (_, i) => [10 + i, Object.fromEntries(Array.from({ length: 5 }, (_, c) => [c, { c: v(1) }]))])) });
        expect(transformSeq([cells(4)], [cells(3), insertRows(0)], 1e9).work).toBe(500 + (16 + 4 * 10 + 15 * 8) + (16 + 1 * 10));
    });

    it('R4P-A1 / REQ-P25: the submit of 117 characters whose transform moves 10 000 displaced merges with every concurrent insert is refused by the meter (TOO_OLD), not run at 101 units a pair; nothing is committed', async () => {
        const n = 10_000;
        const K = 40;
        const s = await setup({ limits: { MAX_TRANSFORM_WORK: 200_000 } }, book(1, n + 1, 4));
        const x = await s.join('x');
        const y = await s.join('y');
        await s.room.receive(x, submit(1, 0, { t: 'merges.add', sheet: 's1', rects: rowMerges(n) }));
        await s.room.receive(x, submit(2, 1, ...Array.from({ length: K }, () => insertRows(0))));
        expect(s.room.head).toBe(2);
        const frame = submit(1, 0, overAll(n));
        expect(JSON.stringify(frame).length).toBe(117);
        await s.room.receive(y, frame);
        expect(y.sent.at(-1)).toEqual({ type: 'reject', seq: 1, code: 'TOO_OLD', msg: 'too much work to transform over what has changed since base' });
        expect(s.room.head).toBe(2);
        expect(x.all('op')).toEqual([]);
        // metered 500 + 16 + 10 x 10 001 + 40 x (16 + 3 x 10 000 + 16 + 3) = 1 301 926 (charged at the input sizes, and
        // 1 a rectangle, it was 10 101 + 40 x 202 = 18 181)
        expect(transformSeq(s.room.entries().flatMap((e) => e.ops), frame.ops, 1e12).work).toBe(1_301_926);
    });

    it('R3P-1 / REQ-P25: a removal split by every concurrent insert inside it is stopped at the budget (TOO_OLD); nothing is committed', async () => {
        for (const [k, code] of [[20, 'ack'], [200, 'TOO_OLD']] as const) {
            const s = await setup({ limits: { MAX_TRANSFORM_WORK: 60_000 } }, book(1, 10, 4));
            const a = await s.join('a');
            const b = await s.join('b');
            await s.room.receive(a, submit(1, 0, insertRows(0, 2 * k + 10)));
            const base = s.room.head;
            await s.room.receive(a, submit(2, base, ...Array.from({ length: k }, (_, m) => insertRows(2 * m + 2))));
            // the split makes about k^2 / 2 pairs of 16 units (k = 20: about 3 900 with the 500 of the transform; k = 200: about 320 000 > 60 000)
            await s.room.receive(b, submit(1, base, removeRows(0, 2 * k + 15)));
            if (code === 'ack') {
                expect(b.last('ack'), `k = ${k}`).toMatchObject({ seq: 1, rev: 3 });
                expect(s.room.entries().at(-1)!.ops).toHaveLength(k + 1);
            } else {
                expect(b.last('reject'), `k = ${k}`).toMatchObject({ seq: 1, code: 'TOO_OLD' });
                expect(s.room.head).toBe(2);
            }
        }
    });

    it('R3P-1 / REQ-P25: with the default limits the split of a removal by 4 000 inserts is stopped within a fraction of a second, not after O(k^2) work', async () => {
        const s = await setup({}, book(1, 10, 4));
        const a = await s.join('a');
        const b = await s.join('b');
        const k = 4000;
        await s.room.receive(a, submit(1, 0, insertRows(0, 2 * k + 10)));
        const base = s.room.head;
        for (let m = 0, seq = 2; m < k; seq++) {
            const ops: Op[] = [];
            for (let i = 0; i < 2000 && m < k; i++, m++) ops.push(insertRows(2 * m + 2));
            await s.room.receive(a, submit(seq, s.room.head, ...ops));
        }
        const head = s.room.head;
        const t0 = cpuMs();
        await s.room.receive(b, submit(1, base, removeRows(0, 2 * k + 15)));
        const ms = cpuMs() - t0;
        expect(b.last('reject')).toMatchObject({ code: 'TOO_OLD' });
        expect(s.room.head).toBe(head);
        expect(ms).toBeLessThan(1500);
    }, 60_000);

    it('R3T-1 / REQ-P25: merges.add on both sides, where every displaced merge puts a merges.remove in front, is stopped at the budget too', async () => {
        const nA = 20;
        const nB = 5;
        const A: Op[] = Array.from({ length: nA }, (_, i) => ({ t: 'merges.add', sheet: 's1', rects: Array.from({ length: nB }, (_, j) => ({ r0: j, r1: j, c0: 2 * i, c1: 2 * i + 1 })) }));
        const B: Op[] = Array.from({ length: nB }, (_, j) => ({ t: 'merges.add', sheet: 's1', rects: [{ r0: j, r1: j, c0: 0, c1: 2 * nA - 1 }] }));
        // the sequence grows to nB x (nA + 1) operations, every one of them met by the next: metered 21 300 units
        const metered = transformSeq(A, B, 1_000_000);
        expect(metered.work).toBe(21_300);
        const s = await setup({ limits: { MAX_TRANSFORM_WORK: 20_000 } }, book(1, nB, 2 * nA));
        const a = await s.join('a');
        const b = await s.join('b');
        await s.room.receive(a, submit(1, 0, ...A));
        expect(a.last('ack')).toMatchObject({ rev: 1 });
        await s.room.receive(b, submit(1, 0, ...B));
        expect(b.last('reject')).toMatchObject({ code: 'TOO_OLD' });
        expect(s.room.head).toBe(1);
    });

    it('R3P-1 / REQ-P26: a changeset that transforms into an entry with more than MAX_OPS_PER_ENTRY operations is refused (TOO_LARGE)', async () => {
        const s = await setup({ limits: { MAX_OPS_PER_ENTRY: 6 } }, book(1, 10, 4));
        const a = await s.join('a');
        const b = await s.join('b');
        await s.room.receive(a, submit(1, 0, insertRows(0, 30)));
        await s.room.receive(a, submit(2, 1, ...Array.from({ length: 6 }, (_, m) => insertRows(2 * m + 2))));
        expect(a.last('ack')).toMatchObject({ seq: 2, rev: 2 });
        await s.room.receive(b, submit(1, 1, removeRows(0, 25))); // split into 7 pieces
        expect(b.last('reject')).toMatchObject({ seq: 1, code: 'TOO_LARGE' });
        expect(s.room.head).toBe(2);
        await s.room.receive(b, submit(2, 2, removeRows(0, 25))); // nothing concurrent: one operation
        expect(b.last('ack')).toMatchObject({ seq: 2, rev: 3 });
    });

    it('R4P-A5 / REQ-P27: an entry that the transform made larger than MAX_FRAME_CHARS is refused (TOO_LARGE); nothing is stored or sent', async () => {
        // T-M2: one merge over the 50 one-row merges of each of three earlier changesets displaces them all, so
        // the transformed submit removes them in three merges.remove of 50 rectangles each, then adds itself
        const per = 50;
        const M = 3;
        const run = async (maxFrame: number) => {
            const s = await setup({ limits: { MAX_FRAME_CHARS: maxFrame } }, book(1, per * M + 1, 4));
            const x = await s.join('x');
            const y = await s.join('y');
            const o = await s.join('o');
            for (let k = 0; k < M; k++) {
                const slab = submit(k + 1, k, { t: 'merges.add', sheet: 's1', rects: Array.from({ length: per }, (_, i) => ({ r0: k * per + i, r1: k * per + i, c0: 0, c1: 1 })) });
                expect(JSON.stringify(slab).length).toBeLessThan(2000);
                await s.room.receive(x, slab);
            }
            expect(s.room.head).toBe(M);
            const frame = submit(1, 0, { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: per * M - 1, c0: 0, c1: 2 }] });
            expect(JSON.stringify(frame).length).toBeLessThan(120);
            await s.room.receive(y, frame);
            const committed = s.room.head > M ? s.room.entries().at(-1)! : null;
            return { s, y, o, committed, stored: (await s.storage.load('doc'))!.entries.length, ops: o.all('op').length };
        };
        const free = await run(1e9);
        expect(free.committed!.ops.map((op) => [op.t, (op as { rects: Rect[] }).rects.length])).toEqual([['merges.remove', per], ['merges.remove', per], ['merges.remove', per], ['merges.add', 1]]);
        const size = JSON.stringify(free.committed).length;
        expect(size).toBeGreaterThan(4000);
        // the same number the room keeps for the entry: exactly at the bound it is committed ...
        const at = await run(size);
        expect(at.y.last('ack')).toMatchObject({ seq: 1, rev: M + 1 });
        expect(JSON.stringify(at.committed).length).toBe(size);
        // ... one character over it, it is refused, and nothing is stored, sent or kept
        const over = await run(size - 1);
        expect(over.y.last('reject')).toEqual({ type: 'reject', seq: 1, code: 'TOO_LARGE', msg: 'too large after the transform' });
        expect(over.s.events.at(-1)).toMatchObject({ type: 'reject', client: 'y', seq: 1, code: 'TOO_LARGE' });
        expect([over.s.room.head, over.committed, over.stored, over.ops]).toEqual([M, null, M, M]);
        // a changeset with nothing to displace is committed as usual
        await over.s.room.receive(over.y, submit(2, M, { t: 'merges.add', sheet: 's1', rects: [{ r0: per * M, r1: per * M, c0: 0, c1: 1 }] }));
        expect(over.y.last('ack')).toMatchObject({ seq: 2, rev: M + 1 });
    });

    it('R3P-2 / REQ-P25 / REQ-P35: a shape the old count admitted (6 s of work) is refused by the meter at the bound; a shape just under the bound is committed within it', async () => {
        const s = await setup({}, book(1, 200, 10));
        const a = await s.join('a');
        const b = await s.join('b');
        for (let e = 0; e < 2; e++) await s.room.receive(a, submit(e + 1, s.room.head, ...Array.from({ length: 2000 }, () => insertRows(0))));
        let t0 = cpuMs();
        // 4 000 x 2 000 pairs. The old count: 4 000 x (2 000 + 2 000) + 2 000 x 4 000 = 2.4e7, under the bound;
        // metered: 8e6 pairs of 16 + 10 units = 2.08e8, stopped after about 1.5e6 of them. There is no estimate
        // before the transform any more (REQ-P35): the meter alone refuses it
        await s.room.receive(b, submit(1, 0, ...Array.from({ length: 2000 }, (_, i) => setCellAt(i % 100, 1, i))));
        expect(b.last('reject')).toMatchObject({ seq: 1, code: 'TOO_OLD', msg: 'too much work to transform over what has changed since base' });
        let ms = cpuMs() - t0;
        console.log(`R3P-2: refused by the meter after ${Math.round(ms)} ms of CPU`);
        expect(ms).toBeLessThan(4000);
        // The reviewer's shape of R4T-A1: a cells.set of 1 000 rows, one cell each at column 1 000, moved by column
        // inserts and removals, each pair 16 + 1 000 x (10 + 8) units. 2 220 of them, in changesets of 2 000:
        // 500 + 2 220 x 18 016 = 39 996 020 units, just under the bound of 4e7. It costs about 0.45 of the yardstick
        // a unit, the most expensive shapes about 0.7, and every shape at most K = 1.5 of it (REQ-P35, meter.kinds.test.ts)
        const K = 2220;
        expect(500 + K * (16 + 1000 * (10 + 8))).toBeLessThanOrEqual(4e7);
        expect(500 + (K + 1) * (16 + 1000 * (10 + 8))).toBeGreaterThan(4e7);
        const t = await setup({}, book(1, 1000, 1010));
        const c = await t.join('c');
        const d = await t.join('d');
        const columns = Array.from({ length: K }, (_, i) => (i % 2 ? { t: 'cols.remove', sheet: 's1', at: 0, n: 1 } : { t: 'cols.insert', sheet: 's1', at: 0, n: 1 }) as Op);
        for (let i = 0; i < K; i += 2000) await t.room.receive(c, submit(i / 2000 + 1, t.room.head, ...columns.slice(i, i + 2000)));
        expect(t.room.head).toBe(2);
        const far: Op = JSON.parse(JSON.stringify({ t: 'cells.set', sheet: 's1', cells: Object.fromEntries(Array.from({ length: 1000 }, (_, r) => [r, { 1000: { c: v(r) } }])) }));
        t0 = cpuMs();
        const wall0 = performance.now();
        await t.room.receive(d, submit(1, 0, far));
        ms = cpuMs() - t0;
        console.log(`R3P-2: ${Math.round(ms)} ms of CPU, ${Math.round(performance.now() - wall0)} ms on the clock, for a submit just under the bound`);
        expect(d.last('ack')).toMatchObject({ seq: 1, rev: 3 });
        expect(ms).toBeLessThan(4000);
    }, 60_000);

    /** a paste of `rows` x `cols` numbers from (0, 0), read from JSON text as the room receives it */
    const paste = (rows: number, cols: number): Op =>
        JSON.parse(`{"t":"cells.set","sheet":"s1","cells":{${Array.from({ length: rows }, (_, r) => `"${r}":{${Array.from({ length: cols }, (_, c) => `"${c}":{"c":{"v":${r * cols + c},"t":2}}`).join(',')}}`).join(',')}}}`) as Op;

    it('R5T-A2 / REQ-P25 / REQ-P35: with the default limits, the largest paste a default client sends (720 x 100 cells) after 300 concurrent one-cell commits in its rows is committed: a one-cell write against the paste is charged for its one cell, not for the paste', async () => {
        const s = await setup({}, book(1, 1000, 200));
        const a = await s.join('a');
        const b = await s.join('b');
        const K = 300;
        // in the rows of the paste, next to it (the review's reproduction: refused from 138 such commits on)
        for (let i = 0; i < K; i++) await s.room.receive(a, submit(i + 1, i, setCell(i, 150, { c: v(i) })));
        expect(s.room.head).toBe(K);
        const big = paste(720, 100);
        // T-C1 walks the first side, the one-cell write: 16 + 10 + 8 a pair. The paste's size does not enter the
        // charge at all; 3 700 times as many such pairs would fit the budget (before: 40 156 344 units from 138 on)
        expect(transformSeq(s.room.entries().flatMap((e) => e.ops), [big], 1e12).work).toBe(500 + K * (16 + 10 + 8));
        const t0 = cpuMs();
        await s.room.receive(b, submit(1, 0, big));
        console.log(`R5T-A2: the paste after ${K} commits took ${Math.round(cpuMs() - t0)} ms of CPU`);
        expect(b.last('ack')).toMatchObject({ seq: 1, rev: K + 1 });
        expect(cellValue(s.room.state(), 719, 99)).toBe(71_999);
        expect(cellValue(s.room.state(), 299, 150)).toBe(299);
    }, 60_000);

    it('R5T-A2 / REQ-P25 / REQ-P35: the other way round, 300 one-cell edits based before a committed paste of 720 x 100 cells are committed: each pair is charged for the rows of the paste it walks, not for all its cells', async () => {
        const s = await setup({}, book(1, 1000, 200));
        const a = await s.join('a');
        const b = await s.join('b');
        await s.room.receive(b, submit(1, 0, paste(720, 100)));
        expect(b.last('ack')).toMatchObject({ seq: 1, rev: 1 });
        const edits = Array.from({ length: 300 }, (_, i) => setCell(i, 150, { c: v(i) }));
        // T-C1 walks the paste's 720 rows and its 100 cells in the row of the edit: 16 + 720 x 10 + 100 x 8 a pair,
        // 2 405 300 units in all; a paste of 16 times as many rows would still fit, or 2 000 such edits (a full
        // changeset) against this one
        expect(transformSeq(s.room.entries()[0]!.ops, edits, 1e12).work).toBe(500 + 300 * (16 + 720 * 10 + 100 * 8));
        await s.room.receive(a, submit(1, 0, ...edits));
        expect(a.last('ack')).toMatchObject({ seq: 1, rev: 2 });
        expect(cellValue(s.room.state(), 299, 150)).toBe(299);
    }, 60_000);
});

describe('accepted behaviour under concurrency (spec 10)', () => {
    it('LIM-8: two writers of one cell: the content of the later one stays whole, their styles merge', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, setCell(1, 1, { c: { f: '=A1' }, s: { bl: 1 } })));
        await room.receive(b, submit(1, 0, setCell(1, 1, { c: v('typed'), s: { it: 1 } })));
        const cell = room.state().sheets.get('s1')!.cells.get(1)!.get(1)!;
        expect(cell.c).toEqual(v('typed'));
        expect(cell.s).toEqual({ bl: 1, it: 1 });
        // and the earlier one learns exactly that
        expect(a.last('op')!.ops).toEqual([setCell(1, 1, { c: v('typed'), s: { it: 1 } })]);
    });

    it('LIM-7: a value typed under a concurrent merge stays in the covered cell', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, { t: 'merges.add', sheet: 's1', rects: [{ r0: 1, r1: 2, c0: 1, c1: 2 }] }));
        await room.receive(b, submit(1, 0, setCell(2, 2, { c: v('hidden') })));
        const sheet = room.state().sheets.get('s1')!;
        expect(sheet.merges).toEqual([{ r0: 1, r1: 2, c0: 1, c1: 2 }]);
        expect(sheet.cells.get(2)!.get(2)!.c).toEqual(v('hidden'));
    });

    it('LIM-1: a formula written while rows are inserted moves with its cell, its text is not rewritten', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, insertRows(0, 2)));
        await room.receive(b, submit(1, 0, setCell(3, 0, { c: { f: '=SUM(A1:A3)' } })));
        expect(room.state().sheets.get('s1')!.cells.get(5)!.get(0)!.c).toEqual({ f: '=SUM(A1:A3)' });
    });

    it('LIM-11: an edit in a row that is deleted concurrently is dropped; the changeset is acknowledged all the same', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, removeRows(2)));
        await room.receive(b, submit(1, 0, setCell(2, 0, { c: v('lost') }), setCell(4, 0, { c: v('kept') })));
        expect(b.last('ack')).toMatchObject({ seq: 1, rev: 2 });
        expect(b.all('reject')).toEqual([]);
        expect(a.last('op')!.ops).toEqual([setCell(3, 0, { c: v('kept') })]);
        expect(JSON.stringify(room.state().sheets.get('s1')!.cells.get(2) ?? null)).not.toContain('lost');
    });

    it('LIM-18: the name a concurrent rename falls back to may be taken, and then the second rename is refused', async () => {
        const initial = book(3, 4, 3);
        initial.sheets.get('s3')!.props.name = dedupeName('Plan', 's2');
        const { room, join } = await setup({}, initial);
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, { t: 'sheet.set', sheet: 's1', props: { name: 'Plan' } }));
        await room.receive(b, submit(1, 0, { t: 'sheet.set', sheet: 's2', props: { name: 'Plan' } }));
        expect(b.last('reject')).toMatchObject({ code: 'APPLY_FAILED' });
        expect(b.last('reject')!.msg).toMatch(/name/);
        expect(room.head).toBe(1);
        // without the collision the second sheet gets the fallback name
        const free = await setup({}, book(3, 4, 3));
        const c = await free.join('c');
        const d = await free.join('d');
        await free.room.receive(c, submit(1, 0, { t: 'sheet.set', sheet: 's1', props: { name: 'Plan' } }));
        await free.room.receive(d, submit(1, 0, { t: 'sheet.set', sheet: 's2', props: { name: 'Plan' } }));
        expect(free.room.state().sheets.get('s2')!.props.name).toBe(dedupeName('Plan', 's2'));
        expect(free.room.state().sheets.get('s1')!.props.name).toBe('Plan');
    });
});

describe('joining (REQ-S9)', () => {
    it('REQ-P12: refuses another protocol or transform version, and a client that lacks a family the room uses', async () => {
        const { room } = await setup({ families: ['notes'] });
        const a = conn();
        await room.join(a, { ...hello('a'), v: PROTOCOL_VERSION + 1, families: ['notes'] }, WRITER);
        expect(a.last('error')).toMatchObject({ code: 'VERSION', fatal: true });
        expect(a.closed).toBe(true);
        const b = conn();
        await room.join(b, { ...hello('b'), ot: OT_VERSION + 1, families: ['notes'] }, WRITER);
        expect(b.last('error')).toMatchObject({ code: 'VERSION', fatal: true });
        const c = conn();
        await room.join(c, hello('c'), WRITER);
        expect(c.last('error')).toMatchObject({ code: 'VERSION', fatal: true });
        expect(room.size).toBe(0);
    });

    it('REQ-S8 / REQ-P15: sends a snapshot to a client that has nothing, and the entries to one that is a little behind', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const w = a.last('welcome')!;
        expect(w.rev).toBe(0);
        expect(w.snapshot).toBeTruthy();
        expect(w.ops).toBeUndefined();
        expect(w.seq).toBe(0);
        for (let i = 1; i <= 3; i++) await room.receive(a, submit(i, i - 1, setCell(0, 0, { c: v(i) })));
        const hashes = a.all('ack').map((m) => m.h);
        const b = await join('b', WRITER, { rev: 1, h: hashes[0]! });
        const wb = b.last('welcome')!;
        expect(wb.snapshot).toBeUndefined();
        expect(wb.ops!.map((e) => e.rev)).toEqual([2, 3]);
        expect(wb.rev).toBe(3);
        expect(wb.h).toBe(room.hash);
        const same = await join('c', WRITER, { rev: 3, h: hashes[2]! });
        expect(same.last('welcome')!.ops).toEqual([]);
    });

    it('REQ-S8: sends a snapshot when the client\'s history is not the room\'s [R1P-3]', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        await room.receive(a, submit(1, 0, insertRows(0)));
        expect((await join('b', WRITER, { rev: 1, h: 'somethingelse' })).last('welcome')!.snapshot).toBeTruthy();
        expect((await join('c', WRITER, { rev: 9, h: room.hash })).last('welcome')!.snapshot, 'ahead of the server').toBeTruthy();
    });

    it('REQ-S8 / REQ-P15: sends a snapshot when the gap is too many revisions or too many characters', async () => {
        const many = await setup({ limits: { MAX_BEHIND: 2 } });
        const a = await many.join('a');
        const h0 = many.room.hash;
        for (let i = 1; i <= 3; i++) await many.room.receive(a, submit(i, i - 1, setCell(0, 0, { c: v(i) })));
        expect((await many.join('b', WRITER, { rev: 0, h: h0 })).last('welcome')!.snapshot).toBeTruthy();
        expect((await many.join('c', WRITER, { rev: 1, h: a.all('ack')[0]!.h })).last('welcome')!.ops).toHaveLength(2);
        const big = await setup({ limits: { MAX_CATCHUP_CHARS: 300 } });
        const d = await big.join('d');
        const g0 = big.room.hash;
        for (let i = 1; i <= 3; i++) await big.room.receive(d, submit(i, i - 1, setCell(0, 0, { c: v('x'.repeat(100)) })));
        expect((await big.join('e', WRITER, { rev: 0, h: g0 })).last('welcome')!.snapshot).toBeTruthy();
        expect((await big.join('f', WRITER, { rev: 2, h: d.all('ack')[1]!.h })).last('welcome')!.ops).toHaveLength(1);
    });

    it('REQ-P15: tells a returning client the last seq the room committed for it', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        await room.receive(a, submit(1, 0, insertRows(0)));
        await room.receive(a, submit(2, 1, insertRows(0)));
        const again = await join('a');
        expect(again.last('welcome')!.seq).toBe(2);
        expect((await join('z')).last('welcome')!.seq).toBe(0);
    });

    it('REQ-P19 / REQ-S28 [R2P-14]: a ping that names the room\'s revision is answered with the digest of the state there', async () => {
        let t = 0;
        const { room, join } = await setup({ now: () => t });
        const a = await join('a');
        await room.receive(a, { type: 'ping', t: 1, rev: 0 });
        const d0 = room.digest();
        expect(a.last('pong')).toEqual({ type: 'pong', t: 1, rev: 0, digest: d0 });
        await room.receive(a, { type: 'ping', t: 2 });
        expect(a.last('pong')).toEqual({ type: 'pong', t: 2 });
        await room.receive(a, submit(1, 0, setCell(0, 0, { c: v('x') })));
        t += 10_000; // REQ-S45: a new digest at most every DIGEST_INTERVAL_MS; this is later than that
        await room.receive(a, { type: 'ping', t: 3, rev: 0 }); // not where the room is: no digest
        expect(a.last('pong')).toEqual({ type: 'pong', t: 3 });
        await room.receive(a, { type: 'ping', t: 4, rev: 1 });
        expect(a.last('pong')).toEqual({ type: 'pong', t: 4, rev: 1, digest: digestBook(room.state()) });
        expect(a.last('pong')!.digest).not.toBe(d0);
    });

    it('presence (REQ-P20, REQ-S28): peers are listed, arrivals and departures are announced, a reader may show where it is', async () => {
        const { room, join } = await setup();
        const a = await join('a');
        const r = await join('r', { user: 'reader', role: 'reader' });
        expect(a.last('presence')).toMatchObject({ client: 'r', user: 'reader', state: null });
        expect(r.last('welcome')!.peers).toEqual([{ client: 'a', user: 'u', state: null }]);
        await room.receive(r, { type: 'presence', state: { sheet: 's1', r: 1 } });
        expect(a.last('presence')).toMatchObject({ client: 'r', state: { sheet: 's1', r: 1 } });
        expect(r.all('presence')).toHaveLength(0);
        const late = await join('late');
        expect(late.last('welcome')!.peers.find((p) => p.client === 'r')!.state).toEqual({ sheet: 's1', r: 1 });
        await room.leave(r);
        expect(a.last('presence')).toMatchObject({ client: 'r', leave: true });
        await room.receive(a, { type: 'ping', t: 42 });
        expect(a.last('pong')).toEqual({ type: 'pong', t: 42 });
    });
});

describe('connections of one client id (REQ-P24, R3P-4)', () => {
    it('R3P-4 / REQ-P24: a hello numbered higher replaces the connection holding the id; one numbered the same or lower is refused, and the holder stays', async () => {
        const { room } = await setup();
        const other = conn();
        await room.join(other, hello('o', undefined, 1), WRITER);
        const first = conn();
        await room.join(first, hello('a', undefined, 5), WRITER);
        // a connection the session gave up, whose hello arrives late
        for (const late of [4, 5]) {
            const stale = conn();
            await room.join(stale, hello('a', undefined, late), WRITER);
            expect(stale.sent, `number ${late}`).toEqual([{ type: 'error', code: 'REPLACED', msg: expect.any(String), fatal: false }]);
            expect(stale.closed).toBe(true);
            expect(first.closed).toBe(false);
        }
        // nobody heard of the refused ones
        expect(other.all('presence').map((p) => [p.client, p.leave ?? false])).toEqual([['a', false]]);
        await room.receive(first, submit(1, 0, insertRows(0)));
        expect(first.last('ack')).toMatchObject({ seq: 1, rev: 1 });
        // the next connection of the session replaces it
        const next = conn();
        await room.join(next, hello('a', undefined, 6), WRITER);
        expect(next.last('welcome')).toMatchObject({ client: 'a', seq: 1 });
        expect(first.last('error')).toMatchObject({ code: 'REPLACED' });
        expect(first.closed).toBe(true);
        expect(room.size).toBe(2);
    });

    it('REQ-P24: a hello without a number counts as 0', async () => {
        const { room } = await setup();
        const first = conn();
        await room.join(first, hello('a'), WRITER);
        const second = conn();
        await room.join(second, hello('a'), WRITER);
        expect(second.last('error')).toMatchObject({ code: 'REPLACED' });
        expect(first.closed).toBe(false);
        const third = conn();
        await room.join(third, hello('a', undefined, 1), WRITER);
        expect(third.last('welcome')).toMatchObject({ client: 'a' });
        expect(first.closed).toBe(true);
    });

    it('REQ-P24: a connection that took a new key and is refused under it leaves under its old id too', async () => {
        const { room } = await setup();
        const watcher = conn();
        await room.join(watcher, hello('w', undefined, 1), WRITER);
        const holder = conn();
        await room.join(holder, hello('k', undefined, 9), WRITER);
        const c = conn();
        await room.join(c, hello('old', undefined, 2), WRITER);
        await room.join(c, hello('k', undefined, 2), WRITER); // same connection, new key: somebody holds it with a higher number
        expect(c.last('error')).toMatchObject({ code: 'REPLACED' });
        expect(c.closed).toBe(true);
        expect(watcher.all('presence').map((p) => [p.client, p.leave ?? false])).toEqual([['k', false], ['old', false], ['old', true]]);
        expect(room.size).toBe(2);
    });

    it('REQ-S9 [X5]: a repeated hello on the same connection keeps the presence it had set', async () => {
        const { room } = await setup();
        const a = conn();
        await room.join(a, hello('a', undefined, 1), WRITER);
        await room.receive(a, { type: 'presence', state: { sheet: 's1', r: 3 } });
        await room.join(a, hello('a', undefined, 1), WRITER); // a resync on the same connection
        const late = conn();
        await room.join(late, hello('late', undefined, 1), WRITER);
        expect(late.last('welcome')!.peers).toEqual([{ client: 'a', user: 'u', state: { sheet: 's1', r: 3 } }]);
    });
});

// Only the digest is paced; what every commit costs on a large sheet is a known limitation (LIM-29).
describe('the digest in a pong is paced (REQ-S45, R3P-12)', () => {
    it('R3P-12 / REQ-S45: a ping gets a digest the room has not computed yet only if it computed none within DIGEST_INTERVAL_MS; a digest it has is always sent', async () => {
        let t = 0;
        const { room, join } = await setup({ now: () => t });
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, { type: 'ping', t: 1, rev: 0 });
        expect(a.last('pong')).toEqual({ type: 'pong', t: 1, rev: 0, digest: digestBook(room.state()) });
        await room.receive(b, submit(1, 0, setCell(0, 0, { c: v('x') })));
        t = 9_999;
        await room.receive(a, { type: 'ping', t: 2, rev: 1 });
        expect(a.last('pong')).toEqual({ type: 'pong', t: 2 });
        t = 10_000;
        await room.receive(a, { type: 'ping', t: 3, rev: 1 });
        expect(a.last('pong')).toEqual({ type: 'pong', t: 3, rev: 1, digest: digestBook(room.state()) });
        // known for revision 1 now: sent at once to whoever asks
        t = 10_001;
        await room.receive(b, { type: 'ping', t: 4, rev: 1 });
        expect(b.last('pong')).toEqual({ type: 'pong', t: 4, rev: 1, digest: digestBook(room.state()) });
    });

    it('R4P-A2 / REQ-S45: a digest computed for a pong also goes to every other member as a check, so each member quiet at that revision is compared once per interval whatever the phase of its heartbeat; still one computation per interval at most', async () => {
        let t = 0;
        const { room, join } = await setup({ now: () => t });
        const a = await join('a');
        const b = await join('b');
        const w = await join('w');
        const checks = () => [a, b, w].map((c) => c.all('check'));
        await room.receive(w, submit(1, 0, setCell(0, 0, { c: v('x') })));
        // computed for a's ping: a gets it in the pong, b and w as a check
        t = 20_000;
        await room.receive(a, { type: 'ping', t: 1, rev: 1 });
        const d1 = digestBook(room.state());
        expect(a.last('pong')).toEqual({ type: 'pong', t: 1, rev: 1, digest: d1 });
        expect(checks()).toEqual([[], [{ type: 'check', rev: 1, digest: d1 }], [{ type: 'check', rev: 1, digest: d1 }]]);
        // one the room already has: the pong carries it, nobody else is sent anything
        await room.receive(b, { type: 'ping', t: 2, rev: 1 });
        expect(b.last('pong')).toEqual({ type: 'pong', t: 2, rev: 1, digest: d1 });
        expect(checks().map((c) => c.length)).toEqual([0, 1, 1]);
        // a new revision within the interval: no digest, no check (b, which pings 5 s after a, used to be starved here)
        await room.receive(w, submit(2, 1, setCell(0, 1, { c: v('y') })));
        t = 25_000;
        await room.receive(b, { type: 'ping', t: 3, rev: 2 });
        expect(b.last('pong')).toEqual({ type: 'pong', t: 3 });
        expect(checks().map((c) => c.length)).toEqual([0, 1, 1]);
        // a ping that does not name the head computes nothing and tells nobody anything
        t = 40_000;
        await room.receive(a, { type: 'ping', t: 4, rev: 1 });
        expect(a.last('pong')).toEqual({ type: 'pong', t: 4 });
        expect(checks().map((c) => c.length)).toEqual([0, 1, 1]);
        // the interval is over: computed for a, b is checked through the check
        await room.receive(a, { type: 'ping', t: 5, rev: 2 });
        const d2 = digestBook(room.state());
        expect(a.last('pong')).toEqual({ type: 'pong', t: 5, rev: 2, digest: d2 });
        expect(checks().map((c) => c.at(-1))).toEqual([undefined, { type: 'check', rev: 2, digest: d2 }, { type: 'check', rev: 2, digest: d2 }]);
    });
});

describe('snapshots, trimming and reopening (REQ-S3)', () => {
    const LIM = { SNAPSHOT_EVERY: 3, MAX_BEHIND: 4 };

    async function busy(n: number) {
        const s = await setup({ limits: LIM });
        const a = await s.join('a');
        const b = await s.join('b');
        for (let i = 1; i <= n; i++) await s.room.receive(a, submit(i, i - 1, i % 4 === 0 ? insertRows(0) : setCell(i % 5, i % 3, { c: v(i) })));
        return { ...s, a, b };
    }

    it('REQ-S10 / REQ-S11: announces a digest with every snapshot and keeps MAX_BEHIND entries in memory', async () => {
        const { room, b, events } = await busy(10);
        expect(events.filter((e) => e.type === 'snapshot').map((e) => (e as { rev: number }).rev)).toEqual([3, 6, 9]);
        const checks = b.all('check');
        expect(checks.map((c) => c.rev)).toEqual([3, 6, 9]);
        // the digest is that of the state at that revision
        let model = bookFromJson(b.last('welcome')!.snapshot!);
        const ops = b.all('op');
        for (const c of checks) {
            let m = model;
            for (const e of ops) if (e.rev <= c.rev) m = applied(m, e.ops);
            expect(digestBook(m), `digest at revision ${c.rev}`).toBe(c.digest);
        }
        model = applied(model, ops.flatMap((e) => e.ops));
        expect(digestBook(model)).toBe(room.digest());
        expect(room.entries().map((e) => e.rev)).toEqual([6, 7, 8, 9, 10]);
    });

    it('a room reopened from storage has the same state, revision and history hash', async () => {
        const { room, storage } = await busy(10);
        const again = (await Room.open('doc', storage, { ...ID, limits: LIM }))!;
        expect(again.head).toBe(room.head);
        expect(again.hash).toBe(room.hash);
        expect(again.digest()).toBe(room.digest());
        // and so has one opened after a final snapshot
        await room.flush();
        const third = (await Room.open('doc', storage, { ...ID, limits: LIM }))!;
        expect([third.head, third.hash, third.digest()]).toEqual([room.head, room.hash, room.digest()]);
    });

    it('the stored snapshot equals the replayed log (the snapshot is only a shortcut)', async () => {
        const { storage, room, initial } = await busy(10);
        await room.flush();
        const loaded = (await storage.load('doc'))!;
        expect(loaded.snapshot.rev).toBe(10);
        expect(loaded.entries).toEqual([]);
        const all = storage.backup('doc') as { entries: string[] };
        // the storage still has the whole log here (TAIL_KEPT is far larger than this history)
        expect((JSON.parse(all.entries[0]!) as Entry).rev).toBe(1);
        // a document starts from the normal form of what it was created with
        let model = normalizeBook(initial);
        for (const line of all.entries) model = applied(model, (JSON.parse(line) as Entry).ops);
        expect(digestBook(model)).toBe(digestBook(bookFromJson(loaded.snapshot.data)));
    });

    it('REQ-S13: a reopened room lets a client that is a little behind catch up from the kept tail', async () => {
        const { room, storage, a } = await busy(10);
        const hashes = a.all('ack').map((m) => m.h);
        await room.flush();
        const again = (await Room.open('doc', storage, { ...ID, limits: LIM }))!;
        const c = conn();
        await again.join(c, hello('c', { rev: 8, h: hashes[7]! }), WRITER);
        expect(c.last('welcome')!.ops!.map((e) => e.rev)).toEqual([9, 10]);
        const far = conn();
        await again.join(far, hello('far', { rev: 2, h: hashes[1]! }), WRITER);
        expect(far.last('welcome')!.snapshot, 'beyond MAX_BEHIND').toBeTruthy();
        // and a changeset based on a revision inside the tail is transformed, not refused
        const d = conn();
        await again.join(d, hello('d'), WRITER);
        await again.receive(d, submit(1, 8, setCell(0, 0, { c: v('late') })));
        expect(d.last('ack')).toMatchObject({ seq: 1, rev: 11 });
    });

    it('REQ-S13: a tail that does not provably lead up to the snapshot is not used', async () => {
        const { room, storage, a } = await busy(10);
        const hashes = a.all('ack').map((m) => m.h);
        await room.flush();
        const copy = storage.backup('doc') as { snapshot: string; entries: string[]; last: number };
        const broken = copy.entries.map((line) => {
            const e = JSON.parse(line) as Entry;
            return e.rev === 9 ? JSON.stringify({ ...e, ops: [setCell(0, 0, { c: v('forged') })] }) : line;
        });
        storage.restore('doc', { ...copy, entries: broken });
        const again = (await Room.open('doc', storage, { ...ID, limits: LIM }))!;
        expect(again.entries().map((e) => e.rev)).toEqual([10]);
        const c = conn();
        await again.join(c, hello('c', { rev: 8, h: hashes[7]! }), WRITER);
        expect(c.last('welcome')!.snapshot).toBeTruthy();
    });

    it('refuses to open a log that does not continue the snapshot or whose hashes do not chain', async () => {
        const { storage } = await busy(5);
        const copy = storage.backup('doc') as { snapshot: string; entries: string[]; last: number };
        const forged = copy.entries.map((line) => {
            const e = JSON.parse(line) as Entry;
            return e.rev === 5 ? JSON.stringify({ ...e, ops: [setCell(0, 0, { c: v('forged') })] }) : line;
        });
        storage.restore('doc', { ...copy, entries: forged });
        await expect(Room.open('doc', storage, { ...ID, limits: LIM })).rejects.toThrow(/history hash mismatch at revision 5/);
        storage.restore('doc', { ...copy, entries: copy.entries.filter((line) => (JSON.parse(line) as Entry).rev !== 4) });
        await expect(Room.open('doc', storage, { ...ID, limits: LIM })).rejects.toThrow(/log gap at revision 5/);
    });

    it('remembers each client\'s last seq across a reopen, so a resend after a restart is not committed twice', async () => {
        const { room, storage } = await busy(7);
        await room.flush();
        const again = (await Room.open('doc', storage, { ...ID, limits: LIM }))!;
        const a2 = conn();
        await again.join(a2, hello('a'), WRITER);
        expect(a2.last('welcome')!.seq).toBe(7);
        await again.receive(a2, submit(7, 6, setCell(2, 1, { c: v(7) })));
        expect(a2.last('ack')).toMatchObject({ seq: 7, rev: 7 });
        expect(again.head).toBe(7);
    });

    it('REQ-S10: a failed snapshot loses nothing and is tried again later', async () => {
        const s = await setup({ limits: LIM });
        const a = await s.join('a');
        s.storage.failNextSnapshot = true;
        for (let i = 1; i <= 3; i++) await s.room.receive(a, submit(i, i - 1, setCell(0, 0, { c: v(i) })));
        expect(s.events.some((e) => e.type === 'error' && /snapshot failed/.test(e.msg))).toBe(true);
        expect(s.room.dead).toBe(false);
        expect((await s.storage.load('doc'))!.snapshot.rev).toBe(0);
        for (let i = 4; i <= 6; i++) await s.room.receive(a, submit(i, i - 1, setCell(0, 0, { c: v(i) })));
        expect((await s.storage.load('doc'))!.snapshot.rev).toBe(6);
        const again = (await Room.open('doc', s.storage, { ...ID, limits: LIM }))!;
        expect(again.digest()).toBe(s.room.digest());
    });
});

describe('what the room remembers of clients that left (REQ-S12)', () => {
    const LIM = { SNAPSHOT_EVERY: 3, MAX_BEHIND: 4 };

    it('R2P-6 / REQ-P23: once the last changeset of an absent client is forgotten, every welcome says from which revision on the room knows them all', async () => {
        const s = await setup({ limits: LIM });
        const gone = await s.join('gone');
        const idle = await s.join('idle');
        const a = await s.join('a');
        await s.room.receive(gone, submit(1, 0, insertRows(0))); // revision 1
        await s.room.receive(idle, submit(1, 1, insertRows(0))); // revision 2
        await s.room.leave(gone);
        expect((await s.join('x')).last('welcome')).toMatchObject({ seq: 0, forgot: 0 });
        for (let i = 1; i <= 7; i++) await s.room.receive(a, submit(i, i + 1, insertRows(0))); // revisions 3..9, snapshots at 3, 6, 9
        expect(s.room.head).toBe(9);
        // at the snapshot of revision 6, `gone` (last at 1 < 6 - 4) was forgotten; `idle` (last at 2) is connected and stays
        const back = await s.join('gone');
        expect(back.last('welcome')).toMatchObject({ seq: 0, forgot: 2 });
        expect((await s.join('idle')).last('welcome')).toMatchObject({ seq: 1, forgot: 2 });
        // the stored snapshot says the same: who is forgotten is not in it, and it carries the mark
        const stored = (await s.storage.load('doc'))!.snapshot;
        expect(stored.rev).toBe(9);
        expect(Object.keys(stored.seqs).sort()).toEqual(['a', 'idle']);
        expect(stored.forgot).toBe(2);
        const again = (await Room.open('doc', s.storage, { ...ID, limits: LIM }))!;
        const c = conn();
        await again.join(c, hello('gone'), WRITER);
        expect(c.last('welcome')).toMatchObject({ seq: 0, forgot: 2 });
        const d = conn();
        await again.join(d, hello('a'), WRITER);
        expect(d.last('welcome')).toMatchObject({ seq: 7, forgot: 2 });
    });

    it('a room that never forgot anything says so, also after reopening', async () => {
        const s = await setup({ limits: LIM });
        const a = await s.join('a');
        for (let i = 1; i <= 7; i++) await s.room.receive(a, submit(i, i - 1, insertRows(0)));
        expect((await s.join('b')).last('welcome')!.forgot).toBe(0);
        const again = (await Room.open('doc', s.storage, { ...ID, limits: LIM }))!;
        const c = conn();
        await again.join(c, hello('c'), WRITER);
        expect(c.last('welcome')!.forgot).toBe(0);
    });
});

describe('bounded in characters too (REQ-S42, REQ-S43, R3P-8)', () => {
    const big = (i: number): Op => setCell(0, 0, { c: v(`${'x'.repeat(300)}${i}`) });

    it('R3P-8 / REQ-S42: a snapshot is also taken once the entries committed since the last one exceed SNAPSHOT_CHARS', async () => {
        const { room, join, events, storage } = await setup({ limits: { SNAPSHOT_EVERY: 1000, SNAPSHOT_CHARS: 1000 } });
        const a = await join('a');
        for (let i = 1; i <= 8; i++) await room.receive(a, submit(i, i - 1, big(i)));
        const size = JSON.stringify(room.entries()[0]).length;
        expect(size).toBeGreaterThan(400);
        expect(size).toBeLessThan(500);
        // two entries are under 1 000 characters, three are over
        expect(events.filter((e) => e.type === 'snapshot').map((e) => (e as { rev: number }).rev)).toEqual([3, 6]);
        expect((await storage.load('doc'))!.snapshot.rev).toBe(6);
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([7, 8]);
    });

    it('R3P-8 / REQ-S43: the entries kept in memory are bounded in characters as well; a client behind them gets the state', async () => {
        const { room, join, storage } = await setup({ limits: { MAX_LOG_CHARS: 1500 } });
        const a = await join('a');
        const hashes: string[] = [room.hash];
        for (let i = 1; i <= 8; i++) {
            await room.receive(a, submit(i, i - 1, big(i)));
            hashes.push(room.hash);
        }
        expect(room.entries().map((e) => e.rev)).toEqual([6, 7, 8]);
        expect((await join('near', WRITER, { rev: 5, h: hashes[5]! })).last('welcome')!.ops!.map((e) => e.rev)).toEqual([6, 7, 8]);
        expect((await join('far', WRITER, { rev: 4, h: hashes[4]! })).last('welcome')!.snapshot).toBeDefined();
        await room.receive(a, submit(9, 4, setCell(1, 1, { c: v(1) })));
        expect(a.last('reject')).toMatchObject({ seq: 9, code: 'TOO_OLD' });
        // and so is a reopened room
        const again = (await Room.open('doc', storage, { ...ID, limits: { MAX_LOG_CHARS: 1500 } }))!;
        expect(again.entries().map((e) => e.rev)).toEqual([6, 7, 8]);
    });

    it('R4P-A7 / REQ-S42: after a restart, the entries replayed from the log count toward the next size-triggered snapshot', async () => {
        const limits = { SNAPSHOT_EVERY: 1000, SNAPSHOT_CHARS: 1000 };
        const { room, join, storage } = await setup({ limits });
        const a = await join('a');
        for (let i = 1; i <= 2; i++) await room.receive(a, submit(i, i - 1, big(i)));
        expect((await storage.load('doc'))!.snapshot.rev).toBe(0);
        // the process dies without a snapshot; the document is opened again and one more entry comes in: the two
        // replayed and the new one are over 1 000 characters together
        const events: RoomEvent[] = [];
        const again = (await Room.open('doc', storage, { ...ID, limits, onEvent: (e) => events.push(e) }))!;
        const c = conn();
        await again.join(c, hello('a', undefined, 1), WRITER);
        await again.receive(c, submit(3, 2, big(3)));
        expect(again.head).toBe(3);
        expect(events.map((e) => e.type)).toEqual(['commit', 'snapshot']);
        expect((await storage.load('doc'))!.snapshot.rev).toBe(3);
    });

    it('R4P-A7 / REQ-S43: trimming by characters keeps the newest entry even when it alone is over MAX_LOG_CHARS, so a client one revision behind continues', async () => {
        const { room, join } = await setup({ limits: { MAX_LOG_CHARS: 100 } });
        const a = await join('a');
        const hashes = [room.hash];
        for (let i = 1; i <= 3; i++) {
            await room.receive(a, submit(i, i - 1, big(i)));
            hashes.push(room.hash);
        }
        expect(room.entries().map((e) => e.rev)).toEqual([3]);
        expect((await join('near', WRITER, { rev: 2, h: hashes[2]! })).last('welcome')!.ops!.map((e) => e.rev)).toEqual([3]);
        await room.receive(a, submit(4, 2, setCell(1, 1, { c: v(1) })));
        expect(a.last('ack')).toMatchObject({ seq: 4, rev: 4 });
    });

    it('REQ-S12 / REQ-P23 [X20]: a client that left, whose last commit is exactly rev - MAX_BEHIND when the snapshot is taken, is still remembered', async () => {
        const s = await setup({ limits: { SNAPSHOT_EVERY: 8, MAX_BEHIND: 4 } }, book(1, 20, 4));
        const d = await s.join('d');
        let dseq = 1;
        for (let i = 0; i < 3; i++) await s.room.receive(d, submit(dseq++, s.room.head, setCell(i, 0, { c: v(`d${i}`) })));
        const c = await s.join('c');
        await s.room.receive(c, submit(7, s.room.head, setCell(10, 0, { c: v('c') }))); // revision 4
        await s.room.leave(c);
        for (let i = 0; i < 4; i++) await s.room.receive(d, submit(dseq++, s.room.head, setCell(i, 1, { c: v(`e${i}`) })));
        expect(s.room.head).toBe(8); // the snapshot at 8 forgets what was committed below 8 - 4 = 4
        expect((await s.join('c')).last('welcome')).toMatchObject({ seq: 7, forgot: 0 });
    });
});

describe('closing a room (REQ-S29)', () => {
    it('stores what is new, tells every member UNAVAILABLE, and accepts nothing afterwards', async () => {
        const { room, join, storage } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, insertRows(0)));
        expect((await storage.load('doc'))!.snapshot.rev).toBe(0);
        await room.close();
        expect((await storage.load('doc'))!.snapshot.rev).toBe(1);
        for (const c of [a, b]) {
            expect(c.last('error')).toMatchObject({ code: 'UNAVAILABLE', fatal: false });
            expect(c.closed).toBe(true);
        }
        expect(room.size).toBe(0);
        expect(room.dead).toBe(true);
        await room.receive(a, submit(2, 1, insertRows(0)));
        expect(room.head).toBe(1);
        const late = conn();
        await room.join(late, hello('late'), WRITER);
        expect(late.last('welcome')).toBeUndefined();
        expect(late.last('error')).toMatchObject({ code: 'UNAVAILABLE' });
        await room.close(); // twice is once
    });
});

describe('storage failure (REQ-S2)', () => {
    it('REQ-S4: a failed append commits nothing, acknowledges nothing, and stops the room for everybody', async () => {
        const { room, join, storage, events } = await setup();
        const a = await join('a');
        const b = await join('b');
        await room.receive(a, submit(1, 0, insertRows(0)));
        storage.failNextAppend = true;
        await room.receive(a, submit(2, 1, insertRows(0)));
        expect(room.dead).toBe(true);
        expect(room.head).toBe(1);
        expect(a.all('ack')).toHaveLength(1);
        expect(b.all('op')).toHaveLength(1);
        for (const c of [a, b]) {
            // UNAVAILABLE: the clients are told that what they sent was not at fault (R2P-7)
            expect(c.last('error')).toMatchObject({ code: 'UNAVAILABLE', fatal: false });
            expect(c.closed).toBe(true);
        }
        expect(events.some((e) => e.type === 'failed')).toBe(true);
        // nothing more happens on this object
        const late = conn();
        await room.join(late, hello('late'), WRITER);
        expect(late.last('error')).toMatchObject({ code: 'UNAVAILABLE' });
        expect(late.closed).toBe(true);
        // the storage decides what the document is
        const again = (await Room.open('doc', storage, ID))!;
        expect(again.head).toBe(1);
        const a2 = conn();
        await again.join(a2, hello('a'), WRITER);
        expect(a2.last('welcome')!.seq).toBe(1);
        await again.receive(a2, submit(2, 1, insertRows(0)));
        expect(a2.last('ack')).toMatchObject({ seq: 2, rev: 2 });
    });
});

describe('creating a document (REQ-S14)', () => {
    it('needs at least one sheet, and starts every history from its own hash', async () => {
        const storage = new MemoryStorage();
        await expect(Room.create('empty', storage, book(0))).rejects.toThrow(/at least one sheet/);
        const one = await Room.create('one', storage, book(1));
        const two = await Room.create('two', storage, book(1));
        expect(one.hash).not.toBe(two.hash);
        await expect(Room.create('one', storage, book(1))).rejects.toThrow(/exists/);
        expect(await Room.open('nope', storage)).toBeNull();
    });

    it('REQ-S14 / INV-M5: needs at least one sheet that is visible; nothing is stored for a state that has none', async () => {
        const storage = new MemoryStorage();
        const hiddenAs = (...values: unknown[]) => {
            const b = book(values.length);
            b.order.forEach((id, i) => {
                const sheet = b.sheets.get(id)!;
                sheet.props = { ...sheet.props, hidden: values[i] as never };
            });
            return b;
        };
        // hidden and very hidden; and what Univer reads as hidden although it is not 1 (02 §2.4)
        for (const values of [[1], [2], [1, 2], [1, 1, 1], ['0'], [null]]) {
            await expect(Room.create('doc', storage, hiddenAs(...values)), JSON.stringify(values)).rejects.toThrow(/a document needs at least one visible sheet/);
            expect(await storage.load('doc'), JSON.stringify(values)).toBeNull();
        }
        const room = await Room.create('doc', storage, hiddenAs(1, 0, 2));
        expect(room.head).toBe(0);
        expect((await storage.load('doc'))!.snapshot.rev).toBe(0);
    });
});

/** A storage whose appends wait while `hold` is set. */
class Held extends MemoryStorage {
    hold: Promise<void> | null = null;
    override async append(unit: string, entry: Entry) {
        if (this.hold) await this.hold;
        return super.append(unit, entry);
    }
}

describe('one task at a time (REQ-S33)', () => {
    it('REQ-S33: while an append is being stored, later submits and joins wait for it, and run in the order they came', async () => {
        const storage = new Held();
        const room = await Room.create('doc', storage, book(1, 6, 4), ID);
        const a = conn();
        const b = conn();
        await room.join(a, hello('A'), WRITER);
        // round 20 (06 REQ-S181): B is another identity. Of one identity, one changeset is in the queue at a time: B's would
        // wait outside it until A's is done, and C's join, queued meanwhile, would go before it (room.r20.test.ts)
        await room.join(b, hello('B'), { user: 'v', role: 'writer' });
        let release!: () => void;
        storage.hold = new Promise((r) => (release = r));
        const first = room.receive(a, submit(1, 0, insertRows(0)));
        const second = room.receive(b, submit(1, 0, setCell(0, 0, { c: v('b') })));
        const c = conn();
        const third = room.join(c, hello('C'), WRITER);
        await new Promise((r) => setTimeout(r, 10));
        expect(room.head).toBe(0);
        expect([...a.all('ack'), ...b.all('ack'), ...b.all('op'), ...c.all('welcome')]).toEqual([]);
        storage.hold = null;
        release();
        await Promise.all([first, second, third]);
        expect(a.all('ack').map((m) => m.rev)).toEqual([1]);
        // B's changeset was handled after A's had been committed, so it was transformed over the inserted row
        expect(b.all('ack').map((m) => m.rev)).toEqual([2]);
        expect(cellValue(room.state(), 1, 0)).toBe('b');
        expect(c.last('welcome')?.rev).toBe(2);
        expect(room.dead).toBe(false);
    });
});

describe('a welcome and what follows it (REQ-P3)', () => {
    it('REQ-P3: after the welcome the stream goes on at welcome.rev + 1, with no gap and no repeat, also for joins that wait behind a commit', async () => {
        const storage = new Held();
        const room = await Room.create('doc', storage, book(1, 6, 4), ID);
        const a = conn();
        await room.join(a, hello('A'), WRITER);
        await room.receive(a, submit(1, 0, setCell(0, 0, { c: v(1) })));
        const h1 = a.last('ack')!.h;
        await room.receive(a, submit(2, 1, setCell(0, 0, { c: v(2) })));
        let release!: () => void;
        storage.hold = new Promise((r) => (release = r));
        const third = room.receive(a, submit(3, 2, setCell(0, 0, { c: v(3) })));
        // two clients say hello while revision 3 is being stored: one has nothing, one has revision 1
        const fresh = conn();
        const behind = conn();
        const joins = Promise.all([room.join(fresh, hello('F'), WRITER), room.join(behind, hello('B', { rev: 1, h: h1 }), WRITER)]);
        storage.hold = null;
        release();
        await Promise.all([third, joins]);
        await room.receive(a, submit(4, 3, setCell(0, 1, { c: v(4) })));
        const fw = fresh.last('welcome')!;
        const bw = behind.last('welcome')!;
        expect(fw.rev).toBe(3);
        expect(fw.snapshot).toBeDefined();
        expect(bw.rev).toBe(3);
        expect(bw.ops?.map((e) => e.rev)).toEqual([2, 3]);
        for (const c of [fresh, behind]) {
            expect(c.sent[0]?.type).toBe('welcome');
            expect(c.sent.filter((m) => m.type === 'op' || m.type === 'ack').map((m) => (m as { rev: number }).rev)).toEqual([4]);
        }
    });
});

describe('observers (REQ-S30)', () => {
    it('REQ-S30: an onEvent that throws changes nothing for the room', async () => {
        let calls = 0;
        const room = await Room.create('doc', new MemoryStorage(), book(1, 6, 4), {
            ...ID,
            limits: { SNAPSHOT_EVERY: 2 },
            onEvent: () => {
                calls++;
                throw new Error('observer bug');
            },
        });
        const a = conn();
        const r = conn();
        await room.join(a, hello('A'), WRITER);
        await room.join(r, hello('R'), { user: 'r', role: 'reader' });
        await room.receive(a, submit(1, 0, setCell(0, 0, { c: v(1) }))); // commit
        await room.receive(a, submit(2, 1, setCell(0, 1, { c: v(2) }))); // commit, then a snapshot
        await room.receive(r, submit(1, 0, insertRows(0))); // reject
        expect(calls).toBe(4);
        expect(room.dead).toBe(false);
        expect(room.head).toBe(2);
        expect(a.all('ack').map((m) => m.rev)).toEqual([1, 2]);
        expect(r.all('op').map((m) => m.rev)).toEqual([1, 2]);
        expect(r.last('reject')).toMatchObject({ seq: 1, code: 'FORBIDDEN' });
        expect(r.closed).toBe(false);
        expect(a.closed).toBe(false);
    });
});
