/** L1: conversion between Univer snapshot JSON and the model (02 §2). */
import type { Json, JsonObject } from '../src/index';
import { describe, expect, it } from 'vitest';
import { genBook, genSeq } from '../../testkit/src/gen';
import { checkInvariants } from '../../testkit/src/check';
import { chance, pick, seeded } from '../../testkit/src/rng';
import {
    applied, bookFromJson, bookToJson, bookToRaw, canon, cellFromRaw, cellToRaw, cleanJson, cloneJson, compact, diffBook, emptyBook, extractBook, extractSheet, flattenStyle, normalizeBook, normAxisProps,
    normContent, normFreeze, normStyle, normTextGroup, setOwn, sheetToJson, TEXT_GROUP_KEY, unflattenStyle, validateOps,
} from '../src/index';
import { book, forbidden, keysOf, own } from './helpers';

describe('style flattening', () => {
    it('splits borders per side and groups the text colour with its decorations', () => {
        const style = { bl: 1, bg: { rgb: '#fff' }, bd: { t: { s: 1 }, l: { s: 2, cl: { rgb: '#000' } } }, cl: { rgb: '#111' }, ul: { s: 1 }, n: { pattern: '0.0' } };
        const flat = flattenStyle(style)!;
        expect(Object.keys(flat).sort()).toEqual([TEXT_GROUP_KEY, 'bd.l', 'bd.t', 'bg', 'bl', 'n']);
        expect(flat[TEXT_GROUP_KEY]).toEqual({ cl: { rgb: '#111' }, ul: { s: 1, cl: { rgb: '#111' } } });
        expect(unflattenStyle(flat)).toEqual({ ...style, ul: { s: 1, cl: { rgb: '#111' } } });
    });

    it('drops nulls and empty objects, like Univer does when it stores a style', () => {
        expect(flattenStyle({ bl: null, bd: { t: null }, bg: {} })).toBeUndefined();
        expect(flattenStyle(undefined)).toBeUndefined();
        expect(flattenStyle('some-id')).toBeUndefined();
        expect(unflattenStyle(undefined)).toBeUndefined();
    });

    it('a decoration without a text colour keeps its own colour', () => {
        expect(normTextGroup({ ul: { s: 1, cl: { rgb: '#999' } } })).toEqual({ ul: { s: 1, cl: { rgb: '#999' } } });
        expect(normTextGroup({ cl: { rgb: '#111' }, ul: { s: 1, cl: { rgb: '#999' } } })).toEqual({ cl: { rgb: '#111' }, ul: { s: 1, cl: { rgb: '#111' } } });
    });

    it('flatten and unflatten are inverse on stored styles', () => {
        const flat = { bl: 1, 'bd.t': { s: 1 }, 'bd.tl_br': { s: 3 }, [TEXT_GROUP_KEY]: { cl: { rgb: '#111' }, st: { s: 1, cl: { rgb: '#111' } } } };
        expect(flattenStyle(unflattenStyle(flat))).toEqual(flat);
    });
});

describe('cells (REQ-M21)', () => {
    it('separates content, style and custom data; resolves style ids', () => {
        const cell = cellFromRaw({ v: 3, t: 2, s: 'id1', custom: { tag: 1 }, p: null }, { id1: { bl: 1 } });
        expect(cell).toEqual({ c: { v: 3, t: 2 }, s: { bl: 1 }, x: { tag: 1 } });
        expect(cellToRaw(cell)).toEqual({ v: 3, t: 2, s: { bl: 1 }, custom: { tag: 1 } });
    });

    it('formula results are derived state and are not part of the content', () => {
        expect(normContent({ f: '=A1', v: 5, t: 2 })).toEqual({ f: '=A1' });
        expect(normContent({ si: 'abc', v: 5, t: 2 })).toEqual({ si: 'abc' });
        expect(normContent({ f: '', v: 5, t: 2 })).toEqual({ f: '', v: 5, t: 2 });
        expect(normContent({ v: null, t: null })).toBeUndefined();
    });

    it('an unknown style id or an empty cell yields nothing', () => {
        expect(cellFromRaw({ s: 'missing' }, {})).toBeUndefined();
        expect(cellFromRaw({}, {})).toBeUndefined();
        expect(cellFromRaw(null, {})).toBeUndefined();
        expect(cellToRaw(undefined)).toEqual({});
    });
});

describe('sheets and books', () => {
    it('fills the defaults Univer fills, and keeps only replicated properties', () => {
        const s = sheetToJson(extractSheet({ id: 'x', zoomRatio: 2, scrollTop: 10, selections: ['A1'] }));
        expect(s.rowCount).toBe(1000);
        expect(s.colCount).toBe(20);
        expect(s.props).toEqual({
            name: 'Sheet1', tabColor: '', hidden: 0, showGridlines: 1, rightToLeft: 0, defaultColumnWidth: 88, defaultRowHeight: 24,
            freeze: { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 },
        });
    });

    it('reads rows, columns and merges; ignores single-cell merges', () => {
        const s = sheetToJson(extractSheet({
            rowCount: 5,
            columnCount: 4,
            rowData: { 1: { h: 30, ah: 44, hd: 1 }, 2: { ah: 20 } }, // the auto height is derived and not read (R2A-9)
            columnData: { 0: { w: 100, s: 'st' } },
            mergeData: [{ startRow: 2, endRow: 3, startColumn: 0, endColumn: 0 }, { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, { startRow: 0, endRow: 0, startColumn: 1, endColumn: 2, rangeType: 0 }],
        }, { st: { bl: 1 } }));
        expect(s.rows).toEqual({ 1: { h: 30, hd: 1 } });
        expect(s.cols).toEqual({ 0: { w: 100, s: { bl: 1 } } });
        expect(s.merges).toEqual([{ r0: 0, r1: 0, c0: 1, c1: 2 }, { r0: 2, r1: 3, c0: 0, c1: 0 }]);
    });

    it('extractBook follows sheetOrder and resolves the shared style table', () => {
        const snapshot: JsonObject = {
            id: 'wb', name: 'Book', appVersion: '1', locale: 'enUS',
            sheetOrder: ['b', 'a', 'ghost'],
            styles: { k: { bg: { rgb: '#eee' } } },
            sheets: { a: { name: 'A', cellData: { 0: { 0: { v: 1, t: 2, s: 'k' } } } }, b: { name: 'B' } },
        };
        const book = extractBook(snapshot);
        expect(book.order).toEqual(['b', 'a']);
        expect(book.props).toEqual({ name: 'Book' });
        expect((sheetToJson(book.sheets.get('a')!).cells as JsonObject)['0']).toEqual({ 0: { c: { v: 1, t: 2 }, s: { bg: { rgb: '#eee' } } } });
    });

    it('model -> snapshot -> model is the identity', () => {
        const rng = seeded(11);
        for (let i = 0; i < 300; i++) {
            const book = genBook(rng);
            const again = extractBook(bookToRaw(book, { id: 'wb' }));
            again.opaque = new Map(book.opaque);
            expect(canon(bookToJson(again))).toBe(canon(bookToJson(book)));
        }
    });
});

const R = (r0: number, r1: number, c0: number, c1: number): JsonObject => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });

