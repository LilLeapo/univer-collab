/**
 * The area rule (the area triage of the adapters, docs/reviews/2026-12-14-area-triage-adapters.md): a formula whose text
 * names more than 2^22 cells (`MAX_AREA_CELLS`), summed over its references, is held back as the shapes of REQ-AD144 are
 * (REQ-AD182). A whole column counts the rows its sheet has now, a whole row the columns, a three-dimensional reference
 * each sheet it spans in the workbook's order now with its own counts; when the counts or the order change, the
 * formulas are judged again, both ways, on every client (REQ-AD183). A held formula is not computed and shows nothing;
 * its text stays in the model and is synchronised as before.
 *
 * The verdicts of the rule are read on `killing` and on the read of a Univer with no engine (`hideKept`): no engine is
 * fed a form over the bound by these tests, and a form at the bound only there. The tests of two clients let the
 * engine compute only small areas (some tens of thousands of cells); what they hold back is over the bound by little.
 * Each test was run first on the code before the rule (`UC_ORIG=client`, the fix's own configuration, in a process
 * under a heap cap with a watcher of its own pid: the old code computes those forms); the failing lines are in the record.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { UniverInstanceType, type Workbook } from '@univerjs/core';
import { InsertColCommand, InsertRowCommand, InsertSheetCommand, RemoveColCommand, RemoveRowCommand, RemoveSheetCommand, SetRangeValuesCommand, SetWorksheetColumnCountCommand, SetWorksheetNameCommand, SetWorksheetOrderCommand, SetWorksheetRowCountCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { AREA_PALETTE, argumentLists, engineFunctionNames, SCAN_SHEETS } from '../../testkit/src/killer-scan';
import { cellToken, shownDiff, shownState } from '../../testkit/src/shown';
import { readBook, UniverEditor } from '../src/index';
import * as kept from '../src/univer/kept';
import { heldSheets, hideKept, killing } from '../src/univer/kept';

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

/** The bound, written out: the code before the rule has no `MAX_AREA_CELLS`. */
const BOUND = 4194304;

/**
 * The extents `killing` takes (REQ-AD182), made here as `extents` makes them (the code before the rule has none: it
 * reads no area, and the verdicts below fail on it at their own lines).
 */
function book(...sheets: Array<[name: string, rows: number, cols: number]>): { sheets: Array<{ id: string; name: string; rows: number; cols: number }>; at: Map<string, number> } {
    const list = sheets.map(([name, rows, cols], i) => ({ id: `s${i}`, name: name.toLocaleLowerCase(), rows, cols }));
    return { sheets: list, at: new Map(list.map((s, i) => [s.name, i])) };
}

/** The forms of `forms` the rule holds back, on the sheets of `b`, each on the first sheet (`here` 0). */
function heldOf(forms: readonly string[], b: ReturnType<typeof book>, here = 0): string[] {
    const names = heldSheets(b.sheets.map((s) => s.name));
    return forms.filter((f) => killing(f, names, b as never, here));
}

// ---------------------------------------------------------------------------------------------------------------
// the rule on the text

describe('REQ-AD182: the user\'s examples [ASM-AD135, LIM-AD59, LIM-205]', () => {
    it('a whole sheet is held back, by its corners or by its columns; a three-dimensional whole sheet too', () => {
        const b = book(['Out', 100, 26], ['Tab1', 1048576, 16384], ['Tab2', 1048576, 16384]);
        const forms = ['=SUM(Tab1!A1:XFD1048576)', '=SUM(Tab1!A:XFD)', '=SUM(Tab1!1:1048576)', '=SUM(Tab1:Tab2!A1:XFD1048576)', '=SUM(Tab1:Tab2!A:XFD)', '=COUNTA(Tab1!A1:XFD1048576)'];
        expect(heldOf(forms, b)).toEqual(forms);
    });

    it('`=SUM(Jan:Dec!B:B)` on twelve sheets of ordinary size is let through, and computed (below); on twelve sheets of a million rows it is held', () => {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const ordinary = book(['Out', 100, 26], ...months.map((m) => [m, 1000, 26] as [string, number, number]));
        const large = book(['Out', 100, 26], ...months.map((m) => [m, 100000, 26] as [string, number, number]));
        const full = book(['Out', 100, 26], ...months.map((m) => [m, 1048576, 26] as [string, number, number]));
        const forms = ['=SUM(Jan:Dec!B:B)', '=SUM(Jan:Dec!B2:B1000)', '=SUM(Jan:Jun!B:B)+SUM(Jul:Dec!B:B)'];
        expect([heldOf(forms, ordinary), heldOf(forms, large), heldOf(forms, full)]).toEqual([[], [], ['=SUM(Jan:Dec!B:B)', '=SUM(Jan:Jun!B:B)+SUM(Jul:Dec!B:B)']]);
    });
});

