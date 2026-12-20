/**
 * Round 20 of the Univer adapters (docs/reviews/2026-12-16-r20-triage-adapters.md):
 *
 *  - R20A-B2 (REQ-AD211, LIM-228): an edit of cells no formula of the workbook reads, none a formula and none in an
 *    array's range, makes no run of the stable result due (`Unread`, `formulaReads`): a workbook holding an array over
 *    whole columns paid two forced full calculations for every such edit. What the gate reads as read still runs; the
 *    author, another client and a fresh Univer show the same at rest either way;
 *  - R20A-A3 and R20A-B5 (LIM-AD35, ASM-AD148): the oracle's volatile reach admits a stray spilled value only below and
 *    right of a volatile formula that may give an array, on its sheet; A's v01, B's o01 and the controls that kill B's
 *    m23, m24, m27, m28 and A's M9 (the reach no wider than written).
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { SetRangeValuesCommand, SetRowHiddenCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet } from '@univer-collab/ot';
import { compareUnivers } from '../../testkit/src/engine-sim';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { maySpill, volatileReach } from '../../testkit/src/volatile';
import { readBook, UniverEditor } from '../src/index';
import { TRIGGER_CALCULATION } from '../src/univer/engine';
import { formulaReads } from '../src/univer/reads';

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

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function joiner(book: Book, name: string): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
    open.push(ed);
    ed.onDirty(() => {});
    ed.load(cloneBook(book));
    return { h, ed, name };
}

async function compareSides(sides: Side[], max = 4): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    const { h: o, run } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    if (!run.converged) out.push(`(oracle: ${run.passes} passes, not converged)`);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), max)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), max)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}

const NAMES = new Map([['tab1', 's1'], ['tab2', 's2'], ['my tab', 's3']]);
const R = (sheet: string, r0: number, c0: number, r1 = r0, c1 = c0) => ({ sheet, r0, c0, r1, c1 });
const areas = (x: ReturnType<typeof formulaReads>) => (x === 'all' ? 'all' : x.map((g) => R(g.sheet, g.r0, g.c0, g.r1, g.c1)));

describe('R20A-B2: what a formula reads, as written (`formulaReads`, REQ-AD211)', () => {
    const CASES: Array<[string, string, ReturnType<typeof areas>]> = [
        ['a cell', '=A1+1', [R('s1', 0, 0)]],
        ['a range, absolute or not, either end first', '=SUM($B$2:A1)', [R('s1', 0, 0, 1, 1)]],
        ['whole columns', '=A:A*2', [R('s1', 0, 0, Number.POSITIVE_INFINITY, 0)]],
        ['whole rows', '=SUM(3:4)', [R('s1', 2, 0, 3, Number.POSITIVE_INFINITY)]],
        ['another sheet, by name in any case', '=tab2!B2', [R('s2', 1, 1)]],
        ['a quoted sheet name', "='My Tab'!C3", [R('s3', 2, 2)]],
        ['a text and an error are no references', '=IF(A1="B2:C3",#N/A,1)', [R('s1', 0, 0)]],
        ['a function name that looks like a cell', '=LOG10(A2)', [R('s1', 1, 0)]],
        ['SUMIF reads anything: its resize of a reference leaks to other formulas (ASM-AD84, LIM-AD41)', '=SUMIF(A1:A3,">0",H1)', 'all'],
        ['AVERAGEIF and LOOKUP read anything (the same)', '=AVERAGEIF(A1:A3,">1",B1)+LOOKUP(2,A1:A3,C1)', 'all'],
        ['a volatile function reads anything: an edit brings its new value (R10A-A3)', '=RAND()*0+A1', 'all'],
        ['NOW and TODAY read anything (R11A-A2)', '=TODAY()-NOW()', 'all'],
        ['a function whose name only begins like one of these is another function', '=TODAYS(A1)', [R('s1', 0, 0)]],
        ['INDIRECT reads anything', '=INDIRECT("A1")', 'all'],
        ['OFFSET reads anything', '=SUM(OFFSET(A1,1,1))', 'all'],
        ['a defined name reads anything', '=myName*2', 'all'],
        ['a spill reference reads anything', '=SUM(A1#)', 'all'],
        ['a table reads anything', '=SUM(Table1[Col])', 'all'],
        ['a three-dimensional span reads anything', '=SUM(Tab1:Tab2!B1)', 'all'],
        ['a sheet the workbook does not have reads anything', '=Tab9!A1', 'all'],
        ['a range operator not between two addresses reads anything', '=SUM(A1:INDEX(B:B,3))', 'all'],
        ['a LET variable reads anything', '=LET(x,A1,x+1)', 'all'],
        ['an implicit intersection reads anything', '=@A1:A3', 'all'],
        ['TRUE and FALSE are no names', '=IF(TRUE,A1,FALSE)', [R('s1', 0, 0)]],
    ];
    for (const [what, f, want] of CASES) it(`${what}: ${f}`, () => expect(areas(formulaReads(f, 's1', NAMES))).toEqual(want));
});

/**
 * Tab1 (s1, 30 x 12): A1:A6 1..6, H1:H6 10..60, C1 `=SORT(A1:A6)` (an array, C1:C6), E1 `=SUM(Tab2!A1:A3)`, and `extra`;
 * Tab2 (s2, 10 x 6): A1:A3 1..3, B5 5. An array: every edit that the formulas may read makes a run of the stable result due
 * (REQ-AD122 item 2).
 */
