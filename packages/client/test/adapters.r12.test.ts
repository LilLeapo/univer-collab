/**
 * Round 12 of the Univer adapters (04 §2.9, §4; the triage record `2026-12-12-r12-triage-adapters`): the editor ends
 * with its workbook and its Univer, and is bound to the workbook object it attached to (R12A-A1, A's QA3 and QA4;
 * REQ-AD139); the host's order to switch documents (REQ-AD143); a stop or an end during a load is not lifted by it (A's
 * QA2, REQ-AD140); a failed start leaves the runtime's place as it found it (A's QA6, REQ-AD141); function names as the
 * engine reads them (R12A-A2, A's QA1; REQ-AD142); the killers of reviewer A's surviving mutants M5, M6, M7, M12 and
 * M19 (R12A-A3). Each test of a finding was written to fail on the code of round 12 as reviewed (`UC_ORIG=client` or
 * `UC_ORIG=all`, the fix's own config); the failing lines are quoted in the record.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import type { Headless } from '../../testkit/src/headless';
import type { Write } from '../../testkit/src/stable-shapes';
import { afterEach, describe, expect, it } from 'vitest';
import { BaseDataModel, IUniverInstanceService, Univer, UniverInstanceType } from '@univerjs/core';
import { UniverFormulaEnginePlugin } from '@univerjs/engine-formula';
import { RemoveRowCommand, SetRangeValuesCommand, UniverSheetsPlugin } from '@univerjs/sheets';
import { applyOp, bookToJson, canon, cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { AdapterError, ModelEditor, readBook, Session, UniverEditor } from '../src/index';
import { engineSettled, headless, headlessFromData, workbookData } from '../../testkit/src/headless';
import { initialBook } from '../../testkit/src/engine-sim';
import { FakeClock, Net } from '../../testkit/src/net';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { modelOf } from '../../testkit/src/stable-shapes';
import { calls } from '../../testkit/src/names';
import { VOLATILE, volatileReach } from '../../testkit/src/volatile';
import { seeded } from '../../testkit/src/rng';
import { bringsRuns, needsRuns } from '../src/univer/stable';
import { CALCULATION_NOTIFICATION, calculateAll } from '../src/univer/engine';
import { bind, exec, run } from '../src/univer/handle';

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
const cellOp = (r: number, c: number, v: unknown): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v, t: typeof v === 'number' ? 2 : 1 } } } } }) as Op;

function placeholder(): Book {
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

/** A client of a Univer that holds `doc` (07's join path); its editor meets the runtime's check with `checkRuntime`. */
function joiner(doc: Book = initialBook(), checkRuntime = false, unitId = 'wb'): Side {
    const h = headless(placeholder(), { formula: true, checkRuntime, unitId });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(doc));
    return { h, ed };
}

/** Another workbook `unitId` made in the Univer of `h` (no editor: it would not attach). */
function another(h: Headless, unitId = 'wbB', doc = initialBook()): void {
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

async function rest(...sides: Array<{ h: Headless }>): Promise<void> {
    expect(await engineSettled(sides.map((s) => s.h)), 'every engine and editor comes to rest').toBe(true);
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

function replicated(b: Book): string {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
}

/** The workbook object the Univer of `h` lists under `unitId` now, if any. */
const listed = (h: Headless, unitId = 'wb') => h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u) => u.getUnitId() === unitId);
const disposeUnit = (h: Headless, unitId = 'wb') => h.univer.__getInjector().get(IUniverInstanceService).disposeUnit(unitId);
const raw = (h: Headless, sheet: string, r: number, c: number) => listed(h)?.getSheetBySheetId(sheet)?.getCellRaw(r, c);
const shownAt = (h: Headless, sheet: string, r: number, c: number) => listed(h)?.getSheetBySheetId(sheet)?.getCell(r, c)?.v;
const cellOf = (b: Book, r: number, c: number) => JSON.stringify(b.sheets.get('s1')?.cells.get(r)?.get(c)?.c ?? null);

function docOne(): Book {
    const b = initialBook();
    b.props.name = 'One';
    return b;
}
function docTwo(): Book {
    const b = initialBook();
    b.props.name = 'Two';
    b.sheets.get('s1')!.cells.get(0)!.set(0, { c: { v: 'two_a1', t: 1 } } as never);
    return b;
}

/**
 * Reviewer A's p05 world: a hub with rooms `doc` and `doc2`; client A (a checked Univer, the runtime's check on) of
 * `doc`, live; a peer of `doc` with no Univer. What A's editor returned from each flush (what its session sent) is
 * recorded; so are its session's events.
 */
async function world() {
    const storage = new MemoryStorage();
    const clock = new FakeClock();
    const one = docOne();
    const two = docTwo();
    const hub = new Hub({ anonymousWriters: true, storage, create: (unit) => cloneBook(unit === 'doc' ? one : two), room: { clientId: (key) => key }, now: () => clock.t });
    const net = new Net(hub);
    let n = 0;
    const sessionOf = (editor: UniverEditor | ModelEditor, unit: string, name: string) => {
        const s = new Session({ unit, editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => `${name}#${n++}`, firstSeq: () => 0 });
        open.push({ dispose: () => s.close() });
        return s;
    };
    const h = headless(placeholder(), { formula: true, checkRuntime: true, unitId: 'wb' });
    open.push(h);
    const settle = async () => {
        for (let i = 0; i < 6; i++) {
            await net.settle();
            clock.advance(1_000);
            await pause(0);
        }
        expect(await engineSettled([h])).toBe(true);
        await net.settle();
    };
    const e1 = new UniverEditor(h, { undo: 'never' });
    open.push(e1);
    const sent: Op[] = [];
    const flush = e1.flush.bind(e1);
    e1.flush = (f?: boolean) => {
        const ops = flush(f);
        sent.push(...ops);
        return ops;
    };
    const s1 = sessionOf(e1, 'doc', 'A');
    const errors: string[] = [];
    const lost: Op[] = [];
    s1.on('error', (e) => errors.push(e.code));
    s1.on('resync', (x) => lost.push(...x.discarded, ...x.uncertain));
    s1.on('stopped', (x: Lost) => lost.push(...x.discarded, ...x.uncertain));
    s1.start();
    const peer = new ModelEditor(emptyBook());
    const sp = sessionOf(peer, 'doc', 'P');
    sp.start();
    await settle();
    expect([s1.phase, sp.phase]).toEqual(['live', 'live']);
    expect(attachable(), 'A holds the place').toBe(false);
    return { hub, net, clock, h, e1, s1, peer, sp, sent, errors, lost, settle, sessionOf, one, two };
}

const peerEdit = cellOp(2, 5, 'typed_in_one');

/**
 * The commands the adapters execute in the Univer of `h` once `ended()` (the stack of the call holds a frame of
 * packages/client/src/univer), the engine's own included when they come from inside such a call; but not while the
 * test's host acts (`host`: a host's listener runs inside the write that called it).
 */
