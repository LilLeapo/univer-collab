/** L1: format validation (02 §5) and semantic preconditions (02 §6). */
import type { JsonObject, Op } from '../src/index';
import { describe, expect, it } from 'vitest';
import { FAMILIES, genBook, genOp } from '../../testkit/src/gen';
import { seeded } from '../../testkit/src/rng';
import { cellCount, isSheetId, limitCheck, MAX_COLS, MAX_INDEX, MAX_ROWS, precheck, precheckOps, validateOp, validateOps } from '../src/index';
import { normalRaw, R2_BAD_OPS, R2_GOOD_OPS, RESERVED_IDS } from './cases';
import { after, book, own, setCell, v } from './helpers';

const families = new Set<string>(FAMILIES);

describe('validateOp', () => {
    it('accepts everything the generators produce, and survives a JSON round trip', () => {
        const rng = seeded(7);
        for (let i = 0; i < 3000; i++) {
            const b = genBook(rng);
            const op = genOp(rng, b);
            if (!op) continue;
            expect(validateOp(op, { families }), JSON.stringify(op)).toBe(null);
            expect(validateOp(JSON.parse(JSON.stringify(op)), { families })).toBe(null);
        }
    });

    const bad: [string, unknown][] = [
        ['not an object', 5],
        ['null', null],
        ['array', []],
        ['missing type', { sheet: 's' }],
        ['unknown type', { t: 'cells.nuke', sheet: 's' }],
        ['unknown field', { t: 'rows.insert', sheet: 's', at: 0, n: 1, extra: 1 }],
        ['empty sheet id', { t: 'rows.insert', sheet: '', at: 0, n: 1 }],
        ['long sheet id', { t: 'rows.insert', sheet: 'x'.repeat(129), at: 0, n: 1 }],
        ['numeric sheet id', { t: 'rows.insert', sheet: 5, at: 0, n: 1 }],
        ['negative index', { t: 'rows.insert', sheet: 's', at: -1, n: 1 }],
        ['fractional index', { t: 'rows.insert', sheet: 's', at: 1.5, n: 1 }],
        ['zero count', { t: 'rows.remove', sheet: 's', at: 0, n: 0 }],
        ['huge index', { t: 'rows.insert', sheet: 's', at: MAX_INDEX + 1, n: 1 }],
        ['overflowing range', { t: 'rows.remove', sheet: 's', at: MAX_INDEX, n: 5 }],
        ['string index', { t: 'rows.insert', sheet: 's', at: '0', n: 1 }],
        ['NaN', { t: 'rows.insert', sheet: 's', at: Number.NaN, n: 1 }],
        ['Infinity in payload', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { c: { v: Number.POSITIVE_INFINITY } } } } }],
        ['undefined in payload', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { c: { v: undefined } } } } }],
        ['function in payload', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { c: { v: () => 1 } } } } }],
        ['class instance in payload', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { c: { v: new Date(0) } } } } }],
        ['empty cells', { t: 'cells.set', sheet: 's', cells: {} }],
        ['empty row', { t: 'cells.set', sheet: 's', cells: { 0: {} } }],
        ['empty cell patch', { t: 'cells.set', sheet: 's', cells: { 0: { 0: {} } } }],
        ['non-canonical row key', { t: 'cells.set', sheet: 's', cells: { '01': { 0: { c: null } } } }],
        ['negative row key', { t: 'cells.set', sheet: 's', cells: { '-1': { 0: { c: null } } } }],
        ['word as column key', { t: 'cells.set', sheet: 's', cells: { 0: { a: { c: null } } } }],
        ['exponent key', { t: 'cells.set', sheet: 's', cells: { '1e3': { 0: { c: null } } } }],
        ['unknown cell group', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { v: 1 } } } }],
        ['content not an object', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { c: 5 } } } }],
        ['empty style patch', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { s: {} } } } }],
        ['style patch null', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { s: null } } } }],
        ['empty style key', { t: 'cells.set', sheet: 's', cells: { 0: { 0: { s: { '': 1 } } } } }],
        ['empty props patch', { t: 'sheet.set', sheet: 's', props: {} }],
        ['props not an object', { t: 'book.set', props: [] }],
        ['rect unordered', { t: 'merges.add', sheet: 's', rects: [{ r0: 2, r1: 1, c0: 0, c1: 0 }] }],
        ['rect extra field', { t: 'merges.add', sheet: 's', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0, rangeType: 1 }] }],
        ['rect missing field', { t: 'merges.remove', sheet: 's', rects: [{ r0: 0, r1: 1, c0: 0 }] }],
        ['no rects', { t: 'merges.add', sheet: 's', rects: [] }],
        ['single-cell merge (R1T-6)', { t: 'merges.add', sheet: 's', rects: [{ r0: 0, r1: 0, c0: 0, c1: 0 }] }],
        ['single-cell unmerge (R1T-6)', { t: 'merges.remove', sheet: 's', rects: [{ r0: 3, r1: 3, c0: 2, c1: 2 }] }],
        ['move onto itself (R1T-9)', { t: 'rows.move', sheet: 's', from: 2, n: 2, to: 2 }],
        ['move into its own block (R1T-9)', { t: 'rows.move', sheet: 's', from: 1, n: 2, to: 2 }],
        ['move to its own end (R1T-9)', { t: 'cols.move', sheet: 's', from: 1, n: 2, to: 3 }],
        ['unknown row property', { t: 'rows.set', sheet: 's', rows: { 0: { height: 30 } } }],
        ['row height not a number', { t: 'rows.set', sheet: 's', rows: { 0: { h: '30' } } }],
        ['negative column width', { t: 'cols.set', sheet: 's', cols: { 0: { w: -1 } } }],
        ['row hidden flag out of range', { t: 'rows.set', sheet: 's', rows: { 0: { hd: 2 } } }],
        ['row style as an id string (R1T-12)', { t: 'rows.set', sheet: 's', rows: { 0: { s: 'AbC123' } } }],
        ['unknown sheet property', { t: 'sheet.set', sheet: 's', props: { zoomRatio: 2 } }],
        ['sheet property with an invalid value', { t: 'sheet.set', sheet: 's', props: { defaultRowHeight: 0 } }],
        ['empty sheet name', { t: 'sheet.set', sheet: 's', props: { name: '' } }],
        ['deleted sheet name', { t: 'sheet.set', sheet: 's', props: { name: null } }],
        ['deleted hidden flag', { t: 'sheet.set', sheet: 's', props: { hidden: null } }],
        ['malformed freeze', { t: 'sheet.set', sheet: 's', props: { freeze: { xSplit: 1 } } }],
        ['default style as an id string (R1T-12)', { t: 'sheet.set', sheet: 's', props: { defaultStyle: 'AbC123' } }],
        ['deleted workbook name', { t: 'book.set', props: { name: null } }],
        ['unknown workbook property', { t: 'book.set', props: { locale: 'zhCN' } }],
        ['move missing to', { t: 'rows.move', sheet: 's', from: 0, n: 1 }],
        ['sheet.insert without raw', { t: 'sheet.insert', sheet: 's', index: 0 }],
        ['sheet.insert raw array', { t: 'sheet.insert', sheet: 's', index: 0, raw: [] }],
        ['sheet.remove without index', { t: 'sheet.remove', sheet: 's' }],
        ['sheet.move negative', { t: 'sheet.move', sheet: 's', to: -1 }],
        ['opaque without muts', { t: 'opaque', family: 'cf' }],
        ['opaque empty muts', { t: 'opaque', family: 'cf', muts: [] }],
        ['opaque unregistered family', { t: 'opaque', family: 'nope', muts: [{ id: 'm', params: 1 }] }],
        ['opaque reserved character', { t: 'opaque', family: 'a@b', muts: [{ id: 'm', params: 1 }] }],
        ['mutation without id', { t: 'exclusive', muts: [{ params: 1 }] }],
        ['mutation without params', { t: 'exclusive', muts: [{ id: 'm' }] }],
        ['mutation extra field', { t: 'exclusive', muts: [{ id: 'm', params: 1, options: {} }] }],
        ['exclusive bad sheet', { t: 'exclusive', sheet: '', muts: [{ id: 'm', params: 1 }] }],
    ];
    for (const [name, op] of bad) {
        it(`rejects: ${name}`, () => {
            expect(validateOp(op, { families })).toBeTypeOf('string');
        });
    }

    // R2: everything validateOp (and precheck) accept must be stored by Univer unchanged, and keep the model valid
    // (REQ-M6, REQ-M27, REQ-M28, REQ-M35, REQ-M38, REQ-M39)
    for (const [name, op] of R2_BAD_OPS) {
        it(`rejects (REQ-M38): ${name}`, () => {
            expect(validateOp(op, { families }), JSON.stringify(op).slice(0, 300)).toBeTypeOf('string');
        });
    }
    for (const [name, op] of R2_GOOD_OPS) {
        it(`accepts: ${name}`, () => {
            expect(validateOp(op, { families })).toBe(null);
        });
    }

    it('REQ-M26: the general checks come first, in this order, with these messages', () => {
        expect(validateOp(5)).toBe('op must be an object');
        expect(validateOp(null)).toBe('op must be an object');
        expect(validateOp([])).toBe('op must be an object');
        const notJson = 'op must be plain JSON with finite numbers and bounded depth';
        expect(validateOp({ t: 5, x: Number.NaN })).toBe(notJson); // before the type of `t` is looked at
        expect(validateOp({ t: 'book.set', props: { name: undefined } })).toBe(notJson);
        expect(validateOp({ t: 'book.set', props: { name: new Date(0) } })).toBe(notJson);
        expect(validateOp(JSON.parse('{"t":"book.set","props":{"__proto__":{"x":1}}}'))).toBe(notJson);
        expect(validateOp(Object.assign(Object.create(null), { t: 'book.set', props: { name: 'x' } }))).toBe(null); // no prototype is plain too
        expect(validateOp({ sheet: 's' })).toBe('op.t must be a string');
        expect(validateOp({ t: 5 })).toBe('op.t must be a string');
        expect(validateOp({ t: 'cells.nuke', sheet: 's' })).toBe('unknown op type "cells.nuke"');
        // depth: the operation is at 0, every array element and object member one deeper; 64 is the deepest allowed
        const nested = (levels: number): unknown => {
            let x: unknown = 1;
            for (let i = 0; i < levels; i++) x = [x];
            return x;
        };
        const withParams = (params: unknown) => ({ t: 'exclusive', muts: [{ id: 'm', params }] });
        expect(validateOp(withParams(nested(61)))).toBe(null); // `params` is at depth 3, the innermost value at 64
        expect(validateOp(withParams(nested(62)))).toBe(notJson);
    });

    it('REQ-M26: rejects prototype pollution keys and excessive nesting without throwing', () => {
        const polluted = JSON.parse('{"t":"sheet.set","sheet":"s","props":{"__proto__":{"x":1}}}');
        expect(validateOp(polluted)).toBeTypeOf('string');
        let deep: unknown = 1;
        for (let i = 0; i < 200; i++) deep = { k: deep };
        expect(validateOp({ t: 'book.set', props: { name: deep } })).toBeTypeOf('string');
        let veryDeep: unknown = 1;
        for (let i = 0; i < 100000; i++) veryDeep = [veryDeep];
        expect(() => validateOp({ t: 'book.set', props: { name: veryDeep } })).not.toThrow();
    });

    it('REQ-M39: a sheet id has 1 to 128 code units and is none of the 13 property names of Object.prototype (R3T-7)', () => {
        expect(isSheetId('x'.repeat(128))).toBe(true);
        expect(isSheetId('x'.repeat(129))).toBe(false);
        expect(validateOp({ t: 'rows.insert', sheet: 'x'.repeat(128), at: 0, n: 1 })).toBe(null);
        expect(RESERVED_IDS).toHaveLength(13);
        for (const id of RESERVED_IDS) {
            expect(isSheetId(id), id).toBe(false);
            expect(validateOp({ t: 'sheet.set', sheet: id, props: { tabColor: '' } }), id).toMatch(/sheet must be/);
        }
        // every other own property name of Object.prototype is one of them
        expect(Object.getOwnPropertyNames(Object.prototype).filter((k) => isSheetId(k))).toEqual([]);
    });

    it('REQ-M29: validateOps reports the failing position', () => {
        expect(validateOps([setCell(0, 0, { c: v(1) }), { t: 'nope' }])).toMatch(/^ops\[1\]/);
        expect(validateOps('x')).toBeTypeOf('string');
        expect(validateOps([])).toBe(null);
    });

    it('REQ-M29: cellCount counts touched cells', () => {
        expect(cellCount({ t: 'cells.set', sheet: 's', cells: { 0: { 0: { c: null }, 1: { c: null } }, 4: { 2: { c: null } } } })).toBe(3);
        expect(cellCount({ t: 'rows.insert', sheet: 's', at: 0, n: 1 })).toBe(0);
    });
});

