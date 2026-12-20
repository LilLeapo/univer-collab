/**
 * Apply adapter (spec 04 §3): bring a Univer workbook to the state the model has after an operation.
 *
 * Remote operations are not replayed as the author's mutations. The model is the authority: after the model
 * has applied the op, this adapter writes the resulting state of everything the op touched, with explicit
 * values, so that nothing depends on what the receiving replica happened to contain.
 */
import type { IWorksheetData, Workbook, Worksheet } from '@univerjs/core';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import type { Book, Cell, CellsPatch, Json, JsonObject, Op, Props, Rect, Sheet } from '@univer-collab/ot';
import {
    applyOp, AXIS_CUSTOM_ROOM, canon, CELL_CUSTOM_ROOM, cleanJson, COL_PROP_KEYS, compact, CONTENT_ROOM, diffProps, fitsIn, isAllowedKey, isFormulaContent, isHiddenValue, normStyle, rectKey, rectToRange, ROW_PROP_KEYS,
    SHEET_PROP_KEYS, sheetToJson, sheetToRaw, STYLE_FIELD_ROOM, unflattenStyle,
} from '@univer-collab/ot';
import { dirty, groupFormulas, groupsChanged, membersOf, orphanResults } from './engine';
import { AdapterError, exec, mergesOf, readCell, readProps, readSheet, type UniverHandle, workbookOf, worksheetOf } from './handle';
import { plainJson } from './plain';

const M = {
    setRangeValues: 'sheet.mutation.set-range-values',
    setRowData: 'sheet.mutation.set-row-data',
    setColData: 'sheet.mutation.set-col-data',
    addMerge: 'sheet.mutation.add-worksheet-merge',
    removeMerge: 'sheet.mutation.remove-worksheet-merge',
    insertRow: 'sheet.mutation.insert-row',
    insertCol: 'sheet.mutation.insert-col',
    removeRows: 'sheet.mutation.remove-rows',
    removeCol: 'sheet.mutation.remove-col',
    moveRows: 'sheet.mutation.move-rows',
    moveCols: 'sheet.mutation.move-columns',
    insertSheet: 'sheet.mutation.insert-sheet',
    removeSheet: 'sheet.mutation.remove-sheet',
    setOrder: 'sheet.mutation.set-worksheet-order',
    setName: 'sheet.mutation.set-worksheet-name',
    setHidden: 'sheet.mutation.set-worksheet-hidden',
    setTabColor: 'sheet.mutation.set-tab-color',
    setFrozen: 'sheet.mutation.set-frozen',
    toggleGridlines: 'sheet.mutation.toggle-gridlines',
    setGridlinesColor: 'sheet.mutation.set-gridlines-color',
    setDefaultStyle: 'sheet.mutation.set-worksheet-default-style',
    setWorkbookName: 'sheet.mutation.set-workbook-name',
} as const;

/** Content keys Univer overwrites on a cell write; listing them all makes the write independent of the old cell. */
const CONTENT_RESET: JsonObject = { v: null, t: null, f: null, si: null, p: null, ref: null, xf: null, ft: null, fd: null };

export const ROW_KEYS = ROW_PROP_KEYS;
export const COL_KEYS = COL_PROP_KEYS;

/** Sheet properties no Univer mutation changes (R2A-13): written into the worksheet configuration itself (REQ-AD60). */
const CONFIG_ONLY: ReadonlySet<string> = new Set(['defaultRowHeight', 'defaultColumnWidth', 'rightToLeft']);

interface Touched {
    c: boolean;
    /** style keys the patch writes, or undefined when it leaves the style alone */
    s: readonly string[] | undefined;
    x: boolean;
}

/** A JSON copy, by the one helper (REQ-AD74). */
const plain = plainJson;

/**
 * What to send for one cell so that the Univer cell ends up equal to `cell` in the groups the patch touched.
 *
 * Two Univer behaviours shape this (spec 04 §3.2):
 *  - the formula plugin removes a cell's formula when a write to that cell does not restate it, unless the
 *    write consists of `s` alone. So a formula cell gets either a pure style write or its formula restated;
 *  - any write that does not restate the value (style, custom metadata) makes Univer re-derive the type of a value
 *    it holds without one (`mergeCellData`, ASM-AD4), so the value and type the model holds are repeated with every
 *    such write to a cell that has a value (REQ-AD41, R3A-2).
 */
function cellWrite(cell: Cell | undefined, touched: Touched): JsonObject | null {
    if (!cell) return null;
    const out: JsonObject = {};
    const formula = cell.c !== undefined && isFormulaContent(cell.c);
    if (touched.c) {
        Object.assign(out, CONTENT_RESET, cell.c ? plain(cell.c) : {});
        if (formula) {
            out.v = null;
            out.t = null;
        }
    }
    if (touched.s) out.s = unflattenStyle(cell.s) ?? null;
    if (touched.x) out.custom = cell.x === undefined ? null : plain(cell.x);
    // Univer re-derives the type of a value it holds without one on every write that leaves the value alone, not
    // only on a change of the number format (04 §7 #10), and for custom metadata as for styles (R3A-2): the value
    // and type the model holds are always repeated.
    if (!touched.c && !formula && cell.c && cell.c.v !== undefined) {
        out.v = cell.c.v;
        out.t = cell.c.t ?? null;
    }
    if (formula && !touched.c && !isStyleOnly(out)) Object.assign(out, plain(cell.c));
    return out;
}

function isStyleOnly(write: JsonObject | null): boolean {
    if (!write) return false;
    const keys = Object.keys(write);
    return keys.length === 1 && keys[0] === 's';
}

function propsWrite(props: Props | undefined, keys: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = props && props[k] !== undefined ? plainJson(props[k]) : undefined;
    return out;
}

/**
 * Make the merges of a Univer sheet equal to the model's. Univer shifts merges itself on structural mutations, with
 * its own rules. Keyed by rectangle, so linear in the number of merges (R2A-10), Univer's own work included: a sheet
 * with a stale merge has all its merges taken away by one range and the model's added back (`clearMerges`, RW-A1).
 */
export function reconcileMerges(h: UniverHandle, sheetId: string, want: readonly Rect[]): void {
    const ws = worksheetOf(h, sheetId);
    if (!ws) throw new AdapterError('apply-mismatch', `sheet ${sheetId} is missing in Univer`);
    // Univer only shifts the merges that lie wholly beyond a structural change; the ones the change cuts through
    // stay where they were, and a shifted merge can land exactly on such a leftover. So besides merges the model
    // does not have, anything present more than once is stale too.
    const wanted = new Set(want.map(rectKey));
    const count = new Map<string, number>();
    const current = mergesOf(ws);
    for (const m of current) count.set(rectKey(m), (count.get(rectKey(m)) ?? 0) + 1);
    const stale = current.filter((m) => !wanted.has(rectKey(m)) || count.get(rectKey(m))! > 1);
    // not the stale ones by their own ranges: Univer tests each given range against each merge it lists (ASM-AD134),
    // 10 000 ranges on a sheet of 100 000 merges took 12 s (RW-A1)
    if (stale.length) clearMerges(h, sheetId, ws);
    // removal is by intersection, so read again before adding
    const have = new Set(mergesOf(ws).map(rectKey));
    const missing = want.filter((w) => !have.has(rectKey(w)));
    if (missing.length) exec(h, M.addMerge, { unitId: h.unitId, subUnitId: sheetId, ranges: missing.map(rectToRange) });
    const after = mergesOf(ws);
    const got = new Set(after.map(rectKey));
    if (after.length !== want.length || got.size !== wanted.size || !want.every((w) => got.has(rectKey(w)))) {
        throw new AdapterError('apply-mismatch', `merges of sheet ${sheetId} could not be reconciled`, { want: want.length, after: after.length });
    }
}

