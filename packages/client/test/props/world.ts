/**
 * The worlds of the session's property files (`session-*.prop.test.ts`, the `props` project, 09 §3.1): a session `A` of the
 * test, against a real `Hub` over the testkit's in-memory `Net` on a `MemoryStorage` whose appends are recorded (the
 * committed history), driven by a schedule the property generates, with every function of the host's the session calls
 * (the clock, the transport, the editor and what it hands over, the options, every listener) going through one place
 * (`Host.at`) where the property's plan may act: re-enter a public method of the session, close it, throw, throw the
 * RangeError of a host's stack that ran out, deliver a frame at once, cut the connection. A second session `B` (no hooks)
 * makes remote edits. Time is the world's (`Time`): every clock is a fake one, timers fire when the world says so.
 *
 * What the properties check from it:
 * - 08 INV-10, 07 REQ-C81: every edit of A (a cell write carrying a unique mark) is committed exactly once, or reported
 *   discarded exactly once (and not committed), or uncertain exactly once, as each listener of A heard the reports
 *   (`resync`, `stopped`) together with what every close() returned (`accounts`).
 * - 07 REQ-C84, REQ-C78, REQ-C55: after A closed, no event but `stopped`, no call of the host's functions that only a
 *   live session makes, no timer, no registration on the editor, no connection (`afterClosed`, `leftOver`).
 * - 07 REQ-C107: nothing a step without a caller of the host's throws reaches the timer, the transport or the scheduler
 *   (`escaped`).
 * - 07 REQ-C104: the re-entries made inside one call of the host's, one timer, one event of the transport are bounded
 *   (`Host.most`).
 * - 07 §1.2 (`settled`), 08 INV-1: once healed, A is settled and its editor equals the server.
 *
 * Test side only (LIM-130: no reflection or `process` under `packages/*\/src`). White-box access is limited to `inject`
 * (stack-exhaustion: a call of one of the session's own methods throws the RangeError of a host's stack, as the example
 * tests of rounds 18 to 28 inject it) and is said so in the batch record.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { RoomOptions } from '../../../server/src/index';
import type { Clock, EditRefusal, Lost, ResyncInfo, SessionEvents, SessionOptions, WireHandlers } from '../../src/index';
import { digestBook, emptyBook } from '@univer-collab/ot';
import { book } from '../../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../../server/src/index';
import { type Link, Net } from '../../../testkit/src/net';
import { ModelEditor, Session } from '../../src/index';

export const STACK_OUT = 'Maximum call stack size exceeded';
/** the RangeError an engine throws when the host's stack runs out (V8's text) */
export const overflow = (): RangeError => new RangeError(STACK_OUT);
export const isOverflow = (e: unknown): boolean => e instanceof RangeError && e.message.startsWith(STACK_OUT);

/** A's edits carry `mk<n>` (alone, or followed by `:` and padding), B's `pb<n>` */
const MARK = /"(mk\d+)(?::[^"]*)?"/g;
export const marksIn = (x: unknown): string[] => {
    let t: string;
    try {
        t = JSON.stringify(x) ?? '';
    } catch {
        return [];
    }
    return [...t.matchAll(MARK)].map((m) => m[1]!);
};

export const SHEET = 's1';
export const ROWS = 12;
export const COLS = 6;
export const initialBook = (rows = ROWS, cols = COLS): Book => book(1, rows, cols);
export const cellOp = (mark: string, row: number, col: number): Op => ({ t: 'cells.set', sheet: SHEET, cells: { [row]: { [col]: { c: { v: mark, t: 1 } } } } }) as unknown as Op;

// ---- time and clocks -------------------------------------------------------------------------------------------------

/** the world's time; every clock reads it, the world moves it */
export class Time {
    t = 0;
}

interface Timer {
    at: number;
    fn: () => void;
    ms: unknown;
}

/** A fake clock of one session on the world's time, with its calls going through the host (`hook`). */
export class HostClock implements Clock {
    private next = 1;
    readonly timers = new Map<number, Timer>();
    /** every delay asked for (back-off, heartbeat, slices) */
    readonly delays: unknown[] = [];
    /** what a timer's callback threw into the clock (07 REQ-C107: nothing may) */
    readonly escaped: unknown[] = [];
    hook: (site: Site, pos: Pos) => void = () => {};
    constructor(readonly time: Time) {}

    now(): number {
        this.hook('clock.now', 'pre');
        return this.time.t;
    }

    setTimeout(fn: () => void, ms: number): unknown {
        this.hook('clock.setTimeout', 'pre');
        const id = this.next++;
        const d = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0;
        this.timers.set(id, { at: this.time.t + d, fn, ms });
        this.delays.push(ms);
        try {
            this.hook('clock.setTimeout', 'post');
        } catch (e) {
            // armed, and the session never got its handle (the host's code threw on the way back): the host's, which no
            // clearTimeout of the session's can reach (07 REQ-C78 holds for the timers the session knows)
            this.orphans.add(id);
            throw e;
        }
        return id;
    }

    /** timers armed by a setTimeout that threw after arming them (the session never had their handles) */
    readonly orphans = new Set<number>();

    /** the timers the session holds the handles of */
    get held(): number {
        let n = 0;
        for (const id of this.timers.keys()) if (!this.orphans.has(id)) n++;
        return n;
    }

    clearTimeout(handle: unknown): void {
        this.hook('clock.clearTimeout', 'pre');
        this.timers.delete(handle as number);
    }

    /** the earliest due time of a timer of this clock, or Infinity */
    earliest(): number {
        let best = Infinity;
        for (const t of this.timers.values()) if (t.at < best) best = t.at;
        return best;
    }

    /** fire the earliest timer due at or before `until`; false if none */
    fireOne(until: number): boolean {
        let id: number | undefined;
        let best = Infinity;
        for (const [k, t] of this.timers) if (t.at <= until && t.at < best) (best = t.at), (id = k);
        if (id === undefined) return false;
        const t = this.timers.get(id)!;
        this.timers.delete(id);
        if (this.time.t < t.at) this.time.t = t.at;
        try {
            t.fn();
        } catch (e) {
            this.escaped.push(e);
        }
        return true;
    }
}

// ---- the host's functions --------------------------------------------------------------------------------------------

export const SITES = [
    'clock.now', 'clock.setTimeout', 'clock.clearTimeout',
    'connect', 'wire.send', 'wire.close',
    'editor.flush', 'editor.apply', 'editor.load', 'editor.digest', 'editor.onDirty', 'editor.onRefused', 'editor.unsubscribe',
    'op.toJSON', 'array.length', 'failure.captured',
    'schedule', 'token', 'random',
    'on.phase', 'on.resync', 'on.ready', 'on.error', 'on.stopped', 'on.commit', 'on.presence', 'on.refused',
] as const;
/** `any`: every call of the host's code (the n-th call of any of them), listeners included */
export type Site = (typeof SITES)[number] | 'any';
export type Pos = 'pre' | 'post';
export const EVENTS = ['phase', 'resync', 'ready', 'error', 'stopped', 'commit', 'presence', 'refused'] as const;
export type EventName = (typeof EVENTS)[number];

/**
 * What the host does at a call of its function:
 * - close, pump, tick, presence, start, getters: it calls that public method of A (and goes on);
 * - close-throw: close(), then its function throws;
 * - throw: its function throws an Error; stack: the RangeError of a host's stack that ran out;
 * - deliver: the transport hands A the next frame of its connection at once (synchronously, inside the call);
 * - cut: the network breaks A's connection at once;
 * - edit: the user makes an edit (the editor reports it);
 * - fatal: a fatal error frame (NOT_FOUND) reaches A at once, inside the call;
 * - refuse: the editor refuses an edit of the user's and tells the session (04 REQ-AD79), inside the call;
 * - range: its function throws a RangeError that is not the stack's (`Invalid array length`).
 */
export const ACTS = ['close', 'pump', 'tick', 'presence', 'start', 'getters', 'close-throw', 'throw', 'stack', 'deliver', 'cut', 'edit', 'fatal', 'refuse', 'range', 'odd'] as const;

/** what `odd` throws: no Error (07 REQ-C62) */
const ODD: readonly unknown[] = [undefined, null, 'a string', 42, Object.create(null) as unknown, Symbol('odd')];
let odds = 0;
export type Act = (typeof ACTS)[number];

export interface Hook {
    site: Site;
    pos: Pos;
    /** the first call (1-based, counted per site and position) the hook acts at */
    nth: number;
    /** how many calls from `nth` on */
    times: number;
    act: Act;
}

/**
 * Where the host's code may throw within its contract (an Error, or a RangeError that is not the stack's): the editor's
 * methods and what they hand over (04 REQ-AD59, 07 REQ-C62, REQ-C65), its unsubscribe functions (REQ-C55), the transport
 * (REQ-C24), the listeners (REQ-C28), the options (REQ-C66, REQ-C72). The clock is trusted (10 LIM-105): only the host's
 * stack may run out in it, as anywhere.
 */
export const THROWS_OK: ReadonlySet<Site> = new Set<Site>([
    'editor.flush', 'editor.apply', 'editor.load', 'editor.unsubscribe', 'op.toJSON', 'array.length', 'failure.captured',
    'wire.send', 'wire.close', 'connect', 'random', 'token', 'schedule',
    'on.phase', 'on.resync', 'on.ready', 'on.error', 'on.stopped', 'on.commit', 'on.presence', 'on.refused',
]);

