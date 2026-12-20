/**
 * The bounds 02 writes down (§2.4 values, §6 `validateOp`, §7 `precheck`, §8 `limitCheck`), each tried just inside and
 * just outside (R6T-B4: one-line changes of a bound, `<=` for `<`, a missing `+ n`, survived every test), and the
 * values 02 fixes that reviewer B's surviving mutants changed (a prototype of null, consecutive nulls in `canon`, the
 * boolean of "0", the text of an array of type 2, the overline's colour, border sides, `hidden` in the diff, a copied
 * value in `patchProps`). Expectations come from 02, not from the code.
 */
import type { Book, Json, Op } from '../src/index';
import { describe, expect, it } from 'vitest';
import {
    applyOp, bookToJson, canon, cleanJson, compact, diffBook, digestBook, emptyBook, extractSheet, flattenStyle, isFlatStyleKey, limitCheck, MAX_APPLY_WORK, MAX_COLS, MAX_INDEX,
    MAX_ROWS, MAX_SHEETS, normStyle, normTextGroup, precheck, sheetToRaw, unflattenStyle, validateOp,
} from '../src/index';
import type { ApplyUsage } from '../src/index';
import { book } from './helpers';

const op = (x: object): Op => x as Op;
/** a value with `k` levels of arrays below it */
const nest = (k: number): Json => (k === 0 ? 1 : [nest(k - 1)]);
const raw = (id: string, name = 'New', rowCount = 2, columnCount = 2): Json => sheetToRaw(extractSheet({ name, rowCount, columnCount }), id) as unknown as Json;
const cell = (r: string, c: string): Op => op({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v: 1, t: 2 } } } } });
const rect = (r0: number, r1: number, c0: number, c1: number): Op => op({ t: 'merges.add', sheet: 's1', rects: [{ r0, r1, c0, c1 }] });
const sheetSet = (props: object): Op => op({ t: 'sheet.set', sheet: 's1', props });
const struct = (t: string, x: object): Op => op({ t, sheet: 's1', ...x });

/** a state of two sheets of 3 x 3 */
const small = (): Book => book(2, 3, 3);
/** one sheet whose row and column counts are one below MAX_INDEX (extraction keeps them, REQ-M22) */
function huge(): Book {
    const b = book(1, 3, 3);
    const s = b.sheets.get('s1')!;
    s.rowCount = MAX_INDEX - 1;
    s.colCount = MAX_INDEX - 1;
    return b;
}

type Check = (o: Op) => string | null;
const V: Check = (o) => validateOp(o);
const P = (S: () => Book): Check => (o) => validateOp(o) ?? precheck(S(), o);
const L = (S: () => Book, usage?: () => ApplyUsage): Check => (o) => validateOp(o) ?? precheck(S(), o) ?? limitCheck(S(), o, usage?.());

