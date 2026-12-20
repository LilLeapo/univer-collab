/** L1: one example per transform rule (spec 03 §3). Every example is also run through the TP1 checker. */
import type { Book, Op, OpKind } from '../src/index';
import { describe, expect, it } from 'vitest';
import { checkTp1 } from '../../testkit/src/check';
import { applied, dedupeName, hashStr, sheetOf, TEXT_GROUP_KEY, transform, transformSeq } from '../src/index';
import { MUST_NOT_CONFLICT, normalRaw } from './cases';
import { after, book, setCell, sheetJson, v } from './helpers';

/** Transform a pair, insist that TP1 holds on `S`, and return the result. */
function ok(S: Book, a: Op, b: Op): { a1: Op[]; b1: Op[] } {
    const check = checkTp1(S, [a], [b]);
    expect(check, JSON.stringify(check)).toMatchObject({ ok: true });
    const r = transform(a, b);
    expect(r.conflict, JSON.stringify(r.conflict)).toBeUndefined();
    return { a1: r.a1!, b1: r.b1! };
}

function conflicts(S: Book, a: Op, b: Op, rule: string): void {
    const check = checkTp1(S, [a], [b]);
    expect(check.ok, JSON.stringify(check)).toBe(true);
    const r = transform(a, b);
    expect(r.conflict?.rule).toBe(rule);
    // conflicts do not depend on which side is first
    expect(transform(b, a).conflict?.rule).toBe(rule);
}

const merged = (S: Book, ...rects: [number, number, number, number][]): Book =>
    after(S, { t: 'merges.add', sheet: 's1', rects: rects.map(([r0, r1, c0, c1]) => ({ r0, r1, c0, c1 })) });
const rect = (r0: number, r1: number, c0: number, c1: number) => ({ r0, r1, c0, c1 });

describe('T-C1 cells.set x cells.set', () => {
    it('second wins the content group; first keeps what second did not touch', () => {
        const a = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: v(1), s: { bl: 1, bg: { rgb: '#f00' } } }, 1: { c: v(2) } } } } as Op;
        const b = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: v('x'), s: { bg: null } } } } } as Op;
        const { a1, b1 } = ok(book(), a, b);
        expect(b1).toEqual([b]);
        expect(a1).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { s: { bl: 1 } }, 1: { c: v(2) } } } }]);
    });

    it('first disappears when second overwrites everything it wrote', () => {
        const a = setCell(2, 2, { c: v(1), x: { k: 1 } });
        const b = setCell(2, 2, { c: null, x: null });
        expect(ok(book(), a, b).a1).toEqual([]);
    });

    it('style edits on different keys of one cell both survive', () => {
        const S = book();
        const a = setCell(0, 0, { s: { bl: 1 } });
        const b = setCell(0, 0, { s: { bg: { rgb: '#0f0' } } });
        const { a1, b1 } = ok(S, a, b);
        expect(sheetJson(applied(S, [a, ...b1])).cells).toEqual({ 0: { 0: { s: { bl: 1, bg: { rgb: '#0f0' } } } } });
        expect(a1).toEqual([a]);
    });

    it('text colour and decorations are one unit: second wins the whole group', () => {
        const S = after(book(), setCell(0, 0, { s: { [TEXT_GROUP_KEY]: { cl: { rgb: '#0a0' }, ul: { s: 1, cl: { rgb: '#0a0' } } } } }));
        const a = setCell(0, 0, { s: { [TEXT_GROUP_KEY]: { ul: { s: 1, cl: { rgb: '#0a0' } } } } }); // removes the text colour
        const b = setCell(0, 0, { s: { [TEXT_GROUP_KEY]: { cl: { rgb: '#0a0' }, ul: { s: 2, cl: { rgb: '#0a0' } } } } }); // changes the underline
        expect(ok(S, a, b).a1).toEqual([]);
    });

    it('different sheets do not interact', () => {
        const a = setCell(0, 0, { c: v(1) }, 's1');
        const b = setCell(0, 0, { c: v(2) }, 's2');
        expect(ok(book(2), a, b)).toEqual({ a1: [a], b1: [b] });
    });
});

describe('T-C2 rows.set / cols.set', () => {
    it('per-key last writer wins', () => {
        const a: Op = { t: 'rows.set', sheet: 's1', rows: { 1: { h: 30, hd: 1 }, 2: { h: 20 } } };
        const b: Op = { t: 'rows.set', sheet: 's1', rows: { 1: { h: 40 } } };
        expect(ok(book(), a, b).a1).toEqual([{ t: 'rows.set', sheet: 's1', rows: { 1: { hd: 1 }, 2: { h: 20 } } }]);
        const c: Op = { t: 'cols.set', sheet: 's1', cols: { 0: { w: 10 } } };
        const d: Op = { t: 'cols.set', sheet: 's1', cols: { 0: { w: null } } };
        expect(ok(book(), c, d).a1).toEqual([]);
        expect(ok(book(), a, c)).toEqual({ a1: [a], b1: [c] });
    });
});

describe('T-M2 / T-M3 merges', () => {
    it('overlapping merges: second is kept and displaces first explicitly', () => {
        const a: Op = { t: 'merges.add', sheet: 's1', rects: [rect(0, 1, 0, 1), rect(3, 4, 0, 0)] };
        const b: Op = { t: 'merges.add', sheet: 's1', rects: [rect(1, 2, 1, 2)] };
        const { a1, b1 } = ok(book(), a, b);
        expect(a1).toEqual([{ t: 'merges.add', sheet: 's1', rects: [rect(3, 4, 0, 0)] }]);
        expect(b1).toEqual([{ t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1)] }, b]);
    });

    it('both removing the same merge removes it once', () => {
        const S = merged(book(), [0, 1, 0, 1], [3, 4, 0, 1]);
        const a: Op = { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1), rect(3, 4, 0, 1)] };
        const b: Op = { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1)] };
        expect(ok(S, a, b)).toEqual({ a1: [{ t: 'merges.remove', sheet: 's1', rects: [rect(3, 4, 0, 1)] }], b1: [] });
    });

    it('adding and removing different merges commute', () => {
        const S = merged(book(), [0, 1, 0, 1]);
        const a: Op = { t: 'merges.add', sheet: 's1', rects: [rect(3, 4, 0, 1)] };
        const b: Op = { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1, 0, 1)] };
        expect(ok(S, a, b)).toEqual({ a1: [a], b1: [b] });
        expect(ok(S, b, a)).toEqual({ a1: [b], b1: [a] });
    });
});

