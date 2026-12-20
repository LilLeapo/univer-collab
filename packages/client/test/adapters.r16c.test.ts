/**
 * The adapters' sixteenth review, R16A-B8: the mutants of reviewer B that lived through the project's tests and that B's
 * own probes killed (E04, E11, E14, P03, P05, C05, D02, D11, D12, D13), killed here by tests of the project (the record,
 * "变异体"). Each test pins one rule the mutant breaks; each passes on the code before and after round 16 (the rules are
 * older than the round), and fails under its mutant (run with `UC_MUTANT`, the record quotes the failing line).
 *
 *  - E04, E11: a lone `onlyLocal` mutation a host runs from the after-listener of a command's mutation is nobody's
 *    (REQ-AD158, REQ-AD167, ASM-AD116): only the formula plugin's rewrite in the before-listener follows the mutation;
 *  - E14: an own write inside a host's command carries no `trigger` of that command (REQ-AD159);
 *  - P03, P05: which lone mutations capture refuses while `apply` writes (REQ-AD167, ASM-AD117): each exempt option and
 *    another unit's mutation are let through, a plain one is refused;
 *  - C05: what a host's callback throws reaches `onCallbackError`, whatever it is (`undefined` included, REQ-AD168);
 *  - D02, D11: who hears a refusal (REQ-AD14, REQ-AD82): a subscriber that throws stops no other; nobody once the editor
 *    was disposed;
 *  - D12, D13: `flush` and `apply([])` are uses of the editor: the last subscriber's going gives the runtime's place up
 *    (REQ-AD141, REQ-AD147).
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandType, UniverInstanceType } from '@univerjs/core';
import { SetRangeValuesCommand, SetRangeValuesMutation } from '@univerjs/sheets';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { headless } from '../../testkit/src/headless';
import { UniverEditor } from '../src/index';
import { hostCall } from '../src/univer/callbacks';
import { ownWrites, watchExecution } from '../src/univer/executing';
import { holdsRuntime } from '../src/univer/runtime';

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
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}
function doc(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
    b.order.push('s1');
    return b;
}
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });

// --------------------------------------------------------------------------------------------------------------------
// a command service of Univer 1.6.3's shape (core index.js 2135-2300, as `adapters.r15b.test.ts` fakes it), with the
// listeners before and after a command's handler

type Any = any;
function service(after: (svc: Any, id: string) => void, before: (svc: Any, id: string) => void): Any {
    const stack: Array<{ id: string; type: number }> = [];
    const reg = new Map<string, { id: string; type: number; handler: (p: Any) => unknown }>();
    const svc: Any = {
        _commandExecutionStack: stack,
        _attachMutationTrigger(command: Any, params: Any) {
            if (command.type !== CommandType.MUTATION || !params) return;
            const c = [...stack].reverse().find((i) => i.type === CommandType.COMMAND);
            if (c) Object.assign(params, { trigger: c.id });
        },
        _syncExecute(command: Any, params: Any) {
            return command.handler(params);
        },
        async _execute(command: Any, params: Any) {
            return command.handler(params);
        },
        syncExecuteCommand(id: string, params?: Any, options?: Any) {
            const command = reg.get(id)!;
            this._attachMutationTrigger(command, params);
            stack.push({ id, type: command.type });
            before(this, id);
            const r = this._syncExecute(command, params, options);
            after(this, id);
            stack.pop();
            return r;
        },
        async executeCommand() {
            return undefined;
        },
        add(id: string, type: number, handler: (p: Any) => unknown) {
            reg.set(id, { id, type, handler });
        },
    };
    return svc;
}

/** A command `C` executes `m1`; `inAfter` runs `m2` (`onlyLocal`) from `m1`'s after-listener, else from its before-listener. */
function m2Of(inAfter: boolean): { m1: unknown; m2: unknown } {
    const m1p = { tag: 'm1' };
    const m2p = { tag: 'm2' };
    const run = (s: Any, id: string) => {
        if (id === 'm1') s.syncExecuteCommand('m2', m2p, { onlyLocal: true });
    };
    const svc = service(inAfter ? run : () => undefined, inAfter ? () => undefined : run);
    const ex = watchExecution(svc, () => false)!;
    svc.add('m1', CommandType.MUTATION, () => true);
    svc.add('m2', CommandType.MUTATION, () => true);
    svc.add('C', CommandType.COMMAND, () => svc.syncExecuteCommand('m1', m1p, {}));
    svc.syncExecuteCommand('C', {}, {});
    return { m1: ex.executorOf(m1p)?.id, m2: ex.executorOf(m2p)?.id };
}

