/**
 * Tables shared by the L1 tests and the mutation tests (spec 09 §6): operations `validateOp` must reject or
 * accept, and pairs `transform` must not report as a conflict.
 */
import type { Book, JsonObject, Op } from '../src/index';
import { extractSheet, sheetToRaw, TEXT_GROUP_KEY } from '../src/index';
import { after, book } from './helpers';

/** A `sheet.insert` raw in normal form (REQ-M38): what `sheetToRaw(extractSheet(...), id)` gives. */
export function normalRaw(id: string, extra: JsonObject = {}): JsonObject {
    return sheetToRaw(extractSheet({ name: `New ${id}`, rowCount: 4, columnCount: 3, ...extra }), id);
}

const omit = (o: JsonObject, k: string): JsonObject => {
    const out = { ...o };
    delete out[k];
    return out;
};
const insert = (raw: JsonObject, sheet = 'n1'): Op => ({ t: 'sheet.insert', sheet, index: 0, raw });
const style = (s: JsonObject): Op => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { s } } } });
const content = (c: JsonObject): Op => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c } } } });
const sheetSet = (props: JsonObject): Op => ({ t: 'sheet.set', sheet: 's1', props });
const rowSet = (p: JsonObject): Op => ({ t: 'rows.set', sheet: 's1', rows: { 0: p } });
const colSet = (p: JsonObject): Op => ({ t: 'cols.set', sheet: 's1', cols: { 0: p } });
const R = (r0: number, r1: number, c0: number, c1: number): JsonObject => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });

/** Sheet ids that are property names of Object.prototype (REQ-M39). */
export const RESERVED_IDS = [
    '__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
    'toString', 'valueOf', 'toLocaleString', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
];

/**
 * Well-formed by the rules before R2, but malformed now: every one of them was accepted by `validateOp` (and most
 * by `precheck` and `limitCheck`) while Univer stores something else, or the model would hold an invalid state.
 */