describe('T-S1 structure x content', () => {
    it('T-S1a: a cell write follows its row through an insert, whoever is first', () => {
        const ins: Op = { t: 'rows.insert', sheet: 's1', at: 1, n: 2 };
        const w = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: v(1) } }, 1: { 0: { c: v(2) } } } } as Op;
        const moved = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: v(1) } }, 3: { 0: { c: v(2) } } } };
        expect(ok(book(), ins, w)).toEqual({ a1: [ins], b1: [moved] });
        expect(ok(book(), w, ins)).toEqual({ a1: [moved], b1: [ins] });
    });

    it('T-S1a: a write into a removed row or column is dropped', () => {
        const rem: Op = { t: 'cols.remove', sheet: 's1', at: 1, n: 2 };
        const w = { t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: v(1) }, 4: { c: v(2) } }, 3: { 2: { c: v(3) } } } } as Op;
        expect(ok(book(), rem, w).b1).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 2: { c: v(2) } } } }]);
        expect(ok(book(), rem, setCell(0, 1, { c: v(1) })).b1).toEqual([]);
    });

    it('T-S1b: row properties follow rows, and ignore column operations', () => {
        const a: Op = { t: 'rows.set', sheet: 's1', rows: { 0: { h: 9 }, 3: { h: 8 } } };
        expect(ok(book(), a, { t: 'rows.remove', sheet: 's1', at: 0, n: 2 }).a1).toEqual([{ t: 'rows.set', sheet: 's1', rows: { 1: { h: 8 } } }]);
        expect(ok(book(), a, { t: 'cols.remove', sheet: 's1', at: 0, n: 2 }).a1).toEqual([a]);
        const c: Op = { t: 'cols.set', sheet: 's1', cols: { 4: { w: 9 } } };
        expect(ok(book(), { t: 'cols.move', sheet: 's1', from: 4, n: 1, to: 0 }, c).b1).toEqual([{ t: 'cols.set', sheet: 's1', cols: { 0: { w: 9 } } }]);
    });

    it('T-S1c: merge rectangles are adjusted by anchor identity', () => {
        const add: Op = { t: 'merges.add', sheet: 's1', rects: [rect(1, 3, 0, 1), rect(5, 5, 0, 1)] };
        expect(ok(book(), add, { t: 'rows.insert', sheet: 's1', at: 2, n: 1 }).a1).toEqual([
            { t: 'merges.add', sheet: 's1', rects: [rect(1, 4, 0, 1), rect(6, 6, 0, 1)] },
        ]);
        // the bottom anchor of the first merge is removed: that merge never comes to exist
        expect(ok(book(), add, { t: 'rows.remove', sheet: 's1', at: 3, n: 1 }).a1).toEqual([{ t: 'merges.add', sheet: 's1', rects: [rect(4, 4, 0, 1)] }]);
        const S = merged(book(), [1, 3, 0, 1]);
        const del: Op = { t: 'merges.remove', sheet: 's1', rects: [rect(1, 3, 0, 1)] };
        expect(ok(S, { t: 'cols.insert', sheet: 's1', at: 1, n: 2 }, del).b1).toEqual([{ t: 'merges.remove', sheet: 's1', rects: [rect(1, 3, 0, 3)] }]);
        expect(ok(S, { t: 'rows.remove', sheet: 's1', at: 1, n: 1 }, del).b1).toEqual([]);
    });

    it('a move rewrites content through its bijection', () => {
        const mv: Op = { t: 'rows.move', sheet: 's1', from: 0, n: 2, to: 4 };
        const w = { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: v(1) } }, 3: { 0: { c: v(2) } }, 5: { 0: { c: v(3) } } } } as Op;
        expect(ok(book(), mv, w).b1).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 2: { 0: { c: v(1) } }, 1: { 0: { c: v(2) } }, 5: { 0: { c: v(3) } } } }]);
    });
});

describe('T-S2 insert x insert', () => {
    it('different gaps shift each other', () => {
        const a: Op = { t: 'rows.insert', sheet: 's1', at: 1, n: 2 };
        const b: Op = { t: 'rows.insert', sheet: 's1', at: 4, n: 1 };
        expect(ok(book(), a, b)).toEqual({ a1: [a], b1: [{ ...b, at: 6 }] });
        expect(ok(book(), b, a)).toEqual({ a1: [{ ...b, at: 6 }], b1: [a] });
    });

    it('same gap: the rows of first come first', () => {
        const a: Op = { t: 'cols.insert', sheet: 's1', at: 2, n: 1 };
        const b: Op = { t: 'cols.insert', sheet: 's1', at: 2, n: 3 };
        expect(ok(book(), a, b)).toEqual({ a1: [a], b1: [{ ...b, at: 3 }] });
    });

    it('rows and columns do not interact', () => {
        const a: Op = { t: 'rows.insert', sheet: 's1', at: 2, n: 1 };
        const b: Op = { t: 'cols.remove', sheet: 's1', at: 0, n: 2 };
        expect(ok(merged(book(), [1, 3, 0, 3]), a, b)).toEqual({ a1: [a], b1: [b] });
    });
});

