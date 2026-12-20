/**
 * Round 11 of the Univer adapters (04 §2.9, §4; the triage record `2026-12-11-r11-triage-adapters`): one Univer per
 * document, enforced (R11A-A4, R11A-A1; REQ-AD131); what the host keeps the same on every client (R11A-A2, R11A-B3;
 * REQ-AD132); what the engine does not follow (R11A-B4, R11A-A3, R11A-B2; REQ-AD133, REQ-AD134); the quiet time
 * (R11A-B6, REQ-AD135); the cost of a `ref` (R11A-A6, REQ-AD136); a run from no state (A's RB9, REQ-AD137); the cells a
 * volatile value reaches (R11A-A5, R11A-B1). Each test of a finding was written to fail on the code of round 11 as
 * reviewed (`UC_ORIG=client`, the fix's own config); the failing lines are quoted in the record.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ResyncInfo } from '../src/index';
import type { Headless } from '../../testkit/src/headless';
import type { StableHost } from '../src/univer/stable';
import type { Write } from '../../testkit/src/stable-shapes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseDataModel, IUniverInstanceService, LocaleType, UniverInstanceType } from '@univerjs/core';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { InsertRowCommand, RemoveRowCommand, RemoveSheetCommand, SetRangeValuesCommand, SetStyleCommand, SetWorkbookNameCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { bookFromJson, cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { AdapterError, readBook, Session, UniverEditor } from '../src/index';
import { engineSettled, headless, workbookData } from '../../testkit/src/headless';
import { initialBook } from '../../testkit/src/engine-sim';
import { FakeClock, Net } from '../../testkit/src/net';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { bringsRuns, needsRuns, reseedRefs, Stable } from '../src/univer/stable';
import { calculateAll, SET_ARRAYS, TRIGGER_CALCULATION } from '../src/univer/engine';
import { sharesRuntime } from '../src/univer/runtime';
import { seeded } from '../../testkit/src/rng';
import { modelOf, randomWrites, SHAPES } from '../../testkit/src/stable-shapes';
import { VOLATILE, volatileReach } from '../../testkit/src/volatile';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // a Univer disposed with the test's own
        }
    }
});

const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const rows = (r0: number, r1: number) => ({ startRow: r0, endRow: r1, startColumn: 0, endColumn: 5, rangeType: 1 });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function placeholder() {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

interface Side {
    h: Headless;
    ed: UniverEditor;
}

/** A client that holds `doc`: a placeholder Univer with an editor, loaded (07's join path). */
function joiner(doc = initialBook()): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(doc));
    return { h, ed };
}

/** B of reviewer A's p05: `initialBook` named Other, with A's sheet ids (two documents made from one template). */
function bookB() {
    const b = initialBook();
    b.props.name = 'Other';
    return b;
}

/** Another workbook `unitId` made in the Univer of `h` (no editor: it would not attach). */
function another(h: Headless, unitId = 'wbB', doc = bookB()): void {
    h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, structuredClone(workbookData(doc, unitId)) as never);
}

/** What `fn` throws (fails the test when it throws nothing). */
function thrown(fn: () => unknown): AdapterError {
    try {
        fn();
    } catch (e) {
        return e as AdapterError;
    }
    throw new Error('nothing was thrown');
}

const formulaAt = (h: Headless, sheet: string, r: number, c: number): unknown => (h.instances.getUnit<any>(h.unitId).getSheetBySheetId(sheet)?.getCellRaw(r, c) as { f?: unknown } | undefined)?.f;

