/**
 * Batch "adapters-capture", family ghost-data (R2A-own1, R4A-QB2): data Univer keeps where the model has no place for
 * it (beyond the row and column counts; a sheet its order does not list) neither stays hidden in the author nor comes
 * back later.
 *
 * - GD1 (04 REQ-AD61, ASM-AD20): generated local writes inside and beyond the counts (cells, row and column data, by
 *   mutation), count changes up and down (by command and by mutation), flushes between them: every flush's operations
 *   replay validly on the replica's state and lead to the model `readBook` gives; the author's raw sheets (`save()`)
 *   then hold no cell, row or column data beyond the counts; the values the author shows are those of a reference of
 *   REQ-AD61: Univer's matrix keeps every write, beyond the counts too; before a count changes, what lies beyond both
 *   the count and the count of the last flush is dropped; at a flush, what lies beyond the counts is dropped (so a write
 *   out of sight never comes into view; a count lowered and raised again within one flush brings back what it cut,
 *   as REQ-AD61 says); a replica applying the operations shows what the author shows (`viewOf`).
 * - GD2 (04 REQ-AD65, REQ-AD69, ASM-AD27): a `set-worksheet-order` with a generated `fromOrder` (right, another sheet's,
 *   out of range), made after the editor (capture) or before it (load): every sheet Univer holds is listed in its
 *   order; the model is what Univer reads; an edit made afterwards on any sheet is sent and the replica shows what the
 *   author shows; a load of the state before the move leaves Univer holding it and sends nothing.
 */
import type { Book } from '@univer-collab/ot';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, emptyBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { SetWorksheetColumnCountCommand, SetWorksheetRowCountCommand } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { viewDiff, viewOf, type Headless } from '../../../testkit/src/headless';
import { readBook, type UniverEditor } from '../../src/index';
import { attempt, opsText, replay, replicated, workbook, withWorld } from './adcap-world';

const SEED = propsSeed(20271551);

function bookOf(n = 1): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (let i = 1; i <= n; i++) {
        b.sheets.set(`s${i}`, extractSheet({ name: `S${i}`, rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: `s${i}`, t: 1 } } } } as never));
        b.order.push(`s${i}`);
    }
    return normalizeBook(b);
}

/** Cell, row and column data a raw sheet keeps at or beyond its counts. */
function beyond(h: Headless): string[] {
    const out: string[] = [];
    const snap = workbook(h).save() as unknown as { sheets: Record<string, { rowCount: number; columnCount: number; cellData?: Record<string, Record<string, unknown>>; rowData?: Record<string, unknown>; columnData?: Record<string, unknown> }> };
    for (const [id, s] of Object.entries(snap.sheets)) {
        for (const [r, row] of Object.entries(s.cellData ?? {})) {
            for (const c of Object.keys(row ?? {})) if (Number(r) >= s.rowCount || Number(c) >= s.columnCount) out.push(`${id} cell ${r},${c}`);
        }
        for (const r of Object.keys(s.rowData ?? {})) if (Number(r) >= s.rowCount) out.push(`${id} row ${r}`);
        for (const c of Object.keys(s.columnData ?? {})) if (Number(c) >= s.columnCount) out.push(`${id} column ${c}`);
    }
    return out;
}

