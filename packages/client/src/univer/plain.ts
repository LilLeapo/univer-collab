/**
 * The one way the adapters copy Univer's data as JSON (REQ-AD74).
 *
 * The `JSON.parse` of node 24.13 (V8 13.6) can return a wrong object key (R4T-F2, 02 REQ-M41, 10 LIM-43): once the
 * engine holds an object in which a key with a backslash (K1) follows some keys, it reads a later key written with an
 * escape (K2) in the same place as K1 whenever the text of K2, cut to the decoded length of K2, equals K1 (after
 * `{"a":0,"\\":1}`, `{"a":0,"\n":1}` comes back with a backslash for the newline). Univer may hold such keys (custom
 * data keyed by a Windows path), and every key that needs an escape (a quote, a newline) is written with one. So the
 * adapters never parse: they copy structurally. Measured on a workbook of 100 000 cells (record §9), this takes about
 * half the CPU time of `JSON.parse(JSON.stringify(x))` and 3 % more heap.
 */
import { arrayIndexOf, keyedObject } from '@univer-collab/ot';

/**
 * What `JSON.parse(JSON.stringify(x))` gives on an engine without R4T-F2, built without either: SerializeJSONProperty
 * (ECMA-262 25.5.2.2) and the objects `JSON.parse` builds from its text. `toJSON` is called with the key; boxed
 * primitives are unboxed; non-finite numbers become null and -0 becomes 0; members that are undefined, functions or
 * symbols are left out of objects and become null in arrays, as do holes; keys keep their order, "__proto__" becomes
 * an own property, and an object with index keys is built as `JSON.parse` builds it (`keyedObject`, 02 REQ-M40: one
 * key far out must not cost a dense array). The errors are those of the round trip: a cycle and a BigInt throw a
 * TypeError, a value with nothing to serialise at the top (undefined, a function, a symbol) a SyntaxError.
 */
export function plainJson<T>(x: T): T {
    const out = property('', x, []);
    if (out === undefined) throw new SyntaxError('"undefined" is not valid JSON');
    return out as T;
}

function property(key: string, value: unknown, stack: object[]): unknown {
    if (value !== null && (typeof value === 'object' || typeof value === 'bigint')) {
        const toJSON = (value as { toJSON?: unknown }).toJSON;
        if (typeof toJSON === 'function') value = toJSON.call(value, key);
    }
    if (value === null) return null;
    switch (typeof value) {
        case 'string':
        case 'boolean':
            return value;
        case 'number':
            return Number.isFinite(value) ? value + 0 : null;
        case 'bigint':
            throw new TypeError('Do not know how to serialize a BigInt');
        case 'object': {
            if (value instanceof Number) return property(key, Number(value), stack);
            if (value instanceof String) return String(value);
            if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
            if (value instanceof BigInt) throw new TypeError('Do not know how to serialize a BigInt');
            if (stack.includes(value)) throw new TypeError('Converting circular structure to JSON');
            stack.push(value);
            const out = Array.isArray(value) ? list(value, stack) : record(value as Record<string, unknown>, stack);
            stack.pop();
            return out;
        }
        default:
            // undefined, a function, a symbol
            return undefined;
    }
}

function list(a: readonly unknown[], stack: object[]): unknown[] {
    const n = a.length;
    const out: unknown[] = [];
    for (let i = 0; i < n; i++) {
        const v = property(String(i), a[i], stack);
        out.push(v === undefined ? null : v);
    }
    return out;
}

function record(o: Record<string, unknown>, stack: object[]): Record<string, unknown> {
    const keys = Object.keys(o);
    // index keys come first: an object with them is built as JSON.parse builds it
    if (keys.length && arrayIndexOf(keys[0]!) >= 0) {
        const ks: string[] = [];
        const vs: unknown[] = [];
        for (const k of keys) {
            const v = property(k, o[k], stack);
            if (v === undefined) continue;
            ks.push(k);
            vs.push(v);
        }
        return keyedObject(ks, vs, true);
    }
    const out: Record<string, unknown> = {};
    for (const k of keys) {
        const v = property(k, o[k], stack);
        if (v === undefined) continue;
        if (k === '__proto__') Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
        else out[k] = v;
    }
    return out;
}
