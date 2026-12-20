/**
 * Batch "adapters-flow", families failure-report and refusal-report: what the editor reports when capture fails, when a
 * mutation is refused, when the editor ends in the middle of a call, and what the session makes of it.
 *
 *   FR1  a capture failure of a generated kind (an operation the model refuses, a count Univer holds that is no whole
 *        number, parameters capture cannot read inside its listener, a mutation with no rule whose report is cut off, a
 *        failure while Univer is compared after remote operations, a remote write a host listener throws on) after a
 *        generated run of edits, some handed out before it: the failure carries exactly the edits not handed out, each
 *        once, and nothing else (none at all when remote operations were being written: those are no local edits); it is
 *        the same object at every flush until a load; a failure inside one of Univer's callbacks is announced to the
 *        subscribers before the task ends; after a load nothing of it is left and edits are captured again (REQ-AD59,
 *        REQ-AD67, REQ-AD2, REQ-AD73).
 *   FR2  two sessions on real Univers, a hub and a `MemoryStorage`: generated edits, refused mutations of six kinds and
 *        turns of the event loop, ending (or not) with a capture failure of four kinds in the same task as the last edits:
 *        every edit is committed exactly once or reported discarded exactly once (INV-10, REQ-C42, REQ-AD59); each
 *        refusal is one `refused` event, as the editor said it, counted (REQ-C47, REQ-C48, REQ-AD82); the failure is one
 *        resync; afterwards both sides hold the same document (INV-1).
 *   FR3  mutations in flight when the editor attaches (a reload, a join) or when it loads, of five kinds: no capture
 *        failure for them, the load's state held, edits captured after (REQ-AD162, REQ-AD150).
 *   FR4  capture failing inside the end of a calculation that carried sheet names (a host before-listener throws, once, on
 *        what capture executes there): the procedure sees the end, no stuck verdict, the failure reported at the next
 *        flush (REQ-AD166, REQ-AD145, REQ-AD155, REQ-AD59).
 *   FR5  the end or the stop met in the middle of a call (`adflow-ends.ts`), the stop by another workbook weighted: the
 *        call throws the end's code and nothing else, every later call too (REQ-AD186, REQ-AD131, REQ-AD139).
 *
 * Deviations (declared in the batch record): FR1 sets the row count of a sheet's configuration in Univer's snapshot to
 * 2.5 (a Univer that does odd things, as `adapters.r3.test.ts` does); FR4 waits past the stall bound by turns of the
 * event loop (`turnsFor`), as a verdict comes from a timer; FR2 uses the testkit's `FakeClock` for the sessions.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import type { AdapterError, EditRefusal, ResyncInfo } from '../../src/index';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { CommandType } from '@univerjs/core';
import { SetRangeValuesCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { Hub, MemoryStorage } from '../../../server/src/index';
import { FakeClock, Net } from '../../../testkit/src/net';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { readBook, Session, UniverEditor } from '../../src/index';
import { CALCULATION_NOTIFICATION, TRIGGER_CALCULATION } from '../../src/univer/engine';
import { sheet, World, withWorld } from './adcap-world';
import { endInCall } from './adflow-ends';
import { at, placeholder, range, restWithin, task, turnsFor } from './adflow-world';

const SEED = propsSeed(0xad_f1_fe);
const RULELESS = 'app.mutation.document-thing';
/** a mutation id longer than the model takes for an exclusive operation's (REQ-AD27) */
const LONG_ID = `app.mutation.${'x'.repeat(300)}`;

/** Tab1 (s1) 12 x 6 with a few values, Tab2 (s2) 8 x 4. */
function frBook(): Book {
    const b = emptyBook();
    b.props.name = '';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } }, 11: { 5: { v: 'end', t: 1 } } } } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 4, cellData: { 0: { 0: { v: 2, t: 2 } } } } as never));
    b.order.push('s1', 's2');
    return b;
}

function failureOf(f: () => unknown): AdapterError | undefined {
    try {
        f();
    } catch (e) {
        return e as AdapterError;
    }
    return undefined;
}