describe('precheck', () => {
    it('R7T-B3 / 02 §7: merges.add is checked against the existing merges before its rectangles against each other (B75)', () => {
        const b = after(book(1, 20, 20), { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] });
        // the first rectangle meets the existing merge, and the second meets the first: the first reason
        const both: Op = { t: 'merges.add', sheet: 's1', rects: [{ r0: 1, r1: 2, c0: 1, c1: 2 }, { r0: 2, r1: 3, c0: 2, c1: 3 }] };
        expect(precheck(b, both)).toBe('merge overlaps an existing merge');
        const own: Op = { t: 'merges.add', sheet: 's1', rects: [{ r0: 5, r1: 6, c0: 5, c1: 6 }, { r0: 6, r1: 7, c0: 6, c1: 7 }] };
        expect(precheck(b, own)).toBe('merges in one op overlap');
    });

    const S = () => after(book(2, 4, 3), { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] });
    const cases: [string, Op, boolean][] = [
        ['cell in range', setCell(3, 2, { c: v(1) }), true],
        ['cell row out of range', setCell(4, 0, { c: v(1) }), false],
        ['cell column out of range', setCell(0, 3, { c: v(1) }), false],
        ['missing sheet', setCell(0, 0, { c: v(1) }, 'zz'), false],
        ['row props out of range', { t: 'rows.set', sheet: 's1', rows: { 4: { h: 1 } } }, false],
        ['col props in range', { t: 'cols.set', sheet: 's1', cols: { 2: { w: 1 } } }, true],
        ['merge overlapping an existing one', { t: 'merges.add', sheet: 's1', rects: [{ r0: 1, r1: 2, c0: 1, c1: 2 }] }, false],
        ['merge of one cell', { t: 'merges.add', sheet: 's1', rects: [{ r0: 3, r1: 3, c0: 2, c1: 2 }] }, false],
        ['merge out of range', { t: 'merges.add', sheet: 's1', rects: [{ r0: 3, r1: 4, c0: 2, c1: 2 }] }, false],
        ['two merges overlapping each other', { t: 'merges.add', sheet: 's1', rects: [{ r0: 2, r1: 3, c0: 0, c1: 1 }, { r0: 3, r1: 3, c0: 1, c1: 2 }] }, false],
        ['disjoint merge', { t: 'merges.add', sheet: 's1', rects: [{ r0: 2, r1: 3, c0: 0, c1: 1 }] }, true],
        ['remove an existing merge', { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] }, true],
        ['remove a merge that is not there', { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }] }, false],
        ['remove the same merge twice', { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }, { r0: 0, r1: 1, c0: 0, c1: 1 }] }, false],
        ['insert at the end', { t: 'rows.insert', sheet: 's1', at: 4, n: 1 }, true],
        ['insert past the end', { t: 'rows.insert', sheet: 's1', at: 5, n: 1 }, false],
        ['remove up to the end', { t: 'cols.remove', sheet: 's1', at: 1, n: 2 }, true],
        ['remove past the end', { t: 'cols.remove', sheet: 's1', at: 2, n: 2 }, false],
        ['move within range', { t: 'rows.move', sheet: 's1', from: 2, n: 2, to: 0 }, true],
        ['move block past the end', { t: 'rows.move', sheet: 's1', from: 3, n: 2, to: 0 }, false],
        ['move target past the end', { t: 'cols.move', sheet: 's1', from: 0, n: 1, to: 4 }, false],
        ['new sheet', { t: 'sheet.insert', sheet: 'n1', index: 2, raw: normalRaw('n1') }, true],
        ['existing sheet id', { t: 'sheet.insert', sheet: 's1', index: 0, raw: normalRaw('s1') }, false],
        ['sheet index past the end', { t: 'sheet.insert', sheet: 'n1', index: 3, raw: normalRaw('n1') }, false],
        ['new sheet with a name in use', { t: 'sheet.insert', sheet: 'n1', index: 2, raw: normalRaw('n1', { name: 'Tab2' }) }, false],
        // INV-M4 without regard to case, as Univer's checkSheetName (R3T-6)
        ['new sheet with a name in use in other case (R3T-6)', { t: 'sheet.insert', sheet: 'n1', index: 2, raw: normalRaw('n1', { name: 'tAB2' }) }, false],
        ['rename to a name in use in other case (R3T-6)', { t: 'sheet.set', sheet: 's1', props: { name: 'TAB2' } }, false],
        ['rename a sheet to its own name in other case (R3T-6)', { t: 'sheet.set', sheet: 's1', props: { name: 'TAB1' } }, true],
        ['rename to a name that differs by more than case', { t: 'sheet.set', sheet: 's1', props: { name: 'Tab2 ' } }, true],
        ['remove with the right position', { t: 'sheet.remove', sheet: 's2', index: 1 }, true],
        ['remove with a stale position', { t: 'sheet.remove', sheet: 's2', index: 0 }, false],
        ['sheet move in range', { t: 'sheet.move', sheet: 's1', to: 1 }, true],
        ['sheet move out of range', { t: 'sheet.move', sheet: 's1', to: 2 }, false],
        ['workbook-wide plugin data', { t: 'opaque', family: 'cf', muts: [{ id: 'm', params: 1 }] }, true],
        ['plugin data on a missing sheet', { t: 'opaque', family: 'cf', sheet: 'zz', muts: [{ id: 'm', params: 1 }] }, false],
        ['book.set', { t: 'book.set', props: { name: 'x' } }, true],
    ];
    for (const [name, op, valid] of cases) {
        it(`${valid ? 'accepts' : 'rejects'}: ${name}`, () => {
            expect(precheck(S(), op) === null).toBe(valid);
        });
    }

    it('keeps one sheet visible', () => {
        const b = after(book(2), { t: 'sheet.set', sheet: 's2', props: { hidden: 1 } });
        expect(precheck(b, { t: 'sheet.set', sheet: 's1', props: { hidden: 1 } })).toBeTypeOf('string');
        expect(precheck(b, { t: 'sheet.remove', sheet: 's1', index: 0 })).toBeTypeOf('string');
        expect(precheck(b, { t: 'sheet.remove', sheet: 's2', index: 1 })).toBe(null);
        expect(precheck(b, { t: 'sheet.set', sheet: 's1', props: { hidden: 0 } })).toBe(null);
    });

    it('refuses to remove the only sheet', () => {
        expect(precheck(book(1), { t: 'sheet.remove', sheet: 's1', index: 0 })).toBeTypeOf('string');
    });

    it('REQ-M31: precheckOps follows the state through the sequence and leaves the input alone', () => {
        const b = S();
        const ops: Op[] = [{ t: 'rows.insert', sheet: 's1', at: 4, n: 2 }, setCell(5, 0, { c: v(1) })];
        expect(precheckOps(b, ops)).toBe(null);
        expect(b.sheets.get('s1')!.rowCount).toBe(4);
        expect(precheckOps(b, [ops[1]!, ops[0]!])).toMatch(/^ops\[0\]/);
    });
});

