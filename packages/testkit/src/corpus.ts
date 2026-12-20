/**
 * Regression corpus (spec 09 §4): every defect ever found is kept as a JSON case under `regressions/`
 * and replayed on every run. Fuzzers write new failures to `regressions/_failures/`.
 */
import type { Book, JsonObject, Op } from '../../ot/src/index';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CellsPatch, Json, PropsPatch } from '../../ot/src/index';
import { bookFromJson, bookToJson, canon, extractSheet, flattenStyle, hashStr, normalizeBook, precheckOps, sheetToRaw, unflattenStyle } from '../../ot/src/index';
import { checkTp1, type Tp1Outcome } from './check';

export const REGRESSIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../regressions');

export interface Tp1Case {
    id: string;
    title: string;
    /** Where the case came from: a review finding id, a fuzzer seed, a bug report. */
    source: string;
    kind: 'tp1';
    state: JsonObject;
    a: Op[];
    b: Op[];
    /**
     * `converge`: must transform and satisfy TP1. `conflict`: must be reported as a conflict. `any`: either, but never diverge.
     * `rejected`: `A` or `B` must be turned down on `S` by `validateOp` or `precheck`, which is how a defect is pinned when its
     * fix was to make the operation malformed (the server refuses it, so no transform ever sees it).
     */
    expect: 'converge' | 'conflict' | 'any' | 'rejected';
    note?: string;
    /**
     * Written in the form of an older OT_VERSION and kept that way on purpose: replayed in today's form. A case that
     * is neither in today's form nor marked historical is an error (R3T-9).
     */
    historical?: true;
}

export type RegressionCase = Tp1Case | { id: string; title: string; source: string; kind: string; [k: string]: unknown };

export function loadCorpus(dir = REGRESSIONS_DIR): RegressionCase[] {
    const out: RegressionCase[] = [];
    let names: string[] = [];
    try {
        names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    } catch {
        return out;
    }
    for (const n of names) out.push(JSON.parse(readFileSync(join(dir, n), 'utf8')) as RegressionCase);
    return out;
}

/**
 * A case as it is replayed: as written. Its state must be in today's normal form (the form the server keeps,
 * 02 REQ-M25), and so must its operations (a new sheet's raw and the style entries of a cell as an adapter sends
 * them, 02 REQ-M28, REQ-M35), except in a case that expects A or B to be refused, whose operations are replayed
 * exactly as written. A case that is not in that form throws, so that it is rewritten instead of being silently
 * replayed as something else (R3T-9); only a case marked `historical` is brought to today's form first.
 */
export function replayForm(c: Tp1Case): { S: Book; a: Op[]; b: Op[] } {
    const written = bookFromJson(c.state);
    const S = normalizeBook(written);
    const a = c.expect === 'rejected' ? c.a : c.a.map(normalOp);
    const b = c.expect === 'rejected' ? c.b : c.b.map(normalOp);
    if (c.historical) return { S, a, b };
    const differs: string[] = [];
    if (canon(bookToJson(S)) !== canon(bookToJson(written))) differs.push('state');
    if (canon(a as unknown as Json) !== canon(c.a as unknown as Json)) differs.push('a');
    if (canon(b as unknown as Json) !== canon(c.b as unknown as Json)) differs.push('b');
    if (differs.length) throw new Error(`regression ${c.id}: ${differs.join(', ')} not in today's form (rewrite the case, or mark it "historical": true)`);
    return { S, a, b };
}

/** One style entry in normal form; an entry that has none is left as it is (and validation will say so). */
function normalEntry(key: string, value: Json): Json {
    if (value === null) return value;
    const norm = flattenStyle(unflattenStyle({ [key]: value }));
    return norm && Object.keys(norm).length === 1 && Object.prototype.hasOwnProperty.call(norm, key) ? norm[key]! : value;
}

function normalOp(op: Op): Op {
    if (op.t === 'sheet.insert') return { ...op, raw: sheetToRaw(extractSheet(op.raw), op.sheet) };
    if (op.t !== 'cells.set') return op;
    const cells: CellsPatch = {};
    for (const r of Object.keys(op.cells)) {
        cells[r] = {};
        for (const c of Object.keys(op.cells[r]!)) {
            const p = op.cells[r]![c]!;
            if (p.s === undefined) {
                cells[r]![c] = p;
                continue;
            }
            const s: PropsPatch = {};
            for (const k of Object.keys(p.s)) s[k] = normalEntry(k, p.s[k]!);
            cells[r]![c] = { ...p, s };
        }
    }
    return { ...op, cells };
}

export function runTp1Case(c: Tp1Case): Tp1Outcome {
    const { S, a, b } = replayForm(c);
    const r = checkTp1(S, a, b);
    if (c.expect === 'rejected') {
        if (!r.ok && /^generator: [AB]\[\d+\] /.test(r.reason)) return { ok: true };
        return { ok: false, reason: `expected A or B to be refused on S, got ${r.ok ? (r.conflict ? `conflict ${r.conflict.rule}` : 'convergence') : r.reason}` };
    }
    if (!r.ok) return r;
    if (c.expect === 'converge' && r.conflict) return { ok: false, reason: `expected convergence, got conflict ${r.conflict.rule}: ${r.conflict.reason}` };
    if (c.expect === 'conflict' && !r.conflict) return { ok: false, reason: 'expected a conflict, but the pair was transformed' };
    return r;
}

/** Shrink a failing case by dropping operations while it keeps failing for the same reason class. */
export function minimise(S: Book, A: Op[], B: Op[], stillFails: (S: Book, A: Op[], B: Op[]) => boolean): { A: Op[]; B: Op[] } {
    let a = [...A];
    let b = [...B];
    let progress = true;
    while (progress) {
        progress = false;
        for (const side of ['a', 'b'] as const) {
            const cur = side === 'a' ? a : b;
            for (let i = cur.length - 1; i >= 0; i--) {
                const next = cur.filter((_, k) => k !== i);
                const na = side === 'a' ? next : a;
                const nb = side === 'b' ? next : b;
                if (precheckOps(S, na) !== null || precheckOps(S, nb) !== null) continue;
                if (stillFails(S, na, nb)) {
                    if (side === 'a') a = next;
                    else b = next;
                    progress = true;
                    break;
                }
            }
        }
    }
    return { A: a, B: b };
}

/** Writes a failing case where it will be found (REQ-T1): `regressions/_failures/` unless another directory is named. */
export function saveFailure(S: Book, A: Op[], B: Op[], source: string, reason: string, dir = join(REGRESSIONS_DIR, '_failures')): string {
    const state = bookToJson(S);
    const id = `fail-${hashStr(canon({ state, A, B } as never)).slice(0, 12)}`;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.json`);
    const c: Tp1Case = { id, title: reason, source, kind: 'tp1', state, a: A, b: B, expect: 'any' };
    writeFileSync(file, `${JSON.stringify(c, null, 2)}\n`);
    return file;
}
