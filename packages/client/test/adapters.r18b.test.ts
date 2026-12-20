/**
 * The adapters' eighteenth review (the record docs/reviews/2026-12-15-r18-triage-adapters.md): the rule of the engine's
 * shapes (`killing`, kept.ts), each test written so that it fails on the code as reviewed (`UC_ORIG=client`) or kills the
 * reviewer's mutant it names.
 *
 *  - R18A-A2 (REQ-AD194, REQ-AD190, REQ-AD177, ASM-AD127): the first sheet of a three-dimensional reference is the token
 *    before the `:` as the engine reads it, a number's or a truth value's text too (`1:Tab2!1:2` on a workbook with a
 *    sheet `1`): whole rows held, the area counted over the sheets; the bare engine comes to rest on what is let
 *    through; the scan of every engine function over spans from sheets named as numbers, truth values, addresses, a
 *    column, a function and an error (`TOKEN_SHEETS`) finds nothing let through that the engine never ends;
 *  - R18A-A4 (REQ-AD189 point 5): of the two readings of an `INDIRECT` text, the larger counts (A's t01; A's mutant M5);
 *  - R18A-B3: B's p30 (B-K5, B-K9, B-K16) at the bound itself;
 *  - QA1 (REQ-AD197): sheets' names are folded with the runtime's default locale;
 *  - QA2 (LIM-AD64): a text that is no literal is not read, whatever function gives it.
 */
import { describe, expect, it } from 'vitest';
import { engineFunctionNames, scanExtents, scanKilling, TOKEN_SCAN_SHEETS, TOKEN_SHEETS, tokenSpans } from '../../testkit/src/killer-scan';
import { extents, heldSheets, killing, MAX_AREA_CELLS, MAX_INDIRECT_TEXT } from '../src/univer/kept';

/** The scan's workbook with the sheets of `TOKEN_SHEETS` after Tab1 and Tab2, one formula on Tab1. */
const BOOK = scanExtents(1, TOKEN_SHEETS);
const held = (f: string) => killing(f, TOKEN_SCAN_SHEETS, BOOK);

/** A's k01: the functions that throw on whole rows of a three-dimensional reference (ASM-AD140), and two that do not. */
const READERS = (x: string) => [
    `=COUNTIFS(${x},">0")`, `=N(${x})`, `=T(${x})`, `=CHOOSEROWS(${x},1)`, `=DROP(${x},1)`, `=UNIQUE(${x})`, `=WRAPROWS(${x},2)`,
    `=HYPERLINK(${x})`, `=SUM(${x})`, `=INDEX(-${x},1,1)`, `=SORT(-${x})`, `=CELL("address",${x})`, `=${x}`,
];