/** the functions of a live session only: none is called once A is closed (07 REQ-C84) */
const LIVE_ONLY: ReadonlySet<Site> = new Set<Site>(['clock.now', 'clock.setTimeout', 'connect', 'wire.send', 'editor.apply', 'editor.load', 'editor.digest', 'editor.onDirty', 'editor.onRefused', 'schedule', 'token', 'random']);

// ---- the editor ------------------------------------------------------------------------------------------------------

/**
 * How a failed editor's `captured` is handed out (04 REQ-AD59: sticky until the next load; only appended to, 07 REQ-C65):
 * - plain: one array, the same object every time (it grows with the edits made while failed);
 * - copies: a getter that hands out new copies of the operations every time (R12P-B2);
 * - twice: one array that holds every operation twice in a row ([x, x], R16P-B1: two edits each);
 * - fresh: every flush throws a new failure with the same operation objects (R11P-B2);
 * - unreadable: reading `captured` throws (R10P-B2); bare: no `captured` at all.
 */
export const FAILURES = ['plain', 'copies', 'twice', 'fresh', 'unreadable', 'bare'] as const;
export type FailKind = (typeof FAILURES)[number];

/** what a flush's elements are: plain operations, or wrapped (a `toJSON` of the host's) */
export interface Wrap {
    /** elements wrapped in an object whose `toJSON` (host code) gives the operation */
    toJSON: boolean;
    /** the array is a Proxy whose `length` is read through host code */
    length: boolean;
    /** element index → how many of its `toJSON` calls throw the stack's RangeError first (for each flush, once armed) */
    outs: Map<number, number>;
    /** flushes from this one (1-based count of flushes that hand out something) on are wrapped */
    from: number;
    /** element indexes before which an element that is no operation is put (07 REQ-C69 point 1: not an edit) */
    junk?: number[];
    /**
     * element index → what its `toJSON` always throws (the element is no edit the session can take, 07 REQ-C71): a
     * RangeError that is not the stack's, a subclass of RangeError with the stack's message, a RangeError whose message is
     * no own data property (07 REQ-C71 (1), R20P-B1, R21P-B2)
     */
    bad?: Map<number, 'range' | 'subclass' | 'getter'>;
    /** element index → toJSON throws the stack's RangeError of another realm (a `vm` context) that many times first */
    foreign?: Map<number, number>;
    /** the RangeError of another realm's (set by the test: no `vm` here) */
    realm?: () => unknown;
    /** element index → its `toJSON` works this many times, then throws (07 REQ-C71: the session reads it once, at intake) */
    failAfter?: Map<number, number>;
}

class StackLike extends RangeError {}

const badError = (kind: 'range' | 'subclass' | 'getter'): unknown => {
    if (kind === 'range') return new RangeError('Invalid array length');
    if (kind === 'subclass') return new StackLike(STACK_OUT);
    const e = new RangeError('x');
    Object.defineProperty(e, 'message', { get: () => STACK_OUT });
    return e;
};

/** elements a flush may hold that are no operations */
export const JUNK: readonly unknown[] = [null, 42, 'op', { t: 'cells.set' }, { t: 'no.such.op', sheet: SHEET }, [], { t: 'cells.set', sheet: SHEET, cells: { 0: { 0: { c: { v: 1n } } } } }];

export class HostEditor extends ModelEditor {
    failure: { kind: FailKind; err: object; ops: Op[] } | null = null;
    /** the edits the user made (marks), in order; one under a failure that holds every operation twice counts twice */
    readonly made: string[] = [];
    /** the edits a failure without a readable `captured` holds: the editor broke 04 REQ-AD59, nobody can account for them */
    readonly unowned = new Set<string>();
    /** the edits the host made inside a `load` before it loaded, which the load discarded (04): nobody's */
    readonly dropped = new Set<string>();
    /** 07 REQ-C75: the failures whose `captured` threw when read since the last load began, and the (failure, load) pairs */
    private unreadSeen = new Set<object>();
    unreadPairs = 0;
    /**
     * 10 LIM-182 (2), 07 REQ-C105: the stack's RangeErrors thrown while the session read what one flush (or failure)
     * handed over, counted by the group of edits it handed over (`group`: mark → group, `stackThrows`: group → count).
     * Past RECOPIES (2) the element the stack ran out at is no operation (a live session tells CAPTURE_FAILED once, a
     * closed one nobody): such a group's edits may be lost. `stackEverywhere`: the stack's RangeErrors injected at the
     * session's own methods (white box), which may fall into any copy; counted for every group (an over-count: lenient)
     */
    private readonly groupsOf = new Map<string, Set<number>>();
    private groups = 0;
    private readonly stackThrows = new Map<number, number>();
    stackEverywhere = 0;

    /** what one flush hands over (`what`) is a group: its number */
    grouped(what: unknown): number {
        const g = ++this.groups;
        for (const m of marksIn(what)) {
            const gs = this.groupsOf.get(m) ?? new Set<number>();
            gs.add(g);
            this.groupsOf.set(m, gs);
        }
        return g;
    }

    /** the stack ran out while the session read `what`, of the flush `g` (a group of its own when not given) */
    stackOut(what: unknown, g = this.grouped(what)): void {
        this.stackThrows.set(g, (this.stackThrows.get(g) ?? 0) + 1);
    }

    /** some group of edits went past RECOPIES */
    anyPastRecopies(): boolean {
        if (this.stackEverywhere > 2) return true;
        for (const n of this.stackThrows.values()) if (n + this.stackEverywhere > 2) return true;
        return false;
    }

    /**
     * The editor broke 04 (handed over what is no operation, or what could not be read) or the host's stack ran out where
     * 10 LIM-182 lets edits go: the editor may hold an edit the server never got, which only the digest check finds
     */
    mayDiverge(): boolean {
        return this.unowned.size > 0 || this.junkHanded > 0 || this.anyPastRecopies() || this.stackEverywhere > 0 || this.notifyThrew > 0;
    }

    /** the edit `m` may be lost by 10 LIM-182 (2) */
    pastRecopies(m: string): boolean {
        if (this.stackEverywhere > 2) return true;
        for (const g of this.groupsOf.get(m) ?? []) if ((this.stackThrows.get(g) ?? 0) + this.stackEverywhere > 2) return true;
        return false;
    }
    /** the number of edits made when the editor was last asked to flush, and whether that flush was a final one */
    lastFlush = { at: 0, final: false };
    hook: (site: Site, pos: Pos) => void = () => {};
    wrap: Wrap = { toJSON: false, length: false, outs: new Map(), from: 1 };
    private handing = 0;
    /** flushes that handed elements that are no operations */
    junkHanded = 0;
    /**
     * Final flushes hand over a thenable (that rejects) instead of the list (`result`) or in it (`element`), from the
     * `from`-th final flush on (07 REQ-C69, 05 REQ-P57, REQ-P60); `note` hears what happens, in order
     */
    thenables: { kind: 'none' | 'result' | 'element'; from: number } = { kind: 'none', from: 1 };
    private finals = 0;
    note: (what: string) => void = () => {};
    /** a flush handed elements that are no operations (the world notes whether the session must tell it) */
    onJunk: () => void = () => {};
    private refusedCb: ((r: EditRefusal) => void) | null = null;
    /** the unsubscribe functions throw (after they unregistered: 07 REQ-C55) */
    offThrows = false;
    /**
     * An editor that breaks 04 REQ-AD14 at `onDirty`: it throws after it registered, or gives no unsubscribe function
     * (07 REQ-C84, R17P-B4: the closed session ignores what it calls back)
     */
    dirty: 'ok' | 'throw-after' | 'no-off' = 'ok';
    /** registrations made and not yet released */
    live = 0;

    constructor() {
        super(emptyBook());
    }

    /** a user's edit of a cell, marked; false when the editor refused it (never, for a cell inside the sheet) */
    edit(mark: string, row: number, col: number): boolean {
        return this.editOp(mark, cellOp(mark, row % ROWS, col % COLS));
    }

    /** a user's edit that is `op` (which carries `mark`); false when the editor refused it */
    editOp(mark: string, op: Op): boolean {
        if (this.failure) {
            // what the editor cannot hand over any more is what its failure captured (04 REQ-AD59): appended (all it
            // holds: an edit the host made inside this one's notification is held with it)
            const failure = this.failure;
            const why = this.noting(() => this.local(op));
            if (why !== null) return false;
            failure.ops.push(...this.flushRaw());
            this.owe(failure.kind, mark);
            return true;
        }
        const ok = this.noting(() => this.local(op)) === null;
        if (ok) this.made.push(mark);
        return ok;
    }

    /**
     * The editor's edit, whose notification (the session's `onDirty` callback) may throw the host's stack's RangeError
     * into it (07 REQ-C107 keeps it from timers, the transport and the scheduler, not from the editor's own callback):
     * the edit happened and is held; the user's call gets the RangeError, which the world records and goes on
     */
    private noting(f: () => string | null): string | null {
        try {
            return f();
        } catch (e) {
            if (!isOverflow(e)) throw e;
            this.notifyThrew++;
            return null;
        }
    }

