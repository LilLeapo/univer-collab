/**
 * Round 16 of the Univer adapters: `killing` (REQ-AD144), the forms of both reviewers that the engine never ends and the
 * rule of round 15 let through (docs/reviews/2026-12-14-r16-triage-adapters.md, "killing 的决定").
 *
 * The round's decision is shape 9 (REQ-AD177): a `:` whose operands are not two in-bounds references of one kind (or a
 * call that may return a reference) is kept, wherever it stands, instead of one more shape for each corner the
 * reviewers find (A2: a leading zero, B2: rows past the last, B4: `@NAME(…):`, B6: words as columns); with it, a unary
 * operator before a `LAMBDA` not invoked (B5, ASM-AD128), a three-dimensional reference anywhere in a formula that calls
 * `CELL` or `FORMULATEXT` and a number or a truth value as the first sheet (A5, ASM-AD127), two units of depth for a `:`
 * and an intersection (A6, ASM-AD129).
 *
 * Each test of a class reads the rule only (`killing`), never the engine: the forms are those the engine never ends, and
 * the code of round 15 is run on these tests with no engine fed a form of them (failing first, the record). The forms
 * let through are run on the bare engine (`scanSettles`): they end.
 *
 * After the final probes (r15b's c07, the record's section 7b): shape 9 read the first sheet of a three-dimensional
 * reference as a column, and kept Excel's `=SUM(Sheet1:Sheet3!A1)`; a sheet the workbook holds there is now let through
 * (REQ-AD177 item 5), checked on the bare engine too.
 */
import { describe, expect, it } from 'vitest';
import { UniverInstanceType, type Workbook } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { emptyBook, extractSheet } from '../../ot/src/index';
import { engineSettled, headless, shownCell } from '../../testkit/src/headless';
import { PALETTE, SCAN_SHEETS, scanSettles } from '../../testkit/src/killer-scan';
import { addressKind, DEEP_COST, heldSheets, killing } from '../src/univer/kept';

/** The forms of `forms` the rule does not keep (a hang form among them is a hole of REQ-AD144). */
const notKept = (forms: readonly string[]): string[] => forms.filter((f) => !killing(f, SCAN_SHEETS));

const chain = (n: number): string => Array.from({ length: n }, (_, i) => `A${(i % 9) + 1}`).join(':');
const inter = (n: number): string => Array.from({ length: n }, () => 'A1:B9').join(' ');
const nest = (d: number, inner: string): string => `=${'SUM('.repeat(d)}${inner}${')'.repeat(d)}`;

describe('R16A-A2: a row written with a leading zero is no reference to the engine [REQ-AD177, ASM-AD125, REQ-AD144]', () => {
    // A's k01 and k03, each of which never ended under the rule of round 15 (`B01` read as `B1`)
    const FORMS = [
        '=LOOKUP(2,A1:A3,B01:B03)', '=LOOKUP(2,A1:A3,B1:B03)', '=LOOKUP(2,A1:A3,B01)', '=LOOKUP(2,A1:A3,$B$01:$B$03)',
        '=LOOKUP(2,A1:A3,Tab2!B01:B03)', '=LOOKUP(2,A1:A3,01:03)', '=LOOKUP(2,A1:A3,(B01:B03))',
        '=LOOKUP(2,A1:A3,B001:B003)', '=LOOKUP(2,A1:A3,B0000001:B0000003)', '=LOOKUP(2,A1:A3,B01:B3)', '=LOOKUP(2,A1:A3,B$01:B$03)',
        "=LOOKUP(2,A1:A3,'Tab2'!B01:B03)", '=LOOKUP(2,A1:A3,Tab2!B01:Tab2!B03)', '=LOOKUP(2,A1:A3,1:03)', '=LOOKUP(2,A1:A3,$01:$03)',
        '=LOOKUP(2,A1:A3,B01:C03)', '=LOOKUP(2,A1:A3, B01:B03 )', '=LOOKUP(2,A1:A3,+B01:B03)', '=LOOKUP(2,A1:A3,((B01:B03)))',
        '=LOOKUP(2,A1:A3,b01:b03)', '=lookup(2,A1:A3,B01:B03)', '=_xlfn.LOOKUP(2,A1:A3,B01:B03)', '=LOOKUP(2,INDEX(A1:C3,0,1),B01:B03)',
        '=LOOKUP(B2,A1:A10,B01:B10)', '=IFERROR(LOOKUP(2,A1:A3,B01:B03),0)', '=SUM(LOOKUP(2,A1:A3,B01:B03),1)',
        // the `:` alone, in no `LOOKUP`
        '=SUM(B01:B03)', '=DROP(B01:B03,0)', '=B01:B03', '=SUM(01:03)',
    ];
    it(`each of the ${FORMS.length} forms is kept`, () => {
        expect(notKept(FORMS)).toEqual([]);
    });
    it('the address is read as the engine reads it: no leading zero in a row', () => {
        expect([addressKind('B01'), addressKind('01'), addressKind('B0'), addressKind('$B$01')]).toEqual([undefined, undefined, undefined, undefined]);
        expect([addressKind('B1'), addressKind('10'), addressKind('B1048576'), addressKind('$XFD$1')]).toEqual(['cell', 'row', 'cell', 'cell']);
    });
});

