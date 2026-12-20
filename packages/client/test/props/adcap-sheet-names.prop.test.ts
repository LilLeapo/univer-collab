/**
 * Batch "adapters-capture", families rename-cycle and sheet-name-rule (R2A-1, R2A-own2, R4A-B1): the names Univer's
 * sheets have and the names the model gives them are one list, unique without regard to case, and capture reaches it
 * through valid operations.
 *
 * - SN1 (04 REQ-AD24, REQ-AD65, REQ-AD101; 02 INV-M4): a workbook of 2 to 4 sheets, generated local actions (renames
 *   by mutation onto any name of a pool: taken names, other case, cycles and swaps, the empty name, 256 characters, a
 *   number; rotations of 2 to 4 sheets' names by mutation, through a free name, so that a flush finds the names going
 *   round (R2A-1); renames by command; copies, insertions, removals), flushes between them: every flush returns, its
 *   operations pass `validateOp`, `precheck` and `limitCheck` one after the other on the model before it and lead to
 *   the model `readBook` gives; Univer's names are then strings of 1 to 255 characters, unique by `foldName`, the
 *   model's names; a replica applying the operations shows the same names; a second flush sends nothing. And the
 *   order of REQ-AD24 (b, c): an inserted sheet is sent under its own name exactly when no sheet of the model holds
 *   that name after the renames into free names (a reference of step b: renames whose target is free, repeated).
 * - SN2 (04 REQ-AD65, REQ-AD76; 02 INV-M4): a snapshot whose sheets share names (equal or in other case) or have names
 *   the model reads otherwise, loaded into a Univer: Univer then reads back the state, the flush sends nothing, and a
 *   local rename beside them is sent as one `sheet.set`.
 */
import type { Book, JsonObject, Op } from '@univer-collab/ot';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, emptyBook, extractBook, extractSheet, foldName, normalizeBook } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { CopySheetCommand, InsertSheetCommand, RemoveSheetCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import type { Headless } from '../../../testkit/src/headless';
import { readBook } from '../../src/index';
import { attempt, opsText, replay, replicated, workbook, withWorld } from './adcap-world';

const SEED = propsSeed(20271531);
const LONG = 'L'.repeat(255);
const POOL: unknown[] = ['A', 'B', 'C', 'a', 'b', 'Z', 'Q', 'Data', 'DATA', 'data', 'Sheet1', 'sheet1', 'Sheet2', 'X', 'Σa', 'σa', 'ςa', LONG, '', 'x'.repeat(256), 5];

const names = (h: Headless) => workbook(h).getSheets().map((s) => s.getName() as unknown);
const ids = (h: Headless) => workbook(h).getSheets().map((s) => s.getSheetId());

const actionArb = fc.oneof(
    { weight: 5, arbitrary: fc.record({ t: fc.constant('rename-mutation' as const), sheet: fc.nat(), name: fc.constantFrom(...POOL) }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('rename-command' as const), sheet: fc.nat(), name: fc.constantFrom(...POOL) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('copy' as const), sheet: fc.nat() }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('insert-mutation' as const), name: fc.constantFrom(...POOL) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('insert' as const), name: fc.option(fc.constantFrom(...POOL.filter((n) => typeof n === 'string' && n.length > 0 && n.length <= 255)), { nil: undefined }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('remove' as const), sheet: fc.nat() }) },
    { weight: 2, arbitrary: fc.constant({ t: 'flush' as const }) },
    /** names going round: k sheets from `first` on, each renamed by mutation to the next one's name, through a free name */
    { weight: 2, arbitrary: fc.record({ t: fc.constant('rotate' as const), first: fc.nat(), k: fc.integer({ min: 2, max: 4 }) }) },
);
const sn1Arb = fc.record({
    start: fc.uniqueArray(fc.constantFrom('A', 'B', 'C', 'Data', 'Sheet1', 'X', 'Σa', LONG), { minLength: 2, maxLength: 4, selector: (n) => foldName(n) }),
    actions: fc.array(actionArb, { minLength: 1, maxLength: 10 }),
    /** a flush after every action */
    each: fc.boolean(),
});

function bookOf(sheetNames: readonly string[]): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    sheetNames.forEach((n, i) => {
        b.sheets.set(`s${i + 1}`, extractSheet({ name: n, rowCount: 4, columnCount: 3, cellData: { 0: { 0: { v: i, t: 2 } } } } as never));
        b.order.push(`s${i + 1}`);
    });
    return normalizeBook(b);
}

/**
 * The sheets REQ-AD24 inserts under a parked name: after step (b) (renames of the model's sheets into names that are
 * free, repeated while one is), the sheet's Univer name is held by a sheet of the model, without regard to case.
 */
