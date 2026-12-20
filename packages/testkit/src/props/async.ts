/**
 * `check` of `harness.ts` for asynchronous properties (the storages and the transport answer with promises): the same
 * seed, number of runs (`PROPS_RUNS`) and report (the seed, the path and fast-check's shrunk counterexample), awaited.
 */
import fc from 'fast-check';
import { runs } from './harness';

/** Runs the asynchronous `property` from `seed` for `runs(base)` cases, and resolves when all passed. */
export async function checkAsync<T>(seed: number, base: number, property: fc.IAsyncPropertyWithHooks<T> | fc.IAsyncProperty<T>): Promise<void> {
    await fc.assert(property, { seed, numRuns: runs(base), endOnFailure: false });
}