describe('R11A-A4 / R11A-A1: one Univer per document, enforced [REQ-AD131, ASM-AD79, ASM-AD80, ASM-AD81, LIM-AD39, LIM-145]', () => {
    it('the editor will not attach to a Univer that holds another workbook (made by new or by `of`), and attaches to one that holds its own alone', () => {
        const h = headless(initialBook(), { formula: true });
        open.push(h);
        another(h);
        const e1 = thrown(() => new UniverEditor(h, { undo: 'never' }));
        expect([e1 instanceof AdapterError, e1.code, e1.detail], String(e1)).toEqual([true, 'shared-univer', { unitId: 'wb', other: 'wbB' }]);
        expect(e1.message).toContain('one Univer per document');
        const e2 = thrown(() => UniverEditor.of(h.univer, 'wb', { undo: 'never' }));
        expect(e2.code).toBe('shared-univer');
        // nothing of the refused editor listens: a command of the workbook runs as in a Univer without one
        expect(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 7 } })).toBe(true);
        const alone = headless(initialBook(), { formula: true });
        open.push(alone);
        const ed = new UniverEditor(alone, { undo: 'never' });
        open.push(ed);
        expect(ed.flush()).toEqual([]);
    });

    it('a base (the other unit type formulas reach) counts as another workbook', () => {
        const h = headless(initialBook(), { formula: true });
        open.push(h);
        const instances = h.univer.__getInjector().get(IUniverInstanceService);
        open.push(instances.registerCtorForType(UniverInstanceType.UNIVER_BASE, BaseDataModel as never));
        h.univer.createUnit(UniverInstanceType.UNIVER_BASE, { id: 'base1', name: 'Base', tables: {} } as never);
        expect(thrown(() => new UniverEditor(h, { undo: 'never' })).code).toBe('shared-univer');
    });

    // reviewer A's p05: B's structure commands rewrite A's formulas by sheet id; A's editor must capture none of it
    for (const what of ['remove a row', 'insert a row', 'rename a sheet', 'remove a sheet'] as const) {
        it(`a workbook with A's sheet ids comes into A's Univer, then its user's commands (${what}): A's editor stops at once and captures nothing of it`, async () => {
            const a = joiner();
            expect(await engineSettled([a.h])).toBe(true);
            const before = digestBook(a.ed.model);
            another(a.h);
            const stop = thrown(() => a.ed.flush());
            expect([stop.code, stop.captured], String(stop)).toEqual(['shared-univer', []]);
            a.h.instances.focusUnit('wbB');
            const ok = what === 'remove a row'
                ? await a.h.commands.executeCommand(RemoveRowCommand.id, { unitId: 'wbB', subUnitId: 's1', range: rows(1, 1) })
                : what === 'insert a row'
                    ? await a.h.commands.executeCommand(InsertRowCommand.id, { unitId: 'wbB', subUnitId: 's1', range: rows(1, 1), direction: 0 })
                    : what === 'rename a sheet'
                        ? await a.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wbB', subUnitId: 's3', name: 'Renamed' })
                        : await a.h.commands.executeCommand(RemoveSheetCommand.id, { unitId: 'wbB', subUnitId: 's3' });
            expect(ok).toBe(true);
            // Univer rewrote A's formulas (reviewer A's finding, in Univer itself): the editor sent none of it
            const rewritten = [formulaAt(a.h, 's2', 5, 0), formulaAt(a.h, 's2', 5, 1)];
            expect(rewritten, 'Univer did rewrite A (the shape is live)').not.toEqual(["=SUM('Tab1'!A1:B3)", "='Tab3'!B2*2"]);
            const again = thrown(() => a.ed.flush());
            expect(again, 'the same failure, every flush').toBe(stop);
            expect(again.captured).toEqual([]);
            expect(digestBook(a.ed.model), 'the model is as before').toBe(before);
            expect(thrown(() => a.ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } } as Op])).code).toBe('shared-univer');
            expect(thrown(() => a.ed.load(initialBook())).code).toBe('shared-univer');
            expect(a.ed.settled, 'nothing due or running').toBe(true);
        });
    }

    it('reviewer A\'s p11 (ii): workbook B renamed by its command in a Univer that holds A, whose formula names B: A sends nothing', async () => {
        const A = modelOf([['s1', 6, 0, { f: '=[Other]Tab1!A1*10' }]]);
        const a = joiner(A);
        expect(await engineSettled([a.h])).toBe(true);
        another(a.h);
        a.h.instances.focusUnit('wbB');
        expect(await a.h.commands.executeCommand(SetWorkbookNameCommand.id, { unitId: 'wbB', name: 'Renamed' })).toBe(true);
        expect(formulaAt(a.h, 's1', 6, 0), 'Univer rewrote A\'s qualifier').toBe('=[Renamed]Tab1!A1*10');
        const stop = thrown(() => a.ed.flush());
        expect([stop.code, stop.captured]).toEqual(['shared-univer', []]);
    });

    it('edits made before the other workbook came are settled at the stop and handed over in `captured`, never sent; nothing after it', async () => {
        const a = joiner();
        expect(await engineSettled([a.h])).toBe(true);
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 'before' } });
        another(a.h);
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(7, 0), value: { v: 'after' } });
        const stop = thrown(() => a.ed.flush());
        expect(stop.code).toBe('shared-univer');
        expect(stop.captured).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 6: { 0: { c: { v: 'before', t: 1 } } } } }]);
    });

    it('a run going on when the other workbook comes gives back what it took, and none follows; the editor is settled', async () => {
        // a workbook with an array: an edit makes a run due (REQ-AD122); the stop comes between the run's start and its pass
        const A = modelOf([['s1', 5, 4, { f: '=SEQUENCE(2,2)' }], ['s1', 7, 0, { f: '=A1*2' }]]);
        const a = joiner(A);
        expect(await engineSettled([a.h])).toBe(true);
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 21 } });
        a.ed.flush();
        const stable = a.ed.capture.stable as unknown as { run?: { pass: number; started: boolean } };
        for (let i = 0; i < 2000 && !stable.run; i++) await pause(1);
        expect(stable.run?.pass, 'the run\'s first pass goes on').toBe(1);
        expect(a.h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(7, 0)?.v, 'the run took the results away').toBeUndefined();
        const done = a.ed.capture.stable.done.length;
        another(a.h);
        expect(a.h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(7, 0)?.v, 'given back at the stop').toBe(42);
        expect(a.ed.settled).toBe(true);
        await pause(4 * a.ed.capture.stable.quiet);
        expect(a.ed.capture.stable.done.length, 'no run after the stop').toBe(done);
    });

    it('a listener of Univer\'s announcement that ran before the editor\'s rewrites A\'s formula at once (as the reference-move code does): A\'s editor stopped before that mutation ran (the check before every command, ASM-AD81)', async () => {
        const h = headless(initialBook(), { formula: true });
        open.push(h);
        let ran = false;
        // subscribed before the editor's: a plugin of the Univer that acts on a new unit, as Univer's own do; it writes in
        // A's workbook what Univer's reference-move code writes there for B's commands (ASM-AD79), inside the announcement
        const early = h.instances.unitAdded$.subscribe(({ unit }: { unit: { getUnitId(): string } }) => {
            if (unit.getUnitId() !== 'wbB') return;
            ran = h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's2', cellValue: { 5: { 0: { f: "=SUM('Tab1'!A1:B2)" } } } });
        });
        open.push({ dispose: () => early.unsubscribe() });
        const a = { h, ed: new UniverEditor(h, { undo: 'never' }) };
        open.push(a.ed);
        expect(await engineSettled([a.h])).toBe(true);
        another(a.h);
        expect(ran, 'the rewrite ran inside the announcement').toBe(true);
        expect(formulaAt(a.h, 's2', 5, 0)).toBe("=SUM('Tab1'!A1:B2)");
        const stop = thrown(() => a.ed.flush());
        expect([stop.code, stop.captured]).toEqual(['shared-univer', []]);
    });

    it('a unit whose coming runs no command (a base): the announcement stops the editor at once, and a run going on gives back what it took', async () => {
        const A = modelOf([['s1', 5, 4, { f: '=SEQUENCE(2,2)' }], ['s1', 7, 0, { f: '=A1*2' }]]);
        const a = joiner(A);
        expect(await engineSettled([a.h])).toBe(true);
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 21 } });
        a.ed.flush();
        const stable = a.ed.capture.stable as unknown as { run?: { pass: number } };
        for (let i = 0; i < 2000 && !stable.run; i++) await pause(1);
        expect(stable.run?.pass).toBe(1);
        const instances = a.h.univer.__getInjector().get(IUniverInstanceService);
        open.push(instances.registerCtorForType(UniverInstanceType.UNIVER_BASE, BaseDataModel as never));
        const commands: string[] = [];
        const counting = a.h.commands.beforeCommandExecuted((info) => void commands.push(info.id));
        instances.createUnit(UniverInstanceType.UNIVER_BASE, { id: 'base1', name: 'Base', tables: {} } as never, { makeCurrent: false });
        counting.dispose();
        // the one command is the run's own put-back of the array state (REQ-AD128, `SET_ARRAYS`), at the stop
        expect(commands, 'no command of Univer ran as the base came').toEqual(['formula.mutation.set-array-formula-data']);
        expect(thrown(() => a.ed.flush()).code).toBe('shared-univer');
        expect(a.h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(7, 0)?.v, 'given back at once').toBe(42);
        expect(a.ed.settled).toBe(true);
    });

    it('`Stable.halt` alone: after it, nothing but a load (`need`) starts a run, whatever comes (an edit, an array state, a calculation that lists a circular reference)', async () => {
        const h = headless(modelOf([['s1', 5, 4, { f: '=SEQUENCE(2,2)' }]]));
        open.push(h);
        const on: boolean[] = [];
        const host: StableHost = { quietly: (fn) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: (x) => void on.push(x) };
        const s = new Stable(h, host, { rest: 0 });
        open.push(s);
        for (let i = 0; i < 400 && on.length === 0; i++) await pause(1);
        s.calculationStart();
        s.calculationEnd({ functionsExecutedState: 3, circularReferences: [{ unitId: 'wb', subUnitId: 's1', row: 5, column: 4 }] });
        s.calculationStart();
        s.calculationEnd({ functionsExecutedState: 3, circularReferences: [{ unitId: 'wb', subUnitId: 's1', row: 5, column: 4 }] });
        expect(on).toEqual([true, false]);
        s.edit();
        s.halt();
        s.edit();
        s.arrays({ arrayFormulaRange: { wb: { s1: { 5: { 4: { startRow: 5, endRow: 6, startColumn: 4, endColumn: 5 } } } } }, arrayFormulaCellData: {} } as never);
        s.calculationEnd({ functionsExecutedState: 3, circularReferences: [{ unitId: 'wb', subUnitId: 's1', row: 5, column: 4 }] });
        await pause(30);
        expect(on, 'no run after the stop').toEqual([true, false]);
        expect(s.settled).toBe(true);
        s.need();
        for (let i = 0; i < 400 && on.length === 2; i++) await pause(1);
        expect(on, 'a load starts one').toEqual([true, false, true]);
    });

    it('once the other workbook is gone, a load starts synchronisation again', async () => {
        const a = joiner();
        another(a.h);
        expect(thrown(() => a.ed.flush()).code).toBe('shared-univer');
        a.h.univer.__getInjector().get(IUniverInstanceService).disposeUnit('wbB');
        a.ed.load(initialBook());
        expect(a.ed.flush()).toEqual([]);
        a.h.instances.focusUnit('wb');
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 3 } });
        expect(a.ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 6: { 0: { c: { v: 3, t: 2 } } } } }]);
        expect(await engineSettled([a.h])).toBe(true);
    });

    it('reviewer A\'s p01: a reference to another workbook, by name or by unit id, is #REF! on a client that holds its document alone and in the stable result', async () => {
        const A = modelOf([['s1', 6, 0, { f: '=[Other]Tab1!A1*10' }], ['s1', 6, 1, { f: '=[wbB]Tab1!B1*10' }], ['s1', 5, 4, { f: '=SEQUENCE(2,1)' }]]);
        const x = joiner(A);
        const y = joiner(A);
        expect(await engineSettled([x.h, y.h])).toBe(true);
        const { h, run } = await stableFresh(cloneBook(A));
        open.push(h);
        expect(run.converged).toBe(true);
        const ws = x.h.instances.getUnit<any>('wb').getSheetBySheetId('s1');
        expect([ws.getCell(6, 0)?.v, ws.getCell(6, 1)?.v]).toEqual(['#REF!', '#REF!']);
        expect(shownDiff(shownState(x.h), shownState(y.h))).toEqual([]);
        expect(shownDiff(shownState(h), shownState(x.h))).toEqual([]);
        // and the client that would hold B beside it: it holds no editor of A any more
        another(x.h, 'wbB', initialBook());
        expect(thrown(() => x.ed.flush()).code).toBe('shared-univer');
    });
});

describe('R11A-A4: a session whose Univer comes to hold another workbook stops, and nothing of it is sent [REQ-AD131, REQ-AD59]', () => {
    it('B\'s row removal in A\'s Univer: A\'s session reloads, will not load, and ends with LOAD_FAILED; the room holds nothing from A after B came, the other client\'s formulas are as before', async () => {
        const storage = new MemoryStorage();
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage, create: () => initialBook(), room: { clientId: (key) => key }, now: () => clock.t });
        const net = new Net(hub);
        const join = (name: string) => {
            const h = headless(placeholder(), { formula: true });
            open.push(h);
            const editor = new UniverEditor(h, { undo: 'never' });
            open.push(editor);
            let n = 0;
            const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
            const resyncs: ResyncInfo[] = [];
            const errors: Array<{ code: string; msg: string; fatal: boolean }> = [];
            const stops: Array<{ code: string; discarded: Op[] }> = [];
            session.on('resync', (i) => resyncs.push(i));
            session.on('error', (e) => errors.push(e as never));
            session.on('stopped', (e) => stops.push(e as never));
            session.start();
            open.push({ dispose: () => session.close() });
            return { h, editor, session, resyncs, errors, stops };
        };
        const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
        const a = join('A');
        const c = join('C');
        await net.settle();
        expect([a.session.phase, c.session.phase]).toEqual(['live', 'live']);
        const before = (await committed()).length;
        another(a.h);
        a.h.instances.focusUnit('wbB');
        expect(await a.h.commands.executeCommand(RemoveRowCommand.id, { unitId: 'wbB', subUnitId: 's1', range: rows(1, 1) })).toBe(true);
        expect(formulaAt(a.h, 's2', 5, 0), 'Univer rewrote A\'s formula').toBe('=SUM(Tab1!A1:B2)');
        for (let i = 0; i < 20; i++) {
            await net.settle();
            clock.advance(60_000);
            await pause(0);
        }
        expect((await committed()).length, 'nothing from A after B came').toBe(before);
        // the flush failed (a reload, 07 REQ-C42), and the load the reload brought would not attach: the session ended
        expect(a.session.phase).toBe('closed');
        expect(a.stops.map((s) => [s.code, s.discarded.length])).toEqual([['LOAD_FAILED', 0]]);
        expect(a.errors.filter((e) => e.fatal).map((e) => e.code)).toEqual(['LOAD_FAILED']);
        expect(a.errors.find((e) => e.fatal)?.msg).toContain('another workbook');
        expect(formulaAt(c.h, 's2', 5, 0), 'the other client').toBe("=SUM('Tab1'!A1:B3)");
        expect(digestBook(c.editor.model)).toBe(digestBook(initialBook()));
        expect(readBook(c.h).sheets.get('s2')!.cells.get(5)?.get(0)?.c?.f).toBe("=SUM('Tab1'!A1:B3)");
    });
});


