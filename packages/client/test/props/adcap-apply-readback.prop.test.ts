/**
 * Batch "adapters-capture", families apply-readback and cell-type-restate (R1P-20, SPEC04-Q8, R2A-own4, SPEC04-Q10,
 * R3A-2, R18A-QB1): what `apply` and `load` write leaves Univer holding the model, and where Univer and the model
 * disagree about a sheet the apply says so instead of skipping.
 *
 * - AR1 (04 REQ-AD44, REQ-AD52): rows and columns with generated properties, remote `rows.set` / `cols.set` patches that
 *   set and take back keys (null): Univer then reads back the model, stores no key as null (a taken-back height is the
 *   default height, a taken-back width the default width).
 * - AR2 (04 REQ-AD48, REQ-AD53): Univer made to differ from the model behind the capture's back (a sheet removed, a sheet
 *   inserted under an id with generated content, by the adapters' own quiet writes), then a generated remote operation:
 *   one that names a sheet only one side has fails with REQ-AD53's own `apply-mismatch` (naming the sheet and the side
 *   that has it, before any check of the whole workbook), and a `sheet.insert` of an id Univer holds with other content
 *   with the insertion's own comparison (naming the sheet); one Univer agrees with applies, and Univer then reads back
 *   the model.
 * - AR3 (04 REQ-AD41, REQ-AD69): raw cells with values Univer holds without a type ('12', 'TRUE', '0012', true, 12,
 *   'abc') beside typed ones, the replica attached to the raw workbook or loaded with its reading; remote writes that
 *   leave the value alone (a style, custom data, both) on generated cells: applied without a failure, every cell holds
 *   the model's value and type, the replica shows what a Univer made from the model shows, and the load leaves no cell
 *   without the model's type, in place (the sheet is not replaced).
 * - AR4 (04 REQ-AD198, REQ-AD80): the engine's blank put on generated plain cells (as the engine does, by hand), then a
 *   local write that carries no value (a style, custom data) over some of them, the engine's result after it (or
 *   before it): nothing
 *   hands out a value nobody wrote (no `{v: '', t: 1}`), Univer holds the model and no value on those cells; an empty
 *   text the user writes there is sent typed.
 */
import type { Book, Op } from '@univer-collab/ot';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { applyOp, cloneBook, emptyBook, extractSheet, normalizeBook, precheck, sheetToRaw, validateOp } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { viewDiff, viewOf, type Headless } from '../../../testkit/src/headless';
import { readBook } from '../../src/index';
import { run } from '../../src/univer/handle';
import { attempt, opsText, replicated, sheet, withWorld } from './adcap-world';

const SEED = propsSeed(20271581);

// ---- AR1 ---------------------------------------------------------------------------------------------------------------

const rowPropsArb = fc.record({ h: fc.option(fc.integer({ min: 10, max: 90 }), { nil: undefined }), hd: fc.option(fc.constant(1), { nil: undefined }), custom: fc.option(fc.record({ a: fc.integer() }), { nil: undefined }) }, { requiredKeys: [] });
const colPropsArb = fc.record({ w: fc.option(fc.integer({ min: 20, max: 300 }), { nil: undefined }), hd: fc.option(fc.constant(1), { nil: undefined }), custom: fc.option(fc.record({ b: fc.integer() }), { nil: undefined }) }, { requiredKeys: [] });
const patchValue = (v: fc.Arbitrary<unknown>) => fc.oneof(fc.constant(null), v);
const ar1Arb = fc.record({
    rows: fc.dictionary(fc.integer({ min: 0, max: 9 }).map(String), rowPropsArb, { maxKeys: 4 }),
    cols: fc.dictionary(fc.integer({ min: 0, max: 5 }).map(String), colPropsArb, { maxKeys: 3 }),
    patches: fc.array(fc.oneof(
        fc.record({ axis: fc.constant('rows' as const), at: fc.integer({ min: 0, max: 9 }), p: fc.record({ h: patchValue(fc.integer({ min: 10, max: 90 })), hd: patchValue(fc.constant(1)), custom: patchValue(fc.record({ a: fc.integer() })) }, { requiredKeys: [] }) }),
        fc.record({ axis: fc.constant('cols' as const), at: fc.integer({ min: 0, max: 5 }), p: fc.record({ w: patchValue(fc.integer({ min: 20, max: 300 })), hd: patchValue(fc.constant(1)), custom: patchValue(fc.record({ b: fc.integer() })) }, { requiredKeys: [] }) }),
    ), { minLength: 1, maxLength: 5 }),
});

