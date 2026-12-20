/**
 * Batch "adapters-formula", family load-raw-forms: after the creator of a document loads the model's reading of the
 * workbook it made the document from, its Univer holds, at the raw level, exactly what a Univer made from the model
 * holds, and nothing else of that workbook or of another unit changed.
 *
 * Invariants:
 *  - LR1 (04 REQ-AD66, REQ-AD68, REQ-AD69, REQ-AD76, REQ-AD77; ASM-AD9, ASM-AD26, ASM-AD31): over generated raw
 *    workbooks (sheet keys reserved or 129 characters long, configured ids missing or other than the key, counts as
 *    text, null, fractions, negatives, booleans; names empty, too long, numbers; `hidden` in every form, every sheet
 *    hidden among them; default styles by id, by an id the table lacks, inline; cells whose values are not in the
 *    model's form, without a type, with styles by id, by missing ids, inline, cached formula results, the keys only
 *    interceptors set, cells that are no objects; rows and columns with heights as text, `hd: "yes"`, `ah`, entries
 *    that are no objects; `cellData`, `rowData`, `columnData` as arrays or null; merges as numeric texts, twice, of one
 *    cell; a sheet the model drops first in the order with the first one it keeps hidden), a host that made a sheet
 *    active before, and a state loaded that half the time is not the creator's own (rows or columns inserted, a cell
 *    written), the creator loads: `load` does not throw; no mutation of the load writes a sheet the model does not have
 *    or that cannot be read in place before that sheet is replaced (REQ-AD69 step 2, `shapeOff`); every sheet, cell,
 *    row, column and merge holds what the Univer made
 *    from the model holds, every key (an independent reading, `heldOf`); `readBook` is the model; nothing is to be sent;
 *    a sheet whose forms are all repaired in place is the same sheet object after the load (REQ-AD68, 10 LIM-57's
 *    neighbour 04 LIM-AD16: replacing it costs the host its handles); a second load changes nothing and replaces no
 *    sheet; the active sheet is not hidden while one is not, and stays the one it was when that is in the model and not
 *    hidden; the first edit after the load is captured and sent. A load that throws because Univer's own insertion or
 *    removal of rows or columns throws, where the same mutation throws on a bare Univer made from the same raw data too,
 *    is set aside and printed (the brief's bare-Univer rule; the record's finding F1: a null row in `cellData`).
 *  - LR2 (REQ-AD84, REQ-AD98, REQ-AD99, REQ-AD124): over generated raw workbooks carrying resources (a defined name the
 *    formulas use, range and worksheet protection, protection points, a range theme, an unknown plugin's data), the 1904
 *    date system and iterative calculation settings, in a Univer that also holds another unit (a document) with
 *    permission objects and with the state of an application's resource hook (a hook that keeps each unit's state, or one
 *    whose `toJson` gives every unit's at once): after the load, at rest, every resource hook holds for the workbook what
 *    it holds in a Univer made from the model; no defined name is held; the snapshot lists no resource; the creator shows
 *    what a fresh Univer of the model shows at its stable result (settings included); the other unit's permission
 *    objects and hook state are as they were, the workbook's part of the hook state gone; and a local mutation of the
 *    calculation settings is refused before it runs (the settings and what is shown stay).
 *
 * Several Univers in one process: no formula here calls SUMIF, AVERAGEIF or LOOKUP (04 LIM-AD41 is not met).
 * Deviations (declared in the record): `heldOf`, `shapeOff` and `hooksOf` read Univer's raw structures and every resource hook (as
 * `adapters.r4.raw.test.ts` and `adapters.r6.engine.test.ts` do); LR2 gets core's permission service and the resource
 * manager from Univer's injector, and registers a resource hook of its own (as `adapters.r8.test.ts` does); Univer's own
 * rxjs errors at the creation of a workbook are not expected and not caught.
 */
import type { Book, Json, JsonObject, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import { applyOp, bookToJson, canon, cloneBook, extractBook, isHiddenValue, normalizeBook, SHEET_PROP_KEYS } from '@univer-collab/ot';
import { IAuthzIoService, IResourceManagerService, UniverInstanceType } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import fc from 'fast-check';
import { afterAll, describe, it } from 'vitest';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show, Violation } from '../../../testkit/src/props/harness';
import { chance, pick, type Rng, weighted } from '../../../testkit/src/rng';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { stableFresh } from '../../../testkit/src/stable-oracle';
import { readBook } from '../../src/index';
import { holdsNames, SET_CALCULATION_SETTINGS } from '../../src/univer/engine';
import { attempt, firstDiff, rest, withWorld, workbook, type World } from './adcap-world';

const SEED = propsSeed(0xad_f0_1d);
/** Shrinks tried at most for a failing case of an end-to-end property: each reruns Univers (a failure still prints the seed and the case shrunk so far). */
const SHRINKS = 30;

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};
const jsonOf = (x: unknown): Json => (x === undefined ? null : (JSON.parse(JSON.stringify(x)) as Json));

