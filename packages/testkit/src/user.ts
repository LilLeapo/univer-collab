/**
 * A random "user": executes real Univer commands, the way the editor UI would.
 * Used to test capture (L4) and whole sessions (L5) against the genuine command implementations.
 */
import type { Headless } from './headless';
import type { Workbook } from '@univerjs/core';
import { BooleanNumber, Direction, mergeWorksheetSnapshotWithDefault, RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import {
    AddRangeProtectionCommand, AddWorksheetMergeAllCommand, AddWorksheetMergeCommand, AddWorksheetMergeHorizontalCommand, AddWorksheetMergeVerticalCommand, AppendRowCommand,
    AddWorksheetProtectionCommand, AutoFillCommand, CancelFrozenCommand, ClearSelectionAllCommand, ClearSelectionContentCommand, ClearSelectionFormatCommand,
    CopySheetCommand, DeleteRangeMoveLeftCommand, DeleteWorksheetProtectionCommand, DeleteRangeMoveUpCommand, InsertColByRangeCommand, InsertRangeMoveDownCommand, InsertRangeMoveRightCommand,
    InsertRowByRangeCommand, InsertSheetCommand, MoveColsCommand, MoveRangeCommand, MoveRowsCommand, RemoveColByRangeCommand, RemoveRowByRangeCommand,
    RemoveSheetCommand, RemoveWorksheetMergeCommand, ReorderRangeCommand, SetBorderBasicCommand, SetColDataCommand, SetColHiddenCommand,
    SetColWidthCommand, SetFrozenCommand, SetRangeCustomMetadataCommand, SetRangeValuesCommand, SetRowDataCommand, SetRowHeightCommand,
    SetRowHiddenCommand, SetSpecificColsVisibleCommand, SetSpecificRowsVisibleCommand, SetStyleCommand, SetTabColorCommand, SetTextWrapCommand,
    SetWorkbookNameCommand, SetWorksheetColumnCountCommand, SetWorksheetDefaultStyleCommand, SetWorksheetHideCommand, SetWorksheetNameCommand,
    SetWorksheetOrderCommand, SetWorksheetRowCountCommand, SetWorksheetRowIsAutoHeightCommand, SetWorksheetShowCommand, SplitTextToColumnsCommand,
    TextToNumberCommand, ToggleGridlinesCommand,
} from '@univerjs/sheets';
import { sameName } from '../../ot/src/index';
import { chance, pick, type Rng, weighted } from './rng';

export interface UserAction {
    name: string;
    id: string;
    params: Record<string, unknown>;
}

function wb(h: Headless): Workbook {
    return h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!;
}

/** A column's letters (`A`, `Z`, `AA`). */
function colName(n: number): string {
    let out = '';
    for (let x = n + 1; x > 0; x = Math.floor((x - 1) / 26)) out = String.fromCharCode(65 + ((x - 1) % 26)) + out;
    return out;
}

const VALUES = [1, 2, 3.5, 'a', 'b', '007', 'TRUE', '12%', '', '=A1+1', '=SUM(A1:B2)', '=B2*2'];

/** A rich-text cell value (a document in `p`, the way the cell editor writes one). */
function rich(text: string): Record<string, unknown> {
    return {
        p: { id: `d${text}`, documentStyle: {}, body: { dataStream: `${text}\r\n`, textRuns: [{ st: 0, ed: Math.max(1, text.length - 1), ts: { bl: 1 } }], paragraphs: [{ startIndex: text.length }] } },
        v: text,
        t: 1,
    };
}

/**
 * Pick one action that makes sense on the current workbook. Returns undefined when nothing applies.
 * `protection` adds the sheet and range protection commands (R3A-7): their mutations have no capture rule and run
 * through the async `executeCommand`, so they become `exclusive` operations whose report comes microtasks later.
 */
export function genAction(rng: Rng, h: Headless, opts: { structure?: boolean; sheets?: boolean; undo?: boolean; protection?: boolean; more?: boolean; props?: boolean; killers?: boolean; spans?: boolean } = {}): UserAction | undefined {
    const book = wb(h);
    const sheets = book.getSheets();
    const visible = sheets.filter((s) => !s.isSheetHidden());
    const ws = pick(rng, visible.length ? visible : sheets);
    const unitId = h.unitId;
    const subUnitId = ws.getSheetId();
    const rows = ws.getRowCount();
    const cols = ws.getColumnCount();
    if (rows === 0 || cols === 0) return undefined;
    const base = { unitId, subUnitId };
    const range = (maxH = 2, maxW = 2) => {
        const startRow = rng.int(0, rows - 1);
        const startColumn = rng.int(0, cols - 1);
        return { startRow, startColumn, endRow: Math.min(rows - 1, startRow + rng.int(0, maxH)), endColumn: Math.min(cols - 1, startColumn + rng.int(0, maxW)) };
    };
    const rowBand = () => {
        const startRow = rng.int(0, rows - 1);
        return { startRow, endRow: Math.min(rows - 1, startRow + rng.int(0, 1)), startColumn: 0, endColumn: cols - 1 };
    };
    const colBand = () => {
        const startColumn = rng.int(0, cols - 1);
        return { startColumn, endColumn: Math.min(cols - 1, startColumn + rng.int(0, 1)), startRow: 0, endRow: rows - 1 };
    };
    const structure = opts.structure !== false;
    const sheetOps = opts.sheets !== false;

    // the second group of commands came with the second review of the adapters (R2A-16): each of them reached a
    // defect that the first group could not
    const kind = weighted(rng, [
        ['value', 30], ['values', 8], ['style', 14], ['clearContent', 4], ['clearFormat', 3], ['clearAll', 2],
        ['merge', 6], ['unmerge', 4], ['rowHeight', 3], ['colWidth', 3], ['hideRows', 2], ['showRows', 2], ['hideCols', 2], ['showCols', 2],
        ['moveRange', 3], ['freeze', 2], ['tabColor', 2], ['gridlines', 1], ['rename', sheetOps ? 3 : 0], ['bookName', 1],
        ['insertRow', structure ? 7 : 0], ['removeRow', structure ? 6 : 0], ['insertCol', structure ? 5 : 0], ['removeCol', structure ? 4 : 0],
        ['insertSheet', sheetOps ? 2 : 0], ['removeSheet', sheetOps ? 2 : 0], ['orderSheet', sheetOps ? 2 : 0], ['hideSheet', sheetOps ? 1 : 0], ['showSheet', sheetOps ? 1 : 0],
        ['undo', opts.undo ? 10 : 0], ['redo', opts.undo ? 8 : 0],
        ['special', 6], ['rich', 2], ['custom', 2], ['border', 2], ['wrap', 2], ['mergeAll', 1], ['mergeLine', 1],
        ['moveRows', structure ? 3 : 0], ['moveCols', structure ? 2 : 0], ['moveRangeAcross', 1],
        ['deleteUp', structure ? 2 : 0], ['deleteLeft', structure ? 2 : 0], ['insertDown', structure ? 2 : 0], ['insertRight', structure ? 2 : 0],
        ['autofill', 3], ['reorder', 2], ['appendRow', structure ? 1 : 0], ['copySheet', sheetOps ? 2 : 0], ['renameTaken', sheetOps ? 1 : 0],
        ['rowCount', structure ? 2 : 0], ['colCount', structure ? 2 : 0], ['rowData', 2], ['colData', 2], ['autoHeight', 1],
        ['cancelFreeze', 1], ['defaultStyle', 1], ['textToNumber', 1], ['split', 1],
        ['protectSheet', opts.protection ? 3 : 0], ['protectRange', opts.protection ? 3 : 0], ['unprotectSheet', opts.protection ? 2 : 0],
        // the fifth review of the adapters (R5A-B4): an array formula with a plain cell in its way (the engine's transient
        // blank, R5A-B2) and the fill of a formula (a shared formula group, R5A-B3) were never generated
        ['arrayBlocked', 2], ['fillFormula', 2],
        // the sixth review of the adapters (R6A-B5, R6A-B7, R6A-A5): the primary of a shared formula written over, and a
        // pasted block of styled values; `more` only, so that the runs without it keep their seeds' sequences
        ['anchorWrite', opts.more ? 4 : 0], ['pasteStyled', opts.more ? 3 : 0], ['fillFormula', opts.more ? 3 : 0],
        // the eleventh review of the adapters (R11A-B5; R11A-B4, R11A-B2, R11A-A3, R11A-B1): an imported array whose `ref` is
        // larger than its result, with caches, readers of what the engine does not follow (04 REQ-AD133, REQ-AD134), and
        // volatile arrays (`RANDARRAY`, a spill of random width; the comparison leaves out what they reach, LIM-AD35); the
        // column widths, number formats and workbook names they read are written by `colWidth`, `colData`,
        // `textToNumber`, `bookName`; `props` only, so that the runs without it keep their seeds' sequences
        ['refImport', opts.props ? 3 : 0], ['propReader', opts.props ? 5 : 0], ['volatileArray', opts.props ? 2 : 0],
        // the twelfth review of the adapters (R12A-B5): formulas the engine never ends, typed, and a `LOOKUP` whose result
        // vector a removal of columns, rows or a sheet turns into `#REF!` (04 REQ-AD144); `killers` only, as `props`
        ['killer', opts.killers ? 4 : 0], ['killerRemovable', opts.killers ? 4 : 0],
        // the eighteenth review of the adapters (R18A-B1, REQ-AD192): three-dimensional references between the sheets and
        // readers of the rows and columns a move shifts without naming them, which the author's own structure commands
        // above (`insertRow` … `moveCols`, Univer's commands the formula plugin follows) left on the value of before on the
        // author alone; `spans` only, as `props`
        ['spanFormula', opts.spans ? 5 : 0], ['spanReader', opts.spans ? 3 : 0],
    ] as const);

    switch (kind) {
        case 'value': {
            const r = range(0, 0);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, range: r, value: valueOf(pick(rng, VALUES)) } };
        }
        case 'values': {
            const r = range(1, 2);
            const value: Record<number, Record<number, unknown>> = {};
            for (let i = r.startRow; i <= r.endRow; i++) for (let j = r.startColumn; j <= r.endColumn; j++) (value[i] ??= {})[j] = valueOf(pick(rng, VALUES));
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value } };
        }
        case 'style': {
            const style = pick(rng, [
                { type: 'bl', value: rng.int(0, 1) }, { type: 'it', value: rng.int(0, 1) }, { type: 'fs', value: pick(rng, [10, 14]) },
                { type: 'cl', value: { rgb: pick(rng, ['#f00', '#00f']) } }, { type: 'bg', value: { rgb: pick(rng, ['#ff0', '#0ff']) } },
                { type: 'ul', value: { s: rng.int(0, 1) } }, { type: 'st', value: { s: rng.int(0, 1) } },
                { type: 'n', value: { pattern: pick(rng, ['0.00', '@', '0%']) } }, { type: 'ht', value: rng.int(1, 3) },
                { type: 'bd', value: { t: { s: 1, cl: { rgb: '#000' } }, b: chance(rng, 1, 2) ? { s: 2, cl: { rgb: '#000' } } : null } },
            ]);
            return { name: kind, id: SetStyleCommand.id, params: { ...base, range: range(), style } };
        }
        case 'clearContent':
            return { name: kind, id: ClearSelectionContentCommand.id, params: { ...base, ranges: [range()] } };
        case 'clearFormat':
            return { name: kind, id: ClearSelectionFormatCommand.id, params: { ...base, ranges: [range()] } };
        case 'clearAll':
            return { name: kind, id: ClearSelectionAllCommand.id, params: { ...base, ranges: [range()] } };
        case 'merge': {
            const r = range(2, 2);
            if (r.startRow === r.endRow && r.startColumn === r.endColumn) return undefined;
            return { name: kind, id: AddWorksheetMergeCommand.id, params: { ...base, selections: [r] } };
        }
        case 'unmerge': {
            const merges = ws.getMergeData();
            if (!merges.length) return undefined;
            return { name: kind, id: RemoveWorksheetMergeCommand.id, params: { ...base, ranges: [{ ...pick(rng, merges) }] } };
        }
        case 'rowHeight':
            return { name: kind, id: SetRowHeightCommand.id, params: { ...base, ranges: [rowBand()], value: pick(rng, [24, 30, 48]) } };
        case 'colWidth':
            return { name: kind, id: SetColWidthCommand.id, params: { ...base, ranges: [colBand()], value: pick(rng, [88, 60, 120]) } };
        case 'hideRows':
            return rows > 2 ? { name: kind, id: SetRowHiddenCommand.id, params: { ...base, ranges: [rowBand()] } } : undefined;
        case 'showRows':
            return { name: kind, id: SetSpecificRowsVisibleCommand.id, params: { ...base, ranges: [rowBand()] } };
        case 'hideCols':
            return cols > 2 ? { name: kind, id: SetColHiddenCommand.id, params: { ...base, ranges: [colBand()] } } : undefined;
        case 'showCols':
            return { name: kind, id: SetSpecificColsVisibleCommand.id, params: { ...base, ranges: [colBand()] } };
        case 'moveRange': {
            const fromRange = range(1, 1);
            const h2 = fromRange.endRow - fromRange.startRow;
            const w2 = fromRange.endColumn - fromRange.startColumn;
            const startRow = rng.int(0, rows - 1 - h2);
            const startColumn = rng.int(0, cols - 1 - w2);
            const toRange = { startRow, startColumn, endRow: startRow + h2, endColumn: startColumn + w2 };
            return { name: kind, id: MoveRangeCommand.id, params: { fromRange, toRange, fromUnitId: unitId, fromSubUnitId: subUnitId, toUnitId: unitId, toSubUnitId: subUnitId } };
        }
        case 'freeze': {
            const ySplit = rng.int(0, Math.min(2, rows - 1));
            const xSplit = rng.int(0, Math.min(1, cols - 1));
            return { name: kind, id: SetFrozenCommand.id, params: { ...base, startRow: ySplit ? ySplit : -1, startColumn: xSplit ? xSplit : -1, ySplit, xSplit } };
        }
        case 'tabColor':
            return { name: kind, id: SetTabColorCommand.id, params: { ...base, value: pick(rng, ['#f00', '#0a0', '']) } };
        case 'gridlines':
            return { name: kind, id: ToggleGridlinesCommand.id, params: { ...base, showGridlines: rng.int(0, 1) } };
        case 'rename': {
            const name = pick(rng, ['Data', 'Plan', 'Q1', 'Q2', 'Notes']);
            if (sheets.some((s) => sameName(s.getName(), name))) return undefined;
            return { name: kind, id: SetWorksheetNameCommand.id, params: { ...base, name } };
        }
        case 'bookName':
            return { name: kind, id: SetWorkbookNameCommand.id, params: { unitId, name: pick(rng, ['Budget', 'Report', 'Book']) } };
        case 'insertRow': {
            if (rows >= 12) return undefined;
            const at = rng.int(0, rows - 1);
            const n = rng.int(1, 2);
            const direction = chance(rng, 1, 2) ? Direction.UP : Direction.DOWN;
            const start = direction === Direction.UP ? at : at + 1;
            return { name: kind, id: InsertRowByRangeCommand.id, params: { ...base, direction, range: { startRow: start, endRow: start + n - 1, startColumn: 0, endColumn: cols - 1 } } };
        }
        case 'removeRow': {
            if (rows <= 3) return undefined;
            const n = rng.int(1, 2);
            const at = rng.int(0, rows - n);
            return { name: kind, id: RemoveRowByRangeCommand.id, params: { ...base, range: { startRow: at, endRow: at + n - 1, startColumn: 0, endColumn: cols - 1 } } };
        }
        case 'insertCol': {
            if (cols >= 10) return undefined;
            const at = rng.int(0, cols - 1);
            const direction = chance(rng, 1, 2) ? Direction.LEFT : Direction.RIGHT;
            const start = direction === Direction.LEFT ? at : at + 1;
            return { name: kind, id: InsertColByRangeCommand.id, params: { ...base, direction, range: { startColumn: start, endColumn: start, startRow: 0, endRow: rows - 1 } } };
        }
        case 'removeCol': {
            if (cols <= 3) return undefined;
            const at = rng.int(0, cols - 1);
            return { name: kind, id: RemoveColByRangeCommand.id, params: { ...base, range: { startColumn: at, endColumn: at, startRow: 0, endRow: rows - 1 } } };
        }
        case 'insertSheet': {
            if (sheets.length >= 4) return undefined;
            const id = `u${rng.int(1000, 9999)}`;
            if (book.getSheetBySheetId(id)) return undefined;
            return { name: kind, id: InsertSheetCommand.id, params: { unitId, index: rng.int(0, sheets.length), sheet: { id, rowCount: rng.int(4, 6), columnCount: rng.int(3, 5) } } };
        }
        case 'removeSheet':
            if (visible.length < 2) return undefined;
            return { name: kind, id: RemoveSheetCommand.id, params: { ...base } };
        case 'orderSheet':
            if (sheets.length < 2) return undefined;
            return { name: kind, id: SetWorksheetOrderCommand.id, params: { ...base, order: rng.int(0, sheets.length - 1) } };
        case 'hideSheet':
            if (visible.length < 2) return undefined;
            return { name: kind, id: SetWorksheetHideCommand.id, params: { ...base } };
        case 'showSheet': {
            const hidden = sheets.filter((s) => s.isSheetHidden());
            if (!hidden.length) return undefined;
            return { name: kind, id: SetWorksheetShowCommand.id, params: { unitId, subUnitId: pick(rng, hidden).getSheetId() } };
        }
        case 'undo':
            return { name: kind, id: UndoCommand.id, params: {} };
        case 'redo':
            return { name: kind, id: RedoCommand.id, params: {} };
        case 'special': {
            const value = pick(rng, [
                { v: true }, { v: null }, { f: '=SEQUENCE(2,2)' }, { f: `=${pick(rng, sheets).getName()}!A1+1` }, { custom: { k: rng.int(0, 2) } },
                { v: 'x', custom: { z: 1 } }, { v: 2.5 },
            ]);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, range: range(0, 0), value } };
        }
        case 'rich':
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, range: range(0, 0), value: rich(pick(rng, ['a', 'hello', 'x y z'])) } };
        case 'custom':
            return { name: kind, id: SetRangeCustomMetadataCommand.id, params: { ...base, range: range(1, 1), customMetadata: { custom: pick(rng, [{ k: 1 }, { k: null }, {}, { a: { b: 1 } }]) } } };
        case 'border': {
            const type = pick(rng, ['all', 'outside', 'none', 'top', 'left', 'inside', 'horizontal', 'vertical']);
            return { name: kind, id: SetBorderBasicCommand.id, params: { ...base, ranges: [range()], value: { type, style: rng.int(1, 3), color: pick(rng, ['#000', '#f00']) } } };
        }
        case 'wrap':
            return { name: kind, id: SetTextWrapCommand.id, params: { ...base, range: range(), value: pick(rng, [1, 3]) } };
        case 'mergeAll':
            return { name: kind, id: AddWorksheetMergeAllCommand.id, params: { ...base, selections: [range(2, 2)] } };
        case 'mergeLine':
            return { name: kind, id: pick(rng, [AddWorksheetMergeHorizontalCommand.id, AddWorksheetMergeVerticalCommand.id]), params: { ...base, selections: [range(2, 2)] } };
        case 'moveRows': {
            const from = { ...rowBand(), rangeType: 1 }; // RANGE_TYPE.ROW: Univer only moves whole rows
            const to = rng.int(0, rows);
            return { name: kind, id: MoveRowsCommand.id, params: { ...base, range: from, fromRange: from, toRange: { ...from, startRow: to, endRow: to + from.endRow - from.startRow } } };
        }
        case 'moveCols': {
            const from = { ...colBand(), rangeType: 2 }; // RANGE_TYPE.COLUMN
            const to = rng.int(0, cols);
            return { name: kind, id: MoveColsCommand.id, params: { ...base, range: from, fromRange: from, toRange: { ...from, startColumn: to, endColumn: to + from.endColumn - from.startColumn } } };
        }
        case 'moveRangeAcross': {
            const other = pick(rng, sheets);
            const fromRange = range(1, 1);
            const h2 = fromRange.endRow - fromRange.startRow;
            const w2 = fromRange.endColumn - fromRange.startColumn;
            const startRow = rng.int(0, Math.max(0, other.getRowCount() - 1 - h2));
            const startColumn = rng.int(0, Math.max(0, other.getColumnCount() - 1 - w2));
            const toRange = { startRow, startColumn, endRow: startRow + h2, endColumn: startColumn + w2 };
            return { name: kind, id: MoveRangeCommand.id, params: { fromRange, toRange, fromUnitId: unitId, fromSubUnitId: subUnitId, toUnitId: unitId, toSubUnitId: other.getSheetId() } };
        }
        case 'deleteUp':
            return { name: kind, id: DeleteRangeMoveUpCommand.id, params: { ...base, range: range(1, 1) } };
        case 'deleteLeft':
            return { name: kind, id: DeleteRangeMoveLeftCommand.id, params: { ...base, range: range(1, 1) } };
        case 'insertDown':
            return rows < 14 ? { name: kind, id: InsertRangeMoveDownCommand.id, params: { ...base, range: range(1, 1) } } : undefined;
        case 'insertRight':
            return cols < 10 ? { name: kind, id: InsertRangeMoveRightCommand.id, params: { ...base, range: range(1, 1) } } : undefined;
        case 'autofill': {
            const sourceRange = range(1, 1);
            const n = rng.int(1, 3);
            const targetRange = chance(rng, 1, 2)
                ? { ...sourceRange, startRow: sourceRange.endRow + 1, endRow: Math.min(rows - 1, sourceRange.endRow + n) }
                : { ...sourceRange, startColumn: sourceRange.endColumn + 1, endColumn: Math.min(cols - 1, sourceRange.endColumn + n) };
            if (targetRange.startRow > targetRange.endRow || targetRange.startColumn > targetRange.endColumn) return undefined;
            return { name: kind, id: AutoFillCommand.id, params: { ...base, sourceRange, targetRange, applyType: pick(rng, ['SERIES', 'COPY', 'ONLY_FORMAT', 'NO_FORMAT']) } };
        }
        case 'reorder': {
            const r = range(3, 2);
            const n = r.endRow - r.startRow + 1;
            const perm = Array.from({ length: n }, (_, i) => i);
            for (let i = n - 1; i > 0; i--) {
                const j = rng.int(0, i);
                [perm[i], perm[j]] = [perm[j]!, perm[i]!];
            }
            return { name: kind, id: ReorderRangeCommand.id, params: { ...base, range: r, order: Object.fromEntries(perm.map((p, i) => [r.startRow + i, r.startRow + p])) } };
        }
        case 'appendRow':
            return rows < 14 ? { name: kind, id: AppendRowCommand.id, params: { ...base, cellValue: { [rows]: { 0: { v: 'ap', t: 1 } } }, insertRowNums: 1, maxRows: rows, maxColumns: cols } } : undefined;
        case 'copySheet':
            return sheets.length < 4 ? { name: kind, id: CopySheetCommand.id, params: { ...base } } : undefined;
        case 'renameTaken': {
            // Univer refuses a name that is in use; whatever it does, capture must follow. Names that differ in case
            // only are one name to the model (02 INV-M4)
            const taken = pick(rng, sheets).getName();
            return { name: kind, id: SetWorksheetNameCommand.id, params: { ...base, name: pick(rng, [taken, taken.toUpperCase(), taken.toLowerCase()]) } };
        }
        case 'rowCount':
            return { name: kind, id: SetWorksheetRowCountCommand.id, params: { ...base, rowCount: rng.int(2, 14) } };
        case 'colCount':
            return { name: kind, id: SetWorksheetColumnCountCommand.id, params: { ...base, columnCount: rng.int(2, 10) } };
        case 'rowData':
            return { name: kind, id: SetRowDataCommand.id, params: { ...base, rowData: { [rng.int(0, rows - 1)]: pick(rng, [{ custom: { a: 1 } }, null, { s: { bl: 1 } }, { custom: {} }, { h: 40 }]) } } };
        case 'colData':
            return { name: kind, id: SetColDataCommand.id, params: { ...base, columnData: { [rng.int(0, cols - 1)]: pick(rng, [{ custom: { a: 1 } }, null, { s: { bl: 1 } }, { custom: { b: {} } }, { w: 50 }]) } } };
        case 'autoHeight':
            return { name: kind, id: SetWorksheetRowIsAutoHeightCommand.id, params: { ...base, ranges: [rowBand()], autoHeightType: pick(rng, [BooleanNumber.TRUE, BooleanNumber.FALSE]) } };
        case 'cancelFreeze':
            return { name: kind, id: CancelFrozenCommand.id, params: { ...base } };
        case 'defaultStyle':
            return { name: kind, id: SetWorksheetDefaultStyleCommand.id, params: { ...base, defaultStyle: pick(rng, [{ bl: 1 }, { fs: 14, cl: { rgb: '#00f' } }, null]) } };
        case 'textToNumber':
            return { name: kind, id: TextToNumberCommand.id, params: { ...base, ranges: [range(2, 2)] } };
        case 'split':
            return { name: kind, id: SplitTextToColumnsCommand.id, params: { ...base, range: range(2, 0), delimiter: 8, customDelimiter: ' ' } };
        case 'protectSheet':
            return { name: kind, id: AddWorksheetProtectionCommand.id, params: { unitId, rule: { unitId, subUnitId, permissionId: `p${rng.int(1000, 9999)}`, unitType: 2, name: 'sheet' } } };
        case 'protectRange':
            return { name: kind, id: AddRangeProtectionCommand.id, params: { permissionId: `r${rng.int(1000, 9999)}`, rule: { unitId, subUnitId, ranges: [range(2, 2)], unitType: 3, description: 'range' } } };
        case 'refImport': {
            if (rows < 2 || cols < 2) return undefined;
            const r = rng.int(0, rows - 2);
            const c = rng.int(0, cols - 2);
            const ref = `${colName(c)}${r + 1}:${colName(c + 1)}${r + 2}`;
            const value: Record<number, Record<number, unknown>> = { [r]: { [c]: { f: pick(rng, ['=TRANSPOSE(A1:A1)', '=SEQUENCE(1)', '=A1*2', '=SEQUENCE(2,1)']), ref } } };
            if (chance(rng, 1, 2)) (value[r] ??= {})[c + 1] = { v: rng.int(1, 9), t: 2 };
            if (chance(rng, 1, 2)) (value[r + 1] ??= {})[c] = { v: 'x', t: 1 };
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value } };
        }
        case 'propReader': {
            const r = rng.int(0, rows - 1);
            const c = rng.int(0, cols - 1);
            // a reference that names the workbook (one of the names `bookName` gives), so that a rename makes it available or not
            const qualified = /^[A-Za-z][A-Za-z0-9_]*$/.test(ws.getName()) ? `=[${pick(rng, ['Budget', 'Report', 'Book'])}]${ws.getName()}!A1*10` : '=SHEET()';
            const f = pick(rng, ['=INDEX(CELL("width",B1),1,1)', '=CELL("format",A1)', '=SUMIF(A1:A4,">0",C1)', '=AVERAGEIF(A1:A3,">1",B1)', '=LOOKUP(2,A1:A4,C1:C2)', qualified]);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value: { [r]: { [c]: { f } } } } };
        }
        case 'killer': {
            const f = pick(rng, [
                '=LOOKUP(2,A1:A4,5)', '=LOOKUP(2,A1:A4,"x")', '=LOOKUP(2,A1:A3,SUM(B1:B3))', '=LOOKUP(2,A1:A4,#REF!)', '=SWITCH()', '=TRANSPOSE(Nope!A1:A3)', '=2*LOOKUP(1,A:A,{1,2})',
                // the scans of the round-12 fix (x06, x07)
                '=LOOKUP(2,A1,5)', '=LOOKUP(2,A1:A3,INDIRECT("zz"))', '=LOOKUP(2,A1:A3,IF(A1>0,5,B1:B3))', '=CEILING(A1:A3,Nope!B:B)', '=AVERAGEIF(A1:A3,nope!B1:B3)', '=TRANSPOSE(INDIRECT("Nope!A1:A3"))',
                '=DROP("","")', '=DROP(A1*1,0)',
            ]);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value: { [rng.int(0, rows - 1)]: { [rng.int(0, cols - 1)]: { f } } } } };
        }
        case 'killerRemovable': {
            const other = sheets.find((x) => x !== ws);
            const tab = other && /^[A-Za-z][A-Za-z0-9_]*$/.test(other.getName()) ? `${other.getName()}!B1:B3` : 'B2:B3';
            const f = pick(rng, ['=LOOKUP(3,A1:A4,B1:B4)', '=LOOKUP(2,A1:A3,C2:C3)', `=LOOKUP(2,A1:A3,${tab})`]);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value: { [rng.int(0, rows - 1)]: { [rng.int(0, cols - 1)]: { f } } } } };
        }
        case 'spanFormula': {
            // sheet names written as they are, without quotes (a quoted first sheet is `#NAME?` to the engine, ASM-AD127), the
            // workbook's own `Tab1` … among them (the rule lets `Tab1:Tab2!B2` through, 04 REQ-AD177 point 5), and the formula on
            // another sheet than the two ends (one on a sheet of the span the formula plugin rewrites when that sheet's rows move)
            const plain = sheets.filter((x) => x !== ws && /^[A-Za-z][A-Za-z0-9_]*$/.test(x.getName()));
            if (plain.length < 2) return undefined;
            const a = pick(rng, plain);
            const b = pick(rng, plain.filter((x) => x !== a));
            const f = `=${pick(rng, ['SUM', 'COUNT', 'COUNTA'])}(${a.getName()}:${b.getName()}!${pick(rng, ['B2', 'A1:B3', 'B:B', 'A2:C4'])})`;
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value: { [rng.int(0, rows - 1)]: { [rng.int(0, cols - 1)]: { f } } } } };
        }
        case 'spanReader': {
            const other = pick(rng, sheets);
            if (other === ws || !/^[A-Za-z][A-Za-z0-9_]*$/.test(other.getName())) return undefined;
            const n = other.getName();
            const f = pick(rng, [`=INDEX(${n}!B:B,2)`, `=INDEX(${n}!2:2,2)`, `=MATCH(5,${n}!B:B,0)`, `=SUM(${n}!B:B)`, `=INDIRECT("${n}!B2")`, `=SUMPRODUCT(${n}!B1:B6*ROW(${n}!B1:B6))`]);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value: { [rng.int(0, rows - 1)]: { [rng.int(0, cols - 1)]: { f } } } } };
        }
        case 'volatileArray': {
            const f = pick(rng, ['=RANDARRAY(2,1)', '=RANDARRAY(1,2)', '=SEQUENCE(1,RANDBETWEEN(1,3),100)', '=ROWS(RANDARRAY(2,2))']);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value: { [rng.int(0, rows - 1)]: { [rng.int(0, cols - 1)]: { f } } } } };
        }
        case 'arrayBlocked': {
            // a 2 x 2 array and, in its way, a cell with a style and no value: the engine sets `v: ""` on that cell when it
            // computes, and writes its result a few awaits later (ASM-AD21)
            if (rows < 2 || cols < 2) return undefined;
            const r = rng.int(0, rows - 2);
            const c = rng.int(0, cols - 2);
            const [br, bc] = chance(rng, 1, 2) ? [r, c + 1] : [r + 1, c];
            const value: Record<number, Record<number, unknown>> = { [r]: { [c]: { f: pick(rng, ['=SEQUENCE(2,2)', '=SEQUENCE(2,1)', '=SEQUENCE(1,2)']) } } };
            (value[br] ??= {})[bc] = pick(rng, [{ s: { bl: 1 } }, { s: { it: 1 }, custom: { k: 1 } }]);
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value } };
        }
        case 'fillFormula': {
            // the fill of a cell holding a formula: Univer writes a shared formula group (`si`)
            const formulas: Array<[number, number]> = [];
            ws.getCellMatrix().forValue((r, c, cell) => {
                if (typeof cell?.f === 'string' && cell.f.startsWith('=') && r < rows && c < cols) formulas.push([r, c]);
            });
            if (!formulas.length) return undefined;
            const [r, c] = pick(rng, formulas);
            const sourceRange = { startRow: r, endRow: r, startColumn: c, endColumn: c };
            const n = rng.int(1, 3);
            const targetRange = chance(rng, 1, 2)
                ? { ...sourceRange, startRow: r + 1, endRow: Math.min(rows - 1, r + n) }
                : { ...sourceRange, startColumn: c + 1, endColumn: Math.min(cols - 1, c + n) };
            if (targetRange.startRow > targetRange.endRow || targetRange.startColumn > targetRange.endColumn) return undefined;
            return { name: kind, id: AutoFillCommand.id, params: { ...base, sourceRange, targetRange, applyType: pick(rng, ['SERIES', 'COPY', 'NO_FORMAT']) } };
        }
        case 'anchorWrite': {
            // the primary of a shared-formula group (`f` with `si`): a value, another formula, cleared, or a style only
            const anchors: Array<[number, number]> = [];
            ws.getCellMatrix().forValue((r, c, cell) => {
                if (typeof cell?.si === 'string' && typeof cell.f === 'string' && cell.f !== '' && r < rows && c < cols) anchors.push([r, c]);
            });
            if (!anchors.length) return undefined;
            const [r, c] = pick(rng, anchors);
            const at = { startRow: r, endRow: r, startColumn: c, endColumn: c };
            switch (rng.int(0, 4)) {
                case 0:
                    return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, range: at, value: { v: pick(rng, [9, 'over', '12%']) } } };
                case 1:
                    return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, range: at, value: { f: pick(rng, ['=A1*3', '=B2+1']) } } };
                case 2:
                    return { name: kind, id: ClearSelectionContentCommand.id, params: { ...base, ranges: [at] } };
                case 3: {
                    // the primary and the cell below it in one write: a value over the one, a style on the other (R6A-B7)
                    const below = Math.min(rows - 1, r + 1);
                    const value: Record<number, Record<number, unknown>> = { [r]: { [c]: { v: 7 } } };
                    if (below !== r) value[below] = { [c]: { s: { bl: 1 } } };
                    return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value } };
                }
                default:
                    return { name: kind, id: SetStyleCommand.id, params: { ...base, range: at, style: { type: 'bl', value: 1 } } };
            }
        }
        case 'pasteStyled': {
            // a pasted block: values with styles and number formats, a formula among them now and then
            const r = range(2, 2);
            const value: Record<number, Record<number, unknown>> = {};
            for (let i = r.startRow; i <= r.endRow; i++) {
                for (let j = r.startColumn; j <= r.endColumn; j++) {
                    const s = pick(rng, [{ bl: 1 }, { bg: { rgb: '#ff0' } }, { n: { pattern: '0.00' } }, { it: 1, cl: { rgb: '#f00' } }, { n: { pattern: '@' } }]);
                    (value[i] ??= {})[j] = chance(rng, 1, 6) ? { f: '=A1+1', s } : { v: pick(rng, [1, 2.5, 'x', '007', '12%']), s };
                }
            }
            return { name: kind, id: SetRangeValuesCommand.id, params: { ...base, value } };
        }
        case 'unprotectSheet':
            // a synchronous command that starts its mutation through executeCommand without waiting for it
            return { name: kind, id: DeleteWorksheetProtectionCommand.id, params: { ...base, rule: { unitId, subUnitId, permissionId: 'p0', unitType: 2, name: 'sheet' } } };
    }
}