function bookWith(rows: Record<string, object>, cols: Record<string, object>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 10, columnCount: 6, rowData: rows, columnData: cols, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
    b.order.push('s1');
    return normalizeBook(b);
}

describe('adcap apply-readback: a taken-back row or column property is gone from Univer [04 REQ-AD44, REQ-AD52]', () => {
    it('AR1: rows.set / cols.set that set and take back keys: Univer reads back the model, stores no null, shows the defaults', async () => {
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(ar1Arb, async (g) => {
                await withWorld(async (w) => {
                    const doc = bookWith(g.rows as never, g.cols as never);
                    const h = w.univer(doc);
                    const ed = w.editor(h);
                    const ws = sheet(h, 's1')!;
                    const defaults = { h: w.univer(bookWith({}, {})), };
                    const plain = sheet(defaults.h, 's1')!;
                    for (const [i, x] of g.patches.entries()) {
                        if (Object.keys(x.p).length === 0) continue;
                        const op = (x.axis === 'rows' ? { t: 'rows.set', sheet: 's1', rows: { [x.at]: x.p } } : { t: 'cols.set', sheet: 's1', cols: { [x.at]: x.p } }) as Op;
                        if (validateOp(op) !== null || precheck(ed.model, op) !== null) continue;
                        const r = attempt(() => ed.apply([op]));
                        holds(r.thrown === undefined, 'REQ-AD44', () => `patch ${i} ${opsText([op])} failed: ${r.thrown}`);
                    }
                    holds(replicated(normalizeBook(readBook(h))) === replicated(ed.model), 'REQ-AD44, REQ-AD52', () => 'Univer reads back other than the model');
                    const s = ed.model.sheets.get('s1')!;
                    for (const [what, data] of [['row', ws.getRowManager().getRowData()], ['column', ws.getColumnManager().getColumnData()]] as const) {
                        for (const [i, entry] of Object.entries(data as Record<string, Record<string, unknown>>)) {
                            for (const [k, v] of Object.entries(entry ?? {})) holds(v !== null, 'REQ-AD44', () => `${what} ${i} stores ${k} as null`);
                        }
                    }
                    for (let r = 0; r < 10; r++) {
                        if (s.rows.get(r)?.h === undefined && !s.rows.get(r)?.hd) holds(ws.getRowManager().getRowHeight(r) === plain.getRowManager().getRowHeight(r), 'REQ-AD44', () => `row ${r} has no height in the model and shows ${ws.getRowManager().getRowHeight(r)}`);
                    }
                    for (let c = 0; c < 6; c++) {
                        if (s.cols.get(c)?.w === undefined && !s.cols.get(c)?.hd) holds(ws.getColumnManager().getColumnWidth(c) === plain.getColumnManager().getColumnWidth(c), 'REQ-AD44', () => `column ${c} has no width in the model and shows ${ws.getColumnManager().getColumnWidth(c)}`);
                    }
                    holds(ed.flush().length === 0, 'REQ-AD52', () => 'the replica sent something back');
                });
            }),
        );
    });
});

// ---- AR2 ---------------------------------------------------------------------------------------------------------------

const contentArb = fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), fc.constantFrom('a', 'b', 1)), { maxLength: 3 });
const ar2Arb = fc.record({
    diverge: fc.constantFrom('removed', 'inserted', 'none'),
    held: contentArb,
    sent: contentArb,
    same: fc.boolean(),
    op: fc.constantFrom('cells.set', 'rows.set', 'cols.set', 'sheet.set', 'merges.add', 'rows.insert', 'cols.remove', 'sheet.insert'),
});

const cellDataOf = (cells: ReadonlyArray<readonly [number, number, string | number]>) => {
    const d: Record<number, Record<number, unknown>> = {};
    for (const [r, c, v] of cells) (d[r] ??= {})[c] = typeof v === 'number' ? { v, t: 2 } : { v, t: 1 };
    return d;
};

