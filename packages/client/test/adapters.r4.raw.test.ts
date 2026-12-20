/**
 * What the creator's Univer holds after `load` (fourth review: R4A-A3, A5, B4, B5, B6 and the raw side of B1). The
 * creator of a document keeps the Univer it made the document from; everybody else gets a Univer made from the
 * model's reading of it. After the creator loads that reading, its Univer must hold, for everything replicated,
 * exactly what a fresh Univer made from the model holds. `held` compares Univer with Univer at the raw level (the live
 * configuration, cell matrix, row and column data and merges of each sheet, style ids resolved through each
 * workbook's own table), not through the model's reading, which is what hid these differences for three rounds.
 *
 * Requirements of spec 04 checked here: REQ-AD69, REQ-AD66, REQ-AD68, ASM-AD26, LIM-AD16.
 */
import type { Book, Json, JsonObject } from '@univer-collab/ot';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, COL_PROP_KEYS, extractBook, isFormulaContent, normalizeBook, ROW_PROP_KEYS, SHEET_PROP_KEYS } from '@univer-collab/ot';
import { Direction } from '@univerjs/core';
import { InsertRowByRangeCommand, SetRangeValuesCommand } from '@univerjs/sheets';
import { config as rxjsConfig } from 'rxjs';
import { engineSettled, headless, headlessFromData, type Headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { AdapterError, readBook, UniverEditor } from '../src/index';

const RUNS = Math.max(1, Math.round(Number(process.env.DIFF_RUNS ?? 150) / 3));

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

/**
 * Univer's own controllers throw when a workbook is made from data whose `sheetOrder` lists an id without a sheet
 * (ASM-AD27: `getSheets()` gives `undefined` there; reviewer A's doubt 6, reviewer B's p06). They throw inside rxjs
 * subscriptions, which report it a task later, so it would surface during some later test and fail the run. That is
 * Univer's, before any adapter code runs: it is collected here, and nothing else is accepted.
 */
const univerOwn: unknown[] = [];
let ghostOrders = 0;
beforeAll(() => {
    rxjsConfig.onUnhandledError = (e: unknown) => {
        univerOwn.push(e);
    };
});
afterAll(async () => {
    await new Promise((r) => setTimeout(r, 20));
    rxjsConfig.onUnhandledError = null;
    const other = univerOwn.filter((e) => !(e instanceof TypeError && e.message.includes("reading 'getSheetId'")));
    expect(other.map(String)).toEqual([]);
    if (univerOwn.length) expect(ghostOrders, 'only workbooks with an order entry without a sheet make Univer throw').toBeGreaterThan(0);
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};

/** The keys of a cell that are replicated (02 §2.1); the value and type of a formula cell are its result, derived. */
const CELL_KEYS = ['v', 't', 'f', 'si', 'p', 'ref', 'xf', 'ft', 'fd', 's', 'custom'] as const;

const jsonOf = (x: unknown): Json => (x === undefined ? null : (JSON.parse(JSON.stringify(x)) as Json));

/**
 * Everything replicated a Univer workbook holds, as it holds it (no normalisation), style ids resolved through its
 * own styles table. A key held as `null` or `undefined` counts as absent, as does an entry without replicated keys.
 */
function held(h: Headless): string {
    const wb = h.instances.getUnit<any>(h.unitId);
    const styles = wb.getStyles();
    const resolve = (s: unknown): Json => (typeof s === 'string' ? jsonOf(styles.get(s) ?? `missing style ${s}`) : jsonOf(s));
    const entry = (raw: unknown, keys: readonly string[], formula: boolean): JsonObject | undefined => {
        if (raw === null || typeof raw !== 'object') return raw === undefined || raw === null ? undefined : { notAnEntry: jsonOf(raw) };
        const out: JsonObject = {};
        for (const k of keys) {
            const v = (raw as Record<string, unknown>)[k];
            if (v === undefined || v === null) continue;
            if (formula && (k === 'v' || k === 't')) continue;
            out[k] = k === 's' ? resolve(v) : jsonOf(v);
        }
        return Object.keys(out).length ? out : undefined;
    };
    const bag = (o: unknown, keys: readonly string[]): JsonObject => {
        const out: JsonObject = {};
        if (o === null || typeof o !== 'object') return { notABag: jsonOf(o) };
        for (const k of Object.keys(o)) {
            const e = entry((o as Record<string, unknown>)[k], keys, false);
            if (e) out[k] = e;
        }
        return out;
    };
    const sheets: JsonObject = {};
    for (const ws of wb.getSheets()) {
        const config = ws.getConfig() as Record<string, unknown>;
        const settings: JsonObject = {};
        for (const k of [...SHEET_PROP_KEYS, 'rowCount', 'columnCount']) settings[k] = k === 'defaultStyle' ? resolve(config[k]) : jsonOf(config[k]);
        const cells: JsonObject = {};
        const matrix = ws.getCellMatrix().getMatrix() as unknown;
        if (matrix === null || typeof matrix !== 'object' || Array.isArray(matrix)) {
            cells.notAMatrix = jsonOf(matrix);
        } else {
            for (const r of Object.keys(matrix)) {
                const row = (matrix as Record<string, unknown>)[r];
                if (row === null || row === undefined) continue;
                if (typeof row !== 'object' || Array.isArray(row)) {
                    cells[r] = { notARow: jsonOf(row) };
                    continue;
                }
                for (const c of Object.keys(row)) {
                    const raw = (row as Record<string, unknown>)[c];
                    const formula = !!raw && typeof raw === 'object' && isFormulaContent(raw as JsonObject);
                    const e = entry(raw, CELL_KEYS, formula);
                    if (e) cells[`${r},${c}`] = e;
                }
            }
        }
        const merges = (Array.isArray(ws.getMergeData()) ? ws.getMergeData() : [{ notAList: jsonOf(ws.getMergeData()) }]).map((m: Record<string, unknown>) =>
            canon(jsonOf([m.startRow, m.endRow, m.startColumn, m.endColumn])));
        sheets[ws.getSheetId()] = {
            settings,
            cells,
            rows: bag(ws.getRowManager().getRowData(), ROW_PROP_KEYS),
            cols: bag(ws.getColumnManager().getColumnData(), COL_PROP_KEYS),
            merges: merges.sort(),
        };
    }
    return canon({ name: jsonOf(wb.getSnapshot().name), order: jsonOf([...wb.getSheetOrders()]), sheets });
}

/** The same worksheet objects, in the same order (no sheet was replaced). */
const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function heldDiff(a: string, b: string): string[] {
    return viewDiff(JSON.parse(a) as Json, JSON.parse(b) as Json, '', [], 6);
}

/** A Univer built from raw workbook data as given; undefined when Univer does not accept it. */
function creatorFrom(raw: JsonObject, formula = false): Headless | undefined {
    const sheets = raw.sheets as Record<string, unknown> | null | undefined;
    if (Array.isArray(raw.sheetOrder) && raw.sheetOrder.some((id) => typeof id !== 'string' || !sheets || !Object.hasOwn(sheets, id))) ghostOrders++;
    let h: Headless;
    try {
        h = headlessFromData(raw, { formula });
    } catch {
        return undefined;
    }
    open.push(h);
    return h;
}

function editor(h: Headless): UniverEditor {
    const ed = new UniverEditor(h, { undo: 'never' });
    editors.push(ed);
    return ed;
}

/**
 * The creator's path (REQ-AD69): the document's state is the model's reading of what the creator gave (normalised,
 * as the server keeps it); the creator loads it. Afterwards its Univer holds what a fresh Univer from the model
 * holds; a first edit is captured without a failure; a second load of the same state changes nothing.
 */
function creatorLoads(raw: JsonObject, what: string, formula = false): boolean {
    const creator = creatorFrom(raw, formula);
    if (!creator) return false;
    const ed = editor(creator);
    const target = normalizeBook(extractBook(JSON.parse(JSON.stringify(raw)) as JsonObject));
    let err: unknown;
    try {
        ed.load(target);
    } catch (e) {
        err = e;
        console.log(`${what}: load threw ${(e as Error).message} ${JSON.stringify((e as AdapterError).detail ?? null)}`);
    }
    expect(err === undefined ? null : `${(err as AdapterError).code} ${(err as Error).message} ${JSON.stringify((err as AdapterError).detail ?? null)}`, `${what}: load must not throw for a workbook Univer accepted`).toBe(null);
    const joiner = headless(target, { formula });
    open.push(joiner);
    const mine = held(creator);
    expect(heldDiff(mine, held(joiner)), `${what}: the creator holds what a Univer made from the model holds`).toEqual([]);
    expect(state(readBook(creator)), what).toBe(state(target));
    expect(ed.flush(), `${what}: nothing to send after the load`).toEqual([]);
    // a second load of the same state changes nothing, and replaces no sheet
    const sheets = creator.instances.getUnit<any>('wb').getSheets();
    ed.load(target);
    expect(held(creator), `${what}: a second load changes nothing`).toBe(mine);
    expect(same(creator.instances.getUnit<any>('wb').getSheets(), sheets), `${what}: a second load replaces no sheet`).toBe(true);
    // the first edit after the load is captured, and is what Univer shows
    // a cell without a formula (without the formula plugin, Univer writes a value onto a formula cell as its result)
    let at: [string, number, number] | undefined;
    for (const id of target.order) {
        const sh = target.sheets.get(id)!;
        for (let r = 0; r < Math.min(sh.rowCount, 4) && !at; r++) {
            for (let c = 0; c < Math.min(sh.colCount, 4) && !at; c++) if (!sh.cells.get(r)?.get(c)?.c?.f && !sh.merges.some((m) => m.r0 <= r && r <= m.r1 && m.c0 <= c && c <= m.c1)) at = [id, r, c];
        }
        if (at) break;
    }
    if (at === undefined) return true;
    const [sheet, r0, c0] = at;
    creator.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: { startRow: r0, endRow: r0, startColumn: c0, endColumn: c0 }, value: { v: 'first edit' } });
    let ops: unknown;
    expect(() => { ops = ed.flush(); }, `${what}: the first edit is captured`).not.toThrow();
    expect(JSON.stringify(ops), `${what}: the first edit is sent`).toContain('first edit');
    expect(state(readBook(creator)), `${what}: the shadow is what Univer shows after the edit`).toBe(state(ed.model));
    return true;
}

