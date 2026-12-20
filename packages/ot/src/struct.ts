/**
 * Index maps and merge adjustment for structural operations (spec 02 §4.3, §4.5).
 * Everything here works on one axis; callers pick rows or columns.
 */
import type { Op, Rect, StructKind } from './types';

export type StructOp = Extract<Op, { t: StructKind }>;

export function isStructOp(op: Op): op is StructOp {
    switch (op.t) {
        case 'rows.insert':
        case 'cols.insert':
        case 'rows.remove':
        case 'cols.remove':
        case 'rows.move':
        case 'cols.move':
            return true;
        default:
            return false;
    }
}

export function isRowAxis(op: StructOp): boolean {
    return op.t === 'rows.insert' || op.t === 'rows.remove' || op.t === 'rows.move';
}

export type StructAction = 'insert' | 'remove' | 'move';

export function actionOf(op: StructOp): StructAction {
    switch (op.t) {
        case 'rows.insert':
        case 'cols.insert':
            return 'insert';
        case 'rows.remove':
        case 'cols.remove':
            return 'remove';
        default:
            return 'move';
    }
}

/** A move whose gap lies inside (or at the edge of) the moved block changes nothing. */
export function isNoopMove(from: number, n: number, to: number): boolean {
    return to >= from && to <= from + n;
}

/** Index map of a structural op: where index i ends up, or null when it is removed. */
export function mapIndex(op: StructOp, i: number): number | null {
    switch (op.t) {
        case 'rows.insert':
        case 'cols.insert':
            return i < op.at ? i : i + op.n;
        case 'rows.remove':
        case 'cols.remove':
            if (i < op.at) return i;
            if (i < op.at + op.n) return null;
            return i - op.n;
        case 'rows.move':
        case 'cols.move': {
            const { from, n, to } = op;
            if (isNoopMove(from, n, to)) return i;
            if (to < from) {
                if (i >= to && i < from) return i + n;
                if (i >= from && i < from + n) return to + (i - from);
                return i;
            }
            // to > from + n
            if (i >= from && i < from + n) return to - n + (i - from);
            if (i >= from + n && i < to) return i - n;
            return i;
        }
    }
}

/**
 * Adjust the span [a, b] of a merge on the axis of `op` (anchor identity semantics).
 * Returns null when the merge is destroyed.
 */
export function adjustSpan(op: StructOp, a: number, b: number): [number, number] | null {
    switch (op.t) {
        case 'rows.insert':
        case 'cols.insert':
            if (op.at <= a) return [a + op.n, b + op.n];
            if (op.at <= b) return [a, b + op.n];
            return [a, b];
        case 'rows.remove':
        case 'cols.remove': {
            const ds = op.at;
            const de = op.at + op.n; // exclusive
            if ((a >= ds && a < de) || (b >= ds && b < de)) return null;
            if (de <= a) return [a - op.n, b - op.n];
            if (ds > a && de <= b) return [a, b - op.n];
            return [a, b];
        }
        case 'rows.move':
        case 'cols.move': {
            const { from, n, to } = op;
            if (isNoopMove(from, n, to)) return [a, b];
            const inA = a >= from && a < from + n;
            const inB = b >= from && b < from + n;
            if (inA !== inB) return null;
            if (!inA) {
                const blockInside = from > a && from + n - 1 < b;
                if (!blockInside && to > a && to <= b) return null;
            }
            const na = mapIndex(op, a);
            const nb = mapIndex(op, b);
            if (na === null || nb === null || na > nb) return null;
            return [na, nb];
        }
    }
}

export function rectArea(r: Rect): number {
    return (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1);
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
    return a.r0 <= b.r1 && b.r0 <= a.r1 && a.c0 <= b.c1 && b.c0 <= a.c1;
}

export function rectEqual(a: Rect, b: Rect): boolean {
    return a.r0 === b.r0 && a.r1 === b.r1 && a.c0 === b.c0 && a.c1 === b.c1;
}

export function compareRect(a: Rect, b: Rect): number {
    return a.r0 - b.r0 || a.c0 - b.c0 || a.r1 - b.r1 || a.c1 - b.c1;
}

/**
 * Position of a rectangle equal to `r` in `list`, which is sorted by `compareRect` (as every merge list of the model
 * is, 02 §2.1), or -1. Binary search: O(log n), no allocation (R3T-3).
 */
