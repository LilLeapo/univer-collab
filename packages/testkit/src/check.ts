/**
 * Convergence checking for the reference model (spec 08, 09).
 *
 * `checkTp1` applies two concurrent sequences in both orders and compares the complete state. Besides the model
 * it tracks a WITNESS that the model itself does not hold:
 *   - an identity label per row and column (rows inserted later carry the label of the side that inserted
 *     them), so structural transforms are compared by identity and not only through whatever cells happen to
 *     be filled. This is what makes the "first's rows come first" tie-break observable;
 *   - for opaque / exclusive operations, a hash of what they could "see" when they ran, so that an operation
 *     slipping past something it does not commute with is detected even though the model does not interpret it.
 *     A sheet-scoped opaque operation sees the rows and columns of its sheet and the workbook-wide chain of its
 *     family; a workbook-wide one sees the rows and columns of every sheet that existed at the start (sheets
 *     inserted since hold no plugin data it could refer to) and the sheet-scoped chains of its family (03 T-0,
 *     R2T-8).
 */
import type { Book, ConflictInfo, Json, Op, Sheet } from '../../ot/src/index';
import {
    applyOp, bookToJson, canon, chainKeyExclusive, chainKeyOpaque, cloneBook, compareRect, digestBook, digestSheet, foldName, hashStr, intersectingFlags,
    isHiddenValue, isIndex, isName, limitCheck, normalizeBook, precheck, rectArea, setOwn, sheetOfChainKey, transformSeq, tryApplyOps, validateOp,
} from '../../ot/src/index';
import { FAMILIES } from './gen';

export interface Witness {
    ids: Map<string, { rows: number[]; cols: number[] }>;
    seen: Map<string, string>;
    /** sheets inserted since tracking started */
    fresh: Set<string>;
}

export interface Tracked {
    book: Book;
    wit: Witness;
}

function labels(n: number): number[] {
    return Array.from({ length: n }, (_, i) => i + 1);
}

function trackSheet(wit: Witness, id: string, s: Sheet): void {
    wit.ids.set(id, { rows: labels(s.rowCount), cols: labels(s.colCount) });
}

export function track(book: Book): Tracked {
    const wit: Witness = { ids: new Map(), seen: new Map(), fresh: new Set() };
    for (const [id, s] of book.sheets) trackSheet(wit, id, s);
    return { book: cloneBook(book), wit };
}

function moveBlock(arr: number[], from: number, n: number, to: number): void {
    if (to >= from && to <= from + n) return;
    const block = arr.splice(from, n);
    arr.splice(to > from ? to - n : to, 0, ...block);
}

/**
 * Apply one op to the model and to the witness.
 * `author` labels the rows and columns the op inserts (a negative number per concurrent side), so that
 * "whose rows come first" is part of the compared state even though fresh rows are empty.
 */
