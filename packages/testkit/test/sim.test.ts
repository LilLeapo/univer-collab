/**
 * L5: whole-system simulation on the reference model (fast, so it runs in bulk). The same harness with real
 * Univer instances lives in packages/client/test/sim.univer.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { Hub } from '../../server/src/index';
import { modelKit, simulate, type SimKit, type SimReport } from '../src/sim';

const RUNS = Number(process.env.SIM_RUNS ?? 300);
/** QB4 of the OT review (round 7): a turn of the event loop between two runs; `simulate` awaits only microtasks, and a file
 * that runs past about a minute without one ends in vitest's RPC timeout (exit 1) although every test passed */
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

function total(reports: SimReport[]) {
    const sum = { edits: 0, commits: 0, discarded: 0, uncertain: 0, restarts: 0, cuts: 0, marked: 0, slices: 0, held: 0, replays: 0, stops: 0, resyncs: {} as Record<string, number> };
    for (const r of reports) {
        sum.edits += r.edits;
        sum.commits += r.commits;
        sum.discarded += r.discarded;
        sum.uncertain += r.uncertain;
        sum.restarts += r.restarts;
        sum.cuts += r.cuts;
        sum.marked += r.marked;
        sum.slices += r.slices;
        sum.held += r.held;
        sum.replays += r.replays;
        sum.stops += r.stops;
        for (const [k, v] of Object.entries(r.resyncs)) sum.resyncs[k] = (sum.resyncs[k] ?? 0) + v;
    }
    return sum;
}

