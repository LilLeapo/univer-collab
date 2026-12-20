/**
 * The oracle's reach of a volatile value, after the diagnosis diag-ad19 of the round-19 fix's final runs (the record
 * docs/reviews/2026-12-15-r19-triage-adapters.md, section 13): the full adapters suite failed twice in the simulation's
 * round-11 group, once at seed 13108, where client 0 showed at rest `102` at `s1!5,4` and the fresh Univer of its model
 * nothing. It is no defect of round 19 and no divergence:
 *
 *  - ASM-AD148: Univer's engine evaluates a volatile array anchor twice in one calculation (its main stage and its array
 *    stage, which takes a forced formula before the anchors it leaves out); when the second result is narrower, the first
 *    one's cells beyond it stay in the engine's runtime array data, and a later calculation with a 1 x 1 result clears only
 *    the range it knows: a spilled value with no array range, two cells right of the anchor, the cell between cleared;
 *  - LIM-AD35 item 2: the value is the volatile spill's, within the exception; `volatileReach` followed only the strays next
 *    to a reached range, and only from an anchor that held a range in one of the Univers, so it missed the cell. It now
 *    reaches every stray below and right of a reached range on its sheet, and takes each volatile formula's own cell as a
 *    1 x 1 range.
 *
 * Only the draws are controlled (`Math.random`: by call for a bare Univer, by the client's pass for a client); no timer, no
 * delay. R1 to R3 fail on the oracle before the fix every time, on the code before round 19 as well (the record); the
 * first case pins the engine's behaviour (ASM-AD148) and passes on either.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { emptyBook, extractBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { hostHolds } from '../../testkit/src/engine-sim';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { guardBare, stabilizeBare, stableFresh } from '../../testkit/src/stable-oracle';
import { volatileReach } from '../../testkit/src/volatile';
import { readBook, UniverEditor } from '../src/index';

const real = Math.random;
const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    Math.random = real;
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed already
        }
    }
});

/** The draw that makes `RANDBETWEEN(1,3)` give `w` (it is `1 + floor(r * 3)`). */
const width = (w: number) => (w - 1) / 3 + 0.01;

/** Seed 13108's model at rest, as the simulation's round-11 group left it (two imported arrays with a larger `ref`, the volatile spill in C6). */
const CELLS: Record<number, Record<number, unknown>> = {
    1: { 1: { f: '=SEQUENCE(2,1)', ref: 'B2:C3' }, 2: { f: '=A1+1' } },
    2: { 1: { v: 'x', t: 1 }, 2: { v: 3.5, t: 2 } },
    3: { 0: { f: '=SEQUENCE(1)', ref: 'A4:B5' }, 4: { f: '=A1+1' } },
    4: { 0: { v: 'a', t: 1 }, 1: { v: 3.5, t: 2 }, 2: { v: 1, t: 2 }, 4: { f: '=A2+1' } },
    5: { 2: { f: '=SEQUENCE(1,RANDBETWEEN(1,3),100)' } },
};
function model(cells: Record<number, Record<number, unknown>> = CELLS): Book {
    return extractBook({ id: 'wb', sheetOrder: ['s1'], name: 'b', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheets: { s1: { id: 's1', name: 'Plan', rowCount: 20, columnCount: 10, cellData: JSON.parse(JSON.stringify(cells)) } } } as never);
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** The engine's runtime array cells of the workbook outside every array range of their sheet, on no cell with a value or formula of its own, as `sheet!r,c=v`. */
function strayCells(h: Headless): string[] {
    const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): any; getArrayFormulaCellData(): any };
    const ranges = fdm.getArrayFormulaRange()?.[h.unitId] ?? {};
    const cells = fdm.getArrayFormulaCellData()?.[h.unitId] ?? {};
    const out: string[] = [];
    for (const s of Object.keys(cells)) {
        const gs: Array<{ startRow: number; endRow: number; startColumn: number; endColumn: number }> = [];
        for (const row of Object.values(ranges[s] ?? {})) for (const g of Object.values((row as object) ?? {})) if (g) gs.push(g);
        for (const [r, row] of Object.entries(cells[s] ?? {})) {
            for (const [c, x] of Object.entries((row as object) ?? {})) {
                const [R, C] = [Number(r), Number(c)];
                const own = (h.instances.getUnit<any>(h.unitId)?.getSheetBySheetId(s)?.getCellRaw(R, C) ?? null) as { v?: unknown; f?: unknown; si?: unknown } | null;
                if (own && (own.f || own.si || (own.v !== undefined && own.v !== null))) continue;
                if (!gs.some((g) => R >= g.startRow && R <= g.endRow && C >= g.startColumn && C <= g.endColumn)) out.push(`${s}!${r},${c}=${JSON.stringify((x as { v?: unknown } | null)?.v ?? null)}`);
            }
        }
    }
    return out;
}

/** The anchors of the engine's array ranges of `s1` (`r,c>r,c`). */
function rangesOf(h: Headless): string[] {
    const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): any };
    const out: string[] = [];
    for (const [r, row] of Object.entries(fdm.getArrayFormulaRange()?.[h.unitId]?.s1 ?? {})) {
        for (const [c, g] of Object.entries((row as object) ?? {})) if (g) out.push(`${r},${c}>${(g as { endRow: number }).endRow},${(g as { endColumn: number }).endColumn}`);
    }
    return out.sort();
}

