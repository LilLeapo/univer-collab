/**
 * The adapters' copy helper (REQ-AD74, follow-up of the fourth adapter review: .review-scratch/r4-adapters-fix/
 * FOLLOWUP-KEYS.md). `plainJson` copies structurally and must give exactly what `JSON.parse(JSON.stringify(x))` gives
 * on an engine without R4T-F2; the round trip is the oracle here, so this file must never build an object with a key
 * that contains a backslash (K1): from then on the round trip itself would misread keys written with an escape. Keys
 * that need an escape are generated; backslashes appear in values only. The first and the last test check that the
 * engine has not been made to misread. What happens on an engine that has seen a K1 is in adapters.r4.keys.test.ts.
 *
 * Requirements of spec 04 checked here: REQ-AD74.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { seeded, type Rng } from '../../testkit/src/rng';
import { plainJson } from '../src/univer/plain';

const RUNS = Number(process.env.DIFF_RUNS ?? 60) * 50;
const ROOT = join(__dirname, '../../..');

/** an escaped key after "a" comes back as itself: nothing in this file has built a key with a backslash */
const unseeded = () => Object.keys(JSON.parse('{"a":0,"\\n":1}') as object);

/** keys that need no escape, keys that do, index keys and names that look like them, and names of Object.prototype */
const KEYS = ['', 'a', 'b', 'v', 's', 'custom', '0', '1', '7', '10', '1000', '4294967294', '4294967295', '01', '-1', '1e3', '__proto__', 'constructor', 'toString',
    '\n', '\t', '"', '\u0001', '\u007f', '/', '\ud800', 'é', '\u{1d11e}', 'a\nb', 'a"b', '\u2028'];
