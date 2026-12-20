/**
 * Reviewer B's user of rounds 7 and 8 (`.review-scratch/r8-adapters-b/user3.ts`, copied as it was, with the environment
 * switches made options), for the project's replay of B's honest simulation (`sim.b.test.ts`; 04 §2.9, B's seed
 * 630045): the user of `user.ts`, and with probability `p` one of these behaviours:
 *  - anchorWrite      the anchor of a shared-formula group (si) rewritten: value, other formula, cleared, style only
 *  - spillWrite       a value written into the spill region of a SEQUENCE array (the array turns into #SPILL!), later cleared
 *  - spillClear       the blocker taken away again
 *  - pasteStyled      a pasted block: values with styles and number formats, then a merge over part of it
 *  - pasteMerged      a block with merges first, then values over the merged area
 *  - numfmtText       a number format on cells holding text that looks like a number, next to formulas that read them
 *  - copyEdit         a sheet copy and, in the same step, an edit of the copy
 *  - undoRedo         undo and redo in one step (the sim interleaves remote operations between steps)
 *  - nearLimitRows    row count set close to MAX_ROWS, and rows inserted at the limit (refusals, concurrent overflow)
 *  - nearLimitCols    the same for columns (MAX_COLS)
 *  - fillRewrite      fill of a formula, and in the same step a rewrite of one of its first cells
 *  - styleOnFormula   style commands on formula cells (set-style, set-border, clear-selection-format)
 */
