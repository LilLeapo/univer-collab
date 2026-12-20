/**
 * Regressions for first-round review findings about the Univer adapters that the random differential tests
 * cannot reach or cannot see: a state Univer shows differently although `readBook` reads it alike (R1P-20),
 * a command whose effect arrives later in idle time (R1P-2), and shared formulas (R1P-22).
 *
 * Requirements of spec 04 checked here: REQ-AD2, REQ-AD7, REQ-AD34 (R1P-2), REQ-AD35, REQ-AD44 (R1P-20), REQ-AD50, REQ-AD57.
 */
import type { Book, Op } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, emptyBook, emptySheet } from '@univer-collab/ot';
import { CopySheetCommand, InsertRowByRangeCommand, MoveRangeCommand, RemoveRowByRangeCommand, SetRangeValuesCommand, SetRangeValuesMutation, SheetLazyExecuteScheduleService } from '@univerjs/sheets';
import { engineSettled, headless, type Headless, headlessFromData } from '../../testkit/src/headless';
import { applyToUniver, Capture, readBook, UniverEditor, worksheetOf } from '../src/index';

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};

function oneSheet(rows = 20, cols = 8): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const s = emptySheet();
    s.rowCount = rows;
    s.colCount = cols;
    s.props.name = 'S1';
    b.sheets.set('s1', s);
    b.order.push('s1');
    return b;
}

/** Wait until the formula engines of this test's Univers are idle (`engineSettled`), not for a number of milliseconds (R6A-B6, QA4). */
const calm = async (): Promise<void> => {
    expect(await engineSettled(open), 'the formula engines came to rest').toBe(true);
};

describe('R1P-20: removing a row or column property really removes it in Univer', () => {
    it('a row whose height is taken back gets the default height again, not zero', () => {
        const b = oneSheet();
        b.sheets.get('s1')!.rows.set(7, { h: 50, hd: 1, custom: { a: 1 } });
        b.sheets.get('s1')!.cols.set(2, { w: 200, hd: 1 });
        const h = headless(b);
        open.push(h);
        const ws = worksheetOf(h, 's1')!;
        const defaults = { height: ws.getRowManager().getRowHeight(3), width: ws.getColumnManager().getColumnWidth(5) };
        expect(ws.getRowManager().getRowHeight(7)).toBe(50);
        const model = readBook(h);
        const ops: Op[] = [
            { t: 'rows.set', sheet: 's1', rows: { 7: { h: null, custom: null, hd: null } } },
            { t: 'cols.set', sheet: 's1', cols: { 2: { w: null, hd: null } } },
        ];
        for (const op of ops) {
            applyOp(model, op);
            applyToUniver(h, model, op);
        }
        expect(state(readBook(h))).toBe(state(model));
        // what the user sees, which `readBook` cannot tell apart from a stored null
        expect(ws.getRowManager().getRowHeight(7)).toBe(defaults.height);
        expect(ws.getColumnManager().getColumnWidth(2)).toBe(defaults.width);
        const row = ws.getRowManager().getRowData()[7] as Record<string, unknown> | undefined;
        const col = ws.getColumnManager().getColumnData()[2] as Record<string, unknown> | undefined;
        for (const [what, data] of [['row', row], ['column', col]] as const) {
            for (const [k, val] of Object.entries(data ?? {})) expect(val, `${what} key ${k} must not be stored as null`).not.toBeNull();
        }
    });

    it('a partial change keeps the other properties and replaces only what it names', () => {
        const b = oneSheet();
        b.sheets.get('s1')!.rows.set(4, { h: 40, hd: 1 });
        const h = headless(b);
        open.push(h);
        const model = readBook(h);
        const op: Op = { t: 'rows.set', sheet: 's1', rows: { 4: { h: 60, hd: null } } };
        applyOp(model, op);
        applyToUniver(h, model, op);
        const ws = worksheetOf(h, 's1')!;
        expect(ws.getRowManager().getRowHeight(4)).toBe(60);
        expect(ws.getRowVisible(4)).toBe(true);
        expect(state(readBook(h))).toBe(state(model));
    });
});

