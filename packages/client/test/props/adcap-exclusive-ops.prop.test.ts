/**
 * Batch "adapters-capture", family exclusive-ops (R2A-12, R4A-B2, R5A-B1, R6A-B1, R6A-B2): mutations capture has no rule
 * for leave as `exclusive` operations in the order Univer executed them, with their parameters intact, scoped to the
 * sheet instance they ran on; records in flight belong to the instance they were made on.
 *
 * - EO1 (04 REQ-AD19, REQ-AD6, REQ-AD14, REQ-AD63, REQ-AD72, REQ-AD87, REQ-AD88): generated sequences, every call made at once
 *   (an `executeCommand` is not awaited, so its report comes after the later calls): an unnamed mutation with a tag on
 *   a sheet, on the workbook, for another unit, without a unit, with the options Univer marks its own side effects with
 *   (onlyLocal, fromCollab, fromChangeset) or none, with null members in its parameters; a formula engine control
 *   (`formula.mutation.*` not of the document); cell writes; a sheet removed, inserted again under its id with other
 *   content (also removed and inserted again at once), or inserted new; row insertions and removals; each by `syncExecuteCommand` or `executeCommand`. After the
 *   reports: the `exclusive` operations are exactly the unnamed mutations of this workbook without those options, in the
 *   order Univer executed them, each with the parameters given (null members kept, `trigger` dropped); each is scoped to
 *   its sheet exactly when that sheet instance is still the one at its report (a reference of instances; not judged
 *   when a sheet insertion or removal of the sequence is reported late, by `executeCommand`); a cell write executed before an exclusive is sent before it and
 *   one executed after it after it; the operations replay validly on the state before and lead to what the author
 *   reads; a sequence of mutations capture ignores announces nothing to flush (no `onDirty` call); a replica applying them executes the unnamed mutations in the same order, holds the same digest
 *   (fingerprint chains included) and shows what the author shows; nothing is left in flight.
 * - EO2 (04 REQ-AD39, REQ-AD12): while a replica applies a remote operation, a plugin answers it with an unnamed
 *   mutation marked `onlyLocal` (as Univer marks its own side effects) that does or does not change replicated state:
 *   the apply fails exactly when it changed something (the check after the apply notices it).
 */
import type { Book, Json, Op } from '@univer-collab/ot';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, digestBook, emptyBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { viewDiff, viewOf, type Headless } from '../../../testkit/src/headless';
import { readBook } from '../../src/index';
import { attempt, opsText, replay, replicated, sameData, sheet, workbook, withWorld } from './adcap-world';

const SEED = propsSeed(20271601);
const TRACE = 'test.mutation.trace';
const CONTROL = 'formula.mutation.test-control';

const modeArb = fc.constantFrom('sync' as const, 'async' as const);
const actionArb = fc.oneof(
    { weight: 5, arbitrary: fc.record({ t: fc.constant('ex' as const), unit: fc.constantFrom('wb', 'wb', 'wb', 'other', 'none'), on: fc.constantFrom('s1', 's2', 'book'), option: fc.constantFrom('none', 'none', 'none', 'onlyLocal', 'fromCollab', 'fromChangeset'), extra: fc.constantFrom<Json>({}, { keep: null }, { deep: { a: null, b: [null, 1] } }), mode: modeArb }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('control' as const), mode: modeArb }) },
    { weight: 3, arbitrary: fc.record({ t: fc.constant('cell' as const), on: fc.constantFrom('s1', 's2'), r: fc.integer({ min: 0, max: 5 }), c: fc.integer({ min: 0, max: 3 }), mode: modeArb }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('remove' as const), on: fc.constantFrom('s1', 's2'), mode: modeArb }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('insert' as const), id: fc.constantFrom('s1', 's2', 'n1'), rows: fc.integer({ min: 6, max: 12 }), mode: modeArb }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('reinsert' as const), on: fc.constantFrom('s1', 's2'), rows: fc.constantFrom(9, 10, 11, 12, 6) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('struct' as const), on: fc.constantFrom('s1', 's2'), kind: fc.constantFrom('sheet.mutation.insert-row', 'sheet.mutation.remove-rows'), at: fc.integer({ min: 0, max: 4 }), mode: modeArb }) },
);
const eo1Arb = fc.array(actionArb, { minLength: 1, maxLength: 9 });

function startBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const id of ['s1', 's2']) {
        b.sheets.set(id, extractSheet({ name: id.toUpperCase(), rowCount: 10, columnCount: 4, cellData: { 0: { 0: { v: id, t: 1 } } } } as never));
        b.order.push(id);
    }
    return normalizeBook(b);
}