/**
 * Take every merge of a Univer sheet away, in work linear in them (RW-A1, ASM-AD134): Univer removes by intersection,
 * each range given against each merge it lists, so one range that covers them all (the box of their coordinates)
 * costs one pass and one rebuild of its merge cache, of an empty list. What that range does not meet (a merge Univer
 * holds with coordinates that are not numbers) is removed by its own range after it.
 */
function clearMerges(h: UniverHandle, sheetId: string, ws: Worksheet): void {
    const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
    let r0 = Number.POSITIVE_INFINITY;
    let r1 = Number.NEGATIVE_INFINITY;
    let c0 = Number.POSITIVE_INFINITY;
    let c1 = Number.NEGATIVE_INFINITY;
    for (const m of ws.getMergeData()) {
        for (const r of [m.startRow, m.endRow]) {
            if (!finite(r)) continue;
            r0 = Math.min(r0, r);
            r1 = Math.max(r1, r);
        }
        for (const c of [m.startColumn, m.endColumn]) {
            if (!finite(c)) continue;
            c0 = Math.min(c0, c);
            c1 = Math.max(c1, c);
        }
    }
    if (r0 <= r1 && c0 <= c1) exec(h, M.removeMerge, { unitId: h.unitId, subUnitId: sheetId, ranges: [{ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 }] });
    const left = mergesOf(ws);
    if (left.length) exec(h, M.removeMerge, { unitId: h.unitId, subUnitId: sheetId, ranges: left.map(rectToRange) });
}

/**
 * Remove what a Univer sheet keeps at or beyond `rows` / `cols` (default: its own counts). Univer keeps the cells,
 * row and column data of a shrunk sheet and shows them again when it grows (R2A-6); the model has no place for
 * them, so they are dropped (REQ-AD61). What the drop makes the formula plugin rewrite inside the counts is put back
 * (REQ-AD168, R15A-B3): a dropped cell that is the primary of a shared formula makes the plugin turn a member inside
 * into the primary (ASM-AD30); the members inside are written back as they were before the drop, the way REQ-AD81
 * writes members back. A member left with no primary has the result it was computed with before taken away
 * (`orphanResults`, REQ-AD178, R16A-A3): the engine reads the formulas from the cells at each calculation's start
 * (ASM-AD131) and no longer computes it, and its old value stayed. A group that loses a formula cell here has its members
 * inside told to the engine (REQ-AD228 for this write of the adapters' own, which capture does not hear; P26A-C1): the
 * engine computes them by the group's last formula cell (ASM-AD153), is told of the cells written only (ASM-AD66), and the
 * members kept what the dropped cell computed. Linear in the cells the sheet keeps.
 */
export function dropBeyond(h: UniverHandle, sheetId: string, rows?: number, cols?: number): void {
    const ws = worksheetOf(h, sheetId);
    if (!ws) return;
    const rowLimit = rows ?? ws.getRowCount();
    const colLimit = cols ?? ws.getColumnCount();
    const inside = (i: number, limit: number) => Number.isInteger(i) && i >= 0 && i < limit;
    const cellValue: Record<string, Record<string, null>> = {};
    let cells = false;
    const matrix = ws.getCellMatrix().getMatrix() as unknown as Record<string, Record<string, unknown> | undefined>;
    // the groups of the shared formulas a dropped cell belongs to
    const groups = new Set<string>();
    for (const rk of Object.keys(matrix)) {
        const rowInside = inside(Number(rk), rowLimit);
        for (const ck of Object.keys(matrix[rk] ?? {})) {
            if (rowInside && inside(Number(ck), colLimit)) continue;
            (cellValue[rk] ??= {})[ck] = null;
            cells = true;
            const x = matrix[rk]![ck] as { f?: unknown; si?: unknown } | null | undefined;
            if (typeof x?.si === 'string' && x.si !== '') groups.add(x.si);
        }
    }
    // their members inside the counts, as they are before the drop
    const before = new Map<string, Cell | undefined>();
    if (groups.size) {
        for (const rk of Object.keys(matrix)) {
            if (!inside(Number(rk), rowLimit)) continue;
            for (const ck of Object.keys(matrix[rk] ?? {})) {
                const si = (matrix[rk]![ck] as { si?: unknown } | null | undefined)?.si;
                if (inside(Number(ck), colLimit) && typeof si === 'string' && groups.has(si)) before.set(`${rk},${ck}`, readCell(h, sheetId, Number(rk), Number(ck)));
            }
        }
    }
    // the formula cells of groups among the dropped cells, before and after the drop: REQ-AD228's own rule (`groupsChanged`)
    const formulasBefore = cells ? groupFormulas(h, sheetId, cellValue) : undefined;
    if (cells) exec(h, M.setRangeValues, { unitId: h.unitId, subUnitId: sheetId, cellValue });
    if (before.size) {
        const back: Record<string, Record<string, JsonObject | null>> = {};
        let any = false;
        for (const [key, was] of before) {
            const [r, c] = key.split(',').map(Number) as [number, number];
            if (canon(was as never) === canon(readCell(h, sheetId, r, c) as never)) continue;
            (back[r] ??= {})[c] = cellWrite(was, ALL_GROUPS);
            any = true;
        }
        if (any) exec(h, M.setRangeValues, { unitId: h.unitId, subUnitId: sheetId, cellValue: back, isOverrideStyle: true });
    }
    // a member left inside whose group's primary was dropped keeps the result its engine computed before (round 16,
    // R16A-A3, REQ-AD178): the model reads it as its `si` alone, and a fresh Univer shows nothing there (REQ-AD90)
    orphanResults(h, sheetId, groups);
    const { left } = groupsChanged(formulasBefore, cells ? groupFormulas(h, sheetId, cellValue) : new Map());
    const told = left.size ? membersOf(h, sheetId, left) : [];
    if (told.length) dirty(h, sheetId, told);
    const rowData: Record<string, null> = {};
    for (const k of Object.keys(ws.getRowManager().getRowData())) if (!inside(Number(k), rowLimit)) rowData[k] = null;
    if (Object.keys(rowData).length) exec(h, M.setRowData, { unitId: h.unitId, subUnitId: sheetId, rowData });
    const columnData: Record<string, null> = {};
    for (const k of Object.keys(ws.getColumnManager().getColumnData())) if (!inside(Number(k), colLimit)) columnData[k] = null;
    if (Object.keys(columnData).length) exec(h, M.setColData, { unitId: h.unitId, subUnitId: sheetId, columnData });
}

/** Make the freeze of a Univer sheet equal to the model's: Univer may move it itself on a structural change (R2A-8). */
function reconcileFreeze(h: UniverHandle, sheetId: string, sheet: Sheet): void {
    const wb = workbookOf(h);
    const ws = wb.getSheetBySheetId(sheetId);
    if (!ws) return;
    const want = (sheet.props.freeze ?? { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 }) as JsonObject;
    if (canon(readProps(wb, ws).freeze ?? null) === canon(want)) return;
    exec(h, M.setFrozen, { unitId: h.unitId, subUnitId: sheetId, startRow: want.startRow, startColumn: want.startColumn, xSplit: want.xSplit, ySplit: want.ySplit });
}

/**
 * The model's sheet for an operation addressed to `sheetId`, or undefined when neither side has it (an operation on
 * a sheet removed meanwhile). A sheet that only one side has is a divergence that is reported (04 §7 #8, ENG-7).
 */
function bothHave(h: UniverHandle, model: Book, sheetId: string): Sheet | undefined {
    const sheet = model.sheets.get(sheetId);
    const ws = worksheetOf(h, sheetId);
    if (!sheet && !ws) return undefined;
    if (!sheet || !ws) throw new AdapterError('apply-mismatch', `sheet ${sheetId} exists ${sheet ? 'in the model but not in Univer' : 'in Univer but not in the model'}`);
    return sheet;
}

/**
 * After a structural mutation: the sizes must be the model's; merges and freeze are brought to the model's, the merges
 * at the end of the entry when they are owed (`owed`, RW-A1).
 */