describe('R16A-B2: rows past the last, columns past XFD [REQ-AD177, ASM-AD126, REQ-AD144]', () => {
    // B's f04: never at rest, or allocating by the gigabyte
    const FORMS = [
        '=SUM(A1:A4294967297)', '=SUM(A1:A9999999999)', '=ROWS(A1:A9999999999)', '=SUM(A99999999999:A1)', '=SUM(A1:A100000000000000)',
        '=SUM(A1:A99999999)', '=SUM(A1:A4294967295)', '=SUM(TabTab1:A1)', '=SUM(Totals1:A1)', '=YEAR(TabTab1:Tab2!A1)', '=SUM(A1:A50000000)',
        '=A1:A1048577', '=SUM(1048577:1048578)', '=SUM(XFE:XFF)', '=SUM(XFD1:XFE1)', '=SUM(A1:XFE3)',
        // B's f03 table: allocating by the row (305 MB to a crash), or never at rest
        '=SUM(A1:A5000000)', '=SUM(A1:A10000000)', '=SUM(A1:A2147483648)', '=SUM(AAAAAA1:A5)', '=SUM(A1:AAAAAA5)', '=SUM(A1:AAAAAAA1)',
        '=Tab2!falseA:A&$A1:B$3$3',
    ];
    it(`each of the ${FORMS.length} forms is kept`, () => {
        expect(notKept(FORMS)).toEqual([]);
    });
    it('the threshold is the sheet\'s last row and column, 1 048 576 and XFD (B\'s f04 control let through)', () => {
        expect(killing('=SUM(A1:A1048576)', SCAN_SHEETS)).toBe(false);
        expect(killing('=SUM(A1:A1048577)', SCAN_SHEETS)).toBe(true);
        expect(killing('=SUM(A1:XFD1)', SCAN_SHEETS)).toBe(false);
        expect(killing('=SUM(A1:XFE1)', SCAN_SHEETS)).toBe(true);
        expect(killing('=SUM(1:1048576)', SCAN_SHEETS)).toBe(false);
        expect(killing('=SUM(1:1048577)', SCAN_SHEETS)).toBe(true);
    });
    it('the two ends of a `:` are of one kind; a call at an end is one of the range functions, and a call of no argument there is shape 7\'s: other forms are kept (REQ-AD177 items 1 and 2)', () => {
        // a cell and a column, a column and a row, a row and a cell; a call of no argument returns no reference
        expect(notKept(['=SUM(A1:C)', '=SUM(A:3)', '=SUM(1:C3)', '=A1:C', '=SUM(Tab2!A1:C)', '=INDEX():B1', '=SUM(B1:OFFSET())'])).toEqual([]);
        // and the quick look reads them: a column before a call is no plain range (`=SUM(A:FOO(1))`)
        expect(notKept(['=SUM(A:FOO(1))', '=A:ABS(1)'])).toEqual([]);
    });
});

