/**
 * R8A-B3 / REQ-AD115: capture's bookkeeping of touched rows and columns as ranges (`univer/ranges.ts`). Checked against a
 * plain set of indices remapped one by one with the model's own `mapIndex`, over random additions and structural
 * operations; and the indices it does not keep (not safe non-negative integers) are remembered as `stray`.
 */
import type { StructOp } from '@univer-collab/ot';
import { describe, expect, it } from 'vitest';
import { mapIndex } from '@univer-collab/ot';
import { IndexRanges } from '../src/univer/ranges';

function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe('R8A-B3 / REQ-AD115: IndexRanges holds what a set of indices holds', () => {
    it('random additions (in and out of order) and structural operations, 400 runs: the same indices as a plain set remapped one by one', () => {
        for (let run = 0; run < 400; run++) {
            const rand = rng(81500 + run);
            const int = (n: number) => Math.floor(rand() * n);
            let ranges = new IndexRanges();
            let plain = new Set<number>();
            for (let step = 0; step < 30; step++) {
                const what = int(4);
                if (what === 0) {
                    const i = int(60);
                    ranges.add(i);
                    plain.add(i);
                } else if (what === 1) {
                    const from = int(60);
                    const to = from + int(12);
                    ranges.addRange(from, to);
                    for (let i = from; i < to; i++) plain.add(i);
                } else {
                    const kind = int(3);
                    const n = 1 + int(10);
                    const op: StructOp =
                        kind === 0 ? { t: 'rows.insert', sheet: 's1', at: int(60), n } : kind === 1 ? { t: 'rows.remove', sheet: 's1', at: int(60), n } : { t: 'rows.move', sheet: 's1', from: int(50), n, to: int(70) };
                    const next = ranges.remap(op);
                    const moved = new Set<number>();
                    for (const i of plain) {
                        const m = mapIndex(op, i);
                        if (m !== null) moved.add(m);
                    }
                    plain = moved;
                    expect([...next], `run ${run} step ${step} ${JSON.stringify(op)}`).toEqual([...plain].sort((x, y) => x - y));
                    ranges = next;
                }
                const sorted = [...plain].sort((x, y) => x - y);
                expect([...ranges], `run ${run} step ${step}`).toEqual(sorted);
                expect(ranges.size).toBe(plain.size);
                expect(ranges.end).toBe(sorted.length ? sorted[sorted.length - 1]! + 1 : 0);
                for (let i = -1; i < 90; i++) expect(ranges.has(i), `run ${run} step ${step} has(${i})`).toBe(plain.has(i));
                // the ranges are disjoint, in order and not touching
                const list = [...ranges.ranges()];
                for (let k = 1; k < list.length; k++) expect(list[k]![0]).toBeGreaterThan(list[k - 1]![1]);
            }
        }
    });

    it('an insertion of a million rows is one range, and a remove or a move of it a few', () => {
        const r = new IndexRanges();
        r.addRange(1, 1_048_575);
        expect([...r.ranges()]).toEqual([[1, 1_048_575]]);
        const removed = r.remap({ t: 'rows.remove', sheet: 's1', at: 10, n: 1000 });
        // rows 1-9 stay, 10-1009 go, the rest close up behind row 9
        expect([...removed.ranges()]).toEqual([[1, 1_047_575]]);
        // rows 0-4 to the end: rows 1-4 become 1 048 572-1 048 575, the rest move up by 5
        const moved = r.remap({ t: 'rows.move', sheet: 's1', from: 0, n: 5, to: 1_048_576 });
        expect([...moved.ranges()]).toEqual([[0, 1_048_570], [1_048_572, 1_048_576]]);
    });

    it('what is not a safe non-negative integer is not kept, and is remembered as stray', () => {
        for (const odd of [Number.NaN, -1, 1.5, 2 ** 53, Number.POSITIVE_INFINITY]) {
            const r = new IndexRanges();
            r.add(odd);
            expect(r.stray, String(odd)).toBe(true);
            expect(r.size).toBe(0);
            expect(r.remap({ t: 'rows.insert', sheet: 's1', at: 0, n: 1 }).stray).toBe(true);
        }
        const r = new IndexRanges();
        r.addRange(5, 2 ** 60);
        expect(r.stray).toBe(true);
        expect(r.has(5)).toBe(true);
        expect(new IndexRanges().stray).toBe(false);
    });
});
