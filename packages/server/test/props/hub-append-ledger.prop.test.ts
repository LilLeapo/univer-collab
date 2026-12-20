/**
 * Family append-ledger (40 bugs): the hub's ledger of failed appends (06 §2.8) and what the hub and the rooms do with it.
 *
 * - L1, REQ-S44 / REQ-S70 / REQ-S71 / REQ-S72 / REQ-S77 / REQ-S78 / REQ-S91 / REQ-S103 / REQ-S125 / REQ-S130 / REQ-S153 /
 *   REQ-S154 / REQ-S168 / REQ-S176 / REQ-S177 / REQ-S180 / REQ-S206: one document's writes played on the hub's guard
 *   as a room plays it, and on a reference written from the spec's text (`spec-ledger.ts`, `ledger-world.ts`): every
 *   answer of the hub is the reference's.
 * - L7, REQ-S57 / REQ-S70 / REQ-S78 / REQ-S91 / REQ-S154: the same with one writer whose probes the storage refuses,
 *   mostly with the mark: two refusals with the mark (a plain one between them changes nothing) and the changeset goes
 *   (REQ-S78); a refusal told late, or with the number of an earlier refusal, marks only the record it answers (REQ-S154
 *   point 1). Many short worlds (4 000).
 * - L2, §3.10 / REQ-S44 / REQ-S77 / REQ-S101 / REQ-S130 / REQ-S154 / REQ-S168 / REQ-S169 / REQ-S177 / REQ-S179 /
 *   REQ-S180: a room tells its guard what the pipeline says it tells (`room-guard-world.ts`, G1–G8).
 * - L5, REQ-S32 / REQ-S154 point 1 / REQ-S155 / LIM-139: a refusal is told to the ledger exactly when the hub's transport
 *   handed it over; a connection is dismissed once, at the first answer that says a frame was not, and the operator
 *   hears of faults only (`hub-send-world.ts`).
 * - L3, REQ-S44 point 4 / REQ-S102 / REQ-S125 / REQ-S126 / REQ-S141: with MAX_KEPT_ROOMS rooms kept, a room let go later is
 *   unloaded and the kept ones stay; a reader of a document down without a room is served, a writer whose changeset would
 *   wait is sent away before the load, and one of a document up again is let in; once everything has expired nothing is
 *   left (`hub-sweep-world.ts`, `keptWorld`).
 * - L4, REQ-S206 / REQ-S207: the room of a document whose ledger sent a writer away within APPEND_WAITER_MS is kept when
 *   its last member leaves, even when the release's flush forgets the ledger (`heldBackWorld`).
 * - L6, REQ-S44 point 4 / REQ-S91 / REQ-S92 / REQ-S126 / REQ-S129 / REQ-S141: beyond MAX_LEDGERS, the hub's ledgers, those
 *   set aside and the order of the sweep are those of REQ-S141 point 2 written from the text (`capWorld`).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { hubSendWorld } from './hub-send-world';
import { ledgerWorld } from './ledger-world';
import { roomGuardWorld } from './room-guard-world';
import { capWorld, heldBackWorld, keptWorld, type SweepResult } from './hub-sweep-world';

const SEED = propsSeed(20270201);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;

/** runs a world of `hub-sweep-world.ts` and adds up its tallies */
const sweeps = (world: (r: ReturnType<typeof rngOf>) => Promise<SweepResult>, tally: Record<string, number>, ids: string) =>
    fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
        const w = await world(rngOf(g));
        for (const [k, n] of Object.entries(w.tally)) tally[k] = (tally[k] ?? 0) + n;
        holds(w.bad === null, ids, () => w.bad!);
    });