describe('REQ-AD182: at the bound and around it, summed over the references [ASM-AD135, ASM-AD136, LIM-AD58, LIM-AD62, LIM-213]', () => {
    const b = book(['Out', 100, 26], ['Tab1', 1048576, 16384], ['Tab2', 1048576, 16384], ['Tab3', 1000, 26], ['Tab4', 1048576, 26]);

    it('a range written out: 2^22 cells let through, one row or one column more held, in any shape', () => {
        const at = ['=SUM(A1:BL65536)', '=SUM(Tab1!A1:D1048576)', '=SUM(Tab1!A1:XFD256)', '=SUM($A$1:$BL$65536)', '=SUM(BL65536:A1)', '=SUM(Tab1!A1 : Tab1!D1048576)'];
        const over = ['=SUM(A1:BL65537)', '=SUM(A1:BM65536)', '=SUM(Tab1!A1:E1048576)', '=SUM(Tab1!A1:XFD257)', '=SUM($A$1:$BL$65537)', '=SUM(Tab1!A1 : Tab1!E1048576)'];
        expect([heldOf(at, b), heldOf(over, b)]).toEqual([[], over]);
    });

    it('the references of one formula are summed: two of 2^21 let through, one cell more held; the same range twice counts twice', () => {
        const at = ['=SUM(A1:AF65536,AG1:BL65536)', '=SUM(A1:AF65536)+SUM(A1:AF65536)', '=SUM(Tab1!A:B)+SUM(Tab2!C:D)', '=A1:AF65536 AG1:BL65536'];
        const over = ['=SUM(A1:AF65536,AG1:BL65537)', '=SUM(A1:AF65536)+SUM(A1:AF65536)+SUM(Z1:Z2)', '=SUM(Tab1!A:B)+SUM(Tab2!C:E)', '=A1:AF65536 AG1:BM65536'];
        expect([heldOf(at, b), heldOf(over, b)]).toEqual([[], over]);
    });

    it('a whole column counts the rows of its sheet now, a whole row its columns: on each sheet its own', () => {
        const at = ['=SUM(Tab1!A:D)', '=SUM(Tab1!1:256)', '=SUM(Tab3!A:Z)', '=SUM(Tab4!A:D)', '=SUM(Tab3!1:1000)', '=SUM(A:A)'];
        // Tab3 has 1 000 rows and 26 columns: its whole rows are 26 columns wide, its columns as written (`A:XFD` is
        // 16 384 of them, 16 384 000 cells: the engine reads them all, the record's colsmall probe)
        const over = ['=SUM(Tab1!A:E)', '=SUM(Tab1!1:257)', '=SUM(Tab4!A:E)', '=SUM(Tab1!A:A,Tab2!A:A,Tab4!A:A,Tab4!B:B,Tab3!A1:A2)', '=SUM(Tab2!$A:$E)', '=SUM(Tab2!$1:$257)', '=SUM(Tab3!A:XFD)'];
        expect([heldOf(at, b), heldOf(over, b)]).toEqual([[], over]);
        // the same text on a sheet of another size (`here`): `=SUM(A:Z)` is 27 262 976 cells on Tab1, 26 000 on Tab3
        expect([killing('=SUM(A:Z)', heldSheets(b.sheets.map((s) => s.name)), b as never, 1), killing('=SUM(A:Z)', heldSheets(b.sheets.map((s) => s.name)), b as never, 3)]).toEqual([true, false]);
    });

    it('a three-dimensional reference counts each sheet from the first to the last in the order now, each with its own counts', () => {
        const at = ['=SUM(Tab1:Tab4!A1:A1048576)', '=SUM(Tab3:Tab4!A:C)', '=SUM(Tab4:Tab3!A:C)', '=SUM(Tab2:Tab3!A1:B1048576)'];
        // Tab1:Tab4 is four sheets; Tab3 holds 1 000 rows, Tab4 a million, so `Tab3:Tab4!A:D` is 4 000 + 4 194 304
        const over = ['=SUM(Tab1:Tab4!A1:B524289)', '=SUM(Tab3:Tab4!A:D)', '=SUM(Out:Tab4!A1:A1048576)', '=SUM(Tab1:Tab2!A1:XFD1048576)', '=SUM(tab1:TAB4!A1:B524289)'];
        expect([heldOf(at, b), heldOf(over, b)]).toEqual([[], over]);
    });

    it('the quick look and the full reading count alike (a formula that names a sheet, or a long one, is read in full)', () => {
        const pad = `+${'0+'.repeat(800)}0`;
        const pairs = [['=SUM(A1:BL65536)', '=SUM(Out!A1:BL65536)'], ['=SUM(A1:BL65537)', '=SUM(Out!A1:BL65537)'], ['=SUM(A:A)', `=SUM(A:A)${pad}`], ['=SUM(A1:BL65537)', `=SUM(A1:BL65537)${pad}`]];
        const names = heldSheets(b.sheets.map((s) => s.name));
        const rows = pairs.map(([quick, full]) => [killing(quick!, names, b as never), killing(full!, names, b as never)]);
        expect(rows).toEqual([[false, false], [true, true], [false, false], [true, true]]);
    });

    it('what is counted: every reference, whatever reads it; a range of three operands by their bounding box; one cell and computed sizes nothing (LIM-AD58, LIM-AD59; a literal text of `INDIRECT` is read, REQ-AD189, LIM-AD64)', () => {
        // functions that do not read the cells of their reference are counted too (the over-keeping of LIM-AD58)
        // and since round 17 the literal text of `INDIRECT` is read as the engine reads it (REQ-AD189)
        const over = ['=ISREF(Tab1!A1:E1048576)', '=ROWS(Tab1!A1:E1048576)', '=COLUMNS(Tab1!A:E)', '=AREAS(Tab1!A:E)', '=INDEX(Tab1!A:E,1,1)', '=OFFSET(Tab1!A1:E1048576,0,0,1,1)', '=A1:A1048576:BL1', '=Tab1!A1:E1048576 Tab1!A1:A2', '=SUM(INDIRECT("Tab1!A1:XFD1048576"))'];
        // computed sizes are not read (LIM-AD59; a text made at run time, LIM-AD64), nor is one cell
        const not = ['=SUM(INDIRECT("Tab1!A1:"&"XFD1048576"))', '=SUM(OFFSET(A1,0,0,1048576,16384))', '=SUM(MAKEARRAY(5000,5000,LAMBDA(r,c,r+c)))', '=SUM(INDEX(Tab1!A1:A2,1):Tab1!B5)', `=SUM(${Array.from({ length: 300 }, (_, i) => `A${i + 1}`).join(',')})`];
        expect([heldOf(over, b), heldOf(not, b)]).toEqual([over, []]);
    });

    it('the bound and the extents as the code has them', () => {
        expect(kept.MAX_AREA_CELLS).toBe(BOUND);
        const e = kept.extents([{ id: 'a', name: 'Tab1', rows: 10, cols: 2 }, { id: 'b', name: 'TAB2', rows: 3, cols: 4 }]);
        expect([e.sheets.map((s) => [s.id, s.name, s.rows, s.cols]), [...e.at]]).toEqual([[['a', 'tab1', 10, 2], ['b', 'tab2', 3, 4]], [['tab1', 0], ['tab2', 1]]]);
        killing('=SUM(Tab1!A:B)+SUM(B1:C3)', heldSheets(['Tab1', 'Tab2']), e);
        expect(kept.lastArea()).toEqual({ cells: 26, sized: true });
        killing('=SUM(B1:C3)', heldSheets(['Tab1', 'Tab2']), e);
        expect(kept.lastArea()).toEqual({ cells: 6, sized: false });
    });
});