function editorWrites(h: Headless, ended: () => boolean): { seen: string[]; host: boolean } {
    const out = { seen: [] as string[], host: false };
    const commands = h.commands as unknown as Record<'syncExecuteCommand' | 'executeCommand', (id: string, ...rest: unknown[]) => unknown>;
    for (const name of ['syncExecuteCommand', 'executeCommand'] as const) {
        const real = commands[name].bind(h.commands);
        commands[name] = (id: string, ...rest: unknown[]) => {
            if (!out.host && ended() && /client[\\/]src[\\/]univer[\\/]/.test(new Error().stack ?? '')) out.seen.push(id);
            return real(id, ...rest);
        };
    }
    return out;
}

describe('R12A-A1: the editor ends with its workbook and its Univer, bound to the workbook it attached to [REQ-AD139, REQ-AD138, ASM-AD91, ASM-AD92, ASM-AD93, ASM-AD94, LIM-AD42, LIM-163, LIM-145]', () => {
    it('reviewer A\'s p05 (a): the host switches the Univer to doc2 without closing A\'s session: A ends; nothing of doc2 reaches doc, nothing of doc reaches doc2 or the Univer; A\'s session ends with LOAD_FAILED and hands back the edit made before', async () => {
        const w = await world();
        const headBefore = (await w.hub.peek('doc'))!.head;
        // an edit, and the host's switch in the same task: the session has not pumped it
        expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 'mine' } })).toBe(true);
        const sentBefore = w.sent.length;
        disposeUnit(w.h);
        expect([w.e1.ended?.code, attachable()], 'A ended at once and gave the place up').toEqual(['workbook-disposed', true]);
        w.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(placeholder(), 'wb') as never);
        const e2 = new UniverEditor(w.h, { undo: 'never' });
        open.push(e2);
        const s2 = w.sessionOf(e2, 'doc2', 'B');
        s2.start();
        await w.settle();
        expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(3, 4), value: { v: 'typed_in_two' } })).toBe(true);
        await w.settle();
        expect(w.peer.local(peerEdit)).toBeNull();
        await w.settle();
        const doc = (await w.hub.peek('doc'))!;
        const doc2 = (await w.hub.peek('doc2'))!.state();
        const local = readBook(w.h);
        expect(w.sent.length, 'A sent nothing after its workbook was disposed').toBe(sentBefore);
        expect([w.s1.phase, w.errors.includes('LOAD_FAILED'), s2.phase, w.sp.phase]).toEqual(['closed', true, 'live', 'live']);
        expect(w.lost, 'the edit made before the disposal is handed back (discarded), never sent').toContainEqual(cellOp(6, 0, 'mine'));
        expect(doc.head, 'room doc: only the peer\'s edit came').toBe(headBefore + 1);
        expect([doc.state().props.name, cellOf(doc.state(), 0, 0), cellOf(doc.state(), 3, 4), cellOf(doc.state(), 6, 0)]).toEqual(['One', cellOf(w.one, 0, 0), 'null', 'null']);
        expect([doc2.props.name, cellOf(doc2, 2, 5), cellOf(doc2, 3, 4)]).toEqual(['Two', 'null', JSON.stringify({ v: 'typed_in_two', t: 1 })]);
        expect([local.props.name, cellOf(local, 2, 5)], 'doc\'s edit is not written into the Univer of doc2').toEqual(['Two', 'null']);
        // the ended editor: every call throws its end and writes nothing into the Univer, which holds doc2 under the same id
        const shown = replicated(readBook(w.h));
        for (const call of [() => w.e1.flush(), () => w.e1.apply([cellOp(0, 0, 'x')]), () => w.e1.apply([]), () => w.e1.load(docOne()), () => w.e1.onDirty(() => {})]) {
            expect(thrown(call).code).toBe('workbook-disposed');
        }
        expect(replicated(readBook(w.h)), 'nothing written into doc2\'s workbook').toBe(shown);
    });

    it('reviewer A\'s p05 (b): the workbook made again from doc2\'s data, no new editor: an edit there does not reach room doc, nothing of doc is written into it', async () => {
        const w = await world();
        disposeUnit(w.h);
        w.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(cloneBook(w.two), 'wb') as never);
        await w.settle();
        expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 1), value: { v: 'typed_in_two' } })).toBe(true);
        await w.settle();
        expect(w.peer.local(peerEdit)).toBeNull();
        await w.settle();
        const doc = (await w.hub.peek('doc'))!.state();
        const local = readBook(w.h);
        expect(w.sent, 'A sent nothing').toEqual([]);
        expect([w.s1.phase, w.errors.includes('LOAD_FAILED')]).toEqual(['closed', true]);
        expect(cellOf(doc, 0, 1), 'the edit in doc2\'s workbook does not reach room doc').toBe(cellOf(w.one, 0, 1));
        expect([cellOf(local, 2, 5), cellOf(local, 0, 1)], 'doc\'s edit is not written into doc2\'s workbook').toEqual(['null', JSON.stringify({ v: 'typed_in_two', t: 1 })]);
        expect(attachable(), 'the place is free').toBe(true);
    });

    it('reviewer A\'s p05 (c), what it shows now: the workbook disposed and not made again, a peer edits doc: A\'s session ends with LOAD_FAILED at once, flush throws `workbook-disposed`, the place is free', async () => {
        const w = await world();
        disposeUnit(w.h);
        // told through `onDirty`: no timer, no remote operation needed
        for (let i = 0; i < 4 && w.s1.phase !== 'closed'; i++) {
            await w.net.settle();
            await pause(0);
        }
        expect([w.s1.phase, w.errors]).toEqual(['closed', ['LOAD_FAILED']]);
        expect(w.peer.local(peerEdit)).toBeNull();
        await w.settle();
        expect([thrown(() => w.e1.flush()).code, attachable(), w.sent.length, w.sp.phase]).toEqual(['workbook-disposed', true, 0, 'live']);
        expect(cellOf((await w.hub.peek('doc'))!.state(), 2, 5)).toBe(JSON.stringify({ v: 'typed_in_one', t: 1 }));
    });

    it('the Univer disposed under a live session (the page closed without closing it): the editor ends (`univer-disposed`), the session ends with LOAD_FAILED and hands back the edit and the mutation in flight; nothing is sent; no timer is left', async () => {
        const w = await world();
        expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 'mine' } })).toBe(true);
        // a mutation the host executes itself, asynchronously: run, its report not come yet (ASM-AD1)
        const late = w.h.commands.executeCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 7: { 0: { v: 'late' } } } });
        const sentBefore = w.sent.length;
        w.h.dispose();
        expect(await late).toBe(true);
        expect([w.e1.ended?.code, w.e1.settled, attachable()]).toEqual(['univer-disposed', true, true]);
        for (let i = 0; i < 4 && w.s1.phase !== 'closed'; i++) {
            await w.net.settle();
            await pause(0);
        }
        await pause(200);
        expect([w.s1.phase, w.errors, w.sent.length - sentBefore]).toEqual(['closed', ['LOAD_FAILED'], 0]);
        expect(w.lost, 'the edit and the mutation in flight, settled at the end').toEqual([{ t: 'cells.set', sheet: 's1', cells: { 6: { 0: { c: { v: 'mine', t: 1 } } }, 7: { 0: { c: { v: 'late', t: 1 } } } } }]);
        expect(cellOf((await w.hub.peek('doc'))!.state(), 6, 0)).toBe('null');
    });

    it('a host that follows 04 §4 to switch documents (close the session, dispose the editor, dispose the workbook, make the next, attach, start): nothing crosses, the place goes from one to the other [REQ-AD143]', async () => {
        const w = await world();
        expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 'mine' } })).toBe(true);
        await w.settle();
        const lostAtClose = w.s1.close();
        expect(lostAtClose).toEqual({ discarded: [], uncertain: [] });
        w.e1.dispose();
        expect([w.e1.ended?.code, attachable()]).toEqual(['disposed', true]);
        disposeUnit(w.h);
        w.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(placeholder(), 'wb') as never);
        const e2 = new UniverEditor(w.h, { undo: 'never' });
        open.push(e2);
        const s2 = w.sessionOf(e2, 'doc2', 'B');
        s2.start();
        await w.settle();
        expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(3, 4), value: { v: 'typed_in_two' } })).toBe(true);
        expect(w.peer.local(peerEdit)).toBeNull();
        await w.settle();
        const doc = (await w.hub.peek('doc'))!.state();
        const doc2 = (await w.hub.peek('doc2'))!.state();
        expect([cellOf(doc, 6, 0), cellOf(doc, 3, 4), cellOf(doc2, 6, 0), cellOf(doc2, 2, 5), cellOf(doc2, 3, 4)]).toEqual([JSON.stringify({ v: 'mine', t: 1 }), 'null', 'null', 'null', JSON.stringify({ v: 'typed_in_two', t: 1 })]);
        expect([s2.phase, w.errors, attachable()]).toEqual(['live', [], false]);
        expect(replicated(readBook(w.h))).toBe(replicated(doc2));
    });

    // the disposal at each point: what the host and the session are told, what is left in the Univer
    const points = ['flush', 'apply', 'load', 'run'] as const;
    for (const point of points) {
        for (const what of ['workbook', 'univer'] as const) {
            it(`the ${what === 'workbook' ? 'workbook disposed and one made under its id' : 'Univer disposed'} from a listener during ${point === 'run' ? 'a run of the stable result' : `\`${point}\``}: the editor ends there, the call throws the end (or the run stops), nothing more is written`, async () => {
                const x = joiner(modelOf([['s1', 0, 4, { f: '=SEQUENCE(2,2)' }], ['s1', 6, 1, { f: '=A1*10' }]]));
                await rest(x);
                const code = what === 'workbook' ? 'workbook-disposed' : 'univer-disposed';
                let after: object | undefined;
                const writes = editorWrites(x.h, () => x.ed.ended !== undefined);
                const dispose = () => {
                    writes.host = true;
                    try {
                        if (what === 'univer') {
                            x.h.dispose();
                            return;
                        }
                        disposeUnit(x.h);
                        // the host makes the next workbook under the same id at once: the old editor must write nothing into it
                        x.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(docTwo(), 'wb') as never);
                        after = listed(x.h);
                    } finally {
                        writes.host = false;
                    }
                };
                let armed = false;
                x.h.commands.onCommandExecuted((info, options) => {
                    if (!armed) return;
                    // a write of the editor itself (`exec`'s `fromCollab`, or the engine's own local mutations of a run)
                    if (point === 'run' ? info.id === 'formula.mutation.set-trigger-formula-calculation-start' : options?.fromCollab) {
                        armed = false;
                        dispose();
                    }
                });
                let error: AdapterError | undefined;
                if (point === 'flush') {
                    // a write beyond the sheet's counts, which the flush drops by a mutation of its own (REQ-AD61)
                    expect(x.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 3: { 0: { v: 'kept' } }, 20: { 0: { v: 'beyond' } } } })).toBe(true);
                    armed = true;
                    error = thrown(() => x.ed.flush());
                } else if (point === 'apply') {
                    armed = true;
                    error = thrown(() => x.ed.apply([cellOp(5, 0, 'first'), cellOp(5, 1, 'second')]));
                } else if (point === 'load') {
                    armed = true;
                    const next = initialBook();
                    next.sheets.get('s1')!.cells.get(0)!.set(0, { c: { v: 'loaded', t: 1 } } as never);
                    error = thrown(() => x.ed.load(next));
                } else {
                    // an edit makes a run due (the workbook holds an array, REQ-AD122); the run's own trigger is where it ends
                    expect(x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 3 } })).toBe(true);
                    x.ed.flush();
                    armed = true;
                    for (let i = 0; i < 4000 && x.ed.ended === undefined; i++) await pause(1);
                    error = thrown(() => x.ed.flush());
                }
                expect([armed, error.code, x.ed.ended?.code], String(error)).toEqual([false, code, code]);
                expect(error, 'the end itself, every call').toBe(x.ed.ended);
                // LIM-AD42: an end inside capture's own work (the flush's drop beyond the counts) settles nothing more: the
                // edit of row 3 the flush had not compared yet is not handed back. Remote operations and loads: never an edit
                if (point !== 'run') expect(error.captured, 'nothing handed back').toEqual([]);
                expect([x.ed.settled, attachable()]).toEqual([true, true]);
                await pause(300);
                for (const call of [() => x.ed.flush(), () => x.ed.apply([cellOp(0, 0, 'x')]), () => x.ed.load(initialBook())]) expect(thrown(call).code).toBe(code);
                expect(writes.seen, 'nothing written by the ended editor').toEqual([]);
                if (after) {
                    expect(listed(x.h), 'the next workbook is still there').toBe(after);
                    expect([raw(x.h, 's1', 0, 0)?.v, raw(x.h, 's1', 5, 0), raw(x.h, 's1', 5, 1)]).toEqual(['two_a1', undefined, undefined]);
                }
            });
        }
    }

    it('the host disposes the editor (A\'s QA3): `flush`, `apply` (no operations too), `load` and `onDirty` throw `disposed` and write nothing; the session it served is told and ends', async () => {
        const w = await world();
        expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 'mine' } })).toBe(true);
        w.e1.dispose();
        const shown = replicated(readBook(w.h));
        for (const call of [() => w.e1.flush(), () => w.e1.apply([cellOp(0, 0, 'x')]), () => w.e1.apply([]), () => w.e1.load(docTwo()), () => w.e1.onDirty(() => {})]) {
            expect(thrown(call).code).toBe('disposed');
        }
        expect(replicated(readBook(w.h)), 'nothing written').toBe(shown);
        for (let i = 0; i < 4 && w.s1.phase !== 'closed'; i++) {
            await w.net.settle();
            await pause(0);
        }
        expect([w.s1.phase, w.errors, attachable()]).toEqual(['closed', ['LOAD_FAILED'], true]);
        expect(w.lost).toContainEqual(cellOp(6, 0, 'mine'));
        // and a session started on it later fails at its start (07 REQ-C64), nothing subscribed
        const s = w.sessionOf(w.e1, 'doc', 'A2');
        expect(thrown(() => s.start()).code).toBe('disposed');
    });

    it('A\'s QA4: a document with the workbook\'s id comes into the Univer: Univer\'s lookups by id are ambiguous, the editor stops (`shared-univer`) at once; a Univer whose document of that id came first is refused at attach', () => {
        const x = joiner();
        x.h.univer.createUnit(UniverInstanceType.UNIVER_DOC, { id: 'wb', body: { dataStream: 'x\r\n', paragraphs: [{ startIndex: 1 }] }, documentStyle: {} } as never);
        const stop = thrown(() => x.ed.flush());
        expect([stop.code, stop.message], String(stop)).toEqual(['shared-univer', expect.stringContaining('holds another workbook (wb (a unit of type 1))')]);
        // (not `disposeUnit('wb')` here: it disposes the workbook, the type added first, and Univer's own range protection
        // then reads the document as the workbook and throws, ASM-AD94; the Univer's disposal disposes both)
        // a document of the id first, then the workbook: `getUnit(id, SHEET)` gives null (ASM-AD94)
        const univer = new Univer({});
        univer.registerPlugin(UniverFormulaEnginePlugin);
        univer.registerPlugin(UniverSheetsPlugin);
        univer.createUnit(UniverInstanceType.UNIVER_DOC, { id: 'wb', body: { dataStream: 'x\r\n', paragraphs: [{ startIndex: 1 }] }, documentStyle: {} } as never);
        univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData(initialBook(), 'wb') as never);
        try {
            const e = thrown(() => UniverEditor.of(univer, 'wb', { undo: 'never' }));
            expect([e.code, e.detail]).toEqual(['shared-univer', { unitId: 'wb', other: 'wb (a unit of type 1)' }]);
        } finally {
            univer.__getInjector().get(IUniverInstanceService).disposeUnit('wb');
            univer.dispose();
        }
    });

    it('A\'s QA4 by identity: a base (`UNIVER_BASE`, which formulas reach) with the workbook\'s id is not the workbook the editor is bound to: it stops (`shared-univer`, the base\'s id) [ASM-AD94]', () => {
        const x = joiner();
        const instances = x.h.univer.__getInjector().get(IUniverInstanceService);
        open.push(instances.registerCtorForType(UniverInstanceType.UNIVER_BASE, BaseDataModel as never));
        instances.createUnit(UniverInstanceType.UNIVER_BASE, { id: 'wb', name: 'Base', tables: {} } as never, { makeCurrent: false });
        const stop = thrown(() => x.ed.flush());
        expect([stop.code, stop.detail], String(stop)).toEqual(['shared-univer', { unitId: 'wb', other: 'wb' }]);
    });

    it('a Univer without the formula engine (no command runs as the workbook goes): the announcement of its disposal ends the editor at once, the edit before it handed back [ASM-AD90]', () => {
        const h = headless(initialBook(), { unitId: 'wb', checkRuntime: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'never' });
        open.push(ed);
        expect(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 'mine' } })).toBe(true);
        disposeUnit(h);
        expect([ed.ended?.code, attachable()]).toEqual(['workbook-disposed', true]);
        expect(ed.ended?.captured).toEqual([cellOp(6, 0, 'mine')]);
    });

    it('the end lets go of Univer\'s command listeners a microtask later: a host listener after capture\'s hears every command, the one the end came in included; then none of capture\'s is left [ASM-AD93]', async () => {
        const h = headless(modelOf([['s1', 0, 4, { f: '=SEQUENCE(2,2)' }], ['s1', 6, 1, { f: '=A1*10' }]]), { formula: true });
        open.push(h);
        const lists = h.commands as unknown as { _beforeCommandExecutionListeners: unknown[]; _collabMutationListeners: unknown[] };
        const sizes = () => [lists._beforeCommandExecutionListeners.length, lists._collabMutationListeners.length];
        const bare = sizes();
        const ed = new UniverEditor(h, { undo: 'never' });
        open.push(ed);
        await engineSettled([h]);
        const heardBefore: string[] = [];
        const heardAfter: string[] = [];
        open.push(h.commands.beforeCommandExecuted((info) => void heardBefore.push(info.id)));
        open.push(h.commands.onMutationExecutedForCollab((info) => void heardAfter.push(info.id)));
        disposeUnit(h);
        expect(ed.ended?.code).toBe('workbook-disposed');
        await pause(0);
        // the formula plugin's own mutations for the removed workbook (ASM-AD91): the end came in the first of them
        expect(heardAfter.length > 0 && heardBefore, 'every command the host\'s listener after capture\'s should hear').toEqual(heardAfter);
        expect(sizes(), 'capture\'s listeners let go').toEqual([bare[0]! + 1, bare[1]! + 1]);
    });

    it('every write of the adapters asks the handle first: once it says the editor ended, `run` (the engine\'s own local mutations) writes nothing and `exec` throws the end (each of `run`\'s callers also checks before, so this is its only test) [REQ-AD139]', () => {
        const h = headless(initialBook(), { formula: true, unitId: 'wb' });
        open.push(h);
        let over: AdapterError | undefined;
        const b = bind(h, () => over);
        const heard: string[] = [];
        h.commands.onCommandExecuted((info) => heard.push(info.id));
        const write = { unitId: 'wb', subUnitId: 's1', cellValue: { 6: { 0: { v: 'x', t: 1 } } } };
        expect(run(b, 'sheet.mutation.set-range-values', write, { onlyLocal: true })).toBe(true);
        expect(heard).toEqual(['sheet.mutation.set-range-values']);
        over = new AdapterError('workbook-disposed', 'ended');
        heard.length = 0;
        expect(run(b, 'sheet.mutation.set-range-values', write, { onlyLocal: true })).toBe(false);
        expect(thrown(() => exec(b, 'sheet.mutation.set-range-values', write))).toBe(over);
        expect(heard).toEqual([]);
    });

    it('the workbook disposed with edits and a structure mutation in flight: the end settles them while the workbook is whole and hands them back in `captured`; replayed, they give what Univer held [ASM-AD91]', async () => {
        const x = joiner();
        await rest(x);
        expect(x.ed.flush()).toEqual([]);
        const model0 = cloneBook(x.ed.model);
        expect(x.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 0), value: { v: 'mine' } })).toBe(true);
        const late = x.h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: rows(2, 2) });
        const held = replicated(readBook(x.h));
        disposeUnit(x.h);
        const end = thrown(() => x.ed.flush());
        expect(await late).toBe(true);
        const replay = cloneBook(model0);
        for (const op of (end.captured ?? []) as Op[]) applyOp(replay, op);
        expect([end.code, replicated(replay) === held], JSON.stringify(end.captured)).toEqual(['workbook-disposed', true]);
        expect(thrown(() => x.ed.flush()).captured, 'the same end, the same operations').toEqual(end.captured);
    });
});

describe('A\'s QA2: a stop or an end while a load runs is not lifted by it [REQ-AD140, REQ-AD131, REQ-AD139]', () => {
    it('another workbook comes from a listener of a load\'s write: the load throws the stop, writes nothing more, and the editor stays stopped (no run, every flush throws it)', async () => {
        const x = joiner();
        await rest(x);
        let armed = true;
        let writesAfter = 0;
        let came = false;
        x.h.commands.onCommandExecuted((info, options) => {
            if (came && options?.fromCollab) writesAfter++;
            if (!armed || !options?.fromCollab) return;
            armed = false;
            another(x.h);
            came = true;
        });
        const next = docTwo();
        const e = thrown(() => x.ed.load(next));
        expect([armed, e.code], String(e)).toEqual([false, 'shared-univer']);
        expect(writesAfter, 'no write of the load after the stop').toBe(0);
        expect(thrown(() => x.ed.flush()).code).toBe('shared-univer');
        const runs = x.ed.capture.stable.done.length;
        await pause(300);
        expect([x.ed.settled, x.ed.capture.stable.done.length], 'no run after the stop').toEqual([true, runs]);
        expect(thrown(() => x.ed.flush()).code).toBe('shared-univer');
        // once the other workbook is gone, a load starts synchronisation again
        disposeUnit(x.h, 'wbB');
        x.ed.load(next);
        expect(x.ed.flush()).toEqual([]);
        await rest(x);
        expect(replicated(readBook(x.h))).toBe(replicated(next));
    });

    it('the workbook disposed from a listener of a load\'s write: the load throws `workbook-disposed`', () => {
        const x = joiner();
        let armed = true;
        x.h.commands.onCommandExecuted((_info, options) => {
            if (!armed || !options?.fromCollab) return;
            armed = false;
            disposeUnit(x.h);
        });
        expect(thrown(() => x.ed.load(docTwo())).code).toBe('workbook-disposed');
    });

    it('the session\'s way back: a load after a failed `apply` (capture failed); another workbook comes from a listener of the load\'s write: the load throws the stop, not the failure of before', () => {
        const x = joiner();
        let fail = true;
        x.h.commands.onCommandExecuted((_info, options) => {
            if (!fail || !options?.fromCollab) return;
            fail = false;
            throw new Error('a host listener throws');
        });
        expect(thrown(() => x.ed.apply([cellOp(5, 0, 'x')])).code).toBe('apply-failed');
        expect(thrown(() => x.ed.flush()).code, 'capture failed').toBe('capture-failed');
        let armed = true;
        x.h.commands.onCommandExecuted((_info, options) => {
            if (!armed || !options?.fromCollab) return;
            armed = false;
            another(x.h);
        });
        const e = thrown(() => x.ed.load(docTwo()));
        expect([armed, e.code], String(e)).toEqual([false, 'shared-univer']);
        expect(thrown(() => x.ed.flush()).code).toBe('shared-univer');
    });

    it('`Capture.loading` itself: a stop that came while it ran, with no write of the adapters after it to throw it (a resource hook\'s own commands, say), makes `reset` throw it', () => {
        const x = joiner();
        const e = thrown(() => x.ed.capture.loading(() => {
            another(x.h);
            x.ed.capture.reset(cloneBook(x.ed.model));
        }));
        expect(e.code).toBe('shared-univer');
        expect(thrown(() => x.ed.flush()).code).toBe('shared-univer');
    });
});

describe('A\'s QA6 and M7: the runtime\'s place and the `onDirty` subscribers [REQ-AD141, REQ-AD138]', () => {
    it('a session whose start fails after it subscribed (its connector throws) leaves the place as it found it: the attached editor keeps it while it captures', () => {
        const h = headless(placeholder(), { formula: true, checkRuntime: true, unitId: 'wb' });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'never' });
        open.push(ed);
        expect(attachable(), 'the attach took the place').toBe(false);
        const s = new Session({ unit: 'doc', editor: ed, connect: () => { throw new Error('no network'); }, clock: new FakeClock(), random: () => 0.5, newKey: () => 'k', firstSeq: () => 0 });
        open.push({ dispose: () => s.close() });
        expect(() => s.start()).toThrow('no network');
        expect(attachable(), 'the editor is attached and captures: it holds the place still').toBe(false);
        expect(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 'placeholder', range: at(0, 0), value: { v: 1 } })).toBe(true);
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 'placeholder', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } }]);
        ed.dispose();
        expect(attachable()).toBe(true);
    });

    it('reviewer A\'s M7: a host subscriber of `onDirty` beside the session keeps the place when the session ends; the last subscriber gone, the place is free', async () => {
        const w = await world();
        const host = w.e1.onDirty(() => {});
        w.s1.close();
        const afterSession = attachable();
        host();
        expect([afterSession, attachable()]).toEqual([false, true]);
    });
});

describe('R12A-A3: what the stop of REQ-AD131 does with what is in flight, and tells the session (A\'s M5, M6) [REQ-AD131, REQ-AD59, REQ-AD139]', () => {
    it('reviewer A\'s M5b: a structure mutation the host executes itself, asynchronously, in flight at the stop: handed back in `captured`; replayed, it gives what Univer holds', async () => {
        const x = joiner();
        await rest(x);
        expect(x.ed.flush()).toEqual([]);
        const model0 = cloneBook(x.ed.model);
        const p = x.h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: rows(2, 2) });
        another(x.h);
        const stop = thrown(() => x.ed.flush());
        expect(await p).toBe(true);
        const replay = cloneBook(model0);
        for (const op of (stop.captured ?? []) as Op[]) applyOp(replay, op);
        expect([stop.code, (stop.captured ?? []).some((o) => o.t === 'rows.insert')], JSON.stringify(stop.captured)).toEqual(['shared-univer', true]);
        expect(replicated(replay), 'the row insertion is handed back, not lost').toBe(replicated(readBook(x.h)));
    });

    for (const pending of [true, false]) {
        it(`reviewer A's M6${pending ? '' : 'b'}: the stop ${pending ? 'with an edit pending' : 'when nothing is pending'}: the session learns of it at once (no timer advanced) and ends with LOAD_FAILED`, async () => {
            const w = await world();
            expect(w.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 1), value: { v: 7 } })).toBe(true);
            if (!pending) {
                await w.settle();
                expect(w.e1.capture.dirty).toBe(false);
            }
            another(w.h);
            for (let i = 0; i < 4 && w.s1.phase !== 'closed'; i++) {
                await w.net.settle();
                await pause(0);
            }
            expect([w.s1.phase, w.errors]).toEqual(['closed', ['LOAD_FAILED']]);
            if (pending) expect(w.lost).toContainEqual(cellOp(6, 1, 7));
        });
    }

    it('random: stops and ends meet edits and mutations the host executes itself, synchronously or not; what was handed over (flushed, then `captured`) replayed on the model of before gives what Univer held', async () => {
        const seeds = Number(process.env.R12_SEEDS ?? 24);
        const bad: string[] = [];
        for (let seed = 1; seed <= seeds; seed++) {
            const rng = seeded(seed);
            const x = joiner();
            await rest(x);
            const model = cloneBook(x.ed.model);
            const pending: Array<Promise<boolean>> = [];
            const ws = () => listed(x.h)!.getSheetBySheetId('s1');
            for (let i = 0, n = rng.int(1, 6); i < n; i++) {
                const rowsNow = ws().getRowCount();
                const r = rng.int(0, rowsNow - 1);
                const kind = rng.int(0, 5);
                const sync = rng.int(0, 1) === 0;
                const [id, params] = kind === 0
                    ? [SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(r, rng.int(0, 5)), value: { v: `v${seed}_${i}` } }]
                    : kind === 1
                        ? ['sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: rows(r, r) }]
                        : kind === 2 && rowsNow > 2
                            ? ['sheet.mutation.remove-rows', { unitId: 'wb', subUnitId: 's1', range: rows(r, r) }]
                            : kind === 3
                                ? ['sheet.mutation.insert-col', { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: rowsNow - 1, startColumn: 1, endColumn: 1, rangeType: 2 } }]
                                : ['sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { [r]: { [rng.int(0, 5)]: { v: seed * 100 + i } } } }];
                if (sync || id === SetRangeValuesCommand.id) x.h.commands.syncExecuteCommand(id, params);
                else pending.push(x.h.commands.executeCommand(id, params));
                if (rng.int(0, 3) === 0) {
                    // a flush between: what it hands over is sent
                    try {
                        for (const op of x.ed.flush()) applyOp(model, op);
                    } catch (e) {
                        bad.push(`seed ${seed}: flush threw ${String(e)}`);
                    }
                }
            }
            const how = (['stop', 'workbook', 'univer', 'editor'] as const)[rng.int(0, 3)]!;
            const held = replicated(readBook(x.h));
            if (how === 'stop') another(x.h);
            else if (how === 'workbook') disposeUnit(x.h);
            else if (how === 'univer') x.h.dispose();
            else x.ed.dispose();
            const failure = thrown(() => x.ed.flush());
            await Promise.all(pending);
            for (const op of (failure.captured ?? []) as Op[]) applyOp(model, op);
            const code = { stop: 'shared-univer', workbook: 'workbook-disposed', univer: 'univer-disposed', editor: 'disposed' }[how];
            if (failure.code !== code) bad.push(`seed ${seed} ${how}: ${failure.code}`);
            if (replicated(model) !== held) bad.push(`seed ${seed} ${how}: what was handed over does not give what Univer held (${JSON.stringify(failure.captured)})`);
            if (how === 'stop' && replicated(readBook(x.h)) !== held) bad.push(`seed ${seed}: Univer changed after the stop`);
        }
        expect(bad).toEqual([]);
    });
});