function book(extra: Record<number, Record<number, unknown>> = {}): Book {
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 7: { v: (r + 1) * 10, t: 2 } };
    d[0]![2] = { f: '=SORT(A1:A6)' };
    d[0]![4] = { f: '=SUM(Tab2!A1:A3)' };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
    return extractBook({
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: ['s1', 's2'],
        sheets: {
            s1: { id: 's1', name: 'Tab1', rowCount: 30, columnCount: 12, cellData: d },
            s2: { id: 's2', name: 'Tab2', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } }, 4: { 1: { v: 5, t: 2 } } } },
        },
    } as never);
}

const forcedOn = (h: Headless) => {
    let n = 0;
    h.commands.beforeCommandExecuted((i) => {
        if (i.id === TRIGGER_CALCULATION && (i.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) n++;
    });
    return () => n;
};
type Cell = Record<string, unknown>;
const writeOn = (s: Side, sheet: string, r: number, c: number, cell: Cell) => s.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: { startRow: r, endRow: r, startColumn: c, endColumn: c }, value: { [r]: { [c]: cell } } });

/** One edit on the author; the author's forced full calculations for it; the author, a client given its operations and a fresh Univer at rest. */
async function gated(model: Book, sheet: string, r: number, c: number, cell: Cell): Promise<{ forced: number; diffs: string[] }> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    await engineSettled([A.h, B.h]);
    A.ed.flush();
    const forced = forcedOn(A.h);
    await writeOn(A, sheet, r, c, cell);
    await engineSettled([A.h]);
    const ops = A.ed.flush();
    B.ed.apply(ops);
    await engineSettled([A.h, B.h]);
    return { forced: forced(), diffs: await compareSides([A, B]) };
}