function afterStructure(h: UniverHandle, sheetId: string, sheet: Sheet, owed?: Set<string>): void {
    const ws = worksheetOf(h, sheetId)!;
    if (ws.getRowCount() !== sheet.rowCount || ws.getColumnCount() !== sheet.colCount) {
        throw new AdapterError('apply-mismatch', `sheet ${sheetId} has ${ws.getRowCount()} x ${ws.getColumnCount()} cells after a structural change, the model ${sheet.rowCount} x ${sheet.colCount}`);
    }
    if (!owed?.has(sheetId)) reconcileMerges(h, sheetId, sheet.merges);
    reconcileFreeze(h, sheetId, sheet);
}

/**
 * Before a structure mutation of an entry (RW-A1): the sheet's merges taken away from Univer, once, and owed to the end
 * of the entry. Univer's merge controller answers every row or column insertion, removal or move with `setMergeData`,
 * a rebuild of the whole merge cache (ASM-AD134): of an empty list now.
 */
function bareMerges(h: UniverHandle, sheetId: string, owed: Set<string>): void {
    const ws = worksheetOf(h, sheetId)!;
    if (ws.getMergeData().length === 0) return;
    clearMerges(h, sheetId, ws);
    owed.add(sheetId);
}

/**
 * Apply the operations of one entry (a remote changeset, or what a load writes) to the model and to Univer, in their
 * order (REQ-AD174, RW-A1). The merges of a sheet are written once, at the end, for all of the entry's operations:
 * a `merges.add` or `merges.remove` writes nothing to Univer, a structure operation takes the sheet's merges away
 * before its mutation (`bareMerges`), a `sheet.insert` makes the sheet without them; and after the last operation
 * every such sheet that both sides still have is brought to the model's merges (`reconcileMerges`: at most two merge
 * mutations, each linear in the sheet's merges). So the entry rebuilds Univer's merge cache of a sheet a bounded number
 * of times, not once per operation: Univer rebuilds the whole cache at each merge mutation and at each structure
 * mutation (ASM-AD134), 13 ms at the bound for a block, 27 ms for whole rows, 2 000 times in a changeset of 2 000
 * operations. Between the first such operation and the end, what Univer lists as the sheet's merges is not the model's
 * (LIM-AD61); every other write of the entry is as before.
 *
 * True when a run of insertions and removals came to nothing and was written as no mutation (`writeRun`): no structure
 * mutation brought the full calculation that follows one (REQ-AD102), which the client that made the run had, and the
 * caller asks for it (REQ-AD237).
 */
export function applyAllToUniver(h: UniverHandle, model: Book, ops: readonly Op[]): boolean {
    const owed = new Set<string>();
    let unwritten = false;
    for (let i = 0; i < ops.length; ) {
        // a run of insertions and removals of rows (or columns) of one sheet: written as what the run makes of the sheet
        // (REQ-AD191, R17A-A3), one mutation for each block of rows removed or inserted, when that is fewer
        const run = Math.max(1, structureRun(ops, i));
        const wrote = run > 1 ? writeRun(h, model, ops.slice(i, i + run) as AxisOp[], owed) : undefined;
        if (wrote !== undefined) {
            if (wrote === 0) unwritten = true;
            i += run;
            continue;
        }
        for (const op of ops.slice(i, i + run)) {
            applyOp(model, op);
            applyToUniver(h, model, op, owed);
        }
        i += run;
    }
    for (const id of owed) {
        const sheet = bothHave(h, model, id);
        if (sheet) reconcileMerges(h, id, sheet.merges);
    }
    return unwritten;
}

/** An insertion or a removal of rows or columns. */
type AxisOp = Extract<Op, { t: 'rows.insert' | 'rows.remove' | 'cols.insert' | 'cols.remove' }>;

const isAxisOp = (op: Op | undefined): op is AxisOp => op !== undefined && (op.t === 'rows.insert' || op.t === 'rows.remove' || op.t === 'cols.insert' || op.t === 'cols.remove');

/** How many operations from `i` are insertions and removals of one axis of one sheet, one after the other (`structureRun`). */
function structureRun(ops: readonly Op[], i: number): number {
    const first = ops[i];
    if (!isAxisOp(first)) return 0;
    const rows = first.t.startsWith('rows');
    let j = i + 1;
    for (let x = ops[j]; isAxisOp(x) && x.sheet === first.sheet && x.t.startsWith('rows') === rows; x = ops[++j]);
    return j - i;
}

/**
 * What a run of insertions and removals of one axis of one sheet makes of it (REQ-AD191): the indexes of before that are
 * removed, and where the new (empty) lines stand after, each as blocks. Insertions and removals never reorder what they
 * keep, so the run is these removals (from the last block back) and then these insertions (from the first block on).
 * Undefined when an operation does not fit the lines it is given (the model's apply checks them, so it is not met).
 */
function netRun(count: number, run: readonly AxisOp[]): { removed: Array<[number, number]>; inserted: Array<[number, number]> } | undefined {
    // the lines now, in blocks: of before (`from`, `n`) or new (`from` -1)
    let blocks: Array<{ from: number; n: number }> = count > 0 ? [{ from: 0, n: count }] : [];
    let total = count;
    for (const op of run) {
        const insert = op.t.endsWith('insert');
        if (!Number.isInteger(op.at) || !Number.isInteger(op.n) || op.n <= 0 || op.at < 0 || op.at > total || (!insert && op.at + op.n > total)) return undefined;
        const next: Array<{ from: number; n: number }> = [];
        let at = 0;
        for (const b of blocks) {
            const lo = at;
            const hi = at + b.n;
            at = hi;
            const cut = (a: number, z: number) => {
                if (z > a) next.push({ from: b.from < 0 ? -1 : b.from + (a - lo), n: z - a });
            };
            if (insert) {
                if (op.at > lo && op.at < hi) {
                    cut(lo, op.at);
                    next.push({ from: -1, n: op.n });
                    cut(op.at, hi);
                } else {
                    if (op.at === lo) next.push({ from: -1, n: op.n });
                    cut(lo, hi);
                }
            } else {
                cut(lo, Math.min(hi, op.at));
                cut(Math.max(lo, op.at + op.n), hi);
            }
        }
        if (insert && op.at === total) next.push({ from: -1, n: op.n });
        // inserted once only: a block a line ends before is followed by the one that starts there
        const joined: Array<{ from: number; n: number }> = [];
        for (const b of next) {
            const last = joined[joined.length - 1];
            if (last && ((last.from < 0 && b.from < 0) || (last.from >= 0 && b.from === last.from + last.n))) last.n += b.n;
            else joined.push({ ...b });
        }
        blocks = joined;
        total += insert ? op.n : -op.n;
    }
    const removed: Array<[number, number]> = [];
    let kept = 0;
    for (const b of blocks) {
        if (b.from < 0) continue;
        if (b.from > kept) removed.push([kept, b.from - kept]);
        kept = b.from + b.n;
    }
    if (count > kept) removed.push([kept, count - kept]);
    const inserted: Array<[number, number]> = [];
    let at = 0;
    for (const b of blocks) {
        if (b.from < 0) inserted.push([at, b.n]);
        at += b.n;
    }
    return { removed, inserted };
}

/**
 * Write a run of insertions and removals of one axis of one sheet (REQ-AD191, R17A-A3) as what it makes of the sheet
 * (`netRun`), when that takes fewer mutations than the run: Univer's own cost of each such mutation grows with the sheet's
 * lines (ASM-AD141: 11 to 17 ms on a sheet of 1 048 576 rows), and a run that takes a line out and puts a new one in again
 * and again costs one removal and one insertion. The model takes every operation of the run, as one by one; Univer's
 * counts, merges and freeze are checked and brought to the model's once, after the run (`afterStructure`). The number
 * of mutations written (0 for a run that comes to nothing: a row inserted and removed again); undefined, and nothing
 * done, when the run is written one by one.
 */
