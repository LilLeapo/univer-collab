/**
 * Batch "adapters-capture", family command-executor (R14A-A1, R15A-A1): the command executing a mutation is the command
 * whose handler runs it synchronously, and only that; the adapters follow it themselves, set the `trigger` right where
 * the formula plugin reads it, and take their wrappers out again.
 *
 * - EX1 (04 REQ-AD158, REQ-AD159, REQ-AD171): generated programs of registered commands, operations and mutations on a
 *   Univer's command service followed by `watchExecution`: nested calls by `syncExecuteCommand` and `executeCommand`,
 *   handlers that await (what they execute after the await), throw after their work, calls cut short by a
 *   before-listener that throws, calls made in before-listeners and in `onCommandExecuted` listeners, and the formula
 *   plugin's case (a mutation executed `onlyLocal` from another mutation's before-listener); some of the four commands
 *   whose `trigger` the plugin reads cut short first (so Univer's own stack keeps them). For every mutation whose
 *   handler ran, `executorOf` is the reference's: walking out from the mutation, through operations' handlers, the
 *   first command whose handler runs; none when anything else comes first (a mutation's handler, any listener, an
 *   await); the plugin's case is the outer mutation's executor. One executor per call (two calls of a command are
 *   two). No mutation stays "unexecuted" once everything returned. No mutation carries a `trigger` the plugin reads
 *   when no such command executes it.
 * - EX2 (04 REQ-AD158, LIM-AD50 as written in 04): `watchExecution` on a command service that does not keep what is put
 *   on it (a proxy that drops writes) follows nothing and says so (undefined); on Univer's own it puts its wrappers on
 *   the instance, and `off` leaves the instance's own keys as they were.
 * - EX3 (04 REQ-AD158, REQ-AD101, REQ-AD65, REQ-AD167, REQ-AD139): an editor after generated commands cut short (a
 *   before-listener throws, the handler throws, an `executeCommand` still awaiting): an application's rename mutation
 *   executed alone onto a taken or unreadable name is executed (no command executes it) and repaired, the flush is
 *   valid and a replica shows the same names; while the replica applies the flush, a host's listener reacting to the
 *   replica's write executes a mutation of its own, which is refused (the replica holds the model, nothing of the
 *   host's write); disposing an editor leaves the command service's own keys as they were before it.
 */
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, emptyBook, extractSheet, foldName, normalizeBook, type Book, type Op } from '@univer-collab/ot';
import { CommandType, type ICommandService } from '@univerjs/core';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { watchExecution, type Executor } from '../../src/univer/executing';
import { readBook, UniverEditor } from '../../src/index';
import { attempt, opsText, replay, replicated, workbook, withWorld } from './adcap-world';

const SEED = propsSeed(20271571);
/**
 * The four commands whose mutations' `trigger` the formula plugin reads (04 ASM-AD110), written out here rather than
 * taken from the code under test.
 */
const PLUGIN_READS: readonly string[] = ['sheet.command.set-style', 'sheet.command.set-border', 'sheet.command.clear-selection-format', 'sheet.command.set-range-custom-metadata'];
const KEYS = ['_attachMutationTrigger', '_syncExecute', '_execute', 'syncExecuteCommand', 'executeCommand'];
const ownKeys = (o: object) => KEYS.filter((k) => Object.prototype.hasOwnProperty.call(o, k));

interface Node {
    kind: 'C' | 'O' | 'M';
    entry: 'sync' | 'async';
    asyncHandler: boolean;
    throwAfter: boolean;
    cancel: boolean;
    local: boolean;
    children: Node[];
    late: Node[];
    before?: Node;
    after?: Node;
}

const leafArb = fc.record({ kind: fc.constantFrom('C' as const, 'O' as const, 'M' as const, 'M' as const), entry: fc.constantFrom('sync' as const, 'async' as const), local: fc.boolean() });
const flagsArb = fc.record({
    kind: fc.constantFrom('C' as const, 'C' as const, 'O' as const, 'M' as const),
    entry: fc.constantFrom('sync' as const, 'async' as const),
    asyncHandler: fc.boolean(),
    throwAfter: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
    cancel: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
    local: fc.boolean(),
});