/**
 * Several actions that capture must see within one flush to be tested at all (R3A-5): a column or row marked and
 * then moved by the removal or move of an earlier one (the marks must follow, M21), a row or column count made
 * smaller and the change undone (what lay beyond must come back, M25), a count changed and a structure command
 * after it. Returns undefined when the workbook is too small for the one picked.
 */
export function genCombo(rng: Rng, h: Headless): { name: string; actions: UserAction[] } | undefined {
    const book = wb(h);
    const sheets = book.getSheets();
    const visible = sheets.filter((s) => !s.isSheetHidden());
    const ws = pick(rng, visible.length ? visible : sheets);
    const unitId = h.unitId;
    const subUnitId = ws.getSheetId();
    const base = { unitId, subUnitId };
    const rows = ws.getRowCount();
    const cols = ws.getColumnCount();
    const kind = weighted(rng, [['colMarkRemove', 3], ['rowMarkRemove', 2], ['colMarkMove', 2], ['rowCountUndo', 2], ['colCountUndo', 2], ['countThenInsert', 1]] as const);
    const colRange = (c: number) => ({ startColumn: c, endColumn: c, startRow: 0, endRow: rows - 1 });
    const rowRange = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: cols - 1 });
    switch (kind) {
        case 'colMarkRemove': {
            if (cols < 3 || rows < 1) return undefined;
            const k = rng.int(1, cols - 1);
            const j = rng.int(0, k - 1);
            return { name: kind, actions: [
                { name: 'colWidth', id: SetColWidthCommand.id, params: { ...base, ranges: [colRange(k)], value: pick(rng, [60, 120, 140]) } },
                { name: 'removeCol', id: RemoveColByRangeCommand.id, params: { ...base, range: colRange(j) } },
            ] };
        }
        case 'rowMarkRemove': {
            if (rows < 4 || cols < 1) return undefined;
            const k = rng.int(1, rows - 1);
            const j = rng.int(0, k - 1);
            return { name: kind, actions: [
                { name: 'rowHeight', id: SetRowHeightCommand.id, params: { ...base, ranges: [rowRange(k)], value: pick(rng, [30, 48]) } },
                { name: 'removeRow', id: RemoveRowByRangeCommand.id, params: { ...base, range: rowRange(j) } },
            ] };
        }
        case 'colMarkMove': {
            if (cols < 3 || rows < 1) return undefined;
            const k = rng.int(0, cols - 1);
            const j = rng.int(0, cols - 1);
            const to = rng.int(0, cols);
            if (to === j || to === j + 1) return undefined;
            const from = { ...colRange(j), rangeType: 2 };
            return { name: kind, actions: [
                { name: 'colWidth', id: SetColWidthCommand.id, params: { ...base, ranges: [colRange(k)], value: pick(rng, [60, 120, 140]) } },
                { name: 'moveCols', id: MoveColsCommand.id, params: { ...base, range: from, fromRange: from, toRange: { ...from, startColumn: to, endColumn: to } } },
            ] };
        }
        case 'rowCountUndo':
            if (rows < 3) return undefined;
            return { name: kind, actions: [
                { name: 'rowCount', id: SetWorksheetRowCountCommand.id, params: { ...base, rowCount: rng.int(1, rows - 1) } },
                { name: 'undo', id: UndoCommand.id, params: {} },
            ] };
        case 'colCountUndo':
            if (cols < 3) return undefined;
            return { name: kind, actions: [
                { name: 'colCount', id: SetWorksheetColumnCountCommand.id, params: { ...base, columnCount: rng.int(1, cols - 1) } },
                { name: 'undo', id: UndoCommand.id, params: {} },
            ] };
        case 'countThenInsert': {
            const n = rng.int(2, 12);
            const at = rng.int(0, n - 1);
            return { name: kind, actions: [
                { name: 'rowCount', id: SetWorksheetRowCountCommand.id, params: { ...base, rowCount: n } },
                { name: 'insertRow', id: InsertRowByRangeCommand.id, params: { ...base, direction: Direction.UP, range: { startRow: at, endRow: at, startColumn: 0, endColumn: Math.max(0, cols - 1) } } },
            ] };
        }
    }
}

