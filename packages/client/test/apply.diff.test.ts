/**
 * L3: apply differential (spec 09). The same canonical operations are applied to the reference model and,
 * through the apply adapter, to a real headless Univer. After every operation the replicated state read back
 * from Univer must equal the model; and every few operations, what that Univer shows and keeps (`viewOf`, which
 * does not go through the model's extraction) must equal what a Univer built afresh from the model shows (R2A-16).
 *
 * Requirements checked here: INV-9 and, of spec 04, REQ-AD0 (b), REQ-AD39, REQ-AD40, REQ-AD41, REQ-AD42, REQ-AD43, REQ-AD44, REQ-AD45, REQ-AD46, REQ-AD47, REQ-AD48, REQ-AD49, REQ-AD50, REQ-AD52, REQ-AD55.
 */
import type { Book, Op } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook } from '@univer-collab/ot';
import { genBook, genOp, type GenOptions } from '../../testkit/src/gen';
import { headless, type Headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { seeded } from '../../testkit/src/rng';
import { applyToUniver, readBook } from '../src/index';

const RUNS = Number(process.env.DIFF_RUNS ?? 150);
const STEPS = 25;

/** Opaque and exclusive ops carry real plugin mutations; they are exercised by their own families (M6). */
const GEN: GenOptions = { weights: { opaque: 0, exclusive: 0 } };

function comparable(b: Book): string {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
}

let live: Headless | undefined;
afterEach(() => {
    live?.dispose();
    live = undefined;
});

function diffFirst(a: string, b: string): string {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return `model: …${a.slice(Math.max(0, i - 200), i + 200)}…\nuniver: …${b.slice(Math.max(0, i - 200), i + 200)}…`;
}

function run(seed: number, formula: boolean, gen: GenOptions = GEN): void {
    const rng = seeded(seed);
    const model = genBook(rng);
    model.opaque.clear();
    live = headless(model, { formula });
    if (comparable(readBook(live)) !== comparable(model)) {
        throw new Error(`seed ${seed}: initial state differs\n${diffFirst(comparable(model), comparable(readBook(live)))}`);
    }
    const history: Op[] = [];
    for (let step = 0; step < STEPS; step++) {
        const op = genOp(rng, model, gen);
        if (!op) break;
        history.push(op);
        const before = cloneBook(model);
        applyOp(model, op);
        try {
            applyToUniver(live, model, op);
        } catch (e) {
            throw new Error(`seed ${seed} step ${step}: ${(e as Error).message}\nop=${JSON.stringify(op)}\ndetail=${JSON.stringify((e as { detail?: unknown }).detail)}\nbefore=${JSON.stringify(bookToJson(before))}`);
        }
        const got = comparable(readBook(live));
        const want = comparable(model);
        if (got !== want) {
            throw new Error(`seed ${seed} step ${step}: Univer differs from the model after ${JSON.stringify(op)}\n${diffFirst(want, got)}\nbefore=${JSON.stringify(bookToJson(before))}`);
        }
        if (step % 5 === 4) freshView(live, model, formula, `seed ${seed} step ${step} after ${JSON.stringify(op).slice(0, 300)}`);
    }
    freshView(live, model, formula, `seed ${seed} at the end`);
    live.dispose();
    live = undefined;
}

/** The incrementally written Univer must show what a Univer built from the model shows. */
function freshView(h: Headless, model: Book, formula: boolean, where: string): void {
    const fresh = headless(model, { formula });
    try {
        const d = viewDiff(viewOf(h), viewOf(fresh));
        if (d.length) throw new Error(`${where}: the Univer written operation by operation shows something else than one built from the model\n${d.join('\n')}`);
    } finally {
        fresh.dispose();
    }
}

describe('apply differential: model vs headless Univer', () => {
    it(`without the formula plugin (${RUNS} workbooks x ${STEPS} operations)`, () => {
        for (let i = 0; i < RUNS; i++) run(1000 + i, false);
    });

    it(`with the formula plugin (${Math.ceil(RUNS / 3)} workbooks x ${STEPS} operations)`, () => {
        for (let i = 0; i < Math.ceil(RUNS / 3); i++) run(5000 + i, true);
    });
});