describe('R16A-B6: a word or a column past XFD as a range end [REQ-AD177, ASM-AD127, REQ-AD144, LIM-AD57, LIM-203]', () => {
    // B's c-sets (their verdicts: the watcher killed the blocked thread) and the forms of the round's ruling
    const FORMS = [
        '=LOOKA:AUP', '=LOOKA:AUP+1', '=-LOOKA:AUP', '=SUM(LOOKA:AUP)', '=ISBLANK(LOOKA:AUP)', '=LOOKA:AAAAA', '=AUP:LOOKA',
        '=AUP:ZZZZZ', '=ZZZZZ:AUP', '=AAAAAA:AUP', '=Sales:Tax', '=SUM(Sales:Tax)', '=SUM(AAAA:ZZZZ)', '=AAAA:ZZZZ', '=SUM(A1:Total)',
        '=SUM(Total:A1)', '=SUM(lookup:aup)',
    ];
    it(`each of the ${FORMS.length} forms is kept`, () => {
        expect(notKept(FORMS)).toEqual([]);
    });
});

describe('R16A-B4: `@NAME(…):`, the name\'s letters read as a column [REQ-AD177, ASM-AD127, REQ-AD144]', () => {
    const FORMS = [
        '=@ROrngUNDBANK(1.2.3,A1):B1', '=@ROrngUNDBANK(1,A1):B1', '=@ROrngUNDBANK(A1):B1', '=@ROrngUNDBANK(1.2.3,A1):A1',
        '=@RNOSUCH(A1):B1', '=@UNDBANK(A1):B1', '=@ROrngUNDBANK(1.2.3,A1):(1:1)', '=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):(1:1))',
        '=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):B1)', '=@ROrngUNDBANK(A1):@ROrngUNDBANK(A1)', '=SUM(@ROrngUNDBANK(A1):B1)',
        '=@ROrngUNDBANK(A1,B1):B1', '=@Rorngundbank(a1):b1', '=@SUMIFSX(A1):B1', '=@MYCUSTOMFUNCTION(A1):B1', '=@TEXTJOINX(A1):B1',
        '=+@ROrngUNDBANK(A1):B1',
        // the range functions past what was measured, with `@`
        '=@IFERROR(A1,B1):B1', '=@INDIRECT("A1"):B1', '=@ANCHORARRAY(A1):B1',
    ];
    it(`each of the ${FORMS.length} forms is kept`, () => {
        expect(notKept(FORMS)).toEqual([]);
    });
});

describe('R16A-B5: a unary operator before a LAMBDA not invoked [REQ-AD179, REQ-AD144, ASM-AD128, LIM-AD53]', () => {
    const FORMS = [
        "=-LAMBDA(F.TEST('Tab2'!A1,B1#)%)", '=-LAMBDA(1)', '=-LAMBDA()', '=-lambda(x,x)', '=-_xlfn.LAMBDA(x,x)', '=-LAMBDA(x,x)',
        '=--LAMBDA(x,x)', '=@LAMBDA(x,x)', '=1+-LAMBDA(x,x)', '=SUM(-LAMBDA(x,x))', '=-LAMBDA(x,x)+1', '=IF(1,-LAMBDA(x,x))',
        '=SUM(@LAMBDA(x,x))', '=A1&-LAMBDA(x,x)', '=- LAMBDA(x,x)', '=-LAMBDA (x,x)',
    ];
    it(`each of the ${FORMS.length} forms is kept`, () => {
        expect(notKept(FORMS)).toEqual([]);
    });
});

describe('R16A-A5: a three-dimensional reference through a variable, a number as the first sheet [REQ-AD179, REQ-AD144, ASM-AD127]', () => {
    const FORMS = [
        '=LET(x,Tab1:Tab2!A1,CELL("address",x))', '=LAMBDA(x,CELL("address",x))(Tab1:Tab2!A1)', '=LET(x,Tab1:Tab2!A1,FORMULATEXT(x))',
        '=LET(x,Tab1:Tab2!A1:B2,CELL("row",x))', "=LET(x,'Tab1:Tab2'!A1,CELL(\"address\",x))", '=LAMBDA(r,FORMULATEXT(r))(Tab1:Tab2!A1)',
        '=LET(x,Tab1:Tab2!A1,y,x,CELL("address",y))', '=LET(x,Tab1:Tab2!A1,CELL("contents",x))', '=LET(x,Tab1:Tab2!A1,IF(1,CELL("address",x),0))',
        '=CELL("address",1:Tab2!A1)', '=CELL("address",TRUE:Tab2!A1)', '=SUM(1:Tab2!A1)',
    ];
    it(`each of the ${FORMS.length} forms is kept`, () => {
        expect(notKept(FORMS)).toEqual([]);
    });
});