/**
 * Everything of the workbook a Univer holds at the raw level, as it holds it: per sheet under its key in the snapshot,
 * the configured id, `SHEET_PROP_KEYS` and the counts (a default style by id resolved through the workbook's own table,
 * a missing one marked), every key of every cell, row and column entry (REQ-AD76: every key, not only the replicated
 * ones; a key held as null or undefined is absent), the merges sorted; the name and the order. Written for this file,
 * apart from `apply.ts`.
 */
function heldOf(h: Headless): string {
    const wb = workbook(h);
    const styles = wb.getStyles();
    const resolve = (s: unknown): Json => (typeof s === 'string' ? jsonOf(styles.get(s) ?? `missing style ${s}`) : jsonOf(s));
    const entry = (raw: unknown): Json | undefined => {
        if (raw === null || raw === undefined) return undefined;
        if (typeof raw !== 'object' || Array.isArray(raw)) return { notAnEntry: jsonOf(raw) };
        const out: JsonObject = {};
        for (const k of Object.keys(raw).sort()) {
            const v = (raw as Record<string, unknown>)[k];
            if (v === undefined || v === null || typeof v === 'function') continue;
            out[k] = k === 's' ? resolve(v) : jsonOf(v);
        }
        return Object.keys(out).length ? out : undefined;
    };
    const bag = (o: unknown): Json => {
        if (o === null || typeof o !== 'object') return { notABag: jsonOf(o) };
        const out: JsonObject = {};
        for (const k of Object.keys(o)) {
            const e = entry((o as Record<string, unknown>)[k]);
            if (e !== undefined) out[k] = e;
        }
        return out;
    };
    const snapshot = wb.getSnapshot() as unknown as { sheets: Record<string, unknown>; name: unknown };
    const sheets: JsonObject = {};
    for (const key of Object.keys(snapshot.sheets)) {
        const ws = wb.getSheetBySheetId(key);
        if (!ws) {
            sheets[key] = 'not found by its key';
            continue;
        }
        const config = ws.getConfig() as unknown as Record<string, unknown>;
        const settings: JsonObject = { id: jsonOf(config.id) };
        for (const k of [...SHEET_PROP_KEYS, 'rowCount', 'columnCount']) settings[k] = k === 'defaultStyle' ? resolve(config[k]) : jsonOf(config[k]);
        const cells: JsonObject = {};
        const matrix = ws.getCellMatrix().getMatrix() as unknown;
        if (matrix === null || typeof matrix !== 'object' || Array.isArray(matrix)) cells.notAMatrix = jsonOf(matrix);
        else {
            for (const r of Object.keys(matrix)) {
                const row = (matrix as Record<string, unknown>)[r];
                if (row === null || row === undefined) continue;
                if (typeof row !== 'object' || Array.isArray(row)) {
                    cells[r] = { notARow: jsonOf(row) };
                    continue;
                }
                for (const c of Object.keys(row)) {
                    const e = entry((row as Record<string, unknown>)[c]);
                    if (e !== undefined) cells[`${r},${c}`] = e;
                }
            }
        }
        const merges = ws.getMergeData();
        sheets[key] = {
            settings,
            cells,
            rows: bag(ws.getRowManager().getRowData()),
            cols: bag(ws.getColumnManager().getColumnData()),
            merges: Array.isArray(merges) ? merges.map((m) => canon(jsonOf([m.startRow, m.endRow, m.startColumn, m.endColumn]))).sort() : [`not a list ${canon(jsonOf(merges))}`],
        };
    }
    return canon({ name: jsonOf(snapshot.name), order: jsonOf([...wb.getSheetOrders()]), sheets });
}

/** The sheet objects of the workbook by key. */
/**
 * The keys of the sheets Univer holds in a form that cannot be read or written in place, or that `target` does not
 * have (REQ-AD69 step 2, as the spec states it, written here again): a configured id other than its key, counts that are
 * not non-negative integers, cell, row or column data that is not an object of objects (or nulls), merges that are not
 * a list of objects with finite bounds.
 */
function shapeOff(h: Headless, target: Book): Set<string> {
    const wb = workbook(h);
    const plain = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
    const count = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0;
    const entries = (bag: unknown, depth: number): boolean => plain(bag) && Object.values(bag).every((e) => e === undefined || e === null || (plain(e) && (depth === 1 || entries(e, 1))));
    const out = new Set<string>();
    for (const key of Object.keys((wb.getSnapshot() as unknown as { sheets: object }).sheets)) {
        const ws = wb.getSheetBySheetId(key);
        if (!ws) continue;
        const merges = ws.getMergeData() as unknown;
        const ok = target.sheets.has(key) && ws.getSheetId() === key && count(ws.getRowCount()) && count(ws.getColumnCount()) && entries(ws.getCellMatrix().getMatrix(), 2)
            && entries(ws.getRowManager().getRowData(), 1) && entries(ws.getColumnManager().getColumnData(), 1)
            && Array.isArray(merges) && merges.every((m) => plain(m) && [m.startRow, m.endRow, m.startColumn, m.endColumn].every((x) => typeof x === 'number' && Number.isFinite(x)));
        if (!ok) out.add(key);
    }
    return out;
}

