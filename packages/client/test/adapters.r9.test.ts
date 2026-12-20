/**
 * The findings of the ninth adapter round (records 2026-12-09-impl-r9-adapters-a and -b; the fix's record
 * 2026-12-10-r9-triage-adapters) under the rule of round 9 (04 §2.9): at rest every client shows the stable result of
 * its model, the same as every other client and as a fresh Univer made from the model and brought to its stable result
 * by the testkit's own procedure (`stableFresh`, REQ-AD124). Each case: the clients against each other (no excuse,
 * REQ-AD111), their digests, and each against the stable result.
 */
import type { Book } from '@univer-collab/ot';
import type { UniverEditorOptions } from '../src/index';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { AutoFillCommand, InsertRowCommand, RemoveRowCommand, SetRangeValuesCommand, SetRowHiddenCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { readBook, UniverEditor } from '../src/index';
import { initialBook, runModel } from '../../testkit/src/engine-sim';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';

interface Side {
    h: Headless;
    ed: UniverEditor;
}

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) x.dispose();
});

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** A client: a placeholder Univer with an editor, loaded with `doc` (07). */
function joiner(doc: Book, opts: UniverEditorOptions = {}): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(doc));
    return { h, ed };
}

/** The operations of one side, applied by the others. */
function pass(from: Side, ...to: Side[]): void {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
}

async function rest(...sides: Side[]): Promise<void> {
    expect(await engineSettled(sides.map((s) => s.h)), 'every engine and editor comes to rest').toBe(true);
}

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);

/** Reviewer A's workbook of round 9 (`rlib.ts` `base`): one sheet, readers in F and G. */
function baseA(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData = { 0: { 5: { f: '=SUM(A1:E8)' }, 6: { f: '=COUNTA(A1:E8)' } }, 1: { 5: { f: '=SUBTOTAL(109,A1:E8)' }, 6: { f: '=TYPE(B3)' } }, 2: { 5: { f: '=COUNTBLANK(A1:E8)' }, 6: { f: '=ISTEXT(C4)' } } };
    b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: 12, columnCount: 7, cellData } as never));
    b.order.push('s1');
    return b;
}

/**
 * The clients agree with each other (shown values and digests), a later joiner agrees with them, and each shows the
 * stable result of the model (REQ-AD111, REQ-AD124). Returns the differences, labelled.
 */
async function verdict(sides: Side[]): Promise<string[]> {
    await rest(...sides);
    const model = sides[0]!.ed.model;
    const later = joiner(model);
    await rest(later);
    const all = [...sides, later];
    const out: string[] = [];
    if (new Set(all.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    const { h: f, run } = await stableFresh(cloneBook(model));
    open.push(f);
    if (!run.converged) out.push(`the stable result took ${run.passes} passes`);
    const fs = shownState(f);
    for (const [i, s] of all.entries()) {
        for (const d of shownDiff(shownState(all[0]!.h), shownState(s.h), 6)) out.push(`c0~c${i} ${d}`);
        for (const d of shownDiff(fs, shownState(s.h), 6)) out.push(`c${i} vs stable ${d}`);
    }
    return out;
}

const cmd = (s: Side, id: string, params: Record<string, unknown>, sheet = 's1') => s.h.commands.executeCommand(id, { unitId: s.h.unitId, subUnitId: sheet, ...params });

describe('R9A-A1: a primary rewritten with its own si, the members compute the new formula [REQ-AD125, ASM-AD66]', () => {
    const doc = () => {
        const b = baseA();
        const s = b.sheets.get('s1')!;
        const put = (r: number, c: number, cell: Record<string, unknown>) => {
            let row = s.cells.get(r);
            if (!row) s.cells.set(r, (row = new Map()));
            row.set(c, { c: cell } as never);
        };
        put(0, 0, { f: '=B1*2', si: 'g1' });
        put(1, 0, { si: 'g1' });
        put(2, 0, { si: 'g1' });
        put(0, 1, { v: 1, t: 2 });
        put(1, 1, { v: 2, t: 2 });
        put(2, 1, { v: 3, t: 2 });
        put(0, 3, { f: '=SUM(A1:A3)' });
        return b;
    };
    for (const how of ['command', 'mutation', 'remote while the replica computes'] as const) {
        it(`the author rewrites the head by ${how}`, async () => {
            const a = joiner(doc());
            const b = joiner(doc());
            await rest(a, b);
            if (how === 'mutation') {
                a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: a.h.unitId, subUnitId: 's1', cellValue: { 0: { 0: { f: '=B1*3', si: 'g1' } } } });
            } else {
                if (how !== 'command') {
                    // the replica's own edit, sent; the head comes while the replica's engine computes it
                    expect(await cmd(b, SetRangeValuesCommand.id, { range: at(5, 4), value: { v: 4 } })).toBe(true);
                    pass(b, a);
                }
                expect(await cmd(a, SetRangeValuesCommand.id, { range: at(0, 0), value: { f: '=B1*3', si: 'g1' } })).toBe(true);
                if (how !== 'command') await new Promise<void>((r) => setTimeout(r, 12));
            }
            await new Promise<void>((r) => setTimeout(r, 0));
            pass(a, b);
            expect(await verdict([a, b])).toEqual([]);
            // the members show the new formula's results
            const ws = a.h.instances.getUnit<any>(a.h.unitId).getSheetBySheetId('s1');
            expect([0, 1, 2].map((r) => ws.getCell(r, 0)?.v)).toEqual([3, 6, 9]);
        });
    }
});

