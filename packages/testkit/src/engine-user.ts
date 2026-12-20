/**
 * A user who works the failure models of the seventh adapter round (04 REQ-AD96, the brief of the round-7 fix): the
 * events after which a Univer may hold engine or workbook state that a fresh Univer made from the model does not hold.
 * Each action is a short list of steps (commands, or mutations an application executes itself) run in one task, so
 * that the formula engine, which computes after a 10 ms debounce, has not computed between them; between actions the
 * simulation lets the event loop turn, so that an engine may be in the middle of a calculation when the next one comes.
 *
 * The models:
 *  - `names`: formulas that refer to other sheets by name, single cells and ranges, written before and after the
 *    sheets they name are renamed, removed, inserted again under the old name or replaced; writes into the cells
 *    they refer to (R7A-A2, B2, B3);
 *  - `cycles`: circular references within and across sheets, broken and restored by writes and renames (R7A-A3);
 *  - `structure`: shared formulas (a fill), arrays and writes, followed at once by structure mutations an application
 *    executes itself, while the engine has not computed (R7A-B4);
 *  - `arrays`: `SEQUENCE` arrays whose spill range is blocked, unblocked, styled, read by `TYPE` and the like, moved by
 *    insertions and whose primary's row is removed (R7A-B9, the coordinator's seed 9018);
 *  - `numbers`: `-0` and other numbers at the edges (`-1e-400`, very small and very large), typed and pasted, read by
 *    `ATAN2(-1, x)` and `1/x` (R7A-A8, B5);
 *  - `book`: the workbook's calculation settings changed by its command; formulas that read the date system and an
 *    iterative cycle (R7A-A1; the date system of an imported workbook comes with the client's first Univer, `rawBook`);
 *  - `refusals`: counts, range ends, sizes, ids and names at and beyond their bounds, non-integer, non-finite and not
 *    numbers, alone and inside commands that run several mutations, each next to an ordinary edit (R7A-A4 to A7, B6, B7).
 */
import type { Headless } from './headless';
import type { Workbook, Worksheet } from '@univerjs/core';
import { Direction, mergeWorksheetSnapshotWithDefault, UniverInstanceType } from '@univerjs/core';
import {
    AddWorksheetMergeCommand, AutoFillCommand, ClearSelectionContentCommand, InsertRowByRangeCommand, InsertSheetCommand, RemoveRowByRangeCommand, RemoveColByRangeCommand, RemoveSheetCommand,
    SetRangeValuesCommand, SetStyleCommand, SetWorkbookNameCommand, SetWorksheetNameCommand, SetWorksheetRowCountCommand,
} from '@univerjs/sheets';
import { foldName } from '../../ot/src/index';
import { chance, pick, type Rng, weighted } from './rng';
import { quoted } from './shown';

export const FAILURE_MODELS = ['names', 'cycles', 'structure', 'arrays', 'numbers', 'book', 'refusals'] as const;
export type FailureModel = (typeof FAILURE_MODELS)[number];

/** One step of an action: a command or a mutation, by `executeCommand` (awaited after all were started) or `syncExecuteCommand`. */
export interface ModelStep {
    id: string;
    params: Record<string, unknown>;
    sync?: boolean;
}

export interface ModelAction {
    name: string;
    steps: ModelStep[];
}

/** Names sheets get and formulas use: a formula may name one before a sheet has it (R7A-B3). */
export const POOL_NAMES = ['Plan', 'Data', 'Gone', 'Q1'] as const;

function wb(h: Headless): Workbook {
    return h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!;
}

function a1(r: number, c: number): string {
    let s = '';
    for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return `${s}${r + 1}`;
}

const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });

/** A name as a formula may write it: plain when it can be, quoted now and then. */
function nameRef(rng: Rng, name: string): string {
    return /^[A-Za-z][A-Za-z0-9]*$/.test(name) && chance(rng, 2, 3) ? name : quoted(name);
}

