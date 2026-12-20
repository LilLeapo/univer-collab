/**
 * 02 REQ-M55, REQ-M56 through a real Univer, a session and a hub (the wrap-up's fix of R15A-B6): what a writer does in
 * Univer that would make the merges of a sheet weigh more than 2^20 never reaches the document, and leaves nothing in
 * Univer once the session has settled; a document stored before the bound with merges beyond it is applied as it is.
 *
 * The path (round 16 of the adapters, 04 REQ-AD174; until then Univer ran the merge or the insertion first, paying its
 * cache, and the server refused the `merges.add` (APPLY_FAILED) or capture's `limitCheck` the `rows.insert`
 * (`capture-failed`), and the session loaded the document again, 10 LIM-202): capture judges the bound before Univer
 * executes the mutation (REQ-AD79's refusals), as the model weighs it; the mutation is refused, Univer runs none of it
 * and builds no cache, the command returns false, and the session reports a `refused` (07 REQ-C48). The rest of the
 * expectations are those of the wrap-up (docs/reviews/2026-12-14-wrapup-triage-ot.md).
 *
 * A remote entry over the bound cannot arrive at a session: a server of this transform version refuses it when it is
 * submitted (`server/test/merges.otw.test.ts`), one of another version is refused at the hello (05 REQ-P13), and 07
 * REQ-C13's step 5 is `validateOps`, which reads no state and so cannot judge a bound on the state. What can arrive is
 * a document stored before the bound, which every client applies as it is (02 REQ-M56; the last test).
 * Memory: one Univer at a time holds a merge of about 2^20 cells, about 30 MB (04 LIM-AD55), twice during a reload.
 */
import type { Book, Op, Rect } from '@univer-collab/ot';
import type { EditRefusal, Editor, ResyncInfo } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyBook, extractBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { Direction, UniverInstanceType } from '@univerjs/core';
import { AddWorksheetMergeMutation, InsertRowByRangeCommand, RemoveWorksheetMergeMutation, SetRangeValuesCommand } from '@univerjs/sheets';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { headless, type Headless } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { Session, UniverEditor } from '../src/index';

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const rect = (r0: number, r1: number, c0: number, c1: number): Rect => ({ r0, r1, c0, c1 });
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const pause = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}
function sheetWith(rows: number, cols: number, merges: Rect[] = []): Book {
    const b = book(1, rows, cols);
    b.sheets.get('s1')!.merges = merges.map((m) => ({ ...m }));
    return b;
}
function sheetOf(h: Headless, id: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(id);
}
/** the merges Univer lists for a sheet, as rectangles */
const univerMerges = (h: Headless, id = 's1'): Rect[] =>
    (sheetOf(h, id)?.getMergeData() ?? []).map((m: { startRow: number; endRow: number; startColumn: number; endColumn: number }) => rect(m.startRow, m.endRow, m.startColumn, m.endColumn));

function world(initial: () => Book) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: initial, room: { clientId: (k) => k }, now: () => clock.t });
    const net = new Net(hub);
    const join = <E extends Editor>(name: string, editor: E) => {
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => name, firstSeq: () => 0 });
        const c = { editor, session, refused: [] as EditRefusal[], resyncs: [] as ResyncInfo[], errors: [] as unknown[] };
        session.on('refused', (r) => c.refused.push(r));
        session.on('resync', (i) => c.resyncs.push(i));
        session.on('error', (e) => c.errors.push(e));
        return c;
    };
    const settle = async (rounds = 4) => {
        for (let k = 0; k < rounds; k++) {
            await endOfTask();
            await net.settle();
            await pause();
        }
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    const state = async () => (await net.hub.peek('doc'))!.state();
    return { join, settle, committed, state };
}

/** a writer on a real Univer, live in the document */
async function writer(w: ReturnType<typeof world>) {
    const h = headless(placeholder());
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'never' });
    editors.push(ed);
    const a = w.join('a', ed);
    a.session.start();
    await w.settle();
    expect(a.session.phase).toBe('live');
    const executed: string[] = [];
    h.commands.onCommandExecuted((info) => {
        if (info.id === AddWorksheetMergeMutation.id || info.id === 'sheet.mutation.insert-row') executed.push(info.id);
    });
    return { h, ed, a, executed };
}

