/**
 * A failure model of the eighth adapter round beyond `engine-user.ts`, taken over from reviewer B's driver (record
 * 2026-12-09-impl-r8-adapters-b, `engine-b.ts`, its `engineMix` group) with the same draws, so that B's seeds replay
 * here (04 REQ-AD111): arrays, circular references, fills and structure mutations an application executes itself, in
 * one task. Steps may wait for everything started so far (`#barrier`), as an undo after the edit it undoes does.
 */
import type { Workbook, Worksheet } from '@univerjs/core';
import type { Headless } from './headless';
import type { Rng } from './rng';
import { Direction, RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import { AutoFillCommand, ClearSelectionContentCommand, InsertColByRangeCommand, InsertRowByRangeCommand, InsertRowCommand, MoveColsCommand, MoveRowsCommand, RemoveColByRangeCommand, RemoveRowByRangeCommand, SetRangeValuesCommand, SetStyleCommand, SetWorkbookNameCommand, SetWorksheetNameCommand, SetWorksheetOrderCommand } from '@univerjs/sheets';
import { actModel, type FailureModel, genModelAction, type ModelAction, type ModelStep } from './engine-user';
import { chance, pick, weighted } from './rng';
import { quoted } from './shown';

/**
 * The models of this file: reviewer B's `engineMix` (round 8), and since round 9 (R9A-A7, R9A-B5) `crossing` (range
 * arrays, `TRANSPOSE`, an array that reads its own cell, arrays filled over their own spill, values written into and
 * cleared from spills, rows inserted and removed, empty ones included) and `shared` (shared formulas whose primary is
 * rewritten with `{f, si}` of the same `si`, members rewritten, arrays imported with `ref`, structure changes); since
 * round 11 (R11A-B5) `props`: imported arrays whose `ref` is larger than their result (R11A-B4), formulas that read what
 * the engine does not follow after edits or events (`CELL`, `SUMIF`, `AVERAGEIF`, `LOOKUP`, `SHEET`, a workbook's own name;
 * R11A-A3, R11A-B2, REQ-AD133, REQ-AD134) and the events that change it (a column width, a number format, the workbook's
 * name, the sheet order). Last in the list, so that the seeds of the models before it stay as they were.
 */
export const MORE_MODELS = ['engineMix', 'crossing', 'shared', 'props', 'volatile', 'killers', 'structureUndo', 'spans'] as const;
export type MoreModel = (typeof MORE_MODELS)[number];
export type AnyModel = FailureModel | MoreModel;

const sheetsOf = (h: Headless): Worksheet[] => h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheets();
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
function a1(r: number, c: number): string {
    let s = '';
    for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return `${s}${r + 1}`;
}
function write(h: Headless, ws: Worksheet, r: number, c: number, value: Record<string, unknown>): ModelStep {
    return { id: SetRangeValuesCommand.id, params: { unitId: h.unitId, subUnitId: ws.getSheetId(), range: at(r, c), value } };
}
const BARRIER = '#barrier';
const barrier = (): ModelStep => ({ id: BARRIER, params: {} });

/** Arrays, circular references, fills and an application's own row mutations in one task (reviewer B's `engineMix`). */
function engineMix(rng: Rng, h: Headless): ModelAction | undefined {
    const sheets = sheetsOf(h);
    const ws = pick(rng, sheets);
    if (ws.getRowCount() < 5 || ws.getColumnCount() < 5) return undefined;
    const unitId = h.unitId;
    const sub = ws.getSheetId();
    const r = rng.int(0, Math.min(4, ws.getRowCount() - 3));
    const c = rng.int(0, Math.min(3, ws.getColumnCount() - 3));
    const kind = weighted(rng, [['arrayCycle', 4], ['fillArray', 3], ['cycleShared', 3], ['arrayRename', 2], ['arrayUndo', 2], ['spillRead', 3]] as const);
    const rowOp = (sync: boolean): ModelStep => ({ id: pick(rng, ['sheet.mutation.insert-row', 'sheet.mutation.remove-rows']), params: { unitId, subUnitId: sub, range: { startRow: rng.int(0, 3), endRow: rng.int(0, 3), startColumn: 0, endColumn: ws.getColumnCount() - 1 } }, sync });
    const fix = (s: ModelStep): ModelStep => {
        const p = s.params as { range: { startRow: number; endRow: number } };
        if (p.range.endRow < p.range.startRow) p.range.endRow = p.range.startRow;
        return s;
    };
    switch (kind) {
        case 'arrayCycle':
            return { name: 'engineMix.arrayCycle', steps: [write(h, ws, r, c, { f: '=SEQUENCE(2,2)' }), write(h, ws, r + 1, c + 1, { f: `=${a1(r + 1, c + 1)}+1` }), write(h, ws, r + 2, c, { f: `=SUM(${a1(r, c)}:${a1(r + 1, c + 1)})` })] };
        case 'fillArray':
            return {
                name: 'engineMix.fillArray',
                steps: [write(h, ws, r, c, { f: '=A1*2' }), { id: AutoFillCommand.id, params: { unitId, subUnitId: sub, sourceRange: at(r, c), targetRange: { startRow: r + 1, endRow: r + 2, startColumn: c, endColumn: c }, applyType: 'SERIES' } }, write(h, ws, r, c + 1, { f: '=SEQUENCE(3,1)' }), fix(rowOp(chance(rng, 1, 2)))],
            };
        case 'cycleShared':
            return {
                name: 'engineMix.cycleShared',
                steps: [write(h, ws, r, c, { f: `=${a1(r + 1, c)}+1` }), { id: AutoFillCommand.id, params: { unitId, subUnitId: sub, sourceRange: at(r, c), targetRange: { startRow: r + 1, endRow: r + 2, startColumn: c, endColumn: c }, applyType: 'SERIES' } }, write(h, ws, r + 2, c, { f: `=${a1(r, c)}*2` })],
            };
        case 'arrayRename': {
            const other = pick(rng, sheets);
            return { name: 'engineMix.arrayRename', steps: [write(h, ws, r, c, { f: `=SEQUENCE(2,${quoted(other.getName()) === quoted(ws.getName()) ? 2 : 1})` }), { id: SetWorksheetNameCommand.id, params: { unitId, subUnitId: other.getSheetId(), name: `E${rng.int(10, 99)}` } }, write(h, ws, r, c + 2, { f: `=ROWS(${quoted(other.getName())}!A1:A3)` })] };
        }
        case 'arrayUndo':
            return { name: 'engineMix.arrayUndo', steps: [write(h, ws, r, c, { f: '=SEQUENCE(2,2)' }), write(h, ws, r, c + 1, { v: 9 }), barrier(), { id: UndoCommand.id, params: {} }, barrier(), { id: UndoCommand.id, params: {} }, barrier(), { id: RedoCommand.id, params: {} }] };
        case 'spillRead':
            return {
                name: 'engineMix.spillRead',
                steps: [write(h, ws, r, c, { f: '=SEQUENCE(3,1)' }), write(h, ws, r, c + 2, { f: `=SUM(${a1(r, c)}:${a1(r + 2, c)})` }), write(h, ws, r + 3, c + 2, { f: `=ROWS(${a1(r, c)}:${a1(r + 2, c)})` }), write(h, ws, r + 1, c, chance(rng, 1, 2) ? { v: 4 } : { s: { bl: 1 } }), fix(rowOp(false))],
            };
    }
}

/** The formulas of the arrays `crossing` writes: ranges, `TRANSPOSE`, `SEQUENCE`, and one that reads its own cell. */
function arrayFormula(rng: Rng, r: number, c: number): string {
    return pick(rng, ['=A1:B3*2', '=TRANSPOSE(A1:C3)', '=TRANSPOSE(A1:A2)', '=A1:A3+1', '=SEQUENCE(2,2)', '=SEQUENCE(1,3)', '=SEQUENCE(3,1)', `=SEQUENCE(3,1,${a1(r, c)})`, `=${a1(r, c)}:${a1(r + 1, c)}*2`]);
}

/** The cells of a sheet holding a formula of their own, and those that are the primary of a shared formula (`f` and `si`). */
function formulasOf(ws: Worksheet): { own: Array<[number, number, string]>; primaries: Array<[number, number, string, string]>; members: Array<[number, number, string]> } {
    const own: Array<[number, number, string]> = [];
    const primaries: Array<[number, number, string, string]> = [];
    const members: Array<[number, number, string]> = [];
    ws.getCellMatrix().forValue((r, c, x) => {
        if (r >= ws.getRowCount() || c >= ws.getColumnCount()) return;
        const f = typeof x?.f === 'string' && x.f !== '' ? x.f : undefined;
        const si = typeof x?.si === 'string' && x.si !== '' ? x.si : undefined;
        if (f) own.push([r, c, f]);
        if (f && si) primaries.push([r, c, f, si]);
        else if (si) members.push([r, c, si]);
    });
    return { own, primaries, members };
}

/** Rows inserted or removed by a command or by a mutation an application executes itself, an empty row below the rest included. */
function rowsChange(rng: Rng, h: Headless, ws: Worksheet): ModelStep {
    const base = { unitId: h.unitId, subUnitId: ws.getSheetId() };
    const row = rng.int(0, Math.min(ws.getRowCount(), 8) - 1);
    const range = { startRow: row, endRow: row, startColumn: 0, endColumn: ws.getColumnCount() - 1 };
    switch (rng.int(0, 4)) {
        case 0:
            return { id: InsertRowByRangeCommand.id, params: { ...base, direction: Direction.UP, range } };
        case 1:
            return { id: RemoveRowByRangeCommand.id, params: { ...base, range } };
        case 2:
            return { id: 'sheet.mutation.insert-row', params: { ...base, range }, sync: chance(rng, 1, 2) };
        case 3:
            return { id: 'sheet.mutation.remove-rows', params: { ...base, range }, sync: chance(rng, 1, 2) };
        default:
            return { id: InsertColByRangeCommand.id, params: { ...base, direction: Direction.LEFT, range: { startRow: 0, endRow: ws.getRowCount() - 1, startColumn: 1, endColumn: 1 } } };
    }
}

/** Arrays that cross, block and read each other (R9A-A3, A4, A6, B3): `crossing`. */
function crossing(rng: Rng, h: Headless): ModelAction | undefined {
    const ws = pick(rng, sheetsOf(h));
    if (ws.getRowCount() < 6 || ws.getColumnCount() < 5) return undefined;
    const unitId = h.unitId;
    const sub = ws.getSheetId();
    const r = rng.int(0, Math.min(5, ws.getRowCount() - 3));
    const c = rng.int(0, Math.min(3, ws.getColumnCount() - 3));
    const arrays = formulasOf(ws).own.filter(([, , f]) => /SEQUENCE|TRANSPOSE|:/.test(f));
    const kind = weighted(rng, [['array', 5], ['fill', 3], ['flip', 3], ['rows', 3], ['reader', 2], ['undo', 1]] as const);
    switch (kind) {
        case 'array':
            return { name: 'crossing.array', steps: [write(h, ws, r, c, { f: arrayFormula(rng, r, c) })] };
        case 'fill': {
            // an array formula filled over its own spill, down or right (R9A-A3)
            if (!arrays.length) return undefined;
            const [ar, ac] = pick(rng, arrays);
            const down = chance(rng, 1, 2);
            const n = rng.int(1, 2);
            const targetRange = down ? { startRow: ar + 1, endRow: Math.min(ws.getRowCount() - 1, ar + n), startColumn: ac, endColumn: ac } : { startRow: ar, endRow: ar, startColumn: ac + 1, endColumn: Math.min(ws.getColumnCount() - 1, ac + n) };
            if (targetRange.endRow < targetRange.startRow || targetRange.endColumn < targetRange.startColumn) return undefined;
            return { name: 'crossing.fill', steps: [{ id: AutoFillCommand.id, params: { unitId, subUnitId: sub, sourceRange: at(ar, ac), targetRange, applyType: 'SERIES' } }] };
        }
        case 'flip': {
            // a value typed into an array's spill, or cleared from it (R9A-B4)
            if (!arrays.length) return undefined;
            const [ar, ac] = pick(rng, arrays);
            const [dr, dc] = pick(rng, [[0, 1], [1, 0], [1, 1], [2, 0]] as const);
            if (ar + dr >= ws.getRowCount() || ac + dc >= ws.getColumnCount()) return undefined;
            return chance(rng, 1, 2)
                ? { name: 'crossing.flip', steps: [write(h, ws, ar + dr, ac + dc, { v: rng.int(1, 9) })] }
                : { name: 'crossing.flip', steps: [{ id: ClearSelectionContentCommand.id, params: { unitId, subUnitId: sub, ranges: [at(ar + dr, ac + dc)] } }] };
        }
        case 'rows':
            return { name: 'crossing.rows', steps: [rowsChange(rng, h, ws)] };
        case 'reader':
            return { name: 'crossing.reader', steps: [write(h, ws, rng.int(0, Math.min(7, ws.getRowCount() - 1)), Math.min(ws.getColumnCount() - 1, 5), { f: pick(rng, [`=SUM(A1:E6)`, `=COUNTA(C3:D5)`, `=COUNTBLANK(A1:E6)`, `=ROWS(B2:B4)+SUM(B2:B4)`, `=SUM(${a1(r, c)}:${a1(r + 1, c + 1)})`]) })] };
        case 'undo':
            return { name: 'crossing.undo', steps: [{ id: UndoCommand.id, params: {} }] };
    }
}

/** Shared formulas whose primary is rewritten keeping its `si`, members rewritten, arrays imported with `ref` (R9A-A1, A2): `shared`. */
function shared(rng: Rng, h: Headless): ModelAction | undefined {
    const ws = pick(rng, sheetsOf(h));
    if (ws.getRowCount() < 6 || ws.getColumnCount() < 5) return undefined;
    const unitId = h.unitId;
    const sub = ws.getSheetId();
    const r = rng.int(0, Math.min(5, ws.getRowCount() - 3));
    const c = rng.int(0, Math.min(3, ws.getColumnCount() - 3));
    const { primaries, members } = formulasOf(ws);
    const kind = weighted(rng, [['fill', 3], ['head', 4], ['member', 2], ['ref', 3], ['rows', 3], ['undo', 1]] as const);
    switch (kind) {
        case 'fill':
            return {
                name: 'shared.fill',
                steps: [write(h, ws, r, c, { f: pick(rng, ['=B1*2', '=A1+1', '=SUM(A1:B1)']) }), { id: AutoFillCommand.id, params: { unitId, subUnitId: sub, sourceRange: at(r, c), targetRange: { startRow: r + 1, endRow: r + 2, startColumn: c, endColumn: c }, applyType: 'SERIES' } }],
            };
        case 'head': {
            // the primary rewritten through the public API with its own `si` (FRange.setValue({f, si}), R9A-A1)
            if (!primaries.length) return undefined;
            const [pr, pc, , si] = pick(rng, primaries);
            return { name: 'shared.head', steps: [write(h, ws, pr, pc, { f: pick(rng, ['=B1*3', '=A1+10', '=C1-1', '=SEQUENCE(2,1)']), si })] };
        }
        case 'member': {
            if (!members.length) return undefined;
            const [mr, mc, si] = pick(rng, members);
            return { name: 'shared.member', steps: [write(h, ws, mr, mc, chance(rng, 1, 2) ? { v: rng.int(1, 9) } : { f: '=A1*5', si })] };
        }
        case 'ref': {
            // an array as an imported workbook holds it, with its range in `ref` (R9A-A2; OT does not move `ref`, p02g)
            const ref = `${a1(r, c)}:${a1(r + 2, c)}`;
            return { name: 'shared.ref', steps: [write(h, ws, r, c, { f: pick(rng, ['=SEQUENCE(3)+A1', '=A1:A3*2']), ref })] };
        }
        case 'rows':
            return { name: 'shared.rows', steps: [rowsChange(rng, h, ws)] };
        case 'undo':
            return { name: 'shared.undo', steps: [{ id: UndoCommand.id, params: {} }] };
    }
}

/** Readers of what the engine does not follow, wide `ref`s, and the events that change what they read (`props`, R11A-B5). */
function props(rng: Rng, h: Headless): ModelAction | undefined {
    const sheets = sheetsOf(h);
    const ws = pick(rng, sheets);
    if (ws.getRowCount() < 6 || ws.getColumnCount() < 5) return undefined;
    const unitId = h.unitId;
    const sub = ws.getSheetId();
    const r = rng.int(0, Math.min(5, ws.getRowCount() - 3));
    const c = rng.int(0, Math.min(3, ws.getColumnCount() - 3));
    const name = (h.instances.getUnit<Workbook>(unitId, UniverInstanceType.UNIVER_SHEET)!.getSnapshot() as { name?: string }).name ?? '';
    const kind = weighted(rng, [['wideRef', 2], ['reader', 4], ['width', 2], ['format', 2], ['bookName', 1], ['order', 1], ['write', 6], ['undo', 1]] as const);
    switch (kind) {
        case 'wideRef': {
            // an imported array whose `ref` is larger than what it computes (R11A-B4, reviewer B's p05 shapes)
            const ref = `${a1(r, c)}:${a1(r + rng.int(1, 2), c + rng.int(0, 1))}`;
            // results of one cell: no array state that would make the workbook order-dependent by itself (REQ-AD122)
            return { name: 'props.wideRef', steps: [write(h, ws, r, c, { f: pick(rng, ['=TRANSPOSE(D8:D8)', '=SEQUENCE(1)', '=A1*2', '=B2+1']), ref })] };
        }
        case 'reader': {
            const book = name && /^[A-Za-z]\w*$/.test(name) ? `=[${name}]${quoted(ws.getName())}!A1*10` : '=SHEETS()';
            const f = pick(rng, ['=INDEX(CELL("width",B1),1,1)', '=CELL("format",A1)', '=SUMIF(A1:A4,">0",C1)', '=AVERAGEIF(A1:A4,">0",C1)', '=LOOKUP(10,A1:A4,C1:C2)', '=SHEET()', '=SHEET(B1)', book]);
            return { name: 'props.reader', steps: [write(h, ws, r, c, { f })] };
        }
        case 'width':
            // the column width mutation, as `SetColWidthCommand` executes it (the command needs a rendered skeleton)
            return { name: 'props.width', steps: [{ id: 'sheet.mutation.set-worksheet-col-width', params: { unitId, subUnitId: sub, ranges: [{ startRow: 0, endRow: ws.getRowCount() - 1, startColumn: rng.int(0, 2), endColumn: rng.int(0, 2), rangeType: 2 }], colWidth: pick(rng, [40, 88, 150, 200]) } }] };
        case 'format':
            return { name: 'props.format', steps: [{ id: SetStyleCommand.id, params: { unitId, subUnitId: sub, range: at(rng.int(0, 3), rng.int(0, 2)), style: { type: 'n', value: { pattern: pick(rng, ['0.00%', '@', '0.00', '$#,##0']) } } } }] };
        case 'bookName':
            return { name: 'props.bookName', steps: [{ id: SetWorkbookNameCommand.id, params: { unitId, name: pick(rng, ['Book', 'Budget', 'Plan']) } }] };
        case 'order':
            if (sheets.length < 2) return undefined;
            return { name: 'props.order', steps: [{ id: SetWorksheetOrderCommand.id, params: { unitId, subUnitId: sub, order: rng.int(0, sheets.length - 1) } }] };
        case 'write':
            return { name: 'props.write', steps: [write(h, ws, rng.int(0, 4), rng.int(0, 3), { v: rng.int(1, 30) })] };
        case 'undo':
            return { name: 'props.undo', steps: [{ id: UndoCommand.id, params: {} }] };
    }
}

/**
 * Volatile functions next to ordinary arrays and their readers (`volatile`, R11A-B5, R11A-B1, R11A-A5): `RANDARRAY`, a
 * spill whose width is random (reviewer A's p08), `RAND`, `NOW`, and what may meet them. The comparison leaves out the
 * cells a volatile value may reach, computed (`volatileReach`, 04 LIM-AD35, REQ-AD124's only exception), and nothing else.
 */
function volatile(rng: Rng, h: Headless): ModelAction | undefined {
    const ws = pick(rng, sheetsOf(h));
    if (ws.getRowCount() < 6 || ws.getColumnCount() < 5) return undefined;
    const r = rng.int(0, Math.min(5, ws.getRowCount() - 3));
    const c = rng.int(0, Math.min(3, ws.getColumnCount() - 3));
    const kind = weighted(rng, [['randArray', 3], ['spill', 3], ['rand', 1], ['array', 3], ['reader', 4], ['write', 5], ['undo', 1]] as const);
    switch (kind) {
        case 'randArray':
            return { name: 'volatile.randArray', steps: [write(h, ws, r, c, { f: pick(rng, ['=RANDARRAY(2,1)', '=RANDARRAY(1,2)', '=ROWS(RANDARRAY(2,2))', '=RANDARRAY(1,1,1,3,TRUE)']) })] };
        case 'spill':
            return { name: 'volatile.spill', steps: [write(h, ws, r, c, { f: pick(rng, ['=SEQUENCE(1,RANDBETWEEN(1,3),100)', '=SEQUENCE(RANDBETWEEN(1,2),1)']) })] };
        case 'rand':
            return { name: 'volatile.rand', steps: [write(h, ws, r, c, { f: pick(rng, ['=RAND()', '=NOW()', `=${a1(r + 1, c)}+RAND()`]) })] };
        case 'array':
            return { name: 'volatile.array', steps: [write(h, ws, r, c, { f: pick(rng, ['=SEQUENCE(2,1)', '=SEQUENCE(1,2,5)', '=TRANSPOSE(A1:A2)']) })] };
        case 'reader':
            return { name: 'volatile.reader', steps: [write(h, ws, r, c, { f: pick(rng, [`=${a1(rng.int(0, 5), rng.int(0, 4))}*2`, `=ISERROR(${a1(rng.int(0, 5), rng.int(0, 4))})`, '=SUM(A1:E6)', '=IF(E1>=0,5,6)']) })] };
        case 'write':
            return { name: 'volatile.write', steps: [write(h, ws, rng.int(0, 5), rng.int(0, 4), { v: rng.int(1, 30) })] };
        case 'undo':
            return { name: 'volatile.undo', steps: [{ id: UndoCommand.id, params: {} }] };
    }
}

/**
 * The formulas the engine never ends (`killers`, R12A-B5, 04 REQ-AD144): typed ones (a `LOOKUP` whose result vector is
 * not surely a reference, `SWITCH()`, a range of a sheet the workbook does not hold, `INDIRECT` of one, a `DROP` of one
 * value), and a `LOOKUP` whose result vector a structure command of the `structure` model removes (Univer writes `#REF!`
 * for it); readers of their cells, and writes.
 */
function killers(rng: Rng, h: Headless): ModelAction | undefined {
    const ws = pick(rng, sheetsOf(h));
    if (ws.getRowCount() < 6 || ws.getColumnCount() < 5) return undefined;
    const r = rng.int(0, Math.min(5, ws.getRowCount() - 3));
    const c = rng.int(0, Math.min(3, ws.getColumnCount() - 3));
    const kind = weighted(rng, [['typed', 3], ['removable', 3], ['reader', 4], ['write', 5], ['undo', 1]] as const);
    switch (kind) {
        case 'typed':
            return { name: 'killers.typed', steps: [write(h, ws, r, c, { f: pick(rng, ['=LOOKUP(2,A1:A4,5)', '=LOOKUP(2,A1:A4,"x")', '=LOOKUP(2,A1:A3,SUM(B1:B3))', '=LOOKUP(2,A1:A4,#REF!)', '=SWITCH()', '=TRANSPOSE(Nope!A1:A3)', '=1+LOOKUP(2,A:A,{1,2})', '=LOOKUP(2,A1,5)', '=LOOKUP(2,A1:A3,INDIRECT("zz"))', '=CEILING(A1:A3,Nope!B:B)', '=TRANSPOSE(INDIRECT("Nope!A1:A3"))', '=DROP("","")', '=DROP(A1*1,0)']) })] };
        case 'removable':
            return { name: 'killers.removable', steps: [write(h, ws, r, c, { f: pick(rng, ['=LOOKUP(3,A1:A4,B1:B4)', '=LOOKUP(2,A1:A3,C2:C3)', '=LOOKUP(2,A1:A3,B2)']) })] };
        case 'reader':
            return { name: 'killers.reader', steps: [write(h, ws, r, c, { f: pick(rng, [`=${a1(rng.int(0, 5), rng.int(0, 4))}+1`, `=ISBLANK(${a1(rng.int(0, 5), rng.int(0, 4))})`, '=SUM(A1:E6)', '=COUNTA(A1:E6)']) })] };
        case 'write':
            return { name: 'killers.write', steps: [write(h, ws, rng.int(0, 5), rng.int(0, 4), { v: rng.int(1, 30) })] };
        case 'undo':
            return { name: 'killers.undo', steps: [{ id: UndoCommand.id, params: {} }] };
    }
}

/**
 * Round 15 (R15A-B3): the structure model's action (a fill, a write or an array, then one or two structure mutations the
 * application executes itself, outside the undo stack), then the user's undos and redos of what it can undo, each after
 * everything before it (reviewer B's r01: undo puts a fill back whose master the structure mutation moved beyond the
 * sheet; the project's property met it once in 430 runs of the structure group, whose undos and redos are one edit in
 * ten, drawn whatever came before). Every action of this model undoes after structure mutations: one to three undos, then
 * as many redos as undos or fewer.
 */
function structureUndo(rng: Rng, h: Headless): ModelAction | undefined {
    const made = genModelAction(rng, h, 'structure', { endless: true });
    if (!made) return undefined;
    const steps: ModelStep[] = [...made.steps];
    const undos = rng.int(1, 3);
    const redos = rng.int(0, undos);
    for (let i = 0; i < undos; i++) steps.push(barrier(), { id: UndoCommand.id, params: {} });
    for (let i = 0; i < redos; i++) steps.push(barrier(), { id: RedoCommand.id, params: {} });
    return { name: `structureUndo.${made.name.slice(made.name.indexOf('.') + 1)}.u${undos}r${redos}`, steps };
}

/**
 * Round 18 (R18A-B1, REQ-AD192): three-dimensional references between the workbook's sheets (cells, ranges, whole columns;
 * forward and reversed) and readers of rows and columns that a move shifts without naming them (`INDEX(Tab2!B:B,2)`,
 * `INDIRECT("Tab2!B2")`, `MATCH`, `SUM` of a whole column), then the author's own structure commands, which Univer's formula
 * plugin follows (rows and columns inserted, removed and moved by Univer's commands), on a sheet they read; and writes of
 * their cells. The property had structure only as mutations an application executes itself (`structure`), after which a
 * full calculation came already: the author's command on a sheet of a span left the author's engine on the value of before.
 *
 * The formulas go to columns E onwards from the third row, the references read columns A to C and the second row: no
 * cycle, no array, no function of `UNFOLLOWED`, so the stable result's run (REQ-AD122 point 2) does not compute the
 * workbook again after each edit, which hid the author's value of before from the oracle (the group's first draft, with
 * the structure model's arrays: the reverted fix of R18A-B1 passed it).
 */
function spans(rng: Rng, h: Headless): ModelAction | undefined {
    const sheets = sheetsOf(h);
    if (sheets.length < 2) return undefined;
    const ws = pick(rng, sheets);
    const rows = ws.getRowCount();
    const cols = ws.getColumnCount();
    if (rows < 6 || cols < 5) return undefined;
    // where a formula goes: below the second row, right of the columns the references read
    const at = (): [number, number] => [rng.int(2, Math.min(7, rows - 1)), rng.int(4, cols - 1)];
    const unitId = h.unitId;
    const sub = ws.getSheetId();
    const kind = weighted(rng, [['span', 4], ['reader', 3], ['command', 6], ['write', 3]] as const);
    switch (kind) {
        case 'span': {
            // names written as they are, so only names that need no quotes (a quoted first sheet is `#NAME?` to the engine,
            // ASM-AD127; `quoted` quotes every name, so the first draft that compared with it wrote no span at all)
            // and the formula on another sheet than the two ends: a formula on a sheet of the span is rewritten by the formula
            // plugin when that sheet's rows move, which hid the author's value of before (R18A-B1 is a formula on Total, B's r18b1)
            const plain = sheets.filter((s) => s !== ws && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s.getName()));
            if (plain.length < 2) return undefined;
            const a = pick(rng, plain);
            const b = pick(rng, plain.filter((s) => s !== a));
            const ref = pick(rng, ['B2', 'A1:B3', 'A2:C4', 'B:B', 'A:C', 'C3']);
            const f = `=${pick(rng, ['SUM', 'COUNT', 'MAX', 'COUNTA'])}(${a.getName()}:${b.getName()}!${ref})`;
            const [r, c] = at();
            return { name: 'spans.span', steps: [write(h, ws, r, c, { f })] };
        }
        case 'reader': {
            const other = pick(rng, sheets.filter((s) => s !== ws));
            const q = quoted(other.getName());
            const f = pick(rng, [`=INDEX(${q}!B:B,2)`, `=INDEX(${q}!2:2,2)`, `=MATCH(5,${q}!B:B,0)`, `=SUM(${q}!B:B)`, `=INDIRECT("${q.replace(/"/g, '""')}!B2")`, `=ROWS(${q}!B1:B5)`, `=SUMPRODUCT(${q}!B1:B6*ROW(${q}!B1:B6))`]);
            const [r, c] = at();
            return { name: 'spans.reader', steps: [write(h, ws, r, c, { f })] };
        }
        case 'command': {
            const row = rng.int(0, Math.min(rows, 6) - 1);
            const col = rng.int(0, Math.min(cols, 4) - 1);
            const rowRange = { startRow: row, endRow: row, startColumn: 0, endColumn: cols - 1, rangeType: 1 };
            const colRange = { startRow: 0, endRow: rows - 1, startColumn: col, endColumn: col, rangeType: 2 };
            const base = { unitId, subUnitId: sub };
            switch (rng.int(0, 6)) {
                case 0:
                    return { name: 'spans.insertRow', steps: [{ id: InsertRowCommand.id, params: { ...base, range: rowRange, direction: Direction.UP, cellValue: {} } }] };
                case 1:
                    return { name: 'spans.insertRowByRange', steps: [{ id: InsertRowByRangeCommand.id, params: { ...base, range: rowRange, direction: Direction.DOWN } }] };
                case 2:
                    return { name: 'spans.removeRow', steps: [{ id: RemoveRowByRangeCommand.id, params: { ...base, range: rowRange } }] };
                case 3:
                    return { name: 'spans.insertCol', steps: [{ id: InsertColByRangeCommand.id, params: { ...base, range: colRange, direction: Direction.LEFT } }] };
                case 4:
                    return { name: 'spans.removeCol', steps: [{ id: RemoveColByRangeCommand.id, params: { ...base, range: colRange } }] };
                case 5: {
                    const to = rng.int(0, Math.min(rows, 6));
                    if (to === row || to === row + 1) return undefined;
                    return { name: 'spans.moveRows', steps: [{ id: MoveRowsCommand.id, params: { ...base, range: rowRange, fromRange: rowRange, toRange: { ...rowRange, startRow: to, endRow: to } } }] };
                }
                default: {
                    const to = rng.int(0, Math.min(cols, 4));
                    if (to === col || to === col + 1) return undefined;
                    return { name: 'spans.moveCols', steps: [{ id: MoveColsCommand.id, params: { ...base, range: colRange, fromRange: colRange, toRange: { ...colRange, startColumn: to, endColumn: to } } }] };
                }
            }
        }
        case 'write':
            // in column D, which no reference reads: a write of a cell a formula reads computes that formula again, and
            // after the last structure command of a run one such write hid what the author kept from before
            return { name: 'spans.write', steps: [write(h, ws, rng.int(2, Math.min(5, rows - 1)), 3, { v: rng.int(1, 30) })] };
    }
}