describe('R16A-B8 (E04, E11): a lone mutation from the after-listener of a command\'s mutation is nobody\'s [REQ-AD158, REQ-AD167, ASM-AD116]', () => {
    it('from the after-listener: `m2` has no executor; `m1` is the command\'s', () => {
        expect(m2Of(true)).toEqual({ m1: 'C', m2: undefined });
    });
    it('control: the formula plugin\'s rewrite in the before-listener of `m1` follows it, the command\'s', () => {
        expect(m2Of(false)).toEqual({ m1: 'C', m2: 'C' });
    });
});

describe('R16A-B8 (E14): an own write inside a host\'s command carries no `trigger` of the command [REQ-AD159]', () => {
    it('no `trigger` on the parameters of the own write', () => {
        const svc = service(() => undefined, () => undefined);
        watchExecution(svc, () => true);
        svc.add('m', CommandType.MUTATION, (p: Any) => p !== undefined && 'trigger' in p);
        svc.add('C', CommandType.COMMAND, () => {
            const params = {};
            ownWrites.add(params);
            return svc.syncExecuteCommand('m', params, { fromCollab: true });
        });
        expect(svc.syncExecuteCommand('C', {}, {})).toBe(false);
    });
});

// --------------------------------------------------------------------------------------------------------------------

function sheetId(h: Headless): string {
    return (h.instances.getUnit(h.unitId, UniverInstanceType.UNIVER_SHEET) as Any).getSheets()[0].getSheetId();
}

/**
 * A remote edit applied to B while B's host executes, from the after-listener of the edit's first mutation, a lone
 * set-range-values mutation with `options` (on `unitId`, B's own by default). Returns the refusals B's option and its two
 * subscribers heard (the first throws when `throwing`), what went to `onCallbackError`, and whether the host ran.
 */
async function hostDuringApply(options: Record<string, unknown>, how: { unitId?: string; throwing?: boolean; dispose?: boolean } = {}) {
    const hA = headless(placeholder(), { formula: false, checkRuntime: false });
    open.push(hA);
    const A = new UniverEditor(hA, { undo: 'any' });
    open.push(A);
    A.load(cloneBook(doc()));
    const hB = headless(placeholder(), { formula: false, checkRuntime: false });
    open.push(hB);
    let option = 0;
    const reported: unknown[] = [];
    const B = new UniverEditor(hB, { undo: 'any', onRefused: () => void option++, onCallbackError: (e) => void reported.push(e) });
    open.push(B);
    B.load(cloneBook(doc()));
    let first = 0;
    let second = 0;
    B.onRefused(() => {
        first++;
        if (how.throwing) throw new Error('the first subscriber throws');
    });
    B.onRefused(() => void second++);
    hA.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: hA.unitId, subUnitId: sheetId(hA), range: at(3, 2), value: { v: 'remote' } });
    const ops = A.flush();
    expect(ops.length).toBeGreaterThan(0);
    let fired = 0;
    const sub = hB.commands.onCommandExecuted((info) => {
        if (info.id !== SetRangeValuesMutation.id || fired > 0) return;
        fired++;
        try {
            hB.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: how.unitId ?? hB.unitId, subUnitId: sheetId(hB), cellValue: { 8: { 4: { v: 'host', t: 1 } } } }, options as never);
        } catch {
            // refused: Univer throws the refusal
        }
    });
    open.push(sub);
    try {
        B.apply(ops);
    } catch {
        // an exempt write that reached Univer while `apply` wrote makes it fail (R16A-B3, LIM-AD56): not asked here
    }
    if (how.dispose) B.dispose();
    await endOfTask();
    await endOfTask();
    return { fired, option, first, second, reported };
}

