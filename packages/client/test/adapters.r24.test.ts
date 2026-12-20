/**
 * Round 24 of the Univer adapters (docs/reviews/2026-12-17-r24-triage-adapters.md), each shape as the reviewer checked it:
 * the author, another client, a joiner and a fresh Univer of the model show the same at rest, a peer's operations included.
 *
 *  - R24A-A1 (REQ-AD225, REQ-AD226, ASM-AD164, ASM-AD165): before the formulas they read, the engine computes the formulas
 *    in the range another formula's OFFSET or INDIRECT yields, and records a scalar there that its main loop's reference
 *    does not take back. `droppedResults` cleared a text member on that record, where a joiner and a fresh Univer show
 *    the reference (A's q01). The members cleared are now told to the engine at the end of the calculation, and what it
 *    then writes stands;
 *  - REQ-AD226's bound (ASM-AD166): the tells come at most `TELLS_PER_EDIT` times between two edits; members whose group's
 *    formula turns on a volatile function went on telling one another with no end. Round 25 took the tells away (R25A-A1,
 *    R25A-A2): a dropped result on a member that shows a value makes a run of the stable result due (REQ-AD229), and the
 *    shapes here hold by it;
 *  - R24A-A2 (REQ-AD227): a formula cell whose result is a reference, rewritten while a calculation runs as `{f:'B1'}`,
 *    `{f:'='}` or a text member of a group with no primary: the reference result of the calculation in flight landed after
 *    `ownResults` and `keepResultsOnFormulas` kept it, on the author, or on a peer that applied the write then (A's q02).
 *    Such a cell is no formula cell now, and a text member of a group with no formula on its sheet is an orphan;
 *  - R24A-A3: killers of A's m04 (`droppedResults` looks at the first sheet of a result only) and m11 (`hideKept` counts the
 *    groups across the workbook), A's q04 (a), (b).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet, precheckOps, validateOps } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { CALCULATION_NOTIFICATION, CALCULATION_START } from '../src/univer/engine';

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

const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h));
const num = (v: number) => ({ v, t: 2 });
type Cells = Record<number, Record<number, unknown>>;
const shown = (h: Headless, sheet: string, r: number, c: number) => h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId(sheet)?.getCell(r, c)?.v ?? null;
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const setCells = (s: Side, sheet: string, cells: Cells) => {
    const rows = Object.keys(cells).map(Number);
    const cols = Object.values(cells).flatMap((row) => Object.keys(row).map(Number));
    const range = { startRow: Math.min(...rows), endRow: Math.max(...rows), startColumn: Math.min(...cols), endColumn: Math.max(...cols) };
    return s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range, value: cells });
};
const cellsSet = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;

interface SheetSpec {
    id: string;
    name: string;
    rows?: number;
    cols?: number;
    cells: Cells;
}
function bookOf(sheets: SheetSpec[]): Book {
    const raw: Record<string, unknown> = {};
    for (const s of sheets) raw[s.id] = { id: s.id, name: s.name, rowCount: s.rows ?? 20, columnCount: s.cols ?? 12, cellData: s.cells };
    return extractBook({ id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: sheets.map((s) => s.id), sheets: raw } as never);
}

/** the host's commands on B (A applies B's operations), or a peer's operations applied on A and B */
type Step = { host: (b: Side) => unknown } | { peer: Op[] };

/**
 * A's flow: A and B load `model`; the step; then a joiner C loads what the clients hold. The differences at load (A, B)
 * and at rest after the step (A, B, C, each against the others and against a fresh Univer of the model).
 */
async function stepThenJoin(model: Book, step: Step): Promise<{ load: string[]; after: string[]; sides: Side[] }> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    await rest(A, B);
    const load = await compareSides([A, B]);
    if ('peer' in step) {
        expect([validateOps(step.peer), precheckOps(B.ed.model, step.peer)], 'the model accepts the peer\'s operations').toEqual([null, null]);
        for (const x of [A, B]) x.ed.apply(structuredClone(step.peer));
    } else {
        expect(await step.host(B)).toBe(true);
        await rest(B);
        const ops = B.ed.flush();
        A.ed.apply(structuredClone(ops));
    }
    await rest(A, B);
    const C = joiner(cloneBook(A.ed.model), 'C');
    await rest(A, B, C);
    return { load, after: await compareSides([A, B, C]), sides: [A, B, C] };
}

