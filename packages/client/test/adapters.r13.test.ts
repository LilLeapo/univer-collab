/**
 * Round 13 of the Univer adapters (reviewer A's findings R13A-A1 to A7): capture that does not depend on any one of its
 * listeners being called, the end that settles completely, the kept formulas taken off only inside the engine's own read,
 * `killing` that reads as the engine reads, the late creator, the stopped editor taken again, the killers of A's
 * surviving mutants, and A's doubt QA2 (move-range matrices the dirty-range controller throws on). Some tests are controls
 * or killers of the author's own mutants and pass on the code of before the round (`.review-scratch/r13-adapters-fix/orig/`);
 * the record of the round (docs/reviews/2026-12-12-r13-triage-adapters.md) lists which fail there and how.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { mergeWorksheetSnapshotWithDefault, UniverInstanceType } from '@univerjs/core';
import { FUniver } from '@univerjs/core/facade';
import '@univerjs/sheets/facade';
import { FormulaCalculationTriggerService, FormulaDataModel } from '@univerjs/engine-formula';
import { CopySheetCommand, InsertColCommand, InsertRowCommand, MoveRangeCommand, RemoveColCommand, RemoveRowCommand, ReorderRangeCommand, SetRangeValuesCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { applyOp, cloneBook, DEFAULT_SHEET_NAME, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { AdapterError, readBook, UniverEditor } from '../src/index';
import { engineReadsOf, engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { heldSheets, killing } from '../src/univer/kept';
import { CALCULATION_NOTIFICATION, CALCULATION_START } from '../src/univer/engine';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed with the test's own
        }
    }
});

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const KEPT = '=LOOKUP(2,A1:A6,5)';

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1): A1:A6 1..6, B1:B6 10..60, F1 `=A1+1`; 12 rows, 8 columns. Tab2 (s2): the same values. */
function doc(extra: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 8, cellData: d } as never));
    const d2: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d2[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: d2 } as never));
    b.order.push('s1', 's2');
    return b;
}

interface Side {
    h: Headless;
    ed: UniverEditor;
}

/** A client: a placeholder Univer, `before` (the host's own set-up, before the editor attaches), the editor, the load. */
function joiner(book: Book, opts: ConstructorParameters<typeof UniverEditor>[1] = {}, before?: (h: Headless) => void): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed };
}

function sheetOf(s: Side, sheet = 's1'): any {
    return s.h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === s.h.unitId)?.getSheetBySheetId(sheet);
}
const raw = (s: Side, r: number, c: number, sheet = 's1'): any => sheetOf(s, sheet)?.getCellMatrix().getValue(r, c);
const shown = (s: Side, r: number, c: number, sheet = 's1'): unknown => sheetOf(s, sheet)?.getCell(r, c)?.v ?? null;
const modelCell = (s: Side, r: number, c: number, sheet = 's1') => s.ed.model.sheets.get(sheet)?.cells.get(r)?.get(c)?.c;
const type = (s: Side, r: number, c: number, value: unknown, sheet = 's1') => s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: sheet, range: at(r, c), value });
const mutate = (s: Side, id: string, params: Record<string, unknown>) => s.h.commands.syncExecuteCommand(id, { unitId: s.h.unitId, ...params });
const trigger = (s: Side) => s.h.univer.__getInjector().get(FormulaCalculationTriggerService) as unknown as { _executionInProgress: boolean };

async function againstOracle(...sides: Side[]): Promise<string[]> {
    const out: string[] = [];
    for (const [i, s] of sides.entries()) {
        const { h: o } = await stableFresh(cloneBook(s.ed.model));
        open.push(o);
        out.push(...shownDiff(shownState(o), shownState(s.h), 8).map((x) => `side ${i}: ${x}`));
    }
    return out;
}

/** Unhandled rejections (the engine's exception lands there when it stops). */
const rejections: string[] = [];
process.on('unhandledRejection', (e) => void rejections.push(String((e as Error)?.message ?? e)));

/** A host listener that goes away on its first call for which `when` holds (a one-shot), in one of Univer's listener lists. */
function oneShot(h: Headless, list: 'before' | 'collab', when: (info: { id: string; params?: any }) => boolean): { fired: number } {
    const st = { fired: 0 };
    const cb = (info: any) => {
        if (st.fired || !when(info)) return;
        st.fired++;
        d.dispose();
    };
    const d = list === 'before' ? h.commands.beforeCommandExecuted(cb) : h.commands.onMutationExecutedForCollab(cb);
    return st;
}

/**
 * Two host listeners, the second of which takes both away on its first call for which `when` holds: Univer then skips
 * the two listeners after them (ASM-AD93, ASM-AD104), both of capture's when they were set up before the editor attached.
 */
function twoGone(h: Headless, list: 'before' | 'collab', when: (info: { id: string; params?: any }) => boolean): { fired: number } {
    const st = { fired: 0 };
    const on = (cb: (info: any) => void) => (list === 'before' ? h.commands.beforeCommandExecuted(cb) : h.commands.onMutationExecutedForCollab(cb));
    const first = on(() => {});
    const second = on((info: any) => {
        if (st.fired || !when(info)) return;
        st.fired++;
        first.dispose();
        second.dispose();
    });
    return st;
}

const writesC5 = (info: { id: string; params?: any }) => info.id === 'sheet.mutation.set-range-values' && info.params?.cellValue?.[4]?.[2]?.v === 'typed';