export const R2_BAD_OPS: [string, unknown][] = [
    // R2T-1: the name of a new sheet
    ['sheet.insert without a name (R2T-1)', insert(omit(normalRaw('n1'), 'name'))],
    ['sheet.insert with a numeric name (R2T-1)', insert({ ...normalRaw('n1'), name: 5 })],
    ['sheet.insert with an empty name (R2T-4)', insert({ ...normalRaw('n1'), name: '' })],
    ['sheet.insert with a 10000-character name (R2T-4)', insert({ ...normalRaw('n1'), name: 'x'.repeat(10000) })],
    ['sheet.insert with an object as name (R2T-4)', insert({ ...normalRaw('n1'), name: { bd: '' } })],
    // R2T-3 / R2A-5: ids that are property names of Object.prototype
    ...RESERVED_IDS.flatMap((id): [string, unknown][] => [
        [`sheet.insert of sheet id "${id}" (R2T-3, R2A-5)`, insert(normalRaw(id), id)],
        [`cells.set on sheet id "${id}" (R2T-3)`, { t: 'cells.set', sheet: id, cells: { 0: { 0: { c: null } } } }],
        [`opaque on sheet id "${id}" (R2T-3)`, { t: 'opaque', family: 'cf', sheet: id, muts: [{ id: 'm', params: 1 }] }],
    ]),
    // R2T-4: sheet.insert raw that breaks the invariants or is not in normal form
    ['sheet.insert raw with overlapping merges (R2T-4)', insert({ ...normalRaw('n1'), mergeData: [R(0, 2, 0, 2), R(1, 3, 1, 2)] })],
    ['sheet.insert raw with an unordered merge (R2T-4)', insert({ ...normalRaw('n1'), mergeData: [R(3, 0, 2, 0)] })],
    ['sheet.insert raw with a negative, fractional merge (R2T-4)', insert({ ...normalRaw('n1'), mergeData: [R(-2, 99, 0.5, 1.5)] })],
    ['sheet.insert raw with a merge out of bounds (R2T-4)', insert({ ...normalRaw('n1'), mergeData: [R(0, 1, 0, 5)] })],
    ['sheet.insert raw with a single-cell merge (R2T-4)', insert({ ...normalRaw('n1'), mergeData: [R(1, 1, 1, 1)] })],
    ['sheet.insert raw with a cell beyond rowCount (R2T-4)', insert({ ...normalRaw('n1'), cellData: { 900: { 0: { v: 1, t: 2 } } } })],
    ['sheet.insert raw with a word as row key (R2T-4)', insert({ ...normalRaw('n1'), cellData: { abc: { 0: { v: 1, t: 2 } } } })],
    ['sheet.insert raw with a negative row key (R2T-4)', insert({ ...normalRaw('n1'), cellData: { '-3': { 0: { v: 1, t: 2 } } } })],
    ['sheet.insert raw with "Infinity" as row key (R2T-4)', insert({ ...normalRaw('n1'), cellData: { Infinity: { 0: { v: 1, t: 2 } } } })],
    ['sheet.insert raw with a word as row property key (R2T-4)', insert({ ...normalRaw('n1'), rowData: { xyz: { h: 30 } } })],
    ['sheet.insert raw with row keys "1" and "01" (R2T-4)', insert({ ...normalRaw('n1'), cellData: { 1: { 0: { v: 'one', t: 1 } }, '01': { 0: { v: 'zero-one', t: 1 } } } })],
    ['sheet.insert raw with a fractional row count (R2T-4)', insert({ ...normalRaw('n1'), rowCount: 2.5 })],
    ['sheet.insert raw with a negative row count (R2T-4)', insert({ ...normalRaw('n1'), rowCount: -4 })],
    ['sheet.insert raw with hidden: false (R2T-4)', insert({ ...normalRaw('n1'), hidden: false })],
    ['sheet.insert raw with hidden: 7 (R2T-4)', insert({ ...normalRaw('n1'), hidden: 7 })],
    ['sheet.insert raw with a property that is not replicated (R2T-4)', insert({ ...normalRaw('n1'), zoomRatio: 2 })],
    ['sheet.insert raw whose id is another sheet (R2T-4)', insert(normalRaw('other'))],
    ['sheet.insert raw with a style id (R2T-4)', insert({ ...normalRaw('n1'), cellData: { 0: { 0: { v: 1, t: 2, s: 'abc' } } } })],
    ['sheet.insert raw with content not in normal form (R2T-4)', insert({ ...normalRaw('n1'), cellData: { 0: { 0: { v: '1' } } } })],
    ['sheet.insert raw with a flat cell style (R2T-4)', insert({ ...normalRaw('n1'), cellData: { 0: { 0: { s: { 'bd.t': { s: 1 } } } } } })],
    // R2A-5: raw values Univer changes on the way in
    ['sheet.insert raw with a negative row height (R2A-5)', insert({ ...normalRaw('n1'), rowData: { 0: { h: -5 } } })],
    ['sheet.insert raw with a text row height (R2A-5)', insert({ ...normalRaw('n1'), rowData: { 0: { h: 'x' } } })],
    ['sheet.insert raw with a negative column width (R2A-5)', insert({ ...normalRaw('n1'), columnData: { 0: { w: -1 } } })],
    ['sheet.insert raw with defaultRowHeight 0 (R2A-5)', insert({ ...normalRaw('n1'), defaultRowHeight: 0 })],
    ['sheet.insert raw with defaultRowHeight "a" (R2A-5)', insert({ ...normalRaw('n1'), defaultRowHeight: 'a' })],
    ['sheet.insert raw with defaultColumnWidth -3 (R2A-5)', insert({ ...normalRaw('n1'), defaultColumnWidth: -3 })],
    ['sheet.insert raw with an auto height (R2A-9)', insert({ ...normalRaw('n1'), rowData: { 0: { ah: 30 } } })],
    ['sheet.insert raw with empty custom row data (R2A-7)', insert({ ...normalRaw('n1'), rowData: { 0: { custom: {} } } })],
    // R2A-2: cell content and styles Univer rewrites
    ['content with a key Univer drops (R2A-2)', content({ v: 1, t: 2, zz: 5 })],
    ['content with a formula type but no formula (R2A-2)', content({ f: '', ft: 'x', v: 1, t: 2 })],
    // R3T-4: Univer drops the formula type and data whenever there is no formula, not only with an empty one
    ['content with a value and a formula type, without f (R3T-4)', content({ v: 1, t: 2, ft: 'x' })],
    ['content with an empty formula id and formula data (R3T-4)', content({ si: '', fd: 'y', v: 'a', t: 1 })],
    ['content with only a formula type (R3T-4)', content({ ft: 'x' })],
    // R3T-5: a row height or column width of null is 0 in Univer, never a value an operation writes
    ['row height null in a sheet.insert raw (R3T-5)', insert({ ...normalRaw('n1'), rowData: { 0: { h: null, hd: 1 } } })],
    ['style key Univer does not know (R2A-2)', style({ zz: 1 })],
    ['text group with a key Univer does not know (R2A-2)', style({ [TEXT_GROUP_KEY]: { zz: 1 } })],
    ['font family as an object (R2A-2)', style({ ff: { x: 1 } })],
    ['bold as an object (R2A-2)', style({ bl: { a: 1 } })],
    ['border side as a number (R2A-2)', style({ 'bd.t': 5 })],
    ['border side Univer does not know (R2A-2)', style({ 'bd.zz': { s: 1 } })],
    ['empty border side (R2A-2)', style({ 'bd.t': {} })],
    ['empty background (R2A-2)', style({ bg: {} })],
    ['flat text colour as a word (R2A-2)', style({ cl: 'red' })],
    ['flat text colour outside the text group (R2A-2, R2T-7)', style({ cl: { rgb: '#f00' } })],
    ['border not split per side (R2A-2, R2T-7)', style({ bd: { t: { s: 1 } } })],
    ['number format with a numeric pattern (R2A-2)', style({ n: { pattern: 5 } })],
    ['number format as a word (R2A-2)', style({ n: 'x' })],
    ['background with an extra key (R2A-2)', style({ bg: { rgb: '#f00', extra: 1 } })],
    ['padding with an extra key (R2A-2)', style({ pd: { t: 5, z: 1 } })],
    ['text group as a number (R2A-2)', style({ [TEXT_GROUP_KEY]: 5 })],
    ['border side with a null colour (R2T-7)', style({ 'bd.t': { s: 1, cl: null } })],
    ['text group whose decoration does not follow the text colour (R2T-7)', style({ [TEXT_GROUP_KEY]: { cl: { rgb: '#111' }, ul: { s: 1 } } })],
    ['text group with an empty decoration colour (R2T-7)', style({ [TEXT_GROUP_KEY]: { ul: { s: 1, cl: {} } } })],
    ['freeze that Univer normalises (R2A-2)', sheetSet({ freeze: { xSplit: 0, ySplit: 0, startRow: 3, startColumn: 3 } })],
    ['empty default style (R2A-2)', sheetSet({ defaultStyle: {} })],
    ['default style with a null member (R2T-7)', sheetSet({ defaultStyle: { bl: null, it: 1 } })],
    ['default style with a key Univer does not know (R2T-7)', sheetSet({ defaultStyle: { zz: 1 } })],
    ['empty row style (R2T-7)', rowSet({ s: {} })],
    ['row style with a null member (R2T-7)', rowSet({ s: { bg: null } })],
    ['row style with an object for bold (R2T-7)', rowSet({ s: { bl: { a: 1 } } })],
    ['column style with a flat border (R2T-7)', colSet({ s: { 'bd.t': { s: 1 } } })],
    // R2A-7: one normal form for custom row and column data
    ['empty custom row data (R2A-7)', rowSet({ custom: {} })],
    ['custom row data with a null member (R2A-7)', rowSet({ custom: { a: null } })],
    ['custom row data with an empty member (R2A-7)', rowSet({ custom: { a: {} } })],
    ['custom row data with an empty member among others (R2A-7)', rowSet({ custom: { a: 1, b: {} } })],
    ['empty custom column data (R2A-7)', colSet({ custom: {} })],
    // R2A-9: the auto height is derived
    ['auto row height (R2A-9)', rowSet({ ah: 20 })],
    // R2A-13: the three sheet properties that became writable keep their value checks
    ['defaultRowHeight 0 (R2A-13)', sheetSet({ defaultRowHeight: 0 })],
    ['negative defaultRowHeight (R2A-13)', sheetSet({ defaultRowHeight: -1 })],
    ['defaultRowHeight as text (R2A-13)', sheetSet({ defaultRowHeight: 'a' })],
    ['defaultRowHeight deleted (R2A-13)', sheetSet({ defaultRowHeight: null })],
    ['defaultColumnWidth 0 (R2A-13)', sheetSet({ defaultColumnWidth: 0 })],
    ['rightToLeft 2 (R2A-13)', sheetSet({ rightToLeft: 2 })],
    ['rightToLeft deleted (R2A-13)', sheetSet({ rightToLeft: null })],
    // R2T-2 / R2T-9: the name length limit
    ['sheet name of 256 characters (R2T-2)', sheetSet({ name: 'N'.repeat(256) })],
    ['sheet.insert name of 256 characters (R2T-2)', insert({ ...normalRaw('n1'), name: 'N'.repeat(256) })],
    // R2T-5: the per-operation rectangle cap
    ['merges.add with 10001 rectangles (R2T-5)', { t: 'merges.add', sheet: 's1', rects: Array.from({ length: 10001 }, (_, i) => ({ r0: i, r1: i, c0: 0, c1: 1 })) }],
];