const num = (v: number) => ({ v, t: 2 });
describe('R20A-B2: an edit no formula reads makes no run due; one a formula may read does [REQ-AD211, REQ-AD122, REQ-AD127, LIM-228]', () => {
    const CASES: Array<[string, () => Book, string, number, number, Cell, boolean]> = [
        ['a value in H10, which nothing reads', () => book(), 's1', 9, 7, num(7), false],
        ['a value in Tab2!B5, which nothing reads', () => book(), 's2', 4, 1, num(9), false],
        ['a style only, in J20', () => book(), 's1', 19, 9, { s: { bl: 1 } }, false],
        ['a value in A3, which the array reads', () => book(), 's1', 2, 0, num(9), true],
        ['a value in C4, in the array\'s range', () => book(), 's1', 3, 2, num(9), true],
        ['a value in C8, below the array: no array range there', () => book(), 's1', 7, 2, num(9), false],
        ['a value in Tab2!A2, which E1 reads', () => book(), 's2', 1, 0, num(9), true],
        ['a formula written into H10', () => book(), 's1', 9, 7, { f: '=1+1' }, true],
        ['a value over the formula E1', () => book(), 's1', 0, 4, num(9), true],
        ['H10, a whole column read (=SUM(H:H))', () => book({ 10: { 10: { f: '=SUM(H:H)' } } }), 's1', 9, 7, num(7), true],
        ['G10, beside a whole column read (=SUM(H:H))', () => book({ 10: { 10: { f: '=SUM(H:H)' } } }), 's1', 9, 6, num(7), false],
        ['H15, a whole row read (=SUM(15:15))', () => book({ 20: { 0: { f: '=SUM(15:15)' } } }), 's1', 14, 7, num(7), true],
        ['H3, resized by SUMIF from H1 (ASM-AD84)', () => book({ 10: { 10: { f: '=SUMIF(A1:A3,">0",H1)' } } }), 's1', 2, 7, num(7), true],
        ['H10, and a formula calls SUMIF (its resize leaks to other formulas, LIM-AD41)', () => book({ 10: { 10: { f: '=SUMIF(A1:A3,">0",H1)' } } }), 's1', 9, 7, num(7), true],
        ['H10, and a formula calls RAND (an edit brings a new value, R10A-A3)', () => book({ 10: { 10: { f: '=RAND()' } } }), 's1', 9, 7, num(7), true],
        ['H10, and a formula calls TODAY (an edit brings the new day, R11A-A2)', () => book({ 10: { 10: { f: '=TODAY()' } } }), 's1', 9, 7, num(7), true],
        ['H10, and a formula reads INDIRECT', () => book({ 10: { 10: { f: '=INDIRECT("A1")' } } }), 's1', 9, 7, num(7), true],
        ['H10, and a formula reads a three-dimensional span', () => book({ 10: { 10: { f: '=SUM(Tab1:Tab2!K20)' } } }), 's1', 9, 7, num(7), true],
        ['H10, and a formula reads a defined name', () => book({ 10: { 10: { f: '=IFERROR(myName*2,0)' } } }), 's1', 9, 7, num(7), true],
        ['I5, read by a member of a shared formula (=I1*2 from J1 to J6 reads I1:I6)', () => book({ 0: { 9: { f: '=I1*2', si: 'g1' } }, 1: { 9: { si: 'g1' } }, 2: { 9: { si: 'g1' } }, 3: { 9: { si: 'g1' } }, 4: { 9: { si: 'g1' } }, 5: { 9: { si: 'g1' } } }), 's1', 4, 8, num(7), true],
        ['I8, past what the shared formula reads', () => book({ 0: { 9: { f: '=I1*2', si: 'g1' } }, 1: { 9: { si: 'g1' } }, 2: { 9: { si: 'g1' } }, 3: { 9: { si: 'g1' } }, 4: { 9: { si: 'g1' } }, 5: { 9: { si: 'g1' } } }), 's1', 7, 8, num(7), false],
        ['K1, where a blocked array would spill (=SEQUENCE(1,3) at I1, K1 holds 1: blocked keeps its range, ASM-AD152)', () => book({ 0: { 8: { f: '=SEQUENCE(1,3)' }, 10: { v: 1, t: 2 } } }), 's1', 0, 10, { v: null }, true],
    ];
    for (const [what, model, sheet, r, c, cell, read] of CASES) {
        it(`${what}: ${read ? 'a run' : 'no forced calculation'}; the same at rest`, async () => {
            const x = await gated(model(), sheet, r, c, cell);
            if (read) expect(x.forced, 'forced full calculations (a run)').toBeGreaterThan(0);
            else expect(x.forced, 'forced full calculations').toBe(0);
            // RAND's value is each client's own (LIM-141): no comparison there
            if (!what.includes('calls RAND')) expect(x.diffs).toEqual([]);
        }, 60_000);
    }

    it('what the formulas read is taken again after a formula is written and after a load', async () => {
        const A = joiner(book(), 'A');
        await engineSettled([A.h]);
        A.ed.flush();
        const forced = forcedOn(A.h);
        const step = async (fn: () => Promise<unknown>): Promise<number> => {
            const n0 = forced();
            await fn();
            await engineSettled([A.h]);
            A.ed.flush();
            return forced() - n0;
        };
        expect(await step(() => writeOn(A, 's1', 19, 7, num(1))), 'H20, which nothing reads').toBe(0);
        expect(await step(() => writeOn(A, 's1', 0, 6, { f: '=H20*2' })), 'a formula that reads H20 written into G1').toBeGreaterThan(0);
        expect(await step(() => writeOn(A, 's1', 19, 7, num(2))), 'H20, which G1 reads now').toBeGreaterThan(0);
        expect(await step(() => writeOn(A, 's1', 9, 9, num(1))), 'J10, which nothing reads').toBe(0);
        A.ed.load(book({ 10: { 10: { f: '=SUM(J:J)' } } }));
        await engineSettled([A.h]);
        A.ed.flush();
        expect(await step(() => writeOn(A, 's1', 9, 9, num(2))), 'J10 after a load of a workbook that reads column J').toBeGreaterThan(0);
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        expect(shownDiff(shownState(o), shownState(A.h), 4)).toEqual([]);
    }, 60_000);

    it('unread and read edits in turn, a row hidden between, on two clients: the same as a fresh Univer at rest after each', async () => {
        const model = book({ 10: { 10: { f: '=SUBTOTAL(109,H1:H6)' } }, 12: { 0: { f: '=SEQUENCE(1,2+A1)' } } });
        const A = joiner(model, 'A');
        const B = joiner(model, 'B');
        await engineSettled([A.h, B.h]);
        const steps: Array<(s: Side) => Promise<unknown>> = [
            (s) => writeOn(s, 's1', 20, 9, num(1)),
            (s) => writeOn(s, 's1', 0, 0, num(4)),
            (s) => writeOn(s, 's1', 21, 9, num(2)),
            (s) => s.h.commands.executeCommand(SetRowHiddenCommand.id, { unitId: 'wb', subUnitId: 's1', ranges: [{ startRow: 2, endRow: 2, startColumn: 0, endColumn: 11 }] }),
            (s) => writeOn(s, 's1', 22, 9, num(3)),
            (s) => writeOn(s, 's1', 1, 7, num(99)),
            (s) => writeOn(s, 's2', 7, 5, num(5)),
        ];
        for (const [i, step] of steps.entries()) {
            const [from, to] = i % 2 ? [B, A] : [A, B];
            await step(from);
            await engineSettled([from.h]);
            to.ed.apply(from.ed.flush());
            await engineSettled([A.h, B.h]);
            expect(await compareSides([A, B]), `after step ${i + 1}`).toEqual([]);
        }
    }, 120_000);
});