/**
 * Loads set aside: the load threw where Univer's own mutation it executed throws as well on a bare Univer made from the
 * same raw data (the brief's rule: what a bare Univer given the same commands shows is not counted). Printed at the end:
 * finding F1 of the record (a raw `cellData` with a null row, which REQ-AD69 takes as readable in place, and a column
 * inserted by the load: Univer's `insert-col` throws on the null row).
 */
const setAside: string[] = [];
afterAll(() => {
    console.log(`adform-load-raw-forms: ${setAside.length} load(s) set aside, a bare Univer's own mutation threw too${setAside.length ? `:\n${setAside.slice(0, 4).join('\n')}` : ''}`);
});

const objectsOf = (h: Headless): Map<string, unknown> => new Map(Object.keys((workbook(h).getSnapshot() as unknown as { sheets: object }).sheets).map((k) => [k, workbook(h).getSheetBySheetId(k)]));

// ---------------------------------------------------------------------------------------------------------------
// LR1: the generator of raw workbooks

interface RawCase {
    raw: JsonObject;
    /** keys of sheets whose every form is one `matchRaw` repairs in place (REQ-AD68) */
    inPlace: Set<string>;
    what: string[];
}

const CELL_FORMS: ReadonlyArray<readonly [string, () => unknown, boolean]> = [
    // [label, cell, repaired in place]
    ['number', () => ({ v: 7, t: 2 }), true],
    ['text', () => ({ v: 'x', t: 1 }), true],
    ['empty text typed number', () => ({ v: '', t: 2 }), true],
    ['hex text typed number', () => ({ v: '0x10', t: 2 }), true],
    ['spaced number text', () => ({ v: ' 7 ', t: 2 }), true],
    ['yes typed boolean', () => ({ v: 'yes', t: 3 }), true],
    ['2 typed boolean', () => ({ v: 2, t: 3 }), true],
    ['number typed text', () => ({ v: 5, t: 1 }), true],
    ['true typed boolean', () => ({ v: true, t: 3 }), true],
    ['untyped number', () => ({ v: 3 }), true],
    ['style by id', () => ({ v: 1, t: 2, s: 'st1' }), true],
    ['style by a missing id', () => ({ v: 2, t: 2, s: 'nosuch' }), true],
    ['inline style', () => ({ v: 3, t: 2, s: { bl: 1, cl: { rgb: '#f00' } } }), true],
    ['formula with a cached result', () => ({ f: '=1+1', v: 99, t: 2 }), true],
    ['themeStyle', () => ({ v: 4, t: 2, themeStyle: { bl: 1 } }), true],
    ['interceptorStyle', () => ({ v: 5, t: 2, interceptorStyle: { it: 1 } }), true],
    ['isInArrayFormulaRange', () => ({ v: 6, t: 2, isInArrayFormulaRange: true }), true],
    ['markers', () => ({ v: 7, t: 2, markers: { tr: { color: 'red', size: 3 } } }), true],
    ['linkUrl', () => ({ v: 'l', t: 1, linkUrl: 'https://example.invalid', linkId: 'k1' }), true],
    ['coverable', () => ({ v: 8, t: 2, coverable: true, isPercentFormat: true }), true],
    ['a number for a cell', () => 5, false],
    ['a text for a cell', () => 'text', false],
];
const ROW_FORMS: ReadonlyArray<readonly [string, () => unknown, boolean]> = [
    ['height', () => ({ h: 30 }), true],
    ['height as text', () => ({ h: '30' }), true],
    ['hd yes', () => ({ hd: 'yes' }), true],
    ['hd "1"', () => ({ hd: '1' }), true],
    ['measured ah', () => ({ h: 20, ah: 40 }), true],
    ['ah with ia', () => ({ ah: 25, ia: 1 }), true],
    ['style by id', () => ({ s: 'st1' }), true],
    ['null', () => null, true],
    ['a number for a row', () => 7, false],
];
const COL_FORMS: ReadonlyArray<readonly [string, () => unknown, boolean]> = [
    ['width', () => ({ w: 40 }), true],
    ['width as text', () => ({ w: '40' }), true],
    ['hd "1"', () => ({ hd: '1' }), true],
    ['style by a missing id', () => ({ s: 'nosuch' }), true],
    ['null', () => null, true],
];