/** Killers of two mutants that survived packages/ot/test in the r4 OT review (R4T-A6, its `r4ta-killers.test.ts`). */
describe('precheck at the limits of a sheet (02 §7, R4T-A6)', () => {
    it('R4T-A6: precheck refuses a rows.move whose target lies past the end of the sheet', () => {
        const b = book(1, 5, 4);
        expect(precheck(b, { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 5 })).toBe(null);
        expect(precheck(b, { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 6 })).not.toBe(null);
    });

    it('R4T-A6: precheck refuses a cols.insert that takes the column count past MAX_INDEX', () => {
        const b = book(1, 5, 4);
        expect(precheck(b, { t: 'cols.insert', sheet: 's1', at: 4, n: MAX_INDEX - 4 })).toBe(null);
        expect(precheck(b, { t: 'cols.insert', sheet: 's1', at: 4, n: MAX_INDEX - 3 })).not.toBe(null);
    });
});

/**
 * Killers of mutants that survived the whole unit project in the round-5 OT review (R5T-B4, R5T-B5; reviewer B's
 * `r5b-killers.test.ts`): the lengths and characters REQ-M27 states and the sizes of 02 §8, each on both sides of its
 * bound, and the reason given, not only that something is refused.
 */
describe('lengths, characters and sizes at their bounds (02 REQ-M27, §8, R5T-B4, R5T-B5)', () => {
    const opaque = (family: string, id = 'm'): Op => ({ t: 'opaque', family, muts: [{ id, params: null }] }) as Op;
    const style = (s: JsonObject): Op => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { s } } } }) as Op;

    it('R5T-B4 / REQ-M27: a family holds none of "@", "!", "*", "|" and the backslash, wherever it stands, so the first "@" of a chain key is the separator', () => {
        for (const ch of ['@', '!', '*', '|', '\\']) {
            for (const family of [ch, `cf${ch}`, `${ch}cf`, `c${ch}f`]) {
                expect(validateOp(opaque(family)), JSON.stringify(family)).toBe('family contains a reserved character');
                // checked before the registry: a room that registered such a name still refuses it
                expect(validateOp(opaque(family), { families: new Set([family]) }), JSON.stringify(family)).toBe('family contains a reserved character');
            }
        }
        for (const family of ['cf', 'c#f', 'c$f', 'c.f', 'c-f', 'c f']) expect(validateOp(opaque(family)), family).toBe(null);
    });

    it('R5T-B5 / REQ-M27: a family has 1 to 64 code units, a mutation id 1 to 256', () => {
        expect(validateOp(opaque('f'.repeat(64)))).toBe(null);
        for (const family of ['', 'f'.repeat(65)]) expect(validateOp(opaque(family)), `${family.length}`).toBe('family must be a non-empty string');
        expect(validateOp(opaque('cf', 'i'.repeat(256)))).toBe(null);
        for (const id of ['', 'i'.repeat(257)]) expect(validateOp(opaque('cf', id)), `${id.length}`).toBe('mutation id must be a non-empty string');
        expect(validateOp({ t: 'exclusive', muts: [{ id: 'i'.repeat(257), params: null }] })).toBe('mutation id must be a non-empty string');
    });

    it('R5T-B4 / REQ-M27 / REQ-M35: a style patch names style entries only, also when it deletes one; a border side Univer does not have is no entry', () => {
        for (const k of ['zz', 'bd.zz', 'bd.', 'bd', 'cl', 'toString']) {
            expect(validateOp(style({ [k]: null })), k).toBe(`style key "${k}" is not a style entry`);
            expect(validateOp(style({ bl: 1, [k]: null })), k).toBe(`style key "${k}" is not a style entry`);
        }
        for (const k of ['bl', 'bd.t', 'bd.b', 'bd.l', 'bd.r', 'bd.tl_br', 'bd.bl_tr', 'n', 'tr', '$tx']) expect(validateOp(style({ [k]: null })), k).toBe(null);
    });

    it('R5T-B5 / 02 §8: a sheet.insert may have MAX_ROWS rows and MAX_COLS columns, not one more of either', () => {
        const insert = (rowCount: number, columnCount: number): Op => ({ t: 'sheet.insert', sheet: 'n', index: 0, raw: normalRaw('n', { rowCount, columnCount }) }) as Op;
        const b = book();
        expect(validateOp(insert(MAX_ROWS + 1, MAX_COLS + 1))).toBe(null);
        expect(limitCheck(b, insert(MAX_ROWS, MAX_COLS))).toBe(null);
        expect(limitCheck(b, insert(MAX_ROWS + 1, 3))).toBe('sheet row count out of range');
        expect(limitCheck(b, insert(3, MAX_COLS + 1))).toBe('sheet column count out of range');
    });
});

