/**
 * Round 9 of the protocol review, the simulation's own checks (record docs/reviews/2026-12-09-r9-triage-protocol.md,
 * R9P-B9 and QB4 of reviewer B):
 *
 * - T13: a session that still holds edits when the run ends (the `close()` after it settled hands something back) fails
 *   the run. Reviewer B's killer: an editor that hands over one operation more at every final flush.
 * - T11: a loss reported as uncertain in a run where nothing can make a session unsure fails it. Reached without a
 *   session that misreports: two sessions that start with one key (`sharedKey`) are made unsure, and say "uncertain" as
 *   they must; the same run with `uncertain: false` has to fail on it.
 * - QB4: the accounting takes at most 8 clients (the marks of inserts of more collide); `simulate` says so instead of
 *   failing runs with false INV-6 and INV-10.
 */
import type { Op } from '@univer-collab/ot';
import type { SimKit } from '../src/sim';
import { describe, expect, it } from 'vitest';
import { modelKit, simulate } from '../src/sim';

describe('R9P-B9: the checks of the simulation can fail', () => {
    it('T13 / INV-10: an editor that keeps one operation back at every final flush fails the run ("was settled but still held")', async () => {
        const base = modelKit({ weights: { opaque: 0, exclusive: 1 } }, false);
        const phantom = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 'phantom', t: 1 } } } } } as Op;
        const kit: SimKit = {
            client: (name, index) => {
                const c = base.client(name, index);
                const flush = c.editor.flush.bind(c.editor);
                c.editor.flush = (final?: boolean) => (final ? [...flush(final), phantom] : flush(final));
                return c;
            },
        };
        await expect(simulate({ seed: 1, clients: 2, steps: 60, kit })).rejects.toThrow(/was settled but still held/);
    });

    it('T11 / INV-10: a run where sessions are made unsure (two start with one key, REQ-P10) and report a loss as uncertain fails when the run does not allow it ("where nothing can make it unsure")', async () => {
        const failed: string[] = [];
        let unsure = 0;
        for (let seed = 8000; seed < 8040 && failed.length === 0; seed++) {
            const allowed = await simulate({ seed, steps: 400, sharedKey: true, uncertain: true });
            unsure += allowed.uncertain;
            if (allowed.uncertain === 0) continue;
            await simulate({ seed, steps: 400, sharedKey: true, uncertain: false }).catch((e: Error) => failed.push(e.message.split('\n')[0]!));
        }
        expect(unsure).toBeGreaterThan(0);
        expect(failed.length).toBe(1);
        expect(failed[0]).toMatch(/reported a loss as uncertain where nothing can make it unsure/);
    }, 120_000);

    it('QB4: the accounting is refused for more than 8 clients, taken for 8', async () => {
        await expect(simulate({ seed: 1, clients: 9, steps: 10, accounting: true })).rejects.toThrow(/at most 8 clients, not 9/);
        const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };
        const r = await simulate({ seed: 1, clients: 8, steps: 200, accounting: true, gen });
        expect(r.marked).toBeGreaterThan(0);
    }, 60_000);
});