describe('T-S3 insert x remove', () => {
    const S = () => merged(after(book(), setCell(2, 0, { c: v('keep') }), setCell(4, 0, { c: v('gone') })), [0, 1, 2, 3]);

    it('insert at or before the removed range shifts the removal', () => {
        const p: Op = { t: 'rows.insert', sheet: 's1', at: 3, n: 2 };
        const q: Op = { t: 'rows.remove', sheet: 's1', at: 3, n: 2 };
        expect(ok(S(), p, q)).toEqual({ a1: [p], b1: [{ ...q, at: 5 }] });
        expect(ok(S(), q, p)).toEqual({ a1: [{ ...q, at: 5 }], b1: [p] });
    });

    it('insert after the removed range moves up', () => {
        const p: Op = { t: 'rows.insert', sheet: 's1', at: 5, n: 1 };
        const q: Op = { t: 'rows.remove', sheet: 's1', at: 3, n: 2 };
        expect(ok(S(), p, q)).toEqual({ a1: [{ ...p, at: 3 }], b1: [q] });
    });

    it('insert strictly inside the removed range survives; the removal is split around it', () => {
        const p: Op = { t: 'rows.insert', sheet: 's1', at: 4, n: 2 };
        const q: Op = { t: 'rows.remove', sheet: 's1', at: 3, n: 3 };
        const { a1, b1 } = ok(S(), p, q);
        expect(a1).toEqual([{ ...p, at: 3 }]);
        expect(b1).toEqual([{ ...q, at: 6, n: 2 }, { ...q, at: 3, n: 1 }]);
        expect(sheetJson(applied(S(), [p, ...b1])).rowCount).toBe(6 + 2 - 3);
    });
});

describe('T-S4 remove x remove', () => {
    const rem = (at: number, n: number): Op => ({ t: 'rows.remove', sheet: 's1', at, n });
    it('disjoint ranges shift', () => {
        expect(ok(book(), rem(0, 2), rem(3, 2))).toEqual({ a1: [rem(0, 2)], b1: [rem(1, 2)] });
    });
    it('identical ranges cancel', () => {
        expect(ok(book(), rem(2, 2), rem(2, 2))).toEqual({ a1: [], b1: [] });
    });
    it('overlap: each side removes only what the other left', () => {
        expect(ok(book(), rem(1, 3), rem(2, 3))).toEqual({ a1: [rem(1, 1)], b1: [rem(1, 1)] });
    });
    it('containment', () => {
        expect(ok(book(), rem(0, 5), rem(1, 2))).toEqual({ a1: [rem(0, 3)], b1: [] });
        expect(ok(book(), rem(2, 1), rem(0, 6))).toEqual({ a1: [], b1: [rem(0, 5)] });
    });
});

describe('T-P properties and names', () => {
    it('T-P1: sheet.set is last-writer-wins per key', () => {
        const a: Op = { t: 'sheet.set', sheet: 's1', props: { name: 'A', hidden: 1 } };
        const b: Op = { t: 'sheet.set', sheet: 's1', props: { name: 'B' } };
        expect(ok(book(2), a, b)).toEqual({ a1: [{ t: 'sheet.set', sheet: 's1', props: { hidden: 1 } }], b1: [b] });
    });

    it('T-P2: book.set is last-writer-wins per key', () => {
        const a: Op = { t: 'book.set', props: { name: 'A' } };
        const b: Op = { t: 'book.set', props: { name: 'B' } };
        expect(ok(book(), a, b)).toEqual({ a1: [], b1: [b] });
    });

    it('T-P3: two sheets renamed to the same name: first keeps it, the sheet of second gets a suffix', () => {
        const a: Op = { t: 'sheet.set', sheet: 's1', props: { name: 'Plan' } };
        const b: Op = { t: 'sheet.set', sheet: 's2', props: { name: 'Plan', tabColor: '#00f' } };
        const alt = dedupeName('Plan', 's2');
        expect(alt).toMatch(/^Plan_[0-9a-f]{4}$/);
        // the known answers (second spec review SR2-A6): 03 T-P3's example, and the hashStr it is made of (02 §1);
        // the name is part of the transform both ends must agree on (05 REQ-P13), so a change of it must fail here
        expect(hashStr('s2')).toBe('0551b4100ad37452');
        expect(alt).toBe('Plan_0551');
        const { a1, b1 } = ok(book(2), a, b);
        expect(b1).toEqual([{ t: 'sheet.set', sheet: 's2', props: { name: alt, tabColor: '#00f' } }]);
        expect(a1).toEqual([{ t: 'sheet.set', sheet: 's2', props: { name: alt } }, a]);
    });

    it('T-P3 also covers a new sheet whose name collides with a concurrent rename', () => {
        const a: Op = { t: 'sheet.insert', sheet: 'n1', index: 0, raw: normalRaw('n1', { name: 'Plan' }) };
        const b: Op = { t: 'sheet.set', sheet: 's1', props: { name: 'Plan' } };
        expect(ok(book(), a, b).b1).toEqual([{ t: 'sheet.set', sheet: 's1', props: { name: dedupeName('Plan', 's1') } }]);
        const r = ok(book(), b, a);
        expect((r.b1[0] as Extract<Op, { t: 'sheet.insert' }>).raw.name).toBe(dedupeName('Plan', 'n1'));
    });

    it('T-P3 compares names without regard to case, as Univer does; second keeps its own spelling in the new name (R3T-6)', () => {
        const a: Op = { t: 'sheet.set', sheet: 's1', props: { name: 'Plan' } };
        const b: Op = { t: 'sheet.set', sheet: 's2', props: { name: 'plan' } };
        const alt = dedupeName('plan', 's2');
        expect(ok(book(2), a, b)).toEqual({ a1: [{ t: 'sheet.set', sheet: 's2', props: { name: alt } }, a], b1: [{ t: 'sheet.set', sheet: 's2', props: { name: alt } }] });
        // roles swapped
        const alt1 = dedupeName('Plan', 's1');
        expect(ok(book(2), b, a)).toEqual({ a1: [{ t: 'sheet.set', sheet: 's1', props: { name: alt1 } }, b], b1: [{ t: 'sheet.set', sheet: 's1', props: { name: alt1 } }] });
        // a new sheet against a rename, both ways, and two new sheets
        const ins = (sheet: string, name: string): Op => ({ t: 'sheet.insert', sheet, index: 0, raw: normalRaw(sheet, { name }) });
        expect(ok(book(), ins('n1', 'PLAN'), { t: 'sheet.set', sheet: 's1', props: { name: 'plan' } }).b1).toEqual([{ t: 'sheet.set', sheet: 's1', props: { name: dedupeName('plan', 's1') } }]);
        const r = ok(book(), { t: 'sheet.set', sheet: 's1', props: { name: 'plan' } }, ins('n1', 'PLAN'));
        expect((r.b1[0] as Extract<Op, { t: 'sheet.insert' }>).raw.name).toBe(dedupeName('PLAN', 'n1'));
        const two = ok(book(), ins('n1', 'Same'), ins('n2', 'SAME'));
        expect((two.b1[0] as Extract<Op, { t: 'sheet.insert' }>).raw.name).toBe(dedupeName('SAME', 'n2'));
        // names that differ by more than case do not meet
        expect(ok(book(2), a, { t: 'sheet.set', sheet: 's2', props: { name: 'Plan ' } }).b1).toEqual([{ t: 'sheet.set', sheet: 's2', props: { name: 'Plan ' } }]);
    });
});

