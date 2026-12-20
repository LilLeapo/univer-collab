/**
 * Round 14 of the Univer adapters (reviewer A's findings R14A-A1 to A6): the command executing a mutation as the adapters
 * know it, never as a command cut short left it on Univer's stack, and the `trigger` of each mutation set right for the
 * formula plugin (R14A-A1); `killing`'s functions whose result can be a reference (R14A-A2); the mutations neither of
 * capture's before-listeners heard (R14A-A3, A4); a mutation in flight at attach (R14A-A5); a test for each reason of
 * `lateRisk` (R14A-A6). Some tests are controls or killers of the author's own mutants and pass on the code of before the
 * round (`.review-scratch/r14-adapters-fix/orig/`); the record of the round (docs/reviews/2026-12-13-r14-triage-adapters.md)
 * lists which fail there and how.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { AdapterError, UniverHandle } from '../src/univer/handle';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { CanceledError, CommandType, IPermissionService, UniverInstanceType } from '@univerjs/core';
import { FUniver } from '@univerjs/core/facade';
import '@univerjs/sheets/facade';
import { RangeProtectionPermissionEditPoint, RangeProtectionRuleModel, SetRangeValuesCommand, WorkbookEditablePermission } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet, transformSeq } from '@univer-collab/ot';
import { UniverEditor } from '../src/index';
import { heldSheets, killing } from '../src/univer/kept';
import { engineSettled, headless } from '../../testkit/src/headless';
import { argumentLists, engineFunctionNames, lookupVectorFormulas, nestedReferenceCalls, PALETTE, REFERENCE_CALLS, scanKilling, scanSettles } from '../../testkit/src/killer-scan';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';

/** Unhandled rejections (the engine's exception lands there when it stops, R14A-A2). */
const rejections: string[] = [];
process.on('unhandledRejection', (e) => void rejections.push(String((e as Error)?.message ?? e)));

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
    refused: string[];
}

/**
 * A client: a placeholder Univer with an editor, loaded with `book` (07's join path); the refusals it reports. `setup`:
 * the host's own, before the editor attaches; `opts`: the editor's options.
 */
function joiner(book: Book, setup?: (h: Headless) => void, opts: ConstructorParameters<typeof UniverEditor>[1] = {}): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    setup?.(h);
    const refused: string[] = [];
    const ed = new UniverEditor(h, { undo: 'any', ...opts, onRefused: (r) => void refused.push(`${r.mutation}: ${r.reason}`) });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, refused };
}

function sheetOf(s: Side, sheet = 's1'): any {
    return s.h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === s.h.unitId)?.getSheetBySheetId(sheet);
}
const shown = (s: Side, r: number, c: number, sheet = 's1'): unknown => sheetOf(s, sheet)?.getCell(r, c)?.v ?? null;
const type = (s: Side, r: number, c: number, value: unknown, sheet = 's1') => s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: sheet, range: at(r, c), value });
/** A mutation the application executes by itself (no command). */
const lone = (s: Side, id: string, params: Record<string, unknown>) => s.h.commands.syncExecuteCommand(id, { unitId: s.h.unitId, ...params });
const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h));

function pass(from: Side, ...to: Side[]): number {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops.length;
}

/** What Univer's command execution stack of `s` holds now (core 1.6.3 `_commandExecutionStack`, ASM-AD109): read here only as evidence. */
function stack(s: Side): string[] {
    const cs = s.h.commands as unknown as { _commandExecutionStack: Array<{ id: string; type: number }> };
    return cs._commandExecutionStack.map((x) => `${x.type}:${x.id}`);
}

/** The sides against each other (digests and what they show) and each against the stable result of the first's model. */
async function compareSides(sides: Side[]): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    const { h: o, run } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    if (!run.converged) out.push('oracle did not converge');
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) out.push(...shownDiff(shownState(sides[0]!.h), shownState(s.h), 8).map((d) => `side 0~${i} ${d}`));
        out.push(...shownDiff(os, shownState(s.h), 8).map((d) => `stable~${i} ${d}`));
    }
    return out;
}

// ---------------------------------------------------------------------------------------------------------------
// R14A-A1: a command cut short stays on Univer's stack; nothing of the adapters takes a later mutation for one of it
// ---------------------------------------------------------------------------------------------------------------

const STYLE = 'sheet.command.set-style';
const INSERT_BY_RANGE = 'sheet.command.insert-row-by-range';
const REMOVE_BY_RANGE = 'sheet.command.remove-row-by-range';
const SELECT = 'sheet.operation.set-selections';

type Cut = 'raw throw' | 'facade cancel' | 'workbook permission' | 'range protection' | 'onCommandExecuted throws' | 'canceled operation';
const CUTS: readonly Cut[] = ['raw throw', 'facade cancel', 'workbook permission', 'range protection', 'onCommandExecuted throws', 'canceled operation'];

/** A command (or, for the canceled operation, an operation) and its parameters, as the user's action executes it. */
interface Action {
    id: string;
    params: Record<string, unknown>;
}

// on cells nothing reads: a range protection hides what its cells show from a user without its view point (sheets 1.6.3
// `_initViewModelByRangeInterceptor`), which is the protection's own effect, not the cut's
const boldH10 = (s: Side): Action => ({ id: STYLE, params: { unitId: s.h.unitId, subUnitId: 's1', range: at(9, 7), style: { type: 'bl', value: 1 } } });
const insertRow4 = (s: Side): Action => ({ id: INSERT_BY_RANGE, params: { unitId: s.h.unitId, subUnitId: 's1', range: range(3, 3, 0, 7), direction: 'up' } });
const removeRow16 = (s: Side): Action => ({ id: REMOVE_BY_RANGE, params: { unitId: s.h.unitId, subUnitId: 's1', range: range(15, 15, 0, 7) } });
const selectC3 = (s: Side): Action => ({ id: SELECT, params: { unitId: s.h.unitId, subUnitId: 's1', selections: [{ range: { ...at(2, 2), rangeType: 0 }, primary: null, style: null }] } });

/**
 * Cut `action` short on `s` the way `how` does (each one a host's behaviour 04 §4 allows, or Univer's own), and return
 * what the user's call gave (false, or what it threw). The host's listeners cut the first such call only; the permission
 * stays denied.
 *  - raw throw: a host's before-listener throws (`CanceledError`) for it;
 *  - facade cancel: `univerAPI.addEvent(BeforeCommandExecute)` sets `cancel`;
 *  - workbook permission: the workbook is not editable (a viewer): Univer's own permission check throws;
 *  - range protection: a protection rule on the range the action names, whose edit point is denied;
 *  - onCommandExecuted throws: the action runs, and a host's `onCommandExecuted` listener throws on it;
 *  - canceled operation: a host's before-listener throws for a selection operation (the action is that operation).
 */