function writeRun(h: UniverHandle, model: Book, run: readonly AxisOp[], owed: Set<string>): number | undefined {
    const id = run[0]!.sheet;
    const before = model.sheets.get(id);
    if (!before || !worksheetOf(h, id)) return undefined;
    const rows = run[0]!.t.startsWith('rows');
    const net = netRun(rows ? before.rowCount : before.colCount, run);
    if (!net || net.removed.length + net.inserted.length >= run.length) return undefined;
    for (const op of run) applyOp(model, op);
    const sheet = bothHave(h, model, id)!;
    bareMerges(h, id, owed);
    // the other axis: what the model has, which the run does not change
    const range = (at: number, n: number) => (rows ? { startRow: at, endRow: at + n - 1, startColumn: 0, endColumn: Math.max(0, sheet.colCount - 1) } : { startRow: 0, endRow: Math.max(0, sheet.rowCount - 1), startColumn: at, endColumn: at + n - 1 });
    for (const [at, n] of [...net.removed].reverse()) exec(h, rows ? M.removeRows : M.removeCol, { unitId: h.unitId, subUnitId: id, range: range(at, n) });
    for (const [at, n] of net.inserted) exec(h, rows ? M.insertRow : M.insertCol, { unitId: h.unitId, subUnitId: id, range: range(at, n) });
    afterStructure(h, id, sheet, owed);
    return net.removed.length + net.inserted.length;
}

/** Whether a key the model does not allow (`isAllowedKey`, 02 REQ-M41) is anywhere in `x`. */
function holdsDisallowedKey(x: Json): boolean {
    if (x === null || typeof x !== 'object') return false;
    if (Array.isArray(x)) return x.some(holdsDisallowedKey);
    for (const k of Object.keys(x)) if (!isAllowedKey(k) || holdsDisallowedKey(x[k]!)) return true;
    return false;
}

/**
 * A value Univer holds where the model keeps arbitrary JSON, as the comparison of REQ-AD69 takes it (REQ-AD75): as it
 * is when extraction keeps it as it is at its place; otherwise as extraction reads it there (`read`, with the room of
 * the place, 02 REQ-M42), so that what the model does not keep of it is no difference to repair and Univer keeps it
 * (LIM-AD17). Extraction keeps a plain JSON value as it is exactly when no key the model does not allow (REQ-M41) is
 * anywhere in it and it has no more levels than the room of its place (REQ-M42): one predicate with extraction. A key
 * the model does not read at all (`room` undefined) is taken as it is. Undefined when nothing is left.
 */
function heldValue(v: unknown, room?: number, read: (x: Json, room: number) => Json | undefined = cleanJson): Json | undefined {
    const copy = plain(v as Json);
    if (room === undefined || (!holdsDisallowedKey(copy) && fitsIn(copy, room))) return copy;
    return read(copy, room);
}

/**
 * A style as Univer holds it (`heldValue`), an id resolved through the styles table; undefined when nothing is left.
 * The model reads a style by `normStyle`, every field within STYLE_FIELD_ROOM (02 REQ-M42). The fields lie below the
 * style, so a style that fits that room has every field within it; one that does not (or holds a key the model does
 * not allow) is compared as the model reads it.
 */
function heldStyle(wb: Workbook, value: unknown): Json | undefined {
    const style = typeof value === 'string' ? wb.getStyles().get(value) : value;
    // an id the table does not have is held, though it names nothing: it is not the same as no style (REQ-AD69)
    if (typeof value === 'string' && !style) return { missingStyle: value };
    return heldValue(style, STYLE_FIELD_ROOM, (x) => normStyle(x));
}

/** A sheet setting as Univer holds it, as JSON: a style id resolved through the styles table, undefined as null. */
function rawSetting(wb: Workbook, key: string, value: unknown): Json {
    if (value === undefined || value === null) return null;
    return key === 'defaultStyle' ? heldStyle(wb, value) ?? null : plain(value as Json);
}

/** Write one sheet setting as it is, by the mutation that writes it, or into the configuration (REQ-AD60). */
function writeSetting(h: UniverHandle, sheetId: string, key: string, value: unknown): void {
    const base = { unitId: h.unitId, subUnitId: sheetId };
    switch (key) {
        case 'name':
            return exec(h, M.setName, { ...base, name: value });
        case 'hidden':
            return exec(h, M.setHidden, { ...base, hidden: value });
        case 'tabColor':
            return exec(h, M.setTabColor, { ...base, color: value });
        case 'freeze': {
            const f = value as JsonObject;
            return exec(h, M.setFrozen, { ...base, startRow: f.startRow, startColumn: f.startColumn, xSplit: f.xSplit, ySplit: f.ySplit });
        }
        case 'showGridlines':
            return exec(h, M.toggleGridlines, { ...base, showGridlines: value });
        case 'gridlinesColor':
            return exec(h, M.setGridlinesColor, { ...base, color: value });
        case 'defaultStyle':
            return exec(h, M.setDefaultStyle, { ...base, defaultStyle: value });
        default: {
            const config = worksheetOf(h, sheetId)!.getConfig() as unknown as Record<string, Json | undefined>;
            if (value === undefined) delete config[key];
            else config[key] = plain(value as Json);
        }
    }
}

/** What a Univer made from the model holds for one sheet: Univer's defaults filled in, as when a workbook is created (ASM-AD26). */
function freshSheet(sheet: Sheet, id: string): Record<string, unknown> {
    return mergeWorksheetSnapshotWithDefault(sheetToRaw(sheet, id) as unknown as Partial<IWorksheetData>) as unknown as Record<string, unknown>;
}

/** The keys of a Univer cell that hold replicated state (02 §2.1); on a formula cell `v` and `t` are its result. */
const CELL_KEYS: ReadonlySet<string> = new Set([...Object.keys(CONTENT_RESET), 's', 'custom']);

const plainObject = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const isCount = (x: unknown): boolean => typeof x === 'number' && Number.isInteger(x) && x >= 0;

/**
 * One cell, row or column entry as Univer holds it (REQ-AD69, REQ-AD76): EVERY key it holds, not only the replicated
 * ones (a measured height `ah`, a `themeStyle`, the result of a formula are shown, and a Univer made from the model has
 * none of them), each as it is (`heldValue`: unless it holds a key the model does not allow, REQ-AD75), a style id
 * resolved through the workbook's table, keys held as null or undefined left out; undefined when nothing is left.
 * `line`: a row or column entry, whose custom data the model reads by `compact`. Two entries hold the same state
 * exactly when these are equal. Built as a sorted list of pairs, so that no key of Univer's becomes a property name.
 */
function heldEntry(wb: Workbook, raw: unknown, line: boolean): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!plainObject(raw)) return `not an entry: ${canon(plain(raw as Json))}`;
    const out: Json[] = [];
    for (const k of Object.keys(raw).sort()) {
        const v = raw[k];
        if (v === undefined || v === null) continue;
        // each key as extraction reads it at its place (02 REQ-M42): a cell's content, a cell's or a line's custom data.
        // A cell's number that JSON does not keep (-0, NaN, ±Infinity: an importer that builds the snapshot as objects)
        // is read by the model as 0 or as no value, which a fresh Univer holds: it is not the model's form, so the load
        // writes the cell (R7A-A8, REQ-AD103; reviewer A's p02)
        const held = !line && k === 'v' && typeof v === 'number' && (Object.is(v, -0) || !Number.isFinite(v)) ? { number: Object.is(v, -0) ? '-0' : String(v) }
            : k === 's' ? heldStyle(wb, v)
            : k === 'custom' ? (line ? heldValue(v, AXIS_CUSTOM_ROOM, compact) : heldValue(v, CELL_CUSTOM_ROOM))
            : !line && k in CONTENT_RESET ? heldValue(v, CONTENT_ROOM)
            : heldValue(v);
        if (held !== undefined) out.push([k, held]);
    }
    return out.length ? canon(out) : undefined;
}

