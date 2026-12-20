/**
 * Family work-meter (R1P-13, R2P-5, R6M-2): the work of transforming a changeset over what was committed since its base
 * is bounded, and the meter alone decides (06 REQ-S6 steps 4 and 5, 05 REQ-P25, REQ-P34, REQ-P35).
 *
 * - M1, REQ-S6 / REQ-P25: in a room with a small MAX_BEHIND and MAX_TRANSFORM_WORK, a changeset based k revisions behind
 *   (k from 0 to past MAX_BEHIND), of operations of every shape (cell patches, rows and columns inserted, removed and
 *   moved) against what the others committed: refused TOO_OLD exactly when its base is more than MAX_BEHIND behind or
 *   the transform's metered work (the OT package's meter over the log since its base, with the room's budget) exceeds
 *   MAX_TRANSFORM_WORK; otherwise acknowledged, or refused CONFLICT exactly when the transform says so. No estimate
 *   refuses what the meter takes, and the room goes on either way.
 *
 * These bugs had no revert mutant; their mutants are PH3 to PH6 in `.review-scratch/props-hub/new-mutants.json`.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { Op } from '@univer-collab/ot';
import { transformSeq } from '@univer-collab/ot';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { connOf, hello, submit } from './room-world';

const SEED = propsSeed(20270291);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

/** operations of every shape on a sheet of `rows` × `cols` */
function opsOf(r: Rng, rows: number, cols: number): Op[] {
    const out: Op[] = [];
    for (let i = r.int(1, 4); i > 0; i--) {
        const k = r.int(0, 9);
        if (k < 4) {
            const cells: Record<number, Record<number, unknown>> = {};
            for (let j = r.int(1, 6); j > 0; j--) (cells[r.int(0, rows - 1)] ??= {})[r.int(0, cols - 1)] = { c: v(`c${j}`) };
            out.push({ t: 'cells.set', sheet: 's1', cells } as never);
        } else if (k < 6) out.push({ t: pick(r, ['rows.insert', 'cols.insert'] as const), sheet: 's1', at: r.int(0, 3), n: r.int(1, 3) } as Op);
        else if (k < 8) out.push({ t: pick(r, ['rows.remove', 'cols.remove'] as const), sheet: 's1', at: r.int(0, 2), n: 1 } as Op);
        else {
            // a target outside the block moved (one inside it is INVALID, 03)
            const from = r.int(0, 2);
            const to = from > 0 && r.int(0, 1) === 0 ? r.int(0, from - 1) : r.int(from + 2, from + 4);
            out.push({ t: pick(r, ['rows.move', 'cols.move'] as const), sheet: 's1', from, n: 1, to } as Op);
        }
    }
    return out;
}

/** a block of h × w cells set at once */
function pasteOf(r: Rng): Op {
    const r0 = r.int(0, 8);
    const c0 = r.int(0, 8);
    const h = r.int(4, 20);
    const w = r.int(3, 14);
    const cells: Record<number, Record<number, unknown>> = {};
    for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) (cells[r0 + i] ??= {})[c0 + j] = { c: v(`p${i}.${j}`) };
    return { t: 'cells.set', sheet: 's1', cells } as never;
}

describe('work-meter: the meter alone decides how much transforming a changeset may cost', () => {
    it('M1, REQ-S6 / REQ-P25: refused TOO_OLD exactly when its base is too far behind or the metered work exceeds the budget', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const maxBehind = r.int(2, 8);
                const budget = pick(r, [r.int(5, 60), r.int(60, 400), r.int(400, 3000), 1_000_000]);
                const storage = new MemoryStorage();
                const events: string[] = [];
                const room = await Room.create('doc', storage, book(1, 30, 30), { clientId: (k) => k, limits: { MAX_BEHIND: maxBehind, MAX_TRANSFORM_WORK: budget, SNAPSHOT_EVERY: 1000 }, onEvent: (e) => void (e.type === 'failed' && events.push(e.msg)) });
                const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                const b = connOf('b', { user: 'ub', role: 'writer' }, 'kb');
                for (const c of [a, b]) await room.join(c.conn, hello(c.key, { conn: 1 }), c.identity, c.key);
                const n = r.int(1, maxBehind + 3);
                let aSeq = 0;
                for (let i = 0; i < n; i++) {
                    aSeq++;
                    await room.receive(a.conn, submit(aSeq, room.head, opsOf(r, 30, 30)));
                }
                await room.idle();
                const head = room.head;
                const behind = r.int(0, head);
                const base = head - behind;
                // now and then a paste (a block of cells, R5T-A2): against one-cell edits the meter charges a row of it, a
                // pair at a time, not every cell
                const paste = r.int(0, 1) === 0;
                const ops = paste ? [pasteOf(r), ...(r.int(0, 1) === 0 ? opsOf(r, 30, 30) : [])] : opsOf(r, 30, 30);
                const log = (await storage.load('doc'))!.entries;
                const concurrent = log.filter((e) => e.rev > base).flatMap((e) => e.ops);
                await room.receive(b.conn, submit(1, base, ops));
                await room.idle();
                const ans = b.frames.find((f) => (f.type === 'ack' || f.type === 'reject') && f.seq === 1) as { type: string; code?: string } | undefined;
                const want = behind > maxBehind ? 'TOO_OLD' : (() => {
                    if (behind === 0) return 'ack';
                    const t = transformSeq(concurrent, ops, budget);
                    return t.exceeded ? 'TOO_OLD' : t.conflict ? 'CONFLICT' : 'ack';
                })();
                const got = ans === undefined ? 'nothing' : ans.type === 'ack' ? 'ack' : String(ans.code);
                count(`${want === 'TOO_OLD' ? (behind > maxBehind ? 'too far behind' : 'too much work') : want}`);
                holds(events.length === 0 && !room.dead, 'REQ-S6', () => `the room stopped: ${show(events)}`);
                if (got === 'ack') count('acked');
                if (got === 'ack' && paste && behind > 0) count('a paste acked after concurrent changes');
                // past the meter, the transformed changeset may still not apply or be too large (REQ-S6 steps 5d, 5e)
                holds(got === want || (want === 'ack' && (got === 'TOO_LARGE' || got === 'APPLY_FAILED')), 'REQ-S6 / REQ-P25', () => `a changeset ${behind} behind (MAX_BEHIND ${maxBehind}, budget ${budget}, ${concurrent.length} operations since its base, ${ops.length} of its own) was answered ${show(ans)}; the meter says ${want}`);
                await room.close();
            })
        );
        console.log(show(tally));
        coverage((tally['too much work'] ?? 0) > 30 && (tally.acked ?? 0) > 100 && (tally['too far behind'] ?? 0) > 30 && (tally['a paste acked after concurrent changes'] ?? 0) > 20, 'generator', () => show(tally));
    });
});