describe('adcap apply-readback: a sheet only one side has, or held with other content, is reported, never skipped [04 REQ-AD48, REQ-AD53]', () => {
    it('AR2: Univer made to differ behind the capture x remote operations on that sheet', async () => {
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(ar2Arb, async (g) => {
                await withWorld(async (w) => {
                    const b = emptyBook();
                    b.props.name = 'Book';
                    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 6, columnCount: 4 } as never));
                    b.sheets.set('s2', extractSheet({ name: 'S2', rowCount: 6, columnCount: 4, cellData: { 0: { 0: { v: 'x', t: 1 } } } } as never));
                    b.order.push('s1', 's2');
                    const h = w.univer(normalizeBook(b));
                    const ed = w.editor(h);
                    const sent = g.same ? g.held : g.sent;
                    // the adapters' own quiet writes: capture does not see them (REQ-AD167 refuses any other while muted)
                    if (g.diverge === 'removed') ed.capture.quietly(() => run(h, 'sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's2', subUnitName: 'S2' }, {}));
                    if (g.diverge === 'inserted') ed.capture.quietly(() => run(h, 'sheet.mutation.insert-sheet', { unitId: 'wb', index: 2, sheet: mergeWorksheetSnapshotWithDefault({ id: 'n1', name: 'N', rowCount: 4, columnCount: 4, cellData: cellDataOf(g.held) } as never) }, {}));
                    const target = g.op === 'sheet.insert' ? 'n1' : 's2';
                    const op: Op = g.op === 'cells.set' ? { t: 'cells.set', sheet: target, cells: { 1: { 1: { c: { v: 5, t: 2 } } } } }
                        : g.op === 'rows.set' ? { t: 'rows.set', sheet: target, rows: { 1: { h: 40 } } }
                        : g.op === 'cols.set' ? { t: 'cols.set', sheet: target, cols: { 1: { w: 99 } } }
                        : g.op === 'sheet.set' ? { t: 'sheet.set', sheet: target, props: { tabColor: '#ff0000' } }
                        : g.op === 'merges.add' ? { t: 'merges.add', sheet: target, rects: [{ r0: 2, c0: 0, r1: 3, c1: 1 }] }
                        : g.op === 'rows.insert' ? { t: 'rows.insert', sheet: target, at: 1, n: 1 }
                        : g.op === 'cols.remove' ? { t: 'cols.remove', sheet: target, at: 1, n: 1 }
                        : { t: 'sheet.insert', sheet: 'n1', index: 2, raw: sheetToRaw(extractSheet({ name: 'N', rowCount: 4, columnCount: 4, cellData: cellDataOf(sent) } as never), 'n1') } as Op;
                    if (validateOp(op) !== null || precheck(ed.model, op) !== null) return;
                    const before = cloneBook(ed.model);
                    const r = attempt(() => ed.apply([op]));
                    const univerHas = sheet(h, target) !== undefined;
                    const after = cloneBook(before);
                    applyOp(after, op);
                    const modelHas = after.sheets.has(target);
                    const mismatch = r.thrown?.startsWith('apply-mismatch') === true;
                    if (op.t === 'sheet.insert' && g.diverge === 'inserted') {
                        // the comparison of the sheet Univer holds with the model's
                        const differs = show(cellDataOf(g.held)) !== show(cellDataOf(sent));
                        if (differs) holds(mismatch && r.thrown!.includes('sheet n1'), 'REQ-AD48', () => `a sheet.insert of n1, which Univer holds with other content, gave ${r.thrown ?? 'no failure'} (the insertion's own comparison names the sheet)`);
                        else holds(r.thrown === undefined, 'REQ-AD48', () => `sheet.insert of n1, which Univer holds with the same content, failed: ${r.thrown}`);
                    } else if (op.t !== 'sheet.insert' && univerHas !== modelHas) {
                        holds(mismatch && r.thrown!.includes(`sheet ${target} exists in`), 'REQ-AD53', () => `${opsText([op])} on a sheet ${modelHas ? 'the model' : 'Univer'} alone has gave ${r.thrown ?? 'no failure'} (REQ-AD53's report names the sheet and the side)`);
                    } else if (g.diverge === 'none') {
                        holds(r.thrown === undefined, 'REQ-AD53', () => `${opsText([op])} failed: ${r.thrown}`);
                    } else {
                        // Univer holds a sheet list the model does not: the apply may go through only to a Univer that reads back the model
                        holds(r.thrown === undefined || mismatch, 'REQ-AD53', () => `${opsText([op])} failed otherwise than by apply-mismatch: ${r.thrown}`);
                    }
                    if (r.thrown === undefined) holds(replicated(normalizeBook(readBook(h))) === replicated(ed.model), 'REQ-AD48, REQ-AD53', () => `after ${opsText([op])} Univer reads back other than the model`);
                });
            }),
        );
    });
});

// ---- AR3 ---------------------------------------------------------------------------------------------------------------