describe('R9A-A3: an array formula filled over its own spill [REQ-AD124]', () => {
    for (const v of ['as found', 'without the hide', 'without the insert', 'without both'] as const) {
        it(`P16 ${v}`, async () => {
            const a = joiner(baseA());
            const b = joiner(baseA());
            await rest(a, b);
            const step = async (s: Side, id: string, params: Record<string, unknown>) => {
                expect(await cmd(s, id, params)).toBe(true);
                pass(s, s === a ? b : a);
                await rest(a, b);
            };
            await step(a, SetRangeValuesCommand.id, { range: at(0, 0), value: { f: '=SEQUENCE(2,2)' } });
            await step(b, AutoFillCommand.id, { sourceRange: at(0, 0), targetRange: range(1, 1, 0, 0), applyType: 'SERIES' });
            if (v === 'as found' || v === 'without the insert') await step(b, SetRowHiddenCommand.id, { ranges: [range(7, 7, 0, 6)] });
            if (v === 'as found' || v === 'without the hide') await step(b, InsertRowCommand.id, { range: { ...range(4, 4, 0, 6), rangeType: 1 }, direction: 0 });
            expect(await verdict([a, b])).toEqual([]);
        });
    }
    it('P14: A7 =SEQUENCE(2,1) filled to A8, COUNTBLANK over it', async () => {
        const a = joiner(baseA());
        const b = joiner(baseA());
        await rest(a, b);
        expect(await cmd(a, SetRangeValuesCommand.id, { range: at(6, 0), value: { f: '=SEQUENCE(2,1)' } })).toBe(true);
        pass(a, b);
        await rest(a, b);
        expect(await cmd(a, AutoFillCommand.id, { sourceRange: at(6, 0), targetRange: at(7, 0), applyType: 'SERIES' })).toBe(true);
        pass(a, b);
        expect(await verdict([a, b])).toEqual([]);
    });
});

describe('R9A-A4: crossing arrays, an empty row removed [REQ-AD124]', () => {
    for (const remover of ['b', 'a'] as const) {
        it(`P13: the row removed by ${remover}`, async () => {
            const a = joiner(baseA());
            const b = joiner(baseA());
            await rest(a, b);
            const steps: Array<[Side, number, number, Record<string, unknown>]> = [
                [a, 4, 1, { f: '=TRANSPOSE(A1:A2)' }],
                [b, 3, 1, { f: '=SEQUENCE(2,2)' }],
                [b, 0, 0, { f: '=SEQUENCE(2,2)' }],
                [b, 0, 1, { f: '=SEQUENCE(1,2)' }],
                [a, 5, 3, { v: 7 }],
            ];
            for (const [s, r, c, v] of steps) {
                expect(await cmd(s, SetRangeValuesCommand.id, { range: at(r, c), value: v })).toBe(true);
                pass(s, s === a ? b : a);
                await rest(a, b);
            }
            const r = remover === 'b' ? b : a;
            expect(await r.h.commands.executeCommand(RemoveRowCommand.id, { unitId: r.h.unitId, subUnitId: 's1', range: range(6, 6, 0, 6) })).toBe(true);
            pass(r, r === a ? b : a);
            expect(await verdict([a, b])).toEqual([]);
        });
    }
});