describe('R16A-B8 (P03, P05): which lone mutations capture refuses while `apply` writes [REQ-AD167, ASM-AD117]', () => {
    const CASES: Array<[string, Record<string, unknown>, string | undefined, boolean]> = [
        ['no option (control)', {}, undefined, true],
        ['onlyLocal', { onlyLocal: true }, undefined, false],
        ['fromCollab', { fromCollab: true }, undefined, false],
        ['fromChangeset', { fromChangeset: true }, undefined, false],
        ['syncOnly', { syncOnly: true }, undefined, false],
        ['applyFormulaCalculationResult', { applyFormulaCalculationResult: true }, undefined, false],
        ['fromFormula', { fromFormula: true }, undefined, false],
        ['no option, another unit\'s', {}, 'another-unit', false],
    ];
    for (const [what, options, unitId, refused] of CASES) {
        it(`${what}: ${refused ? 'refused' : 'not refused'}`, async () => {
            const r = await hostDuringApply(options, { unitId });
            expect(r.fired, 'the host ran').toBe(1);
            expect(r.option > 0, 'refused').toBe(refused);
        });
    }
});

describe('R16A-B8 (D02, D11): who hears a refusal [REQ-AD14, REQ-AD82, REQ-AD168]', () => {
    it('a subscriber that throws stops no other; what it threw goes to onCallbackError', async () => {
        const r = await hostDuringApply({}, { throwing: true });
        expect([r.fired, r.option, r.first, r.second, r.reported.length]).toEqual([1, 1, 1, 1, 1]);
    });
    it('nobody hears a refusal made before the editor was disposed and handed over after', async () => {
        const r = await hostDuringApply({}, { dispose: true });
        expect([r.fired, r.option, r.first, r.second]).toEqual([1, 0, 0, 0]);
    });
});

describe('R16A-B8 (C05): what a host\'s callback throws reaches onCallbackError, whatever it is [REQ-AD168]', () => {
    it('an Error, `undefined`, a Symbol, `null`: each handed over a microtask later, once', async () => {
        const s = Symbol('thrown');
        const values: unknown[] = [new Error('e'), undefined, s, null];
        const got: unknown[] = [];
        for (const v of values) {
            hostCall(() => {
                throw v;
            }, (e) => void got.push(e));
        }
        expect(got).toEqual([]);
        await endOfTask();
        expect(got).toEqual(values);
    });
});

describe('R16A-B8 (D12, D13): `flush` and `apply([])` are uses: the last subscriber\'s going gives the place up [REQ-AD141, REQ-AD147]', () => {
    function editor(): UniverEditor {
        const h = headless(placeholder(), { formula: false, checkRuntime: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        ed.load(cloneBook(doc()));
        return ed;
    }
    it('control: a subscription with no use between leaves the place as it found it (held)', () => {
        const ed = editor();
        ed.onDirty(() => undefined)();
        expect(holdsRuntime(ed)).toBe(true);
    });
    it('a `flush` during the subscription: the place is given up', () => {
        const ed = editor();
        const off = ed.onDirty(() => undefined);
        ed.flush();
        off();
        expect(holdsRuntime(ed)).toBe(false);
    });
    it('an `apply` of no operations during the subscription: the place is given up', () => {
        const ed = editor();
        const off = ed.onDirty(() => undefined);
        ed.apply([]);
        off();
        expect(holdsRuntime(ed)).toBe(false);
    });
});