describe('sheet names are unique without regard to case, as Univer makes them on load (REQ-M23, INV-M4, R3T-6)', () => {
    const names = (snapshot: JsonObject): Record<string, unknown> => {
        const b = extractBook(snapshot);
        return Object.fromEntries(b.order.map((id) => [id, b.sheets.get(id)!.props.name]));
    };

    it('a name that differs from an earlier sheet\'s only in case gets the counter Univer appends (uniqueSheetName)', () => {
        expect(names({ sheets: { a: { name: 'Plan' }, b: { name: 'plan' } } })).toEqual({ a: 'Plan', b: 'plan1' });
        expect(names({ sheets: { a: { name: 'Sheet1' }, b: { name: 'sheet1' }, c: { name: 'SHEET1' } } })).toEqual({ a: 'Sheet1', b: 'sheet11', c: 'SHEET12' });
        // the counter is shared by the whole workbook and skips names that are taken
        expect(names({ sheets: { a: { name: 'Sheet1' }, b: { name: 'Sheet11' }, c: { name: 'sheet1' } } })).toEqual({ a: 'Sheet1', b: 'Sheet11', c: 'sheet12' });
        // sheets without a valid name are "Sheet1" first, then deduplicated alike
        expect(names({ sheets: { a: {}, b: { name: '' }, c: { name: 7 } } })).toEqual({ a: 'Sheet1', b: 'Sheet11', c: 'Sheet12' });
        // identical names too (they were the same before)
        expect(names({ sheets: { a: { name: 'X' }, b: { name: 'X' } } })).toEqual({ a: 'X', b: 'X1' });
    });

    it('sheets are named in the order of the keys of `sheets`, the order in which Univer creates them, not in sheetOrder', () => {
        const b = extractBook({ sheetOrder: ['b', 'a'], sheets: { a: { name: 'Plan' }, b: { name: 'PLAN' } } });
        expect(b.order).toEqual(['b', 'a']);
        expect(b.sheets.get('b')!.props.name).toBe('PLAN1');
        expect(b.sheets.get('a')!.props.name).toBe('Plan');
        // integer-like keys come first in JavaScript's key order, as in Univer's for...in
        expect(names({ sheets: { x: { name: 'n' }, 2: { name: 'N' } } })).toEqual({ 2: 'N', x: 'n1' });
    });

    it('a sheet that sheetOrder does not list is appended to the order, as Univer appends it', () => {
        expect(extractBook({ sheetOrder: ['b'], sheets: { a: { name: 'A' }, b: { name: 'B' }, c: { name: 'C' } } }).order).toEqual(['b', 'a', 'c']);
        expect(extractBook({ sheetOrder: ['c', 'ghost', 'c'], sheets: { a: { name: 'A' }, c: { name: 'C' } } }).order).toEqual(['c', 'a']);
        // a number in sheetOrder names no sheet in Univer (its sheets are keyed by string); the sheet is appended
        expect(extractBook({ sheetOrder: [2, 'a'], sheets: { 2: { name: 'X' }, a: { name: 'A' } } }).order).toEqual(['a', '2']);
    });

    it('gives the results of the example table of REQ-M23', () => {
        const table: [JsonObject, string][] = [
            [{ sheets: { a: { name: 'Plan' }, b: { name: 'plan' } }, sheetOrder: ['a', 'b'] }, 'a:Plan b:plan1'],
            [{ sheets: { a: { name: 'Plan' }, b: { name: 'PLAN' }, c: { name: 'plan1' } }, sheetOrder: ['c', 'b', 'a'] }, 'c:plan12 b:PLAN1 a:Plan'],
            [{ sheets: { a: { name: 'X' }, b: { name: 'Y' }, c: {} }, sheetOrder: ['b'] }, 'b:Y a:X c:Sheet1'],
            [{ sheets: { 2: { name: 'B' }, 1: { name: 'b' } }, sheetOrder: [1, '2'] }, '2:B1 1:b'],
        ];
        for (const [snapshot, want] of table) {
            const b = extractBook(snapshot);
            expect(b.order.map((id) => `${id}:${b.sheets.get(id)!.props.name}`).join(' '), JSON.stringify(snapshot)).toBe(want);
        }
    });

    it('a deduplicated name longer than 255 code units is cut before the counter, so it stays a valid name (LIM-31)', () => {
        const long = 'L'.repeat(255);
        const b = extractBook({ sheets: { a: { name: long }, b: { name: long.toLowerCase() } } });
        const n = b.sheets.get('b')!.props.name as string;
        expect(n).toBe(`${'l'.repeat(254)}1`);
        expect(checkInvariants(b)).toBe(null);
    });

    it('is total: no sheet, every sheet hidden, odd values; the result has case-insensitively unique names and is a fixed point', () => {
        expect(extractBook({}).order).toEqual([]);
        expect(extractBook({ sheets: {} }).order).toEqual([]);
        expect(extractBook({ sheets: null, sheetOrder: 'a' } as unknown as JsonObject).order).toEqual([]);
        const hidden = extractBook({ sheets: { a: { name: 'A', hidden: 1 }, b: { name: 'a', hidden: 2 } } });
        expect(hidden.order.map((id) => hidden.sheets.get(id)!.props)).toMatchObject([{ name: 'A', hidden: 1 }, { name: 'a1', hidden: 2 }]);
        const rng = seeded(31);
        const pool: Json[] = ['Plan', 'plan', 'PLAN', 'Plan1', 'plan1', 'Sheet1', 'sheet1', 'SHEET11', '', 5, null, 'L'.repeat(255), 'l'.repeat(255), 'İ', 'i̇', 'ǅ', 'ǆ'];
        for (let i = 0; i < 2000; i++) {
            const sheets: JsonObject = {};
            const n = rng.int(0, 6);
            for (let k = 0; k < n; k++) sheets[pick(rng, ['a', 'b', 'c', '1', '2', 'constructor', 'x'.repeat(129), 'd'])] = { name: pick(rng, pool), hidden: pick<Json>(rng, [0, 1, 2, '1']) };
            const order = chance(rng, 1, 2) ? Object.keys(sheets).filter(() => chance(rng, 1, 2)) : undefined;
            const b = extractBook(order ? { sheets, sheetOrder: order } : { sheets });
            const lower = b.order.map((id) => String(b.sheets.get(id)!.props.name).toLowerCase());
            expect(new Set(lower).size, JSON.stringify(sheets)).toBe(lower.length);
            expect(canon(bookToJson(normalizeBook(b)))).toBe(canon(bookToJson(b)));
        }
    });
});