function cutShort(s: Side, how: Cut, action: Action): unknown {
    const injector = s.h.univer.__getInjector();
    let once = true;
    if (how === 'raw throw' || how === 'canceled operation') {
        s.h.commands.beforeCommandExecuted((info) => {
            if (once && info.id === action.id) {
                once = false;
                throw new CanceledError();
            }
        });
    } else if (how === 'facade cancel') {
        const api = FUniver.newAPI(s.h.univer) as any;
        api.addEvent(api.Event.BeforeCommandExecute, (e: { id: string; cancel?: boolean }) => {
            if (once && e.id === action.id) {
                once = false;
                e.cancel = true;
            }
        });
    } else if (how === 'workbook permission') {
        injector.get(IPermissionService).updatePermissionPoint(new WorkbookEditablePermission(s.h.unitId).id, false);
    } else if (how === 'range protection') {
        const ps = injector.get(IPermissionService);
        const point = new RangeProtectionPermissionEditPoint(s.h.unitId, 's1', 'p14');
        ps.addPermissionPoint(point);
        ps.updatePermissionPoint(point.id, false);
        injector.get(RangeProtectionRuleModel).addRule(s.h.unitId, 's1', { id: 'r14', permissionId: 'p14', ranges: [action.params.range], unitType: 3, unitId: s.h.unitId, subUnitId: 's1' } as never);
    } else {
        s.h.commands.onCommandExecuted((info) => {
            if (once && info.id === action.id) {
                once = false;
                throw new Error('host listener failed');
            }
        });
    }
    try {
        return s.h.commands.syncExecuteCommand(action.id, action.params);
    } catch (e) {
        return `threw ${(e as Error).message}`;
    }
}

/** The action whose cut matters to a consequence: a style command for the formula plugin, a structure command the plugin follows for capture. */
function actionFor(s: Side, how: Cut, kind: 'style' | 'structure'): Action {
    if (how === 'canceled operation') return selectC3(s);
    if (kind === 'style') return boldH10(s);
    // Univer's range check of a row insertion reads the selection's primary cell (sheets 1.6.3 `permissionCheckWithoutRange`);
    // a removal's reads its range
    return how === 'range protection' ? removeRow16(s) : insertRow4(s);
}

describe('R14A-A1: a command cut short stays on Univer\'s command stack; nothing of the adapters takes a later mutation for one of it [REQ-AD158, REQ-AD159, ASM-AD109, ASM-AD110, ASM-AD112, ASM-AD29, ASM-AD44, REQ-AD101, REQ-AD102, REQ-AD65, LIM-190]', () => {
    for (const how of CUTS) {
        describe(how, () => {
            it('the replica\'s engine computes remote values, formulas and clears (reviewer A\'s p01, p01d)', async () => {
                const a = joiner(doc());
                const b = joiner(doc());
                expect(await rest(a, b)).toBe(true);
                const action = actionFor(b, how, 'style');
                cutShort(b, how, action);
                expect(stack(b), 'Univer leaves the cut action on its stack (ASM-AD109)').toContain(`${how === 'canceled operation' ? 1 : 0}:${action.id}`);
                pass(b, a);
                expect(await rest(a, b)).toBe(true);
                // A's user: A1 = 100, a new formula in G4, A2 cleared; B applies them
                expect(type(a, 0, 0, { v: 100 })).toBe(true);
                expect(type(a, 3, 6, { f: '=B1*3' })).toBe(true);
                expect(type(a, 1, 0, { v: null })).toBe(true);
                expect(pass(a, b)).toBeGreaterThan(0);
                expect(await rest(a, b)).toBe(true);
                const f = (s: Side) => [shown(s, 0, 0), shown(s, 0, 5), shown(s, 1, 5), shown(s, 3, 6)];
                expect(f(a)).toEqual([100, 101, 118, 30]);
                expect(f(b), 'B shows what A shows: A1, F1 = A1+1, F2 = SUM(A1:A6), G4 = B1*3').toEqual(f(a));
                expect(await compareSides([a, b]), 'A, B and the stable result of the model agree').toEqual([]);
            });

            it('after a reload, the replica\'s engine computes remote writes (reviewer A\'s p01b)', async () => {
                const a = joiner(doc());
                const b = joiner(doc());
                expect(await rest(a, b)).toBe(true);
                cutShort(b, how, actionFor(b, how, 'style'));
                // the session resynchronises (07): a final flush and a load of the room's model
                b.ed.flush(true);
                b.ed.load(cloneBook(a.ed.model));
                expect(await rest(a, b)).toBe(true);
                expect([shown(b, 0, 5), shown(b, 1, 5)], 'the load computes').toEqual([2, 21]);
                expect(type(a, 1, 0, { v: 7 })).toBe(true);
                expect(type(a, 4, 6, { f: '=A2*2' })).toBe(true);
                pass(a, b);
                expect(await rest(a, b)).toBe(true);
                expect([shown(b, 1, 5), shown(b, 4, 6)], 'F2 = SUM(A1:A6), G5 = A2*2').toEqual([26, 14]);
                expect(await compareSides([a, b])).toEqual([]);
            });

            it('the author\'s lone structure mutation is followed by a full calculation (REQ-AD102; reviewer A\'s p01b)', async () => {
                const a = joiner(doc());
                const b = joiner(doc());
                expect(await rest(a, b)).toBe(true);
                const action = actionFor(a, how, 'structure');
                cutShort(a, how, action);
                expect(stack(a)).toContain(`${how === 'canceled operation' ? 1 : 0}:${action.id}`);
                // whatever the cut left done (the action ran, then a listener threw) goes first
                pass(a, b);
                // the application inserts a row at the top with its own mutation (no command)
                expect(lone(a, 'sheet.mutation.insert-row', { subUnitId: 's1', range: range(0, 0, 0, 7) })).toBe(true);
                pass(a, b);
                expect(await rest(a, b)).toBe(true);
                expect(await compareSides([a, b]), 'A, B and the stable result agree').toEqual([]);
            });

            it('a lone rename to a name in use is repaired, not refused (REQ-AD65; reviewer A\'s p01c, p01e)', async () => {
                const a = joiner(doc());
                const b = joiner(doc());
                expect(await rest(a, b)).toBe(true);
                cutShort(a, how, actionFor(a, how, 'style'));
                pass(a, b);
                let renamed: unknown;
                try {
                    renamed = lone(a, 'sheet.mutation.set-worksheet-name', { subUnitId: 's1', name: 'Tab2' });
                } catch (e) {
                    renamed = `threw ${(e as Error).message}`;
                }
                await Promise.resolve();
                expect([renamed, a.refused], 'not refused').toEqual([true, []]);
                pass(a, b);
                expect(await rest(a, b)).toBe(true);
                expect(sheetOf(b).getName(), 'B holds A\'s name').toBe(sheetOf(a).getName());
                expect(await compareSides([a, b])).toEqual([]);
            });

            it('a lone merge stays and is sent when a lone mutation after it in the same task is refused (REQ-AD101; reviewer A\'s p01c, p01e)', async () => {
                const a = joiner(doc());
                const b = joiner(doc());
                expect(await rest(a, b)).toBe(true);
                cutShort(a, how, actionFor(a, how, 'style'));
                pass(a, b);
                expect(lone(a, 'sheet.mutation.add-worksheet-merge', { subUnitId: 's1', ranges: [range(10, 11, 0, 1)] })).toBe(true);
                // a mutation capture refuses whoever executes it
                expect(lone(a, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 0 })).toBe(false);
                await Promise.resolve();
                expect(a.refused).toEqual(['sheet.mutation.set-worksheet-row-count: a sheet must keep at least one row']);
                pass(a, b);
                expect(await rest(a, b)).toBe(true);
                const merges = (s: Side) => sheetOf(s).getMergeData().length;
                expect([merges(a), merges(b)], 'the merge the application executed is in Univer and sent').toEqual([1, 1]);
                expect(await compareSides([a, b])).toEqual([]);
            });

            it('the author\'s lone value and formula writes reach its engine', async () => {
                const a = joiner(doc());
                const b = joiner(doc());
                expect(await rest(a, b)).toBe(true);
                cutShort(a, how, actionFor(a, how, 'style'));
                pass(a, b);
                expect(lone(a, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 0: { 0: { v: 100, t: 2 } }, 3: { 6: { f: '=B1*3' } } } })).toBe(true);
                pass(a, b);
                expect(await rest(a, b)).toBe(true);
                expect([shown(a, 0, 5), shown(a, 1, 5), shown(a, 3, 6)], 'A: F1, F2, G4').toEqual([101, 120, 30]);
                expect(await compareSides([a, b])).toEqual([]);
            });
        });
    }

    it('the adapters follow the executions of a 1.6.3 Univer: the editor wraps its command service\'s methods, and its end takes them out (LIM-AD50)', () => {
        const a = joiner(doc());
        const own = (k: string) => Object.prototype.hasOwnProperty.call(a.h.commands, k);
        expect(a.ed.capture.execution, 'followed').toBeDefined();
        expect(['_attachMutationTrigger', 'syncExecuteCommand', 'executeCommand'].map(own)).toEqual([true, true, true]);
        a.ed.dispose();
        expect(a.ed.capture.execution).toBeUndefined();
        expect(['_attachMutationTrigger', 'syncExecuteCommand', 'executeCommand'].map(own), 'Univer\'s own methods again').toEqual([false, false, false]);
    });
});