describe('R9A-A2, A5, A6: clients that agree, and the stable result [REQ-AD124, LIM-AD32]', () => {
    it('A2 (p05): a row inserted above an imported array with `ref` (OT does not move `ref`)', async () => {
        const b = baseA();
        const s = b.sheets.get('s1')!;
        s.cells.set(0, new Map([[0, { c: { v: 10, t: 2 } } as never], [1, { c: { f: '=SEQUENCE(3)+A1', ref: 'B1:B3' } } as never]]));
        s.cells.set(1, new Map([[1, { c: { v: 12, t: 2 } } as never]]));
        s.cells.set(2, new Map([[1, { c: { v: 13, t: 2 } } as never]]));
        s.cells.set(5, new Map([[1, { c: { f: '=SUM(B1:B5)' } } as never]]));
        const x = joiner(b);
        const y = joiner(b);
        await rest(x, y);
        expect(await cmd(x, 'sheet.command.insert-row', { range: { ...range(0, 0, 0, 6), rangeType: 1 }, direction: 0 })).toBe(true);
        pass(x, y);
        expect(await verdict([x, y])).toEqual([]);
        // the model's plain value under the array that `ref` seeds stays shown (a bare Univer's first calculation drops it)
        const ws = x.h.instances.getUnit<any>(x.h.unitId).getSheetBySheetId('s1');
        expect(ws.getCellRaw(2, 1)?.v).toBe(12);
        // a bare Univer made from the same model differs (LIM-AD32): it seeds the array's range from `ref`
        const bare = headless(cloneBook(x.ed.model), { formula: true });
        open.push(bare);
        await engineSettled([bare]);
        expect(shownDiff(shownState(bare), shownState(x.h)).some((d) => d.startsWith('s1!2,1')), 'the bare Univer at B3').toBe(true);
    });
    it('A5 (p11 V2): a blocking head of a shared array formula', async () => {
        const a = joiner(baseA());
        const b = joiner(baseA());
        await rest(a, b);
        a.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: a.h.unitId, subUnitId: 's1', cellValue: { 5: { 3: { f: '=SEQUENCE(2,2)' } }, 6: { 3: { f: '=SEQUENCE(2,2)', si: 'm' } }, 7: { 3: { si: 'm' } } } });
        pass(a, b);
        await rest(a, b);
        expect(await cmd(b, SetRangeValuesCommand.id, { range: at(6, 4), value: { f: '=SEQUENCE(2,2)' } })).toBe(true);
        pass(b, a);
        expect(await verdict([a, b])).toEqual([]);
    });
    it('A6 (p17): an array that reads its own cell, crossing another', async () => {
        const a = joiner(baseA());
        const b = joiner(baseA());
        await rest(a, b);
        for (const [r, c, f] of [[3, 2, '=TRANSPOSE(A1:A2)'], [0, 0, '=SEQUENCE(3,1,A1)'], [2, 2, '=SEQUENCE(2,2)']] as const) {
            expect(await cmd(a, SetRangeValuesCommand.id, { range: at(r, c), value: { f } })).toBe(true);
            pass(a, b);
            await rest(a, b);
        }
        expect(await verdict([a, b])).toEqual([]);
    });
});

describe('R9A-B3: one author, a fresh Univer\'s first and second calculations differ; the stable result is one value [REQ-AD119, ASM-AD67, LIM-AD32 (10 LIM-126)]', () => {
    for (const settle of ['each', 'end'] as const) {
        it(`B's minimal history (p05), at rest ${settle === 'each' ? 'after each write' : 'at the end'}`, async () => {
            const h = headless(initialBook(), { formula: true });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'never' });
            open.push(ed);
            await engineSettled([h]);
            for (const [r, c, f] of [[3, 3, '=A1:B3*2'], [4, 2, '=TRANSPOSE(A1:C3)'], [2, 1, '=A1:B3*2']] as const) {
                await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's2', range: at(r, c), value: { f } });
                if (settle === 'each') await engineSettled([h]);
            }
            const author: Side = { h, ed };
            ed.flush();
            expect(await verdict([author])).toEqual([]);
            // the shape B found: a bare fresh Univer's first calculation is not its second; the stable result is the latter
            const bare = headless(readBook(h), { formula: true });
            open.push(bare);
            await engineSettled([bare]);
            const first = shownState(bare);
            const { h: f } = await stableFresh(readBook(h));
            open.push(f);
            expect(shownDiff(first, shownState(f)).length, 'a bare first calculation differs from the stable result').toBeGreaterThan(0);
        });
    }
});