describe('R13A-A2: capture does not depend on any one of its listeners being called [REQ-AD150, REQ-AD151, ASM-AD104, ASM-AD93, REQ-AD15, LIM-AD45, LIM-177, LIM-AD46, LIM-178]', () => {
    for (const how of ['beforeCommandExecuted', 'onMutationExecutedForCollab', 'both lists', 'FWorkbook.onBeforeCommandExecute', 'univerAPI.addEvent(BeforeCommandExecute)'] as const) {
        it(`a host one-shot set up before the editor attached (${how}) goes away during an edit's call: the edit is captured and sent`, async () => {
            const shots: Array<{ fired: number }> = [];
            const A = joiner(doc(), {}, (h) => {
                if (how === 'beforeCommandExecuted' || how === 'both lists') shots.push(oneShot(h, 'before', writesC5));
                if (how === 'onMutationExecutedForCollab' || how === 'both lists') shots.push(oneShot(h, 'collab', writesC5));
                if (how === 'FWorkbook.onBeforeCommandExecute' || how === 'univerAPI.addEvent(BeforeCommandExecute)') {
                    const st = { fired: 0 };
                    shots.push(st);
                    const api = FUniver.newAPI(h.univer) as any;
                    const cb = (x: any) => {
                        const info = x?.id ? x : { id: x?.commandId ?? x?.id, params: x?.params };
                        if (st.fired || !writesC5(info)) return;
                        st.fired++;
                        d.dispose();
                    };
                    const d = how === 'FWorkbook.onBeforeCommandExecute' ? api.getWorkbook(h.unitId).onBeforeCommandExecute(cb) : api.addEvent(api.Event.BeforeCommandExecute, cb);
                }
            });
            const B = joiner(doc());
            expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
            A.ed.flush();
            type(A, 4, 2, { v: 'typed' });
            B.ed.apply(A.ed.flush());
            type(A, 7, 7, { v: 'later' });
            B.ed.apply(A.ed.flush(true));
            expect(shots.map((x) => x.fired), 'the one-shot fired').toEqual(shots.map(() => 1));
            expect([modelCell(A, 4, 2), modelCell(B, 4, 2)], 'the edit reached the model and the peer').toEqual([{ v: 'typed', t: 1 }, { v: 'typed', t: 1 }]);
            expect(digestBook(readBook(A.ed.capture.h)), 'Univer holds the model').toBe(A.ed.digest());
            expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
            expect(await againstOracle(A, B)).toEqual([]);
        });
    }

    it('a host one-shot set up after the editor attached: capture is not skipped (control)', async () => {
        const A = joiner(doc());
        const st = oneShot(A.h, 'before', writesC5);
        type(A, 4, 2, { v: 'typed' });
        expect(A.ed.flush()).toHaveLength(1);
        expect([st.fired, modelCell(A, 4, 2)]).toEqual([1, { v: 'typed', t: 1 }]);
    });

    it('both before-listeners skipped (two host listeners go away at once), the report comes: the edit is marked from its parameters and sent', async () => {
        const shots: Array<{ fired: number }> = [];
        const A = joiner(doc(), {}, (h) => void shots.push(twoGone(h, 'before', writesC5)));
        const B = joiner(doc());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        type(A, 4, 2, { v: 'typed' });
        B.ed.apply(A.ed.flush());
        expect([shots[0]!.fired, modelCell(A, 4, 2), modelCell(B, 4, 2)]).toEqual([1, { v: 'typed', t: 1 }, { v: 'typed', t: 1 }]);
        expect(digestBook(readBook(A.ed.capture.h))).toBe(A.ed.digest());
    });

    it('both before-listeners skipped and one report listener skipped (a host listener in each list): the second report listener marks it, the edit is sent', async () => {
        const A = joiner(doc(), {}, (h) => {
            twoGone(h, 'before', writesC5);
            oneShot(h, 'collab', writesC5);
        });
        const B = joiner(doc());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        type(A, 4, 2, { v: 'typed' });
        B.ed.apply(A.ed.flush());
        expect([modelCell(A, 4, 2), modelCell(B, 4, 2)]).toEqual([{ v: 'typed', t: 1 }, { v: 'typed', t: 1 }]);
    });

    it('a structure mutation both before-listeners missed: the move is captured as a move', async () => {
        const B = joiner(doc());
        const C = joiner(doc(), {}, (h) => void twoGone(h, 'before', (i) => i.id === 'sheet.mutation.move-rows'));
        expect(await engineSettled([B.h, C.h], 4000)).toBe(true);
        mutate(C, 'sheet.mutation.move-rows', { subUnitId: 's1', sourceRange: range(0, 0, 0, 7), targetRange: range(4, 4, 0, 7) });
        const ops = C.ed.flush();
        B.ed.apply(ops);
        expect(digestBook(readBook(C.ed.capture.h)), 'Univer holds the model').toBe(C.ed.digest());
        expect(B.ed.digest()).toBe(C.ed.digest());
        expect(ops.map((o: Op) => o.t)).toContain('rows.move');
    });

    it('both before-listeners called for one execution (no host listener goes away): it is heard once, and the flush right after a mutation hands it over', async () => {
        // heard twice, a mutation capture has no rule for would leave a record waiting for a second report that never comes:
        // the next flush would hold back what is edited after it (a structure mutation heard twice is compared whole instead,
        // `gap`, and shows no difference)
        const C = joiner(doc());
        C.h.commands.registerCommand({ id: 'sheet.mutation.set-tab-color-unknown', type: 2, handler: () => true } as any);
        expect(await engineSettled([C.h], 4000)).toBe(true);
        mutate(C, 'sheet.mutation.move-rows', { subUnitId: 's1', sourceRange: range(0, 0, 0, 7), targetRange: range(4, 4, 0, 7) });
        mutate(C, 'sheet.mutation.set-tab-color-unknown', { subUnitId: 's1', x: 1 });
        expect(C.ed.flush().map((o: Op) => o.t)).toEqual(['rows.move', 'exclusive']);
        type(C, 4, 2, { v: 'next' });
        expect(JSON.stringify(C.ed.flush()), 'the edit after it').toContain('next');
    });

    it('reviewer A\'s N4 of round 4 without a later edit: a mutation registered after the later call was asked for, and cut off, is judged by a second later call; the next edit is handed over at once', async () => {
        // round 4's N4 with no edit after it (the reports awaited have a later call of their own, `armReports`, REQ-AD151):
        // the first mutation has no rule (exclusive) and brings nothing, the second (a row inserted) is registered after
        // the records' later call was asked for and cut off before it runs; unless `lapse` asks again, its record is
        // never judged and holds the next edit back from the flush right after it
        const A = joiner(doc());
        const X = 'sheet.mutation.set-tab-color-unknown';
        A.h.commands.registerCommand({ id: X, type: 2, handler: () => true } as any);
        expect(await engineSettled([A.h], 4000)).toBe(true);
        let cut = false;
        open.push(A.h.commands.beforeCommandExecuted((info) => {
            if (cut && info.id === 'sheet.mutation.insert-row') throw new Error('a listener after capture\'s threw');
        }));
        const r1 = A.h.commands.executeCommand(X, { unitId: A.h.unitId, subUnitId: 's1', x: 1 });
        cut = true;
        expect(() => mutate(A, 'sheet.mutation.insert-row', { subUnitId: 's1', range: range(5, 5, 0, 7) })).toThrow(/threw/);
        cut = false;
        await r1;
        await pause(50);
        expect(A.ed.flush().map((o: Op) => o.t), 'the first').toEqual(['exclusive']);
        // on another sheet: an edit of s1 would give the cut-off record up by itself (`gap`, REQ-AD71)
        type(A, 6, 0, { v: 'next' }, 's2');
        expect(JSON.stringify(A.ed.flush()), 'the edit after it, at once').toContain('next');
    });

    it('a mutation both before-listeners missed that cannot be marked after the fact: capture fails with its own reason (no rule)', async () => {
        const A = joiner(doc(), {}, (h) => void twoGone(h, 'before', (i) => i.id === 'sheet.mutation.set-tab-color-unknown'));
        // a mutation capture has no rule for, registered by the host (an application's own)
        A.h.commands.registerCommand({ id: 'sheet.mutation.set-tab-color-unknown', type: 2, handler: () => true } as any);
        type(A, 4, 2, { v: 'before it' });
        mutate(A, 'sheet.mutation.set-tab-color-unknown', { subUnitId: 's1', x: 1 });
        let err: unknown;
        try {
            A.ed.flush();
        } catch (e) {
            err = e;
        }
        expect([(err as AdapterError)?.code, /without calling capture's listener/.test(String((err as Error)?.message))]).toEqual(['capture-failed', true]);
        // what was edited before it goes with the failure (REQ-AD59)
        expect(JSON.stringify((err as AdapterError).captured)).toContain('before it');
    });

    it('a write into a member of a shared formula both before-listeners missed: capture fails, nothing silent', async () => {
        const book = doc({ 8: { 0: { f: '=B9+1', si: 'g1' }, 1: { v: 1, t: 2 } }, 9: { 0: { si: 'g1' }, 1: { v: 2, t: 2 } } });
        const A = joiner(book, {}, (h) => void twoGone(h, 'before', (i) => i.id === 'sheet.mutation.set-range-values' && i.params?.cellValue?.[9]?.[0]?.v === 5));
        expect(await engineSettled([A.h], 4000)).toBe(true);
        type(A, 9, 0, { v: 5 });
        expect(() => A.ed.flush()).toThrow(/without calling capture's listener/);
    });

    it('both report listeners skipped for an edit: its report is done late; a typed -0 is written back as 0', async () => {
        const A = joiner(doc(), {}, (h) => void twoGone(h, 'collab', (i) => i.id === 'sheet.mutation.set-range-values' && Object.is(i.params?.cellValue?.[4]?.[2]?.v, -0)));
        const B = joiner(doc());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        type(A, 4, 2, { v: -0, t: 2 });
        B.ed.apply(A.ed.flush());
        await pause(5);
        expect([modelCell(A, 4, 2), modelCell(B, 4, 2), Object.is(raw(A, 4, 2)?.v, -0)]).toEqual([{ v: 0, t: 2 }, { v: 0, t: 2 }, false]);
    });

    it('a host one-shot before capture\'s before-listeners and a host listener of onCommandExecuted that throws on the edit (its report cut off, ASM-AD1): the edit is sent', async () => {
        const A = joiner(doc(), {}, (h) => {
            oneShot(h, 'before', writesC5);
            h.commands.onCommandExecuted((info) => {
                if (writesC5(info)) throw new Error('a broken plugin');
            });
        });
        const B = joiner(doc());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect(() => type(A, 4, 2, { v: 'typed' })).toThrow(/broken plugin/);
        await pause(5);
        B.ed.apply(A.ed.flush());
        expect([modelCell(A, 4, 2), modelCell(B, 4, 2)]).toEqual([{ v: 'typed', t: 1 }, { v: 'typed', t: 1 }]);
    });

    it('LIM-AD45: both before-listeners skipped and the report cut off for one edit: capture never hears of it (the limit)', async () => {
        const A = joiner(doc(), {}, (h) => {
            twoGone(h, 'before', writesC5);
            h.commands.onCommandExecuted((info) => {
                if (writesC5(info)) throw new Error('a broken plugin');
            });
        });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect(() => type(A, 4, 2, { v: 'typed' })).toThrow(/broken plugin/);
        await pause(5);
        expect([A.ed.flush(), modelCell(A, 4, 2), raw(A, 4, 2)?.v]).toEqual([[], undefined, 'typed']);
    });

    it('both report listeners skipped for every calculation\'s start, the later call after the calculations\' ends (`later` 100 ms): each start reported late makes a run due, no false engine-stuck', async () => {
        const stuck: unknown[] = [];
        const A = joiner(doc(), { stuck: 300, onStuck: (e) => void stuck.push(e), later: (fn) => void setTimeout(fn, 100) }, (h) => {
            let n = 0;
            const again = (): void => {
                if (n++ > 8) return;
                const st = twoGone(h, 'collab', (i) => i.id === CALCULATION_START);
                const t = setInterval(() => {
                    if (st.fired) {
                        clearInterval(t);
                        again();
                    }
                }, 1);
                open.push({ dispose: () => clearInterval(t) });
            };
            again();
        });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        type(A, 0, 0, { v: 100 });
        A.ed.flush();
        expect(await engineSettled([A.h], 4000)).toBe(true);
        await pause(800);
        expect([stuck.length, A.ed.settled, shown(A, 0, 5)]).toEqual([0, true, 101]);
        expect(await againstOracle(A)).toEqual([]);
    });

    it('A\'s QA1: both before-listeners skipped for every calculation\'s start while a killing formula is typed: nothing depends on them, the engine keeps computing', async () => {
        // round 12 took the kept formulas off in the start's before-listener; now the engine's own read is wrapped (REQ-AD144)
        const A = joiner(doc(), { stuck: 300 }, (h) => {
            let n = 0;
            const again = (): void => {
                if (n++ > 8) return;
                const st = twoGone(h, 'before', (i) => i.id === CALCULATION_START);
                const t = setInterval(() => {
                    if (st.fired) {
                        clearInterval(t);
                        again();
                    }
                }, 1);
                open.push({ dispose: () => clearInterval(t) });
            };
            again();
        });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        type(A, 2, 3, { f: KEPT });
        A.ed.flush();
        await engineSettled([A.h], 1500);
        type(A, 0, 0, { v: 100 });
        A.ed.flush();
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect([shown(A, 0, 5), A.ed.capture.stable.stuck?.code ?? 'none', trigger(A)._executionInProgress]).toEqual([101, 'none', false]);
    });

    for (const which of [CALCULATION_START, CALCULATION_NOTIFICATION] as const) {
        it(`both report listeners skipped for ${which === CALCULATION_START ? 'a calculation\'s start' : 'a calculation\'s end'}: no false engine-stuck, the editor comes to rest on the stable result`, async () => {
            const stuck: unknown[] = [];
            const A = joiner(doc(), { stuck: 300, onStuck: (e) => void stuck.push(e) }, (h) => {
                // skips capture's report listeners for every start (or end) for a while, as pairs set up again and again would
                let n = 0;
                const again = (): void => {
                    if (n++ > 6) return;
                    const st = twoGone(h, 'collab', (i) => i.id === which && (which === CALCULATION_START || typeof i.params?.functionsExecutedState === 'number'));
                    const t = setInterval(() => {
                        if (st.fired) {
                            clearInterval(t);
                            again();
                        }
                    }, 1);
                    open.push({ dispose: () => clearInterval(t) });
                };
                again();
            });
            expect(await engineSettled([A.h], 4000)).toBe(true);
            type(A, 0, 0, { v: 100 });
            A.ed.flush();
            expect(await engineSettled([A.h], 4000)).toBe(true);
            await pause(800);
            expect([stuck.length, A.ed.settled, shown(A, 0, 5)]).toEqual([0, true, 101]);
            expect(await againstOracle(A)).toEqual([]);
        });
    }
});

describe('R13A-A3: the end settles completely, its own repair writes included [REQ-AD139, REQ-AD152, ASM-AD105, LIM-AD42, LIM-163]', () => {
    type Scene = (s: Side) => void;
    // `pre`: the host's own set-up before the editor attaches
    const renames = (i: { id: string; params?: any }) => i.id === 'sheet.mutation.set-worksheet-name' && i.params?.subUnitId === 's2' && (i.params.name === '' || i.params.name === 'tab1');
    const scenes: Array<[string, Scene, ((h: Headless) => void)?]> = [
        ['a row count shrunk with a value beyond it (dropBeyond)', (s) => mutate(s, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 8 })],
        ['two merges that overlap (reconcileMerges)', (s) => mutate(s, 'sheet.mutation.add-worksheet-merge', { subUnitId: 's1', ranges: [range(6, 7, 0, 1), range(7, 8, 1, 2)] })],
        ['a sheet the order no longer lists, the report of the mutation cut off (listUnlisted)', (s) => {
            // as r4's wrongOrder: splice(1, 1) takes s2 out and s1 goes in at 2, listed twice; the order is [s1, s3] and s2 is
            // held. Its report is skipped (`pre`), so no settle lists s2 before the end does
            mutate(s, 'sheet.mutation.insert-sheet', { index: 2, sheet: mergeWorksheetSnapshotWithDefault({ id: 's3', name: 'Tab3', rowCount: 4, columnCount: 4 }) });
            mutate(s, 'sheet.mutation.set-worksheet-order', { subUnitId: 's1', fromOrder: 1, toOrder: 2 });
            const book = s.h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === s.h.unitId);
            expect([book.getSheetOrders().includes('s2'), !!sheetOf(s, 's2')], 's2 is held but not listed').toEqual([false, true]);
        }, (h) => void twoGone(h, 'collab', (i) => i.id === 'sheet.mutation.set-worksheet-order' && i.params?.subUnitId === 's1' && i.params?.fromOrder === 1)],
        ['every sheet hidden (shown again)', (s) => {
            // the state a listener's throw leaves (R2A-3): Univer's own controller throws after the last sheet is hidden
            mutate(s, 'sheet.mutation.set-worksheet-hidden', { subUnitId: 's2', hidden: 1 });
            expect(() => mutate(s, 'sheet.mutation.set-worksheet-hidden', { subUnitId: 's1', hidden: 1 })).toThrow(/next unhidden sheet/);
            expect(sheetOf(s, 's1').isSheetHidden()).toBeTruthy();
        }],
        // the report of a rename settles the sheet list at once (SHEET_LIST), so these two cut it off for the end to see the state
        ['a sheet name the model does not read, the report of the rename cut off (renamed, made free)', (s) => {
            // s1 holds the name the model reads '' as (DEFAULT_SHEET_NAME): s2 takes the counter's next one
            mutate(s, 'sheet.mutation.set-worksheet-name', { subUnitId: 's1', name: DEFAULT_SHEET_NAME });
            mutate(s, 'sheet.mutation.set-worksheet-name', { subUnitId: 's2', name: '' });
            expect(sheetOf(s, 's2').getName(), 'not renamed before the end').toBe('');
        }, (h) => void twoGone(h, 'collab', renames)],
        ['two sheets with one name, the report of the rename cut off (renamed)', (s) => {
            mutate(s, 'sheet.mutation.set-worksheet-name', { subUnitId: 's2', name: 'tab1' });
            expect(sheetOf(s, 's2').getName(), 'not renamed before the end').toBe('tab1');
        }, (h) => void twoGone(h, 'collab', renames)],
        ['a sheet inserted with a cell beyond its rows (dropBeyond of the new sheet)', (s) => mutate(s, 'sheet.mutation.insert-sheet', { index: 2, sheet: mergeWorksheetSnapshotWithDefault({ id: 's3', name: 'Tab3', rowCount: 4, columnCount: 4, cellData: { 1: { 1: { v: 3, t: 2 } }, 6: { 0: { v: 1, t: 2 } } } }) })],
        ['a write beyond the counts (dropBeyond of what a command wrote there)', (s) => mutate(s, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 15: { 0: { v: 'beyond', t: 1 } } } })],
        ['a sheet inserted with merges that overlap (reconcileMerges of the new sheet)', (s) => mutate(s, 'sheet.mutation.insert-sheet', { index: 2, sheet: mergeWorksheetSnapshotWithDefault({ id: 's3', name: 'Tab3', rowCount: 6, columnCount: 4, mergeData: [range(0, 1, 0, 1), range(1, 2, 1, 2)] }) })],
    ];
    const ends: Array<[string, (s: Side) => void]> = [
        ['dispose', (s) => s.ed.dispose()],
        ['disposeUnit', (s) => s.h.instances.disposeUnit(s.h.unitId)],
        ['univer.dispose', (s) => s.h.univer.dispose()],
    ];
    for (const [what, scene, pre] of scenes) {
        for (const [end, run] of ends) {
            it(`${what}, then ${end}: the end hands over what a flush would have, the edit of B2 included`, async () => {
                const base = doc({ 9: { 0: { v: 'far', t: 1 } } });
                const twin = joiner(base, {}, pre);
                const A = joiner(base, {}, pre);
                const before = cloneBook(A.ed.model);
                // the load's own asynchronous executions done: a mutation executed while one is in flight takes its id as
                // `trigger` (Univer's `_attachMutationTrigger`), and a rename with a trigger is refused (REQ-AD101)
                await engineSettled([twin.h, A.h], 4000);
                await pause(50);
                for (const s of [twin, A]) {
                    type(s, 1, 1, { v: 'typed' });
                    scene(s);
                }
                const control = twin.ed.flush(true);
                run(A);
                const over = A.ed.ended;
                expect(over?.code).toBe(end === 'dispose' ? 'disposed' : end === 'disposeUnit' ? 'workbook-disposed' : 'univer-disposed');
                const replay = cloneBook(before);
                for (const op of over!.captured ?? []) applyOp(replay, op);
                expect(replay.sheets.get('s1')?.cells.get(1)?.get(1)?.c, 'B2 handed over').toEqual({ v: 'typed', t: 1 });
                expect(digestBook(replay), 'what the end handed over replays to what a flush gave').toBe(twin.ed.digest());
                expect(control.length, 'the flush gave the edit and the scene').toBeGreaterThan(0);
                // the end's repairs were written where the workbook could take them: Univer holds what was handed over
                if (end === 'dispose') expect(digestBook(readBook(A.ed.capture.h)), 'Univer holds what the end handed over').toBe(twin.ed.digest());
            });
        }
    }
});

