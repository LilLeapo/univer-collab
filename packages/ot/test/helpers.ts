import type { Book, Json, JsonObject, Op } from '../src/index';
import { applied, bookToJson, emptyBook, extractSheet } from '../src/index';

/** A normalised workbook (REQ-M25) with sheets `s1..sN`, each rows x cols, named Tab1..TabN. */
export function book(sheets = 1, rows = 6, cols = 5): Book {
    const b = emptyBook();
    b.props.name = '';
    for (let i = 1; i <= sheets; i++) {
        b.sheets.set(`s${i}`, extractSheet({ name: `Tab${i}`, rowCount: rows, columnCount: cols }));
        b.order.push(`s${i}`);
    }
    return b;
}

export function after(b: Book, ...ops: Op[]): Book {
    return applied(b, ops);
}

export function sheetJson(b: Book, id = 's1'): JsonObject {
    return (bookToJson(b).sheets as JsonObject)[id] as JsonObject;
}

export const v = (x: number | string): JsonObject => ({ v: x, t: typeof x === 'number' ? 2 : 1 });

export function setCell(r: number, c: number, patch: JsonObject, sheet = 's1'): Op {
    return { t: 'cells.set', sheet, cells: { [r]: { [c]: patch } } } as Op;
}

/**
 * An object with these own properties, in this order, built without `JSON.parse` (whose reading of escaped keys this
 * engine can get wrong, R4T-F2) and without assignment (which would set the prototype for "__proto__").
 */
export function own(entries: readonly (readonly [string, Json])[]): JsonObject {
    const o: JsonObject = {};
    for (const [k, x] of entries) Object.defineProperty(o, k, { value: x, enumerable: true, writable: true, configurable: true });
    return o;
}

/** Every own key of `x`, at any depth. */
export function keysOf(x: Json, out: string[] = []): string[] {
    if (Array.isArray(x)) for (const y of x) keysOf(y, out);
    else if (x !== null && typeof x === 'object') for (const k of Object.keys(x)) keysOf(x[k]!, out), out.push(k);
    return out;
}

/** The keys 02 REQ-M41 forbids, written out here rather than taken from the code under test. */
export const forbidden = (k: string): boolean => k === '__proto__' || k.includes('\\');