function genRaw(rng: Rng): RawCase {
    const what: string[] = [];
    const inPlace = new Set<string>();
    // now and then the sheet Univer makes active goes: a sheet the model drops comes first, and the first sheet the model
    // keeps is hidden half the time (R5A-A5: the active sheet is then the first visible one, Univer's rule)
    const goes = chance(rng, 1, 5);
    const n = goes ? rng.int(2, 3) : rng.int(1, 3);
    const keys: string[] = [];
    for (let i = 0; i < n; i++) keys.push(`s${i + 1}`);
    // a sheet the model drops (a reserved id, 129 characters), beside at least one it keeps
    if (goes || chance(rng, 1, 6)) {
        const k = pick(rng, ['constructor', 'toString', 'hasOwnProperty', 'x'.repeat(129)]);
        keys.splice(goes ? 0 : rng.int(0, keys.length), 0, k);
        what.push(`dropped key ${k.slice(0, 12)}${goes ? ' first' : ''}`);
    }
    const sheets: Record<string, unknown> = {};
    const hiddenOf = new Map<string, unknown>();
    for (const [i, key] of keys.entries()) {
        let readable = !/^(?:constructor|toString|hasOwnProperty|x{129})$/.test(key);
        const sh: Record<string, unknown> = { id: key, name: `S${i + 1}`, rowCount: 10, columnCount: 6 };
        const idForm = weighted(rng, [['same', 12], ['missing', 1], ['other', 1]] as const);
        if (idForm === 'missing') delete sh.id;
        if (idForm === 'other') sh.id = `zz${i}`;
        if (idForm !== 'same') {
            readable = false;
            what.push(`${key} id ${idForm}`);
        }
        if (chance(rng, 1, 6)) {
            const count = pick(rng, ['10', null, 10.5, -3, true]);
            sh[pick(rng, ['rowCount', 'columnCount'])] = count;
            readable = false;
            what.push(`${key} count ${show(count)}`);
        }
        if (chance(rng, 1, 6)) {
            sh.name = pick(rng, ['', 'n'.repeat(256), 5]);
            what.push(`${key} name ${show(sh.name).slice(0, 12)}`);
        }
        const hidden = goes && i === 1 && chance(rng, 1, 2) ? 1 : weighted<unknown>(rng, [[undefined, 6], [0, 1], [1, 2], ['1', 1], ['0', 1], [2, 1], [true, 1]]);
        if (hidden !== undefined) {
            sh.hidden = hidden;
            hiddenOf.set(key, hidden);
            what.push(`${key} hidden ${show(hidden)}`);
        }
        if (chance(rng, 1, 4)) {
            sh.defaultStyle = pick(rng, ['st1', 'nosuch', { bl: 1 }]);
            what.push(`${key} defaultStyle ${show(sh.defaultStyle)}`);
        }
        if (chance(rng, 1, 6)) {
            Object.assign(sh, pick(rng, [{ tabColor: 5 }, { showGridlines: '0' }, { defaultRowHeight: '30' }, { rightToLeft: true }, { freeze: { xSplit: '1', ySplit: 0, startRow: -1, startColumn: 1 } }]));
            what.push(`${key} settings`);
        }
        // cells
        const cellsForm = weighted(rng, [['object', 14], ['null', 1], ['array', 1]] as const);
        if (cellsForm === 'null') sh.cellData = null;
        else if (cellsForm === 'array') sh.cellData = [[{ v: 'a', t: 1 }], [{ v: 'b', t: 1 }]];
        else {
            const cells: Record<number, Record<number, unknown>> = {};
            for (let k = rng.int(1, 6); k > 0; k--) {
                const [label, cell, ok] = pick(rng, CELL_FORMS);
                const r = chance(rng, 1, 8) ? 12 : rng.int(0, 5);
                (cells[r] ??= {})[rng.int(0, 5)] = cell();
                if (!ok) readable = false;
                what.push(`${key} cell ${label}${r === 12 ? ' beyond the rows' : ''}`);
            }
            if (chance(rng, 1, 12)) {
                (cells as Record<number, unknown>)[7] = pick(rng, [null, [{ v: 'x', t: 1 }]]);
                if ((cells as Record<number, unknown>)[7] !== null) readable = false;
                what.push(`${key} a row of cells ${show((cells as Record<number, unknown>)[7])}`);
            }
            sh.cellData = cells;
        }
        if (cellsForm !== 'object') {
            readable = false;
            what.push(`${key} cellData ${cellsForm}`);
        }
        // rows and columns
        if (chance(rng, 1, 2)) {
            if (chance(rng, 1, 10)) {
                sh.rowData = [{ h: 40 }, { h: 50 }];
                readable = false;
                what.push(`${key} rowData array`);
            } else {
                const rows: Record<number, unknown> = {};
                for (let k = rng.int(1, 3); k > 0; k--) {
                    const [label, row, ok] = pick(rng, ROW_FORMS);
                    rows[rng.int(0, 11)] = row();
                    if (!ok) readable = false;
                    what.push(`${key} row ${label}`);
                }
                sh.rowData = rows;
            }
        }
        if (chance(rng, 1, 3)) {
            if (chance(rng, 1, 10)) {
                sh.columnData = [{ w: 40 }];
                readable = false;
                what.push(`${key} columnData array`);
            } else {
                const cols: Record<number, unknown> = {};
                for (let k = rng.int(1, 2); k > 0; k--) {
                    const [label, col, ok] = pick(rng, COL_FORMS);
                    cols[rng.int(0, 7)] = col();
                    if (!ok) readable = false;
                    what.push(`${key} col ${label}`);
                }
                sh.columnData = cols;
            }
        }
        // merges
        if (chance(rng, 1, 3)) {
            const form = pick(rng, ['plain', 'twice', 'one cell', 'texts', 'extra key'] as const);
            const m = { startRow: 1, endRow: 2, startColumn: 3, endColumn: 4 };
            sh.mergeData = form === 'plain' ? [m] : form === 'twice' ? [m, { ...m }] : form === 'one cell' ? [m, { startRow: 5, endRow: 5, startColumn: 5, endColumn: 5 }] : form === 'texts' ? [{ startRow: '1', endRow: '2', startColumn: '3', endColumn: '4' }] : [{ ...m, rangeType: 0 }];
            if (form === 'texts') readable = false;
            what.push(`${key} merges ${form}`);
        }
        sheets[key] = sh;
        if (readable) inPlace.add(key);
    }
    const order = [...keys];
    if (chance(rng, 1, 12)) {
        order.push(keys[0]!);
        what.push('an id twice in the order');
    }
    // hiding a sheet in place when no other is visible is left to the replacement (REQ-AD68 2., ASM-AD9): a sheet hidden
    // in another form than 1, or hidden while no other sheet the model keeps is plainly visible, is not claimed in place
    const plainlyVisible = (k: string) => hiddenOf.get(k) === undefined || hiddenOf.get(k) === 0;
    for (const key of keys) {
        const x = hiddenOf.get(key);
        if (plainlyVisible(key)) continue;
        if (x !== 1 || !keys.some((o) => o !== key && plainlyVisible(o) && inPlace.has(o))) inPlace.delete(key);
    }
    const raw = {
        id: 'wb', name: chance(rng, 1, 10) ? 5 : 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order,
        styles: { st1: { bl: 1, it: 0 } }, sheets,
    } as unknown as JsonObject;
    return { raw, inPlace, what };
}

