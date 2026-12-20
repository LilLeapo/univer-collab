/**
 * L4: capture differential (spec 09). A random user drives real Univer commands. After every command the
 * captured operations must
 *   (1) be well formed and valid on the state before the command,
 *   (2) take the model exactly to the replicated state Univer now has (full comparison, not only touched cells),
 *   (3) reproduce that state on a second, independent Univer through the apply adapter, down to what Univer
 *       shows and keeps (`viewOf`), not only what the model's extraction reads (R2A-16).
 *
 * The replica must have nothing of its own to send after applying them (INV-12, no echo).
 *
 * With several commands per flush and with undo, some steps are combinations of commands that only meet inside one
 * flush (R3A-5, `genCombo`): marks moved by a later structure command, a count made smaller and undone.
 *
 * With the formula plugin, one run also writes formulas the shared vocabulary lacks (R4A-B10, `MORE_FORMULAS`).
 *
 * Requirements checked here: INV-9 and, of spec 04, REQ-AD0 (a), REQ-AD1, REQ-AD3 (formula writes with onlyLocal), REQ-AD4, REQ-AD5, REQ-AD8, REQ-AD9, REQ-AD18, REQ-AD20, REQ-AD21, REQ-AD26, REQ-AD27, REQ-AD29, REQ-AD30, REQ-AD32, REQ-AD33, REQ-AD64, REQ-AD70.
 */
import type { Book, Op } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, precheck, validateOp } from '@univer-collab/ot';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { checkInvariants } from '../../testkit/src/check';
import { genBook, WILD_CONTENT } from '../../testkit/src/gen';
import { engineIdle, engineSettled, headless, headlessFromData, type Headless, viewDiff, viewOf, workbookData } from '../../testkit/src/headless';
import { seeded } from '../../testkit/src/rng';
import { act, genAction, genCombo, type UserAction } from '../../testkit/src/user';
import { Capture, readBook, UniverEditor } from '../src/index';

const RUNS = Number(process.env.DIFF_RUNS ?? 60);
const STEPS = 30;

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};

function firstDiff(a: string, b: string): string {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return `captured: …${a.slice(Math.max(0, i - 160), i + 160)}…\nunivers : …${b.slice(Math.max(0, i - 160), i + 160)}…`;
}

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Formulas the shared vocabulary (`user.ts`) lacks (R4A-B10): results for which the engine derives a number format
 * (dates, an operand that may carry one; none of it may reach the model, REQ-AD70), array formulas and position
 * functions. What a replica's engine shows for the last two after a remote structure operation is LIM-AD15; the model
 * and `viewOf` (which leaves formula results out) must still agree.
 */
const MORE_FORMULAS = ['=DATE(2024,1,1)', '=TODAY()', '=NOW()', '=TIME(12,0,0)', '=A1*2', '=SEQUENCE(2,2)', '=TRANSPOSE(A1:B2)', '=A1:A2', '=ROW()', '=COLUMN()'];

function genFormula(rng: ReturnType<typeof seeded>, h: Headless): UserAction | undefined {
    const wb = h.instances.getUnit<any>(h.unitId);
    const sheets = wb.getSheets().filter((ws: any) => !ws.isSheetHidden());
    if (!sheets.length) return undefined;
    const ws = sheets[rng.int(0, sheets.length - 1)];
    const rows = ws.getRowCount();
    const cols = ws.getColumnCount();
    if (rows === 0 || cols === 0) return undefined;
    const r = rng.int(0, rows - 1);
    const c = rng.int(0, cols - 1);
    const f = MORE_FORMULAS[rng.int(0, MORE_FORMULAS.length - 1)]!;
    return { name: 'formula+', id: SetRangeValuesCommand.id, params: { unitId: h.unitId, subUnitId: ws.getSheetId(), range: { startRow: r, endRow: r, startColumn: c, endColumn: c }, value: { f } } };
}

interface Stats {
    actions: number;
    accepted: number;
    ops: Map<string, number>;
    unknown: Set<string>;
    /** accepted actions by name */
    kinds: Map<string, number>;
}

/** The engine of `h` idle and the stable result of `capture` (a capture with no editor) neither due nor running, two turns in a row. */
async function atRest(h: Headless, capture: Capture, turns = 20000): Promise<boolean> {
    let calm = 0;
    for (let i = 0; i < turns; i++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        calm = engineIdle(h) && capture.stable.settled ? calm + 1 : 0;
        if (calm >= 2) return true;
    }
    return false;
}