/** One mutation of a step that executes several (`genInFlight`): `sync` by `syncExecuteCommand`, else not awaited. */
export interface InFlightStep {
    id: string;
    params: Record<string, unknown>;
    sync: boolean;
}

/**
 * Structure and sheet mutations an application executes with `executeCommand` and does not await (the sixth review of
 * the adapters, R6A-B1, B2, B5): their reports come microtasks later, and the mutations after them in the same step run
 * before those reports. Univer's own commands never leave one in flight (they use `syncExecuteCommand`), so only this
 * reaches it: a sheet inserted and a structure mutation on it; a structure mutation, then its sheet removed and
 * inserted again under its id; a sheet removed and inserted again; a structure mutation and a write on its sheet; two
 * structure mutations. Undefined when the workbook does not fit the one picked.
 */
export function genInFlight(rng: Rng, h: Headless): { name: string; steps: InFlightStep[] } | undefined {
    const book = wb(h);
    const sheets = book.getSheets();
    const ws = pick(rng, sheets);
    const unitId = h.unitId;
    const subUnitId = ws.getSheetId();
    const rows = ws.getRowCount();
    const cols = ws.getColumnCount();
    if (rows < 2 || cols < 2) return undefined;
    const kind = weighted(rng, [['insertSheetThenStructure', 3], ['structureThenReinsert', 2], ['removeThenReinsert', 2], ['structureThenWrite', 3], ['twoStructures', 2]] as const);
    const freshName = () => {
        for (;;) {
            const name = `T${rng.int(100, 999)}`;
            if (!sheets.some((s) => sameName(s.getName(), name))) return name;
        }
    };
    const newSheet = (id: string, r: number, c: number) =>
        mergeWorksheetSnapshotWithDefault({ id, name: freshName(), rowCount: r, columnCount: c, cellData: { 0: { 0: { v: `n${rng.int(0, 99)}`, t: 1 } }, 1: { 1: { v: rng.int(0, 9), t: 2 } } } } as never) as unknown as Record<string, unknown>;
    const structure = (sheet: string, r: number, c: number): InFlightStep | undefined => {
        switch (rng.int(0, 4)) {
            case 0: {
                const at = rng.int(0, r - 1);
                return { id: 'sheet.mutation.insert-row', params: { unitId, subUnitId: sheet, range: { startRow: at, endRow: at + rng.int(0, 1), startColumn: 0, endColumn: c - 1 } }, sync: false };
            }
            case 1: {
                if (r < 3) return undefined;
                const at = rng.int(0, r - 2);
                return { id: 'sheet.mutation.remove-rows', params: { unitId, subUnitId: sheet, range: { startRow: at, endRow: at, startColumn: 0, endColumn: c - 1 } }, sync: false };
            }
            case 2: {
                const at = rng.int(0, c - 1);
                return { id: 'sheet.mutation.insert-col', params: { unitId, subUnitId: sheet, range: { startRow: 0, endRow: r - 1, startColumn: at, endColumn: at } }, sync: false };
            }
            case 3: {
                if (c < 3) return undefined;
                const at = rng.int(0, c - 2);
                return { id: 'sheet.mutation.remove-col', params: { unitId, subUnitId: sheet, range: { startRow: 0, endRow: r - 1, startColumn: at, endColumn: at } }, sync: false };
            }
            default: {
                const from = rng.int(0, r - 1);
                const to = rng.int(0, r);
                if (to === from || to === from + 1) return undefined;
                return { id: 'sheet.mutation.move-rows', params: { unitId, subUnitId: sheet, sourceRange: { startRow: from, endRow: from, startColumn: 0, endColumn: c - 1 }, targetRange: { startRow: to, endRow: to, startColumn: 0, endColumn: c - 1 } }, sync: false };
            }
        }
    };
    const write = (sheet: string, r: number, c: number): InFlightStep => ({
        id: 'sheet.mutation.set-range-values',
        params: { unitId, subUnitId: sheet, cellValue: { [rng.int(0, r - 1)]: { [rng.int(0, c - 1)]: { v: `w${rng.int(0, 99)}`, t: 1 } } } },
        sync: chance(rng, 1, 2),
    });
    const removal = (sheet: string, sync: boolean): InFlightStep => ({ id: 'sheet.mutation.remove-sheet', params: { unitId, subUnitId: sheet, subUnitName: book.getSheetBySheetId(sheet)?.getName() ?? '' }, sync });
    const insertion = (id: string, index: number, sync: boolean, r = rng.int(3, 6), c = rng.int(3, 5)): InFlightStep => ({ id: 'sheet.mutation.insert-sheet', params: { unitId, index, sheet: newSheet(id, r, c) }, sync });
    const steps: Array<InFlightStep | undefined> = [];
    switch (kind) {
        case 'insertSheetThenStructure': {
            if (sheets.length >= 4) return undefined;
            const id = `i${rng.int(1000, 9999)}`;
            if (book.getSheetBySheetId(id)) return undefined;
            const r = rng.int(3, 6);
            const c = rng.int(3, 5);
            steps.push(insertion(id, rng.int(0, sheets.length), false, r, c), structure(id, r, c));
            break;
        }
        case 'structureThenReinsert': {
            if (sheets.length < 2) return undefined;
            const index = book.getSheetOrders().indexOf(subUnitId);
            steps.push(structure(subUnitId, rows, cols), removal(subUnitId, true), insertion(subUnitId, Math.max(0, index), true));
            break;
        }
        case 'removeThenReinsert': {
            if (sheets.length < 2) return undefined;
            const index = book.getSheetOrders().indexOf(subUnitId);
            steps.push(removal(subUnitId, chance(rng, 2, 3)), insertion(subUnitId, Math.max(0, index), chance(rng, 1, 2)));
            break;
        }
        case 'structureThenWrite':
            steps.push(structure(subUnitId, rows, cols), write(subUnitId, rows, cols));
            break;
        case 'twoStructures': {
            const other = pick(rng, sheets);
            steps.push(structure(subUnitId, rows, cols), structure(other.getSheetId(), other.getRowCount(), other.getColumnCount()));
            break;
        }
    }
    const kept = steps.filter((x): x is InFlightStep => x !== undefined);
    return kept.length ? { name: kind, steps: kept } : undefined;
}

