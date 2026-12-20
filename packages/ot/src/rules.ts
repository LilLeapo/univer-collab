/**
 * Value rules of the replicated properties (spec 02 §2.4, REQ-M6) and the normal forms they rely on.
 * One definition serves `validateOp` (what an operation may write) and extraction (what a snapshot is read as),
 * so that a normalised state and the operations between two such states always agree (REQ-M22, REQ-M34).
 */
import type { Json, JsonObject } from './json';
import { canonEqual, compact, isAllowedKey, isJsonNumber, isObject, unsignedZero } from './json';
import { normStyle } from './style';
import { AXIS_CUSTOM_ROOM, MAX_INDEX, MAX_SHEET_ID_LENGTH, MAX_SHEET_NAME_LENGTH } from './types';

export type ValueCheck = (v: Json) => boolean;

function onlyKeys(o: JsonObject, keys: readonly string[]): boolean {
    for (const k of Object.keys(o)) if (!keys.includes(k)) return false;
    return true;
}

const FREEZE_KEYS = ['xSplit', 'ySplit', 'startRow', 'startColumn'] as const;
export const DEFAULT_FREEZE: JsonObject = { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 };

/**
 * What Univer makes of a freeze setting (`mergeWorksheetSnapshotWithDefault` in `@univerjs/core`): no split on an
 * axis means no start on it.
 */
export function normFreeze(f: Json | undefined): JsonObject {
    const src = isObject(f) ? f : {};
    // -0 as its JSON text gives it back (02 REQ-M43)
    const num = (x: Json | undefined, fallback: number): number => (typeof x === 'number' ? unsignedZero(x) : fallback);
    const xSplit = num(src.xSplit, 0);
    const ySplit = num(src.ySplit, 0);
    return {
        xSplit,
        ySplit,
        startRow: ySplit === 0 ? -1 : num(src.startRow, -1),
        startColumn: xSplit === 0 ? -1 : num(src.startColumn, -1),
    };
}

/** 0 or 1; not -0, which JSON text writes as "0" (02 REQ-M43), as none of the rules below takes it. */
export const isFlag: ValueCheck = (v) => v === 1 || Object.is(v, 0);
/** Univer's own check for a row height or column width (`isValidSheetDimension` in `@univerjs/core`): finite, >= 0. */
export const isSize: ValueCheck = (v) => typeof v === 'number' && isJsonNumber(v) && v >= 0;
/** Univer's check for the default row height and column width: finite, > 0. */
export const isPositiveSize: ValueCheck = (v) => typeof v === 'number' && isJsonNumber(v) && v > 0;
export const isText: ValueCheck = (v) => typeof v === 'string' && v.length <= 1024;
export const isName: ValueCheck = (v) => typeof v === 'string' && v.length >= 1 && v.length <= MAX_SHEET_NAME_LENGTH;
export const isHiddenState: ValueCheck = (v) => v === 1 || v === 2 || Object.is(v, 0);
export const isFreeze: ValueCheck = (v) =>
    isObject(v) && onlyKeys(v, FREEZE_KEYS) &&
    FREEZE_KEYS.every((k) => typeof v[k] === 'number' && Number.isInteger(v[k]) && isJsonNumber(v[k] as number) && (v[k] as number) >= -1 && (v[k] as number) <= MAX_INDEX) &&
    canonEqual(normFreeze(v), v);
/** A whole Univer style object (row/column `s`, `defaultStyle`) in the normal form of REQ-M35. */
export const isStyleValue: ValueCheck = (v) => isObject(v) && canonEqual(normStyle(v) ?? null, v);
/**
 * Custom row/column data: any Json that `compact` leaves alone (no null members, no empty objects; REQ-M36), within
 * the room of the place (REQ-M42: a row's custom data goes one level deeper in a `sheet.insert` than in a `rows.set`).
 * Compared as `canon` would compare them, without writing or sorting them (`canonEqual`, R10T-A2).
 */
export const isCustomValue: ValueCheck = (v) => canonEqual(compact(v, AXIS_CUSTOM_ROOM) ?? null, v);

/**
 * Sheet ids that are property names of `Object.prototype` (REQ-M39, R2T-3). The model keeps sheets in maps and
 * reads JSON through own properties only, but Univer and other consumers index plain objects by sheet id.
 */
const RESERVED_SHEET_IDS: ReadonlySet<string> = new Set([
    '__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
    'toString', 'valueOf', 'toLocaleString', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
]);

/**
 * A sheet id an operation may name: 1 to MAX_SHEET_ID_LENGTH code units, not a reserved name (REQ-M39), an allowed
 * key (no backslash, REQ-M41): sheet ids are keys of the JSON form of the state and of a snapshot.
 */
export function isSheetId(x: unknown): x is string {
    return typeof x === 'string' && x.length >= 1 && x.length <= MAX_SHEET_ID_LENGTH && isAllowedKey(x) && !RESERVED_SHEET_IDS.has(x);
}

export type PropKind = 'row' | 'col' | 'sheet' | 'book';

/** Allowed keys per property bag: [value check, may be deleted with null]. Anything else is not replicated. */
export const PROP_RULES: Record<PropKind, Record<string, readonly [ValueCheck, boolean]>> = {
    row: { h: [isSize, true], hd: [isFlag, true], ia: [isFlag, true], s: [isStyleValue, true], custom: [isCustomValue, true] },
    col: { w: [isSize, true], hd: [isFlag, true], s: [isStyleValue, true], custom: [isCustomValue, true] },
    sheet: {
        name: [isName, false],
        hidden: [isHiddenState, false],
        tabColor: [isText, false],
        freeze: [isFreeze, false],
        showGridlines: [isFlag, false],
        gridlinesColor: [isText, true],
        defaultStyle: [isStyleValue, true],
        defaultRowHeight: [isPositiveSize, false],
        defaultColumnWidth: [isPositiveSize, false],
        rightToLeft: [isFlag, false],
    },
    book: { name: [isText, false] },
};

/** The rule for `key` in a property bag, own properties only. */
export function ruleOf(kind: PropKind, key: string): readonly [ValueCheck, boolean] | undefined {
    const rules = PROP_RULES[kind];
    return Object.prototype.hasOwnProperty.call(rules, key) ? rules[key] : undefined;
}