/** The `trigger` each set-range-values mutation of `s` carries when its listeners see it, in order (a host's collab listener). */
function triggers(s: Side): Array<string | undefined> {
    const seen: Array<string | undefined> = [];
    s.h.commands.onMutationExecutedForCollab((info) => {
        if (info.id === 'sheet.mutation.set-range-values') seen.push((info.params as { trigger?: string }).trigger);
    });
    return seen;
}

describe('R14A-A1: the trigger Univer\'s listeners see [REQ-AD159, ASM-AD109, ASM-AD110, LIM-AD50, LIM-190]', () => {
    it('after a style command cut short: the adapters\' own writes carry none; a lone local write none; a style command its own; a command\'s write its command', async () => {
        const a = joiner(doc());
        const b = joiner(doc());
        expect(await rest(a, b)).toBe(true);
        cutShort(b, 'raw throw', boldH10(b));
        const seen = triggers(b);
        expect(type(a, 0, 0, { v: 100 })).toBe(true);
        pass(a, b);
        expect(lone(b, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 5: { 3: { v: 1, t: 2 } } } })).toBe(true);
        expect(b.h.commands.syncExecuteCommand(STYLE, { unitId: b.h.unitId, subUnitId: 's1', range: at(2, 2), style: { type: 'it', value: 1 } })).toBe(true);
        expect(type(b, 6, 3, { v: 2 })).toBe(true);
        expect(seen).toEqual([undefined, undefined, STYLE, 'sheet.command.set-range-values']);
    });

    it('after a command cut short that no 1.6.3 reader looks for: a lone local write keeps Univer\'s trigger; the adapters\' own writes carry none', async () => {
        const a = joiner(doc());
        const b = joiner(doc());
        expect(await rest(a, b)).toBe(true);
        b.h.commands.registerCommand({ id: 'host.command.cut', type: CommandType.COMMAND, handler: () => true });
        cutShort(b, 'raw throw', { id: 'host.command.cut', params: {} });
        cutShort(b, 'canceled operation', selectC3(b));
        const seen = triggers(b);
        expect(type(a, 0, 0, { v: 100 })).toBe(true);
        pass(a, b);
        expect(lone(b, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 5: { 3: { v: 1, t: 2 } } } })).toBe(true);
        expect(seen).toEqual([undefined, 'host.command.cut']);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R14A-A1: a command in flight (an `executeCommand` that has not settled)
// ---------------------------------------------------------------------------------------------------------------

/** A command of the host whose handler awaits `gate` and then runs `after` (synchronously, after the await). */
function slowCommand(s: Side, id: string, after: () => void = () => {}): { open(): void; done: Promise<unknown> | undefined; run(): void } {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    s.h.commands.registerCommand({
        id,
        type: CommandType.COMMAND,
        handler: async () => {
            await gate;
            after();
            return true;
        },
    });
    const out = {
        done: undefined as Promise<unknown> | undefined,
        open: () => release(),
        run: () => {
            out.done = s.h.commands.executeCommand(id, {});
        },
    };
    return out;
}

