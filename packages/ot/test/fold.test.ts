/**
 * 02 INV-M4 / REQ-M49 (R7T-B4): the model's case folding of sheet names is its own, a fixed table of Unicode 15.0
 * (`foldtable.ts`, made by `fold.gen.ts`), not the engine's `toLowerCase`, whose tables follow the engine's Unicode
 * version (reviewer B: Node 24.13, Deno 2.9.7 and JavaScriptCore lowercase U+1C89 differently; the same T-P3, precheck
 * and extraction then gave different results, and replicas different states).
 *
 * - the table is what the generator makes, in an engine of the table's Unicode version;
 * - the fold is `toLowerCase` of such an engine followed by U+03C2 to U+03C3, code point by code point and on whole
 *   names (so whatever such an engine lowercases alike folds alike);
 * - transform, precheck and extraction give the same answers in an engine that lowercases differently (emulated as
 *   reviewer B's P6 does: `toLowerCase` also maps U+1C89 to U+1C8A, as engines of Unicode 16 do), and do not call
 *   `toLowerCase` at all.
 */
import type { Book, JsonObject, Op } from '../src/index';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { applyOp, extractBook, FOLD_RUNS, FOLD_SPECIAL, FOLD_UNICODE, foldName, precheck, sameName, transform, tryApplyOps } from '../src/index';
import { generate } from './fold.gen';

const TABLE = join(dirname(fileURLToPath(import.meta.url)), '../src/foldtable.ts');
const SAME_VERSION = process.versions.unicode === FOLD_UNICODE;

/** U+1C89, which engines of Unicode 16 lowercase to U+1C8A and those of 15 do not */
const TJE = 'Ᲊ';
const tje = 'ᲊ';

/** run `fn` while `toLowerCase` is `lower` */
function withLowerCase<T>(lower: (this: string) => string, fn: () => T): T {
    const orig = String.prototype.toLowerCase;
    // eslint-disable-next-line no-extend-native
    String.prototype.toLowerCase = lower;
    try {
        return fn();
    } finally {
        // eslint-disable-next-line no-extend-native
        String.prototype.toLowerCase = orig;
    }
}
const ORIG = String.prototype.toLowerCase;
/** the lowercase of an engine of Unicode 16, as far as this test needs it */
const unicode16 = function (this: string): string {
    return ORIG.call(this).replace(/Ᲊ/g, 'ᲊ');
};
const throwing = function (this: string): string {
    throw new Error(`toLowerCase called on ${JSON.stringify(this)}`);
};

const book = (...names: string[]): Book =>
    extractBook({ name: 'B', sheets: Object.fromEntries(names.map((n, i) => [`s${i + 1}`, { name: n, rowCount: 3, columnCount: 3 }])), sheetOrder: names.map((_, i) => `s${i + 1}`) } as JsonObject);
const rename = (sheet: string, name: string): Op => ({ t: 'sheet.set', sheet, props: { name } });
const insert = (sheet: string, name: string, index: number): Op => ({ t: 'sheet.insert', sheet, index, raw: { id: sheet, name, rowCount: 2, columnCount: 2 } });
const names = (b: Book): unknown[] => b.order.map((id) => b.sheets.get(id)!.props.name);

/** what the model decides about names: T-P3 for renames and inserts, precheck, extraction */
function decisions(x: string, y: string): unknown {
    const b = book('One', 'Two');
    applyOp(b, rename('s1', x));
    return {
        renames: transform(rename('s1', x), rename('s2', y)),
        inserts: transform(insert('n1', x, 0), insert('n2', y, 1)),
        renameInsert: transform(rename('s1', x), insert('n2', y, 1)),
        precheck: [precheck(b, rename('s2', y)), precheck(b, insert('n2', y, 0))],
        extracted: names(book(x, y)),
    };
}