describe('R9A-B2: an engine blank left on a plain cell is gone at rest [REQ-AD117]', () => {
    it('a copy {s, v: ""} on a styled cell outside the blocked ranges of the calculations after it', async () => {
        const a = joiner(initialBook());
        const b = joiner(initialBook());
        await rest(a, b);
        // a blocked array (order-dependent: REQ-AD122) and a styled cell elsewhere
        expect(await cmd(a, SetRangeValuesCommand.id, { range: at(3, 3), value: { f: '=SEQUENCE(3,1)' } }, 's2')).toBe(true);
        expect(await cmd(a, SetRangeValuesCommand.id, { range: at(5, 3), value: { v: 1 } }, 's2')).toBe(true);
        expect(await cmd(a, SetRangeValuesCommand.id, { range: at(6, 3), value: { s: { bl: 1 } } }, 's2')).toBe(true);
        expect(await cmd(a, SetRangeValuesCommand.id, { range: at(6, 0), value: { f: '=TYPE(D7)' } }, 's2')).toBe(true);
        pass(a, b);
        await rest(a, b);
        // what the engine left on one client in B's seed 310820: its blank on the styled cell, which no later calculation
        // found in a blocked range (set here directly, as the engine sets it on the cell object, ASM-AD21)
        const ws = b.h.instances.getUnit<any>(b.h.unitId).getSheetBySheetId('s2');
        (ws.getCellMatrix().getValue(6, 3) as Record<string, unknown>).v = '';
        // any edit a formula may read (REQ-AD211; here D5, in the array's range): the stable result follows at rest
        expect(await cmd(b, SetRangeValuesCommand.id, { range: at(4, 3), value: { v: 3 } }, 's2')).toBe(true);
        pass(b, a);
        expect(await verdict([a, b])).toEqual([]);
        expect(ws.getCellRaw(6, 3)?.v).toBeUndefined();
    });
});

/** [finding, model, seed, steps, clients, pace] of the round-9 property runs (B's R7_SEED=310000, the engineMix group's index 8). */
const SEEDS: Array<[string, 'engineMix', number, number, number, number]> = [
    ['R9A-B1', 'engineMix', 310815, 200, 3, 0],
    ['R9A-B1', 'engineMix', 310821, 200, 3, 0],
    ['R9A-B1', 'engineMix', 320800, 200, 2, 0],
    ['R9A-B1', 'engineMix', 320802, 200, 2, 0],
    ['R9A-B2', 'engineMix', 310820, 200, 2, 0],
    ['R9A-B3', 'engineMix', 320832, 200, 2, 0],
];

describe('R9A-B1, B2, B3: reviewer B\'s seeds of the project\'s property [REQ-AD111, REQ-AD124]', () => {
    for (const [finding, model, seed, steps, clients, pace] of SEEDS) {
        it(`${finding}: ${model} seed ${seed} (${clients} clients, ${steps} steps)`, async () => {
            const [o] = await runModel(model, [model], seed, new Map(), { runs: 1, steps, clients, pace });
            expect(o!.failed).toEqual([]);
        });
    }
});

describe('R9A-B1: a circular reference closed inside an array range, rows inserted and removed by two clients [REQ-AD124]', () => {
    for (const order of ['insert, then remove', 'remove, then insert'] as const) {
        it(`the shape of the engineMix arrayCycle action, written out (${order})`, async () => {
            const a = joiner(initialBook());
            const b = joiner(initialBook());
            await rest(a, b);
            // engine-more's arrayCycle: an array, a cell inside its range that reads itself, a sum over the range
            for (const [r, c, f] of [[2, 2, '=SEQUENCE(2,2)'], [3, 3, '=D4+1'], [4, 2, '=SUM(C3:D4)']] as const) {
                expect(await cmd(a, SetRangeValuesCommand.id, { range: at(r, c), value: { f } }, 's2')).toBe(true);
                pass(a, b);
                await rest(a, b);
            }
            const ins = (s: Side) => s.h.commands.executeCommand(InsertRowCommand.id, { unitId: s.h.unitId, subUnitId: 's2', range: { ...range(1, 1, 0, 5), rangeType: 1 }, direction: 0 });
            const rem = (s: Side) => s.h.commands.executeCommand(RemoveRowCommand.id, { unitId: s.h.unitId, subUnitId: 's2', range: range(0, 0, 0, 5) });
            const [first, second] = order === 'insert, then remove' ? [ins, rem] : [rem, ins];
            expect(await first(b)).toBe(true);
            pass(b, a);
            // the other client's structure change before the first one's calculation has settled
            expect(await second(a)).toBe(true);
            pass(a, b);
            expect(await verdict([a, b])).toEqual([]);
        });
    }
});