/** The formulas that read another sheet: single cells and ranges (R7A-A2: ranges showed what single cells did not). */
function refFormula(rng: Rng, name: string): string {
    const n = nameRef(rng, name);
    return pick(rng, [`=${n}!A1+1`, `=${n}!B2`, `=SUM(${n}!A1:A3)`, `=COUNTA(${n}!A1:D6)`, `=COUNTBLANK(${n}!A1:B2)`, `=IFERROR(${n}!B2,"none")`, `=ROWS(${n}!A1:A3)`, `=INDEX(${n}!A1:C3,2,2)`, `=SUM(${n}!A1:B3)*2`, `=${n}!A1*2`]);
}

function sheetsOf(h: Headless): Worksheet[] {
    return wb(h).getSheets();
}

function cell(rng: Rng, ws: Worksheet, rows = 8, cols = 6): [number, number] {
    return [rng.int(0, Math.min(rows, ws.getRowCount()) - 1), rng.int(0, Math.min(cols, ws.getColumnCount()) - 1)];
}

function write(h: Headless, ws: Worksheet, r: number, c: number, value: Record<string, unknown>): ModelStep {
    return { id: SetRangeValuesCommand.id, params: { unitId: h.unitId, subUnitId: ws.getSheetId(), range: at(r, c), value } };
}

/** A name no sheet holds now (by the model's fold, 02 REQ-M49), from the pool or made up. */
function freeName(rng: Rng, h: Headless): string {
    const taken = new Set(sheetsOf(h).map((s) => foldName(s.getName())));
    const free = POOL_NAMES.filter((n) => !taken.has(foldName(n)));
    if (free.length && chance(rng, 3, 4)) return pick(rng, free);
    for (;;) {
        const n = `N${rng.int(10, 99)}`;
        if (!taken.has(foldName(n))) return n;
    }
}

/** A value a user writes into the cells other sheets read. */
const someValue = (rng: Rng): Record<string, unknown> => ({ v: pick(rng, [1, 2, 3, 5, 7, 9, 'x', 'w']) });

function sheetWith(h: Headless, rng: Rng, name: string): ModelStep {
    const id = `m${rng.int(1000, 9999)}`;
    const cellData: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 3; r++) for (let c = 0; c < 2; c++) if (chance(rng, 1, 2)) (cellData[r] ??= {})[c] = { v: rng.int(1, 9), t: 2 };
    return { id: InsertSheetCommand.id, params: { unitId: h.unitId, index: rng.int(0, sheetsOf(h).length), sheet: { id, name, rowCount: 8, columnCount: 6, cellData } } };
}

function names(rng: Rng, h: Headless): ModelAction | undefined {
    const sheets = sheetsOf(h);
    const ws = pick(rng, sheets);
    const base = { unitId: h.unitId, subUnitId: ws.getSheetId() };
    const kind = weighted(rng, [['formula', 6], ['rename', 3], ['renameMutation', 1], ['remove', 2], ['insertNamed', 2], ['replace', 1], ['writeRef', 5]] as const);
    switch (kind) {
        case 'formula': {
            const target = chance(rng, 3, 4) ? pick(rng, sheets).getName() : pick(rng, POOL_NAMES);
            const [r, c] = [rng.int(0, Math.min(8, ws.getRowCount()) - 1), rng.int(Math.min(4, ws.getColumnCount() - 1), Math.min(6, ws.getColumnCount()) - 1)];
            return { name: 'names.formula', steps: [write(h, ws, r, c, { f: refFormula(rng, target) })] };
        }
        case 'rename':
            return { name: 'names.rename', steps: [{ id: SetWorksheetNameCommand.id, params: { ...base, name: freeName(rng, h) } }] };
        case 'renameMutation':
            // an application's own rename: the formula plugin rewrites nothing, as for a concurrent rename (LIM-1)
            return { name: 'names.renameMutation', steps: [{ id: 'sheet.mutation.set-worksheet-name', params: { ...base, name: freeName(rng, h) }, sync: true }] };
        case 'remove':
            if (sheets.filter((s) => !s.isSheetHidden()).length < 2) return undefined;
            return { name: 'names.remove', steps: [{ id: RemoveSheetCommand.id, params: base }] };
        case 'insertNamed':
            if (sheets.length >= 5) return undefined;
            return { name: 'names.insertNamed', steps: [sheetWith(h, rng, freeName(rng, h))] };
        case 'replace': {
            // the sheet goes and another comes under its name (R7A-A3: a name that pointed at another sheet for a while)
            if (sheets.filter((s) => !s.isSheetHidden()).length < 2) return undefined;
            return { name: 'names.replace', steps: [{ id: RemoveSheetCommand.id, params: base }, sheetWith(h, rng, ws.getName())] };
        }
        case 'writeRef': {
            const [r, c] = cell(rng, ws, 6, 4);
            return { name: 'names.writeRef', steps: [write(h, ws, r, c, someValue(rng))] };
        }
    }
}

