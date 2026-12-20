/**
 * Round 21 of the Univer adapters (docs/reviews/2026-12-16-r21-triage-adapters.md), the test gaps reviewer B found in the
 * round-20 rules, B's probes h02, u01 and g01 merged (no product change):
 *
 *  - R21A-B4 (REQ-AD207, `skippedEdit`): what is no "local edit whose report was cut off": a height Univer measured, a marker,
 *    the engine's results, an edit while a run is due. A host's listener ordered before the engine's throws on each; no more
 *    forced full calculations than with a quiet host, the same at rest (B's h02; kills B's m03, m04, m05, m07);
 *  - R21A-B5 (REQ-AD211, REQ-AD209, REQ-AD210): a write of more than `MAX_CELLS` cells counts as read, over cells a formula
 *    reads and over cells none reads; a value over a member of a shared formula is a formula's change; a parked editor whose
 *    calculation's start a host cancelled asks for no calculation (B's u01 T1, T2a, T2b, T3, T8; kills B's r01, r02, r10,
 *    s04);
 *  - R21A-B6 (REQ-AD212): the engine counts as stuck when its results are cut off twice in a row, not twice in all (B's g01;
 *    item 1 kills B's m16).
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { CustomCommandExecutionError } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { CALCULATION_START, TRIGGER_CALCULATION } from '../src/univer/engine';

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
/** A client; `before` runs on its Univer before the editor attaches (a host's listener ordered before capture's). */
function joiner(book: Book, name: string, opts: UniverEditorOptions = {}, before?: (h: Headless) => void): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name };
}
const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h), 4000);
const turn = () => new Promise<void>((r) => setTimeout(r, 0));
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** An editor that gave the runtime's place up (REQ-AD147): subscribed before the load, the subscriber gone after it. */
async function parkedJoiner(book: Book, name: string, opts: UniverEditorOptions = {}, before?: (h: Headless) => void): Promise<Side> {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    const off = ed.onDirty(() => {});
    ed.load(cloneBook(book));
    const side = { h, ed, name };
    await rest(side);
    side.ed.flush();
    off();
    expect((side.ed as unknown as { capture: { stable: { stopped: boolean } } }).capture.stable.stopped, 'the editor is parked').toBe(true);
    return side;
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
const counted = (h: Headless) => {
    let forced = 0;
    let calcs = 0;
    h.commands.beforeCommandExecuted((i) => {
        if (i.id !== TRIGGER_CALCULATION) return;
        calcs++;
        if ((i.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) forced++;
    });
    return () => ({ forced, calcs });
};
type Listener = (info: { id: string; params?: unknown }, options?: Record<string, unknown>) => void;
/** Univer 1.6.3's command service's listener lists (private): a host's listener put first, as one subscribed before every plugin. */
const listeners = (h: Headless) => h.commands as unknown as { _commandExecutedListeners: Listener[]; _beforeCommandExecutionListeners: Listener[] };

describe("R21A-B4: what `skippedEdit` leaves out, a host's listener before the engine's throwing on it (B's h02) [REQ-AD207]", () => {
    function book(array: boolean): Book {
        const b = emptyBook();
        b.props.name = 'B';
        const d: Record<number, Record<number, unknown>> = { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1' } }, 1: { 0: { v: 2, t: 2 } } };
        if (array) d[0]![3] = { f: '=SEQUENCE(3)' };
        b.sheets.set('s0', extractSheet({ name: 'S0', rowCount: 20, columnCount: 10, cellData: d } as never));
        b.order.push('s0');
        return b;
    }
    const ex = (s: Side, id: string, params: Record<string, unknown>) => s.h.commands.executeCommand(id, { unitId: 'wb', ...params });
    const a1 = { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 };
    const CASES: Array<{ name: string; array?: boolean; when: (id: string, o: Record<string, unknown> | undefined) => boolean; act: (s: Side) => Promise<unknown> }> = [
        {
            name: 'a row height Univer measured (set-worksheet-row-auto-height; B\'s m04)',
            when: (id) => id === 'sheet.mutation.set-worksheet-row-auto-height',
            act: (s) => ex(s, 'sheet.mutation.set-worksheet-row-auto-height', { subUnitId: 's0', rowsAutoHeightInfo: [{ row: 0, autoHeight: 30 }] }),
        },
        {
            name: 'a marker (sheet.mutation.empty; B\'s m05)',
            when: (id) => id === 'sheet.mutation.empty',
            act: (s) => ex(s, 'sheet.mutation.empty', { subUnitId: 's0' }),
        },
        {
            name: "the sheets plugin's write of the engine's results after an edit of A1 (applyFormulaCalculationResult; B's m03)",
            when: (id, o) => id === 'sheet.mutation.set-range-values' && !!o?.applyFormulaCalculationResult,
            act: (s) => ex(s, 'sheet.command.set-range-values', { subUnitId: 's0', range: a1, value: { 0: { 0: { v: 7, t: 2 } } } }),
        },
        {
            name: "a local value write whose report is cut off while a run of the stable result is due (an array; B's m07)",
            array: true,
            when: (id, o) => id === 'sheet.mutation.set-range-values' && !o?.applyFormulaCalculationResult,
            act: (s) => ex(s, 'sheet.command.set-range-values', { subUnitId: 's0', range: a1, value: { 0: { 0: { v: 7, t: 2 } } } }),
        },
    ];
    async function count(c: (typeof CASES)[number], throws: boolean) {
        const host = { armed: false, hit: 0 };
        const a = joiner(book(!!c.array), 'a', {}, (h) =>
            listeners(h)._commandExecutedListeners.unshift((info, options) => {
                if (!host.armed || !c.when(info.id, options)) return;
                host.hit++;
                throw new Error("a host listener's bug");
            })
        );
        await rest(a);
        a.ed.flush();
        const n = counted(a.h);
        host.armed = throws;
        try {
            await c.act(a);
        } catch {
            // the host's exception reaches the caller
        }
        await turn();
        await turn();
        await pause(20);
        await rest(a);
        host.armed = false;
        a.ed.flush();
        return { ...n(), hit: host.hit, diffs: await compareSides([a]) };
    }
    for (const c of CASES) {
        it(`${c.name}: no more forced full calculations than with a quiet host; the same at rest`, async () => {
            const quiet = await count(c, false);
            const cut = await count(c, true);
            expect(cut.hit, 'the host listener threw').toBeGreaterThan(0);
            expect(cut.diffs).toEqual([]);
            expect(cut.forced, `forced full calculations (a quiet host: ${quiet.forced})`).toBeLessThanOrEqual(quiet.forced);
        }, 120_000);
    }
});

describe("R21A-B5: REQ-AD211's bound and members, REQ-AD209 on a parked editor (B's u01) [REQ-AD211, REQ-AD209, REQ-AD210]", () => {
    function book(rows: number, extra: Record<number, Record<number, unknown>> = {}): Book {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 7: { v: (r + 1) * 10, t: 2 } };
        d[0]![2] = { f: '=SORT(A1:A6)' };
        d[0]![4] = { f: '=SUM(Tab2!A1:A3)' };
        for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
        return extractBook({
            id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: ['s1', 's2'],
            sheets: {
                s1: { id: 's1', name: 'Tab1', rowCount: rows, columnCount: 12, cellData: d },
                s2: { id: 's2', name: 'Tab2', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } } },
            },
        } as never);
    }
    const block = (r0: number, rows: number, c0: number, cols: number) => {
        const value: Record<number, Record<number, unknown>> = {};
        for (let r = r0; r < r0 + rows; r++) {
            const row: Record<number, unknown> = {};
            for (let c = c0; c < c0 + cols; c++) row[c] = { v: 1000 + ((r + c) % 50), t: 2 };
            value[r] = row;
        }
        return { range: { startRow: r0, endRow: r0 + rows - 1, startColumn: c0, endColumn: c0 + cols - 1 }, value };
    };
    const writeOn = (s: Side, b: { range: unknown; value: unknown }) => s.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', ...b });
    /** The forced full calculations of one action on an editor at rest, and the author against a fresh Univer at rest. */
    async function forcedFor(model: Book, act: (s: Side) => Promise<unknown>) {
        const A = joiner(model, 'A', { rest: 10 });
        A.ed.onDirty(() => {});
        await rest(A);
        A.ed.flush();
        const n = counted(A.h);
        await act(A);
        await turn();
        await rest(A);
        A.ed.flush();
        return { forced: n().forced, diffs: await compareSides([A], 3) };
    }

    it("T1 (B's r02): 100 801 cells written over cells =SORT(A1:A6) reads count as read: a run; the same at rest", async () => {
        const x = await forcedFor(book(100_900), (A) => writeOn(A, block(0, 100_801, 0, 1)));
        expect(x.forced).toBeGreaterThan(0);
        expect(x.diffs).toEqual([]);
    }, 120_000);
    it("T2a (B's r01): 100 800 cells written over cells nothing reads count as read all the same (the bound)", async () => {
        expect((await forcedFor(book(26_000), (A) => writeOn(A, block(0, 25_200, 8, 4)))).forced).toBeGreaterThan(0);
    }, 120_000);
    it('T2b: 96 000 cells over cells nothing reads, under the bound: no run', async () => {
        expect((await forcedFor(book(26_000), (A) => writeOn(A, block(0, 24_000, 8, 4)))).forced).toBe(0);
    }, 120_000);
    it("T3 (B's r10): a value written over a member of a shared formula (J4 of =I1*2 from J1 to J6) makes a run due; the same at rest", async () => {
        const shared = { 0: { 9: { f: '=I1*2', si: 'g1' } }, 1: { 9: { si: 'g1' } }, 2: { 9: { si: 'g1' } }, 3: { 9: { si: 'g1' } }, 4: { 9: { si: 'g1' } }, 5: { 9: { si: 'g1' } } };
        const x = await forcedFor(book(30, shared), (A) => writeOn(A, { range: { startRow: 3, endRow: 3, startColumn: 9, endColumn: 9 }, value: { 3: { 9: { v: 5, t: 2 } } } }));
        expect(x.forced).toBeGreaterThan(0);
        expect(x.diffs).toEqual([]);
    }, 60_000);
    for (const parked of [true, false]) {
        it(`T8 (B's s04): ${parked ? 'a parked' : 'a live'} editor whose calculation's start a host cancelled before capture's listener${parked ? ' asks for no calculation' : ''}`, async () => {
            let cancel = false;
            const hook = (h: Headless) =>
                listeners(h)._beforeCommandExecutionListeners.unshift((i) => {
                    if (cancel && i.id === CALCULATION_START) {
                        cancel = false;
                        throw new CustomCommandExecutionError('a host listener cancels the start');
                    }
                });
            const opts = { rest: 10, stuck: 400, onStuck: () => {} };
            let A: Side;
            if (parked) A = await parkedJoiner(book(30), 'A', opts, hook);
            else {
                A = joiner(book(30), 'A', opts, hook);
                A.ed.onDirty(() => {});
                await rest(A);
                A.ed.flush();
            }
            const n = counted(A.h);
            cancel = true;
            await A.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { 0: { 0: { v: 42, t: 2 } } } });
            await turn();
            await turn();
            await pause(900);
            await rest(A);
            expect(cancel, 'the host cancelled a start').toBe(false);
            if (parked) expect(n().forced, 'forced full calculations on the parked editor').toBe(0);
        }, 60_000);
    }
});

