/**
 * Property tests of batch "adapters-capture", family host-contract: what the editor asks of its host (04 §4) and what it
 * keeps to when a generated host does what the spec allows or forbids.
 *
 * - HC1 (04 REQ-AD131, REQ-AD140, REQ-AD59, REQ-AD138): one Univer per document. A Univer of the editor's workbook and
 *   generated host behaviour: another unit (a workbook or a base) present at the attach, edits flushed or not, another
 *   unit coming with nothing else, from a host's subscriber of Univer's announcement registered before the editor that
 *   writes the editor's workbook at once, from a host listener of a generated write of a load (after a failed `apply`
 *   or not), or from a host's resource hook that the load unloads before it writes (04 REQ-AD84; with a loaded book
 *   that changes nothing, no write of the adapters follows the stop), the user's edit after it, a load tried while the
 *   other unit is there, then the other unit gone, a load a host listener makes fail (or not) and a load:
 *   the attach refuses (`shared-univer`) while another unit is there; at the stop every flush throws `shared-univer`,
 *   what was flushed and then handed over in `captured` replayed on the model of before gives what Univer held at the
 *   stop (nothing of the subscriber's write, nothing after it), the stable procedure is stopped and the runtime's place
 *   given up; a load stopped that way throws the stop and writes nothing after it; a load while the other unit is there
 *   executes nothing; once it is gone a load that fails gives the place it took back, and a load starts
 *   synchronisation again (the place taken, the procedure going, capture capturing, Univer as the model).
 * - HC2 (04 REQ-AD138, REQ-AD139, REQ-AD141, REQ-AD147): the runtime's place, as a state machine against a reference.
 *   Two Univers whose editors meet the runtime's check as a host's do and one shared on purpose (testkit), and generated
 *   sequences of attaches (`new`, `of`, one that fails after it took the place), ends (dispose, the workbook disposed,
 *   the Univer disposed), `onDirty` subscriptions and unsubscriptions, flushes, loads (and loads a host listener makes
 *   fail): each call's outcome, who holds the place (`holdsRuntime`) and whether each editor's procedure is stopped
 *   (parked) are the reference's after every step, and a probe editor attaches exactly when nobody holds the place.
 * - HC3 (04 REQ-AD147, REQ-AD141): an editor that gave the place up (its last subscriber gone after it was used: by a
 *   flush, an `apply` or a load) starts no calculation whatever is edited in a workbook with an array (each edit made
 *   in a witness Univer too, whose editor's run is waited for); once a subscriber or a load takes the place back a run
 *   follows and both show the same.
 * - HC4 (04 REQ-AD167, REQ-AD12): a host's listener (collab or executed) on one client reacts to the editor's write of a
 *   remote operation or of a load with a command, a structure command, a rename, a lone mutation (an insertion or a
 *   value), or a command of its own whose mutation carries `onlyLocal`: the reaction returns false, is reported (reason
 *   `WHILE_WRITING`), leaves nothing in Univer, the editor neither fails nor ends, and the clients agree. Not refused:
 *   a measured row height (`set-worksheet-row-auto-height`) and the formula plugin's rewrite of a shared formula.
 * - HC5 (04 REQ-AD175): a host's wrapper of `syncExecuteCommand` put on after the attach, copying the parameters or
 *   passing them through, with generated local and remote edits (a negative zero among them, which capture repairs
 *   quietly): nothing refused, nothing failed, the clients agree.
 * - HC6 (04 REQ-AD188, REQ-AD172): a host's wrapper of both execution methods put on before the attach (copying the
 *   parameters or not) and a host before-listener that flushes synchronously (or not), generated typed values: every
 *   typed value reaches the other client and the clients agree.
 * - HC7 (04 REQ-AD176, REQ-AD167): the user types negative zeros (by a command, synchronous or not); the editor writes
 *   each back as 0 quietly inside that command (REQ-AD103), and the host reacts to that write with a lone write marked
 *   with one of Univer's options for its own side effects: the host's write is not in a command as far as the editor's
 *   own write, so it is not refused; it is compared at the next settle, handed out and shown by the other client.
 *
 * Deviations (recorded in the batch's record): `holdsRuntime` (src/univer/runtime) is read test-side, and the stable
 * procedure's public getters `stopped` and `done` (an internal API); a probe editor attaches and is disposed to see the
 * place from outside; Univer's instance service comes from `univer.__getInjector()`; a base unit needs its constructor
 * registered (`BaseDataModel`, as Univer's own base plugin does); host wrappers replace the command service's methods on
 * the instance (they are what HC5 and HC6 generate). Engine use: `SEQUENCE`, `SUM`, plain arithmetic and one shared
 * formula `=A1*2` (no `SUMIF`/`AVERAGEIF`, 04 LIM-AD41). Waits: testkit `engineSettled` and microtasks, no wall-clock
 * sleep; HC3's "no run" is judged after a witness editor's run, armed after the parked editor's edit, came to its end.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import type { EditRefusal } from '../../src/editor';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, emptyBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { BaseDataModel, CommandType, IUniverInstanceService, UniverInstanceType } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { headless, workbookData } from '../../../testkit/src/headless';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { readBook, UniverEditor } from '../../src/index';
import { WHILE_WRITING } from '../../src/univer/capture';
import { TRIGGER_CALCULATION } from '../../src/univer/engine';
import { holdsRuntime } from '../../src/univer/runtime';
import { attempt, firstDiff, opsText, replay, replicated, rest, withWorld, type World } from './adcap-world';

const SEED = propsSeed(20271641);

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const micro = async (n = 6) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
};

/** Sheets s1..s3 (Tab1..Tab3) of 12 x 8, rows 0-3 holding `<id>r<row>` and numbers; `extra` cells on top. */
function book(extra: Record<string, Record<number, Record<number, unknown>>> = {}, ids: readonly string[] = ['s1', 's2', 's3']): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const [i, id] of ids.entries()) {
        const cellData: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 4; r++) cellData[r] = { 0: { v: `${id}r${r}`, t: 1 }, 1: { v: r, t: 2 } };
        for (const [r, row] of Object.entries(extra[id] ?? {})) cellData[Number(r)] = { ...(cellData[Number(r)] ?? {}), ...row };
        b.sheets.set(id, extractSheet({ name: `Tab${i + 1}`, rowCount: 12, columnCount: 8, cellData } as never));
        b.order.push(id);
    }
    return normalizeBook(b);
}

const stateOf = (b: Book) => replicated(normalizeBook(cloneBook(b)));
const univerState = (h: Headless) => replicated(normalizeBook(readBook(h)));

/** What `fn` threw (its code, `captured` and message), or undefined when it returned. */
function caught(fn: () => unknown): { code?: string; captured?: Op[]; message: string } | undefined {
    try {
        fn();
        return undefined;
    } catch (e) {
        const x = e as { code?: string; captured?: Op[]; message?: string };
        return { code: x.code, captured: x.captured, message: String(x.message ?? e).slice(0, 300) };
    }
}