describe('the style normal form follows what Univer stores (REQ-M35, REQ-M5, R2A-2, R2T-7)', () => {
    const cases: [Json | undefined, JsonObject | undefined][] = [
        [{ zz: 1, bl: 1 }, { bl: 1 }],
        [{ ff: { x: 1 } }, undefined],
        [{ bl: { a: 1 } }, undefined],
        [{ bg: { rgb: '#f00', extra: 1 } }, { bg: { rgb: '#f00' } }],
        [{ bg: {} }, undefined],
        [{ cl: 'red' }, undefined],
        [{ n: { pattern: 5 } }, undefined],
        [{ n: 'x' }, undefined],
        [{ n: { pattern: '0', x: 1 } }, { n: { pattern: '0' } }],
        [{ pd: { t: 5, z: 1 } }, { pd: { t: 5 } }],
        [{ tr: { a: 45, v: 1, x: 2 } }, { tr: { a: 45, v: 1 } }],
        [{ bd: { t: { s: 1, zz: 2 }, zz: { s: 1 }, l: 5 } }, { bd: { t: { s: 1 } } }],
        [{ bd: { t: { s: 1, cl: { rgb: '#000', q: 1 } } } }, { bd: { t: { s: 1, cl: { rgb: '#000' } } } }],
        [{ bd: { t: {} } }, undefined],
        // the text colour is copied into the decorations (mergeStyle); bbl is not one of them
        [{ cl: { rgb: '#111' }, ul: { s: 1 }, st: { s: 1, cl: { rgb: '#222' } }, bbl: { s: 1 } }, { cl: { rgb: '#111' }, ul: { s: 1, cl: { rgb: '#111' } }, st: { s: 1, cl: { rgb: '#111' } }, bbl: { s: 1 } }],
        // a decoration keeps its direct keys as they are; the nested colour sanitiser only replaces what it understands
        [{ ul: { s: 1, cl: 'red' } }, { ul: { s: 1, cl: 'red' } }],
        [{ ul: { s: 1, cl: { rgb: '#1', q: 2 } } }, { ul: { s: 1, cl: { rgb: '#1' } } }],
        [{ fs: 'x', it: true }, { fs: 'x', it: true }],
        [{ bl: null, it: 1 }, { it: 1 }],
        [{ bg: { rgb: '#f00', th: null } }, { bg: { rgb: '#f00' } }],
        // a text colour of null is no text colour: the decoration keeps its own (or none), never a null colour (R3T-7)
        [{ cl: null, ul: { s: 1, cl: { rgb: '#f00' } } }, { ul: { s: 1 } }],
        [{}, undefined],
        ['an-id', undefined],
        [null, undefined],
        [undefined, undefined],
    ];
    for (const [raw, want] of cases) {
        it(`${JSON.stringify(raw)} -> ${JSON.stringify(want)}`, () => {
            expect(normStyle(raw)).toEqual(want);
            if (want) expect(normStyle(want), 'idempotent').toEqual(want);
        });
    }

    it('unflattenStyle does not depend on the order of the keys (R2T-7)', () => {
        const red = { rgb: '#ff0000' };
        const green = { rgb: '#00ff00' };
        const a = unflattenStyle({ cl: red, [TEXT_GROUP_KEY]: { cl: green }, 'bd.t': { s: 1 }, bd: { l: { s: 2 } } });
        const b = unflattenStyle({ bd: { l: { s: 2 } }, 'bd.t': { s: 1 }, [TEXT_GROUP_KEY]: { cl: green }, cl: red });
        expect(canon(a as Json)).toBe(canon(b as Json));
        expect(a!.cl).toEqual(green);
    });

    it('flattenStyle does not depend on the order of the keys', () => {
        const x = flattenStyle({ st: { s: 1, cl: { rgb: '#2' } }, cl: { rgb: '#1' } });
        const y = flattenStyle({ cl: { rgb: '#1' }, st: { s: 1, cl: { rgb: '#2' } } });
        expect(canon(x as Json)).toBe(canon(y as Json));
    });
});

