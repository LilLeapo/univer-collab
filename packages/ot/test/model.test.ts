/** L1: reference model (spec 02 §4). */
import type { JsonObject, Op } from '../src/index';
import { describe, expect, it } from 'vitest';
import { genBook, genOp } from '../../testkit/src/gen';
import { seeded } from '../../testkit/src/rng';
import { applied, applyOp, bookFromJson, bookToJson, canon, cloneBook, cloneJson, compact, digestBook, digestSheet, extractSheet, hashStr, jsonEqual, precheck, sheetFromJson, sheetToJson, TEXT_GROUP_KEY, validateOp } from '../src/index';
import { after, book, setCell, sheetJson, v } from './helpers';

const cells = (b: ReturnType<typeof book>, id = 's1') => sheetJson(b, id).cells as JsonObject;
const sheetRaw = (name: string): JsonObject => ({ name, rowCount: 3, columnCount: 3 });

describe('cells.set (02 §4.1, REQ-M11)', () => {
    it('replaces the content group as a whole', () => {
        const b = after(book(), setCell(1, 2, { c: { v: 1, t: 2, custom1: 'k' } }), setCell(1, 2, { c: v('x') }));
        expect(cells(b)).toEqual({ 1: { 2: { c: { v: 'x', t: 1 } } } });
    });

    it('null content deletes the group and an empty cell disappears', () => {
        const b = after(book(), setCell(0, 0, { c: v(1) }), setCell(0, 0, { c: null }));
        expect(cells(b)).toEqual({});
    });

    it('sets and deletes style keys one by one, leaving other keys alone', () => {
        const b = after(
            book(),
            setCell(0, 0, { s: { bl: 1, bg: { rgb: '#f00' }, 'bd.t': { s: 1 } } }),
            setCell(0, 0, { s: { bg: null, 'bd.l': { s: 2 } } })
        );
        expect(cells(b)).toEqual({ 0: { 0: { s: { bl: 1, 'bd.t': { s: 1 }, 'bd.l': { s: 2 } } } } });
    });

    it('content, style and custom data are independent groups', () => {
        const b = after(book(), setCell(0, 0, { c: v(1), s: { bl: 1 }, x: { k: 1 } }), setCell(0, 0, { c: null }), setCell(0, 0, { x: null }));
        expect(cells(b)).toEqual({ 0: { 0: { s: { bl: 1 } } } });
    });

    it('normalises the text colour group: decorations take the text colour', () => {
        const b = after(book(), setCell(0, 0, { s: { [TEXT_GROUP_KEY]: { cl: { rgb: '#111' }, ul: { s: 1, cl: { rgb: '#999' } }, st: { s: 1 } } } }));
        expect(cells(b)).toEqual({
            0: { 0: { s: { [TEXT_GROUP_KEY]: { cl: { rgb: '#111' }, ul: { s: 1, cl: { rgb: '#111' } }, st: { s: 1, cl: { rgb: '#111' } } } } } },
        });
    });

    it('REQ-M3: does not keep references into the op', () => {
        const op = setCell(0, 0, { c: { v: 1, t: 2 } });
        const b = after(book(), op);
        ((op as Extract<Op, { t: 'cells.set' }>).cells['0']!['0']!.c as JsonObject).v = 99;
        expect(cells(b)).toEqual({ 0: { 0: { c: { v: 1, t: 2 } } } });
    });
});

describe('rows.set / cols.set (02 §4.2, REQ-M12)', () => {
    it('patches properties per key', () => {
        const b = after(
            book(),
            { t: 'rows.set', sheet: 's1', rows: { 2: { h: 30, hd: 1 } } },
            { t: 'rows.set', sheet: 's1', rows: { 2: { hd: null } } },
            { t: 'cols.set', sheet: 's1', cols: { 1: { w: 90 } } },
            { t: 'cols.set', sheet: 's1', cols: { 1: { w: null } } }
        );
        expect(sheetJson(b).rows).toEqual({ 2: { h: 30 } });
        expect(sheetJson(b).cols).toEqual({});
    });
});

