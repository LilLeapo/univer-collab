/**
 * The wrap-up round's reviewer A, RW-A1 (the record docs/reviews/2026-12-14-r16-triage-adapters.md, RW-A1): on a sheet
 * at the model's merge bound, one remote changeset of 2 000 operations that removes and adds again a two-cell merge
 * (the server admits it in a few milliseconds) made every client rebuild Univer's merge cache 2 000 times, 13 ms each
 * for a block, 27 ms for whole rows: 26 s or 54 s of blocked main thread. Univer rebuilds the whole cache at every
 * merge mutation and at every row or column insertion, removal or move, and builds it for every sheet it inserts; it
 * removes merges by testing each given range against each merge (ASM-AD134). The adapters now write an entry's merges
 * of a sheet once, at its end (`applyAllToUniver`, REQ-AD174), and take a sheet's merges away in one pass
 * (`clearMerges`). Counted below: the builds of the cache (`SpanModel._createCache` of a non-empty list) and the tests
 * Univer's removal makes, not time. With the adapters as reviewed (`UC_ORIG=client`) every test fails but two, which
 * check what the new order leaves (a structure operation that cuts through a merge; a merge whose coordinates are not
 * numbers); the record quotes the failing lines.
 */
import type { Book, Op, Rect } from '@univer-collab/ot';
import type { Workbook, Worksheet } from '@univerjs/core';
import { afterEach, describe, expect, it } from 'vitest';
import { UniverInstanceType } from '@univerjs/core';
import { cloneBook, digestBook, emptyBook, extractSheet, limitCheck, tryApplyOps } from '@univer-collab/ot';
import { headless, type Headless } from '../../testkit/src/headless';
import { readBook, reconcileMerges, UniverEditor } from '../src/index';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed already
        }
    }
});

const R = (r0: number, r1: number, c0: number, c1: number): Rect => ({ r0, r1, c0, c1 });

function bookOf(rows: number, cols: number, merges: Rect[]): Book {
    const b = emptyBook();
    b.props.name = 'B';
    const s = extractSheet({ name: 'S0', rowCount: rows, columnCount: cols });
    s.merges = merges.map((m) => ({ ...m }));
    b.sheets.set('s0', s);
    b.order.push('s0');
    return b;
}

/** A's a7 shapes: a 1023 x 1016 block, or 63 whole rows, and a two-cell merge (weights 1 047 562 and 1 032 706) */
const block = () => bookOf(2000, 2000, [R(0, 1022, 0, 1015), R(1500, 1500, 0, 1)]);
const wholeRows = () => bookOf(1000, 16384, [...Array.from({ length: 63 }, (_, i) => R(i, i, 0, 16383)), R(500, 500, 0, 1)]);
/** 104 857 two-cell merges, one a row (weight 1 048 570) */
const manySmall = () => bookOf(104857, 2, Array.from({ length: 104857 }, (_, i) => R(i, i, 0, 1)));

function client(book: Book) {
    const h = headless(book, { unitId: 'wb' });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(book));
    ed.flush();
    return { h, ed };
}

const sheetOf = (h: Headless, id = 's0'): Worksheet => h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId(id)!;
const keys = (rects: readonly { startRow: number; endRow: number; startColumn: number; endColumn: number }[]) => rects.map((m) => `${m.startRow}:${m.endRow}:${m.startColumn}:${m.endColumn}`).sort();

/**
 * While `fn` runs: the builds of Univer's merge cache of a non-empty list (every `SpanModel` builds through
 * `_createCache`: its constructor, `rebuild`, `add`, `remove`; core index.js 24525-24611), and, for every
 * `remove-worksheet-merge`, the ranges it is given times the merges the sheet lists then: the intersection tests its
 * handler makes (sheets plugin 1851-1866, ASM-AD134).
 */
function counted(h: Headless, fn: () => void): { builds: number; tests: number; adds: number; ms: number } {
    const proto = Object.getPrototypeOf(sheetOf(h).getSpanModel()) as { _createCache: (data: unknown[]) => void };
    const build = proto._createCache;
    const out = { builds: 0, tests: 0, adds: 0, ms: 0 };
    proto._createCache = function (this: unknown, data: unknown[]) {
        if (data.length > 0) out.builds++;
        return build.call(this, data);
    };
    const cs = h.commands as unknown as { syncExecuteCommand: (id: string, params?: { subUnitId?: string; ranges?: unknown[] }, ...rest: unknown[]) => unknown };
    const sync = cs.syncExecuteCommand;
    cs.syncExecuteCommand = function (this: unknown, id, params, ...rest) {
        if (id === 'sheet.mutation.remove-worksheet-merge' && params?.subUnitId) out.tests += (params.ranges?.length ?? 0) * (sheetOf(h, params.subUnitId)?.getMergeData().length ?? 0);
        if (id === 'sheet.mutation.add-worksheet-merge') out.adds++;
        return sync.call(this, id, params, ...rest);
    };
    const t = process.threadCpuUsage();
    try {
        fn();
    } finally {
        const d = process.threadCpuUsage(t);
        out.ms = (d.user + d.system) / 1000;
        proto._createCache = build;
        cs.syncExecuteCommand = sync;
    }
    return out;
}