describe('T-L sheet list', () => {
    const ins = (sheet: string, index: number, name = sheet): Op => ({ t: 'sheet.insert', sheet, index, raw: normalRaw(sheet, { name }) });

    it('T-L1: two inserts at the same place keep first in front; the same id conflicts', () => {
        expect(ok(book(2), ins('n1', 1), ins('n2', 1))).toEqual({ a1: [ins('n1', 1)], b1: [ins('n2', 2)] });
        expect(ok(book(2), ins('n1', 2), ins('n2', 0))).toEqual({ a1: [ins('n1', 3)], b1: [ins('n2', 0)] });
        conflicts(book(2), ins('n1', 0), ins('n1', 1, 'other'), 'T-L1');
    });

    it('T-L1 + T-P3: two new sheets with one name', () => {
        const { a1, b1 } = ok(book(1), ins('n1', 0, 'Same'), ins('n2', 0, 'Same'));
        const alt = dedupeName('Same', 'n2');
        expect(b1).toEqual([ins('n2', 1, alt)]);
        expect(a1).toEqual([{ t: 'sheet.set', sheet: 'n2', props: { name: alt } }, ins('n1', 0, 'Same')]);
    });

    it('T-L2: insert x remove adjust each other', () => {
        const rm: Op = { t: 'sheet.remove', sheet: 's1', index: 0 };
        expect(ok(book(3), ins('n1', 2), rm)).toEqual({ a1: [ins('n1', 1)], b1: [rm] });
        const rm3: Op = { t: 'sheet.remove', sheet: 's3', index: 2 };
        expect(ok(book(3), rm3, ins('n1', 1))).toEqual({ a1: [{ ...rm3, index: 3 }], b1: [ins('n1', 1)] });
    });

    it('T-L3: the same sheet removed twice is removed once; two different removals conflict', () => {
        const rm: Op = { t: 'sheet.remove', sheet: 's2', index: 1 };
        expect(ok(book(3), rm, rm)).toEqual({ a1: [], b1: [] });
        conflicts(book(3), rm, { t: 'sheet.remove', sheet: 's3', index: 2 }, 'T-L3');
    });

    it('T-L4: reordering conflicts with other list changes', () => {
        const mv: Op = { t: 'sheet.move', sheet: 's1', to: 2 };
        conflicts(book(3), mv, { t: 'sheet.move', sheet: 's2', to: 0 }, 'T-L4');
        conflicts(book(3), mv, ins('n1', 0), 'T-L4');
        conflicts(book(3), mv, { t: 'sheet.remove', sheet: 's3', index: 2 }, 'T-L4');
    });

    it('T-L5: everything aimed at a removed sheet is dropped', () => {
        const rm: Op = { t: 'sheet.remove', sheet: 's1', index: 0 };
        const targets: Op[] = [
            setCell(0, 0, { c: v(1) }),
            { t: 'rows.insert', sheet: 's1', at: 0, n: 1 },
            { t: 'merges.add', sheet: 's1', rects: [rect(0, 1, 0, 0)] },
            { t: 'sheet.set', sheet: 's1', props: { name: 'x' } },
            { t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'm', params: 1 }] },
            { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: 1 }] },
        ];
        for (const o of targets) {
            expect(ok(book(2), rm, o), o.t).toEqual({ a1: [rm], b1: [] });
            expect(ok(book(2), o, rm), o.t).toEqual({ a1: [], b1: [rm] });
        }
        // a move of the removed sheet is dropped too, and the removal learns the new position
        const mv: Op = { t: 'sheet.move', sheet: 's1', to: 1 };
        expect(ok(book(2), rm, mv)).toEqual({ a1: [{ ...rm, index: 1 }], b1: [] });
        expect(ok(book(2), mv, rm)).toEqual({ a1: [], b1: [{ ...rm, index: 1 }] });
    });

    it('other sheets are unaffected by list changes', () => {
        const w = setCell(0, 0, { c: v(1) }, 's2');
        const rm: Op = { t: 'sheet.remove', sheet: 's1', index: 0 };
        expect(ok(book(2), rm, w)).toEqual({ a1: [rm], b1: [w] });
        expect(ok(book(2), ins('n1', 0), w)).toEqual({ a1: [ins('n1', 0)], b1: [w] });
        expect(ok(book(2), { t: 'sheet.move', sheet: 's1', to: 1 }, w).b1).toEqual([w]);
    });

    it('an operation aimed at a sheet id that is only now being inserted is a conflict', () => {
        // such a pair cannot arise from valid clients; the rule exists so that a faulty one cannot cause divergence
        expect(transform(ins('n1', 0), setCell(0, 0, { c: v(1) }, 'n1')).conflict?.rule).toBe('T-L1');
        expect(transform(setCell(0, 0, { c: v(1) }, 'n1'), ins('n1', 0)).conflict?.rule).toBe('T-L1');
    });
});