/** Whether an editor can attach in the runtime now: a probe editor of a Univer that meets the check attaches and goes. */
function attachable(): boolean {
    const h = headless(book({}, ['s1']), { checkRuntime: true, unitId: 'probe' });
    try {
        new UniverEditor(h, { undo: 'never' }).dispose();
        return true;
    } catch (e) {
        if ((e as { code?: string }).code === 'shared-runtime') return false;
        throw e;
    } finally {
        h.dispose();
    }
}

const instancesOf = (h: Headless) => h.univer.__getInjector().get(IUniverInstanceService);

/** Another unit in the Univer of `h`, made as a host would: a workbook `wbB` (with the same sheet ids) or a base `base1`. */
function addOther(w: World, h: Headless, kind: 'sheet' | 'base'): string {
    const instances = instancesOf(h);
    if (kind === 'base') {
        const ctor = instances.registerCtorForType(UniverInstanceType.UNIVER_BASE, BaseDataModel as never);
        w.later(() => ctor.dispose());
        instances.createUnit(UniverInstanceType.UNIVER_BASE, { id: 'base1', name: 'Base', tables: {} } as never, { makeCurrent: false });
        return 'base1';
    }
    const other = book();
    other.props.name = 'Other';
    instances.createUnit(UniverInstanceType.UNIVER_SHEET, structuredClone(workbookData(other, 'wbB')) as never, { makeCurrent: false });
    return 'wbB';
}

function removeOther(h: Headless, id: string): void {
    const instances = instancesOf(h);
    instances.disposeUnit(id);
    instances.focusUnit(h.unitId);
}

// ---- HC1 ---------------------------------------------------------------------------------------------------------------

const hc1Arb = fc.record({
    formula: fc.boolean(),
    pre: fc.constantFrom<'none' | 'sheet' | 'base'>('none', 'none', 'sheet', 'base'),
    entry: fc.constantFrom<'new' | 'of'>('new', 'of'),
    steps: fc.array(fc.record({ r: fc.integer({ min: 4, max: 9 }), c: fc.integer({ min: 0, max: 5 }), v: fc.integer({ min: 1, max: 99 }), flush: fc.boolean() }), { maxLength: 4 }),
    other: fc.constantFrom<'sheet' | 'base'>('sheet', 'base'),
    // plain: the other unit comes and nothing else; early: a host's earlier subscriber writes the editor's workbook in the
    // announcement; load: from a host listener of the load's `stopAt`-th write; hook: from a host's resource hook, which
    // the load unloads before it writes (REQ-AD84), so that no write of the adapters follows when the book changes nothing
    how: fc.constantFrom<'plain' | 'early' | 'load' | 'hook'>('plain', 'early', 'load', 'hook'),
    failedBefore: fc.boolean(),
    // (load) the write of the load at which the other unit comes, and how much the loaded book changes (one cell or one
    // in each sheet): at the last write no adapter write follows the stop, and the load's own end must throw it
    stopAt: fc.integer({ min: 1, max: 4 }),
    changes: fc.constantFrom<'none' | 'one' | 'three'>('none', 'one', 'three'),
    after: fc.boolean(),
    loadWhileOther: fc.boolean(),
    // a load after the other unit went that a host listener makes fail, before the one that succeeds
    resumeFails: fc.boolean(),
});
type Hc1 = typeof hc1Arb extends fc.Arbitrary<infer T> ? T : never;