/** Every engine idle and every editor settled (each editor by its own handle). */
async function rest(...sides: Side[]): Promise<void> {
    expect(await engineSettled(sides.map((s) => s.h)), 'every engine and editor comes to rest').toBe(true);
}
const runsOf = (s: Side) => s.ed.capture.stable.done.map((r) => `${r.passes}${r.converged ? '' : '!'}`);
async function oracle(model: Book, locale?: LocaleType): Promise<Map<string, string>> {
    const { h } = await stableFresh(cloneBook(model), { locale });
    open.push(h);
    return shownState(h);
}

describe('A\'s RB9: a run starts from no state whatever calculation ends before its first pass [REQ-AD137, REQ-AD117, REQ-AD127]', () => {
    it('a calculation that is no pass ends between a run\'s trigger and its start: nothing of the last run is put back', async () => {
        const h = headless(modelOf(SHAPES.plain!));
        open.push(h);
        const on: boolean[] = [];
        const host: StableHost = { quietly: (fn) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: (x) => void on.push(x) };
        const s = new Stable(h, host);
        open.push(s);
        const started = async () => {
            for (let i = 0; i < 400 && on[on.length - 1] !== true; i++) await pause(5);
            expect(on[on.length - 1], 'a run started').toBe(true);
        };
        const cell = () => h.instances.getUnit<any>('wb').getSheetBySheetId('s1').getCellRaw(4, 0) as { f?: string; v?: unknown };
        // the first run: its passes write a result on E5's formula cell (as the engine would), and show the same twice
        await started();
        s.calculationStart();
        cell().v = 42;
        s.calculationEnd({ functionsExecutedState: 3 });
        s.calculationStart();
        s.calculationEnd({ functionsExecutedState: 3 });
        expect(s.settled).toBe(true);
        // a run due (a load, say): it starts from no state
        s.need();
        await started();
        expect(cell().v, 'the run took the result away').toBeUndefined();
        // a calculation ends before the run's pass started (ASM-AD72 says it does not in 1.6.3; the procedure does not rely on it)
        s.calculationEnd({ functionsExecutedState: 3 });
        expect(cell().v, 'the end of the last run is not put back inside a run').toBeUndefined();
        expect(s.restored).toBe(0);
    });
});

/**
 * The client X makes the edits, Y applies each; both rest after each; then each against the stable result of the final
 * model, and a joiner Z.
 */
async function edited(writes: readonly Write[], ...edits: Array<(h: Headless) => unknown>): Promise<string[]> {
    const doc = modelOf(writes);
    const x = joiner(doc);
    const y = joiner(doc);
    await rest(x, y);
    for (const edit of edits) {
        await edit(x.h);
        const ops = x.ed.flush();
        if (ops.length) y.ed.apply(ops);
        await rest(x, y);
    }
    const z = joiner(x.ed.model);
    await rest(x, y, z);
    const o = await oracle(x.ed.model);
    return [
        ...shownDiff(o, shownState(x.h), 6).map((d) => `author ${d}`),
        ...shownDiff(o, shownState(y.h), 6).map((d) => `replica ${d}`),
        ...shownDiff(o, shownState(z.h), 6).map((d) => `joiner ${d}`),
    ];
}

describe('R11A-B4: an imported formula whose `ref` is larger than its result, after an edit [REQ-AD133, ASM-AD83, REQ-AD122, LIM-AD38, LIM-144]', () => {
    const set = (r: number, c: number, v: unknown) => (h: Headless) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(r, c), value: v as never });
    // reviewer B's p05 and p05b shapes
    const SHAPES_B: Array<[string, Write[], (h: Headless) => unknown]> = [
        ['p05b: 1 x 1 result, an unrelated edit', [['s1', 2, 2, { f: '=TRANSPOSE(D8:D8)', ref: 'C3:D4' }]], set(6, 5, { v: 13, t: 2 })],
        ['p05 seed 7119: caches and readers, an edit of a cached cell', [['s1', 2, 2, { f: '=TRANSPOSE(D8:D8)', ref: 'C3:D4' }], ['s1', 2, 3, { v: 'x', t: 1 }], ['s1', 3, 2, { v: 3, t: 2 }], ['s1', 5, 5, { f: '=SUM(C3:D4)' }], ['s1', 7, 4, { f: '=C3+C4' }], ['s1', 7, 1, { v: 6, t: 2 }], ['s1', 7, 0, { v: 8, t: 2 }]], set(2, 0, { v: 7, t: 2 })],
        ['p05 only the second edit', [['s1', 2, 2, { f: '=TRANSPOSE(D8:D8)', ref: 'C3:D4' }], ['s1', 2, 3, { v: 'x', t: 1 }], ['s1', 3, 2, { v: 3, t: 2 }], ['s1', 5, 5, { f: '=SUM(C3:D4)' }], ['s1', 7, 4, { f: '=C3+C4' }]], set(7, 4, { v: 13, t: 2 })],
        ['p05 no reader, an unrelated edit', [['s1', 2, 2, { f: '=TRANSPOSE(D8:D8)', ref: 'C3:D4' }], ['s1', 2, 3, { v: 'x', t: 1 }], ['s1', 3, 2, { v: 3, t: 2 }]], set(6, 5, { v: 13, t: 2 })],
    ];
    for (const [name, writes, edit] of SHAPES_B) {
        it(`${name}: author, replica and joiner show the stable result`, async () => {
            expect(await edited(writes, edit)).toEqual([]);
        });
    }
    // the `ref` written in the ways reviewer A's p07 compares with the engine's reading (`refRange`, ASM-AD76)
    for (const ref of ['D4:C3', '$C$3:$D$4', "'Tab1'!C3:D4", 'Tab1!C3:D5', '[Book]Tab1!C3:D4', 'c3:d4', 'C3:E3']) {
        it(`ref ${ref} over a 1 x 1 result, caches in the range, an unrelated edit`, async () => {
            expect(await edited([['s1', 2, 2, { f: '=TRANSPOSE(D8:D8)', ref }], ['s1', 2, 3, { v: 'x', t: 1 }], ['s1', 3, 2, { v: 3, t: 2 }], ['s1', 6, 0, { f: '=SUM(C3:E5)' }]], set(6, 5, { v: 13, t: 2 }))).toEqual([]);
        });
    }
    it('a member of a shared formula carrying the `ref` (the engine seeds it too, ASM-AD76): author, replica and joiner show the stable result', async () => {
        expect(await edited([['s1', 2, 1, { f: '=TRANSPOSE(D8:D8)', si: 'g' }], ['s1', 2, 2, { si: 'g', ref: 'C3:D4' }], ['s1', 2, 3, { v: 'x', t: 1 }], ['s1', 3, 2, { v: 3, t: 2 }], ['s1', 6, 0, { f: '=SUM(C3:D4)' }]], set(6, 5, { v: 13, t: 2 }))).toEqual([]);
    });
    it('a write brings the formula with its `ref` into a workbook that had none, then an unrelated edit', async () => {
        const write = (h: Headless) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: { startRow: 2, endRow: 3, startColumn: 2, endColumn: 3 }, value: { 2: { 2: { f: '=TRANSPOSE(D8:D8)', ref: 'C3:D4' }, 3: { v: 'x', t: 1 } }, 3: { 2: { v: 3, t: 2 } } } as never });
        expect(await edited([['s1', 6, 0, { f: '=SUM(C3:D4)' }]], write, set(6, 5, { v: 13, t: 2 }))).toEqual([]);
    });
    it('which writes and workbooks make edits bring runs (`bringsRuns`, `needsRuns`)', () => {
        expect(bringsRuns({ unitId: 'wb', cellValue: { 2: { 2: { f: '=A1', ref: 'C3:D4' } } } })).toBe(true);
        expect(bringsRuns({ unitId: 'wb', cellValue: { 2: { 2: { si: 'g', ref: 'C3:D4' } } } })).toBe(true);
        expect(bringsRuns({ unitId: 'wb', cellValue: { 2: { 2: { v: 1, ref: 'C3:D4' } } } }), 'a value with a ref seeds nothing').toBe(false);
        expect(bringsRuns({ unitId: 'wb', cellValue: { 2: { 2: { f: '=VLOOKUP(1,A1:B2,2)+SUMIFS(A1:A2,B1:B2,1)' } } } })).toBe(false);
        expect(bringsRuns({ unitId: 'wb', cellValue: { 2: { 2: { f: '=lookup(1,A1:A2)' } } } })).toBe(true);
        expect(bringsRuns({ unitId: 'wb', sheet: { cellData: { 0: { 0: { f: '=1+CELL("width",A1)' } } } } })).toBe(true);
        const h = headless(modelOf([['s3', 7, 5, { f: '=SUMIF(A1:A4,">0",C1)' }]]));
        open.push(h);
        expect(needsRuns(h)).toBe(true);
        const g = headless(modelOf([['s1', 7, 5, { f: '=SUMIFS(A1:A4,B1:B4,">0")' }]]));
        open.push(g);
        expect(needsRuns(g)).toBe(false);
    });
});

