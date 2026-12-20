/**
 * Round 10: the guards of the stable result at rest that no test watched (R10A-B2): reviewer B's probes K1 to K6
 * (`.review-scratch/r10-adapters-b/k01-survivors.test.ts`, made project tests), and the tests that kill the reviewers'
 * surviving mutants the triage record lists (B's s12, s13, s17, s19, s20, s25, c03, c06, e01, h01; A's RA2, RA3, RA4).
 * Each names the mutants it kills. The last one (B's p01) kills nothing: it is the experiment behind p01's retirement
 * (`rowsShown`'s `clearDependencyTreeCache` makes no difference to SUBTOTAL and AGGREGATE over INDIRECT or OFFSET either),
 * kept as a test of REQ-AD112.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { SetRangeValuesCommand, SetRowHiddenCommand } from '@univerjs/sheets';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { UniverEditor } from '../src/index';
import { dirty } from '../src/univer/engine';
import { Stable } from '../src/univer/stable';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { modelOf, SHAPES } from '../../testkit/src/stable-shapes';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) x.dispose();
});

interface Side {
    h: Headless;
    ed: UniverEditor;
}
const START = 'formula.mutation.set-formula-calculation-start';
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}
function joiner(doc: Book): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(doc));
    return { h, ed };
}
const rest = async (...s: Side[]) => expect(await engineSettled(s.map((x) => x.h)), 'at rest').toBe(true);
const runs = (s: Side) => s.ed.capture.stable.done.map((r) => `${r.passes}${r.converged ? '' : '!'}`);

async function isStable(s: Side, what: string): Promise<void> {
    const o = await stableFresh(cloneBook(s.ed.model));
    try {
        expect(shownDiff(shownState(o.h), shownState(s.h)), `the stable result (${what})`).toEqual([]);
    } finally {
        o.h.dispose();
    }
}

/** the model plus a sheet of `n` formulas `=A{r}+1`: a calculation long enough for the engine to be stopped (every 500 formulas) */
function withFiller(model: Book, n: number): Book {
    const b = cloneBook(model);
    const cellData: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < n; r++) cellData[r] = { 0: { v: r, t: 2 }, 1: { f: `=A${r + 1}+1` } };
    b.sheets.set('s9', extractSheet({ name: 'Filler', rowCount: n + 2, columnCount: 4, cellData } as never));
    b.order.push('s9');
    return b;
}

/** A moment into the first pass from now: a trigger of the engine that is no edit (as another workbook's would be). */
function stopFirstPass(s: Side): { fired: () => number } {
    let fired = 0;
    const sub = s.h.commands.onMutationExecutedForCollab((info) => {
        if (info.id !== START || fired > 0 || !s.ed.capture.stable.passing) return;
        fired++;
        setTimeout(() => dirty(s.h, 's9', [{ startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }]), 5);
    });
    open.push({ dispose: () => sub.dispose() });
    return { fired: () => fired };
}

describe('K1 a run ended by a calculation stopped for something that is no edit [B s12, A RA2; REQ-AD121, ASM-AD72, ASM-AD73]', () => {
    it('the engine stops the forced pass: the run comes again and ends on the stable result', async () => {
        const j = joiner(withFiller(modelOf(SHAPES['B3 minimal (p05)']!), 3000));
        await rest(j);
        const before = runs(j).length;
        const stop = stopFirstPass(j);
        // Tab2!C1, which TRANSPOSE reads: a run is due (REQ-AD211)
        expect(await j.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: j.h.unitId, subUnitId: 's2', range: at(0, 2), value: { v: 77 } })).toBe(true);
        j.ed.flush();
        await rest(j);
        expect(stop.fired(), 'the pass was started').toBe(1);
        expect(j.ed.capture.stable.interrupted, 'the run was ended by the stopped calculation').toBeGreaterThan(0);
        expect(runs(j).length, 'and came again').toBeGreaterThan(before);
        await isStable(j, 'K1');
    });
    it('the first run of a workbook nobody edited (a Univer made from the model): stopped, it is due again (B s19)', async () => {
        const model = withFiller(modelOf(SHAPES['B3 minimal (p05)']!), 3000);
        const h = headless(cloneBook(model), { formula: true });
        open.push(h);
        // the editor's first run begins at its first rest, after the listener below is there
        const s: Side = { h, ed: new UniverEditor(h, { undo: 'any' }) };
        open.push(s.ed);
        const stop = stopFirstPass(s);
        await rest(s);
        expect(stop.fired(), 'the pass was started').toBe(1);
        expect(s.ed.capture.stable.interrupted).toBe(1);
        expect(runs(s)).toEqual(['3']);
        await isStable(s, 's19');
    });
});

