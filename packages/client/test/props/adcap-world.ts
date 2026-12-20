/**
 * The test-side world of batch "adapters-capture" (the properties `adcap-*.prop.test.ts`): headless Univers made through
 * the testkit (each marked as sharing the runtime on purpose, 04 REQ-AD138, `unsafeShareRuntime`), the editors on them,
 * and what one run of a property makes, disposed at the end of that run (no timer or subscription left behind).
 *
 * Helpers that read Univer's raw data structurally (never through a JSON text: 02 REQ-M41, 10 LIM-43) and count the
 * document mutations a call makes Univer execute.
 */
import type { Book, Json, Op } from '@univer-collab/ot';
import type { Workbook, Worksheet } from '@univerjs/core';
import type { Headless, HeadlessOptions } from '../../../testkit/src/headless';
import type { UniverEditorOptions } from '../../src/index';
import { applyOp, bookToJson, canon, cloneBook, limitCheck, precheck, validateOp } from '@univer-collab/ot';
import { engineSettled, headless, headlessFromData } from '../../../testkit/src/headless';
import { UniverEditor } from '../../src/index';

/** What one run of a property makes: Univers, editors and other things to dispose, in reverse order of making. */
export class World {
    readonly univers: Headless[] = [];
    readonly editors: UniverEditor[] = [];
    private readonly others: (() => void)[] = [];

    /** A headless Univer of `book` (or of raw workbook data), shared runtime on purpose (testkit default). */
    univer(book: Book, opts: HeadlessOptions = {}): Headless {
        const h = headless(book, opts);
        this.univers.push(h);
        return h;
    }

    univerOf(data: Record<string, unknown>, opts: HeadlessOptions = {}): Headless {
        const h = headlessFromData(data as never, opts);
        this.univers.push(h);
        return h;
    }

    editor(h: Headless, opts: UniverEditorOptions = {}): UniverEditor {
        const ed = new UniverEditor(h, { undo: 'never', ...opts });
        this.editors.push(ed);
        return ed;
    }

    /** Something else to undo at the end of the run (a subscription, a registered command). */
    later(f: () => void): void {
        this.others.push(f);
    }

    dispose(): void {
        for (const f of this.others.splice(0).reverse()) {
            try {
                f();
            } catch {
                /* the run is over: what it left is gone with its Univer */
            }
        }
        for (const e of this.editors.splice(0).reverse()) {
            try {
                e.dispose();
            } catch {
                /* an editor a mutant broke: its Univer is disposed below */
            }
        }
        for (const h of this.univers.splice(0).reverse()) {
            try {
                h.dispose();
            } catch {
                /* a Univer a mutant broke */
            }
        }
    }
}

/** Runs `f` with a fresh world, disposing it whatever happens. */
export async function withWorld<T>(f: (w: World) => Promise<T> | T): Promise<T> {
    const w = new World();
    try {
        return await f(w);
    } finally {
        w.dispose();
    }
}

/** The replicated state of a model, as a text (opaque chains left out). */
export function replicated(b: Book): string {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
}

/** The first difference between two texts, with some context. */
export function firstDiff(a: string, b: string, around = 140): string {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return `…${a.slice(Math.max(0, i - around), i + around)}…\n  against …${b.slice(Math.max(0, i - around), i + around)}…`;
}

export function workbook(h: Headless): Workbook {
    return h.instances.getUnit<Workbook>(h.unitId)!;
}

export function sheet(h: Headless, id: string): Worksheet | undefined {
    return workbook(h).getSheetBySheetId(id) ?? undefined;
}

/** The document mutations (`sheet.mutation.*`) Univer executes while `fn` runs. */
export function mutationsOf<T>(h: Headless, fn: () => T): { ids: string[]; result: T } {
    const ids: string[] = [];
    const d = h.commands.onCommandExecuted((info) => {
        if (info.type === 2 && info.id.startsWith('sheet.mutation.')) ids.push(info.id);
    });
    try {
        return { ids, result: fn() };
    } finally {
        d.dispose();
    }
}

/** `fn()`'s value, or what it threw as `{ thrown }` (the code of an AdapterError and its message). */
export function attempt<T>(fn: () => T): { value: T; thrown?: undefined } | { value?: undefined; thrown: string } {
    try {
        return { value: fn() };
    } catch (e) {
        const code = (e as { code?: unknown }).code;
        return { thrown: `${typeof code === 'string' ? `${code}: ` : ''}${e instanceof Error ? e.message : String(e)}`.slice(0, 400) };
    }
}

/** Waits until every engine of `hs` is at rest (testkit `engineSettled`); false when it did not come. */
export function rest(hs: readonly Headless[], turns = 4000): Promise<boolean> {
    return engineSettled(hs, turns);
}

/** A short text of operations, for messages. */
export function opsText(ops: readonly Op[], max = 600): string {
    const t = JSON.stringify(ops);
    return t.length > max ? `${t.slice(0, max)}…(${t.length})` : t;
}

/** The own keys of an object Univer holds, read without any JSON. */
export function keysOf(o: unknown): string[] | undefined {
    return o !== null && typeof o === 'object' ? Object.keys(o) : undefined;
}

/** Structural equality of plain data (own enumerable keys in order, values by Object.is), without any JSON. */
export function sameData(a: unknown, b: unknown): boolean {
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return Object.is(a, b);
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
        if (ka[i] !== kb[i]) return false;
        if (!sameData((a as Record<string, unknown>)[ka[i]!], (b as Record<string, unknown>)[kb[i]!])) return false;
    }
    return true;
}

export type { Json };

/**
 * Replays `ops` one after the other on a copy of `before` with the model's checks (`validateOp`, `precheck`,
 * `limitCheck`): the state they lead to, or the first refusal as text.
 */
export function replay(before: Book, ops: readonly Op[]): { book: Book; refused?: undefined } | { book?: undefined; refused: string } {
    const model = cloneBook(before);
    for (const [i, op] of ops.entries()) {
        const why = validateOp(op) ?? precheck(model, op) ?? limitCheck(model, op);
        if (why !== null) return { refused: `op ${i} ${JSON.stringify(op).slice(0, 300)}: ${JSON.stringify(why).slice(0, 300)}` };
        applyOp(model, op);
    }
    return { book: model };
}