const nodeArb: fc.Memo<Node> = fc.memo((n) => {
    if (n <= 1) {
        return leafArb.map((l) => ({ kind: l.kind, entry: l.entry, asyncHandler: false, throwAfter: false, cancel: false, local: l.local, children: [], late: [] }));
    }
    return fc.record({
        f: flagsArb,
        children: fc.array(nodeArb(n - 1), { maxLength: 3 }),
        late: fc.array(nodeArb(n - 1), { maxLength: 2 }),
        before: fc.option(nodeArb(n - 1), { nil: undefined, freq: 3 }),
        after: fc.option(nodeArb(n - 1), { nil: undefined, freq: 3 }),
    }).map(({ f, children, late, before, after }): Node => {
        const asyncHandler = f.kind === 'C' && f.asyncHandler;
        const node: Node = { kind: f.kind, entry: asyncHandler ? 'async' : f.entry, asyncHandler, throwAfter: f.throwAfter, cancel: f.cancel, local: f.local, children, late: asyncHandler ? late : [], before, after };
        // what a mutation's before-listener runs: one mutation (the formula plugin's shape when it is onlyLocal)
        if (node.kind === 'M' && before) node.before = { kind: 'M', entry: 'sync', asyncHandler: false, throwAfter: false, cancel: false, local: before.local, children: [], late: [] };
        return node;
    });
});

const ex1Arb = fc.record({
    program: fc.array(nodeArb(4), { minLength: 1, maxLength: 4 }),
    cut: fc.subarray([...PLUGIN_READS]),
    cutBy: fc.constantFrom('sync', 'async'),
});

const TYPE = { C: CommandType.COMMAND, O: CommandType.OPERATION, M: CommandType.MUTATION } as const;

/** Count of nodes, to number their registered ids. */
function* nodes(n: Node): Generator<Node> {
    yield n;
    for (const c of [...n.children, ...n.late]) yield* nodes(c);
    if (n.before) yield* nodes(n.before);
    if (n.after) yield* nodes(n.after);
}