describe('R11A-A3, R11A-B2: what the engine reads and is not told of [REQ-AD134, ASM-AD84, ASM-AD85, ASM-AD86]', () => {
    const CASES: Array<[string, Write[], (h: Headless) => unknown]> = [
        ['the workbook renamed to the name a formula gives (A3)', [['s1', 6, 0, { f: '=[Budget]Tab1!A1*10' }]], (h) => h.commands.executeCommand(SetWorkbookNameCommand.id, { unitId: h.unitId, name: 'Budget' })],
        ['the workbook renamed away from the name a formula gives (by its mutation)', [['s1', 6, 0, { f: '=[Book]Tab1!A1*10' }]], (h) => h.commands.syncExecuteCommand('sheet.mutation.set-workbook-name', { unitId: h.unitId, name: 'Other' })],
        ['INDIRECT naming the workbook, renamed', [['s1', 6, 0, { f: '=INDIRECT("[Budget]Tab1!A1")' }]], (h) => h.commands.executeCommand(SetWorkbookNameCommand.id, { unitId: h.unitId, name: 'Budget' })],
        ['CELL("width") after a column width (B2)', [['s1', 5, 0, { f: '=INDEX(CELL("width",B1),1,1)' }]], (h) => h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-col-width', { unitId: h.unitId, subUnitId: 's1', ranges: [{ startRow: 0, endRow: 7, startColumn: 1, endColumn: 1, rangeType: 2 }], colWidth: 150 })],
        ['CELL("width") after the column data', [['s1', 5, 0, { f: '=INDEX(CELL("width",B1),1,1)' }]], (h) => h.commands.syncExecuteCommand('sheet.mutation.set-col-data', { unitId: h.unitId, subUnitId: 's1', columnData: { 1: { w: 177 } } })],
        ['CELL("format") after a number format by the style command', [['s1', 6, 0, { f: '=CELL("format",A1)' }]], (h) => h.commands.executeCommand(SetStyleCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(0, 0), style: { type: 'n', value: { pattern: '0.00%' } } })],
        ['CELL("format") after the number format mutation', [['s1', 6, 0, { f: '=CELL("format",A1)' }]], (h) => h.commands.syncExecuteCommand('sheet.mutation.set.numfmt', { unitId: h.unitId, subUnitId: 's1', values: { k: { ranges: [at(0, 0)] } }, refMap: { k: { pattern: '0.00%' } } })],
        ['SUMIF whose sum range is shorter than its criteria, an edit below it', [['s1', 6, 0, { f: '=SUMIF(A1:A4,">0",C1)' }]], (h) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(2, 2), value: { v: 1000 } })],
        ['AVERAGEIF likewise', [['s1', 6, 0, { f: '=AVERAGEIF(A1:A4,">0",C1)' }]], (h) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(2, 2), value: { v: 1000 } })],
        ['LOOKUP whose result vector is shorter, an edit below it', [['s1', 6, 0, { f: '=LOOKUP(10,A1:A4,C1:C2)' }]], (h) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(2, 2), value: { v: 1000 } })],
    ];
    for (const [name, writes, edit] of CASES) {
        it(`${name}: author, replica and joiner show the stable result`, async () => {
            expect(await edited(writes, edit)).toEqual([]);
        });
    }
    // the reader written by an edit into a workbook that had none (`bringsRuns`, `Stable.unfollowed`), then what it reads changes
    const reader = (f: string) => (h: Headless) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(6, 0), value: { f } as never });
    for (const [name, f, edit] of [
        ['SUMIF', '=SUMIF(A1:A4,">0",C1)', CASES[7]![2]],
        ['CELL("width")', '=INDEX(CELL("width",B1),1,1)', CASES[3]![2]],
        ['LOOKUP', '=LOOKUP(10,A1:A4,C1:C2)', CASES[9]![2]],
    ] as const) {
        it(`${name} written by an edit, then what it reads changes: author, replica and joiner show the stable result`, async () => {
            expect(await edited([], reader(f), edit)).toEqual([]);
        });
    }
});

describe('REQ-AD127 after REQ-AD131: a calculation the host forces leaves the stable result [REQ-AD127, ASM-AD82, ASM-AD83]', () => {
    const force = (s: Side) => s.h.commands.executeCommand(TRIGGER_CALCULATION, { commands: [], forceCalculation: true }, { onlyLocal: true });
    const B4: Write[] = [['s1', 2, 2, { f: '=TRANSPOSE(D8:D8)', ref: 'C3:D4' }], ['s1', 2, 3, { v: 'x', t: 1 }], ['s1', 3, 2, { v: 3, t: 2 }], ['s1', 5, 5, { f: '=SUM(C3:D4)' }], ['s1', 7, 4, { f: '=C3+C4' }]];
    const cases: Array<[string, readonly Write[]]> = [['B4 ref larger than the result', B4], ...Object.entries(SHAPES)];
    for (const [name, writes] of cases) {
        it(`${name}: shown equals the stable result after the host forces a calculation, twice`, async () => {
            const model = modelOf(writes);
            const x = joiner(model);
            await rest(x);
            const o = await oracle(model);
            const seen: string[] = [];
            for (let i = 0; i < 2; i++) {
                force(x);
                await rest(x);
                seen.push(...shownDiff(o, shownState(x.h), 6).map((d) => `after ${i + 1}: ${d}`));
            }
            expect(seen).toEqual([]);
        });
    }
});

describe('B\'s M41: the runs kept for the experiments are the last 64 [REQ-AD129]', () => {
    it('70 runs: `done` holds 64', async () => {
        const h = headless(modelOf(SHAPES.plain!));
        open.push(h);
        let on = false;
        const host: StableHost = { quietly: (fn) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: (x) => void (on = x) };
        const s = new Stable(h, host, { rest: 0 });
        open.push(s);
        for (let i = 0; i < 70; i++) {
            for (let k = 0; k < 400 && !on; k++) await pause(1);
            expect(on, `run ${i} started`).toBe(true);
            s.calculationStart();
            s.calculationEnd({ functionsExecutedState: 3 });
            s.calculationStart();
            s.calculationEnd({ functionsExecutedState: 3 });
            expect(on).toBe(false);
            s.need();
        }
        expect(s.done.length).toBe(64);
    });
});

describe('R11A-B6: the quiet time doubles with every interrupted run, at every run length [REQ-AD135, REQ-AD129, LIM-AD33]', () => {
    it('reviewer B\'s t03: after a run of 2.1 s, three interrupted runs lengthen it (literal numbers, B\'s M29)', () => {
        const h = headless(modelOf(SHAPES.plain!));
        open.push(h);
        const host: StableHost = { quietly: (fn) => fn(), arrays: () => undefined, blanks: () => {}, busy: () => false, stabilizing: () => {} };
        const s = new Stable(h, host);
        open.push(s);
        const inner = s as unknown as { lastRunMs: number; backoff: number };
        inner.lastRunMs = 2100;
        const seen: number[] = [];
        for (const b of [0, 1, 2, 3, 6]) {
            inner.backoff = b;
            seen.push(s.quiet);
        }
        expect(seen).toEqual([4200, 8400, 16_800, 33_600, 60_000]);
        inner.lastRunMs = 300;
        inner.backoff = 3;
        expect(s.quiet, 'a run of 300 ms: three doublings, under the cap').toBe(4800);
    });
});