async function run(seed: number, formula: boolean, stats: Stats, opts: { undo?: boolean; untyped?: boolean; batch?: boolean; formulas?: boolean } = {}): Promise<void> {
    const rng = seeded(seed);
    const initial = genBook(rng);
    initial.opaque.clear();
    let author: Headless;
    let replica: Headless;
    if (opts.untyped) {
        // a snapshot as an importer or a demo would write it: values without types, odd type/value pairs
        const data = workbookData(initial, 'wb') as { sheets: Record<string, { cellData: Record<string, Record<string, unknown>>; rowCount: number; columnCount: number }> };
        for (const sheet of Object.values(data.sheets)) {
            for (let r = 0; r < sheet.rowCount; r++) {
                for (let c = 0; c < sheet.columnCount; c++) {
                    if (rng.int(0, 2) === 0) ((sheet.cellData[r] ??= {})[c] = { ...(sheet.cellData[r]![c] as object), ...WILD_CONTENT[rng.int(0, WILD_CONTENT.length - 1)] });
                }
            }
        }
        author = headlessFromData(data as never, { formula });
        replica = headlessFromData(data as never, { formula });
    } else {
        author = headless(initial, { formula });
        replica = headless(initial, { formula });
    }
    open.push(author, replica);
    const shadow = readBook(author);
    // the moment after a user action, when every report due has come (CaptureOptions.later, ASM-AD1): in an
    // application the rest of the action's task; here it comes when the action has completed
    const later: (() => void)[] = [];
    const lapse = () => {
        for (const fn of later.splice(0)) fn();
    };
    const replicaEditor = new UniverEditor(replica, { later: (fn) => later.push(fn) });
    if (!opts.untyped) expect(state(shadow)).toBe(state(initial));
    const capture = new Capture(author, shadow, { onUnknown: (id) => stats.unknown.add(id), later: (fn) => later.push(fn) });
    capture.start();

    let before = cloneBook(capture.model);
    for (let step = 0; step < STEPS; step++) {
        // R3A-5: with several commands per flush, and with undo, some steps are commands that only meet in one flush
        const combo = (opts.batch || opts.undo) && rng.int(0, 3) === 0 ? genCombo(rng, author) : undefined;
        const more = !combo && opts.formulas && rng.int(0, 2) === 0 ? genFormula(rng, author) : undefined;
        const action = combo ? undefined : more ?? genAction(rng, author, { undo: opts.undo });
        const actions = combo ? combo.actions : action ? [action] : [];
        const last = step === STEPS - 1;
        if (!actions.length && !(opts.batch && last)) continue;
        let accepted = false;
        let all = actions.length > 0;
        for (const a of actions) {
            stats.actions++;
            const ok = await act(author, a);
            lapse();
            if (formula && step % 4 === 0) await settle();
            // the engine calculates after a while: let it write its results (and what it derives with them) now
            if (a.name === 'formula+') await new Promise<void>((resolve) => setTimeout(resolve, 40));
            accepted ||= ok;
            all &&= ok;
            if (ok) {
                stats.accepted++;
                stats.kinds.set(a.name, (stats.kinds.get(a.name) ?? 0) + 1);
            }
        }
        if (combo && all) stats.kinds.set(`combo:${combo.name}`, (stats.kinds.get(`combo:${combo.name}`) ?? 0) + 1);
        // several commands may go into one flush, as when the user is faster than the microtask or offline
        if (opts.batch && !last && rng.int(0, 2) !== 0) continue;
        const ops: Op[] = capture.flush();
        const what = combo ? `combo ${combo.name} ${JSON.stringify(combo.actions.map((a) => [a.name, a.params]))}` : `${action?.name} ${JSON.stringify(action?.params)}`;
        const where = `seed ${seed} step ${step} ${what} (accepted=${accepted})`;

        // (1) well formed, and valid in sequence on the state before
        const check = cloneBook(before);
        for (const op of ops) {
            stats.ops.set(op.t, (stats.ops.get(op.t) ?? 0) + 1);
            expect(validateOp(op), `${where}\nmalformed ${JSON.stringify(op)}`).toBe(null);
            const pre = precheck(check, op);
            if (pre) throw new Error(`${where}\ncaptured op is not valid on its state: ${pre}\n${JSON.stringify(op)}\nall=${JSON.stringify(ops)}`);
            applyOp(check, op);
        }
        // (2) the model follows Univer exactly, once the author's formula engine is not in the middle of a calculation:
        // in the middle of one, its transient blank may sit on a plain cell in the way of an array (ASM-AD21, REQ-AD80),
        // which is no replicated state; the comparison is not widened for it
        if (formula && !(await engineSettled([author]))) throw new Error(`${where}\nthe author's formula engine did not come to rest`);
        const want = state(readBook(author));
        if (state(capture.model) !== want) throw new Error(`${where}\nshadow differs from Univer\nops=${JSON.stringify(ops)}\n${firstDiff(state(capture.model), want)}`);
        if (state(check) !== want) throw new Error(`${where}\nreplaying the captured ops does not give Univer's state`);
        const inv = checkInvariants(capture.model);
        if (inv) throw new Error(`${where}\ninvariant broken by a real Univer command: ${inv}`);

        // (3) a second Univer, fed only the operations, ends up the same
        // the replica is a full editor: its own capture is listening while the operations are applied, as in a session
        // as a session does: flush first. Whatever the replica's own formula engine wrote meanwhile must not
        // count as a local edit.
        const own = replicaEditor.flush();
        if (own.length) throw new Error(`${where}\nthe replica produced changes of its own: ${JSON.stringify(own).slice(0, 600)}`);
        try {
            replicaEditor.apply(ops);
        } catch (e) {
            throw new Error(`${where}\nreplica could not apply ${JSON.stringify(ops)}: ${(e as Error).message} ${JSON.stringify((e as { detail?: unknown }).detail)}`);
        }
        const echo = replicaEditor.flush();
        if (echo.length) throw new Error(`${where}\napplying remote operations looked like a local edit on the replica: ${JSON.stringify(echo).slice(0, 600)}`);
        if (state(replicaEditor.model) !== want) throw new Error(`${where}\nthe replica's model differs from the author\nops=${JSON.stringify(ops)}\n${firstDiff(state(replicaEditor.model), want)}`);
        // The replica's engine may be between the blank it set on a plain cell in the way of an array and the result
        // mutation that takes it back (ASM-AD21; seed 90197 of the run with MORE_FORMULAS). That window is no state
        // anyone replicates: the model above must be right at once, Univer once the engine is not in the middle of a
        // calculation (REQ-AD80). Until the fifth round this waited up to 200 ms for Univer to agree, whatever kept it
        // from agreeing; now it waits for the engine only, and compares once.
        if (formula && !(await engineSettled([replica]))) throw new Error(`${where}\nthe replica's formula engine did not come to rest`);
        const got = state(readBook(replica));
        if (got !== want) throw new Error(`${where}\nreplica differs from author\nops=${JSON.stringify(ops)}\n${firstDiff(got, want)}`);
        // The author's capture brings its workbook to the stable result itself (04 REQ-AD116), and no editor registers it
        // with `engineSettled` (`editorSettled` knows editors only): while the replica was waited for, the author's run may
        // have begun, and in the middle of a pass the author holds the engine's transient blank on a plain cell in the way
        // of an array (ASM-AD21). So the author is waited for too before what it shows is read (round 10: seed 90013 step
        // 16, once the quiet time followed the runs, REQ-AD129, and a run could begin there)
        if (formula && !(await atRest(author, capture))) throw new Error(`${where}\nthe author's stable result did not come`);
        const shown = viewDiff(viewOf(author), viewOf(replica));
        if (shown.length) throw new Error(`${where}\nthe replica shows something else than the author\nops=${JSON.stringify(ops).slice(0, 600)}\n${shown.join('\n')}`);
        before = cloneBook(capture.model);
    }
    if (formula) {
        await settle();
        const late = capture.flush();
        if (late.length) throw new Error(`seed ${seed}: formula calculation produced replicated changes: ${JSON.stringify(late).slice(0, 600)}`);
        const lateReplica = replicaEditor.flush();
        if (lateReplica.length) throw new Error(`seed ${seed}: the replica produced changes of its own: ${JSON.stringify(lateReplica).slice(0, 600)}`);
    }
    capture.dispose();
    replicaEditor.dispose();
    for (const h of open.splice(0)) h.dispose();
}

