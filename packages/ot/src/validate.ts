/**
 * Format validation (spec 02 §5) and semantic preconditions (spec 02 §6).
 * `validateOp` needs no state; `precheck` checks an op against the state it is about to be applied to.
 */
import type { Json, JsonObject } from './json';
import type { Book, Op, Rect, Sheet } from './types';
import { extractSheet, normContent, rectFromRange, sheetNameOf, sheetToRaw } from './extract';
import { foldName, foldOf } from './fold';
import { IndexSet } from './indexed';
import { canonEqual, fitsIn, getOwn, isAllowedKey, isJsonNumber, isObject } from './json';
import { applyOp, cloneBook, copyOnWrite } from './model';
import { isName, isSheetId, type PropKind, ruleOf } from './rules';
import { indexOfRect, intersectingFlags, isRowAxis, isStructOp, rectArea, rectKey } from './struct';
import { isFlatStyleEntryNormal, isFlatStyleKey } from './style';
import { isHiddenValue } from './transform';
import { CELL_CUSTOM_ROOM, isIndex, isIndexKey, MAX_INDEX, MAX_JSON_DEPTH, MAX_RECTS_PER_OP } from './types';

export interface ValidateOptions {
    /** Registered opaque families. Unknown families are rejected. */
    families?: ReadonlySet<string>;
}

/**
 * Json with finite numbers only, bounded depth, no undefined, every object key allowed (`isAllowedKey`, REQ-M41),
 * and nothing its JSON text does not carry (02 REQ-M43): no -0 (`isJsonNumber`, the predicate extraction reads
 * with), no hole in an array (`every` skips holes, R6T-B2), and only members the text writes and reads back as they
 * are (R7T-B1): every own member of an object or an array is an enumerable data member with a string key, read once
 * from its descriptor (a getter could answer the check, the copy and the text differently; `JSON.stringify` skips a
 * hidden or symbol-keyed member and calls a `toJSON` however it is hidden); an array has `Array.prototype` (a
 * subclass can give it a `toJSON`) and no members besides its indexes and `length`. A `Proxy` can still answer each
 * read differently, which nothing here can see (10 LIM-82).
 */
function isJson(x: unknown, depth = 0): x is Json {
    if (depth > MAX_JSON_DEPTH) return false;
    if (x === null) return true;
    switch (typeof x) {
        case 'boolean':
        case 'string':
            return true;
        case 'number':
            return isJsonNumber(x);
        case 'object': {
            if (Object.getOwnPropertySymbols(x).length !== 0) return false;
            if (Array.isArray(x)) {
                if (Object.getPrototypeOf(x) !== Array.prototype) return false;
                const n = x.length;
                // the indexes and `length`, nothing else (a hole is one name fewer, an extra member one more)
                if (Object.getOwnPropertyNames(x).length !== n + 1) return false;
                for (let i = 0; i < n; i++) if (!isJsonMember(Object.getOwnPropertyDescriptor(x, i), depth)) return false;
                return true;
            }
            const proto = Object.getPrototypeOf(x);
            if (proto !== Object.prototype && proto !== null) return false;
            // `Object.keys` is the enumerable names; the same count of own names leaves no hidden one
            const keys = Object.keys(x);
            if (Object.getOwnPropertyNames(x).length !== keys.length) return false;
            for (const k of keys) if (!isAllowedKey(k) || !isJsonMember(Object.getOwnPropertyDescriptor(x, k), depth)) return false;
            return true;
        }
        default:
            return false;
    }
}

/**
 * An own, enumerable data member whose value is Json one level down. An accessor's descriptor has no value (its
 * `value` reads undefined, which is not Json), so its getter is never run.
 */
function isJsonMember(d: PropertyDescriptor | undefined, depth: number): boolean {
    return d !== undefined && d.enumerable === true && isJson(d.value, depth + 1);
}

function onlyKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
    for (const k of Object.keys(o)) if (!keys.includes(k)) return false;
    return true;
}

function checkPatch(p: unknown, what: string): string | null {
    if (!isObject(p)) return `${what} must be an object`;
    const keys = Object.keys(p);
    if (keys.length === 0) return `${what} must not be empty`;
    for (const k of keys) {
        if (k.length === 0) return `${what} has an empty key`;
        if (!isAllowedKey(k)) return `${what} has a forbidden key`;
    }
    return null;
}

/** A property patch: replicated keys only (02 §2.4, REQ-M6), each value valid by its rule or a permitted deletion. */
function checkTypedPatch(p: unknown, kind: PropKind): string | null {
    const e = checkPatch(p, 'props patch');
    if (e) return e;
    for (const k of Object.keys(p as JsonObject)) {
        const rule = ruleOf(kind, k);
        if (!rule) return `property "${k}" is not replicated for a ${kind}`;
        const v = (p as JsonObject)[k]!;
        if (v === null) {
            if (!rule[1]) return `property "${k}" cannot be deleted`;
        } else if (!rule[0](v)) {
            return `property "${k}" has an invalid value`;
        }
    }
    return null;
}