const count = (text: string, token: string) => text.split(`"${token}"`).length - 1;
/** A value as a text with its keys in order (a refusal as the session passes it on may list its fields in another order). */
const keyed = (x: unknown): string => JSON.stringify(x, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

// ---- the failures --------------------------------------------------------------------------------------------------

type LocalFail = 'model refuses its id' | 'count no whole number' | 'unreadable parameters' | 'report cut';
type RemoteFail = 'apply verified' | 'apply refused by a host';
type FailKind = LocalFail | RemoteFail;
const LOCAL_FAILS: readonly LocalFail[] = ['model refuses its id', 'count no whole number', 'unreadable parameters', 'report cut'];
const REMOTE_FAILS: readonly RemoteFail[] = ['apply verified', 'apply refused by a host'];
/** failures met inside one of Univer's callbacks (not at a flush): announced to the subscribers (REQ-AD67) */
const IN_CALLBACK: ReadonlySet<FailKind> = new Set<FailKind>(['unreadable parameters', 'report cut', 'model refuses its id']);

/** What a Univer needs, before its editor, for every kind of failure: the commands registered, the cutting listener. */
function failingHost(w: World, h: Headless): { cut: { armed: boolean } } {
    const regs = [
        h.commands.registerCommand({ id: RULELESS, type: CommandType.MUTATION, handler: () => true } as never),
        h.commands.registerCommand({ id: LONG_ID, type: CommandType.MUTATION, handler: () => true } as never),
    ];
    const cut = { armed: false };
    // before capture's: a broken plugin's listener that cuts off the report of the mutation with no rule (ASM-AD1)
    const sub = h.commands.onCommandExecuted((info) => {
        if (!cut.armed || info.id !== RULELESS) return;
        cut.armed = false;
        throw new Error('a broken plugin');
    });
    w.later(() => {
        sub.dispose();
        for (const r of regs) r.dispose();
    });
    return { cut };
}

/** Makes capture fail locally, on Tab2 or on the workbook (never on the edits' sheet: LIM-AD13). */
function failLocally(h: Headless, kind: LocalFail, cut: { armed: boolean }): void {
    const u = h.unitId;
    const run = (id: string, params: object) => {
        try {
            h.commands.syncExecuteCommand(id, { unitId: u, ...params });
        } catch {
            // the cut report throws to its caller
        }
    };
    if (kind === 'model refuses its id') run(LONG_ID, { subUnitId: 's2', what: 1 });
    else if (kind === 'count no whole number') {
        (sheet(h, 's2')!.getConfig() as { rowCount: number }).rowCount = 2.5;
        run('sheet.mutation.set-range-values', { subUnitId: 's2', cellValue: { 0: { 1: { v: 'odd', t: 1 } } } });
    } else if (kind === 'unreadable parameters') run('sheet.mutation.set-workbook-calculation-settings', { settings: { a: 1 }, odd: 1n });
    else {
        cut.armed = true;
        run(RULELESS, { subUnitId: 's2' });
    }
}

// FR1 ------------------------------------------------------------------------------------------------------------

describe('adflow failure-report FR1: a capture failure carries exactly the edits not handed out, is the same until a load, and is announced [REQ-AD59, REQ-AD67, REQ-AD2]', () => {
    it('FR1: generated edits, some handed out, then a failure of a generated kind', async () => {
        const edit = fc.record({ row: fc.integer({ min: 1, max: 10 }), out: fc.boolean() });
        await checkAsync(SEED + 1, 40, fc.asyncProperty(fc.array(edit, { minLength: 0, maxLength: 5 }), fc.constantFrom<FailKind>(...LOCAL_FAILS, ...REMOTE_FAILS), fc.boolean(), async (edits, kind, subscribedLate) =>
            withWorld(async (w) => {
                const h = w.univer(frBook());
                const { cut } = failingHost(w, h);
                const ed = w.editor(h, { undo: 'never' });
                ed.load(frBook());
                ed.flush();
                const snapshot = cloneBook(ed.model);
                const remote = (REMOTE_FAILS as readonly string[]).includes(kind);
                let calls = 0;
                if (!subscribedLate) w.later(ed.onDirty(() => void calls++));
                // each edit its own column: no edit overwrites another
                const marks = edits.map((_, i) => `e${i}`);
                let handedOut = 0;
                for (const [i, e] of edits.entries()) {
                    h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(e.row, i % 6), value: { v: marks[i], t: 1 } });
                    if (e.out || remote) {
                        const ops = ed.flush();
                        holds(marks.slice(handedOut, i + 1).every((m) => count(JSON.stringify(ops), m) === 1), 'REQ-AD59', () => `a flush did not hand out the edits before it (${show(ops, 300)})`);
                        handedOut = i + 1;
                    }
                }
                if (subscribedLate) w.later(ed.onDirty(() => void calls++));
                await task();
                const callsBefore = calls;
                let applied: AdapterError | undefined;
                if (!remote) failLocally(h, kind as LocalFail, cut);
                else if (kind === 'apply verified') {
                    // something answers a remote write with writes of its own, marked as Univer marks its side effects; one of
                    // them is a name the model refuses (adapters.r3.test.ts): found while Univer is compared after the write
                    const sub = h.commands.onMutationExecutedForCollab((info) => {
                        if (info.id !== 'sheet.mutation.set-tab-color') return;
                        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's1', cellValue: { 6: { 5: { v: 'side effect', t: 1 } } } }, { onlyLocal: true });
                        h.commands.syncExecuteCommand('sheet.mutation.set-workbook-name', { unitId: h.unitId, name: 'n'.repeat(2000) }, { onlyLocal: true });
                    });
                    applied = failureOf(() => ed.apply([{ t: 'sheet.set', sheet: 's2', props: { tabColor: '#ff0000' } } as Op]));
                    sub.dispose();
                } else {
                    let armed = true;
                    const sub = h.commands.beforeCommandExecuted((info, options) => {
                        if (!armed || !options?.fromCollab || info.id !== 'sheet.mutation.set-range-values') return;
                        armed = false;
                        throw new Error('a host listener refuses the remote write');
                    });
                    applied = failureOf(() => ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 9: { 5: { c: { v: 'remote', t: 1 } } } } } as Op]));
                    sub.dispose();
                }
                if (remote) holds(applied !== undefined, 'REQ-AD59', () => `${kind}: the apply did not fail (setup)`);
                await task();
                const what = `${kind} after ${show(edits)}`;
                if (IN_CALLBACK.has(kind)) holds(calls > callsBefore, 'REQ-AD67, REQ-AD59', () => `${what}: a failure inside Univer's callback was not announced to the subscribers within the task`);
                const first = failureOf(() => ed.flush());
                holds(first?.code === 'capture-failed', 'REQ-AD59', () => `${what}: the flush after it gave ${first ? `${first.code}: ${show(String(first.message), 200)}` : 'no failure'}`);
                const captured = [...(first!.captured ?? [])];
                const text = JSON.stringify(captured);
                if (remote) holds(captured.length === 0, 'REQ-AD59, REQ-AD2', () => `${what}: the failure carries ${show(captured, 300)}; remote operations were being written, nothing of it is a local edit`);
                else {
                    const unsent = marks.slice(handedOut);
                    const wrong = marks.filter((m, i) => count(text, m) !== (i >= handedOut ? 1 : 0));
                    holds(wrong.length === 0, 'REQ-AD59, LIM-AD13', () => `${what}: the failure carries ${show(captured, 400)}; wanted the edits not handed out, each once (${show(unsent)}); wrong: ${show(wrong)}`);
                    const others = captured.filter((o) => o.t !== 'cells.set' || o.sheet !== 's1');
                    holds(others.length === 0 && !/"odd"|"side effect"/.test(text), 'REQ-AD59', () => `${what}: the failure carries what is no local edit: ${show(captured, 300)}`);
                }
                const again = failureOf(() => ed.flush());
                holds(again === first && JSON.stringify([...(again?.captured ?? [])]) === text, 'REQ-AD59', () => `${what}: the next flush gave ${again === first ? 'the same failure with other operations' : 'another failure or none'}`);
                ed.load(cloneBook(snapshot));
                const after = failureOf(() => ed.flush());
                holds(after === undefined, 'REQ-AD59, REQ-AD73', () => `${what}: after the load the flush still fails: ${show(after?.message, 200)}`);
                h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(10, 4), value: { v: 'later', t: 1 } });
                const later = ed.flush();
                holds(count(JSON.stringify(later), 'later') === 1 && marks.every((m) => count(JSON.stringify(later), m) === 0), 'REQ-AD59', () => `${what}: an edit after the load: ${show(later, 300)}`);
            })));
    }, 120_000);
});