export function indexOfRect(list: readonly Rect[], r: Rect): number {
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const d = compareRect(list[mid]!, r);
        if (d === 0) return mid;
        if (d < 0) lo = mid + 1;
        else hi = mid - 1;
    }
    return -1;
}

/**
 * `list` without the rectangles equal to one of `rects`, as a new array (`list` itself is not changed), or `list`
 * when none is there. `list` is sorted by `compareRect`; equal rectangles are next to each other. O(n + k log n).
 */
export function withoutRects(list: Rect[], rects: readonly Rect[]): Rect[] {
    const drop: number[] = [];
    for (const r of rects) {
        const i = indexOfRect(list, r);
        if (i < 0) continue;
        let lo = i;
        while (lo > 0 && compareRect(list[lo - 1]!, r) === 0) lo--;
        for (let j = lo; j < list.length && compareRect(list[j]!, r) === 0; j++) drop.push(j);
    }
    if (drop.length === 0) return list;
    drop.sort((a, b) => a - b);
    const out: Rect[] = [];
    let from = 0;
    for (const i of drop) {
        for (let j = from; j < i; j++) out.push(list[j]!);
        if (i >= from) from = i + 1;
    }
    for (let j = from; j < list.length; j++) out.push(list[j]!);
    return out;
}

/** Adjust a merge rectangle; null when it is destroyed or shrinks to a single cell. */
export function adjustRect(op: StructOp, r: Rect): Rect | null {
    let out: Rect;
    if (isRowAxis(op)) {
        const s = adjustSpan(op, r.r0, r.r1);
        if (!s) return null;
        out = { r0: s[0], r1: s[1], c0: r.c0, c1: r.c1 };
    } else {
        const s = adjustSpan(op, r.c0, r.c1);
        if (!s) return null;
        out = { r0: r.r0, r1: r.r1, c0: s[0], c1: s[1] };
    }
    return rectArea(out) < 2 ? null : out;
}

/** A string that identifies a rectangle; equal rectangles and only those have equal keys. */
export function rectKey(r: Rect): string {
    return `${r.r0},${r.r1},${r.c0},${r.c1}`;
}

/** Below this many keys `orderBy` sorts by insertion. */
const SMALL_SORT = 32;

/**
 * The positions 0 .. n - 1 in ascending `key` (non-negative integers below 2^31), ties in position order: a least
 * significant digit radix sort, O(n) a digit, whatever order the keys come in (R6T-A2: a comparison sort with a
 * closure took 4 to 5 times as long on rectangles in random order as on sorted ones, and the yardstick's are sorted).
 */
function orderBy(n: number, key: (i: number) => number): Int32Array {
    const keys = new Int32Array(n);
    let max = 0;
    for (let i = 0; i < n; i++) {
        const k = key(i);
        keys[i] = k;
        if (k > max) max = k;
    }
    let a = new Int32Array(n);
    for (let i = 0; i < n; i++) a[i] = i;
    if (n < SMALL_SORT) {
        for (let i = 1; i < n; i++) {
            const x = a[i]!;
            const kx = keys[x]!;
            let j = i - 1;
            while (j >= 0 && keys[a[j]!]! > kx) {
                a[j + 1] = a[j]!;
                j--;
            }
            a[j + 1] = x;
        }
        return a;
    }
    const bits = n < 2048 ? 8 : n < 65536 ? 11 : 13;
    const size = 1 << bits;
    const mask = size - 1;
    const count = new Int32Array(size);
    let b = new Int32Array(n);
    // keys are below 2^31: no digit from bit 31 on (a shift count is taken modulo 32)
    for (let shift = 0; shift === 0 || (shift < 31 && max >>> shift > 0); shift += bits) {
        count.fill(0);
        for (let i = 0; i < n; i++) count[(keys[a[i]!]! >>> shift) & mask]!++;
        let sum = 0;
        for (let d = 0; d < size; d++) {
            const c = count[d]!;
            count[d] = sum;
            sum += c;
        }
        for (let i = 0; i < n; i++) {
            const x = a[i]!;
            b[count[(keys[x]! >>> shift) & mask]!++] = x;
        }
        const t = a;
        a = b;
        b = t;
    }
    return a;
}

