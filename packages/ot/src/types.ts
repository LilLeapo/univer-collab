import type { Json, JsonObject } from './json';

export const OT_VERSION = 8;
export const MAX_INDEX = 2 ** 24;
/** Longest sheet name, in UTF-16 code units (REQ-M6). */
export const MAX_SHEET_NAME_LENGTH = 255;
/** The name Univer gives a sheet without one. */
export const DEFAULT_SHEET_NAME = 'Sheet1';
/** Longest sheet id, in UTF-16 code units. */
export const MAX_SHEET_ID_LENGTH = 128;
/** Rectangles per `merges.add` / `merges.remove` (02 §6). */
export const MAX_RECTS_PER_OP = 10000;
/** The greatest depth of a value in an operation, the operation itself at depth 0 (02 §6, `validateOp`). */
export const MAX_JSON_DEPTH = 64;

/*
 * The room of a place in the state (02 REQ-M42): how many levels a value there may have below it (none for a scalar
 * or an empty array or object, else one more than its deepest member), so that every operation that carries it stays
 * within MAX_JSON_DEPTH. Each is MAX_JSON_DEPTH less the depth of the place in the deepest operation that carries it.
 */
/** A content value of a cell (`p`, `v`, ...): 5 levels down in a `cells.set` (op, cells, row, cell, c) and in a `sheet.insert` (op, raw, cellData, row, cell). */
export const CONTENT_ROOM = MAX_JSON_DEPTH - 5;
/** The custom data of a cell: 4 levels down in a `cells.set` (`x`), 5 in a `sheet.insert` (`custom`). */
export const CELL_CUSTOM_ROOM = MAX_JSON_DEPTH - 5;
/** The custom data of a row or column: 3 levels down in a `rows.set`, 4 in a `sheet.insert` (op, raw, rowData, row). */
export const AXIS_CUSTOM_ROOM = MAX_JSON_DEPTH - 4;
/**
 * A field of a style value (`rgb` of a colour, `a` of a rotation, ...), the same wherever the style is: at most 9
 * levels down, the colour of a border side of a cell's style in a `sheet.insert` (op, raw, cellData, row, cell, s,
 * bd, side, cl, rgb).
 */
export const STYLE_FIELD_ROOM = MAX_JSON_DEPTH - 9;

const INDEX_KEY = /^(0|[1-9]\d{0,7})$/;

/** A row or column index: an integer in [0, MAX_INDEX]; not -0, which JSON text writes as "0" (02 REQ-M43). */
export function isIndex(x: unknown): x is number {
    return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= MAX_INDEX && !Object.is(x, -0);
}

/** The canonical decimal form of an index, as a key of a sparse matrix: no sign, leading zero, exponent or space. */
export function isIndexKey(k: string): boolean {
    return INDEX_KEY.test(k) && Number(k) <= MAX_INDEX;
}

export type SheetId = string;

/** The sheet a chain key is scoped to (02 §4.10); undefined for workbook-wide chains. */
export function sheetOfChainKey(key: string): string | undefined {
    const at = key.indexOf('@');
    return at < 0 ? undefined : key.slice(at + 1);
}

/** Inclusive rectangle. */
export interface Rect {
    r0: number;
    r1: number;
    c0: number;
    c1: number;
}

/** Stored properties never hold null; in a patch, null means "delete this key". */
export type Props = { [k: string]: Json };
export type PropsPatch = { [k: string]: Json };

export interface Cell {
    /** content group */
    c?: JsonObject;
    /** style group, flattened */
    s?: Props;
    /** custom data group */
    x?: Json;
}

export interface CellPatch {
    c?: JsonObject | null;
    s?: PropsPatch;
    x?: Json;
}

/** Sparse matrices travel as JSON objects keyed by decimal index strings. */
export type CellsPatch = { [r: string]: { [c: string]: CellPatch } };
export type IndexedPatch = { [i: string]: PropsPatch };

export interface RawMutation {
    id: string;
    params: Json;
}

export type StructKind = 'rows.insert' | 'cols.insert' | 'rows.remove' | 'cols.remove' | 'rows.move' | 'cols.move';

export type Op =
    | { t: 'cells.set'; sheet: SheetId; cells: CellsPatch }
    | { t: 'rows.set'; sheet: SheetId; rows: IndexedPatch }
    | { t: 'cols.set'; sheet: SheetId; cols: IndexedPatch }
    | { t: 'merges.add'; sheet: SheetId; rects: Rect[] }
    | { t: 'merges.remove'; sheet: SheetId; rects: Rect[] }
    | { t: 'rows.insert'; sheet: SheetId; at: number; n: number }
    | { t: 'cols.insert'; sheet: SheetId; at: number; n: number }
    | { t: 'rows.remove'; sheet: SheetId; at: number; n: number }
    | { t: 'cols.remove'; sheet: SheetId; at: number; n: number }
    | { t: 'rows.move'; sheet: SheetId; from: number; n: number; to: number }
    | { t: 'cols.move'; sheet: SheetId; from: number; n: number; to: number }
    | { t: 'sheet.insert'; sheet: SheetId; index: number; raw: JsonObject }
    | { t: 'sheet.remove'; sheet: SheetId; index: number }
    | { t: 'sheet.move'; sheet: SheetId; to: number }
    | { t: 'sheet.set'; sheet: SheetId; props: PropsPatch }
    | { t: 'book.set'; props: PropsPatch }
    | { t: 'opaque'; family: string; sheet?: SheetId; muts: RawMutation[] }
    | { t: 'exclusive'; sheet?: SheetId; muts: RawMutation[] };

export type OpKind = Op['t'];
export type OpOf<K extends OpKind> = Extract<Op, { t: K }>;

export interface Sheet {
    props: Props;
    rowCount: number;
    colCount: number;
    cells: Map<number, Map<number, Cell>>;
    rows: Map<number, Props>;
    cols: Map<number, Props>;
    merges: Rect[];
}

export interface Book {
    props: Props;
    order: SheetId[];
    sheets: Map<SheetId, Sheet>;
    /** fingerprint chains of opaque / exclusive operations (02 §4.8) */
    opaque: Map<string, string>;
}

/** Replicated property keys (02 §2.2). Everything else is local or derived. */
export const SHEET_PROP_KEYS = [
    'name', 'hidden', 'tabColor', 'freeze', 'showGridlines', 'gridlinesColor',
    'defaultStyle', 'defaultRowHeight', 'defaultColumnWidth', 'rightToLeft',
] as const;
/** The auto height `ah` is derived (each editor measures it) and is not replicated (R2A-9, INV-11). */
export const ROW_PROP_KEYS = ['h', 'hd', 'ia', 's', 'custom'] as const;
export const COL_PROP_KEYS = ['w', 'hd', 's', 'custom'] as const;
export const BOOK_PROP_KEYS = ['name'] as const;
