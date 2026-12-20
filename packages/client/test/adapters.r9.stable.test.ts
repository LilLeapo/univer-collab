/**
 * The stable result at rest (04 §2.9, round 9): the procedure of `packages/client/src/univer/stable.ts` against the
 * testkit's own (`stable-oracle.ts`). Determinism (the same model gives one stable result in every fresh Univer, and the
 * editor shows it), convergence (passes, the bound), rest, when a run is due, and what an edit, an apply or a load during
 * a run does (nothing captured, nothing undone, the model untouched, the interrupted run started again).
 *
 * R9_STABLE_N (random workbooks, default 24), R9_STABLE_SEED (their first seed, default 9100).
 */
import type { Book } from '@univer-collab/ot';
import type { UniverEditorOptions } from '../src/index';
import type { StableHost } from '../src/univer/stable';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { IUndoRedoService } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { readBook, UniverEditor } from '../src/index';
import { calculateAll } from '../src/univer/engine';
import { holdsArrays, MAX_PASSES, REST_MS, Stable, stableSnapshot } from '../src/univer/stable';
import { engineSettled, headless } from '../../testkit/src/headless';
import { seeded } from '../../testkit/src/rng';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { oracleSnapshot, stableFresh } from '../../testkit/src/stable-oracle';
import { modelOf, randomWrites, SHAPES } from '../../testkit/src/stable-shapes';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) x.dispose();
});

const START = 'formula.mutation.set-formula-calculation-start';

interface Side {
    h: Headless;
    ed: UniverEditor;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function joiner(doc: Book, opts: UniverEditorOptions = {}): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(doc));
    return { h, ed };
}

/** A Univer made from the model with an editor on it (the import path of 07). */
function imported(doc: Book, opts: UniverEditorOptions = {}): Side {
    const h = headless(cloneBook(doc), { formula: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    return { h, ed };
}

async function rest(...sides: Side[]): Promise<void> {
    expect(await engineSettled(sides.map((s) => s.h)), 'every engine and editor comes to rest').toBe(true);
}

async function oracle(model: Book): Promise<{ shown: Map<string, string>; snap: string; passes: number; converged: boolean }> {
    const { h, run } = await stableFresh(cloneBook(model));
    try {
        return { shown: shownState(h), snap: oracleSnapshot(h), ...run };
    } finally {
        h.dispose();
    }
}

const runs = (s: Side) => s.ed.capture.stable.done.map((r) => `${r.passes}${r.converged ? '' : '!'}`);
const undos = (s: Side) => s.h.univer.__getInjector().get(IUndoRedoService).getUndoRedoStatus(s.h.unitId).undos;
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });

describe('determinism: one model, one stable result, in every fresh Univer and on every editor [REQ-AD124, REQ-AD117, REQ-AD118, REQ-AD119, ASM-AD61, ASM-AD62, ASM-AD63]', () => {
    for (const [name, writes] of Object.entries(SHAPES)) {
        it(name, async () => {
            const model = modelOf(writes);
            const o = [await oracle(model), await oracle(model), await oracle(model)];
            expect(new Set(o.map((x) => x.snap)).size, 'three fresh Univers').toBe(1);
            expect(o[0]!.converged, `converged in ${o[0]!.passes} passes`).toBe(true);
            expect(o[0]!.passes).toBeLessThanOrEqual(3);
            // a joiner (load) and an import (the editor made on a Univer that holds the workbook) show it
            const j = joiner(model);
            const i = imported(model);
            await rest(j, i);
            expect(shownDiff(o[0]!.shown, shownState(j.h)), 'joiner vs stable').toEqual([]);
            expect(shownDiff(o[0]!.shown, shownState(i.h)), 'import vs stable').toEqual([]);
            expect(runs(j)).toEqual([`${o[0]!.passes}`]);
            // nothing of the run is captured or undone, the model is what was loaded
            expect(j.ed.flush()).toEqual([]);
            expect(i.ed.flush()).toEqual([]);
            expect(undos(j)).toBe(0);
            expect(digestBook(j.ed.model)).toBe(digestBook(model));
            expect(digestBook(i.ed.model)).toBe(digestBook(model));
        });
    }
});