const UNTYPED: unknown[] = ['12', 'TRUE', '0012', true, 12, 'abc', '1e3', 'false'];
const ar3Arb = fc.record({
    cells: fc.array(fc.tuple(fc.constantFrom(...UNTYPED), fc.boolean()), { minLength: 1, maxLength: 6 }),
    how: fc.constantFrom('attached', 'loaded'),
    writes: fc.array(fc.record({ at: fc.nat(), s: fc.option(fc.constantFrom({ bl: 1 }, { it: 1 }, { bg: { rgb: '#ff0000' } }), { nil: undefined }), x: fc.option(fc.record({ k: fc.integer({ min: 0, max: 9 }) }), { nil: undefined }) }), { minLength: 1, maxLength: 4 }),
});

describe('adcap apply-readback: a remote write that leaves the value alone restates the model\'s value and type [04 REQ-AD41, REQ-AD69]', () => {
    it('AR3: values Univer holds without a type x style and custom writes x attached or loaded replica', async () => {
        await checkAsync(
            SEED + 2,
            300,
            fc.asyncProperty(ar3Arb, async (g) => {
                await withWorld(async (w) => {
                    const row: Record<number, unknown> = {};
                    g.cells.forEach(([v, typed], i) => (row[i] = typed ? { v, t: typeof v === 'number' ? 2 : typeof v === 'boolean' ? 3 : 1 } : { v }));
                    const raw = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {}, sheets: { s1: { id: 's1', name: 'S1', rowCount: 4, columnCount: 8, cellData: { 0: row } } } };
                    const replica = w.univerOf(raw);
                    const target = normalizeBook(readBook(replica));
                    const red = w.editor(replica);
                    if (g.how === 'loaded') {
                        const was = sheet(replica, 's1');
                        const l = attempt(() => red.load(target));
                        holds(l.thrown === undefined, 'REQ-AD69', () => `load threw ${l.thrown}`);
                        const ws = sheet(replica, 's1')!;
                        // raw forms the model reads alike are brought to the model in place, not by replacing the sheet
                        holds(ws === was, 'REQ-AD69, REQ-AD76', () => `the load replaced the sheet holding ${show(row)}`);
                        for (let i = 0; i < g.cells.length; i++) {
                            const want = target.sheets.get('s1')!.cells.get(0)?.get(i)?.c?.t;
                            holds(ws.getCellRaw(0, i)?.t === want, 'REQ-AD69, REQ-AD41', () => `after the load cell ${i} holds type ${String(ws.getCellRaw(0, i)?.t)}, the model ${String(want)}`);
                        }
                    }
                    for (const [i, x] of g.writes.entries()) {
                        if (x.s === undefined && x.x === undefined) continue;
                        const c = x.at % g.cells.length;
                        const patch: Record<string, unknown> = {};
                        if (x.s) patch.s = x.s;
                        if (x.x) patch.x = x.x;
                        const op = { t: 'cells.set', sheet: 's1', cells: { 0: { [c]: patch } } } as Op;
                        if (validateOp(op) !== null || precheck(red.model, op) !== null) continue;
                        const r = attempt(() => red.apply([op]));
                        holds(r.thrown === undefined, 'REQ-AD41', () => `write ${i} ${opsText([op])} on ${show(row[c])} (${g.how}) failed: ${r.thrown}`);
                    }
                    holds(replicated(normalizeBook(readBook(replica))) === replicated(red.model), 'REQ-AD41', () => 'the replica reads back other than its model');
                    const ws = sheet(replica, 's1')!;
                    for (let i = 0; i < g.cells.length; i++) {
                        const m = red.model.sheets.get('s1')!.cells.get(0)?.get(i)?.c;
                        const u = ws.getCellRaw(0, i);
                        if (!m) continue;
                        const touched = g.writes.some((x) => x.at % g.cells.length === i && (x.s !== undefined || x.x !== undefined));
                        if (touched || g.how === 'loaded') holds(Object.is(u?.v, m.v) && u?.t === m.t, 'REQ-AD41', () => `cell ${i} holds ${show({ v: u?.v, t: u?.t })}, the model ${show(m)}`);
                    }
                    const fresh = w.univer(red.model);
                    const d = viewDiff(viewOf(replica), viewOf(fresh));
                    holds(d.length === 0, 'REQ-AD41', () => `the replica shows other than a Univer made from the model: ${show(d)}`);
                    holds(red.flush().length === 0, 'REQ-AD41', () => 'the replica sent something back');
                });
            }),
        );
    });
});

