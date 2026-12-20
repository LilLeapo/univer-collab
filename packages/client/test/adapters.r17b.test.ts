/**
 * The adapters' seventeenth review (the record docs/reviews/2026-12-14-r17-triage-adapters.md): the rule of the engine's
 * shapes (`killing`, kept.ts), each test written so that it fails on the code as reviewed (`UC_ORIG=client`; the stable
 * oracle's with `UC_ORIG=all`).
 *
 *  - R17A-A1 (REQ-AD189, ASM-AD139, REQ-AD182): a literal text of `INDIRECT` is read as the engine reads it, A1 and R1C1 by
 *    its second argument: past the bounds it is held, within them its area counts; a text made at run time is not read
 *    (LIM-AD64), nor a defined name's (LIM-67); the bare engine comes to rest on what is let through;
 *  - R17A-A4, R17A-B2 (REQ-AD190, ASM-AD140): whole rows of a three-dimensional reference are held in any place; the scan of
 *    every engine function with spans between held sheets named as words (`THREE_D_PALETTE`) finds nothing let through
 *    that the engine never ends;
 *  - B-KP16 (R17A-B4): a call outside `RANGE_CALLS` at a range's end is held (B's x08);
 *  - the area rule in the stable oracle (`keepBare` reads the extents, REQ-AD182, REQ-AD184).
 */
import type { Book } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { UniverInstanceType } from '@univerjs/core';
import { emptyBook, extractSheet } from '@univer-collab/ot';
import { engineFunctionNames, SCAN_SHEETS, scanExtents, scanKilling, THREE_D_PALETTE, WORD_SCAN_SHEETS, WORD_SHEETS } from '../../testkit/src/killer-scan';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { extents, killing, MAX_AREA_CELLS, MAX_INDIRECT_TEXT } from '../src/univer/kept';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed already
        }
    }
});

/** The scan's workbook for one formula on Tab1 (17 rows, 8 columns) and Tab2 (12 rows, 6 columns). */
const SCAN = scanExtents(1);
const held = (f: string) => killing(f, SCAN_SHEETS, SCAN);

