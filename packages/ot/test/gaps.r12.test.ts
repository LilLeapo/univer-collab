/**
 * R12T-B5 (round 12, reviewer B): two behaviours that 02 states and that no test pinned, so that a one-line change to
 * either (reviewer B's E04 and V04) passed every test. Written from the spec, not from the code:
 *
 * - 02 §2.4, "样式值": a sheet's `defaultStyle` that is a style id is resolved through the snapshot's styles on
 *   extraction, then normalised (`normStyle`, REQ-M35), as a row's or a column's `s` is (§5's pseudo-code:
 *   `defaultStyle：v = normStyle(resolveStyle(v, styles))`). E04 dropped the sheet's default style without a word.
 * - 02 REQ-M38, §6: a `sheet.insert` whose `raw` is not in normal form is refused with `raw is not in normal form`;
 *   a raw whose `cellData` has a cell that is no object (null, a number, an array, a text) is one, and `validateOp`
 *   never throws (REQ-M52). V04 read such a cell as an object and gave `op cannot be read: reading it threw`.
 */
import type { JsonObject, Op } from '../src/index';
import { describe, expect, it } from 'vitest';
import { extractBook, extractSheet, normStyle, sheetToRaw, validateOp } from '../src/index';

const STYLE: JsonObject = { bl: 1, cl: { rgb: '#f00' } };

describe('R12T-B5 / E04 / 02 §2.4, §5: a sheet\'s defaultStyle given as a style id is resolved through the styles on extraction', () => {
    it('extractSheet with the styles: the id becomes the style it names, in normal form; the same as the style written in place', () => {
        const byId = extractSheet({ name: 'T', rowCount: 3, columnCount: 3, defaultStyle: 'st1' }, { st1: STYLE });
        const inPlace = extractSheet({ name: 'T', rowCount: 3, columnCount: 3, defaultStyle: STYLE });
        expect(byId.props.defaultStyle).toEqual(normStyle(STYLE));
        expect(byId.props.defaultStyle).toEqual({ bl: 1, cl: { rgb: '#f00' } });
        expect(byId.props).toEqual(inPlace.props);
    });

    it('extractBook: the workbook\'s styles resolve a sheet\'s defaultStyle as they resolve a row\'s and a column\'s s', () => {
        const b = extractBook({
            styles: { st1: STYLE },
            sheets: { s1: { name: 'T', rowCount: 3, columnCount: 3, defaultStyle: 'st1', rowData: { 1: { s: 'st1' } }, columnData: { 2: { s: 'st1' } } } },
            sheetOrder: ['s1'],
        });
        const s = b.sheets.get('s1')!;
        expect(s.props.defaultStyle).toEqual({ bl: 1, cl: { rgb: '#f00' } });
        expect(s.rows.get(1)?.s).toEqual(s.props.defaultStyle);
        expect(s.cols.get(2)?.s).toEqual(s.props.defaultStyle);
        // and the raw a sheet.insert of it carries writes the style itself (normal form has no style ids, REQ-M38)
        expect(sheetToRaw(s, 's1').defaultStyle).toEqual({ bl: 1, cl: { rgb: '#f00' } });
    });
});

describe('R12T-B5 / V04 / 02 REQ-M38, §6: a sheet.insert whose raw has a cell that is no object is refused as not in normal form', () => {
    const base = sheetToRaw(extractSheet({ name: 'N', rowCount: 4, columnCount: 3 }), 'n');
    const cases: [string, unknown][] = [
        ['a cell that is null', { 0: { 0: null } }],
        ['a cell that is a number', { 0: { 0: 1 } }],
        ['a cell that is an array', { 0: { 0: [1] } }],
        ['a cell that is a text', { 0: { 0: 'x' } }],
        ['a row that is null', { 0: null }],
        ['a cell that is null after a cell that is an object', { 0: { 0: { v: 1, t: 2 }, 1: null } }],
    ];
    for (const [name, cellData] of cases) {
        it(name, () => {
            const op = { t: 'sheet.insert', sheet: 'n', index: 0, raw: { ...base, cellData } } as unknown as Op;
            expect(() => validateOp(op)).not.toThrow();
            expect(validateOp(op)).toBe('raw is not in normal form');
        });
    }
    it('the control: the same raw with its cells as objects in normal form is valid', () => {
        const op = { t: 'sheet.insert', sheet: 'n', index: 0, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: 4, columnCount: 3, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never), 'n') } as unknown as Op;
        expect(validateOp(op)).toBe(null);
    });
});