describe('T-V1 visibility', () => {
    const hide = (sheet: string): Op => ({ t: 'sheet.set', sheet, props: { hidden: 1 } });
    it('hiding or deleting two different sheets concurrently conflicts', () => {
        conflicts(book(3), hide('s1'), hide('s2'), 'T-V1');
        conflicts(book(3), hide('s1'), { t: 'sheet.remove', sheet: 's2', index: 1 }, 'T-V1');
    });
    it('hiding the same sheet twice, or showing sheets, does not', () => {
        expect(ok(book(2), hide('s1'), hide('s1')).a1).toEqual([]);
        const show: Op = { t: 'sheet.set', sheet: 's2', props: { hidden: 0 } };
        expect(ok(book(2), hide('s1'), show)).toEqual({ a1: [hide('s1')], b1: [show] });
        const rm: Op = { t: 'sheet.remove', sheet: 's1', index: 0 };
        expect(ok(book(2), rm, hide('s1'))).toEqual({ a1: [rm], b1: [] });
    });
});

describe('T-S6 moves', () => {
    it('a move conflicts with any other structural change on its axis, and with nothing on the other axis', () => {
        const mv: Op = { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 3 };
        conflicts(book(), mv, { t: 'rows.insert', sheet: 's1', at: 5, n: 1 }, 'T-S6');
        conflicts(book(), mv, { t: 'rows.remove', sheet: 's1', at: 5, n: 1 }, 'T-S6');
        conflicts(book(), mv, { t: 'rows.move', sheet: 's1', from: 4, n: 1, to: 6 }, 'T-S6');
        const col: Op = { t: 'cols.move', sheet: 's1', from: 0, n: 1, to: 3 };
        expect(ok(book(), mv, col)).toEqual({ a1: [mv], b1: [col] });
        const other: Op = { t: 'rows.insert', sheet: 's2', at: 0, n: 1 };
        expect(ok(book(2), mv, other)).toEqual({ a1: [mv], b1: [other] });
    });
});

describe('T-O opaque', () => {
    const op = (family: string, sheet?: string, n = 1): Op => ({ t: 'opaque', family, ...(sheet ? { sheet } : {}), muts: [{ id: 'm', params: n }] });

    it('T-O1: same family and overlapping scope conflict; otherwise independent', () => {
        conflicts(book(2), op('cf', 's1'), op('cf', 's1', 2), 'T-O1');
        conflicts(book(2), op('cf'), op('cf', 's1'), 'T-O1');
        conflicts(book(2), op('cf'), op('cf', undefined, 2), 'T-O1');
        expect(ok(book(2), op('cf', 's1'), op('cf', 's2')).a1).toHaveLength(1);
        expect(ok(book(2), op('cf', 's1'), op('dv', 's1')).a1).toHaveLength(1);
    });

    it('T-O2: plugin data cannot pass a structure change of its sheet', () => {
        conflicts(book(2), op('cf', 's1'), { t: 'rows.insert', sheet: 's1', at: 0, n: 1 }, 'T-O2');
        conflicts(book(2), op('cf'), { t: 'cols.move', sheet: 's2', from: 0, n: 1, to: 2 }, 'T-O2');
        const far: Op = { t: 'rows.remove', sheet: 's2', at: 0, n: 1 };
        expect(ok(book(2), op('cf', 's1'), far)).toEqual({ a1: [op('cf', 's1')], b1: [far] });
    });

    it('T-O3: plugin data commutes with cell, merge and property edits', () => {
        const others: Op[] = [
            setCell(0, 0, { c: v(1) }),
            { t: 'rows.set', sheet: 's1', rows: { 0: { h: 9 } } },
            { t: 'merges.add', sheet: 's1', rects: [rect(0, 1, 0, 0)] },
            { t: 'sheet.set', sheet: 's1', props: { name: 'x' } },
            { t: 'book.set', props: { name: 'x' } },
            { t: 'sheet.insert', sheet: 'n1', index: 0, raw: normalRaw('n1', { name: 'n' }) },
            { t: 'sheet.move', sheet: 's1', to: 1 },
        ];
        for (const o of others) expect(ok(book(2), op('cf', 's1'), o), o.t).toEqual({ a1: [op('cf', 's1')], b1: [o] });
    });

    it('T-O4: workbook-wide plugin data conflicts with a sheet removal', () => {
        conflicts(book(2), op('cf'), { t: 'sheet.remove', sheet: 's1', index: 0 }, 'T-O4');
    });
});

describe('T-E exclusive', () => {
    const ex = (sheet?: string): Op => ({ t: 'exclusive', ...(sheet ? { sheet } : {}), muts: [{ id: 'm', params: 1 }] });

    it('T-E1: conflicts with everything on its sheet, nothing elsewhere', () => {
        const same: Op[] = [
            setCell(0, 0, { c: v(1) }),
            { t: 'cols.set', sheet: 's1', cols: { 0: { w: 1 } } },
            { t: 'merges.add', sheet: 's1', rects: [rect(0, 1, 0, 0)] },
            { t: 'rows.insert', sheet: 's1', at: 0, n: 1 },
            { t: 'sheet.set', sheet: 's1', props: { name: 'x' } },
            { t: 'sheet.move', sheet: 's1', to: 1 },
            { t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'm', params: 1 }] },
            { t: 'opaque', family: 'cf', muts: [{ id: 'm', params: 1 }] },
            ex('s1'),
        ];
        for (const o of same) conflicts(book(2), ex('s1'), o, 'T-E1');
        const elsewhere: Op[] = [
            setCell(0, 0, { c: v(1) }, 's2'),
            { t: 'rows.insert', sheet: 's2', at: 0, n: 1 },
            { t: 'book.set', props: { name: 'x' } },
            { t: 'sheet.insert', sheet: 'n1', index: 0, raw: normalRaw('n1', { name: 'n' }) },
            { t: 'sheet.set', sheet: 's2', props: { name: 'x' } },
            { t: 'sheet.move', sheet: 's2', to: 0 },
            ex('s2'),
        ];
        for (const o of elsewhere) expect(ok(book(2), ex('s1'), o), o.t).toEqual({ a1: [ex('s1')], b1: [o] });
    });

    it('T-E2: workbook-wide exclusive conflicts with everything', () => {
        for (const o of [setCell(0, 0, { c: v(1) }), { t: 'book.set', props: { name: 'x' } } as Op, { t: 'sheet.remove', sheet: 's1', index: 0 } as Op, ex('s2'), ex()]) {
            conflicts(book(2), ex(), o, 'T-E2');
        }
    });
});