// FR2 ------------------------------------------------------------------------------------------------------------

type RefKind = 'cell rows broken' | 'workbook name too long' | 'sheet name no text' | 'calculation settings' | 'no row left' | 'sheet name in use';
const REF_KINDS: readonly RefKind[] = ['cell rows broken', 'workbook name too long', 'sheet name no text', 'calculation settings', 'no row left', 'sheet name in use'];

function refuse(h: Headless, kind: RefKind): void {
    const u = h.unitId;
    const run = (id: string, params: object) => {
        try {
            h.commands.syncExecuteCommand(id, { unitId: u, ...params });
        } catch {
            // a refused mutation may throw to its caller
        }
    };
    if (kind === 'cell rows broken') run('sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 3: null } });
    else if (kind === 'workbook name too long') run('sheet.mutation.set-workbook-name', { name: 'w'.repeat(1100) });
    else if (kind === 'sheet name no text') run('sheet.mutation.set-worksheet-name', { subUnitId: 's2', name: 5 });
    else if (kind === 'calculation settings') run('sheet.mutation.set-workbook-calculation-settings', { settings: { enableIterativeCalculation: true, maxIterations: 7, maxChange: 0.5 } });
    else if (kind === 'no row left') run('sheet.mutation.remove-rows', { subUnitId: 's2', range: range(0, 7, 0, 3) });
    else run(SetWorksheetNameCommand.id, { subUnitId: 's2', name: 'TAB1' });
}

type SStep = { k: 'edit' } | { k: 'refuse'; kind: RefKind } | { k: 'turn' };
const sStep: fc.Arbitrary<SStep> = fc.oneof(
    { weight: 3, arbitrary: fc.constant<SStep>({ k: 'edit' }) },
    { weight: 2, arbitrary: fc.constantFrom(...REF_KINDS).map((kind): SStep => ({ k: 'refuse', kind })) },
    { weight: 1, arbitrary: fc.constant<SStep>({ k: 'turn' }) },
);

interface Client { h: Headless; editor: UniverEditor; session: Session; refused: EditRefusal[]; told: EditRefusal[]; resyncs: ResyncInfo[]; errors: unknown[] }

function sessions(w: World) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => frBook(), room: { clientId: (k) => k }, now: () => clock.t });
    const net = new Net(hub);
    const join = (name: string, setup?: (h: Headless) => void): Client => {
        const h = w.univer(placeholder());
        setup?.(h);
        const editor = w.editor(h, { undo: 'never' });
        let n = 0;
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
        const c: Client = { h, editor, session, refused: [], told: [], resyncs: [], errors: [] };
        session.on('refused', (r) => void c.refused.push(r));
        session.on('resync', (i) => void c.resyncs.push(i));
        session.on('error', (e) => void c.errors.push(e));
        // the editor's own word, heard beside the session's
        w.later(editor.onRefused((r) => void c.told.push(r)));
        w.later(() => void session.close());
        session.start();
        return c;
    };
    const settle = async (rounds = 3) => {
        for (let k = 0; k < rounds; k++) {
            await task();
            await net.settle();
        }
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    return { join, settle, committed };
}