function cycles(rng: Rng, h: Headless): ModelAction | undefined {
    const sheets = sheetsOf(h);
    const ws = pick(rng, sheets);
    const kind = weighted(rng, [['cross', 3], ['self', 2], ['break', 2], ['restore', 2], ['names', 4]] as const);
    switch (kind) {
        case 'cross': {
            // s!B2 = SUM(t!A1:B3), t!A3 = s!B2 + 1 (R7A-A3's shape)
            const other = pick(rng, sheets);
            return {
                name: 'cycles.cross',
                steps: [write(h, ws, 1, 1, { f: `=SUM(${quoted(other.getName())}!A1:B3)` }), write(h, other, 2, 0, { f: `=${quoted(ws.getName())}!B2+1` })],
            };
        }
        case 'self': {
            const [r, c] = cell(rng, ws);
            return { name: 'cycles.self', steps: [write(h, ws, r, c, { f: pick(rng, [`=${a1(r, c)}+1`, `=SUM(A1:${a1(Math.max(r, 1), Math.max(c, 1))})`]) })] };
        }
        case 'break':
            return { name: 'cycles.break', steps: [write(h, ws, pick(rng, [1, 2]), pick(rng, [0, 1]), someValue(rng))] };
        case 'restore': {
            const other = pick(rng, sheets);
            return { name: 'cycles.restore', steps: [write(h, ws, pick(rng, [1, 2]), pick(rng, [0, 1]), { f: pick(rng, [`=SUM(${quoted(other.getName())}!A1:B3)`, `=${quoted(other.getName())}!B2+1`]) })] };
        }
        case 'names':
            return names(rng, h);
    }
}

/** A structure mutation an application executes itself (`genInFlight`'s kind), on `ws`. */
function structureMutation(rng: Rng, h: Headless, ws: Worksheet): ModelStep | undefined {
    const unitId = h.unitId;
    const subUnitId = ws.getSheetId();
    const r = ws.getRowCount();
    const c = ws.getColumnCount();
    const sync = chance(rng, 1, 2);
    switch (rng.int(0, 4)) {
        case 0: {
            const row = rng.int(0, Math.min(r, 6) - 1);
            return { id: 'sheet.mutation.insert-row', params: { unitId, subUnitId, range: { startRow: row, endRow: row + rng.int(0, 1), startColumn: 0, endColumn: c - 1 } }, sync };
        }
        case 1: {
            if (r < 4) return undefined;
            const row = rng.int(0, Math.min(r, 6) - 2);
            return { id: 'sheet.mutation.remove-rows', params: { unitId, subUnitId, range: { startRow: row, endRow: row, startColumn: 0, endColumn: c - 1 } }, sync };
        }
        case 2: {
            const col = rng.int(0, Math.min(c, 5) - 1);
            return { id: 'sheet.mutation.insert-col', params: { unitId, subUnitId, range: { startRow: 0, endRow: r - 1, startColumn: col, endColumn: col } }, sync };
        }
        case 3: {
            if (c < 4) return undefined;
            const col = rng.int(0, Math.min(c, 5) - 2);
            return { id: 'sheet.mutation.remove-col', params: { unitId, subUnitId, range: { startRow: 0, endRow: r - 1, startColumn: col, endColumn: col } }, sync };
        }
        default: {
            const from = rng.int(0, Math.min(r, 6) - 1);
            const to = rng.int(0, Math.min(r, 6));
            if (to === from || to === from + 1) return undefined;
            return { id: 'sheet.mutation.move-rows', params: { unitId, subUnitId, sourceRange: { startRow: from, endRow: from, startColumn: 0, endColumn: c - 1 }, targetRange: { startRow: to, endRow: to, startColumn: 0, endColumn: c - 1 } }, sync };
        }
    }
}