describe('extraction gives the values operations may write (REQ-M22, REQ-M36)', () => {
    it('the auto row height is not replicated: extracting with it equals extracting without it (R2A-9, INV-11)', () => {
        const withAh = extractSheet({ rowCount: 4, rowData: { 0: { h: 30, ah: 44 }, 1: { ah: 20 }, 2: { ah: 18, hd: 1 } } });
        const without = extractSheet({ rowCount: 4, rowData: { 0: { h: 30 }, 2: { hd: 1 } } });
        expect(canon(sheetToJson(withAh))).toBe(canon(sheetToJson(without)));
    });

    it('drops cells and row/column properties beyond rowCount/columnCount, and keys that are not indexes (R2A-6, INV-M2)', () => {
        const s = sheetToJson(extractSheet({
            rowCount: 2,
            columnCount: 2,
            cellData: { 0: { 1: { v: 1 }, 5: { v: 2 } }, 3: { 0: { v: 3 } }, '01': { 0: { v: 4 } }, abc: { 0: { v: 5 } }, '-1': { 0: { v: 6 } } },
            rowData: { 1: { h: 20 }, 5: { h: 3 }, x: { h: 4 } },
            columnData: { 0: { w: 30 }, 9: { w: 4 }, '1.5': { w: 5 } },
        }));
        expect(s.cells).toEqual({ 0: { 1: { c: { v: 1, t: 2 } } } });
        expect(s.rows).toEqual({ 1: { h: 20 } });
        expect(s.cols).toEqual({ 0: { w: 30 } });
    });

    it('row and column properties have one normal form, custom data included (R2A-7)', () => {
        const cases: [JsonObject, 'row' | 'col', JsonObject | undefined][] = [
            [{ custom: {} }, 'row', undefined],
            [{ custom: { a: null } }, 'row', undefined],
            [{ custom: { a: {} } }, 'row', undefined],
            [{ custom: { a: 1, b: {} } }, 'row', { custom: { a: 1 } }],
            [{ custom: [] }, 'row', { custom: [] }],
            [{ custom: { a: [null] } }, 'col', { custom: { a: [null] } }],
            [{ custom: 5 }, 'col', { custom: 5 }],
            [{ h: 30, ah: 44, zz: 1 }, 'row', { h: 30 }],
            // Univer turns an invalid row height or column width into 0 (mergeWorksheetSnapshotWithDefault)
            [{ h: -5 }, 'row', { h: 0 }],
            [{ h: 'x' }, 'row', { h: 0 }],
            [{ w: -1 }, 'col', { w: 0 }],
            [{ h: 2e6, hd: 1, ia: 1 }, 'row', { h: 2e6, hd: 1, ia: 1 }],
            [{ hd: 2, ia: true }, 'row', undefined],
            [{ ia: 1 }, 'col', undefined],
            [{ s: { bl: null } }, 'row', undefined],
            [{ s: { bl: 1, zz: 2 } }, 'col', { s: { bl: 1 } }],
        ];
        for (const [raw, axis, want] of cases) expect(normAxisProps(raw, axis), JSON.stringify([raw, axis])).toEqual(want);
        expect(normAxisProps({ s: 'k' }, 'row', { k: { it: 1, q: 1 } })).toEqual({ s: { it: 1 } });
        const s = sheetToJson(extractSheet({ rowCount: 3, columnCount: 3, rowData: { 0: { custom: { a: 1, b: {} } }, 1: { custom: {} } }, columnData: { 2: { custom: { a: null } } } }));
        expect(s.rows).toEqual({ 0: { custom: { a: 1 } } });
        expect(s.cols).toEqual({});
    });

    it('sheet properties and sizes outside the rules fall back to the defaults', () => {
        // (hidden has a reading of its own in Univer, see R3A-3 below)
        const s = sheetToJson(extractSheet({
            showGridlines: 7, rightToLeft: true, defaultRowHeight: 0, defaultColumnWidth: 'a', tabColor: 5, name: '',
            freeze: { xSplit: 1.5, ySplit: 0 }, gridlinesColor: 3, defaultStyle: {}, rowCount: 2.5, columnCount: -4,
        }));
        expect(s.props).toEqual({
            name: 'Sheet1', tabColor: '', hidden: 0, showGridlines: 1, rightToLeft: 0, defaultColumnWidth: 88, defaultRowHeight: 24,
            freeze: { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 },
        });
        expect([s.rowCount, s.colCount]).toEqual([1000, 20]);
        expect(sheetToJson(extractSheet({ hidden: 2, defaultRowHeight: 30.5, defaultColumnWidth: 120, rightToLeft: 1, showGridlines: 0 })).props).toMatchObject({ hidden: 2, defaultRowHeight: 30.5, defaultColumnWidth: 120, rightToLeft: 1, showGridlines: 0 });
    });

    it('a row height or column width of null is 0, as Univer makes it on load (REQ-M36, R3T-5)', () => {
        expect(normAxisProps({ h: null, hd: 1 }, 'row')).toEqual({ h: 0, hd: 1 });
        expect(normAxisProps({ w: null }, 'col')).toEqual({ w: 0 });
        // other keys with null are absent, as before
        expect(normAxisProps({ hd: null, ia: null, s: null, custom: null }, 'row')).toBeUndefined();
        const s = sheetToJson(extractSheet({ rowCount: 3, columnCount: 3, rowData: { 1: { h: null } }, columnData: { 2: { w: null, hd: 1 } } }));
        expect(s.rows).toEqual({ 1: { h: 0 } });
        expect(s.cols).toEqual({ 2: { w: 0, hd: 1 } });
    });

    it('hidden is read as Univer reads it: absent is visible, 0 and 2 are kept, every other value hides the sheet (REQ-M22, R3A-3)', () => {
        // Worksheet.isSheetHidden() is `hidden === 0 ? 0 : 1` after mergeWorksheetSnapshotWithDefault fills only an undefined value
        const cases: [Json | undefined, number][] = [
            [undefined, 0], [0, 0], [1, 1], [2, 2],
            [null, 1], ['1', 1], ['0', 1], [false, 1], [true, 1], [3, 1], [-1, 1], [0.5, 1], [{}, 1], [[0], 1], ['', 1],
            // texts that read as 0 or 2 are texts all the same (R5T-B5)
            ['2', 1], ['02', 1], [' 2', 1], ['00', 1], [[2], 1], [2.0000001, 1],
        ];
        for (const [hidden, want] of cases) {
            const raw: JsonObject = hidden === undefined ? { name: 'A' } : { name: 'A', hidden };
            expect(sheetToJson(extractSheet(raw)).props, JSON.stringify(raw)).toMatchObject({ hidden: want });
        }
    });

    it('sheet properties Univer leaves to the renderer keep their defaults when they are outside the rules (R3A-3)', () => {
        // rightToLeft, tabColor, gridlinesColor: Univer's getters hand back the raw value and nothing in core, sheets or
        // engine-render 1.6.3 interprets it; showGridlines: only 0 hides the grid (hasHiddenGridlines, the renderer), as the default 1 says
        const s = sheetToJson(extractSheet({ rightToLeft: '1', tabColor: 5, gridlinesColor: { rgb: 1 }, showGridlines: '0' }));
        expect(s.props).toMatchObject({ rightToLeft: 0, tabColor: '', showGridlines: 1 });
        expect((s.props as JsonObject).gridlinesColor).toBeUndefined();
        expect(sheetToJson(extractSheet({ showGridlines: null, rightToLeft: null })).props).toMatchObject({ showGridlines: 1, rightToLeft: 0 });
    });

    it('merges that are not valid, or overlap another, are dropped', () => {
        const s = sheetToJson(extractSheet({
            rowCount: 4,
            columnCount: 3,
            mergeData: [R(0, 1, 0, 1), R(1, 2, 1, 2), R(5, 6, 0, 1), R(-1, 0, 0, 1), R(0.5, 1, 2, 2), R(3, 2, 0, 0), R(3, 3, 0, 2), R(2, 2, 0, 0)],
        }));
        expect(s.merges).toEqual([{ r0: 3, r1: 3, c0: 0, c1: 2 }]);
        // a merge that overlaps only one that is already dropped for overlapping is dropped too, wherever it comes (R3T-7)
        const chain = [R(0, 1, 0, 1), R(1, 2, 1, 2), R(1, 3, 0, 0)];
        for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]]) {
            expect(sheetToJson(extractSheet({ rowCount: 6, columnCount: 6, mergeData: order.map((i) => chain[i]!) })).merges, JSON.stringify(order)).toEqual([]);
        }
    });

    it('freeze: no split on an axis means no start on it, each axis on its own (normFreeze, R3T-7)', () => {
        expect(normFreeze({ xSplit: 0, ySplit: 0, startRow: 3, startColumn: 2 })).toEqual({ xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 });
        expect(normFreeze({ xSplit: 2, ySplit: 0, startRow: 3, startColumn: 2 })).toEqual({ xSplit: 2, ySplit: 0, startRow: -1, startColumn: 2 });
        expect(normFreeze({ xSplit: 0, ySplit: 1, startRow: 3, startColumn: 2 })).toEqual({ xSplit: 0, ySplit: 1, startRow: 3, startColumn: -1 });
        expect(sheetToJson(extractSheet({ freeze: { xSplit: 0, ySplit: 0, startRow: 4, startColumn: -1 } })).props).toMatchObject({ freeze: { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 } });
    });

    it('reads own properties only (R2T-3, Q2-5, REQ-M23, REQ-M24)', () => {
        expect(extractBook({ sheetOrder: ['__proto__', 'toString', 'constructor'], sheets: {} }).order).toEqual([]);
        const s = sheetToJson(extractSheet({ rowCount: 2, columnCount: 2, rowData: { 0: { s: 'constructor' } }, columnData: { 0: { s: 'hasOwnProperty' } }, cellData: { 0: { 0: { s: 'toString', v: 1 } } } }, {}));
        expect(s.rows).toEqual({});
        expect(s.cols).toEqual({});
        expect(s.cells).toEqual({ 0: { 0: { c: { v: 1, t: 2 } } } });
        const b = book(1);
        b.sheets.set('__proto__', extractSheet({ name: 'P', rowCount: 2, columnCount: 2 }));
        b.order.push('__proto__');
        const raw = bookToRaw(b);
        expect(Object.keys(raw.sheets as JsonObject)).toEqual(['s1', '__proto__']);
        expect(Object.getPrototypeOf(raw.sheets)).toBe(Object.prototype);
        // a sheet id no operation may name is dropped like any other value outside the rules (REQ-M39)
        expect(extractBook(JSON.parse(JSON.stringify(raw))).order).toEqual(['s1']);
        const ok = extractBook({ sheetOrder: ['a', 'x'.repeat(129), '', 'n@*!'], sheets: { a: { name: 'A' }, ['x'.repeat(129)]: { name: 'L' }, '': { name: 'E' }, 'n@*!': { name: 'N' } } });
        expect(ok.order).toEqual(['a', 'n@*!']);
    });

    it('typed values follow Univer: booleans as extractBooleanValue, objects in canonical form (R2T-12, Q2-4)', () => {
        const cases: [JsonObject, JsonObject | undefined][] = [
            [{ v: ' 1 ', t: 3 }, { v: 0, t: 3 }],
            [{ v: '1e0', t: 3 }, { v: 0, t: 3 }],
            [{ v: '+1', t: 3 }, { v: 0, t: 3 }],
            [{ v: '0x1', t: 3 }, { v: 0, t: 3 }],
            [{ v: '1.', t: 3 }, { v: 0, t: 3 }],
            [{ v: '1.0', t: 3 }, { v: 1, t: 3 }],
            [{ v: '1', t: 3 }, { v: 1, t: 3 }],
            [{ v: 'True', t: 3 }, { v: 1, t: 3 }],
            [{ v: 'false', t: 3 }, { v: 0, t: 3 }],
            [{ v: '9007199254740993', t: 3 }, { v: 0, t: 3 }],
            [{ v: true, t: 3 }, { v: 1, t: 3 }],
            [{ v: 1, t: 3 }, { v: 1, t: 3 }],
            [{ v: [1], t: 3 }, { v: 0, t: 3 }],
            [{ v: 'abc', t: 2 }, { v: 'abc', t: 1 }],
            [{ v: { b: 1, a: 2 } }, { v: '{"a":2,"b":1}', t: 1 }],
            [{ v: { a: 2, b: 1 } }, { v: '{"a":2,"b":1}', t: 1 }],
            [{ v: [{ b: 1, a: 2 }], t: 4 }, { v: '[{"a":2,"b":1}]', t: 4 }],
            // only the keys Univer keeps (mergeCellData); formula type and data go with an empty formula
            [{ v: 1, t: 2, zz: 5 }, { v: 1, t: 2 }],
            [{ f: '', ft: 'x', fd: 'y', v: 1, t: 2 }, { f: '', v: 1, t: 2 }],
            [{ f: '=A1', ft: 'x', fd: 'y' }, { f: '=A1', ft: 'x', fd: 'y' }],
            [{ f: '', si: 'id1', ft: 'x', v: 3 }, { f: '', si: 'id1', ft: 'x' }],
            [{ ref: 'A1', xf: 'B1', p: { body: { dataStream: 'x' } } }, { ref: 'A1', xf: 'B1', p: { body: { dataStream: 'x' } } }],
        ];
        for (const [raw, want] of cases) expect(normContent(raw), JSON.stringify(raw)).toEqual(want);
    });
});

