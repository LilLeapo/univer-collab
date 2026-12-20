/**
 * The model's case folding of sheet names (02 INV-M4, REQ-M49, R7T-B4): two names are the same name when their folds
 * are equal. The fold maps each code point by a fixed table (`foldtable.ts`, the lowercase mappings of Unicode 15.0
 * generated once from an engine of that version), not by the engine's `toLowerCase`, whose result follows the
 * engine's Unicode version: Node, Deno and JavaScriptCore of 2026 lowercase U+1C89 differently, so two replicas, or
 * the server and a client, compared names differently and transformed the same pair of renames differently.
 *
 * For each code point: its full lowercase mapping in Unicode 15.0 (U+0130 to U+0069 U+0307, every other to one code
 * point), and U+03C2 (final sigma) to U+03C3. That is `toLowerCase` of an engine of Unicode 15.0 followed by U+03C2 to
 * U+03C3 (the only context `toLowerCase` uses, a capital sigma at the end of a word, then no longer matters). So two
 * names such an engine lowercases alike, or one of an older Unicode (whose mappings are a subset), fold alike: the
 * model never holds two names that Univer's own check (`checkSheetName`, `toLowerCase` in the client's engine) would
 * take for one. An engine of a later Unicode can lowercase alike two names that fold apart (10 LIM-84).
 */
import { FOLD_RUNS, FOLD_SPECIAL } from './foldtable';

/** What each code unit below 0x10000 folds to, 0 where it folds to itself, `LONGER` where it folds to `SPECIAL`. */
const BMP = new Uint16Array(0x10000);
/** What each code point from 0x10000 on folds to, where it folds to another. */
const ASTRAL = new Map<number, number>();
/** U+FFFF, a noncharacter, which nothing folds to: the mark of a fold of more than one code point. */
const LONGER = 0xffff;
const SPECIAL = new Map<number, string>(FOLD_SPECIAL);

for (let i = 0; i < FOLD_RUNS.length; i += 4) {
    const first = FOLD_RUNS[i]!;
    const count = FOLD_RUNS[i + 1]!;
    const stride = FOLD_RUNS[i + 2]!;
    const delta = FOLD_RUNS[i + 3]!;
    for (let k = 0; k < count; k++) {
        const c = first + k * stride;
        if (c < 0x10000) BMP[c] = c + delta;
        else ASTRAL.set(c, c + delta);
    }
}
for (const [c] of FOLD_SPECIAL) BMP[c] = LONGER;

/**
 * The code units of a fold being made: enough for any name (at most 255 code units, 02 §2.4). A longer string (what
 * extraction and the editor fold before they cut a name to 255, R8T-B6) gets a buffer of its own for the call, so
 * that one long string does not leave a large buffer behind for the rest of the process (QB4 of round 10: up to 16 MB).
 */
const units = new Uint16Array(1024);
/** `String.fromCharCode` takes its arguments from a typed array this many at a time. */
const CHUNK = 4096;

/**
 * The fold of `name`: each code point replaced by its fold (a lone surrogate is kept). Linear in the length of the
 * name, a table lookup a code unit; the same string when nothing changes.
 */
export function foldName(name: string): string {
    const n = name.length;
    let i = 0;
    // up to the first code unit that changes, or that starts a pair (most lowercase names have none)
    while (i < n) {
        const c = name.charCodeAt(i);
        if (BMP[c] !== 0 || (c >= 0xd800 && c <= 0xdbff)) break;
        i++;
    }
    if (i === n) return name;
    const start = i;
    // a code point folds to at most two code units
    const u = units.length < 2 * (n - i) ? new Uint16Array(2 * (n - i)) : units;
    let len = 0;
    for (; i < n; i++) {
        const c = name.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
            const d = name.charCodeAt(i + 1);
            if (d >= 0xdc00 && d <= 0xdfff) {
                const to = ASTRAL.get(((c - 0xd800) << 10) + (d - 0xdc00) + 0x10000);
                if (to === undefined) {
                    u[len++] = c;
                    u[len++] = d;
                } else {
                    u[len++] = 0xd800 + ((to - 0x10000) >> 10);
                    u[len++] = 0xdc00 + ((to - 0x10000) & 0x3ff);
                }
                i++;
                continue;
            }
        }
        const to = BMP[c]!;
        if (to === 0) u[len++] = c;
        else if (to !== LONGER) u[len++] = to;
        else {
            const t = SPECIAL.get(c)!;
            for (let k = 0; k < t.length; k++) u[len++] = t.charCodeAt(k);
        }
    }
    let out = name.slice(0, start);
    for (let k = 0; k < len; k += CHUNK) out += String.fromCharCode.apply(null, u.subarray(k, Math.min(len, k + CHUNK)) as unknown as number[]);
    return out;
}

/** Two sheet names are the same name (02 INV-M4): equal folds. */
export function sameName(a: string, b: string): boolean {
    return a === b || foldName(a) === foldName(b);
}

/**
 * The fold of the name each sheet's properties object holds (02 REQ-M54), remembered by the object (properties are
 * replaced, never changed, when an operation renames a sheet, 02 §9). R6T-A4: every rename lowercased every other
 * sheet's name. R9T-A1: the folds were made at the first call that looked at the names, so on a state just read back
 * (a room opening its document, a session's welcome) the first rename or sheet.insert folded every other name, and a
 * refused one did that charged nothing (13 times REQ-M47's statement at 255 sheets through a room, 89 times at 2 000).
 * Now the places that read or make a state fold each name once there (`keepFold`, `carryFold`).
 */
const FOLDS = new WeakMap<object, readonly [string, string]>();

/**
 * The fold of `name`, the name the properties object `props` holds: made once for each object and name. The entry
 * is checked against the name: `extractBook` renames a sheet in place after `extractSheet` folded the name it read,
 * and the entry is made again then (02 REQ-M54).
 */
export function foldOf(props: object, name: string): string {
    const e = FOLDS.get(props);
    if (e !== undefined && e[0] === name) return e[1];
    const folded = foldName(name);
    FOLDS.set(props, [name, folded]);
    return folded;
}

/** Folds now the name a sheet's properties hold, if they hold one (02 REQ-M54): where a state is read or made. */
export function keepFold(props: object): void {
    const name = (props as { name?: unknown }).name;
    if (typeof name === 'string') foldOf(props, name);
}

/**
 * `to`, made from the properties `from` (a copy, or the result of a patch that did not rename the sheet), takes the
 * fold `from` holds when the name is the same, without folding it again; otherwise its name is folded now (02 REQ-M54).
 */
export function carryFold(from: object, to: object): void {
    const name = (to as { name?: unknown }).name;
    if (typeof name !== 'string') return;
    const e = FOLDS.get(from);
    if (e !== undefined && e[0] === name) FOLDS.set(to, e);
    else foldOf(to, name);
}