describe('adflow failure-report FR2: through sessions, every edit committed or reported once, every refusal reported once [INV-10, REQ-C42, REQ-C47, REQ-C48, REQ-AD59, REQ-AD82]', () => {
    it('FR2: edits, refused mutations and turns, then (or not) a capture failure in the same task as the last edits', async () => {
        await checkAsync(SEED + 2, 30, fc.asyncProperty(fc.array(sStep, { minLength: 1, maxLength: 8 }), fc.option(fc.constantFrom(...LOCAL_FAILS), { nil: undefined }), async (steps, failure) =>
            withWorld(async (w) => {
                const s = sessions(w);
                let cut = { armed: false };
                const A = s.join('A', (h) => void (cut = failingHost(w, h).cut));
                const B = s.join('B');
                await s.settle();
                holds(A.session.phase === 'live' && B.session.phase === 'live', 'INV-1', () => `setup: the sessions are ${A.session.phase}, ${B.session.phase}`);
                const marks: string[] = [];
                let refusals = 0;
                for (const st of steps) {
                    if (st.k === 'edit') {
                        const i = marks.length;
                        marks.push(`m${i}`);
                        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(1 + (i % 10), i % 6), value: { v: `m${i}`, t: 1 } });
                    } else if (st.k === 'refuse') {
                        refusals++;
                        refuse(A.h, st.kind);
                    } else await s.settle(1);
                }
                if (failure) failLocally(A.h, failure, cut);
                await s.settle(6);
                const what = `steps ${show(steps)}, failure ${failure ?? 'none'}`;
                holds(A.told.length === refusals, 'REQ-AD79, REQ-AD82', () => `${what}: the editor refused ${A.told.length} times, ${refusals} refused mutations executed`);
                holds(keyed(A.refused) === keyed(A.told), 'REQ-C47', () => `${what}: the session reported ${show(A.refused, 300)}; the editor refused ${show(A.told, 300)}`);
                holds(A.session.stats.refused === A.told.length, 'REQ-C48', () => `${what}: stats.refused ${A.session.stats.refused}, ${A.told.length} refusals`);
                holds(JSON.stringify(A.resyncs.map((r) => r.reason)) === JSON.stringify(failure ? ['capture-failed'] : []), 'REQ-AD59, REQ-C42', () => `${what}: resyncs ${show(A.resyncs.map((r) => r.reason))}`);
                const committed = JSON.stringify(await s.committed());
                const reported = JSON.stringify(A.resyncs.flatMap((r) => [...r.discarded, ...r.uncertain]));
                const wrong = marks.filter((m) => count(committed, m) + count(reported, m) !== 1);
                holds(wrong.length === 0, 'INV-10, REQ-C42, REQ-AD59', () => `${what}: edits not committed or reported exactly once: ${wrong.map((m) => `${m} committed ${count(committed, m)}, reported ${count(reported, m)}`).join('; ')}`);
                holds(A.errors.length === 0 && B.errors.length === 0, 'REQ-C42', () => `${what}: errors ${show([...A.errors, ...B.errors].map(String), 300)}`);
                holds(A.session.phase === 'live', 'INV-1', () => `${what}: A is ${A.session.phase}`);
                const [da, db, ua] = [digestBook(A.editor.model), digestBook(B.editor.model), digestBook(readBook(A.h))];
                holds(da === db && ua === da, 'INV-1', () => `${what}: A's model ${da === db ? 'is' : 'is not'} B's; A's Univer ${ua === da ? 'is' : 'is not'} its model`);
            })));
    }, 120_000);
});