describe('determinism over random workbooks [REQ-AD124, REQ-AD119, REQ-AD120]', () => {
    const N = Number(process.env.R9_STABLE_N ?? 24);
    const SEED = Number(process.env.R9_STABLE_SEED ?? 9100);
    it(`${N} random workbooks from seed ${SEED}: two fresh Univers and a joiner agree; passes within the bound`, async () => {
        const bad: string[] = [];
        const passes = new Map<string, number>();
        for (let s = SEED; s < SEED + N; s++) {
            const rng = seeded(s);
            const model = modelOf(randomWrites(rng, rng.int(4, 14)));
            const a = await oracle(model);
            const b = await oracle(model);
            const key = `${a.passes}${a.converged ? '' : '!'}`;
            passes.set(key, (passes.get(key) ?? 0) + 1);
            if (a.snap !== b.snap) bad.push(`seed ${s}: two fresh Univers differ`);
            const j = joiner(model);
            await rest(j);
            const d = shownDiff(a.shown, shownState(j.h), 4);
            if (d.length) bad.push(`seed ${s}: joiner vs stable ${JSON.stringify(d)}`);
            if (j.ed.flush().length) bad.push(`seed ${s}: the run captured operations`);
            j.ed.dispose();
            j.h.dispose();
        }
        console.log(`random workbooks: passes ${JSON.stringify([...passes].sort())}`);
        expect(bad).toEqual([]);
        for (const k of passes.keys()) expect(Number.parseInt(k, 10)).toBeLessThanOrEqual(MAX_PASSES);
    });
});

describe('convergence: the passes, and the bound [REQ-AD119, REQ-AD120, LIM-AD31 (10 LIM-125), ASM-AD67]', () => {
    it('B3: a bare Univer\'s first calculation is not its second; the procedure needs a third pass to see two alike', async () => {
        const model = modelOf(SHAPES['B3 minimal (p05)']!);
        const bare = headless(cloneBook(model), { formula: true });
        open.push(bare);
        await engineSettled([bare]);
        const first = shownState(bare);
        calculateAll(bare);
        await engineSettled([bare]);
        const second = shownState(bare);
        calculateAll(bare);
        await engineSettled([bare]);
        const third = shownState(bare);
        expect(shownDiff(first, second)).toEqual(['s2!3,3: n:4|2 vs s:"#SPILL!"|1', 's2!3,4: n:6|2 vs (nothing)']);
        expect(shownDiff(second, third)).toEqual([]);
        const o = await oracle(model);
        expect(o.passes).toBe(3);
        expect(shownDiff(o.shown, second)).toEqual([]);
    });
    it(`the bound is ${MAX_PASSES}, even`, () => {
        expect(MAX_PASSES).toBe(4);
    });
    it('the bound: with two passes at most, B3 stops unconverged, at the state of exactly two passes, the same on two editors', async () => {
        const model = modelOf(SHAPES['B3 minimal (p05)']!);
        const a = joiner(model, { maxPasses: 2 });
        const b = imported(model, { maxPasses: 2 });
        await rest(a, b);
        expect(runs(a)).toEqual(['2!']);
        expect(runs(b)).toEqual(['2!']);
        expect(shownDiff(shownState(a.h), shownState(b.h))).toEqual([]);
        // two passes from no state: the second calculation of a bare Univer
        const o = await oracle(model);
        expect(shownDiff(o.shown, shownState(a.h))).toEqual([]);
    });
    it('the snapshot that decides the stop reads -0, NaN and the array state apart', () => {
        const h = headless(cloneBook(modelOf([['s1', 4, 0, { f: '=A1' }]])), { formula: true });
        open.push(h);
        const ws = h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1');
        const cell = ws.getCellMatrix().getValue(4, 0) as Record<string, unknown>;
        cell.v = 0;
        const zero = stableSnapshot(h, undefined);
        cell.v = -0;
        expect(stableSnapshot(h, undefined)).not.toBe(zero);
        const arrays = { arrayFormulaRange: { [h.unitId]: { s1: { 4: { 0: { startRow: 4, endRow: 5, startColumn: 0, endColumn: 0 } } } } }, arrayFormulaCellData: {} };
        expect(stableSnapshot(h, arrays as never)).not.toBe(stableSnapshot(h, undefined));
    });
});