describe('structure (02 §4.4, REQ-M14; merges follow their anchors, T-M1)', () => {
    const base = () =>
        after(
            book(),
            setCell(0, 0, { c: v('a') }),
            setCell(2, 1, { c: v('b') }),
            setCell(4, 4, { c: v('c') }),
            { t: 'rows.set', sheet: 's1', rows: { 2: { h: 30 } } },
            { t: 'cols.set', sheet: 's1', cols: { 4: { w: 50 } } },
            { t: 'merges.add', sheet: 's1', rects: [{ r0: 2, r1: 3, c0: 1, c1: 2 }] }
        );

    it('rows.insert shifts cells, row properties, merges and the row count', () => {
        const s = sheetJson(after(base(), { t: 'rows.insert', sheet: 's1', at: 2, n: 2 }));
        expect(Object.keys(s.cells as object)).toEqual(['0', '4', '6']);
        expect(s.rows).toEqual({ 4: { h: 30 } });
        expect(s.merges).toEqual([{ r0: 4, r1: 5, c0: 1, c1: 2 }]);
        expect(s.rowCount).toBe(8);
        expect(s.colCount).toBe(5);
    });

    it('rows.remove deletes what was in the rows', () => {
        const s = sheetJson(after(base(), { t: 'rows.remove', sheet: 's1', at: 2, n: 1 }));
        expect(s.cells).toEqual({ 0: { 0: { c: v('a') } }, 3: { 4: { c: v('c') } } });
        expect(s.rows).toEqual({});
        expect(s.merges).toEqual([]); // top anchor row removed
        expect(s.rowCount).toBe(5);
    });

    it('cols.insert / cols.remove work on the other axis', () => {
        const ins = sheetJson(after(base(), { t: 'cols.insert', sheet: 's1', at: 2, n: 1 }));
        expect(ins.cells).toEqual({ 0: { 0: { c: v('a') } }, 2: { 1: { c: v('b') } }, 4: { 5: { c: v('c') } } });
        expect(ins.cols).toEqual({ 5: { w: 50 } });
        expect(ins.merges).toEqual([{ r0: 2, r1: 3, c0: 1, c1: 3 }]);
        expect(ins.colCount).toBe(6);
        const rem = sheetJson(after(base(), { t: 'cols.remove', sheet: 's1', at: 0, n: 1 }));
        expect(rem.cells).toEqual({ 2: { 0: { c: v('b') } }, 4: { 3: { c: v('c') } } });
        expect(rem.merges).toEqual([{ r0: 2, r1: 3, c0: 0, c1: 1 }]);
        expect(rem.colCount).toBe(4);
    });

    it('rows.move carries cells, properties and whole merges', () => {
        const s = sheetJson(after(base(), { t: 'rows.move', sheet: 's1', from: 2, n: 2, to: 0 }));
        expect(s.cells).toEqual({ 0: { 1: { c: v('b') } }, 2: { 0: { c: v('a') } }, 4: { 4: { c: v('c') } } });
        expect(s.rows).toEqual({ 0: { h: 30 } });
        expect(s.merges).toEqual([{ r0: 0, r1: 1, c0: 1, c1: 2 }]);
        expect(s.rowCount).toBe(6);
    });

    it('a move that tears a merge apart destroys it', () => {
        const s = sheetJson(after(base(), { t: 'rows.move', sheet: 's1', from: 3, n: 1, to: 6 }));
        expect(s.merges).toEqual([]);
    });

    it('a merge reduced to one cell is dropped', () => {
        const b = after(book(), { t: 'merges.add', sheet: 's1', rects: [{ r0: 1, r1: 3, c0: 0, c1: 0 }] }, { t: 'rows.remove', sheet: 's1', at: 2, n: 1 });
        expect(sheetJson(b).merges).toEqual([{ r0: 1, r1: 2, c0: 0, c1: 0 }]);
        const single = after(book(), { t: 'merges.add', sheet: 's1', rects: [{ r0: 1, r1: 1, c0: 0, c1: 2 }] }, { t: 'cols.move', sheet: 's1', from: 1, n: 1, to: 5 });
        expect(sheetJson(single).merges).toEqual([{ r0: 1, r1: 1, c0: 0, c1: 1 }]);
    });
});