/** Whether an entry holds a key besides `keys`: a write of the replicated keys leaves it there (`mergeCellData`, `Object.assign`). */
function holdsOther(raw: unknown, keys: ReadonlySet<string>): boolean {
    if (!plainObject(raw)) return true;
    for (const k of Object.keys(raw)) if (!keys.has(k) && raw[k] !== undefined && raw[k] !== null) return true;
    return false;
}

/**
 * The formula engine's transient blank (ASM-AD21, REQ-AD80): before an array's result mutation comes, the engine has set
 * `v: ""` on the cell object of a plain cell in the array's way, where that cell holds no value. A value without a type
 * that is an empty text, on a cell that is no formula, where the model holds no empty text, is that blank: Univer types
 * every empty text a command writes, and a load gives the model's type to every value (REQ-AD68). The model may hold
 * another value there: a local clear not yet captured, after which the engine set its blank on the cell now empty (the
 * property's seed 80314: taken for the user's content, the blank went out as an empty text). Capture and `apply` take
 * it back by this one rule before they read the cell.
 *
 * Where the model holds an empty text, the cell is the blank only if a local write took that text away and the clear is
 * not captured yet (`markCleared`, REQ-AD202): the engine sets its blank on a cell object that holds no value only, and
 * Univer keeps the object of a cell a write clears when the cell keeps a style or custom data. Without that, the blank
 * read as the model's own empty text, and the clear (the user's, an undo's) was never handed out (round 19, B's o08 asked
 * whether the exemption mattered: the fix's b1-control, a clear captured after the engine's calculation). An untyped
 * empty text on any other cell where the model holds one (a host's own `move-range` of `{v: ""}`, REQ-AD158) stays.
 */
export function isEngineBlank(live: unknown, model: Cell | undefined): live is Record<string, unknown> {
    return plainObject(live) && live.v === '' && (live.t === undefined || live.t === null) && !isFormulaContent(live as JsonObject) && (model?.c?.v !== '' || CLEARED.has(live));
}

/**
 * The cell objects a local write left without a value where the model holds an empty text, the clear not captured yet
 * (`isEngineBlank`, REQ-AD202). Weak: a cell object Univer drops goes with it; another object at the place is not in it.
 */
const CLEARED = new WeakSet<object>();

/** A local write left this cell object without a value where the model holds an empty text (REQ-AD202). */
export function markCleared(live: unknown): void {
    if (plainObject(live)) CLEARED.add(live);
}

/** Take the engine's transient blank back from a cell of a Univer sheet (`isEngineBlank`); whether there was one. */
export function takeBackBlank(ws: Worksheet, r: number, c: number, model: Cell | undefined): boolean {
    const live = ws.getCellMatrix().getValue(r, c) as unknown;
    if (!isEngineBlank(live, model)) return false;
    delete live.v;
    return true;
}

/** Every entry of a cell matrix (depth 2), a row or a column bag (depth 1), held (`heldEntry`) and keyed by position. */
function heldBag(wb: Workbook, bag: unknown, depth: 1 | 2): Map<string, string> {
    const out = new Map<string, string>();
    if (!plainObject(bag)) {
        if (bag !== undefined && bag !== null) out.set('', `not a bag: ${canon(plain(bag as Json))}`);
        return out;
    }
    for (const k of Object.keys(bag)) {
        if (depth === 1) {
            const e = heldEntry(wb, bag[k], true);
            if (e !== undefined) out.set(k, e);
            continue;
        }
        const row = bag[k];
        if (row === undefined || row === null) continue;
        if (!plainObject(row)) {
            out.set(k, `not a row: ${canon(plain(row as Json))}`);
            continue;
        }
        for (const c of Object.keys(row)) {
            const e = heldEntry(wb, row[c], false);
            if (e !== undefined) out.set(`${k},${c}`, e);
        }
    }
    return out;
}

/**
 * Everything replicated one sheet holds, as Univer holds it (REQ-AD69): the replicated settings and the counts as
 * stored, every cell, row and column entry (`heldEntry`), the merges as listed. `snapshot` is a worksheet snapshot
 * (`freshSheet`) or a live configuration together with the live cell matrix and row and column data.
 */
function heldSheet(wb: Workbook, config: Record<string, unknown>, matrix: unknown, rows: unknown, cols: unknown, merges: unknown): string {
    const settings = [...SHEET_PROP_KEYS, 'rowCount', 'columnCount'].map((k) => rawSetting(wb, k, config[k]));
    const sorted = (m: Map<string, string>) => [...m].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const listed = Array.isArray(merges)
        ? merges.map((m) => canon(plainObject(m) ? [m.startRow, m.endRow, m.startColumn, m.endColumn].map((x) => plain((x ?? null) as Json)) : `not a merge: ${canon(plain(m as Json))}`)).sort()
        : [`not a list: ${canon(plain((merges ?? null) as Json))}`];
    return canon([settings, sorted(heldBag(wb, matrix, 2)), sorted(heldBag(wb, rows, 1)), sorted(heldBag(wb, cols, 1)), listed] as unknown as Json);
}

/**
 * Whether the adapters can read and write a Univer sheet in place (REQ-AD69): counts that are indexes, and cell,
 * row and column data and merges in the shapes Univer's own mutations make. Univer accepts a workbook with any of
 * these otherwise (`cellData: null`, an array, counts as text, merges with bounds as text: R4A-B4, B5, B6, A3).
 * And a configured id that is the sheet's key (REQ-AD77, R5A-A3): Univer keeps a sheet under its key in `sheets` and
 * finds it by that key, while its commands address it by the configured id, which then finds nothing (ASM-AD31): no
 * command reaches such a sheet.
 */
function readable(ws: Worksheet, key: string): boolean {
    if (ws.getSheetId() !== key) return false;
    if (!isCount(ws.getRowCount()) || !isCount(ws.getColumnCount())) return false;
    const entries = (bag: unknown, depth: 1 | 2): boolean => {
        if (!plainObject(bag)) return false;
        for (const k of Object.keys(bag)) {
            const e = bag[k];
            if (e === undefined || e === null) continue;
            if (!plainObject(e) || (depth === 2 && !entries(e, 1))) return false;
        }
        return true;
    };
    if (!entries(ws.getCellMatrix().getMatrix(), 2)) return false;
    if (!entries(ws.getRowManager().getRowData(), 1) || !entries(ws.getColumnManager().getColumnData(), 1)) return false;
    const merges = ws.getMergeData() as unknown;
    return Array.isArray(merges) && merges.every((m) => plainObject(m) && [m.startRow, m.endRow, m.startColumn, m.endColumn].every((x) => typeof x === 'number' && Number.isFinite(x)));
}

/** The keys Univer holds sheets under (REQ-AD77): what it finds them by, and what the model keys them by (`readBook`). */
export function sheetKeys(wb: Workbook): string[] {
    return [...wb.getWorksheets().keys()];
}

/**
 * The sheets Univer holds otherwise than a Univer made from `book` holds them (REQ-AD69, REQ-AD76): sheets the model
 * does not have, sheets the adapters cannot read in place, and sheets whose entries differ at the raw level. By key.
 */
export function sheetsOffModel(h: UniverHandle, book: Book, shapeOnly = false): string[] {
    const wb = workbookOf(h);
    const out: string[] = [];
    for (const id of sheetKeys(wb)) {
        const ws = wb.getSheetBySheetId(id)!;
        const sheet = book.sheets.get(id);
        if (!sheet || !readable(ws, id)) {
            out.push(id);
            continue;
        }
        if (shapeOnly) continue;
        const fresh = freshSheet(sheet, id);
        const live = heldSheet(wb, ws.getConfig() as unknown as Record<string, unknown>, ws.getCellMatrix().getMatrix(), ws.getRowManager().getRowData(), ws.getColumnManager().getColumnData(), ws.getMergeData());
        if (live !== heldSheet(wb, fresh, fresh.cellData, fresh.rowData, fresh.columnData, fresh.mergeData)) out.push(id);
    }
    return out;
}

/**
 * Univer keeps a sheet order that lists an id it has no sheet for, as given in a snapshot, and then lists `undefined`
 * among its sheets (R4A-B, p06). No mutation removes such an entry: it is taken out of Univer's order list itself.
 */