/** `fn` in the turn of the next calculation start (a host listener of the start, a microtask later), and what the host saw of D3 there. */
function inStartTurn(s: Side, fn: () => unknown): { ran: boolean; seen?: string; error?: unknown } {
    const st: { ran: boolean; seen?: string; error?: unknown } = { ran: false };
    open.push(s.h.commands.beforeCommandExecuted((info) => {
        if (info.id !== CALCULATION_START || st.ran) return;
        st.ran = true;
        queueMicrotask(() => {
            st.seen = String(raw(s, 2, 3)?.f ?? '-');
            try {
                const r = fn();
                if (r instanceof Promise) r.catch((e) => void (st.error = e));
            } catch (e) {
                st.error = e;
            }
        });
    }));
    return st;
}

describe('R13A-A4: in the turn of a calculation start no command reads a kept cell as empty [REQ-AD148, REQ-AD144, ASM-AD102, LIM-AD43, LIM-164]', () => {
    interface Case {
        what: string;
        run: (s: Side) => unknown;
        /** what the author's model and the peer's model must hold afterwards */
        check: (s: Side) => unknown;
        want: unknown;
    }
    const D = (s: Side, r: number, c: number, sheet = 's1') => (modelCell(s, r, c, sheet) as { f?: string } | undefined)?.f ?? '-';
    const cases: Case[] = [
        { what: 'CopySheetCommand', run: (s) => s.h.commands.executeCommand(CopySheetCommand.id, { unitId: s.h.unitId, subUnitId: 's1' }), check: (s) => [...s.ed.model.sheets.values()].map((sh) => (sh.cells.get(2)?.get(3)?.c as { f?: string } | undefined)?.f ?? '-').filter((f) => f !== '-').length, want: 2 },
        { what: 'an overwrite, then undo', run: async (s) => {
            type(s, 2, 3, { v: 7, t: 2 });
            await s.h.commands.executeCommand('univer.command.undo');
        }, check: (s) => D(s, 2, 3), want: KEPT },
        { what: 'an overwrite, undo, then redo', run: async (s) => {
            type(s, 2, 3, { v: 7, t: 2 });
            await s.h.commands.executeCommand('univer.command.undo');
            await s.h.commands.executeCommand('univer.command.redo');
            await s.h.commands.executeCommand('univer.command.undo');
        }, check: (s) => D(s, 2, 3), want: KEPT },
        { what: 'cut and paste (MoveRangeCommand)', run: (s) => s.h.commands.executeCommand(MoveRangeCommand.id, { fromRange: at(2, 3), toRange: at(4, 4) }), check: (s) => [D(s, 2, 3), D(s, 4, 4)], want: ['-', KEPT] },
        { what: 'copy and paste (the host reads the cell and writes it elsewhere)', run: (s) => type(s, 4, 4, { f: raw(s, 2, 3)?.f }), check: (s) => D(s, 4, 4), want: KEPT },
        { what: 'autofill down', run: (s) => s.h.commands.executeCommand('sheet.command.auto-fill', { unitId: s.h.unitId, subUnitId: 's1', sourceRange: at(2, 3), targetRange: range(2, 4, 3, 3), applyType: 'COPY' }), check: (s) => [D(s, 3, 3), D(s, 4, 4)], want: ['=LOOKUP(2,A2:A7,5)', '-'] },
        { what: 'sort (ReorderRangeCommand)', run: (s) => s.h.commands.executeCommand(ReorderRangeCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: range(2, 3, 3, 3), order: { 2: 3, 3: 2 } }), check: (s) => D(s, 3, 3), want: '=LOOKUP(2,A2:A7,5)' },
        { what: 'a row inserted above the kept cell', run: (s) => s.h.commands.executeCommand(InsertRowCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: range(0, 0, 0, 7), direction: 0 }), check: (s) => D(s, 3, 3), want: '=LOOKUP(2,A2:A7,5)' },
        { what: 'a row removed above the kept cell', run: (s) => s.h.commands.executeCommand(RemoveRowCommand.id, { range: range(1, 1, 0, 7) }), check: (s) => D(s, 1, 3), want: '=LOOKUP(2,A1:A5,5)' },
        { what: 'a column inserted before the kept cell', run: (s) => s.h.commands.executeCommand(InsertColCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: range(0, 11, 0, 0), direction: 3 }), check: (s) => D(s, 2, 4), want: '=LOOKUP(2,B1:B6,5)' },
        { what: 'a column removed before the kept cell', run: (s) => s.h.commands.executeCommand(RemoveColCommand.id, { range: range(0, 11, 2, 2) }), check: (s) => D(s, 2, 2), want: KEPT },
    ];
    for (const c of cases) {
        for (const inTurn of [false, true]) {
            it(`${c.what}${inTurn ? ' in the turn' : ' (control, outside the turn)'}: the kept formula is where the command puts it, at the author and the peer`, async () => {
                const A = joiner(doc({ 2: { 3: { f: KEPT } } }));
                const B = joiner(doc({ 2: { 3: { f: KEPT } } }));
                expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
                // a selection for the commands that act on it
                if (inTurn) {
                    const turn = inStartTurn(A, () => c.run(A));
                    type(A, 11, 7, { v: 1, t: 2 });
                    await pause(50);
                    expect([turn.ran, turn.seen, turn.error], 'the turn came; the host saw the formula in it').toEqual([true, KEPT, undefined]);
                } else await c.run(A);
                await pause(20);
                B.ed.apply(A.ed.flush());
                expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
                expect([c.check(A), c.check(B)]).toEqual([c.want, c.want]);
                expect([trigger(A)._executionInProgress, trigger(B)._executionInProgress], 'no engine stopped').toEqual([false, false]);
            });
        }
    }
});