export function applyTracked(t: Tracked, op: Op, author = 0): void {
    const { book, wit } = t;
    const existed = 'sheet' in op && op.sheet !== undefined ? book.sheets.has(op.sheet) : true;
    switch (op.t) {
        case 'opaque': {
            if (!existed) break;
            const key = chainKeyOpaque(op.family, op.sheet);
            let view: string;
            if (op.sheet !== undefined) {
                const ids = wit.ids.get(op.sheet)!;
                view = `${ids.rows.join(',')}/${ids.cols.join(',')}|${wit.seen.get(chainKeyOpaque(op.family, undefined)) ?? ''}`;
            } else {
                const sheets = [...wit.ids.keys()].filter((k) => !wit.fresh.has(k)).sort();
                const rowsCols = sheets.map((k) => `${k}:${wit.ids.get(k)!.rows.join(',')}/${wit.ids.get(k)!.cols.join(',')}`).join(';');
                const chains = sheets.map((k) => `${k}:${wit.seen.get(chainKeyOpaque(op.family, k)) ?? ''}`).join(';');
                view = `${rowsCols}|${chains}`;
            }
            wit.seen.set(key, hashStr(`${wit.seen.get(key) ?? ''}|${view}`));
            break;
        }
        case 'exclusive': {
            if (!existed) break;
            const key = chainKeyExclusive(op.sheet);
            const view = op.sheet !== undefined ? digestSheet(book.sheets.get(op.sheet)!) : digestBook(book);
            const ids = op.sheet !== undefined ? wit.ids.get(op.sheet) : undefined;
            const idSig = ids ? `${ids.rows.join(',')}/${ids.cols.join(',')}` : [...wit.ids.keys()].sort().map((k) => `${k}:${wit.ids.get(k)!.rows.join(',')}/${wit.ids.get(k)!.cols.join(',')}`).join(';');
            wit.seen.set(key, hashStr(`${wit.seen.get(key) ?? ''}|${view}|${idSig}`));
            break;
        }
        case 'rows.insert':
        case 'cols.insert': {
            const ids = wit.ids.get(op.sheet);
            if (ids) (op.t === 'rows.insert' ? ids.rows : ids.cols).splice(op.at, 0, ...Array.from({ length: op.n }, () => author));
            break;
        }
        case 'rows.remove':
        case 'cols.remove': {
            const ids = wit.ids.get(op.sheet);
            if (ids) (op.t === 'rows.remove' ? ids.rows : ids.cols).splice(op.at, op.n);
            break;
        }
        case 'rows.move':
        case 'cols.move': {
            const ids = wit.ids.get(op.sheet);
            if (ids) moveBlock(op.t === 'rows.move' ? ids.rows : ids.cols, op.from, op.n, op.to);
            break;
        }
        default:
            break;
    }
    applyOp(book, op);
    if (op.t === 'sheet.insert' && !existed) {
        trackSheet(wit, op.sheet, book.sheets.get(op.sheet)!);
        wit.fresh.add(op.sheet);
    }
    if (op.t === 'sheet.remove' && existed) {
        wit.ids.delete(op.sheet);
        wit.fresh.delete(op.sheet);
        for (const k of [...wit.seen.keys()]) if (sheetOfChainKey(k) === op.sheet) wit.seen.delete(k);
    }
}

export function trackedToJson(t: Tracked): Json {
    // own properties whatever the sheet id (R2T-8)
    const ids: { [k: string]: Json } = {};
    for (const k of [...t.wit.ids.keys()].sort()) setOwn(ids, k, { rows: t.wit.ids.get(k)!.rows, cols: t.wit.ids.get(k)!.cols });
    const seen: { [k: string]: Json } = {};
    for (const k of [...t.wit.seen.keys()].sort()) setOwn(seen, k, t.wit.seen.get(k)!);
    return { book: bookToJson(t.book), ids, seen, fresh: [...t.wit.fresh].sort() };
}

/**
 * Invariants of a model state (02 §2.6: INV-M1, INV-M2, INV-M3, INV-M4, INV-M5, INV-M6; REQ-M25). Returns the first
 * violation, or null.
 * Sizes and every stored index are integers in [0, MAX_INDEX], indexes inside the sheet, names valid and
 * distinct without regard to case, merges a valid set in compareRect order; and the state is normalised: `normalizeBook` gives it back unchanged, so every
 * value is inside the rules of 02 §2.4 and in the form an editor keeps (R2T-4, R2T-7, R2T-8).
 */