describe('states reached by valid operations are fixed points of normalizeBook (REQ-M25, REQ-M10, R2T-7)', () => {
    it('for generated states and sequences', () => {
        const rng = seeded(77);
        for (let i = 0; i < 1500; i++) {
            const S = genBook(rng);
            expect(canon(bookToJson(normalizeBook(S))), `state ${i}`).toBe(canon(bookToJson(S)));
            const T = applied(S, genSeq(rng, S, rng.int(1, 8)));
            expect(canon(bookToJson(normalizeBook(T))), `after a sequence, case ${i}`).toBe(canon(bookToJson(T)));
        }
    });
});

describe('sheets that the order does not list (REQ-M25, REQ-M23, R4T-A4)', () => {
    const sheet = (name: string, hidden = 0): JsonObject => (bookToJson({ ...emptyBook(), order: ['x'], sheets: new Map([['x', extractSheet({ name, hidden })]]) }).sheets as JsonObject)['x'] as JsonObject;
    const show = (b: ReturnType<typeof normalizeBook>) => b.order.map((id) => [id, b.sheets.get(id)!.props.name, b.sheets.get(id)!.props.hidden ?? 0]);

    it('R4T-A4 / REQ-M25: normalizeBook keeps a sheet that the order of a Book does not list, appended as extractBook appends it to a snapshot', () => {
        // the reviewer's case: a Book as Room.create gets it, whose order lists a and a sheet that is not there
        const b = bookFromJson({ props: {}, order: ['ghost', 'a'], sheets: { a: sheet('A', 1), b: sheet('B') }, opaque: {} });
        const n = normalizeBook(b);
        // before: [['a', 'A', 1]], no visible sheet left
        expect(show(n)).toEqual([['a', 'A', 1], ['b', 'B', 0]]);
        expect(checkInvariants(n)).toBe(null);
        // as the same data read as a snapshot
        expect(show(extractBook({ sheetOrder: ['ghost', 'a'], sheets: { a: { name: 'A', hidden: 1 }, b: { name: 'B' } } }))).toEqual(show(n));
        expect(canon(bookToJson(normalizeBook(n)))).toBe(canon(bookToJson(n)));
        const plain = normalizeBook(bookFromJson({ props: {}, order: ['a'], sheets: { a: sheet('A'), b: sheet('B') }, opaque: {} }));
        expect(show(plain)).toEqual([['a', 'A', 0], ['b', 'B', 0]]);
        // R5T-B5: an unlisted sheet is kept whatever its visibility, hidden ones too
        const hidden = normalizeBook(bookFromJson({ props: {}, order: ['a'], sheets: { a: sheet('A'), b: sheet('B', 1), c: sheet('C', 2), d: sheet('D') }, opaque: {} }));
        expect(show(hidden)).toEqual([['a', 'A', 0], ['b', 'B', 1], ['c', 'C', 2], ['d', 'D', 0]]);
        expect(checkInvariants(hidden)).toBe(null);
    });

    it('R4T-A4 / REQ-M25: unlisted sheets follow the listed ones in the key order of a snapshot (index-like ids first), and a sheet whose name is taken is renamed as on load', () => {
        const b = emptyBook();
        for (const [id, name] of [['z', 'Z'], ['k', 'Plan'], ['7', 'Seven'], ['a', 'plan'], ['3', 'Three']] as const) b.sheets.set(id, extractSheet({ name }));
        b.order.push('a');
        const n = normalizeBook(b);
        expect(show(n)).toEqual([['a', 'plan', 0], ['3', 'Three', 0], ['7', 'Seven', 0], ['z', 'Z', 0], ['k', 'Plan1', 0]]);
        const raw = bookToRaw(b);
        // bookToRaw itself writes what the order lists (REQ-M24)
        expect(Object.keys(raw.sheets as JsonObject)).toEqual(['a']);
        expect(checkInvariants(n)).toBe(null);
    });
});