describe('R24A-A1: a text member the engine pre-computed for an OFFSET or INDIRECT shows its reference (`droppedResults`, told at the end) [REQ-AD225, REQ-AD226, ASM-AD164, ASM-AD165, ASM-AD159]', () => {
    // A's q01: Tab1 A3 = 1, C3 =A3, H1..H3 100/200/300; group g: D1 {=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5), si g},
    // D3 {f:'B1', si g} (a text member: CHOOSE(…, H3, 5)); the trigger reads D3 by OFFSET or INDIRECT. In every pure state
    // the member's result is the reference H3; only the mixed state of the pre-calculation (A3 new, C3 old) gives 5
    const GROUP = '=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5)';
    const RELATIVE = '=CHOOSE(IF(OR(A1=C1,N(C1)=0),1,2),H1,5)';
    const q01 = (trigger: string | undefined, o: { relative?: boolean; onTab2?: boolean; array?: boolean; member?: Record<string, unknown> } = {}): Book => {
        const t1: Cells = {};
        for (let r = 0; r < 3; r++) t1[r] = { 7: num(100 * (r + 1)) };
        if (o.relative) for (let r = 0; r < 3; r++) Object.assign(t1[r]!, { 0: num(1), 2: { f: `=A${r + 1}` } });
        t1[2]![0] = num(1);
        t1[2]![2] = { f: '=A3' };
        t1[0]![3] = { f: o.relative ? RELATIVE : GROUP, si: 'g' };
        t1[2]![3] = o.member ?? { f: 'B1', si: 'g' };
        if (trigger && !o.onTab2) t1[0]![4] = { f: trigger };
        const t2: Cells = { 0: { 0: num(1) } };
        if (trigger && o.onTab2) t2[0]![4] = { f: trigger };
        if (o.array) t2[0]![9] = { f: '=SEQUENCE(2)' };
        return bookOf([{ id: 's1', name: 'Tab1', cells: t1 }, { id: 's2', name: 'Tab2', cells: t2 }]);
    };
    const A3 = (v: number): Cells => ({ 2: { 0: num(v) } });
    const CASES: Array<[string, Book]> = [
        ['E1 =INDIRECT("D3")', q01('=INDIRECT("D3")')],
        ['E1 =OFFSET(D2,1,0)', q01('=OFFSET(D2,1,0)')],
        ['a relative group, E1 =SUM(OFFSET(D1,0,0,3,1))', q01('=SUM(OFFSET(D1,0,0,3,1))', { relative: true })],
        ['Tab2!E1 =INDIRECT("Tab1!D3")', q01('=INDIRECT("Tab1!D3")', { onTab2: true })],
        ['E1 =INDIRECT("D3"), an array in the workbook', q01('=INDIRECT("D3")', { array: true })],
        ['control: no OFFSET or INDIRECT', q01(undefined)],
        ['control: D3 a plain member {si g}', q01('=INDIRECT("D3")', { member: { si: 'g' } })],
    ];
    for (const [what, model] of CASES) {
        for (const who of ['host', 'peer'] as const) {
            it(`A's q01: ${what}; ${who === 'host' ? "B's host writes A3 = 2 with Univer's command" : 'a peer writes A3 = 2'}: D3 shows H3 everywhere`, async () => {
                const step: Step = who === 'host' ? { host: (b) => setCells(b, 's1', A3(2)) } : { peer: [cellsSet('s1', A3(2))] };
                const { load, after, sides } = await stepThenJoin(model, step);
                expect(load).toEqual([]);
                expect(after).toEqual([]);
                expect(sides.map((s) => shown(s.h, 's1', 2, 3)), 'D3').toEqual([300, 300, 300]);
            }, 120_000);
        }
    }
    // every edit may be told again: five writes in a row, each with its own pre-calculation in the mixed state
    it("A's q01: E1 =INDIRECT(\"D3\"); B's host writes A3 = 2, 1, 2, 1, 2, each at rest: D3 shows H3 everywhere", async () => {
        const { load, after, sides } = await stepThenJoin(q01('=INDIRECT("D3")'), {
            host: async (b) => {
                for (const v of [2, 1, 2, 1, 2]) {
                    expect(setCells(b, 's1', A3(v))).toBe(true);
                    await rest(b);
                    expect(shown(b.h, 's1', 2, 3), `D3 after A3 = ${v}`).toBe(300);
                }
                return true;
            },
        });
        expect(load).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => shown(s.h, 's1', 2, 3)), 'D3').toEqual([300, 300, 300]);
    }, 120_000);
    // the value the reference reads changes in the same write: what stands is the engine's last result, not the old value
    for (const who of ['host', 'peer'] as const) {
        it(`A's q01 with H3 written too: E1 =INDIRECT("D3"); ${who === 'host' ? "B's host writes A3 = 2 and H3 = 301 in one command" : 'a peer writes A3 = 2 and H3 = 301'}: D3 shows 301 everywhere`, async () => {
            const cells: Cells = { 2: { 0: num(2), 7: num(301) } };
            const step: Step = who === 'host' ? { host: (b) => setCells(b, 's1', cells) } : { peer: [cellsSet('s1', cells)] };
            const { load, after, sides } = await stepThenJoin(q01('=INDIRECT("D3")'), step);
            expect(load).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's1', 2, 3)), 'D3').toEqual([301, 301, 301]);
        }, 120_000);
    }
});