describe('merges (02 §4.6)', () => {
    it('merges.add replaces whatever it overlaps and keeps the list sorted', () => {
        const b = after(
            book(),
            { t: 'merges.add', sheet: 's1', rects: [{ r0: 3, r1: 4, c0: 0, c1: 1 }, { r0: 0, r1: 1, c0: 0, c1: 1 }] },
            { t: 'merges.add', sheet: 's1', rects: [{ r0: 1, r1: 2, c0: 1, c1: 2 }, { r0: 5, r1: 5, c0: 0, c1: 0 }] }
        );
        expect(sheetJson(b).merges).toEqual([{ r0: 1, r1: 2, c0: 1, c1: 2 }, { r0: 3, r1: 4, c0: 0, c1: 1 }]);
    });

    it('R7T-B3 / 02 §4.6: rectangles of one merges.add are applied in order, a later one removing an earlier one it meets (B62, B63)', () => {
        // such an operation does not pass precheck; applyOp still has this meaning (02 §4.6)
        const add = (...rects: [number, number, number, number][]): Op => ({ t: 'merges.add', sheet: 's1', rects: rects.map(([r0, r1, c0, c1]) => ({ r0, r1, c0, c1 })) });
        const merges = (op: Op) => sheetJson(after(book(1, 20, 20), op)).merges;
        expect(merges(add([0, 1, 0, 1], [1, 2, 1, 2]))).toEqual([{ r0: 1, r1: 2, c0: 1, c1: 2 }]);
        expect(merges(add([1, 2, 1, 2], [0, 1, 0, 1]))).toEqual([{ r0: 0, r1: 1, c0: 0, c1: 1 }]);
        // three in a chain, each meeting the next: only the last is left
        expect(merges(add([0, 1, 0, 1], [1, 2, 1, 2], [2, 3, 2, 3]))).toEqual([{ r0: 2, r1: 3, c0: 2, c1: 3 }]);
        // the first and the third meet, the second meets neither: the second and the third are left
        expect(merges(add([0, 1, 0, 1], [5, 6, 5, 6], [1, 2, 0, 1]))).toEqual([{ r0: 1, r1: 2, c0: 0, c1: 1 }, { r0: 5, r1: 6, c0: 5, c1: 6 }]);
    });

    it('merges.remove only removes an exactly matching rectangle', () => {
        const start = after(book(), { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] });
        expect(sheetJson(after(start, { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }] })).merges).toHaveLength(1);
        expect(sheetJson(after(start, { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] })).merges).toHaveLength(0);
    });

    it('merges.remove finds its rectangles in the sorted list: first, last, middle, several, absent and repeated ones (R3T-3)', () => {
        // 0-1x0-1, 0-0x3-4, 2-3x0-0, 2-2x2-4, 4-5x1-3: sorted by r0, c0, r1, c1
        const all = [{ r0: 0, r1: 1, c0: 0, c1: 1 }, { r0: 0, r1: 0, c0: 3, c1: 4 }, { r0: 2, r1: 3, c0: 0, c1: 0 }, { r0: 2, r1: 2, c0: 2, c1: 4 }, { r0: 4, r1: 5, c0: 1, c1: 3 }];
        const start = after(book(1, 6, 5), { t: 'merges.add', sheet: 's1', rects: [all[3]!, all[0]!, all[4]!, all[2]!, all[1]!] });
        expect(sheetJson(start).merges).toEqual(all);
        const rm = (...k: number[]): Op => ({ t: 'merges.remove', sheet: 's1', rects: k.map((i) => all[i]!) });
        const left = (op: Op): unknown => sheetJson(after(start, op)).merges;
        expect(left(rm(0))).toEqual([all[1], all[2], all[3], all[4]]);
        expect(left(rm(4))).toEqual([all[0], all[1], all[2], all[3]]);
        expect(left(rm(2))).toEqual([all[0], all[1], all[3], all[4]]);
        expect(left(rm(3, 0, 4))).toEqual([all[1], all[2]]);
        expect(left(rm(4, 3, 2, 1, 0))).toEqual([]);
        // what precheck turns down still applies totally (REQ-M3): an absent rectangle is skipped, a repeated one removes once
        const absent = { r0: 0, r1: 1, c0: 0, c1: 2 };
        expect(precheck(start, { t: 'merges.remove', sheet: 's1', rects: [all[1]!, absent] })).toBe('merge does not exist');
        expect(left({ t: 'merges.remove', sheet: 's1', rects: [all[1]!, absent] })).toEqual([all[0], all[2], all[3], all[4]]);
        expect(precheck(start, rm(2, 1, 2))).toBe('duplicate merge in one op');
        expect(left(rm(2, 1, 2))).toEqual([all[0], all[3], all[4]]);
        // a rectangle that sorts between two merges, before the first and after the last
        for (const r of [{ r0: 1, r1: 1, c0: 0, c1: 1 }, { r0: 0, r1: 0, c0: 0, c1: 0 }, { r0: 5, r1: 5, c0: 3, c1: 4 }]) {
            expect(precheck(start, { t: 'merges.remove', sheet: 's1', rects: [r] })).toBe('merge does not exist');
            expect(left({ t: 'merges.remove', sheet: 's1', rects: [r] })).toEqual(all);
        }
    });
});