/** [what 02 says, the check, an operation just inside, one just outside] */
const BOUNDS: [string, Check, Op, Op][] = [
    // §6 REQ-M27: indexes and their sums
    ['§6 rows.insert: at + n ≤ MAX_INDEX', V, struct('rows.insert', { at: MAX_INDEX - 1, n: 1 }), struct('rows.insert', { at: MAX_INDEX - 1, n: 2 })],
    ['§6 cols.insert: at + n ≤ MAX_INDEX', V, struct('cols.insert', { at: MAX_INDEX - 2, n: 2 }), struct('cols.insert', { at: MAX_INDEX - 2, n: 3 })],
    ['§6 rows.remove: at + n ≤ MAX_INDEX', V, struct('rows.remove', { at: MAX_INDEX - 1, n: 1 }), struct('rows.remove', { at: MAX_INDEX - 1, n: 2 })],
    ['§6 cols.remove: at + n ≤ MAX_INDEX', V, struct('cols.remove', { at: 0, n: MAX_INDEX }), struct('cols.remove', { at: 1, n: MAX_INDEX })],
    ['§6 n ≥ 1', V, struct('rows.insert', { at: 0, n: 1 }), struct('rows.insert', { at: 0, n: 0 })],
    ['§6 n is an index: ≤ MAX_INDEX', V, struct('rows.insert', { at: 0, n: MAX_INDEX }), struct('rows.insert', { at: 0, n: MAX_INDEX + 1 })],
    ['§6 at is an index: ≥ 0', V, struct('cols.insert', { at: 0, n: 1 }), struct('cols.insert', { at: -1, n: 1 })],
    ['§6 at is an index: an integer', V, struct('cols.insert', { at: 2, n: 1 }), struct('cols.insert', { at: 1.5, n: 1 })],
    ['§6 rows.move: from + n ≤ MAX_INDEX', V, struct('rows.move', { from: MAX_INDEX - 1, n: 1, to: 0 }), struct('rows.move', { from: MAX_INDEX - 1, n: 2, to: 0 })],
    ['§6 cols.move: to is an index', V, struct('cols.move', { from: 0, n: 1, to: MAX_INDEX }), struct('cols.move', { from: 0, n: 1, to: MAX_INDEX + 1 })],
    ['§6 a move target is not within the block (after it)', V, struct('rows.move', { from: 5, n: 2, to: 8 }), struct('rows.move', { from: 5, n: 2, to: 7 })],
    ['§6 a move target is not within the block (before it)', V, struct('cols.move', { from: 5, n: 2, to: 4 }), struct('cols.move', { from: 5, n: 2, to: 5 })],
    ['§6 rect bounds are indexes: ≤ MAX_INDEX', V, rect(MAX_INDEX - 1, MAX_INDEX, 0, 0), rect(MAX_INDEX, MAX_INDEX + 1, 0, 0)],
    ['§6 rect bounds are indexes: column ≤ MAX_INDEX', V, rect(0, 0, MAX_INDEX - 1, MAX_INDEX), rect(0, 0, MAX_INDEX, MAX_INDEX + 1)],
    ['§6 r0 ≤ r1', V, rect(1, 1, 0, 1), rect(2, 1, 0, 1)],
    ['§6 c0 ≤ c1', V, rect(0, 1, 1, 1), rect(0, 1, 2, 1)],
    ['§6 a merge covers at least two cells', V, rect(0, 0, 0, 1), rect(0, 0, 0, 0)],
    ['§6 rects: at most MAX_RECTS_PER_OP', V, op({ t: 'merges.remove', sheet: 's1', rects: Array.from({ length: 10_000 }, (_, i) => ({ r0: i, r1: i, c0: 0, c1: 1 })) }), op({ t: 'merges.remove', sheet: 's1', rects: Array.from({ length: 10_001 }, (_, i) => ({ r0: i, r1: i, c0: 0, c1: 1 })) })],
    ['§6 rects: at least one', V, rect(0, 0, 0, 1), op({ t: 'merges.add', sheet: 's1', rects: [] })],
    ['§6 an index key is ≤ MAX_INDEX (row)', V, cell(String(MAX_INDEX), '0'), cell(String(MAX_INDEX + 1), '0')],
    ['§6 an index key is ≤ MAX_INDEX (column)', V, cell('0', String(MAX_INDEX)), cell('0', String(MAX_INDEX + 1))],
    ['§6 an index key has no leading zero', V, cell('0', '7'), cell('0', '07')],
    ['§6 an index key has at most 8 digits', V, op({ t: 'rows.set', sheet: 's1', rows: { 10000000: { h: 1 } } }), op({ t: 'rows.set', sheet: 's1', rows: { '010000000': { h: 1 } } })],
    ['§6 a sheet id has 1–128 code units (128)', V, op({ t: 'sheet.move', sheet: 'x'.repeat(128), to: 0 }), op({ t: 'sheet.move', sheet: 'x'.repeat(129), to: 0 })],
    ['§6 a sheet id has 1–128 code units (1)', V, op({ t: 'sheet.move', sheet: 'x', to: 0 }), op({ t: 'sheet.move', sheet: '', to: 0 })],
    ['§6 sheet.insert: index is an index', V, op({ t: 'sheet.insert', sheet: 'n1', index: MAX_INDEX, raw: raw('n1') }), op({ t: 'sheet.insert', sheet: 'n1', index: MAX_INDEX + 1, raw: raw('n1') })],
    ['§6 sheet.remove: index is an index', V, op({ t: 'sheet.remove', sheet: 's1', index: 0 }), op({ t: 'sheet.remove', sheet: 's1', index: -1 })],
    ['§6 sheet.move: to is an index', V, op({ t: 'sheet.move', sheet: 's1', to: MAX_INDEX }), op({ t: 'sheet.move', sheet: 's1', to: MAX_INDEX + 1 })],
    ['§6 opaque: family of 1–64 code units', V, op({ t: 'opaque', family: 'f'.repeat(64), muts: [{ id: 'm', params: null }] }), op({ t: 'opaque', family: 'f'.repeat(65), muts: [{ id: 'm', params: null }] })],
    ['§6 a mutation id of 1–256 code units', V, op({ t: 'exclusive', muts: [{ id: 'm'.repeat(256), params: 1 }] }), op({ t: 'exclusive', muts: [{ id: 'm'.repeat(257), params: 1 }] })],
    ['§6 REQ-M26: every value at depth ≤ MAX_JSON_DEPTH (64)', V, op({ t: 'exclusive', muts: [{ id: 'm', params: nest(61) }] }), op({ t: 'exclusive', muts: [{ id: 'm', params: nest(62) }] })],
    ['§6 REQ-M42: custom data of a cell at most CELL_CUSTOM_ROOM (59) levels deep', V, op({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { x: nest(59) } } } }), op({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { x: nest(60) } } } })],
    // §2.4: the value rules of the replicated properties (REQ-M28)
    ['§2.4 sheet name: 1–255 code units (255)', V, sheetSet({ name: 'n'.repeat(255) }), sheetSet({ name: 'n'.repeat(256) })],
    ['§2.4 sheet name: 1–255 code units (1)', V, sheetSet({ name: 'n' }), sheetSet({ name: '' })],
    ['§2.4 tabColor: at most 1024 code units', V, sheetSet({ tabColor: 'c'.repeat(1024) }), sheetSet({ tabColor: 'c'.repeat(1025) })],
    ['§2.4 workbook name: at most 1024 code units', V, op({ t: 'book.set', props: { name: 'b'.repeat(1024) } }), op({ t: 'book.set', props: { name: 'b'.repeat(1025) } })],
    ['§2.4 freeze: integers up to MAX_INDEX', V, sheetSet({ freeze: { xSplit: MAX_INDEX, ySplit: 0, startRow: -1, startColumn: MAX_INDEX } }), sheetSet({ freeze: { xSplit: MAX_INDEX + 1, ySplit: 0, startRow: -1, startColumn: MAX_INDEX + 1 } })],
    ['§2.4 freeze: integers from −1', V, sheetSet({ freeze: { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 } }), sheetSet({ freeze: { xSplit: 0, ySplit: 0, startRow: -2, startColumn: -1 } })],
    ['§2.4 hidden: 0, 1, 2', V, sheetSet({ hidden: 2 }), sheetSet({ hidden: 3 })],
    ['§2.4 showGridlines: 0, 1', V, sheetSet({ showGridlines: 1 }), sheetSet({ showGridlines: 2 })],
    ['§2.4 rightToLeft: 0, 1', V, sheetSet({ rightToLeft: 0 }), sheetSet({ rightToLeft: -1 })],
    ['§2.4 defaultRowHeight: > 0', V, sheetSet({ defaultRowHeight: Number.MIN_VALUE }), sheetSet({ defaultRowHeight: 0 })],
    ['§2.4 defaultColumnWidth: > 0', V, sheetSet({ defaultColumnWidth: 1e-9 }), sheetSet({ defaultColumnWidth: -1e-9 })],
    ['§2.4 row h: ≥ 0', V, op({ t: 'rows.set', sheet: 's1', rows: { 0: { h: 0 } } }), op({ t: 'rows.set', sheet: 's1', rows: { 0: { h: -1e-9 } } })],
    ['§2.4 column w: ≥ 0', V, op({ t: 'cols.set', sheet: 's1', cols: { 0: { w: 0 } } }), op({ t: 'cols.set', sheet: 's1', cols: { 0: { w: -1 } } })],
    ['§2.4 row hd: 0, 1', V, op({ t: 'rows.set', sheet: 's1', rows: { 0: { hd: 1 } } }), op({ t: 'rows.set', sheet: 's1', rows: { 0: { hd: 2 } } })],
    ['§2.4 row ia: 0, 1', V, op({ t: 'rows.set', sheet: 's1', rows: { 0: { ia: 0 } } }), op({ t: 'rows.set', sheet: 's1', rows: { 0: { ia: 0.5 } } })],
    // §7 REQ-M30, on two sheets of 3 x 3 (or one of MAX_INDEX − 1 rows and columns)
    ['§7 cells.set: row < rowCount', P(small), cell('2', '0'), cell('3', '0')],
    ['§7 cells.set: column < colCount', P(small), cell('0', '2'), cell('0', '3')],
    ['§7 rows.set: row < rowCount', P(small), op({ t: 'rows.set', sheet: 's1', rows: { 2: { h: 1 } } }), op({ t: 'rows.set', sheet: 's1', rows: { 3: { h: 1 } } })],
    ['§7 cols.set: column < colCount', P(small), op({ t: 'cols.set', sheet: 's1', cols: { 2: { w: 1 } } }), op({ t: 'cols.set', sheet: 's1', cols: { 3: { w: 1 } } })],
    ['§7 merges.add: r1 < rowCount', P(small), rect(1, 2, 0, 0), rect(2, 3, 0, 0)],
    ['§7 merges.add: c1 < colCount', P(small), rect(0, 0, 1, 2), rect(0, 0, 2, 3)],
    ['§7 rows.insert: at ≤ rowCount', P(small), struct('rows.insert', { at: 3, n: 1 }), struct('rows.insert', { at: 4, n: 1 })],
    ['§7 rows.insert: rowCount + n ≤ MAX_INDEX', P(huge), struct('rows.insert', { at: 0, n: 1 }), struct('rows.insert', { at: 0, n: 2 })],
    ['§7 cols.insert: at ≤ colCount', P(small), struct('cols.insert', { at: 3, n: 1 }), struct('cols.insert', { at: 4, n: 1 })],
    ['§7 cols.insert: colCount + n ≤ MAX_INDEX', P(huge), struct('cols.insert', { at: 0, n: 1 }), struct('cols.insert', { at: 0, n: 2 })],
    ['§7 rows.remove: at + n ≤ rowCount', P(small), struct('rows.remove', { at: 1, n: 2 }), struct('rows.remove', { at: 2, n: 2 })],
    ['§7 cols.remove: at + n ≤ colCount', P(small), struct('cols.remove', { at: 1, n: 2 }), struct('cols.remove', { at: 2, n: 2 })],
    ['§7 rows.move: from + n ≤ rowCount', P(small), struct('rows.move', { from: 1, n: 2, to: 0 }), struct('rows.move', { from: 2, n: 2, to: 0 })],
    ['§7 cols.move: to ≤ colCount', P(small), struct('cols.move', { from: 0, n: 1, to: 3 }), struct('cols.move', { from: 0, n: 1, to: 4 })],
    ['§7 sheet.insert: index ≤ |order|', P(small), op({ t: 'sheet.insert', sheet: 'n1', index: 2, raw: raw('n1') }), op({ t: 'sheet.insert', sheet: 'n1', index: 3, raw: raw('n1') })],
    ['§7 sheet.move: to ≤ |order| − 1', P(small), op({ t: 'sheet.move', sheet: 's1', to: 1 }), op({ t: 'sheet.move', sheet: 's1', to: 2 })],
    ['§7 sheet.remove: index is its position', P(small), op({ t: 'sheet.remove', sheet: 's2', index: 1 }), op({ t: 'sheet.remove', sheet: 's2', index: 0 })],
    // §8 LIM-13
    ['§8 rows.insert: rowCount + n ≤ MAX_ROWS', L(small), struct('rows.insert', { at: 0, n: MAX_ROWS - 3 }), struct('rows.insert', { at: 0, n: MAX_ROWS - 2 })],
    ['§8 cols.insert: colCount + n ≤ MAX_COLS', L(small), struct('cols.insert', { at: 0, n: MAX_COLS - 3 }), struct('cols.insert', { at: 0, n: MAX_COLS - 2 })],
    ['§8 rows.remove: at least one row stays', L(small), struct('rows.remove', { at: 0, n: 2 }), struct('rows.remove', { at: 0, n: 3 })],
    ['§8 cols.remove: at least one column stays', L(small), struct('cols.remove', { at: 1, n: 2 }), struct('cols.remove', { at: 0, n: 3 })],
    ['§8 sheet.insert: fewer than MAX_SHEETS sheets before', L(() => book(MAX_SHEETS - 1, 1, 1)), op({ t: 'sheet.insert', sheet: 'n1', index: 0, raw: raw('n1') }), op({ t: 'sheet.insert', sheet: 'n1', index: 0, raw: raw('n1') })],
    ['§8 sheet.insert: raw.rowCount ≤ MAX_ROWS', L(small), op({ t: 'sheet.insert', sheet: 'n1', index: 0, raw: raw('n1', 'New', MAX_ROWS) }), op({ t: 'sheet.insert', sheet: 'n1', index: 0, raw: raw('n1', 'New', MAX_ROWS + 1) })],
    ['§8 sheet.insert: raw.columnCount ≤ MAX_COLS', L(small), op({ t: 'sheet.insert', sheet: 'n1', index: 0, raw: raw('n1', 'New', 2, MAX_COLS) }), op({ t: 'sheet.insert', sheet: 'n1', index: 0, raw: raw('n1', 'New', 2, MAX_COLS + 1) })],
    // the operations that used the budget have written into the book's map of sheets already: a write costs its own
    // work only (02 REQ-M51)
    ['§8 the work of a changeset: at most MAX_APPLY_WORK', L(small, () => ({ work: MAX_APPLY_WORK - 1, book: { sheets: true, order: true, opaque: true } })), rect(0, 0, 0, 1), rect(0, 0, 0, 1)],
];

