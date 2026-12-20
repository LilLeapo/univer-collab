/**
 * Round 15 of the Univer adapters, reviewer A's findings and the executor rule (docs/reviews/2026-12-14-r15-triage-adapters.md).
 *
 * - R15A-A1 (REQ-AD158 item 2 as corrected, REQ-AD171, ASM-AD116): the command executing a mutation is the command whose
 *   handler runs it; a mutation the application executes from a listener (a command's `onCommandExecuted`, its
 *   before-listeners, another mutation's listeners) is executed alone (A's P01, P02, P06 (3), P10). The formula plugin's
 *   own rewrite from the before-listener of the mutation it follows still counts as that mutation's (ASM-AD30, ASM-AD37).
 * - R15A-A4 (REQ-AD167, ASM-AD117, ASM-AD123, ASM-AD124, LIM-AD56, LIM-195): a mutation that is none of the adapters' own
 *   writes, executed while they write into Univer (`apply`, `load`, capture's quiet repairs), is refused at Univer's
 *   lookup and reported (A's P08, P13, P17; a structure command and a rename during `apply`). Why it is not captured: the
 *   adapters' later writes of the same `apply` overwrite it (the last test here, which passed silently on round 14's code).
 * - R15A-A5: REQ-AD102 for a command the formula plugin does not follow (A's P14 (a), mutant M5) and the `PLUGIN_SKIPS`
 *   side of REQ-AD159 (A's P15, mutant M2).
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { EditRefusal } from '../src/editor';
import { afterEach, describe, expect, it } from 'vitest';
import { CanceledError, CommandType, UniverInstanceType } from '@univerjs/core';
import { FUniver } from '@univerjs/core/facade';
import '@univerjs/sheets/facade';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { UniverEditor } from '../src/index';
import { WHILE_WRITING } from '../src/univer/capture';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';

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
const INSERT_BY_RANGE = 'sheet.command.insert-row-by-range';

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1): A1:A6 1..6, B1:B6 10..60, F1 `=A1+1`, F2 `=SUM(A1:A6)`; 20 rows, 8 columns. Tab2 (s2): the same values. */
function doc(extra: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[1]![5] = { f: '=SUM(A1:A6)' };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
    const d2: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d2[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: d2 } as never));
    b.order.push('s1', 's2');
    return b;
}

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
    refused: EditRefusal[];
}

/** A client (07's join path): a placeholder Univer with an editor, loaded with `book`; the runtime shared on purpose. */
function joiner(book: Book, name: string, setup?: (h: Headless, refused: EditRefusal[]) => void): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const refused: EditRefusal[] = [];
    setup?.(h, refused);
    const ed = new UniverEditor(h, { undo: 'any', onRefused: (r) => void refused.push(r) });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name, refused };
}

const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h));

function sheetOf(h: Headless, sheet: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}
const raw = (h: Headless, sheet: string, r: number, c: number): any => sheetOf(h, sheet)?.getCellMatrix().getValue(r, c);
const shown = (h: Headless, sheet: string, r: number, c: number): unknown => sheetOf(h, sheet)?.getCell(r, c)?.v;
const type = (s: Side, r: number, c: number, v: unknown) => s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: at(r, c), value: { v } });

/** The sides against the first, each against the stable result of the first's model, and their models' digests. */
async function compareSides(sides: Side[]): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    const { h: o, run } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    if (!run.converged) out.push(`(oracle: ${run.passes} passes, not converged)`);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), 8)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), 8)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}

const micro = async (n = 4) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
};

// ---------------------------------------------------------------------------------------------------------------
// R15A-A1: the executor is the command whose handler runs the mutation (REQ-AD158 item 2, REQ-AD171)
// ---------------------------------------------------------------------------------------------------------------