describe('R16A-A6: chains of `:` and intersections, two units of depth each [REQ-AD179, REQ-AD170, ASM-AD129, LIM-AD54]', () => {
    it('A\'s k04 and k05 forms the engine never ended are kept', () => {
        const forms = [`=SUM(${chain(3000)})`, `=SUM(${chain(6000)})`, `=SUM(${inter(3000)})`, `=SUM(${inter(6000)})`, nest(900, chain(1000)), nest(990, chain(1300))];
        expect(notKept(forms).map((f) => f.length)).toEqual([]);
    });
    it('the cost: a chain of `:`, or of intersections of single cells, past DEEP_COST / 2 is kept, one below it is not', () => {
        const half = DEEP_COST / 2;
        const cells = (n: number): string => Array.from({ length: n }, (_, i) => `B${(i % 9) + 1}`).join(' ');
        expect(killing(`=${chain(half - 10)}`, SCAN_SHEETS)).toBe(false);
        expect(killing(`=${chain(half + 10)}`, SCAN_SHEETS)).toBe(true);
        expect(killing(`=SUM(${cells(half - 10)})`, SCAN_SHEETS)).toBe(false);
        expect(killing(`=SUM(${cells(half + 10)})`, SCAN_SHEETS)).toBe(true);
    });
});

describe('R16A-B8 (K16, K17, K18): shape 7 keeps what the rule does not read as an expression, beside shape 9 [REQ-AD169, LIM-AD43]', () => {
    // with a call of `LOOKUP` before, the quick look reads them (B's kk forms had a `:` of shape 9 after, which keeps them now)
    const FORMS = [
        '=LOOKUP(1,A1:A3,B1:B3)+1@2', '=LOOKUP(1,A1:A3,B1:B3)+A1 @B1', '=LOOKUP(1,A1:A3,B1:B3)+1 A1', '=LOOKUP(1,A1:A3,B1:B3)&"x" A1',
        '=LOOKUP(1,A1:A3,B1:B3)+(A1) ()', '=LOOKUP(1,A1:A3,B1:B3)+SUM(1) ()',
    ];
    it(`each of the ${FORMS.length} forms is kept`, () => {
        expect(notKept(FORMS)).toEqual([]);
    });
});