/**
 * Whether a cell's content, as an operation or a raw sheet carries it, holds a value `v` that is an object or an array:
 * never the normal form, which types every value (text, a number, 1 or 0, `typeValue`) or drops it with a formula. Such
 * content is refused before `normContent` is run on it, whose `canon` text of the value wrote and sorted every key of it
 * (R11T-A1: 5.7 yardsticks a character of an object of many short keys). The verdict and its reason are the same.
 */
function objectValue(c: JsonObject): boolean {
    const v = getOwn(c, 'v');
    return typeof v === 'object' && v !== null;
}

/** Whether a raw sheet's `cellData` holds a cell whose value is an object or an array (`objectValue`): not in normal form. */
function rawObjectValue(raw: JsonObject): boolean {
    const cells = getOwn(raw, 'cellData');
    if (!isObject(cells)) return false;
    for (const r of Object.keys(cells)) {
        const row = cells[r];
        if (!isObject(row)) continue;
        for (const c of Object.keys(row)) {
            const cell = row[c];
            if (isObject(cell) && objectValue(cell)) return true;
        }
    }
    return false;
}

/** A style patch of a cell: entries of the flat style (REQ-M27), each one in normal form or a deletion (REQ-M35). */
function checkStylePatch(p: unknown): string | null {
    const e = checkPatch(p, 'style patch');
    if (e) return e;
    for (const k of Object.keys(p as JsonObject)) {
        if (!isFlatStyleKey(k)) return `style key "${k}" is not a style entry`;
        const v = (p as JsonObject)[k]!;
        if (v !== null && !isFlatStyleEntryNormal(k, v)) return `style entry "${k}" is not in normal form`;
    }
    return null;
}

function checkRect(r: unknown): string | null {
    if (!isObject(r) || !onlyKeys(r, ['r0', 'r1', 'c0', 'c1'])) return 'rect must be {r0,r1,c0,c1}';
    if (!isIndex(r.r0) || !isIndex(r.r1) || !isIndex(r.c0) || !isIndex(r.c1)) return 'rect bounds must be indexes';
    if (r.r0 > r.r1 || r.c0 > r.c1) return 'rect bounds must be ordered';
    if (r.r0 === r.r1 && r.c0 === r.c1) return 'a merge must cover at least two cells';
    return null;
}

function checkMuts(m: unknown): string | null {
    if (!Array.isArray(m) || m.length === 0) return 'muts must be a non-empty array';
    for (const x of m) {
        if (!isObject(x) || !onlyKeys(x, ['id', 'params'])) return 'each mutation must be {id, params}';
        if (typeof x.id !== 'string' || x.id.length === 0 || x.id.length > 256) return 'mutation id must be a non-empty string';
        if (!('params' in x)) return 'mutation params missing';
    }
    return null;
}

/**
 * The reason given for an operation (`validateOp`) or a sequence (`validateOps`) whose reading threw: a `Proxy` whose
 * trap throws, a revoked one (02 REQ-M52, R8T-B2). Fixed text: what was thrown is the value's, and may itself throw
 * when it is written.
 */
export const UNREADABLE_OP = 'op cannot be read: reading it threw';
export const UNREADABLE_OPS = 'ops cannot be read: reading them threw';

/**
 * Returns null when the op is well formed, otherwise the reason. Never throws (02 REQ-M52): the room and the session
 * call it on what arrives, where a throw is no refusal (the room's queue stops the room, the session starts over with
 * `protocol`); an op whose reading throws (a `Proxy` whose trap throws, a revoked one, 10 LIM-82) is refused with
 * `UNREADABLE_OP`, and so is one that throws for any other reason while it is read (the options' `families` too).
 */
export function validateOp(op: unknown, opts: ValidateOptions = {}): string | null {
    try {
        return checkOp(op, opts);
    } catch {
        return UNREADABLE_OP;
    }
}