const newStats = (): Stats => ({ actions: 0, accepted: 0, ops: new Map(), unknown: new Set(), kinds: new Map() });

describe('capture differential: real Univer commands -> operations -> model and a second Univer', () => {
    it(`without the formula plugin (${RUNS} sessions x ${STEPS} commands)`, async () => {
        const stats = newStats();
        for (let i = 0; i < RUNS; i++) await run(20000 + i, false, stats);
        expect(stats.accepted).toBeGreaterThan(stats.actions * 0.6);
        // every kind of modelled operation must have been produced by some real command
        for (const kind of ['cells.set', 'rows.set', 'cols.set', 'merges.add', 'merges.remove', 'rows.insert', 'rows.remove', 'cols.insert', 'cols.remove', 'rows.move', 'cols.move', 'sheet.insert', 'sheet.remove', 'sheet.move', 'sheet.set', 'book.set']) {
            expect(stats.ops.get(kind) ?? 0, `no command produced ${kind}`).toBeGreaterThan(0);
        }
        // the commands that reached the defects of the second review were really executed (R2A-16, R2A-17)
        for (const name of ['rowCount', 'colCount', 'rowData', 'colData', 'moveRows', 'moveCols', 'copySheet', 'autofill', 'reorder', 'custom', 'rich']) {
            expect(stats.kinds.get(name) ?? 0, `Univer never accepted a ${name} action`).toBeGreaterThan(0);
        }
        expect([...stats.unknown]).toEqual([]);
        // capture never emits an opaque operation (REQ-AD20)
        expect(stats.ops.get('opaque') ?? 0).toBe(0);
    });

    it(`with the formula plugin (${Math.ceil(RUNS / 2)} sessions x ${STEPS} commands)`, async () => {
        const stats = newStats();
        for (let i = 0; i < Math.ceil(RUNS / 2); i++) await run(30000 + i, true, stats);
        expect(stats.accepted).toBeGreaterThan(stats.actions * 0.6);
        expect([...stats.unknown]).toEqual([]);
        // most of it is waiting for the engines: since R6A-B6 / QA4 every comparison waits for the engine's debounce
        // (10 ms) and its calculation, twice a step, where it used to compare at once (R6 x20: 0.7 to 0.8 s a session)
    }, Math.max(120_000, RUNS * 1_500));

    it(`with the formula plugin and formulas the shared vocabulary lacks: dates, arrays, positions (${Math.ceil(RUNS / 2)} sessions x ${STEPS} commands) [R4A-B10, REQ-AD70]`, async () => {
        const stats = newStats();
        for (let i = 0; i < Math.ceil(RUNS / 2); i++) await run(90000 + i, true, stats, { formulas: true });
        expect(stats.accepted).toBeGreaterThan(stats.actions * 0.6);
        expect(stats.kinds.get('formula+') ?? 0, 'no formula of the extra vocabulary was accepted').toBeGreaterThan(0);
        expect([...stats.unknown]).toEqual([]);
        // most of it is waiting for the engine (40 ms after each extra formula), not computing; since round 10 also for the
        // author's runs of the stable result before the shown states are compared (DIFF_RUNS=500: 713 s, so more room)
    }, Math.max(120_000, RUNS * 2_000));

    it(`on snapshots with untyped and oddly typed values (${Math.ceil(RUNS / 2)} sessions x ${STEPS} commands) [R1P-26]`, async () => {
        const stats = newStats();
        for (let i = 0; i < Math.ceil(RUNS / 2); i++) await run(50000 + i, i % 2 === 1, stats, { untyped: true });
        expect(stats.accepted).toBeGreaterThan(stats.actions * 0.6);
        // half of them with the formula plugin: waiting for the engines, as above
    }, Math.max(120_000, RUNS * 1_500));

    it(`several commands per flush (${RUNS} sessions x ${STEPS} commands)`, async () => {
        const stats = newStats();
        for (let i = 0; i < RUNS; i++) await run(70000 + i, i % 3 === 2, stats, { batch: true, undo: i % 2 === 1 });
        expect(stats.accepted).toBeGreaterThan(stats.actions * 0.5);
        // the combinations of R3A-5 really ran, every command of them accepted
        for (const name of ['colMarkRemove', 'rowMarkRemove', 'colMarkMove', 'rowCountUndo', 'colCountUndo', 'countThenInsert']) {
            expect(stats.kinds.get(`combo:${name}`) ?? 0, `the combination ${name} never ran`).toBeGreaterThan(0);
        }
        // a third of them with the formula plugin: waiting for the engines, as above
    }, Math.max(120_000, RUNS * 1_500));

    it(`with undo and redo (${Math.ceil(RUNS / 2)} sessions x ${STEPS} commands)`, async () => {
        const stats = newStats();
        for (let i = 0; i < Math.ceil(RUNS / 2); i++) await run(40000 + i, false, stats, { undo: true });
        expect(stats.accepted).toBeGreaterThan(stats.actions * 0.5);
        // undo and redo really run (R2A-15: without a focused unit Univer refused every one of them)
        expect(stats.kinds.get('undo') ?? 0, 'no undo was accepted').toBeGreaterThan(0);
        expect(stats.kinds.get('redo') ?? 0, 'no redo was accepted').toBeGreaterThan(0);
        for (const name of ['colMarkRemove', 'rowCountUndo', 'colCountUndo']) {
            expect(stats.kinds.get(`combo:${name}`) ?? 0, `the combination ${name} never ran`).toBeGreaterThan(0);
        }
    });
});
