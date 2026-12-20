/**
 * What a collaboration session needs from the thing being edited (spec 07 §2). Two implementations:
 * `UniverEditor` (a real Univer workbook, through the capture and apply adapters) and `ModelEditor`
 * (the reference model alone; used by simulations and by headless tools).
 */
import type { Book, Op } from '@univer-collab/ot';
import { applyOp, cloneBook, digestBook, precheck, validateOp } from '@univer-collab/ot';

/**
 * A local edit the editor refused before it happened (04 REQ-AD79): the model's limits do not admit its effect. It is
 * in no flush and nowhere in the document. `UniverEditor` reports its capture's `Refusal`, which is one of these.
 */
export interface EditRefusal {
    /** the model's reason (`limitCheck`), e.g. 'too many rows' */
    reason: string;
    /** the operation the edit stands for, when it stands for one */
    op?: Op;
    /** the editor's name for what was refused, e.g. a Univer mutation id */
    mutation?: string;
    sheet?: string;
}

export interface Editor {
    /**
     * The local changes since the last `flush`, `apply` or `load`, as operations that are valid, in order, on the
     * replicated state right after that call. After `flush` the editor counts them as part of that state.
     *
     * `final`: the caller is about to `load` a snapshot or stops (spec 07 REQ-C42, 04 REQ-AD73): the editor hands over
     * everything it has, waiting for nothing (an editor whose changes become operations some time after they were
     * made, as `UniverEditor` with a mutation in flight, settles them now). What it cannot turn into operations it
     * reports by throwing, with the operations it could make in `captured` (04 REQ-AD59).
     */
    flush(final?: boolean): Op[];
    /** Apply remote operations. The caller has called `flush` immediately before. Throws if the editor cannot follow. */
    apply(ops: readonly Op[]): void;
    /** Make the replicated state equal to `book`, discarding whatever is there. */
    load(book: Book): void;
    /** `digestBook` of the replicated state the editor believes it shows. */
    digest(): string;
    /** Register a callback for "there may be something to flush". Returns the unsubscribe function. */
    onDirty(cb: () => void): () => void;
    /**
     * Register a callback for every local edit the editor refuses before it happens (`EditRefusal`), called outside
     * the editor's own listeners; the session reports each as `refused` (07 REQ-C47, REQ-C48). Returns the
     * unsubscribe function. An editor that refuses no edit of the user's on its own has none: `ModelEditor.local`
     * returns its reason to the caller.
     */
    onRefused?(cb: (refusal: EditRefusal) => void): () => void;
}

/** An editor that is nothing but the model. */
export class ModelEditor implements Editor {
    private pending: Op[] = [];
    private listeners = new Set<() => void>();
    book: Book;

    constructor(book: Book) {
        this.book = cloneBook(book);
    }

    /** A local edit. Returns why it was refused, or null. */
    local(op: Op): string | null {
        const why = validateOp(op) ?? precheck(this.book, op);
        if (why) return why;
        applyOp(this.book, op);
        this.pending.push(op);
        for (const l of [...this.listeners]) l();
        return null;
    }

    flush(_final?: boolean): Op[] {
        const out = this.pending;
        this.pending = [];
        return out;
    }

    apply(ops: readonly Op[]): void {
        if (this.pending.length) throw new Error('local changes must be flushed before remote operations are applied');
        for (const op of ops) {
            const why = precheck(this.book, op);
            if (why) throw new Error(`remote operation ${op.t} is not valid here: ${why}`);
            applyOp(this.book, op);
        }
    }

    load(book: Book): void {
        this.book = cloneBook(book);
        this.pending = [];
    }

    digest(): string {
        return digestBook(this.book);
    }

    onDirty(cb: () => void): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }
}