/**
 * The column intervals of one group of rectangles, as leaves ordered by `c0`, in a max segment tree over `c1`
 * (`-Infinity` for a leaf that is not active). Answers "is there an active rectangle with c0 <= hi and c1 >= lo",
 * and lists them, in O(log n) per query and per rectangle listed.
 */
class Columns {
    private readonly base: number;
    private readonly tree: Float64Array;
    /** c0 of the leaves, ascending */
    private readonly c0s: Int32Array;
    /** leaf of each rectangle of the group */
    readonly leaf: Int32Array;
    /** rectangle of each leaf */
    readonly owner: Int32Array;

    constructor(rects: readonly Rect[]) {
        const n = rects.length;
        const order = orderBy(n, (i) => rects[i]!.c0);
        this.c0s = new Int32Array(n);
        this.leaf = new Int32Array(n);
        this.owner = order;
        for (let pos = 0; pos < n; pos++) {
            const i = order[pos]!;
            this.c0s[pos] = rects[i]!.c0;
            this.leaf[i] = pos;
        }
        let base = 1;
        while (base < n) base *= 2;
        this.base = base;
        this.tree = new Float64Array(2 * base).fill(Number.NEGATIVE_INFINITY);
    }

    set(rect: number, value: number): void {
        let i = this.leaf[rect]! + this.base;
        this.tree[i] = value;
        for (i >>= 1; i >= 1; i >>= 1) this.tree[i] = Math.max(this.tree[2 * i]!, this.tree[2 * i + 1]!);
    }

    /** Number of leaves with c0 <= hi. */
    prefix(hi: number): number {
        let lo = 0;
        let up = this.c0s.length;
        while (lo < up) {
            const mid = (lo + up) >>> 1;
            if (this.c0s[mid]! <= hi) lo = mid + 1;
            else up = mid;
        }
        return lo;
    }

    /** Is there an active leaf among the first `len` with c1 >= lo? */
    any(len: number, lo: number): boolean {
        let l = this.base;
        let r = this.base + len;
        while (l < r) {
            if (l & 1) {
                if (this.tree[l]! >= lo) return true;
                l++;
            }
            if (r & 1) {
                r--;
                if (this.tree[r]! >= lo) return true;
            }
            l >>= 1;
            r >>= 1;
        }
        return false;
    }

    /** The rectangles of the active leaves among the first `len` with c1 >= lo. */
    list(len: number, lo: number): number[] {
        const out: number[] = [];
        if (len <= 0) return out;
        const stack: number[] = [1, 0, this.base];
        while (stack.length) {
            const hi = stack.pop()!;
            const from = stack.pop()!;
            const node = stack.pop()!;
            if (from >= len || this.tree[node]! < lo) continue;
            if (node >= this.base) {
                out.push(this.owner[node - this.base]!);
                continue;
            }
            const mid = (from + hi) >>> 1;
            stack.push(2 * node, from, mid, 2 * node + 1, mid, hi);
        }
        return out;
    }
}

const NONE = -(2 ** 31);

/**
 * Range "raise to at least v" and range maximum over `n` slots, without recursion: a node holds the largest value
 * raised over all of its range (`tag`) and the largest value raised anywhere below it, itself included (`sub`).
 * After the bottom-up decomposition, the parents of every covered node lie on the paths from the two end leaves to
 * the root, so those two paths are all that an update must raise and all that a query must read.
 */
class Raise {
    private readonly size: number;
    private readonly tag: Int32Array;
    private readonly sub: Int32Array;

    constructor(n: number) {
        let size = 1;
        while (size < n) size *= 2;
        this.size = size;
        this.tag = new Int32Array(2 * size).fill(NONE);
        this.sub = new Int32Array(2 * size).fill(NONE);
    }

    raise(l: number, r: number, v: number): void {
        const tag = this.tag;
        const sub = this.sub;
        let lo = l + this.size;
        let hi = r + this.size + 1;
        const first = lo;
        const last = hi - 1;
        while (lo < hi) {
            if (lo & 1) {
                if (tag[lo]! < v) tag[lo] = v;
                if (sub[lo]! < v) sub[lo] = v;
                lo++;
            }
            if (hi & 1) {
                hi--;
                if (tag[hi]! < v) tag[hi] = v;
                if (sub[hi]! < v) sub[hi] = v;
            }
            lo >>= 1;
            hi >>= 1;
        }
        // all the way up: the first nodes of these paths may be covered nodes raised above
        for (let p = first >> 1; p >= 1; p >>= 1) if (sub[p]! < v) sub[p] = v;
        for (let p = last >> 1; p >= 1; p >>= 1) if (sub[p]! < v) sub[p] = v;
    }

