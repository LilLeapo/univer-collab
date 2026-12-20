/**
 * L3b: loading a snapshot in place. A Univer holding workbook A is told to show workbook B (as after a
 * resynchronisation); what it then holds must be B, it must show what a Univer built from B shows (`viewOf`,
 * R2A-16), and capture must go on working from B. Besides unrelated and diverged pairs, B can be A with its
 * sheet names permuted, a name changed only in case, and the sheet settings no mutation changes (R2A-13).
 *
 * The last test starts from a Univer built from raw workbook data with the forms the model reads alike but Univer
 * keeps as given (R3A-3): merges listed twice, overlapping, beyond the counts or of one cell; sheet settings out of
 * their rules; values without a type; a workbook name that is not a string. It loads the model's reading of that
 * data, as the creator of a document does, and then edits for a while next to a joiner built from the model
 * (the reviewer's p08): both must show the same all along.
 *
 * Requirements of spec 04 checked here: REQ-AD0 (c), REQ-AD9, REQ-AD36, REQ-AD37, REQ-AD56, REQ-AD60, REQ-AD66,
 * REQ-AD68.
 */
import type { Book } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import type { JsonObject } from '@univer-collab/ot';
import { bookToJson, canon, cloneBook, digestBook, extractBook, normalizeBook } from '@univer-collab/ot';
import { applyOp } from '@univer-collab/ot';
import { genBook, genOp } from '../../testkit/src/gen';
import { headless, headlessFromData, type Headless, viewDiff, viewOf, workbookData } from '../../testkit/src/headless';
import { chance, pick, type Rng, seeded } from '../../testkit/src/rng';
import { act, genAction } from '../../testkit/src/user';
import { readBook, UniverEditor } from '../src/index';

const RUNS = Number(process.env.DIFF_RUNS ?? 150);
const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

describe('loading a snapshot into a live Univer workbook', () => {
    for (const formula of [false, true]) {
        it(`${formula ? 'with' : 'without'} the formula plugin (${RUNS} pairs of unrelated workbooks, and of diverged ones)`, async () => {
            for (let i = 0; i < RUNS; i++) {
                const rng = seeded(60000 + i);
                const a = genBook(rng);
                a.opaque.clear();
                let b: Book;
                if (i % 3 === 2) {
                    // the same sheets under each other's names, one name in other case, other default sizes and direction
                    b = cloneBook(a);
                    const ids = [...b.order];
                    const names = ids.map((id) => b.sheets.get(id)!.props.name);
                    ids.forEach((id, k) => {
                        b.sheets.get(id)!.props.name = names[(k + 1) % ids.length]!;
                    });
                    const first = b.sheets.get(ids[0]!)!;
                    first.props.name = String(first.props.name).toUpperCase() === first.props.name ? String(first.props.name).toLowerCase() : String(first.props.name).toUpperCase();
                    if (ids.some((id, k) => k > 0 && b.sheets.get(id)!.props.name === first.props.name)) first.props.name = `${String(first.props.name)}~`;
                    Object.assign(first.props, { defaultRowHeight: 31, defaultColumnWidth: 77, rightToLeft: 1 });
                } else if (i % 2 === 0) {
                    b = genBook(rng);
                    b.opaque.clear();
                } else {
                    // the common case: the same document some operations later
                    b = cloneBook(a);
                    for (let k = 0; k < 20; k++) {
                        const op = genOp(rng, b, { weights: { opaque: 0, exclusive: 0 } });
                        if (op) applyOp(b, op);
                    }
                    b.opaque.clear();
                }
                const h = headless(a, { formula });
                open.push(h);
                const later: (() => void)[] = [];
                const editor = new UniverEditor(h, { later: (fn) => later.push(fn) });
                try {
                    editor.load(b);
                } catch (e) {
                    throw new Error(`seed ${60000 + i}: ${(e as Error).message}\nfrom=${state(a)}\nto=${state(b)}`);
                }
                expect(state(readBook(h)), `seed ${60000 + i}`).toBe(state(b));
                const fresh = headless(b, { formula });
                open.push(fresh);
                expect(viewDiff(viewOf(h), viewOf(fresh)), `seed ${60000 + i}: shows what a Univer built from the target shows`).toEqual([]);
                expect(editor.digest()).toBe(digestBook(b));
                expect(editor.flush(), `seed ${60000 + i}: loading must not look like a local edit`).toEqual([]);
                // and editing goes on from there
                for (let k = 0; k < 5; k++) {
                    const action = genAction(rng, h);
                    if (action) await act(h, action);
                    // the moment after the action, when every report due has come (CaptureOptions.later, ASM-AD1)
                    for (const fn of later.splice(0)) fn();
                }
                editor.flush();
                expect(state(editor.model), `seed ${60000 + i}: capture after load`).toBe(state(readBook(h)));
                editor.dispose();
                for (const x of open.splice(0)) x.dispose();
            }
        });
    }

    it(`from raw workbook data with forms the model reads alike, then edited next to a joiner (${Math.ceil(RUNS / 3)} workbooks) [R3A-3]`, async () => {
        const seen = new Map<string, number>();
        for (let i = 0; i < Math.ceil(RUNS / 3); i++) {
            const seed = 61000 + i;
            const rng = seeded(seed);
            const a = genBook(rng);
            a.opaque.clear();
            const raw = workbookData(a, 'wb');
            for (const odd of oddities(rng, raw)) seen.set(odd, (seen.get(odd) ?? 0) + 1);
            // what the server makes of the creator's data (07), and what the creator then loads
            const target = normalizeBook(extractBook(JSON.parse(JSON.stringify(raw)) as JsonObject));
            const creator = headlessFromData(raw);
            open.push(creator);
            const later: (() => void)[] = [];
            const editor = new UniverEditor(creator, { undo: 'never', later: (fn) => later.push(fn) });
            try {
                editor.load(target);
            } catch (e) {
                throw new Error(`seed ${seed}: ${(e as Error).message}\nraw=${JSON.stringify(raw).slice(0, 2000)}`);
            }
            expect(state(readBook(creator)), `seed ${seed}`).toBe(state(target));
            const joiner = headless(target);
            open.push(joiner);
            const replica = new UniverEditor(joiner, { undo: 'never' });
            expect(viewDiff(viewOf(creator), viewOf(joiner)), `seed ${seed}: the creator shows what a joiner shows`).toEqual([]);
            expect(editor.flush(), `seed ${seed}: loading must not look like a local edit`).toEqual([]);
            // the creator edits for a while; the joiner applies what it sends
            for (let k = 0; k < 10; k++) {
                const action = genAction(rng, creator);
                if (action) await act(creator, action);
                for (const fn of later.splice(0)) fn();
                const ops = editor.flush();
                try {
                    replica.apply(ops);
                } catch (e) {
                    throw new Error(`seed ${seed}, step ${k} (${action?.name}): the joiner could not apply ${JSON.stringify(ops).slice(0, 600)}: ${(e as Error).message}`);
                }
                expect(replica.flush()).toEqual([]);
            }
            expect(state(readBook(joiner)), `seed ${seed}: after the edits`).toBe(state(readBook(creator)));
            expect(viewDiff(viewOf(creator), viewOf(joiner)), `seed ${seed}: after the edits the creator still shows what the joiner shows`).toEqual([]);
            editor.dispose();
            replica.dispose();
            for (const x of open.splice(0)) x.dispose();
        }
        // every kind of raw form came up
        for (const odd of ODD_KINDS) expect(seen.get(odd) ?? 0, `${odd} never came up`).toBeGreaterThan(0);
    });
});