describe('REQ-AD182: the area forms in every function and every place (`AREA_PALETTE` of the killer scan) [REQ-AD184, LIM-AD58]', () => {
    // the scan workbook's extents (`scanExtents()`), written out: Tab1 16 x 8, Tab2 12 x 6
    const scan = { sheets: [{ id: 's1', name: 'tab1', rows: 16, cols: 8 }, { id: 's2', name: 'tab2', rows: 12, cols: 6 }], at: new Map([['tab1', 0], ['tab2', 1]]) };

    it('each function of the engine, with each area form as its only argument, in either of two places, and beside other arguments, is held; so is each form in `LOOKUP`\'s vectors and in the calls that return a reference', () => {
        const lists = argumentLists(AREA_PALETTE, 2).filter((a) => a !== '');
        const formulas = engineFunctionNames().flatMap((fn) => lists.map((a) => `=${fn}(${a})`));
        for (const x of AREA_PALETTE) formulas.push(`=LOOKUP(2,${x},5)`, `=LOOKUP(2,A1:A3,${x})`, `=INDEX(${x},1,1)`, `=LET(v,${x},SUM(v))`, `=LAMBDA(v,SUM(v))(${x})`, `=-(${x})`, `=${x}`);
        const free = formulas.filter((f) => !killing(f, SCAN_SHEETS, scan as never));
        expect([formulas.length > 50000, free.slice(0, 10)]).toEqual([true, []]);
    });

    it('the forms of the palette are over the bound on the scan workbook, and one row or column fewer is not (where the form has a bound to step back from)', () => {
        const at = ['A1:BL65536', 'A1:BL65536', '$A$1:$BL$65536', '1:524288', '(A1:AF65536,AG1:BL65536)', 'A1:AF65536 AG1:BL65536', 'A1:B2:BL65536', 'Tab2!A1:Tab2!BL65536'];
        const over = ['A1:BL65537', 'A1:BM65536', '$A$1:$BL$65537', '1:524289', '(A1:AF65536,AG1:BL65537)', 'A1:AF65536 AG1:BL65537', 'A1:B2:BL65537', 'Tab2!A1:Tab2!BL65537'];
        const held = (x: string) => killing(`=SUM(${x})`, SCAN_SHEETS, scan as never);
        expect([at.filter(held), over.filter((x) => !held(x)), over.every((x) => AREA_PALETTE.includes(x))]).toEqual([[], [], true]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// the read of a Univer: no engine here, the forms at the bound and over it

/** A workbook: `out` (Out, 10 x 6) with `forms` in column A, and the sheets given (no values). */
function formsBook(forms: readonly string[], ...sheets: Array<[id: string, name: string, rows: number, cols: number]>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    forms.forEach((f, i) => (d[i] = { 0: { f } }));
    b.sheets.set('out', extractSheet({ name: 'Out', rowCount: Math.max(10, forms.length), columnCount: 6, cellData: d } as never));
    b.order.push('out');
    for (const [id, name, rows, cols] of sheets) {
        b.sheets.set(id, extractSheet({ name, rowCount: rows, columnCount: cols } as never));
        b.order.push(id);
    }
    return b;
}

function outCells(h: Headless): Array<Record<string, unknown> | undefined> {
    const ws = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('out')!;
    const out: Array<Record<string, unknown> | undefined> = [];
    ws.getCellMatrix().forValue((r, c, v) => {
        if (c === 0) out[r] = v as Record<string, unknown>;
    });
    return out;
}

describe('REQ-AD182: the read at a calculation\'s start holds back by the extents Univer holds [REQ-AD144, ASM-AD135]', () => {
    it('the forms over the bound are taken off for the read, those at it are not, and all are back after it', () => {
        const forms = ['=SUM(Tab1!A:D)', '=SUM(Tab1!A:E)', '=SUM(A1:BL65536)', '=SUM(A1:BL65537)', '=SUM(Wide!1:256)', '=SUM(Wide!1:257)', '=SUM(Tab1:Tab4!A1:A1048576)', '=SUM(Tab1:Tab4!A1:B524289)', '=SUM(Tab1:Tab4!A:A)', '=SUM(Tab1:Tab2!A:B)', '=SUM(Tab2:Tab4!A:B)'];
        const b = formsBook(forms, ['s1', 'Tab1', 1048576, 26], ['s2', 'Tab2', 1048576, 26], ['s3', 'Tab3', 1, 1], ['s4', 'Tab4', 1048576, 26], ['w', 'Wide', 300, 16384]);
        const h = headless(b, { formula: false });
        open.push(h);
        const cells = outCells(h);
        const back = hideKept(h);
        const taken = forms.filter((_f, i) => cells[i]!.f === undefined);
        back?.();
        // Tab1:Tab4 spans Tab1, Tab2, Tab3 (one row) and Tab4: 4 x 2^20 for A1:A1048576, 3 x 2^20 + 1 for the whole column
        // A, 2^22 + 2 for Tab2:Tab4!A:B
        expect(taken).toEqual(['=SUM(Tab1!A:E)', '=SUM(A1:BL65537)', '=SUM(Wide!1:257)', '=SUM(Tab1:Tab4!A1:B524289)', '=SUM(Tab2:Tab4!A:B)']);
        expect(outCells(h).map((x) => x!.f)).toEqual(forms);
    });

    it('a sheet grown, moved or renamed: the next read judges with the extents of then (`Judged` asks for a full calculation when a verdict changes)', () => {
        const forms = ['=SUM(Tab1!A:Z)', '=SUM(Tab2:Tab3!A:Z)', '=SUM(Tab2:Tab4!A:Z)'];
        const b = formsBook(forms, ['s1', 'Tab1', 1000, 26], ['s2', 'Tab2', 1000, 26], ['s3', 'Tab3', 1000, 26], ['big', 'Big', 170000, 26]);
        const h = headless(b, { formula: false });
        open.push(h);
        const takenNow = (): string[] => {
            const cells = outCells(h);
            const back = hideKept(h, judged);
            const out = forms.filter((_f, i) => cells[i]!.f === undefined);
            back?.();
            return out;
        };
        const judged = new kept.Judged();
        const base = { unitId: h.unitId };
        // Tab4 is no sheet: shape 3 holds the third
        expect(takenNow()).toEqual(['=SUM(Tab2:Tab4!A:Z)']);
        expect(judged.changed(h)).toBe(false);
        h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { ...base, subUnitId: 's1', rowCount: 170000 });
        expect(judged.changed(h)).toBe(true);
        // asked: none again until the next read
        expect(judged.changed(h)).toBe(false);
        expect(takenNow()).toEqual(['=SUM(Tab1!A:Z)', '=SUM(Tab2:Tab4!A:Z)']);
        h.commands.syncExecuteCommand(SetWorksheetOrderCommand.id, { ...base, subUnitId: 'big', order: 3 });
        expect(judged.changed(h)).toBe(true);
        expect(takenNow()).toEqual(['=SUM(Tab1!A:Z)', '=SUM(Tab2:Tab3!A:Z)', '=SUM(Tab2:Tab4!A:Z)']);
        // the big sheet renamed Tab4: `Tab2:Tab4` names it (Tab2 and it, side by side), and is held by the area now
        h.commands.syncExecuteCommand(SetWorksheetNameCommand.id, { ...base, subUnitId: 'big', name: 'Tab4' });
        expect(takenNow()).toEqual(['=SUM(Tab1!A:Z)', '=SUM(Tab2:Tab3!A:Z)', '=SUM(Tab2:Tab4!A:Z)']);
        h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { ...base, subUnitId: 's1', rowCount: 1000 });
        h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { ...base, subUnitId: 'big', rowCount: 1000 });
        expect(judged.changed(h)).toBe(true);
        expect(takenNow()).toEqual([]);
        // a change that changes no verdict asks for nothing
        h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { ...base, subUnitId: 's1', rowCount: 2000 });
        expect(judged.changed(h)).toBe(false);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// two clients: judged again on every client, both ways

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/**
 * Out (`out`, 10 x 6): A1 the formula, B1 `=A1+1` (a reader of it); the sheets given, each with 1, 2, 3 in A1:A3, in
 * that order after Out.
 */
function twoBook(formula: string, ...sheets: Array<[id: string, name: string, rows: number, cols: number]>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('out', extractSheet({ name: 'Out', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: formula }, 1: { f: '=A1+1' } } } } as never));
    b.order.push('out');
    for (const [id, name, rows, cols] of sheets) {
        b.sheets.set(id, extractSheet({ name, rowCount: rows, columnCount: cols, cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } } } as never));
        b.order.push(id);
    }
    return b;
}

