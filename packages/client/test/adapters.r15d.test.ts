/**
 * Round 15 of the Univer adapters, R15A-B4 (docs/reviews/2026-12-14-r15-triage-adapters.md): B's n02, the set of sheet
 * names whose JSON spelling needs an escape (a backslash, a quote, a control character, a line break; U+2028 and U+2029
 * with them), in a process of its own as B ran it (the plain set is in adapters.r15c.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { heldSheets, killing } from '../src/univer/kept';
import { sheetNamesUnderKept } from '../../testkit/src/sheet-names';

describe('R15A-B4: LOOKUP with a sheet whose name the engine\'s reference pattern does not read, escaped names [REQ-AD144, ASM-AD121]', () => {
    const ESCAPED = ['a\\b', '\t', 'a\nb', 'a\u0000b', 'a"b', 'a\rb', 'a b', 'a b'];
    it('B\'s n02, the escaped set: no formula the engine never ends is left to it', async () => {
        expect(await sheetNamesUnderKept(ESCAPED)).toEqual([]);
    }, 600_000);
    it('the sheet names of B\'s finding: LOOKUP\'s result vector on such a sheet is kept; on a sheet of a plain name it is not', () => {
        const odd = ['a[1]', '@a', 'a*b', 'a?', 'a\nb', 'a b', 'a b', 'a/b', 'a\\b'];
        const kept = odd.map((n) => killing(`=LOOKUP(2,A1:A3,'${n}'!B1:B3)`, heldSheets(['Tab1', n])));
        expect(kept).toEqual(odd.map(() => true));
        expect(killing("=LOOKUP(2,A1:A3,'Tab 2'!B1:B3)", heldSheets(['Tab1', 'Tab 2']))).toBe(false);
    });
});
