/**
 * 07 REQ-C47, REQ-C48 (R5A-A7, 04 REQ-AD79, REQ-AD82): a local edit the editor refuses before it happens (the model's
 * limits do not admit it) is answered to the application by the session: a `refused` event, once per refusal, counted
 * in `stats.refused`, and in no `Lost` (the edit is nowhere, INV-10 does not apply to it). The session hears of it
 * through the editor's `onRefused` hook (`Editor.onRefused`), which `UniverEditor` offers (04 REQ-AD82): the test
 * through a real Univer uses a plain `UniverEditor`.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { EditRefusal, Editor, Lost, ResyncInfo } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyBook, extractSheet, MAX_ROWS } from '@univer-collab/ot';
import { Direction } from '@univerjs/core';
import { InsertRowByRangeCommand, SetRangeValuesCommand } from '@univerjs/sheets';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { headless, type Headless } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { ModelEditor, Session, UniverEditor } from '../src/index';

const cellOp = (r: number, c: number, v: string): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v, t: 1 } } } } }) as Op;
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const pause = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A model editor that refuses what the test tells it to, through the hook (as an editor's capture would). */
class RefusingEditor extends ModelEditor {
    private readonly refusedListeners = new Set<(r: EditRefusal) => void>();
    onRefused(cb: (r: EditRefusal) => void): () => void {
        this.refusedListeners.add(cb);
        return () => void this.refusedListeners.delete(cb);
    }
    get subscribers(): number {
        return this.refusedListeners.size;
    }
    refuse(r: EditRefusal): void {
        for (const cb of [...this.refusedListeners]) cb(r);
    }
}

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

/** A joiner's workbook as an application makes one: a placeholder, loaded with the document. */
function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function world(initial: () => Book) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: initial, room: { clientId: (k) => k }, now: () => clock.t });
    const net = new Net(hub);
    const join = <E extends Editor>(name: string, editor: E) => {
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => name, firstSeq: () => 0 });
        const c: { editor: E; session: Session; refused: EditRefusal[]; resyncs: ResyncInfo[]; errors: unknown[] } = { editor, session, refused: [], resyncs: [], errors: [] };
        session.on('refused', (r) => c.refused.push(r));
        session.on('resync', (i) => c.resyncs.push(i));
        session.on('error', (e) => c.errors.push(e));
        return c;
    };
    const settle = async (rounds = 3) => {
        for (let k = 0; k < rounds; k++) {
            await endOfTask();
            await net.settle();
            await pause();
        }
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    return { net, clock, join, settle, committed };
}

const NOTHING: Lost = { discarded: [], uncertain: [] };

describe('REQ-C47 / REQ-C48 / R5A-A7: an edit the editor refused before it happened is reported by the session', () => {
    it('REQ-C47: each refusal is one refused event with what the editor said, counted; nothing resyncs; the next edit is committed; it is in no Lost; after close the session no longer listens', async () => {
        const w = world(() => book(1, 8, 4));
        const a = w.join('a', new RefusingEditor(emptyBook()));
        expect(a.editor.subscribers, 'the session listens once started, as for onDirty').toBe(0);
        a.session.start();
        await w.settle();
        expect(a.session.phase).toBe('live');
        expect(a.editor.subscribers).toBe(1);
        const op: Op = { t: 'rows.insert', sheet: 's1', at: 2, n: 1 };
        a.editor.refuse({ reason: 'too many rows', op, mutation: 'sheet.mutation.insert-row', sheet: 's1' });
        a.editor.refuse({ reason: 'too many sheets' });
        expect(a.refused).toEqual([{ reason: 'too many rows', op, mutation: 'sheet.mutation.insert-row', sheet: 's1' }, { reason: 'too many sheets' }]);
        expect(a.session.stats.refused).toBe(2);
        a.editor.local(cellOp(0, 0, 'mine'));
        await w.settle();
        expect(a.resyncs).toEqual([]);
        expect(JSON.stringify(await w.committed())).toContain('"mine"');
        // a refusal the editor reports while the session is closing, from a listener of the phase, is not reported
        a.session.on('phase', (p) => {
            if (p === 'closed') a.editor.refuse({ reason: 'while closing' });
        });
        expect(a.session.close()).toEqual(NOTHING);
        expect(a.editor.subscribers).toBe(0);
        a.editor.refuse({ reason: 'too many rows' });
        expect(a.session.stats.refused).toBe(2);
        expect(a.errors).toEqual([]);
    });

    it('REQ-C47 / REQ-C48: through a real Univer: a row inserted into a sheet of MAX_ROWS rows is refused before Univer runs it; the session reports it once, the cell edit of the same moment is committed, nobody resyncs', async () => {
        const w = world(() => book(1, MAX_ROWS, 4));
        const h = headless(placeholder());
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'never' });
        editors.push(ed);
        const a = w.join('a', ed);
        a.session.start();
        await w.settle();
        expect(a.session.phase).toBe('live');
        void h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 0), value: { v: 'mine' } });
        const ok = await h.commands.executeCommand(InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.UP, range: range(2, 2, 0, 3) });
        expect(ok, 'Univer did not insert the row').toBe(false);
        await w.settle();
        expect(a.refused).toHaveLength(1);
        expect(a.refused[0]).toMatchObject({ reason: 'too many rows', mutation: 'sheet.mutation.insert-row', op: { t: 'rows.insert' } });
        expect(a.session.stats.refused).toBe(1);
        expect(a.resyncs).toEqual([]);
        expect(a.errors).toEqual([]);
        expect(JSON.stringify(await w.committed())).toContain('"mine"');
        expect(a.session.close()).toEqual(NOTHING);
    });
});