describe('rest [REQ-AD116]', () => {
    it('an order-dependent workbook: no run before the quiet time, a run after it; the editor is not settled until it ends', async () => {
        const model = modelOf(SHAPES['B3 minimal (p05)']!);
        const a = joiner(model, { rest: 300 });
        await rest(a);
        expect(runs(a)).toEqual(['3']);
        // Tab2!C1, which `TRANSPOSE(A1:C3)` reads: a run is due (one no formula reads makes none, REQ-AD211)
        expect(await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's2', range: at(0, 2), value: { v: 4 } })).toBe(true);
        expect(a.ed.settled).toBe(false);
        await new Promise<void>((r) => setTimeout(r, 120));
        expect(runs(a), 'no run within the quiet time').toEqual(['3']);
        expect(a.ed.settled).toBe(false);
        await rest(a);
        expect(runs(a)).toEqual(['3', '3']);
        expect(a.ed.settled).toBe(true);
    });
    it('activity of the workbook puts rest later', async () => {
        const model = modelOf(SHAPES['B3 minimal (p05)']!);
        const a = joiner(model, { rest: 200 });
        await rest(a);
        for (let k = 0; k < 4; k++) {
            expect(await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's2', range: at(0, 2), value: { v: k } })).toBe(true);
            await new Promise<void>((r) => setTimeout(r, 100));
        }
        expect(runs(a), 'an edit every 100 ms with a quiet time of 200 ms: no run yet').toEqual(['3']);
        await rest(a);
        expect(runs(a)).toEqual(['3', '3']);
    });
    it('before rest [REQ-AD126, LIM-127]: the engine\'s own first calculation, then no value on formula cells from the start of the run to its first results, then the stable result', async () => {
        const model = modelOf(SHAPES['B3 minimal (p05)']!);
        const h = headless(cloneBook(model), { formula: true });
        open.push(h);
        const firsts: Array<Map<string, string>> = [];
        const atStart: unknown[] = [];
        // the editor first: its listener marks the start of a pass before this one looks (the engine's first calculation
        // comes after its debounce)
        const ed = new UniverEditor(h, { undo: 'never', rest: 300 });
        open.push(ed);
        const ws = () => h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s2');
        const sub = h.commands.onMutationExecutedForCollab((info) => {
            const p = (info.params ?? {}) as { functionsExecutedState?: unknown };
            // the end of a calculation that is no pass of a run: what the user sees before rest
            if (info.id === 'formula.mutation.set-formula-calculation-notification' && typeof p.functionsExecutedState === 'number' && !ed.capture.stable.passing && !firsts.length) firsts.push(shownState(h));
            if (info.id === START && ed.capture.stable.passing && !atStart.length) atStart.push(...[[3, 3], [4, 2], [2, 1]].map(([r, c]) => ws().getCellRaw(r, c)?.v));
        });
        open.push({ dispose: () => sub.dispose() });
        await rest({ h, ed });
        expect(firsts.length, 'a calculation ended before the run').toBe(1);
        expect(atStart, 'the run starts from no results').toEqual([undefined, undefined, undefined]);
        const o = await oracle(model);
        expect(shownDiff(o.shown, shownState(h))).toEqual([]);
        expect(shownDiff(firsts[0]!, o.shown).length, 'what was shown before rest was not the stable result (R9A-B3)').toBeGreaterThan(0);
    });
    it('the engine calculating holds rest off: no run while a calculation has started and not ended (A289)', async () => {
        const h = headless(modelOf(SHAPES['B3 minimal (p05)']!));
        open.push(h);
        const seen: boolean[] = [];
        // a host that runs nothing: only whether a run starts is looked at
        const host: StableHost = { quietly: () => {}, arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: (on) => void seen.push(on) };
        const s = new Stable(h, host, { rest: 20 });
        s.calculationStart();
        await new Promise<void>((r) => setTimeout(r, 150));
        expect(seen, 'a calculation going on for longer than the quiet time: no run').toEqual([]);
        expect(s.settled).toBe(false);
        s.calculationEnd({ functionsExecutedState: 0 });
        await new Promise<void>((r) => setTimeout(r, 150));
        expect(seen, 'its end, then the quiet time: the run').toEqual([true]);
        s.dispose();
    });
    it('a structure mutation whose report never came: once a later task has marked it, it holds rest off no longer, flushed or not (formula-all seed 9078) [LIM-AD13]', async () => {
        const model = modelOf(SHAPES['B3 minimal (p05)']!);
        const h = headless(cloneBook(model), { formula: true });
        open.push(h);
        const q: Array<() => void> = [];
        const ed = new UniverEditor(h, { undo: 'never', rest: 50, later: (fn) => void q.push(fn) });
        open.push(ed);
        const side = { h, ed };
        await rest(side);
        expect(runs(side)).toEqual(['3']);
        // a listener before the capture's that throws on this mutation: its report never comes (LIM-AD13, R3A)
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'sheet.mutation.insert-row') throw new Error('a broken plugin');
        });
        expect(() => h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: h.unitId, subUnitId: 's1', range: { startRow: 20, endRow: 20, startColumn: 0, endColumn: 5 } })).toThrow(/broken plugin/);
        sub.dispose();
        // the later task (afterReports in an application): the record is one whose report never comes. Nobody flushes
        for (const fn of q.splice(0)) fn();
        await rest(side);
        expect(runs(side), 'the edit made a run due, and it ran').toEqual(['3', '3']);
        // the flush after it compares the sheet whole and hands the row over; the stable result is the model's
        expect(ed.flush().length).toBeGreaterThan(0);
        expect(digestBook(ed.model)).toBe(digestBook(readBook(h)));
        expect(shownDiff((await oracle(ed.model)).shown, shownState(h))).toEqual([]);
    });
    it(`the default quiet time is ${REST_MS} ms, above the engine's debounce`, () => {
        expect(REST_MS).toBeGreaterThan(10);
    });
});