describe("R21A-B6: the engine's results cut off twice in all, not in a row, is no stuck engine (B's g01) [REQ-AD212, REQ-AD210]", () => {
    const RESULT = 'formula.mutation.set-formula-calculation-result';
    function book(): Book {
        const b = emptyBook();
        b.props.name = 'B';
        b.sheets.set('s0', extractSheet({ name: 'S0', rowCount: 20, columnCount: 10, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1' } } } } as never));
        b.order.push('s0');
        return b;
    }
    async function run(parked: boolean, cutWrites: boolean[]) {
        const host = { armed: false, hit: 0 };
        let stuck = 0;
        const hook = (h: Headless) =>
            listeners(h)._commandExecutedListeners.unshift((i) => {
                if (!host.armed || i.id !== RESULT) return;
                host.hit++;
                host.armed = false;
                throw new CustomCommandExecutionError("a host listener's bug");
            });
        const opts = { stuck: 400, onStuck: () => void stuck++ };
        const a = parked ? await parkedJoiner(book(), 'a', opts, hook) : joiner(book(), 'a', opts, hook);
        if (!parked) {
            await rest(a);
            a.ed.flush();
        }
        const n = counted(a.h);
        for (const [i, cut] of cutWrites.entries()) {
            host.armed = cut;
            await a.h.commands.executeCommand('sheet.command.set-range-values', { unitId: 'wb', subUnitId: 's0', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { 0: { 0: { v: 10 + i, t: 2 } } } });
            await turn();
            await rest(a);
            await pause(100);
            await rest(a);
            host.armed = false;
        }
        a.ed.flush();
        return { forced: n().forced, hit: host.hit, stuck, diffs: parked ? [] : await compareSides([a]) };
    }
    it("cut off, then heard, then cut off again: not twice in a row, so no `engine-stuck`; the same at rest (B's m16)", async () => {
        const r = await run(false, [true, false, true, false]);
        expect(r.hit).toBe(2);
        expect(r.stuck).toBe(0);
        expect(r.diffs).toEqual([]);
    }, 120_000);
    it('a parked editor: the results cut off ask for no full calculation', async () => {
        const r = await run(true, [true]);
        expect(r.hit).toBe(1);
        expect(r.forced).toBe(0);
        expect(r.stuck).toBe(0);
    }, 120_000);
});