function structure(rng: Rng, h: Headless): ModelAction | undefined {
    const sheets = sheetsOf(h);
    const ws = pick(rng, sheets);
    const base = { unitId: h.unitId, subUnitId: ws.getSheetId() };
    if (ws.getRowCount() < 4 || ws.getColumnCount() < 4) return undefined;
    const kind = weighted(rng, [['fill', 4], ['write', 2], ['array', 2]] as const);
    const steps: Array<ModelStep | undefined> = [];
    const r = rng.int(0, Math.min(5, ws.getRowCount() - 2));
    const c = rng.int(0, Math.min(3, ws.getColumnCount() - 3));
    switch (kind) {
        case 'fill': {
            // a formula filled into a shared-formula group (B4: its members are moved before the engine computes them)
            const other = pick(rng, sheets);
            const f = pick(rng, ['=A1*2', `=${quoted(other.getName())}!B1*2`, '=B1+1']);
            steps.push(write(h, ws, r, c, { f }));
            const down = chance(rng, 1, 2);
            const sourceRange = at(r, c);
            const targetRange = down ? { ...sourceRange, startRow: r + 1, endRow: Math.min(ws.getRowCount() - 1, r + 2) } : { ...sourceRange, startColumn: c + 1, endColumn: Math.min(ws.getColumnCount() - 1, c + 2) };
            steps.push({ id: AutoFillCommand.id, params: { ...base, sourceRange, targetRange, applyType: 'SERIES' } });
            break;
        }
        case 'write':
            steps.push(write(h, ws, r, c, pick(rng, [{ f: '=A1+B1' }, someValue(rng), { f: `=SUM(A1:A3)` }])));
            break;
        case 'array':
            steps.push(write(h, ws, r, c, { f: pick(rng, ['=SEQUENCE(2,2)', '=SEQUENCE(3,1)']) }));
            break;
    }
    steps.push(structureMutation(rng, h, ws));
    if (chance(rng, 1, 3)) steps.push(structureMutation(rng, h, ws));
    const kept = steps.filter((s): s is ModelStep => s !== undefined);
    return { name: `structure.${kind}`, steps: kept };
}

/** The primaries of the arrays of a sheet, as Univer holds their formulas. */
function arrayAnchors(ws: Worksheet): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    ws.getCellMatrix().forValue((r, c, x) => {
        if (typeof x?.f === 'string' && x.f.startsWith('=SEQUENCE') && r < ws.getRowCount() && c < ws.getColumnCount()) out.push([r, c]);
    });
    return out;
}