describe('Reviewer B\'s f11: every formula set whose run never ended has a formula kept [REQ-AD144, REQ-AD177, REQ-AD180]', () => {
    // the sets of B's f11 logs with a verdict of never ending (the watcher killed the thread, or no rest in the turns),
    // 2 of more than 400 characters left out (g2-all, g2-p2: bisected by B to g2s6; g5-all to g5-lam1, both here)
    const SETS: Array<[string, string[]]> = [
        ['cr0', ['=LOOKA:AUP']], ['cr13', ['=LOOKA:AUP+1']], ['cr14', ['=-LOOKA:AUP']], ['cr8', ['=SUM(LOOKA:AUP)']],
        ['cr9', ['=ISBLANK(LOOKA:AUP)']], ['cs10', ['=LOOKA:AAAAA']], ['cs3', ['=AUP:LOOKA']], ['cs7', ['=AUP:ZZZZZ']],
        ['cs8', ['=ZZZZZ:AUP']], ['cs9', ['=AAAAAA:AUP']], ['e-50-a1', ['=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):(1:1))']],
        ['e-m01-a1', ['=@ROrngUNDBANK(1.2.3,A1):B1']], ['g2s6', ['=LOOKA:AUP']], ['g5-lam1', ["=-LAMBDA(F.TEST('Tab2'!A1,B1#)%)"]],
        ['lam0', ['=-LAMBDA(1)']], ['lam1', ['=-LAMBDA()']], ['lam12', ['=-lambda(x,x)']], ['lam13', ['=-_xlfn.LAMBDA(x,x)']],
        ['lam3', ['=-LAMBDA(x,x)']], ['lam5', ['=--LAMBDA(x,x)']], ['lam6', ['=@LAMBDA(x,x)']], ['lm2', ['=1+-LAMBDA(x,x)']],
        ['lm3', ['=SUM(-LAMBDA(x,x))']], ['lm4', ['=-LAMBDA(x,x)+1']], ['lm5', ['=IF(1,-LAMBDA(x,x))']], ['lm8', ['=SUM(@LAMBDA(x,x))']],
        ['lm9', ['=A1&-LAMBDA(x,x)']],
        ['m01', ['={"a^",TRUE;#N/A,2}', '=@ROrngUNDBANK(1.2.3,A1):B1']], ['m05', ['={"a^",TRUE;#N/A,2}', '=@ROrngUNDBANK(1,A1):B1']],
        ['m06', ['={"a^",TRUE;#N/A,2}', '=@ROrngUNDBANK(A1):B1']], ['m07', ['={"a^",TRUE;#N/A,2}', '=@ROrngUNDBANK(1.2.3,A1):A1']],
        ['n01', ['=@ROrngUNDBANK(A1):B1']], ['n03', ['=@RNOSUCH(A1):B1']], ['n13', ['=@UNDBANK(A1):B1']],
        ['pair-rev', ['={"a^",TRUE;#N/A,2}', '=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):(1:1))']],
        ['s02', ['=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):(1:1))', '={"a^",TRUE;#N/A,2}']],
        ['s06', ['={"a^",TRUE;#N/A,2}', '=@ROrngUNDBANK(1.2.3,A1):(1:1)']], ['s09', ['={1,2;3,4}', '=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):(1:1))']],
        ['s10', ['=SEQUENCE(2,2)', '=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):(1:1))']],
        ['s14', ['={"a^",TRUE;#N/A,2}', '=x<>false^-@(@ROrngUNDBANK(1.2.3,A1):B1)']], ['t02', ['=@ROrngUNDBANK(A1):@ROrngUNDBANK(A1)']],
        ['t03', ['=SUM(@ROrngUNDBANK(A1):B1)']], ['t06', ['=@ROrngUNDBANK(A1,B1):B1']], ['t07', ['=@Rorngundbank(a1):b1']],
        ['t10', ['=@SUMIFSX(A1):B1']], ['t11', ['=@MYCUSTOMFUNCTION(A1):B1']], ['t13', ['=@TEXTJOINX(A1):B1']], ['t14', ['=+@ROrngUNDBANK(A1):B1']],
    ];
    it(`each of the ${SETS.length} sets has a formula kept`, () => {
        expect(SETS.filter(([, fs]) => notKept(fs).length === fs.length).map(([n]) => n)).toEqual([]);
    });
});

describe('What shape 9 keeps that the engine ends, and what no shape reads [LIM-AD58, LIM-204, LIM-AD59, LIM-205, LIM-AD57, LIM-203]', () => {
    it('kept, although B measured the engine at rest (the rule reads the text, not what the engine would allocate)', () => {
        // B's f03: 305 MB, 199 MB, 199 MB of heap, at rest; a range of defined names (`Sales:Tax`) the rule cannot tell from words
        expect(notKept(['=SUM(A1:A1048577)', '=SUM(1:99999999)', '=SUM(A:AAAAAA)', '=SUM(Sales:Tax)'])).toEqual([]);
    });
    it('not read: sizes the formula computes or the data give (B\'s QB2, QB4), left to the engine (LIM-AD59); the area of an in-bounds range, held since the area triage by the area it names (REQ-AD182: the engine reads each of its cells, ASM-AD135)', () => {
        const forms = ['=MAKEARRAY(5000,5000,LAMBDA(r,c,r+c))', '=EXPAND(A1,1000000,1000)', '=MUNIT(A1)', '=SEQUENCE(100000000)', '=INDIRECT("A1:A99999999")', '=OFFSET(A1,0,0,99999999,1)'];
        // `1:1048576` is 1 048 576 rows of Tab1's 8 columns; the whole sheet, alone or three-dimensional
        const areas = ['=SUM(ROW(1:1048576)*COLUMN(A:Z))', '=SUM(Tab1!A1:XFD1048576)', '=SUM(Tab1:Tab2!A1:XFD1048576)'];
        // the scan workbook's extents (`scanExtents()`), written out: the code before the triage has none
        const book = { sheets: [{ id: 's1', name: 'tab1', rows: 16, cols: 8 }, { id: 's2', name: 'tab2', rows: 12, cols: 6 }], at: new Map([['tab1', 0], ['tab2', 1]]) };
        const held = (f: string): boolean => killing(f, SCAN_SHEETS, book as never);
        expect([forms.filter((f) => !held(f)), areas.filter((f) => !held(f))]).toEqual([forms, []]);
        // without the workbook's extents no area is counted (the calls of before the triage)
        expect(notKept(areas)).toEqual(areas);
    });
});