describe('sheets and properties (02 §4.7 to §4.9)', () => {
    it('sheet.insert builds the sheet from raw worksheet data and clamps the index (REQ-M16)', () => {
        const b = after(book(2), {
            t: 'sheet.insert',
            sheet: 'n1',
            index: 99,
            raw: { name: 'New', rowCount: 3, columnCount: 2, cellData: { 0: { 1: { v: 5, t: 2, s: { bl: 1, bd: { t: { s: 1 } } } } } } },
        });
        expect(b.order).toEqual(['s1', 's2', 'n1']);
        const s = sheetJson(b, 'n1');
        expect(s.rowCount).toBe(3);
        expect((s.props as JsonObject).name).toBe('New');
        expect(s.cells).toEqual({ 0: { 1: { c: { v: 5, t: 2 }, s: { bl: 1, 'bd.t': { s: 1 } } } } });
    });

    it('sheet.insert of an existing id is ignored', () => {
        const b = book(1);
        const before = digestBook(b);
        applyOp(b, { t: 'sheet.insert', sheet: 's1', index: 0, raw: { name: 'Other' } });
        expect(digestBook(b)).toBe(before);
    });

    it('sheet.remove, sheet.move, sheet.set, book.set (REQ-M17, REQ-M18, REQ-M19)', () => {
        const b = after(
            book(3),
            { t: 'sheet.move', sheet: 's1', to: 2 },
            { t: 'sheet.remove', sheet: 's2', index: 0 },
            { t: 'sheet.set', sheet: 's3', props: { name: 'Renamed', tabColor: null } },
            { t: 'book.set', props: { name: 'Budget' } }
        );
        expect(b.order).toEqual(['s3', 's1']);
        expect((sheetJson(b, 's3').props as JsonObject).name).toBe('Renamed');
        expect('tabColor' in (sheetJson(b, 's3').props as JsonObject)).toBe(false);
        expect(b.props).toEqual({ name: 'Budget' });
    });
});

describe('sheet.remove / sheet.move / sheet.set / book.set in detail', () => {
    const chain = (sheet: string): Op => ({ t: 'opaque', family: 'cf', sheet, muts: [{ id: 'm', params: 1 }] });

    it('REQ-M17: sheet.remove takes the sheet, its place in the order and its chains, whatever index it names', () => {
        const b = after(book(3), chain('s2'), chain('s3'), { t: 'exclusive', sheet: 's2', muts: [{ id: 'm', params: 1 }] });
        applyOp(b, { t: 'sheet.remove', sheet: 's2', index: 0 }); // s2 is at 1: the index plays no part in applying
        expect(b.order).toEqual(['s1', 's3']);
        expect(b.sheets.has('s2')).toBe(false);
        expect([...b.opaque.keys()]).toEqual(['cf@s3']);
        const before = digestBook(b);
        applyOp(b, { t: 'sheet.remove', sheet: 's2', index: 0 });
        expect(digestBook(b)).toBe(before);
    });

    it('REQ-M18: sheet.move puts the sheet at `to`, counted after taking it out, and clamps', () => {
        const b = book(4);
        applyOp(b, { t: 'sheet.move', sheet: 's1', to: 2 });
        expect(b.order).toEqual(['s2', 's3', 's1', 's4']);
        applyOp(b, { t: 'sheet.move', sheet: 's4', to: 0 });
        expect(b.order).toEqual(['s4', 's2', 's3', 's1']);
        applyOp(b, { t: 'sheet.move', sheet: 's2', to: 99 });
        expect(b.order).toEqual(['s4', 's3', 's1', 's2']);
        applyOp(b, { t: 'sheet.move', sheet: 's2', to: 3 }); // already there
        expect(b.order).toEqual(['s4', 's3', 's1', 's2']);
        applyOp(b, { t: 'sheet.move', sheet: 'nope', to: 0 });
        expect(b.order).toEqual(['s4', 's3', 's1', 's2']);
        expect(b.sheets.size).toBe(4);
    });

    it('REQ-M19: sheet.set and book.set patch key by key; a patch that removes everything leaves {}', () => {
        // some of these patches are not well formed (a name cannot be deleted): applying is total (REQ-M3)
        const b = after(book(2), { t: 'book.set', props: { name: 'Budget', locale: 'enUS' } }, { t: 'book.set', props: { locale: null } });
        expect(b.props).toEqual({ name: 'Budget' });
        applyOp(b, { t: 'book.set', props: { name: null } });
        expect(b.props).toEqual({});
        const keys = Object.keys(b.sheets.get('s1')!.props);
        expect(keys.length).toBeGreaterThan(1);
        const other = canon(sheetToJson(b.sheets.get('s2')!));
        applyOp(b, { t: 'sheet.set', sheet: 's1', props: { tabColor: '#f00' } });
        expect(b.sheets.get('s1')!.props).toMatchObject({ name: 'Tab1', tabColor: '#f00' });
        applyOp(b, { t: 'sheet.set', sheet: 's1', props: Object.fromEntries([...keys, 'tabColor'].map((k) => [k, null])) });
        expect(b.sheets.get('s1')!.props).toEqual({});
        expect(canon(sheetToJson(b.sheets.get('s2')!))).toBe(other);
    });
});

