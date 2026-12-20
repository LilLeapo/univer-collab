/**
 * A Univer workbook as a collaboration `Editor`: local commands are captured into operations, remote
 * operations and snapshots are written into the workbook.
 */
import type { Univer } from '@univerjs/core';
import type { Book, Op } from '@univer-collab/ot';
import type { EditRefusal, Editor } from '../editor';
import type { CaptureOptions } from './capture';
import type { EngineReads, UniverHandle } from './handle';
import { ICommandService, IResourceManagerService, IUndoRedoService, IUniverInstanceService } from '@univerjs/core';
import { bookToJson, canon, cloneBook, diffBook, digestBook } from '@univer-collab/ot';
import { otherWorkbook, sharedUniver } from './alone';
import { applyAllToUniver, dropGhostOrder, listUnlisted, matchRaw, replaceSheets, sheetsOffModel } from './apply';
import { hostCall } from './callbacks';
import { Capture } from './capture';
import { dropResources, freshBookSettings } from './engine';
import { AdapterError, bind, readBook } from './handle';
import { freeRuntime, takeRuntime } from './runtime';

export interface UniverEditorOptions extends CaptureOptions {
    /**
     * When remote changes make the local undo history unsafe to replay (REQ-C4):
     * 'structure' (default) forgets it when rows, columns, merges or sheets change remotely;
     * 'any' forgets it on every remote change; 'never' keeps it (LIM-3 applies in full).
     */
    undo?: 'structure' | 'any' | 'never';
    /** forget the undo history of the workbook; default: `clearUndoRedo` of the handle's `undo` (Univer's `IUndoRedoService`) */
    clearUndo?: () => void;
}

const KEEPS_UNDO: ReadonlySet<string> = new Set(['cells.set', 'rows.set', 'cols.set', 'sheet.set', 'book.set']);

/** The editor on each handle, for `editorSettled`. */
const editors = new WeakMap<object, UniverEditor>();

/**
 * Whether the editor on a handle, if any, is settled: no run of the stable result due or going on (04 REQ-AD116). What a
 * test compares at rest waits for it (testkit `engineSettled`).
 */
export function editorSettled(h: object): boolean {
    const e = editors.get(h);
    return !e || e.settled;
}

function replicated(b: Book): string {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
}

export class UniverEditor implements Editor {
    readonly capture: Capture;
    /** the subscriptions of `onDirty`, one entry for each call (R14A-B5: the same function twice is two) */
    private readonly listeners = new Set<{ readonly cb: () => void }>();
    private readonly refusedListeners = new Set<(refusal: EditRefusal) => void>();
    private disposed = false;
    private readonly clearUndo: (() => void) | undefined;
    /** the editor's own handle, bound to the workbook object it attached to (REQ-AD139, `bind`) */
    private readonly h: UniverHandle;
    /** `flush`, `apply` and `load` so far: whether the editor was used since a subscriber came (`onDirty`, QA6) */
    private uses = 0;
    /** the editor gave the runtime's place up by its last subscriber's going (REQ-AD147): its procedure halted until it takes it again */
    private parked = false;
    /**
     * The subscriptions of `onDirty` from the first, made when there was none, to the last going (REQ-AD141 as of round
     * 15, R15A-B1): whether one of them took the runtime's place, and the editor's uses when the first came.
     */
    private period = { took: false, since: 0 };