function arrays(rng: Rng, h: Headless): ModelAction | undefined {
    const sheets = sheetsOf(h);
    const ws = pick(rng, sheets);
    const base = { unitId: h.unitId, subUnitId: ws.getSheetId() };
    const anchors = arrayAnchors(ws);
    const kind = weighted(rng, [['array', 4], ['block', 3], ['unblock', 2], ['style', 3], ['readers', 3], ['removeRow', 2], ['removeRowMutation', 2], ['insertAbove', 2], ['blockedStyled', 2]] as const);
    if (ws.getRowCount() < 4 || ws.getColumnCount() < 4) return undefined;
    // a cell in the spill range of an array (not its primary)
    const inSpill = (): [number, number] | undefined => {
        if (!anchors.length) return undefined;
        const [r, c] = pick(rng, anchors);
        const [dr, dc] = pick(rng, [[0, 1], [1, 0], [1, 1]] as const);
        return r + dr < ws.getRowCount() && c + dc < ws.getColumnCount() ? [r + dr, c + dc] : undefined;
    };
    switch (kind) {
        case 'array': {
            const [r, c] = [rng.int(0, Math.min(6, ws.getRowCount() - 2)), rng.int(0, Math.min(4, ws.getColumnCount() - 2))];
            return { name: 'arrays.array', steps: [write(h, ws, r, c, { f: pick(rng, ['=SEQUENCE(2,2)', '=SEQUENCE(2,1)', '=SEQUENCE(1,2)']) })] };
        }
        case 'block': {
            const p = inSpill();
            return p ? { name: 'arrays.block', steps: [write(h, ws, p[0], p[1], someValue(rng))] } : undefined;
        }
        case 'unblock': {
            const p = inSpill();
            return p ? { name: 'arrays.unblock', steps: [{ id: ClearSelectionContentCommand.id, params: { ...base, ranges: [at(p[0], p[1])] } }] } : undefined;
        }
        case 'style': {
            const p = inSpill();
            return p ? { name: 'arrays.style', steps: [{ id: SetStyleCommand.id, params: { ...base, range: at(p[0], p[1]), style: pick(rng, [{ type: 'fs', value: 14 }, { type: 'bd', value: { l: { s: 2, cl: { rgb: '#000' } } } }, { type: 'bl', value: 1 }]) } }] } : undefined;
        }
        case 'readers': {
            // formulas that tell an empty text from no value (R7A-B9), written into the workbook
            const p = inSpill() ?? cell(rng, ws);
            const ref = a1(p[0], p[1]);
            const col = Math.min(ws.getColumnCount() - 1, 5);
            const row = rng.int(0, Math.min(7, ws.getRowCount() - 1));
            return { name: 'arrays.readers', steps: [write(h, ws, row, col, { f: pick(rng, [`=TYPE(${ref})`, `=ISBLANK(${ref})`, `=ISTEXT(${ref})`, `=COUNTA(${ref})`, `=COUNTBLANK(${ref})`, `=LEN(${ref})`]) })] };
        }
        case 'removeRow': {
            if (!anchors.length || ws.getRowCount() < 5) return undefined;
            const [r] = pick(rng, anchors);
            return { name: 'arrays.removeRow', steps: [{ id: RemoveRowByRangeCommand.id, params: { ...base, range: { startRow: r, endRow: r, startColumn: 0, endColumn: ws.getColumnCount() - 1 } } }] };
        }
        case 'removeRowMutation': {
            // seed 9018: the primary's row removed by a mutation (as a remote removal is applied)
            if (!anchors.length || ws.getRowCount() < 5) return undefined;
            const [r] = pick(rng, anchors);
            const from = Math.max(0, r - rng.int(0, 1));
            return { name: 'arrays.removeRowMutation', steps: [{ id: 'sheet.mutation.remove-rows', params: { ...base, range: { startRow: from, endRow: r, startColumn: 0, endColumn: ws.getColumnCount() - 1 } }, sync: chance(rng, 1, 2) }] };
        }
        case 'insertAbove': {
            if (!anchors.length || ws.getRowCount() > 14) return undefined;
            const [r] = pick(rng, anchors);
            return { name: 'arrays.insertAbove', steps: [{ id: InsertRowByRangeCommand.id, params: { ...base, direction: Direction.UP, range: { startRow: r, endRow: r, startColumn: 0, endColumn: ws.getColumnCount() - 1 } } }] };
        }
        case 'blockedStyled': {
            // R7A-B9's order: an array blocked by a value, a cell of its range with a style only, a reader of that cell
            const [r, c] = [rng.int(0, Math.min(4, ws.getRowCount() - 3)), rng.int(0, Math.min(2, ws.getColumnCount() - 3))];
            return {
                name: 'arrays.blockedStyled',
                steps: [
                    write(h, ws, r, c, { f: '=SEQUENCE(2,2)' }),
                    write(h, ws, r + 1, c + 1, { v: 'b' }),
                    { id: SetStyleCommand.id, params: { ...base, range: at(r + 1, c), style: { type: 'fs', value: 14 } } },
                    write(h, ws, r, Math.min(ws.getColumnCount() - 1, c + 3), { f: `=TYPE(${a1(r + 1, c)})` }),
                ],
            };
        }
    }
}