export function dropGhostOrder(h: UniverHandle): void {
    const wb = workbookOf(h);
    const order = wb.getSheetOrders() as string[];
    for (let i = order.length - 1; i >= 0; i--) if (!wb.getSheetBySheetId(order[i]!)) order.splice(i, 1);
}

/**
 * The other way round (ASM-AD27): Univer holds a sheet its order does not list once `set-worksheet-order` ran with a
 * `fromOrder` that is not the sheet's index (it takes another sheet out of the order). Univer shows that sheet nowhere;
 * the model reads it appended to the order, as Univer reads such a snapshot; removing it would take the last entry of
 * the order out instead (`_removeSheet` splices at `indexOf`). Each such sheet is appended to Univer's order by the
 * same mutation (a `fromOrder` past the end takes nothing out), in the order the workbook holds the sheets. Returns
 * whether there was one.
 */
export function listUnlisted(h: UniverHandle): boolean {
    const wb = workbookOf(h);
    const listed = new Set(wb.getSheetOrders());
    let any = false;
    for (const id of Object.keys(wb.getSnapshot().sheets ?? {})) {
        if (listed.has(id) || !wb.getSheetBySheetId(id)) continue;
        const end = wb.getSheetOrders().length;
        exec(h, M.setOrder, { unitId: h.unitId, subUnitId: id, fromOrder: end, toOrder: end });
        any = true;
    }
    return any;
}

/** Univer's operation that makes a sheet the active one; not a mutation, so capture never sees it. */
const SET_ACTIVE = 'sheet.operation.set-worksheet-active';

/**
 * Replace sheets as a whole (REQ-AD69, LIM-AD16): each of `ids` (keys) is removed from Univer and, when `book` has it,
 * inserted again as a Univer made from `book` holds it, at its index in `book`; so is every sheet of `book` that
 * Univer does not have (the order is the caller's to settle). Univer is never left without a sheet (one is held for
 * the time being). The active sheet stays active when it is still there and not hidden; otherwise the first sheet
 * that is not hidden becomes active, as Univer itself never activates a hidden sheet (ASM-AD9, R5A-A5); only when
 * every sheet is hidden (LIM-AD11) is the active one, or else the first, kept. What Univer and its plugins keep for a
 * sheet besides the replicated state (a selection, plugin data) is lost with it.
 */
export function replaceSheets(h: UniverHandle, book: Book, ids: readonly string[]): void {
    if (ids.length === 0) return;
    // Univer has no place for a workbook without sheets (a gap of the normal form, R2A-5)
    if (book.order.length === 0) throw new AdapterError('apply-failed', 'Univer cannot hold a workbook without sheets');
    const wb = workbookOf(h);
    // by key (REQ-AD77): the configured id of the active sheet may name nothing
    const current = wb.getActiveSheet();
    const active = sheetKeys(wb).find((k) => wb.getSheetBySheetId(k) === current);
    let hold = '~load';
    while (wb.getSheetBySheetId(hold) || book.sheets.has(hold)) hold += '~';
    const insert = (id: string, index: number, sheet: unknown) => {
        exec(h, M.insertSheet, { unitId: h.unitId, index, sheet });
        if (!wb.getSheetBySheetId(id)) throw new AdapterError('apply-mismatch', `sheet ${id} is missing in Univer after its insertion`);
    };
    insert(hold, wb.getSheets().length, mergeWorksheetSnapshotWithDefault({ id: hold, name: hold, rowCount: 1, columnCount: 1 }));
    for (const id of ids) {
        const ws = wb.getSheetBySheetId(id);
        if (ws) exec(h, M.removeSheet, { unitId: h.unitId, subUnitId: id, subUnitName: ws.getName() });
    }
    // and every sheet of the model Univer does not have, so that one is there when the held sheet goes
    for (const id of book.order) {
        if (!wb.getSheetBySheetId(id)) insert(id, book.order.indexOf(id), freshSheet(book.sheets.get(id)!, id));
    }
    // the held sheet is not the active one when it goes: Univer would look for a visible sheet to activate and throw
    // when the model's sheets are all hidden. Univer's own test of a hidden sheet (`findTheNextUnhiddenSheet`)
    const order = wb.getSheetOrders().filter((id) => id !== hold && wb.getSheetBySheetId(id));
    const shown = (id: string) => !wb.getSheetBySheetId(id)!.getConfig().hidden;
    const kept = active !== undefined && active !== hold && wb.getSheetBySheetId(active) ? active : undefined;
    const next = (kept !== undefined && shown(kept) ? kept : order.find(shown)) ?? kept ?? order[0]!;
    if (wb.getActiveSheet() !== wb.getSheetBySheetId(next)) exec(h, SET_ACTIVE, { unitId: h.unitId, subUnitId: next });
    exec(h, M.removeSheet, { unitId: h.unitId, subUnitId: hold, subUnitName: hold });
}

const ALL_GROUPS: Touched = { c: true, s: [], x: true };

/**
 * After a load (REQ-AD66, REQ-AD68, REQ-AD69, R3A-3, R4A-A5): make what a Univer sheet holds equal, in place, to what
 * a Univer made from `book` holds, also where the model reads two raw forms as one, so that a creator who loads the
 * workbook it made shows what a joiner shows. Merges are reconciled; every replicated sheet setting Univer holds
 * differently (kept as given: "1" for 1, a number for a colour, a string for a size) is written as Univer would hold
 * it made from the model; every cell, row and column entry whose replicated keys Univer holds otherwise (a value in
 * another form or without its type, a style key the model drops, an entry the model does not read) is written whole;
 * a workbook name that is not the model's is written. Nothing is checked here: `load` compares the sheets afterwards
 * (`sheetsOffModel`) and replaces those this did not bring to the model.
 */
export function matchRaw(h: UniverHandle, book: Book): void {
    const wb = workbookOf(h);
    for (const id of book.order) {
        const sheet = book.sheets.get(id)!;
        const ws = wb.getSheetBySheetId(id);
        if (!ws || !readable(ws, id)) continue;
        reconcileMerges(h, id, sheet.merges);
        const fresh = freshSheet(sheet, id);
        const config = ws.getConfig() as unknown as Record<string, unknown>;
        for (const key of SHEET_PROP_KEYS) {
            if (canon(rawSetting(wb, key, config[key])) === canon(rawSetting(wb, key, fresh[key]))) continue;
            // Univer will not hide the last sheet it takes for visible by a mutation (its active-sheet controller
            // throws; it tests `!config.hidden`), though a workbook made with all sheets hidden is fine: such a sheet
            // is replaced whole instead (`load`)
            if (key === 'hidden' && isHiddenValue(fresh.hidden as Json) && !wb.getSheets().some((o) => o !== ws && !o.getConfig().hidden)) continue;
            writeSetting(h, id, key, fresh[key]);
        }
        // cells: in place, every key, so that Univer holds the model's form of each (ASM-AD4: a value without its
        // type would get one inferred at the next write that leaves it alone) and nothing else (REQ-AD76: a formula's
        // cached result, a `themeStyle`, keys the model does not read). A write leaves the keys it does not name, so a
        // cell holding such keys is deleted first.
        const matrix = ws.getCellMatrix();
        const live = heldBag(wb, matrix.getMatrix(), 2);
        const want = heldBag(wb, fresh.cellData, 2);
        const cleared: Record<string, Record<string, null>> = {};
        const cellValue: Record<string, Record<string, JsonObject | null>> = {};
        let clear = false;
        let cells = false;
        for (const key of new Set([...live.keys(), ...want.keys()])) {
            if (live.get(key) === want.get(key)) continue;
            const [r, c] = key.split(',').map(Number) as [number, number];
            const write = cellWrite(sheet.cells.get(r)?.get(c), ALL_GROUPS);
            if (write && holdsOther(matrix.getValue(r, c), CELL_KEYS)) {
                (cleared[r] ??= {})[c] = null;
                clear = true;
            }
            (cellValue[r] ??= {})[c] = write;
            cells = true;
        }
        if (clear) exec(h, M.setRangeValues, { unitId: h.unitId, subUnitId: id, cellValue: cleared });
        if (cells) exec(h, M.setRangeValues, { unitId: h.unitId, subUnitId: id, cellValue, isOverrideStyle: true });
        // rows and columns the same way: an entry that differs is removed and written again with the model's
        // properties (`set-row-data` assigns, so a measured `ah` would stay: R5A-A1)
        for (const rows of [true, false]) {
            const keys = rows ? ROW_KEYS : COL_KEYS;
            const have = heldBag(wb, rows ? ws.getRowManager().getRowData() : ws.getColumnManager().getColumnData(), 1);
            const target = heldBag(wb, rows ? fresh.rowData : fresh.columnData, 1);
            const removed: Record<string, null> = {};
            const patch: Record<string, unknown> = {};
            let any = false;
            let again = false;
            for (const i of new Set([...have.keys(), ...target.keys()])) {
                if (have.get(i) === target.get(i)) continue;
                removed[i] = null;
                any = true;
                const props = (rows ? sheet.rows : sheet.cols).get(Number(i));
                if (!props) continue;
                patch[i] = propsWrite(props, keys);
                again = true;
            }
            const write = (bag: Record<string, unknown>) => exec(h, rows ? M.setRowData : M.setColData, { unitId: h.unitId, subUnitId: id, [rows ? 'rowData' : 'columnData']: bag });
            if (any) write(removed);
            if (again) write(patch);
        }
    }
    const name = book.props.name ?? '';
    if (wb.getSnapshot().name !== name) exec(h, M.setWorkbookName, { unitId: h.unitId, name });
}

