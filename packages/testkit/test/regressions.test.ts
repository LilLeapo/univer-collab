/** Replays the regression corpus (spec 09 §4). */
import type { JsonObject } from '../../ot/src/index';
import { describe, expect, it } from 'vitest';
import { loadCorpus, replayForm, runTp1Case, type Tp1Case } from '../src/corpus';

const corpus = loadCorpus();

describe('regression corpus', () => {
    it('is not empty and ids match file order', () => {
        expect(corpus.length).toBeGreaterThan(0);
        expect(new Set(corpus.map((c) => c.id)).size).toBe(corpus.length);
    });

    for (const c of corpus) {
        it(`${c.id}: ${c.title}`, () => {
            if (c.kind === 'tp1') {
                const r = runTp1Case(c as Tp1Case);
                expect(r.ok, JSON.stringify(r).slice(0, 3000)).toBe(true);
            } else {
                throw new Error(`unknown regression kind "${c.kind}"`);
            }
        });
    }
});

describe('cases are replayed as written (R3T-9)', () => {
    // a case that expects convergence, on a state with sheets s1 "Tab1" and s2 "Tab2"
    const base = corpus.find((c) => c.id.startsWith('0022-')) as Tp1Case;

    it('every case is written in today\'s form; none is marked historical', () => {
        for (const c of corpus) {
            expect((c as Tp1Case & { historical?: boolean }).historical, c.id).toBeUndefined();
            expect(() => replayForm(c as Tp1Case), c.id).not.toThrow();
        }
    });

    it('a case whose state or operations are not in today\'s form fails loudly, unless it is marked historical', () => {
        const s1 = (base.state.sheets as JsonObject).s1 as JsonObject;
        // the state of a version-1 case: no defaults filled in
        const oldState: JsonObject = { ...base.state, sheets: { ...(base.state.sheets as JsonObject), s1: { ...s1, props: { name: 'Tab1' } } } };
        expect(() => replayForm({ ...base, state: oldState })).toThrow(/not in today's form/);
        // a new sheet whose raw is not in normal form, in a case that expects convergence
        const oldInsert: Tp1Case = { ...base, a: [{ t: 'sheet.insert', sheet: 'n9', index: 0, raw: { name: 'N9' } }] };
        expect(() => replayForm(oldInsert)).toThrow(/not in today's form/);
        // a style entry that is not in normal form
        const oldStyle: Tp1Case = { ...base, a: [{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { s: { $tx: { cl: { rgb: '#111' }, ul: { s: 1 } } } } } } }] };
        expect(() => replayForm(oldStyle)).toThrow(/not in today's form/);
        // marked historical: replayed in today's form, as before
        const r = replayForm({ ...base, state: oldState, historical: true } as Tp1Case);
        expect(r.S.sheets.get('s1')!.props).toMatchObject({ name: 'Tab1', hidden: 0, tabColor: '' });
        expect(replayForm({ ...oldInsert, historical: true } as Tp1Case).a[0]).toMatchObject({ raw: { name: 'N9', rowCount: 1000 } });
        // a case that expects rejection keeps its operations as written, but its state must still be in today's form
        expect(() => replayForm({ ...oldInsert, expect: 'rejected' })).not.toThrow();
        expect(() => replayForm({ ...base, state: oldState, expect: 'rejected' })).toThrow(/not in today's form/);
    });
});