describe('R17A-A1: a literal text of `INDIRECT` is read as the engine reads it [REQ-AD189, ASM-AD139, REQ-AD182, REQ-AD184, LIM-220, LIM-204]', () => {
    const HELD: Array<[string, string]> = [
        ['=SUM(INDIRECT("1:99999999"))', 'whole rows past the last (the engine does not check them: out of memory)'],
        ['=SUM(INDIRECT("1:1048577"))', 'one row past the last (QA6: 2.5 s at the first calculation)'],
        ['=SUM(INDIRECT("1048577:1048577"))', 'one row past the last, alone (shape 9 holds it written, REQ-AD177)'],
        ['=SUM(INDIRECT("A:AAAAAA"))', 'whole columns past the last'],
        ['=SUM(INDIRECT("LOOKA:AUP"))', 'words read as columns past the last (13 s)'],
        ['=INDIRECT("XFE1")', 'one cell past the last column'],
        ['=INDIRECT("A1048577")', 'one cell past the last row'],
        ['=SUM(INDIRECT("R1C1:R1048577C1",0))', 'R1C1 past the last row (QA6), the second argument 0'],
        ['=SUM(INDIRECT("R1C1:R99999999C1",FALSE))', 'R1C1 past the last row, FALSE'],
        ['=SUM(INDIRECT("R1C1:R1C99999999",FALSE))', 'R1C1 past the last column'],
        ['=INDIRECT("R[-1]C",FALSE)', 'R1C1 relative: no place the rule reads'],
        ['=INDIRECT("1:99999999",B1)', 'a second argument the rule does not read: both readings'],
        ['=INDIRECT("R1C1:R99999999C1",B1)', 'a second argument the rule does not read: both readings'],
        ['=SUM(INDIRECT("A1:B3",B1))', 'a second argument the rule does not read: read as R1C1 an A1 text has no row (held all the same, LIM-AD58)'],
        ['=INDIRECT({"1:3"})', 'an array of texts'],
        ['=SUM(INDIRECT("1:1048576"))', 'every row of the 8 columns of the sheet: 8 388 608 cells, over the area bound'],
        ['=SUM(INDIRECT("1:524289"))', 'one row over the area bound on 8 columns'],
        ['=SUM(INDIRECT("A1:XFD1048576"))', 'every cell: over the area bound'],
        ['=SUM(INDIRECT("Tab2!1:699051"))', 'over the area bound on the sheet named (6 columns)'],
        [`=SUM(INDIRECT("${'A'.repeat(MAX_INDIRECT_TEXT + 1)}"))`, 'a text longer than the rule reads'],
    ];
    const LET_THROUGH: Array<[string, string]> = [
        ['=SUM(INDIRECT("A1:B3"))', 'in bounds'],
        ['=SUM(INDIRECT("A1:A99999999"))', 'a range past the last row: the engine checks this one, `#REF!`'],
        ['=SUM(INDIRECT("Tab2!A1:B3"))', 'on another sheet'],
        ['=SUM(INDIRECT("A:A"))', 'a whole column'],
        ['=SUM(INDIRECT("1:3"))', 'whole rows'],
        ['=INDIRECT("A1")', 'one cell'],
        ['=INDIRECT("")', 'empty: `#REF!`'],
        ['=INDIRECT("R2C3",FALSE)', 'R1C1 in bounds'],
        ['=SUM(INDIRECT("R1C1:R1048576C1",0))', 'R1C1, the whole first column'],
        ['=SUM(INDIRECT("1:524288"))', 'exactly the area bound on 8 columns'],
        ['=INDIRECT("MyName")', 'a defined name: not replicated (LIM-67)'],
        ['=SUM(INDIRECT("1:"&"99999999"))', 'a text made at run time: not read (LIM-AD64, LIM-220)'],
    ];
    for (const [f, why] of HELD) it(`held: ${f.length > 60 ? `${f.slice(0, 40)}…` : f} (${why})`, () => expect(held(f)).toBe(true));
    for (const [f, why] of LET_THROUGH) it(`let through: ${f} (${why})`, () => expect(held(f)).toBe(false));

    it('the area is the sheet\'s now (REQ-AD184): whole columns over the bound on a sheet of a million rows, not on a short one; the calls of a formula add up', () => {
        const tall = extents([{ id: 's1', name: 'Tab1', rows: 1_048_576, cols: 8 }, { id: 's2', name: 'Tab2', rows: 1_048_576, cols: 6 }]);
        expect(MAX_AREA_CELLS).toBe(4_194_304);
        expect(['=SUM(INDIRECT("A:E"))', '=SUM(INDIRECT("Tab2!A:E"))', '=SUM(INDIRECT("A:D"))', '=SUM(INDIRECT("A:B"),INDIRECT("C:D"),INDIRECT("E:E"))'].map((f) => [killing(f, SCAN_SHEETS, SCAN), killing(f, SCAN_SHEETS, tall)])).toEqual([
            [false, true],
            [false, true],
            [false, false],
            [false, true],
        ]);
    });

    it('the bare engine comes to rest on what is let through (but the text made at run time, LIM-AD64)', async () => {
        const forms = LET_THROUGH.map(([f]) => f).filter((f) => !f.includes('&') && !f.includes('524288'));
        const r = await scanKilling(forms, 50);
        expect([r.kept, r.hung]).toEqual([0, []]);
    }, 120_000);
});