describe('opaque / exclusive (02 §4.10, REQ-M20)', () => {
    const op = (n: number, sheet?: string): Op => ({ t: 'opaque', family: 'cf', ...(sheet ? { sheet } : {}), muts: [{ id: 'm', params: n }] });

    it('the chain value is hashStr of the previous value, "|" and the canonical mutations (spec example)', () => {
        const first: Op = { t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'm', params: { b: 1, a: 2 } }] };
        const b = after(book(1), first);
        expect(b.opaque.get('cf@s1')).toBe(hashStr('|[{"id":"m","params":{"a":2,"b":1}}]'));
        expect(b.opaque.get('cf@s1')).toBe('0785872df412f6ea');
        applyOp(b, op(7, 's1'));
        expect(b.opaque.get('cf@s1')).toBe(hashStr('0785872df412f6ea|[{"id":"m","params":7}]'));
        applyOp(b, { t: 'exclusive', muts: [{ id: 'x', params: null }] });
        expect(b.opaque.get('!*')).toBe(hashStr('|[{"id":"x","params":null}]'));
        // nothing else of the state takes part: the same operations on a different book give the same chain
        const elsewhere = after(book(3, 9, 9), setCell(1, 1, { c: v(1) }), { t: 'rows.insert', sheet: 's1', at: 0, n: 2 }, first);
        expect(elsewhere.opaque.get('cf@s1')).toBe('0785872df412f6ea');
    });

    it('keeps one fingerprint chain per family and scope, sensitive to order', () => {
        const ab = after(book(2), op(1, 's1'), op(2, 's1'));
        const ba = after(book(2), op(2, 's1'), op(1, 's1'));
        expect(ab.opaque.get('cf@s1')).not.toBe(ba.opaque.get('cf@s1'));
        const other = after(book(2), op(1, 's1'), op(2, 's2'), op(3));
        expect([...other.opaque.keys()].sort()).toEqual(['cf*', 'cf@s1', 'cf@s2']);
    });

    it('chain keys stay unambiguous for odd sheet ids (R1T-15)', () => {
        const b = book(1);
        for (const id of ['*', 'a@b', 'b', '!x']) applyOp(b, { t: 'sheet.insert', sheet: id, index: 0, raw: { name: `n${id}` } });
        for (const id of ['*', 'a@b', 'b', '!x']) applyOp(b, op(1, id));
        applyOp(b, op(1));
        applyOp(b, { t: 'exclusive', muts: [{ id: 'm', params: 1 }] });
        applyOp(b, { t: 'exclusive', sheet: '*', muts: [{ id: 'm', params: 1 }] });
        expect(b.opaque.size).toBe(7);
        applyOp(b, { t: 'sheet.remove', sheet: 'b', index: b.order.indexOf('b') });
        expect([...b.opaque.keys()].sort()).toEqual(['!*', '!@*', 'cf*', 'cf@!x', 'cf@*', 'cf@a@b']);
        applyOp(b, { t: 'sheet.remove', sheet: '*', index: b.order.indexOf('*') });
        expect([...b.opaque.keys()].sort()).toEqual(['!*', 'cf*', 'cf@!x', 'cf@a@b']);
    });

    it('removing a sheet drops the chains scoped to it', () => {
        const b = after(book(2), op(1, 's1'), op(1, 's2'), { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: 1 }] }, { t: 'sheet.remove', sheet: 's1', index: 0 });
        expect([...b.opaque.keys()]).toEqual(['cf@s2']);
    });
});