describe('Let through: the ranges, calls and chains an application writes end in the bare engine [REQ-AD177, LIM-AD43, LIM-AD58, LIM-204]', () => {
    const FORMS = [
        '=SUM(A1:A3)', '=A1:B3', '=$A$1:$B$3', '=SUM(Tab2!A1:Tab2!B3)', "=SUM('Tab2'!A1:B3)", '=SUM(A:C)', '=SUM(1:3)', '=SUM($A:$C)',
        '=SUM(B1 :B3)', '=SUM(B1: B3)', '=SUM(A1:XFD3)',
        // a call that may return a reference at a range's end, `@` before the three measured (B's n09, n10)
        '=INDEX(A1:A3,1):B1', '=SUM(OFFSET(A1,0,0):INDEX(A1:A3,3))', '=@INDEX(A1:A3,1):B1', '=@OFFSET(A1,1,0):B1', '=@CHOOSE(1,A1):B1',
        // an invoked LAMBDA with a unary operator, and one inside
        '=-LAMBDA(x,x)(1)', '=@LAMBDA(x,x)(1)', '=LAMBDA(x,-x)(1)',
        // a unary `+` before one not invoked (the engine's lexer drops it)
        '=+LAMBDA(x,x)', '=SUM(+LAMBDA(x,x))',
        // chains below the depth kept
        `=SUM(${chain(1000)})`, `=SUM(${inter(300)})`, nest(300, chain(500)),
    ];
    it(`each of the ${FORMS.length} forms is let through, and ends alone in the bare engine`, async () => {
        expect(FORMS.filter((f) => killing(f, SCAN_SHEETS)).map((f) => f.slice(0, 60))).toEqual([]);
        const never: string[] = [];
        for (const f of FORMS) if (!(await scanSettles([f], 1500))) never.push(f.slice(0, 60));
        expect(never).toEqual([]);
    }, 300_000);
    it('the scan\'s palette holds the round\'s shapes (REQ-AD180)', () => {
        expect(PALETTE).toEqual(expect.arrayContaining(['B01', 'B01:B03', '01:03', 'A1:A1048577', 'XFE:XFF', 'Sales:Tax', '@INDEX(A1:A3,1):B1', '@FOO(A1):B1', '-LAMBDA(x,x)', '@LAMBDA(x,x)']));
    });
});