function parkedByReference(before: Book, h: Headless): Set<string> {
    const shadow = new Map<string, string>();
    for (const id of before.order) shadow.set(id, String(before.sheets.get(id)!.props.name));
    const now = new Map(workbook(h).getSheets().map((s) => [s.getSheetId(), String(s.getName())]));
    const holder = (name: string, id: string) => [...shadow].find(([other, n]) => other !== id && foldName(n) === foldName(name))?.[0];
    const pending = new Map([...shadow].filter(([id, n]) => now.has(id) && now.get(id) !== n).map(([id]) => [id, now.get(id)!]));
    for (;;) {
        const free = [...pending].find(([id, n]) => holder(n, id) === undefined);
        if (!free) break;
        shadow.set(free[0], free[1]);
        pending.delete(free[0]);
    }
    const out = new Set<string>();
    for (const [id, n] of now) if (!before.sheets.has(id) && holder(n, id) !== undefined) out.add(id);
    return out;
}

/** One flush of the author, checked against the replica's state; the replica applies it. */
function flushChecked(h: Headless, ea: { model: Book; flush(): Op[] }, eb: { model: Book; apply(ops: Op[]): unknown }, hb: Headless, when: string, single: boolean): void {
    // the state before the operations of this flush: the replica's, which has applied every earlier flush (the
    // author's model already holds operations captured as they came)
    const before = cloneBook(eb.model);
    const parked = parkedByReference(before, h);
    const r = attempt(() => ea.flush());
    holds(r.thrown === undefined, 'REQ-AD24, REQ-AD65', () => `${when}: the flush threw ${r.thrown}; names ${show(names(h))}`);
    const ops = r.value!;
    const rp = replay(before, ops);
    holds(rp.refused === undefined, 'REQ-AD24, INV-M4', () => `${when}: ${rp.refused}; all ${opsText(ops)}`);
    holds(replicated(rp.book!) === replicated(normalizeBook(readBook(h))), 'REQ-AD24', () => `${when}: the operations do not lead to Univer's state: ${opsText(ops)}`);
    holds(replicated(ea.model) === replicated(normalizeBook(readBook(h))), 'REQ-AD24, REQ-AD65', () => `${when}: the model is not what Univer reads; names ${show(names(h))}`);
    const ns = names(h);
    for (const n of ns) holds(typeof n === 'string' && n.length >= 1 && n.length <= 255, 'REQ-AD65', () => `${when}: Univer keeps the name ${show(n, 80)} the model reads otherwise`);
    holds(new Set(ns.map((n) => foldName(String(n)))).size === ns.length, 'REQ-AD65, INV-M4', () => `${when}: Univer's names are not unique by the fold: ${show(ns)}`);
    const model = ids(h).map((id) => ea.model.sheets.get(id)?.props.name);
    holds(model.every((n, i) => n === ns[i]), 'REQ-AD65', () => `${when}: Univer shows ${show(ns)}, the model has ${show(model)}`);
    // capture settles the sheet list at once on an insertion or removal and the names at the flush: the reference holds
    // for a flush whose actions are renames and one insertion last
    for (const op of single ? ops : []) {
        if (op.t !== 'sheet.insert') continue;
        const sent = (op.raw as JsonObject).name;
        const own = workbook(h).getSheetBySheetId(op.sheet)?.getName();
        if (own === undefined) continue;
        holds((sent === own) === !parked.has(op.sheet), 'REQ-AD24', () => `${when}: ${op.sheet} was inserted as ${show(sent)}, its name ${show(own)} is ${parked.has(op.sheet) ? '' : 'not '}held after the renames into free names (${opsText(ops)})`);
    }
    const applied = attempt(() => eb.apply(ops));
    holds(applied.thrown === undefined, 'REQ-AD24', () => `${when}: the replica failed: ${applied.thrown}`);
    holds(show(names(hb)) === show(names(h)), 'REQ-AD24, REQ-AD65', () => `${when}: replica ${show(names(hb))}, author ${show(names(h))}`);
    const again = ea.flush();
    holds(again.length === 0, 'REQ-AD24', () => `${when}: a second flush sent ${opsText(again)}`);
}