describe('the engine\'s own read, and only it, misses the kept formulas [ASM-AD102, REQ-AD154, REQ-AD148, LIM-AD47, LIM-179]', () => {
    it('a read of the formulas by anyone but the engine inside the calculation\'s synchronous part (a host listener of its first notification) sees the kept formula; the engine stays alive', async () => {
        const A = joiner(doc({ 2: { 3: { f: KEPT } } }), { stuck: 300 });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        const formulas = A.h.univer.__getInjector().get(FormulaDataModel);
        const seen: Array<[boolean, string]> = [];
        let after = true;
        // after the engine's `_calculate` returned its synchronous part (the engine's listener comes before this one)
        open.push(A.h.commands.onCommandExecuted((info) => {
            if (info.id === CALCULATION_START) after = true;
        }));
        open.push(A.h.commands.beforeCommandExecuted((info) => {
            if (info.id === CALCULATION_START) after = false;
            if (info.id !== CALCULATION_NOTIFICATION || seen.length) return;
            const f = (formulas.getFormulaData() as any)?.[A.h.unitId]?.s1?.[2]?.[3]?.f;
            seen.push([!after, String(f ?? '-')]);
        }));
        type(A, 0, 0, { v: 100, t: 2 });
        A.ed.flush();
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect(seen, 'inside the synchronous part of the calculation, the formula is there').toEqual([[true, KEPT]]);
        expect([shown(A, 0, 5), shown(A, 2, 3), A.ed.capture.stable.stuck?.code ?? 'none', trigger(A)._executionInProgress]).toEqual([101, null, 'none', false]);
    });
});