describe('A\'s M19 and QA5: after the stop the editor puts nothing back; the engine still computes [REQ-AD131, REQ-AD127, LIM-AD39]', () => {
    it('the end of the run before the stop is not put back after a later load (`Stable.halt` drops it): the load\'s own calculation shows the loaded model\'s results', async () => {
        const model = modelOf([['s1', 0, 0, { v: 1, t: 2 }], ['s1', 6, 1, { f: '=A1*10' }]]);
        const x = joiner(model);
        await rest(x);
        expect(x.ed.capture.stable.done.length > 0 && shownAt(x.h, 's1', 6, 1)).toBe(10);
        another(x.h);
        expect(thrown(() => x.ed.flush()).code).toBe('shared-univer');
        disposeUnit(x.h, 'wbB');
        const seen: unknown[] = [];
        x.h.commands.onMutationExecutedForCollab((info) => {
            if (info.id === CALCULATION_NOTIFICATION && typeof (info.params as { functionsExecutedState?: unknown })?.functionsExecutedState === 'number') seen.push(shownAt(x.h, 's1', 6, 1));
        });
        const restored = x.ed.capture.stable.restored;
        const next = cloneBook(model);
        next.sheets.get('s1')!.cells.get(0)!.set(0, { c: { v: 2, t: 2 } } as never);
        x.ed.load(next);
        await rest(x);
        expect([x.ed.capture.stable.restored - restored, seen[0]], JSON.stringify(seen)).toEqual([0, 20]);
        expect(shownAt(x.h, 's1', 6, 1)).toBe(20);
    });

    it('a load after capture failed with the end of a run kept (a host listener before capture\'s refused the remote write, so no edit reached the stable result; the session\'s way back, no stop): the end of the run before is not put back over what the load\'s own calculation shows (the load\'s writes reach no `Stable.edit` while capture is failed; `need` drops it) [REQ-AD127, REQ-AD137]', async () => {
        const model = modelOf([['s1', 0, 0, { v: 1, t: 2 }], ['s1', 6, 1, { f: '=A1*10' }]]);
        const h = headless(placeholder(), { formula: true, unitId: 'wb' });
        open.push(h);
        let fail = false;
        h.commands.beforeCommandExecuted((_info, options) => {
            if (!fail || !options?.fromCollab) return;
            fail = false;
            throw new Error('a host listener throws');
        });
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        ed.load(cloneBook(model));
        const x = { h, ed };
        await rest(x);
        expect(x.ed.capture.stable.done.length > 0 && shownAt(x.h, 's1', 6, 1)).toBe(10);
        fail = true;
        expect(thrown(() => x.ed.apply([cellOp(5, 0, 'x')])).code).toBe('apply-failed');
        expect(thrown(() => x.ed.flush()).code).toBe('capture-failed');
        const seen: unknown[] = [];
        x.h.commands.onMutationExecutedForCollab((info) => {
            if (info.id === CALCULATION_NOTIFICATION && typeof (info.params as { functionsExecutedState?: unknown })?.functionsExecutedState === 'number') seen.push(shownAt(x.h, 's1', 6, 1));
        });
        const restored = x.ed.capture.stable.restored;
        const next = cloneBook(model);
        next.sheets.get('s1')!.cells.get(0)!.set(0, { c: { v: 2, t: 2 } } as never);
        x.ed.load(next);
        await rest(x);
        expect([x.ed.capture.stable.restored - restored, seen[0]], JSON.stringify(seen)).toEqual([0, 20]);
        expect(shownAt(x.h, 's1', 6, 1)).toBe(20);
    });

    it('the same load, its undo history not forgotten (the host\'s `clearUndo` throws, so the load throws after `reset` lifted the failure): a calculation the host forces later has nothing of the old model put back either [REQ-AD127, REQ-AD137]', async () => {
        const model = modelOf([['s1', 0, 0, { v: 1, t: 2 }], ['s1', 6, 1, { f: '=A1*10' }]]);
        const h = headless(placeholder(), { formula: true, unitId: 'wb' });
        open.push(h);
        let fail = false;
        let undoFails = false;
        h.commands.beforeCommandExecuted((_info, options) => {
            if (!fail || !options?.fromCollab) return;
            fail = false;
            throw new Error('a host listener throws');
        });
        const ed = new UniverEditor(h, {
            undo: 'any',
            clearUndo: () => {
                if (undoFails) throw new Error('the host\'s undo service throws');
                h.undo!.clearUndoRedo('wb');
            },
        });
        open.push(ed);
        ed.load(cloneBook(model));
        await rest({ h });
        expect(ed.capture.stable.done.length > 0 && shownAt(h, 's1', 6, 1)).toBe(10);
        fail = true;
        expect(thrown(() => ed.apply([cellOp(5, 0, 'x')])).code).toBe('apply-failed');
        const seen: unknown[] = [];
        h.commands.onMutationExecutedForCollab((info) => {
            if (info.id === CALCULATION_NOTIFICATION && typeof (info.params as { functionsExecutedState?: unknown })?.functionsExecutedState === 'number') seen.push(shownAt(h, 's1', 6, 1));
        });
        const restored = ed.capture.stable.restored;
        const next = cloneBook(model);
        next.sheets.get('s1')!.cells.get(0)!.set(0, { c: { v: 2, t: 2 } } as never);
        undoFails = true;
        expect(() => ed.load(next)).toThrow('the host\'s undo service throws');
        undoFails = false;
        calculateAll(h);
        await rest({ h });
        expect([ed.capture.stable.restored - restored, seen[0]], JSON.stringify(seen)).toEqual([0, 20]);
        expect(shownAt(h, 's1', 6, 1)).toBe(20);
    });

    it('reviewer A\'s QA5 (P09 M19): after the stop, the other workbook\'s row removal rewrites A\'s formula and the engine computes it: Univer\'s values change, the editor writes and puts back nothing (LIM-AD39)', async () => {
        const x = joiner();
        await rest(x);
        const before = { f: (raw(x.h, 's2', 5, 0) as { f?: string })?.f, restored: x.ed.capture.stable.restored };
        another(x.h);
        x.h.instances.focusUnit('wbB');
        let writes = 0;
        x.h.commands.onCommandExecuted((info, options) => {
            if ((info.params as { unitId?: unknown } | undefined)?.unitId === 'wb' && (options?.fromCollab || info.id === 'sheet.mutation.set-range-values')) writes++;
        });
        expect(await x.h.commands.executeCommand(RemoveRowCommand.id, { unitId: 'wbB', subUnitId: 's1', range: rows(1, 1) })).toBe(true);
        for (let i = 0; i < 20; i++) await pause(5);
        const after = { f: (raw(x.h, 's2', 5, 0) as { f?: string })?.f, v: shownAt(x.h, 's2', 5, 0), restored: x.ed.capture.stable.restored };
        expect(after.f, 'Univer rewrote A\'s formula').not.toBe(before.f);
        expect([after.restored, after.v]).toEqual([before.restored, 12]);
        expect(writes, 'the formula plugin\'s rewrite and the engine\'s results only: nothing of the editor').toBeGreaterThan(0);
    });
});

