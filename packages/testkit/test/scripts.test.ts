/**
 * The gates of 09 §4 run what they say (second spec review SR2-B6, from reviewer B's `soak-scope.mjs`):
 *   - `pnpm soak` scales every random test there is: each test file that reads one of the variables SIM_RUNS,
 *     SIM_UNIVER_RUNS and DIFF_RUNS is named in the `soak` script, or in EXEMPT with the reason it need not be;
 *     each file `soak` names exists and reads one of them, and `soak` sets each variable above the default of every
 *     file it names that reads it. Before this review `soak` named 5 of the 15 such files;
 *   - `pnpm fuzz` runs more than `pnpm test` already runs of the "fuzz" project (it used to run the same 20 000).
 * package.json is imported, not read from disk, so that a mutant of `scripts/mutants.ts` can change it.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import pkg from '../../../package.json';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const VARS = ['SIM_RUNS', 'SIM_UNIVER_RUNS', 'DIFF_RUNS'] as const;
/** a read of one of VARS, with the file's own default */
const READ = new RegExp(`process\\.env\\.(${VARS.join('|')})\\s*\\?\\?\\s*([\\d_]+)`, 'g');
/** test files that read one of VARS but that `soak` need not run, each with the reason; none at present */
const EXEMPT: Record<string, string> = {};

function testFiles(dir: string): string[] {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
        const path = `${dir}/${e.name}`;
        if (e.isDirectory()) return testFiles(path);
        return e.name.endsWith('.test.ts') ? [path] : [];
    });
}

/** file -> variable -> the file's own default */
function readers(): Map<string, Map<string, number>> {
    const out = new Map<string, Map<string, number>>();
    for (const p of readdirSync(join(ROOT, 'packages'))) {
        if (!existsSync(join(ROOT, 'packages', p, 'test'))) continue;
        for (const f of testFiles(`packages/${p}/test`)) {
            const reads = [...readFileSync(join(ROOT, f), 'utf8').matchAll(READ)];
            if (reads.length) out.set(f, new Map(reads.map((m) => [m[1]!, Number(m[2]!.replaceAll('_', ''))])));
        }
    }
    return out;
}

/** the value a script gives a variable by default: `NAME=${NAME:-<n>}` */
function defaultOf(script: string, name: string): number | undefined {
    const m = new RegExp(`\\b${name}=\\$\\{${name}:-(\\d+)\\}`).exec(script);
    return m ? Number(m[1]) : undefined;
}

describe('SR2-B6 / 09 §4: the gates run what they say', () => {
    const soak = pkg.scripts.soak;
    const named = soak.split(/\s+/).filter((w) => w.endsWith('.test.ts'));

    it('every test file that reads SIM_RUNS, SIM_UNIVER_RUNS or DIFF_RUNS is run by pnpm soak, or is exempt with a reason', () => {
        const all = readers();
        expect(all.size, 'the files were found at all').toBeGreaterThanOrEqual(15);
        const missing = [...all.keys()].filter((f) => !named.includes(f) && !(f in EXEMPT)).sort();
        expect(missing, 'not run by pnpm soak (add them to the "soak" script of package.json, or to EXEMPT with the reason)').toEqual([]);
        for (const [f, why] of Object.entries(EXEMPT)) {
            expect(all.has(f), `${f} is exempt but does not read the variables`).toBe(true);
            expect(why.length).toBeGreaterThan(0);
        }
    });

    it('every file pnpm soak names exists, reads one of the variables, and soak raises each variable above its default', () => {
        const all = readers();
        expect(named.length).toBeGreaterThan(0);
        for (const f of named) {
            expect(existsSync(join(ROOT, f)), `${f} does not exist`).toBe(true);
            const reads = all.get(f);
            expect(reads, `${f} reads none of ${VARS.join(', ')}, so soak does not scale it`).toBeDefined();
            for (const [name, own] of reads!) {
                const value = defaultOf(soak, name);
                expect(value, `soak does not set ${name}, which ${f} reads`).toBeDefined();
                expect(value!, `soak sets ${name} to ${value}, not above the default ${own} of ${f}`).toBeGreaterThan(own);
            }
        }
    });

    it('pnpm fuzz runs more than pnpm test already runs of the fuzz project', () => {
        const test = defaultOf(pkg.scripts.test, 'FUZZ_RUNS');
        const fuzz = defaultOf(pkg.scripts.fuzz, 'FUZZ_RUNS');
        // pnpm test runs every project (no --project), so the fuzz project at its own count
        expect(pkg.scripts.test).not.toMatch(/--project/);
        expect(pkg.scripts.fuzz).toMatch(/--project fuzz/);
        expect(test).toBeDefined();
        expect(fuzz).toBeDefined();
        expect(fuzz!).toBeGreaterThan(test!);
    });
});