describe('append-ledger: the ledger decides as 06 §2.8 is written', () => {
    it('L1, REQ-S44 / REQ-S154 / REQ-S168 / REQ-S176 / REQ-S177 / REQ-S180 / REQ-S206: every answer of the hub\'s ledger is the reference\'s', () => {
        const tally: Record<string, number> = {};
        check(
            SEED,
            200,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const w = ledgerWorld(rngOf(g), { steps: 250, flood: true, faults: false, steps_back: true });
                for (const [k, n] of Object.entries(w.tally)) tally[k] = (tally[k] ?? 0) + n;
                holds(w.diff === null, 'REQ-S44 / REQ-S154 / REQ-S168 / REQ-S176 / REQ-S206', () => w.diff!);
            })
        );
        console.log(show(tally));
        coverage((tally['verdict refuse'] ?? 0) > 50, 'generator', () => show(tally));
    });

    it('L7, REQ-S57 / REQ-S70 / REQ-S78 / REQ-S91 / REQ-S154: one writer, probes refused with the mark: every answer of the hub\'s ledger is the reference\'s', () => {
        const tally: Record<string, number> = {};
        check(
            SEED + 7,
            4000,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const w = ledgerWorld(rngOf(g), { steps: 120, flood: false, faults: false, steps_back: false, probes: true });
                for (const [k, n] of Object.entries(w.tally)) tally[k] = (tally[k] ?? 0) + n;
                holds(w.diff === null, 'REQ-S57 / REQ-S70 / REQ-S78 / REQ-S91 / REQ-S154', () => w.diff!);
            })
        );
        console.log(show(tally));
        coverage((tally['probe marked'] ?? 0) > 200 && (tally['probe plain'] ?? 0) > 100, 'generator', () => show(tally));
    });

    it('L2, §3.10 / REQ-S44 / REQ-S77 / REQ-S101 / REQ-S130 / REQ-S154 / REQ-S168 / REQ-S177 / REQ-S180: a room tells its guard what the pipeline says', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 1,
            400,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const w = await roomGuardWorld(rngOf(g), 80);
                for (const [k, n] of Object.entries(w.tally)) tally[k] = (tally[k] ?? 0) + n;
                holds(w.bad === null, 'REQ-S44 / REQ-S77 / REQ-S101 / REQ-S130 / REQ-S154 / REQ-S168 / REQ-S177 / REQ-S180', () => w.bad!);
            })
        );
        console.log(show(tally));
        coverage((tally['probe refused plainly'] ?? 0) > 5 && (tally['refusal answered later-reject'] ?? 0) > 3 && (tally['flush down'] ?? 0) > 5 && (tally.opened ?? 0) > 30, 'generator', () => show(tally));
    });

    it('L5, REQ-S32 / REQ-S154 point 1 / REQ-S155 / LIM-139: a refusal is told when the transport handed it over, and only then', async () => {
        const tally: Record<string, number> = {};
        const unhandled: unknown[] = [];
        const catcher = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', catcher);
        try {
            await checkAsync(
                SEED + 5,
                300,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const w = await hubSendWorld(rngOf(g), unhandled);
                    for (const [k, n] of Object.entries(w.tally)) tally[k] = (tally[k] ?? 0) + n;
                    holds(w.bad === null, 'REQ-S32 / REQ-S154 / REQ-S155', () => w.bad!);
                })
            );
        } finally {
            process.off('unhandledRejection', catcher);
        }
        console.log(show(tally));
        coverage(['none', 'true', 'false', 'throw', 'later-true', 'later-false', 'later-reject', 'thenable-true', 'thenable-reject'].every((a) => (tally[`reject ${a}`] ?? 0) > 3), 'generator', () => show(tally));
    });

    it('L3, REQ-S44 point 4 / REQ-S102 / REQ-S125 / REQ-S126 / REQ-S141: rooms kept up to MAX_KEPT_ROOMS, writers sent away before the load, and nothing left once it expired', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(SEED + 3, 30, sweeps(keptWorld, tally, 'REQ-S44 / REQ-S102 / REQ-S125 / REQ-S126 / REQ-S141'));
        console.log(show(tally));
        coverage((tally['a writer sent away before the load (REQ-S125)'] ?? 0) > 3 && (tally['a writer of a document up again let in'] ?? 0) > 3, 'generator', () => show(tally));
    });

    it('L4, REQ-S206 / REQ-S207: a room whose ledger held a writer back is kept when its last member leaves', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(SEED + 4, 150, sweeps(heldBackWorld, tally, 'REQ-S206 / REQ-S207'));
        console.log(show(tally));
        coverage((tally['the ledger went in the release'] ?? 0) > 3 && (tally['the writer came back'] ?? 0) + (tally['the writer came back and stored'] ?? 0) > 5, 'generator', () => show(tally));
    });

    it('L6, REQ-S44 point 4 / REQ-S91 / REQ-S92 / REQ-S126 / REQ-S129 / REQ-S141: beyond MAX_LEDGERS the sweep is REQ-S141 point 2\'s', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(SEED + 6, 60, sweeps(capWorld, tally, 'REQ-S44 / REQ-S91 / REQ-S92 / REQ-S126 / REQ-S129 / REQ-S141'));
        console.log(show(tally));
        const each = ['set aside', 'forgotten over the cap', 'the cap stopped at a failed append', 'a sweep moved SWEEP_STEPS', 'put back (its seen passed M)', 'put back (a store)', 'put back (a failure)', 'a late refusal with the mark (no failure)', 'forgotten stale'];
        coverage(each.every((k) => (tally[k] ?? 0) > 3), 'generator', () => show(tally));
    });
});