describe('R11A-A5, R11A-B1: which cells a volatile value reaches, computed [LIM-AD35, LIM-141, ASM-AD75, ASM-AD88, REQ-AD124]', () => {
    afterEach(() => vi.restoreAllMocks());
    const cellsOf = (r0: number, r1: number, c0: number, c1: number) => {
        const out: string[] = [];
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(`s1!${r},${c}`);
        return out;
    };
    // reviewer A's p08 layouts: a volatile array of random size, ordinary arrays that compete for its cells, readers
    const LAYOUTS: Array<[string, Write[], string[]]> = [
        ['L1 volatile B5 down first; ordinary A6, A7 across', [['s1', 4, 1, { f: '=SEQUENCE(RANDBETWEEN(1,3),1)' }], ['s1', 5, 0, { f: '=SEQUENCE(1,2)' }], ['s1', 6, 0, { f: '=SEQUENCE(1,3,5)' }], ['s1', 4, 5, { f: '=ISERROR(A6)' }], ['s1', 5, 5, { f: '=A7*2' }]], cellsOf(4, 6, 1, 1)],
        ['L2 volatile C5 down first; ordinary A7 across', [['s1', 4, 2, { f: '=SEQUENCE(RANDBETWEEN(1,3),1,100)' }], ['s1', 6, 0, { f: '=SEQUENCE(1,4)' }], ['s1', 4, 5, { f: '=ISERROR(A7)' }], ['s1', 5, 5, { f: '=A7*2' }]], cellsOf(4, 6, 2, 2)],
        ['L3 ordinary D5 down first; volatile B6 across', [['s1', 4, 3, { f: '=SEQUENCE(3,1,7)' }], ['s1', 5, 1, { f: '=SEQUENCE(1,RANDBETWEEN(1,3),100)' }], ['s1', 4, 5, { f: '=ISERROR(D5)' }], ['s1', 5, 5, { f: '=D5*2' }]], ['s1!4,3', 's1!6,3', 's1!4,5', 's1!5,5']],
    ];
    for (const [name, writes, must] of LAYOUTS) {
        it(`${name}: two clients that drew differently differ only on the cells the reach computes, and it holds the ordinary array the spill blocks and its readers`, async () => {
            const model = modelOf(writes);
            vi.spyOn(Math, 'random').mockReturnValue(0.99);
            const x = joiner(model);
            await rest(x);
            const { h: ox } = await stableFresh(cloneBook(model));
            open.push(ox);
            vi.spyOn(Math, 'random').mockReturnValue(0.01);
            const y = joiner(model);
            await rest(y);
            const { h: oy } = await stableFresh(cloneBook(model));
            open.push(oy);
            vi.restoreAllMocks();
            const reach = volatileReach(model, [x.h, y.h, ox, oy]);
            const differ = [...new Set(shownDiff(shownState(x.h), shownState(y.h), 64).map((d) => d.split(':')[0]!))];
            expect(differ.filter((c) => !reach.has(c)), 'cells that differ beyond the reach').toEqual([]);
            expect(must.filter((c) => !reach.has(c)), 'the reach holds these').toEqual([]);
            expect(shownDiff(shownState(ox), shownState(x.h)), 'each client against the stable result of its own draw').toEqual([]);
            expect(shownDiff(shownState(oy), shownState(y.h))).toEqual([]);
            // what reads no reached cell is not in it: the values of A1:C4
            expect(reach.has('s1!0,0')).toBe(false);
        });
    }
    it('RANDARRAY is volatile (reviewer B\'s p02): two clients differ only within the reach, and its runs do not converge', async () => {
        const model = modelOf([['s1', 0, 3, { f: '=RANDARRAY(2,2)' }], ['s1', 4, 4, { f: '=SUM(D1:E2)' }], ['s1', 5, 4, { f: '=A1+1' }]]);
        expect(VOLATILE.test('=RANDARRAY(2,2)')).toBe(true);
        expect(VOLATILE.test('=TODAY()')).toBe(false);
        const a = joiner(model);
        const b = joiner(model);
        await rest(a, b);
        const reach = volatileReach(model, [a.h, b.h]);
        const differ = [...new Set(shownDiff(shownState(a.h), shownState(b.h), 64).map((d) => d.split(':')[0]!))];
        expect(differ.length, 'they differ').toBeGreaterThan(0);
        expect(differ.filter((c) => !reach.has(c))).toEqual([]);
        expect([...reach].sort()).toEqual(['s1!0,3', 's1!0,4', 's1!1,3', 's1!1,4', 's1!4,4']);
        expect(runsOf(a)).toEqual(['4!']);
    });
    it('a spilled value right of a reached array, outside every array range (what an earlier pass left, the simulation\'s seed 13030), is in the reach', async () => {
        // C8 holds a spill of random width; the array state is set by hand as the stable result held it at seed 13030 of
        // the round-11 simulation group: the range C8:D8, the values of C8:E8 (E8 left by a wider spill before)
        vi.spyOn(Math, 'random').mockReturnValue(0.4);
        const model = modelOf([['s1', 7, 2, { f: '=SEQUENCE(1,RANDBETWEEN(1,3),100)' }], ['s1', 6, 0, { f: '=E8*2' }]]);
        const h = headless(cloneBook(model), { formula: true });
        open.push(h);
        await engineSettled([h]);
        const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): any; getArrayFormulaCellData(): any };
        const range = { [h.unitId]: { s1: { 7: { 2: { startRow: 7, endRow: 7, startColumn: 2, endColumn: 3 } } } } };
        const cells = { [h.unitId]: { s1: { 7: { 2: { v: 100, t: 2 }, 3: { v: 101, t: 2 }, 4: { v: 102, t: 2 } } } } };
        h.commands.syncExecuteCommand(SET_ARRAYS, { arrayFormulaRange: range, arrayFormulaCellData: cells });
        expect(shownState(h).get('s1!7,4'), 'E8 shows the value left').toBe('n:102|2');
        expect(fdm.getArrayFormulaRange()[h.unitId].s1[7][2].endColumn).toBe(3);
        const reach = volatileReach(model, [h]);
        expect(['s1!7,2', 's1!7,3', 's1!7,4', 's1!6,0'].filter((k) => !reach.has(k)), 'E8 and its reader A7 are reached').toEqual([]);
        expect(reach.has('s1!7,5')).toBe(false);
    });
    it('random workbooks with volatile functions (`randomWrites` with `volatile`): two clients and the stable result agree beyond the reach', async () => {
        const bad: string[] = [];
        for (let seed = 11_300; seed < 11_312; seed++) {
            const rng = seeded(seed);
            const model = modelOf(randomWrites(rng, rng.int(4, 12), { volatile: true }));
            const a = joiner(model);
            const b = joiner(model);
            await rest(a, b);
            const { h: o } = await stableFresh(cloneBook(model));
            open.push(o);
            const reach = volatileReach(model, [a.h, b.h, o]);
            const cells = (d: string[]) => [...new Set(d.map((x) => x.split(':')[0]!))].filter((c) => !reach.has(c));
            for (const [w, d] of [['a~b', shownDiff(shownState(a.h), shownState(b.h), 64)], ['a~oracle', shownDiff(shownState(o), shownState(a.h), 64)]] as const) {
                const beyond = cells(d);
                if (beyond.length) bad.push(`seed ${seed} ${w}: ${JSON.stringify(d.filter((x) => beyond.includes(x.split(':')[0]!)))}`);
            }
        }
        expect(bad).toEqual([]);
    });
});

describe('R11A-A6: a `ref` of any area costs the procedure what the array state holds, not the area [REQ-AD136, LIM-AD37, LIM-143]', () => {
    it('the reseed before a pass over a ref of 4 000 000 cells and a whole sheet\'s: thread CPU of milliseconds', () => {
        const cpu = () => {
            const u = process.threadCpuUsage();
            return (u.user + u.system) / 1000;
        };
        // the area grows 4 000 000, 32 768 000, 17 179 869 184 cells; the round-11 code stops at the second (about 1 s)
        for (const ref of ['A1:CV40000', 'A1:XFD2000', 'A1:XFD1048576']) {
            const h = headless(modelOf([['s1', 0, 0, { f: '=SEQUENCE(2)', ref }]]));
            open.push(h);
            const known = { arrayFormulaRange: { wb: { s1: { 0: { 0: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 0 } } } } }, arrayFormulaCellData: { wb: { s1: { 0: { 0: { v: 1 } }, 1: { 0: { v: 2 } } } } } };
            const t0 = cpu();
            expect(reseedRefs(h, known as never), 'the spill below the formula is dropped').toBe(true);
            expect(cpu() - t0, `${ref}: thread CPU, ms`).toBeLessThan(20);
        }
    });
});