// FR3 ------------------------------------------------------------------------------------------------------------

type InFlight = 'row count larger' | 'column count larger' | 'no rule' | 'cell' | 'calculation settings';
type Where = 'reload' | 'join' | 'load of an attached editor';

/** Tab1 (s1) 20 x 8: A1:A6 1..6, F1 `=A1+1`, F2 `=SUM(A1:A6)`; Tab2 (s2) 8 x 6. */
function calcBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[1]![5] = { f: '=SUM(A1:A6)' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
    b.order.push('s1', 's2');
    return b;
}

describe('adflow failure-report FR3: a mutation in flight at the attach or a load is no mutation capture missed [REQ-AD162, REQ-AD150]', () => {
    it('FR3: one to three mutations of five kinds, executed and not awaited, then the attach or the load', async () => {
        await checkAsync(SEED + 3, 12, fc.asyncProperty(fc.constantFrom<Where>('reload', 'join', 'load of an attached editor'), fc.array(fc.constantFrom<InFlight>('row count larger', 'column count larger', 'no rule', 'cell', 'calculation settings'), { minLength: 1, maxLength: 3 }), async (where, kinds) =>
            withWorld(async (w) => {
                const h = w.univer(where === 'join' ? placeholder() : calcBook(), { formula: true });
                const reg = h.commands.registerCommand({ id: RULELESS, type: CommandType.MUTATION, handler: () => true } as never);
                w.later(() => reg.dispose());
                let ed = where === 'load of an attached editor' ? w.editor(h, { undo: 'any' }) : undefined;
                if (ed) {
                    ed.load(calcBook());
                    ed.flush();
                }
                holds(await restWithin([h]), 'REQ-AD116', () => 'setup: no rest');
                const sh = where === 'join' ? 'placeholder' : 's1';
                const u = h.unitId;
                const params: Record<InFlight, [string, object]> = {
                    'row count larger': ['sheet.mutation.set-worksheet-row-count', { unitId: u, subUnitId: sh, rowCount: 40 }],
                    'column count larger': ['sheet.mutation.set-worksheet-column-count', { unitId: u, subUnitId: sh, columnCount: 12 }],
                    'no rule': [RULELESS, { unitId: u, subUnitId: sh }],
                    'cell': ['sheet.mutation.set-range-values', { unitId: u, subUnitId: sh, cellValue: { 0: { 0: { v: 'in flight', t: 1 } } } }],
                    'calculation settings': ['sheet.mutation.set-workbook-calculation-settings', { unitId: u, settings: { enableIterativeCalculation: true, maxIterations: 9, maxChange: 0.25 } }],
                };
                // the application executes them and does not await them: their handlers ran, their reports come later
                const done = kinds.map((k) => h.commands.executeCommand(params[k][0], params[k][1]).then(() => undefined, () => undefined));
                ed ??= w.editor(h, { undo: 'any' });
                ed.load(calcBook());
                const what = `${show(kinds)} in flight at ${where}`;
                const atLoad = failureOf(() => ed!.flush());
                await Promise.all(done);
                await task();
                const after = failureOf(() => ed!.flush());
                holds(atLoad === undefined && after === undefined, 'REQ-AD162, REQ-AD150', () => `${what}: capture failed: ${show((atLoad ?? after)?.message, 300)}`);
                holds(await restWithin([h]), 'REQ-AD116', () => `${what}: no rest`);
                const lost = failureOf(() => ed!.flush());
                holds(lost === undefined, 'REQ-AD162, REQ-AD150', () => `${what}: capture failed at rest: ${show(lost?.message, 300)}`);
                holds(digestBook(readBook(h)) === digestBook(ed.model), 'REQ-AD162', () => `${what}: Univer does not hold the load's state`);
                h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: u, subUnitId: 's1', range: at(10, 2), value: { v: 'typed', t: 1 } });
                const typed = ed.flush();
                holds(count(JSON.stringify(typed), 'typed') === 1, 'REQ-AD162', () => `${what}: an edit after it is not handed out (${show(typed, 300)})`);
            })));
    }, 120_000);
});

