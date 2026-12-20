/**
 * Conversion between Univer snapshot JSON (IWorkbookData / IWorksheetData) and the model (spec 02 §2, 04 §1).
 * Pure: no Univer imports. Style ids are resolved through the styles table that is passed in.
 *
 * Extraction reads every value into the form an operation may write (REQ-M22): what the value rules of 02 §2.4
 * do not admit falls back to the default Univer uses, or is dropped. A normalised state is therefore valid, and
 * the operations between two normalised states are well formed (REQ-M34).
 */
import type { Json, JsonObject } from './json';
import type { Book, Cell, Props, Rect, Sheet } from './types';
import { canon, cleanJson, cloneJson, compact, getOwn, isAllowedKey, isObject, unsignedZero } from './json';
import { foldName, keepFold } from './fold';
import { IndexMap } from './indexed';
import { keyedObject } from './keyed';
import { isSheetId, isSize, isText, normFreeze, PROP_RULES } from './rules';
import { compareRect, intersectingFlags, rectArea } from './struct';
import { flattenStyle, normStyle, unflattenStyle } from './style';
import {
    AXIS_CUSTOM_ROOM, CELL_CUSTOM_ROOM, COL_PROP_KEYS, CONTENT_ROOM, DEFAULT_SHEET_NAME, isIndex, isIndexKey, MAX_SHEET_NAME_LENGTH, ROW_PROP_KEYS, SHEET_PROP_KEYS, sheetOfChainKey,
} from './types';

export const DEFAULT_ROW_COUNT = 1000;
export const DEFAULT_COLUMN_COUNT = 20;

/** Defaults Univer fills in for a worksheet snapshot (mergeWorksheetSnapshotWithDefault), replicated keys only. */
const SHEET_DEFAULTS: Props = {
    name: DEFAULT_SHEET_NAME,
    tabColor: '',
    hidden: 0,
    freeze: { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 },
    defaultColumnWidth: 88,
    defaultRowHeight: 24,
    showGridlines: 1,
    rightToLeft: 0,
};

/** The content keys Univer keeps when it writes a cell (`mergeCellData` in `@univerjs/sheets`); `s` and `custom` are groups of their own. */
const CONTENT_KEYS = ['v', 't', 'f', 'si', 'p', 'ref', 'xf', 'ft', 'fd'] as const;

export function isFormulaContent(c: JsonObject): boolean {
    return (typeof c.f === 'string' && c.f.length > 0) || (typeof c.si === 'string' && c.si.length > 0);
}

/** `isSafeNumeric` of `@univerjs/core`. */
function isSafeNumeric(s: string): boolean {
    return /^-?\d+(\.\d+)?$/.test(s) && Number(s) <= Number.MAX_SAFE_INTEGER;
}

/** `extractBooleanValue` of `@univerjs/sheets` (src/basics/cell-value.ts): true, false, or null when it is neither. */
function booleanOf(v: Json): boolean | null {
    if (typeof v === 'string') {
        const u = v.toUpperCase();
        if (u === 'TRUE') return true;
        if (u === 'FALSE') return false;
        if (isSafeNumeric(v)) {
            const n = Number(v);
            if (n === 0) return false;
            if (n === 1) return true;
        }
    }
    if (typeof v === 'number') {
        if (v === 0) return false;
        if (v === 1) return true;
    }
    if (typeof v === 'boolean') return v;
    return null;
}

/**
 * A cell value in the form Univer keeps when it is written with an explicit type (`getCellValue` in
 * `@univerjs/sheets`): numbers as numbers, booleans as 1/0 (by `extractBooleanValue`), text as strings. A value
 * without a type gets the type of its JavaScript value, so the model never holds an untyped value and every
 * replica types it alike. Two differences from Univer, both only for values that do not come from Univer itself
 * (LIM-17): a non-numeric value with type 2 becomes text instead of NaN, and an object or array becomes its
 * canonical JSON text instead of `String(v)`.
 */
function typeValue(out: JsonObject): void {
    const v = out.v;
    if (v === undefined) {
        delete out.t;
        return;
    }
    let t = out.t;
    if (t !== 1 && t !== 2 && t !== 3 && t !== 4) t = typeof v === 'number' ? 2 : typeof v === 'boolean' ? 3 : 1;
    if (t === 2) {
        const n = typeof v === 'object' ? Number.NaN : Number(v);
        // "-0" is the number -0, which the text of the state would write as 0 (02 REQ-M43)
        if (Number.isFinite(n)) out.v = unsignedZero(n);
        else t = 1;
    }
    if (t === 3) out.v = booleanOf(v) ? 1 : 0;
    if (t === 1 || t === 4) out.v = typeof v === 'string' ? v : typeof v === 'object' ? canon(v) : String(v);
    out.t = t;
}