    constructor(private readonly host: UniverHandle, private readonly opts: UniverEditorOptions = {}) {
        // bound to the workbook object of its id the Univer lists now (REQ-AD139): `missing-unit` when there is none
        const h = bind(host);
        // one Univer per document (REQ-AD131): nothing is listened to or written in a Univer that holds another workbook,
        // or another unit with the workbook's id (REQ-AD139)
        const other = otherWorkbook(h);
        if (other !== undefined) throw sharedUniver(h, other, 'attach');
        // one collaborative Univer per runtime (REQ-AD138): nothing is listened to or written while another editor is
        // attached in this JavaScript runtime; an attach that throws after this gives the place back
        takeRuntime(this, h, 'attach');
        let attached = false;
        let made: Capture | undefined;
        try {
            // The undo policy must do what it says however the editor is made (R2A-11, REQ-AD57, REQ-AD58): without a way to
            // forget the history, only 'never' is honest.
            const undo = h.undo;
            this.clearUndo = opts.clearUndo ?? (undo ? () => undo.clearUndoRedo(h.unitId) : undefined);
            if (!this.clearUndo && (opts.undo ?? 'structure') !== 'never') {
                throw new Error('UniverEditor: the undo policy needs a way to forget the undo history: give the handle `undo` (IUndoRedoService), or pass `clearUndo`, or `undo: "never"`');
            }
            // the option and the subscribers of `onRefused` hear each refusal once, the option first; nobody once the editor
            // is disposed, a refusal made before and handed over a microtask later included (REQ-AD82). Each in its own
            // `try`: one that throws stops none of the others (REQ-AD14, B's QB5)
            const report = opts.onCallbackError;
            this.capture = made = new Capture(h, readBook(h), {
                ...opts,
                onRefused: (refusal) => {
                    if (this.disposed) return;
                    const option = opts.onRefused;
                    if (option) hostCall(() => option(refusal), report);
                    for (const l of [...this.refusedListeners]) hostCall(() => l(refusal), report);
                },
            }, () => freeRuntime(this));
            // capture's handle: bound to the same workbook, and to why nothing may be written (its end, its stop)
            this.h = made.h;
            // each subscriber in its own `try`, what it throws handed to the host a microtask later and never into capture,
            // which calls this from Univer's listeners (REQ-AD14, R15A-B5: a throw here failed capture, and the edit was lost)
            this.capture.start(() => {
                for (const l of [...this.listeners]) hostCall(l.cb, report);
            });
            editors.set(host, this);
            attached = true;
        } finally {
            if (!attached) {
                made?.dispose();
                freeRuntime(this);
            }
        }
    }

    /**
     * Why the editor ended (REQ-AD139): `workbook-disposed`, `univer-disposed` or `disposed`; undefined while it has not.
     * An ended editor throws it from `flush`, `apply`, `load` and `onDirty`, and writes nothing into any Univer.
     */
    get ended(): AdapterError | undefined {
        return this.capture.ended;
    }

    private live(): void {
        const over = this.capture.ended;
        if (over) throw over;
    }

    /** No run of the stable result due or going on: Univer shows the stable result of what it holds (REQ-AD116). */
    get settled(): boolean {
        return this.disposed || this.capture.stable.settled;
    }

    /**
     * For a workbook that already exists in `univer`. `engine`: the two objects of its formula engine (`UniverHandle.engine`,
     * REQ-AD154), which the host takes from the Univer's injector (the adapters do not import the engine's package, ENG-2);
     * without it no formula is kept from the engine (LIM-AD47).
     */
    static of(univer: Univer, unitId: string, opts: UniverEditorOptions & { engine?: EngineReads } = {}): UniverEditor {
        const injector = univer.__getInjector();
        const { engine, ...rest } = opts;
        return new UniverEditor(
            { unitId, commands: injector.get(ICommandService), instances: injector.get(IUniverInstanceService), undo: injector.get(IUndoRedoService), resources: injector.get(IResourceManagerService), engine },
            rest
        );
    }

    /** The replicated state the editor believes Univer shows. Do not modify. */
    get model(): Book {
        return this.capture.model;
    }

    flush(final = false): Op[] {
        this.live();
        this.uses++;
        return this.capture.flush(final);
    }

    apply(ops: readonly Op[]): void {
        // an editor that ended throws its end, for no operations too (REQ-AD139, REQ-AD55)
        this.live();
        this.uses++;
        if (ops.length === 0) return;
        // the entry as a whole: a sheet's merges are written once, at its end (RW-A1, REQ-AD174)
        this.capture.whileApplying(() => applyAllToUniver(this.h, this.capture.model, ops));
        const mode = this.opts.undo ?? 'structure';
        if (mode === 'any' || (mode === 'structure' && ops.some((op) => !KEEPS_UNDO.has(op.t)))) this.clearUndo?.();
    }