describe('REQ-AD154: the host gives the engine\'s reads, to `UniverEditor.of` too [REQ-AD54, ASM-AD102, LIM-AD47, LIM-179]', () => {
    // the adapters import only Univer's core and sheets (ENG-2): the host takes the two objects from the injector
    for (const given of [true, false]) {
        it(`a killing formula typed into a Univer whose editor \`of\` made ${given ? 'with' : 'without (LIM-AD47 (2))'} \`engine\`: ${given ? 'the engine keeps computing' : 'the engine stops, and it is reported'}`, async () => {
            const h = headless(placeholder(), { formula: true });
            open.push(h);
            const stuck: unknown[] = [];
            const engine = given ? engineReadsOf(h.univer.__getInjector()) : undefined;
            expect(given ? engine !== undefined : true).toBe(true);
            const ed = UniverEditor.of(h.univer, h.unitId, { undo: 'any', stuck: 300, onStuck: (e) => void stuck.push(e), engine });
            open.push(ed);
            ed.load(cloneBook(doc()));
            const A: Side = { h, ed };
            expect(await engineSettled([h], 4000)).toBe(true);
            type(A, 2, 3, { f: KEPT });
            ed.flush();
            await engineSettled([h], 1500);
            type(A, 0, 0, { v: 100, t: 2 });
            try {
                ed.flush();
            } catch {
                // the stuck engine is capture's failure (REQ-AD145): the case without `engine`
            }
            await engineSettled([h], 3000);
            if (given) expect([shown(A, 0, 5), ed.capture.stable.stuck?.code ?? 'none', trigger(A)._executionInProgress, stuck.length]).toEqual([101, 'none', false, 0]);
            else expect([ed.capture.stable.stuck?.code, trigger(A)._executionInProgress, stuck.length]).toEqual(['engine-stuck', true, 1]);
        });
    }
});