function joiner(b: Book, name: string, opts: UniverEditorOptions = {}): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(b));
    return { h, ed, name };
}

function pass(from: Side, ...to: Side[]): number {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops.length;
}

/** What Out!A1 and Out!B1 show on each side (`''` for nothing), and the differences between the sides. */
async function seen(...sides: Side[]): Promise<{ shown: string[][]; diff: string[]; asModel: string[]; rest: boolean }> {
    const rest = await engineSettled(sides.map((s) => s.h));
    const shown = sides.map((s) => {
        const ws = s.h.instances.getUnit<Workbook>(s.h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('out')!;
        return [cellToken(ws, 0, 0), cellToken(ws, 0, 1)];
    });
    const diff: string[] = [];
    for (const s of sides.slice(1)) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), 8)) diff.push(`${sides[0]!.name}~${s.name} ${d}`);
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) diff.push('digests differ');
    // the held formula's text is in Univer and in the model alike (no data lost)
    const asModel = sides.filter((s) => digestBook(readBook(s.h)) !== digestBook(s.ed.model)).map((s) => `${s.name}: Univer is not its model`);
    return { shown, diff, asModel, rest };
}

const HELD = ['', 'n:1|2'];
const cmd = (s: Side, id: string, params: Record<string, unknown>) => s.h.commands.executeCommand(id, { unitId: s.h.unitId, ...params });
const rowsOf = (r0: number, r1: number) => ({ startRow: r0, endRow: r1, startColumn: 0, endColumn: 25, rangeType: 1 });
const colsOf = (c0: number, c1: number, rows: number) => ({ startRow: 0, endRow: rows - 1, startColumn: c0, endColumn: c1, rangeType: 2 });

