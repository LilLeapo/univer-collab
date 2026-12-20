/**
 * Reviewer B's honest simulation (`.review-scratch/r8-adapters-b/p04b-sim.test.ts`, round 8) made a project test, for
 * the seeds of it that the project's own drivers do not reach (04 §2.9, "仍然不一致的情形"). The same clients as B's
 * (a placeholder Univer, then `load`; `undo: 'structure'`; the later queue run after each step; a flush on a microtask
 * after every dirty signal; a timer turn after each step), B's user (testkit `user-b.ts`) and one step in six a bundle
 * of mutations left in flight (`genInFlight`), drawn in the same order as B's, so that a seed replays B's run. At the
 * end, once every engine has come to rest with its editor still there, the oracle of 04 REQ-AD111 (`compareUnivers`):
 * every client against every other one with no excuse, and against a fresh Univer made from its model with only the
 * outcomes a limitation names.
 *
 *  - 630045 (formula and undo, no row or column counts near the limits; B's `R7B_I0=45`, so 3 clients). In B's probe
 *    two clients showed a typed empty text at s1!4,0 (a style-only cell) and s1!4,1 (a shared-formula member without
 *    its primary), in a blocked array's range, and the third nothing. B's probe disposes the editors as soon as the
 *    simulation is over, when the remote operations of its last round may still have a calculation coming: that
 *    calculation copies the cells in the blocked array's way (ASM-AD55) and no capture is there to take the copies
 *    back. Here, as in the project's other drivers (`sim.univer.test.ts`, the adapter tests' `oracle`), the engines come
 *    to rest first and the clients show the same (the record §17; `ENGINES_FIRST=0` disposes first, as B's probe).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Editor } from '../src/editor';
import type { SimKit } from '../../testkit/src/sim';
import { describe, expect, it } from 'vitest';
import { emptyBook, extractSheet } from '@univer-collab/ot';
import { compareUnivers } from '../../testkit/src/engine-sim';
import { engineSettled, type Headless, headless } from '../../testkit/src/headless';
import { replicatedState, simulate } from '../../testkit/src/sim';
import { actInFlight, genInFlight } from '../../testkit/src/user';
import { step } from '../../testkit/src/user-b';
import { AdapterError, readBook, UniverEditor } from '../src/index';

const LOG = process.env.R8_SEEDS_LOG === '1';

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** B's `Pumped`: a flush on a microtask after every dirty signal, what it returns kept for the session. */
class Pumped implements Editor {
    private kept: Op[] = [];
    private failure: AdapterError | undefined;
    private scheduled = false;
    private readonly listeners = new Set<() => void>();
    constructor(readonly inner: UniverEditor) {
        inner.onDirty(() => {
            if (!this.scheduled) {
                this.scheduled = true;
                queueMicrotask(() => {
                    this.scheduled = false;
                    this.pump();
                });
            }
            for (const l of [...this.listeners]) l();
        });
    }
    private pump(): void {
        if (this.failure) return;
        try {
            this.kept.push(...this.inner.flush());
        } catch (e) {
            const failure = e as AdapterError;
            const wrapped = new AdapterError(failure.code ?? 'capture-failed', failure.message, failure.detail);
            wrapped.captured = [...this.kept, ...(failure.captured ?? [])];
            this.failure = wrapped;
        }
    }
    flush(): Op[] {
        this.pump();
        if (this.failure) throw this.failure;
        const out = this.kept;
        this.kept = [];
        return out;
    }
    apply(ops: readonly Op[]): void {
        this.inner.apply(ops);
    }
    load(book: Book): void {
        this.kept = [];
        this.failure = undefined;
        this.inner.load(book);
    }
    digest(): string {
        return this.inner.digest();
    }
    onDirty(cb: () => void): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }
}

/** B's clients (`clients()` of p04b with `R7B_FORMULA=1`, `R7B_UNDO=1`, `R7B_NONEAR=1`), each kept at the end for the oracle. */
function clients(held: Array<{ h: Headless; inner: UniverEditor }>): SimKit {
    const all: Headless[] = [];
    return {
        client: () => {
            const h = headless(placeholder(), { formula: true });
            all.push(h);
            const later: (() => void)[] = [];
            const inner = new UniverEditor(h, { undo: 'structure', later: (fn) => later.push(fn) });
            return {
                editor: new Pumped(inner),
                edit: async (rng) => {
                    const bundle = rng.int(0, 5) === 0 ? genInFlight(rng, h) : undefined;
                    if (bundle) await actInFlight(h, bundle.steps);
                    else await step(rng, h, { undo: true, p: 0.35, more: true, nearLimit: false });
                    for (const fn of later.splice(0)) fn();
                    await new Promise<void>((resolve) => setTimeout(resolve, 0));
                    return undefined;
                },
                settle: async () => {
                    if (!(await engineSettled(all))) throw new Error('a formula engine did not come to rest');
                },
                state: () => replicatedState(readBook(h)),
                dispose: () => void held.push({ h, inner }),
            };
        },
    };
}

/** One run of B's simulation from `seed` (`i0`: B's run index, which sets the number of clients), and the oracle's findings. */
async function replay(seed: number, i0: number, steps = 300): Promise<{ failed: string[]; limited: string[] }> {
    const held: Array<{ h: Headless; inner: UniverEditor }> = [];
    try {
        await simulate({ seed, steps, clients: 2 + (i0 % 2), kit: clients(held) });
        if (process.env.ENGINES_FIRST !== '0' && !(await engineSettled(held.map((x) => x.h)))) return { failed: ['a formula engine did not come to rest'], limited: [] };
        for (const x of held) x.inner.dispose();
        const limited: string[] = [];
        const failed = await compareUnivers(held.map((x) => x.h), limited);
        return { failed, limited };
    } finally {
        for (const x of held) x.h.dispose();
    }
}

describe('REQ-AD111: reviewer B\'s honest simulation (p04b), seeds the project\'s drivers do not reach', () => {
    // B's seed 630045 (the head of this file): every client shows the same, and what a fresh Univer shows but for the
    // outcomes a limitation names (LIM-AD24: the fresh Univer's typed empty texts in a blocked array's way)
    const run = (() => {
        let r: Promise<{ failed: string[]; limited: string[] }> | undefined;
        return () => (r ??= replay(630045, 45).then((o) => {
            if (LOG) for (const l of [...o.failed, ...o.limited]) console.log('seed 630045:', l);
            return o;
        }));
    })();
    it('B\'s seed 630045 (formula, undo, 3 clients, 300 steps): the clients show the same', async () => {
        const { failed } = await run();
        expect(failed.filter((l) => /^c\d+~c\d+ /.test(l) || l.includes('did not come to rest'))).toEqual([]);
    });
    it('B\'s seed 630045: each shows what a fresh Univer shows', async () => {
        const { failed } = await run();
        expect(failed).toEqual([]);
    });
});