describe('the bounds of 02, inside and outside (R6T-B4)', () => {
    it('R6T-B4: every bound of §2.4, §6, §7 and §8 holds just inside and refuses just outside', () => {
        const wrong: string[] = [];
        for (const [what, check, inside, outside] of BOUNDS) {
            const a = check(inside);
            if (a !== null) wrong.push(`${what}: inside refused (${a})`);
        }
        // the two that need another state for the outside case: the MAX_SHEETS-th sheet, the budget used up
        const outsideOf = (what: string, check: Check, o: Op): string | null => {
            if (what.startsWith('§8 sheet.insert: fewer than')) return L(() => book(MAX_SHEETS, 1, 1))(o);
            if (what.startsWith('§8 the work')) return L(small, () => ({ work: MAX_APPLY_WORK, book: { sheets: true, order: true, opaque: true } }))(o);
            return check(o);
        };
        for (const [what, check, , outside] of BOUNDS) if (outsideOf(what, check, outside) === null) wrong.push(`${what}: outside accepted`);
        expect(wrong).toEqual([]);
    });

    it('R6T-B4: the reasons are those of 02 for the bounds the surviving mutants moved', () => {
        expect(validateOp(struct('rows.remove', { at: MAX_INDEX - 1, n: 2 }))).toBe('at + n exceeds MAX_INDEX');
        expect(precheck(huge(), struct('rows.insert', { at: 0, n: 2 }))).toBe('row insert out of range');
        expect(precheck(small(), struct('rows.remove', { at: 2, n: 2 }))).toBe('row removal out of range');
        expect(precheck(small(), struct('cols.remove', { at: 2, n: 2 }))).toBe('column removal out of range');
        expect(validateOp(sheetSet({ freeze: { xSplit: MAX_INDEX + 1, ySplit: 0, startRow: -1, startColumn: MAX_INDEX + 1 } }))).toBe('property "freeze" has an invalid value');
    });

    it('R6T-B4 [V2]: an array in a value has no bound on its length, only the changeset has (05)', () => {
        expect(validateOp(op({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { x: new Array<number>(100_001).fill(0) } } } }))).toBeNull();
    });
});