/**
 * Content group of a raw cell (REQ-M4): the keys Univer keeps, without nulls; the formula type and data dropped
 * when there is no formula (no `f` or an empty one, and no `si`), as `mergeCellData` does; formula results
 * dropped; the value typed (see `typeValue`). Idempotent; an operation may only carry content in this form.
 */
export function normContent(raw: JsonObject): JsonObject | undefined {
    const out: JsonObject = {};
    for (const k of CONTENT_KEYS) {
        const v = getOwn(raw, k);
        if (v === null || v === undefined) continue;
        // plain JSON within the room of a content value, without the keys no value may hold (REQ-M41, REQ-M42)
        const c = cleanJson(v, CONTENT_ROOM);
        if (c !== undefined) out[k] = c;
    }
    // `mergeCellData` drops them when `f` is null or "" and `si` is not a formula id; an adapter writes `f: null`
    // whenever the content has no `f` (R3T-4)
    if ((out.f === undefined || out.f === '') && !(typeof out.si === 'string' && out.si.length > 0)) {
        delete out.ft;
        delete out.fd;
    }
    if (isFormulaContent(out)) {
        delete out.v;
        delete out.t;
    } else {
        typeValue(out);
    }
    return Object.keys(out).length ? out : undefined;
}

function resolveStyle(s: Json | undefined, styles: JsonObject | undefined): Json | undefined {
    if (typeof s === 'string') return styles ? getOwn(styles, s) : undefined;
    return s;
}

export function cellFromRaw(raw: Json | undefined, styles?: JsonObject): Cell | undefined {
    if (!isObject(raw)) return undefined;
    const cell: Cell = {};
    const c = normContent(raw);
    if (c) cell.c = c;
    const s = flattenStyle(resolveStyle(getOwn(raw, 's'), styles));
    if (s) cell.s = s;
    const x = getOwn(raw, 'custom');
    // as the content, within the room of a cell's custom data (REQ-M42)
    const cx = x === null || x === undefined ? undefined : cleanJson(x, CELL_CUSTOM_ROOM);
    if (cx !== undefined) cell.x = cx;
    return cell.c === undefined && cell.s === undefined && cell.x === undefined ? undefined : cell;
}

/** The values themselves, for a raw form that is only read (`normalizeBook`). */
const shared = <T extends Json>(x: T): T => x;

/** Model cell -> Univer ICellData with an inline style object; with `copy` false it shares the cell's values. */
export function cellToRaw(cell: Cell | undefined, copy = true): JsonObject {
    const out: JsonObject = {};
    if (!cell) return out;
    const take = copy ? cloneJson : shared;
    if (cell.c) Object.assign(out, take(cell.c));
    const s = unflattenStyle(cell.s, copy);
    if (s) out.s = s;
    if (cell.x !== undefined) out.custom = take(cell.x);
    return out;
}

/**
 * The one normal form of row and column properties (REQ-M36), used by extraction, by `validateOp` (through the
 * value rules) and by the adapters: the replicated keys only (the derived auto height `ah` is not one of them);
 * `s` resolved and in the style normal form; `custom` compacted; a height or width that Univer does not accept,
 * null included, becomes 0, as Univer makes it; any other value outside the rules is dropped. Undefined when
 * nothing is left.
 */
export function normAxisProps(raw: Json | undefined, axis: 'row' | 'col', styles?: JsonObject): Props | undefined {
    if (!isObject(raw)) return undefined;
    const rules = PROP_RULES[axis];
    const out: Props = {};
    for (const k of axis === 'row' ? ROW_PROP_KEYS : COL_PROP_KEYS) {
        // -0 as its JSON text gives it back (02 REQ-M43); deeper values through `normStyle` and `compact`
        let v = unsignedZero(getOwn(raw, k));
        if (v === undefined) continue;
        // Univer makes every height or width it does not accept 0 when it loads, null included (R3T-5)
        if (k === 'h' || k === 'w') v = isSize(v) ? v : 0;
        else if (v === null) continue;
        else if (k === 's') {
            // `normStyle` gives a value of its own in the normal form (it is idempotent), which the rule would take: as
            // with `custom`, neither checked again nor copied again (R11T-A1: a second `normStyle`, a comparison and a
            // copy of every colour, once for each decoration that holds it)
            const st = normStyle(resolveStyle(v, styles));
            if (st !== undefined) out.s = st;
            continue;
        } else if (k === 'custom') {
            // what `compact` gives is a copy of its own, which the rule takes as it is (compacting it again leaves it as
            // it is): neither checked again nor copied again (R10T-A2, R10T-A3: on an object of many keys these were
            // more than half of extracting a row, in validation and in every apply of a sheet.insert)
            const custom = compact(v, AXIS_CUSTOM_ROOM);
            if (custom !== undefined) out.custom = custom;
            continue;
        }
        if (v === undefined || !rules[k]![0](v)) continue;
        out[k] = cloneJson(v);
    }
    return Object.keys(out).length ? out : undefined;
}

