/**
 * A set of row or column indices kept as ranges (R8A-B3, REQ-AD115). Capture's bookkeeping of what a mutation touched
 * (`Touched` in `capture.ts`) used to hold one entry per index: an insertion of n rows added n entries, a structural
 * operation remapped them one by one, and the settlement visited each, so one `rows.insert` of a million rows cost about
 * half a second on the author and on every replica where a bare Univer takes 20 ms. Here an insertion adds one range, a
 * structural operation moves each range in at most four pieces, and a consumer that must visit indices visits the ranges
 * and decides for itself whether to walk a range or what the sheet holds inside it.
 *
 * Only safe non-negative integers are kept. Anything else a mutation names (a key that is not a number, a negative
 * index, one beyond 2^53) lies outside every sheet; `stray` remembers that one was added, which is all its users ask of
 * such an index (`touchedBeyond` in `capture.ts`).
 */
import type { StructOp } from '@univer-collab/ot';
import { mapIndex } from '@univer-collab/ot';

export class IndexRanges implements Iterable<number> {
    /** sorted, disjoint, non-adjacent [from, to) pairs, flattened */
    private list: number[] = [];
    /** pairs added out of order since the list was last put in order */
    private added: number[] = [];
    /** an index that is not a safe non-negative integer was added */
    stray = false;

    add(i: number): void {
        this.addRange(i, i + 1);
    }

    /** Adds every index from `from` up to, not including, `to`. */
    addRange(from: number, to: number): void {
        if (!Number.isSafeInteger(from) || from < 0 || Number.isNaN(to)) {
            this.stray = true;
            return;
        }
        if (!Number.isSafeInteger(to)) {
            this.stray = true;
            to = Number.MAX_SAFE_INTEGER;
        }
        if (to <= from) return;
        const list = this.list;
        const n = list.length;
        if (this.added.length === 0) {
            // in order: after, or touching the end of, the last range (indices come in ascending order as a rule)
            if (n === 0 || from > list[n - 1]!) {
                list.push(from, to);
                return;
            }
            if (from >= list[n - 2]!) {
                if (to > list[n - 1]!) list[n - 1] = to;
                return;
            }
        }
        this.added.push(from, to);
    }

    /** Puts the pairs added out of order into the list: sorted, merged where they overlap or touch. */
    private norm(): number[] {
        if (this.added.length === 0) return this.list;
        const all = this.list.concat(this.added);
        this.added = [];
        const order: number[] = [];
        for (let k = 0; k < all.length; k += 2) order.push(k);
        order.sort((x, y) => all[x]! - all[y]!);
        const out: number[] = [];
        for (const k of order) {
            const from = all[k]!;
            const to = all[k + 1]!;
            const m = out.length;
            if (m && from <= out[m - 1]!) {
                if (to > out[m - 1]!) out[m - 1] = to;
            } else {
                out.push(from, to);
            }
        }
        this.list = out;
        return out;
    }

    has(i: number): boolean {
        const list = this.norm();
        // the last range that starts at or before i
        let lo = 0;
        let hi = list.length / 2 - 1;
        let found = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (list[2 * mid]! <= i) {
                found = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return found >= 0 && i < list[2 * found + 1]!;
    }

    /** How many indices (not counting stray ones). */
    get size(): number {
        const list = this.norm();
        let size = 0;
        for (let k = 0; k < list.length; k += 2) size += list[k + 1]! - list[k]!;
        return size;
    }

    /** One past the greatest index, 0 when empty (stray indices aside). */
    get end(): number {
        const list = this.norm();
        return list.length ? list[list.length - 1]! : 0;
    }

    /** The ranges, as [from, to) pairs in order. */
    *ranges(): IterableIterator<[number, number]> {
        const list = this.norm();
        for (let k = 0; k < list.length; k += 2) yield [list[k]!, list[k + 1]!];
    }

    /** Every index in order. Its cost is `size`: for columns, or ranges known to be short. */
    *[Symbol.iterator](): IterableIterator<number> {
        for (const [from, to] of this.ranges()) for (let i = from; i < to; i++) yield i;
    }

    /**
     * Where the indices end up after a structural operation of the same axis (`mapIndex`), removed ones dropped. The
     * index map is a shift on each piece between the operation's boundaries, so each range moves in at most four pieces.
     */
    remap(op: StructOp): IndexRanges {
        const out = new IndexRanges();
        out.stray = this.stray;
        const cuts = op.t === 'rows.move' || op.t === 'cols.move' ? [op.from, op.from + op.n, op.to] : op.t === 'rows.remove' || op.t === 'cols.remove' ? [op.at, op.at + op.n] : [op.at];
        cuts.sort((x, y) => x - y);
        for (const [from, to] of this.ranges()) {
            let a = from;
            for (const cut of [...cuts, to]) {
                if (cut <= a) continue;
                const b = Math.min(cut, to);
                const m = mapIndex(op, a);
                if (m !== null) out.addRange(m, m + (b - a));
                a = b;
                if (a >= to) break;
            }
        }
        return out;
    }
}
