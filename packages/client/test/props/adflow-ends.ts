/**
 * Test-side helper of batch "adapters-flow": the end of an editor (REQ-AD139) or the stop of REQ-AD131 met in the middle
 * of a call of the editor (R17A-B3, R12A-A1's points), as a property run by `adflow-listener-lifecycle` and
 * `adflow-failure-report` with seeds of their own.
 *
 * A host before-listener ends the editor at its `n`-th call while a load, an apply or a flush (one that repairs a row
 * count shrunk under a value, or drops a write beyond the counts) runs. Invariants: the running call completes or throws
 * the end's code, and what it throws is the editor's end itself (REQ-AD186, REQ-AD139); every later call throws it
 * (REQ-AD139); after the end the adapters write nothing (no mutation with `fromCollab` or `onlyLocal`, REQ-AD139); the
 * end hands back nothing of remote operations or loads (LIM-AD42).
 */
import type { Book, Op } from '@univer-collab/ot';
import { diffBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { UniverInstanceType } from '@univerjs/core';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, show } from '../../../testkit/src/props/harness';
import { withWorld } from './adcap-world';
import { task } from './adflow-world';

export type EndKind = 'dispose' | 'disposeUnit' | 'disposeUnit, remade' | 'univer.dispose' | 'other workbook';
export type EndWhere = 'load' | 'apply' | 'repair' | 'beyond';
export const END_CODE: Record<EndKind, string> = { 'dispose': 'disposed', 'disposeUnit': 'workbook-disposed', 'disposeUnit, remade': 'workbook-disposed', 'univer.dispose': 'univer-disposed', 'other workbook': 'shared-univer' };

function smallDoc(cells: Record<number, Record<number, unknown>>, rows: number, cols: number): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows, columnCount: cols, cellData: cells } as never));
    b.order.push('s1');
    return b;
}
export const endStart = (): Book => smallDoc({ 0: { 0: { v: 100, t: 2 }, 2: { v: 'old', t: 1 } }, 4: { 1: { v: 7, t: 2 } }, 8: { 0: { v: 'x', t: 1 } } }, 10, 6);
export function endTarget(): Book {
    const b = smallDoc({ 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 1: { 0: { v: 3, t: 2 } }, 3: { 2: { v: 'new', t: 1 } } }, 12, 5);
    b.sheets.get('s1')!.merges.push({ r0: 5, r1: 6, c0: 0, c1: 1 });
    const t = smallDoc({ 0: { 0: { v: 5, t: 2 } } }, 6, 4).sheets.get('s1')!;
    b.sheets.set('s9', { ...t, props: { ...t.props, name: 'Second' } } as never);
    b.order.push('s9');
    return b;
}

function thrown(f: () => unknown): { code: string; error?: unknown } {
    try {
        f();
        return { code: 'no throw' };
    } catch (e) {
        return { code: (e as { code?: string }).code ?? `error: ${String((e as Error)?.message).slice(0, 120)}`, error: e };
    }
}

/** The property: `runs` runs from `seed`, the kinds and the calls given. */
export async function endInCall(seed: number, runs: number, kinds: readonly EndKind[], wheres: readonly EndWhere[]): Promise<void> {
    // the n-th before-command: a repair or a drop executes few, a load many; the first few weighted
    const nth = fc.oneof(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 24 }));
    await checkAsync(seed, runs, fc.asyncProperty(fc.constantFrom(...kinds), fc.constantFrom(...wheres), nth, async (kind, where, n) =>
        withWorld(async (w) => {
            const h = w.univer(endStart());
            const ed = w.editor(h, { undo: 'any' });
            ed.load(endStart());
            ed.flush();
            const ops: Op[] = where === 'apply' ? diffBook(ed.model, endTarget()) : [];
            // a row count shrunk under a value: the flush repairs it (`dropBeyond`); a write beyond the counts: dropped
            if (where === 'repair') h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: h.unitId, subUnitId: 's1', rowCount: 6 });
            if (where === 'beyond') h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's1', cellValue: { 3: { 0: { v: 'kept', t: 1 } }, 20: { 0: { v: 'beyond', t: 1 } } } });
            let k = 0;
            let ended = false;
            let active = true;
            const writes: string[] = [];
            const sub = h.commands.beforeCommandExecuted((info, options) => {
                if (ended && (options?.fromCollab || options?.onlyLocal)) writes.push(info.id);
                if (!active || ended || ++k !== n) return;
                ended = true;
                if (kind === 'dispose') ed.dispose();
                else if (kind === 'disposeUnit') h.instances.disposeUnit(h.unitId);
                else if (kind === 'disposeUnit, remade') {
                    h.instances.disposeUnit(h.unitId);
                    h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: h.unitId, sheets: {} } as never);
                } else if (kind === 'univer.dispose') h.univer.dispose();
                else h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: 'other', sheets: {} } as never);
            });
            w.later(() => sub.dispose());
            const first = thrown(() => (where === 'load' ? ed.load(endTarget()) : where === 'apply' ? ed.apply(ops) : ed.flush()));
            active = false;
            // the end came after the call's last before-command: nothing to judge in this run
            if (!ended) return;
            await task();
            const want = END_CODE[kind];
            const what = `${kind} at before-command ${n} of a ${where}`;
            holds(first.code === 'no throw' || first.code === want, 'REQ-AD186, REQ-AD139', () => `${what}: the running call threw ${first.code}, not the end's ${want}`);
            if (kind !== 'other workbook') {
                holds(ed.ended?.code === want, 'REQ-AD139', () => `${what}: the editor's end is ${show(ed.ended?.code)}`);
                if (first.error !== undefined) holds(first.error === ed.ended, 'REQ-AD139, REQ-AD186', () => `${what}: the call threw ${first.code} but not the editor's end itself`);
                if (where !== 'repair' && where !== 'beyond') holds((ed.ended?.captured ?? []).length === 0, 'REQ-AD139', () => `${what}: the end hands back ${show(ed.ended?.captured, 200)} of a remote operation or a load (LIM-AD42)`);
            }
            const later = [thrown(() => ed.flush()).code, thrown(() => ed.flush()).code, thrown(() => ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } } as Op])).code, thrown(() => ed.load(endStart())).code];
            holds(later.every((c) => c === want), 'REQ-AD139, REQ-AD186', () => `${what}: later calls threw ${show(later)}, not ${want}`);
            if (kind !== 'other workbook') holds(writes.length === 0, 'REQ-AD139', () => `${what}: the adapters wrote after the end: ${show(writes)}`);
        })));
}