describe('adform load-raw-forms: after the creator\'s load its Univer holds what a Univer made from the model holds', () => {
    it('LR1: generated raw forms of sheets, cells, rows, columns and merges; the creator\'s load', async () => {
        const ids = 'REQ-AD69 REQ-AD68 REQ-AD76 REQ-AD77 REQ-AD66';
        let accepted = 0;
        let made = 0;
        await checkAsync(SEED, 300, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w) => {
            const rng = rngOf(g);
            const { raw, inPlace, what } = genRaw(rng);
            let label = what.join('; ') || 'plain';
            made++;
            const created = attempt(() => w.univerOf(structuredClone(raw)));
            if (created.thrown !== undefined) return;
            accepted++;
            const h = created.value!;
            const ed = w.editor(h);
            const target = normalizeBook(extractBook(structuredClone(raw)));
            // half the time the state loaded is not what the creator holds (a server's newer state): rows or columns
            // inserted, a cell written, on a sheet the model keeps (R4A-B5: written into a sheet not readable in place)
            if (chance(rng, 1, 2) && target.order.length) {
                for (let k = rng.int(1, 3); k > 0; k--) {
                    const sheet = pick(rng, target.order);
                    const op = weighted<Op>(rng, [
                        [{ t: 'rows.insert', sheet, at: rng.int(0, 2), n: rng.int(1, 2) } as Op, 2],
                        [{ t: 'cols.insert', sheet, at: rng.int(0, 2), n: 1 } as Op, 1],
                        [{ t: 'cells.set', sheet, cells: { [rng.int(0, 3)]: { [rng.int(0, 3)]: { c: { v: `new ${k}`, t: 1 } } } } } as Op, 2],
                    ]);
                    const ok = attempt(() => applyOp(target, op));
                    if (ok.thrown === undefined) what.push(`loaded state: ${op.t} on ${sheet.slice(0, 12)}`);
                }
                label = what.join('; ');
            }
            // the host made another sheet active before the load, now and then (a user's click on a tab)
            if (chance(rng, 1, 3)) {
                const key = pick(rng, [...objectsOf(h).keys()]);
                const ok = attempt(() => h.commands.syncExecuteCommand('sheet.operation.set-worksheet-active', { unitId: 'wb', subUnitId: key }));
                what.push(`active ${key.slice(0, 12)} ${ok.thrown === undefined ? 'set' : 'refused'}`);
                label = what.join('; ');
            }
            const activeBefore = workbook(h).getActiveSheet()?.getSheetId();
            const before = objectsOf(h);
            // every mutation of the load, by the sheet it names (REQ-AD69 step 2: the sheets the model does not have and
            // those that cannot be read in place are replaced whole before any write)
            const off = shapeOff(h, target);
            const muts: Array<[string, string | undefined]> = [];
            const listening = h.commands.onCommandExecuted((info) => {
                const sub = (info.params as { subUnitId?: unknown } | undefined)?.subUnitId;
                muts.push([info.id, typeof sub === 'string' ? sub : undefined]);
            });
            let tried: [string, unknown] | undefined;
            const watching = h.commands.beforeCommandExecuted((info) => {
                if (info.id.startsWith('sheet.mutation.')) tried = [info.id, structuredClone(info.params)];
            });
            const loaded = attempt(() => ed.load(target));
            listening.dispose();
            watching.dispose();
            if (loaded.thrown !== undefined && tried && /^sheet\.mutation\.(?:insert|remove)-(?:col|row)$/.test(tried[0])) {
                // the same mutation on a bare Univer made from the same raw data
                const bare = w.univerOf(structuredClone(raw));
                const again = attempt(() => bare.commands.syncExecuteCommand(tried![0], structuredClone(tried![1]) as object));
                if (again.thrown !== undefined) {
                    setAside.push(`${tried[0]}: ${String(loaded.thrown).slice(0, 120)} / bare: ${String(again.thrown).slice(0, 80)} (${label})`);
                    return;
                }
            }
            holds(loaded.thrown === undefined, ids, () => `load threw ${loaded.thrown} (${label})`);
            for (const key of off) {
                const gone = muts.findIndex(([id, sub]) => id === 'sheet.mutation.remove-sheet' && sub === key);
                const written = muts.slice(0, gone < 0 ? muts.length : gone).filter(([id, sub]) => sub === key && id.startsWith('sheet.mutation.') && id !== 'sheet.mutation.insert-sheet');
                holds(written.length === 0, ids, () => `sheet ${key.slice(0, 12)}, which the model does not have or cannot be read in place, was written before it was replaced: ${show(written.map(([id]) => id).slice(0, 6))} (${label})`);
            }
            const fresh = w.univer(target);
            const mine = heldOf(h);
            const theirs = heldOf(fresh);
            holds(mine === theirs, ids, () => `the creator does not hold what a Univer made from the model holds: ${firstDiff(mine, theirs, 200)} (${label})`);
            holds(state(readBook(h)) === state(target), ids, () => `readBook is not the model (${label})`);
            const after = objectsOf(h);
            for (const key of inPlace) {
                if (!target.sheets.has(key)) continue;
                holds(after.get(key) === before.get(key), ids, () => `sheet ${key}, whose forms are all repaired in place, was replaced (${label})`);
            }
            const first = attempt(() => ed.flush());
            holds(first.thrown === undefined && first.value!.length === 0, ids, () => `after the load: ${first.thrown ?? show(first.value, 300)} (${label})`);
            // the active sheet: never a hidden one while one is not; the one it was when that is in the model and not hidden
            const hidden = (id: string) => isHiddenValue(target.sheets.get(id)!.props.hidden);
            const active = workbook(h).getActiveSheet()?.getSheetId();
            if (target.order.some((id) => !hidden(id))) holds(active !== undefined && target.sheets.has(active) && !hidden(active), ids, () => `the active sheet ${active} is hidden (${label})`);
            if (activeBefore !== undefined && target.sheets.has(activeBefore) && !hidden(activeBefore)) holds(active === activeBefore, ids, () => `the active sheet went from ${activeBefore} to ${active} (${label})`);
            // a second load of the same state changes nothing and replaces no sheet
            const again = attempt(() => ed.load(target));
            holds(again.thrown === undefined, ids, () => `the second load threw ${again.thrown} (${label})`);
            holds(heldOf(h) === mine, ids, () => `the second load changed what the creator holds (${label})`);
            const third = objectsOf(h);
            holds([...after].every(([k, o]) => third.get(k) === o), ids, () => `the second load replaced a sheet (${label})`);
            // the first edit is captured and sent: a cell of no formula and no merge of the first visible sheet
            const sheetId = target.order.find((id) => !hidden(id)) ?? target.order[0]!;
            const sh = target.sheets.get(sheetId)!;
            let at: [number, number] | undefined;
            for (let r = 0; r < Math.min(sh.rowCount, 4) && !at; r++) {
                for (let c = 0; c < Math.min(sh.colCount, 4) && !at; c++) if (!sh.cells.get(r)?.get(c)?.c?.f && !sh.merges.some((m) => m.r0 <= r && r <= m.r1 && m.c0 <= c && c <= m.c1)) at = [r, c];
            }
            if (!at) return;
            const ran = h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheetId, range: { startRow: at[0], endRow: at[0], startColumn: at[1], endColumn: at[1] }, value: { v: 'first edit' } });
            const sent = attempt(() => ed.flush());
            holds(ran === true && sent.thrown === undefined && JSON.stringify(sent.value).includes('first edit'), ids, () => `the first edit on ${sheetId} was not sent: ran ${String(ran)}, ${sent.thrown ?? show(sent.value, 300)} (${label})`);
            holds(state(readBook(h)) === state(ed.model), ids, () => `after the first edit the Univer is not the model (${label})`);
        })));
        holds(accepted * 2 > made, 'generator', () => `Univer accepted ${accepted} of ${made} raw workbooks`);
    }, 600_000);

    // -----------------------------------------------------------------------------------------------------------
    // LR2

    const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
    const RESOURCES: ReadonlyArray<readonly [string, () => { name: string; data: string }]> = [
        ['a defined name', () => ({ name: 'SHEET_DEFINED_NAME_PLUGIN', data: JSON.stringify({ n1: { id: 'n1', name: 'Rate', formulaOrRefString: 'S1!$A$1' } }) })],
        ['range protection', () => ({ name: 'SHEET_RANGE_PROTECTION_PLUGIN', data: JSON.stringify({ s1: [{ id: 'r1', permissionId: 'p2', name: 'r', unitType: 3, unitId: 'wb', subUnitId: 's1', ranges: [range(0, 0, 0, 0)] }] }) })],
        ['worksheet protection', () => ({ name: 'SHEET_WORKSHEET_PROTECTION_PLUGIN', data: JSON.stringify({ wb: [{ permissionId: 'p1', name: 'S2', unitType: 2, unitId: 'wb', subUnitId: 's2' }] }) })],
        ['protection points', () => ({ name: 'SHEET_WORKSHEET_PROTECTION_POINT_PLUGIN', data: JSON.stringify({ wb: [{ unitId: 'wb', subUnitId: 's2', permissionId: 'p3' }] }) })],
        ['a range theme', () => ({ name: 'SHEET_RANGE_THEME_MODEL_PLUGIN', data: JSON.stringify({ rangeThemeStyleRuleMap: { t1: { rangeInfo: { range: range(0, 2, 0, 2), unitId: 'wb', subUnitId: 's1' }, themeName: 'default-1' } }, rangeThemeStyleMapJson: {} }) })],
        ['an unknown plugin', () => ({ name: 'SOME_PLUGIN_THIS_UNIVER_DOES_NOT_HAVE', data: '{"x":1}' })],
    ];

    /** What each resource hook of the sheets holds for the workbook, empty lists and maps left out (they hold nothing). */
    function hooksOf(h: Headless): Record<string, unknown> {
        // the permission service's hook (a mock in a bare Univer) gives every unit's objects whatever unit it is asked
        // for: an object of another unit (its `unitID`) is that unit's, kept by the load on purpose, not the workbook's
        const theirs = (v: unknown) => !!v && typeof v === 'object' && typeof (v as { unitID?: unknown }).unitID === 'string' && (v as { unitID: string }).unitID !== h.unitId;
        const prune = (x: unknown): unknown => {
            if (Array.isArray(x)) return x.length ? x.map(prune) : undefined;
            if (x && typeof x === 'object') {
                const out: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(x)) {
                    if (theirs(v)) continue;
                    const p = prune(v);
                    if (p !== undefined) out[k] = p;
                }
                return Object.keys(out).length ? out : undefined;
            }
            return x;
        };
        const out: Record<string, unknown> = {};
        for (const k of h.resources!.getAllResourceHooks()) {
            if (!k.businesses.includes(UniverInstanceType.UNIVER_SHEET) || String(k.pluginName) === 'TEST_APP_PLUGIN') continue;
            const json = k.toJson(h.unitId);
            out[k.pluginName] = prune(json ? JSON.parse(json) : null) ?? null;
        }
        return out;
    }

    type Injected = { __getInjector(): { get(t: unknown): unknown } };
    type Authz = { create(x: unknown): Promise<string>; list(x: unknown): Promise<unknown[]> };

    it('LR2: resources, the date system, calculation settings and another unit\'s state; the creator\'s load drops what is the workbook\'s and keeps what is the other unit\'s', async () => {
        const ids = 'REQ-AD84 REQ-AD98 REQ-AD99 REQ-AD124';
        await checkAsync(SEED + 1, 18, fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => withWorld(async (w: World) => {
            const rng = rngOf(g);
            const chosen = RESOURCES.filter(() => chance(rng, 1, 2));
            const date1904 = chance(rng, 1, 2);
            const iterative = chance(rng, 1, 2);
            const cells: Record<number, Record<number, unknown>> = { 0: { 0: { v: 21, t: 2 }, 1: { f: '=Rate*2' }, 2: { v: 45292, t: 2 } }, 1: { 0: { f: '=DATE(2024,1,1)' }, 1: { f: '=YEAR(C1)' }, 2: { f: '=TEXT(C1,"yyyy-mm-dd")' } } };
            if (iterative) (cells[2] ??= {})[0] = { f: '=A3+1' };
            const raw = {
                id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1', 's2'], styles: {},
                sheets: { s1: { id: 's1', name: 'S1', rowCount: 12, columnCount: 6, cellData: cells }, s2: { id: 's2', name: 'S2', rowCount: 4, columnCount: 4, cellData: {} } },
                resources: chosen.map(([, r]) => r()),
                ...(date1904 ? { dateSystem: 'date1904' } : {}),
                ...(iterative ? { calculationSettings: { iterativeCalculation: true, maxIterations: rng.int(2, 9), maxChange: 0.001 } } : {}),
            } as unknown as JsonObject;
            const label = `resources ${show(chosen.map(([l]) => l))}, 1904 ${date1904}, iterative ${iterative}`;
            const h = w.univerOf(structuredClone(raw), { formula: true });
            // another unit of the Univer: a document, with permission objects and the state of an application's hook
            const other = chance(rng, 3, 4);
            const whole = chance(rng, 1, 2);
            const appState = new Map<string, Record<string, unknown>>();
            let authz: Authz | undefined;
            const objects: string[] = [];
            if (other) {
                h.univer.createUnit(UniverInstanceType.UNIVER_DOC, { id: 'other', body: { dataStream: 'x\r\n' }, documentStyle: {} } as never);
                h.instances.focusUnit('wb');
                authz = (h.univer as unknown as Injected).__getInjector().get(IAuthzIoService) as Authz;
                for (let k = rng.int(1, 2); k > 0; k--) objects.push(await authz.create({ objectType: 3, selectRangeObject: { unitID: 'other', name: `other range ${k}`, scope: undefined } }));
                if (chance(rng, 1, 2)) await authz.create({ objectType: 3, selectRangeObject: { unitID: 'wb', name: 'own range', scope: undefined } });
                appState.set('wb', { mine: rng.int(1, 9) });
                appState.set('other', { theirs: rng.int(1, 9) });
                const hook = ((h.univer as unknown as Injected).__getInjector().get(IResourceManagerService) as { registerPluginResource(x: unknown): { dispose(): void } }).registerPluginResource({
                    pluginName: 'TEST_APP_PLUGIN',
                    businesses: [UniverInstanceType.UNIVER_SHEET, UniverInstanceType.UNIVER_DOC],
                    toJson: (unit: string) => JSON.stringify(whole ? Object.fromEntries(appState) : (appState.get(unit) ?? {})),
                    parseJson: (json: string) => JSON.parse(json),
                    onUnLoad: (unit: string) => (whole ? appState.delete(unit) : appState.clear()),
                    onLoad: (unit: string, value: Record<string, unknown>) => {
                        if (!whole) return void appState.set(unit, value);
                        appState.clear();
                        for (const [k, v] of Object.entries(value)) appState.set(k, v as Record<string, unknown>);
                    },
                });
                w.later(() => hook.dispose());
            }
            const theirs = JSON.stringify(appState.get('other') ?? null);
            const ed = w.editor(h);
            w.later(ed.onDirty(() => undefined));
            await rest([h]);
            const doc = normalizeBook(readBook(h));
            const loaded = attempt(() => ed.load(doc));
            holds(loaded.thrown === undefined, ids, () => `load threw ${loaded.thrown} (${label})`);
            await rest([h]);
            const fresh = w.univer(doc, { formula: true });
            await rest([fresh]);
            const mine = show(hooksOf(h));
            const want = show(hooksOf(fresh));
            holds(mine === want, ids, () => `the hooks hold ${mine}, a Univer made from the model ${want} (${label})`);
            holds(!holdsNames(h), ids, () => `a defined name is held after the load (${label})`);
            const listed = (workbook(h).getSnapshot() as unknown as { resources?: unknown[] }).resources ?? [];
            holds(listed.length === 0, ids, () => `the snapshot lists ${show(listed, 200)} (${label})`);
            const compare = async (where: string) => {
                let o: Headless;
                try {
                    o = (await stableFresh(cloneBook(ed.model))).h;
                    w.univers.push(o);
                } catch (e) {
                    throw new Violation(ids, `${where}: the oracle did not come to rest: ${String((e as Error).message).slice(0, 200)}`);
                }
                const d = shownDiff(shownState(o), shownState(h), 6);
                holds(d.length === 0, ids, () => `${where}: stable~creator ${d.join('; ')} (${label})`);
            };
            await compare('after the load');
            if (other) {
                // the permission service's own record (its resource hook gives every unit's objects, by id): the mock's
                // `list` answers for any id, so it does not tell whether an object is still held
                const authzHook = h.resources!.getAllResourceHooks().find((k) => String(k.pluginName) === 'SHEET_AuthzIoMockService_PLUGIN');
                const kept = authzHook ? (JSON.parse(authzHook.toJson('wb') || '{}') as Record<string, { unitID?: unknown } | undefined>) : {};
                for (const id of objects) {
                    holds((await authz!.list({ unitID: 'other', objectIDs: [id], actions: [] })).length === 1, ids, () => `the other unit's permission object ${id} is not listed (${label})`);
                    holds(!authzHook || kept[id]?.unitID === 'other', ids, () => `the other unit's permission object ${id} is gone from the permission service (it holds ${show(Object.keys(kept))}; ${label})`);
                }
                holds(JSON.stringify(appState.get('other') ?? null) === theirs, ids, () => `the other unit's hook state is ${show(appState.get('other') ?? null)}, was ${theirs} (whole ${whole}; ${label})`);
                holds(!appState.has('wb'), ids, () => `the workbook's part of the hook state is still ${show(appState.get('wb'))} (whole ${whole}; ${label})`);
            }
            // a local change of the calculation settings: refused before it runs
            const settings = { iterativeCalculation: true, maxIterations: rng.int(2, 9), maxChange: 0.01 };
            attempt(() => h.commands.syncExecuteCommand(SET_CALCULATION_SETTINGS, { unitId: 'wb', settings }));
            await rest([h]);
            const sent = attempt(() => ed.flush());
            holds(sent.thrown === undefined && sent.value!.length === 0, ids, () => `after the refused settings: ${sent.thrown ?? show(sent.value, 200)} (${label})`);
            await compare('after a local change of the calculation settings');
        })));
    }, 600_000);
});