describe('R11A-A2 after decisions 1 and 2: TODAY past midnight, in one time zone [REQ-AD132, REQ-AD127, LIM-AD35, LIM-AD40, LIM-161]', () => {
    afterEach(() => vi.useRealTimers());
    const force = (s: Side) => s.h.commands.executeCommand(TRIGGER_CALCULATION, { commands: [], forceCalculation: true }, { onlyLocal: true });
    it('a calculation the host forces past midnight is put back (REQ-AD127); the next edit brings the new day to every client alike, and to the stable result', async () => {
        // only `Date` is faked: the timers of rest stay real
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(2026, 11, 11, 23, 59, 50));
        const model = modelOf([['s1', 6, 0, { f: '=TODAY()' }], ['s1', 6, 1, { f: '=A7+1' }], ['s1', 6, 2, { f: '=SEQUENCE(2)' }]]);
        const x = joiner(model);
        const y = joiner(model);
        await rest(x, y);
        const day = (s: Side) => [shownState(s.h).get('s1!6,0'), shownState(s.h).get('s1!6,1')];
        const before = day(x);
        expect(day(y)).toEqual(before);
        vi.setSystemTime(new Date(2026, 11, 12, 0, 0, 10));
        force(x);
        await rest(x, y);
        expect(day(x), 'the host\'s calculation past midnight is put back: the last run\'s day, until an edit').toEqual(before);
        x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: x.h.unitId, subUnitId: 's1', range: at(5, 5), value: { v: 1, t: 2 } as never });
        const ops = x.ed.flush();
        y.ed.apply(ops);
        await rest(x, y);
        const z = joiner(x.ed.model);
        await rest(x, y, z);
        expect(day(x)).not.toEqual(before);
        expect([day(y), day(z)]).toEqual([day(x), day(x)]);
        const o = await oracle(x.ed.model);
        expect([o.get('s1!6,0'), o.get('s1!6,1')]).toEqual(day(x));
    });
});

describe('Decision 2: one locale for every client of a document and the oracle [REQ-AD132, ASM-AD87, REQ-AD124, LIM-AD40, LIM-161]', () => {
    const LOCALE_MODEL = () => modelOf([['s1', 6, 0, { f: '=DOLLAR(1234.5)' }], ['s1', 6, 1, { f: '=PMT(0.01,12,-1000)' }], ['s1', 6, 2, { f: '=A1*2' }]]);
    function joinerIn(locale: LocaleType, doc: Book): Side {
        const h = headless(placeholder(), { formula: true, locale });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        ed.load(cloneBook(doc));
        return { h, ed };
    }
    it('two zh-CN clients and the zh-CN stable result show the same; the en-US stable result differs on DOLLAR (why the host keeps one locale)', async () => {
        const model = LOCALE_MODEL();
        const a = joinerIn(LocaleType.ZH_CN, model);
        const b = joinerIn(LocaleType.ZH_CN, model);
        await rest(a, b);
        const zh = await oracle(model, LocaleType.ZH_CN);
        const en = await oracle(model, LocaleType.EN_US);
        expect(shownDiff(shownState(a.h), shownState(b.h))).toEqual([]);
        expect(shownDiff(zh, shownState(a.h))).toEqual([]);
        expect(shownDiff(en, shownState(a.h)).map((d) => d.split(':')[0]), 'the locale is read').toContain('s1!6,0');
    });
});

/**
 * Seed 13178 of the round-11 simulation group, its final model (the clients' `readBook`): sheet Tab1 holds `=B1*2` in B1
 * (its `ref` A1:B2 left of the cell after a column was inserted), `=B1+1` in C1, `=SUM(B1:C2)` in C4 and
 * `=AVERAGEIF(A1:A3,">1",B1)` in D1, which resizes the range of the text `B1` to B1:B3 in the engine's shared cache of
 * parsed references (ASM-AD89): C1 then reads B1:B3 and spills, blocked (`#SPILL!`).
 */
const SEED_13178 = JSON.parse(
    "{\"props\":{\"name\":\"Book\"},\"order\":[\"s1\",\"xsogZxxJkL0UcnhXtLgY_\",\"s2\"],\"sheets\":{\"s1\":{\"props\":{\"name\":\"Tab1\",\"t" +
    "abColor\":\"\",\"hidden\":0,\"freeze\":{\"xSplit\":0,\"ySplit\":0,\"startRow\":-1,\"startColumn\":-1},\"defaultColumnWidth\":88" +
    ",\"defaultRowHeight\":24,\"showGridlines\":1,\"rightToLeft\":0},\"rowCount\":5,\"colCount\":4,\"cells\":{\"0\":{\"1\":{\"c\":{\"f" +
    "\":\"=B1*2\",\"ref\":\"A1:B2\"}},\"2\":{\"c\":{\"f\":\"=B1+1\"}},\"3\":{\"c\":{\"f\":\"=AVERAGEIF(A1:A3,\\\">1\\\",B1)\"}}},\"1\":{\"1\":{\"c\"" +
    ":{\"v\":\"x\",\"t\":1}},\"2\":{\"c\":{\"v\":\"\",\"t\":1},\"x\":{\"k\":2}},\"3\":{\"c\":{\"v\":\"b\",\"t\":1}}},\"2\":{\"2\":{\"c\":{\"v\":2,\"t\":2}}" +
    "},\"3\":{\"1\":{\"c\":{\"v\":1,\"t\":3}},\"2\":{\"c\":{\"f\":\"=SUM(B1:C2)\"}},\"3\":{\"c\":{\"v\":2,\"t\":2}}},\"4\":{\"3\":{\"c\":{\"v\":3.5,\"" +
    "t\":2},\"s\":{\"$tx\":{\"ul\":{\"s\":1}}}}}},\"rows\":{\"2\":{\"ia\":1},\"3\":{\"ia\":1}},\"cols\":{\"2\":{\"hd\":1}},\"merges\":[{\"r0\":0" +
    ",\"r1\":4,\"c0\":0,\"c1\":0}]},\"s2\":{\"props\":{\"name\":\"Tab2\",\"tabColor\":\"\",\"hidden\":0,\"freeze\":{\"xSplit\":0,\"ySplit\":0" +
    ",\"startRow\":-1,\"startColumn\":-1},\"defaultColumnWidth\":88,\"defaultRowHeight\":24,\"showGridlines\":1,\"rightToLeft\"" +
    ":0},\"rowCount\":3,\"colCount\":4,\"cells\":{\"0\":{\"1\":{\"c\":{\"v\":1,\"t\":2}},\"2\":{\"s\":{\"bl\":0,\"bd.t\":{\"s\":1,\"cl\":{\"rgb\"" +
    ":\"#000\"}}}}},\"1\":{\"0\":{\"c\":{\"v\":1,\"t\":2}},\"3\":{\"s\":{\"n\":{\"pattern\":\"0.00\"},\"tr\":{\"a\":45}}}},\"2\":{\"1\":{\"c\":{\"v\"" +
    ":3,\"t\":2},\"s\":{\"bd.t\":{\"s\":2,\"cl\":{\"rgb\":\"#000\"}},\"$tx\":{\"cl\":{\"rgb\":\"#111\"}}}}}},\"rows\":{\"1\":{\"hd\":1}},\"cols\"" +
    ":{\"0\":{\"hd\":0,\"s\":{\"bl\":1}},\"2\":{\"hd\":1}},\"merges\":[]},\"xsogZxxJkL0UcnhXtLgY_\":{\"props\":{\"name\":\"Tab1 (Copy)\"," +
    "\"tabColor\":\"\",\"hidden\":0,\"freeze\":{\"xSplit\":0,\"ySplit\":0,\"startRow\":-1,\"startColumn\":-1},\"defaultColumnWidth\":" +
    "88,\"defaultRowHeight\":24,\"showGridlines\":1,\"rightToLeft\":0},\"rowCount\":8,\"colCount\":5,\"cells\":{\"0\":{\"0\":{\"c\":{" +
    "\"f\":\"=A1*2\",\"ref\":\"A1:B2\"}},\"1\":{\"c\":{\"f\":\"=A1+1\"}},\"2\":{\"c\":{\"v\":\"a\",\"t\":1}}},\"1\":{\"0\":{\"c\":{\"v\":\"x\",\"t\":1}}," +
    "\"1\":{\"x\":{\"k\":2}}},\"2\":{\"0\":{\"c\":{\"f\":\"=A1+1\"}},\"1\":{\"c\":{\"f\":\"=A2+1\"}}},\"3\":{\"0\":{\"c\":{\"v\":\"abc\",\"t\":1}},\"1\":" +
    "{\"c\":{\"v\":1,\"t\":3}},\"2\":{\"c\":{\"v\":\"a\",\"t\":1},\"s\":{\"$tx\":{\"ul\":{\"s\":1,\"cl\":{\"rgb\":\"#111\"}},\"cl\":{\"rgb\":\"#111\"}}" +
    "}}},\"4\":{\"0\":{\"s\":{\"bd.t\":{\"s\":1,\"cl\":{\"rgb\":\"#000\"}},\"tb\":1}},\"1\":{\"s\":{\"fs\":14}},\"2\":{\"c\":{\"v\":2.5,\"t\":2}}}," +
    "\"5\":{\"0\":{\"s\":{\"tb\":1}}},\"7\":{\"2\":{\"c\":{\"v\":3.5,\"t\":2}}}},\"rows\":{\"4\":{\"hd\":1}},\"cols\":{},\"merges\":[{\"r0\":3,\"r" +
    "1\":4,\"c0\":1,\"c1\":1}]}},\"opaque\":{}}"
) as never;