async function hc1(w: World, g: Hc1): Promise<void> {
    const h = w.univer(book(), { formula: g.formula, checkRuntime: true });
    // a host's subscriber of Univer's announcement, registered before the editor's: it writes the editor's workbook at
    // once when the other unit comes (as Univer's reference-move code does for the other workbook's commands, ASM-AD79)
    let early: 'armed' | 'idle' | 'ran' = 'idle';
    if (g.how === 'early') {
        const sub = h.instances.unitAdded$.subscribe(({ unit }: { unit: { getUnitId(): string } }) => {
            if (early !== 'armed' || unit.getUnitId() === h.unitId) return;
            early = 'ran';
            h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's2', cellValue: { 5: { 0: { v: 'early', t: 1 } } } });
        });
        w.later(() => sub.unsubscribe());
    }
    const attach = () => (g.entry === 'new' ? new UniverEditor(h, { undo: 'never', rest: 10 }) : UniverEditor.of(h.univer, h.unitId, { undo: 'never', rest: 10 }));
    if (g.pre !== 'none') {
        const id = addOther(w, h, g.pre);
        let made: UniverEditor | undefined;
        const e = caught(() => (made = attach()));
        if (made) w.editors.push(made);
        holds(e?.code === 'shared-univer', 'REQ-AD131', () => `an attach (${g.entry}) to a Univer that holds ${id} as well: ${e ? `${e.code}: ${e.message}` : 'attached'} (${show(g)})`);
        holds(attachable(), 'REQ-AD131, REQ-AD138', () => `an attach refused for ${id} holds the runtime's place (${show(g)})`);
        removeOther(h, id);
    }
    const ed = attach();
    w.editors.push(ed);
    holds(holdsRuntime(ed), 'REQ-AD138', () => `the attach did not take the runtime's place (${show(g)})`);
    holds(await rest([h]), 'generator', () => 'the engine did not come to rest');
    const model0 = cloneBook(ed.model);
    const sent: Op[] = [];
    for (const s of g.steps) {
        holds(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(s.r, s.c), value: { v: s.v } }), 'generator', () => 'an edit failed');
        if (s.flush) sent.push(...ed.flush());
    }
    let otherId = '';
    let writesAfter = 0;
    let next: Book | undefined;
    const held = univerState(h);
    if (g.how === 'load' || g.how === 'hook') {
        // the final flush before a load (07), and, maybe, an `apply` a host listener made fail first (capture failed)
        sent.push(...ed.flush());
        if (g.failedBefore) {
            let fail = true;
            const d = h.commands.onCommandExecuted((_info, options) => {
                if (!fail || !options?.fromCollab) return;
                fail = false;
                throw new Error('a host listener throws');
            });
            w.later(() => d.dispose());
            const e = caught(() => ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 11: { 5: { c: { v: 'x', t: 1 } } } } } as Op]));
            holds(e?.code === 'apply-failed' && !fail, 'generator', () => `the failing apply: ${e?.code ?? 'returned'}`);
        }
        let writes = 0;
        let came = false;
        const d = h.commands.onCommandExecuted((_info, options) => {
            if (!options?.fromCollab) return;
            if (came) writesAfter++;
            if (came || g.how !== 'load' || ++writes !== g.stopAt) return;
            otherId = addOther(w, h, g.other);
            came = true;
        });
        w.later(() => d.dispose());
        if (g.how === 'hook') {
            // a resource hook of the host's own plugin (Univer's resource manager, as plugins register theirs)
            let armed = true;
            const reg = (h.resources as unknown as { registerPluginResource(hook: unknown): { dispose(): void } }).registerPluginResource({
                pluginName: 'PROPS_HOST_PLUGIN',
                businesses: [UniverInstanceType.UNIVER_SHEET],
                toJson: () => '',
                parseJson: () => ({}),
                onUnLoad: () => {
                    if (!armed) return;
                    armed = false;
                    otherId = addOther(w, h, g.other);
                    came = true;
                },
                onLoad: () => undefined,
            });
            w.later(() => reg.dispose());
        }
        const now = replay(model0, sent).book ?? cloneBook(model0);
        next = cloneBook(now);
        const r = replay(next, g.changes === 'none' ? [] : g.changes === 'one'
            ? [{ t: 'cells.set', sheet: 's1', cells: { 10: { 0: { c: { v: 'n1', t: 1 } } } } } as Op]
            : (['s1', 's2', 's3'] as const).map((sheet, i) => ({ t: 'cells.set', sheet, cells: { 10: { 0: { c: { v: `n${i + 1}`, t: 1 } } } } }) as Op));
        next = r.book ?? next;
        const e = caught(() => ed.load(cloneBook(next!)));
        if (!came) {
            // the load wrote fewer times than `stopAt`: no stop, the load as any other
            holds(e === undefined, 'REQ-AD140', () => `a load with no stop threw ${e?.code}: ${e?.message} (${show(g)})`);
            return;
        }
        holds(e?.code === 'shared-univer', 'REQ-AD140, REQ-AD131', () => `another unit came ${g.how === 'hook' ? 'from a resource hook the load unloaded' : `from a listener of the load's write ${g.stopAt} (of ${writes + writesAfter})`}: the load ${e ? `threw ${e.code}: ${e.message}` : 'returned'} (${show(g)})`);
        holds(writesAfter === 0, 'REQ-AD140', () => `the load wrote ${writesAfter} more mutations after the stop (${show(g)})`);
    } else {
        if (early === 'idle' && g.how === 'early') early = 'armed';
        otherId = addOther(w, h, g.other);
        holds(g.how !== 'early' || (early as string) === 'ran', 'generator', () => 'the early subscriber did not run');
    }
    const stop = caught(() => ed.flush());
    holds(stop?.code === 'shared-univer', 'REQ-AD131', () => `after ${otherId} came (${g.how}) the flush ${stop ? `threw ${stop.code}: ${stop.message}` : 'returned'} (${show(g)})`);
    const captured = stop.captured ?? [];
    if (g.how === 'load' || g.how === 'hook') {
        holds(captured.length === 0, 'REQ-AD140', () => `a stop in a load hands over ${opsText(captured)} (${show(g)})`);
    } else {
        const r = replay(model0, [...sent, ...captured]);
        holds(r.book !== undefined && stateOf(r.book) === held, 'REQ-AD131, REQ-AD59', () => `what was flushed (${opsText(sent)}) and then handed over at the stop (${opsText(captured)}), replayed, is not what Univer held at the stop: ${r.book ? firstDiff(stateOf(r.book), held) : r.refused} (${show(g)})`);
    }
    holds(ed.capture.stable.stopped && ed.settled, 'REQ-AD131', () => `after the stop the stable procedure is not stopped (stopped ${ed.capture.stable.stopped}, settled ${ed.settled}) (${show(g)})`);
    holds(!holdsRuntime(ed), 'REQ-AD138, REQ-AD131', () => `the stop did not give the runtime's place up (${show(g)})`);
    if (g.after) {
        holds(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(11, 7), value: { v: 'after' } }), 'generator', () => 'the edit after the stop failed');
    }
    const again = caught(() => ed.flush());
    holds(again?.code === 'shared-univer' && JSON.stringify(again.captured ?? []) === JSON.stringify(captured), 'REQ-AD131', () => `the next flush ${again ? `threw ${again.code} with ${opsText(again.captured ?? [])}` : 'returned'}, the first ${opsText(captured)} (${show(g)})`);
    if (g.loadWhileOther) {
        const before = univerState(h);
        let executed = 0;
        const d = h.commands.onCommandExecuted(() => void executed++);
        const e = caught(() => ed.load(cloneBook(model0)));
        d.dispose();
        holds(e?.code === 'shared-univer' && executed === 0 && univerState(h) === before, 'REQ-AD131', () => `a load while ${otherId} is there: ${e ? `${e.code}` : 'returned'}, ${executed} commands executed (${show(g)})`);
    }
    // the other unit gone, a load starts synchronisation again
    removeOther(h, otherId);
    const target = next ?? replay(model0, [...sent, ...captured]).book ?? model0;
    if (g.resumeFails) {
        // a load that takes the place (given up at the stop) and fails: it gives the place back (REQ-AD138)
        let fail = true;
        const d = h.commands.onCommandExecuted((_info, options) => {
            if (!fail || !options?.fromCollab) return;
            fail = false;
            throw new Error('a host listener of the load throws');
        });
        const failing = replay(target, [{ t: 'cells.set', sheet: 's3', cells: { 11: { 7: { c: { v: 'fail', t: 1 } } } } } as Op]).book ?? target;
        const f = caught(() => ed.load(cloneBook(failing)));
        d.dispose();
        holds(!fail, 'generator', () => 'the failing load wrote nothing');
        holds(f?.code === 'apply-failed' && !holdsRuntime(ed), 'REQ-AD138', () => `a load after the stop that a host listener made fail: ${f ? f.code : 'returned'}, holds the place ${holdsRuntime(ed)} (${show(g)})`);
        holds(attachable(), 'REQ-AD138', () => `after the failed load a probe editor cannot attach (${show(g)})`);
    }
    const e = caught(() => ed.load(cloneBook(target)));
    holds(e === undefined, 'REQ-AD131, REQ-AD140', () => `the load after ${otherId} went threw ${e?.code}: ${e?.message} (${show(g)})`);
    holds(holdsRuntime(ed), 'REQ-AD138', () => `the load after the stop did not take the runtime's place again (${show(g)})`);
    holds(!ed.capture.stable.stopped, 'REQ-AD131', () => `the load after the stop left the stable procedure stopped (${show(g)})`);
    const flushed = attempt(() => ed.flush());
    holds(flushed.value !== undefined && flushed.value.length === 0, 'REQ-AD131', () => `the flush after the load: ${flushed.thrown ?? opsText(flushed.value ?? [])} (${show(g)})`);
    holds(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's3', range: at(9, 2), value: { v: 'resumed' } }), 'generator', () => 'the edit after the load failed');
    const resumed = attempt(() => ed.flush());
    holds(resumed.value !== undefined && JSON.stringify(resumed.value) === JSON.stringify([{ t: 'cells.set', sheet: 's3', cells: { 9: { 2: { c: { v: 'resumed', t: 1 } } } } }]), 'REQ-AD131', () => `capture after the load: ${resumed.thrown ?? opsText(resumed.value ?? [])} (${show(g)})`);
    holds(await rest([h]), 'generator', () => 'the engine did not come to rest');
    holds(univerState(h) === stateOf(ed.model), 'REQ-AD131, REQ-AD140', () => `after the load Univer and the model differ: ${firstDiff(univerState(h), stateOf(ed.model))} (${show(g)})`);
}