describe('Three-dimensional references: a sheet the workbook holds before `:` and a reference on a sheet (after the final probes: r15b\'s c07) [REQ-AD177, ASM-AD127, LIM-AD58, LIM-204, REQ-AD190]', () => {
    const BOOK = heldSheets(['Sheet1', 'Sheet2', 'Sheet3', 'Jan', 'Feb', 'Mar', 'Sales', 'Tax', '工作表1', '工作表3', 'Tab1', 'Tab2']);
    // Excel's own form with the sheet names an application gives (Univer's own `Sheet1`): the round's shape 9 read the
    // first name as a column past XFD (or a column against a cell) and kept them
    const LET = [
        '=SUM(Sheet1:Sheet3!A1)', '=SUM(Sheet3:Sheet1!A1)', '=SUM(sheet1:Sheet3!A1)', '=SUM(Sheet1:Sheet3!A1:B2)', '=SUM(Sheet1:Sheet3!A:A)',
        '=Sheet1:Sheet3!A1', '=SUM( Sheet1 : Sheet3!A1 )', '=SUM(Jan:Mar!B2)', '=AVERAGE(Jan:Feb!A1)', '=SUM(Sales:Tax!A1)',
        '=SUM(工作表1:工作表3!A1)', '=SUM(Sheet1:Sheet3!A1,Jan:Mar!B2)', '=-Sheet1:Sheet3!A1', '=SUM(Tab1:Tab2!A:A)',
    ];
    const KEPT = [
        // the first name no sheet held: the engine takes the union of what the two sides evaluate to (ASM-AD127)
        '=SUM(Nope:Tab1!A1)', '=SUM(LOOKA:Tab2!A1)', '=SUM(A99999999:Tab2!A1)', '=SUM(Sheet9:Tab2!A1)',
        // no sheet on the right: no three-dimensional reference, the left end read as a column (shape 9)
        '=SUM(Sheet1:B2)', '=SUM(Jan:B2)', '=SUM(Tab2!A1:Sheet1)',
        // a quoted first sheet (the engine: #NAME?), three sheets, a right end that is no reference in bounds
        "=SUM('Sheet1':Sheet3!A1)", '=SUM(Sheet1:Sheet2:Sheet3!A1)', '=SUM(Sheet1:Sheet3!A1048577)', '=SUM(Sheet1:Sheet3!LOOKA)',
        // CELL and FORMULATEXT with any three-dimensional reference (shape 6), a sheet not held on the right
        '=CELL("address",Sheet1:Sheet3!A1)', '=FORMULATEXT(Jan:Mar!B2)', '=SUM(Sheet1:Nope!A1)',
        // whole rows on the right: held in any function since round 17 (REQ-AD190, ASM-AD140; `SUM` computes them, the
        // over-holding of LIM-AD58); this list let it through before
        '=SUM(Sheet1:Sheet3!1:2)',
    ];
    it(`the ${LET.length} forms are let through`, () => {
        expect(LET.filter((f) => killing(f, BOOK))).toEqual([]);
    });
    it(`the ${KEPT.length} forms next to them are kept`, () => {
        expect(KEPT.filter((f) => !killing(f, BOOK))).toEqual([]);
    });
    it('the bare engine computes them and rests: three sheets of A1 = 1, 2, 3, then Sheet1!A1 = 100', async () => {
        const forms = ['=SUM(Sheet1:Sheet3!A1)', '=SUM(sheet1:Sheet2!A1)', '=SUM(Sheet1:Sheet3!A1:B2)', '=-Sheet1:Sheet3!A1'];
        const b = emptyBook();
        ['Sheet1', 'Sheet2', 'Sheet3'].forEach((name, i) => {
            b.sheets.set(`s${i}`, extractSheet({ name, rowCount: 4, columnCount: 3, cellData: { 0: { 0: { v: i + 1, t: 2 } }, 1: { 1: { v: (i + 1) * 10, t: 2 } } } } as never));
            b.order.push(`s${i}`);
        });
        b.sheets.set('out', extractSheet({ name: 'Out', rowCount: 6, columnCount: 2, cellData: Object.fromEntries(forms.map((f, i) => [i, { 0: { f } }])) } as never));
        b.order.push('out');
        const h = headless(b, { formula: true, checkRuntime: false });
        try {
            const shown = () => {
                const ws = h.instances.getUnit<Workbook>(h.unitId, UniverInstanceType.UNIVER_SHEET)!.getSheetBySheetId('out')!;
                return forms.map((_, i) => shownCell(ws, i, 0)?.v);
            };
            expect(await engineSettled([h], 1500)).toBe(true);
            const before = shown();
            h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's0', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { v: 100, t: 2 } });
            expect(await engineSettled([h], 1500)).toBe(true);
            expect([before, shown()]).toEqual([[6, 3, 66, -1], [105, 102, 165, -100]]);
        } finally {
            h.dispose();
        }
    }, 60_000);
});