describe('adcap command-executor: the executor of a mutation is the command whose handler runs it [04 REQ-AD158, REQ-AD159, REQ-AD171]', () => {
    it('EX1: generated programs of nested commands, operations, mutations, listeners, awaits, throws and calls cut short', async () => {
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(ex1Arb, async (g) => {
                await withWorld(async (w) => {
                    const h = w.univer(normalizeBook(emptyBook()));
                    const commands = h.commands as ICommandService;
                    // the plugin's ids cut short first: Univer's stack keeps them for good (ASM-AD109 of 04)
                    const cutter = commands.beforeCommandExecuted((info) => {
                        if (g.cut.includes(info.id)) throw new Error('cut short');
                    });
                    w.later(() => cutter.dispose());
                    for (const id of g.cut) {
                        if (!commands.hasCommand(id)) continue;
                        try {
                            const r = g.cutBy === 'sync' ? commands.syncExecuteCommand(id, {}) : commands.executeCommand(id, {});
                            if (r instanceof Promise) await r.catch(() => undefined);
                        } catch {
                            /* cut short */
                        }
                    }
                    const ex = watchExecution(commands, () => false);
                    holds(ex !== undefined, 'REQ-AD158', () => 'watchExecution follows nothing on Univer\'s own command service');
                    w.later(() => ex!.off());
                    // register every node of the program under an id of its own
                    const idOf = new Map<Node, string>();
                    let k = 0;
                    for (const top of g.program) for (const n of nodes(top)) idOf.set(n, `test.${n.kind === 'C' ? 'command' : n.kind === 'O' ? 'operation' : 'mutation'}.n${k++}`);
                    type Plan = { node: Node; no: number; ctx: number | undefined };
                    const plan = new Map<object, Plan>();
                    const callId = new Map<number, string>();
                    const ran = new Map<object, { ctx: number | undefined; trigger: unknown; no: number }>();
                    const pending: Promise<unknown>[] = [];
                    let calls = 0;
                    const run = (node: Node, ctx: number | undefined): void => {
                        const no = ++calls;
                        const params = { call: no };
                        plan.set(params, { node, no, ctx });
                        callId.set(no, idOf.get(node)!);
                        const options = node.local ? { onlyLocal: true } : undefined;
                        try {
                            const r = node.entry === 'sync' ? commands.syncExecuteCommand(idOf.get(node)!, params, options) : commands.executeCommand(idOf.get(node)!, params, options);
                            if (r instanceof Promise) pending.push(r.catch(() => undefined));
                        } catch {
                            /* thrown or cut short */
                        }
                    };
                    for (const [node, id] of idOf) {
                        const own = (params: unknown) => plan.get(params as object)!;
                        const inHandler = (p: Plan) => (node.kind === 'C' ? p.no : node.kind === 'O' ? p.ctx : undefined);
                        const handler = node.asyncHandler
                            ? async (_: unknown, params: unknown) => {
                                const p = own(params);
                                for (const c of node.children) run(c, inHandler(p));
                                await Promise.resolve();
                                for (const c of node.late) run(c, undefined);
                                if (node.throwAfter) throw new Error('handler throws');
                                return true;
                            }
                            : (_: unknown, params: unknown) => {
                                const p = own(params);
                                if (node.kind === 'M') ran.set(params as object, { ctx: p.ctx, trigger: (params as { trigger?: unknown }).trigger, no: p.no });
                                for (const c of node.children) run(c, inHandler(p));
                                if (node.throwAfter) throw new Error('handler throws');
                                return true;
                            };
                        const d = commands.registerCommand({ id, type: TYPE[node.kind], handler } as never);
                        w.later(() => d.dispose());
                    }
                    const b = commands.beforeCommandExecuted((info) => {
                        const p = plan.get(info.params as object);
                        if (!p) return;
                        if (p.node.before) run(p.node.before, p.node.kind === 'M' && p.node.before.local ? p.ctx : undefined);
                        if (p.node.cancel) throw new Error('cancelled');
                    });
                    const a = commands.onCommandExecuted((info) => {
                        const p = plan.get(info.params as object);
                        if (p?.node.after) run(p.node.after, undefined);
                    });
                    w.later(() => b.dispose());
                    w.later(() => a.dispose());
                    for (const top of g.program) run(top, undefined);
                    for (let turn = 0; pending.length > 0 && turn < 100; turn++) await Promise.all(pending.splice(0));
                    holds(pending.length === 0, 'generator', () => 'calls still pending');
                    const byCall = new Map<number, Executor>();
                    const callOf = new Map<Executor, number>();
                    for (const [params, r] of ran) {
                        const got = ex!.executorOf(params);
                        if (r.ctx === undefined) {
                            holds(got === undefined, 'REQ-AD158, REQ-AD171', () => `mutation call ${r.no} (${callId.get(r.no)}) runs alone, executorOf gives ${got?.id}; program ${show(g.program, 1500)}`);
                        } else {
                            holds(got !== undefined && got.id === callId.get(r.ctx ?? -1), 'REQ-AD158', () => `mutation call ${r.no} (${callId.get(r.no)}) is executed by call ${r.ctx} (${callId.get(r.ctx ?? -1)}), executorOf gives ${got?.id}; program ${show(g.program, 1500)}`);
                            const seen = byCall.get(r.ctx);
                            holds(seen === undefined || seen === got, 'REQ-AD158', () => `two executors for call ${r.ctx}`);
                            byCall.set(r.ctx, got!);
                            const other = callOf.get(got!);
                            holds(other === undefined || other === r.ctx, 'REQ-AD158', () => `one executor for calls ${other} and ${r.ctx} of ${got!.id}`);
                            callOf.set(got!, r.ctx);
                        }
                        holds(!PLUGIN_READS.includes(r.trigger as string), 'REQ-AD159', () => `mutation call ${r.no} carries trigger ${show(r.trigger)}, which no command executing it has (cut short: ${show(g.cut)})`);
                    }
                    for (const params of plan.keys()) holds(!ex!.unexecuted(params), 'REQ-AD158', () => `call ${show(params)} is still unexecuted after everything returned`);
                });
            }),
        );
    });
});

// ---- EX2 ---------------------------------------------------------------------------------------------------------------