describe('R1P-2: copying a large sheet, whose cells arrive in idle time, reaches the other replicas whole', () => {
    it('7000 cells: after the author settles, a replica fed only the captured operations is identical', async () => {
        const b = oneSheet(1000, 10);
        const s = b.sheets.get('s1')!;
        for (let r = 0; r < 700; r++) {
            const row = new Map();
            for (let c = 0; c < 10; c++) row.set(c, { c: { v: r * 10 + c, t: 2 }, ...(c === 0 ? { s: { bl: 1 } } : {}) });
            s.cells.set(r, row);
        }
        const author = headless(b);
        const replica = headless(b);
        open.push(author, replica);
        const capture = new Capture(author, readBook(author));
        capture.start();
        const editor = new UniverEditor(replica);
        expect(await author.commands.executeCommand(CopySheetCommand.id, { unitId: 'wb', subUnitId: 's1' })).toBe(true);
        // the copy's cells arrive in idle time (Univer's lazy scheduler, a 16 ms timer under Node): flush until it has
        // nothing left and capture nothing to flush, waiting for its timer rather than for a number of milliseconds (R6A-B6)
        const lazy = author.univer.__getInjector().get(SheetLazyExecuteScheduleService);
        let batches = 0;
        for (let i = 0; i < 400; i++) {
            const ops = capture.flush();
            if (ops.length) {
                batches++;
                editor.apply(ops);
            }
            if (!lazy.hasPendingTasks() && !capture.dirty) break;
            await new Promise<void>((r) => setTimeout(r, 0));
        }
        const a = readBook(author);
        const copy = a.order.find((id) => id !== 's1')!;
        let cells = 0;
        for (const row of a.sheets.get(copy)!.cells.values()) cells += row.size;
        expect(cells, 'the author holds the whole copy').toBe(7000);
        expect(capture.dirty, 'nothing is left to flush').toBe(false);
        expect(state(capture.model), 'the shadow follows Univer').toBe(state(a));
        expect(state(readBook(replica)), 'the replica has every cell').toBe(state(a));
        expect(batches).toBeGreaterThan(0);
        editor.dispose();
    }, 60_000);
});

describe('R1P-22 / LIM-5: shared formulas survive capture and apply', () => {
    const data = () => ({
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {},
        sheets: {
            s1: {
                id: 's1', name: 'S1', rowCount: 12, columnCount: 6,
                cellData: {
                    0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1', si: 'sf1' } },
                    1: { 0: { v: 2, t: 2 }, 1: { si: 'sf1' } },
                    2: { 0: { v: 3, t: 2 }, 1: { si: 'sf1' } },
                    3: { 0: { v: 4, t: 2 }, 1: { si: 'sf1' } },
                },
            },
        },
    });
    const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
    const cases: [string, string, object][] = [
        ['the anchor is overwritten', SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 1, 1), value: { v: 99 } }],
        ['a follower is overwritten', SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(2, 2, 1, 1), value: { v: 99 } }],
        ['a follower is styled', SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(2, 2, 1, 1), value: { s: { bl: 1 } } }],
        ['the anchor row is removed', RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) }],
        ['a follower row is removed', RemoveRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(2, 2, 0, 5) }],
        ['a row is inserted between them', InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(2, 2, 0, 5), direction: 0 }],
        ['the anchor is moved away', MoveRangeCommand.id, { fromRange: range(0, 0, 1, 1), toRange: range(6, 6, 3, 3) }],
        ['a follower is moved away', MoveRangeCommand.id, { fromRange: range(2, 2, 1, 1), toRange: range(6, 6, 3, 3) }],
    ];
    for (const [name, id, params] of cases) {
        it(`${name}: both Univers agree, the shadow agrees, and the replica has nothing to send`, async () => {
            const author = headlessFromData(data() as never, { formula: true });
            const replica = headlessFromData(data() as never, { formula: true });
            open.push(author, replica);
            await calm();
            const capture = new Capture(author, readBook(author));
            capture.start();
            const editor = new UniverEditor(replica);
            expect(editor.flush(), 'loading produced nothing to send').toEqual([]);
            expect(await author.commands.executeCommand(id, params)).toBe(true);
            await calm();
            const ops = capture.flush();
            expect(ops.length).toBeGreaterThan(0);
            expect(editor.flush()).toEqual([]);
            editor.apply(ops);
            await calm();
            expect(editor.flush(), 'no echo from the replica').toEqual([]);
            const a = state(readBook(author));
            expect(state(readBook(replica))).toBe(a);
            expect(state(capture.model)).toBe(a);
            expect(state(editor.model)).toBe(a);
            editor.dispose();
        });
    }
});