describe('R17A-A4, R17A-B2: whole rows of a three-dimensional reference are held in any place [REQ-AD190, ASM-AD140, REQ-AD177, LIM-AD58]', () => {
    const HELD = [
        // reviewer A's k02 (sheets named as words) and B's j01, h02
        '=COUNTIFS(Sales:Tax!2:3,Sales:Tax!2:3)', '=COUNTIFS(A1,Sales:Tax!2:3)', '=CHOOSEROWS(Sales:Tax!2:3,2)', '=DROP(Jan:Mar!1:2,2)', '=FILTER(2,Sales:Tax!2:3)',
        '=HYPERLINK(Sales:Tax!2:3)', '=N(Sales:Tax!2:3)', '=T(Jan:Mar!1:2)', '=UNIQUE(Sales:Tax!2:3,2)', '=WRAPROWS(Sales:Tax!2:3,2)',
        '=N(Tab1:Tab2!1:2)', '=SORT(-Tab1:Tab2!1:2)', '=SORT(--Tab1:Tab2!1:2)', '=SORT(+-Tab1:Tab2!1:2)', '=SORT(@-Tab1:Tab2!1:2)', '=UNIQUE(-Tab1:Tab2!1:2)',
        '=SORTBY(-Tab1:Tab2!1:2,1)', '=FILTER(-Tab1:Tab2!1:2,1)', '=TRANSPOSE(-Tab1:Tab2!1:2)', '=ROWS(-Tab1:Tab2!1:2)', '=INDEX(-Sales:Tax!2:3,2)',
        // the engine computes these, held all the same (LIM-AD58)
        '=SUM(Tab1:Tab2!1:2)', '=Tab1:Tab2!1:2', '=SUM(Tab1:Tab2!$1:$2)',
    ];
    const LET_THROUGH = ['=SUM(Tab1:Tab2!A:B)', '=SUM(Tab1:Tab2!A1:B2)', '=N(Tab1:Tab2!A1)', '=SORT(-Tab1:Tab2!A1:B2)', '=SORT(-Tab1:Tab2!A:B)', '=SORT(-Tab1!1:2)', '=SUM(Sales:Tax!A:B)', '=COUNTIFS(Sales:Tax!A1:C3,1)'];
    const book = scanExtents(1, WORD_SHEETS);
    for (const f of HELD) it(`held: ${f}`, () => expect(killing(f, WORD_SCAN_SHEETS, book)).toBe(true));
    for (const f of LET_THROUGH) it(`let through: ${f}`, () => expect(killing(f, WORD_SCAN_SHEETS, book)).toBe(false));

    it('the bare engine comes to rest on what is let through', async () => {
        const r = await scanKilling(LET_THROUGH, 50, 300, WORD_SHEETS);
        expect([r.kept, r.hung]).toEqual([0, []]);
    }, 120_000);

    it('every engine function, `THREE_D_PALETTE` as F(x), F(x,2), F(2,x), F(x,x): nothing let through that the engine never ends', async () => {
        const formulas = engineFunctionNames().flatMap((fn) => THREE_D_PALETTE.flatMap((x) => [`=${fn}(${x})`, `=${fn}(${x},2)`, `=${fn}(2,${x})`, `=${fn}(${x},${x})`]));
        const r = await scanKilling(formulas, 500, 300, WORD_SHEETS);
        console.log(`R17 3-D scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length}`);
        expect(r.hung).toEqual([]);
        expect(r.loaded).toBeGreaterThan(formulas.length / 2);
    }, 900_000);
});

describe('B-KP16 (R17A-B4): a call outside `RANGE_CALLS` at a range\'s end is held (B\'s x08) [REQ-AD177]', () => {
    it('each form is held', () => {
        expect(['=SUM(A1):B1', '=MAX(A1):B1', '=ABS(A1):B1', '=SUM(A1):SUM(B1)', '=SUM(A1):A3', '=A1:SUM(B1)', '=SUM(A1:SUM(B1))'].filter((f) => !killing(f, SCAN_SHEETS))).toEqual([]);
    });
    it('control: a call of `RANGE_CALLS` at a range\'s end is let through', () => {
        expect(['=OFFSET(A1,1,1):B1', '=INDEX(A1:A3,1):B1', '=SUM(INDEX(A1:A3,1):B1)'].filter((f) => killing(f, SCAN_SHEETS))).toEqual([]);
    });
});

/** Tab1: 524 300 rows of 8 columns, A1 5; Tab2: `f` at A1. */
function tallBook(f: string): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 524_300, columnCount: 8, cellData: { 0: { 0: { v: 5, t: 2 } } } } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 10, columnCount: 4, cellData: { 0: { 0: { f } } } } as never));
    b.order.push('s1', 's2');
    return b;
}

describe('the stable oracle keeps what the area rule holds, by the extents of the sheets now (`keepBare`) [REQ-AD182, REQ-AD184]', () => {
    for (const [f, kept] of [['=SUM(Tab1!1:524289)', true], ['=SUM(Tab1!1:524288)', false]] as const) {
        it(`${f}: ${kept ? 'held, no value' : 'computed (control: exactly the bound)'}`, async () => {
            const { h, run } = await stableFresh(tallBook(f));
            open.push(h);
            expect(run.converged).toBe(true);
            const ws = h.instances.getUnit<any>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('s2');
            expect(ws.getCell(0, 0)?.v ?? null).toBe(kept ? null : 5);
        }, 120_000);
    }
});
