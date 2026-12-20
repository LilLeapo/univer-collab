/**
 * Batch "adapters-capture", families freeze-sync and undo-policy (R2A-8, R2A-11): what a remote structure operation
 * leaves in a replica's Univer besides the rows and columns, its freeze line and its undo history.
 *
 * - RS1 (04 REQ-AD46, REQ-AD3, ASM-AD14): a sheet with a generated freeze line on replicas with `freezeSync` on and off;
 *   generated remote operations (row and column insertions and removals before, inside and after the frozen part,
 *   freeze changes), each valid on the model: every apply succeeds and leaves Univer's freeze equal to the model's,
 *   and Univer reads back the model.
 * - RS2 (04 REQ-AD54, REQ-AD57, REQ-AD58): an editor made with the constructor on a handle with or without Univer's undo
 *   service, with or without `clearUndo`, under each undo policy: it is refused exactly when it has no way to forget
 *   the history and the policy is not 'never'; otherwise, after local commands, a remote operation the policy names
 *   leaves no undo step, and an undo afterwards changes nothing the remote operation wrote.
 */
import type { Book, Op } from '@univer-collab/ot';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { emptyBook, extractSheet, normalizeBook, precheck, validateOp } from '@univer-collab/ot';
import { IUndoRedoService, UndoCommand } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { readBook, UniverEditor } from '../../src/index';
import { attempt, opsText, replicated, sheet, withWorld } from './adcap-world';

const SEED = propsSeed(20271541);

function bookOf(freeze: { xSplit: number; ySplit: number; startRow: number; startColumn: number } | undefined): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 12, columnCount: 8, ...(freeze ? { freeze } : {}), cellData: { 0: { 0: { v: 1, t: 2 } }, 5: { 3: { v: 'x', t: 1 } } } } as never));
    b.order.push('s1');
    return normalizeBook(b);
}

const freezeArb = fc.option(
    fc.record({ ySplit: fc.integer({ min: 0, max: 5 }), xSplit: fc.integer({ min: 0, max: 4 }) }).map(({ ySplit, xSplit }) => ({ ySplit, xSplit, startRow: ySplit ? ySplit : -1, startColumn: xSplit ? xSplit : -1 })),
    { nil: undefined },
);
const opArb = fc.oneof(
    { weight: 4, arbitrary: fc.record({ t: fc.constantFrom('rows.insert', 'rows.remove', 'cols.insert', 'cols.remove'), at: fc.integer({ min: 0, max: 9 }), n: fc.integer({ min: 1, max: 3 }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('freeze'), f: freezeArb }) },
);
const rs1Arb = fc.record({ freeze: freezeArb, ops: fc.array(opArb, { minLength: 1, maxLength: 6 }) });

const freezeOf = (h: Parameters<typeof sheet>[0]) => {
    const f = sheet(h, 's1')!.getConfig().freeze as { xSplit?: number; ySplit?: number; startRow?: number; startColumn?: number } | undefined;
    return { xSplit: f?.xSplit ?? 0, ySplit: f?.ySplit ?? 0, startRow: f?.startRow ?? -1, startColumn: f?.startColumn ?? -1 };
};
const modelFreeze = (b: Book) => {
    const f = b.sheets.get('s1')!.props.freeze as { xSplit?: number; ySplit?: number; startRow?: number; startColumn?: number } | undefined;
    return { xSplit: f?.xSplit ?? 0, ySplit: f?.ySplit ?? 0, startRow: f?.startRow ?? -1, startColumn: f?.startColumn ?? -1 };
};

describe('adcap remote-structure: a remote structure operation leaves the model\'s freeze in Univer, whatever freezeSync [04 REQ-AD46, REQ-AD3, ASM-AD14]', () => {
    it('RS1: freeze lines x row/column insertions and removals x freezeSync on and off', async () => {
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(rs1Arb, async (g) => {
                await withWorld(async (w) => {
                    const doc = bookOf(g.freeze);
                    const replicas = [w.univer(doc), w.univer(doc, { sheets: { freezeSync: false } })];
                    const eds = replicas.map((h) => w.editor(h));
                    let model = eds[0]!.model;
                    for (const [i, x] of g.ops.entries()) {
                        const op: Op = x.t === 'freeze'
                            ? { t: 'sheet.set', sheet: 's1', props: { freeze: (x as { f?: object }).f ?? { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 } } } as Op
                            : { t: x.t, sheet: 's1', at: (x as { at: number }).at, n: (x as { n: number }).n } as Op;
                        if (validateOp(op) !== null || precheck(model, op) !== null) continue;
                        for (const [k, h] of replicas.entries()) {
                            const r = attempt(() => eds[k]!.apply([op]));
                            holds(r.thrown === undefined, 'REQ-AD46', () => `op ${i} ${opsText([op])} on the replica with freezeSync ${k ? 'off' : 'on'} failed: ${r.thrown}`);
                            const mf = modelFreeze(eds[k]!.model);
                            const uf = freezeOf(h);
                            holds(show(uf) === show(mf), 'REQ-AD46, ASM-AD14', () => `after op ${i} ${opsText([op])} with freezeSync ${k ? 'off' : 'on'} Univer freezes ${show(uf)}, the model ${show(mf)}`);
                            holds(replicated(normalizeBook(readBook(h))) === replicated(eds[k]!.model), 'REQ-AD46', () => `after op ${i} with freezeSync ${k ? 'off' : 'on'} Univer reads back other than the model`);
                        }
                        model = eds[0]!.model;
                    }
                    for (const ed of eds) holds(ed.flush().length === 0, 'REQ-AD3', () => 'a replica sent something back');
                });
            }),
        );
    });
});