// FR4 ------------------------------------------------------------------------------------------------------------

// a sheet renamed carries no names in the calculation that follows (the follow-up of a rename is its own, REQ-AD102)
type Cause = 'sheet inserted' | 'sheet removed';
const isEnd = (i: { id: string; params?: any }) => i.id === CALCULATION_NOTIFICATION && typeof i.params?.functionsExecutedState === 'number';

describe('adflow failure-report FR4: capture failing inside a calculation\'s end: the procedure sees the end, no false verdict [REQ-AD166, REQ-AD145, REQ-AD155]', () => {
    it('FR4: a calculation that carried sheet names; the host throws once on what capture executes in its end', async () => {
        await checkAsync(SEED + 4, 6, fc.asyncProperty(fc.constantFrom<Cause>('sheet inserted', 'sheet removed'), fc.constantFrom('the full calculation' as const, 'any command' as const), fc.integer({ min: 150, max: 300 }), async (cause, on, stuck) =>
            withWorld(async (w) => {
                let armed = false;
                let inEnd = false;
                let thrown = 0;
                const told: string[] = [];
                const h = w.univer(placeholder(), { formula: true });
                // before capture's report listeners: the end of a calculation is being reported
                const s1 = h.commands.onMutationExecutedForCollab((i) => {
                    if (isEnd(i)) inEnd = true;
                });
                const s2 = h.commands.beforeCommandExecuted((i) => {
                    if (!armed || !inEnd || thrown > 0) return;
                    if (on === 'the full calculation' && (i.id !== TRIGGER_CALCULATION || !(i.params as { forceCalculation?: unknown } | undefined)?.forceCalculation)) return;
                    thrown++;
                    throw new Error('host listener failed');
                });
                const ed = w.editor(h, { undo: 'any', stuck, onStuck: (e) => void told.push(e.code) });
                ed.load(calcBook());
                // after capture's: the end reported
                const s3 = h.commands.onMutationExecutedForCollab((i) => {
                    if (isEnd(i)) inEnd = false;
                });
                w.later(() => [s1, s2, s3].forEach((x) => x.dispose()));
                holds(await restWithin([h]), 'REQ-AD116', () => 'setup: no rest');
                armed = true;
                const u = h.unitId;
                if (cause === 'sheet inserted') {
                    const config = JSON.parse(JSON.stringify(sheet(h, 's2')!.getConfig()));
                    h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: u, index: 2, sheet: { ...config, id: 's3', name: 'Tab3', cellData: {} } });
                } else h.commands.syncExecuteCommand('sheet.command.remove-sheet', { unitId: u, subUnitId: 's2' });
                await restWithin([h]);
                const what = `${cause}, the host throwing on ${on}, stuck ${stuck} ms`;
                holds(thrown === 1, 'REQ-AD166', () => `setup: ${what}: the host threw ${thrown} times inside a calculation's end`);
                // past the stall bound, twice over, by turns of the event loop: the verdict comes from a timer
                await turnsFor(3 * stuck + 200);
                holds(told.length === 0, 'REQ-AD166, REQ-AD145, REQ-AD155', () => `${what}: the engine was called stuck (${show(told)}) after a calculation whose end came`);
                const f = failureOf(() => ed.flush());
                holds(f?.code === 'capture-failed' && /host listener failed/.test(String(f.message)), 'REQ-AD59, REQ-AD166', () => `${what}: the flush gave ${f ? `${f.code}: ${show(String(f.message), 200)}` : 'no failure'}`);
                holds(ed.settled, 'REQ-AD166', () => `${what}: the editor is not settled`);
            })));
    }, 120_000);
});

// FR5 ------------------------------------------------------------------------------------------------------------

describe('adflow failure-report FR5: the end or the stop met in the middle of a call is what the call throws [REQ-AD186, REQ-AD131, REQ-AD139]', () => {
    it('FR5: another workbook weighted, every end, every call', async () => {
        await endInCall(SEED + 5, 100, ['other workbook', 'other workbook', 'other workbook', 'dispose', 'disposeUnit', 'disposeUnit, remade', 'univer.dispose'], ['load', 'apply', 'repair', 'beyond']);
    }, 120_000);
});