describe('R14A-A1: a command in flight [REQ-AD158, REQ-AD159, ASM-AD109, ASM-AD111, LIM-AD49, LIM-189]', () => {
    it('a style command not awaited, and remote writes applied before it settles: the replica computes them', async () => {
        const a = joiner(doc());
        const b = joiner(doc());
        expect(await rest(a, b)).toBe(true);
        expect(type(a, 0, 0, { v: 100 })).toBe(true);
        expect(type(a, 3, 6, { f: '=B1*3' })).toBe(true);
        const ops = a.ed.flush();
        // B's user makes C3 italic (the UI does not wait), and remote operations arrive before the command settles: the
        // session flushes first (07), then applies them
        const styled = b.h.commands.executeCommand(STYLE, { unitId: b.h.unitId, subUnitId: 's1', range: at(2, 2), style: { type: 'it', value: 1 } });
        expect(stack(b), 'in flight').toContain(`0:${STYLE}`);
        const mine = b.ed.flush();
        b.ed.apply(ops);
        expect(await styled).toBe(true);
        a.ed.apply(mine);
        expect(await rest(a, b)).toBe(true);
        expect([shown(b, 0, 5), shown(b, 1, 5), shown(b, 3, 6)]).toEqual([101, 120, 30]);
        expect(await compareSides([a, b])).toEqual([]);
    });

    it('a row insertion not awaited, and a lone structure mutation before it settles: a full calculation follows the lone one', async () => {
        const a = joiner(doc());
        const b = joiner(doc());
        expect(await rest(a, b)).toBe(true);
        const inserted = a.h.commands.executeCommand(INSERT_BY_RANGE, insertRow4(a).params);
        expect(stack(a)).toContain(`0:${INSERT_BY_RANGE}`);
        expect(lone(a, 'sheet.mutation.insert-row', { subUnitId: 's1', range: range(0, 0, 0, 7) })).toBe(true);
        expect(await inserted).toBe(true);
        pass(a, b);
        expect(await rest(a, b)).toBe(true);
        expect(await compareSides([a, b])).toEqual([]);
    });

    it('a host command awaiting: a lone rename meanwhile is repaired, a lone merge meanwhile stays when a refused mutation follows it', async () => {
        const a = joiner(doc());
        const b = joiner(doc());
        expect(await rest(a, b)).toBe(true);
        const slow = slowCommand(a, 'host.command.slow');
        slow.run();
        expect(stack(a)).toContain('0:host.command.slow');
        expect(lone(a, 'sheet.mutation.set-worksheet-name', { subUnitId: 's1', name: 'Tab2' })).toBe(true);
        expect(lone(a, 'sheet.mutation.add-worksheet-merge', { subUnitId: 's1', ranges: [range(10, 11, 0, 1)] })).toBe(true);
        expect(lone(a, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 0 })).toBe(false);
        slow.open();
        expect(await slow.done).toBe(true);
        expect(a.refused).toEqual(['sheet.mutation.set-worksheet-row-count: a sheet must keep at least one row']);
        pass(a, b);
        expect(await rest(a, b)).toBe(true);
        expect([sheetOf(a).getMergeData().length, sheetOf(b).getMergeData().length]).toEqual([1, 1]);
        expect(sheetOf(b).getName()).toBe(sheetOf(a).getName());
        expect(await compareSides([a, b])).toEqual([]);
    });

    it('LIM-AD49: what a host command executes after an await counts as executed alone: its merge stays when its later mutation is refused; the clients agree', async () => {
        const a = joiner(doc());
        const b = joiner(doc());
        expect(await rest(a, b)).toBe(true);
        const results: unknown[] = [];
        const slow = slowCommand(a, 'host.command.after-await', () => {
            results.push(lone(a, 'sheet.mutation.add-worksheet-merge', { subUnitId: 's1', ranges: [range(10, 11, 0, 1)] }));
            results.push(lone(a, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 0 }));
        });
        slow.run();
        slow.open();
        expect(await slow.done).toBe(true);
        expect(results).toEqual([true, false]);
        pass(a, b);
        expect(await rest(a, b)).toBe(true);
        expect([sheetOf(a).getMergeData().length, sheetOf(b).getMergeData().length], 'not taken back (a command\'s, executed synchronously, would be: REQ-AD101)').toEqual([1, 1]);
        expect(await compareSides([a, b])).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// R14A-A2: the functions whose result can be a reference, from the engine's source; the scan of LOOKUP's vectors
// ---------------------------------------------------------------------------------------------------------------

describe('R14A-A2: `killing` reads a call in the lookup vector by the functions whose result can be a reference (ASM-AD113) [REQ-AD160, REQ-AD144, ASM-AD113, ASM-AD97, LIM-AD43, LIM-164]', () => {
    // every one never ends in a bare Univer; each is kept
    const NEVER_ENDS = ['=LOOKUP(2,ANCHORARRAY(A1),5)', '=LOOKUP(2,_xlfn.ANCHORARRAY(A1:A3),5)', '=LOOKUP(2,anchorarray(A1),5)', '=LOOKUP(2,ANCHORARRAY(A1):A3,5)', '=LOOKUP(2,LAMBDA(x,x)(A1:A3),5)', '=LOOKUP(2,LAMBDA(x,y,y)(1,A1:A3),5)', '=LOOKUP(2,LAMBDA(x,INDEX(x,1,1))(A1:A3),5)', '=LOOKUP(2,IFERROR(#N/A,A1:A3),5)', '=LOOKUP(2,CHOOSE(1,A1:A3),5)'];
    // their result is never a reference (their arguments are values; the lazy `IF` makes a value of what it selects): the
    // engine ends them, and they are given to it (in the list until round 14)
    const ENDS = ['=LOOKUP(2,IF(TRUE,A1:A3,1),5)', '=LOOKUP(2,IFS(TRUE,A1:A3),5)', '=LOOKUP(2,IFNA(A1:A3,1),5)', '=LOOKUP(2,SWITCH(1,1,A1:A3),5)', '=LOOKUP(2,XLOOKUP(1,A1:A3,A1:C3),5)', '=LOOKUP(2,(LAMBDA(x,x))(A1:A3),5)', '=LOOKUP(2,@A1:A3,5)'];
    // an invocation whose body is a value: the rule reads the shape only, so the engine ends it and it is kept (LIM-AD43 (2))
    const OVER = ['=LOOKUP(2,LAMBDA(x,x+0)(A1:A3),5)'];

    it('the shapes: those the bare engine never ends are kept; those it ends, of the functions taken out of the list, are not', async () => {
        const sheets = heldSheets(['Tab1', 'Tab2']);
        rejections.length = 0;
        const out: string[] = [];
        for (const f of NEVER_ENDS) out.push(`${f} ${(await scanSettles([f], 300)) ? 'ends' : 'never ends'} ${killing(f, sheets) ? 'kept' : 'given'}`);
        for (const f of [...ENDS, ...OVER]) out.push(`${f} ${(await scanSettles([f], 300)) ? 'ends' : 'never ends'} ${killing(f, sheets) ? 'kept' : 'given'}`);
        expect(out).toEqual([...NEVER_ENDS.map((f) => `${f} never ends kept`), ...ENDS.map((f) => `${f} ends given`), ...OVER.map((f) => `${f} ends kept`)]);
        expect(rejections.filter((x) => /getRangeData/.test(x)).length, 'the engine threw on each that never ends').toBe(NEVER_ENDS.length);
    }, 120_000);

    it('typed by one client, sent to the other: both engines keep computing, the clients agree with the stable result', async () => {
        const a = joiner(doc());
        const b = joiner(doc());
        expect(await rest(a, b)).toBe(true);
        type(a, 9, 0, { f: '=LOOKUP(2,ANCHORARRAY(A1),5)' });
        type(a, 10, 0, { f: '=LOOKUP(2,LAMBDA(x,x)(A1:A3),5)' });
        type(a, 11, 0, { f: '=LOOKUP(2,IF(TRUE,A1:A3,1),5)' });
        pass(a, b);
        expect(await rest(a, b)).toBe(true);
        type(a, 0, 0, { v: 7, t: 2 });
        pass(a, b);
        expect(await rest(a, b)).toBe(true);
        expect([shown(a, 0, 5), shown(b, 0, 5)], 'F1 = A1+1 computed after the formulas').toEqual([8, 8]);
        expect([shown(a, 9, 0), shown(a, 10, 0)], 'kept: no value').toEqual([null, null]);
        expect(shown(a, 11, 0), 'given to the engine: a value').not.toBeNull();
        expect(await compareSides([a, b])).toEqual([]);
    });

    it('the three scans are the size REQ-AD160 gives, and hold the shapes reviewer A found (p05)', () => {
        const vectors = [...PALETTE, ...REFERENCE_CALLS];
        const lookup = lookupVectorFormulas(vectors, 3, vectors);
        const nested = engineFunctionNames().flatMap((fn) => argumentLists(REFERENCE_CALLS, 3).map((a) => `=${fn}(${a})`));
        const deep = nestedReferenceCalls();
        // Round 15 (R15A-A2): PALETTE gained six shapes (a range end with `-`, `+` or `@`), 382069 -> 438037 lookup-vector formulas.
        // Round 16 (REQ-AD180; R16A-A2, B2, B4, B5, B6): twelve more (range ends the engine reads otherwise, a unary operator
        // before `LAMBDA`), 438037 -> 550189.
        expect([lookup.length, nested.length, deep.length]).toEqual([550189, 148257, 11648]);
        expect(lookup).toEqual(expect.arrayContaining(['=LOOKUP(2,ANCHORARRAY(A1),5)', '=LOOKUP(2,LAMBDA(x,x)(A1:A3),A1:A3)', '=LOOKUP(2,A1:A3,ANCHORARRAY(A1))']));
        expect(deep).toEqual(expect.arrayContaining(['=LOOKUP(2,INDEX(ANCHORARRAY(A1),1,1),5)', '=LOOKUP(2,LAMBDA(x,x)(CHOOSE(1,A1:A3)),5)']));
    });

    it('the scan, every function\'s call as the lookup vector, its arguments from the palette and the calls that return a reference, 0 to 3 arguments; each shape in either vector against each', async () => {
        const vectors = [...PALETTE, ...REFERENCE_CALLS];
        const formulas = lookupVectorFormulas(vectors, 3, vectors);
        const r = await scanKilling(formulas);
        console.log(`R14A-A2 lookup-vector scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length} ${JSON.stringify(r.hung.slice(0, 20))}`);
        expect(r.hung).toEqual([]);
    }, 1_800_000);

    it('the scan, every function with the calls that return a reference in each argument position, 0 to 3 arguments', async () => {
        const lists = argumentLists(REFERENCE_CALLS, 3);
        const formulas = engineFunctionNames().flatMap((fn) => lists.map((a) => `=${fn}(${a})`));
        const r = await scanKilling(formulas);
        console.log(`R14A-A2 nested-argument scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length} ${JSON.stringify(r.hung.slice(0, 20))}`);
        expect(r.hung).toEqual([]);
    }, 1_800_000);

    it('the scan, the calls that return a reference nested two and three deep, alone and in either vector', async () => {
        const formulas = nestedReferenceCalls();
        const r = await scanKilling(formulas);
        console.log(`R14A-A2 deep scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length} ${JSON.stringify(r.hung.slice(0, 20))}`);
        expect(r.hung).toEqual([]);
    }, 1_800_000);
});

// ---------------------------------------------------------------------------------------------------------------
// R14A-A3 to A6: a mutation both of capture's before-listeners missed (a host listener that takes two away in one
// call: host requirement 6 broken, which REQ-AD150 item 2 answers)
// ---------------------------------------------------------------------------------------------------------------

/** Two host listeners, the second of which takes both away on its first call for which `when` holds (as adapters.r13.test.ts). */
function twoGone(h: Headless, when: (info: { id: string; params?: any }, options: any) => boolean): { fired: number } {
    const st = { fired: 0 };
    const first = h.commands.beforeCommandExecuted(() => {});
    const second = h.commands.beforeCommandExecuted((info: any, options: any) => {
        if (st.fired || !when(info, options)) return;
        st.fired++;
        first.dispose();
        second.dispose();
    });
    return st;
}

/** What a flush gives: the operations, or the failure's code, message and what went with it. */
function flushed(s: Side): { ops?: Op[]; code?: string; message?: string; captured?: unknown } {
    try {
        return { ops: s.ed.flush() };
    } catch (e) {
        return { code: (e as AdapterError).code, message: String((e as Error).message), captured: (e as AdapterError).captured };
    }
}

const STRUCT_OPS = (ops: readonly Op[]) => ops.filter((o) => o.t.startsWith('rows.') || o.t.startsWith('cols.')).map((o) => `${o.t}@${(o as { at?: number }).at}`);

describe('R14A-A3: an insertion or removal of rows both before-listeners missed is sent at its place [REQ-AD161, REQ-AD150, REQ-AD67, ASM-AD104]', () => {
    for (const how of ['insert', 'remove'] as const) {
        it(`${how}: one operation at its place; a peer's concurrent edit of a shifted cell moves with its row (A's p02)`, async () => {
            const mut = how === 'insert' ? 'sheet.mutation.insert-row' : 'sheet.mutation.remove-rows';
            const shots: Array<{ fired: number }> = [];
            const a = joiner(doc(), (h) => void shots.push(twoGone(h, (i) => i.id === mut)));
            const b = joiner(doc());
            expect(await rest(a, b)).toBe(true);
            const ok = how === 'insert'
                ? a.h.commands.syncExecuteCommand(INSERT_BY_RANGE, { unitId: a.h.unitId, subUnitId: 's1', range: range(2, 2, 0, 7), direction: 'up' })
                : a.h.commands.syncExecuteCommand(REMOVE_BY_RANGE, { unitId: a.h.unitId, subUnitId: 's1', range: range(1, 1, 0, 7) });
            expect(ok).toBe(true);
            expect(shots[0]!.fired, 'both of capture\'s before-listeners skipped').toBe(1);
            // B, at the same time, types into A5 (row 4, holding 5); the server takes B's first
            expect(type(b, 4, 0, { v: 'remote', t: 1 })).toBe(true);
            const opsA = a.ed.flush();
            const opsB = b.ed.flush();
            expect(STRUCT_OPS(opsA), 'at its place').toEqual([how === 'insert' ? 'rows.insert@2' : 'rows.remove@1']);
            const x = transformSeq(opsB, opsA) as unknown as { A1: Op[]; B1: Op[] };
            a.ed.apply(x.A1);
            b.ed.apply(x.B1);
            expect(await rest(a, b)).toBe(true);
            const col = (s: Side) => Array.from({ length: 8 }, (_, r) => shown(s, r, 0));
            expect(col(a), 'the peer\'s edit moved with its row, nothing lost').toEqual(how === 'insert' ? [1, 2, null, 3, 4, 'remote', 6, null] : [1, 3, 4, 'remote', 6, null, null, null]);
            expect(await compareSides([a, b])).toEqual([]);
        });
    }

    it('the counts of its sheet before it not those its parameters give (a count set directly, not settled yet): capture fails with its own reason', async () => {
        const shots: Array<{ fired: number }> = [];
        const a = joiner(doc(), (h) => void shots.push(twoGone(h, (i) => i.id === 'sheet.mutation.insert-row')));
        expect(await rest(a)).toBe(true);
        type(a, 4, 2, { v: 'before it', t: 1 });
        expect(lone(a, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 25 })).toBe(true);
        expect(lone(a, 'sheet.mutation.insert-row', { subUnitId: 's1', range: range(2, 2, 0, 7) })).toBe(true);
        const f = flushed(a);
        expect([shots[0]!.fired, f.code, /the counts of its sheet before it are not those its parameters give/.test(f.message ?? '')]).toEqual([1, 'capture-failed', true]);
        expect(JSON.stringify(f.captured), 'what was edited before it goes with the failure').toContain('before it');
    });
});

describe('R14A-A4: what `before` reads of the workbook as it was, for a mutation both before-listeners missed: rebuilt (told to the engine whole), or capture fails with its own reason [REQ-AD161, REQ-AD150, REQ-AD78, REQ-AD112, ASM-AD28, ASM-AD51, LIM-AD51, LIM-191]', () => {
    it('a text format on A1 (A\'s p03, `engineBefore`): the author computes =ISTEXT(A1) and =SUM(A1:A6) as the replica and the stable result do', async () => {
        const book = doc({ 0: { 6: { f: '=ISTEXT(A1)' } } });
        const shots: Array<{ fired: number }> = [];
        const a = joiner(book, (h) => void shots.push(twoGone(h, (i) => i.id === 'sheet.mutation.set-range-values' && i.params?.trigger === STYLE)));
        const b = joiner(book);
        expect(await rest(a, b)).toBe(true);
        expect(a.h.commands.syncExecuteCommand(STYLE, { unitId: a.h.unitId, subUnitId: 's1', range: at(0, 0), style: { type: 'n', value: { pattern: '@' } } })).toBe(true);
        expect(shots[0]!.fired).toBe(1);
        expect(pass(a, b)).toBeGreaterThan(0);
        expect(await rest(a, b)).toBe(true);
        expect([shown(a, 0, 6), shown(a, 1, 5)], 'A1 a text now').toEqual([shown(b, 0, 6), shown(b, 1, 5)]);
        expect(await compareSides([a, b])).toEqual([]);
    });

    it('row 2 hidden by `set-row-data` (A\'s p03b, `rowsShownBefore`): the author\'s SUBTOTAL(109, ...) skips it as the replica and the stable result do', async () => {
        const book = doc({ 0: { 6: { f: '=SUBTOTAL(109,A1:A6)' } } });
        const shots: Array<{ fired: number }> = [];
        const a = joiner(book, (h) => void shots.push(twoGone(h, (i) => i.id === 'sheet.mutation.set-row-data')));
        const b = joiner(book);
        expect(await rest(a, b)).toBe(true);
        expect(lone(a, 'sheet.mutation.set-row-data', { subUnitId: 's1', rowData: { 1: { hd: 1 } } })).toBe(true);
        expect(shots[0]!.fired).toBe(1);
        pass(a, b);
        expect(await rest(a, b)).toBe(true);
        expect([shown(a, 0, 6), shown(b, 0, 6)]).toEqual([19, 19]);
        expect(await compareSides([a, b])).toEqual([]);
    });

    it('a number format on a formula cell that holds a result (A\'s QA3, `resultsOn`): capture fails with its own reason, what was edited before it goes with the failure', async () => {
        const shots: Array<{ fired: number }> = [];
        const a = joiner(doc(), (h) => void shots.push(twoGone(h, (i) => i.id === 'sheet.mutation.set-range-values' && i.params?.trigger === STYLE)));
        expect(await rest(a)).toBe(true);
        type(a, 4, 2, { v: 'before it', t: 1 });
        expect(a.h.commands.syncExecuteCommand(STYLE, { unitId: a.h.unitId, subUnitId: 's1', range: at(0, 5), style: { type: 'n', value: { pattern: '@' } } })).toBe(true);
        const f = flushed(a);
        expect([shots[0]!.fired, f.code, /formula cells that hold a result/.test(f.message ?? '')]).toEqual([1, 'capture-failed', true]);
        expect(JSON.stringify(f.captured)).toContain('before it');
    });

    for (const missed of [true, false]) {
        it(`LIM-AD51, LIM-191: a command's merge ${missed ? 'both before-listeners missed is not journaled: when a later mutation of the command is refused, the merge stays and is sent' : 'heard (control): taken back when a later mutation of the command is refused (REQ-AD101)'}; the clients agree`, async () => {
            const shots: Array<{ fired: number }> = [];
            const a = joiner(doc(), missed ? (h) => void shots.push(twoGone(h, (i) => i.id === 'sheet.mutation.add-worksheet-merge' && i.params?.ranges?.[0]?.startRow === 10)) : undefined);
            const b = joiner(doc());
            expect(await rest(a, b)).toBe(true);
            a.h.commands.registerCommand({
                id: 'host.command.merge-then-shrink',
                type: CommandType.COMMAND,
                handler: () => {
                    lone(a, 'sheet.mutation.add-worksheet-merge', { subUnitId: 's1', ranges: [range(10, 11, 0, 1)] });
                    return lone(a, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 0 });
                },
            });
            expect(a.h.commands.syncExecuteCommand('host.command.merge-then-shrink', {})).toBe(false);
            expect(shots.map((s) => s.fired)).toEqual(missed ? [1] : []);
            pass(a, b);
            expect(await rest(a, b)).toBe(true);
            expect(a.refused).toEqual(['sheet.mutation.set-worksheet-row-count: a sheet must keep at least one row']);
            const n = missed ? 1 : 0;
            expect([sheetOf(a).getMergeData().length, sheetOf(b).getMergeData().length]).toEqual([n, n]);
            expect(await compareSides([a, b])).toEqual([]);
        });
    }
});