/**
 * After a write to cells of shared-formula groups (`si`): Univer's formula plugin rewrites the other members of a group
 * whose primary is written (it makes the first member the primary, with its own formula text, ASM-AD30), by a mutation
 * of its own, on every write of the primary, a remote one included. The model holds each member as it was written
 * (02: `si` is content, LIM-5), so a member the plugin rewrote is written back as the model holds it (REQ-AD81): then
 * every replica holds what the model holds; where a concurrent write took the primary away, the members are orphans
 * on every replica alike and show no value (LIM-AD20). A member the write gave a style only is among them (R6A-B7).
 * Linear in the cells of the sheet; only for writes to such cells.
 */
function membersToModel(h: UniverHandle, sheetId: string, sheet: Sheet, groups: ReadonlySet<string>, written: CellsPatch): void {
    const ws = worksheetOf(h, sheetId)!;
    const rowCount = ws.getRowCount();
    const colCount = ws.getColumnCount();
    const inside = (i: number, count: number) => Number.isInteger(i) && i >= 0 && i < count;
    const member = (x: unknown) => typeof (x as { si?: unknown } | undefined | null)?.si === 'string' && groups.has((x as { si: string }).si);
    const places = new Set<string>();
    const matrix = ws.getCellMatrix().getMatrix() as unknown as Record<string, Record<string, unknown> | undefined>;
    for (const rk of Object.keys(matrix)) for (const ck of Object.keys(matrix[rk] ?? {})) if (member(matrix[rk]![ck])) places.add(`${rk},${ck}`);
    for (const [r, row] of sheet.cells) for (const [c, cell] of row) if (member(cell.c)) places.add(`${r},${c}`);
    const cellValue: Record<string, Record<string, JsonObject | null>> = {};
    let any = false;
    for (const key of places) {
        const [r, c] = key.split(',').map(Number) as [number, number];
        // a member whose content this write states is as the write made it; one it wrote a style or metadata of only
        // is not, and the plugin may have rewritten its content all the same (REQ-AD94, R6A-B7)
        const patch = written[r]?.[c];
        if (!inside(r, rowCount) || !inside(c, colCount) || (patch !== undefined && 'c' in patch)) continue;
        const want = sheet.cells.get(r)?.get(c);
        if (canon(want as never) === canon(readCell(h, sheetId, r, c) as never)) continue;
        (cellValue[r] ??= {})[c] = cellWrite(want, ALL_GROUPS);
        any = true;
    }
    if (any) exec(h, M.setRangeValues, { unitId: h.unitId, subUnitId: sheetId, cellValue, isOverrideStyle: true });
}

function checkOrder(h: UniverHandle, model: Book): void {
    const order = workbookOf(h).getSheetOrders();
    if (canon([...order]) !== canon(model.order)) throw new AdapterError('apply-mismatch', 'the sheet order differs from the model', { order, model: model.order });
}

function axisRange(sheet: Sheet, rows: boolean, start: number, n: number): JsonObject {
    return rows
        ? { startRow: start, endRow: start + n - 1, startColumn: 0, endColumn: Math.max(0, sheet.colCount - 1) }
        : { startRow: 0, endRow: Math.max(0, sheet.rowCount - 1), startColumn: start, endColumn: start + n - 1 };
}

/**
 * Apply `op` to the Univer workbook. `model` must ALREADY contain the effect of `op`.
 * Throws AdapterError when Univer refuses a mutation or ends up different from the model (REQ-AD7).
 * With `owed` (an entry's, `applyAllToUniver`), the merges `op` changes are left to the end of the entry and the
 * sheet's id put in `owed`; without it they are written now.
 */