describe('REQ-AD226, REQ-AD229: a group of text members that turns on RAND comes to rest after an edit [REQ-AD226, REQ-AD229, ASM-AD166]', () => {
    // 40 text members of a group whose formula turns on RAND: each calculation turns some of them from a reference into 5
    // (round 24: at most TELLS_PER_EDIT tells between two edits; round 25: one run, whose passes make no other due)
    it('40 text members of {=CHOOSE(IF(RAND()<0.5,1,2),H1,5), si g}; B writes H1: the engine comes to rest, a bounded number of calculations later', async () => {
        const t1: Cells = {};
        for (let r = 0; r < 41; r++) t1[r] = { 7: num(r + 1) };
        t1[0]![3] = { f: '=CHOOSE(IF(RAND()<0.5,1,2),H1,5)', si: 'g' };
        for (let r = 1; r < 41; r++) t1[r]![3] = { f: 'B1', si: 'g' };
        const B = joiner(bookOf([{ id: 's1', name: 'Tab1', rows: 60, cells: t1 }]), 'B');
        expect(await engineSettled([B.h], 3000), 'loaded').toBe(true);
        let starts = 0;
        const off = B.h.commands.onCommandExecuted((info) => {
            if (info.id === CALCULATION_START) starts++;
        });
        expect(setCells(B, 's1', { 0: { 7: num(2) } })).toBe(true);
        const settled = await engineSettled([B.h], 3000);
        off.dispose();
        expect(settled, `at rest (${starts} calculations)`).toBe(true);
        // the write's own calculation, then one run of at most four passes (round 24: at most four told)
        expect(starts).toBeLessThanOrEqual(5);
        expect(B.ed.flush().length, 'one operation: the write').toBe(1);
    }, 120_000);
});

/**
 * B writes `cell` (`write`) or the peer's operation is applied on A (`apply`) once, when the engine announces its formula
 * stage (`stageInfo.stage` 3: its trees built, no formula computed yet) in the calculation of the edit before; returns
 * whether it was made then.
 */
function atFormulaStage(s: Side, make: () => unknown): { made: () => boolean; off: () => void } {
    let made: boolean | undefined;
    const sub = s.h.commands.onCommandExecuted((info) => {
        const stage = (info.params as { stageInfo?: { stage?: number } } | undefined)?.stageInfo?.stage;
        if (info.id !== CALCULATION_NOTIFICATION || stage !== 3 || made !== undefined) return;
        made = false;
        queueMicrotask(() => {
            made = make() !== false;
        });
    });
    return { made: () => made === true, off: () => sub.dispose() };
}