/** the server's verdict on the changeset: the limits and the work budget (02 REQ-M47, REQ-M55) */
const admitted = (book: Book, ops: Op[]) => tryApplyOps(cloneBook(book), ops, limitCheck).ok;

/** Univer shows the model: the replicated state, and the merges as Univer lists them */
function showsModel(h: Headless, ed: UniverEditor): boolean {
    if (digestBook(readBook(h)) !== digestBook(ed.model)) return false;
    for (const id of ed.model.order) {
        const want = keys(ed.model.sheets.get(id)!.merges.map((m) => ({ startRow: m.r0, endRow: m.r1, startColumn: m.c0, endColumn: m.c1 })));
        if (keys(sheetOf(h, id).getMergeData()).join() !== want.join()) return false;
    }
    return true;
}

const churn = (small: Rect, pairs: number): Op[] => {
    const ops: Op[] = [];
    for (let i = 0; i < pairs; i++) ops.push({ t: 'merges.remove', sheet: 's0', rects: [{ ...small }] }, { t: 'merges.add', sheet: 's0', rects: [{ ...small }] });
    return ops;
};

describe('RW-A1: one remote changeset builds a sheet merge cache a bounded number of times, not once per operation [REQ-AD174, ASM-AD134, LIM-AD61, LIM-AD55]', () => {
    it("A's a7: 1 000 pairs that remove and add again a two-cell merge on a sheet at the bound (a block, whole rows): admitted, and the client builds the cache no time", { timeout: 600_000 }, () => {
        const seen: string[] = [];
        for (const [name, make, small] of [
            ['block', block, R(1500, 1500, 0, 1)],
            ['whole rows', wholeRows, R(500, 500, 0, 1)],
        ] as const) {
            const book = make();
            const ops = churn(small, 1000);
            expect([name, ops.length, admitted(book, ops)]).toEqual([name, 2000, true]);
            const { h, ed } = client(book);
            const n = counted(h, () => ed.apply(ops));
            seen.push(`${name}: ${n.builds} builds, ${n.adds} additions, ${n.ms.toFixed(0)} ms`);
            // the sheet is as before: nothing is written to Univer at all
            expect([name, n.builds, n.adds, showsModel(h, ed)]).toEqual([name, 0, 0, true]);
        }
        console.log(`RW-A1 a7: ${seen.join('; ')}`);
    });

    it('the same pairs with a cell write between each two operations (no two merge operations next to each other): no build either', { timeout: 600_000 }, () => {
        const book = block();
        const ops: Op[] = [];
        for (let i = 0; i < 500; i++) {
            ops.push({ t: 'merges.remove', sheet: 's0', rects: [R(1500, 1500, 0, 1)] }, { t: 'cells.set', sheet: 's0', cells: { 1800: { 5: { c: { v: i, t: 2 } } } } });
            ops.push({ t: 'merges.add', sheet: 's0', rects: [R(1500, 1500, 0, 1)] }, { t: 'cells.set', sheet: 's0', cells: { 1800: { 6: { c: { v: i, t: 2 } } } } });
        }
        expect(admitted(book, ops)).toBe(true);
        const { h, ed } = client(book);
        const n = counted(h, () => ed.apply(ops));
        expect([n.builds, n.adds, showsModel(h, ed), ed.model.sheets.get('s0')!.cells.get(1800)?.get(6)?.c?.v]).toEqual([0, 0, true, 499]);
    });

    it('rows and columns inserted and removed again, rows moved and back, beside a block: one build at the end of the entry, not one per operation', { timeout: 600_000 }, () => {
        const shapes: Array<[string, Op[]]> = [];
        const rows: Op[] = [];
        const cols: Op[] = [];
        const moves: Op[] = [];
        for (let i = 0; i < 200; i++) {
            rows.push({ t: 'rows.insert', sheet: 's0', at: 0, n: 1 }, { t: 'rows.remove', sheet: 's0', at: 0, n: 1 });
            cols.push({ t: 'cols.insert', sheet: 's0', at: 0, n: 1 }, { t: 'cols.remove', sheet: 's0', at: 0, n: 1 });
            moves.push({ t: 'rows.move', sheet: 's0', from: 1999, n: 1, to: 0 }, { t: 'rows.move', sheet: 's0', from: 0, n: 1, to: 2000 });
        }
        shapes.push(['rows', rows], ['columns', cols], ['moves', moves]);
        for (const [name, ops] of shapes) {
            const book = block();
            expect([name, admitted(book, ops)]).toEqual([name, true]);
            const { h, ed } = client(book);
            const n = counted(h, () => ed.apply(ops));
            // the merges taken away before the first (`bareMerges`), and all added back after the last: one build
            expect([name, n.builds, n.adds, showsModel(h, ed)]).toEqual([name, 1, 1, true]);
        }
    });

    it('a structure operation that cuts through a merge, then merge operations, in one entry: Univer ends with the model merges (its own shift rules are not used)', () => {
        const book = bookOf(50, 20, [R(5, 9, 2, 4), R(20, 20, 0, 1), R(30, 31, 5, 6)]);
        const ops: Op[] = [
            { t: 'rows.insert', sheet: 's0', at: 7, n: 2 },
            { t: 'merges.remove', sheet: 's0', rects: [R(22, 22, 0, 1)] },
            { t: 'cols.remove', sheet: 's0', at: 3, n: 1 },
            { t: 'merges.add', sheet: 's0', rects: [R(40, 41, 0, 0)] },
            { t: 'rows.move', sheet: 's0', from: 0, n: 1, to: 50 },
            { t: 'cells.set', sheet: 's0', cells: { 1: { 1: { c: { v: 'x', t: 1 } } } } },
        ];
        expect(admitted(book, ops)).toBe(true);
        const { h, ed } = client(book);
        ed.apply(ops);
        const merges = ed.model.sheets.get('s0')!.merges.map((m) => `${m.r0}:${m.r1}:${m.c0}:${m.c1}`).sort();
        // the block grew by the inserted rows and lost a column (02 §4.5), the pair went with the rows, the move shifted all
        expect([showsModel(h, ed), merges]).toEqual([true, ['31:32:4:5', '39:40:0:0', '4:10:2:3'].sort()]);
    });

    it('a sheet with a merge at the bound inserted and removed again 200 times: its cache is never built', { timeout: 600_000 }, () => {
        const book = bookOf(10, 10, [R(1, 1, 0, 1)]);
        const raw = { name: 'T', rowCount: 2000, columnCount: 2000, mergeData: [{ startRow: 0, endRow: 1022, startColumn: 0, endColumn: 1015 }] };
        const ops: Op[] = [];
        for (let i = 0; i < 200; i++) ops.push({ t: 'sheet.insert', sheet: 't1', index: 1, raw }, { t: 'sheet.remove', sheet: 't1', index: 1 });
        // and once more, kept: its merges are added once, at the end
        ops.push({ t: 'sheet.insert', sheet: 't1', index: 1, raw });
        expect(admitted(book, ops)).toBe(true);
        const { h, ed } = client(book);
        const n = counted(h, () => ed.apply(ops));
        expect([n.builds, n.adds, showsModel(h, ed), ed.model.sheets.get('t1')?.merges.length]).toEqual([1, 1, true, 1]);
    });

    it('many small merges: one merges.remove of 10 000 of 104 857 merges makes Univer test about n ranges against merges, not 10 000 n', { timeout: 600_000 }, () => {
        const book = manySmall();
        const ops: Op[] = [{ t: 'merges.remove', sheet: 's0', rects: Array.from({ length: 10000 }, (_, i) => R(i * 10, i * 10, 0, 1)) }];
        expect(admitted(book, ops)).toBe(true);
        const { h, ed } = client(book);
        const n = counted(h, () => ed.apply(ops));
        console.log(`RW-A1 many small, one remove of 10 000: ${n.tests} intersection tests, ${n.builds} builds, ${n.ms.toFixed(0)} ms`);
        // one range against the 104 857 merges (`clearMerges`), then the 94 857 left added back in one mutation
        expect([n.tests, n.builds, n.adds, showsModel(h, ed), ed.model.sheets.get('s0')!.merges.length]).toEqual([104857, 1, 1, true, 94857]);
    });

    it('a merge Univer holds with coordinates that are not numbers (a host mutation behind the model): the covering range does not meet it, its own range takes it away after', () => {
        const book = bookOf(20, 10, [R(5, 6, 2, 3)]);
        const h = headless(book, { unitId: 'wb' });
        open.push(h);
        // `true` is a number to Univer's arithmetic (rows 1 to 1), not to the box `clearMerges` reads (finite numbers only)
        h.commands.syncExecuteCommand('sheet.mutation.add-worksheet-merge', { unitId: 'wb', subUnitId: 's0', ranges: [{ startRow: true, endRow: true, startColumn: 0, endColumn: 1 }] });
        expect(sheetOf(h).getMergeData().length).toBe(2);
        const n = counted(h, () => reconcileMerges(h, 's0', [R(8, 9, 0, 0)]));
        // the covering range (rows 5 to 6, columns 2 to 3), then the odd merge by its own range, then the model's added
        expect([keys(sheetOf(h).getMergeData()), n.adds]).toEqual([['8:9:0:0'], 1]);
    });

    it('a load: a sheet of 104 857 merges written into a Univer that holds the sheet without them is one addition, not one per operation of the diff', { timeout: 600_000 }, () => {
        const target = manySmall();
        const bare = bookOf(104857, 2, []);
        const { h, ed } = client(bare);
        const n = counted(h, () => ed.load(cloneBook(target)));
        // the diff has eleven merges.add of at most 10 000 rectangles (02 MAX_RECTS_PER_OP): before, eleven additions
        expect([n.adds, n.builds, showsModel(h, ed)]).toEqual([1, 1, true]);
    });
});