describe('the adapters notice when Univer does not follow the model (REQ-AD7)', () => {
    it('apply: a cell that Univer holds differently from the model after the write is reported', () => {
        const h = headless(oneSheet());
        open.push(h);
        const model = readBook(h);
        // a model state that is not in normal form (no operation can produce it): Univer cannot hold it as it is
        model.sheets.get('s1')!.cells.set(0, new Map([[0, { c: { v: '12', t: 2 } }]]));
        const op = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: '12', t: 2 } } } } } as Op;
        expect(() => applyToUniver(h, model, op)).toThrow(/differs from the model after the write/);
    });

    it('apply: a side effect in Univer while remote operations are written is reported, not sent back as a local edit', () => {
        const h = headless(oneSheet());
        open.push(h);
        const editor = new UniverEditor(h);
        // something in Univer reacts to a remote write with a write of its own, marked as Univer marks its own side effects
        // (`onlyLocal`, ASM-AD30); one without such an option is refused before it runs since round 15 (next test)
        const sub = h.commands.onMutationExecutedForCollab((info) => {
            const cells = (info.params as { cellValue?: Record<string, unknown> } | undefined)?.cellValue;
            if (info.id === SetRangeValuesMutation.id && cells && '2' in cells) {
                h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 9: { 0: { v: 'side effect', t: 1 } } } }, { onlyLocal: true });
            }
        });
        const remote: Op = { t: 'cells.set', sheet: 's1', cells: { 2: { 0: { c: { v: 'remote', t: 1 } } } } };
        let thrown: unknown;
        try {
            editor.apply([remote]);
        } catch (e) {
            thrown = e;
        }
        sub.dispose();
        expect((thrown as Error | undefined)?.message).toMatch(/Univer differs from the model after applying remote operations/);
        editor.dispose();
    });

    it('apply: the application\'s own write in reaction to a remote write is refused before it runs and reported, not sent (REQ-AD167)', async () => {
        const h = headless(oneSheet());
        open.push(h);
        const reasons: string[] = [];
        const editor = new UniverEditor(h, { onRefused: (r) => void reasons.push(r.reason) });
        let result: unknown;
        const sub = h.commands.onMutationExecutedForCollab((info) => {
            const cells = (info.params as { cellValue?: Record<string, unknown> } | undefined)?.cellValue;
            if (info.id === SetRangeValuesMutation.id && cells && '2' in cells) {
                result = h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 9: { 0: { v: 'side effect', t: 1 } } } });
            }
        });
        const remote: Op = { t: 'cells.set', sheet: 's1', cells: { 2: { 0: { c: { v: 'remote', t: 1 } } } } };
        expect(() => editor.apply([remote])).not.toThrow();
        sub.dispose();
        await Promise.resolve();
        expect([result, reasons.length, editor.flush(), state(readBook(h)) === state(editor.model)]).toEqual([false, 1, [], true]);
        editor.dispose();
    });

    it('apply: remote operations may not be applied over local changes that were not flushed', () => {
        const h = headless(oneSheet());
        open.push(h);
        const editor = new UniverEditor(h);
        h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { v: 'local' } });
        const remote: Op = { t: 'cells.set', sheet: 's1', cells: { 2: { 0: { c: { v: 'remote', t: 1 } } } } };
        expect(() => editor.apply([remote])).toThrow(/must be flushed/);
        expect(editor.flush()).toHaveLength(1);
        editor.apply([remote]);
        expect(editor.flush()).toEqual([]);
        editor.dispose();
    });

    it('load: a target that Univer cannot show as it is (not in normal form) is reported', () => {
        const h = headless(oneSheet());
        open.push(h);
        const editor = new UniverEditor(h);
        const odd = cloneBook(readBook(h));
        delete odd.props.name; // Univer always has a workbook name, if only an empty one
        expect(() => editor.load(odd)).toThrow(/Univer does not show the loaded state/);
        editor.dispose();
    });
});

describe('REQ-C4 / LIM-3: the local undo history is forgotten when remote changes make it unsafe to replay', () => {
    const cellOp: Op = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } };
    const rowOp: Op = { t: 'rows.insert', sheet: 's1', at: 0, n: 1 };
    const mergeOp: Op = { t: 'merges.add', sheet: 's1', rects: [{ r0: 3, r1: 4, c0: 0, c1: 1 }] };
    const cases: ['structure' | 'any' | 'never' | undefined, Op, number][] = [
        [undefined, cellOp, 0], [undefined, rowOp, 1], [undefined, mergeOp, 1],
        ['structure', { t: 'sheet.set', sheet: 's1', props: { tabColor: 'red' } }, 0], ['structure', { t: 'rows.set', sheet: 's1', rows: { 1: { h: 30 } } }, 0],
        ['any', cellOp, 1], ['never', rowOp, 0],
    ];
    for (const [mode, op, want] of cases) {
        it(`mode ${mode ?? 'default'}: ${op.t} ${want ? 'clears' : 'keeps'} the history`, () => {
            const h = headless(oneSheet());
            open.push(h);
            let cleared = 0;
            const editor = new UniverEditor(h, { ...(mode ? { undo: mode } : {}), clearUndo: () => cleared++ });
            editor.apply([op]);
            expect(cleared).toBe(want);
            editor.apply([]);
            expect(cleared).toBe(want);
            editor.dispose();
        });
    }

    it('loading a state always clears it', () => {
        const h = headless(oneSheet());
        open.push(h);
        let cleared = 0;
        const editor = new UniverEditor(h, { undo: 'never', clearUndo: () => cleared++ });
        editor.load(readBook(h));
        expect(cleared).toBe(1);
        editor.dispose();
    });
});