const STRINGS = ['', 'x', 'C:\\dir', 'q"uote', 'line\nbreak', '\ud800', 'tab\there', '\u{1d11e}', '\\'];
const NUMBERS = [0, -0, 1, 1.5, -3, 1e21, 5e-324, 2 ** 53 + 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

function value(rng: Rng, depth: number): unknown {
    const kind = rng.int(0, depth > 3 ? 12 : 17);
    switch (kind) {
        case 0: return null;
        case 1: return rng.int(0, 1) === 1;
        case 2: case 3: return NUMBERS[rng.int(0, NUMBERS.length - 1)];
        case 4: case 5: return STRINGS[rng.int(0, STRINGS.length - 1)];
        case 6: return undefined;
        case 7: return [() => 1, Symbol('s')][rng.int(0, 1)];
        case 8: return new Date(rng.int(0, 1) ? 0 : Number.NaN);
        // eslint-disable-next-line no-new-wrappers
        case 9: return [new Number(rng.int(-2, 2)), new String('s"'), new Boolean(false), new Number(Number.NaN)][rng.int(0, 3)];
        case 10: return { toJSON: (k: string) => `k:${k}` };
        case 11: {
            const out = rng.int(0, 1) ? undefined : { n: 1, s: 'C:\\' };
            return { toJSON: () => out };
        }
        case 12: return STRINGS[rng.int(0, STRINGS.length - 1)];
        case 13: case 14: {
            const n = rng.int(0, 4);
            const a: unknown[] = [];
            for (let i = 0; i < n; i++) if (rng.int(0, 4) !== 0) a[i] = value(rng, depth + 1);
            a.length = n;
            return a;
        }
        default: {
            const o: Record<string, unknown> = rng.int(0, 5) === 0 ? Object.create(null) : {};
            const n = rng.int(0, 5);
            for (let i = 0; i < n; i++) {
                const k = KEYS[rng.int(0, KEYS.length - 1)]!;
                Object.defineProperty(o, k, { value: value(rng, depth + 1), enumerable: rng.int(0, 7) !== 0, writable: true, configurable: true });
            }
            return o;
        }
    }
}

/** the first difference between `a` and `b`: type, value (Object.is), prototype, own keys in order, property kind */
function differs(a: unknown, b: unknown, path = '$'): string | null {
    if (typeof a !== typeof b) return `${path}: ${typeof a} against ${typeof b}`;
    if (a === null || b === null || typeof a !== 'object') return Object.is(a, b) ? null : `${path}: ${String(a)} against ${String(b)}`;
    if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array against object`;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${path}: prototype`;
    const ka = Reflect.ownKeys(a as object);
    const kb = Reflect.ownKeys(b as object);
    if (JSON.stringify(ka.map(String)) !== JSON.stringify(kb.map(String))) return `${path}: keys ${JSON.stringify(ka.map(String))} against ${JSON.stringify(kb.map(String))}`;
    for (const k of ka) {
        const da = Object.getOwnPropertyDescriptor(a, k)!;
        const db = Object.getOwnPropertyDescriptor(b, k)!;
        if (da.enumerable !== db.enumerable || da.writable !== db.writable || da.configurable !== db.configurable || ('get' in da) !== ('get' in db)) return `${path}.${String(k)}: property kind`;
        const d = differs(da.value, db.value, `${path}.${JSON.stringify(String(k))}`);
        if (d) return d;
    }
    return null;
}

function outcome(f: () => unknown): { value?: unknown; error?: string } {
    try {
        return { value: f() };
    } catch (e) {
        return { error: (e as Error).constructor.name };
    }
}

describe('REQ-AD74: plainJson gives what JSON.parse(JSON.stringify(x)) gives', () => {
    it('this engine reads escaped keys as they are (nothing here has built a key with a backslash)', () => {
        expect(unseeded()).toEqual(['a', '\n']);
    });

    it(`on generated values with keys that need escaping, holes, toJSON, boxed and non-finite values, "__proto__" (${RUNS} values)`, () => {
        const rng = seeded(4242);
        let escaped = 0;
        for (let i = 0; i < RUNS; i++) {
            const x = value(rng, 0);
            const want = outcome(() => JSON.parse(JSON.stringify(x)));
            if (JSON.stringify(x)?.includes('\\')) escaped++;
            const got = outcome(() => plainJson(x));
            expect(got.error, `#${i}`).toBe(want.error);
            expect(differs(got.value, want.value), `#${i}`).toBe(null);
        }
        // values whose text has escapes (keys and values) were among them
        expect(escaped).toBeGreaterThan(RUNS / 10);
    });

    it('the same errors: a cycle, a BigInt, nothing to serialise at the top', () => {
        const cycle: Record<string, unknown> = { s: 'C:\\dir' };
        cycle.self = cycle;
        const deep = { a: [{ b: cycle }] };
        for (const x of [cycle, deep, { s: '\\', n: 1n }, [Object(1n)], undefined, () => 1, Symbol('s'), { toJSON: () => undefined }]) {
            const want = outcome(() => JSON.parse(JSON.stringify(x))).error;
            expect(want).toBeDefined();
            expect(outcome(() => plainJson(x)).error).toBe(want);
        }
        // a value met twice is no cycle
        const shared = { s: 'x' };
        expect(plainJson({ a: shared, b: [shared, shared] })).toEqual({ a: { s: 'x' }, b: [{ s: 'x' }, { s: 'x' }] });
    });

    it('an object with an index key far out is no larger than the one JSON.parse makes (02 REQ-M40)', () => {
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        const heap = () => {
            gc();
            gc();
            return process.memoryUsage().heapUsed;
        };
        const N = 20_000;
        const src = { 1000: { v: 'q"' } };
        const kept = (make: () => unknown) => {
            const h0 = heap();
            const out = Array.from({ length: N }, make);
            const bytes = (heap() - h0) / N;
            expect(out).toHaveLength(N);
            return bytes;
        };
        const parsed = kept(() => JSON.parse('{"1000":{"v":"q\\""}}'));
        const copied = kept(() => plainJson(src));
        expect(copied, `${Math.round(copied)} B copied, ${Math.round(parsed)} B parsed`).toBeLessThan(1.5 * parsed + 64);
    });

    it('no source file of the adapters parses JSON (the scan)', () => {
        const dir = join(ROOT, 'packages/client/src/univer');
        const found: string[] = [];
        const visit = (d: string) => {
            for (const f of readdirSync(d)) {
                const p = join(d, f);
                if (statSync(p).isDirectory()) visit(p);
                else if (f.endsWith('.ts')) {
                    // without comments, which may name the idiom
                    const code = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
                    const n = (code.match(/JSON\s*\.\s*parse\s*\(/g) ?? []).length;
                    for (let i = 0; i < n; i++) found.push(f);
                }
            }
        };
        visit(dir);
        expect(found).toEqual([]);
        // and the scan sees what it looks for
        expect('JSON.parse(x) JSON . parse (y)'.match(/JSON\s*\.\s*parse\s*\(/g)).toHaveLength(2);
    });

    it('this engine still reads escaped keys as they are at the end of the file', () => {
        expect(unseeded()).toEqual(['a', '\n']);
    });
});
