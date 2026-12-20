/**
 * Round 21 of the Univer adapters (docs/reviews/2026-12-16-r21-triage-adapters.md), the reads of REQ-AD211:
 *
 *  - R21A-A1 (REQ-AD213, ASM-AD153, ASM-AD154): what the formulas read is taken as the engine builds its formulas
 *    (`buildSheetFormulaData`): every cell with a formula reads what its own text names, with an `si` or not; a member of a
 *    shared formula reads what any cell of its group with a formula reads, moved over the members; a member with no such
 *    cell on its sheet reads nothing. Before, a group was read only through its last cell with `f`, and a write only another
 *    such cell read was taken for unread: the author kept the result from before it at rest (A's p01). Each shape of the
 *    brief's list, as A's p01 checks it: the author, another client and a fresh Univer show the same at rest;
 *  - R21A-A2 (REQ-AD214, ASM-AD155, ASM-AD156): a token that is not an address, a number, an operator, `TRUE`, `FALSE` or a
 *    function's name reads everything, in any script (`=价格*2`, `=SUM(数据)` read nothing before); a called word shaped like
 *    an address that is no function of the engine reads everything; a workbook that holds a defined name reads everything
 *    (a name may be shaped like an address or called like a function). A's p07: the editor shows what a bare Univer
 *    holding the same name shows.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { holdsNames, TRIGGER_CALCULATION } from '../src/univer/engine';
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

const rest = (...hs: Headless[]) => engineSettled(hs);
const num = (v: number) => ({ v, t: 2 });
type Cell = Record<string, unknown>;
type Cells = Record<number, Record<number, unknown>>;
const write = (h: Headless, sheet: string, r: number, c: number, cell: Cell) =>
    h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: { startRow: r, endRow: r, startColumn: c, endColumn: c }, value: { [r]: { [c]: cell } } });
const shown = (h: Headless, sheet: string, r: number, c: number) => h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId(sheet)?.getCell(r, c)?.v;
const forcedOn = (h: Headless) => {
    let n = 0;
    h.commands.beforeCommandExecuted((i) => {
        if (i.id === TRIGGER_CALCULATION && (i.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) n++;
    });
    return () => n;
};

/**
 * Tab1 (s1, 20 x 12): `cells`; Tab2 (s2, 10 x 8): A1 1 and `two`, with `array` an array at F6 (`=SEQUENCE(2)`: every edit
 * a formula may read brings a run of the stable result, REQ-AD122 item 2).
 */
function book(cells: Cells, array = false, two: Cells = {}): Book {
    const t2: Cells = { 0: { 0: num(1) } };
    for (const [r, row] of Object.entries(two)) for (const [c, x] of Object.entries(row)) (t2[Number(r)] ??= {})[Number(c)] = x;
    if (array) (t2[5] ??= {})[5] = { f: '=SEQUENCE(2)' };
    return extractBook({
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: ['s1', 's2'],
        sheets: {
            s1: { id: 's1', name: 'Tab1', rowCount: 20, columnCount: 12, cellData: cells },
            s2: { id: 's2', name: 'Tab2', rowCount: 10, columnCount: 8, cellData: t2 },
        },
    } as never);
}

/**
 * A and B load `model` and rest; `peer`, operations no client's host wrote, applied on both; `prepare` on A (its
 * operations to B); then each write of `writes` on A, its operations to B, rest: after each step the author, B and a
 * fresh Univer of the model at rest.
 */
async function scenario(model: Book, writes: Array<[string, number, number, Cell]>, opts: { peer?: Op[]; prepare?: (a: Side) => Promise<unknown> } = {}): Promise<string[]> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    await rest(A.h, B.h);
    const out: string[] = [];
    if (opts.peer) {
        A.ed.apply(structuredClone(opts.peer));
        B.ed.apply(structuredClone(opts.peer));
        await rest(A.h, B.h);
        for (const d of await compareSides([A, B])) out.push(`after the peer's operations: ${d}`);
    }
    if (opts.prepare) {
        await opts.prepare(A);
        await rest(A.h);
        B.ed.apply(A.ed.flush());
        await rest(A.h, B.h);
        for (const d of await compareSides([A, B])) out.push(`after the host's write: ${d}`);
    }
    for (const [sheet, r, c, cell] of writes) {
        await write(A.h, sheet, r, c, cell);
        await rest(A.h);
        B.ed.apply(A.ed.flush());
        await rest(A.h, B.h);
        for (const d of await compareSides([A, B])) out.push(`after ${sheet}!${r},${c}: ${d}`);
    }
    return out;
}