describe('rule index (03 §2): which same-sheet pairs conflict', () => {
    const sample: Record<string, Op> = {
        'cells.set': setCell(1, 1, { c: v(1) }),
        'rows.set': { t: 'rows.set', sheet: 's1', rows: { 1: { h: 9 } } },
        'cols.set': { t: 'cols.set', sheet: 's1', cols: { 1: { w: 9 } } },
        'merges.add': { t: 'merges.add', sheet: 's1', rects: [rect(1, 2, 1, 2)] },
        'rows.insert': { t: 'rows.insert', sheet: 's1', at: 1, n: 1 },
        'rows.remove': { t: 'rows.remove', sheet: 's1', at: 1, n: 1 },
        'cols.insert': { t: 'cols.insert', sheet: 's1', at: 1, n: 1 },
        'cols.remove': { t: 'cols.remove', sheet: 's1', at: 1, n: 1 },
        'rows.move': { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 3 },
        'cols.move': { t: 'cols.move', sheet: 's1', from: 0, n: 1, to: 3 },
        'sheet.set': { t: 'sheet.set', sheet: 's1', props: { tabColor: '#f00' } },
        'opaque': { t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'm', params: 1 }] },
        'exclusive': { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: 1 }] },
    };
    const rowStruct = ['rows.insert', 'rows.remove', 'rows.move'];
    const colStruct = ['cols.insert', 'cols.remove', 'cols.move'];
    const struct = [...rowStruct, ...colStruct];

    function expected(x: string, y: string): boolean {
        if (x === 'exclusive' || y === 'exclusive') return true;
        if ((x === 'opaque' && struct.includes(y)) || (y === 'opaque' && struct.includes(x))) return true;
        if (x === 'opaque' && y === 'opaque') return true;
        const sameAxis = (rowStruct.includes(x) && rowStruct.includes(y)) || (colStruct.includes(x) && colStruct.includes(y));
        if (sameAxis && (x.endsWith('.move') || y.endsWith('.move'))) return true;
        return false;
    }

    for (const x of Object.keys(sample)) {
        for (const y of Object.keys(sample)) {
            it(`${x} x ${y} -> ${expected(x, y) ? 'conflict' : 'transform'}`, () => {
                const r = transform(sample[x]!, sample[y]!);
                expect(r.conflict !== undefined).toBe(expected(x, y));
                expect(checkTp1(book(), [sample[x]!], [sample[y]!]).ok).toBe(true);
            });
        }
    }
});

describe('transformSeq (03 §1.2, T-4)', () => {
    it('composes pairwise results over two sequences', () => {
        const S = book();
        const A: Op[] = [{ t: 'rows.insert', sheet: 's1', at: 1, n: 1 }, setCell(1, 0, { c: v('new row') })];
        const B: Op[] = [setCell(1, 0, { c: v('was row 1') }), { t: 'rows.remove', sheet: 's1', at: 0, n: 1 }];
        const r = transformSeq(A, B);
        expect(r.conflict).toBeUndefined();
        expect(checkTp1(S, A, B)).toMatchObject({ ok: true });
        const final = sheetJson(applied(S, [...A, ...r.B1!]));
        expect(final.cells).toEqual({ 0: { 0: { c: v('new row') } }, 1: { 0: { c: v('was row 1') } } });
    });

    it('handles operations that split', () => {
        const A: Op[] = [{ t: 'rows.remove', sheet: 's1', at: 1, n: 4 }];
        const B: Op[] = [{ t: 'rows.insert', sheet: 's1', at: 3, n: 1 }, setCell(3, 0, { c: v('kept') }), { t: 'rows.insert', sheet: 's1', at: 2, n: 1 }];
        expect(checkTp1(book(), A, B)).toMatchObject({ ok: true });
        const r = transformSeq(A, B);
        expect(sheetJson(applied(book(), [...B, ...r.A1!])).rowCount).toBe(4);
    });

    it('reports a conflict anywhere in the grid', () => {
        const A: Op[] = [setCell(0, 0, { c: v(1) }), { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 2 }];
        const B: Op[] = [setCell(0, 0, { c: v(2) }), { t: 'rows.insert', sheet: 's1', at: 0, n: 1 }];
        expect(transformSeq(A, B).conflict?.rule).toBe('T-S6');
    });

    it('T-4: of several conflicts, the one met first in the order of the grid is reported', () => {
        const move: Op = { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 2 };
        const insert: Op = { t: 'rows.insert', sheet: 's1', at: 0, n: 1 }; // x move: T-S6
        const exclusive: Op = { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: 1 }] }; // x move: T-E1
        expect(transform(move, insert).conflict?.rule).toBe('T-S6');
        expect(transform(move, exclusive).conflict?.rule).toBe('T-E1');
        // one first against a run of seconds: the seconds are met in their order
        expect(transformSeq([move], [insert, exclusive]).conflict).toEqual(transform(move, insert).conflict);
        expect(transformSeq([move], [exclusive, insert]).conflict).toEqual(transform(move, exclusive).conflict);
        // a run of firsts against one second: the firsts are met in their order
        expect(transformSeq([insert, exclusive], [move]).conflict).toEqual(transform(insert, move).conflict);
        expect(transformSeq([exclusive, insert], [move]).conflict).toEqual(transform(exclusive, move).conflict);
        // the first row of the grid is finished before the second row starts
        const other: Op = setCell(0, 0, { c: v(1) }, 's2');
        expect(transformSeq([move, exclusive], [other, insert]).conflict?.rule).toBe('T-S6');
        expect(transformSeq([other, exclusive], [move, insert]).conflict?.rule).toBe('T-E1');
    });

    it('empty sides', () => {
        const A: Op[] = [setCell(0, 0, { c: v(1) })];
        expect(transformSeq(A, [])).toEqual({ A1: A, B1: [] });
        expect(transformSeq([], A)).toEqual({ A1: [], B1: A });
    });

    it('survives long histories without deep recursion', () => {
        const A: Op[] = Array.from({ length: 3000 }, (_, i) => setCell(i % 5, 0, { c: v(i) }));
        const B: Op[] = Array.from({ length: 3000 }, (_, i) => setCell(i % 5, 1, { c: v(i) }));
        const r = transformSeq(A, B);
        expect(r.A1).toHaveLength(3000);
    });
});