describe('R24A-A2: a result in flight does not stay on a cell rewritten as a text formula (`keepResultsOnFormulas`) [REQ-AD227, REQ-AD224, ASM-AD153, ASM-AD159]', () => {
    // A's q02: Tab1 A1 = 1, H2 =A1 (a reference), F3 =H2*10; with `fillers`, as many formulas =A1*k
    const q02 = (fillers = 0, extra: Cells = {}): Book => {
        const t1: Cells = { 0: { 0: num(1) }, 1: { 7: { f: '=A1' } }, 2: { 5: { f: '=H2*10' } } };
        for (let k = 0; k < fillers; k++) (t1[3 + k] ??= {})[1] = { f: `=A1*${k + 2}` };
        for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (t1[Number(r)] ??= {})[Number(c)] = x;
        return bookOf([{ id: 's1', name: 'Tab1', rows: 20 + fillers, cells: t1 }]);
    };
    const view = (s: Side) => [shown(s.h, 's1', 1, 7), shown(s.h, 's1', 2, 5)];
    // what H2 and F3 show at rest after the host's write (Univer's merge keeps the keys a write does not name, ASM-AD36) and
    // after the peer's (`apply` writes the whole cell)
    const WRITES: Array<[string, Record<string, unknown>, [unknown, unknown], [unknown, unknown], Cells?]> = [
        ["{f:'B1'}", { f: 'B1' }, [null, 0], [null, 0]],
        ["{f:'='}", { f: '=' }, [null, 0], [null, 0]],
        ["{f:'B1', si:'zz'} (a group with no primary)", { f: 'B1', si: 'zz' }, [null, 0], [null, 0]],
        // the member's offset from D1 is (1, 4): =OFFSET(I2,K2,0) with K2 = 1, the reference I3 (7)
        ["control: {f:'B1', si:'zz'} where Tab1!D1 {=OFFSET(E1,G1,0), si zz} is its primary", { f: 'B1', si: 'zz' }, [7, 70], [7, 70], { 0: { 3: { f: '=OFFSET(E1,G1,0)', si: 'zz' } }, 1: { 10: num(1) }, 2: { 8: num(7) } }],
        ['control: a value {v: 5}', num(5), [5, 50], [5, 50]],
        // the host's write keeps H2's formula, which becomes the group's primary; the peer's leaves a member with no primary
        ["control: a bare {si:'zz'}", { si: 'zz' }, [2, 20], [null, 0]],
    ];
    for (const [what, cell, expected, peerExpected, extra] of WRITES) {
        for (const fillers of what.startsWith('control') || extra ? [0] : [0, 1200]) {
            it(`A's q02: B's host writes H2 ${what} while the engine computes A1 = 2${fillers ? `, ${fillers} other formulas` : ''}: the same at rest`, async () => {
                const model = q02(fillers, extra);
                const A = joiner(model, 'A');
                const B = joiner(model, 'B');
                await rest(A, B);
                expect(await compareSides([A, B])).toEqual([]);
                const w = atFormulaStage(B, () => setCells(B, 's1', { 1: { 7: cell } }));
                expect(setCells(B, 's1', { 0: { 0: num(2) } })).toBe(true);
                await rest(B);
                w.off();
                expect(w.made(), 'written at the formula stage').toBe(true);
                A.ed.apply(structuredClone(B.ed.flush()));
                await rest(A, B);
                const C = joiner(cloneBook(A.ed.model), 'C');
                await rest(A, B, C);
                expect(await compareSides([A, B, C])).toEqual([]);
                expect([A, B, C].map(view)).toEqual([expected, expected, expected]);
            }, 120_000);
        }
        it(`A's q02: B's host writes H2 ${what} with no calculation in flight: the same at rest`, async () => {
            const { load, after, sides } = await stepThenJoin(q02(0, extra), { host: async (b) => {
                expect(setCells(b, 's1', { 0: { 0: num(2) } })).toBe(true);
                await rest(b);
                return setCells(b, 's1', { 1: { 7: cell } });
            } });
            expect(load).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map(view)).toEqual([expected, expected, expected]);
        }, 120_000);
        it(`A's q02 (peer): A applies a peer's H2 ${what} while its engine computes the peer's A1 = 2; B applies both at rest: the same at rest`, async () => {
            const model = q02(0, extra);
            const A = joiner(model, 'A');
            const B = joiner(model, 'B');
            await rest(A, B);
            const first = [cellsSet('s1', { 0: { 0: num(2) } })];
            const second = [cellsSet('s1', { 1: { 7: cell } })];
            expect([validateOps(second), precheckOps(A.ed.model, second)]).toEqual([null, null]);
            const w = atFormulaStage(A, () => A.ed.apply(structuredClone(second)));
            A.ed.apply(structuredClone(first));
            B.ed.apply(structuredClone(first));
            await rest(A, B);
            w.off();
            expect(w.made(), 'applied at the formula stage').toBe(true);
            B.ed.apply(structuredClone(second));
            await rest(A, B);
            const C = joiner(cloneBook(A.ed.model), 'C');
            await rest(A, B, C);
            expect(await compareSides([A, B, C])).toEqual([]);
            expect([A, B, C].map(view)).toEqual([peerExpected, peerExpected, peerExpected]);
        }, 120_000);
    }
});

