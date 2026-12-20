/**
 * Sessions with real Univer editors, scheduled as in an application: the session's work runs in microtasks (the
 * default `schedule`), the editor's `later` is the default one. The network is the in-memory one, moved by the test.
 * Third review of the adapters: R3A-1 (a report that comes microtasks after the mutation) and R3A-4 (what capture
 * had captured when it failed is reported as discarded, once).
 *
 * Requirements checked here: REQ-AD19, REQ-AD59, REQ-AD67, ASM-AD1, LIM-AD13 (spec 04).
 */
import type { Op } from '@univer-collab/ot';
import type { ResyncInfo } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandType } from '@univerjs/core';
import { canon, emptyBook, extractSheet } from '@univer-collab/ot';
import { AddRangeProtectionCommand, AddWorksheetProtectionCommand, SetRangeValuesCommand } from '@univerjs/sheets';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { headless, type Headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { readBook, Session, UniverEditor } from '../src/index';

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

function placeholder() {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

const range = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
/** The end of the current task: every microtask (the session's pump, the editor's `later`) has run. */
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function world(room: { allowExclusive?: boolean } = {}) {
    const storage = new MemoryStorage();
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(2, 8, 4), room: { clientId: (key) => key, ...room }, now: () => clock.t });
    const net = new Net(hub);
    const join = (name: string, setup?: (h: Headless) => void) => {
        const h = headless(placeholder());
        open.push(h);
        setup?.(h);
        const editor = new UniverEditor(h, { undo: 'never' });
        editors.push(editor);
        let n = 0;
        // the default schedule: the session's work runs in microtasks, as in a browser
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
        const resyncs: ResyncInfo[] = [];
        session.on('resync', (i) => resyncs.push(i));
        session.start();
        return { name, h, editor, session, resyncs };
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    return { net, clock, join, committed };
}

const kinds = (ops: readonly Op[]) => ops.map((o) => (o.t === 'cells.set' ? `cells.set ${canon(o.cells as never)}` : o.t));

describe('R3A-4 / REQ-AD59 / REQ-C42 / LIM-AD13: what capture had captured when it failed', () => {
    it('a local edit and then an operation the model refuses, in one task: the edit is discarded, reported once, and never sent', async () => {
        const w = world();
        const a = w.join('A');
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(3, 0), value: { v: 'mine' } });
        // an operation the model refuses and capture does not refuse before it runs: an application's own mutation whose
        // id the model does not take (REQ-AD27; since REQ-AD86 a workbook name too long for the model, and since REQ-AD100
        // a row count of 2.5, are refused before they run, so they no longer serve here); on another sheet than the
        // edit's, because on the edit's own sheet the edit is not compared before the failure (LIM-AD13)
        const id = `app.mutation.${'x'.repeat(300)}`;
        a.h.commands.registerCommand({ id, type: CommandType.MUTATION, handler: () => true });
        a.h.commands.syncExecuteCommand(id, { unitId: 'wb', subUnitId: 's2', what: 1 });
        await endOfTask();
        // the failure is met again before the document comes back
        a.session.pump();
        a.session.pump();
        await w.net.settle();
        expect(a.session.phase).toBe('live');
        const failed = a.resyncs.filter((r) => r.reason === 'capture-failed');
        expect(failed).toHaveLength(1);
        const discarded = a.resyncs.flatMap((r) => r.discarded);
        expect(kinds(discarded), 'the edit captured before the failure, exactly once').toEqual([kinds([{ t: 'cells.set', sheet: 's1', cells: { 3: { 0: { c: { v: 'mine', t: 1 } } } } }])[0]]);
        expect(await w.committed(), 'nothing of it reached the server').toEqual([]);
        expect(readBook(a.h).props.name).toBe('');
        expect(a.editor.flush()).toEqual([]);
    });
});

describe('R3A-1 / REQ-AD19 / REQ-AD67: a mutation whose report comes microtasks later, in a session', () => {
    for (const [name, id, params] of [
        ['add-worksheet-protection', AddWorksheetProtectionCommand.id, { unitId: 'wb', rule: { unitId: 'wb', subUnitId: 's1', permissionId: 'p1', unitType: 2, name: 'x' } }],
        ['add-range-protection', AddRangeProtectionCommand.id, { permissionId: 'p2', rule: { unitId: 'wb', subUnitId: 's1', ranges: [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }], unitType: 3, description: 'd' } }],
    ] as const) {
        it(`${name}, with an edit before and one after it in the same task: committed in that order, no reload, the other session alike`, async () => {
            const w = world({ allowExclusive: true });
            const a = w.join('A');
            const b = w.join('B');
            await w.net.settle();
            a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(1, 0), value: { v: 'before' } });
            const done = a.h.commands.executeCommand(id, JSON.parse(JSON.stringify(params)));
            a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(2, 0), value: { v: 'after' } });
            expect(await done).toBe(true);
            await w.net.settle();
            expect(a.resyncs, 'no reload').toEqual([]);
            expect(b.resyncs).toEqual([]);
            const ops = await w.committed();
            expect(ops.map((o) => o.t)).toEqual(['cells.set', 'exclusive', 'cells.set']);
            expect(kinds([ops[0]!, ops[2]!])).toEqual(kinds([
                { t: 'cells.set', sheet: 's1', cells: { 1: { 0: { c: { v: 'before', t: 1 } } } } },
                { t: 'cells.set', sheet: 's1', cells: { 2: { 0: { c: { v: 'after', t: 1 } } } } },
            ]));
            expect(viewDiff(viewOf(a.h), viewOf(b.h))).toEqual([]);
            expect(a.editor.digest()).toBe(b.editor.digest());
        });
    }

    it('a mutation without a rule whose report is cut off: what came before it goes out, then the session reloads', async () => {
        const w = world({ allowExclusive: true });
        const a = w.join('A', (h) => {
            h.commands.registerCommand({ id: 'test.mutation.document', type: 2, handler: () => true });
            // registered before the editor's listeners: it cuts them off (ASM-AD1)
            h.commands.onCommandExecuted((info) => {
                if (info.id === 'test.mutation.document') throw new Error('a broken plugin');
            });
        });
        await w.net.settle();
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(1, 0), value: { v: 'before' } });
        expect(() => a.h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' })).toThrow(/broken plugin/);
        await endOfTask();
        await w.net.settle();
        expect(a.resyncs.map((r) => r.reason)).toEqual(['capture-failed']);
        // the edit before it was handed over before the failure was known: committed, or reported, never silently lost
        const committed = kinds(await w.committed());
        const reported = kinds(a.resyncs.flatMap((r) => [...r.discarded, ...r.uncertain]));
        expect([...committed, ...reported].filter((k) => k.includes('before'))).toHaveLength(1);
        expect(a.session.phase).toBe('live');
    });
});