describe('pairs that leave each other alone come back unchanged (T-I1, T-I2, T-L6, T-S7)', () => {
    const S = () => after(book(3, 8, 8), { t: 'merges.add', sheet: 's1', rects: [rect(6, 7, 6, 7)] });
    const cell = (sheet: string): Op => setCell(1, 1, { c: v(1) }, sheet);
    const rowsSet = (sheet: string): Op => ({ t: 'rows.set', sheet, rows: { 1: { h: 30 } } });
    const colsSet = (sheet: string): Op => ({ t: 'cols.set', sheet, cols: { 1: { w: 30 } } });
    const mergeAdd = (sheet: string): Op => ({ t: 'merges.add', sheet, rects: [rect(0, 1, 0, 1)] });
    const mergeRemove: Op = { t: 'merges.remove', sheet: 's1', rects: [rect(6, 7, 6, 7)] };
    const tab = (sheet: string): Op => ({ t: 'sheet.set', sheet, props: { tabColor: '#f00' } });
    const title: Op = { t: 'book.set', props: { name: 'Budget' } };
    const plugin = (sheet?: string): Op => ({ t: 'opaque', family: 'cf', ...(sheet ? { sheet } : {}), muts: [{ id: 'm', params: 1 }] });
    const rowOps = (sheet: string): Op[] => [{ t: 'rows.insert', sheet, at: 2, n: 1 }, { t: 'rows.remove', sheet, at: 2, n: 2 }, { t: 'rows.move', sheet, from: 0, n: 1, to: 3 }];
    const colOps = (sheet: string): Op[] => [{ t: 'cols.insert', sheet, at: 2, n: 1 }, { t: 'cols.remove', sheet, at: 2, n: 2 }, { t: 'cols.move', sheet, from: 0, n: 1, to: 3 }];
    const moveTab: Op = { t: 'sheet.move', sheet: 's1', to: 2 };
    const newTab: Op = { t: 'sheet.insert', sheet: 'n1', index: 1, raw: normalRaw('n1') };
    const dropTab: Op = { t: 'sheet.remove', sheet: 's3', index: 2 };

    const groups: [string, [Op, Op][]][] = [
        ['T-S7: a row operation and a column operation on one sheet', rowOps('s1').flatMap((r) => colOps('s1').map((c): [Op, Op] => [r, c]))],
        ['T-I1: operations on different sheets', [
            [cell('s1'), cell('s2')],
            [rowsSet('s1'), colsSet('s2')],
            [mergeAdd('s1'), mergeAdd('s2')],
            [tab('s1'), tab('s2')],
            [plugin('s1'), plugin('s2')],
            [plugin('s1'), rowOps('s2')[0]!],
            [cell('s1'), rowOps('s2')[1]!],
            ...rowOps('s1').flatMap((r) => rowOps('s2').map((q): [Op, Op] => [r, q])),
        ]],
        ['T-I2: book.set and anything that is not book.set', [
            [title, cell('s1')], [title, rowsSet('s1')], [title, mergeAdd('s1')], [title, rowOps('s1')[0]!], [title, colOps('s1')[2]!],
            [title, tab('s1')], [title, plugin('s1')], [title, plugin()], [title, moveTab], [title, newTab], [title, dropTab],
        ]],
        ['T-I2: sheet.set and the content or structure of its sheet', [
            [tab('s1'), cell('s1')], [tab('s1'), rowsSet('s1')], [tab('s1'), colsSet('s1')], [tab('s1'), mergeAdd('s1')], [tab('s1'), mergeRemove],
            ...[...rowOps('s1'), ...colOps('s1')].map((o): [Op, Op] => [tab('s1'), o]),
        ]],
        ['T-I2: different kinds of content on one sheet', [
            [cell('s1'), rowsSet('s1')], [cell('s1'), colsSet('s1')], [cell('s1'), mergeAdd('s1')], [cell('s1'), mergeRemove],
            [rowsSet('s1'), colsSet('s1')], [rowsSet('s1'), mergeAdd('s1')], [rowsSet('s1'), mergeRemove], [colsSet('s1'), mergeAdd('s1')], [colsSet('s1'), mergeRemove],
        ]],
        ['T-L6: sheet.move and whatever does not change the list of sheets', [
            [moveTab, cell('s1')], [moveTab, cell('s2')], [moveTab, rowsSet('s1')], [moveTab, mergeAdd('s1')], [moveTab, tab('s1')], [moveTab, tab('s2')],
            [moveTab, plugin('s1')], [moveTab, plugin()], ...rowOps('s1').map((o): [Op, Op] => [moveTab, o]), ...colOps('s2').map((o): [Op, Op] => [moveTab, o]),
        ]],
        ['T-L6: sheet.insert / sheet.remove and operations on other sheets', [
            [newTab, cell('s1')], [newTab, rowsSet('s2')], [newTab, mergeAdd('s1')], [newTab, tab('s1')], [newTab, plugin('s1')], [newTab, plugin()],
            ...rowOps('s1').map((o): [Op, Op] => [newTab, o]),
            [dropTab, cell('s1')], [dropTab, colsSet('s2')], [dropTab, mergeRemove], [dropTab, tab('s1')], [dropTab, plugin('s1')],
            ...colOps('s1').map((o): [Op, Op] => [dropTab, o]),
        ]],
    ];
    for (const [name, pairs] of groups) {
        it(name, () => {
            for (const [x, y] of pairs) {
                for (const [a, b] of [[x, y], [y, x]] as const) {
                    const what = `${JSON.stringify(a)} x ${JSON.stringify(b)}`;
                    expect(transform(a, b), what).toEqual({ a1: [a], b1: [b] });
                    expect(checkTp1(S(), [a], [b]), what).toMatchObject({ ok: true });
                }
            }
        });
    }
});