const CALCULATION_START = 'formula.mutation.set-formula-calculation-start';
const TRIGGER = 'formula.mutation.set-trigger-formula-calculation-start';

/** A reason of `lateRisk`: the book, which mutation the host's listeners skip capture's for, what the application executes. */
interface LateCase {
    reason: RegExp;
    book: () => Book;
    when: (info: { id: string; params?: any }, options: any) => boolean;
    run: (s: Side) => unknown;
}

const SHARED = () => doc({ 10: { 2: { f: '=B11+1', si: 'g1' } }, 11: { 2: { si: 'g1' } }, 12: { 2: { si: 'g1' } } });

const LATE: Record<string, LateCase> = {
    'an engine result on a cell that holds no formula (A\'s M8)': {
        reason: /more than results onto formulas/,
        book: doc,
        when: (i, o) => i.id === 'sheet.mutation.set-range-values' && !!o?.applyFormulaCalculationResult && i.params?.cellValue?.[3]?.[0]?.v === 999,
        run: (s) => s.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: s.h.unitId, subUnitId: 's1', cellValue: { 3: { 0: { v: 999, t: 2 } } } }, { onlyLocal: true, fromFormula: true, applyFormulaCalculationResult: true } as never),
    },
    // (a workbook name the model does not take fails too, by the check of what capture emits, REQ-AD62: the settle before
    // the reason's failure emits the name)
    'a mutation capture would have refused (a row count of 0)': {
        reason: /capture would have refused it \(a sheet must keep at least one row\)/,
        book: doc,
        when: (i) => i.id === 'sheet.mutation.set-worksheet-row-count' && i.params?.rowCount === 0,
        run: (s) => lone(s, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 0 }),
    },
    'the calculation settings (A\'s M7)': {
        reason: /calculation settings/,
        book: doc,
        when: (i) => i.id === 'sheet.mutation.set-workbook-calculation-settings',
        run: (s) => lone(s, 'sheet.mutation.set-workbook-calculation-settings', { settings: { enableIterativeCalculation: true, maxIterations: 7, maxChange: 0.5 } }),
    },
    'a write into a member of a shared formula': {
        reason: /wrote cells of a shared formula/,
        book: SHARED,
        when: (i) => i.id === 'sheet.mutation.set-range-values' && i.params?.cellValue?.[11]?.[2]?.v === 5,
        run: (s) => lone(s, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 11: { 2: { v: 5, t: 2 } } } }),
    },
    'a move of cells of a shared formula': {
        reason: /moved cells of a shared formula/,
        book: SHARED,
        when: (i) => i.id === 'sheet.mutation.move-range',
        run: (s) => lone(s, 'sheet.mutation.move-range', { from: { subUnitId: 's1', value: { 11: { 2: null } } }, to: { subUnitId: 's1', value: { 15: { 2: { si: 'g1' } } } } }),
    },
    'a sheet inserted under the id of one whose removal was not reported': {
        reason: /inserted a sheet under the id of one whose removal was not reported/,
        book: doc,
        when: (i) => i.id === 'sheet.mutation.insert-sheet' && i.params?.sheet?.name === 'Again',
        run: (s) => {
            const config = JSON.parse(JSON.stringify(sheetOf(s, 's2').getConfig()));
            // the removal's report comes a few microtasks on (an async `executeCommand`, REQ-AD88)
            void s.h.commands.executeCommand('sheet.mutation.remove-sheet', { unitId: s.h.unitId, subUnitId: 's2' });
            return lone(s, 'sheet.mutation.insert-sheet', { index: 1, sheet: { ...config, name: 'Again', cellData: {} } });
        },
    },
    'a grown row count (A\'s M2)': {
        reason: /made a sheet larger/,
        book: doc,
        when: (i) => i.id === 'sheet.mutation.set-worksheet-row-count' && i.params?.rowCount === 30,
        run: (s) => lone(s, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 30 }),
    },
    'a row removal in a sheet with shared formulas in the model (A\'s M4)': {
        reason: /removed cells of a sheet with shared formulas/,
        book: SHARED,
        when: (i) => i.id === 'sheet.mutation.remove-rows',
        run: (s) => lone(s, 'sheet.mutation.remove-rows', { subUnitId: 's1', range: range(10, 10, 0, 7) }),
    },
    'a row removal in a sheet with shared formulas in Univer only (written and not settled yet)': {
        reason: /removed cells of a sheet with shared formulas/,
        book: doc,
        when: (i) => i.id === 'sheet.mutation.remove-rows',
        run: (s) => {
            lone(s, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 10: { 2: { f: '=B11+1', si: 'g9' } }, 11: { 2: { si: 'g9' } } } });
            return lone(s, 'sheet.mutation.remove-rows', { subUnitId: 's1', range: range(10, 10, 0, 7) });
        },
    },
    'a mutation capture has no rule for': {
        reason: /capture has no rule for it/,
        book: doc,
        when: (i) => i.id === 'sheet.mutation.set-tab-color-unknown',
        run: (s) => {
            s.h.commands.registerCommand({ id: 'sheet.mutation.set-tab-color-unknown', type: 2, handler: () => true } as any);
            return lone(s, 'sheet.mutation.set-tab-color-unknown', { subUnitId: 's1', x: 1 });
        },
    },
};