describe('LIM-AD41: SUMIF and AVERAGEIF resize a reference shared by every formula, sheet and Univer of the process [LIM-AD41, LIM-162, ASM-AD89]', () => {
    const c1c4 = (h: Headless) => {
        const s = shownState(h);
        return `C1 ${s.get('s1!0,2')} C4 ${s.get('s1!3,2')}`;
    };
    it('in one Univer the leak is part of every full calculation: `=B1+1` reads B1:B3 after `AVERAGEIF(A1:A3,">1",B1)`; author, replica, joiner and the stable result alike', async () => {
        const o = await oracle(modelOf([['s1', 2, 3, { f: '=B1+1' }], ['s1', 0, 5, { f: '=AVERAGEIF(A1:A3,">1",B1)' }]]));
        // B1:B3 of initialBook hold 2, 5 and a text: D3:D5 is 3, 6, #VALUE!
        expect([o.get('s1!2,3'), o.get('s1!3,3'), o.get('s1!4,3')]).toEqual(['n:3|2', 'n:6|2', 's:"#VALUE!"|1']);
        // the sum range written as B1:B3: no resize, no leak
        const p = await oracle(modelOf([['s1', 2, 3, { f: '=B1+1' }], ['s1', 0, 5, { f: '=AVERAGEIF(A1:A3,">1",B1:B3)' }]]));
        expect([p.get('s1!2,3'), p.get('s1!3,3') ?? '']).toEqual(['n:3|2', '']);
        expect(await edited([['s1', 0, 5, { f: '=AVERAGEIF(A1:A3,">1",B1)' }]], (h) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(2, 3), value: { f: '=B1+1' } }))).toEqual([]);
    });

    it('alone, the procedure gives the stable result every time; `current` tells a run of the model held', async () => {
        const model = bookFromJson(SEED_13178);
        const o = await oracle(model);
        expect(`C1 ${o.get('s1!0,2')} C4 ${o.get('s1!3,2')}`).toBe('C1 s:"#SPILL!"|1 C4 s:"#SPILL!"|1');
        for (let i = 0; i < 3; i++) {
            const x = joiner(model);
            expect(x.ed.capture.stable.current, 'no run yet after the load').toBe(false);
            await rest(x);
            expect(shownDiff(o, shownState(x.h), 6)).toEqual([]);
            expect(x.ed.capture.stable.current, 'a run came to its end after the load').toBe(true);
            x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: x.h.unitId, subUnitId: 's2', range: at(0, 0), value: { v: 5 + i } });
            expect(x.ed.capture.stable.current, 'an edit since').toBe(false);
            await rest(x);
            expect(x.ed.capture.stable.current).toBe(true);
            expect(c1c4(x.h)).toBe('C1 s:"#SPILL!"|1 C4 s:"#SPILL!"|1');
        }
    });

    it('`current` on a workbook without arrays or what the engine does not follow: an edit brings no run, so no longer current (a value no formula reads is no edit for it, REQ-AD211)', async () => {
        const x = joiner(initialBook());
        await rest(x);
        expect(x.ed.capture.stable.current, 'the run of the load came to its end').toBe(true);
        x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: x.h.unitId, subUnitId: 's1', range: at(6, 0), value: { v: 9 } });
        await rest(x);
        expect(x.ed.capture.stable.done.length, 'no run after the edit').toBe(1);
        expect(x.ed.capture.stable.current, 'a value no formula reads: what it shows is still the end of a run of the model held').toBe(true);
        x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: x.h.unitId, subUnitId: 's1', range: at(6, 1), value: { f: '=A7+1' } });
        await rest(x);
        expect(x.ed.capture.stable.done.length, 'no run after the edit').toBe(1);
        expect(x.ed.capture.stable.current, 'what it shows is the engine\'s own result, no run\'s end').toBe(false);
    });

    it('two editors that share the runtime on purpose (the tests\' way past REQ-AD138, `unsafeShareRuntime`), computing at the same time (other formulas): the run comes to one of two results (the record: often the other)', async () => {
        const model = bookFromJson(SEED_13178);
        // the other Univer: the same sheets, its formulas arrays of its own (no formula text in common)
        const other = cloneBook(model);
        for (const sh of other.sheets.values()) for (const row of sh.cells.values()) for (const [c, x] of row) if (typeof x.c?.f === 'string') row.set(c, { ...x, c: { f: `=SEQUENCE(3,1,${c + 7})*1` } } as never);
        const o = await oracle(model);
        const seen = new Map<string, number>();
        for (let i = 0; i < 6; i++) {
            const x = joiner(model);
            await pause(3 * (i % 3));
            const y = joiner(other);
            await rest(x, y);
            seen.set(c1c4(x.h), (seen.get(c1c4(x.h)) ?? 0) + 1);
            expect(x.ed.capture.stable.current).toBe(true);
            // the difference, when there is one, is C1 and C4 only, each the stable result's #SPILL! or the unresized 1
            expect(shownDiff(o, shownState(x.h), 20).map((d) => d.split(':')[0]).filter((k) => k !== 's1!0,2' && k !== 's1!3,2')).toEqual([]);
            expect(c1c4(x.h)).toMatch(/^C1 (s:"#SPILL!"\|1|n:1\|2) C4 (s:"#SPILL!"\|1|n:1\|2)$/);
        }
        console.log('LIM-AD41 with another editor computing (the runtime shared on purpose):', JSON.stringify([...seen]));
    });
});

/** A Univer whose editors meet the runtime's check as a host's do (REQ-AD138; the testkit's share it otherwise). */
function checkedUniver(unitId = 'wb'): Headless {
    const h = headless(placeholder(), { formula: true, checkRuntime: true, unitId });
    open.push(h);
    return h;
}

/** A client of a checked Univer that holds `doc` (07's join path). */
function checked(doc = initialBook()): Side {
    const h = checkedUniver();
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(doc));
    return { h, ed };
}

/** Whether an editor can attach in the runtime now: one attaches to a checked Univer of its own and detaches at once. */
function attachable(): boolean {
    const h = headless(placeholder(), { formula: true, checkRuntime: true, unitId: 'probe' });
    try {
        new UniverEditor(h, { undo: 'never' }).dispose();
        return true;
    } catch (e) {
        if (e instanceof AdapterError && e.code === 'shared-runtime') return false;
        throw e;
    } finally {
        h.dispose();
    }
}

