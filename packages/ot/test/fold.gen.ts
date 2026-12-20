// Generates packages/ot/src/foldtable.ts, the table of the model's case folding of sheet names (02 INV-M4, R7T-B4),
// from the lowercase mappings of the engine that runs it. Generated once, from the repository root, with Node 24.13.0 (ICU 73.1, Unicode 15.0):
//
//   node packages/ot/test/fold.gen.ts > packages/ot/src/foldtable.ts
//
// `fold.test.ts` runs the same generator and compares (in an engine of the table's Unicode version) and checks the
// table's properties in any engine. The table: every code point whose `toLowerCase` differs from itself, mapped to it;
// each is one code point, except U+0130, whose full lowercase mapping is two (U+0069 U+0307); plus U+03C2 (final
// sigma) to U+03C3, so that the context of a final sigma does not matter (`toLowerCase` writes a capital sigma at the
// end of a word as U+03C2).
export function generate(lower = (s: string): string => s.toLowerCase(), node = process.version, icu = process.versions.icu, unicode = process.versions.unicode): string {
    const single: [number, number][] = [];
    const special: [number, number[]][] = [];
    for (let c = 0; c <= 0x10ffff; c++) {
        if (c >= 0xd800 && c <= 0xdfff) continue;
        const s = String.fromCodePoint(c);
        const l = lower(s);
        if (l === s) continue;
        const cps = [...l].map((x) => x.codePointAt(0)!);
        if (cps.length === 1) single.push([c, cps[0]!]);
        else special.push([c, cps]);
    }
    single.push([0x3c2, 0x3c3]);
    single.sort((p, q) => p[0] - q[0]);
    for (const [c, t] of single) if (c < 0x10000 !== t < 0x10000) throw new Error(`U+${c.toString(16)} maps across planes`);
    // runs: [first, count, stride, delta], each mapping first + k * stride to first + k * stride + delta
    const runs: [number, number, number, number][] = [];
    for (let i = 0; i < single.length; ) {
        const [c0, t0] = single[i]!;
        const delta = t0 - c0;
        let n = 1;
        let stride = 1;
        if (i + 1 < single.length) {
            const [c1, t1] = single[i + 1]!;
            if ((c1 - c0 === 1 || c1 - c0 === 2) && t1 - c1 === delta) stride = c1 - c0;
        }
        while (i + n < single.length && single[i + n]![0] === c0 + n * stride && single[i + n]![1] - single[i + n]![0] === delta) n++;
        runs.push([c0, n, stride, delta]);
        i += n;
    }
    const hex = (x: number): string => `0x${x.toString(16)}`;
    const lines: string[] = [];
    for (let i = 0; i < runs.length; i += 6) lines.push(`    ${runs.slice(i, i + 6).map((r) => `${hex(r[0])}, ${r[1]}, ${r[2]}, ${r[3]},`).join(' ')}`);
    return `/**
 * The table of the model's case folding of sheet names (02 INV-M4, R7T-B4): generated, do not edit. Made once, from the repository root, by
 *
 *   node packages/ot/test/fold.gen.ts > packages/ot/src/foldtable.ts
 *
 * with Node ${node.replace(/^v/, '')} (ICU ${icu}, Unicode ${unicode}). Every code point whose lowercase mapping is another single code
 * point, as runs of four numbers: the first code point, how many, the stride between them, and what each adds to
 * become its lowercase (${single.length} code points in ${runs.length} runs); U+03C2 (final sigma) to U+03C3 is among them.
 * The code points whose full mapping is longer are in \`FOLD_SPECIAL\`.
 */
export const FOLD_UNICODE = '${unicode}';

export const FOLD_RUNS: readonly number[] = [
${lines.join('\n')}
];

export const FOLD_SPECIAL: readonly (readonly [number, string])[] = [
${special.map(([c, cps]) => `    [${hex(c)}, '${cps.map((x) => `\\u${x.toString(16).padStart(4, '0')}`).join('')}'],`).join('\n')}
];
`;
}

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(generate());