describe('when a run is due [REQ-AD122, ASM-AD65, ASM-AD70, ASM-AD71]', () => {
    // G7 of Tab1 by default, which no formula of these shapes reads (REQ-AD211: no run for it); a cell to write, or a
    // formula, otherwise
    const edit = async (s: Side, v: unknown, where: [string, number, number] = ['s1', 6, 5], cell: Record<string, unknown> = { v }) => {
        expect(await s.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: where[0], range: at(where[1], where[2]), value: cell })).toBe(true);
        expect(s.ed.flush().length).toBe(1);
        await rest(s);
    };
    const same = async (s: Side) => expect(shownDiff((await oracle(s.ed.model)).shown, shownState(s.h))).toEqual([]);
    it('at the load, whatever the workbook holds; after an edit only where the workbook is order-dependent', async () => {
        const plain = joiner(modelOf(SHAPES.plain!));
        await rest(plain);
        expect(runs(plain)).toEqual(['2']);
        await edit(plain, 1);
        await edit(plain, 2);
        expect(runs(plain), 'formulas without arrays or circular references: the engine alone').toEqual(['2']);
        await same(plain);
        const blocked = joiner(modelOf(SHAPES['B3 minimal (p05)']!));
        await rest(blocked);
        await edit(blocked, 1);
        expect(runs(blocked), 'a value no formula reads, in a workbook that holds arrays: no run (REQ-AD211)').toEqual(['3']);
        await same(blocked);
        await edit(blocked, 1, ['s2', 0, 2]);
        expect(runs(blocked), 'an edit no array reads (Tab2!C1, which TRANSPOSE reads), in a workbook that holds arrays').toEqual(['3', '3']);
        await same(blocked);
        const circular = joiner(modelOf(SHAPES['circular pair']!));
        await rest(circular);
        await edit(circular, 1);
        expect(runs(circular), 'a value no formula reads (REQ-AD211)').toEqual(['2']);
        await edit(circular, 1, ['s1', 6, 5], { f: '=1+1' });
        expect(runs(circular), 'a formula the cycle does not read').toEqual(['2', '2']);
        await same(circular);
        const crossing = joiner(modelOf(SHAPES['A4 crossing (p13)']!));
        await rest(crossing);
        await edit(crossing, 1);
        expect(runs(crossing), 'a value no formula reads (REQ-AD211)').toEqual(['2']);
        await edit(crossing, 1, ['s1', 6, 5], { f: '=1+1' });
        expect(runs(crossing)).toEqual(['2', '2']);
        await same(crossing);
    });
    it('a workbook with one array that spills freely: a run after each edit (the incremental engine is not trusted with arrays)', async () => {
        const free = joiner(modelOf(SHAPES['ROWS of array range (LIM-AD30)']!));
        await rest(free);
        // a formula written into G7 (an edit a formula may read, REQ-AD211)
        await edit(free, 1, ['s1', 6, 5], { f: '=1+1' });
        expect(runs(free)).toEqual(['2', '2']);
        // the array removed: one run more (the edit came while it was there), then the engine alone
        expect(await free.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: free.h.unitId, subUnitId: 's1', range: at(4, 0), value: { v: 1 } })).toBe(true);
        free.ed.flush();
        await rest(free);
        expect(runs(free)).toEqual(['2', '2', '2']);
        await edit(free, 3);
        expect(runs(free)).toEqual(['2', '2', '2']);
        await same(free);
    });
    it('a load into an editor at rest on a workbook with neither: the loaded workbook\'s run', async () => {
        const a = joiner(modelOf(SHAPES.plain!));
        await rest(a);
        expect(runs(a)).toEqual(['2']);
        const next = modelOf(SHAPES['B3 minimal (p05)']!);
        a.ed.load(cloneBook(next));
        await rest(a);
        expect(runs(a)).toEqual(['2', '3']);
        expect(shownDiff((await oracle(next)).shown, shownState(a.h))).toEqual([]);
    });
    it('an array written into a workbook that held none: the run comes at the rest after that edit', async () => {
        const plain = joiner(modelOf(SHAPES.plain!));
        await rest(plain);
        // an array that reads a cell of its own range (it drifts with every pass, LIM-AD31)
        expect(await plain.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: plain.h.unitId, subUnitId: 's2', range: at(3, 3), value: { f: '=SEQUENCE(2,2,E4)' } })).toBe(true);
        plain.ed.flush();
        await rest(plain);
        expect(runs(plain)).toEqual(['2', `${MAX_PASSES}!`]);
        const o = await oracle(plain.ed.model);
        expect(shownDiff(o.shown, shownState(plain.h))).toEqual([]);
    });
    it('a circular reference written into a workbook that held none: the run comes at the rest after that edit, and after the next', async () => {
        const plain = joiner(modelOf(SHAPES.plain!));
        await rest(plain);
        expect(runs(plain)).toEqual(['2']);
        expect(await plain.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: plain.h.unitId, subUnitId: 's1', range: at(0, 4), value: { f: '=E1+1' } })).toBe(true);
        plain.ed.flush();
        await rest(plain);
        expect(runs(plain), 'the end notification listed it').toEqual(['2', '2']);
        // A1, which `=A1+B1` reads (REQ-AD211)
        await edit(plain, 7, ['s1', 0, 0]);
        expect(runs(plain), 'still circular').toEqual(['2', '2', '2']);
        const o = await oracle(plain.ed.model);
        expect(shownDiff(o.shown, shownState(plain.h))).toEqual([]);
    });
    it('the array state of this workbook: any range of it, none of another', () => {
        const h = headless(cloneBook(modelOf([])), { formula: true });
        open.push(h);
        const g = { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 };
        expect(holdsArrays(h, undefined)).toBe(false);
        expect(holdsArrays(h, { arrayFormulaRange: { [h.unitId]: { s1: {} } }, arrayFormulaCellData: {} } as never)).toBe(false);
        expect(holdsArrays(h, { arrayFormulaRange: { [h.unitId]: { s1: { 0: { 0: g } } } }, arrayFormulaCellData: {} } as never)).toBe(true);
        expect(holdsArrays(h, { arrayFormulaRange: { other: { s1: { 0: { 0: g } } } }, arrayFormulaCellData: {} } as never)).toBe(false);
    });
});