    /** how often the stack's RangeError came out of the session's `onDirty` callback into the editor's edit */
    notifyThrew = 0;

    /** what ModelEditor holds unflushed, taken */
    private flushRaw(): Op[] {
        return ModelEditor.prototype.flush.call(this);
    }

    /** a mark that is in a failure of `kind` */
    private owe(kind: FailKind, mark: string): void {
        this.made.push(mark);
        if (kind === 'twice') this.made.push(mark);
        if (kind === 'unreadable' || kind === 'bare') this.unowned.add(mark);
    }

    fail(kind: FailKind): void {
        if (this.failure) return;
        const ops = this.flushRaw();
        // the edits it holds are now in the failure: counted again as a failure of their kind
        for (const m of marksIn(ops)) {
            const i = this.made.lastIndexOf(m);
            if (i >= 0) this.made.splice(i, 1);
            this.owe(kind, m);
        }
        const f: { kind: FailKind; err: object; ops: Op[] } = { kind, err: {}, ops };
        f.err = this.failureObject(f);
        this.failure = f;
        // it says so, as an editor with something to hand over does
        for (const l of [...(this as unknown as { listeners: Set<() => void> }).listeners]) this.noting(() => (l(), null));
    }

    /**
     * A read of what the editor handed over (`what`) through the host's code `f`: when it throws (not the stack's), what
     * it holds cannot be taken in, and is no edit of the session's (07 REQ-C69, REQ-C71; 08 INV-10)
     */
    private reading(what: unknown, f: () => void, stackToo = false, g?: number): void {
        try {
            f();
        } catch (e) {
            if (!isOverflow(e) || stackToo) for (const m of marksIn(what)) this.unowned.add(m);
            else this.stackOut(what, g);
            throw e;
        }
    }

    private failureObject(f: { kind: FailKind; ops: Op[] }): object {
        const err = new Error('the editor could not capture (the property)');
        // 10 LIM-182 (2): the stack running out in the `captured` getter is that getter throwing (read in `attempt`, which
        // cannot tell the two apart): what it holds is unread, nobody's
        // 07 REQ-C75: a read of `captured` that throws (an unreadable one, or the host's code in the getter) may be told once
        // for each load it is made before
        const unread = () => {
            if (!this.unreadSeen.has(err)) {
                this.unreadSeen.add(err);
                this.unreadPairs++;
            }
        };
        const hook = (site: Site, pos: Pos) => {
            try {
                this.reading(f.ops, () => this.hook(site, pos), true);
            } catch (e) {
                unread();
                throw e;
            }
        };
        switch (f.kind) {
            case 'plain':
                Object.defineProperty(err, 'captured', { get: () => (hook('failure.captured', 'pre'), f.ops), enumerable: true });
                break;
            case 'copies':
                Object.defineProperty(err, 'captured', { get: () => (hook('failure.captured', 'pre'), f.ops.map((o) => JSON.parse(JSON.stringify(o)) as Op)), enumerable: true });
                break;
            case 'twice':
                Object.defineProperty(err, 'captured', { get: () => (hook('failure.captured', 'pre'), f.ops.flatMap((o) => [o, o])), enumerable: true });
                break;
            case 'fresh':
                Object.defineProperty(err, 'captured', { get: () => (hook('failure.captured', 'pre'), f.ops), enumerable: true });
                break;
            case 'unreadable':
                Object.defineProperty(err, 'captured', {
                    get: () => {
                        hook('failure.captured', 'pre');
                        unread();
                        throw new Error('captured cannot be read');
                    },
                });
                break;
            case 'bare':
                break;
        }
        return err;
    }

    override flush(final?: boolean): Op[] {
        this.lastFlush = { at: this.made.length, final: final === true };
        try {
            this.hook('editor.flush', 'pre');
        } catch (e) {
            // a flush that fails without `captured` loses what the editor held (04 REQ-AD59 not kept): nobody's; the host's
            // stack running out at the call leaves it in the editor (07 REQ-C89)
            // (failed, the same throw hides the failure's `captured`: a load before the next flush clears it, unread)
            if (!isOverflow(e)) for (const m of marksIn([...this.pendingOps(), ...(this.failure?.ops ?? [])])) this.unowned.add(m);
            throw e;
        }
        if (this.failure) {
            const f = this.failure;
            if (f.kind === 'fresh') throw this.failureObject(f);
            throw f.err;
        }
        let out = this.flushRaw();
        if (final === true && this.thenables.kind !== 'none' && ++this.finals >= this.thenables.from) {
            const id = this.finals;
            const thenable = { then: (_ok: unknown, no?: (e: unknown) => void) => {
                this.note(`then ${id}`);
                no?.(new Error('a thenable the editor handed over (the property)'));
            } };
            this.note(`handed ${id}`);
            if (this.thenables.kind === 'result') {
                // no list at all: what the editor held is lost with it (nobody's)
                for (const m of marksIn(out)) this.unowned.add(m);
                return thenable as unknown as Op[];
            }
            out = [...out, thenable as unknown as Op];
        }
        try {
            this.hook('editor.flush', 'post');
        } catch (e) {
            // the same after it took them: thrown away by a plain throw; back in the editor when the stack ran out
            if (isOverflow(e)) this.pendingOps().unshift(...out);
            else for (const m of marksIn(out)) this.unowned.add(m);
            throw e;
        }
        if (out.length === 0) return out;
        this.handing++;
        if (this.handing < this.wrap.from) return out;
        const junk = this.wrap.junk ?? [];
        if (junk.length) {
            const mixed: unknown[] = [];
            for (const [i, op] of out.entries()) {
                for (const [j, at] of junk.entries()) if (at === i) mixed.push(JUNK[j % JUNK.length]);
                mixed.push(op);
            }
            for (const [j, at] of junk.entries()) if (at >= out.length) mixed.push(JUNK[j % JUNK.length]);
            out = mixed as Op[];
            this.junkHanded++;
            this.onJunk();
        }
        if (!this.wrap.toJSON && !this.wrap.length) return out;
        const g = this.grouped(out);
        const hook = this.hook;
        const outs = new Map(this.wrap.outs);
        const foreign = new Map(this.wrap.foreign ?? []);
        const failAfter = new Map(this.wrap.failAfter ?? []);
        const bad = this.wrap.bad ?? new Map<number, 'range' | 'subclass' | 'getter'>();
        for (const [i, op] of out.entries()) if (bad.has(i)) for (const m of marksIn(op)) this.unowned.add(m);
        const els: unknown[] = this.wrap.toJSON
            ? out.map((op, i) => ({
                  toJSON: () => {
                      this.reading(op, () => hook('op.toJSON', 'pre'), false, g);
                      const b = bad.get(i);
                      if (b !== undefined) throw badError(b);
                      const f = foreign.get(i) ?? 0;
                      if (f > 0 && this.wrap.realm) {
                          foreign.set(i, f - 1);
                          this.stackOut(op, g);
                          throw this.wrap.realm();
                      }
                      const left = outs.get(i) ?? 0;
                      if (left > 0) {
                          outs.set(i, left - 1);
                          this.stackOut(op, g);
                          throw overflow();
                      }
                      const works = failAfter.get(i);
                      if (works !== undefined) {
                          if (works <= 0) throw new Error('this element cannot be read any more (the property)');
                          failAfter.set(i, works - 1);
                      }
                      return op;
                  },
              }))
            : out;
        if (!this.wrap.length) return els as Op[];
        const reading = (f: () => void) => this.reading(out, f, false, g);
        return new Proxy(els, {
            get(t, k, r) {
                if (k === 'length') reading(() => hook('array.length', 'pre'));
                return Reflect.get(t, k, r) as unknown;
            },
        }) as unknown as Op[];
    }

    override apply(ops: readonly Op[]): void {
        this.hook('editor.apply', 'pre');
        if (this.failure) throw this.failure.kind === 'fresh' ? this.failureObject(this.failure) : this.failure.err;
        super.apply(ops);
        this.hook('editor.apply', 'post');
    }

    override load(b: Book): void {
        this.note('load');
        // counted afresh from the beginning of the load (a read inside it counts as after it: the most it may tell)
        this.unreadSeen = new Set();
        const from = this.made.length;
        this.hook('editor.load', 'pre');
        // 04 (`load` discards what the editor holds): an edit the host made inside this load, before it loads, was made after
        // the session's final flush (07: the welcome flushes with `final`, then loads) and is lost by the editor; the
        // session never saw it: nobody's
        const held = new Set(marksIn([...this.pendingOps(), ...(this.failure?.ops ?? [])]));
        for (const m of this.made.slice(from)) if (held.has(m)) this.dropped.add(m);
        this.failure = null;
        super.load(b);
        this.hook('editor.load', 'post');
    }

    override digest(): string {
        this.hook('editor.digest', 'pre');
        return super.digest();
    }

    private pendingOps(): Op[] {
        return (this as unknown as { pending: Op[] }).pending;
    }

    /** how many edits it holds that no flush handed over yet */
    holding(): number {
        return this.pendingOps().length;
    }

    /** the digest of what it shows, without the host's hook */
    shown(): string {
        return digestBook(this.book);
    }

    override onDirty(cb: () => void): () => void {
        this.hook('editor.onDirty', 'pre');
        const off = super.onDirty(cb);
        if (this.dirty === 'throw-after') throw new Error('onDirty threw after it registered (the property)');
        if (this.dirty === 'no-off') return undefined as unknown as () => void;
        return this.held(off);
    }

