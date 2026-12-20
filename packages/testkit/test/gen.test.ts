/**
 * The generators and the fuzz driver of the property tests (spec 09 §1.1, REQ-T1). A generator that drifts towards
 * large empty sheets or towards operations that are refused makes every property test pass for the wrong reason.
 */
import type { Op } from '../../ot/src/index';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canon, createTransformSeq, normContent, precheck, precheckOps, validateOp } from '../../ot/src/index';
import { checkInvariants, checkTp1 } from '../src/check';
import { replayForm, type Tp1Case } from '../src/corpus';
import { fuzzTp1, sweepTp1 } from '../src/fuzz';
import { FAMILIES, genBook, genOp, genSeq, WILD_CONTENT } from '../src/gen';
import { seeded } from '../src/rng';

const families = new Set<string>(FAMILIES);

describe('generators (REQ-T1)', () => {
    it('states are small, dense and legal', () => {
        const rng = seeded(5);
        const runs = 3000;
        let cells = 0;
        let area = 0;
        let merges = 0;
        let empty = 0;
        for (let i = 0; i < runs; i++) {
            const b = genBook(rng);
            expect(checkInvariants(b)).toBe(null);
            expect(b.order.length).toBeGreaterThanOrEqual(1);
            expect(b.order.length).toBeLessThanOrEqual(3);
            let mine = 0;
            for (const s of b.sheets.values()) {
                expect(s.rowCount).toBeLessThanOrEqual(7);
                expect(s.colCount).toBeLessThanOrEqual(6);
                for (const row of s.cells.values()) mine += row.size;
                area += s.rowCount * s.colCount;
                merges += s.merges.length;
            }
            cells += mine;
            if (mine === 0) empty++;
        }
        expect(cells / area, 'share of the cells that hold something').toBeGreaterThan(0.15);
        expect(merges / runs, 'merges per state').toBeGreaterThan(0.5);
        expect(empty / runs, 'states without any cell').toBeLessThan(0.2);
    });

    it('operations are made for the state: well formed and valid on it, one by one and in sequences', () => {
        const rng = seeded(6);
        for (let i = 0; i < 3000; i++) {
            const b = genBook(rng);
            const op = genOp(rng, b);
            expect(op, 'a state for which nothing can be generated').toBeDefined();
            expect(validateOp(op, { families }), JSON.stringify(op)).toBe(null);
            expect(precheck(b, op!), JSON.stringify(op)).toBe(null);
            const seq = genSeq(rng, b, rng.int(1, 6));
            for (const o of seq) expect(validateOp(o, { families }), JSON.stringify(o)).toBe(null);
            expect(precheckOps(b, seq), JSON.stringify(seq)).toBe(null);
        }
    });

    it('cell contents include every value of WILD_CONTENT in its normal form', () => {
        const wanted = new Set(WILD_CONTENT.map((w) => canon((normContent(w) ?? null) as never)));
        expect(wanted.size).toBeGreaterThan(10);
        const seen = new Set<string>();
        const rng = seeded(7);
        for (let i = 0; i < 40000 && seen.size < wanted.size; i++) {
            const op = genOp(rng, genBook(rng), { weights: { 'cells.set': 1 } });
            if (op?.t !== 'cells.set') continue;
            for (const r of Object.keys(op.cells)) {
                for (const c of Object.keys(op.cells[r]!)) {
                    const content = canon((op.cells[r]![c]!.c ?? null) as never);
                    if (op.cells[r]![c]!.c !== undefined && wanted.has(content)) seen.add(content);
                }
            }
        }
        expect([...wanted].filter((w) => !seen.has(w))).toEqual([]);
    });
});