describe('totality and representation (REQ-M3, REQ-M7, REQ-M8, REQ-M9)', () => {
    it('REQ-M3: ignores operations on a sheet that does not exist', () => {
        const b = book(1);
        const before = digestBook(b);
        const ops: Op[] = [
            setCell(0, 0, { c: v(1) }, 'nope'),
            { t: 'rows.set', sheet: 'nope', rows: { 0: { h: 1 } } },
            { t: 'cols.set', sheet: 'nope', cols: { 0: { w: 1 } } },
            { t: 'merges.add', sheet: 'nope', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }] },
            { t: 'merges.remove', sheet: 'nope', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }] },
            { t: 'rows.insert', sheet: 'nope', at: 0, n: 1 },
            { t: 'cols.remove', sheet: 'nope', at: 0, n: 1 },
            { t: 'rows.move', sheet: 'nope', from: 0, n: 1, to: 2 },
            { t: 'sheet.remove', sheet: 'nope', index: 0 },
            { t: 'sheet.move', sheet: 'nope', to: 0 },
            { t: 'sheet.set', sheet: 'nope', props: { name: 'x' } },
            { t: 'opaque', family: 'cf', sheet: 'nope', muts: [{ id: 'm', params: 1 }] },
            { t: 'exclusive', sheet: 'nope', muts: [{ id: 'm', params: 1 }] },
        ];
        for (const o of ops) applyOp(b, o);
        expect(digestBook(b)).toBe(before);
    });

    it('REQ-M3: applying a well-formed operation never throws, whatever the state', () => {
        const rng = seeded(11);
        let count = 0;
        for (let i = 0; i < 3000; i++) {
            const op = genOp(rng, genBook(rng)); // made for one state
            if (!op) continue;
            expect(validateOp(op, { families: new Set(['cf', 'dv']) })).toBe(null);
            const other = genBook(rng); // applied to another, without any precheck
            expect(() => applyOp(other, op), JSON.stringify(op)).not.toThrow();
            count++;
        }
        expect(count).toBeGreaterThan(2000);
    });

    it('REQ-M3: does not throw on out-of-range operations', () => {
        const b = book(1, 2, 2);
        expect(() => {
            applyOp(b, { t: 'rows.remove', sheet: 's1', at: 0, n: 50 });
            applyOp(b, { t: 'cols.move', sheet: 's1', from: 10, n: 5, to: 0 });
            applyOp(b, setCell(1000, 1000, { c: v(1) }));
        }).not.toThrow();
        expect(b.sheets.get('s1')!.rowCount).toBe(0);
    });

    it('REQ-M2: hashStr is the two 32-bit sums of the spec over UTF-16 code units, 16 hex digits', () => {
        // the values were computed from the definition in 02 §1.2 by an independent program
        expect(hashStr('')).toBe('811c9dc501000193');
        expect(hashStr('a')).toBe('e40c292cf884ddf5');
        expect(hashStr('abc')).toBe('1a47e90b5ae28658');
        expect(hashStr('\u8868\u683C')).toBe('44bdfd716a2c9ce7');
        expect(hashStr('\u{1F600}')).toBe('cb31c4b8327d20fa'); // a surrogate pair counts as two code units
        expect(hashStr('\u{1F600}')).toBe(hashStr('\uD83D\uDE00'));
    });

    it('REQ-M7: the JSON form lists sheets and chains by id, cells by number, merges in order, whatever the order of arrival', () => {
        const b = book(1, 30, 30);
        for (const id of ['zz', 'a', 'M']) applyOp(b, { t: 'sheet.insert', sheet: id, index: 0, raw: sheetRaw(id) });
        const ops: Op[] = [
            setCell(10, 10, { c: v(1) }),
            setCell(10, 2, { c: v(2) }),
            setCell(2, 11, { c: v(3) }),
            { t: 'rows.set', sheet: 's1', rows: { 10: { h: 30 } } },
            { t: 'rows.set', sheet: 's1', rows: { 9: { h: 30 } } },
            { t: 'merges.add', sheet: 's1', rects: [{ r0: 20, r1: 21, c0: 0, c1: 0 }, { r0: 5, r1: 6, c0: 3, c1: 3 }, { r0: 5, r1: 6, c0: 0, c1: 0 }] },
            { t: 'opaque', family: 'dv', sheet: 'zz', muts: [{ id: 'm', params: 1 }] },
            { t: 'opaque', family: 'cf', sheet: 'a', muts: [{ id: 'm', params: 1 }] },
            { t: 'opaque', family: 'cf', muts: [{ id: 'm', params: 1 }] },
        ];
        const j = bookToJson(after(b, ...ops));
        expect(Object.keys(j)).toEqual(['props', 'order', 'sheets', 'opaque']);
        expect(j.order).toEqual(['M', 'a', 'zz', 's1']);
        expect(Object.keys(j.sheets as JsonObject)).toEqual(['M', 'a', 's1', 'zz']); // by code unit, not by position
        expect(Object.keys(j.opaque as JsonObject)).toEqual(['cf*', 'cf@a', 'dv@zz']);
        const s = sheetJson(after(b, ...ops));
        expect(Object.keys(s)).toEqual(['props', 'rowCount', 'colCount', 'cells', 'rows', 'cols', 'merges']);
        expect(Object.keys(s.cells as JsonObject)).toEqual(['2', '10']);
        expect(Object.keys((s.cells as JsonObject)['10'] as JsonObject)).toEqual(['2', '10']);
        expect(Object.keys(s.rows as JsonObject)).toEqual(['9', '10']);
        expect(s.merges).toEqual([{ r0: 5, r1: 6, c0: 0, c1: 0 }, { r0: 5, r1: 6, c0: 3, c1: 3 }, { r0: 20, r1: 21, c0: 0, c1: 0 }]);
        // two states are equal exactly when this form is: the same operations in another order of independent steps
        const again = bookToJson(after(b, ...[...ops].reverse()));
        expect(JSON.stringify(again)).toBe(JSON.stringify(j));
    });

    it('REQ-M8: the digest is the hash of the canonical JSON form, and sees the order of sheets and the chains', () => {
        const b = after(book(3), setCell(0, 0, { c: v(1) }));
        expect(digestBook(b)).toBe(hashStr(canon(bookToJson(b))));
        expect(digestSheet(b.sheets.get('s1')!)).toBe(hashStr(canon(sheetToJson(b.sheets.get('s1')!))));
        expect(digestSheet(b.sheets.get('s1')!)).not.toBe(digestSheet(b.sheets.get('s2')!));
        const moved = after(b, { t: 'sheet.move', sheet: 's1', to: 2 });
        expect(digestBook(moved)).not.toBe(digestBook(b));
        const chained = after(b, { t: 'opaque', family: 'cf', muts: [{ id: 'm', params: 1 }] });
        expect(digestBook(chained)).not.toBe(digestBook(b));
        expect(digestBook(after(b, { t: 'book.set', props: { name: 'x' } }))).not.toBe(digestBook(b));
        expect(digestBook(cloneBook(b))).toBe(digestBook(b));
    });

    it('REQ-M9: reading JSON back fills in what is missing, converts keys and ids, sorts merges and checks nothing', () => {
        const empty = bookFromJson({});
        expect(empty.props).toEqual({});
        expect(empty.order).toEqual([]);
        expect(empty.sheets.size).toBe(0);
        expect(empty.opaque.size).toBe(0);
        const bare = sheetFromJson({});
        expect([bare.props, bare.rowCount, bare.colCount, bare.cells.size, bare.rows.size, bare.cols.size, bare.merges]).toEqual([{}, 0, 0, 0, 0, 0, []]);
        const odd = bookFromJson({
            order: [1, 's'],
            sheets: { 1: { rowCount: 2, colCount: 2, cells: { '01': { 1: { c: { v: 1, t: 2 } } } }, merges: [{ r0: 9, r1: 9, c0: 0, c1: 0 }, { r0: 0, r1: 5, c0: 0, c1: 0 }] } },
            opaque: { 'cf*': 5 },
        } as never);
        expect(odd.order).toEqual(['1', 's']); // String(): no check that "s" exists
        expect(odd.opaque.get('cf*')).toBe('5');
        const one = odd.sheets.get('1')!;
        expect([...one.cells.keys()]).toEqual([1]); // Number("01")
        expect(one.merges).toEqual([{ r0: 0, r1: 5, c0: 0, c1: 0 }, { r0: 9, r1: 9, c0: 0, c1: 0 }]); // sorted, though neither is legal here
    });

    it('REQ-M9: round-trips through JSON and clones deeply', () => {
        const b = after(book(2), setCell(1, 1, { c: v(1), s: { bl: 1 } }), { t: 'merges.add', sheet: 's2', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }] }, { t: 'opaque', family: 'cf', muts: [{ id: 'm', params: 1 }] });
        const json = bookToJson(b);
        expect(canon(bookToJson(bookFromJson(JSON.parse(JSON.stringify(json)))))).toBe(canon(json));
        const copy = cloneBook(b);
        applyOp(copy, setCell(1, 1, { c: null, s: { bl: null } }));
        expect(canon(bookToJson(b))).toBe(canon(json));
        expect(applied(b, []).order).toEqual(b.order);
    });
});