/**
 * Replicated sheet properties of a raw worksheet, each one valid by the rules of 02 §2.4 or the default. `hidden`
 * is read as Univer reads it (R3A-3): Univer fills in only an undefined value, and `isSheetHidden()` is
 * `hidden === 0 ? 0 : 1`, so every value other than 0 and 2 (very hidden), null included, is a hidden sheet.
 */
function sheetProps(raw: JsonObject, styles: JsonObject | undefined): Props {
    const props = cloneJson(SHEET_DEFAULTS);
    for (const k of SHEET_PROP_KEYS) {
        let v = unsignedZero(getOwn(raw, k));
        if (k === 'hidden') {
            if (v !== undefined) props.hidden = v === 0 ? 0 : v === 2 ? 2 : 1;
            continue;
        }
        if (v === null || v === undefined) continue;
        if (k === 'defaultStyle') {
            // as a row's style (normAxisProps): what `normStyle` gives, neither checked again nor copied again (R11T-A1)
            const st = normStyle(resolveStyle(v, styles));
            if (st !== undefined) props.defaultStyle = st;
            continue;
        }
        if (k === 'freeze') v = normFreeze(v);
        if (v === undefined) continue;
        if (PROP_RULES.sheet[k]![0](v)) props[k] = cloneJson(v);
    }
    return props;
}

/** The name the model gives a sheet built from `raw`: `raw.name` when it is a valid name, otherwise "Sheet1". */
export function sheetNameOf(raw: JsonObject): string {
    const n = getOwn(raw, 'name');
    return PROP_RULES.sheet.name![0](n ?? null) ? (n as string) : DEFAULT_SHEET_NAME;
}

/** A merge range as a rectangle, when its four bounds are indexes in order. */
export function rectFromRange(r: Json): Rect | undefined {
    if (!isObject(r)) return undefined;
    const [startRow, endRow, startColumn, endColumn] = [r.startRow, r.endRow, r.startColumn, r.endColumn].map(unsignedZero);
    if (!isIndex(startRow) || !isIndex(endRow) || !isIndex(startColumn) || !isIndex(endColumn)) return undefined;
    if (startRow > endRow || startColumn > endColumn) return undefined;
    return { r0: startRow, r1: endRow, c0: startColumn, c1: endColumn };
}

export function rectToRange(r: Rect): JsonObject {
    return { startRow: r.r0, endRow: r.r1, startColumn: r.c0, endColumn: r.c1 };
}

/**
 * Merges of a raw worksheet that form a valid set (INV-M1, INV-M2): bounds in order and inside the sheet, at least
 * two cells, one of each, and none overlapping another. Merges that overlap are all dropped, whatever their order.
 */