function numbers(rng: Rng, h: Headless): ModelAction | undefined {
    const ws = pick(rng, sheetsOf(h));
    const [r, c] = cell(rng, ws, 6, 4);
    const kind = weighted(rng, [['edge', 5], ['paste', 2], ['reader', 4]] as const);
    const edge = (): Record<string, unknown> => pick(rng, [{ v: -0 }, { v: '-0' }, { v: -0, t: 2 }, { v: -1e-400 }, { v: '-1e-400' }, { v: 1e-300 }, { v: 1e308 }, { v: '1e309' }, { v: -5e-324 }, { v: 0 }, { v: '-0.0' }]);
    switch (kind) {
        case 'edge':
            return { name: 'numbers.edge', steps: [write(h, ws, r, c, edge())] };
        case 'paste': {
            const value: Record<number, Record<number, unknown>> = {};
            for (let i = r; i < Math.min(ws.getRowCount(), r + 2); i++) for (let j = c; j < Math.min(ws.getColumnCount(), c + 2); j++) (value[i] ??= {})[j] = { ...edge(), s: { n: { pattern: pick(rng, ['0.00', '+0;-0;0', 'General']) } } };
            const range = { startRow: r, endRow: Math.min(ws.getRowCount() - 1, r + 1), startColumn: c, endColumn: Math.min(ws.getColumnCount() - 1, c + 1) };
            return { name: 'numbers.paste', steps: [{ id: SetRangeValuesCommand.id, params: { unitId: h.unitId, subUnitId: ws.getSheetId(), range, value } }] };
        }
        case 'reader': {
            const ref = a1(r, c);
            const col = Math.min(ws.getColumnCount() - 1, 5);
            return { name: 'numbers.reader', steps: [write(h, ws, rng.int(0, Math.min(7, ws.getRowCount() - 1)), col, { f: pick(rng, [`=ATAN2(-1,${ref})`, `=1/${ref}`, `=ATAN2(-1,${ref}*1)`, `=SIGN(${ref})`, `=${ref}*-1`]) })] };
        }
    }
}

function book(rng: Rng, h: Headless): ModelAction | undefined {
    const ws = pick(rng, sheetsOf(h));
    const kind = weighted(rng, [['settings', 2], ['dates', 4], ['cycle', 2], ['write', 2]] as const);
    switch (kind) {
        case 'settings':
            // the workbook's calculation settings: not in the model (R7A-A1)
            return {
                name: 'book.settings',
                steps: [{ id: 'sheet.command.set-workbook-calculation-settings', params: { unitId: h.unitId, settings: { iterativeCalculation: chance(rng, 1, 2), maxIterations: rng.int(2, 9), maxChange: 0.001 } } }],
            };
        case 'dates': {
            const [r, c] = cell(rng, ws);
            return { name: 'book.dates', steps: [write(h, ws, r, c, { f: pick(rng, ['=DATE(2024,1,1)', '=YEAR(B1)', '=TEXT(B1,"yyyy-mm-dd")', '=DATEVALUE("2024-01-01")', '=WEEKDAY(B1)']) })] };
        }
        case 'cycle': {
            const [r, c] = cell(rng, ws);
            return { name: 'book.cycle', steps: [write(h, ws, r, c, { f: `=${a1(r, c)}+1` })] };
        }
        case 'write':
            return { name: 'book.write', steps: [write(h, ws, 0, 1, { v: pick(rng, [45292, 45300, 1]) })] };
    }
}