    onRefused(cb: (r: EditRefusal) => void): () => void {
        this.hook('editor.onRefused', 'pre');
        this.refusedCb = cb;
        return this.held(() => {
            if (this.refusedCb === cb) this.refusedCb = null;
        });
    }

    /** the editor refuses an edit of the user's (04 REQ-AD79) and tells the session */
    refuse(): void {
        this.refusedCb?.({ reason: 'too many rows (the property)', mutation: 'property.refused', sheet: SHEET });
    }

    private held(off: () => void): () => void {
        this.live++;
        let done = false;
        return () => {
            // called: released, as far as the session goes (an unsubscribe that throws is the editor's)
            if (!done) {
                done = true;
                this.live--;
            }
            this.hook('editor.unsubscribe', 'pre');
            off();
            if (this.offThrows) throw new Error('the unsubscribe function threw (the property)');
        };
    }
}

// ---- the storage -----------------------------------------------------------------------------------------------------

/** a MemoryStorage whose appends are recorded: the committed history, whatever the room keeps in memory */
export class RecordedStorage extends MemoryStorage {
    readonly log: Entry[] = [];
    override async append(unit: string, entry: Entry): Promise<void> {
        await super.append(unit, entry);
        this.log.push(JSON.parse(JSON.stringify(entry)) as Entry);
    }
}

// ---- the world -------------------------------------------------------------------------------------------------------

export type ScheduleKind = 'deferred' | 'sync' | 'never';

export interface WorldOptions {
    hooks?: Hook[];
    schedule?: ScheduleKind;
    limits?: SessionOptions['limits'];
    backoff?: SessionOptions['backoff'];
    room?: RoomOptions;
    /** the token is a function of the host's (goes through `token`) */
    tokenFn?: boolean;
    /** a second session that makes remote edits */
    peer?: boolean;
    /** the most re-entries the host makes within one entry before it stops (so that a call that never returns ends) */
    guard?: number;
    /** the most re-entries in one world: past it the host's code stops re-entering (an endless conversation of bounded entries) */
    worldCap?: number;
    /** A's key (a shared one: two sessions with it) */
    key?: string;
    /** what the client wrote before it closed a connection still reaches the server (TCP; `Net.lagCloses`) */
    lag?: boolean;
    /** how the editor hands its flushes over */
    wrap?: Partial<Wrap>;
    offThrows?: boolean;
    dirty?: 'ok' | 'throw-after' | 'no-off';
    /** a catch-up gives the thread back after every entry (07 REQ-C39) */
    slices?: boolean;
    /** the size of the document's one sheet (default ROWS × COLS) */
    size?: [number, number];
    /** what A's `random` option answers (default 0.5) */
    random?: () => unknown;
    /** the options object A is made with, as the host hands it over (getters, say) */
    optionsHook?: (o: SessionOptions) => SessionOptions;
    /** B's key (A's: two sessions with one key, 07 REQ-C18) and where each numbers its changesets from */
    peerKey?: string;
    firstSeqs?: [number, number];
    /** the session's own methods whose calls throw the stack's RangeError (`inject`) */
    inject?: { method: string; nth: number; times: number }[];
    /** which of A's two listeners of each event runs the `on.<event>` hooks (default the first; the second is the last) */
    actor?: 0 | 1;
    /** A's editor shows the server's first document before A's first welcome (so the user can edit before the first load) */
    seeded?: boolean;
}

export interface Observation {
    kind: 'event' | 'call';
    name: string;
    detail?: string;
    closed: boolean;
    /** inside a close() the host itself called */
    inClose: boolean;
}

interface View {
    resyncs: ResyncInfo[];
    stopped: (Lost & { code: string })[];
}

export class World {
    readonly time = new Time();
    readonly storage = new RecordedStorage();
    readonly clockA: HostClock;
    readonly clockB: HostClock;
    readonly hub: Hub;
    readonly net: Net;
    readonly editor = new HostEditor();
    readonly session: Session;
    peer: { session: Session; editor: ModelEditor; n: number } | null = null;
    readonly hooks: Hook[];
    /** no more hooks act (the world heals) */
    calm = false;
    private readonly counts = new Map<string, number>();
    /** the re-entries of the host within the current entry, the most of any entry, and whether the guard stopped one */
    private entryActs = 0;
    private actsTotal = 0;
    /** what the editor noted of thenables it handed over and of its loads, with the outermost entry each was in */
    readonly thenLog: { what: string; entry: number }[] = [];
    /** the number of the outermost entry into A (each call of the host's, timer, transport event) */
    entrySeq = 0;
    /** editor.apply calls, by the outermost entry they happened in */
    readonly appliesIn = new Map<number, number>();
    most = 0;
    mostAt = '';
    guarded = false;
    private readonly guard: number;
    private entryName = '';
    private entryDepth = 0;
    /** what each of A's two listeners heard (the first may act: `on.<event>` hooks) */
    readonly views: [View, View] = [{ resyncs: [], stopped: [] }, { resyncs: [], stopped: [] }];
    /** what every close() returned (the host's own and those its hooks made) */
    readonly returned: Lost[] = [];
    /** what the host's calls of A's public methods threw */
    readonly threw: unknown[] = [];
    /** what close() threw (07 REQ-C55, REQ-C85: only the host's stack's RangeError may come out of it) */
    readonly closeThrew: unknown[] = [];
    /** what reached the transport's handlers, the scheduler, a timer, from a step of A (07 REQ-C107) */
    readonly escaped: string[] = [];
    readonly observations: Observation[] = [];
    readonly errors: { code: string; msg: string; fatal: boolean }[] = [];
    readonly resyncReasons: string[] = [];
    /** flushes of an open A that handed what is no operation, not yet told (`untold`) */
    junkOwed = 0;
    readonly untoldProblems: string[] = [];
    readonly resyncDetails: unknown[] = [];
    readonly tasks: (() => void)[] = [];
    /** the marks of every changeset A handed to its transport, by seq; the seqs the server (or the property) rejected */
    readonly submitted = new Map<number, string[]>();
    readonly rejected = new Set<number>();
    private closing = 0;
    private marks = 0;
    private presences = 0;
    /** the last presence state A took (setPresence returned), or undefined: none set */
    lastPresence: { p: number } | null | undefined = undefined;
    /** promises of frames delivered at once, inside a host's call */
    private readonly inflight: Promise<unknown>[] = [];
    readonly opts: WorldOptions;

    constructor(opts: WorldOptions = {}) {
        this.opts = opts;
        this.hooks = opts.hooks ?? [];
        this.guard = opts.guard ?? 400;
        this.clockA = new HostClock(this.time);
        this.clockB = new HostClock(this.time);
        const initial = initialBook(...(opts.size ?? [ROWS, COLS]));
        this.hub = this.newHub(initial);
        // the base class's load: before A exists, no hook and no listener hears it (cloned, as every load is)
        if (opts.seeded) ModelEditor.prototype.load.call(this.editor, initial);
        // 07 REQ-C71: what an open session's flush hands over that is no operation is told (CAPTURE_FAILED)
        this.editor.onJunk = () => {
            if (this.session.phase !== 'closed') this.junkOwed++;
        };
        this.net = new Net(this.hub);
        if (opts.lag) this.net.lagCloses = () => true;
        this.editor.note = (what) => void this.thenLog.push({ what, entry: this.entrySeq });
        if (opts.wrap) this.editor.wrap = { ...this.editor.wrap, ...opts.wrap };
        this.editor.offThrows = opts.offThrows ?? false;
        this.editor.dirty = opts.dirty ?? 'ok';
        const at = (site: Site, pos: Pos): void => this.at(site, pos);
        this.clockA.hook = at;
        this.editor.hook = at;
        const connector = this.net.connector('A');
        const connect = (h: WireHandlers) => {
            this.at('connect', 'pre');
            const wrapped: WireHandlers = {
                open: () => this.handler('open', () => h.open()),
                message: (raw) => this.handler('message', () => {
                    this.got(raw, link);
                    h.message(raw);
                }),
                close: () => this.handler('close', () => h.close()),
            };
            const w = connector(wrapped);
            const link = this.net.links.at(-1)!;
            this.helloOpen = 0;
            try {
                this.at('connect', 'post');
            } catch (e) {
                // a connect that throws after it made its connection never handed it over: the transport's to close
                this.closeAsked.add(link);
                throw e;
            }
            return {
                send: (raw: string) => {
                    const open = this.session?.phase !== 'closed';
                    try {
                        this.at('wire.send', 'pre');
                    } catch (e) {
                        // 07 REQ-C24 (R15P-B2): a stop inside the send (a close() of the host's in it) reports the changeset
                        // being sent as the session sees it then: handed over (uncertain), whatever the send does after
                        if (open && (this.session.phase as string) === 'closed') this.sentInStop(raw);
                        throw e;
                    }
                    this.sent(raw, link);
                    w.send(raw);
                    this.at('wire.send', 'post');
                },
                close: () => {
                    this.closeAsked.add(link);
                    this.at('wire.close', 'pre');
                    w.close();
                    this.at('wire.close', 'post');
                },
            };
        };
        const kind = opts.schedule ?? 'deferred';
        const schedule = (fn: () => void): void => {
            this.at('schedule', 'pre');
            const run = () => {
                try {
                    fn();
                } catch (e) {
                    this.escaped.push(`schedule: ${String(e)}`);
                }
            };
            if (kind === 'sync') run();
            else if (kind === 'deferred') this.tasks.push(run);
        };
        let keys = 0;
        const options: SessionOptions = {
            unit: 'doc',
            editor: this.editor,
            connect,
            clock: this.clockA,
            schedule,
            random: () => {
                this.at('random', 'pre');
                return (opts.random ? opts.random() : 0.5) as number;
            },
            newKey: () => (keys++ === 0 ? (opts.key ?? 'A') : `${opts.key ?? 'A'}.${keys}`),
            firstSeq: () => opts.firstSeqs?.[0] ?? 0,
            ...(opts.tokenFn ? { token: () => (this.at('token', 'pre'), 'tok') } : {}),
            ...(opts.limits || opts.slices ? { limits: { ...(opts.slices ? { CATCHUP_SLICE_WORK: 1, CATCHUP_SLICE_MS: 0 } : {}), ...opts.limits } } : {}),
            ...(opts.backoff ? { backoff: opts.backoff } : {}),
        };
        this.session = new Session(opts.optionsHook ? opts.optionsHook(options) : options);
        for (const i of opts.inject ?? []) inject(this.session, i.method, i.nth, i.times, () => this.editor.stackEverywhere++);
        for (const ev of EVENTS) {
            this.session.on(ev, ((...a: unknown[]) => this.heard(0, ev, a)) as SessionEvents[typeof ev]);
            this.session.on(ev, ((...a: unknown[]) => this.heard(1, ev, a)) as SessionEvents[typeof ev]);
        }
        if (opts.peer) {
            const editor = new ModelEditor(emptyBook());
            let bKeys = 0;
            const bKey = opts.peerKey ?? 'B';
            const session = new Session({ unit: 'doc', editor, connect: this.net.connector('B'), clock: this.clockB, schedule: () => {}, random: () => 0.5, newKey: () => (bKeys++ === 0 ? bKey : `${bKey}.b${bKeys}`), firstSeq: () => opts.firstSeqs?.[1] ?? 0 });
            this.peer = { session, editor, n: 0 };
        }
    }