const writeArb = fc.oneof(
    { weight: 4, arbitrary: fc.record({ t: fc.constant('cells' as const), cells: fc.array(fc.tuple(fc.integer({ min: 0, max: 16 }), fc.integer({ min: 0, max: 11 }), fc.constantFrom('a', 'b', 1, 2)), { minLength: 1, maxLength: 4 }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('row' as const), at: fc.integer({ min: 0, max: 16 }), h: fc.integer({ min: 20, max: 60 }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('col' as const), at: fc.integer({ min: 0, max: 11 }), w: fc.integer({ min: 40, max: 120 }) }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constantFrom('rowCount' as const, 'colCount' as const), n: fc.integer({ min: 2, max: 16 }), by: fc.constantFrom('command', 'mutation') }) },
    { weight: 2, arbitrary: fc.constant({ t: 'flush' as const }) },
);
const gd1Arb = fc.array(writeArb, { minLength: 1, maxLength: 10 });

/** The values the author's first sheet shows inside its counts, by "r,c". */
function shownValues(h: Headless): Map<string, unknown> {
    const ws = workbook(h).getSheetBySheetId('s1')!;
    const out = new Map<string, unknown>();
    for (let r = 0; r < ws.getRowCount(); r++) {
        for (let c = 0; c < ws.getColumnCount(); c++) {
            const v = ws.getCellRaw(r, c)?.v;
            if (v !== undefined && v !== null && v !== '') out.set(`${r},${c}`, v);
        }
    }
    return out;
}

const shownKey = (h: Headless, k: string) => {
    const ws = workbook(h).getSheetBySheetId('s1')!;
    const [r, c] = k.split(',').map(Number) as [number, number];
    return r < ws.getRowCount() && c < ws.getColumnCount();
};

function flushChecked(a: Headless, ea: UniverEditor, b: Headless, eb: UniverEditor, when: string, ref: Map<string, unknown>): void {
    const before = cloneBook(eb.model);
    const r = attempt(() => ea.flush());
    holds(r.thrown === undefined, 'REQ-AD61', () => `${when}: the flush threw ${r.thrown}`);
    const ops = r.value!;
    const rp = replay(before, ops);
    holds(rp.refused === undefined, 'REQ-AD61', () => `${when}: ${rp.refused}`);
    holds(replicated(rp.book!) === replicated(normalizeBook(readBook(a))), 'REQ-AD61', () => `${when}: the operations do not lead to what the author reads: ${opsText(ops)}`);
    const ghosts = beyond(a);
    holds(ghosts.length === 0, 'REQ-AD61, ASM-AD20', () => `${when}: the author keeps data beyond the counts: ${ghosts.join(', ')}`);
    const shown = shownValues(a);
    const want = [...ref].filter(([k]) => shownKey(a, k)).sort().map(([k, v]) => `${k}=${String(v)}`).join(' ');
    const got = [...shown].sort().map(([k, v]) => `${k}=${String(v)}`).join(' ');
    holds(got === want, 'REQ-AD61, ASM-AD20', () => `${when}: the author shows ${got}, the reference ${want} (${opsText(ops)})`);
    const applied = attempt(() => eb.apply(ops));
    holds(applied.thrown === undefined, 'REQ-AD61', () => `${when}: the replica failed: ${applied.thrown}`);
    const d = viewDiff(viewOf(a), viewOf(b));
    holds(d.length === 0, 'REQ-AD61', () => `${when}: author and replica show different things: ${show(d)} (${opsText(ops)})`);
}

describe('adcap ghost-data: nothing is kept beyond the counts, nothing comes back [04 REQ-AD61, ASM-AD20]', () => {
    it('GD1: writes inside and beyond the counts x count changes x flushes', async () => {
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(gd1Arb, async (writes) => {
                await withWorld(async (w) => {
                    const doc = bookOf();
                    const a = w.univer(doc);
                    const b = w.univer(doc);
                    const ea = w.editor(a);
                    const eb = w.editor(b);
                    const p = { unitId: 'wb', subUnitId: 's1' };
                    const ws = workbook(a).getSheetBySheetId('s1')!;
                    // the reference of REQ-AD61: what Univer's matrix holds, by "r,c"; the counts of the last flush
                    const ref = new Map<string, unknown>([['0,0', 's1']]);
                    const flushed = { rows: 10, cols: 6 };
                    const cut = (rows: number, cols: number) => {
                        for (const k of [...ref.keys()]) {
                            const [r, c] = k.split(',').map(Number) as [number, number];
                            if (r >= rows || c >= cols) ref.delete(k);
                        }
                    };
                    const beforeCount = () => cut(Math.max(ws.getRowCount(), flushed.rows), Math.max(ws.getColumnCount(), flushed.cols));
                    const atFlush = () => {
                        cut(ws.getRowCount(), ws.getColumnCount());
                        flushed.rows = ws.getRowCount();
                        flushed.cols = ws.getColumnCount();
                    };
                    for (const [i, x] of writes.entries()) {
                        if (x.t === 'cells') {
                            const cellValue: Record<number, Record<number, unknown>> = {};
                            for (const [r, c, v] of x.cells) {
                                (cellValue[r] ??= {})[c] = typeof v === 'number' ? { v, t: 2 } : { v, t: 1 };
                                ref.set(`${r},${c}`, v);
                            }
                            a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { ...p, cellValue });
                        } else if (x.t === 'row') a.commands.syncExecuteCommand('sheet.mutation.set-row-data', { ...p, rowData: { [x.at]: { h: x.h } } });
                        else if (x.t === 'col') a.commands.syncExecuteCommand('sheet.mutation.set-col-data', { ...p, columnData: { [x.at]: { w: x.w } } });
                        else if (x.t === 'rowCount') {
                            beforeCount();
                            if (x.by === 'command') await a.commands.executeCommand(SetWorksheetRowCountCommand.id, { ...p, rowCount: x.n });
                            else a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { ...p, rowCount: x.n });
                        } else if (x.t === 'colCount') {
                            beforeCount();
                            if (x.by === 'command') await a.commands.executeCommand(SetWorksheetColumnCountCommand.id, { ...p, columnCount: x.n });
                            else a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-column-count', { ...p, columnCount: x.n });
                        } else {
                            atFlush();
                            flushChecked(a, ea, b, eb, `flush at write ${i}`, ref);
                        }
                    }
                    atFlush();
                    flushChecked(a, ea, b, eb, 'last flush', ref);
                });
            }),
        );
    });
});