const turns = async (n = 8) => {
    for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

interface Expected { tag: string; params: Record<string, unknown>; scope: string | undefined | 'unjudged' }

describe('adcap exclusive-ops: unnamed mutations leave in execution order, intact, on the instance they ran on [04 REQ-AD19, REQ-AD6, REQ-AD14, REQ-AD63, REQ-AD72, REQ-AD87, REQ-AD88]', () => {
    it('EO1: unnamed mutations, controls, cell writes, sheet removals and insertions under one id, structure, sync and async', async () => {
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(eo1Arb, async (actions) => {
                await withWorld(async (w) => {
                    const doc = startBook();
                    const a = w.univer(doc);
                    const b = w.univer(doc);
                    const traces = new Map<Headless, string[]>([[a, []], [b, []]]);
                    for (const h of [a, b]) {
                        const t = traces.get(h)!;
                        const r1 = h.commands.registerCommand({ id: TRACE, type: 2, handler: (_: unknown, p: { tag: string }) => { t.push(p.tag); return true; } } as never);
                        const r2 = h.commands.registerCommand({ id: CONTROL, type: 2, handler: () => true } as never);
                        w.later(() => r1.dispose());
                        w.later(() => r2.dispose());
                    }
                    const ea = w.editor(a);
                    const eb = w.editor(b);
                    let announced = 0;
                    w.later(ea.onDirty(() => void announced++));
                    const before = cloneBook(ea.model);
                    const pending: Promise<unknown>[] = [];
                    const call = (mode: 'sync' | 'async', id: string, params: object, options?: object) => {
                        try {
                            const r = mode === 'sync' ? a.commands.syncExecuteCommand(id, params, options as never) : a.commands.executeCommand(id, params, options as never);
                            if (r instanceof Promise) pending.push(r.catch(() => undefined));
                            return r;
                        } catch {
                            return undefined;
                        }
                    };
                    // the reference: instances of each sheet id, what is expected of each tagged mutation, execution order
                    const instance = new Map<string, number>([['s1', 0], ['s2', 0]]);
                    // the shadow's knowledge at a report is what was reported by then: with a sheet insertion or removal by
                    // `executeCommand` anywhere in the sequence the reference does not judge scopes
                    let listUnreported = actions.some((x) => (x.t === 'remove' || x.t === 'insert') && x.mode === 'async');
                    const expected: Expected[] = [];
                    const asyncScoped: Array<{ e: Expected; on: string; inst: number }> = [];
                    const sequence: Array<{ kind: 'cell'; value: string } | { kind: 'ex'; tag: string }> = [];
                    for (const [k, x] of actions.entries()) {
                        const has = (id: string) => sheet(a, id) !== undefined;
                        if (x.t === 'ex') {
                            const tag = `E${k}`;
                            const params: Record<string, unknown> = { tag, ...(x.extra as object) };
                            if (x.unit !== 'none') params.unitId = x.unit;
                            if (x.on !== 'book') params.subUnitId = x.on;
                            const options = x.option === 'none' ? undefined : { [x.option]: true };
                            if (x.on !== 'book' && !has(x.on)) continue;
                            // a copy made before the call: Univer puts a `trigger` on the parameters it is given
                            const given = { ...params };
                            call(x.mode, TRACE, params, options);
                            if (x.unit === 'wb' && x.option === 'none') {
                                const e: Expected = { tag, params: given, scope: x.on === 'book' ? undefined : x.on };
                                if (x.on !== 'book' && listUnreported) e.scope = 'unjudged';
                                else if (x.on !== 'book' && x.mode === 'async') asyncScoped.push({ e, on: x.on, inst: instance.get(x.on)! });
                                expected.push(e);
                                sequence.push({ kind: 'ex', tag });
                            }
                        } else if (x.t === 'control') {
                            call(x.mode, CONTROL, { unitId: 'wb' });
                        } else if (x.t === 'cell') {
                            if (!has(x.on)) continue;
                            const value = `c${k}`;
                            call(x.mode, 'sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: x.on, cellValue: { [x.r]: { [x.c]: { v: value, t: 1 } } } });
                            if (x.mode === 'sync') sequence.push({ kind: 'cell', value });
                        } else if (x.t === 'remove') {
                            if (!has(x.on) || workbook(a).getSheets().length < 2) continue;
                            call(x.mode, 'sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: x.on, subUnitName: sheet(a, x.on)!.getName() });
                            if (x.mode === 'async') listUnreported = true;
                        } else if (x.t === 'reinsert') {
                            // removed and inserted again under its id at once (sync), with other content: another instance
                            if (!has(x.on) || workbook(a).getSheets().length < 2) continue;
                            const index = workbook(a).getSheets().findIndex((s) => s.getSheetId() === x.on);
                            call('sync', 'sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: x.on, subUnitName: sheet(a, x.on)!.getName() });
                            call('sync', 'sheet.mutation.insert-sheet', { unitId: 'wb', index, sheet: mergeWorksheetSnapshotWithDefault({ id: x.on, name: `${x.on.toUpperCase()} again ${k}`, rowCount: x.rows, columnCount: 4, cellData: { 1: { 1: { v: `again${k}`, t: 1 } } } } as never) });
                            instance.set(x.on, (instance.get(x.on) ?? 0) + 1);
                        } else if (x.t === 'insert') {
                            if (has(x.id)) continue;
                            const name = `${x.id.toUpperCase()} ${k}`;
                            call(x.mode, 'sheet.mutation.insert-sheet', { unitId: 'wb', index: workbook(a).getSheets().length, sheet: mergeWorksheetSnapshotWithDefault({ id: x.id, name, rowCount: x.rows, columnCount: 4, cellData: { 0: { 0: { v: `new${k}`, t: 1 } } } } as never) });
                            instance.set(x.id, (instance.get(x.id) ?? 0) + 1);
                            if (x.mode === 'async') listUnreported = true;
                        } else {
                            if (!has(x.on)) continue;
                            const ws = sheet(a, x.on)!;
                            if (x.kind.endsWith('remove-rows') && (ws.getRowCount() < 3 || x.at >= ws.getRowCount())) continue;
                            call(x.mode, x.kind, { unitId: 'wb', subUnitId: x.on, range: { startRow: x.at, endRow: x.at, startColumn: 0, endColumn: ws.getColumnCount() - 1 } });
                        }
                    }
                    // REQ-AD14: a mutation capture ignores (no unit, another unit, Univer's side-effect options, an engine control) announces nothing
                    const ignoredOnly = actions.every((x) => x.t === 'control' || (x.t === 'ex' && (x.unit !== 'wb' || x.option !== 'none')));
                    // an async report scopes its exclusive only when the sheet instance at the report is the one it ran on
                    for (const { e, on, inst } of asyncScoped) if (e.scope !== 'unjudged') e.scope = sheet(a, on) !== undefined && instance.get(on) === inst ? on : undefined;
                    for (let i = 0; pending.length > 0 && i < 20; i++) await Promise.all(pending.splice(0));
                    await turns();
                    if (ignoredOnly) holds(announced === 0, 'REQ-AD14, REQ-AD63', () => `mutations capture ignores announced something to flush ${announced} time(s): ${show(actions)}`);
                    const fl = attempt(() => ea.flush());
                    holds(fl.thrown === undefined, 'REQ-AD72', () => `the flush threw ${fl.thrown}`);
                    const ops: Op[] = fl.value!;
                    const ex = ops.filter((o): o is Extract<Op, { t: 'exclusive' }> => o.t === 'exclusive');
                    const tags = ex.map((o) => String((o.muts[0]?.params as { tag?: unknown } | undefined)?.tag ?? o.muts[0]?.id));
                    holds(show(tags) === show(expected.map((e) => e.tag)), 'REQ-AD19, REQ-AD72', () => `exclusives ${show(tags)}, expected ${show(expected.map((e) => e.tag))} (${opsText(ops)})`);
                    for (const [i, e] of expected.entries()) {
                        const o = ex[i]!;
                        const { trigger: _t, ...sent } = o.muts[0]!.params as Record<string, unknown>;
                        holds(sameData(sent, e.params), 'REQ-AD6, REQ-AD63', () => `${e.tag} was sent with ${show(sent)}, given ${show(e.params)}`);
                        if (e.scope !== 'unjudged') holds(o.sheet === e.scope, 'REQ-AD72, REQ-AD87', () => `${e.tag} is scoped to ${String(o.sheet)}, the reference says ${String(e.scope)} (${opsText(ops)})`);
                    }
                    // execution order against sync cell writes
                    const at = (s: (typeof sequence)[number]) => (s.kind === 'ex' ? ops.indexOf(ex[expected.findIndex((e) => e.tag === s.tag)]!) : ops.findIndex((o) => o.t === 'cells.set' && JSON.stringify(o).includes(`"${s.value}"`)));
                    for (let i = 0; i < sequence.length; i++) {
                        for (let j = i + 1; j < sequence.length; j++) {
                            const [x, y] = [sequence[i]!, sequence[j]!];
                            if (x.kind === y.kind) continue;
                            const [ix, iy] = [at(x), at(y)];
                            if (ix < 0 || iy < 0 || ix === iy) continue;
                            holds(ix < iy, 'REQ-AD72', () => `${show(x)} was executed before ${show(y)} and sent after it (${opsText(ops)})`);
                        }
                    }
                    const rp = replay(before, ops);
                    holds(rp.refused === undefined, 'REQ-AD72', () => `${rp.refused}`);
                    holds(replicated(rp.book!) === replicated(normalizeBook(readBook(a))), 'REQ-AD72, REQ-AD87, REQ-AD88', () => `the operations do not lead to what the author reads: ${opsText(ops)}`);
                    holds(digestBook(rp.book!) === ea.digest(), 'REQ-AD72', () => 'replaying the operations does not give the author\'s digest (fingerprint chains)');
                    const applied = attempt(() => eb.apply(ops));
                    holds(applied.thrown === undefined, 'REQ-AD72', () => `the replica failed: ${applied.thrown}`);
                    const ta = traces.get(a)!.filter((t) => expected.some((e) => e.tag === t));
                    holds(show(traces.get(b)) === show(ta), 'REQ-AD72', () => `the replica executed ${show(traces.get(b))}, the author ${show(ta)}`);
                    holds(eb.digest() === ea.digest(), 'REQ-AD72', () => 'author and replica hold different digests');
                    // nothing waits after the reports: a mutation not addressed to this workbook left no record in flight
                    holds(!ea.capture.dirty, 'REQ-AD19', () => 'capture still has something in flight or to flush after every report');
                    const d = viewDiff(viewOf(a), viewOf(b));
                    holds(d.length === 0, 'REQ-AD72', () => `author and replica show different things: ${show(d)}`);
                });
            }),
        );
    });
});

// ---- EO2 ---------------------------------------------------------------------------------------------------------------

const eo2Arb = fc.record({
    remote: fc.constantFrom('tab', 'cells', 'rows'),
    changes: fc.boolean(),
    r: fc.integer({ min: 0, max: 5 }),
    c: fc.integer({ min: 0, max: 3 }),
});

describe('adcap exclusive-ops: a side effect of a remote operation that changes replicated state is noticed [04 REQ-AD39, REQ-AD12]', () => {
    it('EO2: a plugin answers the replica\'s write with an onlyLocal unnamed mutation: the apply fails exactly when it changed something', async () => {
        await checkAsync(
            SEED + 1,
            200,
            fc.asyncProperty(eo2Arb, async (g) => {
                await withWorld(async (w) => {
                    const h = w.univer(startBook());
                    const ed = w.editor(h);
                    let fired = 0;
                    const reg = h.commands.registerCommand({
                        id: 'test.mutation.side-effect',
                        type: 2,
                        handler: () => {
                            if (g.changes) sheet(h, 's1')!.getCellMatrix().setValue(g.r, g.c, { v: 'sneaky', t: 1 });
                            return true;
                        },
                    } as never);
                    const sub = h.commands.onMutationExecutedForCollab((info) => {
                        if (fired > 0 || !info.id.startsWith('sheet.mutation.')) return;
                        fired++;
                        h.commands.syncExecuteCommand('test.mutation.side-effect', { unitId: 'wb', subUnitId: 's1' }, { onlyLocal: true });
                    });
                    w.later(() => sub.dispose());
                    w.later(() => reg.dispose());
                    const op: Op = g.remote === 'tab' ? { t: 'sheet.set', sheet: 's1', props: { tabColor: 'red' } }
                        : g.remote === 'cells' ? { t: 'cells.set', sheet: 's1', cells: { 7: { 3: { c: { v: 'remote', t: 1 } } } } }
                        : { t: 'rows.set', sheet: 's1', rows: { 8: { h: 44 } } };
                    const r = attempt(() => ed.apply([op]));
                    holds(fired === 1, 'generator', () => 'the plugin did not answer');
                    holds((r.thrown !== undefined) === g.changes, 'REQ-AD39, REQ-AD12', () => `a side effect that ${g.changes ? 'changed' : 'did not change'} replicated state: the apply ${r.thrown ? `failed (${r.thrown})` : 'went through'}`);
                });
            }),
        );
    });
});