describe('R12A-A2, A\'s QA1: every list of function names reads them as the engine does [REQ-AD142, ASM-AD95, REQ-AD134, LIM-AD35]', () => {
    /** The lists: the adapters' (`UNFOLLOWED`), the testkit's (`VOLATILE`, `ANYWHERE`, the simulation's `RESIZING`), with a call each. */
    const LISTS: Array<[string, (f: string) => boolean, Array<[string, string]>]> = [
        ['UNFOLLOWED', (f) => bringsRuns({ f }), [['SUMIF', '(A1:A2,">0")'], ['AVERAGEIF', '(A1:A2,">0")'], ['LOOKUP', '(1,A1:A2)'], ['GETPIVOTDATA', '("x",A1)'], ['CELL', '("width",A1)']]],
        ['VOLATILE', (f) => VOLATILE.test(f), [['RAND', '()'], ['RANDBETWEEN', '(1,2)'], ['RANDARRAY', '(1,1)'], ['NOW', '()']]],
        ['ANYWHERE', (f) => calls(['INDIRECT', 'OFFSET']).test(f), [['INDIRECT', '("A1")'], ['OFFSET', '(A1,0,0)']]],
        ['RESIZING', (f) => calls(['SUMIF', 'AVERAGEIF']).test(f), [['SUMIF', '(A1:A2,">0")'], ['AVERAGEIF', '(A1:A2,">0")']]],
    ];
    /** How a name may be written: what the engine calls it by (experiment x02 of the record), and what it does not. */
    const SPELLINGS: Array<[string, (n: string) => string]> = [
        ['as is', (n) => n],
        ['lower case', (n) => n.toLowerCase()],
        ['mixed case', (n) => n[0]!.toLowerCase() + n.slice(1)],
        ['_xlfn.', (n) => `_xlfn.${n}`],
        ['_XLWS.', (n) => `_XLWS.${n}`],
        ['_xleta.', (n) => `_xleta.${n.toLowerCase()}`],
        ['_xlFn.', (n) => `_xlFn.${n}`],
        ['space before (', (n) => `${n} `],
        ['tab before (', (n) => `${n}\t`],
        ['NBSP before (', (n) => `${n} `],
        ['ideographic space before (', (n) => `${n}　`],
        ['ſ for s', (n) => n.toLowerCase().replace(/s/g, 'ſ')],
        ['ı for i', (n) => n.toLowerCase().replace(/i/g, 'ı')],
        ['_xlfn. then ſ', (n) => `_xlfn.${n.toLowerCase().replace(/s/g, 'ſ')}`],
        ['after -', (n) => `-${n}`],
        ['after 1+', (n) => `1+${n}`],
        // spellings the engine does not call by the name
        ['two prefixes', (n) => `_xlfn._xlfn.${n}`],
        ['_xludf.', (n) => `_xludf.${n}`],
        ['xlfn. without _', (n) => `xlfn.${n}`],
        ['zero width space before (', (n) => `${n}​`],
        ['after _', (n) => `_${n}`],
        ['after a digit', (n) => `1${n}`],
        ['fullwidth first letter', (n) => String.fromCharCode(n.charCodeAt(0) + 0xfee0) + n.slice(1)],
    ];

    it('each list with each spelling: whatever the engine calls by a listed name, the list finds (and nothing it never would by that rule: two prefixes, `_xludf.`, a name run on)', async () => {
        const formulas: Array<{ list: string; name: string; spelling: string; f: string; matched: boolean }> = [];
        for (const [list, test, names] of LISTS) {
            for (const [name, args] of names) {
                for (const [spelling, write] of SPELLINGS) {
                    const f = `=${write(name)}${args}`;
                    formulas.push({ list, name, spelling, f, matched: test(f) });
                }
            }
        }
        // the engine's answer: each formula in a row of its own, `#NAME?` where it calls nothing by that name
        const cellData: Record<number, Record<number, unknown>> = {};
        cellData[0] = { 0: { v: 1, t: 2 } };
        cellData[1] = { 0: { v: 2, t: 2 } };
        formulas.forEach((x, i) => {
            (cellData[i + 2] ??= {})[3] = { f: x.f };
        });
        const book = emptyBook();
        book.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: formulas.length + 4, columnCount: 6, cellData } as never));
        book.order.push('s1');
        const h = headlessFromData(workbookData(book, 'wb'), { formula: true });
        open.push(h);
        calculateAll(h);
        expect(await engineSettled([h])).toBe(true);
        const ws = listed(h)!.getSheetBySheetId('s1');
        const missed: string[] = [];
        const table: string[] = [];
        for (const [i, x] of formulas.entries()) {
            const v = ws.getCell(i + 2, 3)?.v;
            const engine = v !== '#NAME?';
            if (x.list === 'UNFOLLOWED' || x.list === 'VOLATILE') table.push(`${x.spelling}|${x.name}|engine ${engine ? 'calls' : '#NAME?'}|list ${x.matched}`);
            if (engine && !x.matched) missed.push(`${x.list} ${x.spelling}: ${JSON.stringify(x.f)} (engine: ${JSON.stringify(v)})`);
        }
        expect(missed, 'a spelling the engine calls by a listed name, which the list does not find').toEqual([]);
        // what the rule says of the spellings the engine does not call: never for these, whatever the list
        for (const x of formulas.filter((f) => ['two prefixes', '_xludf.', 'xlfn. without _', 'after _', 'after a digit', 'fullwidth first letter', 'zero width space before ('].includes(f.spelling))) {
            expect([x.f, x.matched]).toEqual([x.f, false]);
        }
        // the engine's own answers, as the record states them (x02): every one of the first sixteen spellings calls the function
        const engineCalls = (spelling: string) => formulas.filter((x) => x.spelling === spelling).every((x, _i, all) => all.length > 0 && ws.getCell(formulas.indexOf(x) + 2, 3)?.v !== '#NAME?');
        expect(SPELLINGS.slice(0, 16).map(([s]) => [s, engineCalls(s)])).toEqual(SPELLINGS.slice(0, 16).map(([s]) => [s, true]));
        expect(SPELLINGS.slice(16).map(([s]) => [s, formulas.filter((x) => x.spelling === s).some((x) => ws.getCell(formulas.indexOf(x) + 2, 3)?.v !== '#NAME?')])).toEqual(SPELLINGS.slice(16).map(([s]) => [s, false]));
        console.log('R12A-A2 spellings:', table.length, 'formulas of UNFOLLOWED and VOLATILE checked against the engine');
    });

    it('`needsRuns` and `bringsRuns` with the prefixes (reviewer A\'s p02): a workbook that holds `_xlfn.SUMIF` runs after every edit', () => {
        for (const f of ['=_xlfn.SUMIF(A1:A4,">0",C1)', '=_xlws.sumif(A1:A4,">0",C1)', '=_XLETA.AVERAGEIF(A1:A4,">0",C1)', '=INDEX(_xleta.CELL("width",B1),1,1)', '=_xlfn.LOOKUP (10,A1:A4,C1:C2)', '=ſumif(A1:A4,">0",C1)', '=_xlfn.GETPIVOTDATA("Sales",D5)']) {
            expect([f, bringsRuns({ cellValue: { 6: { 0: { f } } } })]).toEqual([f, true]);
            const h = headless(modelOf([['s1', 6, 0, { f }]]));
            open.push(h);
            expect([f, needsRuns(h)]).toEqual([f, true]);
        }
        for (const f of ['=_xlfn._xlfn.SUMIF(A1:A4,">0",C1)', '=_xludf.SUMIF(A1:A4,">0",C1)', '=SUMIFS(A1:A4,C1:C4,">0")', '=VLOOKUP(1,A1:B4,2)']) expect([f, bringsRuns({ f })]).toEqual([f, false]);
    });

    const PREFIXED: Array<[string, Write[], (h: Headless) => unknown]> = [
        ['_xlfn.SUMIF', [['s1', 6, 0, { f: '=_xlfn.SUMIF(A1:A4,">0",C1)' }]], (h) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 2), value: { v: 1000 } })],
        ['_xlws.averageif', [['s1', 6, 0, { f: '=_xlws.averageif(A1:A4,">0",C1)' }]], (h) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 2), value: { v: 1000 } })],
        ['_xleta.CELL', [['s1', 6, 0, { f: '=INDEX(_xleta.CELL("width",B1),1,1)' }]], (h) => h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-col-width', { unitId: 'wb', subUnitId: 's1', ranges: [{ startRow: 0, endRow: 7, startColumn: 1, endColumn: 1, rangeType: 2 }], colWidth: 150 })],
        // reviewer A's p10: GETPIVOTDATA reads the pivot table laid out around its anchor (A's M12)
        ['GETPIVOTDATA', [['s1', 4, 3, { v: 'Sum of Sales', t: 1 }], ['s1', 5, 3, { v: 10, t: 2 }], ['s1', 6, 0, { f: '=GETPIVOTDATA("Sales",D5)' }]], (h) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(5, 3), value: { v: 20 } })],
    ];
    for (const [name, writes, edit] of PREFIXED) {
        it(`${name} (reviewer A's p02, p10): author, replica, a later joiner and the stable result agree after an edit of what it reads beyond its written references`, async () => {
            const model = modelOf(writes);
            const A = joiner(model);
            const R = joiner(model);
            await rest(A, R);
            expect(edit(A.h)).toBe(true);
            await rest(A);
            const ops = A.ed.flush();
            if (ops.length) R.ed.apply(ops);
            await rest(A, R);
            const L = joiner(A.ed.model);
            await rest(A, R, L);
            const { h: o, run } = await stableFresh(cloneBook(A.ed.model));
            try {
                expect(run.converged).toBe(true);
                const d = [A, R, L].flatMap((s, i) => shownDiff(shownState(o), shownState(s.h), 8).map((x) => `${'ARL'[i]} ${x}`));
                expect(d).toEqual([]);
                expect(new Set([A, R, L].map((s) => digestBook(s.ed.model))).size).toBe(1);
            } finally {
                o.dispose();
            }
        });
    }

    it('`volatileReach` finds a prefixed volatile function, and a prefixed reference computed from text reads anything (the testkit\'s `VOLATILE` and `ANYWHERE`, A\'s QA1)', () => {
        const model = modelOf([['s1', 6, 0, { f: '=_xlfn.RANDARRAY(1,1)' }], ['s1', 6, 1, { f: '=A7+1' }], ['s1', 6, 2, { f: '=_xlfn.INDIRECT("A7")+1' }], ['s1', 6, 3, { f: '=A1+1' }]]);
        const h = headless(model, { formula: true });
        open.push(h);
        const reach = volatileReach(model, [h]);
        expect([...reach].sort()).toEqual(['s1!6,0', 's1!6,1', 's1!6,2']);
    });
});