export function checkInvariants(book: Book): string | null {
    if (new Set(book.order).size !== book.order.length) return 'duplicate sheet id in order';
    if (book.order.length !== book.sheets.size) return 'order and sheets disagree';
    // INV-M5: a book without sheets has no visible sheet either
    if (!book.order.some((id) => !isHiddenValue(book.sheets.get(id)?.props.hidden))) return 'no visible sheet';
    // INV-M4 without regard to case, as Univer compares sheet names (R3T-6), and as the model folds them (02 REQ-M49,
    // R7T-B4: `foldName`, not `toLowerCase`, whose result depends on the engine's Unicode version)
    const names = book.order.map((id) => book.sheets.get(id)?.props.name);
    if (new Set(names.map((n) => (typeof n === 'string' ? foldName(n) : JSON.stringify(n)))).size !== names.length) return 'two sheets share a name';
    for (const id of book.order) {
        const s = book.sheets.get(id);
        if (!s) return `sheet ${id} is in order but missing`;
        if (!isIndex(s.rowCount) || !isIndex(s.colCount)) return `sheet ${id}: size is not an index`;
        if (!isName(s.props.name ?? null)) return `sheet ${id}: invalid name`;
        for (const m of s.merges) {
            if (!isIndex(m.r0) || !isIndex(m.r1) || !isIndex(m.c0) || !isIndex(m.c1)) return `sheet ${id}: merge bound is not an index`;
            if (rectArea(m) < 2) return `sheet ${id}: merge of area < 2`;
            if (m.r0 > m.r1 || m.c0 > m.c1) return `sheet ${id}: unordered merge`;
            if (m.r1 >= s.rowCount || m.c1 >= s.colCount) return `sheet ${id}: merge out of bounds`;
        }
        if (intersectingFlags(s.merges, null).some((f) => f)) return `sheet ${id}: overlapping merges`;
        // 02 §2.1: the list is sorted by compareRect (merges.remove searches it); the JSON form sorts it and would not show it
        for (let i = 1; i < s.merges.length; i++) if (compareRect(s.merges[i - 1]!, s.merges[i]!) >= 0) return `sheet ${id}: merges not sorted`;
        const inRows = (r: number): boolean => isIndex(r) && r < s.rowCount;
        const inCols = (c: number): boolean => isIndex(c) && c < s.colCount;
        for (const [r, row] of s.cells) {
            if (!inRows(r)) return `sheet ${id}: cell row ${r} out of bounds`;
            if (row.size === 0) return `sheet ${id}: empty row map`;
            for (const [c, cell] of row) {
                if (!inCols(c)) return `sheet ${id}: cell column ${c} out of bounds`;
                if (cell.c === undefined && cell.s === undefined && cell.x === undefined) return `sheet ${id}: empty cell stored`;
                if (cell.s && Object.keys(cell.s).length === 0) return `sheet ${id}: empty style stored`;
            }
        }
        for (const [r, p] of s.rows) {
            if (!inRows(r)) return `sheet ${id}: row props out of bounds`;
            if (Object.keys(p).length === 0) return `sheet ${id}: empty row props stored`;
        }
        for (const [c, p] of s.cols) {
            if (!inCols(c)) return `sheet ${id}: column props out of bounds`;
            if (Object.keys(p).length === 0) return `sheet ${id}: empty column props stored`;
        }
    }
    // INV-M6: a chain scoped to a sheet belongs to a sheet that exists
    for (const key of book.opaque.keys()) {
        const scope = sheetOfChainKey(key);
        if (scope !== undefined && !book.sheets.has(scope)) return `chain ${key} belongs to a sheet that does not exist`;
    }
    const norm = normalizeBook(book);
    if (canon(bookToJson(norm)) !== canon(bookToJson(book))) return 'state is not normalised (normalizeBook changes it)';
    return null;
}

/**
 * INV-6 over a stored history (09 REQ-T2): revisions 1, 2, 3… in that order, and no changeset (client, seq) twice.
 * Returns the first violation, or null. A submit the room takes a second time (R6P-B7, B-X1) shows here once the
 * simulation delivers a submit twice.
 */
export function checkHistory(entries: readonly { rev: number; client: string; seq: number }[]): string | null {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.rev !== i + 1) return `revision ${e.rev} stored at position ${i + 1}`;
        const key = `${e.client}:${e.seq}`;
        if (seen.has(key)) return `changeset ${key} was committed twice (INV-6)`;
        seen.add(key);
    }
    return null;
}

/** A mark the simulation writes into an operation (`m<n>_<client>`), as a JSON string. */
const MARK = /"(m\d+_c\d+)"/g;

/**
 * An insert of rows or columns, whose mark is its count (`<kind>:<n>`, R8P-B7): the operation's object has no nested
 * object, so its text is one pair of braces.
 */
const INSERT = /\{"t":"((?:rows|cols)\.insert)"[^{}]*\}/g;
const COUNT = /"n":(\d+)/;