/** `fn` once, in a microtask after the start of pass `k` of a run of `s` (the engine computes it then, ASM-AD64). */
function duringPass(s: Side, k: number, fn: () => void): { fired: () => boolean; dispose: () => void } {
    let pass = 0;
    let fired = false;
    // after capture's own listener (registered first), which marks the start of a pass
    const sub = s.h.commands.onMutationExecutedForCollab((info) => {
        if (info.id === START && s.ed.capture.stable.passing && !fired) {
            pass++;
            if (pass === k) {
                fired = true;
                queueMicrotask(fn);
            }
        }
    });
    return { fired: () => fired, dispose: () => sub.dispose() };
}

describe('LIM-AD34 / ASM-AD69 (10 LIM-128): a calculation that throws never ends; the editor is not at rest before the bound of REQ-AD145 (round 12: then it detects it, `adapters.r12b.test.ts`)', () => {
    it('a member above its TRANSPOSE primary: no end of that calculation, none started after the member is removed, on a bare Univer and under an editor (pinned)', async () => {
        const doc = () => {
            const b = emptyBook();
            b.props.name = 'Book';
            const cellData = { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 5: { 2: { si: 'g1' } }, 6: { 2: { f: '=TRANSPOSE(A1:C3)', si: 'g1' } }, 9: { 0: { f: '=A1+1' } } };
            b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: 20, columnCount: 8, cellData } as never));
            b.order.push('s1');
            return b;
        };
        const thrown: string[] = [];
        const swallow = (e: unknown) => void thrown.push(String((e as Error)?.message ?? e));
        process.on('unhandledRejection', swallow);
        process.on('uncaughtException', swallow);
        try {
            for (const withEditor of [false, true]) {
                const h = headless(doc(), { formula: true });
                open.push(h);
                const ed = withEditor ? new UniverEditor(h, { undo: 'never' }) : undefined;
                if (ed) open.push(ed);
                const seen: string[] = [];
                const sub = h.commands.onMutationExecutedForCollab((info) => {
                    if (info.id === START) seen.push('start');
                    const p = (info.params ?? {}) as { functionsExecutedState?: unknown };
                    if (info.id === 'formula.mutation.set-formula-calculation-notification' && typeof p.functionsExecutedState === 'number') seen.push('end');
                });
                open.push({ dispose: () => sub.dispose() });
                expect(await engineSettled([h], 300), 'never at rest').toBe(false);
                expect(seen, 'one start, no end').toEqual(['start']);
                // the member removed, and another edit: no calculation starts again
                await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(5, 2), value: { v: null, f: null, si: null } as never });
                await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 5, t: 2 } });
                ed?.flush();
                expect(await engineSettled([h], 300)).toBe(false);
                expect(seen).toEqual(['start']);
                expect(h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellRaw(9, 0)?.v, 'no value was ever written').toBeUndefined();
                if (ed) expect(ed.settled, 'the editor is not at rest before the bound (10 s by default)').toBe(false);
            }
            expect(thrown.some((m) => m.includes("reading '0'")), thrown.join('\n')).toBe(true);
        } finally {
            process.off('unhandledRejection', swallow);
            process.off('uncaughtException', swallow);
        }
    });
});