const ODD_KINDS = ['merge twice', 'merges overlapping', 'merge beyond', 'merge of one cell', 'hidden', 'tabColor', 'gridlinesColor', 'rightToLeft', 'freeze', 'showGridlines', 'defaultRowHeight', 'defaultColumnWidth', 'defaultStyle', 'untyped', 'height null', 'book name'] as const;

/**
 * Put raw forms into workbook data that the model reads as something else (or as nothing), as a creator's own
 * snapshot may hold them. The first sheet stays visible (all sheets hidden is LIM-AD11). Returns what it put in.
 */
function oddities(rng: Rng, raw: JsonObject): string[] {
    const put: string[] = [];
    const sheets = raw.sheets as Record<string, Record<string, unknown>>;
    const order = raw.sheetOrder as string[];
    for (const id of order) {
        const sh = sheets[id]!;
        const rows = sh.rowCount as number;
        const cols = sh.columnCount as number;
        const merges = (sh.mergeData ??= []) as Array<Record<string, number>>;
        const m = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
        if (chance(rng, 1, 3) && merges.length) {
            merges.push({ ...merges[0]! });
            put.push('merge twice');
        }
        if (chance(rng, 1, 3)) {
            merges.push(m(rows - 2, rows - 1, cols - 2, cols - 1), m(rows - 1, rows, cols - 1, cols));
            put.push('merges overlapping');
        }
        if (chance(rng, 1, 3)) {
            merges.push(m(rows + 2, rows + 4, 0, 1));
            put.push('merge beyond');
        }
        if (chance(rng, 1, 3)) {
            merges.push(m(1, 1, 1, 1));
            put.push('merge of one cell');
        }
        const settings: Array<[string, () => unknown]> = [
            ['tabColor', () => pick(rng, [5, {}, true])],
            ['gridlinesColor', () => pick(rng, [7, {}, false])],
            ['rightToLeft', () => pick(rng, ['1', true, 2])],
            ['freeze', () => pick(rng, [{ xSplit: '2', ySplit: 1, startRow: 1, startColumn: 2 }, { xSplit: 1.5, ySplit: 0, startRow: -1, startColumn: 1 }, { xSplit: 0, ySplit: 0, startRow: 3, startColumn: 3 }])],
            ['showGridlines', () => pick(rng, [2, '0', true])],
            ['defaultRowHeight', () => pick(rng, [-1, '50', 0])],
            ['defaultColumnWidth', () => pick(rng, ['50', -3])],
            ['defaultStyle', () => 'nosuch'],
        ];
        for (const [key, value] of settings) {
            if (!chance(rng, 1, 5)) continue;
            sh[key] = value();
            put.push(key);
        }
        if (id !== order[0] && chance(rng, 1, 3)) {
            sh.hidden = pick(rng, ['1', null, true, '0', false, 3]);
            put.push('hidden');
        }
        const cells = (sh.cellData ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
        for (const row of Object.values(cells)) {
            for (const cell of Object.values(row)) {
                if (cell && cell.f === undefined && cell.si === undefined && cell.v !== undefined && cell.v !== null && chance(rng, 1, 2)) {
                    delete cell.t;
                    if (typeof cell.v === 'number' && chance(rng, 1, 2)) cell.v = String(cell.v);
                    put.push('untyped');
                }
            }
        }
        if (chance(rng, 1, 4)) {
            ((sh.rowData ??= {}) as Record<string, Record<string, unknown>>)[0] = { h: null };
            put.push('height null');
        }
    }
    if (chance(rng, 1, 4)) {
        raw.name = pick(rng, [5, null, true]);
        put.push('book name');
    }
    return put;
}