// ---- HC2 ---------------------------------------------------------------------------------------------------------------

const SHARED = 2;
type Act =
    | { t: 'attach'; slot: number; how: 'new' | 'of' | 'failing' }
    | { t: 'end'; slot: number; how: 'dispose' | 'unit' | 'univer' }
    | { t: 'sub'; slot: number }
    | { t: 'unsub'; slot: number }
    | { t: 'flush'; slot: number }
    | { t: 'load'; slot: number; failing: boolean };
const slotArb = fc.constantFrom(0, 0, 1, 1, SHARED);
const actArb: fc.Arbitrary<Act> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ t: fc.constant('attach' as const), slot: slotArb, how: fc.constantFrom<'new' | 'of' | 'failing'>('new', 'of', 'failing') }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('end' as const), slot: slotArb, how: fc.constantFrom<'dispose' | 'unit' | 'univer'>('dispose', 'unit', 'univer') }) },
    { weight: 3, arbitrary: fc.record({ t: fc.constant('sub' as const), slot: slotArb }) },
    { weight: 3, arbitrary: fc.record({ t: fc.constant('unsub' as const), slot: slotArb }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('flush' as const), slot: slotArb }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('load' as const), slot: slotArb, failing: fc.boolean() }) },
);
// the run begins with an editor of a checked Univer and one of the shared Univer (the first attach of each), then the steps
const hc2Arb = fc.record({
    formula: fc.boolean(),
    first: fc.constantFrom(0, 1),
    acts: fc.array(actArb, { minLength: 8, maxLength: 20 }),
}).map((g) => ({ formula: g.formula, acts: [{ t: 'attach', slot: g.first, how: 'new' } as Act, { t: 'attach', slot: SHARED, how: 'new' } as Act, ...g.acts] }));

type Sub = { off: () => void; period: { took: boolean; since: number } };
type Slot = {
    h?: Headless;
    dead: boolean;
    fail: { on: boolean };
    ed?: UniverEditor;
    ended?: string;
    parked: boolean;
    subs: Sub[];
    period: { took: boolean; since: number };
    uses: number;
    broken: boolean;
};

async function hc2(w: World, g: { formula: boolean; acts: Act[] }): Promise<void> {
    const slots: Slot[] = [0, 1, 2].map(() => ({ dead: true, fail: { on: false }, parked: false, subs: [], period: { took: false, since: 0 }, uses: 0, broken: false }));
    let holder: number | undefined;
    let loads = 0;
    const log: string[] = [];
    // the reference's `takeRuntime`: false for a Univer shared on purpose or the holder itself; the refusal when another holds it
    const take = (i: number): boolean | 'shared-runtime' => {
        if (i === SHARED || holder === i) return false;
        if (holder !== undefined) return 'shared-runtime';
        holder = i;
        return true;
    };
    const univerFor = (i: number): Headless => {
        const s = slots[i]!;
        if (s.h && !s.dead) return s.h;
        const h = w.univer(book({}, ['s1', 's2']), { formula: g.formula, checkRuntime: i !== SHARED, unitId: `wb${i}` });
        const fail = { on: false };
        const d = h.commands.onCommandExecuted((_info, options) => {
            if (!fail.on || !options?.fromCollab) return;
            fail.on = false;
            throw new Error('a host listener of the load throws');
        });
        w.later(() => d.dispose());
        Object.assign(s, { h, dead: false, fail, ed: undefined, ended: undefined, parked: false, subs: [], uses: 0, broken: false });
        return h;
    };
    const outcome = (fn: () => unknown): string => {
        const e = caught(fn);
        if (!e) return 'ok';
        if (/undo policy/.test(e.message)) return 'undo-policy';
        return e.code ?? `threw: ${e.message}`;
    };
    holds(attachable(), 'REQ-AD138', () => 'the runtime\'s place is held at the start of the run (an earlier run left it)');
    for (const [k, a] of g.acts.entries()) {
        const s = slots[a.slot]!;
        let want: string | undefined;
        let got: string | undefined;
        if (a.t === 'attach') {
            if (s.ed && !s.ended) continue;
            const h = univerFor(a.slot);
            const t = take(a.slot);
            let made: UniverEditor | undefined;
            if (a.how === 'failing') {
                // a handle without Univer's undo service and an undo policy that needs it: it throws after it took the place
                got = outcome(() => (made = new UniverEditor({ ...h, undo: undefined } as never, { undo: 'structure', rest: 10 })));
                want = t === 'shared-runtime' ? t : 'undo-policy';
                if (t === true) holder = undefined;
            } else {
                got = outcome(() => (made = a.how === 'new' ? new UniverEditor(h, { undo: 'never', rest: 10 }) : UniverEditor.of(h.univer, h.unitId, { undo: 'never', rest: 10 })));
                want = t === 'shared-runtime' ? t : 'ok';
            }
            if (made) w.editors.push(made);
            if (made && want === 'ok') Object.assign(s, { ed: made, ended: undefined, parked: false, subs: [], period: { took: false, since: 0 }, uses: 0, broken: false });
        } else if (a.t === 'end') {
            if (!s.ed || s.ended) continue;
            const code = a.how === 'dispose' ? 'disposed' : a.how === 'unit' ? 'workbook-disposed' : 'univer-disposed';
            got = outcome(() => (a.how === 'dispose' ? s.ed!.dispose() : a.how === 'unit' ? instancesOf(s.h!).disposeUnit(s.h!.unitId) : s.h!.dispose()));
            want = 'ok';
            const ended = s.ed.ended?.code;
            holds(ended === code, 'REQ-AD139', () => `step ${k} (${show(a)}): the editor's end is ${ended ?? 'none'}, not ${code} (${log.join('; ')})`);
            s.ended = code;
            if (a.how !== 'dispose') s.dead = true;
            if (holder === a.slot) holder = undefined;
        } else if (a.t === 'sub') {
            if (!s.ed) continue;
            if (s.ended) {
                want = s.ended;
                got = outcome(() => s.ed!.onDirty(() => undefined));
            } else {
                const t = take(a.slot);
                let off: (() => void) | undefined;
                got = outcome(() => (off = s.ed!.onDirty(() => undefined)));
                want = t === 'shared-runtime' ? t : 'ok';
                if (off) {
                    if (s.parked) s.parked = false;
                    if (s.subs.length === 0) s.period = { took: false, since: s.uses };
                    if (t === true) s.period.took = true;
                    s.subs.push({ off, period: s.period });
                    w.later(off);
                }
            }
        } else if (a.t === 'unsub') {
            const sub = s.subs.shift();
            if (!sub) continue;
            got = outcome(() => sub.off());
            want = 'ok';
            if (s.subs.length === 0 && (sub.period.took || s.uses !== sub.period.since)) {
                if (holder === a.slot) holder = undefined;
                s.parked = true;
            }
        } else if (a.t === 'flush') {
            if (!s.ed) continue;
            got = outcome(() => s.ed!.flush());
            if (s.ended) want = s.ended;
            else {
                s.uses++;
                // after a load that failed the spec says nothing of the flush (the session loads again, 07): either is the reference's
                want = s.broken && (got === 'ok' || got === 'capture-failed') ? got : 'ok';
            }
        } else {
            if (!s.ed) continue;
            loads++;
            // each load brings a value the Univer does not hold: it writes
            const next = book({ s1: { 10: { 0: { v: loads, t: 2 } } } }, ['s1', 's2']);
            if (s.ended) {
                want = s.ended;
                got = outcome(() => s.ed!.load(next));
            } else {
                s.uses++;
                const t = take(a.slot);
                s.fail.on = a.failing && t !== 'shared-runtime';
                got = outcome(() => s.ed!.load(next));
                const fired = a.failing && t !== 'shared-runtime' && !s.fail.on;
                s.fail.on = false;
                if (t === 'shared-runtime') want = t;
                else if (a.failing) {
                    holds(fired, 'generator', () => `step ${k}: the failing load wrote nothing`);
                    want = 'apply-failed';
                    s.broken = true;
                    if (t === true) holder = undefined;
                } else {
                    want = 'ok';
                    s.broken = false;
                    s.parked = false;
                }
            }
        }
        log.push(`${k} ${show(a)} -> ${got}`);
        holds(got === want, 'REQ-AD138, REQ-AD139, REQ-AD141', () => `step ${k} (${show(a)}): ${got}, the reference says ${want} (holder ${holder ?? 'none'}; ${log.join('; ')})`);
        for (const [i, x] of slots.entries()) {
            if (!x.ed) continue;
            const holds_ = holdsRuntime(x.ed);
            holds(holds_ === (holder === i), 'REQ-AD138, REQ-AD141', () => `after step ${k} (${show(a)}): the editor of slot ${i} ${holds_ ? 'holds' : 'does not hold'} the runtime's place, the reference's holder is ${holder ?? 'nobody'} (${log.join('; ')})`);
            if (x.ended || x.broken) continue;
            holds(x.ed.capture.stable.stopped === x.parked, 'REQ-AD147, REQ-AD141', () => `after step ${k} (${show(a)}): the procedure of slot ${i} is ${x.ed!.capture.stable.stopped ? '' : 'not '}stopped, the reference says ${x.parked ? 'parked' : 'not parked'} (${log.join('; ')})`);
        }
    }
    const free = attachable();
    holds(free === (holder === undefined), 'REQ-AD138', () => `at the end a probe editor ${free ? 'attaches' : 'does not attach'}, the reference's holder is ${holder ?? 'nobody'} (${log.join('; ')})`);
}