describe('REQ-AD183: whole columns and rows on a sheet that grows past the bound and shrinks back, on both clients [REQ-AD182, ASM-AD137, LIM-213]', () => {
    // A local removal of a large block costs the engine of 1.6.3 heap by the cell of the block (the record's colrm probe,
    // LIM-AD63, LIM-214): the sheets here are kept small where a client removes, and the area is the formula's columns or
    // rows as written, by the sheet's rows or columns now
    const done = { shown: [['n:6|2', 'n:7|2'], ['n:6|2', 'n:7|2']], diff: [], asModel: [], rest: true };
    const held = { shown: [HELD, HELD], diff: [], asModel: [], rest: true };

    it('whole columns: the row count set, rows removed, rows inserted, the count set back: held and computed in turn, alike on both', async () => {
        // `=SUM(Tab1!A:XFD)`: 163 840 cells on 10 rows; over the bound past 256 rows (4 915 200 on 300, 4 259 840 on 260)
        const b = twoBook('=SUM(Tab1!A:XFD)', ['s1', 'Tab1', 10, 26]);
        const A = joiner(b, 'A');
        const B = joiner(b, 'B');
        const log: unknown[] = [await seen(A, B)];
        await cmd(A, SetWorksheetRowCountCommand.id, { subUnitId: 's1', rowCount: 300 });
        pass(A, B);
        log.push(await seen(A, B));
        await cmd(B, RemoveRowCommand.id, { subUnitId: 's1', range: rowsOf(10, 299) });
        pass(B, A);
        log.push(await seen(A, B));
        await cmd(A, InsertRowCommand.id, { subUnitId: 's1', range: rowsOf(5, 254), direction: 0, cellValue: {} });
        pass(A, B);
        log.push(await seen(A, B));
        await cmd(B, SetWorksheetRowCountCommand.id, { subUnitId: 's1', rowCount: 10 });
        pass(B, A);
        log.push(await seen(A, B));
        expect(log).toEqual([done, held, done, held, done]);
    });

    it('whole rows: columns inserted past the bound and removed again, the column count set and set back', async () => {
        // `=SUM(Tab1!1:257)` on a sheet of 3 rows: 6 682 cells on 26 columns, 4 210 688 on 16 384 (the bound is at 16 320)
        const b = twoBook('=SUM(Tab1!1:257)', ['s1', 'Tab1', 3, 26]);
        const A = joiner(b, 'A');
        const B = joiner(b, 'B');
        const log: unknown[] = [await seen(A, B)];
        await cmd(A, InsertColCommand.id, { subUnitId: 's1', range: colsOf(10, 16367, 3), direction: 1, cellValue: {} });
        pass(A, B);
        log.push(await seen(A, B));
        await cmd(B, RemoveColCommand.id, { subUnitId: 's1', range: colsOf(10, 16367, 3) });
        pass(B, A);
        log.push(await seen(A, B));
        await cmd(B, SetWorksheetColumnCountCommand.id, { subUnitId: 's1', columnCount: 16384 });
        pass(B, A);
        log.push(await seen(A, B));
        await cmd(A, SetWorksheetColumnCountCommand.id, { subUnitId: 's1', columnCount: 26 });
        pass(A, B);
        log.push(await seen(A, B));
        expect(log).toEqual([done, held, done, held, done]);
    });

    it('rows inserted inside a range written out: its text grows past the bound, and back', async () => {
        // `=SUM(Tab1!A1:XFD10)`, 163 840 cells; 250 rows inserted at row 6 make it `A1:XFD260`, 4 259 840
        const b = twoBook('=SUM(Tab1!A1:XFD10)', ['s1', 'Tab1', 12, 26]);
        const A = joiner(b, 'A');
        const B = joiner(b, 'B');
        const log: unknown[] = [await seen(A, B)];
        await cmd(A, InsertRowCommand.id, { subUnitId: 's1', range: rowsOf(5, 254), direction: 0, cellValue: {} });
        pass(A, B);
        log.push(await seen(A, B), A.ed.model.sheets.get('out')!.cells.get(0)?.get(0), B.ed.model.sheets.get('out')!.cells.get(0)?.get(0));
        await cmd(B, RemoveRowCommand.id, { subUnitId: 's1', range: rowsOf(5, 254) });
        pass(B, A);
        log.push(await seen(A, B), A.ed.model.sheets.get('out')!.cells.get(0)?.get(0));
        expect(log).toEqual([done, held, { c: { f: '=SUM(Tab1!A1:XFD260)' } }, { c: { f: '=SUM(Tab1!A1:XFD260)' } }, done, { c: { f: '=SUM(Tab1!A1:XFD10)' } }]);
    });
});