/**
 * A client (`UniverEditor`, a host's `onDirty` subscriber) that loads seed 13108's model: in every run of its stable result
 * pass 1 draws the widths `first` in turn, then 1; every other draw is 1 (read from the procedure's own run, not timed).
 */
async function client(book: Book, checkRuntime: boolean, first: readonly number[] = [3, 2]): Promise<{ h: Headless; editor: UniverEditor }> {
    const h = headless(placeholder(), { formula: true, checkRuntime });
    open.push(h);
    const editor = new UniverEditor(h, { undo: 'structure' });
    open.push(editor);
    hostHolds(editor);
    const stable = editor.capture.stable as unknown as { run?: { pass: number } };
    let seen: unknown;
    let pass = -1;
    let queue: number[] = [1];
    Math.random = () => {
        const run = stable.run;
        if (run && (run !== seen || run.pass !== pass)) {
            seen = run;
            pass = run.pass;
            queue = run.pass === 1 ? [...first, 1] : [1];
        }
        return width(queue.length > 1 ? queue.shift()! : queue[0]!);
    };
    editor.load(book);
    expect(await engineSettled([h]), 'the client comes to rest').toBe(true);
    return { h, editor };
}

describe('diag-ad19 (seed 13108 of the simulation\'s round-11 group): a value a volatile spill left two cells right of a 1 x 1 result is in the reach [LIM-AD35, ASM-AD148, REQ-AD124]', () => {
    it('ASM-AD148: one calculation draws the volatile anchor twice while the workbook holds an array range (the main stage and the array stage); alone with a 1 x 1 result, once', async () => {
        for (const [name, book, draws] of [['seed 13108', model(), 2], ['the volatile cell alone', model({ 5: CELLS[5]! }), 1]] as const) {
            let calc = 0;
            const perCalc: number[] = [];
            Math.random = () => {
                perCalc[calc] = (perCalc[calc] ?? 0) + 1;
                return width(1);
            };
            const h = headless(book, { formula: true });
            open.push(h);
            h.commands.onCommandExecuted((info) => {
                if (info.id === 'formula.mutation.set-formula-calculation-start') perCalc[++calc] = 0;
            });
            const guard = guardBare(h, book);
            try {
                await stabilizeBare(h, guard);
            } finally {
                guard.dispose();
                Math.random = real;
            }
            expect(calc, `${name}: calculations`).toBeGreaterThanOrEqual(2);
            expect(perCalc.slice(1), `${name}: draws by calculation`).toEqual(Array.from({ length: calc }, () => draws));
        }
    });

    it('R1: the oracle\'s bare Univer, draws by call 1,1 | 3,2 | 1 …: a spilled 102 at s1!5,4 with no array range at its anchor, which the reach holds', async () => {
        const book = model();
        const draws = [1, 1, 3, 2, 1];
        Math.random = () => width(draws.length > 1 ? draws.shift()! : draws[0]!);
        const h = headless(book, { formula: true, checkRuntime: true });
        open.push(h);
        const guard = guardBare(h, book);
        try {
            await stabilizeBare(h, guard);
        } finally {
            guard.dispose();
            Math.random = real;
        }
        expect(strayCells(h), 'the first evaluation\'s cell beyond the second, kept by the engine').toEqual(['s1!5,4=102']);
        expect(rangesOf(h), 'no array range at C6').toEqual(['1,1>2,1']);
        expect(shownState(h).get('s1!5,4')).toBe('n:102|2');
        expect([...volatileReach(book, [h])].sort(), 'the anchor and the value it left; not the reader of A2 at E5').toEqual(['s1!5,2', 's1!5,4']);
    });

    it('R2: a client alone in its runtime (`checkRuntime`) shows 102 at rest, the oracle\'s fresh Univer of its model, alone afterwards, nothing: no difference beyond the reach', async () => {
        const { h, editor } = await client(model(), true);
        const held = readBook(h);
        const a = shownState(h);
        const reach = volatileReach(held, [h]);
        expect(strayCells(h)).toEqual(['s1!5,4=102']);
        expect(a.get('s1!5,4')).toBe('n:102|2');
        editor.dispose();
        h.dispose();
        Math.random = () => width(1);
        const { h: o } = await stableFresh(held);
        open.push(o);
        const b = shownState(o);
        expect(b.get('s1!5,4'), 'the fresh Univer shows nothing there').toBeUndefined();
        for (const k of volatileReach(held, [o])) reach.add(k);
        for (const k of reach) {
            a.delete(k);
            b.delete(k);
        }
        expect(shownDiff(a, b, 8)).toEqual([]);
    });

    it('R3: as R2 with both Univers alive, by the steps of the simulation\'s `compareStable` (the reach of both, then the shown states): no difference', async () => {
        const { h } = await client(model(), false);
        const held = readBook(h);
        Math.random = () => width(1);
        const { h: o } = await stableFresh(held);
        open.push(o);
        expect(await engineSettled([h, o])).toBe(true);
        const reach = volatileReach(held, [h, o]);
        const [a, b] = [shownState(h), shownState(o)];
        expect([a.get('s1!5,4'), b.get('s1!5,4')]).toEqual(['n:102|2', undefined]);
        for (const k of reach) {
            a.delete(k);
            b.delete(k);
        }
        expect(shownDiff(a, b, 8)).toEqual([]);
    });
});
