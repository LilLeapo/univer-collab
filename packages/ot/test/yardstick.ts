/**
 * The yardstick of the work meter (05 REQ-P35), frozen. Until round 6 the yardstick was `transformSeq` of its
 * operations (4 x 4 interleaved merges.add of 5 000 one-row rectangles each) run by the code under test, so a change
 * that made T-M2 faster moved the unit every ratio is measured in: the fix of R6T-A2 / R6T-A5 made that transform 1.7
 * (radix sorts) to 9 times (`crossFlags`) as fast, which would have made every other shape look as many times more
 * expensive (round 4 replaced its calibration shape for the same reason, 05 §14). This is that transform as round 6
 * ran it, the T-M2 rule over the 16 pairs of the grid with round 6's sweep (closure sorts, a segment tree per side),
 * copied here so that nothing the code under test does moves it. 801 600 units by definition; on the review machine
 * 45 to 55 ns a unit, as the live yardstick was (measured side by side on the round-6 code, eight times: 2 to 5 % faster,
 * so a ratio measured with it is a little stricter in M1 and a little looser in M2).
 *
 * Only for measurements: CPU time is this thread's (`process.threadCpuUsage()`).
 */
import type { Op, Rect } from '../src/index';

export const YARD_UNITS = 801_600;

export const cpuNs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) * 1000;
};

// ---- round 6's sweep (packages/ot/src/struct.ts before the fix), cross mode only -------------------------------------

function rectsIntersect(a: Rect, b: Rect): boolean {
    return a.r0 <= b.r1 && b.r0 <= a.r1 && a.c0 <= b.c1 && b.c0 <= a.c1;
}

class Columns {
    private readonly base: number;
    private readonly tree: Float64Array;
    private readonly c0s: number[];
    readonly leaf: Int32Array;
    readonly owner: Int32Array;

    constructor(rects: readonly Rect[]) {
        const n = rects.length;
        const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => rects[a]!.c0 - rects[b]!.c0 || a - b);
        this.c0s = order.map((i) => rects[i]!.c0);
        this.leaf = new Int32Array(n);
        this.owner = new Int32Array(n);
        order.forEach((i, pos) => {
            this.leaf[i] = pos;
            this.owner[pos] = i;
        });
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

function boundingRect(rs: readonly Rect[]): Rect | undefined {
    if (rs.length === 0) return undefined;
    const out = { ...rs[0]! };
    for (const r of rs) {
        if (r.r0 < out.r0) out.r0 = r.r0;
        if (r.r1 > out.r1) out.r1 = r.r1;
        if (r.c0 < out.c0) out.c0 = r.c0;
        if (r.c1 > out.c1) out.c1 = r.c1;
    }
    return out;
}

function sweepFlags(a: readonly Rect[], other: readonly Rect[]): boolean[] {
    const flags: boolean[] = new Array<boolean>(a.length).fill(false);
    if (a.length === 0 || other.length === 0) return flags;
    const nA = a.length;
    const items = nA + other.length;
    const rect = (i: number): Rect => (i < nA ? a[i]! : other[i - nA]!);
    const byStart = Array.from({ length: items }, (_, i) => i).sort((x, y) => rect(x).r0 - rect(y).r0 || x - y);
    const byEnd = Array.from({ length: items }, (_, i) => i).sort((x, y) => rect(x).r1 - rect(y).r1 || x - y);
    const open = new Columns(a);
    const theirs = new Columns(other);
    const where = new Uint8Array(items);
    const ended = new Uint8Array(items);
    let e = 0;
    for (const i of byStart) {
        const r = rect(i);
        while (e < items && rect(byEnd[e]!).r1 < r.r0) {
            const j = byEnd[e++]!;
            ended[j] = 1;
            if (where[j] === 1) open.set(j, Number.NEGATIVE_INFINITY);
            else if (where[j] === 3) theirs.set(j - nA, Number.NEGATIVE_INFINITY);
            where[j] = 0;
        }
        if (ended[i]) continue;
        if (i < nA) {
            if (theirs.any(theirs.prefix(r.c1), r.c0)) flags[i] = true;
            else {
                open.set(i, r.c1);
                where[i] = 1;
            }
        } else {
            for (const j of open.list(open.prefix(r.c1), r.c0)) {
                flags[j] = true;
                open.set(j, Number.NEGATIVE_INFINITY);
                where[j] = 0;
            }
            theirs.set(i - nA, r.c1);
            where[i] = 3;
        }
    }
    return flags;
}

function intersectingFlags(a: readonly Rect[], b: readonly Rect[]): boolean[] {
    const flags: boolean[] = new Array<boolean>(a.length).fill(false);
    const ba = boundingRect(a);
    const bb = boundingRect(b);
    if (!ba || !bb || !rectsIntersect(ba, bb)) return flags;
    const near: number[] = [];
    a.forEach((r, i) => {
        if (rectsIntersect(r, bb)) near.push(i);
    });
    const sub = sweepFlags(near.map((i) => a[i]!), b.filter((r) => rectsIntersect(r, ba)));
    near.forEach((i, k) => {
        flags[i] = sub[k]!;
    });
    return flags;
}

// ---- the yardstick's transform: T-M2 over the grid, as transformSeq ran it ---------------------------------------

type Merges = { t: 'merges.add' | 'merges.remove'; sheet: string; rects: Rect[] };

/** T-M2 (03): the second side's merges win */
function tm2(a: Merges, b: Merges): { a1: Merges[]; b1: Merges[] } {
    const kept: Rect[] = [];
    const displaced: Rect[] = [];
    const hit = intersectingFlags(a.rects, b.rects);
    a.rects.forEach((r, i) => (hit[i] ? displaced : kept).push(r));
    return {
        a1: kept.length ? [{ t: 'merges.add', sheet: a.sheet, rects: kept }] : [],
        b1: displaced.length ? [{ t: 'merges.remove', sheet: a.sheet, rects: displaced }, b] : [b],
    };
}

/**
 * The grid of transformSeq: every operation of A against every operation of B, in order, each side carrying the
 * other's results on. The yardstick's rectangles never meet, so every pair leaves one operation on each side.
 */
function grid(A: readonly Merges[], B: readonly Merges[]): number {
    let bs: Merges[] = [...B];
    let kept = 0;
    for (const a of A) {
        let x: Merges | undefined = a;
        const next: Merges[] = [];
        for (const b of bs) {
            if (!x) {
                next.push(b);
                continue;
            }
            const r = tm2(x, b);
            x = r.a1[0];
            next.push(...r.b1);
        }
        bs = next;
        if (x) kept += x.rects.length;
    }
    return kept;
}

const parse = (t: string): Op => JSON.parse(t) as Op;
const yardOps = (odd: number): Merges[] =>
    Array.from({ length: 4 }, () => parse(JSON.stringify({ t: 'merges.add', sheet: 's1', rects: Array.from({ length: 5000 }, (_, i) => ({ r0: 2 * i + odd, r1: 2 * i + odd, c0: 0, c1: 1 })) })) as Merges);
const YA = yardOps(0);
const YB = yardOps(1);

/** CPU ns of one run of the yardstick's transform */
export function yardRun(): number {
    const t0 = cpuNs();
    grid(YA, YB);
    return cpuNs() - t0;
}

/** ns a unit: the best of 3 runs after one to warm up */
export function yardstick(): number {
    let best = Infinity;
    for (let i = 0; i < 4; i++) {
        const t = yardRun();
        if (i > 0) best = Math.min(best, t);
    }
    return best / YARD_UNITS;
}