/** A value at or beyond a bound, or no whole number, or no number at all. */
const BAD_COUNTS: readonly unknown[] = [2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '7', 0, -1, 1_048_577, 0.5];
const BAD_ENDS: readonly unknown[] = [1.5, 2.5, Number.NaN, Number.POSITIVE_INFINITY, -1, '2'];

export interface ModelOptions {
    /**
     * Whether counts, range ends and sizes may be `±Infinity`. Univer 1.6.3 executes an `insert-row` up to `Infinity`
     * without end (`x01` of the seventh round's record): only code that refuses such an edit before Univer runs it
     * survives it. Default true.
     */
    endless?: boolean;
}

function refusals(rng: Rng, h: Headless, opts: ModelOptions = {}): ModelAction | undefined {
    const finite = (xs: readonly unknown[]) => (opts.endless === false ? xs.filter((x) => x !== Number.POSITIVE_INFINITY && x !== Number.NEGATIVE_INFINITY) : xs);
    const sheets = sheetsOf(h);
    const ws = pick(rng, sheets);
    const base = { unitId: h.unitId, subUnitId: ws.getSheetId() };
    const other = pick(rng, sheets);
    // an ordinary edit next to the refused one, in the same task (and so in the same flush)
    const edit = write(h, other, rng.int(0, Math.min(5, other.getRowCount() - 1)), rng.int(0, Math.min(3, other.getColumnCount() - 1)), someValue(rng));
    const kind = weighted(rng, [['count', 3], ['countCommand', 1], ['ends', 3], ['insertSheet', 2], ['bookName', 2], ['activeMerges', 2], ['renameTaken', 2], ['lastSheet', 1]] as const);
    let bad: ModelStep[] | undefined;
    switch (kind) {
        case 'count': {
            const rows = chance(rng, 1, 2);
            bad = [{ id: rows ? 'sheet.mutation.set-worksheet-row-count' : 'sheet.mutation.set-worksheet-column-count', params: { ...base, [rows ? 'rowCount' : 'columnCount']: pick(rng, finite(BAD_COUNTS)) }, sync: true }];
            break;
        }
        case 'countCommand':
            bad = [{ id: SetWorksheetRowCountCommand.id, params: { ...base, rowCount: pick(rng, [2.5, Number.NaN, 0]) } }];
            break;
        case 'ends': {
            const id = pick(rng, ['sheet.mutation.insert-row', 'sheet.mutation.remove-rows', 'sheet.mutation.insert-col', 'sheet.mutation.remove-col']);
            const rows = id.endsWith('row') || id.endsWith('rows');
            const ends = finite(BAD_ENDS);
            const lo = pick(rng, [...ends, 1]);
            const hi = pick(rng, [...ends, 2]);
            const range = rows ? { startRow: lo, endRow: hi, startColumn: 0, endColumn: ws.getColumnCount() - 1 } : { startRow: 0, endRow: ws.getRowCount() - 1, startColumn: lo, endColumn: hi };
            bad = [{ id, params: { ...base, range }, sync: true }];
            break;
        }
        case 'insertSheet': {
            const sheet = mergeWorksheetSnapshotWithDefault({ id: `z${rng.int(100, 999)}`, name: `Z${rng.int(100, 999)}`, rowCount: 8, columnCount: 6 }) as unknown as Record<string, unknown>;
            if (chance(rng, 1, 2)) sheet.rowCount = pick(rng, [2.5, Number.NaN, '7', 1.5]);
            else sheet.columnCount = pick(rng, finite([3.5, Number.NaN, Number.POSITIVE_INFINITY]));
            bad = [{ id: 'sheet.mutation.insert-sheet', params: { unitId: h.unitId, index: sheets.length, sheet }, sync: true }];
            break;
        }
        case 'bookName':
            bad = [chance(rng, 1, 2) ? { id: SetWorkbookNameCommand.id, params: { unitId: h.unitId, name: pick(rng, [5, true, null, 'x'.repeat(1025)]) } } : { id: 'sheet.mutation.set-workbook-name', params: { unitId: h.unitId, name: pick(rng, [5, false]) }, sync: true }];
            break;
        case 'activeMerges': {
            // R7A-A4: every row (or column) of the ACTIVE sheet, which has a merge: the merge controller removes the merge first
            const active = wb(h).getActiveSheet();
            if (!active || active.getRowCount() < 3 || active.getColumnCount() < 3) return undefined;
            const ab = { unitId: h.unitId, subUnitId: active.getSheetId() };
            const merge: ModelStep = { id: AddWorksheetMergeCommand.id, params: { ...ab, selections: [{ startRow: 0, endRow: 1, startColumn: 1, endColumn: 2 }] } };
            const removal: ModelStep = chance(rng, 1, 2)
                ? { id: RemoveRowByRangeCommand.id, params: { ...ab, range: { startRow: 0, endRow: active.getRowCount() - 1, startColumn: 0, endColumn: active.getColumnCount() - 1 } } }
                : { id: RemoveColByRangeCommand.id, params: { ...ab, range: { startRow: 0, endRow: active.getRowCount() - 1, startColumn: 0, endColumn: active.getColumnCount() - 1 } } };
            bad = [merge, removal];
            break;
        }
        case 'renameTaken': {
            // R7A-A4: a rename to a taken name, which capture repairs; the formula plugin's rewrites for it must not stay
            if (sheets.length < 2) return undefined;
            const taken = pick(rng, sheets.filter((s) => s !== ws));
            const name = pick(rng, [taken.getName(), taken.getName().toUpperCase()]);
            bad = [write(h, other, 0, 4, { f: `=${quoted(ws.getName())}!A1+1` }), { id: SetWorksheetNameCommand.id, params: { ...base, name } }];
            break;
        }
        case 'lastSheet':
            if (sheets.length !== 1) return undefined;
            bad = [{ id: 'sheet.mutation.remove-sheet', params: { ...base, subUnitName: ws.getName() }, sync: true }];
            break;
    }
    if (!bad) return undefined;
    return { name: `refusals.${kind}`, steps: chance(rng, 1, 2) ? [edit, ...bad] : [...bad, edit] };
}