/** Workbook data with sheets s1, s2 (10 x 6 unless given), named after their id in capitals. */
function data(sheets: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}): JsonObject {
    const order = Object.keys(sheets);
    const out: Record<string, unknown> = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order, styles: {}, sheets: {}, ...extra };
    for (const id of order) (out.sheets as Record<string, unknown>)[id] = { id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData: {}, ...sheets[id] };
    return out as JsonObject;
}

describe('REQ-AD69 / ASM-AD26: the oracle', () => {
    it('a Univer made from the model holds what `held` of another one made from the same model holds', () => {
        const raw = data({ s1: { cellData: { 0: { 0: { v: 1, t: 2, s: { bl: 1 } }, 1: { f: '=A1+1' } } }, rowData: { 1: { h: 30 } }, mergeData: [{ startRow: 2, endRow: 3, startColumn: 0, endColumn: 1 }] } });
        const target = normalizeBook(extractBook(raw));
        const a = headless(target);
        const b = headless(target);
        open.push(a, b);
        expect(held(a)).toBe(held(b));
    });

    it('it sees what the model reads alike: "1" typed as a number against 1', () => {
        const a = creatorFrom(data({ s1: { cellData: { 0: { 0: { v: '1', t: 2 } } } } }))!;
        const b = creatorFrom(data({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } } } } }))!;
        expect(state(readBook(a))).toBe(state(readBook(b)));
        expect(held(a)).not.toBe(held(b));
    });
});