/** Killers of two mutants that survived packages/ot/test in the r4 OT review (R4T-A6, its `r4ta-killers.test.ts`). */
describe('extraction details (REQ-M22, REQ-M23, LIM-31, R4T-A6)', () => {
    it('R4T-A6 / REQ-M22: a merge listed twice in mergeData is kept once', () => {
        const m = { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 };
        const s = extractSheet({ name: 'S', rowCount: 5, columnCount: 5, mergeData: [m, { ...m }] });
        expect(s.merges).toEqual([{ r0: 0, r1: 1, c0: 0, c1: 1 }]);
    });

    it('R4T-A6 / LIM-31: a name made unique is cut before a surrogate pair, never inside it', () => {
        const name = 'a'.repeat(253) + '\u{1F600}'; // 255 code units, the last two a surrogate pair
        const b = extractBook({ sheets: { x: { name }, y: { name } }, sheetOrder: ['x', 'y'] });
        expect(b.sheets.get('x')!.props.name).toBe(name);
        expect(b.sheets.get('y')!.props.name).toBe('a'.repeat(253) + '1');
    });
});

/** Killers of mutants that survived the whole unit project in the round-5 OT review (R5T-B5, `r5b-killers.test.ts`). */
describe('extraction at the bounds 02 states (REQ-M22, REQ-M23, R5T-B5)', () => {
    const one = (extra: JsonObject): JsonObject => ({ sheets: { s1: { name: 'A', rowCount: 3, columnCount: 3 } }, sheetOrder: ['s1'], ...extra });

    it('R5T-B5 / REQ-M23: the workbook name is kept up to 1 024 code units; a longer one, or one that is not a string, is ""', () => {
        expect(extractBook(one({ name: 'w'.repeat(1024) })).props.name).toBe('w'.repeat(1024));
        for (const name of ['w'.repeat(1025), 7, null, ['w']] as Json[]) expect(extractBook(one({ name })).props.name, JSON.stringify(name).slice(0, 20)).toBe('');
    });

    it('R5T-B5 / REQ-M23: a sheet whose value is not an object takes no name and does not move the counter, computed by hand from the example of REQ-M23', () => {
        const sheet = (name?: string): JsonObject => (name === undefined ? { rowCount: 3, columnCount: 3 } : { name, rowCount: 3, columnCount: 3 });
        const b = extractBook({ sheets: { a: 5, b: sheet('Sheet1'), c: sheet(), d: null, e: sheet('SHEET1'), f: 'Sheet1', g: [sheet()] }, sheetOrder: ['b', 'c', 'e'] });
        expect(b.order).toEqual(['b', 'c', 'e']);
        // b keeps its name; c has none and is "Sheet1", taken, so "Sheet11"; e is "SHEET1", taken, so the shared counter gives "SHEET12"
        expect(b.order.map((id) => b.sheets.get(id)!.props.name)).toEqual(['Sheet1', 'Sheet11', 'SHEET12']);
    });

    it('R5T-B5 / REQ-M23: extraction reads own properties only, at the workbook, the sheet and the style table', () => {
        const inherited = Object.create(one({ name: 'inherited' })) as JsonObject;
        const b = extractBook(inherited);
        expect(b.order).toEqual([]);
        expect(b.props.name).toBe('');
        const s = extractSheet(Object.create({ name: 'inherited', rowCount: 5, columnCount: 5, hidden: 1 }) as JsonObject);
        expect(sheetToJson(s).props).toMatchObject({ hidden: 0 });
        expect(s.props.name).not.toBe('inherited');
        expect(s.rowCount).not.toBe(5);
        const styles = Object.create({ k: { bl: 1 } }) as JsonObject;
        expect(cellFromRaw({ v: 1, s: 'k' }, styles)).toEqual({ c: { v: 1, t: 2 } });
    });
});