describe('the wide profile of the generators (R3T-8, REQ-T1)', () => {
    const wide = { wide: true } as const;

    it('states and operations are legal: invariants hold, operations well formed and valid in sequence', () => {
        const rng = seeded(8);
        for (let i = 0; i < 2000; i++) {
            const b = genBook(rng, wide);
            expect(checkInvariants(b), `state ${i}`).toBe(null);
            const seq = genSeq(rng, b, rng.int(1, 6), wide);
            for (const o of seq) expect(validateOp(o, { families }), JSON.stringify(o).slice(0, 300)).toBe(null);
            expect(precheckOps(b, seq), JSON.stringify(seq).slice(0, 300)).toBe(null);
        }
    });

    it('covers what the default generator never makes: style keys, content keys, case-variant names, several sheet properties, fresh ids', () => {
        const rng = seeded(9);
        const styleKeys = new Set<string>();
        const contentKeys = new Set<string>();
        const custom = new Set<string>();
        let multiKeySheetSet = 0;
        let freshIds = 0;
        let caseVariants = 0;
        const bookNames = new Set<string>();
        let zeroFromNull = 0;
        const named = (ops: Op[]): string[] => ops.flatMap((o) => (o.t === 'sheet.set' && typeof o.props.name === 'string' ? [o.props.name] : o.t === 'sheet.insert' ? [String(o.raw.name)] : []));
        for (let i = 0; i < 4000; i++) {
            const b = genBook(rng, wide);
            const seq = genSeq(rng, b, 6, wide);
            // two concurrent sides that name sheets alike but for case: what T-P3 must now resolve (R3T-6)
            const other = named(genSeq(rng, b, 6, wide));
            if (named(seq).some((n) => other.some((m) => m !== n && m.toLowerCase() === n.toLowerCase()))) caseVariants++;
            for (const op of seq) {
                if (op.t === 'cells.set') {
                    for (const row of Object.values(op.cells)) {
                        for (const p of Object.values(row)) {
                            for (const k of Object.keys(p.s ?? {})) styleKeys.add(k);
                            for (const k of Object.keys(p.c ?? {})) contentKeys.add(k);
                            if (p.x !== undefined && p.x !== null) custom.add(Array.isArray(p.x) ? 'array' : typeof p.x);
                        }
                    }
                }
                if (op.t === 'sheet.set' && Object.keys(op.props).length >= 2) multiKeySheetSet++;
                if (op.t === 'sheet.insert' && /^x\d+$/.test(op.sheet)) freshIds++;
                if (op.t === 'book.set') bookNames.add(String(op.props.name));
                if (op.t === 'rows.set' && Object.values(op.rows).some((p) => p.h === 0)) zeroFromNull++;
            }
        }
        for (const k of ['bl', 'it', 'ff', 'eastAsiaFontFamily', 'fs', 'bbl', 'bg', 'va', 'n', 'tr', 'td', 'ht', 'vt', 'tb', 'pd', '$tx', 'bd.t', 'bd.tl_br']) expect(styleKeys, k).toContain(k);
        for (const k of ['v', 't', 'f', 'si', 'p', 'ref', 'xf', 'ft', 'fd']) expect(contentKeys, k).toContain(k);
        expect([...custom].sort()).toEqual(['array', 'boolean', 'number', 'object', 'string']);
        expect(multiKeySheetSet).toBeGreaterThan(100);
        expect(freshIds).toBeGreaterThan(100);
        expect(caseVariants).toBeGreaterThan(30);
        expect(bookNames.size).toBeGreaterThanOrEqual(3);
        expect(zeroFromNull).toBeGreaterThan(50);
    });

    it('TP1 holds on the wide profile, pairs and sequences', async () => {
        for (const maxLen of [1, 4]) {
            // the cases of one `fuzzTp1` call, in chunks that let the worker answer the runner (D4 of round 5)
            const { failure, stats } = await sweepTp1({ seed: 20261207 + maxLen, runs: 4000, maxLen, gen: wide, save: false }, 250);
            expect(failure, failure ? `${failure.reason}\nA=${JSON.stringify(failure.a)}\nB=${JSON.stringify(failure.b)}` : '').toBeUndefined();
            expect(stats.cases).toBeGreaterThan(3500);
        }
    });
});

describe('the fuzz driver reports what is needed to run a failure again (REQ-T1, ENG-10)', () => {
    it('a failure names its seed, is shrunk, and is written as a case that fails again', () => {
        // a transform that never transforms: wrong as soon as two operations touch each other
        const broken = createTransformSeq((a: Op, b: Op) => ({ a1: [a], b1: [b] }));
        const dir = mkdtempSync(join(tmpdir(), 'uc-failures-'));
        try {
            const { failure, stats } = fuzzTp1({ seed: 3, runs: 5000, maxLen: 4, xform: broken, save: dir });
            expect(failure, `no failure in ${stats.cases} cases`).toBeDefined();
            expect(Number.isInteger(failure!.seed)).toBe(true);
            expect(failure!.a.length + failure!.b.length).toBeLessThanOrEqual(8);
            expect(readdirSync(dir)).toHaveLength(1);
            expect(failure!.file).toBe(join(dir, readdirSync(dir)[0]!));
            const saved = JSON.parse(readFileSync(failure!.file, 'utf8')) as Tp1Case;
            expect(saved.kind).toBe('tp1');
            expect(saved.source).toBe(`fuzzTp1 seed=${failure!.seed}`);
            expect(saved.title).toBe(failure!.reason);
            expect([saved.a, saved.b]).toEqual([failure!.a, failure!.b]);
            // the case is the failure: replayed, it fails again with the broken transform
            const { S, a, b } = replayForm(saved);
            expect(checkTp1(S, a, b, broken).ok).toBe(false);
            // the same seed finds the same case
            const again = fuzzTp1({ seed: 3, runs: 5000, maxLen: 4, xform: broken, save: false });
            expect([again.failure!.seed, again.failure!.a, again.failure!.b]).toEqual([failure!.seed, failure!.a, failure!.b]);
            expect(again.failure!.file).toBe('');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
        expect(existsSync(dir)).toBe(false);
    });
});
