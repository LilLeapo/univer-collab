/**
 * The final tidy (docs/reviews/2026-12-14-final-tidy.md), wrap-up reviewer A's RW-A3: L5 worlds that reach the bound on
 * the merges of a sheet (02 REQ-M55, 10 LIM-200). The simulation's list of refusals by a limit did not name `too many
 * merged cells`, so a world near the bound failed INV-13 (A's `a3-world`: 22 of 40), and no world of the project came
 * near it (`gen` makes no merge that large). Reviewer A's workload, ported: a sheet of 4 000 x 3 000 holding a merge of
 * 1 000 rows x 991 columns (999 000 of the 2^20) and a small one; each of three clients (ModelEditors, which check only
 * `validateOp` and `precheck`: what crosses the bound is the server's to refuse) adds a one-row merge as wide as about a
 * third to all of what is left, inserts rows or columns inside a merge, removes a merge or rows, or writes a cell of
 * another sheet. Refused, the author reloads (`APPLY_FAILED`): a changeset that crossed the bound alone (as LIM-202's
 * local edits do) or together with a concurrent one (LIM-200).
 *
 * Each world is the whole check of `simulate`: every replica ends equal to the server (INV-C1, digest and revision), the
 * server's state keeps the invariants, the history is one chain (INV-6), the storage replays to the live state (REQ-S3),
 * and every reload is for a reason of the design (INV-13). The test also counts the reloads for the bound, by their
 * detail, so that it shows it reaches them.
 */
import type { Book, Op, Rect } from '@univer-collab/ot';
import type { Rng } from '../src/rng';
import type { SimKit } from '../src/sim';
import { describe, expect, it } from 'vitest';
import { emptyBook, extractSheet } from '@univer-collab/ot';
import { ModelEditor, Session } from '../../client/src/index';
import { replicatedState, simulate } from '../src/sim';

const RUNS = Number(process.env.SIM_RUNS ?? 100);
const turn = () => new Promise((r) => setImmediate(r));
const R = (r0: number, r1: number, c0: number, c1: number): Rect => ({ r0, r1, c0, c1 });
const weight = (r: Rect) => (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1 + 8);

function initial(): Book {
    const b = emptyBook();
    b.props.name = 'B';
    const merges = [R(10, 1009, 10, 1000), R(1500, 1501, 0, 1)];
    b.sheets.set('s', extractSheet({ name: 'S', rowCount: 4000, columnCount: 3000, mergeData: merges.map((m) => ({ startRow: m.r0, endRow: m.r1, startColumn: m.c0, endColumn: m.c1 })) }));
    b.order.push('s');
    b.sheets.set('t', extractSheet({ name: 'T', rowCount: 50, columnCount: 20 }));
    b.order.push('t');
    return b;
}

/** reviewer A's `a3-world` edits */
function edit(rng: Rng, book: Book): Op | undefined {
    const s = book.sheets.get('s');
    if (!s) return undefined;
    const w = s.merges.reduce((a, m) => a + weight(m), 0);
    const m = s.merges.length ? s.merges[rng.int(0, s.merges.length - 1)]! : undefined;
    const k = rng.int(0, 9);
    if (k <= 3) {
        // a one-row merge, its weight from 30 % to 120 % of what is left
        const left = Math.max(20, 2 ** 20 - w);
        const cols = Math.max(2, Math.min(s.colCount, Math.floor(left * (0.3 + rng.int(0, 9) / 10)) - 8));
        for (let tries = 0; tries < 20; tries++) {
            const r0 = rng.int(0, s.rowCount - 1);
            const r = R(r0, r0, 0, cols - 1);
            if (!s.merges.some((x) => x.r0 <= r.r1 && r.r0 <= x.r1 && x.c0 <= r.c1 && r.c0 <= x.c1)) return { t: 'merges.add', sheet: 's', rects: [r] };
        }
        return undefined;
    }
    if (k <= 5 && m) return { t: 'rows.insert', sheet: 's', at: rng.int(m.r0 + 1, m.r1), n: rng.int(1, 40) };
    if (k === 6 && m) return { t: 'cols.insert', sheet: 's', at: rng.int(m.c0 + 1, m.c1), n: rng.int(1, 40) };
    if (k === 7 && m && s.merges.length > 1) return { t: 'merges.remove', sheet: 's', rects: [{ ...m }] };
    if (k === 8 && s.rowCount > 10) return { t: 'rows.remove', sheet: 's', at: rng.int(0, s.rowCount - 3), n: rng.int(1, 2) };
    return { t: 'cells.set', sheet: 't', cells: { [String(rng.int(0, 49))]: { [String(rng.int(0, 19))]: { c: { v: rng.int(0, 1e6), t: 2 } } } } };
}

const kit: SimKit = {
    client: () => {
        const editor = new ModelEditor(emptyBook());
        return {
            editor,
            edit: (rng) => {
                const op = edit(rng, editor.book);
                if (!op) return undefined;
                const why = editor.local(op);
                if (why !== null) throw new Error(`generated operation refused locally: ${why}: ${JSON.stringify(op)}`);
                return undefined;
            },
            state: () => replicatedState(editor.book),
        };
    },
};

type Emit = (this: Session, event: string, info: unknown) => void;
const P = Session.prototype as unknown as { emit: Emit };

describe('RW-A3 / 10 LIM-200: worlds near the bound on the merges of a sheet (reviewer A\'s a3-world)', () => {
    it(`${RUNS} worlds of 3 clients and 400 steps converge, and every APPLY_FAILED is the server's refusal for the bound (too many merged cells: LIM-200, or one changeset alone)`, async () => {
        const orig = P.emit;
        let bound = 0;
        let other = 0;
        P.emit = function (this: Session, event: string, info: unknown) {
            const r = info as { reason?: string; detail?: string };
            if (event === 'resync' && r.reason === 'APPLY_FAILED') {
                if (/: too many merged cells$/.test(r.detail ?? '')) bound++;
                else other++;
            }
            orig.call(this, event, info);
        };
        const failures: string[] = [];
        let reached = 0;
        let commits = 0;
        try {
            for (let seed = 0; seed < RUNS; seed++) {
                const before = bound;
                try {
                    commits += (await simulate({ seed: 20_261_214 + seed, kit, initial: initial(), clients: 3, steps: 400, gen: {} })).commits;
                } catch (e) {
                    failures.push(String((e as Error).message).slice(0, 300));
                }
                if (bound > before) reached++;
                if (seed % 10 === 9) await turn();
            }
        } finally {
            P.emit = orig;
        }
        console.log(`RW-A3: ${RUNS} worlds, ${commits} commits, ${reached} reached the bound, ${bound} reloads for it, ${other} other APPLY_FAILED; failures ${failures.length}: ${failures.slice(0, 2).join(' | ')}`);
        expect(failures).toEqual([]);
        expect(other).toBe(0);
        // A's 3 300 worlds: 7 348 reloads for the bound; here at least a quarter of the worlds reach it
        expect(reached, 'worlds that reached the bound').toBeGreaterThanOrEqual(Math.ceil(RUNS / 4));
    }, 600_000);
});