/**
 * Every place a snapshot holds arbitrary JSON, with `bad` as a key among plain ones (`own` builds the objects, so
 * "__proto__" is an own key, as `JSON.parse` makes it).
 */
function placesOf(bad: string): Record<string, JsonObject> {
    const P = (): JsonObject => own([[bad, 1], ['a', 2]]);
    return {
        'cell custom': { cellData: { 0: { 0: { v: 1, custom: P() } } } },
        'cell custom, nested in an array': { cellData: { 0: { 0: { v: 1, custom: { list: [P()] } } } } },
        // an object with an index key is copied another way (REQ-M40)
        'cell custom, with an index key': { cellData: { 0: { 0: { v: 1, custom: own([['7', 0], [bad, 1], ['a', 2]]) } } } },
        'cell rich text (p)': { cellData: { 0: { 0: { p: own([[bad, { x: 1 }], ['body', { dataStream: 'a\r\n' }], ['a', 2]]) } } } },
        'cell formula data (f as an object)': { cellData: { 0: { 0: { f: P() } } } },
        // the other content keys, each cleaned as p and f are (R5T-B4); ft and fd stay only beside a formula
        'cell formula type (ft)': { cellData: { 0: { 0: { f: '=A1', ft: P() } } } },
        'cell formula data (fd)': { cellData: { 0: { 0: { f: '=A1', fd: P() } } } },
        'cell formula id (si as an object)': { cellData: { 0: { 0: { v: 1, si: P() } } } },
        'cell formula range (ref)': { cellData: { 0: { 0: { f: '=A1', ref: P() } } } },
        'cell external formula (xf)': { cellData: { 0: { 0: { v: 1, xf: P() } } } },
        'cell style, bg.rgb': { cellData: { 0: { 0: { v: 1, s: { bg: { rgb: P() } } } } } },
        'cell style, ul.s': { cellData: { 0: { 0: { v: 1, s: { ul: { s: P() } } } } } },
        'cell style, bd.t.cl.rgb': { cellData: { 0: { 0: { v: 1, s: { bd: { t: { s: 1, cl: { rgb: P() } } } } } } } },
        'row custom': { rowData: { 0: { custom: P() } } },
        'row custom, an array': { rowData: { 0: { custom: [P()] } } },
        'row custom, with an index key': { rowData: { 0: { custom: own([['7', 0], [bad, 1], ['a', 2]]) } } },
        'column custom': { columnData: { 0: { custom: P() } } },
        'column style, tr.a': { columnData: { 0: { s: { tr: { a: P() } } } } },
        'defaultStyle, pd.t': { defaultStyle: { pd: { t: P() } } },
    };
}