describe('adcap sheet-names: capture settles names through valid operations, Univer and model agree [04 REQ-AD24, REQ-AD65, REQ-AD101; 02 INV-M4]', () => {
    it('SN1: renames (cycles, swaps, taken names, other case, names the model reads otherwise), copies, insertions, removals', async () => {
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(sn1Arb, async (g) => {
                await withWorld(async (w) => {
                    const doc = bookOf(g.start);
                    const a = w.univer(doc);
                    const b = w.univer(doc);
                    const ea = w.editor(a);
                    const eb = w.editor(b);
                    let since: string[] = [];
                    let made = 0;
                    const single = () => since.length > 0 && ['copy', 'insert', 'insert-mutation'].includes(since[since.length - 1]!) && since.slice(0, -1).every((t) => t.startsWith('rename'));
                    for (const [i, act] of g.actions.entries()) {
                        const list = ids(a);
                        if (act.t !== 'flush') since.push(act.t);
                        const pick = (k: number) => list[k % list.length]!;
                        if (act.t === 'rename-mutation') a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: pick(act.sheet), name: act.name });
                        else if (act.t === 'rename-command') await attempt(() => a.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: pick(act.sheet), name: act.name })).value?.catch(() => undefined);
                        else if (act.t === 'copy') await a.commands.executeCommand(CopySheetCommand.id, { unitId: 'wb', subUnitId: pick(act.sheet) });
                        else if (act.t === 'insert-mutation') {
                            made++;
                            a.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: made % (list.length + 1), sheet: mergeWorksheetSnapshotWithDefault({ id: `n${made}`, name: act.name, rowCount: 4, columnCount: 3 } as never) });
                        } else if (act.t === 'rotate') {
                            const k = Math.min(act.k, list.length);
                            const sel = Array.from({ length: k }, (_, j) => list[(act.first + j) % list.length]!);
                            const old = sel.map((id) => workbook(a).getSheetBySheetId(id)!.getName());
                            const rename = (id: string, name: string) => a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: id, name });
                            rename(sel[0]!, 'Rotating');
                            for (let j = k - 1; j >= 1; j--) rename(sel[j]!, old[(j + 1) % k]!);
                            rename(sel[0]!, old[1]!);
                        } else if (act.t === 'insert') await a.commands.executeCommand(InsertSheetCommand.id, act.name === undefined ? { unitId: 'wb' } : { unitId: 'wb', sheet: { name: act.name } });
                        else if (act.t === 'remove') {
                            if (list.length > 1) await a.commands.executeCommand(RemoveSheetCommand.id, { unitId: 'wb', subUnitId: pick(act.sheet) });
                        } else {
                            flushChecked(a, ea, eb, b, `flush at action ${i}`, single());
                            since = [];
                        }
                        if (g.each && act.t !== 'flush') {
                            flushChecked(a, ea, eb, b, `flush after action ${i}`, single());
                            since = [];
                        }
                    }
                    flushChecked(a, ea, eb, b, 'last flush', single());
                });
            }),
        );
    });
});

// ---- SN2 ---------------------------------------------------------------------------------------------------------------

const sn2Arb = fc.record({
    sheets: fc.array(fc.constantFrom('x', 'X', 'Data', 'data', 'DATA', 'Sheet1', 'sheet1', '', LONG, 'y'.repeat(256), 7), { minLength: 2, maxLength: 5 }),
    rename: fc.nat(),
    to: fc.constantFrom('fresh', 'Fresh name'),
});

describe('adcap sheet-names: a snapshot with shared names or names the model reads otherwise loads exactly, and is not sent back as a repair [04 REQ-AD65, REQ-AD76; 02 INV-M4]', () => {
    it('SN2: load such a state, flush sends nothing, a local rename beside them is one sheet.set', async () => {
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(sn2Arb, async (g) => {
                await withWorld(async (w) => {
                    const sheetOrder = g.sheets.map((_, i) => `s${i + 1}`);
                    const raw: JsonObject = {
                        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder,
                        sheets: Object.fromEntries(g.sheets.map((n, i) => [`s${i + 1}`, { id: `s${i + 1}`, name: n, rowCount: 4, columnCount: 3 }])) as JsonObject,
                    };
                    const target = normalizeBook(extractBook(raw));
                    const tn = target.order.map((id) => foldName(String(target.sheets.get(id)!.props.name)));
                    holds(new Set(tn).size === tn.length, 'generator', () => `the model's names are not unique: ${show(tn)}`);
                    const h = w.univerOf({ id: 'wb', name: 'Base', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: ['b1'], sheets: { b1: { id: 'b1', name: 'Base', rowCount: 3, columnCount: 3 } } });
                    const ed = w.editor(h);
                    const r = attempt(() => ed.load(target));
                    holds(r.thrown === undefined, 'REQ-AD76', () => `load threw ${r.thrown}`);
                    holds(replicated(normalizeBook(readBook(h))) === replicated(target), 'REQ-AD76, INV-M4', () => `Univer reads back other than the state: ${show(names(h))} for ${show(g.sheets)}`);
                    const ops = ed.flush();
                    holds(ops.length === 0, 'REQ-AD65, REQ-AD76', () => `the load looked like a local edit: ${opsText(ops)}`);
                    const id = target.order[g.rename % target.order.length]!;
                    h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: id, name: g.to });
                    const next = ed.flush();
                    holds(next.length === 1 && next[0]!.t === 'sheet.set' && show(next[0]) === show({ t: 'sheet.set', sheet: id, props: { name: g.to } }), 'REQ-AD65', () => `a local rename was sent as ${opsText(next)}`);
                });
            }),
        );
    });
});