describe('R4A-A3 / A5 / B4 / B5 / B6 / B1: raw forms the reviewers found, loaded by the creator', () => {
    const CASES: Array<[string, JsonObject]> = [
        // B5, A3: counts that are not non-negative integers
        ['counts as strings', data({ s1: { rowCount: '10', columnCount: '6' } })],
        ['a null row count', data({ s1: { rowCount: null } })],
        ['a fractional row count', data({ s1: { rowCount: 10.5 } })],
        ['a negative column count', data({ s1: { columnCount: -3 } })],
        ['a boolean row count', data({ s1: { rowCount: true } })],
        // A5: values with the model's type but not its value form
        ['values not in the model\'s form', data({ s1: { cellData: { 0: { 0: { v: '', t: 2 } }, 1: { 0: { v: '0x10', t: 2 } }, 2: { 0: { v: ' 7 ', t: 2 } }, 3: { 0: { v: 'yes', t: 3 } }, 4: { 0: { v: 2, t: 3 } }, 5: { 0: { v: 5, t: 1 } }, 6: { 0: { v: true, t: 3 } } } } })],
        // B4: cellData null, merges as numeric strings
        ['cellData null', data({ s1: { cellData: null } })],
        ['merges as numeric strings', data({ s1: { mergeData: [{ startRow: '1', endRow: '2', startColumn: '0', endColumn: '1' }] } })],
        // B6: sheet ids the model drops, array-shaped data
        ['a reserved sheet id', data({ s1: {}, constructor: {} })],
        ['a sheet id of 129 characters', data({ s1: {}, ['x'.repeat(129)]: {} })],
        ['cellData as an array', data({ s1: { cellData: [[{ v: 'a', t: 1 }], [{ v: 'b', t: 1 }]] } })],
        ['rowData as an array', data({ s1: { rowData: [{ h: 40 }, { h: 50 }] } })],
        ['columnData as an array', data({ s1: { columnData: [{ w: 40 }] } })],
        // B1, raw side: names the model reads as the default
        ['an empty sheet name', data({ s1: { name: '' }, s2: { name: 'Sheet1' } })],
        ['a sheet name of 256 characters', data({ s1: { name: 'n'.repeat(256) } })],
        ['a sheet name that is a number', data({ s1: { name: 5 } })],
        // A's sheet order: an id listed twice
        ['an id listed twice in sheetOrder', data({ s1: {}, s2: {} }, { sheetOrder: ['s1', 's2', 's1'] })],
        ['an id in sheetOrder without a sheet (ASM-AD27)', data({ s1: {}, s2: {} }, { sheetOrder: ['s1', 'ghost', 's2'] })],
        // neighbours
        ['rows of cellData that are null or arrays', data({ s1: { cellData: { 0: null, 1: [{ v: 'x', t: 1 }], 2: { 0: { v: 'ok', t: 1 } } } } })],
        ['a cell that is not an object', data({ s1: { cellData: { 0: { 0: 5, 1: 'text', 2: null } } } })],
        ['row data with values out of their rules', data({ s1: { rowData: { 0: { h: '30' }, 1: { hd: 'yes' }, 2: null, 3: 7 } } })],
        ['styles by id, some missing', data({ s1: { cellData: { 0: { 0: { v: 1, t: 2, s: 'st1' }, 1: { v: 2, t: 2, s: 'nosuch' } } }, rowData: { 1: { s: 'st1' } }, defaultStyle: 'st1' } }, { styles: { st1: { bl: 1, it: 0 } } })],
        // an id that names nothing is still held: it is not the same as no default style
        ['a default style id the styles table lacks', data({ s1: { defaultStyle: 'nosuch' } }, { styles: { st1: { bl: 1 } } })],
        ['mergeData that is not a list', data({ s1: { mergeData: { 0: { startRow: 1, endRow: 2, startColumn: 0, endColumn: 1 } } } })],
        ['merges with extra keys, listed twice, of one cell', data({ s1: { mergeData: [{ startRow: 1, endRow: 2, startColumn: 0, endColumn: 1, rangeType: 0 }, { startRow: 1, endRow: 2, startColumn: 0, endColumn: 1 }, { startRow: 5, endRow: 5, startColumn: 5, endColumn: 5 }] } })],
        ['every sheet with a reserved id but one', data({ toString: {}, s1: {} })],
        ['settings out of their rules', data({ s1: { hidden: '1', tabColor: 5, showGridlines: '0', defaultRowHeight: '30', rightToLeft: true, freeze: { xSplit: '1' } }, s2: {} })],
        ['a formula with a cached value', data({ s1: { cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1', v: 99, t: 2 } } } } })],
        // every sheet hidden, one of them in another form: hiding it in place would leave Univer no visible sheet
        ['every sheet hidden, one as "0"', data({ s1: { hidden: '0' }, s2: { hidden: 1 } })],
    ];
    // Univer refuses to create a workbook from a `mergeData` that is not a list: nothing to load then
    const REFUSED = new Set(['mergeData that is not a list']);
    for (const [name, raw] of CASES) {
        it(name, () => {
            expect(creatorLoads(raw, name), 'Univer accepted the workbook').toBe(!REFUSED.has(name));
        });
    }

    it('A5: after the load the creator computes what a joiner computes (ISNUMBER and friends)', async () => {
        const values = [{ v: '', t: 2 }, { v: '0x10', t: 2 }, { v: ' 7 ', t: 2 }, { v: 'yes', t: 3 }, { v: 2, t: 3 }, { v: 5, t: 1 }, { v: true, t: 3 }];
        const cellData: Record<number, Record<number, unknown>> = {};
        values.forEach((raw, r) => {
            cellData[r] = { 0: raw, 1: { f: `=ISNUMBER(A${r + 1})` }, 2: { f: `=A${r + 1}&"|"` } };
        });
        const raw = data({ s1: { cellData } });
        const creator = creatorFrom(raw, true)!;
        const ed = editor(creator);
        const target = normalizeBook(extractBook(JSON.parse(JSON.stringify(raw)) as JsonObject));
        ed.load(target);
        const joiner = headless(target, { formula: true });
        open.push(joiner);
        // the engines' work, not a number of milliseconds (R6A-B6)
        expect(await engineSettled([creator, joiner])).toBe(true);
        const results = (h: Headless) => values.map((_, r) => [1, 2].map((c) => h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(r, c)?.v ?? null));
        expect(results(creator)).toEqual(results(joiner));
        expect(viewDiff(viewOf(creator), viewOf(joiner))).toEqual([]);
    });

    it('A3: a creator whose snapshot said rowCount "10" shows what the joiner shows and can edit, also in a sheet it grows', () => {
        const raw = data({ s1: { rowCount: '10', cellData: { 9: { 0: { v: 'last', t: 1 } } } } });
        creatorLoads(raw, 'rowCount "10"');
        const creator = open[open.length - 2]!;
        const ed = editors[editors.length - 1]!;
        creator.commands.syncExecuteCommand(InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.DOWN, range: { startRow: 9, endRow: 9, startColumn: 0, endColumn: 5 } });
        expect(() => ed.flush()).not.toThrow();
        expect(state(readBook(creator))).toBe(state(ed.model));
    });

    it('A3 / B5: a sheet whose counts are text is replaced before anything is written into it, also when the state loaded has rows more', () => {
        // the model reads rowCount "10" as its default; writing a row insertion into such a sheet in place would make
        // Univer count "10" + 2 (R4A-B5): the sheet is replaced first, whatever the state loaded holds for it
        const raw = data({ s1: { rowCount: '10', cellData: { 0: { 0: { v: 'a', t: 1 } } } }, s2: {} });
        const creator = creatorFrom(raw)!;
        const ed = editor(creator);
        const target = normalizeBook(extractBook(JSON.parse(JSON.stringify(raw)) as JsonObject));
        applyOp(target, { t: 'rows.insert', sheet: 's1', at: 0, n: 2 });
        let err: unknown;
        try {
            ed.load(target);
        } catch (e) {
            err = e;
        }
        expect(err === undefined ? null : (err as Error).message).toBe(null);
        const joiner = headless(target);
        open.push(joiner);
        expect(heldDiff(held(creator), held(joiner))).toEqual([]);
        expect(creator.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(2, 0)?.v).toBe('a');
    });
});

describe('LIM-AD16: what a sheet replaced at load costs', () => {
    it('the active sheet stays the active sheet', () => {
        const raw = data({ s1: {}, s2: { rowCount: '10' } });
        const creator = creatorFrom(raw)!;
        const ed = editor(creator);
        creator.commands.syncExecuteCommand('sheet.operation.set-worksheet-active', { unitId: 'wb', subUnitId: 's2' });
        const before = creator.instances.getUnit<any>('wb').getSheetBySheetId('s2');
        ed.load(normalizeBook(extractBook(JSON.parse(JSON.stringify(raw)) as JsonObject)));
        const wb = creator.instances.getUnit<any>('wb');
        expect(wb.getSheetBySheetId('s2'), 'the sheet was replaced').not.toBe(before);
        expect(wb.getActiveSheet().getSheetId()).toBe('s2');
    });

    it('a sheet the in-place repair brings to the oracle is not replaced', () => {
        // `hd: "1"` is kept by Univer as given and read by the model as no entry (a height given as "30" is not: Univer
        // makes it 0 when it creates the workbook, as it does for a joiner)
        const raw = data({ s1: { cellData: { 0: { 0: { v: '1', t: 2 } } }, rowData: { 0: { hd: '1' } }, columnData: { 2: { hd: '1' } }, hidden: '1', mergeData: [{ startRow: 1, endRow: 1, startColumn: 1, endColumn: 1 }] }, s2: {} });
        const creator = creatorFrom(raw)!;
        const ed = editor(creator);
        const before = creator.instances.getUnit<any>('wb').getSheets();
        ed.load(normalizeBook(extractBook(JSON.parse(JSON.stringify(raw)) as JsonObject)));
        expect(same(creator.instances.getUnit<any>('wb').getSheets(), before)).toBe(true);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The property: wild raw workbooks, from the forms both reviews used and their neighbours
// ---------------------------------------------------------------------------------------------------------------

function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function wild(seed: number): JsonObject {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const maybe = (p = 0.5) => r() < p;
    const COUNTS: unknown[] = [10, 10, 10, 6, 1, '10', '6', null, 2.5, -1, true, 0, undefined];
    const NAMES: unknown[] = ['Data', 'data', 'Sheet1', 'sheet1', '', 'n'.repeat(256), 'L'.repeat(255), 5, null, undefined, 'Sheet11'];
    const IDS = ['s1', 's2', 's3', 'constructor', 'toString', 'x'.repeat(129), 'hasOwnProperty'];
    const VALUES: unknown[] = [
        { v: 1, t: 2 }, { v: 'a', t: 1 }, { v: '1', t: 2 }, { v: '', t: 2 }, { v: '0x10', t: 2 }, { v: ' 7 ', t: 2 }, { v: 'yes', t: 3 }, { v: 2, t: 3 },
        { v: 5, t: 1 }, { v: true, t: 3 }, { v: 1 }, { v: 'x' }, { f: '=A1+1' }, { f: '=A1+1', v: 9, t: 2 }, { s: 'st1' }, { v: 3, t: 2, s: 'st2' },
        { v: 4, t: 2, s: { bl: 1, it: 0 } }, { v: 'c', t: 1, custom: { k: 1 } }, { s: 'nosuch' }, 5, 'text', null, {}, { v: null }, { v: { o: 1 }, t: 1 },
    ];
    const cellData = (): unknown => {
        const shape = r();
        if (shape < 0.08) return null;
        if (shape < 0.14) return [[pick(VALUES)], [pick(VALUES), pick(VALUES)]];
        if (shape < 0.17) return undefined;
        const out: Record<string, unknown> = {};
        for (let i = 0; i < 6; i++) {
            const row = String(pick([0, 1, 2, 3, 9, 12, 50]));
            if (maybe(0.08)) {
                out[row] = pick([null, [pick(VALUES)], 7]);
                continue;
            }
            const cells = (out[row] && typeof out[row] === 'object' && !Array.isArray(out[row]) ? out[row] : (out[row] = {})) as Record<string, unknown>;
            cells[String(pick([0, 1, 2, 5, 8]))] = pick(VALUES);
        }
        return out;
    };
    const axisData = (key: 'h' | 'w'): unknown => {
        const shape = r();
        if (shape < 0.08) return [{ [key]: 40 }, { [key]: 50 }];
        if (shape < 0.12) return null;
        const out: Record<string, unknown> = {};
        for (let i = 0; i < 3; i++) {
            out[String(pick([0, 1, 4, 30]))] = pick([{ [key]: 30 }, { [key]: '30' }, { hd: 1 }, { hd: 'yes' }, { s: 'st1' }, { [key]: 20, custom: { a: 1 } }, null, 7, {}]);
        }
        return out;
    };
    const mergeData = (): unknown => {
        const shape = r();
        if (shape < 0.06) return { 0: { startRow: 1, endRow: 2, startColumn: 0, endColumn: 1 } };
        if (shape < 0.1) return null;
        const out: unknown[] = [];
        for (let i = 0; i < 3; i++) {
            const r0 = pick([0, 1, 3, 8]);
            const c0 = pick([0, 2, 4]);
            const m: Record<string, unknown> = { startRow: r0, endRow: r0 + pick([0, 1, 2]), startColumn: c0, endColumn: c0 + pick([0, 1]) };
            if (maybe(0.1)) for (const k of Object.keys(m)) m[k] = String(m[k]);
            if (maybe(0.1)) m.rangeType = 0;
            out.push(m);
            if (maybe(0.15)) out.push({ ...m });
        }
        return out;
    };
    const ids = [...new Set(Array.from({ length: 1 + Math.floor(r() * 3) }, () => (maybe(0.75) ? pick(['s1', 's2', 's3']) : pick(IDS))))];
    if (!ids.some((id) => /^s\d$/.test(id))) ids.push('s1');
    const sheets: Record<string, unknown> = {};
    for (const id of ids) {
        const sheet: Record<string, unknown> = { id, name: maybe(0.6) ? id.slice(0, 8).toUpperCase() : pick(NAMES) };
        if (maybe(0.8)) sheet.rowCount = maybe(0.7) ? 10 : pick(COUNTS);
        if (maybe(0.8)) sheet.columnCount = maybe(0.7) ? 6 : pick(COUNTS);
        if (maybe(0.85)) sheet.cellData = cellData();
        if (maybe(0.4)) sheet.rowData = axisData('h');
        if (maybe(0.3)) sheet.columnData = axisData('w');
        if (maybe(0.4)) sheet.mergeData = mergeData();
        if (maybe(0.2)) sheet.hidden = pick([0, 1, '1', true]);
        if (maybe(0.15)) sheet.tabColor = pick(['#f00', 5, '']);
        if (maybe(0.15)) sheet.showGridlines = pick([0, 1, '0']);
        if (maybe(0.15)) sheet.defaultRowHeight = pick([30, '30', -1]);
        if (maybe(0.1)) sheet.rightToLeft = pick([0, 1, true]);
        if (maybe(0.15)) sheet.defaultStyle = pick(['st1', { bl: 1 }, 'nosuch']);
        if (maybe(0.15)) sheet.freeze = pick([{ xSplit: 1, ySplit: 1, startRow: 1, startColumn: 1 }, { xSplit: '1' }, { xSplit: 0, ySplit: 2, startRow: 2, startColumn: -1 }]);
        sheets[id] = sheet;
    }
    let order: unknown = Object.keys(sheets);
    if (maybe(0.15)) order = [...(order as string[]), (order as string[])[0]!];
    if (maybe(0.1)) order = [...(order as string[])].reverse();
    if (maybe(0.08)) order = (order as string[]).slice(1);
    if (maybe(0.05)) order = [...(order as string[]), 'ghost'];
    return { id: 'wb', name: pick(['Book', '', 5, null, 'Book']) as Json, appVersion: '1.6.3', locale: 'enUS', sheetOrder: order as Json, styles: { st1: { bl: 1, it: 0 }, st2: { n: { pattern: '0%' } } }, sheets: sheets as JsonObject };
}

describe('REQ-AD69: wild raw workbooks, loaded by their creator, hold what a Univer made from the model holds', () => {
    it(`${RUNS} workbooks`, () => {
        let accepted = 0;
        // R4_SEEDS="222,223" replays given seeds (a failure names its seed)
        const seeds = process.env.R4_SEEDS ? process.env.R4_SEEDS.split(',').map(Number) : Array.from({ length: RUNS }, (_, i) => i + 1);
        for (const seed of seeds) {
            const raw = wild(seed);
            if (creatorLoads(raw, `seed ${seed} ${JSON.stringify(raw).slice(0, 300)}`)) accepted++;
            for (const e of editors.splice(0)) e.dispose();
            for (const h of open.splice(0)) h.dispose();
        }
        expect(accepted, 'most generated workbooks are accepted by Univer').toBeGreaterThan(seeds.length / 2);
    });
});