describe('REQ-M55 / REQ-AD174 through Univer: an edit that would make the merges of a sheet weigh more than 2^20 leaves nothing in the document or in Univer (refused before Univer runs it, reported)', () => {
    it('a merge of 1 025 x 1 016 cells made in Univer (weight 1 049 600): not committed; once settled, Univer and the editor hold no merge; the next edit is committed', async () => {
        const w = world(() => sheetWith(1100, 1100));
        const { h, ed, a, executed } = await writer(w);
        const ok = await h.commands.executeCommand(AddWorksheetMergeMutation.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(0, 1024, 0, 1015)] });
        await w.settle(6);
        expect((await w.committed()).filter((op) => op.t === 'merges.add')).toEqual([]);
        expect((await w.state()).sheets.get('s1')!.merges).toEqual([]);
        expect(univerMerges(h)).toEqual([]);
        expect(ed.model.sheets.get('s1')!.merges).toEqual([]);
        // the path (REQ-AD174, see the head of the file): refused before Univer ran it, reported, nothing reloaded
        expect({ ok, executed: executed.length, refused: a.refused.map((r) => r.reason), resyncs: a.resyncs.map((r) => [r.reason, (r.detail ?? '').includes('too many merged cells')]) }, 'path').toEqual({
            ok: false,
            executed: 0,
            refused: ['too many merged cells'],
            resyncs: [],
        });
        expect(a.session.phase).toBe('live');
        void h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 0), value: { v: 'after' } });
        await w.settle();
        expect(JSON.stringify(await w.committed())).toContain('"after"');
        expect(a.errors).toEqual([]);
        a.session.close();
    });

    it('a row inserted inside a merge of weight exactly 2^20 (1 024 x 1 016): not committed; once settled, Univer holds the merge and the rows it had', async () => {
        const w = world(() => sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]));
        const { h, ed, a, executed } = await writer(w);
        expect(univerMerges(h)).toEqual([rect(0, 1023, 0, 1015)]);
        const ok = await h.commands.executeCommand(InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.UP, range: range(5, 5, 0, 1099) });
        await w.settle(6);
        expect((await w.committed()).filter((op) => op.t === 'rows.insert')).toEqual([]);
        expect((await w.state()).sheets.get('s1')!.rowCount).toBe(1100);
        expect([sheetOf(h, 's1').getRowCount(), univerMerges(h)]).toEqual([1100, [rect(0, 1023, 0, 1015)]]);
        expect(ed.model.sheets.get('s1')!.merges).toEqual([rect(0, 1023, 0, 1015)]);
        // the path (REQ-AD174): the insertion refused before Univer ran it, reported, nothing reloaded
        expect({ ok, executed: executed.includes('sheet.mutation.insert-row'), refused: a.refused.map((r) => r.reason), resyncs: a.resyncs.map((r) => [r.reason, (r.detail ?? '').includes('too many merged cells')]) }, 'path').toEqual({
            ok: false,
            executed: false,
            refused: ['too many merged cells'],
            resyncs: [],
        });
        expect(a.session.phase).toBe('live');
        expect(a.errors).toEqual([]);
        a.session.close();
    });
});

describe('REQ-M56 through Univer: a document stored before the bound with a merge beyond it is applied as it is, edited, and its merge can be removed', () => {
    it('a merge of 1 025 x 1 024 (weight 1 057 800): the joiner\'s Univer holds it; a cell edit and the removal of the merge are committed', async () => {
        const legacy = () => normalizeBook(extractBook({ sheets: { s1: { name: 'Old', rowCount: 1100, columnCount: 1100, mergeData: [range(0, 1024, 0, 1023)] } }, sheetOrder: ['s1'] } as never));
        const w = world(legacy);
        const { h, a } = await writer(w);
        expect(univerMerges(h)).toEqual([rect(0, 1024, 0, 1023)]);
        void h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(1050, 1050, 0, 0), value: { v: 'edited' } });
        await w.settle();
        expect(JSON.stringify(await w.committed())).toContain('"edited"');
        await h.commands.executeCommand(RemoveWorksheetMergeMutation.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(0, 1024, 0, 1023)] });
        await w.settle();
        expect((await w.committed()).filter((op) => op.t === 'merges.remove')).toEqual([{ t: 'merges.remove', sheet: 's1', rects: [rect(0, 1024, 0, 1023)] }]);
        expect([univerMerges(h), (await w.state()).sheets.get('s1')!.merges]).toEqual([[], []]);
        expect([a.resyncs, a.errors]).toEqual([[], []]);
        a.session.close();
    });
});
