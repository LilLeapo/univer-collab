/**
 * The property of the seventh adapter round (04 REQ-AD96): after any run of local commands, mutations an application
 * executes itself, remote operations, undo and redo, and loads (the first one into a Univer made from an imported
 * workbook with its own date system and calculation settings, later ones after a resync), every client's Univer, the
 * author's included, shows what a fresh Univer made from its model shows: cell by cell through `getCell`, numbers by
 * `Object.is`, with their types, the workbook's name, date system and calculation settings, sheet names, sizes and
 * merges (`shownState`), and what readers that tell an empty text from no value and -0 from 0 compute over every cell
 * (`readersDiff`).
 *
 * The runs are grouped by failure model (testkit `engine-user.ts`), each alone and all mixed, 2 or 3 clients through
 * real sessions, a hub and a `MemoryStorage` (testkit `sim.ts`, with its faults), driven and compared by testkit
 * `engine-sim.ts`. A run counts as failed when the
 * simulation fails (INV-C1, INV-13, an engine that does not come to rest) or a client shows another value than the fresh
 * Univer; what failed is printed by model.
 *
 * R7_RUNS (runs per model, default 4), R7_STEPS (steps per run, default 160), R7_MODELS (a comma-separated subset),
 * R7_SEED (first seed, default 71000), R7_LOG=1 (print every failure). R7_TOLERATE=1 reports without failing (to
 * measure old code). R7_PACE=ms: each step waits that long (testkit `engine-sim.ts`), so that the engine's debounce
 * fires between steps as on a loaded machine.
 *
 * Round 8 (the record 2026-12-09-r8-triage-adapters): the oracle compares every client with every other one with no
 * excuse as well (04 REQ-AD111, testkit `engine-sim.ts` `compareUnivers`), and reviewer B's `engineMix` model is a group.
 *
 * Seeds that failed while the fix was made and pass now (the record 2026-12-09-r7-triage-adapters): 71002 (sheet names,
 * REQ-AD97), 71206 and 71208 (formula cells in a blocked array's way, REQ-AD106), 71200, 71203, 80204 and 71736 (the
 * follow-ups of a calculation's end in one step, REQ-AD107), 80314 (an engine blank while a clear is pending, REQ-AD80),
 * 71224 (an orphan member's empty text, LIM-AD24); under load, or with R7_PACE=12: 71716 (a circular member of a
 * shared formula, REQ-AD109) and 71202 (an array state set a few awaits after it was dropped, REQ-AD110). Some need the
 * runs before them in the same process (Univer's random ids and the timing of its engine): run the group, not the seed
 * alone.
 */
import { describe, expect, it } from 'vitest';
import { type AnyModel, MORE_MODELS } from '../../testkit/src/engine-more';
import { FAILURE_MODELS } from '../../testkit/src/engine-user';
import { kind, runModel } from '../../testkit/src/engine-sim';

const RUNS = Number(process.env.R7_RUNS ?? 4);
const STEPS = Number(process.env.R7_STEPS ?? 160);
const FIRST = Number(process.env.R7_SEED ?? 71000);
const ONLY = process.env.R7_MODELS ? process.env.R7_MODELS.split(',') : undefined;
const LOG = process.env.R7_LOG === '1';
const TOLERATE = process.env.R7_TOLERATE === '1';
/** R7_ENDLESS=0: no counts, range ends or sizes of ±Infinity (where they are not refused, Univer itself may loop: old code only) */
const ENDLESS = process.env.R7_ENDLESS !== '0';
/** R7_TRACE=1: every action of every client, with the sheets after it; R7_TRACE=<seed>: of that run only (R7_WATCH too) */
const TRACE_SEED = Number(process.env.R7_TRACE ?? 0);
const TRACE = process.env.R7_TRACE === '1';

function threadCpu(): number {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
}


// round 8: reviewer B's `engineMix` (testkit `engine-more.ts`) after the others, so that their seeds stay as they were
// round 9: `crossing` and `shared` after `engineMix` (R9A-A7, R9A-B5), and `wide`, every model of arrays and shared formulas mixed
// round 11: `props` and `volatile` (R11A-B5) after `wide`, so that the seeds of every group before them stay as they were
const GROUPS: Array<[string, readonly AnyModel[]]> = [
    ...FAILURE_MODELS.map((m) => [m, [m]] as [string, AnyModel[]]),
    ['mixed', FAILURE_MODELS],
    ...MORE_MODELS.filter((m) => m !== 'props' && m !== 'volatile' && m !== 'killers' && m !== 'structureUndo' && m !== 'spans').map((m) => [m, [m]] as [string, AnyModel[]]),
    ['wide', ['arrays', 'structure', 'cycles', 'engineMix', 'crossing', 'shared']],
    ['props', ['props']],
    // round 11: volatile functions (RANDARRAY, R11A-B1; a spill of random width, R11A-A5) with the props model's readers
    // and wide `ref`s; the cells a volatile value may reach are left out of the comparison, computed (LIM-AD35)
    ['volatile', ['volatile', 'props']],
    // round 12: the formulas the engine never ends (R12A-B5, REQ-AD144), typed and made by a removal of the structure
    // model, with their readers; after `volatile`, so that the seeds of every group before stay as they were
    ['killers', ['killers', 'structure']],
    // round 15 (R15A-B3, reviewer B's r01): the structure model's actions each followed by undos and redos (testkit
    // `engine-more.ts` `structureUndo`), with the structure model's own; last, so that the seeds of every group before
    // stay as they were (the structure group's own seeds above, 71200 and 80200 among them, are kept as they are)
    ['structureUndo', ['structureUndo', 'structure']],
    // round 18 (R18A-B1, REQ-AD192): three-dimensional references and readers of shifted rows, then the author's own structure
    // commands, which the formula plugin follows, on a sheet they read (testkit `engine-more.ts` `spans`), alone: with the
    // structure model's arrays the stable result's run after each edit computed the author's value of before away (REQ-AD122
    // point 2) and the reverted fix passed; last, so that the seeds of every group before stay as they were
    ['spans', ['spans']],
];