describe("R24A-A3: killers of A's m04 and m11 (A's q04) [REQ-AD225, REQ-AD222, REQ-AD182]", () => {
    // (a) Tab1 and Tab2 each hold a group =CHOOSE(Tab1!$G$1,H1,5) with a text member D2; Tab1!G1 = 2 turns both from a
    // reference into 5 in one calculation: both members lose their value
    for (const array of [false, true]) {
        it(`A's q04 (a): two sheets, one result; B writes Tab1!G1 = 2${array ? ', an array in the workbook' : ''}: both text members show nothing`, async () => {
            const sheet = (g1: boolean): Cells => {
                const t: Cells = {};
                for (let r = 0; r < 3; r++) t[r] = { 7: num(10 ** (r + 1)) };
                t[0]![3] = { f: '=CHOOSE(Tab1!$G$1,H1,5)', si: 'g' };
                t[1]![3] = { f: 'B1', si: 'g' };
                if (g1) t[0]![6] = num(1);
                if (array && g1) t[5] = { 9: { f: '=SEQUENCE(2)' } };
                return t;
            };
            const model = bookOf([{ id: 's1', name: 'Tab1', cells: sheet(true) }, { id: 's2', name: 'Tab2', cells: sheet(false) }]);
            const { load, after, sides } = await stepThenJoin(model, { host: (b) => setCells(b, 's1', { 0: { 6: num(2) } }) });
            expect(load).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map((s) => [shown(s.h, 's1', 1, 3), shown(s.h, 's2', 1, 3)])).toEqual([[null, null], [null, null], [null, null]]);
        }, 120_000);
    }
    // (b) one `si` on two sheets (Tab1 first); a peer writes Big!J1 =SUM(A:E)*0+H1 (4.5 million cells read: held by the area
    // rule): Big's member J2 loses its result, Tab1's formula cell of the same `si` does not count for Big
    it("A's q04 (b): Tab1 (small) and Big (900 000 rows) share si g; a peer writes Big!J1 =SUM(A:E)*0+H1: Big!J2 shows nothing, Tab1!J2 its value", async () => {
        const group = (): Cells => {
            const t: Cells = {};
            for (let r = 0; r < 3; r++) t[r] = { 7: num(10 ** (r + 1)) };
            t[0]![9] = { f: '=SUM(A1:E5)+H1', si: 'g' };
            t[1]![9] = { si: 'g' };
            return t;
        };
        const model = bookOf([{ id: 's1', name: 'Tab1', cells: group() }, { id: 's2', name: 'Big', rows: 900_000, cells: group() }]);
        const { load, after, sides } = await stepThenJoin(model, { peer: [cellsSet('s2', { 0: { 9: { f: '=SUM(A:E)*0+H1', si: 'g' } } })] });
        expect(load).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => [shown(s.h, 's1', 1, 9), shown(s.h, 's2', 1, 9)])).toEqual([[100, null], [100, null], [100, null]]);
    }, 120_000);
});