import type { Headless } from './headless';
import type { Workbook } from '@univerjs/core';
import { RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import {
    AddWorksheetMergeCommand, AutoFillCommand, ClearSelectionContentCommand, ClearSelectionFormatCommand, CopySheetCommand, InsertColByRangeCommand, InsertRowByRangeCommand,
    MoveRangeCommand, RemoveColByRangeCommand, RemoveRowByRangeCommand, RemoveSheetCommand, SetBorderBasicCommand, SetRangeValuesCommand, SetStyleCommand, SetWorksheetColumnCountCommand,
    SetWorksheetNameCommand, SetWorksheetOrderCommand, SetWorksheetRowCountCommand,
} from '@univerjs/sheets';
import { chance, pick, type Rng, weighted } from './rng';
import { act, genAction, type UserAction } from './user';

const wbOf = (h: Headless): Workbook => h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!;

export const EXTRA = [
    'anchorWrite', 'spillWrite', 'spillClear', 'pasteStyled', 'pasteMerged', 'numfmtText', 'copyEdit', 'undoRedo', 'nearLimitRows', 'nearLimitCols', 'fillRewrite', 'styleOnFormula',
    // round 7 additions
    'crossRef', 'renameRef', 'undoRemoveSheet', 'removeToOne', 'insertMany', 'copyFormulas', 'renameToRef', 'moveArray', 'removeAnchorRows', 'selfRef', 'removeSheetRef',
] as const;
export type Extra = (typeof EXTRA)[number];

/** Cells of a sheet matching a predicate, in the sheet's own range. */
function find(h: Headless, pred: (cell: Record<string, unknown>) => boolean): Array<{ sub: string; r: number; c: number; cell: Record<string, unknown> }> {
    const out: Array<{ sub: string; r: number; c: number; cell: Record<string, unknown> }> = [];
    for (const ws of wbOf(h).getSheets()) {
        const rows = ws.getRowCount();
        const cols = ws.getColumnCount();
        ws.getCellMatrix().forValue((r, c, cell) => {
            if (cell && r < rows && c < cols && pred(cell as Record<string, unknown>)) out.push({ sub: ws.getSheetId(), r, c, cell: cell as Record<string, unknown> });
        });
    }
    return out;
}

/** One or more commands; returns how many were accepted. */
export async function extra(rng: Rng, h: Headless, kind: Extra, opts: { undo: boolean }): Promise<number> {
    const book = wbOf(h);
    const sheets = book.getSheets();
    const visible = sheets.filter((s) => !s.isSheetHidden());
    const ws = pick(rng, visible.length ? visible : sheets);
    const unitId = h.unitId;
    const subUnitId = ws.getSheetId();
    const rows = ws.getRowCount();
    const cols = ws.getColumnCount();
    if (rows < 2 || cols < 2) return 0;
    const base = { unitId, subUnitId };
    let ok = 0;
    const run = async (id: string, params: Record<string, unknown>) => {
        if (await act(h, { name: kind, id, params })) ok++;
    };
    const box = (h2: number, w2: number) => {
        const startRow = rng.int(0, Math.max(0, rows - 1 - h2));
        const startColumn = rng.int(0, Math.max(0, cols - 1 - w2));
        return { startRow, startColumn, endRow: Math.min(rows - 1, startRow + h2), endColumn: Math.min(cols - 1, startColumn + w2) };
    };
    switch (kind) {
        case 'anchorWrite': {
            const groups = find(h, (c) => typeof c.si === 'string' && typeof c.f === 'string');
            if (!groups.length) return 0;
            const g = pick(rng, groups);
            const range = { startRow: g.r, endRow: g.r, startColumn: g.c, endColumn: g.c };
            const how = rng.int(0, 3);
            if (how === 0) await run(SetRangeValuesCommand.id, { unitId, subUnitId: g.sub, range, value: { v: 'anchor', t: 1 } });
            else if (how === 1) await run(SetRangeValuesCommand.id, { unitId, subUnitId: g.sub, range, value: { f: '=A1+1' } });
            else if (how === 2) await run(ClearSelectionContentCommand.id, { unitId, subUnitId: g.sub, ranges: [range] });
            else await run(SetStyleCommand.id, { unitId, subUnitId: g.sub, range, style: { type: 'bl', value: 1 } });
            break;
        }
        case 'spillWrite': {
            const arrays = find(h, (c) => typeof c.f === 'string' && /SEQUENCE/i.test(c.f));
            if (!arrays.length) return 0;
            const a = pick(rng, arrays);
            const w = book.getSheetBySheetId(a.sub)!;
            const r = Math.min(w.getRowCount() - 1, a.r + rng.int(0, 1));
            const c = Math.min(w.getColumnCount() - 1, a.c + (r === a.r ? 1 : rng.int(0, 1)));
            await run(SetRangeValuesCommand.id, { unitId, subUnitId: a.sub, range: { startRow: r, endRow: r, startColumn: c, endColumn: c }, value: pick(rng, [{ v: 'block', t: 1 }, { v: 7, t: 2 }, { s: { bl: 1 } }]) });
            break;
        }
        case 'spillClear': {
            const arrays = find(h, (c) => typeof c.f === 'string' && /SEQUENCE/i.test(c.f));
            if (!arrays.length) return 0;
            const a = pick(rng, arrays);
            await run(ClearSelectionContentCommand.id, { unitId, subUnitId: a.sub, ranges: [{ startRow: a.r, endRow: Math.min(rows - 1, a.r + 1), startColumn: a.c, endColumn: Math.min(cols - 1, a.c + 1) }] });
            break;
        }
        case 'pasteStyled': {
            const r = box(rng.int(1, 3), rng.int(1, 3));
            const value: Record<number, Record<number, unknown>> = {};
            for (let i = r.startRow; i <= r.endRow; i++) {
                for (let j = r.startColumn; j <= r.endColumn; j++) {
                    value[i] ??= {};
                    value[i]![j] = { v: pick(rng, [1, 2.5, 'x', 'y', '007']), s: pick(rng, [{ bl: 1 }, { bg: { rgb: '#ff0' } }, { n: { pattern: '0.00' } }, { it: 1, cl: { rgb: '#f00' } }]) };
                }
            }
            await run(SetRangeValuesCommand.id, { ...base, value });
            if (chance(rng, 2, 3)) await run(AddWorksheetMergeCommand.id, { ...base, selections: [{ startRow: r.startRow, endRow: Math.min(r.endRow, r.startRow + 1), startColumn: r.startColumn, endColumn: Math.min(r.endColumn, r.startColumn + 1) }] });
            break;
        }
        case 'pasteMerged': {
            const r = box(1, 1);
            await run(AddWorksheetMergeCommand.id, { ...base, selections: [r] });
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { v: pick(rng, ['m1', 'm2', 3]), s: { bl: 1 } } });
            break;
        }
        case 'numfmtText': {
            const r = box(1, 1);
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { v: pick(rng, ['007', '12%', '3.50', '1e3']), t: 1 } });
            await run(SetStyleCommand.id, { ...base, range: r, style: { type: 'n', value: { pattern: pick(rng, ['0.00', '@', '0%', 'General']) } } });
            const f = box(0, 0);
            await run(SetRangeValuesCommand.id, { ...base, range: f, value: { f: `=SUM(${String.fromCharCode(65 + r.startColumn)}${r.startRow + 1})` } });
            break;
        }
        case 'copyEdit': {
            if (sheets.length >= 4) return 0;
            const before = new Set(sheets.map((s) => s.getSheetId()));
            await run(CopySheetCommand.id, { ...base });
            const fresh = wbOf(h).getSheets().find((s) => !before.has(s.getSheetId()));
            if (fresh) await run(SetRangeValuesCommand.id, { unitId, subUnitId: fresh.getSheetId(), range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { v: 'copy', t: 1 } });
            break;
        }
        case 'undoRedo': {
            if (!opts.undo) return 0;
            await run(UndoCommand.id, {});
            if (chance(rng, 1, 2)) await run(RedoCommand.id, {});
            break;
        }
        case 'nearLimitRows': {
            if (chance(rng, 1, 2)) await run(SetWorksheetRowCountCommand.id, { ...base, rowCount: 1_048_576 - rng.int(0, 2) });
            else {
                const at = rng.int(0, Math.min(rows - 1, 10));
                await run(InsertRowByRangeCommand.id, { ...base, direction: 0, range: { startRow: at, endRow: at + rng.int(0, 2), startColumn: 0, endColumn: cols - 1 } });
            }
            break;
        }
        case 'nearLimitCols': {
            if (chance(rng, 1, 2)) await run(SetWorksheetColumnCountCommand.id, { ...base, columnCount: 16_384 - rng.int(0, 2) });
            else {
                const at = rng.int(0, Math.min(cols - 1, 5));
                await run(InsertColByRangeCommand.id, { ...base, direction: 2, range: { startColumn: at, endColumn: at + rng.int(0, 2), startRow: 0, endRow: Math.min(rows - 1, 20) } });
            }
            break;
        }
        case 'fillRewrite': {
            const formulas = find(h, (c) => typeof c.f === 'string' && c.f.startsWith('='));
            if (!formulas.length) return 0;
            const g = pick(rng, formulas);
            const w = book.getSheetBySheetId(g.sub)!;
            const n = rng.int(1, 3);
            const targetRange = { startRow: g.r + 1, endRow: Math.min(w.getRowCount() - 1, g.r + n), startColumn: g.c, endColumn: g.c };
            if (targetRange.startRow > targetRange.endRow) return 0;
            await run(AutoFillCommand.id, { unitId, subUnitId: g.sub, sourceRange: { startRow: g.r, endRow: g.r, startColumn: g.c, endColumn: g.c }, targetRange, applyType: 'COPY' });
            await run(SetRangeValuesCommand.id, { unitId, subUnitId: g.sub, range: { startRow: g.r + 1, endRow: g.r + 1, startColumn: g.c, endColumn: g.c }, value: pick(rng, [{ v: 'over', t: 1 }, { f: '=B1*2' }]) });
            break;
        }

        case 'crossRef': {
            // a formula that refers to another sheet by its name, and a range over it
            if (sheets.length < 2) return 0;
            const other = pick(rng, sheets.filter((s) => s !== ws).length ? sheets.filter((s) => s !== ws) : sheets);
            const nm = String(other.getName()).replace(/'/g, "''");
            const r = box(0, 0);
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { f: pick(rng, [`='${nm}'!A1+1`, `=SUM('${nm}'!A1:B3)`, `=ROW('${nm}'!A2)`, `=COUNTA('${nm}'!A1:C4)`]) } });
            break;
        }
        case 'renameRef': {
            // a formula that names a sheet, and, in the same step, that sheet renamed
            if (sheets.length < 2) return 0;
            const other = pick(rng, sheets.filter((s) => s !== ws));
            const nm = String(other.getName()).replace(/'/g, "''");
            const r = box(0, 0);
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { f: `='${nm}'!A1*2` } });
            const to = pick(rng, ['Plan', 'Data', 'Q1', 'Notes']);
            if (!sheets.some((s) => String(s.getName()).toLowerCase() === to.toLowerCase())) await run(SetWorksheetNameCommand.id, { unitId, subUnitId: other.getSheetId(), name: to });
            break;
        }
        case 'removeSheetRef': {
            if (sheets.length < 3 || visible.length < 2) return 0;
            const other = pick(rng, sheets.filter((s) => s !== ws));
            const nm = String(other.getName()).replace(/'/g, "''");
            const r = box(0, 0);
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { f: `=SUM('${nm}'!A1:B3)+1` } });
            await run(RemoveSheetCommand.id, { unitId, subUnitId: other.getSheetId() });
            break;
        }
        case 'renameToRef': {
            // a formula to a sheet no sheet has; then a sheet takes that name
            const r = box(0, 0);
            const to = pick(rng, ['Plan', 'Data', 'Q1', 'Notes']);
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { f: `=${to}!A1+1` } });
            const other = pick(rng, sheets);
            if (!sheets.some((s) => String(s.getName()).toLowerCase() === to.toLowerCase())) await run(SetWorksheetNameCommand.id, { unitId, subUnitId: other.getSheetId(), name: to });
            break;
        }
        case 'undoRemoveSheet': {
            // the sheet goes and the user takes it back (the undo of a removal inserts it again, same id)
            if (!opts.undo || visible.length < 2) return 0;
            await run(RemoveSheetCommand.id, { unitId, subUnitId });
            await run(UndoCommand.id, {});
            if (chance(rng, 1, 2)) await run(RedoCommand.id, {});
            break;
        }
        case 'removeToOne': {
            // honest edits at the model's lower limits: all rows but one, all columns but one, counts of 1
            const k = rng.int(0, 3);
            if (k === 0 && rows > 1) await run(RemoveRowByRangeCommand.id, { ...base, range: { startRow: 0, endRow: rows - 2, startColumn: 0, endColumn: cols - 1 } });
            else if (k === 1 && cols > 1) await run(RemoveColByRangeCommand.id, { ...base, range: { startColumn: 1, endColumn: cols - 1, startRow: 0, endRow: rows - 1 } });
            else if (k === 2) await run(SetWorksheetRowCountCommand.id, { ...base, rowCount: 1 });
            else await run(SetWorksheetColumnCountCommand.id, { ...base, columnCount: 1 });
            break;
        }
        case 'insertMany': {
            const at = rng.int(0, Math.min(rows - 1, 5));
            const n = rng.int(3, 20);
            if (chance(rng, 1, 2)) await run(InsertRowByRangeCommand.id, { ...base, direction: 0, range: { startRow: at, endRow: at + n - 1, startColumn: 0, endColumn: cols - 1 } });
            else await run(InsertColByRangeCommand.id, { ...base, direction: 2, range: { startColumn: Math.min(cols - 1, at), endColumn: Math.min(cols - 1, at) + n - 1, startRow: 0, endRow: rows - 1 } });
            break;
        }
        case 'copyFormulas': {
            if (sheets.length >= 4) return 0;
            const r = box(0, 0);
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { f: pick(rng, ['=A1+1', '=SUM(A1:B2)', '=ROW()', '=SEQUENCE(2,2)']) } });
            const before = new Set(sheets.map((s) => s.getSheetId()));
            await run(CopySheetCommand.id, { ...base });
            const fresh = wbOf(h).getSheets().find((s) => !before.has(s.getSheetId()));
            if (fresh && chance(rng, 1, 2)) await run(SetWorksheetNameCommand.id, { unitId, subUnitId: fresh.getSheetId(), name: pick(rng, ['Copy', 'Dup', 'Plan']) });
            if (fresh && chance(rng, 1, 3)) await run(SetWorksheetOrderCommand.id, { unitId, subUnitId: fresh.getSheetId(), order: 0 });
            break;
        }
        case 'moveArray': {
            const arrays = find(h, (c) => typeof c.f === 'string' && /SEQUENCE/i.test(c.f));
            const a = arrays.length ? pick(rng, arrays) : undefined;
            if (!a) {
                await run(SetRangeValuesCommand.id, { ...base, range: box(0, 0), value: { f: '=SEQUENCE(2,2)' } });
                break;
            }
            const other = pick(rng, sheets);
            const w = other.getRowCount();
            const x = other.getColumnCount();
            const tr = rng.int(0, Math.max(0, w - 1));
            const tc = rng.int(0, Math.max(0, x - 1));
            await run(MoveRangeCommand.id, { fromRange: { startRow: a.r, endRow: a.r, startColumn: a.c, endColumn: a.c }, toRange: { startRow: tr, endRow: tr, startColumn: tc, endColumn: tc }, fromUnitId: unitId, fromSubUnitId: a.sub, toUnitId: unitId, toSubUnitId: other.getSheetId() });
            break;
        }
        case 'removeAnchorRows': {
            const anchors = find(h, (c) => typeof c.si === 'string' && typeof c.f === 'string' && c.f !== '');
            if (!anchors.length) {
                // make a group first: a formula, filled down
                const r = box(0, 0);
                await run(SetRangeValuesCommand.id, { ...base, range: r, value: { f: '=A1+1' } });
                await run(AutoFillCommand.id, { ...base, sourceRange: r, targetRange: { startRow: Math.min(rows - 1, r.endRow + 1), endRow: Math.min(rows - 1, r.endRow + 2), startColumn: r.startColumn, endColumn: r.endColumn }, applyType: 'COPY' });
                break;
            }
            const g = pick(rng, anchors);
            const w = book.getSheetBySheetId(g.sub)!;
            if (w.getRowCount() > 3) await run(RemoveRowByRangeCommand.id, { unitId, subUnitId: g.sub, range: { startRow: g.r, endRow: g.r, startColumn: 0, endColumn: w.getColumnCount() - 1 } });
            break;
        }
        case 'selfRef': {
            // a formula that refers to its own cell (the engine computes it when written and never again, ASM-AD35)
            const r = box(0, 0);
            const col = String.fromCharCode(65 + r.startColumn);
            await run(SetRangeValuesCommand.id, { ...base, range: r, value: { f: `=${col}${r.startRow + 1}+1` } });
            break;
        }
        case 'styleOnFormula': {
            const formulas = find(h, (c) => typeof c.f === 'string');
            if (!formulas.length) return 0;
            const g = pick(rng, formulas);
            const range = { startRow: g.r, endRow: g.r, startColumn: g.c, endColumn: g.c };
            const k = rng.int(0, 2);
            if (k === 0) await run(SetStyleCommand.id, { unitId, subUnitId: g.sub, range, style: { type: 'n', value: { pattern: pick(rng, ['0.00', '0%', '@']) } } });
            else if (k === 1) await run(SetBorderBasicCommand.id, { unitId, subUnitId: g.sub, ranges: [range], value: { type: 'all', style: 1, color: '#000' } });
            else await run(ClearSelectionFormatCommand.id, { unitId, subUnitId: g.sub, ranges: [range] });
            break;
        }
    }
    return ok;
}

/**
 * One user step: with probability `p` one of the extra behaviours, else an action of the project's user. `nearLimit:
 * false` leaves out the row and column counts set near the limits (B's `R7B_NONEAR=1`).
 */
export async function step(rng: Rng, h: Headless, opts: { undo: boolean; p?: number; protection?: boolean; more?: boolean; nearLimit?: boolean }): Promise<{ name: string; ok: boolean } | undefined> {
    if (chance(rng, Math.round((opts.p ?? 0.35) * 100), 100)) {
        const kind = weighted(rng, EXTRA.map((k) => [k, k === 'undoRedo' || k === 'undoRemoveSheet' ? (opts.undo ? 6 : 0) : k.startsWith('nearLimit') ? (opts.nearLimit === false ? 0 : 2) : 3] as const) as never) as Extra;
        const ok = await extra(rng, h, kind, { undo: opts.undo });
        return { name: kind, ok: ok > 0 };
    }
    const action: UserAction | undefined = genAction(rng, h, { undo: opts.undo, protection: opts.protection, more: opts.more });
    if (!action) return undefined;
    return { name: action.name, ok: await act(h, action) };
}