describe('R7 property: every client shows what a fresh Univer made from its model shows [REQ-AD96]', () => {
    for (const [index, [name, models]] of GROUPS.entries()) {
        if (ONLY && !ONLY.includes(name)) continue;
        it(`${name} (${RUNS} runs of ${STEPS} steps)`, async () => {
            const reached = new Map<string, number>();
            const cpu0 = threadCpu();
            const wall0 = Date.now();
            // round 18 (REQ-AD192): in the spans group, the author at rest after each of its structure commands against a fresh
            // Univer of what it holds (`checkAfter`): at the end of a run a reload or a later write had computed it away
            const checkAfter = name === 'spans' ? /^spans\.(insert|remove|move)/ : undefined;
            const outcomes = await runModel(name, models, FIRST + index * 100, reached, { runs: RUNS, steps: STEPS, endless: ENDLESS, trace: TRACE, traceSeed: TRACE_SEED > 1 ? TRACE_SEED : undefined, checkAfter });
            const spent = `thread CPU ${Math.round(threadCpu() - cpu0)} ms, wall ${Date.now() - wall0} ms`;
            const failedRuns = outcomes.filter((o) => o.failed.length);
            const kinds = new Map<string, number>();
            for (const o of failedRuns) for (const k of new Set(o.failed.map(kind))) kinds.set(k, (kinds.get(k) ?? 0) + 1);
            const limitedRuns = outcomes.filter((o) => o.limited.length);
            const lim = new Map<string, number>();
            for (const o of limitedRuns) {
                for (const l of o.limited) {
                    const reader = /^(\S+)(?: reader)?: c\d+ readers h\d+ \S+ ([^:]+):/.exec(l);
                    const key = reader ? `${reader[1]} ${reader[2]}` : l.split(':')[0]!;
                    lim.set(key, (lim.get(key) ?? 0) + 1);
                }
            }
            console.log(`R7 property ${name}: ${failedRuns.length}/${outcomes.length} runs failed`, JSON.stringify([...kinds]), `limitations in ${limitedRuns.length} runs: ${JSON.stringify([...lim].sort())}`, 'actions', JSON.stringify([...reached].sort()), spent);
            if (LOG) for (const o of failedRuns) console.log(`  seed ${o.seed}: ${o.failed.join('\n    ')}`);
            if (LOG) for (const o of limitedRuns) console.log(`  seed ${o.seed} limited: ${o.limited.slice(0, 6).join('\n    ')}`);
            if (!TOLERATE) expect(failedRuns.map((o) => `seed ${o.seed}: ${o.failed[0]}`)).toEqual([]);
            // round 18 (REQ-AD192): the spans group wrote three-dimensional formulas and readers and ran structure commands
            if (name === 'spans') {
                const names = [...reached.keys()];
                expect(names, 'the spans model wrote spans and readers').toEqual(expect.arrayContaining(['spans.span', 'spans.reader']));
                expect(names.some((n) => /^spans\.(insert|remove|move)/.test(n)), 'a structure command of the spans model ran').toBe(true);
            }
        });
    }
});

// The seeds of the structure group that failed while the fix was made and that fail alone (without the groups before
// them in the process), in every run at any size: 71206 and 71208 (REQ-AD106, the copies on formula cells in a blocked
// array's way), 80201 and 80204 (REQ-AD107, a forced full calculation is not the follow-up). About 6 s of thread CPU.
describe('R7 property: the seeds that failed while the fix was made [REQ-AD106, REQ-AD107]', () => {
    for (const [first, runs] of [[71200, 10], [80200, 5]] as const) {
        it(`structure, seeds ${first} to ${first + runs - 1} (200 steps)`, async () => {
            const outcomes = await runModel('structure', ['structure'], first, new Map(), { runs, steps: 200, endless: ENDLESS, trace: false });
            const failedRuns = outcomes.filter((o) => o.failed.length);
            if (LOG) for (const o of failedRuns) console.log(`  seed ${o.seed}: ${o.failed.join('\n    ')}`);
            if (!TOLERATE) expect(failedRuns.map((o) => `seed ${o.seed}: ${o.failed[0]}`)).toEqual([]);
        });
    }
});

// Round 11 (R11A-B5): the seed of `props` that the code of round 11 as reviewed failed (24 runs of 160 steps, one failed:
// a workbook renamed away from the name its formula gives, R11A-A3), kept at any size
describe('R7 property: the props seed that failed before the round-11 fix [REQ-AD134, R11A-A3, R11A-B5]', () => {
    it('props, seed 72217 (three clients, 160 steps)', async () => {
        const outcomes = await runModel('props', ['props'], 72217, new Map(), { runs: 1, steps: 160, clients: 3, endless: ENDLESS, trace: false });
        if (LOG) for (const o of outcomes) console.log(`  seed ${o.seed}: ${o.failed.join('\n    ')}`);
        expect(outcomes.filter((o) => o.failed.length).map((o) => `seed ${o.seed}: ${o.failed[0]}`)).toEqual([]);
    });
});