describe('values 02 fixes (R6T-B4)', () => {
    it('[J7] REQ-M42: an object whose prototype is null is plain JSON: extraction keeps it, validateOp takes it', () => {
        const o = Object.create(null) as Record<string, Json>;
        o.a = 1;
        o.b = [Object.assign(Object.create(null) as object, { c: 'x' }) as Json];
        expect(canon(cleanJson(o) as Json)).toBe('{"a":1,"b":[{"c":"x"}]}');
        expect(canon(compact(o) as Json)).toBe('{"a":1,"b":[{"c":"x"}]}');
        const s = extractSheet({ name: 'T', rowCount: 3, columnCount: 3, cellData: { 0: { 0: { v: 1, custom: o } } } });
        expect(canon(s.cells.get(0)!.get(0)!.x!)).toBe('{"a":1,"b":[{"c":"x"}]}');
        expect(validateOp(op({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { x: o } } } }))).toBeNull();
    });

    it('[J19] §1: canon is the JSON text with sorted keys: consecutive nulls in an array are all written, and the digest tells them apart', () => {
        expect(canon([null, null])).toBe('[null,null]');
        expect(canon({ b: [null, null, null], a: [1, [null, null]] })).toBe('{"a":[1,[null,null]],"b":[null,null,null]}');
        const digestWith = (x: Json): string => {
            const b = book(1, 3, 3);
            applyOp(b, op({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { x } } } }));
            return digestBook(b);
        };
        expect(digestWith([null, null])).not.toBe(digestWith([null]));
    });

    it('[E3] §2.3: a value of type 3 (boolean) "0" or "0.0" is false, "1" true', () => {
        const c = (v: Json): Json => extractSheet({ name: 'T', rowCount: 2, columnCount: 2, cellData: { 0: { 0: { v, t: 3 } } } }).cells.get(0)!.get(0)!.c!.v!;
        expect([c('0'), c('0.0'), c(0), c('1')]).toEqual([0, 0, 0, 1]);
    });

    it('[E5] §2.3 / LIM-17: an array or object of type 2 is no number: it becomes the text of its canonical JSON (type 1)', () => {
        const c = (v: Json): Json => extractSheet({ name: 'T', rowCount: 2, columnCount: 2, cellData: { 0: { 0: { v, t: 2 } } } }).cells.get(0)!.get(0)!.c!;
        expect([c([5]), c([]), c(['7']), c('7')]).toEqual([{ v: '[5]', t: 1 }, { v: '[]', t: 1 }, { v: '["7"]', t: 1 }, { v: 7, t: 2 }]);
    });

    it('[S1] REQ-M35 (mergeStyle): the text colour goes into every decoration that is set, the overline ol too', () => {
        const s = normStyle({ cl: { rgb: '#f00' }, ol: { s: 1 }, ul: { s: 1 }, st: { s: 1 } })!;
        for (const d of ['ul', 'ol', 'st']) expect((s[d] as { cl?: Json }).cl, d).toEqual({ rgb: '#f00' });
        expect((normTextGroup({ cl: { rgb: '#0f0' }, ol: { s: 1, cl: { rgb: '#f00' } } }) as { ol: { cl: Json } }).ol.cl).toEqual({ rgb: '#0f0' });
    });

    it('[S2] REQ-M35 (R2T-7): unflattenStyle merges border sides into a plain bd, whichever comes first', () => {
        expect(unflattenStyle({ bd: { t: { s: 1 } } as never, 'bd.r': { s: 2 } })).toEqual({ bd: { t: { s: 1 }, r: { s: 2 } } });
        expect(unflattenStyle({ 'bd.r': { s: 2 }, bd: { t: { s: 1 } } as never })).toEqual({ bd: { t: { s: 1 }, r: { s: 2 } } });
    });

    it('[S6] [S9] REQ-M35: there are ten border sides, bc_tr among them, and a style with all ten flattens to ten entries', () => {
        const sides = ['t', 'r', 'b', 'l', 'tl_br', 'tl_bc', 'tl_mr', 'bl_tr', 'ml_tr', 'bc_tr'];
        expect(normStyle({ bd: { bc_tr: { s: 1 } } })).toEqual({ bd: { bc_tr: { s: 1 } } });
        expect(isFlatStyleKey('bd.bc_tr')).toBe(true);
        const bd = Object.fromEntries(sides.map((k) => [k, { s: 1 }]));
        expect(Object.keys(flattenStyle({ bd })!).sort()).toEqual(sides.map((k) => `bd.${k}`).sort());
    });

    it('[D8] REQ-M34 step 4: a sheet shown in step 0 whose target has no hidden key gets one sheet.set', () => {
        const two = (hidden?: number): Book => {
            const b = book(2, 3, 3);
            if (hidden === undefined) delete b.sheets.get('s2')!.props.hidden;
            else b.sheets.get('s2')!.props.hidden = hidden;
            return b;
        };
        expect(diffBook(two(1), two(undefined))).toEqual([{ t: 'sheet.set', sheet: 's2', props: { hidden: null } }]);
    });

    it('[K10] REQ-S5 / REQ-M10: applying sheet.set keeps no reference to the value of the operation', () => {
        const b = book(1, 3, 3);
        const freeze = { xSplit: 1, ySplit: 0, startRow: -1, startColumn: 1 };
        applyOp(b, sheetSet({ freeze }));
        const before = canon(bookToJson(b) as Json);
        freeze.xSplit = 7;
        expect(canon(bookToJson(b) as Json)).toBe(before);
        expect(emptyBook().order).toEqual([]);
    });
});