describe('REQ-AD138: one collaborative Univer per JavaScript runtime, enforced [REQ-AD138, ASM-AD90, LIM-AD41, LIM-162]', () => {
    it('a second editor will not attach while another is attached in the runtime (`new`, `of`): `shared-runtime`, nothing listened to or written; the first goes on; the tests\' way past the check is per Univer and outside the package', async () => {
        const x = checked();
        await rest(x);
        const h2 = checkedUniver('wb2');
        const before = digestBook(readBook(h2));
        const e = thrown(() => new UniverEditor(h2, { undo: 'any' }));
        expect([e.code, e.detail]).toEqual(['shared-runtime', { unitId: 'wb2', other: 'wb' }]);
        expect(e.message).toMatch(/^UniverEditor: will not attach: .*REQ-AD138/);
        expect(thrown(() => UniverEditor.of(h2.univer, 'wb2', { undo: 'never' })).code).toBe('shared-runtime');
        expect(digestBook(readBook(h2)), 'nothing written into the second Univer').toBe(before);
        // the first goes on
        x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 3 } });
        expect(x.ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 6: { 0: { c: { v: 3, t: 2 } } } } }]);
        // the tests' way past the check (`unsafeShareRuntime`, which the testkit's `headless` applies unless `checkRuntime`):
        // an editor of such a Univer attaches beside it and takes no place
        const s = headless(placeholder(), { formula: true });
        open.push(s);
        open.push(new UniverEditor(s, { undo: 'any' }));
        expect([sharesRuntime(s), sharesRuntime(h2), sharesRuntime(x.h)]).toEqual([true, false, false]);
        expect(attachable(), 'the first holds the place still').toBe(false);
        // not reachable through the package's public API (`exports` is src/index.ts alone)
        const api = await import('../src/index');
        expect(Object.keys(api).filter((k) => /runtime/i.test(k))).toEqual([]);
    });

    it('Univer 1.6.3 (ASM-AD90): disposing the Univer completes `unitAdded$` and announces no `unitDisposed$`; `disposeUnit` announces the unit', () => {
        const h = headless(placeholder(), { formula: true });
        const events: string[] = [];
        h.instances.unitAdded$.subscribe({ next: (u) => events.push(`added ${u.unit.getUnitId()}`), complete: () => events.push('unitAdded$ complete') });
        h.instances.unitDisposed$.subscribe({ next: (u) => events.push(`disposed ${u.getUnitId()}`), complete: () => events.push('unitDisposed$ complete') });
        another(h);
        h.instances.disposeUnit('wbB');
        h.dispose();
        expect(events).toEqual(['added wbB', 'disposed wbB', 'unitAdded$ complete']);
    });

    it('every way an editor ends gives the place up and ends it (round 12, REQ-AD139: its end thrown by every later call): `dispose`, its Univer disposed, its workbook disposed (ASM-AD90); the stop of REQ-AD131 (`halt`) gives it up too, and a load takes it again, and will not while another holds it; an attach or a load that throws holds nothing', async () => {
        expect(attachable(), 'free at the start').toBe(true);
        // attaches that throw: to a Univer that holds another workbook (REQ-AD131); with an undo policy it cannot keep
        const a = checkedUniver();
        another(a);
        expect(thrown(() => new UniverEditor(a, { undo: 'any' })).code).toBe('shared-univer');
        expect(attachable(), 'after shared-univer').toBe(true);
        const b = checkedUniver();
        expect(() => new UniverEditor({ ...b, undo: undefined }, { undo: 'structure' })).toThrow(/undo policy/);
        expect(attachable(), 'after the undo policy refused').toBe(true);
        // dispose: the editor ends (`disposed`)
        const x = checked();
        expect(attachable(), 'held').toBe(false);
        x.ed.dispose();
        expect(attachable(), 'after dispose').toBe(true);
        expect([x.ed.ended?.code, thrown(() => x.ed.flush()).code, thrown(() => x.ed.load(initialBook())).code, attachable()], 'ended, and its load takes nothing').toEqual(['disposed', 'disposed', 'disposed', true]);
        // the stop of REQ-AD131 (capture's `halt`, `Stable.halt`)
        const y = checked();
        await rest(y);
        another(y.h);
        expect(thrown(() => y.ed.flush()).code).toBe('shared-univer');
        expect(y.ed.settled, 'the procedure stopped (`Stable.halt`): settled').toBe(true);
        expect(attachable(), 'after the stop').toBe(true);
        // a load after it will not take the place while another editor holds it: nothing written, the place as it was
        const z = checked();
        y.h.univer.__getInjector().get(IUniverInstanceService).disposeUnit('wbB');
        const shown = digestBook(readBook(y.h));
        const e = thrown(() => y.ed.load(bookB()));
        expect([e.code, e.message.startsWith('UniverEditor: will not load:')]).toEqual(['shared-runtime', true]);
        expect(digestBook(readBook(y.h)), 'nothing written').toBe(shown);
        expect(attachable(), 'the other holds it still').toBe(false);
        // the Univer disposed under its editor: it ends (`univer-disposed`)
        await rest(z);
        z.h.dispose();
        expect(attachable(), 'after the Univer was disposed').toBe(true);
        expect([z.ed.ended?.code, thrown(() => z.ed.flush()).code, z.ed.settled]).toEqual(['univer-disposed', 'univer-disposed', true]);
        // now the load takes it again
        y.ed.load(initialBook());
        expect(attachable(), 'the load took it').toBe(false);
        expect(y.ed.flush()).toEqual([]);
        await rest(y);
        // the workbook disposed under its editor: it ends (`workbook-disposed`), and no load takes the place again
        y.h.univer.__getInjector().get(IUniverInstanceService).disposeUnit('wb');
        expect(attachable(), 'after the workbook was disposed').toBe(true);
        expect([y.ed.ended?.code, thrown(() => y.ed.flush()).code, thrown(() => y.ed.load(initialBook())).code], 'ended').toEqual(['workbook-disposed', 'workbook-disposed', 'workbook-disposed']);
        expect(attachable(), 'after the load that threw').toBe(true);
        y.ed.dispose();
        // a load that throws after it took the place gives it back: an editor stopped (the place given up), the other
        // workbook gone, a load whose write a listener of the host's throws on
        const v = checked();
        another(v.h);
        expect(attachable(), 'after the stop').toBe(true);
        v.h.univer.__getInjector().get(IUniverInstanceService).disposeUnit('wbB');
        let armed = true;
        v.h.commands.onCommandExecuted((_info, options) => {
            if (!armed || !options?.fromCollab) return;
            armed = false;
            throw new Error('a listener of the load threw');
        });
        expect(thrown(() => v.ed.load(bookB())).code).toBe('apply-failed');
        expect([armed, attachable()], 'after a load that took the place and threw').toEqual([false, true]);
        v.ed.load(bookB());
        expect(attachable(), 'a load that did not throw keeps it').toBe(false);
        v.ed.dispose();
    });

    it('a session that ends gives the place up (07 REQ-C55); one started again on that editor takes it again, or is refused at its start while another holds it (07 REQ-C64); the fatal end after the stop of REQ-AD131 holds nothing', async () => {
        const storage = new MemoryStorage();
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage, create: () => initialBook(), room: { clientId: (key) => key }, now: () => clock.t });
        const net = new Net(hub);
        let n = 0;
        const sessionOf = (editor: UniverEditor, unit: string, name: string) => {
            const s = new Session({ unit, editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => `${name}#${n++}`, firstSeq: () => 0 });
            open.push({ dispose: () => s.close() });
            return s;
        };
        const ha = checkedUniver();
        const ea = new UniverEditor(ha, { undo: 'never' });
        open.push(ea);
        const sa = sessionOf(ea, 'doc', 'A');
        sa.start();
        await net.settle();
        expect(sa.phase).toBe('live');
        expect(attachable(), 'A synchronises').toBe(false);
        sa.close();
        expect(attachable(), 'A\'s session closed').toBe(true);
        // a client of another document, in the same runtime
        const hc = checkedUniver('wbC');
        const ec = new UniverEditor(hc, { undo: 'never' });
        open.push(ec);
        const sc = sessionOf(ec, 'doc2', 'C');
        sc.start();
        await net.settle();
        expect(sc.phase).toBe('live');
        // a new session on A's editor: refused at its start and left as it was, not started
        const sa2 = sessionOf(ea, 'doc', 'A2');
        expect(thrown(() => sa2.start()).code).toBe('shared-runtime');
        await net.settle();
        expect(sa2.phase).toBe('connecting');
        // C's session ends: A's starts
        sc.close();
        sa2.start();
        await net.settle();
        expect(sa2.phase).toBe('live');
        expect(attachable(), 'A synchronises again').toBe(false);
        // A's Univer comes to hold another workbook: the stop gives the place up at once; the session ends with LOAD_FAILED
        another(ha);
        ha.instances.focusUnit('wbB');
        expect(await ha.commands.executeCommand(RemoveRowCommand.id, { unitId: 'wbB', subUnitId: 's1', range: rows(1, 1) })).toBe(true);
        expect(attachable(), 'after the stop').toBe(true);
        for (let i = 0; i < 20 && sa2.phase !== 'closed'; i++) {
            await net.settle();
            clock.advance(60_000);
            await pause(0);
        }
        expect(sa2.phase).toBe('closed');
        expect(attachable(), 'after LOAD_FAILED').toBe(true);
    });

    it('LIM-AD41 after it: the editor of a second document will not attach beside the first; what is left is the host\'s, a Univer with no editor computing beside it (04 §4 forbids it), and that can still bring the other result', async () => {
        const model = bookFromJson(SEED_13178);
        const other = cloneBook(model);
        for (const sh of other.sheets.values()) for (const row of sh.cells.values()) for (const [c, x] of row) if (typeof x.c?.f === 'string') row.set(c, { ...x, c: { f: `=SEQUENCE(3,1,${c + 7})*1` } } as never);
        const o = await oracle(model);
        const c1c4 = (h: Headless) => {
            const s = shownState(h);
            return `C1 ${s.get('s1!0,2')} C4 ${s.get('s1!3,2')}`;
        };
        const seen = new Map<string, number>();
        for (let i = 0; i < 6; i++) {
            const x = checked(model);
            expect(thrown(() => new UniverEditor(checkedUniver('wb2'), { undo: 'any' })).code).toBe('shared-runtime');
            // what the host must not do: a Univer with no editor computing at the same time
            const bare = headless(other, { formula: true, checkRuntime: true, unitId: 'bare' });
            open.push(bare);
            await pause(3 * (i % 3));
            const busy = (async () => {
                while (!x.ed.settled) {
                    calculateAll(bare);
                    expect(await engineSettled([bare])).toBe(true);
                }
            })();
            await rest(x);
            await busy;
            seen.set(c1c4(x.h), (seen.get(c1c4(x.h)) ?? 0) + 1);
            expect(shownDiff(o, shownState(x.h), 20).map((d) => d.split(':')[0]).filter((k) => k !== 's1!0,2' && k !== 's1!3,2')).toEqual([]);
            expect(c1c4(x.h)).toMatch(/^C1 (s:"#SPILL!"\|1|n:1\|2) C4 (s:"#SPILL!"\|1|n:1\|2)$/);
            x.ed.dispose();
        }
        console.log('LIM-AD41 with a Univer without an editor computing beside a checked one:', JSON.stringify([...seen]));
    });
});