describe('sheet ids that are property names of Object.prototype (R2T-3, REQ-M39)', () => {
    it('stay own properties in the plain JSON form: digests, snapshots and round trips see them', () => {
        for (const id of ['__proto__', 'constructor', 'toString']) {
            const b = book(1);
            b.sheets.set(id, extractSheet({ name: 'P', rowCount: 3, columnCount: 3 }));
            b.order.push(id);
            const op = (n: number): Op => ({ t: 'opaque', family: 'cf', sheet: id, muts: [{ id: 'm', params: n }] });
            const x = after(b, setCell(0, 0, { c: v(1) }, id), op(1));
            const y = after(b, setCell(0, 0, { c: v(2) }, id), op(1));
            expect(digestBook(x), id).not.toBe(digestBook(y));
            const j = bookToJson(x);
            expect(Object.keys(j.sheets as JsonObject)).toContain(id);
            expect(Object.keys(j.opaque as JsonObject)).toContain(`cf@${id}`);
            const back = bookFromJson(JSON.parse(JSON.stringify(j)));
            expect(back.order).toEqual(['s1', id]);
            expect(back.sheets.has(id)).toBe(true);
            expect(canon(bookToJson(back))).toBe(canon(j));
            expect(Object.getPrototypeOf(j.sheets)).toBe(Object.prototype);
        }
    });
});