// ---- HC3 ---------------------------------------------------------------------------------------------------------------

const hc3Arb = fc.record({
    // at least two rows: a 1 x 1 SEQUENCE gives no array (REQ-AD122 would make no run due)
    seq: fc.record({ n: fc.integer({ min: 2, max: 3 }), m: fc.integer({ min: 1, max: 3 }) }),
    use: fc.constantFrom<'flush' | 'apply' | 'load'>('flush', 'apply', 'load'),
    edits: fc.array(fc.record({ r: fc.integer({ min: 0, max: 3 }), c: fc.integer({ min: 0, max: 2 }), v: fc.integer({ min: 1, max: 50 }), formula: fc.boolean() }), { minLength: 1, maxLength: 3 }),
    back: fc.constantFrom<'sub' | 'load'>('sub', 'load'),
});

async function hc3(w: World, g: typeof hc3Arb extends fc.Arbitrary<infer T> ? T : never): Promise<void> {
    // an array (REQ-AD122: an edit makes a run due) and a reader of every edited cell (REQ-AD211: an edit no formula reads makes none)
    const b = book({ s1: { 5: { 4: { f: `=SEQUENCE(${g.seq.n},${g.seq.m})` } }, 8: { 0: { f: '=SUM(A1:C4)+E6' } } } }, ['s1']);
    const P = w.univer(b, { formula: true, checkRuntime: true });
    const ep = new UniverEditor(P, { undo: 'never', rest: 10 });
    w.editors.push(ep);
    const W = w.univer(b, { formula: true });
    const ew = w.editor(W, { rest: 10 });
    holds(await rest([P, W]), 'generator', () => 'the engines did not come to rest');
    // the editor used while a subscriber listens, then the last subscriber goes: it gives the place up and parks
    const off = ep.onDirty(() => undefined);
    if (g.use === 'flush') ep.flush();
    else if (g.use === 'apply') ep.apply([]);
    else ep.load(cloneBook(ep.model));
    off();
    holds(ep.capture.stable.stopped && !holdsRuntime(ep), 'REQ-AD141, REQ-AD147', () => `the last subscriber gone after a ${g.use}: stopped ${ep.capture.stable.stopped}, holds the place ${holdsRuntime(ep)} (${show(g)})`);
    holds(await rest([P, W]), 'generator', () => 'the engines did not come to rest');
    let forced = 0;
    const d = P.commands.onCommandExecuted((info) => {
        if (info.id === TRIGGER_CALCULATION && (info.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) forced++;
    });
    w.later(() => d.dispose());
    const doneP = ep.capture.stable.done.length;
    const doneW = ew.capture.stable.done.length;
    for (const e of g.edits) {
        for (const h of [P, W]) {
            holds(h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(e.r, e.c), value: e.formula ? { f: `=${e.v}+1` } : { v: e.v } }), 'generator', () => 'an edit failed');
        }
    }
    // the witness's run, armed after the parked editor's edit with the same rest, comes to its end
    for (let i = 0; i < 4 && ew.capture.stable.done.length === doneW; i++) holds(await rest([P, W]), 'generator', () => 'the engines did not come to rest');
    holds(ew.capture.stable.done.length > doneW, 'generator', () => `the witness ran no run (${show(g)})`);
    holds(forced === 0 && ep.capture.stable.done.length === doneP, 'REQ-AD147', () => `the editor that gave the place up started ${forced} forced calculations and ${ep.capture.stable.done.length - doneP} runs after the edits (${show(g)})`);
    // it takes the place back: a run follows
    if (g.back === 'sub') {
        const again = ep.onDirty(() => undefined);
        w.later(again);
    } else {
        ep.flush();
        ep.load(cloneBook(ep.model));
    }
    holds(holdsRuntime(ep) && !ep.capture.stable.stopped, 'REQ-AD147, REQ-AD138', () => `after the ${g.back} the editor holds the place ${holdsRuntime(ep)}, stopped ${ep.capture.stable.stopped} (${show(g)})`);
    for (let i = 0; i < 4 && ep.capture.stable.done.length === doneP; i++) holds(await rest([P, W]), 'generator', () => 'the engines did not come to rest');
    holds(ep.capture.stable.done.length > doneP, 'REQ-AD147', () => `no run after the ${g.back} took the place back (${show(g)})`);
    const diff = shownDiff(shownState(P), shownState(W));
    holds(diff.length === 0, 'REQ-AD147, REQ-AD124', () => `the editor back and the witness show differently: ${diff.join('; ')} (${show(g)})`);
}