describe('R14A-A6: each reason of `lateRisk`: capture fails with it, never silently [REQ-AD161, REQ-AD150, LIM-AD46, LIM-178]', () => {
    for (const [what, c] of Object.entries(LATE)) {
        it(`${what}: capture fails with its reason`, async () => {
            const shots: Array<{ fired: number }> = [];
            const a = joiner(c.book(), (h) => void shots.push(twoGone(h, c.when)));
            expect(await rest(a)).toBe(true);
            expect(c.run(a)).toBe(true);
            const f = flushed(a);
            expect([shots[0]!.fired, f.code], f.message ?? JSON.stringify(f.ops)).toEqual([1, 'capture-failed']);
            expect(f.message).toMatch(c.reason);
        });
    }

    it('a move of cells while the engine calculates (A\'s M3, REQ-AD105): capture fails with its reason', async () => {
        const shots: Array<{ fired: number }> = [];
        const a = joiner(doc(), (h) => void shots.push(twoGone(h, (i) => i.id === 'sheet.mutation.move-range')));
        expect(await rest(a)).toBe(true);
        let moved: unknown;
        // after capture's report of the calculation's start (`computing`): a host listener subscribed after the editor attached
        open.push(a.h.commands.onMutationExecutedForCollab((info) => {
            if (info.id !== CALCULATION_START || moved !== undefined) return;
            moved = lone(a, 'sheet.mutation.move-range', { from: { subUnitId: 's1', value: { 10: { 2: null } } }, to: { subUnitId: 's1', value: { 11: { 2: { v: 1, t: 2 } } } } });
        }));
        type(a, 0, 0, { v: 7, t: 2 });
        expect(await rest(a)).toBe(true);
        const f = flushed(a);
        expect([moved, shots[0]!.fired, f.code]).toEqual([true, 1, 'capture-failed']);
        expect(f.message).toMatch(/moved cells while the engine calculated/);
    });
});