/** How many times each mark occurs in these JSON texts. */
function countMarks(texts: Iterable<string>): Map<string, number> {
    const n = new Map<string, number>();
    const add = (m: string) => n.set(m, (n.get(m) ?? 0) + 1);
    for (const text of texts) {
        for (const m of text.matchAll(MARK)) add(m[1]!);
        for (const m of text.matchAll(INSERT)) {
            const count = COUNT.exec(m[0])?.[1];
            if (count !== undefined) add(`${m[1]}:${count}`);
        }
    }
    return n;
}

/**
 * 08 INV-10 for the simulation's marked local edits (R7P-B9). Each mark is written into exactly one place of one
 * operation (`marks`: the mark and the client that made it), so it occurs once in every copy of that operation. Counted,
 * not looked for: in the committed history (`committed`, every entry's operations) at most once (INV-6), in all the
 * reports of unconfirmed operations together (`resync` events and what `close()` returned) at most once, and in one of
 * the two at least; an edit reported as discarded is not committed, one reported as uncertain may be. The first
 * violation, or null. It used to ask only whether a mark appeared in some report, so an edit reported twice passed.
 */
export function checkAccounting(
    marks: ReadonlyMap<string, string>,
    committed: readonly { ops: readonly unknown[] }[],
    reports: readonly { discarded: readonly unknown[]; uncertain: readonly unknown[] }[]
): string | null {
    const history = countMarks(committed.map((e) => JSON.stringify(e.ops)));
    const discarded = countMarks(reports.map((r) => JSON.stringify(r.discarded)));
    const uncertain = countMarks(reports.map((r) => JSON.stringify(r.uncertain)));
    for (const [m, who] of marks) {
        const times = history.get(m) ?? 0;
        const d = discarded.get(m) ?? 0;
        const u = uncertain.get(m) ?? 0;
        if (times > 1) return `the change ${m} of ${who} is in the history ${times} times (INV-6)`;
        if (d + u > 1) return `the change ${m} of ${who} was reported ${d + u} times (INV-10: once)`;
        if (times + d + u === 0) return `the change ${m} of ${who} is neither in the history nor reported (INV-10)`;
        if (times === 1 && d === 1) return `the change ${m} of ${who} was reported as discarded but is in the history (INV-10)`;
    }
    return null;
}

/**
 * 07 REQ-C29 (R2P-6) for a session stopped right after the server rejected its changeset in flight, before the
 * snapshot it then asked for arrived (R6P-B7, B-X8): a rejected changeset is not committed, and nothing else was in
 * flight, so nothing it stops with is uncertain. Returns the violation, or null.
 */
export function checkStopAfterReject(lost: { discarded: readonly unknown[]; uncertain: readonly unknown[] }): string | null {
    return lost.uncertain.length ? `stopped right after a reject, it reported ${lost.uncertain.length} operation(s) as uncertain (REQ-C29: a rejected changeset is discarded)` : null;
}

const VALIDATE = { families: new Set<string>(FAMILIES) };

export type SeqTransform = typeof transformSeq;

export type Tp1Outcome =
    | { ok: true; conflict?: ConflictInfo; A1?: Op[]; B1?: Op[] }
    | { ok: false; reason: string; detail?: string };

const AUTHOR_A = -1;
const AUTHOR_B = -2;

function runSeq(start: Tracked, ops: readonly Op[], what: string, author: number): string | null {
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        const fmt = validateOp(op, VALIDATE);
        if (fmt) return `${what}[${i}] (${op.t}) is malformed: ${fmt}`;
        const pre = precheck(start.book, op);
        if (pre) return `${what}[${i}] (${op.t}) is not valid on its state: ${pre}`;
        applyTracked(start, op, author);
    }
    return null;
}

/**
 * TP1 for sequences: with A first and B second on state S,
 *   S . A . B1  ==  S . B . A1     (model, row/column identities, opaque witnesses)
 * Also checks determinism (T-1; INV-4 for transform), validity preservation (T-2, INV-3) and the structural invariants.
 */