describe('REQ-AD183: a three-dimensional span that grows: a sheet moved into it, a sheet inserted between its ends, a sheet of it grown [REQ-AD182, ASM-AD135, ASM-AD137]', () => {
    // `=SUM(Tab1:Tab3!A:Z)`: 78 000 cells over Tab1..Tab3; Big (159 400 x 26, 4 144 400 cells) in the span makes 4 222 400
    it('held while a large sheet is in the span, computed when it is out, alike on both', async () => {
        const b = twoBook('=SUM(Tab1:Tab3!A:Z)', ['s1', 'Tab1', 1000, 26], ['s2', 'Tab2', 1000, 26], ['s3', 'Tab3', 1000, 26], ['big', 'Big', 159400, 26]);
        const A = joiner(b, 'A');
        const B = joiner(b, 'B');
        const log: unknown[] = [await seen(A, B)];
        // Big moved between Tab1 and Tab2, then back to the end
        await cmd(A, SetWorksheetOrderCommand.id, { subUnitId: 'big', order: 2 });
        pass(A, B);
        log.push(await seen(A, B));
        await cmd(B, SetWorksheetOrderCommand.id, { subUnitId: 'big', order: 4 });
        pass(B, A);
        log.push(await seen(A, B));
        // a large sheet inserted between the ends, then moved out of the span
        await cmd(A, InsertSheetCommand.id, { index: 3, sheet: { id: 'huge', name: 'Huge', rowCount: 159400, columnCount: 26 } });
        pass(A, B);
        log.push(await seen(A, B));
        await cmd(B, SetWorksheetOrderCommand.id, { subUnitId: 'huge', order: 5 });
        pass(B, A);
        log.push(await seen(A, B));
        // moved into the span again, and removed
        await cmd(A, SetWorksheetOrderCommand.id, { subUnitId: 'huge', order: 2 });
        pass(A, B);
        log.push(await seen(A, B));
        await cmd(B, RemoveSheetCommand.id, { subUnitId: 'huge' });
        pass(B, A);
        log.push(await seen(A, B));
        // a sheet of the span grown past the bound by its row count, and back
        await cmd(B, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 160400 });
        pass(B, A);
        log.push(await seen(A, B));
        await cmd(A, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 1000 });
        pass(A, B);
        log.push(await seen(A, B));
        const done = { shown: [['n:18|2', 'n:19|2'], ['n:18|2', 'n:19|2']], diff: [], asModel: [], rest: true };
        const held = { shown: [HELD, HELD], diff: [], asModel: [], rest: true };
        expect(log).toEqual([done, held, done, held, done, held, done, held, done]);
    });

    it('a rename that makes the span\'s end name a sheet: the span is counted with the order now (far: held; near: computed)', async () => {
        // `=SUM(Tab1:Tab4!A:Z)`: no Tab4 (shape 3). Big renamed Tab4, at the end: Tab1..Big, 4 222 400 cells, held by the
        // area; on another pair, Tab3 renamed Tab4: Tab1..Tab3, 78 000 cells, computed. The text does not change.
        const b = twoBook('=SUM(Tab1:Tab4!A:Z)', ['s1', 'Tab1', 1000, 26], ['s2', 'Tab2', 1000, 26], ['s3', 'Tab3', 1000, 26], ['big', 'Big', 159400, 26]);
        const log: unknown[] = [];
        for (const sheet of ['big', 's3']) {
            const A = joiner(b, 'A');
            const B = joiner(b, 'B');
            log.push(await seen(A, B));
            await cmd(A, SetWorksheetNameCommand.id, { subUnitId: sheet, name: 'Tab4' });
            pass(A, B);
            log.push(await seen(A, B), B.ed.model.sheets.get('out')!.cells.get(0)?.get(0));
        }
        const held = { shown: [HELD, HELD], diff: [], asModel: [], rest: true };
        const text = { c: { f: '=SUM(Tab1:Tab4!A:Z)' } };
        expect(log).toEqual([held, held, text, held, { shown: [['n:18|2', 'n:19|2'], ['n:18|2', 'n:19|2']], diff: [], asModel: [], rest: true }, text]);
    });
});