describe('R13A-A1: killing reads names and references as the engine does [REQ-AD144, REQ-AD142, ASM-AD103, ASM-AD95]', () => {
    const sheets = heldSheets(['Tab1', 'Tab2']);
    // reviewer A's 13 (s01) and more spellings of the same kind (the author's generated scan, s02)
    const KILLING = [
        '=ſwitch()', '=swıtch()', '=SWITCH ()', '=SWITCH　()', '=SWITCH ()', '=SWITCH﻿()', '=LOOKUP (2,A1:A6,5)', '=LOOKUP　(2,A1:A6,5)',
        '=DROP ("","")', '=TRANSPOSE(INDIRECT ("Nope!A1:A3"))', '=_xlfn.SWITCH ()', '=LOOKUP(2,+A1:A6,5)', '=LOOKUP(2,A1 : A6,5)',
        '=LOOKUP(2,++A1:A6,5)', '=LOOKUP(2,(+A1:A6),5)', '=LOOKUP(2,A1 :　A6,5)', '=LOOKUP(2, A1:A6,5)', '=TRANSPOSE(ındırect("Nope!A1:A3"))',
        '=LOOKUP(2,(A1:A6),5)', '=SUM(Nope!A1 : A3)',
    ];
    const NOT = ['=LOOKUP(2,A1:A6,B1:B6)', '=LOOKUP(2,A1:A6,B1 : B6)', '=LOOKUP(2,A1:A6,+B1:B6)', '=LOOKUP(2,A1:A6, B1:B6)', '=LOOKUP(2,-A1:A6,5)', '=SWITCH(1,1,2)', '=LOOKUP(2,{1,2,3},5)'];
    it('every spelling of the shapes the engine stops on is kept; the others are not', () => {
        expect(KILLING.filter((f) => !killing(f, sheets)), 'kept').toEqual([]);
        expect(NOT.filter((f) => killing(f, sheets)), 'not kept').toEqual([]);
    });

    for (const f of ['=LOOKUP(2,A1 : A6,5)', '=LOOKUP(2,+A1:A6,5)', '=ſwitch()', '=SWITCH ()', '=LOOKUP(2,(A1:A6),5)']) {
        it(`${JSON.stringify(f)} typed at one client: no engine of the document stops; both compute a later edit`, async () => {
            rejections.length = 0;
            const A = joiner(doc(), { stuck: 300 });
            const B = joiner(doc(), { stuck: 300 });
            expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
            type(A, 2, 3, { f });
            B.ed.apply(A.ed.flush());
            await engineSettled([A.h, B.h], 1500);
            type(A, 0, 0, { v: 100, t: 2 });
            B.ed.apply(A.ed.flush());
            expect(await engineSettled([A.h, B.h], 3000)).toBe(true);
            expect([shown(A, 0, 5), shown(B, 0, 5), A.ed.capture.stable.stuck?.code ?? 'none', B.ed.capture.stable.stuck?.code ?? 'none']).toEqual([101, 101, 'none', 'none']);
        });
    }
});