// ---- HC4 ---------------------------------------------------------------------------------------------------------------

type Reaction = 'command' | 'structure' | 'rename' | 'lone-insert' | 'lone-set' | 'own-local' | 'auto-height' | 'none';
const REFUSED: readonly Reaction[] = ['command', 'structure', 'rename', 'lone-insert', 'lone-set', 'own-local'];
const hc4Arb = fc.record({
    reaction: fc.constantFrom<Reaction>('command', 'structure', 'rename', 'lone-insert', 'lone-set', 'own-local', 'auto-height', 'none'),
    listener: fc.constantFrom<'collab' | 'executed'>('collab', 'executed'),
    when: fc.constantFrom<'apply' | 'load'>('apply', 'apply', 'load'),
    shared: fc.boolean(),
    second: fc.boolean(),
});
const LOCAL = 'app.command.props-local-insert';

type Side = { h: Headless; ed: UniverEditor; refused: EditRefusal[] };
function side(w: World, b: Book, opts: { formula?: boolean; before?: (h: Headless) => void } = {}): Side {
    const h = w.univer(b, { formula: opts.formula ?? true });
    opts.before?.(h);
    const refused: EditRefusal[] = [];
    const ed = w.editor(h, { rest: 10, onRefused: (r) => void refused.push(r) });
    return { h, ed, refused };
}

const raw = (h: Headless, sheet: string, r: number, c: number) => (h.instances.getUnit<any>(h.unitId).getSheetBySheetId(sheet)?.getCellMatrix().getValue(r, c) as { v?: unknown } | undefined)?.v ?? null;
const sheetOf = (h: Headless, sheet: string) => h.instances.getUnit<any>(h.unitId).getSheetBySheetId(sheet);

/** The two clients agree: each Univer holds its model, the models are one, and both show the same (unless `shown` is off). */
function agree(A: Side, B: Side, ids: string, what: () => string, shown = true): void {
    for (const [name, s] of [['A', A], ['B', B]] as const) {
        holds(univerState(s.h) === stateOf(s.ed.model), ids, () => `${name}'s Univer and model differ: ${firstDiff(univerState(s.h), stateOf(s.ed.model))} (${what()})`);
    }
    holds(stateOf(A.ed.model) === stateOf(B.ed.model), ids, () => `the clients' models differ: ${firstDiff(stateOf(A.ed.model), stateOf(B.ed.model))} (${what()})`);
    if (!shown) return;
    const diff = shownDiff(shownState(A.h), shownState(B.h));
    holds(diff.length === 0, ids, () => `the clients show differently: ${diff.join('; ')} (${what()})`);
}

async function hc4(w: World, g: typeof hc4Arb extends fc.Arbitrary<infer T> ? T : never): Promise<void> {
    const b = book(g.shared ? { s1: { 9: { 1: { f: '=A1*2', si: 'g1' } }, 10: { 1: { si: 'g1' } } } } : {}, ['s1', 's2']);
    const A = side(w, b);
    const B = side(w, b);
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    B.h.commands.registerCommand({
        id: LOCAL,
        type: CommandType.COMMAND,
        handler: () => B.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: B.h.unitId, subUnitId: 's1', range: range(0, 0, 0, 7) }, { onlyLocal: true }),
    });
    const u = B.h.unitId;
    const react = (): unknown => {
        switch (g.reaction) {
            case 'command': return B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: u, subUnitId: 's1', range: at(4, 7), value: { v: 'auto' } });
            case 'structure': return B.h.commands.syncExecuteCommand('sheet.command.insert-row-by-range', { unitId: u, subUnitId: 's1', range: range(5, 5, 0, 7), direction: 'up' });
            case 'rename': return B.h.commands.syncExecuteCommand('sheet.command.set-worksheet-name', { unitId: u, subUnitId: 's2', name: 'Renamed' });
            case 'lone-insert': return B.h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: u, subUnitId: 's1', range: range(0, 0, 0, 7) });
            case 'lone-set': return B.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: u, subUnitId: 's1', cellValue: { 6: { 7: { v: 'lone', t: 1 } } } });
            case 'own-local': return B.h.commands.syncExecuteCommand(LOCAL, {});
            case 'auto-height': return B.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-auto-height', { unitId: u, subUnitId: 's1', rowsAutoHeightInfo: [{ row: 0, autoHeight: 40 }] });
            default: return undefined;
        }
    };
    const host = { fired: 0, result: undefined as unknown };
    if (g.reaction !== 'none') {
        // B's host reacts once to the editor's write of A1 (a remote operation's, or the load's)
        const on = (info: { id: string; params?: unknown }) => {
            const cv = (info.params as { cellValue?: Record<number, Record<number, unknown>> } | undefined)?.cellValue;
            if (info.id !== 'sheet.mutation.set-range-values' || cv?.[0]?.[0] === undefined || host.fired > 0) return;
            host.fired++;
            host.result = react();
        };
        const d = g.listener === 'collab' ? B.h.commands.onMutationExecutedForCollab(on) : B.h.commands.onCommandExecuted(on);
        w.later(() => d.dispose());
    }
    const rowsBefore = sheetOf(B.h, 's1').getRowCount();
    // A's edits: A1 (the write B's host reacts to), the shared formula's primary B10 (the plugin rewrites B11), H5 after them
    const type = (r: number, c: number, v: unknown) => holds(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(r, c), value: { v } }), 'generator', () => 'an edit failed');
    const ops: Op[] = [];
    type(0, 0, 100);
    ops.push(...A.ed.flush());
    if (g.shared) {
        type(9, 1, 5);
        ops.push(...A.ed.flush());
    }
    if (g.second) {
        type(4, 7, 'remote');
        ops.push(...A.ed.flush());
    }
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    const e = caught(() => (g.when === 'apply' ? B.ed.apply(ops) : B.ed.load(cloneBook(A.ed.model))));
    await micro();
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    const what = () => `${show(g)}; ops ${opsText(ops)}; host fired ${host.fired}, returned ${String(host.result)}; refused ${show(B.refused)}`;
    holds(e === undefined, 'REQ-AD167, REQ-AD12', () => `B's ${g.when} threw ${e?.code}: ${e?.message} (${what()})`);
    holds(B.ed.ended === undefined, 'REQ-AD167', () => `B's editor ended: ${B.ed.ended?.code} (${what()})`);
    holds(g.reaction === 'none' || host.fired === 1, 'generator', () => `B's host did not react (${what()})`);
    if (REFUSED.includes(g.reaction)) {
        holds(host.result === false, 'REQ-AD167', () => `B's host's reaction during the ${g.when} returned ${String(host.result)} (${what()})`);
        holds(B.refused.length > 0 && B.refused.every((r) => r.reason === WHILE_WRITING), 'REQ-AD167, REQ-AD12', () => `the refused reaction was reported as ${show(B.refused)} (${what()})`);
        holds(raw(B.h, 's1', 6, 7) === null && raw(B.h, 's1', 4, 7) === (g.second && g.when === 'apply' ? 'remote' : g.second ? 'remote' : null) && sheetOf(B.h, 's1').getRowCount() === rowsBefore && sheetOf(B.h, 's2').getName() === 'Tab2', 'REQ-AD167', () => `the refused reaction left something in B's Univer: H7 ${String(raw(B.h, 's1', 6, 7))}, H5 ${String(raw(B.h, 's1', 4, 7))}, ${sheetOf(B.h, 's1').getRowCount()} rows, s2 named ${sheetOf(B.h, 's2').getName()} (${what()})`);
    } else {
        holds(g.reaction === 'none' || host.result === true, 'REQ-AD167', () => `Univer's own local mutation (${g.reaction}) returned ${String(host.result)} (${what()})`);
        holds(B.refused.length === 0, 'REQ-AD167', () => `a refusal of what is not refused (${g.reaction}, the shared formula's rewrite ${g.shared}): ${show(B.refused)} (${what()})`);
    }
    const back = attempt(() => B.ed.flush());
    holds(back.value !== undefined && back.value.length === 0, 'REQ-AD167', () => `B's flush after the ${g.when}: ${back.thrown ?? opsText(back.value ?? [])} (${what()})`);
    agree(A, B, 'REQ-AD167', what, g.reaction !== 'auto-height');
}