/** An action of any model (`engine-user.ts` or this file's), drawn as reviewer B's driver draws it. */
export function genAnyAction(rng: Rng, h: Headless, model: AnyModel, opts: { endless?: boolean } = {}): ModelAction | undefined {
    if (model === 'engineMix') return engineMix(rng, h);
    if (model === 'crossing') return crossing(rng, h);
    if (model === 'shared') return shared(rng, h);
    if (model === 'props') return props(rng, h);
    if (model === 'volatile') return volatile(rng, h);
    if (model === 'killers') return killers(rng, h);
    if (model === 'structureUndo') return structureUndo(rng, h);
    if (model === 'spans') return spans(rng, h);
    return genModelAction(rng, h, model, { endless: opts.endless !== false });
}

/** `actModel`, the steps between barriers at a time (each waits for everything the steps before it started). */
export async function actAny(h: Headless, a: ModelAction): Promise<number> {
    if (!a.steps.some((s) => s.id === BARRIER)) return actModel(h, a);
    let ok = 0;
    let part: ModelStep[] = [];
    for (const s of [...a.steps, barrier()]) {
        if (s.id !== BARRIER) {
            part.push(s);
            continue;
        }
        if (part.length) ok += await actModel(h, { name: a.name, steps: part });
        part = [];
    }
    return ok;
}
