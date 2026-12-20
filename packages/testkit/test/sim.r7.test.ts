/**
 * R7P-B9 (record docs/reviews/2026-12-08-r7-triage-protocol.md): the simulation's check of INV-10 counts how many times
 * each marked edit was committed and reported (`checkAccounting`), and the model kit marks every kind of operation that
 * has a place for a mark, not only `cells.set` (10 LIM-74 for the kinds that have none). The sabotages of reviewer B's
 * record, applied to the session here, must fail a simulation: an edit reported twice (in a resync event, or by
 * `close()`), and only `cells.set` reported. Each runs the profile of R6P-B7 (rejected exclusive operations, replayed
 * frames, sessions stopped after a reject) until a run fails, at most `MAX_TRIES` runs.
 */
import type { Op } from '../../ot/src/index';
import type { Lost, ResyncInfo } from '../../client/src/session';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { simulate, type SimOptions } from '../src/sim';

const NO_REMOVALS = { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0 };
/** the profile of R6P-B7 in sim.test.ts */
const PROFILE: Omit<SimOptions, 'seed'> = { steps: 400, accounting: true, gen: { weights: { ...NO_REMOVALS, opaque: 0, exclusive: 12 } }, weights: { replayUp: 40, replayDown: 40 }, stops: 0.3 };
const MAX_TRIES = 40;
/** QB4 of the OT review (round 7): a turn of the event loop between two runs; `simulate` awaits only microtasks, and a file
 * that runs past about a minute without one ends in vitest's RPC timeout (exit 1) although every test passed */
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Runs of PROFILE from seed 14 000 on, until one fails: its message, and how many runs it took. */
async function firstFailure(): Promise<{ runs: number; message: string | null }> {
    for (let i = 0; i < MAX_TRIES; i++) {
        try {
            await simulate({ seed: 14_000 + i, clients: 3 + (i % 2), ...PROFILE });
        } catch (e) {
            return { runs: i + 1, message: (e as Error).message };
        }
        await turn();
    }
    return { runs: MAX_TRIES, message: null };
}

type Emit = (this: Session, event: string, ...args: unknown[]) => void;
/** Every `resync` event of every session goes through `change` first. */
function sabotageResync(change: (info: ResyncInfo) => ResyncInfo): void {
    const proto = Session.prototype as unknown as { emit: Emit };
    const emit = proto.emit;
    vi.spyOn(proto, 'emit').mockImplementation(function (this: Session, event: string, ...args: unknown[]) {
        return emit.call(this, event, ...(event === 'resync' ? [change(args[0] as ResyncInfo)] : args));
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('R7P-B9: the simulation fails when a session breaks INV-10', () => {
    it('control: the profile passes as it is', async () => {
        expect((await firstFailure()).message).toBe(null);
    }, 120_000);

    it('R7P-B9: a session that reports what it discarded twice, in one resync event ("twice-buffer")', async () => {
        sabotageResync((i) => ({ ...i, discarded: [...i.discarded, ...i.discarded] }));
        const f = await firstFailure();
        expect(f.message).toMatch(/the change m\d+_c\d+ of c\d+ was reported 2 times \(INV-10: once\)/);
        console.log(`R7P-B9 twice in a resync: failed at run ${f.runs}`);
    }, 120_000);

    it('R7P-B9: a session whose close() reports what it discarded twice ("twice-close-in-close")', async () => {
        const close = Session.prototype.close;
        vi.spyOn(Session.prototype, 'close').mockImplementation(function (this: Session): Lost {
            const lost = close.call(this);
            return { discarded: [...lost.discarded, ...lost.discarded], uncertain: lost.uncertain };
        });
        const f = await firstFailure();
        expect(f.message).toMatch(/the change m\d+_c\d+ of c\d+ was reported 2 times \(INV-10: once\)/);
        console.log(`R7P-B9 twice by close(): failed at run ${f.runs}`);
    }, 120_000);

    it('R7P-B9: a session that reports only its cell writes ("report-cells-only"): what is lost is another kind, and the run fails on it', async () => {
        const cells = (ops: Op[]) => ops.filter((o) => o.t === 'cells.set');
        sabotageResync((i) => ({ ...i, discarded: cells(i.discarded), uncertain: cells(i.uncertain) }));
        const f = await firstFailure();
        // the cell writes are reported as before: an edit missing from every report is of another kind
        expect(f.message).toMatch(/the change m\d+_c\d+ of c\d+ is neither in the history nor reported \(INV-10\)/);
        console.log(`R7P-B9 cells only: failed at run ${f.runs}`);
    }, 120_000);

    it('R8P-B7 / LIM-74: a session that leaves the inserts of rows and columns out of its reports ("report-no-inserts"): the run fails on one (it passed: an insert carried no mark)', async () => {
        const noInserts = (ops: Op[]) => ops.filter((o) => o.t !== 'rows.insert' && o.t !== 'cols.insert');
        sabotageResync((i) => ({ ...i, discarded: noInserts(i.discarded), uncertain: noInserts(i.uncertain) }));
        const f = await firstFailure();
        expect(f.message).toMatch(/the change (rows|cols)\.insert:\d+ of c\d+ is neither in the history nor reported \(INV-10\)/);
        console.log(`R8P-B7 no inserts: failed at run ${f.runs}`);
    }, 120_000);
});

describe('R7P-B9: the model kit marks every kind of operation that has a place for a mark', () => {
    it('R7P-B9 / LIM-74: cell, row and column writes, sheet and book properties, new sheets and plugin operations carry a mark, once; with opaque and exclusive operations committed, INV-10 holds for all of them', async () => {
        const marked = new Map<string, number>();
        const local = ModelEditor.prototype.local;
        vi.spyOn(ModelEditor.prototype, 'local').mockImplementation(function (this: ModelEditor, op: Op) {
            const n = JSON.stringify(op).match(/"m\d+_c\d+"/g)?.length ?? 0;
            expect(n, `marks in ${JSON.stringify(op)}`).toBeLessThanOrEqual(1);
            if (n) marked.set(op.t, (marked.get(op.t) ?? 0) + 1);
            return local.call(this, op);
        });
        const room = { families: ['cf', 'dv'], allowExclusive: true };
        for (let i = 0; i < 20; i++) {
            await simulate({ seed: 15_000 + i, steps: 300, accounting: true, room, families: ['cf', 'dv'], gen: { weights: { ...NO_REMOVALS, opaque: 4, exclusive: 2 } } });
            await turn();
        }
        expect([...marked.keys()].sort()).toEqual(['book.set', 'cells.set', 'cols.set', 'exclusive', 'opaque', 'rows.set', 'sheet.insert', 'sheet.set']);
        console.log('R7P-B9 marked', JSON.stringify(Object.fromEntries(marked)));
    }, 120_000);
});
