/**
 * Which functions a formula calls, the way Univer 1.6.3's formula engine reads a function's name (04 REQ-AD142,
 * ASM-AD95), for the testkit's lists of functions (`VOLATILE`, `ANYWHERE`, the simulation's `RESIZING`). Written apart
 * from the adapters' `UNFOLLOWED` (`stable.ts`), by another method, so that the oracle side does not share its defects:
 * every run of name characters (letters, digits, `_`, `.`) of the formula upper-cased (`toUpperCase`, as the engine
 * does) that white space and a parenthesis follow, less one of the prefixes `_XLFN.`, `_XLWS.`, `_XLETA.` (which the
 * engine strips, e-formula `normalizeFunctionToken`), compared with the names. A run that a letter of another script,
 * `$`, `@` or a quote precedes counts too, as do names inside a text: in excess of what the engine calls, never short.
 */

/** The prefixes the engine strips from a function's name, one at most (ASM-AD95). */
const PREFIXES = ['_XLFN.', '_XLWS.', '_XLETA.'] as const;

/** A test of formulas: whether one calls a function of `names` (upper case). */
export interface Calls {
    test(formula: string): boolean;
}

export function calls(names: readonly string[]): Calls {
    const wanted = new Set(names.map((n) => n.toUpperCase()));
    return {
        test(formula: string): boolean {
            for (const m of formula.toUpperCase().matchAll(/[A-Z0-9_.]+(?=\s*\()/g)) {
                let name = m[0];
                const prefix = PREFIXES.find((p) => name.startsWith(p));
                if (prefix) name = name.slice(prefix.length);
                if (wanted.has(name)) return true;
            }
            return false;
        },
    };
}