export function checkTp1(S: Book, A: readonly Op[], B: readonly Op[], xform: SeqTransform = transformSeq): Tp1Outcome {
    const inv0 = checkInvariants(S);
    if (inv0) return { ok: false, reason: `generator: initial state violates an invariant: ${inv0}` };

    const sa = track(S);
    const ea = runSeq(sa, A, 'A', AUTHOR_A);
    if (ea) return { ok: false, reason: `generator: ${ea}` };
    const afterA = canon(bookToJson(sa.book));
    const sb = track(S);
    const eb = runSeq(sb, B, 'B', AUTHOR_B);
    if (eb) return { ok: false, reason: `generator: ${eb}` };

    const inputs = canon([A, B] as unknown as Json);
    const r = xform(A, B);
    if (canon([A, B] as unknown as Json) !== inputs) return { ok: false, reason: 'transform mutated its inputs' };
    const again = xform(A, B);
    if (canon(r as unknown as Json) !== canon(again as unknown as Json)) return { ok: false, reason: 'T-1: transform is not deterministic' };
    if (r.conflict) return { ok: true, conflict: r.conflict };

    const e1 = runSeq(sa, r.B1, 'B1', AUTHOR_B);
    if (e1) return { ok: false, reason: `T-2: ${e1}`, detail: canon({ A1: r.A1, B1: r.B1 } as unknown as Json) };
    const e2 = runSeq(sb, r.A1, 'A1', AUTHOR_A);
    if (e2) return { ok: false, reason: `T-2: ${e2}`, detail: canon({ A1: r.A1, B1: r.B1 } as unknown as Json) };

    const left = canon(trackedToJson(sa));
    const right = canon(trackedToJson(sb));
    if (left !== right) {
        // 05 REQ-P58 (round 13): the two states' texts as they are, not read back (no text-to-object read here)
        return { ok: false, reason: 'T-0: TP1 violated (states differ)', detail: `{"A1":${JSON.stringify(r.A1)},"B1":${JSON.stringify(r.B1)},"viaA":${left},"viaB":${right}}` };
    }
    const inv = checkInvariants(sa.book);
    if (inv) return { ok: false, reason: `invariant violated after convergence: ${inv}` };
    const server = serverPath(S, A, r.B1, afterA, canon(bookToJson(sa.book)));
    if (server) return { ok: false, reason: `server path: ${server}`, detail: canon({ A1: r.A1, B1: r.B1 } as unknown as Json) };
    return { ok: true, A1: r.A1, B1: r.B1 };
}

/**
 * The way the server applies the same history (06): A as one changeset, then B1 as one changeset, each through
 * `tryApplyOps` (copy on write, REQ-S5) with the document limits and the work budget (`limitCheck`, LIM-13). The
 * limits are not preconditions (02 §8): a changeset that respects them on its own may be turned down, which is a
 * refusal (APPLY_FAILED), not a divergence. Everything else must give the states the checker reached op by op.
 * Returns what went wrong, or null. (In the generated states only "keep one row / column" can be hit; the budget
 * and the size limits are covered by the fixed tests of tryapply.test.ts and perf.test.ts.)
 */
function serverPath(S: Book, A: readonly Op[], B1: readonly Op[], afterA: string, afterB1: string): string | null {
    const plain = tryApplyOps(S, A);
    if (!plain.ok) return `A turned down by tryApplyOps although every operation passed precheck: ops[${plain.index}] ${plain.why}`;
    if (canon(bookToJson(plain.book)) !== afterA) return 'tryApplyOps(S, A) differs from applying A op by op';
    const limited = tryApplyOps(S, A, limitCheck);
    if (!limited.ok) return null;
    const b = tryApplyOps(plain.book, B1, limitCheck);
    if (!b.ok) return tryApplyOps(plain.book, B1).ok ? null : `B1 turned down by tryApplyOps although every operation passed precheck: ops[${b.index}] ${b.why}`;
    if (canon(bookToJson(b.book)) !== afterB1) return 'tryApplyOps(S·A, B1) differs from applying B1 op by op';
    return null;
}