describe('R14A QA4: a report that is only late, not skipped, does its work once [REQ-AD163, REQ-AD151, ASM-AD1, REQ-AD235, REQ-AD207]', () => {
    // round 26 (the coordinator's RT4): the author's full calculation for its own rename is decided at the flush that hands
    // the rename out (REQ-AD235), so the calculations are counted from the mutation through that flush to rest. A report
    // only late is done by `lateReports`, which counted the rename as a cut edit (REQ-AD207) and asked for a full
    // calculation before the flush: two in all
    const lone = async (id: string, params: Record<string, unknown>, later?: (fn: () => void) => void): Promise<{ forced: number; before: number; ops: string[] }> => {
        const a = joiner(doc(), undefined, later ? { later } : {});
        expect(await rest(a)).toBe(true);
        let forced = 0;
        open.push(a.h.commands.onCommandExecuted((i) => {
            if (i.id === TRIGGER && (i.params as { forceCalculation?: unknown } | undefined)?.forceCalculation) forced++;
        }));
        expect(await a.h.commands.executeCommand(id, { unitId: a.h.unitId, ...params })).toBe(true);
        for (let i = 0; i < 40; i++) await Promise.resolve();
        expect(await rest(a)).toBe(true);
        const before = forced;
        const ops = a.ed.flush().map((o) => o.t);
        expect(await rest(a)).toBe(true);
        return { forced, before, ops };
    };
    it('a host\'s `later` that runs before Univer\'s report (against ASM-AD1): a rename executed alone asks the engine for one full calculation, not two (through the flush)', async () => {
        const got = await lone('sheet.mutation.set-worksheet-name', { subUnitId: 's1', name: 'Renamed' }, (fn) => void queueMicrotask(fn));
        expect(got.ops).toEqual(['sheet.set']);
        expect([got.before, got.forced], '[before the flush, through it]').toEqual([0, 1]);
    });
    it('the same with the workbook renamed: as many full calculations through the flush as a host whose `later` keeps ASM-AD1 (the run of REQ-AD134 only)', async () => {
        const late = await lone('sheet.mutation.set-workbook-name', { name: 'Zed' }, (fn) => void queueMicrotask(fn));
        const onTime = await lone('sheet.mutation.set-workbook-name', { name: 'Zed' });
        expect([late.ops, onTime.ops]).toEqual([['book.set'], ['book.set']]);
        expect([late.before, late.forced], `[before the flush, through it]; on time ${onTime.forced}`).toEqual([0, onTime.forced]);
    });
});