describe('keys that contain a backslash, and "__proto__" (02 REQ-M41, R4T-F2, R4T-F3)', () => {
    it('R4T-F3 / REQ-M41: extraction keeps no member under "__proto__" where a snapshot holds arbitrary JSON, so every operation diffBook derives from the state validates', () => {
        for (const [place, sheet] of Object.entries(placesOf('__proto__'))) {
            const b = extractBook({ sheets: { s1: { name: 'A', ...sheet } }, sheetOrder: ['s1'] });
            const keys = keysOf(bookToJson(b));
            expect(keys.filter(forbidden), place).toEqual([]);
            expect(keys, place).toContain('a');
            expect(validateOps(diffBook(emptyBook(), b)), place).toBe(null);
            expect(canon(bookToJson(normalizeBook(b))), place).toBe(canon(bookToJson(b)));
        }
    });

    it('R4T-F2 / REQ-M41 / LIM-43: extraction drops the members under a key with a backslash and the sheets whose id has one; keys that only need escaping are kept', () => {
        for (const bad of ['\\', 'a\\b', '\\\\', 'n\\']) {
            for (const [place, sheet] of Object.entries(placesOf(bad))) {
                const b = extractBook({ sheets: { s1: { name: 'A', ...sheet } }, sheetOrder: ['s1'] });
                const keys = keysOf(bookToJson(b));
                expect(keys.filter(forbidden), `${JSON.stringify(bad)}: ${place}`).toEqual([]);
                expect(keys, place).toContain('a');
                expect(validateOps(diffBook(emptyBook(), b)), place).toBe(null);
            }
        }
        for (const fine of ['\n', '"', '\t', '\u0001', '/', '\ud800']) {
            for (const [place, sheet] of Object.entries(placesOf(fine))) {
                const b = extractBook({ sheets: { s1: { name: 'A', ...sheet } }, sheetOrder: ['s1'] });
                expect(keysOf(bookToJson(b)), `${JSON.stringify(fine)}: ${place}`).toContain(fine);
                expect(validateOps(diffBook(emptyBook(), b)), place).toBe(null);
            }
        }
        const sheets = own([['a\\b', { name: 'X' }], ['s1', { name: 'A' }], ['\\', { name: 'Y' }], ['q"\n', { name: 'B' }]]);
        const b = extractBook({ sheets, sheetOrder: ['\\', 's1'] });
        expect(b.order).toEqual(['s1', 'q"\n']);
        // the dropped sheets still take their names, as Univer creates them (REQ-M23)
        expect(extractBook({ sheets: own([['a\\b', { name: 'A' }], ['s1', { name: 'A' }]]) }).sheets.get('s1')!.props.name).toBe('A1');
        expect(validateOps(diffBook(emptyBook(), b))).toBe(null);
    });

    it('R5T-B4 / REQ-M41 / REQ-M39: cleanJson and compact drop the members under a forbidden key at any depth, arrays included; cloneJson, the deep copy of values already in the model, copies every key; "__proto__" is always an own key', () => {
        const src = own([['a\\b', 1], ['ok', own([['\\', 2], ['k', 3]])], ['list', [own([['x\\y', 4], ['z', null]])]], ['__proto__', { p: 1 }]]);
        expect(Object.keys(cleanJson(src))).toEqual(['ok', 'list']);
        expect(cleanJson(src)).toEqual({ ok: { k: 3 }, list: [{ z: null }] });
        // compact drops null members, but not inside an array (02 §2.4, REQ-M41: what an array holds is read as cleanJson reads it)
        expect(compact(src)).toEqual({ ok: { k: 3 }, list: [{ z: null }] });
        const copy = cloneJson(src);
        expect(Object.keys(copy)).toEqual(['a\\b', 'ok', 'list', '__proto__']);
        expect(Object.keys(copy.ok as JsonObject)).toEqual(['\\', 'k']);
        expect(Object.keys((copy.list as JsonObject[])[0]!)).toEqual(['x\\y', 'z']);
        expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
        expect(Object.getOwnPropertyDescriptor(copy, '__proto__')?.value).toEqual({ p: 1 });
        expect((copy as { p?: number }).p).toBeUndefined();
        // setOwn, by which every object keyed by data is written (REQ-M39)
        const o: JsonObject = { a: 1 };
        setOwn(o, '__proto__', { p: 2 });
        expect(Object.keys(o)).toEqual(['a', '__proto__']);
        expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
        expect((o as { p?: number }).p).toBeUndefined();
    });
});