/** Well-formed operations that look close to the ones above; they must stay accepted. */
export const R2_GOOD_OPS: [string, Op][] = [
    ['sheet.insert with a raw in normal form', insert(normalRaw('n1'))],
    ['sheet.insert with merges, cells and row data in normal form', insert(normalRaw('n1', {
        mergeData: [R(0, 1, 0, 1), R(2, 3, 1, 2)],
        cellData: { 0: { 0: { v: 1, t: 2, s: { bl: 1, bd: { t: { s: 1 } } } } }, 3: { 2: { f: '=A1' } } },
        rowData: { 1: { h: 30, hd: 1, ia: 0, s: { it: 1 }, custom: { k: 1 } } },
        columnData: { 2: { w: 100, custom: [1] } },
        hidden: 1,
    }))],
    ['sheet.insert name of 255 characters', insert({ ...normalRaw('n1'), name: 'N'.repeat(255) })],
    ['sheet name of 255 characters', sheetSet({ name: 'N'.repeat(255) })],
    ['defaultRowHeight (R2A-13)', sheetSet({ defaultRowHeight: 30 })],
    ['defaultColumnWidth (R2A-13)', sheetSet({ defaultColumnWidth: 100.5 })],
    ['rightToLeft (R2A-13)', sheetSet({ rightToLeft: 1 })],
    ['freeze in normal form', sheetSet({ freeze: { xSplit: 1, ySplit: 2, startRow: 2, startColumn: 1 } })],
    ['default style in normal form', sheetSet({ defaultStyle: { bl: 1, bg: { rgb: '#eee' } } })],
    ['font size as text (Univer keeps primitives)', style({ fs: 'x' })],
    ['text rotation', style({ tr: { a: 45 } })],
    ['padding', style({ pd: { t: 5 } })],
    ['bottom border line', style({ bbl: { s: 1 } })],
    ['number format', style({ n: { pattern: '0.0' } })],
    ['background with a theme colour', style({ bg: { rgb: '#f00', th: 1 } })],
    ['border side with a colour', style({ 'bd.t': { s: 1, cl: { rgb: '#000' } } })],
    ['text group in normal form', style({ [TEXT_GROUP_KEY]: { cl: { rgb: '#111' }, ul: { s: 1, cl: { rgb: '#111' } } } })],
    ['decoration with its own colour and no text colour', style({ [TEXT_GROUP_KEY]: { st: { s: 1, cl: { rgb: '#999' } } } })],
    ['style keys deleted', style({ bl: null, [TEXT_GROUP_KEY]: null, 'bd.t': null })],
    ['custom row data', rowSet({ custom: { a: 1, b: [null] } })],
    ['custom row data as an array', rowSet({ custom: [] })],
    ['custom column data as a number', colSet({ custom: 5 })],
    ['row style', rowSet({ s: { bl: 1 } })],
    ['row height above 10^6', rowSet({ h: 2e6 })],
    ['ignore-auto-height flag', rowSet({ ia: 1 })],
    ['content with a formula type', content({ f: '=A1', ft: 'x' })],
    ['content with a formula id and a formula type (R3T-4)', content({ si: 'id1', ft: 'x' })],
    ['content with an empty formula and a value', content({ f: '', v: 3, t: 2 })],
];