    /**
     * Make Univer hold what a Univer made from `book` holds, for everything replicated, at the raw level (REQ-AD69):
     * sheets the model does not have, or in shapes the adapters cannot read in place, are replaced first; the rest is
     * brought to the model in place (operations from what Univer really holds, then `matchRaw` for the raw forms the
     * model reads alike); a sheet that still differs is replaced as a whole. Throws only when Univer still differs
     * after that (a defect, or a Univer that refuses its own mutations).
     */
    load(book: Book): void {
        // an editor that ended loads nothing (REQ-AD139): its workbook or its Univer is gone, or the host disposed it
        this.live();
        this.uses++;
        // one Univer per document (REQ-AD131): nothing is written into a Univer that holds another workbook; the failure
        // of a capture stopped by one stays until a load into a Univer that holds no other
        const other = otherWorkbook(this.h);
        if (other !== undefined) throw sharedUniver(this.h, other, 'load');
        // one collaborative Univer per runtime (REQ-AD138): an editor that gave the place up (its synchronisation stopped,
        // its last session ended) takes it again before it writes anything; a load that throws after that gives it back
        const took = takeRuntime(this, this.h, 'load');
        let loaded = false;
        try {
            this.loadNow(book);
            loaded = true;
            // the load made a run due (`need`): the editor took the place again (REQ-AD147)
            this.parked = false;
        } finally {
            if (took && !loaded) freeRuntime(this);
        }
    }

    private loadNow(book: Book): void {
        // a stop of REQ-AD131 or the end of the editor while the load runs is not lifted by it (QA2, REQ-AD140): every write
        // after it throws it, and so does `reset`, before the editor believes it holds `book`
        this.capture.loading(() => this.write(book));
    }

    private write(book: Book): void {
        const target = cloneBook(book);
        this.capture.quietly(() => {
            // sheets the model does not have, and sheets the adapters cannot read (R4A-B4, B5, B6); an id of no sheet in
            // the order goes first: Univer's plugins read the sheets through the order (`getSheets`)
            dropGhostOrder(this.h);
            // the workbook resources (plugin data beside the sheets) the model does not carry: a fresh Univer made from
            // the model has none of them (REQ-AD84, ASM-AD34; R6A-A1)
            dropResources(this.h);
            // the workbook-level settings the engine reads and the model does not carry: the date system and the
            // calculation settings of a fresh workbook, on every replica, the creator's own Univer included (REQ-AD99)
            freshBookSettings(this.h);
            listUnlisted(this.h);
            replaceSheets(this.h, target, sheetsOffModel(this.h, target, true));
            // from what Univer really holds, not from what we believed it held
            const model = readBook(this.h);
            // as one entry: a sheet's merges written once (RW-A1)
            applyAllToUniver(this.h, model, diffBook(model, target));
            // and also where the model reads Univer's raw forms alike (REQ-AD66, REQ-AD68, REQ-AD76); this drops what
            // Univer keeps beyond the sheet sizes as well (R2A-6, REQ-AD61): such entries differ from a fresh sheet
            matchRaw(this.h, target);
            // what that did not bring to the model is replaced whole. The formula plugin rewrites the references to a
            // removed sheet only for Univer's removal command, not for the removal mutation a replacement executes, so
            // no other sheet changes with it and nothing is left to bring back (R5A-B4 M5)
            const off = sheetsOffModel(this.h, target);
            if (off.length) replaceSheets(this.h, target, off);
        });
        const off = sheetsOffModel(this.h, target);
        if (off.length) throw new AdapterError('apply-mismatch', `Univer does not hold the loaded state in sheets ${off.join(', ')}`, { sheets: off });
        const now = replicated(readBook(this.h));
        if (now !== replicated(target)) throw new AdapterError('apply-mismatch', 'Univer does not show the loaded state');
        this.capture.reset(target);
        // and the stable result of the model at the next rest, whatever this Univer held before (REQ-AD122); at once, as
        // `reset` lifted a failure of capture: the end of a run of the model before is kept no longer (`need`, REQ-AD127),
        // whatever throws after this (a host's undo service)
        this.capture.stable.need();
        this.clearUndo?.();
        // what the engine computes for a fresh Univer: a full calculation, whatever Univer's own first calculation did
        // (it fails on an order with an id of no sheet, ASM-AD27) and whatever the steps above wrote (REQ-AD85, R6A-A2)
        this.capture.quietly(() => {
            // the array state of the workbook replaced, by its positions: the full calculation puts every array back (REQ-AD104)
            this.capture.dropArrays();
            this.capture.recalculate();
        });
    }

