/**
 * Families "prototype-names" and "validate-totality" (2 and 1 fixed bugs), under their common invariant: what comes
 * in from outside is read at the boundary without letting a name or a value of the engine's own through. A sheet id
 * is never a property name of `Object.prototype` (02 §1.4, REQ-M39), no key that is not allowed survives extraction
 * at any depth (REQ-M41, REQ-M42), and validation answers every value with a verdict, never a throw (REQ-M52).
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Json, JsonObject, Sheet } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { check, holds, propsSeed, rngOf, show, total } from '../../../testkit/src/props/harness';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import { extractBook, extractSheet, isSheetId, validateOp, validateOps } from '../../src/index';

const SEED = propsSeed(20261222);

/** 02 §1.4: the reserved sheet ids, as the spec lists them. */
const RESERVED = ['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'valueOf', 'toLocaleString', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'];
const specIsSheetId = (x: unknown): boolean => typeof x === 'string' && x.length >= 1 && x.length <= 128 && x !== '__proto__' && !x.includes('\\') && !RESERVED.includes(x);

function anyId(rng: Rng): unknown {
    const k = rng.int(0, 5);
    if (k <= 1) return pick(rng, RESERVED);
    if (k === 2) return 'a'.repeat(pick(rng, [0, 1, 127, 128, 129]));
    if (k === 3) return pick<unknown>(rng, ['s1', 'a\\b', '\\', 'Constructor', 'toString ', 'n@*!', 7, null]);
    if (k === 4) return pick(rng, RESERVED).toUpperCase();
    return `x${rng.int(0, 9)}`;
}

describe(`boundary: sheet ids (seed ${SEED})`, () => {
    it('REQ-M39 / REQ-M41: a sheet id is 1 to 128 code units, an allowed key, and none of the property names of Object.prototype the spec lists; operations naming another are refused, and extraction drops such sheets', () => {
        check(
            SEED,
            2000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const id = anyId(rng);
                const want = specIsSheetId(id);
                holds(isSheetId(id) === want, 'REQ-M39', () => `isSheetId(${show(id)}) is ${isSheetId(id)}`);
                const op = pick(rng, [
                    { t: 'cells.set', sheet: id, cells: { 0: { 0: { c: { v: 1, t: 2 } } } } },
                    { t: 'sheet.remove', sheet: id, index: 0 },
                    { t: 'rows.insert', sheet: id, at: 0, n: 1 },
                ]);
                holds((validateOp(op) === null) === want, 'REQ-M39', () => `validateOp(${show(op)}) gave ${show(validateOp(op))}`);
                if (typeof id === 'string') {
                    const sheets = JSON.parse(`{${JSON.stringify(id)}: {"name": "X", "rowCount": 2, "columnCount": 2}, "ok": {"name": "Y"}}`) as JsonObject;
                    const book = extractBook({ sheets });
                    holds(book.sheets.has(id) === want && Object.getPrototypeOf(book.sheets) === Map.prototype, 'REQ-M39 / REQ-M23', () => `extractBook kept a sheet with id ${show(id)}: ${book.sheets.has(id)}`);
                }
            })
        );
    });
});

/** A value whose objects carry keys that are not allowed (own "__proto__", a backslash), at any depth, first keys an index or a name. */
function hostile(rng: Rng, depth = 0): string {
    const k = rng.int(0, depth >= 4 ? 1 : 4);
    if (k === 0) return JSON.stringify(pick<Json>(rng, [1, 'a', null, true]));
    if (k === 1) return pick(rng, ['{"__proto__": 1}', '{"a\\\\b": 2}', '{"0": 1, "__proto__": {"x": 1}}', '{"a": 1, "x\\\\": 3}']);
    if (k === 2) return `[${Array.from({ length: rng.int(1, 3) }, () => hostile(rng, depth + 1)).join(',')}]`;
    // the first key decides how the object is built (an index first: keyedObject), so both kinds come first
    const first = chance(rng, 1, 2) ? pick(rng, ['0', '1', '7']) : pick(rng, ['a', 'b', '中']);
    const keys = [first, ...Array.from({ length: rng.int(0, 3) }, () => pick(rng, ['2', '9', 'a', 'z', '__proto__', '__proto__', 'a\\b', '\\', 'c\\']))];
    if (chance(rng, 1, 4)) keys[0] = pick(rng, ['__proto__', 'x\\y']);
    return `{${keys.map((k) => `${JSON.stringify(k)}: ${hostile(rng, depth + 1)}`).join(',')}}`;
}

