/**
 * Round 16 of the protocol review, R16P-B4 (3) (record .review-scratch/r16-protocol-fix/record-b.md, then the round's
 * triage record): the simulation did not listen to the sessions' `stopped` events, and nothing in it stopped a session by
 * a fatal error (that failed the run). Reviewer B broke the session on purpose (`s3-sabotage-fi.test.ts`, 5.2): a `stopped`
 * that reported nothing passed 150 of 150 runs. Now the scheduler also stops a session by a fatal frame (`fatalStops`),
 * what a `stopped` event reports counts for INV-10 (08) as a `resync` event and `close()` do, and a session that emits
 * `stopped` where nothing stopped it by a fatal error fails the run (07 §1.3). Measured here against four sabotages.
 */
import type { SimOptions } from '../src/sim';
import { describe, expect, it } from 'vitest';
import { Session } from '../../client/src/index';
import { simulate } from '../src/sim';

const RUNS = Number(process.env.SIM_RUNS ?? 40);
/** no removals: they take a mark away with what they remove (the accounting's condition) */
const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };
const turn = () => new Promise((r) => setImmediate(r));

/** K33's profile with stops of both kinds, the replacement, repeats and lagging closes */
const K38 = (seed: number, extra: Partial<SimOptions> = {}): SimOptions => ({ seed, steps: 300, clients: 3, accounting: true, reentry: 0.3, fragile: 0.03, stopsInFlight: 0.02, fatalStops: 0.03, uncertain: true, replaceStopped: true, lagging: true, weights: { replayUp: 3, replayDown: 3 }, gen, ...extra });

type Emit = (this: Session, event: string, info: unknown) => void;
type Lost = { code?: string; discarded: unknown[]; uncertain: unknown[] };
const P = Session.prototype as unknown as { emit: Emit; close: (this: Session) => Lost };

/** the runs of `profile` that fail while `patch` is in place (restored after each), and the first reason */
async function found(profile: (seed: number) => SimOptions, from: number, patch: () => () => void): Promise<{ failed: number; first: string }> {
    let failed = 0;
    let first = '';
    for (let s = 1; s <= RUNS; s++) {
        const restore = patch();
        try {
            await simulate(profile(from + s));
        } catch (e) {
            failed++;
            first ||= String((e as Error).message).slice(0, 200);
        } finally {
            restore();
        }
        if (s % 10 === 0) await turn();
    }
    return { failed, first };
}

const onEmit = (f: (orig: Emit, self: Session, event: string, info: unknown) => void) => () => {
    const orig = P.emit;
    P.emit = function (this: Session, event: string, info: unknown) {
        f(orig, this, event, info);
    };
    return () => void (P.emit = orig);
};

describe('R16P-B4 (3) / 08 INV-10, 07 §1.3: the simulation counts what `stopped` reports', () => {
    it(`${RUNS} runs with fatal stops pass, and the stopped events report edits that are counted`, async () => {
        let stops = 0;
        let told = 0;
        const restore = onEmit((orig, self, event, info) => {
            if (event === 'stopped') told += (info as Lost).discarded.length + (info as Lost).uncertain.length;
            orig.call(self, event, info);
        })();
        try {
            for (let s = 1; s <= RUNS; s++) {
                stops += (await simulate(K38(160_000 + s))).stops;
                if (s % 10 === 0) await turn();
            }
        } finally {
            restore();
        }
        console.log(`R16P-B4: ${RUNS} runs, ${stops} stops, ${told} edit(s) reported in stopped events`);
        expect(stops).toBeGreaterThan(RUNS);
        expect(told).toBeGreaterThan(RUNS / 4);
    }, 600_000);

    it(`a stopped event that reports nothing (reviewer B's sabotage: 0 of 150 before): found in half the runs at least`, async () => {
        const r = await found((s) => K38(s), 170_000, onEmit((orig, self, event, info) => orig.call(self, event, event === 'stopped' ? { ...(info as Lost), discarded: [], uncertain: [] } : info)));
        console.log(`R16P-B4: nothing reported, found ${r.failed}/${RUNS}: ${r.first}`);
        expect(r.failed).toBeGreaterThanOrEqual(RUNS / 2);
        expect(r.first).toMatch(/neither in the history nor reported \(INV-10\)/);
    }, 600_000);

    it('a stopped event that reports every discarded edit twice: found in half the runs at least', async () => {
        const r = await found((s) => K38(s), 180_000, onEmit((orig, self, event, info) => orig.call(self, event, event === 'stopped' ? { ...(info as Lost), discarded: [...(info as Lost).discarded, ...(info as Lost).discarded] } : info)));
        console.log(`R16P-B4: reported twice, found ${r.failed}/${RUNS}: ${r.first}`);
        expect(r.failed).toBeGreaterThanOrEqual(RUNS / 2);
        expect(r.first).toMatch(/reported 2 times \(INV-10: once\)/);
    }, 600_000);

    it('close() that also emits stopped with what it returns (each edit reported twice), without the accounting: found in half the runs at least', async () => {
        const patch = () => {
            const orig = P.close;
            P.close = function (this: Session) {
                const lost = orig.call(this);
                if (lost.discarded.length + lost.uncertain.length > 0) P.emit.call(this, 'stopped', { code: 'CLOSED', ...lost });
                return lost;
            };
            return () => void (P.close = orig);
        };
        const r = await found((s) => K38(s, { accounting: false, fatalStops: 0, stopsInFlight: 0.03 }), 190_000, patch);
        console.log(`R16P-B4: close() emits stopped too, found ${r.failed}/${RUNS}: ${r.first}`);
        expect(r.failed).toBeGreaterThanOrEqual(RUNS / 2);
        expect(r.first).toMatch(/emitted 1 stopped event\(s\), though nothing stopped it by a fatal error/);
    }, 600_000);

    it('close() that emits an empty stopped event, in runs without stops: found at the end of every run (the last close())', async () => {
        const patch = () => {
            const orig = P.close;
            P.close = function (this: Session) {
                const lost = orig.call(this);
                P.emit.call(this, 'stopped', { code: 'CLOSED', discarded: [], uncertain: [] });
                return lost;
            };
            return () => void (P.close = orig);
        };
        const r = await found((s) => K38(s, { accounting: false, fatalStops: 0, stopsInFlight: 0, steps: 100 }), 200_000, patch);
        console.log(`R16P-B4: close() emits an empty stopped, found ${r.failed}/${RUNS}: ${r.first}`);
        expect(r.failed).toBe(RUNS);
        expect(r.first).toMatch(/emitted a stopped event when it was closed at the end/);
    }, 600_000);
});