describe('canon (REQ-M1, R2T-13)', () => {
    it('sorts keys by UTF-16 code units, not by code points, and writes -0 as 0', () => {
        // U+1F600 is the pair D83D DE00, which comes before U+E000 by code units and after it by code points
        expect(canon({ '\uE000': 1, '\u{1F600}': 2, b: 3, a: 4 })).toBe('{"a":4,"b":3,"\u{1F600}":2,"\uE000":1}');
        expect(canon({ y: [-0, 1e21] })).toBe('{"y":[0,1e+21]}');
        expect(canon(undefined)).toBe('null');
    });
});

/** Killers of mutants that survived the whole unit project in the round-5 OT review (R5T-B5, `r5b-killers.test.ts`). */
describe('the helpers of 02 §1 and the deep copies, as the text states them (REQ-M1, R5T-B5)', () => {
    it('R5T-B5 / REQ-M1: canon skips a member whose value is undefined, so it writes what a JSON round trip gives', () => {
        const x = { a: undefined, b: 1, c: { d: undefined } } as unknown as JsonObject;
        expect(canon(x)).toBe('{"b":1,"c":{}}');
        expect(canon(x)).toBe(canon(JSON.parse(JSON.stringify(x)) as JsonObject));
        expect(canon({ a: undefined } as unknown as JsonObject)).toBe('{}');
    });

    it('R5T-B5 / REQ-M1: jsonEqual is equality of canon, so objects equal by value are equal whatever their key order; undefined equals only undefined', () => {
        expect(jsonEqual({ a: [1, { b: 2 }], c: 'x' }, { c: 'x', a: [1, { b: 2 }] })).toBe(true);
        expect(jsonEqual([{ a: 1 }], [{ a: 1 }])).toBe(true);
        expect(jsonEqual({ a: 1 }, { a: 2 })).toBe(false);
        expect(jsonEqual({ a: 1 }, [1])).toBe(false);
        expect(jsonEqual(undefined, null)).toBe(false);
        expect(jsonEqual(undefined, undefined)).toBe(true);
    });

    it('R5T-B5 / 02 notation: the deep copy (cloneJson) leaves out the members whose value is undefined, under index keys and under names', () => {
        expect(Object.keys(cloneJson({ 5: undefined, 7: 1 } as unknown as JsonObject))).toEqual(['7']);
        expect(Object.keys(cloneJson({ a: undefined, b: 1 } as unknown as JsonObject))).toEqual(['b']);
        expect(Object.keys((cloneJson({ x: [{ 0: undefined, 1: 2, n: undefined }] } as unknown as JsonObject).x as JsonObject[])[0]!)).toEqual(['1']);
    });

    it('R5T-B5 / REQ-M41: compact keeps what an array holds as cleanJson keeps it, null members and empty objects included', () => {
        expect(compact([{ a: null, b: {} }, null, [{ c: null }]])).toEqual([{ a: null, b: {} }, null, [{ c: null }]]);
        expect(compact({ k: [{ a: null }], n: null, e: {} })).toEqual({ k: [{ a: null }] });
        expect(compact({ k: { a: null } })).toBe(undefined);
    });

    it('R5T-B5 / 02 §4: cloneBook is a deep copy: the custom data of a cell, its content and style, the properties and the merges of the copy are its own', () => {
        const b = book(1, 5, 5);
        applyOp(b, setCell(0, 0, { c: { v: 1, t: 2, p: { body: { dataStream: 'a\r\n' } } }, s: { bg: { rgb: '#f00' } }, x: { k: { deep: [1] } } }));
        applyOp(b, { t: 'merges.add', sheet: 's1', rects: [{ r0: 1, r1: 2, c0: 0, c1: 1 }] });
        applyOp(b, { t: 'rows.set', sheet: 's1', rows: { 3: { h: 40, custom: { a: { b: 1 } } } } });
        const before = canon(bookToJson(b));
        const c = cloneBook(b);
        const s = c.sheets.get('s1')!;
        const cell = s.cells.get(0)!.get(0)!;
        ((cell.x as JsonObject).k as JsonObject).deep = 2;
        (((cell.c as JsonObject).p as JsonObject).body as JsonObject).dataStream = 'b\r\n';
        (cell.s!.bg as JsonObject).rgb = '#00f';
        s.merges[0]!.r0 = 0;
        s.merges.push({ r0: 4, r1: 4, c0: 0, c1: 1 });
        ((s.rows.get(3)!.custom as JsonObject).a as JsonObject).b = 2;
        s.props.name = 'changed';
        expect(canon(bookToJson(b))).toBe(before);
    });
});