describe('R18A-A2: a three-dimensional reference from a sheet named as a number or a truth value [REQ-AD194, REQ-AD190, REQ-AD177, ASM-AD127, ASM-AD140, LIM-AD58]', () => {
    const HELD = [
        // A's k01 and k02: whole rows from a sheet named `1` or `2024`, in every reader, with `$`, white space, a unary operator
        ...READERS('1:Tab2!1:2'), ...READERS('2024:Tab2!1:2'), '=COUNTIFS(1:Tab2!$1:$2,">0")', '=N(1 : Tab2!1:2)', '=N(-1:Tab2!1:2)', '=N(@2024:Tab2!1:2)',
        // a truth value's and a number's that reads as no row (shape 9 before, now whole rows of a span), the other end
        '=COUNTIFS(TRUE:Tab2!1:2,">0")', '=COUNTIFS(true:Tab2!1:2,">0")', '=COUNTIFS(1E3:Tab2!1:2,">0")', '=COUNTIFS(Tab2:1!1:2,">0")',
        // a three-dimensional reference in `CELL` and `FORMULATEXT` (shape 6), from a sheet named as a number
        '=CELL("address",1:Tab2!A1)', '=FORMULATEXT(2024:Tab2!A1:B3)',
        // an error's text before the `:`: no range end (shape 9), whatever the workbook holds
        '=SUM(#REF!:Tab2!A1)',
    ];
    const LET_THROUGH = ['=SUM(1:Tab2!A1)', '=SUM(2024:Tab2!A:B)', '=SUM(TRUE:Tab2!A1:B3)', '=COUNTIFS(1E3:Tab2!A1:C3,1)', '=SUM(-1:Tab2!A1:B3)', '=SUM(A1:Tab2!A1)', '=SUM(R1C1:Tab2!B2)', '=SUM(SUM:Tab2!A1)', '=SUM(XFD:Tab2!A:A)'];
    for (const f of HELD) it(`held: ${f}`, () => expect(held(f)).toBe(true));
    for (const f of LET_THROUGH) it(`let through: ${f}`, () => expect(held(f)).toBe(false));

    it('the area of a span from a sheet named as a number is counted over its sheets (REQ-AD182, REQ-AD184)', () => {
        // `2024` of a million rows: two whole columns from it to Tab2 are 2 097 176 cells, four are over the bound
        const sheets = heldSheets(['Tab1', 'Tab2', '2024']);
        const book = extents([{ id: 's1', name: 'Tab1', rows: 17, cols: 8 }, { id: 's2', name: 'Tab2', rows: 12, cols: 6 }, { id: 's3', name: '2024', rows: 1048576, cols: 6 }]);
        expect(MAX_AREA_CELLS).toBe(4194304);
        expect(killing('=SUM(2024:Tab2!A:B)', sheets, book, 0)).toBe(false);
        expect(killing('=SUM(2024:Tab2!A:D)', sheets, book, 0)).toBe(true);
        expect(killing('=SUM(Tab2:2024!A:D)', sheets, book, 0)).toBe(true);
    });

    it('the bare engine comes to rest on what is let through', async () => {
        const r = await scanKilling(LET_THROUGH, 50, 300, TOKEN_SHEETS);
        expect([r.kept, r.hung]).toEqual([0, []]);
    }, 120_000);

    it('the scan\'s sheets and forms are the ones REQ-AD194 names', () => {
        expect([...TOKEN_SHEETS]).toEqual(['1', '2024', 'TRUE', '1E3', 'A1', 'R1C1', 'XFD', 'SUM', '#REF!']);
        expect(tokenSpans('S')).toEqual(['S:Tab2!1:2', 'S:Tab2!$1:$2', 'S : Tab2!1:2', 'S:Tab2!A:B', 'S:Tab2!A1', 'S:Tab2!A1:B3', 's:tab2!1:2', 'Tab2:S!1:2', 'Tab2:S!A1',
            '-S:Tab2!1:2', '--S:Tab2!A:B', '+-S:Tab2!A1', '@S:Tab2!1:2', '-S:Tab2!A1:B3']);
    });

    it('A\'s readers over every span of `tokenSpans`, for every sheet of `TOKEN_SHEETS`: nothing let through that the engine never ends', async () => {
        const formulas = TOKEN_SHEETS.flatMap((s) => tokenSpans(s).flatMap(READERS));
        expect(formulas.length).toBe(TOKEN_SHEETS.length * 14 * 13);
        const r = await scanKilling(formulas, 500, 300, TOKEN_SHEETS);
        console.log(`R18 token spans: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length}`);
        expect(r.hung).toEqual([]);
        expect(r.loaded).toBeGreaterThan(formulas.length / 4);
    }, 600_000);

    it('every engine function, the spans from `1`, `2024` and `TRUE` as F(x), F(x,2), F(2,x), F(x,x): nothing let through that the engine never ends', async () => {
        const palette = ['1', '2024', 'TRUE'].flatMap(tokenSpans);
        const formulas = engineFunctionNames().flatMap((fn) => palette.flatMap((x) => [`=${fn}(${x})`, `=${fn}(${x},2)`, `=${fn}(2,${x})`, `=${fn}(${x},${x})`]));
        const r = await scanKilling(formulas, 500, 300, TOKEN_SHEETS);
        console.log(`R18 token-sheet scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length}`);
        expect(r.hung).toEqual([]);
        expect(r.loaded).toBeGreaterThan(formulas.length / 4);
    }, 900_000);
});