    private newHub(initial: Book): Hub {
        return new Hub({ anonymousWriters: true, storage: this.storage, create: () => initial, room: { clientId: (key) => key, ...this.opts.room }, now: () => this.time.t });
    }

    /** hellos A sent on its current connection that no welcome answered yet; phase-table problems seen */
    private helloOpen = 0;
    readonly phaseProblems: string[] = [];
    /** the connection A was on when its last listener heard each resync (the one the snapshot welcome came on) */
    readonly resyncLinks: (Link | undefined)[] = [];
    /** the links each changeset (seq) was handed to, and the error frames each link brought */
    readonly submitLinks = new Map<number, Set<Link>>();
    readonly errorOn = new WeakMap<Link, string[]>();
    /** the values that are no Error the host threw ('odd'), where */
    readonly oddThrown: { site: Site; v: unknown }[] = [];
    /** A's links that were closed when the host's current outermost entry into A began */
    private deadAtEntry = new Set<Link>();

    /** the connections A asked its transport to close (a transport whose close throws may leave one open: its own fault) */
    private readonly closeAsked = new WeakSet<Link>();

    /** the presence frames A sent: when, on which connection, the text */
    readonly presenceSent: { t: number; link: Link; raw: string }[] = [];

    private sentInStop(raw: string): void {
        try {
            const m = JSON.parse(raw) as { type?: string; seq?: number; ops?: unknown };
            if (m.type === 'submit' && typeof m.seq === 'number') this.submitted.set(m.seq, [...(this.submitted.get(m.seq) ?? []), ...marksIn(m.ops)]);
        } catch {
            // not a frame of ours to read
        }
    }

    private sent(raw: unknown, link: Link): void {
        if (typeof raw === 'string' && raw.startsWith('{"type":"presence"')) this.presenceSent.push({ t: this.time.t, link, raw });
        try {
            const m = JSON.parse(String(raw)) as { type?: string; seq?: number; ops?: unknown };
            if (m.type === 'hello') this.helloOpen++;
            if (m.type === 'submit' && typeof m.seq === 'number') {
                this.submitted.set(m.seq, [...(this.submitted.get(m.seq) ?? []), ...marksIn(m.ops)]);
                this.submitLinks.set(m.seq, new Set([...(this.submitLinks.get(m.seq) ?? []), link]));
            }
        } catch {
            // not a frame of ours to read
        }
    }

    private got(raw: unknown, link?: Link): void {
        try {
            const m = JSON.parse(String(raw)) as { type?: string; seq?: number; code?: string };
            if (m.type === 'error' && link) this.errorOn.set(link, [...(this.errorOn.get(link) ?? []), String(m.code)]);
            // a reject the session reads (live, no hello unanswered: 07 REQ-C9 ignores the frames of an abandoned conversation)
            if (m.type === 'reject' && typeof m.seq === 'number' && this.session.phase === 'live' && this.helloOpen === 0) this.rejected.add(m.seq);
            if (m.type === 'welcome' && this.helloOpen > 0) this.helloOpen--;
        } catch {
            // not a frame of ours to read
        }
    }

    /** the next ack on its way to A carries a hash that is not the history's (the server committed it differently) */
    tamperAck(): void {
        const link = this.linkA();
        if (!link) return;
        const i = link.down.findIndex((d) => d.kind === 'frame' && d.raw.startsWith('{"type":"ack"'));
        if (i < 0) return;
        const d = link.down[i] as { kind: 'frame'; raw: string };
        const m = JSON.parse(d.raw) as { h: string };
        link.down[i] = { kind: 'frame', raw: JSON.stringify({ ...m, h: `x${m.h.slice(1)}` }) };
    }