/** what every decider gives for two names that are one name (INV-M4): the second is told apart (T-P3, extraction) or refused (precheck) */
function expectOneName(x: string, y: string): void {
    const at = `${JSON.stringify(x)} / ${JSON.stringify(y)}`;
    expect([sameName(x, y), sameName(y, x)], at).toEqual([true, true]);
    const d = decisions(x, y) as Record<string, { a1: Op[]; b1: Op[] } | unknown[]>;
    const second = (k: string): string => {
        const op = (d[k] as { b1: Op[] }).b1[0]!;
        return op.t === 'sheet.insert' ? (op.raw as { name: string }).name : (op as unknown as { props: { name: string } }).props.name;
    };
    for (const k of ['renames', 'inserts', 'renameInsert']) expect(second(k).startsWith(`${y}_`), `${at}: T-P3 ${k} gave ${second(k)}`).toBe(true);
    expect(d.precheck, at).toEqual(['sheet name already in use', 'sheet name already in use']);
    expect(d.extracted, at).toEqual([x, `${y}1`]);
}

/** what every decider gives for two names that are different names: both kept as they are, nothing refused */
function expectTwoNames(x: string, y: string): void {
    const at = `${JSON.stringify(x)} / ${JSON.stringify(y)}`;
    expect([sameName(x, y), sameName(y, x)], at).toEqual([false, false]);
    const d = decisions(x, y) as Record<string, { a1: Op[]; b1: Op[] } | unknown[]>;
    // T-P3 gives neither a new name (the indexes of two inserts move as T-P2 moves them)
    const nameOf = (op: Op): string => (op.t === 'sheet.insert' ? (op.raw as { name: string }).name : (op as unknown as { props: { name: string } }).props.name);
    for (const k of ['renames', 'inserts', 'renameInsert']) {
        const r = d[k] as { a1: Op[]; b1: Op[]; conflict?: unknown };
        expect([r.conflict, r.a1.length, r.b1.length, nameOf(r.a1[0]!), nameOf(r.b1[0]!)], `${at}: T-P3 ${k}`).toEqual([undefined, 1, 1, x, y]);
    }
    expect(d.precheck, at).toEqual([null, null]);
    expect(d.extracted, at).toEqual([x, y]);
}