describe('R15A-A1: a lone mutation the application executes from a listener of a command counts as executed alone [REQ-AD158, REQ-AD171, REQ-AD101, REQ-AD102, ASM-AD116, LIM-189]', () => {
    type Where = 'outside any command (control)' | 'from onCommandExecuted of the followed command' | 'from a before-listener of the followed command' | 'from a before-listener of the command\'s own insert-row mutation';
    // A's P01: the user's insertion at row 11 (below every value), the application's lone insertion at the top of Tab1
    for (const where of ['outside any command (control)', 'from onCommandExecuted of the followed command', 'from a before-listener of the followed command', 'from a before-listener of the command\'s own insert-row mutation'] as Where[]) {
        it(`A's P01, ${where}: the author, the replica and the stable result agree at rest`, async () => {
            const A = joiner(doc(), 'A');
            const B = joiner(doc(), 'B');
            expect(await rest(A, B)).toBe(true);
            let fired = 0;
            const appInsertsTopRow = () => {
                fired++;
                A.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: A.h.unitId, subUnitId: 's1', range: range(0, 0, 0, 7) });
            };
            if (where === 'from onCommandExecuted of the followed command') A.h.commands.onCommandExecuted((info) => void (info.id === INSERT_BY_RANGE && fired === 0 && appInsertsTopRow()));
            if (where === 'from a before-listener of the followed command') A.h.commands.beforeCommandExecuted((info) => void (info.id === INSERT_BY_RANGE && fired === 0 && appInsertsTopRow()));
            if (where === 'from a before-listener of the command\'s own insert-row mutation') {
                A.h.commands.beforeCommandExecuted((info) => {
                    const p = info.params as { range?: { startRow?: number } } | undefined;
                    if (info.id === 'sheet.mutation.insert-row' && p?.range?.startRow === 10 && fired === 0) appInsertsTopRow();
                });
            }
            const ok = A.h.commands.syncExecuteCommand(INSERT_BY_RANGE, { unitId: A.h.unitId, subUnitId: 's1', range: range(10, 10, 0, 7), direction: 'up' });
            if (where === 'outside any command (control)') appInsertsTopRow();
            const ops = A.ed.flush();
            B.ed.apply(ops);
            expect(await rest(A, B)).toBe(true);
            const diff = await compareSides([A, B]);
            const log = `${where}: ${ok}, fired ${fired}; ops ${JSON.stringify(ops.map((o) => o.t))}; F3 A ${String(shown(A.h, 's1', 2, 5))} B ${String(shown(B.h, 's1', 2, 5))}`;
            // before the fix (R15A-A1): from onCommandExecuted, `stable~A s1!2,5: n:15|2 vs (nothing)`; from the mutation's
            // before-listener, `stable~A s1!2,5: n:15|2 vs n:21|2`
            expect([ok, fired, diff], log).toEqual([true, 1, []]);
            expect(shown(A.h, 's1', 2, 5), log).toBe(15);
        });
    }

    // A's P10: Univer's own insert-row command, whose handler executes insert-row-by-range
    for (const listened of ['sheet.command.insert-row', INSERT_BY_RANGE]) {
        it(`A's P10: a lone insert-row from onCommandExecuted of ${listened}, inside Univer's insert-row command: agree at rest`, async () => {
            const A = joiner(doc(), 'A');
            const B = joiner(doc(), 'B');
            expect(await rest(A, B)).toBe(true);
            let fired = 0;
            A.h.commands.onCommandExecuted((info) => {
                if (info.id !== listened || fired++ > 0) return;
                A.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: A.h.unitId, subUnitId: 's1', range: range(0, 0, 0, 7) });
            });
            const ok = await A.h.commands.executeCommand('sheet.command.insert-row', { unitId: A.h.unitId, subUnitId: 's1', range: range(10, 10, 0, 7), direction: 'up' });
            B.ed.apply(A.ed.flush());
            expect(await rest(A, B)).toBe(true);
            // before the fix, for insert-row-by-range: `stable~A s1!2,5: n:15|2 vs (nothing)`
            expect([ok, fired, await compareSides([A, B])]).toEqual([true, 1, []]);
        });
    }

    // A's P02: lone mutations from onCommandExecuted of the user's own set-range-values command
    for (const inFrame of [false, true]) {
        const where = inFrame ? 'from onCommandExecuted of the user\'s command' : 'after the command returned (control)';
        it(`A's P02 (a), ${where}: a lone rename to a name in use is repaired, not refused [REQ-AD65]`, async () => {
            const A = joiner(doc(), 'A');
            const B = joiner(doc(), 'B');
            expect(await rest(A, B)).toBe(true);
            let renamed: unknown = 'not run';
            const rename = () => void (renamed = A.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: A.h.unitId, subUnitId: 's1', name: 'Tab2' }));
            let once = inFrame;
            A.h.commands.onCommandExecuted((info) => {
                if (once && info.id === SetRangeValuesCommand.id) {
                    once = false;
                    rename();
                }
            });
            expect(type(A, 11, 7, 'typed')).toBe(true);
            if (!inFrame) rename();
            await micro();
            B.ed.apply(A.ed.flush());
            expect(await rest(A, B)).toBe(true);
            // before the fix, from the listener: `rename returned false; refused ["sheet.mutation.set-worksheet-name: sheet name already in use"]`
            expect([renamed, A.refused.map((r) => r.reason)]).toEqual([true, []]);
            expect(await compareSides([A, B])).toEqual([]);
        });

        it(`A's P02 (b), ${where}: a lone merge stays and is sent when a lone mutation after it is refused`, async () => {
            const A = joiner(doc(), 'A');
            const B = joiner(doc(), 'B');
            expect(await rest(A, B)).toBe(true);
            const results: unknown[] = [];
            const both = () => {
                results.push(A.h.commands.syncExecuteCommand('sheet.mutation.add-worksheet-merge', { unitId: A.h.unitId, subUnitId: 's1', ranges: [range(14, 15, 0, 1)] }));
                results.push(A.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: A.h.unitId, subUnitId: 's1', rowCount: 0 }));
            };
            let once = inFrame;
            A.h.commands.onCommandExecuted((info) => {
                if (once && info.id === SetRangeValuesCommand.id) {
                    once = false;
                    both();
                }
            });
            expect(type(A, 11, 7, 'typed')).toBe(true);
            if (!inFrame) both();
            await micro();
            const ops = A.ed.flush();
            B.ed.apply(ops);
            expect(await rest(A, B)).toBe(true);
            const merges = (s: Side) => sheetOf(s.h, 's1').getMergeData().length;
            // before the fix, from the listener: `ops ["cells.set"]; merges A 0 B 0`
            expect([results, merges(A), merges(B), ops.some((o) => o.t === 'merges.add')]).toEqual([[true, false], 1, 1, true]);
            expect(await compareSides([A, B])).toEqual([]);
        });
    }

    /** A's P06: a command of the test's own whose handler writes H12, and the editor's `executorOf`. */
    function own() {
        const A = joiner(doc(), 'A');
        let params: object | undefined;
        A.h.commands.registerCommand({
            id: 'test.command.write',
            type: CommandType.COMMAND,
            handler: () => {
                params = { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 11: { 7: { v: 7, t: 2 } } } };
                return A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', params);
            },
        });
        const write = (v: number): object => {
            const p = { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 12: { 7: { v, t: 2 } } } };
            A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', p);
            return p;
        };
        const executor = (p: object | undefined) => A.ed.capture.execution?.executorOf(p)?.id;
        return { A, write, executor, params: () => params };
    }

    for (const where of ['onCommandExecuted', 'the collab listener of its own mutation', 'a before-listener of its own mutation', 'its before-listener'] as const) {
        it(`A's P06 (3): a lone mutation from ${where} of a command executed synchronously: alone; the handler's own: the command's`, () => {
            const { A, write, executor, params } = own();
            let lone: object | undefined;
            const isOwn = (info: { id: string; params?: unknown }) => info.id === 'sheet.mutation.set-range-values' && (info.params as { cellValue?: Record<number, unknown> } | undefined)?.cellValue?.[11] !== undefined;
            if (where === 'onCommandExecuted') A.h.commands.onCommandExecuted((info) => void (info.id === 'test.command.write' && !lone && (lone = write(10))));
            if (where === 'the collab listener of its own mutation') A.h.commands.onMutationExecutedForCollab((info) => void (isOwn(info) && !lone && (lone = write(10))));
            if (where === 'a before-listener of its own mutation') A.h.commands.beforeCommandExecuted((info) => void (isOwn(info) && !lone && (lone = write(10))));
            if (where === 'its before-listener') A.h.commands.beforeCommandExecuted((info) => void (info.id === 'test.command.write' && !lone && (lone = write(10))));
            expect(A.h.commands.syncExecuteCommand('test.command.write')).toBe(true);
            // before the fix: the lone mutation's executor `test.command.write`
            expect([executor(lone), executor(params())]).toEqual([undefined, 'test.command.write']);
        });
    }

    it('the formula plugin\'s own rewrite from the before-listener of a command\'s mutation still counts as that command\'s (ASM-AD30, ASM-AD37)', () => {
        // a shared formula: B10 `=A1*2` the primary, B11 a member; a value typed over the primary makes the plugin rewrite B11
        const A = joiner(doc({ 9: { 1: { f: '=A1*2', si: 'g1' } }, 10: { 1: { si: 'g1' } } }), 'A');
        const nested: object[] = [];
        A.h.commands.onCommandExecuted((info, options) => {
            if (info.id === 'sheet.mutation.set-range-values' && options?.fromFormula && options?.onlyLocal) nested.push(info.params as object);
        });
        expect(type(A, 9, 1, 5)).toBe(true);
        expect(nested.length).toBeGreaterThan(0);
        expect(nested.map((p) => A.ed.capture.execution?.executorOf(p)?.id)).toEqual(nested.map(() => SetRangeValuesCommand.id));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R15A-A4: a host's edit made while the adapters write into Univer is refused, visibly (REQ-AD167)
// ---------------------------------------------------------------------------------------------------------------

describe('R15A-A4: a host command (or lone mutation) executed while the editor applies or loads is refused and reported, never lost [REQ-AD167, REQ-AD12, ASM-AD117, ASM-AD123, ASM-AD124, LIM-195]', () => {
    /** On B: a host collab listener that reacts to a write of A1 with `react`, once. */
    function reacting(B: Side, react: () => unknown): { fired: number; result: unknown } {
        const out = { fired: 0, result: undefined as unknown };
        B.h.commands.onMutationExecutedForCollab((info) => {
            const cv = (info.params as { cellValue?: Record<number, Record<number, unknown>> } | undefined)?.cellValue;
            if (info.id === 'sheet.mutation.set-range-values' && cv?.[0]?.[0] !== undefined && out.fired === 0) {
                out.fired++;
                out.result = react();
            }
        });
        return out;
    }

    for (const remote of [false, true]) {
        it(`A's P08, ${remote ? 'the remote write' : 'a local write (control)'} to A1 makes B's host write H5: ${remote ? 'refused, reported, nothing of it anywhere, no failure' : 'captured and sent'}`, async () => {
            const A = joiner(doc(), 'A');
            const B = joiner(doc(), 'B');
            expect(await rest(A, B)).toBe(true);
            const host = reacting(B, () => B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(4, 7), value: { v: 'auto' } }));
            if (remote) {
                expect(type(A, 0, 0, 100)).toBe(true);
                // before the fix: `apply-mismatch` here, capture failed, and the session loaded the workbook again
                expect(() => B.ed.apply(A.ed.flush())).not.toThrow();
            } else {
                expect(type(B, 0, 0, 100)).toBe(true);
            }
            await rest(A, B);
            A.ed.apply(B.ed.flush());
            await micro();
            await rest(A, B);
            const h5 = [raw(A.h, 's1', 4, 7)?.v ?? null, raw(B.h, 's1', 4, 7)?.v ?? null];
            if (remote) {
                expect([host.fired, host.result, h5, B.refused.map((r) => [r.mutation, r.reason])]).toEqual([1, false, [null, null], [['sheet.mutation.set-range-values', WHILE_WRITING]]]);
            } else {
                expect([host.fired, host.result, h5, B.refused]).toEqual([1, true, ['auto', 'auto'], []]);
            }
            expect(B.ed.ended).toBeUndefined();
            expect(await compareSides([A, B])).toEqual([]);
        });
    }

    it('A\'s P13: a host writing on the facade\'s SheetValueChanged: each write during `apply` refused and reported, `apply` never fails, the clients agree; the host\'s write on the user\'s own edit is sent', async () => {
        const A = joiner(doc(), 'A');
        const B = joiner(doc(), 'B');
        expect(await rest(A, B)).toBe(true);
        const api = FUniver.newAPI(B.h.univer) as any;
        let fired = 0;
        api.addEvent(api.Event.SheetValueChanged, (p: any) => {
            for (const r of p.effectedRanges ?? []) {
                const row = r.getRow?.();
                if (r.getColumn?.() !== 0 || typeof row !== 'number') continue;
                const h = api.getActiveWorkbook()?.getSheetBySheetId('s1')?.getRange(row, 7);
                if (!h || h.getValue() === 'auto') continue;
                fired++;
                h.setValue('auto');
            }
        });
        for (const r of [0, 1, 2]) {
            expect(type(A, r, 0, 100 + r)).toBe(true);
            // before the fix: 3 of 3 `apply-mismatch`, and the host's writes gone after the load
            expect(() => B.ed.apply(A.ed.flush())).not.toThrow();
            await rest(A, B);
            A.ed.apply(B.ed.flush());
            await rest(A, B);
        }
        await micro();
        expect([fired, B.refused.length, [0, 1, 2].map((r) => raw(B.h, 's1', r, 7)?.v ?? null)]).toEqual([3, 3, [null, null, null]]);
        expect(await compareSides([A, B])).toEqual([]);
        // the control: B's user's own edit; the host's write is captured and sent
        expect(type(B, 3, 0, 7)).toBe(true);
        A.ed.apply(B.ed.flush());
        await rest(A, B);
        expect([raw(A.h, 's1', 3, 7)?.v, raw(B.h, 's1', 3, 7)?.v]).toEqual(['auto', 'auto']);
    });

    const LOCAL = 'app.command.r15-local-insert';
    for (const what of ['a structure command (insert-row-by-range)', 'a rename (set-worksheet-name)', 'a lone insert-row mutation', 'a command of its own whose insert-row carries `onlyLocal` (a command executes it: no side effect of the write)'] as const) {
        it(`a host reacting to a remote write with ${what} during \`apply\`: refused, reported, the clients agree`, async () => {
            const A = joiner(doc(), 'A');
            const B = joiner(doc(), 'B');
            expect(await rest(A, B)).toBe(true);
            B.h.commands.registerCommand({
                id: LOCAL,
                type: CommandType.COMMAND,
                handler: () => B.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: B.h.unitId, subUnitId: 's1', range: range(0, 0, 0, 7) }, { onlyLocal: true }),
            });
            const host = reacting(B, () => {
                if (what.startsWith('a command of its own')) return B.h.commands.syncExecuteCommand(LOCAL, {});
                if (what.startsWith('a structure')) return B.h.commands.syncExecuteCommand(INSERT_BY_RANGE, { unitId: B.h.unitId, subUnitId: 's1', range: range(5, 5, 0, 7), direction: 'up' });
                if (what.startsWith('a rename')) return B.h.commands.syncExecuteCommand('sheet.command.set-worksheet-name', { unitId: B.h.unitId, subUnitId: 's2', name: 'Renamed' });
                return B.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: B.h.unitId, subUnitId: 's1', range: range(0, 0, 0, 7) });
            });
            expect(type(A, 0, 0, 100)).toBe(true);
            expect(() => B.ed.apply(A.ed.flush())).not.toThrow();
            await micro();
            await rest(A, B);
            expect([host.fired, host.result, B.refused.length > 0, B.refused.every((r) => r.reason === WHILE_WRITING)]).toEqual([1, false, true, true]);
            expect([sheetOf(B.h, 's1').getRowCount(), sheetOf(B.h, 's2').getName(), B.ed.flush()]).toEqual([20, 'Tab2', []]);
            expect(await compareSides([A, B])).toEqual([]);
        });
    }

    it('A\'s P17, `load`: the host\'s command during the load is refused and reported (round 14: it returned true and the load wiped it); the clients agree', async () => {
        const A = joiner(doc(), 'A');
        const B = joiner(doc(), 'B');
        expect(await rest(A, B)).toBe(true);
        expect(type(A, 0, 0, 100)).toBe(true);
        A.ed.flush();
        const host = reacting(B, () => B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(0, 7), value: { v: 'auto' } }));
        B.ed.load(cloneBook(A.ed.model));
        await micro();
        await rest(A, B);
        expect([host.fired, host.result, B.refused.map((r) => r.reason), B.ed.flush(), raw(B.h, 's1', 0, 7)?.v ?? null]).toEqual([1, false, [WHILE_WRITING], [], null]);
        expect(await compareSides([A, B])).toEqual([]);
    });

    it('why it is refused, not captured: a later operation of the same `apply` writes the cell the host wrote; round 14 dropped the host\'s write silently (its command returned true)', async () => {
        const A = joiner(doc(), 'A');
        const B = joiner(doc(), 'B');
        expect(await rest(A, B)).toBe(true);
        const host = reacting(B, () => B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(4, 7), value: { v: 'auto' } }));
        // one `apply` of two operations (two flushes of A's, as a session's changeset may carry them): A1, then H5
        expect(type(A, 0, 0, 100)).toBe(true);
        const first = A.ed.flush();
        expect(type(A, 4, 7, 'remote')).toBe(true);
        const ops = [...first, ...A.ed.flush()];
        expect(ops.length).toBe(2);
        B.ed.apply(ops);
        await micro();
        await rest(A, B);
        // round 14: `host.result` true, nothing reported, H5 "remote": the host's completed edit gone without a word
        expect([host.fired, host.result, B.refused.length, raw(B.h, 's1', 4, 7)?.v]).toEqual([1, false, 1, 'remote']);
        expect(await compareSides([A, B])).toEqual([]);
    });

    it('not refused: what Univer\'s own controllers execute after a remote write, marked by its options (the formula plugin\'s rewrite of a shared formula, `onlyLocal`)', async () => {
        const book = doc({ 9: { 1: { f: '=A1*2', si: 'g1' } }, 10: { 1: { si: 'g1' } } });
        const A = joiner(book, 'A');
        const B = joiner(book, 'B');
        expect(await rest(A, B)).toBe(true);
        // a remote write over the primary: B's plugin rewrites the member, the adapters write it back (REQ-AD81)
        expect(type(A, 9, 1, 5)).toBe(true);
        expect(() => B.ed.apply(A.ed.flush())).not.toThrow();
        await micro();
        await rest(A, B);
        expect(B.refused).toEqual([]);
        expect(await compareSides([A, B])).toEqual([]);
    });

    it('LIM-AD56 (2): a host\'s lone mutation marked as Univer\'s own side effect (`onlyLocal`) during `apply` cannot be told from one, is not refused; the check after `apply` finds it and fails, loudly', async () => {
        const A = joiner(doc(), 'A');
        const B = joiner(doc(), 'B');
        expect(await rest(A, B)).toBe(true);
        const host = reacting(B, () => B.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: B.h.unitId, subUnitId: 's1', cellValue: { 6: { 7: { v: 'local' } } } }, { onlyLocal: true }));
        expect(type(A, 0, 0, 100)).toBe(true);
        let failed: unknown;
        try {
            B.ed.apply(A.ed.flush());
        } catch (e) {
            failed = (e as { code?: string }).code;
        }
        expect([host.fired, host.result, B.refused, failed]).toEqual([1, true, [], 'apply-mismatch']);
    });

    it('not refused: a row height Univer measured (`set-worksheet-row-auto-height`), executed by a host\'s reaction during `apply`, is local (R2A-9)', async () => {
        const A = joiner(doc(), 'A');
        const B = joiner(doc(), 'B');
        expect(await rest(A, B)).toBe(true);
        const host = reacting(B, () => B.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-auto-height', { unitId: B.h.unitId, subUnitId: 's1', rowsAutoHeightInfo: [{ row: 0, autoHeight: 40 }] }));
        expect(type(A, 0, 0, 100)).toBe(true);
        let failed: unknown;
        try {
            B.ed.apply(A.ed.flush());
        } catch (e) {
            failed = (e as { code?: string }).code;
        }
        expect([host.fired, host.result, B.refused, failed]).toEqual([1, true, [], undefined]);
    });

    it('not refused: Univer\'s freeze sync (`freezeSync: false`) after a remote insert-row above the frozen rows (`fromCollab`, ASM-AD117)', async () => {
        const book = doc();
        book.sheets.get('s1')!.props.freeze = { xSplit: 0, ySplit: 3, startRow: 3, startColumn: -1 };
        const side = (name: string): Side => {
            const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false, sheets: { freezeSync: false } } as never);
            open.push(h);
            const refused: EditRefusal[] = [];
            const ed = new UniverEditor(h, { undo: 'any', onRefused: (r) => void refused.push(r) });
            open.push(ed);
            ed.load(cloneBook(book));
            return { h, ed, name, refused };
        };
        const A = side('A');
        const B = side('B');
        expect(await rest(A, B)).toBe(true);
        const seen: string[] = [];
        // Univer's controller executes the freeze mutation from its listener of the remote insert-row, with that write's
        // options (`fromCollab`); its own before-listener then adds `onlyLocal` (ASM-AD117)
        B.h.commands.beforeCommandExecuted((info, options) => {
            if (info.id === 'sheet.mutation.set-frozen') seen.push(JSON.stringify(options ?? {}));
        });
        expect(A.h.commands.syncExecuteCommand(INSERT_BY_RANGE, { unitId: A.h.unitId, subUnitId: 's1', range: range(1, 1, 0, 7), direction: 'down' })).toBe(true);
        const ops = A.ed.flush();
        let failed: unknown;
        try {
            B.ed.apply(ops);
        } catch (e) {
            failed = (e as { code?: string }).code ?? String(e);
        }
        await micro();
        await rest(A, B);
        expect([failed, seen.length > 0 && seen.every((o) => o.includes('"fromCollab":true')), B.refused]).toEqual([undefined, true, []]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R15A-A5: tests for two round-14 rules (A's P14 (a), P15)
// ---------------------------------------------------------------------------------------------------------------

describe('R15A-A5: a structure mutation of a command the formula plugin does not follow is computed anew; a skipped command\'s trigger is set right [REQ-AD102, REQ-AD159]', () => {
    it('A\'s P14 (a): the application\'s own command executes an insert-row in its handler: a full calculation, the clients agree (mutant M5)', async () => {
        const A = joiner(doc(), 'A');
        const B = joiner(doc(), 'B');
        expect(await rest(A, B)).toBe(true);
        A.h.commands.registerCommand({
            id: 'app.command.top-row',
            type: CommandType.COMMAND,
            handler: () => A.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: A.h.unitId, subUnitId: 's1', range: range(0, 0, 0, 7) }),
        });
        expect(A.h.commands.syncExecuteCommand('app.command.top-row')).toBe(true);
        B.ed.apply(A.ed.flush());
        expect(await rest(A, B)).toBe(true);
        expect([shown(A.h, 's1', 2, 5), await compareSides([A, B])]).toEqual([15, []]);
    });

    for (const cut of [false, true]) {
        it(`A's P15: ${cut ? 'a host command cut short in the style command\'s before-listener' : 'the style command alone (control)'}: its set-range-values carries the style command as its trigger (mutant M2)`, () => {
            const A = joiner(doc(), 'A');
            const seen: unknown[] = [];
            A.h.commands.registerCommand({ id: 'host.command.cut', type: CommandType.COMMAND, handler: () => true });
            A.h.commands.beforeCommandExecuted((info) => {
                if (info.id === 'host.command.cut') throw new CanceledError();
                if (cut && info.id === 'sheet.command.set-style') A.h.commands.syncExecuteCommand('host.command.cut');
            });
            A.h.commands.onCommandExecuted((info) => void (info.id === 'sheet.mutation.set-range-values' && seen.push((info.params as { trigger?: unknown }).trigger)));
            const ok = A.h.commands.syncExecuteCommand('sheet.command.set-style', { unitId: A.h.unitId, subUnitId: 's1', range: at(11, 7), style: { type: 'bl', value: 1 } });
            expect([ok, seen[0]]).toEqual([true, 'sheet.command.set-style']);
        });
    }
});