    digest(): string {
        return digestBook(this.capture.model);
    }

    /**
     * Register a callback for "there may be something to flush" (`Editor.onDirty`). One collaborative Univer per runtime
     * (REQ-AD138): an editor that gave the runtime's place up (its last subscriber gone, its synchronisation stopped)
     * takes it again first, so a session that starts on it (07 REQ-C64) meets `shared-runtime`, and nothing is
     * subscribed, while another editor holds it; the last subscriber gone (a session ends, 07 REQ-C55), it gives it up.
     * Each call is a subscription of its own, the same function given twice included, and its unsubscribe takes that one
     * away, once (REQ-AD147, R14A-B5).
     */
    onDirty(cb: () => void): () => void {
        // an editor that ended has nothing to synchronise: a session's start fails, nothing subscribed (REQ-AD139, 07 REQ-C64)
        this.live();
        const took = takeRuntime(this, this.h, 'start');
        // an editor that gave the place up computes again: a run of the stable result is due (REQ-AD147)
        if (this.parked) {
            this.parked = false;
            this.capture.stable.need();
        }
        // a period of subscriptions begins with the first when there is none (REQ-AD141)
        if (this.listeners.size === 0) this.period = { took: false, since: this.uses };
        if (took) this.period.took = true;
        const period = this.period;
        const entry = { cb };
        this.listeners.add(entry);
        return () => {
            // the place is given up when the last subscriber goes, if a subscription of the period took it or the editor was
            // used since the period began (QA6, REQ-AD141; R15A-B1: asked of the leaving subscriber alone, the place stayed
            // with an editor nobody listened to when another had taken it or the editor was used before this one came): a
            // session whose start failed after its subscription leaves the place as it found it, the attach's included.
            // And then the editor starts no calculation and is settled until it takes the place again (REQ-AD147, R12A-B2):
            // a run due or going on would compute while another editor holds the place
            if (this.listeners.delete(entry) && this.listeners.size === 0 && (period.took || this.uses !== period.since)) {
                freeRuntime(this);
                this.parked = true;
                this.capture.stable.halt();
            }
        };
    }

    /**
     * Subscribe to the edits capture refuses before Univer executes them (REQ-AD79, REQ-AD82): `Editor.onRefused`, which
     * the session uses (07 REQ-C48). Each refusal reaches each subscriber once, a microtask after the fact, as it reaches
     * the `onRefused` option; returns the unsubscribe. A disposed editor reports nothing more, to either.
     */
    onRefused(cb: (refusal: EditRefusal) => void): () => void {
        this.refusedListeners.add(cb);
        return () => {
            this.refusedListeners.delete(cb);
        };
    }

    /**
     * The editor ends (REQ-AD139, `Capture.end`): what was edited and not handed out is settled into the end's `captured`,
     * the session is told (`onDirty`) and meets the end at its next flush; capture stops listening; the runtime's place is
     * free for another editor (REQ-AD138: the end gives it up, or gave it up when the editor ended before). `flush`,
     * `apply`, `load` and `onDirty` throw the end from now on.
     */
    dispose(): void {
        if (editors.get(this.host) === this) editors.delete(this.host);
        this.disposed = true;
        this.capture.dispose();
        this.listeners.clear();
        this.refusedListeners.clear();
    }
}