const NAMES = new Map([['tab1', 's1'], ['tab2', 's2']]);
const R = (sheet: string, r0: number, c0: number, r1 = r0, c1 = c0) => ({ sheet, r0, c0, r1, c1 });
const areas = (x: ReturnType<typeof formulaReads>) => (x === 'all' ? 'all' : x.map((g) => R(g.sheet, g.r0, g.c0, g.r1, g.c1)));
const g = (f: string) => ({ f, si: 'g' });
const m = { si: 'g' };

describe('R21A-A1: what the formulas read, as the engine builds them (`indexOf`) [REQ-AD213, REQ-AD211, ASM-AD153, ASM-AD154]', () => {
    // [what, Tab1's cells, writes on Tab1 that the formulas read as the engine computes them]
    const CASES: Array<[string, Cells, Array<[number, number]>]> = [
        ['control: D1 =H1 alone, a group D2 =B1 and D3', { 0: { 1: num(2), 3: { f: '=H1' }, 7: num(5) }, 1: { 3: g('=B1') }, 2: { 3: m } }, [[0, 7]]],
        ["A's p01: D1 and D2 of one group each hold a formula (=H1, =B1), D3 a member; H1 is read by D1 alone", { 0: { 1: num(2), 3: g('=H1'), 7: num(5) }, 1: { 3: g('=B1') }, 2: { 3: m } }, [[0, 7]]],
        ['D2 of the group holds a text that is no formula (B1): a member of D1\'s =H1, which reads H2', { 0: { 1: num(2), 3: g('=H1'), 7: num(5) }, 1: { 3: { f: 'B1', si: 'g' }, 7: num(6) } }, [[1, 7]]],
        ['the cell with the formula after its members (D3 =H3, members D1, D2): D1 reads H1', { 0: { 3: m, 7: num(5) }, 1: { 3: m, 7: num(6) }, 2: { 3: g('=H3'), 7: num(7) } }, [[0, 7], [1, 7]]],
        ['three cells with a formula in one group, members between them', { 0: { 3: g('=H1'), 7: num(5) }, 1: { 3: m, 7: num(6) }, 2: { 3: g('=I3*2'), 8: num(3) }, 3: { 3: m, 8: num(4) }, 4: { 3: g('=J5+1'), 9: num(8) }, 5: { 3: m } }, [[0, 7], [2, 8], [4, 9], [5, 9]]],
        ['an end that is not anchored passes the anchored one (D6 =SUM(H5:$H$3), members D1 to D5: D2 reads H1:H3)', { 0: { 3: m, 7: num(1) }, 1: { 3: m, 7: num(2) }, 2: { 3: m, 7: num(3) }, 3: { 3: m, 7: num(4) }, 4: { 3: m, 7: num(5) }, 5: { 3: g('=SUM(H5:$H$3)') } }, [[0, 7], [1, 7]]],
        ['both ends not anchored, members above and below the cell with the formula (F5 =SUM(H6:I7); D3 reads F4:G5, E4 G5:H6, G6 I7:J8)', { 2: { 3: m }, 3: { 4: m }, 4: { 5: g('=SUM(H6:I7)'), 6: num(1) }, 5: { 6: m, 7: num(3) }, 7: { 9: num(4) } }, [[4, 6], [5, 7], [7, 9]]],
        ['a formula with a `ref` and an `si` and a second cell of the group with a formula (D1 =H1 ref D1:E2, D2 =B1, D3 member)', { 0: { 1: num(2), 3: { f: '=H1', si: 'g', ref: 'D1:E2' }, 7: num(5) }, 1: { 3: g('=B1') }, 2: { 3: m } }, [[0, 7], [1, 4]]],
        ['a member with a `ref` (D2 ref J1:J2) and a cell with a formula and a `ref` but no `si` (E1 =H2 ref K1:K2)', { 0: { 3: g('=H1'), 4: { f: '=H2', ref: 'K1:K2' }, 7: num(5) }, 1: { 3: { si: 'g', ref: 'J1:J2' }, 7: num(6) } }, [[1, 7], [1, 9], [1, 10]]],
        ['a called word shaped like an address (D1 =H1(2))', { 0: { 3: { f: '=H1(2)' }, 7: num(5) } }, [[0, 7]]],
    ];
    for (const array of [false, true]) {
        for (const [what, cells, writes] of CASES) {
            it(`${what}${array ? ', in a workbook with an array' : ''}: the same at rest after each read write`, async () => {
                const out = await scenario(book(cells, array), writes.map(([r, c], i) => ['s1', r, c, num(70 + i)] as [string, number, number, Cell]));
                expect(out).toEqual([]);
            }, 120_000);
        }
    }

    for (const array of [false, true]) {
        it(`the host writes {f:=H1, si:g} into D1 of a group whose formula is in D2 (REQ-AD125's shape)${array ? ', in a workbook with an array' : ''}; then H1`, async () => {
            const cells = { 0: { 1: num(2), 7: num(5) }, 1: { 3: g('=B1') }, 2: { 3: m } };
            const out = await scenario(book(cells, array), [['s1', 0, 7, num(70)]], { prepare: (a) => write(a.h, 's1', 0, 3, g('=H1')) });
            expect(out).toEqual([]);
        }, 120_000);
    }

    it("a peer (B's host) writes two cells of one group with a formula; then B writes H1 and A only applies (A's p01, no host code on A)", async () => {
        const model = book({ 0: { 1: num(2), 7: num(5) } }, true);
        const A = joiner(model, 'A');
        const B = joiner(model, 'B');
        await rest(A.h, B.h);
        await B.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 2, startColumn: 3, endColumn: 3 }, value: { 0: { 3: g('=H1') }, 1: { 3: g('=B1') }, 2: { 3: m } } });
        await rest(B.h);
        A.ed.apply(B.ed.flush());
        await rest(A.h, B.h);
        expect(await compareSides([A, B])).toEqual([]);
        await write(B.h, 's1', 0, 7, num(70));
        await rest(B.h);
        A.ed.apply(B.ed.flush());
        await rest(A.h, B.h);
        expect(shown(A.h, 's1', 0, 3), "D1 on A, =H1").toBe(70);
        expect(await compareSides([A, B])).toEqual([]);
    }, 120_000);

    // shapes a peer can send that no Univer command writes: the operations as they come over the wire
    const PEER: Array<[string, Cells, Cells, Op[], Array<[string, number, number]>]> = [
        ["A's QA4: the group's only cell with a formula written as a value (its members compute nothing)", { 0: { 3: g('=H1'), 7: num(5) }, 1: { 3: m, 7: num(6) }, 2: { 3: m, 7: num(7) } }, {}, [{ t: 'cells.set', sheet: 's1', cells: { 0: { 3: { c: { v: 9, t: 2 } } } } } as Op], [['s1', 1, 7], ['s1', 2, 7]]],
        ["members whose si is a group of another sheet (the engine's map of groups is a sheet's)", { 0: { 7: num(5) }, 1: { 3: m, 7: num(6) }, 2: { 3: m, 7: num(7) } }, { 0: { 3: g('=H1') } }, [], [['s1', 1, 7], ['s2', 1, 7], ['s1', 0, 7]]],
        ['members with no cell with a formula at all (one holds the text H3)', { 0: { 7: num(5) }, 1: { 3: m, 7: num(6) }, 2: { 3: { f: 'H3', si: 'g' }, 7: num(7) } }, {}, [], [['s1', 1, 7], ['s1', 2, 7]]],
        ['two cells with a formula and a member, sent by a peer', { 0: { 1: num(2), 7: num(5) } }, {}, [{ t: 'cells.set', sheet: 's1', cells: { 0: { 3: { c: g('=H1') } }, 1: { 3: { c: g('=B1') } }, 2: { 3: { c: m } } } } as Op], [['s1', 0, 7], ['s1', 1, 1]]],
    ];
    for (const array of [false, true]) {
        for (const [what, one, two, peer, writes] of PEER) {
            it(`${what}${array ? ', in a workbook with an array' : ''}: the same at rest`, async () => {
                const out = await scenario(book(one, array, two), writes.map(([sheet, r, c], i) => [sheet, r, c, num(60 + i)] as [string, number, number, Cell]), { peer });
                expect(out).toEqual([]);
            }, 120_000);
        }
    }
});