describe('R13A-A5: a creator whose Univer computed before the editor attached; a replaced Univer recovers [REQ-AD85, REQ-AD145, REQ-AD153, REQ-AD54, LIM-AD44, LIM-165]', () => {
    for (const gap of [0, 100]) {
        it(`attach ${gap} ms after the Univer was made: ${gap ? 'the dead engine is reported (engine-stuck), and a new Univer for the document computes' : 'nothing is stuck (control)'}`, async () => {
            const book = doc({ 2: { 3: { f: KEPT } } });
            const stuck: AdapterError[] = [];
            const h = headless(book, { formula: true });
            open.push(h);
            if (gap) await pause(gap);
            const ed = new UniverEditor(h, { undo: 'any', stuck: 300, onStuck: (e) => void stuck.push(e) });
            open.push(ed);
            ed.load(readBook(h));
            const A: Side = { h, ed };
            await engineSettled([h], 2500);
            type(A, 0, 0, { v: 100, t: 2 });
            let code = 'none';
            const sent: Op[] = [];
            try {
                sent.push(...A.ed.flush());
            } catch (e) {
                code = (e as AdapterError).code;
            }
            await pause(gap ? 1200 : 300);
            try {
                sent.push(...A.ed.flush());
            } catch (e) {
                code = (e as AdapterError).code;
            }
            if (!gap) {
                expect([code, stuck.length, shown(A, 0, 5)]).toEqual(['none', 0, 101]);
                return;
            }
            // round 13 (R13A-B4): the verdict does not fail capture; the edit is handed out as usual
            expect([code, stuck.map((e) => e.code), JSON.stringify(sent).includes('"v":100')], 'reported, the edit handed out').toEqual(['none', ['engine-stuck'], true]);
            // the host replaces the Univer (§4): a new one, the editor attached in the task that makes it, the document loaded
            const model = cloneBook(A.ed.model);
            A.ed.dispose();
            h.dispose();
            const C = joiner(model, { stuck: 300 });
            expect(await engineSettled([C.h], 4000)).toBe(true);
            // the model the new Univer is loaded from holds the edit (handed out by the flush, sent by a session)
            expect(modelCell(C, 0, 0)?.v).toBe(100);
            await pause(400);
            expect([shown(C, 0, 5), C.ed.capture.stable.stuck?.code ?? 'none', trigger(C)._executionInProgress]).toEqual([101, 'none', false]);
        });
    }
});

