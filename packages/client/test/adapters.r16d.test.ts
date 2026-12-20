/**
 * The adapters' sixteenth review (the record docs/reviews/2026-12-14-r16-triage-adapters.md): the engine simulation
 * flushes an editor from inside its `onDirty` call (testkit `engine-sim.ts` `SyncFlushed`, REQ-AD181), as a session with
 * a synchronous `schedule` does (07 REQ-C67). The simulation of round 15 flushed only from a later task, and so never met
 * R16A-A1 (a host that flushes synchronously from inside a callback lost the edit). With the testkit of this round and
 * the adapters as reviewed (`UC_ORIG=client`), the runs below fail; the record quotes the failing line.
 */
import type { Book } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { FAILURE_MODELS } from '../../testkit/src/engine-user';
import { initialBook, runModel, SyncFlushed } from '../../testkit/src/engine-sim';
import { engineSettled, headless } from '../../testkit/src/headless';
import { readBook, UniverEditor } from '../src/index';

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

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function client(book: Book) {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed };
}

describe('R16A-A1: the engine simulation flushes an editor from inside its onDirty call [REQ-AD181, REQ-AD172, REQ-AD14]', () => {
    it('SyncFlushed flushes inside the call: a typed value is handed out once, and the other client shows it', async () => {
        const a = client(initialBook());
        const b = client(initialBook());
        const sync = new SyncFlushed(a.ed);
        const sheet = a.ed.model.order[0]!;
        a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: a.h.unitId, subUnitId: sheet, range: { startRow: 6, endRow: 6, startColumn: 0, endColumn: 0 }, value: { v: 'typed' } });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        // before the flush below, which counts too: the flushes from inside the editor's `onDirty` call
        const inside = sync.inside;
        const ops = sync.flush();
        expect(inside).toBeGreaterThan(0);
        expect(JSON.stringify(ops).split('"typed"').length - 1).toBe(1);
        b.ed.apply(ops);
        expect(await engineSettled([a.h, b.h])).toBe(true);
        expect([digestBook(readBook(a.h)) === digestBook(a.ed.model), digestBook(a.ed.model) === digestBook(b.ed.model)]).toEqual([true, true]);
    });

    it('runs of the failure models with the first client so flushed: every client shows what a fresh Univer made from its model shows', async () => {
        const outcomes = await runModel('syncFlush', FAILURE_MODELS, 161600, new Map(), { runs: 4, steps: 100, syncFlush: true });
        expect(outcomes.filter((o) => o.failed.length).map((o) => `seed ${o.seed}: ${o.failed[0]}`)).toEqual([]);
    }, 600_000);
});