/** A handle on `h` whose command service is a proxy (its methods read through it, written onto its target): not followed (LIM-AD50). */
function proxied(h: Headless): UniverHandle {
    const real = h.commands;
    const commands = new Proxy(real, {
        get: (target, key) => {
            const v = Reflect.get(target, key, target) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
    });
    return { unitId: h.unitId, commands, instances: h.instances, undo: h.undo };
}

describe('R14A-A5: a mutation in flight when the editor attaches (its handler ran before, its report comes after) is no mutation capture missed [REQ-AD162, REQ-AD150, ASM-AD114, LIM-AD46, LIM-178, LIM-AD50, LIM-190]', () => {
    for (const where of ['a Univer that holds the document (a reload)', 'a placeholder Univer (a join)'] as const) {
        it(`${where}: a report after the attach and the load makes no failure (A's p04)`, async () => {
            const hold = where.startsWith('a Univer that holds');
            const h = headless(hold ? doc() : placeholder(), { formula: true });
            open.push(h);
            expect(await engineSettled([h])).toBe(true);
            const sheet = hold ? 's1' : 'placeholder';
            // the application makes the sheet larger with an async mutation, not awaited
            const done = h.commands.executeCommand('sheet.mutation.set-worksheet-row-count', { unitId: h.unitId, subUnitId: sheet, rowCount: 40 });
            const ed = new UniverEditor(h, { undo: 'any' });
            open.push(ed);
            ed.load(cloneBook(doc()));
            const atLoad = flushedOf(ed);
            expect(await done).toBe(true);
            for (let i = 0; i < 10; i++) await Promise.resolve();
            const after = flushedOf(ed);
            expect([atLoad.code, after.code]).toEqual([undefined, undefined]);
            expect(sheetOf({ h, ed, refused: [] }).getRowCount(), 'the load\'s').toBe(20);
        });
    }

    it('LIM-AD46, LIM-AD50: an editor on a handle whose command service is a proxy follows no execution; there the false failure comes after the load', async () => {
        const h = headless(doc(), { formula: true });
        open.push(h);
        expect(await engineSettled([h])).toBe(true);
        const done = h.commands.executeCommand('sheet.mutation.set-worksheet-row-count', { unitId: h.unitId, subUnitId: 's1', rowCount: 40 });
        const ed = new UniverEditor(proxied(h), { undo: 'any' });
        open.push(ed);
        expect(ed.capture.execution, 'not followed').toBeUndefined();
        ed.load(cloneBook(doc()));
        const atLoad = flushedOf(ed);
        expect(await done).toBe(true);
        for (let i = 0; i < 10; i++) await Promise.resolve();
        const after = flushedOf(ed);
        expect([atLoad.code, after.code, /made a sheet larger/.test(after.message ?? '')]).toEqual([undefined, 'capture-failed', true]);
    });

    it('LIM-AD50: on such a handle the edits are captured as before', async () => {
        const h = headless(placeholder(), { formula: true });
        open.push(h);
        const ed = new UniverEditor(proxied(h), { undo: 'any' });
        open.push(ed);
        ed.load(cloneBook(doc()));
        expect(await engineSettled([h])).toBe(true);
        h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(4, 2), value: { v: 'typed' } });
        expect(JSON.stringify(ed.flush())).toContain('typed');
        expect(h.commands.syncExecuteCommand('sheet.command.set-worksheet-name', { unitId: h.unitId, subUnitId: 's2', name: 'Tab3' })).toBe(true);
        expect(JSON.stringify(ed.flush())).toContain('Tab3');
    });
});

function flushedOf(ed: UniverEditor): { code?: string; message?: string } {
    try {
        ed.flush();
        return {};
    } catch (e) {
        return { code: (e as AdapterError).code, message: String((e as Error).message) };
    }
}