describe('R13A-A6: a stopped editor that a subscriber takes again is settled [REQ-AD147, REQ-AD131, REQ-AD116]', () => {
    it('stopped (another workbook), parked, a subscriber again, the Univer quiet: settled', async () => {
        const A = joiner(doc());
        const off = A.ed.onDirty(() => {});
        expect(await engineSettled([A.h], 4000)).toBe(true);
        A.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: 'other', sheets: {} } as never);
        expect(() => A.ed.flush()).toThrow(/another workbook|shared/);
        off();
        await pause(300);
        const off2 = A.ed.onDirty(() => {});
        open.push({ dispose: off2 });
        await pause(1000);
        expect(A.ed.settled).toBe(true);
    });
});

describe('R13A-A7: the killers of reviewer A\'s surviving mutants M2, M4, M9 [LIM-AD43, REQ-AD149, REQ-AD144]', () => {
    it('M2: a computed formula that becomes kept by a rename shows no value, and its reader reads an empty cell, on both clients', async () => {
        const extra = { 2: { 3: { f: '=SUM(INDIRECT("Tab2!A1:A2"))' }, 4: { f: '=D3+1' } } };
        const A = joiner(doc(extra));
        const B = joiner(doc(extra));
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([shown(A, 2, 3), shown(A, 2, 4)]).toEqual([3, 4]);
        expect(await A.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: A.h.unitId, subUnitId: 's2', name: 'Tab9' })).toBe(true);
        B.ed.apply(A.ed.flush());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        expect([shown(A, 2, 3), shown(A, 2, 4), shown(B, 2, 3), shown(B, 2, 4)]).toEqual([null, 1, null, 1]);
    });

    it('M4: the mutation with a row that is undefined is refused; the engine computes the next edit', async () => {
        const refused: string[] = [];
        const A = joiner(doc(), { onRefused: (r) => void refused.push(r.reason) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        try {
            A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 3: undefined } });
        } catch {
            // the refusal's exception
        }
        await pause(0);
        type(A, 0, 0, { v: 100, t: 2 });
        expect(await engineSettled([A.h], 3000)).toBe(true);
        expect([refused, shown(A, 0, 5)]).toEqual([['cell values must be rows of cells by row index'], 101]);
    });

    it('M9: LOOKUP with the lookup vector in parentheses is kept; both clients compute a later edit', async () => {
        const A = joiner(doc());
        const B = joiner(doc());
        expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
        type(A, 2, 3, { f: '=LOOKUP(2,(A1:A6),5)' });
        B.ed.apply(A.ed.flush());
        await engineSettled([A.h, B.h], 1500);
        type(A, 0, 0, { v: 100, t: 2 });
        B.ed.apply(A.ed.flush());
        expect(await engineSettled([A.h, B.h], 3000)).toBe(true);
        expect([shown(A, 0, 5), shown(B, 0, 5)]).toEqual([101, 101]);
    });
});

describe('A\'s QA2: matrices Univer\'s dirty-range controller throws on, in move-range too, are refused [REQ-AD149, ASM-AD101, LIM-AD44]', () => {
    const broken: Array<[string, unknown]> = [
        ['a row that is null', { 7: null }],
        ['a row that is undefined', { 7: undefined }],
        ['a row key that is no number', { ref: { 0: { v: 1, t: 2 } } }],
        ['a row key that spells a number another way ("01")', { '01': { 0: { v: 1, t: 2 } } }],
        ['an array with a null row', [null]],
    ];
    const params = (h: Headless, side: 'from' | 'to', matrix: unknown) => {
        const p: Record<string, unknown> = { unitId: h.unitId, from: { subUnitId: 's1', value: { 9: { 0: { v: 'x', t: 1 } } } }, to: { subUnitId: 's1', value: { 9: { 1: { v: 'y', t: 1 } } } } };
        p[side] = { subUnitId: 's1', value: matrix };
        return p;
    };
    for (const side of ['from', 'to'] as const) {
        for (const [what, matrix] of broken) {
            it(`move-range with ${what} in ${side}.value: refused, nothing captured; both clients compute a later edit`, async () => {
                const refused: string[] = [];
                const A = joiner(doc(), { onRefused: (r) => void refused.push(r.reason) });
                const B = joiner(doc());
                expect(await engineSettled([A.h, B.h], 4000)).toBe(true);
                expect(A.h.commands.syncExecuteCommand('sheet.mutation.move-range', params(A.h, side, matrix))).toBe(false);
                expect(A.ed.flush()).toEqual([]);
                await pause(0);
                type(A, 0, 0, { v: 100, t: 2 });
                B.ed.apply(A.ed.flush());
                expect(await engineSettled([A.h, B.h], 3000)).toBe(true);
                expect([refused, shown(A, 0, 5), shown(B, 0, 5), trigger(A)._executionInProgress]).toEqual([['cell values must be rows of cells by row index'], 101, 101, false]);
            });
        }
    }

    it('move-range with a negative row key (control): not refused, the engine computes', async () => {
        const refused: string[] = [];
        const A = joiner(doc(), { onRefused: (r) => void refused.push(r.reason) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect(A.h.commands.syncExecuteCommand('sheet.mutation.move-range', params(A.h, 'to', { '-1': { 0: { v: 1, t: 2 } } }))).toBe(true);
        A.ed.flush();
        type(A, 0, 0, { v: 100, t: 2 });
        A.ed.flush();
        expect(await engineSettled([A.h], 3000)).toBe(true);
        expect([refused, shown(A, 0, 5)]).toEqual([[], 101]);
    });

    for (const [what, cellValue] of [['a row key that spells a number another way ("01")', { '01': { 0: { v: 1, t: 2 } } }], ['an array with a null row', [null]]] as const) {
        it(`set-range-values with ${what}: refused; the engine computes a later edit`, async () => {
            const refused: string[] = [];
            const A = joiner(doc(), { onRefused: (r) => void refused.push(r.reason) });
            expect(await engineSettled([A.h], 4000)).toBe(true);
            expect(A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue })).toBe(false);
            await pause(0);
            type(A, 0, 0, { v: 100, t: 2 });
            A.ed.flush();
            expect(await engineSettled([A.h], 3000)).toBe(true);
            expect([refused, shown(A, 0, 5)]).toEqual([['cell values must be rows of cells by row index'], 101]);
        });
    }
});