/**
 * Execute the mutations of `genInFlight`: each in turn, the async ones not awaited until all have been started.
 * Returns how many Univer accepted. Never throws.
 */
export async function actInFlight(h: Headless, steps: readonly InFlightStep[]): Promise<number> {
    let ok = 0;
    const pending: Array<Promise<unknown>> = [];
    for (const s of steps) {
        const params = JSON.parse(JSON.stringify(s.params)) as Record<string, unknown>;
        try {
            if (s.sync) ok += h.commands.syncExecuteCommand(s.id, params) ? 1 : 0;
            else pending.push(Promise.resolve(h.commands.executeCommand(s.id, params)).then((x) => (ok += x ? 1 : 0), () => undefined));
        } catch {
            // a refusal (REQ-AD79) or a mutation Univer cannot execute here
        }
    }
    await Promise.all(pending);
    return ok;
}

function valueOf(x: number | string): Record<string, unknown> {
    if (typeof x === 'string' && x.startsWith('=')) return { f: x };
    return { v: x };
}

/** Execute an action. Returns whether Univer accepted it. Never throws for a refused command. */
export async function act(h: Headless, a: UserAction): Promise<boolean> {
    try {
        // a copy: Univer keeps (and may change) the objects it is given, and a test may print the action afterwards
        return !!(await h.commands.executeCommand(a.id, JSON.parse(JSON.stringify(a.params))));
    } catch {
        return false;
    }
}