describe('sheetOf', () => {
    it('gives the scope of every kind', () => {
        const kinds: [Op, string | undefined][] = [
            [{ t: 'book.set', props: { name: 'x' } }, undefined],
            [{ t: 'opaque', family: 'cf', muts: [{ id: 'm', params: 1 }] }, undefined],
            [{ t: 'exclusive', sheet: 's9', muts: [{ id: 'm', params: 1 }] }, 's9'],
            [{ t: 'sheet.move', sheet: 's2', to: 0 }, 's2'],
        ];
        for (const [op, s] of kinds) expect(sheetOf(op)).toBe(s);
        const _k: OpKind = 'cells.set';
        expect(_k).toBe('cells.set');
    });
});

describe('dedupeName stays a valid name (R2T-2, T-P3)', () => {
    it('cuts long names before the suffix, never inside a surrogate pair', () => {
        const suffix = `_${dedupeName('', 's2').slice(1)}`;
        for (const n of [1, 249, 250, 251, 254, 255]) {
            const name = 'N'.repeat(n);
            const alt = dedupeName(name, 's2');
            expect(alt.length, `length ${n}`).toBeLessThanOrEqual(255);
            expect(alt).toBe(name.slice(0, 250) + suffix);
        }
        const emoji = `${'x'.repeat(249)}\u{1F600}${'y'.repeat(4)}`;
        expect(emoji.length).toBe(255);
        expect(dedupeName(emoji, 's2')).toBe('x'.repeat(249) + suffix);
    });

    it('two renames to one name of 255 characters converge with valid operations (regression 0016)', () => {
        const name = 'N'.repeat(255);
        const S = book(2);
        const a: Op = { t: 'sheet.set', sheet: 's1', props: { name } };
        const b: Op = { t: 'sheet.set', sheet: 's2', props: { name } };
        const { b1 } = ok(S, a, b);
        expect(((b1[0] as Extract<Op, { t: 'sheet.set' }>).props.name as string).length).toBe(255);
        const ia: Op = { t: 'sheet.insert', sheet: 'n1', index: 0, raw: normalRaw('n1', { name }) };
        const ib: Op = { t: 'sheet.insert', sheet: 'n2', index: 0, raw: normalRaw('n2', { name }) };
        ok(S, ia, ib);
        ok(S, ia, b);
    });
});

describe('commuting pairs are transformed, not refused (R2T-10)', () => {
    for (const [name, S, a, b] of MUST_NOT_CONFLICT) {
        it(name, () => {
            ok(S(), a, b);
            ok(S(), b, a);
        });
    }
});

describe('T-O1 and T-O2 for every pair of scopes (R2T-8)', () => {
    const op = (family: string, sheet?: string): Op => ({ t: 'opaque', family, ...(sheet ? { sheet } : {}), muts: [{ id: 'm', params: 1 }] });
    const scopes = [undefined, 's1', 's2', 's3'];
    for (const fa of ['cf']) {
        for (const fb of ['cf', 'dv']) {
            for (const sa of scopes) {
                for (const sb of scopes) {
                    const clash = fa === fb && (sa === undefined || sb === undefined || sa === sb);
                    it(`opaque(${fa}, ${sa ?? '*'}) x opaque(${fb}, ${sb ?? '*'}): ${clash ? 'T-O1' : '='}`, () => {
                        if (clash) conflicts(book(3), op(fa, sa), op(fb, sb), 'T-O1');
                        else ok(book(3), op(fa, sa), op(fb, sb));
                    });
                }
            }
        }
    }
    const structs: Op[] = [];
    for (const sheet of ['s1', 's2']) {
        structs.push(
            { t: 'rows.insert', sheet, at: 1, n: 1 }, { t: 'cols.insert', sheet, at: 0, n: 2 },
            { t: 'rows.remove', sheet, at: 0, n: 1 }, { t: 'cols.remove', sheet, at: 2, n: 1 },
            { t: 'rows.move', sheet, from: 0, n: 1, to: 3 }, { t: 'cols.move', sheet, from: 3, n: 1, to: 0 }
        );
    }
    for (const st of structs) {
        it(`workbook-wide opaque x ${st.t} on ${(st as { sheet: string }).sheet}: T-O2`, () => conflicts(book(2), op('cf'), st, 'T-O2'));
        const sheet = (st as { sheet: string }).sheet;
        it(`opaque on s1 x ${st.t} on ${sheet}: ${sheet === 's1' ? 'T-O2' : '='}`, () => {
            if (sheet === 's1') conflicts(book(2), op('cf', 's1'), st, 'T-O2');
            else ok(book(2), op('cf', 's1'), st);
        });
    }
});