/**
 * Pairs that commute and must be transformed, not refused (R2T-10). Each is [name, state, first, second]; the
 * test also swaps the roles. The rules that do refuse commuting pairs on purpose are listed in 03 §6.1.
 */
export const MUST_NOT_CONFLICT: [string, () => Book, Op, Op][] = (() => {
    const S2 = () => book(2, 6, 5);
    const merged = () => after(book(2, 6, 5), { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }, { r0: 3, r1: 4, c0: 3, c1: 4 }] });
    const rect = (r0: number, r1: number, c0: number, c1: number) => ({ r0, r1, c0, c1 });
    const cell = (sheet: string, r: number, c: number): Op => ({ t: 'cells.set', sheet, cells: { [r]: { [c]: { c: { v: 1, t: 2 } } } } });
    const op = (family: string, sheet?: string): Op => ({ t: 'opaque', family, ...(sheet ? { sheet } : {}), muts: [{ id: 'm', params: 1 }] });
    return [
        ['disjoint merges.add on one sheet', S2, { t: 'merges.add', sheet: 's1', rects: [rect(0, 1, 0, 1)] }, { t: 'merges.add', sheet: 's1', rects: [rect(3, 4, 3, 4)] }],
        ['overlapping merges.add on one sheet', S2, { t: 'merges.add', sheet: 's1', rects: [rect(0, 1, 0, 1)] }, { t: 'merges.add', sheet: 's1', rects: [rect(1, 2, 1, 2)] }],
        ['merges.add on different sheets', S2, { t: 'merges.add', sheet: 's1', rects: [rect(0, 1, 0, 1)] }, { t: 'merges.add', sheet: 's2', rects: [rect(0, 1, 0, 1)] }],
        ['merges.remove of different merges', merged, { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1)] }, { t: 'merges.remove', sheet: 's1', rects: [rect(3, 4, 3, 4)] }],
        ['merges.remove of the same merge', merged, { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1)] }, { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1)] }],
        ['merges.add x merges.remove', merged, { t: 'merges.add', sheet: 's1', rects: [rect(5, 5, 0, 1)] }, { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1)] }],
        ['cells.set of different cells', S2, cell('s1', 0, 0), cell('s1', 1, 1)],
        ['cells.set of the same cell', S2, cell('s1', 0, 0), cell('s1', 0, 0)],
        ['rows.set x cols.set', S2, { t: 'rows.set', sheet: 's1', rows: { 1: { h: 30 } } }, { t: 'cols.set', sheet: 's1', cols: { 1: { w: 30 } } }],
        ['rows.set with rare keys on one row', S2, { t: 'rows.set', sheet: 's1', rows: { 1: { ia: 1, custom: { k: 1 } } } }, { t: 'rows.set', sheet: 's1', rows: { 1: { s: { bl: 1 } } } }],
        ['rows.insert x rows.insert', S2, { t: 'rows.insert', sheet: 's1', at: 1, n: 1 }, { t: 'rows.insert', sheet: 's1', at: 1, n: 2 }],
        ['rows.insert x rows.remove', S2, { t: 'rows.insert', sheet: 's1', at: 2, n: 1 }, { t: 'rows.remove', sheet: 's1', at: 1, n: 3 }],
        ['cols.remove x cols.remove', S2, { t: 'cols.remove', sheet: 's1', at: 0, n: 2 }, { t: 'cols.remove', sheet: 's1', at: 1, n: 2 }],
        ['rows.move x cols.insert', S2, { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 3 }, { t: 'cols.insert', sheet: 's1', at: 0, n: 1 }],
        ['rows.move x rows.move on different sheets', S2, { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 3 }, { t: 'rows.move', sheet: 's2', from: 0, n: 1, to: 3 }],
        ['structure x cells.set', S2, { t: 'rows.remove', sheet: 's1', at: 0, n: 1 }, cell('s1', 3, 3)],
        ['structure x merges', merged, { t: 'cols.insert', sheet: 's1', at: 2, n: 1 }, { t: 'merges.add', sheet: 's1', rects: [rect(5, 5, 0, 1)] }],
        ['sheet.set x sheet.set of different keys', S2, { t: 'sheet.set', sheet: 's1', props: { tabColor: '#f00' } }, { t: 'sheet.set', sheet: 's1', props: { defaultRowHeight: 30 } }],
        ['renames of different sheets to one name', S2, { t: 'sheet.set', sheet: 's1', props: { name: 'P' } }, { t: 'sheet.set', sheet: 's2', props: { name: 'P' } }],
        ['hide one sheet x rename another', S2, { t: 'sheet.set', sheet: 's1', props: { hidden: 2 } }, { t: 'sheet.set', sheet: 's2', props: { name: 'Q' } }],
        ['two inserts of one name', S2, { t: 'sheet.insert', sheet: 'n1', index: 0, raw: normalRaw('n1', { name: 'P' }) }, { t: 'sheet.insert', sheet: 'n2', index: 0, raw: normalRaw('n2', { name: 'P' }) }],
        ['sheet.insert x sheet.remove', S2, { t: 'sheet.insert', sheet: 'n1', index: 2, raw: normalRaw('n1') }, { t: 'sheet.remove', sheet: 's2', index: 1 }],
        ['sheet.remove x the same sheet removed', S2, { t: 'sheet.remove', sheet: 's2', index: 1 }, { t: 'sheet.remove', sheet: 's2', index: 1 }],
        ['sheet.remove x an edit of that sheet', S2, { t: 'sheet.remove', sheet: 's2', index: 1 }, cell('s2', 0, 0)],
        ['sheet.move x cells.set', S2, { t: 'sheet.move', sheet: 's1', to: 1 }, cell('s1', 0, 0)],
        ['book.set x book.set', S2, { t: 'book.set', props: { name: 'A' } }, { t: 'book.set', props: { name: 'B' } }],
        ['opaque of different families on one sheet', S2, op('cf', 's1'), op('dv', 's1')],
        ['opaque of one family on different sheets', S2, op('cf', 's1'), op('cf', 's2')],
        ['opaque x cells.set on its sheet', S2, op('cf', 's1'), cell('s1', 0, 0)],
        ['opaque x structure on another sheet', S2, op('cf', 's1'), { t: 'rows.insert', sheet: 's2', at: 0, n: 1 }],
        ['workbook-wide opaque x cells.set', S2, op('cf'), cell('s1', 0, 0)],
        ['workbook-wide opaque x sheet.insert', S2, op('cf'), { t: 'sheet.insert', sheet: 'n1', index: 0, raw: normalRaw('n1') }],
        ['exclusive x an edit of another sheet', S2, { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: 1 }] }, cell('s2', 0, 0)],
        ['exclusive x the removal of its sheet', S2, { t: 'exclusive', sheet: 's2', muts: [{ id: 'm', params: 1 }] }, { t: 'sheet.remove', sheet: 's2', index: 1 }],
    ];
})();