describe('K2 a load into an editor at rest [B s20, e01; REQ-AD122 1]', () => {
    it('a workbook with neither array nor circular reference: the loaded workbook has its run', async () => {
        const a = joiner(modelOf(SHAPES.plain!));
        await rest(a);
        expect(runs(a)).toEqual(['2']);
        a.ed.load(cloneBook(modelOf(SHAPES.plain!)));
        await rest(a);
        expect(runs(a)).toEqual(['2', '2']);
    });
});

describe('K3 rest waits while the host is busy [B s13; REQ-AD116 1, 2]', () => {
    it('while the host says busy, no run starts; when it is not, it does', async () => {
        const h = headless(modelOf(SHAPES['B3 minimal (p05)']!), { formula: true });
        open.push(h);
        await engineSettled([h], undefined, true);
        let busy = true;
        const on: boolean[] = [];
        const st = new Stable(h, { quietly: (fn) => fn(), arrays: () => undefined, blanks: () => undefined, busy: () => busy, stabilizing: (x) => void on.push(x) }, { rest: 10 });
        open.push(st);
        await pause(150);
        expect(on, 'a run started while busy').toEqual([]);
        busy = false;
        await pause(60);
        expect(on, 'the run after the host was not busy').toEqual([true]);
    });
});

// K4 (B's s25: another workbook's circular reference in the same Univer) is gone since round 11: an editor no longer
// shares its Univer with another workbook (REQ-AD131; refused or stopped, `adapters.r11.test.ts`), so no calculation
// lists another workbook's circular reference while the procedure runs; mutant A337 is retired with that argument
// (`2026-12-11-r11-triage-adapters`).

describe('K5 a mutation whose report has not come, not yet marked as one that never will [B s13, c03; A RA4; REQ-AD116 2]', () => {
    it('holds rest off (no run, not settled) until a later task has marked it', async () => {
        const h = headless(cloneBook(modelOf(SHAPES['B3 minimal (p05)']!)), { formula: true });
        open.push(h);
        const q: Array<() => void> = [];
        const ed = new UniverEditor(h, { undo: 'never', rest: 50, later: (fn) => void q.push(fn) });
        open.push(ed);
        const side = { h, ed };
        await rest(side);
        const before = runs(side).length;
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'sheet.mutation.insert-row') throw new Error('a broken plugin');
        });
        expect(() => h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: h.unitId, subUnitId: 's1', range: { startRow: 20, endRow: 20, startColumn: 0, endColumn: 5 } })).toThrow(/broken plugin/);
        sub.dispose();
        await pause(400);
        expect(runs(side).length, 'a run started while a report was outstanding').toBe(before);
        expect(ed.settled, 'settled while a report was outstanding').toBe(false);
        for (const fn of q.splice(0)) fn();
        await rest(side);
        expect(runs(side).length, 'the run came once the record was marked').toBe(before + 1);
    });
});

describe('K6 a row height the renderer measured is no edit [B c06; REQ-AD121]', () => {
    it('does not end a run', async () => {
        const j = joiner(modelOf(SHAPES['B3 minimal (p05)']!));
        await rest(j);
        const before = runs(j).length;
        let sent = 0;
        const sub = j.h.commands.onMutationExecutedForCollab((info) => {
            if (info.id !== START || sent > 0 || !j.ed.capture.stable.passing) return;
            sent++;
            j.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-auto-height', { unitId: j.h.unitId, subUnitId: 's1', rowsAutoHeightInfo: [{ row: 2, autoHeight: 61 }] });
        });
        open.push({ dispose: () => sub.dispose() });
        // Tab2!C1, which TRANSPOSE reads: a run is due (REQ-AD211)
        expect(await j.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: j.h.unitId, subUnitId: 's2', range: at(0, 2), value: { v: 5 } })).toBe(true);
        j.ed.flush();
        const interrupted = j.ed.capture.stable.interrupted;
        await rest(j);
        expect(sent, 'the pass was started').toBe(1);
        expect(j.ed.capture.stable.interrupted - interrupted, 'a measured row height ended a run').toBe(0);
        expect(runs(j).length).toBe(before + 1);
    });
});