// ---- HC5 ---------------------------------------------------------------------------------------------------------------

const hc5Arb = fc.record({
    copies: fc.boolean(),
    steps: fc.array(fc.record({
        who: fc.constantFrom<'A' | 'B'>('A', 'B'),
        r: fc.integer({ min: 4, max: 9 }),
        c: fc.integer({ min: 0, max: 5 }),
        v: fc.oneof(fc.integer({ min: -9, max: 99 }), fc.constant(-0), fc.constantFrom('x', 'y')),
    }), { minLength: 1, maxLength: 5 }),
});

async function hc5(w: World, g: typeof hc5Arb extends fc.Arbitrary<infer T> ? T : never): Promise<void> {
    const b = book({}, ['s1']);
    const A = side(w, b, { formula: false });
    const B = side(w, b, { formula: false });
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    // the host's wrapper, put on after the attach
    const cs = A.h.commands as unknown as { syncExecuteCommand: (id: string, params?: object, options?: object) => boolean };
    const inner = cs.syncExecuteCommand;
    cs.syncExecuteCommand = function (this: unknown, id: string, params?: object, options?: object) {
        return inner.call(this, id, g.copies && params ? { ...params } : params, options);
    };
    w.later(() => void (cs.syncExecuteCommand = inner));
    const what = () => `${show(g)}; A refused ${show(A.refused)}, B refused ${show(B.refused)}`;
    for (const [k, s] of g.steps.entries()) {
        const [from, to] = s.who === 'A' ? [A, B] : [B, A];
        const value = typeof s.v === 'number' ? { v: s.v, t: 2 } : { v: s.v };
        holds(from.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: from.h.unitId, subUnitId: 's1', range: at(s.r, s.c), value }), 'generator', () => 'an edit failed');
        holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
        const out = attempt(() => from.ed.flush());
        holds(out.value !== undefined, 'REQ-AD175', () => `step ${k}: ${s.who}'s flush threw ${out.thrown} (${what()})`);
        const applied = attempt(() => to.ed.apply(out.value!));
        holds(applied.thrown === undefined, 'REQ-AD175', () => `step ${k}: the apply of ${opsText(out.value!)} threw ${applied.thrown} (${what()})`);
        holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
        await micro();
    }
    for (const [from, to] of [[A, B], [B, A]] as const) {
        const out = attempt(() => from.ed.flush());
        holds(out.value !== undefined, 'REQ-AD175', () => `the last flush threw ${out.thrown} (${what()})`);
        if (out.value!.length) to.ed.apply(out.value!);
        holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    }
    await micro();
    holds(A.refused.length === 0 && B.refused.length === 0, 'REQ-AD175', () => `refusals with a wrapper put on after the attach (${what()})`);
    agree(A, B, 'REQ-AD175', what);
}

// ---- HC6 ---------------------------------------------------------------------------------------------------------------

const hc6Arb = fc.record({
    copying: fc.boolean(),
    flushing: fc.boolean(),
    async: fc.boolean(),
    typed: fc.array(fc.record({ r: fc.integer({ min: 8, max: 11 }), c: fc.integer({ min: 0, max: 3 }), v: fc.oneof(fc.constantFrom('typed', 'other'), fc.integer({ min: 1, max: 99 })) }), { minLength: 1, maxLength: 3 }),
});