    max(l: number, r: number): number {
        const tag = this.tag;
        const sub = this.sub;
        let lo = l + this.size;
        let hi = r + this.size + 1;
        const first = lo;
        const last = hi - 1;
        let out = NONE;
        while (lo < hi) {
            if (lo & 1) out = Math.max(out, sub[lo++]!);
            if (hi & 1) out = Math.max(out, sub[--hi]!);
            lo >>= 1;
            hi >>= 1;
        }
        for (let p = first >> 1; p >= 1; p >>= 1) out = Math.max(out, tag[p]!);
        for (let p = last >> 1; p >= 1; p >>= 1) out = Math.max(out, tag[p]!);
        return out;
    }
}

/** Below this column `Slots` looks a column up in a table, when the table costs less than the lookups it saves. */
const SLOT_TABLE = 1 << 16;

/**
 * The column slots of a group of rectangles: the columns cut at every c0 and c1 + 1 of the group. A rectangle of
 * the group covers whole slots, and any rectangle meets one of the group in columns exactly when their slot ranges
 * meet.
 */
class Slots {
    readonly count: number;
    private readonly cuts: Int32Array;
    private readonly table: Int32Array | undefined;

    constructor(rects: readonly Rect[], lookups: number) {
        const raw = new Int32Array(2 * rects.length);
        for (let i = 0; i < rects.length; i++) {
            raw[2 * i] = rects[i]!.c0;
            raw[2 * i + 1] = rects[i]!.c1 + 1;
        }
        raw.sort();
        let n = 0;
        for (let i = 0; i < raw.length; i++) if (n === 0 || raw[i] !== raw[n - 1]) raw[n++] = raw[i]!;
        this.cuts = raw.subarray(0, n);
        this.count = n + 1;
        const top = n ? raw[n - 1]! : 0;
        if (top < SLOT_TABLE && top <= 4 * lookups) {
            const t = new Int32Array(top + 1);
            let k = 0;
            for (let c = 0; c <= top; c++) {
                while (k < n && raw[k]! <= c) k++;
                t[c] = k;
            }
            this.table = t;
        }
    }

    /** the slot of column c: how many cuts are <= c */
    of(c: number): number {
        const t = this.table;
        if (t) return c < t.length ? t[c]! : this.count - 1;
        const cuts = this.cuts;
        let lo = 0;
        let hi = cuts.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (cuts[mid]! <= c) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }
}

/** `rs` in ascending r0 (ties in list order); undefined when the list is in that order already, as a merge list is. */
function byRowStart(rs: readonly Rect[]): Int32Array | undefined {
    for (let i = 1; i < rs.length; i++) if (rs[i]!.r0 < rs[i - 1]!.r0) return orderBy(rs.length, (k) => rs[k]!.r0);
    return undefined;
}

/**
 * For every rectangle of `a`, whether it intersects one of `b` (both non-empty). One pass over the larger side in
 * ascending (or descending) r0, without sorting it when it is in that order already, against a structure over the
 * column slots of the smaller side (02 REQ-M44; R6T-A5: a sweep with a leaf for every merge, at random columns, took
 * about 0.25 us a merge in each of precheck and apply). For the smaller side's flags, its rectangles in ascending r1
 * see every rectangle of the larger side with r0 <= their r1, raised to its r1 over its slots; for the larger side's
 * flags, its rectangles in descending r0 see every rectangle of the smaller side with r1 >= their r0, raised to its
 * -r0. O(m + n log n) for m rectangles against n <= m: a slot lookup and a tree path of O(log n) for each of the m.
 */