describe('R21A-A2: tokens this reading does not know read everything, in any script (`formulaReads`) [REQ-AD214, ASM-AD156]', () => {
    const CASES: Array<[string, string, ReturnType<typeof areas>]> = [
        ['a name in another script', '=价格*2', 'all'],
        ['a name in another script, in a call', '=SUM(数据)', 'all'],
        ['a name that begins with `_`', '=_价格*2', 'all'],
        ['a name with a letter of another script inside', '=Precio_año*2', 'all'],
        ['a name with an ASCII letter (as before)', '=Price*2', 'all'],
        ['a letter of another script beside an address', '=A1+ſ1', 'all'],
        ['a tab', '=A1\t+1', 'all'],
        ['a text not closed', '=A1&"abc', 'all'],
        ['a `$` alone', '=A1+$', 'all'],
        ['a called word shaped like an address: the engine reads the address (no function of that name)', '=H1(2)', 'all'],
        ['the same, in lower case', '=sum(h1(2))', 'all'],
        ['LOG10, the engine\'s only function shaped like an address, is a function', '=LOG10(A2)', [R('s1', 1, 0)]],
        ['in lower case too', '=log10(A2)', [R('s1', 1, 0)]],
        ['numbers, percent, exponents', '=SUM(A1:B2)*1.5E3%+.5-2e-1', [R('s1', 0, 0, 1, 1)]],
        ['an array constant', '={1,2;3,4}*A1', [R('s1', 0, 0)]],
        ['comparison and concatenation', '=IF(A1<>B1,A1&"",-A1^2)', [R('s1', 0, 0), R('s1', 0, 1), R('s1', 0, 0), R('s1', 0, 0)]],
        ['TRUE called', '=TRUE()+A1', [R('s1', 0, 0)]],
        ['spaces (the intersection operator reads less)', '=SUM(A1:B2 B1:C3)', [R('s1', 0, 0, 1, 1), R('s1', 0, 1, 2, 2)]],
    ];
    for (const [what, f, want] of CASES) it(`${what}: ${f}`, () => expect(areas(formulaReads(f, 's1', NAMES))).toEqual(want));
});