describe('simulation: sessions, hub and storage under a random schedule', () => {
    it(`REQ-G2: on a quiet network, where only the order of deliveries varies, concurrent changes are transformed and committed (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 1000 + i, weights: { cut: 0, restart: 0, storage: 0, timer: 0, outage: 0, snapfail: 0, jump: 0, sendfail: 0 } }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.commits).toBeGreaterThan(RUNS * 20);
        // conflicts happen (the generator makes operations that have no rule against each other), but they are the exception
        const conflicts = (sum.resyncs.conflict ?? 0) + (sum.resyncs.CONFLICT ?? 0);
        expect(conflicts).toBeGreaterThan(0);
        expect(conflicts).toBeLessThan(sum.commits / 4);
        console.log('quiet', JSON.stringify(sum));
    });

    it(`faults: connections break, timers fire early, the storage fails, the server crashes (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 2000 + i, steps: 400, clients: 2 + (i % 3) }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.cuts).toBeGreaterThan(RUNS);
        expect(sum.restarts).toBeGreaterThan(0);
        console.log('faults', JSON.stringify(sum));
    });

    it(`INV-10 / REQ-G3: with faults, every change is in the history or reported as discarded (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 3000 + i, steps: 400, accounting: true, gen }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.marked).toBeGreaterThan(RUNS * 10);
        expect(sum.discarded).toBeGreaterThan(0);
        console.log('accounting', JSON.stringify(sum));
    });

    it(`small limits: snapshots, log trimming, too-old changesets, catch-up replaced by snapshots (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        // a budget of a few dozen pairs (05 §14: 100 units a pair), on the server and in the sessions (REQ-P25, REQ-C35)
        const room = { limits: { SNAPSHOT_EVERY: 5, MAX_BEHIND: 6, MAX_TRANSFORM_WORK: 3000, MAX_CATCHUP_CHARS: 1500 } };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 4000 + i, steps: 400, room, uncertain: true }));
            await turn();
        }
        const sum = total(reports);
        expect((sum.resyncs.server ?? 0) + (sum.resyncs.TOO_OLD ?? 0)).toBeGreaterThan(0);
        expect(sum.resyncs['too-much-work'] ?? 0).toBeGreaterThan(0);
        console.log('limits', JSON.stringify(sum));
    });

    // R2P-17: the combinations the first rounds never ran
    const NO_REMOVALS = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };

    it(`INV-10 [R2P-6, R2P-17]: accounting with small limits, where the server forgets clients (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const room = { limits: { SNAPSHOT_EVERY: 5, MAX_BEHIND: 6, MAX_TRANSFORM_WORK: 20_000, MAX_CATCHUP_CHARS: 1500 } };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 7000 + i, steps: 400, accounting: true, uncertain: true, gen: NO_REMOVALS, room }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.marked).toBeGreaterThan(RUNS * 10);
        expect((sum.resyncs.server ?? 0) + (sum.resyncs.TOO_OLD ?? 0)).toBeGreaterThan(0);
        // "uncertain" must stay the exception, or it would say nothing
        expect(sum.uncertain).toBeLessThan(sum.discarded / 20);
        console.log('accounting+limits', JSON.stringify(sum));
    });

    it(`INV-10 [R2P-3, R2P-17]: two clients start with the same key (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 8000 + i, steps: 400, clients: 3 + (i % 2), accounting: true, uncertain: true, sharedKey: true, gen: NO_REMOVALS }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.marked).toBeGreaterThan(RUNS * 10);
        console.log('shared key', JSON.stringify(sum));
    });

    it(`INV-10 [R2P-17]: readers among the writers (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 9000 + i, steps: 400, clients: 4, readers: 1 + (i % 2), accounting: true, gen: NO_REMOVALS }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.resyncs.FORBIDDEN ?? 0).toBeGreaterThan(0);
        console.log('readers', JSON.stringify(sum));
    });

    it(`R2P-7 [R2P-17]: long storage outages and late timers (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const weights = { outage: 12, jump: 40, snapfail: 10, sendfail: 20, storage: 10 };
        const room = { limits: { SNAPSHOT_EVERY: 5 } };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 10_000 + i, steps: 500, accounting: true, gen: NO_REMOVALS, weights, room }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.commits).toBeGreaterThan(RUNS);
        console.log('outages', JSON.stringify(sum));
    });

    it(`R3P-4 / REQ-P24: closes lag behind what was written, so a session's own old hello may arrive after its new one (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const weights = { up: 120, cut: 30, timer: 80, jump: 40, sendfail: 20 };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 11_000 + i, steps: 400, accounting: true, gen: NO_REMOVALS, lagging: true, weights }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.marked).toBeGreaterThan(RUNS * 10);
        console.log('lagging closes', JSON.stringify(sum));
    });

    // R4P-A4: a catch-up whose entries cost any transform work goes on from a timer after each entry, so the
    // scheduler's deliveries (which wait behind it), edits, cuts, restarts and late timers fall between its slices
    const ONE_ENTRY_A_SLICE = { CATCHUP_SLICE_WORK: 1 };

    it(`R4P-A4 / REQ-C39 / REQ-C40: catch-ups in slices of one entry, with everything else in between; accounting (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const weights = { cut: 40, timer: 120, jump: 20 };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 12_000 + i, steps: 400, clients: 2 + (i % 3), accounting: true, gen: NO_REMOVALS, weights, session: ONE_ENTRY_A_SLICE }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.marked).toBeGreaterThan(RUNS * 10);
        // the sliced path is taken, and frames do arrive while a catch-up is unfinished
        expect(sum.slices).toBeGreaterThan(RUNS);
        expect(sum.held).toBeGreaterThan(RUNS / 10);
        console.log('catch-up in slices', JSON.stringify(sum));
    });

    it(`R4P-A4 / REQ-C39 / REQ-C40: the same with small limits, where catch-ups are replaced by snapshots and too much work makes sessions reload (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const room = { limits: { SNAPSHOT_EVERY: 5, MAX_BEHIND: 6, MAX_TRANSFORM_WORK: 20_000, MAX_CATCHUP_CHARS: 1500 } };
        const weights = { cut: 40, timer: 120 };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 13_000 + i, steps: 400, accounting: true, uncertain: true, gen: NO_REMOVALS, room, weights, session: ONE_ENTRY_A_SLICE }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.slices).toBeGreaterThan(0);
        expect((sum.resyncs.server ?? 0) + (sum.resyncs.TOO_OLD ?? 0)).toBeGreaterThan(0);
        console.log('catch-up in slices + limits', JSON.stringify(sum));
    });

    // R6P-B7: what only a frame delivered twice, or a stop at the wrong moment, shows (the sabotages B-X1, B-X5, B-X8)
    it(`R6P-B7 / REQ-P4 / REQ-P1 / REQ-C29: submits and entries delivered twice, sessions stopped between a reject and the snapshot it asked for; accounting (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        // exclusive operations, which this room does not take, make rejects (UNSUPPORTED) that a stop can follow
        const gen = { weights: { ...NO_REMOVALS.weights, exclusive: 12 } };
        const weights = { replayUp: 40, replayDown: 40 };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 14_000 + i, steps: 400, clients: 3 + (i % 2), accounting: true, gen, weights, stops: 0.3 }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.marked).toBeGreaterThan(RUNS * 10);
        expect(sum.replays).toBeGreaterThan(RUNS * 5);
        expect(sum.stops).toBeGreaterThan(RUNS / 10);
        console.log('replays and stops', JSON.stringify(sum));
    });

    it('ENG-10: a run is determined by its seed: the same seed gives the same run, another seed another one', async () => {
        const profiles = [
            { steps: 300 },
            { steps: 300, accounting: true, uncertain: true, sharedKey: true, gen: NO_REMOVALS },
            { steps: 300, room: { limits: { SNAPSHOT_EVERY: 5, MAX_BEHIND: 6 } }, uncertain: true, readers: 1, clients: 4 },
        ];
        for (const profile of profiles) {
            const first = JSON.stringify(await simulate({ seed: 4242, ...profile }));
            expect(JSON.stringify(await simulate({ seed: 4242, ...profile }))).toBe(first);
            expect(JSON.stringify(await simulate({ seed: 4243, ...profile }))).not.toBe(first);
        }
        // and a failure names the seed to run again
        const base = modelKit({}, false);
        const broken = { client: (name: string, i: number) => ({ ...base.client(name, i), state: () => 'not what the server has' }) };
        await expect(simulate({ seed: 77, steps: 50, kit: broken })).rejects.toThrow(/^seed 77: c0 differs from the server/);
    });

    it('REQ-T2: a kit\'s settle hook is asked only once the steps are over, for every client, and awaited (the Univer kits wait for the formula engine there, not after every edit)', async () => {
        const base = modelKit({}, false);
        const log: string[] = [];
        let edits = 0;
        let waited = 0;
        const kit: SimKit = {
            client: (name, i) => {
                const c = base.client(name, i);
                return {
                    ...c,
                    edit: (rng, tag) => {
                        edits++;
                        return c.edit(rng, tag);
                    },
                    settle: async () => {
                        log.push(`${name}@${edits}`);
                        await new Promise<void>((r) => setTimeout(r, 0));
                        waited++;
                    },
                };
            },
        };
        await simulate({ seed: 31, steps: 80, clients: 3, kit });
        expect(edits).toBeGreaterThan(0);
        expect(new Set(log)).toEqual(new Set(['c0', 'c1', 'c2'].map((n) => `${n}@${edits}`)));
        expect(waited).toBe(log.length);
    });

    it('REQ-P30: a run in which the server sent a frame the client\'s parser refuses fails, and says so', async () => {
        const accept = Hub.prototype.accept;
        let injected = false;
        const spy = vi.spyOn(Hub.prototype, 'accept').mockImplementation(function (this: Hub, sink) {
            return accept.call(this, {
                send: (raw) => {
                    sink.send(raw);
                    if (!injected && raw.startsWith('{"type":"welcome"')) {
                        injected = true;
                        sink.send('{"type":"ack","seq":1}');
                    }
                },
                close: () => sink.close(),
            });
        });
        try {
            await expect(simulate({ seed: 5, steps: 30 })).rejects.toThrow(/^seed 5: the server sent 1 frame\(s\) the client's parser refuses \(REQ-P30\), the first: .*ack: bad shape/);
        } finally {
            spy.mockRestore();
        }
    });

    it(`opaque and exclusive operations enabled on the server (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        const room = { families: ['cf', 'dv'], allowExclusive: true };
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 5000 + i, room, gen: {}, families: ['cf', 'dv'] }));
            await turn();
        }
        console.log('opaque', JSON.stringify(total(reports)));
    });
});