/** Every key of every object below `x` that is not allowed, with its path. */
function badKeys(x: unknown, path = '$', out: string[] = []): string[] {
    if (Array.isArray(x)) x.forEach((v, i) => badKeys(v, `${path}[${i}]`, out));
    else if (typeof x === 'object' && x !== null) {
        for (const k of Object.getOwnPropertyNames(x)) {
            if (k === '__proto__' || k.includes('\\')) out.push(`${path}.${k}`);
            badKeys((x as Record<string, unknown>)[k], `${path}.${k}`, out);
        }
        if (Object.getPrototypeOf(x) !== Object.prototype && Object.getPrototypeOf(x) !== null && !(x instanceof Map)) out.push(`${path} (prototype changed)`);
    }
    return out;
}

function sheetValues(s: Sheet): unknown {
    const cells: unknown[] = [];
    s.cells.forEach((row) => row.forEach((c) => cells.push(c)));
    return { props: s.props, cells, rows: [...s.rows.values()], cols: [...s.cols.values()] };
}

describe(`boundary: keys that are not allowed (seed ${SEED})`, () => {
    it('REQ-M41 / REQ-M42: extraction drops, at any depth, the members under an own "__proto__" or a key with a backslash, in content, cell custom data, row and column custom data and styles', () => {
        check(
            SEED + 1,
            2000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const text = `{"name": "S", "rowCount": 5, "columnCount": 5,
                    "cellData": {"0": {"0": {"v": 1, "p": ${hostile(rng)}, "custom": ${hostile(rng)}}, "1": {"custom": ${hostile(rng)}, "s": {"bg": {"rgb": ${hostile(rng)}}, "bl": 1}}}},
                    "rowData": {"1": {"h": 20, "custom": ${hostile(rng)}}},
                    "columnData": {"2": {"w": 20, "custom": ${hostile(rng)}}}}`;
                const raw = JSON.parse(text) as JsonObject;
                const sheet = total('REQ-M23', 'extractSheet', () => extractSheet(raw));
                const bad = badKeys(sheetValues(sheet));
                holds(bad.length === 0, 'REQ-M41 / REQ-M42', () => `extraction kept ${bad.slice(0, 5).join(', ')} from ${text.replace(/\s+/g, ' ').slice(0, 1500)}`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Validation is total (REQ-M52)
// ---------------------------------------------------------------------------------------------------------------

/** A value whose reading throws: a Proxy whose traps throw, a revoked Proxy, an object with a throwing getter. */
function trap(rng: Rng, inner: object): unknown {
    const k = rng.int(0, 3);
    if (k === 0) {
        const r = Proxy.revocable(inner, {});
        r.revoke();
        return r.proxy;
    }
    if (k === 1) {
        const which = pick(rng, ['get', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'has'] as const);
        return new Proxy(inner, { [which]: () => { throw new Error(`trap ${which}`); } });
    }
    if (k === 2) {
        const o = { ...inner };
        Object.defineProperty(o, pick(rng, ['v', 't', 'sheet', 'cells', '0']), { enumerable: true, get: () => { throw new Error('getter'); } });
        return o;
    }
    return new Proxy(inner, { get: (t, p, r) => { if (chance(rng, 1, 2)) throw new Error('sometimes'); return Reflect.get(t, p, r) as unknown; } });
}

describe(`boundary: validation answers every value (seed ${SEED})`, () => {
    it('REQ-M52: validateOp and validateOps return a reason, never throw, for operations and sequences holding a value whose reading throws, at any place', () => {
        check(
            SEED + 2,
            2000,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const cell: JsonObject = { c: { v: 1, t: 2 } };
                const row: JsonObject = { 0: cell };
                const op: JsonObject = { t: 'cells.set', sheet: 's1', cells: { 3: row } };
                const where = rng.int(0, 4);
                let subject: unknown;
                if (where === 0) subject = trap(rng, op);
                else if (where === 1) subject = { ...op, cells: trap(rng, { 3: row }) };
                else if (where === 2) subject = { ...op, cells: { 3: trap(rng, row) } };
                else if (where === 3) subject = { ...op, cells: { 3: { 0: trap(rng, cell) } } };
                else subject = { t: 'rows.set', sheet: 's1', rows: { 1: trap(rng, { h: 20 }) } };
                const one = total('REQ-M52', 'validateOp', () => validateOp(subject));
                holds(typeof one === 'string' || one === null, 'REQ-M52', () => `validateOp gave ${show(one)}`);
                const list = chance(rng, 1, 3) ? trap(rng, [op, subject]) : [op, subject];
                const many = total('REQ-M52', 'validateOps', () => validateOps(list));
                holds(typeof many === 'string' || many === null, 'REQ-M52', () => `validateOps gave ${show(many)}`);
            })
        );
    });
});