describe('R21A-A2: a workbook that holds a defined name reads everything [REQ-AD214, ASM-AD155, LIM-AD70]', () => {
    const SET_NAME = 'formula.mutation.set-defined-name';
    const setName = (h: Headless, name: string, ref: string) =>
        h.commands.syncExecuteCommand(SET_NAME, { unitId: 'wb', id: `n${name.length}x${ref.length}`, name, formulaOrRefString: ref, localSheetId: 'AllDefaultWorkbook' }, { onlyLocal: true });

    it('`holdsNames`: none in a workbook from the model; one after the host writes it, none after it is removed', async () => {
        const A = joiner(book({}), 'A');
        await rest(A.h);
        expect(holdsNames(A.h)).toBe(false);
        expect(setName(A.h, 'Price', 'Tab1!$H$1')).toBe(true);
        expect(holdsNames(A.h)).toBe(true);
        A.h.commands.syncExecuteCommand('formula.mutation.remove-defined-name', { unitId: 'wb', id: 'n5x9', name: 'Price', formulaOrRefString: 'Tab1!$H$1' }, { onlyLocal: true });
        expect(holdsNames(A.h)).toBe(false);
        expect(holdsNames({ ...A.h, resources: undefined }), 'no hooks to ask: may hold one').toBe(true);
    }, 60_000);

    // [the name, what it stands for, D1's formula, the value D1 shows once H1 holds 70]
    const CASES: Array<[string, string, string, number]> = [
        ['Price', 'Tab1!$H$1', '=Price*2', 140],
        ['价格', 'Tab1!$H$1', '=价格*2', 140],
        ['数据', 'Tab1!$H$1:$H$2', '=SUM(数据)', 76],
        ['AB1, shaped like an address', 'Tab1!$H$1', '=AB1*2', 140],
        ['dbl, a LAMBDA called like a function', '=LAMBDA(x,x*Tab1!$H$1)', '=dbl(2)', 140],
    ];
    for (const [label, ref, f, want] of CASES) {
        it(`${label}: the editor whose Univer holds the name shows what a bare Univer holding it shows after H1 is written`, async () => {
            const name = label.split(',')[0]!;
            const model = book({ 0: { 7: num(5) }, 1: { 7: num(6) } }, true);
            const bare = headless(model, { formula: true });
            open.push(bare);
            const A = joiner(model, 'A');
            await rest(A.h, bare);
            expect([setName(bare, name, ref), setName(A.h, name, ref)]).toEqual([true, true]);
            await rest(A.h, bare);
            await write(bare, 's1', 0, 3, { f });
            await write(A.h, 's1', 0, 3, { f });
            await rest(A.h, bare);
            A.ed.flush();
            expect(shown(A.h, 's1', 0, 3)).toBe(shown(bare, 's1', 0, 3));
            const forced = forcedOn(A.h);
            await write(bare, 's1', 0, 7, num(70));
            await write(A.h, 's1', 0, 7, num(70));
            await rest(A.h, bare);
            A.ed.flush();
            await rest(A.h, bare);
            const bareShows = shown(bare, 's1', 0, 3);
            if (typeof bareShows === 'number') expect(bareShows).toBe(want);
            expect(shown(A.h, 's1', 0, 3), `D1 (the bare Univer shows ${String(bareShows)})`).toBe(bareShows);
            expect(forced(), 'a run: the workbook holds a name').toBeGreaterThan(0);
        }, 120_000);
    }
});
