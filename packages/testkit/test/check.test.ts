/**
 * The checker itself (spec 09 L2): every fuzz case, every regression case and the simulation rely on
 * `checkInvariants` to notice an illegal state (02 §2.6). Here each invariant is broken by hand, one at a time.
 */
import type { Book } from '../../ot/src/index';
import { describe, expect, it } from 'vitest';
import { applied } from '../../ot/src/index';
import { book, setCell, v } from '../../ot/test/helpers';
import { checkAccounting, checkHistory, checkInvariants, checkStopAfterReject } from '../src/check';

const sheet = (b: Book, id = 's1') => b.sheets.get(id)!;

describe('checkInvariants sees every violation of a legal state (02 §2.6)', () => {
    it('accepts legal states', () => {
        expect(checkInvariants(book(1))).toBe(null);
        expect(checkInvariants(applied(book(3), [setCell(1, 1, { c: v(1), s: { bl: 1 } }), { t: 'merges.add', sheet: 's2', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] }]))).toBe(null);
    });

    const broken: [string, (b: Book) => void, RegExp][] = [
        ['INV-M1: two merges overlap', (b) => sheet(b).merges.push({ r0: 0, r1: 1, c0: 0, c1: 1 }, { r0: 1, r1: 2, c0: 1, c1: 2 }), /overlapping merges/],
        ['INV-M1: a merge of one cell', (b) => sheet(b).merges.push({ r0: 0, r1: 0, c0: 0, c1: 0 }), /area < 2/],
        ['INV-M1: a merge written backwards', (b) => sheet(b).merges.push({ r0: 2, r1: 0, c0: 0, c1: 1 }), /area < 2|unordered merge/],
        ['INV-M2: a size that is not an integer', (b) => { sheet(b).rowCount = 2.5; }, /size is not an index/],
        ['INV-M2: a cell below the last row', (b) => sheet(b).cells.set(6, new Map([[0, { c: v(1) }]])), /cell row 6 out of bounds/],
        ['INV-M2: a cell right of the last column', (b) => sheet(b).cells.set(0, new Map([[5, { c: v(1) }]])), /cell column 5 out of bounds/],
        ['INV-M2: row properties below the last row', (b) => sheet(b).rows.set(6, { h: 30 }), /row props out of bounds/],
        ['INV-M2: column properties right of the last column', (b) => sheet(b).cols.set(5, { w: 30 }), /column props out of bounds/],
        ['INV-M2: a merge that leaves the sheet', (b) => sheet(b).merges.push({ r0: 5, r1: 6, c0: 0, c1: 0 }), /merge out of bounds/],
        ['INV-M3: an id twice in the order', (b) => b.order.push('s1'), /duplicate sheet id in order/],
        ['INV-M3: a sheet that is not in the order', (b) => b.order.pop(), /order and sheets disagree/],
        ['INV-M3: an id in the order without a sheet', (b) => { b.order[1] = 'ghost'; }, /in order but missing/],
        ['INV-M4: two sheets with one name', (b) => { sheet(b, 's2').props.name = 'Tab1'; }, /share a name/],
        ['INV-M4: two names that differ only in case (R3T-6)', (b) => { sheet(b, 's2').props.name = 'TAB1'; }, /share a name/],
        // R7T-B4, 02 REQ-M49: the model folds names with `foldName` (Unicode case folding), which takes the final sigma for a
        // sigma; `toLowerCase` keeps them apart, so the checker took a state the model forbids
        ['INV-M4 / REQ-M49: two names the model folds to one (σ and ς) (R7T-B4)', (b) => { sheet(b).props.name = 'σ'; sheet(b, 's2').props.name = 'ς'; }, /share a name/],
        ['merges out of compareRect order (02 §2.1, R3T-3)', (b) => sheet(b).merges.push({ r0: 3, r1: 4, c0: 0, c1: 0 }, { r0: 0, r1: 1, c0: 0, c1: 0 }), /merges not sorted/],
        ['INV-M5: no sheet at all', (b) => { b.sheets.clear(); b.order.length = 0; }, /no visible sheet/],
        ['INV-M5: every sheet hidden', (b) => { sheet(b).props.hidden = 1; sheet(b, 's2').props.hidden = 1; }, /no visible sheet/],
        ['INV-M6: an empty cell', (b) => sheet(b).cells.set(0, new Map([[0, {}]])), /empty cell stored/],
        ['INV-M6: an empty style group', (b) => sheet(b).cells.set(0, new Map([[0, { c: v(1), s: {} }]])), /empty style stored/],
        ['INV-M6: an empty row map', (b) => sheet(b).cells.set(0, new Map()), /empty row map/],
        ['INV-M6: empty row properties', (b) => sheet(b).rows.set(0, {}), /empty row props stored/],
        ['INV-M6: empty column properties', (b) => sheet(b).cols.set(0, {}), /empty column props stored/],
        ['INV-M6: a chain of a sheet that does not exist', (b) => b.opaque.set('cf@gone', '0000000000000000'), /chain cf@gone belongs to a sheet that does not exist/],
        ['REQ-M25: a value an editor would store differently', (b) => { sheet(b).props.hidden = 7; }, /not normalised/],
    ];
    for (const [name, damage, want] of broken) {
        it(name, () => {
            const b = book(2);
            expect(checkInvariants(b)).toBe(null);
            damage(b);
            expect(checkInvariants(b)).toMatch(want);
        });
    }

    it('workbook-wide chains and chains of existing sheets are fine (INV-M6)', () => {
        const b = book(2);
        b.opaque.set('cf*', 'a');
        b.opaque.set('cf@s2', 'b');
        b.opaque.set('!*', 'c');
        b.opaque.set('!@s1', 'd');
        expect(checkInvariants(b)).toBe(null);
    });
});