async function hc6(w: World, g: typeof hc6Arb extends fc.Arbitrary<infer T> ? T : never): Promise<void> {
    const b = book({}, ['s1']);
    const A = side(w, b, {
        before: (h) => {
            if (!g.copying) return;
            // the host's wrapper of both execution methods, put on before the attach, passing a copy of the parameters on
            const cs = h.commands as unknown as Record<'syncExecuteCommand' | 'executeCommand', (id: string, params?: object, options?: object) => unknown>;
            const sync = cs.syncExecuteCommand;
            const run = cs.executeCommand;
            cs.syncExecuteCommand = function (this: unknown, id: string, params?: object, options?: object) {
                return sync.call(this, id, params ? { ...params } : params, options);
            };
            cs.executeCommand = function (this: unknown, id: string, params?: object, options?: object) {
                return run.call(this, id, params ? { ...params } : params, options);
            };
        },
    });
    const B = side(w, b);
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    const out: Op[] = [];
    let on = false;
    if (g.flushing) {
        const d = A.h.commands.beforeCommandExecuted((info) => {
            if (on && info.type === CommandType.MUTATION && (info.params as { unitId?: string } | undefined)?.unitId === A.h.unitId) out.push(...A.ed.flush());
        });
        w.later(() => d.dispose());
    }
    const last = new Map<string, unknown>();
    on = true;
    for (const t of g.typed) {
        const params = { unitId: A.h.unitId, subUnitId: 's1', range: at(t.r, t.c), value: { v: t.v } };
        const ok = g.async ? await A.h.commands.executeCommand(SetRangeValuesCommand.id, params) : A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, params);
        holds(ok === true, 'generator', () => 'a typed value failed');
        last.set(`${t.r},${t.c}`, t.v);
    }
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    on = false;
    out.push(...A.ed.flush());
    if (out.length) B.ed.apply(out);
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    const what = () => `${show(g)}; handed out ${opsText(out)}`;
    for (const [k, v] of last) {
        const [r, c] = k.split(',').map(Number) as [number, number];
        const shown = sheetOf(B.h, 's1').getCell(r, c)?.v;
        holds(shown === v, 'REQ-AD188, REQ-AD172', () => `the value typed at ${k} (${String(v)}) shows on B as ${String(shown)} (${what()})`);
    }
    agree(A, B, 'REQ-AD188', what);
}

// ---- HC7 ---------------------------------------------------------------------------------------------------------------

const hc7Arb = fc.record({
    opt: fc.constantFrom<'onlyLocal' | 'fromCollab' | 'fromChangeset' | 'fromFormula'>('onlyLocal', 'fromCollab', 'fromChangeset', 'fromFormula'),
    zeros: fc.uniqueArray(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 2 }),
    v: fc.oneof(fc.integer({ min: 1, max: 99 }), fc.constantFrom('host', 'h2')),
    async: fc.boolean(),
});

async function hc7(w: World, g: typeof hc7Arb extends fc.Arbitrary<infer T> ? T : never): Promise<void> {
    const b = book({}, ['s1']);
    const A = side(w, b, { formula: false });
    const B = side(w, b, { formula: false });
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    const host = { fired: 0, result: undefined as unknown };
    const value = typeof g.v === 'number' ? { v: g.v, t: 2 } : { v: g.v, t: 1 };
    // A's host reacts to the editor's write-back of a typed negative zero (in the model's form, 0: REQ-AD103), a quiet
    // repair inside the user's command, with a lone write marked with one of Univer's options for its own side effects
    const d = A.h.commands.onMutationExecutedForCollab((info, options) => {
        const cv = (info.params as { cellValue?: Record<number, Record<number, { v?: unknown }>> } | undefined)?.cellValue;
        if (info.id !== 'sheet.mutation.set-range-values' || !options?.fromCollab || host.fired > 0) return;
        if (!g.zeros.some((r) => Object.is(cv?.[r]?.[3]?.v, 0))) return;
        host.fired++;
        host.result = A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 7: { 6: value } } }, { [g.opt]: true });
    });
    w.later(() => d.dispose());
    for (const r of g.zeros) {
        const params = { unitId: A.h.unitId, subUnitId: 's1', range: at(r, 3), value: { v: -0, t: 2 } };
        holds((g.async ? await A.h.commands.executeCommand(SetRangeValuesCommand.id, params) : A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, params)) === true, 'generator', () => 'the typed value failed');
    }
    await micro();
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    const out = attempt(() => A.ed.flush());
    const what = () => `${show(g)}; host fired ${host.fired}, returned ${String(host.result)}; refused ${show(A.refused)}; handed out ${out.thrown ?? opsText(out.value ?? [])}`;
    holds(host.fired === 1, 'generator', () => `A's host did not react (${what()})`);
    holds(host.result === true && A.refused.length === 0, 'REQ-AD176, REQ-AD167', () => `the host's write in reaction to a quiet repair was refused (${what()})`);
    holds(out.value !== undefined, 'REQ-AD176', () => `A's flush threw (${what()})`);
    if (out.value!.length) B.ed.apply(out.value!);
    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
    holds(raw(B.h, 's1', 7, 6) === g.v, 'REQ-AD176', () => `the host's write shows on B as ${String(raw(B.h, 's1', 7, 6))} (${what()})`);
    agree(A, B, 'REQ-AD176', what);
}

describe('adcap host-contract: what the editor asks of its host and keeps to [REQ-AD131, REQ-AD138, REQ-AD139, REQ-AD140, REQ-AD141, REQ-AD147, REQ-AD167, REQ-AD175, REQ-AD176, REQ-AD188]', () => {
    it('HC1: another unit in the editor\'s Univer: the attach refuses, the stop hands over exactly what came before, a load stopped in it writes nothing more, and a load afterwards starts again', async () => {
        await checkAsync(SEED, 40, fc.asyncProperty(hc1Arb, async (g) => withWorld((w) => hc1(w, g))));
    }, 120_000);

    it('HC2: the runtime\'s place over generated attaches, ends, subscriptions, flushes and loads is the reference\'s', async () => {
        await checkAsync(SEED + 1, 80, fc.asyncProperty(hc2Arb, async (g) => withWorld((w) => hc2(w, g))));
    }, 120_000);

    it('HC3: an editor that gave the place up starts no calculation; one that takes it back runs', async () => {
        await checkAsync(SEED + 2, 12, fc.asyncProperty(hc3Arb, async (g) => withWorld((w) => hc3(w, g))));
    }, 120_000);

    it('HC4: a host\'s reaction to the editor\'s write is refused and reported, never lost; Univer\'s own local mutations are not refused', async () => {
        await checkAsync(SEED + 3, 30, fc.asyncProperty(hc4Arb, async (g) => withWorld((w) => hc4(w, g))));
    }, 120_000);

    it('HC5: a host\'s wrapper put on after the attach, copying the parameters or not: nothing refused, nothing failed, the clients agree', async () => {
        await checkAsync(SEED + 4, 20, fc.asyncProperty(hc5Arb, async (g) => withWorld((w) => hc5(w, g))));
    }, 120_000);

    it('HC6: a host\'s copying wrapper put on before the attach and a flushing before-listener: every typed value reaches the other client', async () => {
        await checkAsync(SEED + 5, 16, fc.asyncProperty(hc6Arb, async (g) => withWorld((w) => hc6(w, g))));
    }, 120_000);

    it('HC7: a host\'s lone write with Univer\'s options in reaction to the editor\'s quiet repair inside a user\'s command is compared and sent, not refused', async () => {
        await checkAsync(SEED + 6, 16, fc.asyncProperty(hc7Arb, async (g) => withWorld((w) => hc7(w, g))));
    }, 120_000);
});