// ---- RS2 ---------------------------------------------------------------------------------------------------------------

const rs2Arb = fc.record({
    handle: fc.constantFrom('full', 'bare', 'bare+clearUndo', 'full+clearUndo'),
    policy: fc.constantFrom(undefined, 'structure', 'any', 'never'),
    local: fc.array(fc.tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 3 }), fc.constantFrom('mine', 'more', 7)), { minLength: 1, maxLength: 3 }),
    remote: fc.constantFrom('rows.insert', 'cols.insert', 'rows.remove', 'cells.set'),
    at: fc.integer({ min: 0, max: 4 }),
});

describe('adcap remote-structure: the undo policy does what it says however the editor is made [04 REQ-AD54, REQ-AD57, REQ-AD58]', () => {
    it('RS2: handles with and without the undo service and clearUndo x policies: refused exactly when it cannot forget, else no undo step survives the remote operation it names', async () => {
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(rs2Arb, async (g) => {
                await withWorld(async (w) => {
                    const doc = bookOf(undefined);
                    const h = w.univer(doc);
                    const undo = h.univer.__getInjector().get(IUndoRedoService);
                    const bare = g.handle.startsWith('bare');
                    const handle = bare ? { commands: h.commands, instances: h.instances, unitId: h.unitId } : h;
                    const opts: Record<string, unknown> = {};
                    if (g.policy !== undefined) opts.undo = g.policy;
                    if (g.handle.endsWith('+clearUndo')) opts.clearUndo = () => undo.clearUndoRedo(h.unitId);
                    const canForget = !bare || g.handle.endsWith('+clearUndo');
                    const made = attempt(() => new UniverEditor(handle as never, opts));
                    if (made.value) w.later(() => made.value!.dispose());
                    holds((made.thrown !== undefined) === (!canForget && g.policy !== 'never'), 'REQ-AD58, REQ-AD54', () => `handle ${g.handle}, policy ${String(g.policy)}: ${made.thrown ? `refused (${made.thrown})` : 'made'}`);
                    if (!made.value) return;
                    const ed = made.value;
                    for (const [r, c, v] of g.local) {
                        holds(await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: r, endRow: r, startColumn: c, endColumn: c }, value: { v } }) === true, 'generator', () => 'a local write was refused');
                    }
                    ed.flush();
                    holds(undo.getUndoRedoStatus('wb').undos > 0, 'generator', () => 'no undo step after the local writes');
                    const op: Op = g.remote === 'cells.set'
                        ? { t: 'cells.set', sheet: 's1', cells: { [g.at]: { 1: { c: { v: 'theirs', t: 1 } } } } }
                        : { t: g.remote, sheet: 's1', at: g.at, n: 2 } as Op;
                    ed.apply([op]);
                    const policy = g.policy ?? 'structure';
                    const named = policy === 'any' || (policy === 'structure' && op.t !== 'cells.set');
                    if (!named) return;
                    const undos = undo.getUndoRedoStatus('wb').undos;
                    holds(undos === 0, 'REQ-AD57, REQ-AD58', () => `policy ${policy}, handle ${g.handle}: ${undos} undo step(s) survive the remote ${op.t}`);
                    const before = replicated(normalizeBook(readBook(h)));
                    await attempt(() => h.commands.executeCommand(UndoCommand.id)).value?.catch(() => undefined);
                    holds(replicated(normalizeBook(readBook(h))) === before, 'REQ-AD57', () => `an undo after the remote ${op.t} changed the workbook`);
                });
            }),
        );
    });
});