describe('REQ-AD183: a load judges by the extents loaded; a client that loads sees what the clients that grew the sheet see [REQ-AD182, REQ-AD85]', () => {
    it('loaded over the bound: held; loaded under it: computed; alike with a client that grew the sheet', async () => {
        const small = twoBook('=SUM(Tab1!A:Z)', ['s1', 'Tab1', 1000, 26]);
        const large = twoBook('=SUM(Tab1!A:Z)', ['s1', 'Tab1', 170000, 26]);
        const span = twoBook('=SUM(Tab1:Big!A:Z)', ['s1', 'Tab1', 1000, 26], ['s2', 'Tab2', 1000, 26], ['big', 'Big', 159400, 26]);
        const log: unknown[] = [];
        for (const x of [small, large, span]) log.push((await seen(joiner(x, 'L'))).shown[0]);
        // A grows the sheet; the workbook as A's model has it is loaded by C
        const A = joiner(small, 'A');
        await engineSettled([A.h]);
        await cmd(A, SetWorksheetRowCountCommand.id, { subUnitId: 's1', rowCount: 170000 });
        A.ed.flush();
        const C = joiner(A.ed.model, 'C');
        const r = await seen(A, C);
        log.push(r.shown, r.diff);
        expect(log).toEqual([['n:6|2', 'n:7|2'], HELD, HELD, [HELD, HELD], []]);
    });
});

describe('REQ-AD183: a formula written over the bound, or a sheet written under a formula: the verdict on both clients at rest [REQ-AD182, LIM-AD58]', () => {
    it('`=SUM(Tab1!A:Z)` written while Tab1 is large is held on both; written again with `A:B`, computed on both', async () => {
        const b = twoBook('=1', ['s1', 'Tab1', 170000, 26]);
        const A = joiner(b, 'A');
        const B = joiner(b, 'B');
        const log: unknown[] = [await seen(A, B)];
        await cmd(A, SetRangeValuesCommand.id, { subUnitId: 'out', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { f: '=SUM(Tab1!A:Z)' } });
        pass(A, B);
        log.push(await seen(A, B));
        await cmd(B, SetRangeValuesCommand.id, { subUnitId: 'out', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { f: '=SUM(Tab1!A:B)' } });
        pass(B, A);
        log.push(await seen(A, B));
        const res = (a: string, b2: string) => ({ shown: [[a, b2], [a, b2]], diff: [], asModel: [], rest: true });
        expect(log).toEqual([res('n:1|2', 'n:2|2'), res(HELD[0]!, HELD[1]!), res('n:6|2', 'n:7|2')]);
    });
});