// ---- GD2 ---------------------------------------------------------------------------------------------------------------

const gd2Arb = fc.record({
    sheets: fc.integer({ min: 2, max: 4 }),
    moves: fc.array(fc.record({ sheet: fc.nat(), from: fc.integer({ min: -1, max: 5 }), to: fc.integer({ min: 0, max: 4 }) }), { minLength: 1, maxLength: 3 }),
    when: fc.constantFrom('capture', 'load'),
    edit: fc.nat(),
});

const listedAll = (h: Headless) => {
    const order = [...workbook(h).getSheetOrders()];
    const held = workbook(h).getSheets().map((s) => s.getSheetId());
    return { ok: held.every((id) => order.includes(id)) && new Set(order).size === order.length, order, held };
};

describe('adcap ghost-data: a sheet Univer holds and its order does not list is listed again [04 REQ-AD65, REQ-AD69, ASM-AD27]', () => {
    it('GD2: set-worksheet-order with a generated fromOrder, after the editor or before a load', async () => {
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(gd2Arb, async (g) => {
                await withWorld(async (w) => {
                    const doc = bookOf(g.sheets);
                    const a = w.univer(doc);
                    const b = w.univer(doc);
                    const eb = w.editor(b);
                    const move = (h: Headless) => {
                        for (const m of g.moves) h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-order', { unitId: 'wb', subUnitId: `s${(m.sheet % g.sheets) + 1}`, fromOrder: m.from, toOrder: m.to });
                    };
                    let ea: UniverEditor;
                    if (g.when === 'load') {
                        const target = normalizeBook(readBook(a));
                        move(a);
                        ea = w.editor(a);
                        const r = attempt(() => ea.load(target));
                        holds(r.thrown === undefined, 'REQ-AD69', () => `load threw ${r.thrown}`);
                        const l = listedAll(a);
                        holds(l.ok, 'REQ-AD69, ASM-AD27', () => `after the load Univer lists ${show(l.order)} and holds ${show(l.held)}`);
                        holds(replicated(normalizeBook(readBook(a))) === replicated(target), 'REQ-AD69', () => 'Univer does not hold the state loaded');
                        const ops = ea.flush();
                        holds(ops.length === 0, 'REQ-AD69', () => `the load sent ${opsText(ops)}`);
                    } else {
                        ea = w.editor(a);
                        move(a);
                        const ops = ea.flush();
                        const l = listedAll(a);
                        holds(l.ok, 'REQ-AD65, ASM-AD27', () => `Univer lists ${show(l.order)} and holds ${show(l.held)}`);
                        holds(replicated(ea.model) === replicated(normalizeBook(readBook(a))), 'REQ-AD65', () => `the model is not what Univer reads (${opsText(ops)})`);
                        holds(attempt(() => eb.apply(ops)).thrown === undefined, 'REQ-AD65', () => 'the replica failed');
                    }
                    // an edit on any sheet is sent afterwards
                    const target = workbook(a).getSheets()[g.edit % g.sheets]!.getSheetId();
                    a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: target, cellValue: { 1: { 1: { v: `on ${target}`, t: 1 } } } });
                    const ops = ea.flush();
                    holds(JSON.stringify(ops).includes(`on ${target}`), 'REQ-AD65', () => `an edit on ${target} was not sent: ${opsText(ops)}`);
                    if (g.when === 'capture') {
                        holds(attempt(() => eb.apply(ops)).thrown === undefined, 'REQ-AD65', () => 'the replica failed on the edit');
                        const d = viewDiff(viewOf(a), viewOf(b));
                        holds(d.length === 0, 'REQ-AD65', () => `author and replica show different things: ${show(d)}`);
                    }
                });
            }),
        );
    });
});