describe('the simulation\'s checks of a history and of a stop (INV-6, REQ-C29; R6P-B7)', () => {
    const e = (rev: number, client: string, seq: number) => ({ rev, client, seq });

    it('INV-6: checkHistory takes revisions 1, 2, 3 of distinct changesets, and names a gap, a revision out of place and a changeset committed twice', () => {
        expect(checkHistory([])).toBe(null);
        expect(checkHistory([e(1, 'a', 1), e(2, 'b', 1), e(3, 'a', 2)])).toBe(null);
        expect(checkHistory([e(1, 'a', 1), e(3, 'a', 2)])).toBe('revision 3 stored at position 2');
        expect(checkHistory([e(2, 'a', 1)])).toBe('revision 2 stored at position 1');
        // B-X1: the same submit taken a second time
        expect(checkHistory([e(1, 'a', 7), e(2, 'b', 7), e(3, 'a', 7)])).toBe('changeset a:7 was committed twice (INV-6)');
    });

    it('REQ-C29 / R2P-6: checkStopAfterReject takes losses that are all discarded and names any that is uncertain (B-X8)', () => {
        expect(checkStopAfterReject({ discarded: [1, 2], uncertain: [] })).toBe(null);
        expect(checkStopAfterReject({ discarded: [], uncertain: [] })).toBe(null);
        expect(checkStopAfterReject({ discarded: [], uncertain: [1] })).toBe('stopped right after a reject, it reported 1 operation(s) as uncertain (REQ-C29: a rejected changeset is discarded)');
    });
});

describe('INV-10: the simulation counts where each marked edit ended up, not whether it shows up somewhere (R7P-B9)', () => {
    /** an operation that carries a mark, as the simulation writes them (one place per operation) */
    const op = (mark: string) => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: mark, t: 1 } } } } });
    const marks = new Map([['m1_c0', 'c0'], ['m2_c1', 'c1']]);
    const report = (discarded: string[], uncertain: string[] = []) => ({ discarded: discarded.map(op), uncertain: uncertain.map(op) });
    const history = (...marks: string[]) => marks.map((m) => ({ ops: [op(m)] }));

    it('INV-10: committed once, or reported once (discarded or uncertain), or uncertain and committed: nothing to say', () => {
        expect(checkAccounting(marks, history('m1_c0', 'm2_c1'), [])).toBe(null);
        expect(checkAccounting(marks, history('m1_c0'), [report(['m2_c1'])])).toBe(null);
        expect(checkAccounting(marks, [], [report(['m1_c0'], ['m2_c1'])])).toBe(null);
        expect(checkAccounting(marks, history('m1_c0', 'm2_c1'), [report([], ['m2_c1'])])).toBe(null);
        // a mark that is a prefix of another is not counted for it
        expect(checkAccounting(new Map([['m1_c0', 'c0']]), history('m1_c0', 'm11_c0'), [])).toBe(null);
    });

    it('INV-10: neither committed nor reported', () => {
        expect(checkAccounting(marks, history('m1_c0'), [])).toBe('the change m2_c1 of c1 is neither in the history nor reported (INV-10)');
    });

    it('INV-10: reported twice, in one report or in two, as the same kind or as both (the sabotages "report twice" of R7P-B9)', () => {
        const twice = 'the change m1_c0 of c0 was reported 2 times (INV-10: once)';
        expect(checkAccounting(marks, history('m2_c1'), [report(['m1_c0', 'm1_c0'])])).toBe(twice);
        expect(checkAccounting(marks, history('m2_c1'), [report(['m1_c0']), report(['m1_c0'])])).toBe(twice);
        expect(checkAccounting(marks, history('m2_c1'), [report([], ['m1_c0']), report([], ['m1_c0'])])).toBe(twice);
        expect(checkAccounting(marks, history('m2_c1'), [report(['m1_c0'], ['m1_c0'])])).toBe(twice);
        expect(checkAccounting(marks, history('m1_c0', 'm2_c1'), [report([], ['m1_c0']), report([], ['m1_c0'])])).toBe(twice);
    });

    it('INV-10: reported as discarded but committed; INV-6: committed twice', () => {
        expect(checkAccounting(marks, history('m1_c0', 'm2_c1'), [report(['m2_c1'])])).toBe('the change m2_c1 of c1 was reported as discarded but is in the history (INV-10)');
        expect(checkAccounting(marks, [...history('m1_c0', 'm2_c1'), ...history('m1_c0')], [])).toBe('the change m1_c0 of c0 is in the history 2 times (INV-6)');
        expect(checkAccounting(marks, [{ ops: [op('m1_c0'), op('m1_c0')] }, ...history('m2_c1')], [])).toBe('the change m1_c0 of c0 is in the history 2 times (INV-6)');
    });
});