// ---- AR4 ---------------------------------------------------------------------------------------------------------------

const ar4Arb = fc.record({
    cells: fc.array(fc.record({ custom: fc.option(fc.record({ k: fc.integer({ min: 0, max: 9 }) }), { nil: undefined }), blank: fc.boolean() }), { minLength: 1, maxLength: 4 }),
    write: fc.constantFrom('style', 'custom', 'empty-text'),
    from: fc.nat(),
    span: fc.integer({ min: 1, max: 4 }),
    result: fc.constantFrom('after-flush', 'before-write'),
});

describe('adcap apply-readback: the engine\'s blank under a local write that carries no value is no edit [04 REQ-AD198, REQ-AD80]', () => {
    it('AR4: blanks put on plain cells x a style or custom write over them x the result after: no value nobody wrote is handed out', async () => {
        await checkAsync(
            SEED + 3,
            300,
            fc.asyncProperty(ar4Arb, async (g) => {
                await withWorld(async (w) => {
                    const row: Record<number, unknown> = { 0: { f: '=SEQUENCE(2,2)' } };
                    g.cells.forEach((c, i) => (row[i + 1] = c.custom ? { custom: c.custom } : {}));
                    const raw = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {}, sheets: { s1: { id: 's1', name: 'S1', rowCount: 6, columnCount: 8, cellData: { 0: row } } } };
                    const h: Headless = w.univerOf(raw);
                    const ed = w.editor(h);
                    const ws = sheet(h, 's1')!;
                    // the engine's two steps, by hand (ASM-AD21): a blank on the cell object, its result written later
                    const results: Array<() => unknown> = [];
                    g.cells.forEach((c, i) => {
                        if (!c.blank) return;
                        let cell = ws.getCellMatrix().getValue(0, i + 1) as Record<string, unknown> | undefined;
                        if (!cell) {
                            ws.getCellMatrix().setValue(0, i + 1, {});
                            cell = ws.getCellMatrix().getValue(0, i + 1) as Record<string, unknown>;
                        }
                        cell.v = '';
                        const write = { ...cell };
                        results.push(() => h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { [i + 1]: write } } }, { onlyLocal: true, applyFormulaCalculationResult: true }));
                    });
                    const c0 = 1 + (g.from % g.cells.length);
                    const c1 = Math.min(g.cells.length, c0 + g.span - 1);
                    const value: Record<number, unknown> = {};
                    for (let c = c0; c <= c1; c++) value[c] = g.write === 'style' ? { s: { bl: 1 } } : g.write === 'custom' ? { custom: { k: 42 } } : { v: '' };
                    if (g.result === 'before-write') for (const r of results) r();
                    const ok = await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: c0, endColumn: c1 }, value: { 0: value } });
                    holds(ok === true, 'generator', () => 'the local write was refused');
                    const ops = ed.flush();
                    if (g.result === 'after-flush') for (const r of results) r();
                    ops.push(...ed.flush());
                    for (const op of ops) {
                        if (op.t !== 'cells.set') continue;
                        for (const [, cols] of Object.entries(op.cells)) {
                            for (const [ck, patch] of Object.entries(cols as Record<string, { c?: { v?: unknown; t?: unknown } | null }>)) {
                                const c = patch.c;
                                if (g.write === 'empty-text' && Number(ck) >= c0 && Number(ck) <= c1) {
                                    holds(c !== undefined && c !== null && c.v === '' && c.t === 1, 'REQ-AD198', () => `the user's empty text at ${ck} was sent as ${show(patch)}`);
                                } else {
                                    holds(c === undefined || c === null || c.v !== '', 'REQ-AD198, REQ-AD80', () => `an empty value nobody wrote was handed out at ${ck}: ${show(patch)} (${opsText(ops)})`);
                                }
                            }
                        }
                    }
                    holds(replicated(normalizeBook(readBook(h))) === replicated(ed.model), 'REQ-AD198', () => 'Univer does not hold the model');
                    if (g.write !== 'empty-text') {
                        for (let c = c0; c <= c1; c++) {
                            const v = (ws.getCellMatrix().getValue(0, c) as { v?: unknown } | undefined)?.v;
                            holds(v === undefined || v === null, 'REQ-AD198', () => `cell ${c} holds the value ${show(v)} after a write that carried none`);
                        }
                    }
                });
            }),
        );
    });
});
