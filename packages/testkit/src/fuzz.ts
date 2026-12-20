/** Seeded TP1 fuzzing loop shared by the test suites and the command line. */
import type { Op, OpKind } from '../../ot/src/index';
import { checkTp1, type SeqTransform } from './check';
import { minimise, saveFailure } from './corpus';
import { genBook, genSeq, type GenOptions } from './gen';
import { seeded } from './rng';

export interface FuzzStats {
    cases: number;
    converged: number;
    conflicts: number;
    /** outcome counts per (first kind, second kind) for single-op cases */
    matrix: Map<string, { converge: number; conflict: number }>;
    rules: Map<string, number>;
}

export interface FuzzFailure {
    seed: number;
    reason: string;
    detail?: string;
    file: string;
    a: Op[];
    b: Op[];
}

export interface FuzzOptions {
    seed: number;
    runs: number;
    /** maximum sequence length per side; 1 gives plain pair tests */
    maxLen: number;
    gen?: GenOptions;
    /** where a failing case is written: `false` nowhere, a string names the directory, otherwise `regressions/_failures/` */
    save?: boolean | string;
    /** transform under test; defaults to the real one */
    xform?: SeqTransform;
}

export function fuzzTp1(opts: FuzzOptions): { stats: FuzzStats; failure?: FuzzFailure } {
    const stats: FuzzStats = { cases: 0, converged: 0, conflicts: 0, matrix: new Map(), rules: new Map() };
    for (let i = 0; i < opts.runs; i++) {
        const seed = (opts.seed + i * 0x9e3779b1) >>> 0;
        const rng = seeded(seed);
        const S = genBook(rng, opts.gen);
        const A = genSeq(rng, S, rng.int(1, opts.maxLen), opts.gen);
        const B = genSeq(rng, S, rng.int(1, opts.maxLen), opts.gen);
        if (A.length === 0 || B.length === 0) continue;
        stats.cases++;
        const r = checkTp1(S, A, B, opts.xform);
        if (!r.ok) {
            const cls = r.reason.slice(0, 12);
            const min = minimise(S, A, B, (s, a, b) => {
                const x = checkTp1(s, a, b, opts.xform);
                return !x.ok && x.reason.slice(0, 12) === cls;
            });
            const again = checkTp1(S, min.A, min.B, opts.xform);
            const reason = again.ok ? r.reason : again.reason;
            const detail = again.ok ? r.detail : again.detail;
            const file = opts.save === false ? '' : saveFailure(S, min.A, min.B, `fuzzTp1 seed=${seed}`, reason, typeof opts.save === 'string' ? opts.save : undefined);
            return { stats, failure: { seed, reason, detail, file, a: min.A, b: min.B } };
        }
        if (r.conflict) {
            stats.conflicts++;
            stats.rules.set(r.conflict.rule, (stats.rules.get(r.conflict.rule) ?? 0) + 1);
        } else {
            stats.converged++;
        }
        if (A.length === 1 && B.length === 1) {
            const key = `${A[0]!.t} x ${B[0]!.t}`;
            const cell = stats.matrix.get(key) ?? { converge: 0, conflict: 0 };
            if (r.conflict) cell.conflict++;
            else cell.converge++;
            stats.matrix.set(key, cell);
        }
    }
    return { stats };
}

/**
 * `fuzzTp1` in chunks, giving the event loop a turn between them: a test runner that cannot talk to its worker
 * for a minute gives the run up. The cases are exactly those of one `fuzzTp1` call with the same options.
 */
export async function sweepTp1(opts: FuzzOptions, chunk = 4000): Promise<{ stats: FuzzStats; failure?: FuzzFailure }> {
    const stats: FuzzStats = { cases: 0, converged: 0, conflicts: 0, matrix: new Map(), rules: new Map() };
    for (let done = 0; done < opts.runs; done += chunk) {
        const part = fuzzTp1({ ...opts, seed: (opts.seed + done * 0x9e3779b1) >>> 0, runs: Math.min(chunk, opts.runs - done) });
        stats.cases += part.stats.cases;
        stats.converged += part.stats.converged;
        stats.conflicts += part.stats.conflicts;
        for (const [k, v] of part.stats.rules) stats.rules.set(k, (stats.rules.get(k) ?? 0) + v);
        for (const [k, v] of part.stats.matrix) {
            const cell = stats.matrix.get(k) ?? { converge: 0, conflict: 0 };
            cell.converge += v.converge;
            cell.conflict += v.conflict;
            stats.matrix.set(k, cell);
        }
        if (part.failure) return { stats, failure: part.failure };
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return { stats };
}

export const ALL_KINDS: OpKind[] = [
    'cells.set', 'rows.set', 'cols.set', 'merges.add', 'merges.remove', 'rows.insert', 'cols.insert', 'rows.remove', 'cols.remove',
    'rows.move', 'cols.move', 'sheet.insert', 'sheet.remove', 'sheet.move', 'sheet.set', 'book.set', 'opaque', 'exclusive',
];