function crossFlags(a: readonly Rect[], b: readonly Rect[]): boolean[] {
    const aSmall = a.length <= b.length;
    const small = aSmall ? a : b;
    const large = aSmall ? b : a;
    const n = small.length;
    const m = large.length;
    const slots = new Slots(small, m);
    const tree = new Raise(slots.count);
    const lo = new Int32Array(n);
    const hi = new Int32Array(n);
    for (let i = 0; i < n; i++) {
        lo[i] = slots.of(small[i]!.c0);
        hi[i] = slots.of(small[i]!.c1);
    }
    const order = orderBy(n, (i) => small[i]!.r1);
    const rows = byRowStart(large);
    const at = (k: number): number => (rows ? rows[k]! : k);
    if (aSmall) {
        const flags: boolean[] = new Array<boolean>(n).fill(false);
        let k = 0;
        for (let x = 0; x < n; x++) {
            const i = order[x]!;
            const q = small[i]!;
            for (; k < m; k++) {
                const r = large[at(k)]!;
                if (r.r0 > q.r1) break;
                tree.raise(slots.of(r.c0), slots.of(r.c1), r.r1);
            }
            if (tree.max(lo[i]!, hi[i]!) >= q.r0) flags[i] = true;
        }
        return flags;
    }
    const flags: boolean[] = new Array<boolean>(m).fill(false);
    let x = n - 1;
    for (let k = m - 1; k >= 0; k--) {
        const j = at(k);
        const r = large[j]!;
        for (; x >= 0; x--) {
            const i = order[x]!;
            if (small[i]!.r1 < r.r0) break;
            tree.raise(lo[i]!, hi[i]!, -small[i]!.r0);
        }
        if (x === n - 1) continue;
        if (-tree.max(slots.of(r.c0), slots.of(r.c1)) <= r.r1) flags[j] = true;
    }
    return flags;
}

/**
 * For every rectangle of `a`, whether it intersects a rectangle of `b` (`crossFlags`: O(m + n log n) for the larger
 * side m and the smaller n); with `b = null`, whether it intersects another rectangle of `a` (`sweepFlags`, a sweep
 * over the rows, O(n log n)). Deterministic: the result does not depend on the order of either list.
 */
export function intersectingFlags(a: readonly Rect[], b: readonly Rect[] | null): boolean[] {
    if (b === null) return sweepFlags(a);
    if (a.length === 0 || b.length === 0) return new Array<boolean>(a.length).fill(false);
    return crossFlags(a, b);
}

/** For every rectangle of `a`, whether it intersects another one of `a`: a sweep over the rows. */
function sweepFlags(a: readonly Rect[]): boolean[] {
    const flags: boolean[] = new Array<boolean>(a.length).fill(false);
    const n = a.length;
    if (n < 2) return flags;
    const byStart = orderBy(n, (i) => a[i]!.r0);
    const byEnd = orderBy(n, (i) => a[i]!.r1);
    const open = new Columns(a); // rectangles that may still be flagged by a later one
    const done = new Columns(a); // flagged rectangles, still visible to later ones
    /** where each rectangle is active: 0 nowhere, 1 open, 2 done */
    const where = new Uint8Array(n);
    const ended = new Uint8Array(n);
    let e = 0;
    for (const i of byStart) {
        const r = a[i]!;
        // retire everything that ends above this row
        while (e < n && a[byEnd[e]!]!.r1 < r.r0) {
            const j = byEnd[e++]!;
            ended[j] = 1;
            if (where[j] === 1) open.set(j, Number.NEGATIVE_INFINITY);
            else if (where[j] === 2) done.set(j, Number.NEGATIVE_INFINITY);
            where[j] = 0;
        }
        if (ended[i]) continue; // only for rectangles with r1 < r0, which callers never pass
        const len = open.prefix(r.c1);
        if (open.any(len, r.c0) || done.any(len, r.c0)) flags[i] = true;
        for (const j of open.list(len, r.c0)) {
            flags[j] = true;
            open.set(j, Number.NEGATIVE_INFINITY);
            done.set(j, a[j]!.c1);
            where[j] = 2;
        }
        if (flags[i]) {
            done.set(i, r.c1);
            where[i] = 2;
        } else {
            open.set(i, r.c1);
            where[i] = 1;
        }
    }
    return flags;
}

/** Whether some rectangle of `a` intersects some rectangle of `b` (`b = null`: two rectangles of `a` intersect). */
export function anyIntersecting(a: readonly Rect[], b: readonly Rect[] | null): boolean {
    return intersectingFlags(a, b).some((f) => f);
}