describe('R20A-A3, R20A-B5: the oracle\'s volatile reach takes strays only below and right of a volatile formula that may give an array (`maySpill`) [LIM-AD35, ASM-AD148]', () => {
    it('`maySpill`: what may give an array', () => {
        for (const f of ['=RAND()', '=NOW()*2', '=ROUND(RAND()*10,0)', '=IF(RAND()>0.5,A1,B2)', '="A:B"&RAND()', '=TRUE']) expect(maySpill(f), f).toBe(false);
        for (const f of ['=RANDARRAY(2)', '=SEQUENCE(1+0*RAND())', '=A1:B2*RAND()', '={1,2}*RAND()', '=myName*RAND()', "='Tab 2'!A1:A3+RAND()", '=_xlfn.RANDARRAY(1)']) expect(maySpill(f), f).toBe(true);
    });

    type At = [number, number];
    /** Plan (s1) and Other (s2), 20 x 10; `vol` at `at` of `sheet`. */
    function strayBook(vol?: { sheet: string; at: At; f: string }): Book {
        const sheet = (id: string, name: string) => ({
            id, name, rowCount: 20, columnCount: 10,
            cellData: { 0: { 0: { v: 1, t: 2 } }, 2: { 1: { v: 'x', t: 1 }, 2: { v: 3.5, t: 2 } }, ...(vol?.sheet === id ? { [vol.at[0]]: { [vol.at[1]]: { f: vol.f } } } : {}) },
        });
        return extractBook({ id: 'wb', sheetOrder: ['s1', 's2'], name: 'b', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheets: { s1: sheet('s1', 'Plan'), s2: sheet('s2', 'Other') } } as never);
    }
    /** B's o01: a stray spilled value 777 planted in the engine's runtime array state, as a defect of the adapters would leave it; the project's comparison. */
    async function plant(vol: { sheet: string; at: At; f: string } | undefined, stray: { sheet: string; at: At }): Promise<{ diffs: string[]; shown: string | undefined; reach: string[] }> {
        const h = headless(placeholder(), { formula: true, checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
        open.push(ed);
        ed.onDirty(() => {});
        ed.load(strayBook(vol));
        await engineSettled([h]);
        ed.flush();
        const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaCellData(): Record<string, Record<string, Record<number, Record<number, unknown>>>> };
        const bySheet = (fdm.getArrayFormulaCellData()[h.unitId] ??= {});
        ((bySheet[stray.sheet] ??= {})[stray.at[0]] ??= {})[stray.at[1]] = { v: 777, t: 2 };
        const shown = shownState(h).get(`${stray.sheet}!${stray.at[0]},${stray.at[1]}`);
        const reach = [...volatileReach(readBook(h), [h])];
        ed.dispose();
        return { diffs: await compareUnivers([h]), shown, reach };
    }
    const F6 = (f: string) => ({ sheet: 's1', at: [5, 5] as At, f });
    const CASES: Array<[string, { sheet: string; at: At; f: string } | undefined, { sheet: string; at: At }, boolean]> = [
        ['no volatile formula: the stray at E5', undefined, { sheet: 's1', at: [4, 4] }, true],
        ['=RAND() in A1 (one evaluation, no spill): the stray at E5 below and right of it', { sheet: 's1', at: [0, 0], f: '=RAND()' }, { sheet: 's1', at: [4, 4] }, true],
        ['=NOW() in A1: the stray at E5', { sheet: 's1', at: [0, 0], f: '=NOW()' }, { sheet: 's1', at: [4, 4] }, true],
        ['=SEQUENCE(2) in A1, no volatile call (evaluated once): the stray at E5', { sheet: 's1', at: [0, 0], f: '=SEQUENCE(2)' }, { sheet: 's1', at: [4, 4] }, true],
        ['=SEQUENCE(1+0*RAND()) at F6: the stray at H9, below and right of it (the reach: hidden, ASM-AD148)', F6('=SEQUENCE(1+0*RAND())'), { sheet: 's1', at: [8, 7] }, false],
        ['=SEQUENCE(1+0*RAND()) at F6: the stray at F10, in its column below (hidden)', F6('=SEQUENCE(1+0*RAND())'), { sheet: 's1', at: [9, 5] }, false],
        ['=SEQUENCE(1+0*RAND()) at F6: the stray at E5, above and left (A\'s M9)', F6('=SEQUENCE(1+0*RAND())'), { sheet: 's1', at: [4, 4] }, true],
        ['=SEQUENCE(1+0*RAND()) at F6: the stray at J3, above and right (B\'s m23, m27)', F6('=SEQUENCE(1+0*RAND())'), { sheet: 's1', at: [2, 9] }, true],
        ['=SEQUENCE(1+0*RAND()) at F6: the stray at E10, below and left (B\'s m23, m28)', F6('=SEQUENCE(1+0*RAND())'), { sheet: 's1', at: [9, 4] }, true],
        ['=SEQUENCE(1+0*RAND()) at F6: the stray at H9 of another sheet (B\'s m24)', F6('=SEQUENCE(1+0*RAND())'), { sheet: 's2', at: [8, 7] }, true],
    ];
    for (const [what, vol, stray, reported] of CASES) {
        it(`${what}: ${reported ? 'reported' : 'not reported'}`, async () => {
            const r = await plant(vol, stray);
            expect(r.shown, 'the stray shows').toBe('n:777|2');
            expect(r.reach.includes(`${stray.sheet}!${stray.at[0]},${stray.at[1]}`), `reach ${JSON.stringify(r.reach)}`).toBe(!reported);
            if (reported) expect(r.diffs.length, `diffs ${JSON.stringify(r.diffs)}`).toBeGreaterThan(0);
            else expect(r.diffs).toEqual([]);
        }, 60_000);
    }

    /** A's v01: a stray no volatile value made and its reader on another sheet, two clients, the property's comparison. */
    function v01(vol: Record<string, Record<number, Record<number, unknown>>>): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        const t1: Record<number, Record<number, unknown>> = { 2: { 2: { f: '=SEQUENCE(2)' } }, 0: { 3: { v: 5, t: 2 } } };
        const t2: Record<number, Record<number, unknown>> = { 0: { 0: { f: '=Tab1!F8*2+1' } } };
        for (const [sheet, rows] of Object.entries(vol)) for (const [r, row] of Object.entries(rows)) for (const [c, x] of Object.entries(row)) ((sheet === 's1' ? t1 : t2)[Number(r)] ??= {})[Number(c)] = x;
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 64, columnCount: 26, cellData: t1 } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 10, columnCount: 6, cellData: t2 } as never));
        b.order.push('s1', 's2');
        return b;
    }
    const V01: Array<[string, Record<string, Record<number, Record<number, unknown>>>]> = [
        ['no volatile formula', {}],
        ['=RAND() at Tab1!A1', { s1: { 0: { 0: { f: '=RAND()' } } } }],
        ['=NOW() at Tab1!A1', { s1: { 0: { 0: { f: '=NOW()' } } } }],
        ['=RAND() at Tab1!B2', { s1: { 1: { 1: { f: '=RAND()' } } } }],
        ['=RAND() on Tab2, and Tab1!A1 an array that reads it (=SEQUENCE(1+0*Tab2!E9))', { s2: { 8: { 4: { f: '=RAND()' } } }, s1: { 0: { 0: { f: '=SEQUENCE(1+0*Tab2!E9)' } } } }],
    ];
    for (const [what, vol] of V01) {
        it(`A's v01, ${what}: the stray at Tab1!F8 on one client and its reader Tab2!A1 are reported`, async () => {
            const model = v01(vol);
            const A = joiner(model, 'A');
            const B = joiner(model, 'B');
            await engineSettled([A.h, B.h]);
            A.ed.dispose();
            B.ed.dispose();
            const fdm = A.h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): unknown; getArrayFormulaCellData(): any };
            const range = structuredClone(fdm.getArrayFormulaRange());
            const data = structuredClone(fdm.getArrayFormulaCellData());
            ((data.wb ??= {}).s1 ??= {})[7] = { ...(data.wb.s1[7] ?? {}), 5: { v: 7, t: 2 } };
            A.h.commands.syncExecuteCommand('formula.mutation.set-array-formula-data', { arrayFormulaRange: range, arrayFormulaCellData: data }, { onlyLocal: true });
            A.h.commands.syncExecuteCommand(TRIGGER_CALCULATION, { forceCalculation: true }, { onlyLocal: true });
            await engineSettled([A.h, B.h]);
            const a = shownState(A.h);
            const b = shownState(B.h);
            expect([a.get('s1!7,5'), a.get('s2!0,0')], 'the stray and its reader on the first client').toEqual(['n:7|2', 'n:15|2']);
            expect(b.get('s2!0,0')).toBe('n:1|2');
            const failures = await compareUnivers([A.h, B.h]);
            expect(failures.length, 'the property\'s comparison reports the difference').toBeGreaterThan(0);
        }, 120_000);
    }
});