function checkOp(op: unknown, opts: ValidateOptions): string | null {
    if (!isObject(op as Json)) return 'op must be an object';
    if (!isJson(op)) return 'op must be plain JSON with finite numbers and bounded depth';
    const o = op as Record<string, Json>;
    if (typeof o.t !== 'string') return 'op.t must be a string';
    const needSheet = (): string | null => (isSheetId(o.sheet) ? null : 'sheet must be a string of length 1-128');
    switch (o.t) {
        case 'cells.set': {
            if (!onlyKeys(o, ['t', 'sheet', 'cells'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            if (!isObject(o.cells) || Object.keys(o.cells).length === 0) return 'cells must be a non-empty object';
            for (const r of Object.keys(o.cells)) {
                if (!isIndexKey(r)) return 'row key must be a canonical index';
                const row = o.cells[r];
                if (!isObject(row) || Object.keys(row).length === 0) return 'row patch must be a non-empty object';
                for (const c of Object.keys(row)) {
                    if (!isIndexKey(c)) return 'column key must be a canonical index';
                    const p = row[c];
                    if (!isObject(p) || !onlyKeys(p, ['c', 's', 'x'])) return 'cell patch must be {c?, s?, x?}';
                    if (Object.keys(p).length === 0) return 'cell patch must not be empty';
                    if ('c' in p && p.c !== null && !isObject(p.c)) return 'cell content must be an object or null';
                    if (isObject(p.c) && (objectValue(p.c) || !canonEqual(normContent(p.c) ?? null, p.c))) return 'cell content is not in normal form (typed value, no nulls, no formula result)';
                    if ('s' in p) {
                        const e2 = checkStylePatch(p.s);
                        if (e2) return e2;
                    }
                    // a sheet.insert carries a cell's custom data one level deeper than this operation (REQ-M42)
                    if (p.x !== undefined && !fitsIn(p.x, CELL_CUSTOM_ROOM)) return `custom data of a cell nested more than ${CELL_CUSTOM_ROOM} levels deep`;
                }
            }
            return null;
        }
        case 'rows.set':
        case 'cols.set': {
            const field = o.t === 'rows.set' ? 'rows' : 'cols';
            if (!onlyKeys(o, ['t', 'sheet', field])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            const m = o[field];
            if (!isObject(m) || Object.keys(m).length === 0) return `${field} must be a non-empty object`;
            for (const i of Object.keys(m)) {
                if (!isIndexKey(i)) return 'index key must be canonical';
                const e2 = checkTypedPatch(m[i], o.t === 'rows.set' ? 'row' : 'col');
                if (e2) return e2;
            }
            return null;
        }
        case 'merges.add':
        case 'merges.remove': {
            if (!onlyKeys(o, ['t', 'sheet', 'rects'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            if (!Array.isArray(o.rects) || o.rects.length === 0 || o.rects.length > MAX_RECTS_PER_OP) return 'rects must be a non-empty array';
            for (const r of o.rects) {
                const e2 = checkRect(r);
                if (e2) return e2;
            }
            return null;
        }
        case 'rows.insert':
        case 'cols.insert':
        case 'rows.remove':
        case 'cols.remove': {
            if (!onlyKeys(o, ['t', 'sheet', 'at', 'n'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            if (!isIndex(o.at)) return 'at must be an index';
            if (!isIndex(o.n) || o.n < 1) return 'n must be an integer >= 1';
            if ((o.at as number) + (o.n as number) > MAX_INDEX) return 'at + n exceeds MAX_INDEX';
            return null;
        }
        case 'rows.move':
        case 'cols.move': {
            if (!onlyKeys(o, ['t', 'sheet', 'from', 'n', 'to'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            if (!isIndex(o.from) || !isIndex(o.to)) return 'from/to must be indexes';
            if (!isIndex(o.n) || o.n < 1) return 'n must be an integer >= 1';
            if ((o.from as number) + (o.n as number) > MAX_INDEX) return 'from + n exceeds MAX_INDEX';
            // a target inside or at the edge of the moved block moves nothing; Univer rejects most of these
            if ((o.to as number) >= (o.from as number) && (o.to as number) <= (o.from as number) + (o.n as number)) return 'move target lies within the moved block';
            return null;
        }
        case 'sheet.insert': {
            if (!onlyKeys(o, ['t', 'sheet', 'index', 'raw'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            if (!isIndex(o.index)) return 'index must be an index';
            if (!isObject(o.raw)) return 'raw must be an object';
            // the new sheet has a name of its own (R2T-1), and the raw is exactly what the model makes of it, so
            // that every replica and Univer build the same sheet and it satisfies the invariants (REQ-M28, R2T-4)
            if (!isName(getOwn(o.raw, 'name') ?? null)) return 'raw must have a valid name';
            // compared as `canon` compares, without writing or sorting either (R10T-A2); the model's raw form shares the
            // values extraction made, which nothing here changes. A cell whose value is an object is not in it: refused
            // before extraction writes and sorts its `canon` text (R11T-A1), every cell of the raw being in the comparison
            if (rawObjectValue(o.raw) || !canonEqual(sheetToRaw(extractSheet(o.raw), o.sheet as string, false), o.raw)) return 'raw is not in normal form';
            return null;
        }
        case 'sheet.remove': {
            if (!onlyKeys(o, ['t', 'sheet', 'index'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            if (!isIndex(o.index)) return 'index must be an index';
            return null;
        }
        case 'sheet.move': {
            if (!onlyKeys(o, ['t', 'sheet', 'to'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            if (!isIndex(o.to)) return 'to must be an index';
            return null;
        }
        case 'sheet.set': {
            if (!onlyKeys(o, ['t', 'sheet', 'props'])) return 'unknown field';
            const e = needSheet();
            if (e) return e;
            return checkTypedPatch(o.props, 'sheet');
        }
        case 'book.set': {
            if (!onlyKeys(o, ['t', 'props'])) return 'unknown field';
            return checkTypedPatch(o.props, 'book');
        }
        case 'opaque': {
            if (!onlyKeys(o, ['t', 'family', 'sheet', 'muts'])) return 'unknown field';
            if (typeof o.family !== 'string' || o.family.length === 0 || o.family.length > 64) return 'family must be a non-empty string';
            // the chain key separators (R1T-15), and a backslash, which no key may contain (REQ-M41)
            if (/[@!*|\\]/.test(o.family)) return 'family contains a reserved character';
            if (opts.families && !opts.families.has(o.family)) return `family "${o.family}" is not registered`;
            if ('sheet' in o && !isSheetId(o.sheet)) return 'sheet must be a string of length 1-128';
            return checkMuts(o.muts);
        }
        case 'exclusive': {
            if (!onlyKeys(o, ['t', 'sheet', 'muts'])) return 'unknown field';
            if ('sheet' in o && !isSheetId(o.sheet)) return 'sheet must be a string of length 1-128';
            return checkMuts(o.muts);
        }
        default:
            return `unknown op type "${o.t}"`;
    }
}

/** The first malformed op of a sequence, with its index, or null. Never throws (02 REQ-M52): see `validateOp`. */
export function validateOps(ops: unknown, opts: ValidateOptions = {}): string | null {
    try {
        // `Array.isArray` throws on a revoked Proxy; reading `length` or an element runs a trap
        if (!Array.isArray(ops)) return 'ops must be an array';
        for (let i = 0; i < ops.length; i++) {
            const e = validateOp(ops[i], opts);
            if (e) return `ops[${i}]: ${e}`;
        }
        return null;
    } catch {
        return UNREADABLE_OPS;
    }
}

/** Number of cells an op touches; used for size limits. */
export function cellCount(op: Op): number {
    if (op.t !== 'cells.set') return 0;
    let n = 0;
    for (const r of Object.keys(op.cells)) n += Object.keys(op.cells[r]!).length;
    return n;
}

/**
 * Another sheet has `name`, without regard to case: the folds are equal (INV-M4, REQ-M49; Univer's `checkSheetName`
 * compares the engine's `toLowerCase`, which the fold refines no case of, R3T-6, R7T-B4). The other names are folded
 * once each, not once a call (02 REQ-M46): `foldOf` remembers the fold by the properties object, and the places that
 * read or make a state fold each name there (02 REQ-M54, R9T-A1), so no call folds them. R6T-A4: every rename
 * lowercased every other sheet's name, 2 000 renames against 256 sheets of 255 code units took 2.3 s, charged nothing.
 */
function nameTaken(book: Book, name: string, except: string): boolean {
    const folded = foldName(name);
    for (const [id, s] of book.sheets) {
        const n = s.props.name;
        if (id !== except && typeof n === 'string' && foldOf(s.props, n) === folded) return true;
    }
    return false;
}

function otherVisibleSheet(book: Book, except: string): boolean {
    for (const [id, s] of book.sheets) if (id !== except && !isHiddenValue(s.props.hidden)) return true;
    return false;
}

function inBounds(s: Sheet, r: Rect): boolean {
    return r.r1 < s.rowCount && r.c1 < s.colCount;
}

/**
 * Semantic preconditions: is `op` meaningful on `book`? Returns null when it is, otherwise the reason.
 * TP1 is only promised for operations that pass this check on the state they are defined on.
 * `precheckBounded`, then `precheckMerges`; `tryApplyOps` checks the limits between the two (02 REQ-M45).
 */
export function precheck(book: Book, op: Op): string | null {
    return precheckBounded(book, op) ?? precheckMerges(book, op);
}

/**
 * The part of `precheck` whose work the operation bounds, whatever the state: everything but whether the
 * rectangles of a `merges.add` meet a merge of the sheet or each other.
 */
export function precheckBounded(book: Book, op: Op): string | null {
    if (op.t === 'book.set') return null;
    if (op.t === 'sheet.insert') {
        if (book.sheets.has(op.sheet)) return 'sheet id already exists';
        if (op.index > book.order.length) return 'sheet index out of range';
        if (nameTaken(book, sheetNameOf(op.raw), op.sheet)) return 'sheet name already in use';
        return null;
    }
    if ((op.t === 'opaque' || op.t === 'exclusive') && op.sheet === undefined) return null;
    const sheet = book.sheets.get(op.sheet as string);
    if (!sheet) return 'sheet does not exist';
    switch (op.t) {
        case 'cells.set':
            for (const r of Object.keys(op.cells)) {
                if (Number(r) >= sheet.rowCount) return 'row out of range';
                for (const c of Object.keys(op.cells[r]!)) if (Number(c) >= sheet.colCount) return 'column out of range';
            }
            return null;
        case 'rows.set':
            for (const i of Object.keys(op.rows)) if (Number(i) >= sheet.rowCount) return 'row out of range';
            return null;
        case 'cols.set':
            for (const i of Object.keys(op.cols)) if (Number(i) >= sheet.colCount) return 'column out of range';
            return null;
        case 'merges.add': {
            for (const r of op.rects) {
                if (rectArea(r) < 2) return 'merge must cover at least two cells';
                if (!inBounds(sheet, r)) return 'merge out of range';
            }
            // whether they meet a merge or each other: precheckMerges
            return null;
        }
        case 'merges.remove': {
            // binary search in the sorted merge list: O(log m) per rectangle (R3T-3)
            const seen = new Set<string>();
            for (const r of op.rects) {
                const k = rectKey(r);
                if (indexOfRect(sheet.merges, r) < 0) return 'merge does not exist';
                if (seen.has(k)) return 'duplicate merge in one op';
                seen.add(k);
            }
            return null;
        }
        case 'sheet.remove':
            if (book.order.indexOf(op.sheet) !== op.index) return 'sheet index does not match its position';
            if (book.order.length < 2) return 'cannot remove the last sheet';
            if (!otherVisibleSheet(book, op.sheet)) return 'cannot remove the last visible sheet';
            return null;
        case 'sheet.move':
            if (op.to > book.order.length - 1) return 'sheet index out of range';
            return null;
        case 'sheet.set':
            if (typeof op.props.name === 'string' && nameTaken(book, op.props.name, op.sheet)) return 'sheet name already in use';
            if (isHiddenValue(op.props.hidden) && !otherVisibleSheet(book, op.sheet)) return 'cannot hide the last visible sheet';
            return null;
        case 'opaque':
        case 'exclusive':
            return null;
        default:
            if (!isStructOp(op)) return null;
            switch (op.t) {
                case 'rows.insert':
                    return op.at <= sheet.rowCount && sheet.rowCount + op.n <= MAX_INDEX ? null : 'row insert out of range';
                case 'cols.insert':
                    return op.at <= sheet.colCount && sheet.colCount + op.n <= MAX_INDEX ? null : 'column insert out of range';
                case 'rows.remove':
                    return op.at + op.n <= sheet.rowCount ? null : 'row removal out of range';
                case 'cols.remove':
                    return op.at + op.n <= sheet.colCount ? null : 'column removal out of range';
                case 'rows.move':
                    return op.from + op.n <= sheet.rowCount && op.to <= sheet.rowCount ? null : 'row move out of range';
                case 'cols.move':
                    return op.from + op.n <= sheet.colCount && op.to <= sheet.colCount ? null : 'column move out of range';
            }
    }
    return null;
}

/**
 * The part of `precheck` that grows with the state: whether the rectangles of a `merges.add` meet a merge of the
 * sheet, or each other. Sweeps instead of pairwise tests (R2T-5): O(m + n log n) for n rectangles against m merges
 * (REQ-M44). Null for every other operation and for one `precheckBounded` refuses on the grounds it does not check.
 */
export function precheckMerges(book: Book, op: Op): string | null {
    if (op.t !== 'merges.add') return null;
    const sheet = book.sheets.get(op.sheet);
    if (!sheet) return null;
    if (intersectingFlags(op.rects, sheet.merges).some((f) => f)) return 'merge overlaps an existing merge';
    if (intersectingFlags(op.rects, null).some((f) => f)) return 'merges in one op overlap';
    return null;
}

/** Check a sequence against a state without changing it. Returns the first failure, or null. */
export function precheckOps(book: Book, ops: readonly Op[]): string | null {
    const b = cloneBook(book);
    for (let i = 0; i < ops.length; i++) {
        const e = precheck(b, ops[i]!);
        if (e) return `ops[${i}] (${ops[i]!.t}): ${e}`;
        applyOp(b, ops[i]!);
    }
    return null;
}

export const MAX_ROWS = 1_048_576;
export const MAX_COLS = 16_384;
export const MAX_SHEETS = 256;

/** Work allowed to one changeset (LIM-13, R2T-6): see `applyWork`. */
export const MAX_APPLY_WORK = 4_000_000;

/** The weight the merges of one sheet may have (02 REQ-M55, LIM-199): see `mergeWeight`. */
export const MAX_MERGE_WEIGHT = 1_048_576;

/** What each row a merge spans adds to its weight, in cells (02 REQ-M55): Univer keeps a map for every such row. */
export const MERGE_ROW_WEIGHT = 8;

const TOO_MANY_MERGED = 'too many merged cells';

/**
 * The weight of a merge (02 REQ-M55): its rows times its columns plus MERGE_ROW_WEIGHT. What Univer's cache of the
 * merges of a sheet holds for it, counted in cells: an entry for every cell it covers and a map for every row it spans
 * (04 LIM-AD55; about 28 bytes a cell, 184 a row). Exact while it is below 2^53, far above any bound compared with it.
 */
export function mergeWeight(r: Rect): number {
    return (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1 + MERGE_ROW_WEIGHT);
}

/**
 * The weight `op` adds to the merges of `sheet` when it is applied where it passes `precheck` (02 REQ-M55): a
 * `merges.add`, the weight of its rectangles (`applyOp` skips one of fewer than two cells); a `rows.insert` or
 * `cols.insert`, `n` rows (columns) of every merge whose first row (column) is before `at` and whose last is at or
 * after it (02 §4.5: those it grows); any other operation, 0 (removing and moving never grow a merge, §4.5).
 */
function addedWeight(sheet: Sheet, op: Op): number {
    if (op.t === 'merges.add') {
        let n = 0;
        for (const r of op.rects) if (rectArea(r) >= 2) n += mergeWeight(r);
        return n;
    }
    if (op.t !== 'rows.insert' && op.t !== 'cols.insert') return 0;
    const rows = op.t === 'rows.insert';
    let n = 0;
    for (const m of sheet.merges) {
        if (rows ? m.r0 < op.at && op.at <= m.r1 : m.c0 < op.at && op.at <= m.c1) n += op.n * (rows ? m.c1 - m.c0 + 1 + MERGE_ROW_WEIGHT : m.r1 - m.r0 + 1);
    }
    return n;
}

/**
 * The weight of the merges a `sheet.insert` makes (02 REQ-M55): of every range of its raw's `mergeData` that reads as
 * a merge. For a raw in normal form (REQ-M38) these are the merges of the sheet it makes; for any other, at least those.
 * Costs the length of the raw's list, which its own size bounds.
 */
function rawMergeWeight(raw: JsonObject): number {
    const list = getOwn(raw, 'mergeData');
    if (!Array.isArray(list)) return 0;
    let n = 0;
    for (const x of list) {
        const r = rectFromRange(x);
        if (r && rectArea(r) >= 2) n += mergeWeight(r);
    }
    return n;
}

/**
 * The bound on the merges of a sheet (02 REQ-M55, LIM-199): an operation that adds weight to the merges of its sheet
 * (`addedWeight`) is refused when they would then weigh more than MAX_MERGE_WEIGHT; one that adds none is never
 * refused here, also on a sheet that weighs more already (REQ-M56). Reads the merges of the sheet at most twice
 * (`addedWeight`, then the sum when the operation adds weight), and only for an operation whose `applyWork` counts them
 * (one unit a merge, REQ-M47). `sheet.insert` is judged in the size limits (`rawMergeWeight`).
 */
export function mergeLimit(book: Book, op: Op): string | null {
    if (op.t !== 'merges.add' && op.t !== 'rows.insert' && op.t !== 'cols.insert') return null;
    const sheet = book.sheets.get(op.sheet);
    if (!sheet) return null;
    const added = addedWeight(sheet, op);
    if (added === 0) return null;
    let w = added;
    if (w > MAX_MERGE_WEIGHT) return TOO_MANY_MERGED;
    for (const m of sheet.merges) {
        w += mergeWeight(m);
        if (w > MAX_MERGE_WEIGHT) return TOO_MANY_MERGED;
    }
    return null;
}

/** The work of the operations of one changeset admitted so far; one record per `tryApplyOps` call. */
export interface ApplyUsage {
    work: number;
    /** what the changeset has been charged for copying so far, by sheet (`copyWork`, 02 REQ-M48); kept by `limitCheck` */
    copied?: Map<string, Copied>;
    /** what it has been charged for copying of the book's own maps and list (`copyWork`, 02 REQ-M51); kept by `limitCheck` */
    book?: BookCopied;
}

/** What a changeset has been charged for copying of the book's map of sheets, list of sheets and chains (`copyWork`) */
export interface BookCopied {
    sheets: boolean;
    order: boolean;
    opaque: boolean;
}

/** What a changeset has been charged for copying of one sheet (`copyWork`) */
export interface Copied {
    /** its matrix of rows of cells */
    cells: boolean;
    /** its row properties */
    rows: boolean;
    /** its column properties */
    cols: boolean;
    /** the rows of its cell matrix, by index, since the last structure operation on the sheet */
    lines: Set<number>;
}

/**
 * The work of applying `op` to `book`, in stored entries it visits: a row operation re-keys the rows of the
 * cell matrix and the row properties, a column operation re-keys every stored cell and the column properties,
 * either one adjusts every merge; a merge operation checks its rectangles against every merge; an operation on the
 * list of sheets (inserting, removing, moving, renaming or hiding one) looks at every sheet. Other operations cost
 * nothing here (their size is bounded by the message size). Deterministic: a function of the state.
 * With `cap`, a column operation stops counting its cells once they are more than `cap`, and gives a number above
 * `cap` (02 REQ-M45: what decides that an operation is over the budget does not cost what the operation would).
 */
export function applyWork(book: Book, op: Op, cap = Number.POSITIVE_INFINITY): number {
    // the operations on the list of sheets look at every sheet (a name in use, another visible sheet) or move the
    // list: the number of sheets, which only the size of the state bounds (02 REQ-M46, R6T-A4)
    if (op.t === 'sheet.insert' || op.t === 'sheet.move') return book.order.length;
    // removing a sheet also looks at every fingerprint chain, to remove the sheet's (R7T-A2)
    if (op.t === 'sheet.remove') return book.order.length + book.opaque.size;
    if (op.t === 'sheet.set') return typeof op.props.name === 'string' || isHiddenValue(op.props.hidden) ? book.order.length : 0;
    if (!isStructOp(op) && op.t !== 'merges.add' && op.t !== 'merges.remove') return 0;
    const sheet = book.sheets.get(op.sheet);
    if (!sheet) return 0;
    if (op.t === 'merges.add' || op.t === 'merges.remove') return sheet.merges.length + op.rects.length;
    if (isRowAxis(op)) return sheet.cells.size + sheet.rows.size + sheet.merges.length;
    let cells = 0;
    for (const row of sheet.cells.values()) {
        cells += row.size;
        if (cells > cap) return cells;
    }
    return cells + sheet.cols.size + sheet.merges.length;
}

/**
 * What copy on write (REQ-S5) may copy to apply `op` as part of a changeset, in entries (02 REQ-M48, REQ-M51): the
 * first write of the changeset into the book's map of sheets (a write into a sheet that is there, inserting or
 * removing one), into its list of sheets (inserting or moving one) and into its fingerprint chains (`opaque`,
 * `exclusive`, removing a sheet) copies that map or list; the first cells.set of the changeset on a sheet copies its
 * matrix of rows, the first write in a row (since the last structure operation on the sheet, which moves or rebuilds
 * rows) copies that row, the first `rows.set` (`cols.set`) copies the sheet's row (column) properties. At least what
 * `tryApplyOps` copies, never less; a function of the state and of the changeset so far, which `copied` and `whole`
 * record (and this function updates). Costs what the operation carries, plus the entries charged.
 */
export function copyWork(book: Book, op: Op, copied: Map<string, Copied>, whole: BookCopied): number {
    let n = 0;
    if (!whole.sheets && writesSheetMap(book, op)) {
        n += book.sheets.size;
        whole.sheets = true;
    }
    if (!whole.order && (op.t === 'sheet.insert' || op.t === 'sheet.move')) {
        n += book.order.length;
        whole.order = true;
    }
    // removing a sheet makes a new list (charged by applyWork), which later operations write in place
    if (op.t === 'sheet.remove') whole.order = true;
    if (!whole.opaque && (op.t === 'opaque' || op.t === 'exclusive' || op.t === 'sheet.remove')) {
        n += book.opaque.size;
        whole.opaque = true;
    }
    return n + sheetCopies(book, op, copied);
}

/** Whether applying `op` writes into the book's map of sheets: inserting or removing a sheet, or writing into one. */
function writesSheetMap(book: Book, op: Op): boolean {
    switch (op.t) {
        case 'sheet.insert':
            return true;
        case 'book.set':
        case 'sheet.move':
        case 'opaque':
        case 'exclusive':
            return false;
        default:
            return book.sheets.has(op.sheet);
    }
}

/** The part of `copyWork` within one sheet (02 REQ-M48). */
function sheetCopies(book: Book, op: Op, copied: Map<string, Copied>): number {
    if (op.t === 'sheet.remove') copied.delete(op.sheet);
    if (!('sheet' in op) || op.sheet === undefined) return 0;
    const sheet = book.sheets.get(op.sheet);
    if (!sheet) return 0;
    let c = copied.get(op.sheet);
    if (isStructOp(op)) {
        c?.lines.clear();
        return 0;
    }
    if (op.t !== 'cells.set' && op.t !== 'rows.set' && op.t !== 'cols.set') return 0;
    if (!c) copied.set(op.sheet, (c = { cells: false, rows: false, cols: false, lines: new IndexSet() }));
    let n = 0;
    if (op.t === 'rows.set') {
        if (!c.rows) n = sheet.rows.size;
        c.rows = true;
        return n;
    }
    if (op.t === 'cols.set') {
        if (!c.cols) n = sheet.cols.size;
        c.cols = true;
        return n;
    }
    if (!c.cells) n = sheet.cells.size;
    c.cells = true;
    for (const rk of Object.keys(op.cells)) {
        const r = Number(rk);
        if (c.lines.has(r)) continue;
        c.lines.add(r);
        n += sheet.cells.get(r)?.size ?? 0;
    }
    return n;
}

function sizeLimit(book: Book, op: Op): string | null {
    const sheet = 'sheet' in op && op.sheet !== undefined ? book.sheets.get(op.sheet) : undefined;
    switch (op.t) {
        case 'rows.insert':
            return sheet && sheet.rowCount + op.n > MAX_ROWS ? 'too many rows' : null;
        case 'cols.insert':
            return sheet && sheet.colCount + op.n > MAX_COLS ? 'too many columns' : null;
        case 'rows.remove':
            return sheet && sheet.rowCount - op.n < 1 ? 'a sheet must keep at least one row' : null;
        case 'cols.remove':
            return sheet && sheet.colCount - op.n < 1 ? 'a sheet must keep at least one column' : null;
        case 'sheet.insert': {
            if (book.order.length >= MAX_SHEETS) return 'too many sheets';
            const rows = op.raw.rowCount;
            const cols = op.raw.columnCount;
            if (typeof rows === 'number' && (rows < 1 || rows > MAX_ROWS)) return 'sheet row count out of range';
            if (typeof cols === 'number' && (cols < 1 || cols > MAX_COLS)) return 'sheet column count out of range';
            // the merges of the new sheet (02 REQ-M55): what its raw writes, bounded by the operation's size
            return rawMergeWeight(op.raw) > MAX_MERGE_WEIGHT ? TOO_MANY_MERGED : null;
        }
        default:
            return null;
    }
}

/**
 * Resource limits of a document, checked by the server on top of `precheck`. They are not preconditions in the
 * sense of T-2: two concurrent operations may each respect them and still exceed them together, in which case
 * the second one is turned down.
 *
 * With a usage record (as `tryApplyOps` passes one), also the work budget of a changeset (LIM-13): an operation
 * is turned down when the work of the operations admitted before it plus its own exceeds MAX_APPLY_WORK. Its work
 * is `applyWork` and what copy on write copies for it (`copyWork`, 02 REQ-M48). The first operation that costs
 * anything is always admitted, so a changeset does at most MAX_APPLY_WORK plus the work of one operation. Whether an
 * operation passes depends only on the state and the changeset.
 *
 * Last, with or without a usage record, the bound on the merges of a sheet (`mergeLimit`, 02 REQ-M55): after the
 * budget, so that an operation the budget turns down never reads the merges (REQ-M45); one the budget admitted and the
 * bound refuses has been charged its work, which pays for what the bound reads (REQ-M47's `W`).
 */
export function limitCheck(book: Book, op: Op, usage?: ApplyUsage): string | null {
    const why = sizeLimit(book, op);
    if (why) return why;
    if (usage) {
        // counted only as far as decides the verdict: past what is left of the budget, the operation and every later
        // one are turned down whatever the exact number. The first that costs anything is admitted whatever it costs,
        // so it is counted whole: its work is what it does, and leaves usage.work above the budget when that is more
        // (R10T-A1, QA1; the verdicts are the ones a count stopped at the budget gives). What a refused column
        // operation counts, at most what was left of the budget plus one row, is the V of REQ-M47's statement
        const cap = usage.work > 0 ? Math.max(0, MAX_APPLY_WORK - usage.work) : Number.POSITIVE_INFINITY;
        const cost =
            applyWork(book, op, cap) +
            copyWork(book, op, (usage.copied ??= new Map()), (usage.book ??= { sheets: false, order: false, opaque: false }));
        if (usage.work > 0 && usage.work + cost > MAX_APPLY_WORK) return 'too many cells, rows and merges moved by one changeset';
        usage.work += cost;
    }
    return mergeLimit(book, op);
}

export type TryApply = { ok: true; book: Book } | { ok: false; index: number; why: string };

/**
 * Apply a sequence to a state if, and only if, every operation is valid where it lands. All or nothing:
 * `book` is never changed, and neither is anything the result shares with it. Copy on write (R3T-2): the result
 * shares everything the sequence did not write; what it wrote (a sheet's fields, its cell matrix, the rows of it
 * that changed, its row or column properties) is a copy made at the first write, so the cost is that of what is
 * written, not of the sheets touched. Later applications through `tryApplyOps` never write into shared parts;
 * `applyOp` in place needs a state of its own (`cloneBook`). `extra` gets one usage record for the whole
 * sequence (see `limitCheck`).
 */
export function tryApplyOps(book: Book, ops: readonly Op[], extra?: (book: Book, op: Op, usage: ApplyUsage) => string | null): TryApply {
    // the book's maps and list are shared until the first write, which copies them (02 REQ-M51, R7T-A2): a call costs
    // nothing that grows with the state before an operation is admitted
    const next: Book = { props: book.props, order: book.order, sheets: book.sheets, opaque: book.opaque };
    const w = copyOnWrite();
    const usage: ApplyUsage = { work: 0 };
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        // the limits before the part of precheck that grows with the state, so that an operation the budget turns
        // down costs no more than its own size (02 REQ-M45, R6T-A5); the verdict is the same in any order
        const why = precheckBounded(next, op) ?? extra?.(next, op, usage) ?? precheckMerges(next, op);
        if (why) return { ok: false, index: i, why };
        applyOp(next, op, w);
    }
    return { ok: true, book: next };
}