export function applyToUniver(h: UniverHandle, model: Book, op: Op, owed?: Set<string>): void {
    const unitId = h.unitId;
    switch (op.t) {
        case 'cells.set': {
            const sheet = bothHave(h, model, op.sheet);
            if (!sheet) return;
            // Pure style writes go in a mutation of their own: Univer's formula plugin only leaves formulas alone
            // when EVERY cell of a mutation is style-only.
            type Matrix = Record<string, Record<string, JsonObject | null>>;
            let styleOnly: Matrix | undefined;
            let other: Matrix | undefined;
            for (const r of Object.keys(op.cells)) {
                for (const c of Object.keys(op.cells[r]!)) {
                    const patch = op.cells[r]![c]!;
                    const cell = sheet.cells.get(Number(r))?.get(Number(c));
                    const write = cellWrite(cell, { c: 'c' in patch, s: patch.s ? Object.keys(patch.s) : undefined, x: 'x' in patch });
                    if (isStyleOnly(write)) ((styleOnly ??= {})[r] ??= {})[c] = write;
                    else ((other ??= {})[r] ??= {})[c] = write;
                }
            }
            const ws = worksheetOf(h, op.sheet)!;
            const groups = new Set<string>();
            for (const r of Object.keys(op.cells)) {
                for (const c of Object.keys(op.cells[r]!)) {
                    // the engine's transient blank on a cell the model has no value for is no content: taken back before
                    // the write, which would give it a type and make it a value (REQ-AD80, R5A-B2)
                    takeBackBlank(ws, Number(r), Number(c), sheet.cells.get(Number(r))?.get(Number(c)));
                    // the shared-formula groups the written cells belong to, as Univer holds them before the write (ASM-AD30)
                    const si = (ws.getCellMatrix().getValue(Number(r), Number(c)) as { si?: unknown } | undefined)?.si;
                    if (typeof si === 'string' && si) groups.add(si);
                }
            }
            if (styleOnly) exec(h, M.setRangeValues, { unitId, subUnitId: op.sheet, cellValue: styleOnly, isOverrideStyle: true });
            if (other) exec(h, M.setRangeValues, { unitId, subUnitId: op.sheet, cellValue: other, isOverrideStyle: true });
            if (groups.size) {
                membersToModel(h, op.sheet, sheet, groups, op.cells);
                // members left without a primary keep the results their engine computed before: a fresh Univer has none (REQ-AD90)
                orphanResults(h, op.sheet, groups);
            }
            for (const r of Object.keys(op.cells)) {
                for (const c of Object.keys(op.cells[r]!)) {
                    const want = sheet.cells.get(Number(r))?.get(Number(c));
                    const got = readCell(h, op.sheet, Number(r), Number(c));
                    if (canon(want as never) !== canon(got as never)) {
                        throw new AdapterError('apply-mismatch', `cell ${op.sheet}!R${r}C${c} differs from the model after the write`, { want, got });
                    }
                }
            }
            return;
        }
        case 'rows.set': {
            const sheet = bothHave(h, model, op.sheet);
            if (!sheet) return;
            const rowData: Record<string, unknown> = {};
            for (const i of Object.keys(op.rows)) rowData[i] = propsWrite(sheet.rows.get(Number(i)), ROW_KEYS);
            exec(h, M.setRowData, { unitId, subUnitId: op.sheet, rowData });
            return;
        }
        case 'cols.set': {
            const sheet = bothHave(h, model, op.sheet);
            if (!sheet) return;
            const columnData: Record<string, unknown> = {};
            for (const i of Object.keys(op.cols)) columnData[i] = propsWrite(sheet.cols.get(Number(i)), COL_KEYS);
            exec(h, M.setColData, { unitId, subUnitId: op.sheet, columnData });
            return;
        }
        case 'merges.add':
        case 'merges.remove': {
            const sheet = bothHave(h, model, op.sheet);
            if (!sheet) return;
            if (owed) owed.add(op.sheet);
            else reconcileMerges(h, op.sheet, sheet.merges);
            return;
        }
        case 'rows.insert':
        case 'cols.insert':
        case 'rows.remove':
        case 'cols.remove': {
            const sheet = bothHave(h, model, op.sheet);
            if (!sheet) return;
            const rows = op.t.startsWith('rows');
            const id = op.t === 'rows.insert' ? M.insertRow : op.t === 'cols.insert' ? M.insertCol : op.t === 'rows.remove' ? M.removeRows : M.removeCol;
            if (owed) bareMerges(h, op.sheet, owed);
            exec(h, id, { unitId, subUnitId: op.sheet, range: axisRange(sheet, rows, op.at, op.n) });
            afterStructure(h, op.sheet, sheet, owed);
            return;
        }
        case 'rows.move':
        case 'cols.move': {
            const sheet = bothHave(h, model, op.sheet);
            if (!sheet) return;
            if (op.to >= op.from && op.to <= op.from + op.n) return;
            const rows = op.t === 'rows.move';
            if (owed) bareMerges(h, op.sheet, owed);
            exec(h, rows ? M.moveRows : M.moveCols, {
                unitId,
                subUnitId: op.sheet,
                sourceRange: axisRange(sheet, rows, op.from, op.n),
                targetRange: axisRange(sheet, rows, op.to, op.n),
            });
            afterStructure(h, op.sheet, sheet, owed);
            return;
        }
        case 'sheet.insert': {
            const modelSheet = model.sheets.get(op.sheet);
            if (!modelSheet) throw new AdapterError('apply-mismatch', `sheet ${op.sheet} is not in the model after its insertion`);
            // in an entry, a new sheet's merges are owed to the end of it (RW-A1): Univer builds the merge cache of a
            // sheet it inserts (ASM-AD134), and a sheet inserted and removed again in the entry never needs one
            let sheet = modelSheet;
            if (!worksheetOf(h, op.sheet)) {
                if (owed && modelSheet.merges.length) {
                    sheet = { ...modelSheet, merges: [] };
                    owed.add(op.sheet);
                }
                // Univer needs the complete worksheet shape (headers, zoom, ...); what the model does not replicate gets Univer's defaults.
                const data = mergeWorksheetSnapshotWithDefault(sheetToRaw(sheet, op.sheet) as unknown as Partial<IWorksheetData>);
                exec(h, M.insertSheet, { unitId, index: model.order.indexOf(op.sheet), sheet: data });
            }
            // Univer normalises what it is given (sizes, freeze, ...), and a sheet it already had is a divergence unless
            // it is exactly the model's: what Univer holds is checked either way (ENG-7, 04 §7 #8)
            const wb = workbookOf(h);
            const ws = wb.getSheetBySheetId(op.sheet);
            if (!ws || canon(sheetToJson(readSheet(wb, ws))) !== canon(sheetToJson(sheet)) || mergesOf(ws).length !== sheet.merges.length) {
                throw new AdapterError('apply-mismatch', `sheet ${op.sheet} differs from the model after its insertion`);
            }
            checkOrder(h, model);
            return;
        }
        case 'sheet.remove': {
            const ws = worksheetOf(h, op.sheet);
            if (!ws) return;
            exec(h, M.removeSheet, { unitId, subUnitId: op.sheet, subUnitName: ws.getName() });
            if (worksheetOf(h, op.sheet)) throw new AdapterError('apply-mismatch', `sheet ${op.sheet} is still there after its removal`);
            return;
        }
        case 'sheet.move': {
            const order = workbookOf(h).getSheetOrders();
            const from = order.indexOf(op.sheet);
            const to = model.order.indexOf(op.sheet);
            if (from >= 0 && to >= 0 && from !== to) exec(h, M.setOrder, { unitId, subUnitId: op.sheet, fromOrder: from, toOrder: to });
            checkOrder(h, model);
            return;
        }
        case 'sheet.set': {
            const sheet = bothHave(h, model, op.sheet);
            if (!sheet) return;
            const base = { unitId, subUnitId: op.sheet };
            for (const key of Object.keys(op.props)) {
                const value = sheet.props[key];
                switch (key) {
                    case 'name':
                        exec(h, M.setName, { ...base, name: value });
                        break;
                    case 'hidden':
                        exec(h, M.setHidden, { ...base, hidden: value ?? 0 });
                        break;
                    case 'tabColor':
                        exec(h, M.setTabColor, { ...base, color: value ?? '' });
                        break;
                    case 'freeze': {
                        const f = (value ?? { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 }) as JsonObject;
                        exec(h, M.setFrozen, { ...base, startRow: f.startRow, startColumn: f.startColumn, xSplit: f.xSplit, ySplit: f.ySplit });
                        break;
                    }
                    case 'showGridlines':
                        exec(h, M.toggleGridlines, { ...base, showGridlines: value ?? 1 });
                        break;
                    case 'gridlinesColor':
                        exec(h, M.setGridlinesColor, { ...base, color: value });
                        break;
                    case 'defaultStyle':
                        exec(h, M.setDefaultStyle, { ...base, defaultStyle: value ?? null });
                        break;
                    default: {
                        if (!CONFIG_ONLY.has(key)) throw new AdapterError('apply-failed', `sheet property "${key}" cannot be changed through a Univer mutation`, { op });
                        // no mutation exists for these (R2A-13): the worksheet configuration is written directly
                        const config = worksheetOf(h, op.sheet)!.getConfig() as unknown as Record<string, Json | undefined>;
                        if (value === undefined) delete config[key];
                        else config[key] = plain(value);
                    }
                }
            }
            const wb = workbookOf(h);
            const patch = diffProps(sheet.props, readProps(wb, wb.getSheetBySheetId(op.sheet)!), Object.keys(op.props));
            if (patch) throw new AdapterError('apply-mismatch', `properties of sheet ${op.sheet} differ from the model after the write`, { patch });
            return;
        }
        case 'book.set': {
            for (const key of Object.keys(op.props)) {
                if (key !== 'name') throw new AdapterError('apply-failed', `workbook property "${key}" cannot be changed through a Univer mutation`, { op });
                exec(h, M.setWorkbookName, { unitId, name: model.props.name ?? '' });
            }
            const name = workbookOf(h).getSnapshot().name;
            if ('name' in op.props && name !== (model.props.name ?? '')) throw new AdapterError('apply-mismatch', 'the workbook name differs from the model after the write');
            return;
        }
        case 'opaque':
        case 'exclusive': {
            if (op.sheet !== undefined && !bothHave(h, model, op.sheet)) return;
            for (const m of op.muts) exec(h, m.id, { ...(m.params as object), unitId });
        }
    }
}
