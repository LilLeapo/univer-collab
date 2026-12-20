/**
 * Objects keyed by data: by row or column index, by sheet id, or the objects inside a JSON value (02 REQ-M40,
 * R4T-A1..A3). Every such object `packages/ot` builds is built here (`keyed.test.ts` scans the sources for others).
 *
 * V8 keeps the array-index keys of an object ("elements") in a flat array for as long as each new key lies less
 * than 1 024 slots past the array's capacity, and grows the array to about 1.5 times the key. An object built by
 * assigning one key near 1 000 to `{}` therefore holds about 1 500 slots, some 12 KB, where `JSON.parse` of the same
 * text makes a dictionary of about 200 B; three keys 1 000 apart take it to 30 KB. Transforms, the JSON form of the
 * state and the diff built rows this way, one per row, so a row of one cell near column 1 000 cost 60 times what the
 * operation that carried it cost on the wire. `keyedObject` assigns directly when the index keys are dense (they
 * fill the array anyway, and assignment is two to three times faster), otherwise it builds the object as `JSON.parse`
 * does: from a text of its index keys, the values and the other keys filled in afterwards.
 */

/** The value of `k` when it is an array index in canonical form ("0", "17"; not "017", "1e3", "-1", "4294967295"), else -1. */
export function arrayIndexOf(k: string): number {
    const n = k.length;
    if (n === 0 || n > 10) return -1;
    let v = 0;
    for (let i = 0; i < n; i++) {
        const d = k.charCodeAt(i) - 48;
        if (d < 0 || d > 9 || (d === 0 && i === 0 && n > 1)) return -1;
        v = v * 10 + d;
    }
    return v <= 4294967294 ? v : -1;
}

/**
 * The index keys of an object are dense when the largest is at most `DENSE_PER_KEY` times their number plus
 * `DENSE_SLACK`. Measured (node 24): built by assignment, such an object holds at most about 1.9 times the heap of the
 * same object from `JSON.parse` (one key at 16 to 20, keyed.test.ts) and takes half its time; past about 8 times their number (12 times for CPU) assignment
 * costs more in both, past 16 times `JSON.parse` switches to a dictionary and assignment costs 4 to 60 times as much.
 */
export const DENSE_PER_KEY = 4;
export const DENSE_SLACK = 16;

/**
 * An object with the own property `keys[i]` set to `values[i]` for every i, in this order: the same own keys in the
 * same order, the same prototype and the same values as `o = {}` after `o[keys[i]] = values[i]` for every i; with
 * `own`, after `setOwn(o, keys[i], values[i])`, which makes a key "__proto__" an own property instead of setting the
 * prototype. Only its size in memory and the time to build it differ.
 */
export function keyedObject<T>(keys: readonly string[], values: readonly T[], own = false): { [k: string]: T } {
    let count = 0;
    let max = -1;
    let proto = false;
    for (let i = 0; i < keys.length; i++) {
        const n = arrayIndexOf(keys[i]!);
        if (n >= 0) {
            count++;
            if (n > max) max = n;
        } else if (keys[i] === '__proto__') {
            proto = true;
        }
    }
    // `JSON.parse` makes "__proto__" an own property; assignment sets the prototype
    if (max <= DENSE_PER_KEY * count + DENSE_SLACK || (proto && !own)) {
        const out: { [k: string]: T } = {};
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i]!;
            if (own && k === '__proto__') Object.defineProperty(out, k, { value: values[i], enumerable: true, writable: true, configurable: true });
            else out[k] = values[i]!;
        }
        return out;
    }
    // only the index keys go into the text: they need no escaping, and they are elements, not properties with a
    // shape. The names follow by assignment, in order, which keeps their order (names enumerate in the order they
    // were created, after every index). A name written with an escape could come back wrong: once node 24.13 has
    // parsed an object in which a name with a backslash follows some keys, it reads a later escaped name in the same
    // place as that earlier one when the text of the later one, cut to its decoded length, equals it; after
    // the text {"a":0,"\\":0} it reads {"a":0,"\n":0} with a backslash for the newline (R4T-F2, 02 REQ-M41)
    let text = '{';
    let first = true;
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (arrayIndexOf(k) < 0) continue;
        text += first ? `"${k}":0` : `,"${k}":0`;
        first = false;
    }
    const out = JSON.parse(`${text}}`) as { [k: string]: T };
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        // "__proto__" only with `own` here (see above)
        if (k === '__proto__' && !Object.prototype.hasOwnProperty.call(out, k)) Object.defineProperty(out, k, { value: values[i], enumerable: true, writable: true, configurable: true });
        else out[k] = values[i]!;
    }
    return out;
}