describe('R18A-A4: the larger of the two readings of an `INDIRECT` text counts (A\'s t01) [REQ-AD189]', () => {
    // `R1C1:R1C16384` is a reference both ways: R1C1 row 1, 16 384 cells; A1 the engine's generic branch, 116 374 cells
    const sheets = heldSheets(['Tab1', 'Tab2']);
    const book = extents([{ id: 's1', name: 'Tab1', rows: 20, cols: 8 }, { id: 's2', name: 'Tab2', rows: 20, cols: 8 }]);
    for (const [f, want] of [
        ['=SUM(A1:D1025000)+SUM(INDIRECT("R1C1:R1C16384",B1))', true],
        ['=SUM(A1:D1025000)+SUM(INDIRECT("R1C1:R1C16384",TRUE))', true],
        ['=SUM(A1:D1025000)+SUM(INDIRECT("R1C1:R1C16384",FALSE))', false],
    ] as const) {
        it(`${f}: held ${want}`, () => expect(killing(f, sheets, book, 0)).toBe(want));
    }
});

describe('R18A-B3: B\'s survivors of the area rule and of `INDIRECT` (p30) at the bound itself [REQ-AD182, REQ-AD189]', () => {
    // three sheets of a million rows: two whole columns over three sheets are 6 000 000 cells, over two 4 000 000
    const sheets = heldSheets(['Tab1', 'Tab2', 'Tab3']);
    const book = extents([{ id: 'a', name: 'Tab1', rows: 1000000, cols: 6 }, { id: 'b', name: 'Tab2', rows: 1000000, cols: 6 }, { id: 'c', name: 'Tab3', rows: 1000000, cols: 6 }]);
    const area = (f: string) => killing(f, sheets, book, 0);
    it('B-K9: a reversed span counts every sheet from the first named to the last', () => {
        expect([area('=SUM(Tab3:Tab1!A:B)'), area('=SUM(Tab1:Tab3!A:B)'), area('=SUM(Tab3:Tab1!A:A)'), area('=SUM(Tab2:Tab1!A:B)'), area('=SUM(Tab3:Tab2!A:B)')]).toEqual([true, true, false, false, false]);
    });
    it('B-K5: an `INDIRECT` literal over MAX_INDIRECT_TEXT (1 024) characters is held', () => {
        expect(MAX_INDIRECT_TEXT).toBe(1024);
        expect(area(`=INDIRECT("Tab1!${' '.repeat(1004)}A1")`)).toBe(false);
        expect(area(`=INDIRECT("Tab1!${' '.repeat(1034)}A1")`)).toBe(true);
    });
    it('B-K16: a second argument that is a non-zero number or a text reads A1 only', () => {
        expect(['1', '"x"', 'TRUE', undefined, 'FALSE', '0'].map((a) => area(`=SUM(INDIRECT("R1C1:R99999999C1"${a === undefined ? '' : `,${a}`}))`))).toEqual([false, false, false, false, true, true]);
    });
});

describe('QA1: sheets\' names are folded with the runtime\'s default locale [REQ-AD197, REQ-AD132, LIM-226]', () => {
    it('the rule folds a name as `toLocaleLowerCase()` of the runtime does, as the engine does (ASM-AD127)', () => {
        const sheets = heldSheets(['TITLE', 'Tab2']);
        const book = extents([{ id: 's1', name: 'TITLE', rows: 10, cols: 4 }, { id: 's2', name: 'Tab2', rows: 10, cols: 4 }]);
        // a span between `title` and `TAB2` is the span between the two sheets: its whole rows are held
        expect(killing('=N(title:TAB2!1:2)', sheets, book, 0)).toBe(true);
        expect(killing('=SUM(title:TAB2!A1)', sheets, book, 0)).toBe(false);
        // the host's requirement: every client's runtime maps case alike (here, a runtime whose default locale is not Turkish)
        expect(['I'.toLocaleLowerCase(), 'i'.toLocaleUpperCase()]).toEqual(['i', 'I']);
    });
});

describe('QA2: texts that are no literal are not read, whatever gives them (LIM-AD64) [REQ-AD189, LIM-220]', () => {
    it('`IF`, `CHOOSE`, `T`, `TRIM` around the text are let through as spelled ones are; the literal itself is held', () => {
        for (const f of ['=SUM(INDIRECT(IF(TRUE,"1:99999999")))', '=SUM(INDIRECT(CHOOSE(1,"1:99999999")))', '=SUM(INDIRECT(T("1:99999999")))', '=SUM(INDIRECT(TRIM("1:99999999")))', '=SUM(INDIRECT("1:"&"99999999"))']) {
            expect(held(f), f).toBe(false);
        }
        expect(held('=SUM(INDIRECT("1:99999999"))')).toBe(true);
        expect(held('=SUM(INDIRECT(+"1:99999999"))')).toBe(true);
    });
});