/**
 * Keys this engine's `JSON.parse` can misread (R4T-F2): after it has built an object in which a key with a backslash
 * follows some keys, a later object with the same keys before it and, in that place, a key written with an escape can
 * come back with the earlier key. No key in replicated data may contain a backslash, so that nothing this system
 * stores or sends can be the earlier key (02 REQ-M41).
 */
describe('keys that contain a backslash, and "__proto__" (02 REQ-M41, R4T-F2)', () => {
    const notJson = 'op must be plain JSON with finite numbers and bounded depth';
    const cell = (patch: JsonObject): unknown => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: patch } } });

    it('R4T-F2 / REQ-M41: validateOp refuses an object key that contains a backslash, at any depth, as it refuses "__proto__"', () => {
        for (const k of ['\\', 'a\\b', '\\\\', 'x\\']) {
            expect(validateOp(cell({ x: own([[k, 1]]) })), JSON.stringify(k)).toBe(notJson);
            expect(validateOp(cell({ x: { deep: [{ y: own([['a', 0], [k, 1]]) }] } })), JSON.stringify(k)).toBe(notJson);
            expect(validateOp(cell({ c: { p: own([[k, 1]]) } })), JSON.stringify(k)).toBe(notJson);
            expect(validateOp({ t: 'rows.set', sheet: 's1', rows: { 0: { custom: own([[k, 1]]) } } }), JSON.stringify(k)).toBe(notJson);
            expect(validateOp({ t: 'exclusive', muts: [{ id: 'm', params: { a: own([[k, null]]) } }] }), JSON.stringify(k)).toBe(notJson);
            expect(validateOp({ t: 'book.set', props: own([[k, 'x']]) }), JSON.stringify(k)).toBe(notJson);
        }
        for (const p of [own([['__proto__', 1]]), { y: [own([['__proto__', 1]])] }]) expect(validateOp(cell({ x: p }))).toBe(notJson);
        // a backslash in a value is not a key
        expect(validateOp(cell({ x: { a: '\\', b: ['\\n'] } }))).toBe(null);
    });

    it('R4T-F2 / REQ-M41: keys that only need escaping stay valid (a quote, a newline, a tab, a control character, a slash, a lone surrogate)', () => {
        const keys = ['"', '\n', '\t', '\u0001', '/', '\ud800', 'a"b\n'];
        expect(validateOp(cell({ x: own(keys.map((k) => [k, 1] as const)) }))).toBe(null);
        expect(validateOp({ t: 'rows.set', sheet: 's1', rows: { 0: { custom: own(keys.map((k) => [k, { [k]: 1 }] as const)) } } })).toBe(null);
        for (const id of keys) expect(isSheetId(id), JSON.stringify(id)).toBe(true);
    });

    it('R4T-F2 / REQ-M41: a sheet id or an opaque family with a backslash is refused, so no chain key has one', () => {
        for (const id of ['\\', 'a\\b', 's\\']) {
            expect(isSheetId(id), JSON.stringify(id)).toBe(false);
            expect(validateOp({ t: 'sheet.remove', sheet: id, index: 0 })).toBe('sheet must be a string of length 1-128');
            expect(validateOp({ t: 'opaque', family: 'cf', sheet: id, muts: [{ id: 'm', params: null }] })).toBe('sheet must be a string of length 1-128');
        }
        for (const family of ['\\', 'c\\f']) expect(validateOp({ t: 'opaque', family, muts: [{ id: 'm', params: null }] })).toBe('family contains a reserved character');
        expect(validateOp({ t: 'opaque', family: 'c"f\n', muts: [{ id: 'm', params: null }] })).toBe(null);
    });
});
