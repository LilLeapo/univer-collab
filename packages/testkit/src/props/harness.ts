/**
 * The common frame of the property files under `packages/<pkg>/test/props/` (the `props` vitest project, 09 §1 L2).
 *
 * - Seeds and sizes: every file runs from one fixed default seed (`PROPS_SEED` changes it) and a default number of runs
 *   per property, scaled by `PROPS_RUNS` (a factor: `PROPS_RUNS=10` runs ten times as many cases). A failure prints the
 *   seed and fast-check's shrunk counterexample (ENG-10).
 * - Verdicts: a property states its invariant through `holds`, which throws a `Violation` whose message starts with
 *   `violated <ids>:`; a failure without that mark is a crash of the code under test or of the test, not a refuted
 *   invariant (the mutant runs of the acceptance record tell the two apart by it).
 * - Random sources: `rngOf` turns fast-check's `gen()` into the `Rng` of `testkit/src/rng.ts`, so that the state
 *   dependent generators of `gen.ts` and of this directory run under fast-check and shrink.
 */
import type { Rng } from '../rng';
import fc from 'fast-check';

/** The seed of every property of a run: `PROPS_SEED`, else the file's own default. */
export function propsSeed(fallback: number): number {
    const s = process.env.PROPS_SEED;
    return s === undefined || s === '' ? fallback : Number(s);
}

/** The factor `PROPS_RUNS` gives the default number of runs (1 when unset). */
export const PROPS_RUNS = process.env.PROPS_RUNS === undefined || process.env.PROPS_RUNS === '' ? 1 : Number(process.env.PROPS_RUNS);

/** `base` runs scaled by `PROPS_RUNS`, at least one. */
export function runs(base: number): number {
    return Math.max(1, Math.ceil(base * PROPS_RUNS));
}

/** A refuted invariant: the only failure a property reports as its verdict. */
export class Violation extends Error {
    constructor(ids: string, message: string) {
        super(`violated ${ids}: ${message}`);
        this.name = 'Violation';
    }
}

/** Throws a `Violation` of `ids` (the spec ids the property checks) when `cond` is false. */
export function holds(cond: boolean, ids: string, message: () => string): asserts cond {
    if (!cond) throw new Violation(ids, message());
}

/** `f()`, or a `Violation` of `ids` when it throws: for invariants that say a function is total (never throws). */
export function total<T>(ids: string, what: string, f: () => T): T {
    try {
        return f();
    } catch (e) {
        throw new Violation(ids, `${what} threw ${String(e instanceof Error ? `${e.name}: ${e.message}` : e).slice(0, 300)}`);
    }
}

/** A JSON text of `x` for a message, cut to `max` characters. */
export function show(x: unknown, max = 3000): string {
    let t: string;
    try {
        t = JSON.stringify(x, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v instanceof Map ? Object.fromEntries(v) : v));
    } catch {
        t = String(x);
    }
    if (t === undefined) t = String(x);
    return t.length > max ? `${t.slice(0, max)}…(${t.length} chars)` : t;
}

/** fast-check's `gen()` as the `Rng` of the generators: every draw is recorded, so the case shrinks. */
export function rngOf(g: fc.GeneratorValue): Rng {
    return { int: (min: number, max: number) => (max <= min ? min : g(fc.integer, { min, max })) };
}

/**
 * Runs `property` from `seed` for `runs(base)` cases. fast-check reports the seed, the path and the shrunk
 * counterexample of a failure, and the error the property threw for it.
 */
export function check<T>(seed: number, base: number, property: fc.IPropertyWithHooks<T> | fc.IProperty<T>): void {
    fc.assert(property, { seed, numRuns: runs(base), endOnFailure: false });
}