function mergesOf(list: Json | undefined, rowCount: number, colCount: number): Rect[] {
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    const rects: Rect[] = [];
    for (const m of list) {
        const r = rectFromRange(m);
        if (!r || rectArea(r) < 2 || r.r1 >= rowCount || r.c1 >= colCount) continue;
        const key = `${r.r0},${r.r1},${r.c0},${r.c1}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rects.push(r);
    }
    const overlaps = intersectingFlags(rects, null);
    return rects.filter((_, i) => !overlaps[i]).sort(compareRect);
}

/** Univer IWorksheetData -> model sheet (REQ-M22). */
export function extractSheet(raw: JsonObject, styles?: JsonObject): Sheet {
    const rowCount = unsignedZero(getOwn(raw, 'rowCount'));
    const columnCount = unsignedZero(getOwn(raw, 'columnCount'));
    const sheet: Sheet = {
        props: sheetProps(raw, styles),
        rowCount: isIndex(rowCount) ? rowCount : DEFAULT_ROW_COUNT,
        colCount: isIndex(columnCount) ? columnCount : DEFAULT_COLUMN_COUNT,
        cells: new IndexMap(),
        rows: new IndexMap(),
        cols: new IndexMap(),
        merges: [],
    };
    // the name is folded where the sheet is read, not at the first call that looks at it (02 REQ-M54, R9T-A1)
    keepFold(sheet.props);
    const inRows = (k: string): boolean => isIndexKey(k) && Number(k) < sheet.rowCount;
    const inCols = (k: string): boolean => isIndexKey(k) && Number(k) < sheet.colCount;
    const cellData = getOwn(raw, 'cellData');
    if (isObject(cellData)) {
        for (const rk of Object.keys(cellData)) {
            const rowRaw = cellData[rk];
            if (!inRows(rk) || !isObject(rowRaw)) continue;
            let row: Map<number, Cell> | undefined;
            for (const ck of Object.keys(rowRaw)) {
                if (!inCols(ck)) continue;
                const cell = cellFromRaw(rowRaw[ck], styles);
                if (cell) (row ??= new IndexMap()).set(Number(ck), cell);
            }
            if (row) sheet.cells.set(Number(rk), row);
        }
    }
    const rowData = getOwn(raw, 'rowData');
    if (isObject(rowData)) {
        for (const k of Object.keys(rowData)) {
            if (!inRows(k)) continue;
            const p = normAxisProps(rowData[k], 'row', styles);
            if (p) sheet.rows.set(Number(k), p);
        }
    }
    const columnData = getOwn(raw, 'columnData');
    if (isObject(columnData)) {
        for (const k of Object.keys(columnData)) {
            if (!inCols(k)) continue;
            const p = normAxisProps(columnData[k], 'col', styles);
            if (p) sheet.cols.set(Number(k), p);
        }
    }
    sheet.merges = mergesOf(getOwn(raw, 'mergeData'), sheet.rowCount, sheet.colCount);
    return sheet;
}

/** `base` with Univer's counter appended, cut first so that the result is a valid name (LIM-31). */
function withCounter(base: string, count: number): string {
    const suffix = String(count);
    const room = MAX_SHEET_NAME_LENGTH - suffix.length;
    if (base.length <= room) return base + suffix;
    // not in the middle of a surrogate pair, as dedupeName
    const high = base.charCodeAt(room - 1);
    return base.slice(0, high >= 0xd800 && high <= 0xdbff ? room - 1 : room) + suffix;
}

/**
 * The names Univer gives the sheets of a snapshot when it builds a workbook from it (`_parseWorksheetSnapshots` and
 * `uniqueSheetName` in `@univerjs/core`): in the order of the keys of `sheets`, each sheet takes its name (here
 * `sheetNameOf`), and while an earlier sheet has that name without regard to case, the name with the workbook's
 * counter appended (the counter starts at 1 and only grows). Sheets the model drops for their id still take part,
 * as Univer creates them (REQ-M23, INV-M4, R3T-6). "Without regard to case" is the model's fold (REQ-M49), not the
 * engine's `toLowerCase` Univer uses: they agree except where the fold is coarser (U+03C2 against U+03C3) or the
 * engine knows a later Unicode (10 LIM-84); there the adapters make Univer's names the model's (04, R7T-B4).
 */
function univerSheetNames(sheets: JsonObject, keys: readonly string[]): Map<string, string> {
    const taken = new Set<string>();
    const names = new Map<string, string>();
    let count = 1;
    for (const id of keys) {
        const raw = getOwn(sheets, id);
        if (!isObject(raw)) continue;
        const base = sheetNameOf(raw);
        let name = base;
        while (taken.has(foldName(name))) name = withCounter(base, count++);
        taken.add(foldName(name));
        names.set(id, name);
    }
    return names;
}

/**
 * Univer IWorkbookData -> model book (REQ-M23), as a Univer built from the same snapshot holds it: sheet names made
 * unique without regard to case, sheets that `sheetOrder` does not list appended in the order Univer creates them.
 * Total; plugin resources are not modelled. A snapshot without a sheet gives a book without one (Univer would make
 * one with a random id), and a snapshot whose sheets are all hidden keeps them hidden, as Univer does; neither is
 * a valid state (INV-M5). The server refuses a document without a sheet (06 REQ-S14).
 */
export function extractBook(snapshot: JsonObject): Book {
    const s = getOwn(snapshot, 'styles');
    const styles = isObject(s) ? s : undefined;
    const name = getOwn(snapshot, 'name');
    // a workbook always has a name in an editor, if only the empty one
    const book: Book = { props: { name: isText(name ?? null) ? (name as string) : '' }, order: [], sheets: new Map(), opaque: new Map() };
    const sh = getOwn(snapshot, 'sheets');
    const sheets = isObject(sh) ? sh : {};
    const keys = Object.keys(sheets);
    const names = univerSheetNames(sheets, keys);
    // sheetOrder as Univer reads it: its string entries (a number never names a sheet there), then the sheets it
    // does not list, in creation order
    const sheetOrder = getOwn(snapshot, 'sheetOrder');
    const order = Array.isArray(sheetOrder) ? sheetOrder.filter((x): x is string => typeof x === 'string') : [];
    const listed = new Set(order);
    for (const id of keys) if (!listed.has(id)) order.push(id);
    for (const id of order) {
        const raw = getOwn(sheets, id);
        // a sheet whose id no operation could name is dropped, like any other value outside the rules (REQ-M39)
        if (!isSheetId(id) || !isObject(raw) || book.sheets.has(id)) continue;
        const sheet = extractSheet(raw, styles);
        // the name Univer gives it, written into the properties extractSheet made (and folded the name of): folded
        // again (`foldOf` sees the name differ from the one it folded, 02 REQ-M54)
        sheet.props.name = names.get(id)!;
        keepFold(sheet.props);
        book.sheets.set(id, sheet);
        book.order.push(id);
    }
    return book;
}

/** `map` as an object keyed by index, in ascending order, each value through `f` (REQ-M40). */
function byIndex<T>(map: Map<number, T>, f: (v: T) => Json): JsonObject {
    const keys = [...map.keys()].sort((a, b) => a - b);
    return keyedObject(
        keys.map((k) => String(k)),
        keys.map((k) => f(map.get(k)!))
    );
}

/** Model sheet -> Univer IWorksheetData (inline styles, no style ids); with `copy` false it shares the sheet's values. */
export function sheetToRaw(sheet: Sheet, id: string, copy = true): JsonObject {
    const take = copy ? cloneJson : shared;
    const cellData = byIndex(sheet.cells, (row) => byIndex(row, (cell) => cellToRaw(cell, copy)));
    const rowData = byIndex(sheet.rows, take);
    const columnData = byIndex(sheet.cols, take);
    return {
        ...take(sheet.props),
        id,
        rowCount: sheet.rowCount,
        columnCount: sheet.colCount,
        cellData,
        rowData,
        columnData,
        mergeData: sheet.merges.map(rectToRange),
    };
}

/** The sheets `ids` of `book` as the `sheets` object of a snapshot, in this order (REQ-M24, REQ-M40). */
function sheetsToRaw(book: Book, ids: readonly string[], copy = true): JsonObject {
    return keyedObject(
        ids,
        ids.map((id) => sheetToRaw(book.sheets.get(id)!, id, copy)),
        true
    );
}

/** Model book -> Univer IWorkbookData. `base` supplies id and any non-replicated fields. */
export function bookToRaw(book: Book, base: JsonObject = {}): JsonObject {
    const sheets = sheetsToRaw(book, book.order.filter((id) => book.sheets.has(id)));
    return { ...cloneJson(base), ...cloneJson(book.props), sheetOrder: [...book.order], sheets, styles: {} };
}

/**
 * A workbook in the form an editor holds and gives back: defaults filled in, values typed, styles flattened,
 * every value inside the rules (REQ-M25). Any state that is to be shared must be in this form (the server
 * normalises the initial state of a document); every state that valid operations reach from it stays in it.
 * Fingerprint chains of opaque operations are not part of it and are kept, those of the workbook and of the sheets
 * it keeps (INV-M6), under an allowed key (REQ-M41): a sheet dropped for its id takes its chains with it (R5T-B3).
 * A sheet that `order` does not list is kept as a snapshot keeps it: written into `sheets` after the listed ones, not
 * into `sheetOrder`, so that `extractBook` appends it (REQ-M23 step 4, R4T-A4).
 *
 * `book` is read through a raw form that shares its values (`bookToRaw` would copy them): extraction copies what it
 * keeps, never deeper than the room of the place (REQ-M42), so a value of any depth costs no more than that (R5T-B2).
 */
export function normalizeBook(book: Book): Book {
    const listed = new Set(book.order);
    const unlisted = [...book.sheets.keys()].filter((id) => !listed.has(id));
    const raw: JsonObject = { ...book.props, sheetOrder: [...book.order], styles: {} };
    raw.sheets = sheetsToRaw(book, [...book.order.filter((id) => book.sheets.has(id)), ...unlisted], false);
    const out = extractBook(raw);
    // the chains INV-M6 and REQ-M41 allow: of the workbook, or of a sheet the result has, under an allowed key; the
    // chains of a sheet dropped for its id stayed behind before (R5T-B3), and a document holding one never opens
    for (const [k, v] of book.opaque) {
        const scope = sheetOfChainKey(k);
        if (isAllowedKey(k) && (scope === undefined || out.sheets.has(scope))) out.opaque.set(k, v);
    }
    return out;
}
