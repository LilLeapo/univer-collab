/**
 * The generators' own checks after a property's runs (`violated generator`: a kind of case the generator must reach came
 * up too seldom; no invariant of the spec). Their bounds are set for each file's default seed and runs, the
 * configuration the mutation acceptance measured. Under another `PROPS_SEED`, or fewer runs (`PROPS_RUNS` below 1), a
 * rare kind may come up fewer times with nothing wrong: there such a check is written to the console, not failed. Every
 * invariant (`violated <spec ids>`) is checked under every seed, and the checks a property makes of a case while it
 * runs (a step it must reach) stay `holds`.
 */
import { holds, PROPS_RUNS } from '../../../testkit/src/props/harness';

const calibrated = (process.env.PROPS_SEED === undefined || process.env.PROPS_SEED === '') && PROPS_RUNS >= 1;

/** `holds(cond, 'generator', msg)` with the default seed and at least the default runs; otherwise a warning when it fails. */
export function coverage(cond: boolean, ids: 'generator', msg: () => string): void {
    if (calibrated) holds(cond, ids, msg);
    else if (!cond) console.warn(`${ids} (not enforced under PROPS_SEED=${process.env.PROPS_SEED ?? ''} PROPS_RUNS=${PROPS_RUNS}): ${msg()}`);
}