describe('adcap command-executor: the wrappers are put where they hold, and taken out again [04 REQ-AD158, REQ-AD139]', () => {
    it('EX2: a service that drops what is put on it is not followed; Univer\'s own gets its keys back after off', async () => {
        await checkAsync(
            SEED + 1,
            100,
            fc.asyncProperty(fc.subarray(KEYS, { minLength: 1 }), fc.integer({ min: 1, max: 3 }), async (dropped, times) => {
                await withWorld(async (w) => {
                    const h = w.univer(normalizeBook(emptyBook()));
                    const target = h.commands as unknown as Record<string, unknown>;
                    // a host's service: reads its target's methods, drops writes of some of them (LIM-AD50 of 04)
                    const proxy = new Proxy(target, {
                        set: (t, key, value) => {
                            if (typeof key === 'string' && dropped.includes(key)) return true;
                            return Reflect.set(t, key, value);
                        },
                        deleteProperty: (t, key) => Reflect.deleteProperty(t, key),
                    });
                    const before = ownKeys(target);
                    const ex = watchExecution(proxy as unknown as ICommandService, () => false);
                    holds(ex === undefined, 'REQ-AD158', () => `a service that drops ${show(dropped)} was taken as followed`);
                    holds(show(ownKeys(target)) === show(before), 'REQ-AD158', () => `the refused attempt left own keys ${show(ownKeys(target))} (before ${show(before)})`);
                    for (let i = 0; i < times; i++) {
                        const own = watchExecution(h.commands as ICommandService, () => false);
                        holds(own !== undefined, 'REQ-AD158', () => 'Univer\'s own service is not followed');
                        own!.off();
                        holds(show(ownKeys(target)) === show(before), 'REQ-AD139', () => `after off the service has own keys ${show(ownKeys(target))} (before ${show(before)})`);
                    }
                    holds(h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: workbook(h).getSheets()[0]!.getSheetId(), cellValue: { 0: { 0: { v: 1, t: 2 } } } }) === true, 'REQ-AD139', () => 'the service works no more');
                });
            }),
        );
    });
});

// ---- EX3 ---------------------------------------------------------------------------------------------------------------

function twoSheets(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Alpha', rowCount: 8, columnCount: 5, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
    b.sheets.set('s2', extractSheet({ name: 'Beta', rowCount: 8, columnCount: 5 } as never));
    b.order.push('s1', 's2');
    return normalizeBook(b);
}

const ex3Arb = fc.record({
    cuts: fc.array(fc.constantFrom('before-throws', 'handler-throws', 'awaiting'), { maxLength: 3 }),
    cutBy: fc.constantFrom('sync', 'async'),
    rename: fc.constantFrom('Alpha', 'ALPHA', '', 'x'.repeat(256), 'Gamma'),
    write: fc.tuple(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 0, max: 4 }), fc.constantFrom('a', 'b', 3)),
    host: fc.tuple(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 0, max: 4 })),
});