describe('the model folds names with its own table (02 INV-M4, REQ-M49, R7T-B4)', () => {
    it('R7T-B4 / REQ-M49: transform, precheck and extraction decide alike in an engine that lowercases U+1C89 as Unicode 16 does', () => {
        // both orders of U+1C89 / U+1C8A: a candidate lowercased by the engine before the fold (B's B36) decides
        // otherwise there only when it is the capital
        for (const [x, y] of [[TJE, tje], [tje, TJE], ['Plan', 'PLAN'], ['ΑΣ', 'ας'], ['İ', 'i̇']] as const) {
            expect(withLowerCase(unicode16, () => decisions(x, y)), `${x} / ${y}`).toEqual(decisions(x, y));
        }
    });

    it('R7T-B4 / REQ-M49: none of them calls toLowerCase', () => {
        for (const [x, y] of [[TJE, tje], ['Plan', 'PLAN'], ['ΑΣ', 'ας'], ['Ω', 'ω']] as const) {
            const want = decisions(x, y);
            expect(withLowerCase(throwing, () => decisions(x, y)), `${x} / ${y}`).toEqual(want);
        }
    });

    it('REQ-M49: the fold of some names', () => {
        expect(foldName('Plan 2024')).toBe('plan 2024');
        expect(foldName('plan')).toBe('plan');
        // final sigma: whatever the context, U+03C3
        expect([foldName('ΑΣ'), foldName('ας'), foldName('ασ'), foldName('Σ')]).toEqual(['ασ', 'ασ', 'ασ', 'σ']);
        expect(foldName('İ')).toBe('i̇');
        expect(foldName('K')).toBe('k'); // Kelvin sign
        expect(foldName('ẞ')).toBe('ß'); // capital sharp s
        expect(foldName('\u{10400}x\u{10401}')).toBe('\u{10428}x\u{10429}'); // Deseret, beyond the BMP
        expect(foldName('a\ud801')).toBe('a\ud801'); // a lone surrogate is kept
        expect(foldName('\udc00A')).toBe('\udc00a');
        // cased only from Unicode 16 on: folds to itself here (10 LIM-84)
        expect(foldName(TJE)).toBe(TJE);
        expect(sameName('Sheet1', 'SHEET1')).toBe(true);
        expect(sameName(TJE, tje)).toBe(false);
    });

    it('R10T-B6 / REQ-M49 / INV-M4: capital sigma, sigma and final sigma are one name, in both orders: sameName, precheck of a rename and of an insert, T-P3, extraction', () => {
        // the fold maps U+03C2 to U+03C3 (REQ-M49): a decider that kept the final sigma (B's B41..B43), or that
        // lowercased with the engine instead of folding (B29, B34), tells them apart
        const pairs: [string, string][] = [['Σ', 'ς'], ['σ', 'ς'], ['Σ', 'σ'], ['ΑΣ', 'ας'], ['Plan σ', 'PLAN ς'], ['ςς', 'ΣΣ']];
        for (const [p, q] of pairs) {
            expectOneName(p, q);
            expectOneName(q, p);
        }
    });

    it('R10T-B6 / REQ-M49 / INV-M4: names that only Unicode normalisation makes equal are different names, as for Univer (no decider normalises)', () => {
        // é as one code point and as e + U+0301, Å likewise, the ligature fi (NFKC only), U+0958 (NFC decomposes
        // it), and two canonically equivalent sequences without case: Univer compares toLowerCase, which does not
        // normalise; a decider that did (B's B39: sameName also equal under normalize()) would rename or refuse
        // what Univer accepts
        const cp = (...c: number[]): string => String.fromCodePoint(...c);
        const pairs: [string, string][] = [[cp(0xe9), cp(0x65, 0x301)], [cp(0xc5), cp(0x41, 0x30a)], [cp(0xfb01), 'fi'], [cp(0x958), cp(0x915, 0x93c)], [cp(0x1e9b, 0x323), cp(0x17f, 0x323, 0x307)]];
        for (const [p, q] of pairs) {
            expect(p.normalize('NFKC') === q.normalize('NFKC') && p.toLowerCase() !== q.toLowerCase(), 'the premise').toBe(true);
            expectTwoNames(p, q);
            expectTwoNames(q, p);
        }
    });

    it('R9T-B6 / REQ-M49 / INV-M4: U+0130 and i + U+0307 are one name, though their lengths differ: sameName, precheck of a rename and of an insert, T-P3, extraction', () => {
        // the engine lowercases U+0130 to the two code units i + U+0307, as Univer's own check compares; the only
        // character whose fold is longer than itself (FOLD_SPECIAL), so a check of the lengths first would split them
        const [one, two] = ['İ', 'i̇'];
        expect([one.length, two.length]).toEqual([1, 2]);
        expect([sameName(one, two), sameName(two, one), sameName(`Plan ${one}`, `PLAN ${two}`)]).toEqual([true, true, true]);
        for (const [x, y] of [[one, two], [two, one]] as [string, string][]) {
            const d = decisions(x, y) as Record<string, { a1: Op[]; b1: Op[] } | unknown[]>;
            const at = `${JSON.stringify(x)} / ${JSON.stringify(y)}`;
            // T-P3: the second of two names that are the same is given another name (03), whatever the kinds
            const second = (k: string): string => {
                const op = (d[k] as { b1: Op[] }).b1[0]!;
                return op.t === 'sheet.insert' ? (op.raw as { name: string }).name : (op as unknown as { props: { name: string } }).props.name;
            };
            for (const k of ['renames', 'inserts', 'renameInsert']) expect(second(k).startsWith(`${y}_`), `${at}: T-P3 ${k} gave ${second(k)}`).toBe(true);
            expect(d.precheck, at).toEqual(['sheet name already in use', 'sheet name already in use']);
            // extraction gives the second the name Univer gives it (REQ-M23)
            expect(d.extracted, at).toEqual([x, `${y}1`]);
        }
    });

    it('R9T-B6 / REQ-M54 / INV-M4: the fold a sheet\'s properties remember is the fold of the name they hold: extraction renames in place a sheet it has folded the name of, to a name of the same length (names of 255 code units), and a host writes a name in place', () => {
        // extractBook: extractSheet folds the name it reads (REQ-M54), then the second of two names that fold alike
        // is renamed in place to the name Univer gives it, cut to 255 with the counter: the same length as before
        const long = 'a'.repeat(255);
        const b = book(long, 'A'.repeat(255), 'Three');
        const deduped = `${'A'.repeat(254)}1`;
        expect(names(b)).toEqual([long, deduped, 'Three']);
        expect(deduped.length).toBe(long.length);
        // s2 is called by the deduped name (taken, without regard to case), and no longer by the name it was read with
        expect(precheck(b, rename('s3', deduped.toLowerCase()))).toBe('sheet name already in use');
        expect(precheck(b, insert('n1', deduped, 0))).toBe('sheet name already in use');
        const r = tryApplyOps(b, [rename('s1', 'x'), rename('s3', long.toUpperCase())]);
        expect(r.ok, JSON.stringify(r)).toBe(true);
        // a host writes props.name in place (reviewer B's p6 T2): the fold is made again, also at the same length
        const c = book('ab', 'cd');
        expect(precheck(c, rename('s2', 'ab'))).toBe('sheet name already in use');
        c.sheets.get('s1')!.props.name = 'zz';
        expect(precheck(c, rename('s2', 'ab'))).toBeNull();
        c.sheets.get('s1')!.props.name = 'AB';
        expect(precheck(c, rename('s2', 'ab'))).toBe('sheet name already in use');
        // LIM-132: a host that gives a sheet new properties of its own: their name is folded when first looked at
        c.sheets.get('s1')!.props = { ...c.sheets.get('s1')!.props, name: 'Q' };
        expect([precheck(c, rename('s2', 'ab')), precheck(c, rename('s2', 'q'))]).toEqual([null, 'sheet name already in use']);
    });

    it('R8T-B6 / REQ-M49: strings far longer than a sheet name (extraction and the editor fold names before they are cut to 255): past the 1 024 code units of the first buffer, and past the 4 096 a chunk turns into text at a time', () => {
        // the fold of a repetition is the repetition of the fold (each piece begins and ends a code point)
        const cases: [string, number][] = [
            // U+0130 folds to two code units: 600 of them need 1 200 of the buffer, and grow it
            ['İ', 600],
            ['İ', 3000],
            // a pair, a capital sigma, ASCII: 5 000 and 40 000 code units, cut into chunks between them and inside a pair
            ['Ab\u{10400}Σ', 1250],
            ['Ab\u{10400}Σ', 10_000],
            // 400 000 code units of fold: one call of String.fromCharCode with that many arguments overflows the stack
            ['İ', 200_000],
        ];
        for (const [piece, k] of cases) {
            const name = piece.repeat(k);
            const folded = foldName(name);
            expect(folded.length, `${JSON.stringify(piece)} x ${k}`).toBe(foldName(piece).length * k);
            expect(folded === foldName(piece).repeat(k), `${JSON.stringify(piece)} x ${k}`).toBe(true);
            // what stays as it is before the first change is kept
            expect(foldName(`plan ${name}`) === `plan ${folded}`).toBe(true);
        }
        expect(foldName('İ'.repeat(600))).toBe('i̇'.repeat(600));
        expect(foldName('Ab\u{10400}Σ'.repeat(1250))).toBe('ab\u{10428}σ'.repeat(1250));
        // and once more after the buffer has grown: a short name after a long one
        expect(foldName('ΑΣ')).toBe('ασ');
    });

    it('R11T-B5 / REQ-M49: at the edge of the first buffer (1 024 code units), a fold of 1 022 to 1 030 code units is whole, whatever comes before the first change (a buffer of its own from 2 x (n - i) > 1 024)', () => {
        // U+0130 folds to two code units (i + U+0307): k of them after `pre` and before `post` need 2 x (k + post) of the
        // buffer when the first change is the first U+0130 (reviewer B's q2: 513 of them came back 1 024 long, not 1 026,
        // under a mutant that took the fixed buffer up to 2 x (n - i) - 2)
        const rows: string[] = [];
        for (const pre of ['', 'a', 'ab']) {
            for (let k = 509; k <= 515; k++) {
                for (const [post, postFold] of [['', ''], ['b', 'b'], ['B', 'b'], ['bc', 'bc']] as const) {
                    const name = `${pre}${'İ'.repeat(k)}${post}`;
                    const want = `${pre}${'i̇'.repeat(k)}${postFold}`;
                    const got = foldName(name);
                    if (got !== want) rows.push(`${pre.length} + ${k} x U+0130 + ${JSON.stringify(post)} (n - i = ${k + post.length}): ${got.length} code units, want ${want.length}`);
                }
            }
        }
        expect(rows).toEqual([]);
        // the same edge with a capital ASCII letter first (it changes, so n - i is the whole name) and with pairs
        expect(foldName(`A${'İ'.repeat(511)}`)).toBe(`a${'i̇'.repeat(511)}`);
        expect(foldName(`A${'İ'.repeat(512)}`)).toBe(`a${'i̇'.repeat(512)}`);
        expect(foldName('\u{10400}'.repeat(256))).toBe('\u{10428}'.repeat(256));
        expect(foldName('\u{10400}'.repeat(257))).toBe('\u{10428}'.repeat(257));
        // and a short name after them
        expect(foldName('ΑΣ')).toBe('ασ');
    });

    it('QB4 (round 10) / REQ-M49: folding a string far longer than a name leaves no buffer of its size behind', async () => {
        // the fold of a string of 4 000 000 U+0130 needs 8 000 000 code units (16 MB); a buffer kept in the module
        // would stay until the process ends
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        foldName('İ'.repeat(10));
        gc();
        const before = process.memoryUsage().arrayBuffers;
        expect(foldName('İ'.repeat(4_000_000)).length).toBe(8_000_000);
        // the memory of a dead array buffer is given back when V8 sweeps, which may end on another thread after gc()
        // returns: at a load of about 60, one collection was not always enough (3 runs of 8 still counted the whole
        // 16 MB). A buffer that is kept stays however long this waits.
        let kept = Infinity;
        for (let round = 0; round < 20 && kept >= 4 * 2 ** 20; round++) {
            gc();
            await new Promise((resolve) => setTimeout(resolve, 10));
            kept = process.memoryUsage().arrayBuffers - before;
        }
        expect(kept, `bytes of array buffers kept after the fold: ${kept}`).toBeLessThan(4 * 2 ** 20);
        // and names still fold through the buffer of the module
        expect(foldName('ΑΣ')).toBe('ασ');
    });

    it('REQ-M49: the fold of a fold is the fold, for every code point', () => {
        for (let c = 0; c <= 0x10ffff; c++) {
            if (c >= 0xd800 && c <= 0xdfff) continue;
            const f = foldName(String.fromCodePoint(c));
            if (foldName(f) !== f) expect(foldName(f), `U+${c.toString(16)}`).toBe(f);
        }
    });

    it.skipIf(!SAME_VERSION)('REQ-M49: the table is what fold.gen.ts makes in an engine of its Unicode version', () => {
        const text = readFileSync(TABLE, 'utf8');
        const made = /with Node ([^ ]+) \(ICU ([^,]+), Unicode ([^)]+)\)/.exec(text)!;
        expect(made, 'the header names the engine').not.toBeNull();
        expect(text).toBe(generate(undefined, made[1]!, made[2]!, made[3]!));
        expect(FOLD_SPECIAL).toEqual([[0x130, 'i̇']]);
        expect(FOLD_RUNS.length % 4).toBe(0);
    });

    it.skipIf(!SAME_VERSION)('REQ-M49: in an engine of the table\'s Unicode version the fold is toLowerCase, then U+03C2 to U+03C3: code points and whole names', () => {
        const fold = (s: string): string => s.toLowerCase().replace(/ς/g, 'σ');
        for (let c = 0; c <= 0x10ffff; c++) {
            if (c >= 0xd800 && c <= 0xdfff) continue;
            const s = String.fromCodePoint(c);
            if (foldName(s) !== fold(s)) expect(foldName(s), `U+${c.toString(16)}`).toBe(fold(s));
        }
        // whole names: the context of a capital sigma (end of a word or not) does not change the fold
        const pool = ['Σ', 'σ', 'ς', 'Α', 'a', ' ', 'İ', 'I', '̇', '𐐀', 'K', 'K', '1', '_', 'Ω', 'ẞ'];
        let seed = 7;
        const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
        for (let k = 0; k < 20_000; k++) {
            let s = '';
            for (let n = 1 + (next() % 8); n > 0; n--) s += pool[next() % pool.length];
            if (foldName(s) !== fold(s)) expect(foldName(s), JSON.stringify(s)).toBe(fold(s));
        }
    });
});