describe('a run interrupted: an edit, an apply, a load [REQ-AD121, REQ-AD63]', () => {
    for (const k of [1, 2]) {
        it(`a local edit during pass ${k}: captured once, undone alone, the run started again from no state`, async () => {
            const model = modelOf(SHAPES['B3 minimal (p05)']!);
            const a = joiner(model);
            const b = joiner(model);
            await rest(a, b);
            expect(a.ed.flush()).toEqual([]);
            // Tab2!C1, which TRANSPOSE reads: a run is due (REQ-AD211)
            expect(await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's2', range: at(0, 2), value: { v: 1 } })).toBe(true);
            const before = a.ed.capture.stable.interrupted;
            const hook = duringPass(a, k, () => {
                void a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's2', range: at(0, 0), value: { v: 41 } });
            });
            await rest(a);
            hook.dispose();
            expect(hook.fired(), 'the edit came during the pass').toBe(true);
            expect(a.ed.capture.stable.interrupted).toBe(before + 1);
            const ops = a.ed.flush();
            // both edits on Tab2 (C1 and A1): one operation that holds the two
            expect(ops.map((o) => o.t)).toEqual(['cells.set']);
            expect(JSON.stringify(ops)).toContain('41');
            expect(undos(a), 'the two edits, nothing of the run').toBe(2);
            b.ed.apply(ops);
            await rest(a, b);
            expect(digestBook(a.ed.model)).toBe(digestBook(b.ed.model));
            const expected = modelOf([...SHAPES['B3 minimal (p05)']!, ['s2', 0, 2, { v: 1, t: 2 }], ['s2', 0, 0, { v: 41, t: 2 }]]);
            expect(digestBook(a.ed.model), 'the model: the edits once, nothing else').toBe(digestBook(expected));
            const o = await oracle(a.ed.model);
            expect(shownDiff(o.shown, shownState(a.h))).toEqual([]);
            expect(shownDiff(o.shown, shownState(b.h))).toEqual([]);
            expect(b.ed.flush()).toEqual([]);
            // the edit undone: the run again, the stable result of the model before it
            await a.h.commands.executeCommand('univer.command.undo');
            expect(a.ed.flush().map((o) => o.t)).toEqual(['cells.set']);
            await rest(a);
            const back = await oracle(a.ed.model);
            expect(shownDiff(back.shown, shownState(a.h))).toEqual([]);
        });
        it(`an apply during pass ${k}: written once, nothing captured`, async () => {
            const model = modelOf(SHAPES['A5 blocking head (p11)']!);
            const a = joiner(model);
            const b = joiner(model);
            await rest(a, b);
            expect(await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: 's1', range: at(5, 3), value: { f: '=SEQUENCE(3,2)' } })).toBe(true);
            const ops = a.ed.flush();
            // b runs again after its own edit (sent); a's operation arrives during the run
            // a formula: an edit that makes a run due (REQ-AD211)
            expect(await b.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: b.h.unitId, subUnitId: 's3', range: at(7, 5), value: { f: '=2' } })).toBe(true);
            const mine = b.ed.flush();
            expect(mine.map((o) => o.t)).toEqual(['cells.set']);
            let afterApply = -1;
            const hook = duringPass(b, k, () => {
                b.ed.apply(ops);
                afterApply = undos(b);
            });
            await rest(b);
            hook.dispose();
            expect(hook.fired()).toBe(true);
            expect(b.ed.flush(), 'nothing of the apply or the run captured').toEqual([]);
            expect(undos(b), 'nothing of the run in the undo history').toBe(afterApply);
            a.ed.apply(mine);
            await rest(a, b);
            expect(digestBook(a.ed.model)).toBe(digestBook(b.ed.model));
            const o = await oracle(b.ed.model);
            expect(shownDiff(o.shown, shownState(a.h))).toEqual([]);
            expect(shownDiff(o.shown, shownState(b.h))).toEqual([]);
        });
        it(`a load during pass ${k}: the loaded workbook's stable result, nothing captured`, async () => {
            const a = joiner(modelOf(SHAPES['B3 minimal (p05)']!));
            const next = modelOf(SHAPES['A6 circular array crossing (p17)']!);
            const hook = duringPass(a, k, () => a.ed.load(cloneBook(next)));
            await rest(a);
            hook.dispose();
            expect(hook.fired()).toBe(true);
            expect(a.ed.flush()).toEqual([]);
            expect(undos(a)).toBe(0);
            expect(digestBook(a.ed.model)).toBe(digestBook(next));
            const o = await oracle(next);
            expect(shownDiff(o.shown, shownState(a.h))).toEqual([]);
        });
    }
    it('values that are no formula results are never touched by a run: the model before and after it is the same [REQ-AD123]', async () => {
        const model = modelOf([...SHAPES['B2 blocked styled blank']!, ['s2', 6, 4, { v: '', t: 1 }]]);
        const a = joiner(model);
        await rest(a);
        expect(digestBook(readBook(a.h))).toBe(digestBook(model));
        const ws = a.h.instances.getUnit<any>(a.h.unitId).getSheetBySheetId('s2');
        expect(ws.getCellRaw(6, 4)).toMatchObject({ v: '', t: 1 });
    });
});