const GENERATORS: Record<FailureModel, (rng: Rng, h: Headless, opts: ModelOptions) => ModelAction | undefined> = { names, cycles, structure, arrays, numbers, book, refusals };

/** One action of `model` that makes sense on the workbook now; undefined when none does. */
export function genModelAction(rng: Rng, h: Headless, model: FailureModel, opts: ModelOptions = {}): ModelAction | undefined {
    return GENERATORS[model](rng, h, opts);
}

/**
 * Execute the steps of an action in one task: `sync` ones by `syncExecuteCommand`, the others by `executeCommand`,
 * not awaited until all have been started (so that none waits for the engine). Returns how many Univer accepted.
 * Never throws: a refusal (REQ-AD79) or a command Univer turns down is part of the model.
 */
export async function actModel(h: Headless, a: ModelAction): Promise<number> {
    let ok = 0;
    const pending: Array<Promise<unknown>> = [];
    for (const s of a.steps) {
        // a copy: Univer keeps (and may change) what it is given; numbers that JSON cannot write (NaN, -0) kept
        const params = structuredClone(s.params);
        try {
            if (s.sync) ok += h.commands.syncExecuteCommand(s.id, params) ? 1 : 0;
            else pending.push(Promise.resolve(h.commands.executeCommand(s.id, params)).then((x) => (ok += x ? 1 : 0), () => undefined));
        } catch {
            // refused, or a mutation Univer cannot execute here
        }
    }
    await Promise.all(pending);
    return ok;
}

/**
 * The raw workbook a client's Univer held before it joined (an imported workbook, R7A-A1): the date system of a
 * workbook from the Mac and iterative calculation, which the model does not carry. `load` must leave nothing of them.
 */
export function rawBookLevel(data: Record<string, unknown>): Record<string, unknown> {
    return { ...data, dateSystem: 'date1904', calculationSettings: { iterativeCalculation: true, maxIterations: 7, maxChange: 0.001 } };
}