    /** the network delivers again the last ack or reject A received (a stray answer for a changeset already settled) */
    async dup(): Promise<void> {
        const link = this.linkA();
        const last = link?.seen.down.filter((raw) => /^\{"type":"(ack|reject)"/.test(raw)).at(-1);
        if (last !== undefined) await this.frame(last);
    }

    /**
     * The network loses A's oldest submit on its way and the property answers it with a reject of `code` (the server
     * never saw it: it is in no history), as the server's reject of a changeset it cannot take.
     */
    async reject(code: string): Promise<void> {
        const link = this.linkA();
        if (!link) return;
        const i = link.up.findIndex((raw) => /^\{"type":"submit"/.test(raw));
        if (i < 0) return;
        const m = JSON.parse(link.up[i]!) as { seq: number };
        link.up.splice(i, 1);
        await this.frame(JSON.stringify({ type: 'reject', seq: m.seq, code, msg: 'refused (the property)' }));
    }

    // ---- observations --------------------------------------------------------------------------------------------

    /** how often the host's code threw the stack's RangeError (`stack` hooks) */
    stackActs = 0;

    /** a host's close() returned or threw: the session is stopped from then on (07 REQ-C84, R22P-QB1) */
    closeCalled = false;

    private observe(kind: 'event' | 'call', name: string, detail?: string): void {
        const closed = this.session !== undefined && (this.session.phase === 'closed' || (this.closeCalled && this.closing === 0 && !this.stopUnfinished));
        this.observations.push({ kind, name, detail, closed, inClose: this.closing > 0 });
    }

    /** the `resync` being emitted began on a session that was not closed (07 REQ-C84, round 17: all its listeners hear it) */
    private resyncOpen = false;

    private heard(which: 0 | 1, ev: EventName, a: unknown[]): void {
        const v = this.views[which];
        if (which === 0 && ev === 'resync') this.resyncOpen = this.session.phase !== 'closed' && !(this.closeCalled && this.closing === 0 && !this.stopUnfinished);
        if (ev === 'resync') v.resyncs.push(a[0] as ResyncInfo);
        if (ev === 'resync' && which === 1) this.resyncLinks.push(this.net.links.filter((l) => l.name === 'A').at(-1));
        if (ev === 'stopped') v.stopped.push(a[0] as Lost & { code: string });
        // 07 §4 (the phase table), REQ-C68: live only once the last hello sent on the connection was answered
        if (which === 1 && ev === 'phase' && a[0] === 'live' && this.helloOpen > 0) this.phaseProblems.push(`live with ${this.helloOpen} hello(s) unanswered`);
        // 07 §4 (R2P-16): live only on an open connection. A link is closed only where the client knows it (it closed the
        // link, or was told it closed); told from inside one of its own steps, the session hears it after the step (07
        // REQ-C68): so a link closed before the host's current entry into A began, or one A itself closed
        const last = this.net.links.filter((l) => l.name === 'A').at(-1);
        if (which === 1 && ev === 'phase' && a[0] === 'live' && last && (this.deadAtEntry.has(last) || this.closeAsked.has(last))) this.phaseProblems.push(`live on a connection ${this.closeAsked.has(last) ? 'it closed itself' : 'that was closed before this entry into the session'}`);
        // 07 REQ-C9: the frames of a conversation the session abandoned (a hello for a snapshot is on its way) are ignored
        if (which === 1 && ev === 'commit' && this.session.phase === 'resyncing') this.phaseProblems.push('a commit applied while resyncing');
        if (which === 1 && ev === 'error' && (a[0] as { code: string }).code === 'CAPTURE_FAILED') this.junkOwed = 0;
        if (which === 1 && ev === 'phase' && a[0] === 'closed' && this.junkOwed > 0) {
            // REQ-C84 (R16P-QB7): told before `closed`, by the stop
            this.untoldProblems.push(`closed with ${this.junkOwed} flush(es) that handed what is no operation not told`);
            this.junkOwed = 0;
        }
        if (which === 1) {
            this.observe('event', ev, ev === 'resync' ? (this.resyncOpen ? 'emitted open' : undefined) : ev === 'phase' ? String(a[0]) : ev === 'error' ? `${(a[0] as { code: string }).code}${(a[0] as { fatal: boolean }).fatal ? ' fatal' : ''}` : ev === 'stopped' ? (a[0] as { code: string }).code : undefined);
            if (ev === 'error') this.errors.push(a[0] as { code: string; msg: string; fatal: boolean });
            if (ev === 'resync') {
                this.resyncReasons.push((a[0] as ResyncInfo).reason);
                if ('detail' in (a[0] as object)) this.resyncDetails.push((a[0] as ResyncInfo).detail);
            }
        }
        if (which === (this.opts.actor ?? 0)) this.at(`on.${ev}`, 'pre');
    }

    // ---- the host --------------------------------------------------------------------------------------------------

    /** a call of a function of the host's, at its beginning or end: the plan may act */
    at(site: Site, pos: Pos): void {
        if (!site.startsWith('on.')) this.observe('call', site, pos);
        if (site === 'editor.apply' && pos === 'pre') this.appliesIn.set(this.entrySeq, (this.appliesIn.get(this.entrySeq) ?? 0) + 1);
        if (this.calm) return;
        const k = `${site}:${pos}`;
        const n = (this.counts.get(k) ?? 0) + 1;
        this.counts.set(k, n);
        const any = (this.counts.get('any') ?? 0) + 1;
        this.counts.set('any', any);
        for (const h of this.hooks) {
            if (h.site === 'any') {
                if (any < h.nth || any >= h.nth + h.times) continue;
            } else if (h.site !== site || h.pos !== pos || n < h.nth || n >= h.nth + h.times) continue;
            this.act(h.act, site, pos);
        }
    }

    private act(act: Act, site: Site, pos?: Pos): void {
        // 07 §1.1: a `send` that throws has handed nothing over, so it throws before it hands the frame over, never after
        if ((act === 'throw' || act === 'close-throw' || act === 'range' || act === 'odd') && (!THROWS_OK.has(site) || (site === 'wire.send' && pos === 'post'))) return;
        // a host that makes an endless conversation of bounded entries (07 REQ-C104's note) is cut, not failed
        if (++this.actsTotal > (this.opts.worldCap ?? Infinity)) return;
        if (this.entryDepth > 0 && ++this.entryActs > this.guard) {
            this.guarded = true;
            return;
        }
        const s = this.session;
        switch (act) {
            case 'close':
                this.callClose();
                return;
            case 'close-throw':
                this.callClose();
                throw new Error(`the host's ${site} threw after close()`);
            case 'pump':
                return this.call(() => s.pump());
            case 'tick':
                return this.call(() => s.tick());
            case 'presence':
                return this.setPresence();
            case 'start':
                return this.call(() => s.start());
            case 'getters':
                return void [s.phase, s.role, s.user, s.caps, s.revision, s.settled, s.peers, s.stats, s.clientId];
            case 'throw':
                throw new Error(`the host's ${site} threw`);
            case 'stack':
                this.stackActs++;
                throw overflow();
            case 'deliver': {
                const link = this.linkA();
                if (link) this.inflight.push(this.net.stepDown(link));
                return;
            }
            case 'cut': {
                const link = this.linkA();
                if (link) this.inflight.push(this.net.cut(link));
                return;
            }
            case 'edit':
                if (s.phase !== 'closed') this.edit();
                return;
            case 'fatal': {
                const link = this.linkA();
                if (link?.alive) link.handlers.message(JSON.stringify({ type: 'error', code: 'NOT_FOUND', msg: 'the document is gone (the property)', fatal: true }));
                return;
            }
            case 'refuse':
                this.editor.refuse();
                return;
            case 'range':
                throw new RangeError('Invalid array length');
            case 'odd': {
                const v = ODD[odds++ % ODD.length];
                this.oddThrown.push({ site, v });
                throw v;
            }
        }
    }

    /** the host sets a new presence state of A's (null every fifth time) */
    setPresence(clear = false): void {
        const n = ++this.presences;
        const state = clear || n % 5 === 0 ? null : { p: n };
        // taken before the call: a state the host's code sets inside it (the transport's send of this one) comes after it
        const before = this.lastPresence;
        this.lastPresence = state;
        try {
            this.session.setPresence(state);
        } catch (e) {
            if (this.lastPresence === state) this.lastPresence = before;
            this.threw.push(e);
        }
    }

    private call(f: () => void): void {
        try {
            f();
        } catch (e) {
            this.threw.push(e);
        }
    }

    /** the host calls close() and keeps what it returns */
    callClose(): void {
        this.closing++;
        try {
            this.returned.push(this.session.close());
        } catch (e) {
            this.threw.push(e);
            this.closeThrew.push(e);
            // 10 LIM-182 (1), 07 REQ-C55 (R18P-B2): a close() the host's stack ran out in before its stop was done (the
            // session not `closed` yet) leaves the stop to the end of this step or the next one
            if (isOverflow(e) && this.session.phase !== 'closed') this.stopUnfinished = true;
        } finally {
            this.closing--;
            this.closeCalled = true;
        }
    }

    /** a close() threw the stack's RangeError before the session was `closed`: closed only once it is (10 LIM-182) */
    stopUnfinished = false;

    /** a call into A from outside it (the test, a timer, the transport): the re-entries made inside it are counted */
    entry<T>(name: string, f: () => T): T {
        if (this.entryDepth === 0) {
            this.deadAtEntry = new Set(this.net.links.filter((l) => l.name === 'A' && !l.alive));
            this.entryActs = 0;
            this.entryName = name;
            this.entrySeq++;
        }
        this.entryDepth++;
        try {
            return f();
        } finally {
            this.entryDepth--;
            if (this.entryDepth === 0 && this.entryActs > this.most) {
                this.most = this.entryActs;
                this.mostAt = this.entryName;
            }
        }
    }

    private handler(what: string, f: () => void): void {
        this.entry(`transport.${what}`, () => {
            try {
                f();
            } catch (e) {
                this.escaped.push(`transport ${what}: ${String(e)}`);
            }
        });
    }

    linkA(): Link | undefined {
        return this.net.live('A').at(-1);
    }

    linkB(): Link | undefined {
        return this.net.live('B').at(-1);
    }

    // ---- what the schedule does ------------------------------------------------------------------------------------

    /** the user edits the editor after A closed: no edit of A's (an editor that breaks REQ-AD14 may still call A back) */
    lateEdit(): void {
        if (this.session.phase !== 'closed') return;
        this.editor.local(cellOp('late', 0, 0));
    }

    /** the user makes the edit `make(mark)` in A; the mark, or null when the editor refused it */
    editWith(make: (mark: string) => Op): string | null {
        if (this.session.phase === 'closed') return null;
        const m = `mk${++this.marks}`;
        return this.editor.editOp(m, make(m)) ? m : null;
    }

    /** the user edits a cell of A; the mark */
    edit(row = this.marks, col = this.marks * 7): string | null {
        if (this.session.phase === 'closed') return null;
        const m = `mk${++this.marks}`;
        return this.editor.edit(m, row, col) ? m : null;
    }

    async settleInflight(): Promise<void> {
        while (this.inflight.length) await this.inflight.shift();
        await this.net.drain();
    }

    /** deliver up to `n` of A's frames to the hub */
    async up(n: number): Promise<void> {
        for (let i = 0; i < n; i++) {
            const link = this.net.lagging('A')[0] ?? this.linkA();
            if (!link) return;
            if (!(await this.net.stepUp(link))) return;
        }
    }

    /** deliver up to `n` events of A's connection to A */
    async down(n: number): Promise<void> {
        for (let i = 0; i < n; i++) {
            const link = this.linkA();
            if (!link || link.down.length === 0) return;
            await this.entry('transport', () => this.net.stepDown(link));
            await this.settleInflight();
        }
    }

    async cut(): Promise<void> {
        const link = this.linkA();
        if (link) await this.entry('transport.close', () => this.net.cut(link));
        await this.settleInflight();
    }

    /** a frame of the server's, scripted, handed to A on its connection */
    async frame(raw: string): Promise<void> {
        const link = this.linkA();
        if (!link || !link.alive) return;
        this.entry('transport.message', () => link.handlers.message(raw));
        await this.settleInflight();
    }

    /** the host calls one of A's public methods */
    host(what: 'pump' | 'tick' | 'presence' | 'close' | 'start' | 'refuse'): void {
        this.entry(`host.${what}`, () => {
            const s = this.session;
            if (what === 'close') return this.callClose();
            if (what === 'refuse') return this.editor.refuse();
            if (what === 'presence') return this.setPresence();
            this.call(() => (what === 'pump' ? s.pump() : what === 'tick' ? s.tick() : s.start()));
        });
    }

    /** the calls of the host's `site` at `pos` the hooks have seen so far (a hook added now counts on from them) */
    calls(site: Site, pos: Pos): number {
        return this.counts.get(`${site}:${pos}`) ?? 0;
    }

    runTasks(): void {
        const t = this.tasks.splice(0);
        for (const f of t) this.entry('schedule', f);
    }

    /** move the world's time by `ms`, firing every timer that falls due, in order */
    async advance(ms: number): Promise<void> {
        const until = this.time.t + ms;
        for (let guard = 0; guard < 10_000; guard++) {
            const a = this.clockA.earliest();
            const b = this.clockB.earliest();
            const clock = a <= b ? this.clockA : this.clockB;
            if (Math.min(a, b) > until) break;
            if (clock === this.clockA) this.entry('timer', () => clock.fireOne(until));
            else clock.fireOne(until);
            await this.settleInflight();
        }
        if (this.time.t < until) this.time.t = until;
    }

    /**
     * Time jumps by `ms` with no timer firing (the host throttled them: a background tab, a suspended process); then
     * every timer that fell due fires, late, each followed by the network delivering what it caused (the connection is
     * healthy, only the timers are late)
     */
    async late(ms: number): Promise<void> {
        this.time.t += ms;
        for (let guard = 0; guard < 1_000; guard++) {
            const a = this.clockA.earliest();
            const b = this.clockB.earliest();
            if (Math.min(a, b) > this.time.t) break;
            const clock = a <= b ? this.clockA : this.clockB;
            const now = this.time.t;
            if (clock === this.clockA) this.entry('timer', () => clock.fireOne(now));
            else clock.fireOne(now);
            this.time.t = now;
            await this.settleInflight();
            await this.settleAll();
        }
    }

    /** fire A's next timer, whenever it is due */
    async fireNext(): Promise<void> {
        const at = this.clockA.earliest();
        if (at === Infinity) return;
        if (at > this.time.t) this.time.t = at;
        this.entry('timer', () => this.clockA.fireOne(at));
        await this.settleInflight();
    }

    /** B makes the edit `op`; its frames go all the way */
    async peerOp(op: Op): Promise<boolean> {
        const p = this.peer;
        if (!p || p.session.phase !== 'live') return false;
        if (p.editor.local(op) !== null) return false;
        p.session.pump();
        await this.settleB();
        return true;
    }

    /** B edits (a remote edit for A): a mark of its own, or a row or column insert; its frames go all the way */
    async peerEdit(kind: number): Promise<void> {
        const p = this.peer;
        if (!p || p.session.phase !== 'live') return;
        const n = ++p.n;
        const op: Op = kind % 3 === 0 ? ({ t: 'rows.insert', sheet: SHEET, at: n % ROWS, n: 1 } as Op) : kind % 3 === 1 ? ({ t: 'cols.insert', sheet: SHEET, at: n % COLS, n: 1 } as Op) : ({ t: 'cells.set', sheet: SHEET, cells: { [n % ROWS]: { [n % COLS]: { c: { v: `pb${n}`, t: 1 } } } } } as unknown as Op);
        if (p.editor.local(op) !== null) return;
        p.session.pump();
        await this.settleB();
    }

    async settleB(): Promise<void> {
        for (let i = 0; i < 20; i++) {
            const l = this.linkB();
            let moved = false;
            if (l) {
                while (await this.net.stepUp(l)) moved = true;
                while (await this.net.stepDown(l)) moved = true;
            }
            if (!moved) return;
        }
    }

    /** the server restarts (a new hub on the same storage): every connection breaks */
    async restart(): Promise<void> {
        const hub = this.newHub(initialBook(...(this.opts.size ?? [ROWS, COLS])));
        await this.entry('transport.close', () => this.net.restart(hub));
        await this.settleInflight();
    }

    /** start both sessions and bring them live */
    /** start() threw (an editor whose `onDirty` breaks its contract): the session never ran, nothing is owed of progress */
    startThrew = false;

    async begin(early?: () => Promise<void>): Promise<void> {
        const before = this.threw.length;
        this.entry('host.start', () => this.call(() => this.session.start()));
        this.startThrew = this.threw.length > before;
        this.peer?.session.start();
        // what happens before A's first welcome (edits before the first load, a stop before it)
        if (early) await early();
        await this.heal(12, false);
    }

    /**
     * No more hooks; deliver everything, run what was deferred and let time pass, until A is settled or closed (and B
     * settled), at most `rounds` rounds. Whether A came to rest.
     */
    async heal(rounds = 40, calm = true, wait = true, stepMs?: number): Promise<boolean> {
        if (calm) this.calm = true;
        let rested = false;
        for (let i = 0; i < rounds; i++) {
            // a host whose schedule never runs what it is given pumps itself (07 §3: the session asks through it only)
            if (calm && (this.opts.schedule ?? 'deferred') === 'never' && (this.editor.holding() > 0 || this.editor.failure !== null) && this.session.phase !== 'closed') this.host('pump');
            this.runTasks();
            await this.settleInflight();
            await this.settleAll();
            this.runTasks();
            const a = this.session;
            const b = this.peer?.session;
            if ((a.phase === 'closed' || a.settled) && (!b || b.settled || b.phase === 'closed') && this.tasks.length === 0) {
                // at rest twice, with time for the paced presence in between (07 REQ-C41)
                if (!wait || rested) return true;
                rested = true;
                await this.advance(1_000);
                continue;
            }
            rested = false;
            await this.advance(!wait ? 0 : stepMs ?? (i < 10 ? 1_000 : 16_000));
        }
        return false;
    }

    /**
     * Time for the digest check (07 REQ-C20, REQ-C71): an editor that handed over what is no operation, or a value that
     * could not be read, keeps an edit the server never got; the session finds it at a heartbeat whose `pong` carries a
     * digest, within about PING_INTERVAL_MS + DIGEST_INTERVAL_MS (10 LIM-182's 25 s). Moves 40 s, delivering everything
     */
    async digestRound(): Promise<void> {
        for (let i = 0; i < 40; i++) {
            this.runTasks();
            await this.settleAll();
            await this.advance(1_000);
        }
    }

    /** deliver everything on its way, both ways, until nothing moves */
    async settleAll(): Promise<void> {
        for (let i = 0; i < 50; i++) {
            let moved = false;
            for (const link of [...this.net.links]) {
                while (await this.net.stepUp(link)) moved = true;
                if (link.name === 'A') {
                    while (link.alive && link.down.length > 0) {
                        await this.entry('transport', () => this.net.stepDown(link));
                        await this.settleInflight();
                        moved = true;
                    }
                } else while (await this.net.stepDown(link)) moved = true;
            }
            if (!moved) return;
        }
    }

    /** the end of a world: A closed by the host until close() returns, B closed, the microtasks after it run */
    async finish(): Promise<void> {
        this.calm = true;
        for (let i = 0; i < 4; i++) {
            const before = this.threw.length;
            this.host('close');
            if (this.threw.length === before) break;
        }
        this.peer?.session.close();
        for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
        await this.settleInflight();
    }

    // ---- the checks ------------------------------------------------------------------------------------------------

    /**
     * 08 INV-10 as each of A's listeners heard it (with what every close() returned): the first problem, or null. An edit
     * the editor holds `m` times (a failure that repeats an object) is `m` modifications: each committed or reported
     * once. Edits made after the editor's last flush, when that one was a stop's final flush, are not the session's (it
     * never got them): only "at most once" holds for those. Edits a failure without a readable `captured` holds are
     * nobody's (04 REQ-AD59 broken), and so are edits the host made inside the editor's `load` before it loaded (the load
     * discards them, 04, after the session's final flush).
     */
    accounts(): string | null {
        const history = new Map<string, number>();
        for (const e of this.storage.log) for (const m of marksIn(e.ops)) history.set(m, (history.get(m) ?? 0) + 1);
        const made = this.editor.made;
        const lateFrom = this.editor.lastFlush.final ? this.editor.lastFlush.at : Infinity;
        const want = new Map<string, { n: number; late: boolean }>();
        for (const [i, m] of made.entries()) {
            const w = want.get(m) ?? { n: 0, late: false };
            w.n++;
            if (i >= lateFrom) w.late = true;
            want.set(m, w);
        }
        for (const [i, v] of this.views.entries()) {
            const reports: Lost[] = [...v.resyncs, ...v.stopped, ...this.returned];
            const d = new Map<string, number>();
            const u = new Map<string, number>();
            for (const r of reports) {
                for (const m of marksIn(r.discarded)) d.set(m, (d.get(m) ?? 0) + 1);
                for (const m of marksIn(r.uncertain)) u.set(m, (u.get(m) ?? 0) + 1);
            }
            for (const [m, w] of want) {
                const nobodys = this.editor.unowned.has(m) || this.editor.dropped.has(m) || this.editor.pastRecopies(m);
                const h = history.get(m) ?? 0;
                const dm = d.get(m) ?? 0;
                const um = u.get(m) ?? 0;
                const who = `listener ${i + 1}: the edit ${m}${w.n > 1 ? ` (${w.n} modifications)` : ''}`;
                if (h > w.n) return `${who} is in the history ${h} times`;
                if (dm + um > w.n) return `${who} was reported ${dm + um} times (discarded ${dm}, uncertain ${um})`;
                if (h + dm > w.n) return `${who} was reported discarded ${dm} times and is committed ${h} times`;
                if (!w.late && !nobodys && h + dm + um < w.n) return `${who} is committed ${h} times and reported ${dm + um} times`;
                if (um > 0) {
                    // ③ only where 07 says so: sent, and the session cannot know; a changeset the server rejected is known not committed
                    const seqs = [...this.submitted].filter(([, ms]) => ms.includes(m)).map(([q]) => q);
                    if (seqs.length === 0) return `${who} was reported uncertain and was never handed to the transport`;
                    if (seqs.every((q) => this.rejected.has(q))) return `${who} was reported uncertain and the server rejected its changeset (seq ${seqs.join(', ')})`;
                }
            }
        }
        return null;
    }

    /**
     * 07 REQ-C71, REQ-C84 (R16P-QB7): every flush of an open session that handed what is no operation was told
     * (CAPTURE_FAILED, heard by the last listener) before the session was closed, or by the end of the world; the first
     * problem, or null. (Exact only in worlds where nothing runs out of stack and nothing closes A inside a flush.)
     */
    untold(): string | null {
        if (this.untoldProblems.length > 0) return this.untoldProblems[0]!;
        return this.junkOwed > 0 ? `${this.junkOwed} flush(es) that handed what is no operation never told` : null;
    }

    /**
     * 07 REQ-C49 / REQ-C102 / REQ-C21 (R7P-A3, R2P-7): a changeset is given up as `undeliverable` only after MAX_SENDS (4)
     * connections that carried it were closed by the network or the server (an error frame other than UNAVAILABLE among
     * them), or MAX_TIMEOUTS (4) were given up by the session's own timers (closed by A with no error frame on them); a
     * connection the server closed with UNAVAILABLE counts as neither. The first problem, or null. (Exact in worlds where
     * A closes a connection only by its timers or after an error frame.)
     */
    undeliverable(): string | null {
        for (const r of this.views[1].resyncs) {
            if (r.reason !== 'undeliverable') continue;
            const seq = Number(/changeset (\d+)/.exec(String(r.detail))?.[1]);
            let network = 0;
            let timers = 0;
            for (const l of this.submitLinks.get(seq) ?? []) {
                if (l.alive) continue;
                const errors = this.errorOn.get(l) ?? [];
                if (errors.includes('UNAVAILABLE')) continue;
                if (this.closeAsked.has(l) && errors.length === 0) timers++;
                else network++;
            }
            if (network < 4 && timers < 4) return `changeset ${seq} given up as undeliverable after ${network} connection(s) the network or the server closed and ${timers} the session gave up by its timers (${String(r.detail)})`;
        }
        return null;
    }

    /**
     * 07 REQ-C34 (the fate rule, R2S-1): a snapshot welcome reports a changeset `uncertain` only when it was last handed to a
     * connection other than the one the welcome came on (row 4: last sent on this connection, and not committed, it is known
     * not committed: the server handled it before this hello). The first problem, or null. (For worlds where every resync
     * is reported by the welcome that made it: no stack running out.)
     */
    fates(): string | null {
        for (const [i, r] of this.views[1].resyncs.entries()) {
            const at = this.resyncLinks[i];
            for (const m of marksIn(r.uncertain)) {
                const seqs = [...this.submitted].filter(([, ms]) => ms.includes(m)).map(([q]) => q);
                // REQ-C34 row 4: the last send on the connection the welcome came on (links are made one after another)
                const last = seqs.map((q) => [...(this.submitLinks.get(q) ?? [])].at(-1)).filter((l) => l !== undefined);
                if (at && last.length > 0 && last.every((l) => l === at)) return `the edit ${m} was reported uncertain by a snapshot welcome on the connection its changeset (seq ${seqs.join(', ')}) was last handed to`;
            }
        }
        return null;
    }

    /** 07 REQ-C84: what happened after A closed that only a live session does; the first, or null */
    afterClosed(): string | null {
        for (const o of this.observations) {
            if (!o.closed) continue;
            if (o.kind === 'event') {
                if (o.name === 'stopped') continue;
                // the stop's own reports (REQ-C84): what it could not take (CAPTURE_FAILED, REQ-C71) and the fatal error that
                // stops it, when a close() inside its final flush closed the session first (REQ-C57)
                if (o.name === 'error' && (o.detail?.startsWith('CAPTURE_FAILED') || o.detail?.endsWith(' fatal'))) continue;
                if (o.name === 'phase' && o.detail === 'closed') continue;
                // REQ-C84 (round 17, R17P-B1): a `resync` emitted on an open session is heard by every listener, also those
                // after one that closed the session in it
                if (o.name === 'resync' && o.detail === 'emitted open') continue;
                return `the event ${o.name}${o.detail ? ` (${o.detail})` : ''} after the session closed`;
            }
            // the end of a call that began before the session closed is that call (a close() inside it ends the step after it)
            if (o.detail === 'post') continue;
            const site = o.name as Site;
            if (LIVE_ONLY.has(site)) return `the host's ${site} (${o.detail}) was called after the session closed`;
            if (site === 'editor.flush' && !o.inClose) return `the editor's flush was called after the session closed, outside a close() of the host's`;
        }
        return null;
    }

    /** 07 §4 phase table: the first problem, or null */
    phases(): string | null {
        return this.phaseProblems[0] ?? null;
    }

    /** 07 REQ-C55, REQ-C85, REQ-C89: close() throws nothing but the host's stack's RangeError; the first other, or null */
    closeThrows(): string | null {
        const other = this.closeThrew.find((e) => !isOverflow(e));
        return other === undefined ? null : `close() threw ${String(other)}`;
    }

    /** 07 REQ-C78, REQ-C55, REQ-C65: what of A is left once it is closed; the first, or null */
    leftOver(): string | null {
        if (this.session.phase !== 'closed') return `the session is ${this.session.phase} after close()`;
        // 10 LIM-182 (3): a timer armed by a setTimeout that ran out of stack on its way back (an orphan) runs the chain it
        // belongs to (the heartbeat) a second time, and the session holds the handle of one of the two only (accepted)
        if (this.clockA.held > 0 && this.clockA.orphans.size === 0) return `${this.clockA.held} timer(s) of the closed session are armed`;
        // 10 LIM-182 (3): a start() the host's stack ran out in may leave a registration on the editor (accepted)
        const startOut = this.startThrew && this.threw.some((e) => isOverflow(e));
        if (this.editor.live > 0 && !startOut) return `${this.editor.live} registration(s) of the closed session are left on the editor`;
        const live = this.net.live('A').filter((l) => !this.closeAsked.has(l)).length;
        if (live > 0) return `${live} connection(s) of the closed session are open`;
        return null;
    }

    /**
     * 07 REQ-C41, REQ-C59, REQ-C88: once healed (A and B settled, A open), B sees the last presence state A took (none when
     * it took none or null). The first problem, or null.
     */
    presenceSeen(): string | null {
        const b = this.peer?.session;
        if (!b || !b.settled || !this.session.settled || this.lastPresence === undefined) return null;
        const seen = b.peers.get(this.session.clientId)?.state ?? null;
        const want = this.lastPresence;
        if (JSON.stringify(seen) !== JSON.stringify(want)) return `B sees A's presence ${JSON.stringify(seen)}, A's last state is ${JSON.stringify(want)}`;
        return null;
    }

    /** 07 REQ-C107: what reached a timer, the transport or the scheduler */
    escapes(): string | null {
        const all = [...this.escaped, ...this.clockA.escaped.map((e) => `timer: ${String(e)}`)];
        return all.length ? all.slice(0, 3).join('; ') : null;
    }

    /** 07 §1.2, 08 INV-1: settled, and the editor shows the server's state */
    async inStep(): Promise<string | null> {
        // the server the network leads to now (a restart replaced the first one)
        const room = await this.net.hub.peek('doc');
        if (!room) return 'no room';
        if (!this.session.settled) return `A is not settled (${this.session.phase})`;
        // 07 §4: live on a connection that is open (once the session has heard of a close, it is not live on it)
        if (this.net.live('A').length === 0) return 'A is settled and live with no open connection';
        if (this.editor.shown() !== room.digest()) return `A is settled and its editor differs from the server at revision ${room.head}`;
        return null;
    }
}

/**
 * White-box (the stack-exhaustion properties only): the `nth` call (1-based, counted from now) of the session's own method
 * `name` throws the RangeError of a host's stack that ran out, `times` times in a row, before the method runs: what a
 * host stack that runs out at that call does (the example tests of rounds 18 to 28 inject it so). The host then goes on
 * from a shallow stack. Returns how many calls were made.
 */
export function inject(session: Session, name: string, nth: number, times = 1, thrown?: () => void): () => number {
    const s = session as unknown as Record<string, unknown>;
    const orig = s[name] as (...a: unknown[]) => unknown;
    if (typeof orig !== 'function') throw new Error(`inject: the session has no method ${name}`);
    let seen = 0;
    s[name] = function (this: unknown, ...a: unknown[]): unknown {
        seen++;
        if (seen >= nth && seen < nth + times) {
            thrown?.();
            throw overflow();
        }
        return orig.apply(this, a);
    };
    return () => seen;
}