describe('a workbook whose only order dependence is a circular reference [B s17; REQ-AD122 2]', () => {
    it('after an edit the cycle does not read, a run follows: the condition is the workbook, not the edit (a value no formula reads is no such edit, REQ-AD211)', async () => {
        const j = joiner(modelOf(SHAPES['circular pair']!));
        await rest(j);
        expect(runs(j)).toHaveLength(1);
        // a value no formula reads: no run, the stable result all the same (round 20, REQ-AD211)
        expect(await j.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: j.h.unitId, subUnitId: 's3', range: at(7, 5), value: { v: 1 } })).toBe(true);
        j.ed.flush();
        await rest(j);
        expect(runs(j), 'a value no formula reads').toHaveLength(1);
        await isStable(j, 's17, a value no formula reads');
        // a row of Tab3 hidden: an edit the cycle does not read either
        expect(await j.h.commands.executeCommand(SetRowHiddenCommand.id, { unitId: j.h.unitId, subUnitId: 's3', ranges: [{ startRow: 7, endRow: 7, startColumn: 0, endColumn: 5 }] })).toBe(true);
        // due at the edit, not only once the engine's next end lists the cycle again: until then the host would be told
        // that Univer shows the stable result (REQ-AD116)
        expect(j.ed.settled, 'settled right after the edit').toBe(false);
        j.ed.flush();
        await rest(j);
        expect(runs(j)).toHaveLength(2);
        await isStable(j, 's17');
    });
});

describe('a document mutation capture makes quietly at a flush is an edit too [A RA3; REQ-AD121, REQ-AD127]', () => {
    it('a value beyond the column count, dropped at the flush after a run came to its end: the run end is not put back', async () => {
        const b = emptyBook();
        b.props.name = 'Book';
        const cellData = { 0: { 0: { f: '=H1+1' }, 1: { f: '=SUM(A3:H3)' }, 4: { f: '=E2+1' } }, 1: { 4: { f: '=E1+1' } }, 2: { 0: { v: 1, t: 2 } } };
        b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: 6, columnCount: 6, cellData } as never));
        b.order.push('s1');
        const j = joiner(b);
        await rest(j);
        const ws = () => j.h.instances.getUnit<any>(j.h.unitId)!.getSheetBySheetId('s1');
        const shown = () => [ws().getCell(0, 0)?.v, ws().getCell(0, 1)?.v];
        expect(shown()).toEqual([1, 1]);
        // an application's own write beyond the six columns (H1, H3): an edit; a run comes to its end before any flush
        j.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: j.h.unitId, subUnitId: 's1', cellValue: { 0: { 7: { v: 5, t: 2 } }, 2: { 7: { v: 5, t: 2 } } } });
        await rest(j);
        const before = shown();
        // the flush drops what lies beyond the counts (`dropBeyond`, quietly, a set-range-values of this workbook)
        j.ed.flush();
        await rest(j);
        await isStable(j, `RA3: the engine read ${JSON.stringify(before)} beyond the counts`);
    });
});

describe('the comparison of shown states reaches 64 x 26 cells [B h01; REQ-AD124]', () => {
    it('two Univers that differ only at row 21, column K are told apart', () => {
        const book = (v: number): Book => {
            const b = emptyBook();
            b.props.name = 'Book';
            b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: 30, columnCount: 12, cellData: { 0: { 0: { v: 1, t: 2 } }, 20: { 10: { v, t: 2 } } } } as never));
            b.order.push('s1');
            return b;
        };
        const a = headless(book(1));
        const b = headless(book(2));
        open.push(a, b);
        expect(shownDiff(shownState(a), shownState(b))).toEqual(['s1!20,10: n:1|2 vs n:2|2']);
    });
});

describe('a row hidden by the row data mutation, under SUBTOTAL over INDIRECT and OFFSET [B p01; REQ-AD112, ASM-AD51]', () => {
    for (const hide of [2, 0]) {
        it(`row ${hide + 1} hidden: the sums skip it, as in a fresh Univer`, async () => {
            const b = emptyBook();
            b.props.name = 'Book';
            const cellData = {
                0: { 0: { v: 1, t: 2 }, 1: { f: '=SUBTOTAL(109,INDIRECT("A1:A5"))' } },
                1: { 0: { v: 2, t: 2 }, 1: { f: '=SUBTOTAL(109,OFFSET(A1,0,0,5,1))' } },
                2: { 0: { v: 3, t: 2 }, 1: { f: '=AGGREGATE(9,5,INDIRECT("A1:A5"))' } },
                3: { 0: { v: 4, t: 2 } },
                4: { 0: { v: 5, t: 2 } },
                6: { 3: { f: '=SUBTOTAL(109,A1:A5)' } },
            };
            b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: 10, columnCount: 6, cellData } as never));
            b.order.push('s1');
            const j = joiner(b);
            await rest(j);
            j.h.commands.syncExecuteCommand('sheet.mutation.set-row-data', { unitId: j.h.unitId, subUnitId: 's1', rowData: { [hide]: { hd: 1 } } });
            j.ed.flush();
            await rest(j);
            const ws = j.h.instances.getUnit<any>(j.h.unitId)!.getSheetBySheetId('s1');
            const sum = 15 - (hide + 1);
            expect([0, 1, 2].map((r) => ws.getCell(r, 1)?.v).concat(ws.getCell(6, 3)?.v)).toEqual([sum, sum, sum, sum]);
            await isStable(j, 'p01');
        });
    }
});