describe('adcap command-executor: after commands cut short, a mutation executed alone is nobody\'s; host writes during apply are refused; dispose takes the wrappers out [04 REQ-AD158, REQ-AD101, REQ-AD65, REQ-AD167, REQ-AD139]', () => {
    it('EX3: cut-short commands x a lone rename onto a taken or unreadable name x a host\'s write while the replica applies x dispose', async () => {
        await checkAsync(
            SEED + 2,
            250,
            fc.asyncProperty(ex3Arb, async (g) => {
                await withWorld(async (w) => {
                    const doc = twoSheets();
                    const a = w.univer(doc);
                    const b = w.univer(doc);
                    const keysA = ownKeys(a.commands as object);
                    const ea = new UniverEditor(a, { undo: 'never' });
                    const eb = w.editor(b);
                    let disposed = false;
                    w.later(() => {
                        if (!disposed) ea.dispose();
                    });
                    // commands cut short, Univer's stack keeps them (or the awaiting one, until it settles)
                    let release: () => void = () => undefined;
                    const gate = new Promise<void>((r) => (release = r));
                    const reg = [
                        a.commands.registerCommand({ id: 'test.command.before-throws', type: CommandType.COMMAND, handler: () => true }),
                        a.commands.registerCommand({ id: 'test.command.handler-throws', type: CommandType.COMMAND, handler: () => { throw new Error('handler throws'); } }),
                        a.commands.registerCommand({ id: 'test.command.awaiting', type: CommandType.COMMAND, handler: async () => { await gate; return true; } }),
                        a.commands.beforeCommandExecuted((info) => {
                            if (info.id === 'test.command.before-throws') throw new Error('cancelled');
                        }),
                    ];
                    w.later(() => {
                        release();
                        for (const d of reg) d.dispose();
                    });
                    const pending: Promise<unknown>[] = [];
                    for (const c of g.cuts) {
                        const id = `test.command.${c}`;
                        try {
                            const r = c === 'awaiting' || g.cutBy === 'async' ? a.commands.executeCommand(id, {}) : a.commands.syncExecuteCommand(id, {});
                            if (r instanceof Promise) pending.push(r.catch(() => undefined));
                        } catch {
                            /* cut short */
                        }
                    }
                    // an application's own write and rename, each executed alone
                    a.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { [g.write[0]]: { [g.write[1]]: typeof g.write[2] === 'number' ? { v: g.write[2], t: 2 } : { v: g.write[2], t: 1 } } } });
                    const renamed = attempt(() => a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: 's2', name: g.rename }));
                    holds(renamed.value === true, 'REQ-AD158, REQ-AD101', () => `a rename executed alone onto ${show(g.rename.slice(0, 20))} after ${show(g.cuts)} was refused: ${renamed.thrown ?? String(renamed.value)}`);
                    const before = cloneBook(eb.model);
                    const fl = attempt(() => ea.flush());
                    holds(fl.thrown === undefined, 'REQ-AD65', () => `the flush threw ${fl.thrown}`);
                    const ops: Op[] = fl.value!;
                    const rp = replay(before, ops);
                    holds(rp.refused === undefined, 'REQ-AD65', () => `${rp.refused}`);
                    const names = workbook(a).getSheets().map((s) => s.getName());
                    holds(new Set(names.map(foldName)).size === names.length && names.every((n) => n.length >= 1 && n.length <= 255), 'REQ-AD65', () => `the author's names ${show(names)}`);
                    holds(replicated(ea.model) === replicated(normalizeBook(readBook(a))), 'REQ-AD65', () => 'the author\'s model is not what Univer reads');
                    // the replica applies; a host's listener reacts to its first written mutation with a write of its own
                    let fired = 0;
                    let hostResult: unknown;
                    const sub = b.commands.onCommandExecuted((info) => {
                        if (fired > 0 || !info.id.startsWith('sheet.mutation.')) return;
                        fired++;
                        hostResult = attempt(() => b.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { [g.host[0]]: { [g.host[1]]: { v: 'host', t: 1 } } } }));
                    });
                    w.later(() => sub.dispose());
                    const applied = attempt(() => eb.apply(ops));
                    sub.dispose();
                    holds(applied.thrown === undefined, 'REQ-AD167', () => `the replica's apply failed: ${applied.thrown} (host write ${show(hostResult)})`);
                    holds(workbook(b).getSheetBySheetId('s1')!.getCellRaw(g.host[0], g.host[1])?.v !== 'host', 'REQ-AD167', () => `the host's write during apply stayed in the replica's Univer (${show(hostResult)})`);
                    holds(replicated(normalizeBook(readBook(b))) === replicated(eb.model), 'REQ-AD167', () => 'the replica does not hold its model after the apply');
                    holds(show(workbook(b).getSheets().map((s) => s.getName())) === show(names), 'REQ-AD65', () => 'replica and author show different names');
                    release();
                    for (let turn = 0; pending.length > 0 && turn < 20; turn++) await Promise.all(pending.splice(0));
                    ea.dispose();
                    disposed = true;
                    holds(show(ownKeys(a.commands as object)) === show(keysA), 'REQ-AD139', () => `after the editor's end the command service has own keys ${show(ownKeys(a.commands as object))} (before ${show(keysA)})`);
                });
            }),
        );
    });
});
