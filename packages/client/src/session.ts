/**
 * The client side of the protocol (spec 07): one changeset in flight at a time, remote operations transformed
 * against what the server has not confirmed yet, and one way out of every trouble: reload the server's state
 * and say what was lost.
 */
import type { JsonObject, Op } from '@univer-collab/ot';
import type { Caps, ClientMessage, Entry, Limits, PeerInfo, RejectCode, Role, ServerMessage } from '@univer-collab/protocol';
import type { EditRefusal, Editor } from './editor';
import { bookFromJson, cellCount, isObject, OT_VERSION, PAIR_WORK, transformSeq, UNREADABLE_OP, validateOp, validateOps } from '@univer-collab/ot';
import { arrayFrom, attempt, chainHash, familiesOf, handled, handledEach, isCount, isId, LIMITS, limitsWith, MAX_PRESENCE_DEPTH, MAX_TOKEN_CHARS, memberOf, nestsDeeperThan, NOT_JSON, parseServerMessage, parseWritten, PROTOCOL_VERSION, quietly, reasonOf, RECONNECT_MOST_MS, seedIndexKeysOnce, shownValue, TOO_LONG, unawaited, valuesMoreThan, warmRules, whenRejected, writtenWithin } from '@univer-collab/protocol';

/** A connection as the session sees it. */
export interface Wire {
    send(raw: string): void;
    close(): void;
}

export interface WireHandlers {
    open(): void;
    message(raw: unknown): void;
    /** the connection is gone (also after `Wire.close`); may be called more than once */
    close(): void;
}

/** Start connecting. `handlers.open` is called when frames can be sent. */
export type Connect = (handlers: WireHandlers) => Wire;

export interface Clock {
    /** milliseconds on a monotonic clock: timeouts are measured with it (REQ-C37) */
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

/**
 * connecting: no document yet. live: in step with the server. resyncing: waiting for the server's state after
 * trouble. offline: has a document, no connection; edits are kept and sent after reconnecting. closed: stopped.
 */
export type Phase = 'connecting' | 'live' | 'resyncing' | 'offline' | 'closed';

export type ResyncReason =
    | RejectCode
    /** a remote operation has no transform against local unconfirmed changes */
    | 'conflict'
    /** the editor could not apply remote operations */
    | 'apply-failed'
    /** the editor could not say what changed locally */
    | 'capture-failed'
    /** the history or the state differs from the server's */
    | 'diverged'
    /** the server's messages do not fit together, or it said so itself */
    | 'protocol'
    /** a changeset could not be delivered after several connections */
    | 'undeliverable'
    /** transforming the local unconfirmed changes against a remote entry would take more than MAX_TRANSFORM_WORK (REQ-C35) */
    | 'too-much-work'
    /** the server sent its state without being asked (it could not continue from ours) */
    | 'server';

/** Local operations the session gave up. Every local operation ends up committed or in exactly one of these lists (INV-10). */
export interface Lost {
    /** not committed: the server's state does not contain them */
    discarded: Op[];
    /**
     * Sent, and the session cannot find out whether the server committed them: they may be in the document.
     * (The answer was lost and the server no longer remembers, or they were sent under a client id the
     * session had to give up.)
     */
    uncertain: Op[];
}

export interface ResyncInfo extends Lost {
    reason: ResyncReason;
    detail?: string;
}

export interface SessionEvents {
    phase: (phase: Phase) => void;
    /** the document was replaced by the server's state */
    resync: (info: ResyncInfo) => void;
    /** the document was loaded for the first time */
    ready: () => void;
    error: (info: { code: string; msg: string; fatal: boolean }) => void;
    /** the session stopped for good after a fatal error; says what had not been confirmed */
    stopped: (info: Lost & { code: string }) => void;
    /** a revision was applied; `own` when it was this session's changeset */
    commit: (info: { rev: number; own: boolean; ops: readonly Op[] }) => void;
    presence: (peers: ReadonlyMap<string, PeerInfo>) => void;
    /**
     * A local edit the editor refused before it happened (04 REQ-AD79): it is nowhere, neither in the document nor in
     * any `Lost`; the user's attempt is answered here (07 REQ-C47).
     */
    refused: (info: EditRefusal) => void;
}

/**
 * Limits of the session alone (07 §1.1): not part of the protocol and not agreed with the server. They are set
 * through `SessionOptions.limits`, like the protocol's limits the session uses.
 */
/**
 * 07 REQ-C84 (round 16, R16P-B2): what the session throws, in its own frames only, where a host call it made in a step
 * (the clock, an option, the transport, the editor, a listener) has closed it: the step ends there, and `step` catches
 * it. A close() inside the clock's `now()`, `connect`, `random`, `newKey`, `firstSeq`, `schedule` or the editor's `onDirty`
 * registration let the rest of the step run on the closed session: `commit {own}`, `presence` and `error` events after
 * `closed`, a transport asked for a connection, the editor's listeners left registered (reviewer B's p3). Never thrown
 * into host code: every way in is a step, and a step run inside host code (an inline one) catches it too.
 */
const HALT: object = Object.freeze({ halt: 'the session was closed inside a host call' });

/**
 * 07 REQ-C69: what `flushEditor` throws for a flush of the editor that failed (it threw, or handed over what is no list of
 * operations); its caller reloads. REQ-C85 (round 17, R17P-B2): anything else it throws (a RangeError: the host's stack ran
 * out in it) is no failure of the editor, and goes on: a pump reloaded for it, and a snapshot welcome loaded over what the
 * editor had not handed over yet.
 */
class FlushFailed extends Error {}

/**
 * 07 REQ-C71 (round 19, R19P-B1): the copy of one element ran out of the host's stack inside `attempt` (a RangeError there:
 * `attempt` cannot tell it from a refusal, 05 REQ-P51). The flush is copied again, whole, at most RECOPIES times
 * (`takeOp`): an operation that is one (02's `validateOp` bounds its depth) is copied on a later stack; one that runs every
 * stack out is no operation the third time, as before. It was no operation at once, and a legal edit was in no account
 */
class OutOfStack {
    constructor(readonly error: unknown, readonly reason: string) {}
}

/**
 * REQ-C71 (round 19): how often a flush whose copy ran out of the host's stack is copied again. Round 28 (reviewer A's
 * R28P-A5): counted once a step (`Session.recopiedIn`): the copies a step makes again at its end (a pump or tick an
 * element's `toJSON` asked for, the closed session's copy of REQ-C103 point 2) are on the same stack or a deeper one, and
 * one call of the host's spent RECOPIES on a live session
 */
const RECOPIES = 2;

/**
 * 07 REQ-C104, REQ-C79 (round 28, the family of reviewer A's R28P-A1): the most requests (a pump, a tick, a presence state asked
 * for during a step) done after one step, of all kinds together; with each kind's own bound (`repumped`, `reticked`) one
 * call of the host's, or one timer, ends after at most this many
 */
const AFTERS = 8;

/** 10 LIM-105 (round 19, R19P-B3): how many runs of `shut()` (the stop's own, the one `drain` does again) let a RangeError of the clock's `clearTimeout` out */
const RESHUTS = 2;

/**
 * 07 REQ-C89 (round 22, R22P-B3): how often a stop's final flush of the editor that ran out of the host's stack is owed to
 * the next close(), the editor asked again there, before it counts as a flush that failed (as a copy, RECOPIES)
 */
const REASKS = 2;

/**
 * 07 REQ-C71 (round 20, R20P-B1, R20P-B2): the beginning of the message of the RangeError an engine throws when the stack
 * runs out: V8's "Maximum call stack size exceeded", JavaScriptCore's the same with a full stop. SpiderMonkey throws an
 * InternalError ("too much recursion"), no RangeError: there round 18's rule holds (no operation at once, 10 LIM-182)
 */
const STACK_OUT = 'Maximum call stack size exceeded';

/**
 * REQ-C71 (round 19): `reason`, or `OutOfStack` if what was caught is the host's stack running out: round 20 (R20P-B1,
 * R20P-B2), a RangeError of this realm whose own `message` begins with STACK_OUT, read as data (no getter of the host's
 * runs). Any RangeError was: one the editor's own `toJSON` threw ("Invalid array length", "Invalid string length", 05's
 * "nested deeper than 128 levels" of a second reading, B's QB2) was copied again twice for nothing: close() threw it
 * twice before it returned, pump() let it out of a microtask (uncaught), a snapshot welcome was taken three times, and a
 * fatal stop emitted neither its `error` nor `stopped` (reviewer B's p1, p2). Such a RangeError is now what any other
 * throw is: the element is no operation, at once
 *
 * Round 21 (R21P-B2): a RangeError of any realm: its prototype's own `name` is "RangeError" (each realm's
 * `RangeError.prototype` has it as data). V8 makes the RangeError in the realm of the function the stack ran out in: a
 * `toJSON` made in a `vm` context or an iframe threw that realm's, which `instanceof` did not take (reviewer B's
 * p4-foreign-realm: 88 to 110 depths of 121 had a legal edit only in the text of CAPTURE_FAILED). A plain Error with the
 * same message, a subclass of RangeError, an accessor or an inherited `message` are not the engine's (B's k21).
 * (R21P-B1): no function of the session's own runs inside the guard but this one: the check was an arrow function inside
 * `attempt`, compiled when it was first called; at the stack's end the compiling ran out of stack, `attempt` caught that
 * and the answer was "not the stack" (B's p4-own-cold: 3 depths of 121, the first time in a process). Only intrinsics,
 * taken when this module loads, run inside the `try`, on the value caught; what throws there is the host's (a revoked
 * Proxy, a trap): no operation, at once. The parts that can run out of stack (this function's own entry, making the
 * `OutOfStack`) are outside it: what they throw goes out of the copy, as a copy that runs out of stack does (REQ-C85)
 */
function stackOut(error: unknown, reason: string): OutOfStack | string {
    let out = false;
    if (error !== null && typeof error === 'object') {
        try {
            const m = ownDescriptor(error, 'message');
            if (m !== undefined && typeof m.value === 'string' && stringStartsWith.call(m.value, STACK_OUT)) {
                const proto: unknown = prototypeOf(error);
                const name = proto === null ? undefined : ownDescriptor(proto as object, 'name');
                out = name !== undefined && name.value === 'RangeError';
            }
        } catch (e) {
            handled(e);
        }
    }
    return out ? new OutOfStack(error, reason) : reason;
}

/** R21P-B1: the intrinsics `stackOut` uses, taken when this module loads (no code of the host's, nothing compiled lazily) */
const ownDescriptor = Object.getOwnPropertyDescriptor;
const prototypeOf = Object.getPrototypeOf;
const stringStartsWith = String.prototype.startsWith;

/**
 * 07 REQ-C109 (round 29, reviewer B's R29P-B3 and its family): the array methods with which the session moves what it owes
 * from one of its lists to another (`handed`, `buffer`, `unreported`, `refused`), taken when this module loads: a host
 * that replaces one of them afterwards cannot make the move throw half-way (reviewer B's e7: `unshift`; the
 * coordinator's three: `push` onto `handed` and onto `buffer`)
 */
const arrayPush = Array.prototype.push;
const arraySplice = Array.prototype.splice;
const arrayIndexOf = Array.prototype.indexOf;
const arrayShift = Array.prototype.shift;

/**
 * 07 REQ-C103 point 2 (round 27, reviewer A's R27P-A1): how the end of a step on a closed session queues its fallback, a
 * step on a fresh stack: the intrinsic `then` of a fulfilled promise of this module's, taken when this module loads. It
 * runs no code of anybody's (the promise's own `constructor` is undefined, so the species is never looked up, whatever a
 * host did to `Promise`) and compiles nothing: it is the engine's. The global `queueMicrotask` was called, and in Node it
 * is a function written in JavaScript, compiled at its first call like any other (about 40 KB of stack, the room of some
 * 300 to 400 frames of a one-line recursion; `.review-scratch/p27-fix/probes/qm-cold3.mjs`), and a host or a test's fake
 * timers may replace it (reviewer A's QA1: a fallback that never ran, or ran inside the step)
 */
const promiseThen = Promise.prototype.then;
const nextTurn: Promise<void> = Promise.resolve();
Object.defineProperty(nextTurn, 'constructor', { value: undefined });

/**
 * 05 REQ-P60 (round 19, R19P-B5): REQ-P57's rule for a value the session refused, given at the end of a step (`drain`),
 * quietly (a throw there is the host's stack running out). 10 LIM-182 (round 29, reviewer A's QA4): a function of the
 * module's, so that it is compiled below, when the module loads; the arrow `drain` called it through was compiled at its
 * first call, at the end of the first step that refused anything, which on the real stack is mostly one whose copy ran out
 * of the host's stack (a put-back, REQ-C85): some 40 KB short there, and the rule never ran
 */
function ruleFor(v: unknown): void {
    quietly(() => whenRejected(v));
}

// 05 REQ-P73, 10 LIM-182 (round 29, reviewer A's R29P-A1): what runs only after a copy ran out of the host's stack (REQ-C85:
// `handledEach` in `takeFlush`'s and `capturedOf`'s `finally`, `handled` and the intrinsic `then` in it; the rule above,
// for a promise and for a thenable), run once here, on the stack of the module's load, so that each is compiled before a
// session ever puts a flush back. V8 compiles a function at its first call; the first call was there, where the stack had
// run out, and the compile did not fit: it threw at its call, every time, and the rejected promises of every flush put
// back were left with no handler (A's cold sweep: some 7 000 of 76 832 worlds; Node ended the process, exit code 1, A's
// p3-exit). The handlers they attach do nothing (`nextTurn` is fulfilled; the thenable fulfils at once)
handledEach([nextTurn], 0);
ruleFor(nextTurn);
ruleFor({ then: (fulfil: () => void) => fulfil() });

/**
 * 07 REQ-C110 (round 29, what still left the warm-up's residue in reviewer A's R29P-A1; B's QB5): V8 drops the bytecode
 * of a function that has not run in `--bytecode-old-age` (6) major collections, and its next call compiles it again. So
 * the warm-up above held until then: a put-back after it was a first call again (A's cold sweep with the warm-up, 32
 * processes: A 155 put-back worlds unhandled, the coordinator 578, 424 of them in two processes where every depth from
 * 168 and 298 frames down was; the author's 214, 79 in one; with `--bytecode-old-age=1` every process so, 5 159 worlds;
 * with `--no-flush-bytecode` 613 and 619, none put back deeper than 22 frames). Run again at the end of every step
 * (`drain`), on values that call nobody's code (05 REQ-P74, and the rule of a value that is no object): while the
 * session runs steps, they stay compiled
 */
function keepWarm(): void {
    warmRules();
    ruleFor(undefined);
}

/** A timer's delay above this fires at once (setTimeout in browsers and in Node), and so would every one after it. */
const TIMER_MOST = 2 ** 31 - 1;

/**
 * REQ-C61 (R9P-B4): the least interval between two pings, and the least longest back-off (`backoff.maxMs`). Below, a
 * healthy connection sent hundreds of pings a second (PING_INTERVAL_MS 1: 2 654 frames where 30 went), and a session
 * whose server sends it away at once reconnected 650 to 750 times a second (`maxMs` 1): REQ-C56's own reason for
 * refusing 0. At these, at most 60 pings a minute, and after the first doublings at most 2 connections a second.
 */
const PING_INTERVAL_LEAST = 1000;
const BACKOFF_MAX_LEAST = 1000;

/**
 * REQ-C56 (R8P-B6, QB4): the limits the session uses besides MAX_PRESENCE_CHARS (REQ-C52), with the least and the
 * most value their meaning allows (07 §1.1). A batch of no operations, characters or cells holds nothing; an entry of
 * at most no operations is every entry refused; a frame must have room for the envelope (1 024 characters, REQ-C23);
 * the ping and the presence intervals are timer delays; a negative timeout means nothing.
 */
const LIMIT_RANGES: readonly [keyof (Limits & SessionLimits), number, number][] = [
    ['MAX_OPS_PER_CHANGESET', 1, Infinity],
    ['MAX_CHANGESET_CHARS', 1, Infinity],
    ['MAX_CELLS_PER_CHANGESET', 1, Infinity],
    ['MAX_FRAME_CHARS', 1025, Infinity],
    ['MAX_OPS_PER_ENTRY', 1, Infinity],
    ['MAX_TRANSFORM_WORK', 0, Infinity],
    ['PING_INTERVAL_MS', PING_INTERVAL_LEAST, TIMER_MOST],
    ['PING_TIMEOUT_MS', 0, Infinity],
    ['ACK_TIMEOUT_MS', 0, Infinity],
    ['CATCHUP_SLICE_WORK', 0, Infinity],
    ['CATCHUP_SLICE_MS', 0, Infinity],
    ['PRESENCE_INTERVAL_MS', 0, TIMER_MOST],
];

export const SESSION_LIMITS = {
    /**
     * Transform work (05 REQ-P25 units) after which a catch-up gives the thread back before going on: about
     * 0.1 s at the 50 ns a unit of the most expensive shapes measured (REQ-C39, R4P-A4)
     */
    CATCHUP_SLICE_WORK: 2_000_000,
    /**
     * Milliseconds on the session's clock after which a catch-up gives the thread back, whatever the transform work
     * (REQ-C39): entries without local changes cost no transform work, only the time the editor takes to apply
     * them (R5P-A1)
     */
    CATCHUP_SLICE_MS: 50,
    /** at most one presence frame in this many milliseconds (REQ-C41) */
    PRESENCE_INTERVAL_MS: 100,
} as const;
export type SessionLimits = { [K in keyof typeof SESSION_LIMITS]: number };

export interface SessionOptions {
    unit: string;
    editor: Editor;
    connect: Connect;
    token?: string | (() => string | undefined);
    /** opaque families this editor can apply */
    families?: readonly string[];
    limits?: Partial<Limits & SessionLimits>;
    clock?: Clock;
    random?: () => number;
    /** how a flush is deferred after the editor reports changes; default: a microtask */
    schedule?: (fn: () => void) => void;
    /**
     * The secret this session proves its identity with; the server derives the client id from it. It must be
     * unique per session and must not be stored or shared. Default: random. Tests only.
     */
    newKey?: () => string;
    /** where the numbering of this session's changesets starts. Default: random. Tests only. */
    firstSeq?: () => number;
    backoff?: { minMs: number; maxMs: number };
}

interface Inflight {
    seq: number;
    ops: Op[];
    sentAt: number;
    sends: number;
    /** how often the session gave up, by its own timer, the connection that carried its latest send (REQ-C102) */
    timeouts: number;
    /** the server revision when it was first sent: if it was committed, then after this revision */
    base0: number;
    /** whether it was ever handed to a connection */
    wired: boolean;
    /** the connection it was last handed to */
    gen: number;
    /** sent under a client id this session has given up: whether the server holds it cannot be known */
    orphan?: boolean;
    /** the server answered it with a reject: it is not committed */
    refused?: boolean;
}

type Welcome = Extract<ServerMessage, { type: 'welcome' }>;
type ErrorMessage = Extract<ServerMessage, { type: 'error' }>;

/** A catch-up that is not finished: the welcome, and the index of its next entry (REQ-C39). */
interface CatchUp {
    msg: Welcome;
    next: number;
}

/**
 * REQ-C69 (round 11, R11P-B3): the most elements the session reads of what a flush returned and of a `captured` (05
 * REQ-P50, `arrayFrom`): as many local operations as one remote operation can be transformed against within the
 * protocol's MAX_TRANSFORM_WORK (every pair costs at least PAIR_WORK, 05 REQ-P25), 2 500 000. A longer buffer would make
 * the session reload at the next remote entry anyway (REQ-C35, `too-much-work`). Reading as many from a Proxy whose
 * every read runs a trap costs about a quarter of a second; a length of 2^32 - 1 cost an hour (R11P-B3).
 */
export const MAX_FLUSH_OPS = Math.floor(LIMITS.MAX_TRANSFORM_WORK / PAIR_WORK);

const MAX_SENDS = 4;
const MAX_ID_CHANGES = 3;
/**
 * REQ-C102 (QSB1, spec review round 2): a changeset whose connections the session gave up by its own timer MAX_TIMEOUTS
 * times is given up (`undeliverable`) at its next send. Until then the session's timeouts double with each of them (it is
 * waited for 60, 120, 240, 480 s; silence 45, 90, 180, 360 s): at most 960 s on the connections it gave up.
 */
const MAX_TIMEOUTS = 4;

/** REQ-C37: `performance.now` does not jump when the wall clock is set (R3P-5); the timers are the platform's. */
const realClock: Clock = {
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** REQ-C66, REQ-C70 (round 11, R11P-B6): the default keys made by this copy of the module so far */
let keysMade = 0;

/**
 * REQ-C70 (round 12, R12P-B8): where every copy of this module in one realm counts the default keys it makes, on
 * `globalThis` under a registered symbol: two copies of the module (two bundles, a test that loads it twice) with constant
 * random sources gave the same keys, each counting from 1. Where `globalThis` cannot hold it (frozen, a Proxy that
 * refuses), the copy's own count, which is still never less than it made itself.
 */
const KEYS_MADE = Symbol.for('@univer-collab/client: default keys made');

function nextKeyCount(): string {
    const own = ++keysMade;
    const r = attempt(() => {
        const g = globalThis as unknown as Record<symbol, unknown>;
        const was: unknown = g[KEYS_MADE];
        // REQ-C77 (round 13, QB4): a value there that is no count to go on from (not a whole number from 0 below 2^53 − 1:
        // written by somebody else) is not taken for none: the count began at 1 again, and gave keys this process had
        // given before. This copy's own count is used then, marked so that it never equals a shared one
        if (was !== undefined && !(typeof was === 'number' && Number.isSafeInteger(was) && was >= 0 && was < Number.MAX_SAFE_INTEGER)) return null;
        const n = ((was as number | undefined) ?? 0) + 1;
        g[KEYS_MADE] = n;
        return g[KEYS_MADE] === n ? n : null;
    });
    return 'value' in r && r.value !== null ? `${r.value}` : `m${own}`;
}

/**
 * The default `newKey`: 24 random bytes. REQ-C66 (R10P-B3): every read of the random sources goes through `attempt` and
 * `memberOf` (05 REQ-P50, REQ-P51), and `crypto.getRandomValues` is read for the array it was given, not for what it
 * returns (an implementation that returns nothing threw a TypeError here, and `new Session` with it). A source that
 * throws, fills nothing or gives what is no number is no source; the next one is tried: `crypto.randomUUID`, then
 * `Math.random` (unless it gives the same number every time). Without any, the key is made of the clocks. REQ-C70 (round
 * 11): every call goes through `unawaited` (05 REQ-P55): what an `async` source returns has its rejection handled
 * (R11P-B5); and every key ends with the count of the keys made in this process, so that two sessions of one process
 * never share a key, whatever the sources give (R11P-B6: a constant `randomUUID`, a `getRandomValues` that fills 7s,
 * gave every session the same key). Apart from other processes only as far as their sources differ (10 LIM-104);
 * `new Session` never throws for its key.
 */
function randomKey(): string {
    const n = nextKeyCount();
    const c = memberOf(globalThis, 'crypto');
    const getRandomValues = memberOf(c, 'getRandomValues');
    if (typeof getRandomValues === 'function') {
        const a = new Uint8Array(24);
        if ('value' in unawaited(() => getRandomValues.call(c, a)) && a.some((b) => b !== 0)) {
            let s = '';
            for (const b of a) s += b.toString(16).padStart(2, '0');
            return `${s}.${n}`;
        }
    }
    const randomUUID = memberOf(c, 'randomUUID');
    if (typeof randomUUID === 'function') {
        const r = unawaited(() => randomUUID.call(c));
        // room for the count: an id is at most MAX_ID_LENGTH characters
        if ('value' in r && isId(r.value) && r.value.length <= 64) return `${r.value}.${n}`;
    }
    // no cryptographic source: unique enough to tell sessions apart, but not a secret worth the name
    let s = '';
    for (let i = 0; i < 48; i++) {
        const r = unawaited(() => Math.random());
        const v: unknown = 'value' in r ? r.value : undefined;
        if (typeof v !== 'number' || !(v >= 0 && v < 1)) break;
        s += Math.floor(v * 16).toString(16);
    }
    // a Math.random that gives the same number every time (a stub) gives every process the same digits
    if (s.length === 48 && new Set(s).size > 1) return `${s}.${n}`;
    // the clocks tell apart processes that have no random source either (10 LIM-104), the count sessions in this one
    const at = (read: () => unknown): string => {
        const r = unawaited(read);
        return 'value' in r && typeof r.value === 'number' && Number.isFinite(r.value) ? Math.floor(Math.abs(r.value) * 1000).toString(36) : '0';
    };
    return `nokey.${at(() => Date.now())}.${at(() => performance.now())}.${n}`;
}

/**
 * REQ-C71 (round 12, R12P-B4): one element of what the editor handed over (a flush's array, a failure's `captured`), taken
 * into the session's own copy: its JSON text (what the wire carries in any case, 05 §3), read back and checked with 02's
 * `validateOp`. Afterwards the session reads only its copy, never the editor's value again: an operation that passed the
 * check and threw on a later read (a Proxy, a getter) threw out of every pump, which sent nothing more (R12P-B4).
 * What it is not an operation for, as a reason: reading it threw, it has no JSON text, its text cannot be read back as
 * written (05 REQ-P58), the copy is no operation.
 * REQ-C73 (round 13, R13P-B1): the text is read back by 05 REQ-P58 (`parseWritten`), the rules frames are read by: a key
 * with a backslash (02 REQ-M41: no operation holds one) is refused before the text is read, so that a refused operation
 * builds no object of LIM-46's shape in the client's process (JSON.parse read every such text first); a text with an
 * escape that this engine read wrong (a process where the host built that shape) is read again member by member, so
 * that the user's edit with an escaped key is taken with that key, as it was before REQ-C71 (it was refused, and was
 * in no Lost). The value is still read once, by the one `JSON.stringify`.
 * REQ-P60 (round 13, R13P-B3): an element it refuses is never awaited, and a rejected promise among them ended the process:
 * it gets 05 REQ-P57's rule (`whenRejected`); round 19 (R19P-B5), at the end of the step (`Session.takeOp`, `refused`), not
 * where it was refused: the `then` of one that is no promise ran between a snapshot welcome's final flush and the load
 * (10 LIM-183).
 * Round 19 (R19P-B1): a RangeError caught while copying is `OutOfStack`.
 */
function copyOf(x: unknown): Op | string | OutOfStack {
    const text = attempt(() => JSON.stringify(x));
    // 07 REQ-C71 (2) (round 28, reviewer A's R28P-A4): what was caught is looked at first (`stackOut`, with a constant reason), and the
    // reason is written only for what is not the stack running out, here, in this frame (no frame of a helper between the
    // catch and `stackOut`'s answer). The reason was an argument, written before `stackOut` was called and
    // outside any `attempt`: `reasonOf` ran out of what the host's stack had left, in this function's own frame, and that
    // RangeError went out of the copy as no `OutOfStack`, counted against no RECOPIES; with a `toJSON` that asks for a
    // tick() the end of the step copied again at the same depth for ever (A's cold livelock: 1 depth in each of 4 warm
    // processes, 10^6 copies and 24 s of CPU without end)
    if ('error' in text) {
        const out = stackOut(text.error, 'reading it threw');
        return out instanceof OutOfStack ? out : `reading it threw ${reasonOf(text.error)}`;
    }
    if (typeof text.value !== 'string') {
        const why = attempt(() => validateOp(x));
        return 'value' in why && why.value !== null ? why.value : `it has no JSON text (${shownValue(x)})`;
    }
    const copy = parseWritten(text.value);
    if ('fault' in copy) return 'error' in copy ? stackOut(copy.error, `its text ${copy.fault}`) : `its text ${copy.fault}`;
    const why = attempt(() => validateOp(copy.value));
    if ('error' in why) {
        const out = stackOut(why.error, 'checking it threw');
        return out instanceof OutOfStack ? out : `checking it threw ${reasonOf(why.error)}`;
    }
    // round 19 (R19P-B1): `validateOp` never throws (02 REQ-M52): what threw while it read the copy is its UNREADABLE_OP. The
    // copy is a value this session parsed from its own text, whose reading throws nothing: the host's stack ran out in it
    // (or the host replaced an intrinsic it calls): copied again, as a RangeError caught here is. Round 28 (reviewer A's
    // R28P-A2): the RangeError the session makes for it says what an engine's says first (STACK_OUT), so that `stackOut`
    // knows it as the stack running out wherever it comes back: through the `toJSON` of an outer copy's element that called
    // close() and let its throw through, it was "something the `toJSON` threw", and that element was no operation at once
    if (why.value === UNREADABLE_OP) return new OutOfStack(new RangeError(`${STACK_OUT} (the copy could not be checked: ${UNREADABLE_OP})`), why.value);
    return why.value === null ? (copy.value as Op) : why.value;
}

/** Split a `cells.set` into two that together write the same cells. Null if it holds a single cell. */
function halveCells(op: Extract<Op, { t: 'cells.set' }>): [Op, Op] | null {
    const rows = Object.keys(op.cells);
    if (rows.length > 1) {
        const mid = rows.length >> 1;
        const a: typeof op.cells = {};
        const b: typeof op.cells = {};
        rows.forEach((r, i) => ((i < mid ? a : b)[r] = op.cells[r]!));
        return [{ t: 'cells.set', sheet: op.sheet, cells: a }, { t: 'cells.set', sheet: op.sheet, cells: b }];
    }
    if (rows.length === 0) return null;
    const row = op.cells[rows[0]!]!;
    const cols = Object.keys(row);
    if (cols.length < 2) return null;
    const mid = cols.length >> 1;
    const a: typeof row = {};
    const b: typeof row = {};
    cols.forEach((c, i) => ((i < mid ? a : b)[c] = row[c]!));
    return [{ t: 'cells.set', sheet: op.sheet, cells: { [rows[0]!]: a } }, { t: 'cells.set', sheet: op.sheet, cells: { [rows[0]!]: b } }];
}

/**
 * Split a `rows.set` or `cols.set` into two that together write the same lines: each line's patch goes whole into
 * one of them (R4A-B9: the heights of every row of a large sheet are one operation). Null if it holds one line.
 */
function halveLines(op: Extract<Op, { t: 'rows.set' | 'cols.set' }>): [Op, Op] | null {
    const patch = op.t === 'rows.set' ? op.rows : op.cols;
    const keys = Object.keys(patch);
    if (keys.length < 2) return null;
    const mid = keys.length >> 1;
    const a: typeof patch = {};
    const b: typeof patch = {};
    keys.forEach((k, i) => ((i < mid ? a : b)[k] = patch[k]!));
    if (op.t === 'rows.set') return [{ t: 'rows.set', sheet: op.sheet, rows: a }, { t: 'rows.set', sheet: op.sheet, rows: b }];
    return [{ t: 'cols.set', sheet: op.sheet, cols: a }, { t: 'cols.set', sheet: op.sheet, cols: b }];
}

/**
 * Take from the front of `buffer` what fits into one changeset. A cell, row or column write that is too big on its
 * own is split; anything else that is too big goes alone and is the server's to refuse.
 */
export function takeBatch(buffer: Op[], limits: Pick<Limits, 'MAX_OPS_PER_CHANGESET' | 'MAX_CELLS_PER_CHANGESET' | 'MAX_CHANGESET_CHARS'>): Op[] {
    // what is taken is removed at the end, at once: one `shift` per operation moved the whole buffer each time once it
    // was long (REQ-C46, R6P-B2)
    return buffer.splice(0, batchOf(buffer, limits).n);
}

/**
 * `takeBatch` without the taking: how many operations at the front of `buffer` go into the next changeset (the writes
 * that are too big on their own split in place first), and the length of the first one's text. 07 REQ-C109 (round 29,
 * the coordinator's third of the family of R29P-B3): `pumpNow` looks at the batch before it takes it, and takes it into
 * the changeset in flight in one statement; it took it into a local first, and a throw before the changeset was in
 * flight (its own `JSON.stringify` of the first operation, a replaced built-in) lost the batch
 */
function batchOf(buffer: Op[], limits: Pick<Limits, 'MAX_OPS_PER_CHANGESET' | 'MAX_CELLS_PER_CHANGESET' | 'MAX_CHANGESET_CHARS'>): { n: number; first: number } {
    let chars = 0;
    let cells = 0;
    let first = 0;
    let i = 0;
    while (i < buffer.length && i < limits.MAX_OPS_PER_CHANGESET) {
        const op = buffer[i]!;
        const size = JSON.stringify(op).length;
        const n = cellCount(op);
        if (size > limits.MAX_CHANGESET_CHARS || n > limits.MAX_CELLS_PER_CHANGESET) {
            const halves = op.t === 'cells.set' ? halveCells(op) : op.t === 'rows.set' || op.t === 'cols.set' ? halveLines(op) : null;
            if (halves) {
                buffer.splice(i, 1, ...halves);
                continue;
            }
        }
        if (i > 0 && (chars + size > limits.MAX_CHANGESET_CHARS || cells + n > limits.MAX_CELLS_PER_CHANGESET)) break;
        if (i === 0) first = size;
        i++;
        chars += size;
        cells += n;
    }
    return { n: i, first };
}

/**
 * REQ-C64 (round 10): what `connect` returned, as a Wire: its `send` and `close`, each read once (05 REQ-P50), called on
 * it, the rejection of what they return handled (05 REQ-P51). Null when it is no object or function, or either is no
 * function.
 */
function wireOf(x: unknown): Wire | null {
    const send = memberOf(x, 'send');
    const close = memberOf(x, 'close');
    if (typeof send !== 'function' || typeof close !== 'function') return null;
    return { send: (raw) => whenRejected(send.call(x, raw)), close: () => whenRejected(close.call(x)) };
}

/**
 * REQ-C46 (R6P-B2): `to.push(...from)` throws a RangeError once `from` has more elements than a call takes arguments
 * (about 124 000 on V8 13.6), and an editor's flush has as many as the user's edit made: append one by one (05 REQ-P32).
 */
function appendAll(to: Op[], from: readonly Op[]): void {
    for (let i = 0; i < from.length; i++) arrayPush.call(to, from[i]);
}

export class Session {
    /** REQ-C72 (round 12, R12P-B6): the options' members, read once at construction; `given` only as the `this` of calls */
    private readonly given: SessionOptions;
    private readonly unit: string;
    private readonly token: string | (() => unknown) | undefined;
    private readonly connectTo: Connect;
    private readonly newKey: (() => string) | undefined;
    private readonly firstSeq: (() => number) | undefined;
    private readonly editor: Editor;
    private readonly limits: Limits & SessionLimits;
    /** the back-off (07 §5.4), read once at construction and checked (REQ-C56) */
    private readonly backoffMs: { minMs: number; maxMs: number };
    private readonly clock: Clock;
    private readonly random: () => number;
    private readonly schedule: (fn: () => void) => void;
    private readonly listeners: { [K in keyof SessionEvents]: Set<SessionEvents[K]> } = {
        phase: new Set(), resync: new Set(), ready: new Set(), error: new Set(), stopped: new Set(), commit: new Set(), presence: new Set(), refused: new Set(),
    };

    /** the secret behind the client id (REQ-P22) */
    private key: string;
    /** the id the server derived from the key; known after the first welcome */
    private client = '';
    /** key renewals since the last changeset committed under the key in use (REQ-C36) */
    private idChanges = 0;
    private _phase: Phase = 'connecting';
    private started = false;

    // connection
    private wire: Wire | null = null;
    private gen = 0;
    /** connections opened so far; the newest one's number goes into its hellos (REQ-P24, REQ-C38) */
    private conns = 0;
    private opened = false;
    /** hellos sent on this connection that have not been answered */
    private hellos = 0;
    /** whether the newest hello asked for a snapshot */
    private askedSnapshot = false;
    /** when the connection attempt started, the newest hello was (to be) sent, and the answer to it arrived */
    private connectAt = 0;
    private helloAt = 0;
    private welcomedAt: number | null = null;
    /** when a ping was sent that nothing has arrived after */
    private pingAt: number | null = null;
    private attempts = 0;
    private reconnectTimer: unknown;
    /**
     * REQ-C86 (round 19, R19P-B2): when the reconnect timer armed falls due (the clock's time); null: none armed, or it fired
     * or was let go of. With none, no connection and the session started and not stopping, nothing would ever connect it:
     * the end of the step arms one; with one past due, its callback ran out of the host's stack before the session's step
     * in it ran (or the clock is late): the end of the step connects (`drain`, `reconnectIfStranded`)
     */
    private reconnectDue: number | null = null;
    private resyncTimer: unknown;
    private tickTimer: unknown;

    // replication state
    private loaded = false;
    private needSnapshot = true;
    private serverRev = 0;
    private hash = '';
    private seq = 0;
    /** where the numbering under the current key started: this session's changesets are seq0+1 .. seq */
    private seq0 = 0;
    private inflight: Inflight | null = null;
    private buffer: Op[] = [];
    private reason: ResyncReason | undefined;
    private detail: string | undefined;
    private resyncs = 0;
    private pumpScheduled = false;
    /** close() or a fatal error is taking what was unconfirmed and stopping the session (R6P-B3; REQ-C57, QB5) */
    private stopping = false;
    /**
     * REQ-C85 (round 17, R17P-B2): what flushes of the editor handed over (as `attempt` caught it) that the session has not
     * copied yet, oldest first. A flush's result is put here the moment the flush returns, before it is copied
     * (`takeFlush`, which a host stack that runs out makes throw a RangeError), and stays here while it is copied (a
     * close() from inside the copy takes the flushes after it, `uncopied`); a copy that threw leaves it here, and the next
     * flush or close() copies it first. It was in a local of the call that threw: the editor had given the edit up, and
     * nothing reported it. 07 REQ-C109 (round 29, reviewer B's R29P-B3): a copy takes it out only once its operations are
     * in the queue (`copyHanded`); it was taken out before the copy and put back at the end of a `finally`, and a throw
     * before that (the host's stack, a replaced `unshift`) lost the whole flush
     */
    private readonly handed: ({ value: unknown } | { error: unknown })[] = [];
    /**
     * 07 REQ-C109 (round 29): what a copy of a flush in `handed` marked as taken of a failure's `captured` (REQ-C69 point 3),
     * and the counts before, until the copy took the flush out of `handed`: undone by the copy when it throws, or, when
     * that undoing did not get as far (the host's stack ran out in it), by the next copy of the same flush before it begins
     */
    private readonly undoOf = new WeakMap<object, { marked: [object, number][]; e: object | null; from: number | undefined; unread: boolean }>();
    /**
     * 07 REQ-C109 (round 29): what a copy took from `handed` after the session stopped inside it (REQ-C58: a close() from
     * inside the copy; REQ-C103 point 2: the copy at the end of a step of the closed session): the session's until a
     * listener of the `stopped` event (CLOSED) that reports it is called (`giving`); it was in a local from the copy to
     * that event, and a throw on the way lost it
     */
    private unreported: Op[] = [];
    /**
     * REQ-C71 (round 19, R19P-B1): the flush being copied (`copyHanded`), and how often each was copied again (`takeOp`).
     * REQ-C103 (pw2, RWP-B1): the innermost copy's; a copy made inside another one (a close() from an element's `toJSON`
     * copies the stop's final flush) gives the outer copy's back when it ends
     */
    private copying: object | null = null;
    private readonly recopied = new WeakMap<object, number>();
    /**
     * REQ-C85: a stop is taking what is unconfirmed (close(): until the end of its `shut`; a fatal error: until it has taken
     * it): a close() from inside it (the editor's final flush, a listener of what it emits) is told of nothing
     */
    private taking = false;
    /**
     * REQ-C85: what a stop owes and has not returned. `ask`: it did not get as far as the editor's final flush; `again`: it
     * was taking what is unconfirmed (the final flush is in `handed`, the queues are as they were); a Lost: taken, and not
     * returned yet (close() threw after it: in the stop's own `CAPTURE_FAILED`, in `shut`). The next close() returns it
     * (`repay`), once; a stop that threw leaves it for that close()
     */
    private owed: Lost | 'ask' | 'again' | null = null;
    /**
     * REQ-C65 (round 18, R18P-B2, R18P-B8): the stop's `shut()` has finished. The host's stack could run out at its call (the
     * session stayed `resyncing`, `stopping`, and close() did nothing: `repay` had nothing owed) or inside it (`closed`, with
     * a connection, a room member and an editor registration left, and nobody calling `shut()` again). A stop that threw
     * before this is finished at the end of its step (`drain`)
     */
    private shutDone = false;
    /** round 19 (R19P-B3): how often `shut()` began (`clearClosed`) */
    private shuts = 0;
    /**
     * REQ-C85 (round 18, R18P-B1): the account the event being emitted gives (`owed` of a fatal error's `stopped`, `untold`
     * of a snapshot welcome's `resync`), set by its caller around the `emit`: it is the host's, and cleared, the moment the
     * first listener is called (or at once, with no listener); an `emit` the host's stack cannot make leaves it owed
     */
    private giving: 'owed' | 'untold' | 'unreported' | null = null;
    /**
     * REQ-C65 (R10P-B6), REQ-C69 (R11P-B2): the operations taken so far from the `captured` of the editor's failures
     * (`capturedOf`), by identity, whatever array they came in, with how often each was taken: round 16 (R16P-B1), an
     * object is taken as often as it is in the one read that holds it most often (REQ-C69 point 3 (b): twice in one array
     * is two edits; it was taken once, and the other edit neither committed nor reported)
     */
    private readonly takenCaptured = new WeakMap<object, number>();
    /**
     * REQ-C69 point 3 (round 12, R12P-B2): how many elements of each failure's `captured` were taken, by the identity of
     * what the editor threw; forgotten at every `load` (04 REQ-AD59: the failure is the editor's until then). The same
     * failure thrown again with copies of its operations (`structuredClone`, immutable data) gave each edit twice.
     */
    private capturedTaken = new WeakMap<object, number>();
    /**
     * REQ-C75 (round 13, QB2): the failures whose `captured` could not be read, told once each until the editor has loaded
     * (the same value is thrown by every flush until then, 04 REQ-AD59; it was told at every step that met it)
     */
    private capturedUnread = new WeakSet<object>();
    /**
     * REQ-C85 (round 17, R17P-B2): the operations a copy in progress (`copyHanded`) marked as taken, with the count before;
     * put back, with the rest of what the copy changed, when it throws
     */
    private marked: [object, number][] | null = null;
    /**
     * REQ-C71 (round 12): what the editor handed over that the session could not take (no operation, unreadable, no
     * array), as the reason says it, and how many more such reasons came in the same step: told to the host at the end
     * of the step (an `error` event CAPTURE_FAILED)
     */
    private untaken: { msg: string; more: number } | null = null;
    /**
     * 05 REQ-P60 (round 19, R19P-B5): what the session read from the editor and refused (a flush's result that is no array,
     * an element `takeOp` refused), given 05 REQ-P57's rule (`whenRejected`) at the end of the step (`drain`), not where it
     * was refused: the rule calls the `then` of a thenable that is no promise, and in a snapshot welcome that ran between
     * the final flush and the load (an edit made in it was neither committed nor reported, 10 LIM-183)
     */
    private refused: unknown[] = [];
    /**
     * 05 REQ-P60 (round 29, the family of R29P-B3): the values of `refused` that were given the rule, once each in the life of
     * the session. A copy pushes what it refuses here at once, also a copy that throws (the copy of it that follows refuses
     * them again); before, a copy kept them apart until it was done and gave a copy that threw its own `handled` in the
     * `finally` that put the flush back, which a stack that ran out there skipped (a rejected promise nobody handled)
     */
    private readonly ruled = new WeakSet<object>();
    /**
     * REQ-C68 (round 11, R11P-B1): a step of the session is running (a public method, a transport event, a timer), and
     * what came during it to be done after it, in order (a pump(), a tick(), the pace of a presence state, a start(), a
     * transport event): steps never nest
     */
    private stepping = false;
    private readonly queued: (() => void)[] = [];
    /**
     * REQ-C68: a pump(), a tick() or a presence state was asked for during a step: each runs once after it, and what is
     * asked for again while it runs is part of it (a pump() from inside every flush of the editor would otherwise
     * follow itself for ever)
     */
    private readonly after = { pump: false, tick: false, presence: false };
    /** REQ-C79 (round 15, R15P-B3): the pump asked for inside the flush of the pump done after this step was done once */
    private repumped = false;
    /** REQ-C104 (round 28, reviewer A's R28P-A1): the tick asked for inside the tick done after this step was done once */
    private reticked = false;
    /** REQ-C104 (round 28, the family of R28P-A1): how many requests (`after`) were done after this step, of AFTERS */
    private afters = 0;
    /**
     * REQ-C105 (round 28, reviewer A's R28P-A5): the steps begun so far (the outermost: a call of the host's, a timer, a
     * transport's event, the fallback of REQ-C103 point 2), and the step in which each flush was last counted against
     * RECOPIES: a flush is counted once a step
     */
    private steps = 0;
    private readonly recopiedIn = new WeakMap<object, number>();
    private unsubscribe: (() => void) | undefined;
    private unrefused: (() => void) | undefined;

    // a catch-up handled in slices (REQ-C39, REQ-C40)
    private catchup: CatchUp | null = null;
    /** frames that arrived while a catch-up, or frames that arrived before them, were not handled yet */
    private held: unknown[] = [];
    /** transform work spent in the slice in progress, and when it began (the session's clock) */
    private sliceWork = 0;
    private sliceStart = 0;
    private sliceTimer: unknown;

    // what the server said
    private _role: Role = 'reader';
    private _user = '';
    private _caps: Caps = { families: [], exclusive: false };
    private readonly peerMap = new Map<string, PeerInfo>();
    /** the JSON text of this user's presence state, as `setPresence` checked it (REQ-C44); null if there is none */
    private myPresence: string | null = null;
    /**
     * REQ-C59 (R9P-B2): a state other than null went out on this connection, and no null after it: the server holds it
     * (a second hello on the same connection keeps the member's state, 06), so a welcome on this connection sends the
     * latest state also when it is null (a state cleared while the hello was unanswered was never sent)
     */
    private presenceHeld = false;
    /** REQ-C89 (round 22): how often this session's final flush ran out of the host's stack and was owed to the next close() */
    private reasked = 0;
    /**
     * REQ-C106 (round 28, reviewer B's R28P-B1): how many snapshot welcomes in a row were not taken because their final flush
     * ran out of the host's stack with nothing captured (`flushEditor`); none once a welcome loads
     */
    private rewelcomed = 0;
    /** when the last presence frame went out, and the timer that sends the latest state at the end of the interval (REQ-C41) */
    private presenceAt = Number.NEGATIVE_INFINITY;
    private presenceTimer: unknown;
    /**
     * 07 REQ-C107 (round 29, the family of reviewer B's R29P-B2): a state was set that has not gone out yet, and no welcome
     * is to send it: the presence timer's step, or the pacing done after a step, that threw on the way (the clock's `now()`
     * or `setTimeout` threw once; `presenceLater` could not be compiled at the end of the host's stack, reviewer A's QA3)
     * left the latest state unsent until the host set another one. The end of a step (`rearmChains`) sends it then
     */
    private presenceDue = false;

    /** `families` as checked at construction (REQ-C53) */
    private readonly families: readonly string[];
    private readonly familySet: ReadonlySet<string>;
    /**
     * REQ-C51 (R7P-B1): what a snapshot welcome took from the queues and has not reported yet (its `resync` event comes
     * after the `phase` and `ready` events): a close() from one of their listeners reports it, once
     */
    private untold: Lost | null = null;

    /** counters for tests and diagnostics */
    readonly stats = { submitted: 0, acked: 0, resyncs: 0, discardedOps: 0, remote: 0, connects: 0, slices: 0, held: 0, refused: 0 };

    constructor(opts: SessionOptions) {
        // 05 REQ-P45: before any state is built here (the books of welcomes, the copies of the editor)
        seedIndexKeysOnce();
        // REQ-C72 (round 12, R12P-B6): every member of the options is read once, here, in this order (as the hub does,
        // 06 REQ-S128); what a getter throws reaches the caller of `new Session`. `unit` and `token` were read again for
        // every hello: a throwing getter escaped into the transport's `open` handler or a back-off timer, and a `unit`
        // changed afterwards went out unchecked
        this.given = opts;
        this.editor = opts.editor;
        // REQ-S55 (R7SB-3): a limit given as undefined is the default
        this.limits = limitsWith<Limits & SessionLimits>({ ...LIMITS, ...SESSION_LIMITS }, opts.limits);
        // REQ-C43 (R6P-B5): what goes into every hello is checked here; the server would refuse each hello for it
        const unit: unknown = opts.unit;
        if (!isId(unit)) throw new RangeError(`Session: unit must be 1 to ${LIMITS.MAX_ID_LENGTH} characters, got ${shownValue(unit)}`);
        this.unit = unit;
        const token: unknown = opts.token;
        if (token !== undefined && typeof token !== 'function' && (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS)) {
            throw new RangeError(`Session: token must be a string of at most ${MAX_TOKEN_CHARS} characters or a function, got ${shownValue(token)}`);
        }
        this.token = token as string | (() => unknown) | undefined;
        this.connectTo = opts.connect;
        // REQ-C53 (R7P-B4): with the parsers' predicate (05 REQ-P39), which sees a hole; the copy that was checked is what
        // every hello carries and what remote operations are checked against
        const given: unknown = opts.families;
        const families = given === undefined ? [] : familiesOf(given);
        if (!families) {
            throw new RangeError(`Session: families must be an array of at most ${LIMITS.MAX_FAMILIES} names of 1 to ${LIMITS.MAX_ID_LENGTH} characters, got ${shownValue(given)}`);
        }
        this.families = families;
        this.familySet = new Set(families);
        // REQ-C52 (R7P-B7): the server takes no larger state (05 REQ-P30; its parser's limit is the protocol's): a larger
        // one would be refused after every welcome, and sent again
        const presence = this.limits.MAX_PRESENCE_CHARS;
        if (!(Number.isInteger(presence) && presence >= 0 && presence <= LIMITS.MAX_PRESENCE_CHARS)) {
            throw new RangeError(`Session: limits.MAX_PRESENCE_CHARS must be a whole number from 0 to ${LIMITS.MAX_PRESENCE_CHARS} (the server's), got ${shownValue(presence)}`);
        }
        // REQ-C56 (R8P-B6, QB4): every other limit the session uses, in the range its meaning allows
        for (const [name, least, most] of LIMIT_RANGES) {
            const v: unknown = this.limits[name];
            if (!(v === Infinity ? most === Infinity : Number.isSafeInteger(v) && (v as number) >= least && (v as number) <= most)) {
                const range = most === Infinity ? `a whole number of at least ${least}, or Infinity` : `a whole number from ${least} to ${most}`;
                throw new RangeError(`Session: limits.${name} must be ${range}, got ${shownValue(v)}`);
            }
        }
        // REQ-C56: the back-off, read once, each bound a delay a timer honours: 0, a negative or NaN made the session
        // reconnect every millisecond against a server that is not there; past 2^31 - 1 the timer fires at once.
        // REQ-C61 (R9P-B4): the longest at least BACKOFF_MAX_LEAST (1 was a reconnect about every millisecond too).
        // REQ-C82 (round 16, R16P-A2): and at most RECONNECT_MOST_MS, the B of 06 REQ-S168 that the hub's turn for a writer
        // sent away is measured by (APPEND_WAITER_MS, 06 REQ-S178): a session waiting 45 s lost its turn in every gap
        const backoff = opts.backoff ?? { minMs: 250, maxMs: RECONNECT_MOST_MS };
        const minMs: unknown = backoff.minMs;
        const maxMs: unknown = backoff.maxMs;
        for (const [name, v, least, most] of [['minMs', minMs, 1, TIMER_MOST], ['maxMs', maxMs, BACKOFF_MAX_LEAST, RECONNECT_MOST_MS]] as const) {
            if (!(Number.isSafeInteger(v) && (v as number) >= least && (v as number) <= most)) throw new RangeError(`Session: backoff.${name} must be a whole number from ${least} to ${most}, got ${shownValue(v)}`);
        }
        this.backoffMs = { minMs: minMs as number, maxMs: maxMs as number };
        this.clock = opts.clock ?? realClock;
        this.random = opts.random ?? Math.random;
        this.schedule = opts.schedule ?? ((fn) => queueMicrotask(fn));
        this.newKey = opts.newKey;
        this.firstSeq = opts.firstSeq;
        // REQ-C66: what the generators give is checked; here a RangeError says what is wrong
        const id = this.drawId();
        if ('fault' in id) throw new RangeError(`Session: ${id.fault}`);
        this.key = id.key;
        this.seq = this.seq0 = id.seq;
    }

    /**
     * A key and where the numbering of its changesets starts, from `newKey` and `firstSeq`, or what is wrong with them
     * (REQ-C66, round 10): a key is an id (05: what a hello carries, else every hello is refused), a start a whole
     * number from 0 below 2^52 (the seqs after it stay safe integers). What they throw, or a promise they return, is
     * what is wrong (its rejection handled: 05 REQ-P51). Changesets are not numbered from 1: should two sessions ever
     * hold the same key, the server's "last seq of this client" still cannot be mistaken for a changeset of the other one
     * (R2P-3).
     */
    private drawId(): { key: string; seq: number } | { fault: string } {
        const k = attempt(() => (this.newKey ?? randomKey)());
        if ('value' in k) whenRejected(k.value);
        // REQ-C84 (round 16, R16P-B2): closed inside `newKey`: the step ends (a new key was taken for the closed session)
        this.halt();
        if ('error' in k) return { fault: `newKey threw ${reasonOf(k.error)}` };
        if (!isId(k.value)) return { fault: `newKey must return a string of 1 to ${LIMITS.MAX_ID_LENGTH} characters, got ${shownValue(k.value)}` };
        const firstSeq = this.firstSeq;
        const s = attempt(() => (firstSeq ? firstSeq.call(this.given) : Math.floor(this.fraction() * 2 ** 40)));
        if ('value' in s) whenRejected(s.value);
        // REQ-C84: and inside `firstSeq` or `random`
        this.halt();
        if ('error' in s) return { fault: `firstSeq threw ${reasonOf(s.error)}` };
        if (!(isCount(s.value) && s.value < 2 ** 52)) return { fault: `firstSeq must return a whole number from 0 below 2^52, got ${shownValue(s.value)}` };
        return { key: k.value, seq: s.value };
    }

    /**
     * REQ-C61, REQ-C66 (round 10, the review's QB1): a draw of `random`, which 07 §1.1 says is a number from 0 to 1. What
     * is not (NaN, a negative number, Infinity, a symbol), or what it throws, counts as 0.5: the back-off's jitter stays in
     * the range REQ-C61's floors were measured for (NaN made every delay NaN, which a timer takes for 1 ms).
     */
    private fraction(): number {
        // REQ-C72 (round 13, QB1): called with the options as `this`, as `connect` and `firstSeq` are (the session was `this`)
        const r = attempt(() => this.random.call(this.given));
        if ('error' in r) return 0.5;
        whenRejected(r.value);
        const v: unknown = r.value;
        return typeof v === 'number' && v >= 0 && v <= 1 ? v : 0.5;
    }

    // ---- public surface -------------------------------------------------------------------------------------

    get phase(): Phase {
        return this._phase;
    }

    get role(): Role {
        return this._role;
    }

    get user(): string {
        return this._user;
    }

    get caps(): Caps {
        return this._caps;
    }

    get clientId(): string {
        return this.client;
    }

    /** the server revision this session has applied */
    get revision(): number {
        return this.serverRev;
    }

    /** true when every local change has been confirmed by the server, and every frame that arrived has been handled */
    get settled(): boolean {
        // REQ-C85 (round 17): what the editor handed over and the session has not copied yet is unconfirmed too
        return this._phase === 'live' && this.inflight === null && this.buffer.length === 0 && this.catchup === null && this.held.length === 0 && this.handed.length === 0;
    }

    get peers(): ReadonlyMap<string, PeerInfo> {
        return this.peerMap;
    }

    on<K extends keyof SessionEvents>(event: K, fn: SessionEvents[K]): () => void {
        this.listeners[event].add(fn);
        return () => this.listeners[event].delete(fn);
    }

    start(): void {
        // REQ-C68: from inside a step (a listener, the editor, an option, the transport), after it
        this.step(() => this.startNow());
    }

    private startNow(): void {
        if (this.started || this._phase === 'closed') return;
        this.started = true;
        // REQ-C64 (round 10, R10P-B1): what the editor's registrations or the first connect throw reaches the caller (as
        // REQ-C30 (2) says of a connector without a WebSocket), and the session is left as it was before: nothing
        // registered, nothing armed, not started; start() may be called again
        let done = false;
        try {
            const unsubscribe: unknown = this.editor.onDirty(() => this.requestPump());
            whenRejected(unsubscribe);
            if (typeof unsubscribe === 'function') this.unsubscribe = unsubscribe as () => void;
            // REQ-C84 (round 16, R16P-B2): closed inside the registration: it is released below, nothing more is registered
            // (the `onRefused` registration was made on the closed session, and neither was ever released)
            this.halt();
            // REQ-C47 (R5A-A7, LIM-AD19): an edit the editor refused is answered to the application, once
            const unrefused: unknown = this.editor.onRefused?.((r) => this.step(() => this.onRefusedEdit(r), true));
            whenRejected(unrefused);
            if (typeof unrefused === 'function') this.unrefused = unrefused as () => void;
            this.halt();
            this.armTick();
            this.connect(true);
            done = true;
        } finally {
            if (!done) {
                const { unsubscribe, unrefused } = this;
                this.unsubscribe = this.unrefused = undefined;
                // REQ-C84: closed on the way: close() let go of what was registered before it; what was registered in the
                // call that closed it is let go here, and nothing else of the host's is called
                if (!this.isClosed()) {
                    this.started = false;
                    this.clock.clearTimeout(this.tickTimer);
                    this.clock.clearTimeout(this.reconnectTimer);
                    this.reconnectDue = null;
                    this.attempts = 0;
                }
                quietly(() => unsubscribe?.());
                quietly(() => unrefused?.());
            }
        }
    }

    /** Stop. Returns the local operations that had not been confirmed (INV-10: the caller decides what to do with them). */
    close(): Lost {
        let lost = null as Lost | null;
        let done = false;
        try {
            // REQ-C68: never after the step it is called in (REQ-C51, REQ-C57, REQ-C58 say how that step ends)
            // 07 REQ-C109 (round 29): what `repay` returns is still owed until it is in this call's local; it was cleared before
            // `repay` returned it, and a throw between the two lost it
            this.step(() => {
                lost = this.closeNow();
                if (this.owed === lost) this.owed = null;
            }, true);
            done = true;
        } finally {
            // REQ-C108 (round 28, reviewer A's R28P-A3; REQ-C85): what this call took to return (`repay`) and did not return, because
            // the step threw after it was taken (the end of the step copies a flush put back, REQ-C103 point 2, and the
            // host's stack ran out there again), is owed again: the next close() returns it. It was in this call's local,
            // and lost with the throw (A's m7, t = 2: a buffered edit in no account). A close() from inside the rest of
            // this step (a later copy's `toJSON`) is such a next close(), and gets it
            if (!done && lost !== null && this.owed === null && (lost.discarded.length > 0 || lost.uncertain.length > 0)) this.owed = lost;
        }
        return lost ?? { discarded: [], uncertain: [] };
    }

    private closeNow(): Lost {
        // R6P-B3: after a fatal error has taken what was unconfirmed (and is reporting it), a close() from one of its
        // listeners is told of nothing again; asking the editor once more reported what it captured twice. REQ-C85 (round
        // 17, R17P-B2): nor is a close() from inside a stop that is taking it (`taking`); but a stop that threw before it
        // was told (the host's stack ran out in the copy of the editor's final flush) left it owed: a later close() gets it
        if (this.taking) return { discarded: [], uncertain: [] };
        if (this._phase !== 'closed' && !this.stopping) {
            // REQ-C57 (QB5): before the editor's final flush, so that a close() from inside it is told of nothing (it was
            // told of what this one then reported again); nothing else can ask again: the phase is `closed` before any
            // listener hears of it (shut)
            this.stopping = true;
            this.owed = 'ask';
        }
        return this.repay();
    }

    /**
     * REQ-C85 (round 17, R17P-B2): what a stop owes (`owed`), taken and returned once: the editor's final flush when the
     * stop did not get as far as asking for it (`ask`: close() itself asks, also on a session a stop that threw closed),
     * then what is unconfirmed (`again`). Nothing owed (null): nothing to return (R6P-B3). The session is `closed` after it,
     * whatever happened (REQ-C65, R10P-B2: it was left `stopping` and live, for ever).
     */
    private repay(): Lost {
        if (this.owed === null) return { discarded: [], uncertain: [] };
        this.taking = true;
        try {
            if (this.owed === 'ask') {
                this.finalFlush();
                this.owed = 'again';
            }
            if (this.owed === 'again') {
                this.owed = this.unconfirmed();
                // 07 REQ-C109 (round 29): what a snapshot welcome took and did not report is in it; forgotten once it is owed
                this.untold = null;
            }
            // REQ-C84 (round 16, QB7): what the session could not take (REQ-C71), its own final flush's too, is told by the
            // stop, before `closed`: nothing is heard from the session after that
            this.tellUntaken();
        } finally {
            try {
                if (!this.isClosed()) this.shut();
            } finally {
                this.taking = false;
            }
        }
        // 07 REQ-C109 (round 29): still owed; close() clears it once it holds it
        return this.owed as Lost;
    }

    private shut(): void {
        // REQ-C6: a catch-up is unfinished only while `offline`: it ends here, before anybody hears of `closed`
        this.catchup = null;
        this.setPhase('closed');
        this.shuts++;
        // round 19 (R19P-B3; 10 LIM-105): the clock's `clearTimeout` of a closed session through `clearClosed`, here and in
        // `clear`: one that kept throwing kept this from finishing, and `drain` did it again at the end of every step: every
        // later call of the closed session threw, a late frame from the transport too, and close() never returned the edits
        this.clearClosed(this.reconnectTimer);
        this.reconnectDue = null;
        this.clearClosed(this.resyncTimer);
        this.clearClosed(this.tickTimer);
        this.dropWire(false);
        // REQ-C55 (QB3): last, so that an editor whose unsubscribe throws (outside REQ-C5) leaves nothing running. Round 10
        // (REQ-C65): what it throws, or the rejection of what it returns, reaches nobody (05 REQ-P51): close() returns what
        // was unconfirmed (it was lost with the throw, 10 LIM-75), and nothing escapes into the transport's handler that
        // delivered a fatal frame
        const unsubscribe = this.unsubscribe;
        const unrefused = this.unrefused;
        this.unsubscribe = this.unrefused = undefined;
        quietly(() => unsubscribe?.());
        quietly(() => unrefused?.());
        // round 18 (R18P-B2, R18P-B8): until here a `shut()` that threw is done again, whole (every part of it may be done
        // twice: the phase is set once, a timer cleared twice is cleared, the connection and the registrations are taken
        // out of their fields before they are let go of)
        this.shutDone = true;
    }

    /**
     * REQ-C58 (R9P-B1): the editor's flush wherever the session asks for one, but the final flush of a stop
     * (`unconfirmed`, REQ-C57). An editor outside REQ-C5 may stop the session from inside it: a close() of its own or
     * from a listener of `refused`. What this flush hands over is then reported with that stop, once: in a `stopped`
     * event with the code CLOSED, after the flush has returned, when there is anything to report. Null: the session
     * stopped; the caller does nothing more, the editor is asked for nothing more. REQ-C69 (round 11, R11P-B2, R11P-B7):
     * a flush that failed (it threw, or returned what is not a list of operations) throws an Error saying why, to the
     * caller, which reloads (REQ-C42); what it captured, or the operations among what it returned, are in `buffer` by
     * then, and reported with it (the snapshot welcome's `discarded`, or the stop). REQ-C68: no flush of the session is
     * nested in another one, and no fatal error comes from inside one (a frame that a transport delivers at once waits
     * until the step that asked for the flush has returned): the stop inside a flush is always a close(). Round 12
     * (R12P-B9, B's QB4): the count of flushes in progress and the fatal error's late report, which REQ-C68 left
     * unreachable (B's X20, X21: never reached in the project's tests and 800 chaos worlds), are gone.
     * 07 REQ-C109 (round 29, the family of reviewer B's R29P-B3): what the flush hands over is in `buffer` when this returns
     * (the copy puts it there before it takes the flush out of `handed`); true: the session goes on, false: it stopped.
     * It returned the operations, which the caller appended: a throw between the two (a replaced `push`, the host's stack)
     * lost them, and a caller that looked only at what was returned took the buffer for empty (reviewer B's R29P-B4)
     */
    private flushEditor(final = false): boolean {
        if (this.stopping || this.isClosed()) return false;
        let fault: string | null = null;
        // REQ-C85 (round 17, R17P-B2): what an earlier flush handed over and a copy that threw left with the session first,
        // into `buffer` (it is older than what this flush hands over); a failure of it is this flush's failure too
        while (this.handed.length > 0) {
            fault ??= this.copyHanded().fault;
            if (this.stopping || this.isClosed()) return this.reportUnreported();
        }
        // REQ-C85: the session's (`handed`) from the moment the flush returned, before anything is copied. 07 REQ-C109 (round
        // 29, the coordinator's first of the family of R29P-B3): in the same statement, with the intrinsic `push`; it was
        // in a local first, and a replaced `push` that threw there lost what the editor had handed over
        arrayPush.call(this.handed, attempt(() => this.editor.flush(final)));
        const r = this.handed[this.handed.length - 1]!;
        const got = this.copyHanded();
        if (!this.stopping && !this.isClosed()) {
            // REQ-C106 (round 28, reviewer B's R28P-B1; REQ-C89's way): a snapshot welcome's final flush that failed with the host's stack
            // running out and captured nothing (at its call, before the editor took anything, as likely as inside it) is
            // no failure of the editor's: the RangeError goes on (the welcome is not taken: 07 REQ-C85's way, the guard
            // asks for another one), the editor still holding its edits, at most REASKS welcomes in a row (`rewelcomed`),
            // then it is a failed flush. It was a failed flush at once: the load replaced what the editor held, an edit
            // made before the first welcome or while the session reloaded, in no account (B's p8, p8b)
            if (final && got.bare === true && 'error' in r && this.rewelcomed < REASKS && stackOut(r.error, '') instanceof OutOfStack) {
                this.rewelcomed++;
                throw r.error;
            }
            fault ??= got.fault;
            if (fault === null) return true;
            throw new FlushFailed(fault);
        }
        return this.reportUnreported();
    }

    /**
     * REQ-C58, REQ-C103 point 2: what a copy took after the session stopped inside it (`unreported`), in a `stopped` event with
     * the code CLOSED. 07 REQ-C109 (round 29): the session's until the first listener is called (`giving`); an `emit` the
     * host's stack cannot make leaves it to the end of the step (`drain`). False: the caller stopped
     */
    private reportUnreported(): false {
        if (this.unreported.length > 0) {
            this.giving = 'unreported';
            try {
                this.emit('stopped', { code: 'CLOSED', discarded: this.unreported, uncertain: [] });
            } finally {
                this.giving = null;
            }
        }
        return false;
    }

    /**
     * REQ-C57: the editor's final flush of a stop; REQ-C85: what it hands over is the session's (`handed`) as soon as it
     * returned. REQ-C89 (round 22, R22P-B3): a failure that is the host's stack running out (`stackOut`; at the call, before
     * the editor took anything, as likely as inside it) is no failure of the editor's: it is the session's as any failure
     * (what it captured is taken from `handed`), and the RangeError goes on, the editor still owed (`owed` stays `ask`):
     * the next close() asks it again, at most REASKS times, then it is a failed flush. It was taken for a failed flush at
     * once (`owed = 'again'`), and the editor was never asked again: what it still held was in no account (reviewer B's p3:
     * 3 depths of 141 in a cold process, the project's ModelEditor too; q3: close() returned nothing, without throwing)
     */
    private finalFlush(): void {
        // 07 REQ-C109 (round 29): into `handed` in the statement that has it (see `flushEditor`)
        arrayPush.call(this.handed, attempt(() => this.editor.flush(true)));
        const r = this.handed[this.handed.length - 1]!;
        if ('error' in r && this.reasked < REASKS && stackOut(r.error, '') instanceof OutOfStack) {
            this.reasked++;
            throw r.error;
        }
    }

    /**
     * REQ-C85 (round 17, R17P-B2): the oldest flush of `handed` that no copy in progress holds (`uncopied`), copied
     * (`takeFlush`), and its operations put into the queue (`buffer`; or `unreported`, below); then, and only then, it is
     * taken out of `handed`. A copy that threw leaves it there, and the next flush, or close(), copies it again, whole:
     * what the copy told is as it was (REQ-C71), what it put into the queue is taken back out, and what it marked as taken
     * of a failure's `captured` (REQ-C69 point 3, REQ-C75), also when it threw after `capturedOf` had returned (the reason
     * of the failure written after it), is undone before the next copy of the flush begins (`undoOf`). What it refused is
     * in `refused` at once, given 05 REQ-P57's rule once at the end of the step (round 19, R19P-B5; `ruled`). Nothing is
     * caught (05 REQ-P62: the throw goes on as it was, to a caller that gives it to `handled`).
     * 07 REQ-C109 (round 29, reviewer B's R29P-B3 and its family): nothing that has to run for the edits to keep their
     * account runs after the throw. The copy took the flush out of `handed` before it began and put it back at the end
     * of a `finally`, after other statements and calls: a throw there (the host's stack, which had just run out; a
     * replaced `unshift`, B's e7) lost the whole flush (B's e6 on the real stack: 4 worlds of 12 x 4 812). The flush now
     * stays in `handed` until its operations are in the queue (a throw before that leaves it there, and the `finally`
     * only takes back out what was put in), the marks are undone at the start of the next copy of it (a `finally` cut short
     * leaves them for that), and the operations were returned to the caller, which put them into the queue: a throw
     * between the two (a replaced `push`, a call the stack could not make) lost them too.
     * REQ-C103 (pw2, RWP-B1): a copy can run inside another one (a close() from an element's `toJSON`, a `captured` getter,
     * a Proxy trap of the array copies the stop's final flush): it gives the outer copy its flush and its marks back when
     * it ends. It set them to null: the outer copy's next element that ran out of stack was taken for no operation at once
     * (`takeOp` read no flush, so no copy again), and what it marked afterwards was not put back (reviewer B's e1, e1b: the
     * edit was in no account). REQ-C58, REQ-C103 point 2: once the session stopped (inside the copy, or before it at the end
     * of a step of the closed session), the operations are not the queue's, which the stop took (or owes): they are
     * reported on their own (`unreported`); a stop's own copy (`stop`, `unconfirmed`) puts them with the queues it takes
     */
    private copyHanded(stop = false): { fault: string | null; bare?: true } {
        const at = this.uncopied();
        const r = this.handed[at]!;
        // 07 REQ-C109: what an earlier copy of this flush marked and did not undo (its `finally` was cut short) first
        const stale = this.undoOf.get(r);
        if (stale !== undefined) {
            for (let i = stale.marked.length - 1; i >= 0; i--) this.takenCaptured.set(stale.marked[i]![0], stale.marked[i]![1]);
            if (stale.e !== null) {
                if (stale.from === undefined) this.capturedTaken.delete(stale.e);
                else this.capturedTaken.set(stale.e, stale.from);
                if (!stale.unread) this.capturedUnread.delete(stale.e);
            }
            this.undoOf.delete(r);
        }
        const untaken = this.untaken === null ? null : { ...this.untaken };
        const e = 'error' in r && r.error !== null && (typeof r.error === 'object' || typeof r.error === 'function') ? (r.error as object) : null;
        const marks = { marked: [] as [object, number][], e, from: e === null ? undefined : this.capturedTaken.get(e), unread: e !== null && this.capturedUnread.has(e) };
        const outerCopying = this.copying;
        const outerMarked = this.marked;
        // kept until the flush is taken out of `handed` (a copy taken out never begins again: nothing reads it then)
        this.undoOf.set(r, marks);
        this.marked = marks.marked;
        this.copying = r;
        let to = this.buffer;
        let before = -1;
        try {
            const got = this.takeFlush(r);
            to = stop || !(this.stopping || this._phase === 'closed') ? this.buffer : this.unreported;
            before = to.length;
            // REQ-C46: one by one
            for (let i = 0; i < got.ops.length; i++) arrayPush.call(to, got.ops[i]);
            arraySplice.call(this.handed, at, 1);
            return got.bare ? { fault: got.fault, bare: true } : { fault: got.fault };
        } finally {
            this.copying = outerCopying;
            this.marked = outerMarked;
            if (this.handed[at] === r) {
                // not taken: what it put into the queue comes out, what it told is as it was; the marks wait for the next copy
                if (before >= 0) to.length = before;
                this.untaken = untaken;
            }
        }
    }

    /** REQ-C103, 07 REQ-C109: where the flushes no copy in progress holds begin in `handed` (an outer copy's comes before) */
    private uncopied(): number {
        return this.copying === null ? 0 : arrayIndexOf.call(this.handed, this.copying) + 1;
    }

    /**
     * REQ-C65, REQ-C69: what a flush of the editor hands over, as `attempt` caught it: the operations the session takes
     * from it, and why it failed (null: it did not). What it threw: its `captured` (`capturedOf`). What it returned: a copy
     * (05 REQ-P50, at most MAX_FLUSH_OPS elements), each element checked on its own with 02's `validateOp`, as the server
     * checks a changeset: the operations are taken; an element that is no operation is no edit anybody can send or report
     * (it is counted in the reason), and the flush failed. No array, or a longer one, is a flush that failed with nothing.
     */
    private takeFlush(r: { value: unknown } | { error: unknown }): { ops: Op[]; fault: string | null; bare?: true } {
        if ('error' in r) {
            const c = this.capturedOf(r.error);
            const fault = `${reasonOf(r.error)}${c.bad ? ` (${c.bad})` : ''}`;
            if (c.bad) this.tell(`the editor's flush threw ${fault}`);
            return c.bare ? { ops: c.ops, fault, bare: true } : { ops: c.ops, fault };
        }
        const items = arrayFrom(r.value, MAX_FLUSH_OPS);
        if (items === null) {
            // 05 REQ-P60 (round 19, R19P-B5): refused, it gets REQ-P57's rule at the end of the step (`drain`): in a snapshot
            // welcome the `then` of a thenable that is no promise ran between the final flush and the load (an edit made in
            // it was neither committed nor reported, 10 LIM-183). Round 29: into `refused` at once (`ruled`)
            arrayPush.call(this.refused, r.value);
            const fault = `the editor's flush returned ${shownValue(r.value)}, no array of at most ${MAX_FLUSH_OPS} operations`;
            this.tell(fault);
            return { ops: [], fault };
        }
        const ops: Op[] = [];
        let first: string | null = null;
        let i = 0;
        try {
            for (; i < items.length; i++) {
                // REQ-C71: taken into the session's own copy, or no operation
                const op = this.takeOp(items[i]);
                if (typeof op !== 'string') ops.push(op);
                else first ??= `ops[${i}]: ${op}`;
            }
        } finally {
            // 05 REQ-P60, REQ-P73 (round 28, reviewer B's R28P-B2): a copy cut short (an element ran out of the host's stack: the
            // flush is put back, REQ-C85) gives each element it did not get to, and the one it stopped at, `handled` (a
            // rejected promise among them gets its handler that does nothing; anything else is left alone); what it
            // refused before gets it in `copyHanded`. They waited for the next copy, and a rejected promise among them
            // ended a Node process at the end of the turn (B's p9-exit: exit code 1)
            if (i < items.length) handledEach(items, i);
        }
        if (first === null) return { ops, fault: null };
        const fault = `the editor's flush returned what is no operation: ${items.length - ops.length} of ${items.length} elements (the first: ${first}); the others are reported as discarded`;
        this.tell(fault);
        return { ops, fault };
    }

    /**
     * REQ-C71: one element taken into the session's copy (`copyOf`), or why it is no operation; one refused gets 05
     * REQ-P57's rule at the end of the step (round 19, R19P-B5: `refused`). Round 19 (R19P-B1): one whose copy ran out of
     * the host's stack throws that RangeError, at most RECOPIES times for a flush: `copyHanded` puts the flush back whole, and the next flush or close() copies it
     * again (a pump the heartbeat makes, REQ-C85); after that it is no operation (10 LIM-182 (2))
     */
    private takeOp(x: unknown): Op | string {
        const r = copyOf(x);
        if (r instanceof OutOfStack) {
            const flush = this.copying;
            // REQ-C105 (round 28, R28P-A5): counted once a step; copied again in the step that counted it, it is put back again,
            // uncounted (each copy a step makes again is bounded: REQ-C79's AFTERS, REQ-C103 point 2's one copy at the end
            // of a step), so it is no operation in the third step that copies it, not in the second
            if (flush !== null && this.recopiedIn.get(flush) === this.steps) throw r.error;
            const n = flush === null ? RECOPIES : (this.recopied.get(flush) ?? 0);
            if (n < RECOPIES) {
                this.recopied.set(flush!, n + 1);
                this.recopiedIn.set(flush!, this.steps);
                throw r.error;
            }
            arrayPush.call(this.refused, x);
            return r.reason;
        }
        // round 29: into `refused` at once, also by a copy that throws (`ruled`)
        if (typeof r === 'string') arrayPush.call(this.refused, x);
        return r;
    }

    /** REQ-C71: what the session could not take from the editor, told at the end of this step (`drain`) */
    private tell(msg: string): void {
        if (this.untaken) this.untaken.more++;
        else this.untaken = { msg, more: 0 };
    }

    /**
     * REQ-C42, REQ-C65 (R10P-B2, R10P-B6), REQ-C69 (R11P-B2, R12P-B2): the operations an editor's failure captured (04
     * REQ-AD59): its `captured`, read once (05 REQ-P50; nothing when what it threw has none; `bad` when reading it throws
     * or it is no array of at most MAX_FLUSH_OPS elements), each element taken into the session's copy (REQ-C71; `bad`:
     * those that are no operation). Taken once, two ways (REQ-C69 point 3): by position, the elements of this failure's
     * `captured` taken before (until the next load: a sticky failure thrown again, whose `captured` getter hands out new
     * copies of its operations every time, R12P-B2); and by identity, each operation object once in the life of the
     * session, whatever array it comes in (a new failure with the same operations from every flush, the same array
     * refilled after a load). What one read holds twice is taken twice (two edits; round 16, R16P-B1: it was taken once):
     * an object is taken as often as the one read that holds it most often. An editor that puts one object into the
     * `captured` of two failures, or changes what one failure captured between two loads, has the later one unreported (10
     * LIM-108).
     */
    /** REQ-C75 (round 13, QB2): a failure whose `captured` cannot be read is told the first time it is met before a load */
    private unread(e: object, bad: string): { ops: Op[]; bad: string | null } {
        if (this.capturedUnread.has(e)) return { ops: [], bad: null };
        this.capturedUnread.add(e);
        return { ops: [], bad };
    }

    private capturedOf(e: unknown): { ops: Op[]; bad: string | null; bare?: true } {
        if (e === null || (typeof e !== 'object' && typeof e !== 'function')) return { ops: [], bad: null };
        // REQ-C71: read once; a `captured` that cannot be read, or is no array of at most MAX_FLUSH_OPS elements, is what
        // the editor handed over and the session cannot take
        const got = attempt((): unknown => (e as { captured?: unknown }).captured);
        if ('error' in got) return this.unread(e, `reading what it captured threw ${reasonOf(got.error)}`);
        // REQ-C106 (round 28, reviewer B's R28P-B1): `bare`: it captured nothing at all (no `captured`), which a snapshot
        // welcome's final flush asks of a failure that is the host's stack running out (`flushEditor`)
        if (got.value === undefined) return { ops: [], bad: null, bare: true };
        const items = arrayFrom(got.value, MAX_FLUSH_OPS);
        // named without reading an element (05 REQ-P54: one that claims too many elements has none read); 05 REQ-P57
        // (round 15, R16SA-4): what was read is dropped, and a promise a getter made for it gets a handler
        if (items === null) {
            handled(got.value);
            return this.unread(e, `what it captured is no array of at most ${MAX_FLUSH_OPS} operations`);
        }
        // REQ-C69 point 3 (R12P-B2): the elements of this failure's `captured` taken before are not taken again
        const from = this.capturedTaken.get(e) ?? 0;
        if (items.length > from) this.capturedTaken.set(e, items.length);
        const ops: Op[] = [];
        let bad = 0;
        let first = '';
        // REQ-C69 point 3 (b), round 16 (R16P-B1): the n-th time an object is in this array (its places taken before by
        // position counted too) is an edit not yet taken when the object was taken fewer than n times before. A read that
        // holds it twice gives two edits; another array holding it again (a new failure with the same operations) gives
        // none. It was "taken before at all": the second of [x, x] was skipped, and that edit was lost (INV-10)
        const seen = new Map<object, number>();
        for (let i = 0; i < from && i < items.length; i++) {
            const x = items[i];
            if (typeof x === 'object' && x !== null) seen.set(x, (seen.get(x) ?? 0) + 1);
        }
        // REQ-C85 (round 17, R17P-B2): what this read marks as taken, and the count before, is put back by `copyHanded` when
        // the copy throws (the host's stack ran out): the failure is in `handed` again, and taken again whole
        const marked = this.marked;
        let i = from;
        try {
            for (; i < items.length; i++) {
                const x = items[i];
                if (typeof x === 'object' && x !== null) {
                    const n = (seen.get(x) ?? 0) + 1;
                    seen.set(x, n);
                    const taken = this.takenCaptured.get(x) ?? 0;
                    if (taken >= n) continue;
                    marked?.push([x, taken]);
                    this.takenCaptured.set(x, n);
                }
                const op = this.takeOp(x);
                if (typeof op !== 'string') ops.push(op);
                else if (bad++ === 0) first = `captured[${i}]: ${op}`;
            }
        } finally {
            // 05 REQ-P60 (round 28, reviewer B's R28P-B2): a copy cut short (the flush is put back): see `takeFlush`
            if (i < items.length) handledEach(items, i);
        }
        return { ops, bad: bad ? `${bad} of what it captured is no operation; the first: ${first}` : null };
    }

    /**
     * What has not been confirmed, taken out of the queues and what the editor handed over (its final flush, asked for
     * before this: `finalFlush`).
     */
    private unconfirmed(): Lost {
        // also before the first load: what was edited by then is the session's to account for (REQ-C25)
        // final: nothing waits for a report that would come after the session has stopped (04 REQ-AD73). The editor
        // failed: what it had captured before that is reported, as at a snapshot (REQ-C42, read with `capturedOf`); the
        // rest is still reported. What it returned that is no list of operations is nothing to report (REQ-C65)
        // REQ-C85 (round 17, R17P-B2): copied into `buffer`, oldest first, before anything is taken out of the queues: a copy
        // that throws leaves the queues as they were and the rest in `handed`, for the close() the stop then owes it to
        // REQ-C103: a stop from inside a copy takes the flushes after the one that copy holds (`uncopied`)
        while (this.handed.length > this.uncopied()) this.copyHanded(true);
        const f = this.inflight;
        // handed to a connection and not answered: it may have arrived
        const sent = f !== null && f.wired && !f.refused;
        // REQ-C51: what a snapshot welcome took and has not reported yet comes first; taken once. 07 REQ-C109 (round 29): the
        // caller forgets it once what this returns is owed (`repay`, `fatal`); forgotten here, a throw before that lost it
        const untold = this.untold ?? { discarded: [], uncertain: [] };
        return { discarded: [...untold.discarded, ...(f && !sent ? f.ops : []), ...this.buffer], uncertain: [...untold.uncertain, ...(f && sent ? f.ops : [])] };
    }

    /**
     * Tell the others something about this user (a selection, a name). Not part of the document. Paced: at most
     * one frame per PRESENCE_INTERVAL_MS, the latest state at the end of the interval (REQ-C41). A state the server
     * would refuse is refused here (REQ-C27): it would be sent again after every reconnect, and refused again.
     */
    setPresence(state: JsonObject | null): void {
        // REQ-C44 (R6P-A5): first, so that what follows does not recurse over a state of any depth; the server refuses
        // a deeper one (05 REQ-P30), which would otherwise be sent again after every reconnect
        // REQ-C80 (round 14, B's doubt QB3): both walks look at no more values than the text may have characters, and a state
        // whose text would hold more values than that is too large: shared sub-objects made the walks take 2^n steps
        // (a diamond 30 levels deep: a minute), and `JSON.stringify` after them
        // Round 15: what `JSON.stringify` writes is what is checked, so an object with a `toJSON` is one value whose own
        // members are not walked (R15P-B4: a selection that refers back to its editor was refused, its text taken by the
        // server); `null`, whose text no limit applies to (REQ-C27 point 1), is one value under a limit of 0 too (R15P-B6)
        const most = this.limits.MAX_PRESENCE_CHARS;
        if (nestsDeeperThan(state, MAX_PRESENCE_DEPTH, most + 1, true)) throw new Error('presence state is nested too deeply');
        if (valuesMoreThan(state, Math.max(most, 1))) throw new Error('presence state is too large');
        // REQ-C27 point 1 (R8P-B4): the server parses the text, so what counts is what `JSON.stringify` makes of the
        // state (a `toJSON` included); undefined, a function or a symbol make no text at all. Round 20 (R20P-B3, 05
        // REQ-P67): written within the budget: what a `toJSON` gives is counted as it is written, and the writing stops
        // once the text is sure to be too long (a diamond or a typed array a `toJSON` gave was written whole first: 1.3 s
        // and 537 MiB for 24 levels, 5.8 s for 5 * 10^7 elements). `null` is one character under any limit (R15P-B6)
        // Round 21 (R21P-A1, 05 REQ-P67): keys counted too; what the engine would refuse to write (a cycle a `toJSON` gave, a
        // BigInt) is refused here, not by the engine's TypeError
        const text: unknown = writtenWithin(state, Math.max(most, 1));
        if (text === TOO_LONG) throw new Error('presence state is too large');
        if (text === NOT_JSON) throw new Error('presence state cannot be written as JSON: it holds a cycle or a BigInt');
        if (typeof text !== 'string') throw new Error('presence state must be an object or null');
        if (text !== 'null' && text.length > this.limits.MAX_PRESENCE_CHARS) throw new Error('presence state is too large');
        // REQ-P29: the server refuses a frame with such a key before reading it. REQ-C60 (R9P-B3): so is the text here,
        // before it is read: reading it built, in an engine with LIM-46's defect, the shape that engine reads wrong, and
        // frames of the server read afterwards in this process were refused. REQ-C73 (round 13): read by 05 REQ-P58, which
        // looks for such a key first, and reads again what this engine misread (a state with an escaped key in a process
        // where the host built that shape was sent with the wrong key, and the server refused the frame)
        // REQ-C27 point 1 (R8P-B4): the server parser's own predicates on what it will read (05 REQ-P30: an object or
        // null, at most MAX_PRESENCE_DEPTH deep); the text is at most MAX_PRESENCE_CHARS long, so reading it is cheap
        const read = parseWritten(text);
        if ('fault' in read) throw new Error(read.fault.startsWith('has a key with a backslash') ? 'presence state has a key with a backslash' : `presence state cannot be read back: its text ${read.fault}`);
        const value: unknown = read.value;
        if (value !== null && !isObject(value)) throw new Error('presence state must be an object or null');
        if (nestsDeeperThan(value, MAX_PRESENCE_DEPTH)) throw new Error('presence state is nested too deeply');
        // REQ-C27 point 1 (round 22, R22P-B2, 05 REQ-P68): what the server measures is the state as it read it, written
        // again (its canonical text), and so does this, and that text is what is sent: it writes itself again unchanged,
        // so the two measure the same text. A raw JSON value (`JSON.rawJSON`) is written as the host gave it, and read
        // back as a number or a string: `1e5` is 3 characters here and 6 (`100000`) there. A state of 4 007 characters was
        // taken here and refused by the server ("presence: too large") after every welcome: the session never stayed
        // connected, and committed nothing while it was set (reviewer B's q2: 86 connections in 40 minutes)
        const canonical = value === null ? 'null' : JSON.stringify(value);
        if (canonical !== 'null' && canonical.length > this.limits.MAX_PRESENCE_CHARS) throw new Error('presence state is too large');
        // REQ-C44: what is sent, now and after every reconnect, is the text checked here, not the object, which the
        // application may change afterwards; a state whose text is `null` is none, as the server reads it
        this.myPresence = value === null ? null : canonical;
        // 07 REQ-C107 (round 29): owed until it goes out, or a welcome will send it (`pacePresence`, `presenceNow`)
        this.presenceDue = true;
        // REQ-C68: the frame goes out at the end of the step it is called in
        if (this.stepping) this.after.presence = true;
        else this.step(() => this.pacePresence());
    }

    /**
     * Collect local changes and send what can be sent. Called by itself when the editor reports changes. REQ-C68: from
     * inside a step (a listener, the editor, an option, the transport), after it.
     */
    pump(): void {
        if (this.stepping) this.after.pump = true;
        else this.step(() => this.pumpNow());
    }

    /**
     * `again`: the pump asked for in a step, done after it (`drain`). REQ-C68 point 1, REQ-C79: the pump that one's own
     * `flush` asks for is part of it; one asked for in the `flush` of a pump done in the step (`pump()` itself, an ack's)
     * is done once after the step (an edit made after the editor took its changes: session.r10's S07)
     */
    private pumpNow(again = false): void {
        // REQ-C67: a pump from anywhere serves an edit a deferred one was asked for (a `schedule` that never calls back)
        this.pumpScheduled = false;
        if (this._phase === 'closed' || !this.loaded) return;
        let goes: boolean;
        try {
            goes = this.flushEditor();
        } catch (e) {
            // REQ-C85 (round 17, R17P-B2): what is no failure of the editor (a RangeError: the host's stack ran out in the flush
            // or its copy) reloads nothing: the throw goes on, and the next flush (a pump, the heartbeat's) takes what the
            // copy left in `handed`; reloading for it was left half-way by the same stack (`resyncing`, and no hello)
            handled(e);
            if (!(e instanceof FlushFailed)) throw e;
            this.resync('capture-failed', reasonOf(e));
            return;
        } finally {
            // REQ-C68 point 1, REQ-C79: a pump asked for inside the flush of a pump done after a step is that one (an editor
            // that asks for a pump in every flush would be flushed for ever). Round 15 (R15P-B3, REQ-C67): once in a step it
            // is done again after it (an edit the editor made after it took its changes, which a synchronous `schedule` asks
            // for in the flush, waited for the next ack or pong), and the deferred pump it was asked for by is cleared too
            // (left set, it kept every later edit from asking for a pump)
            if (again) {
                this.pumpScheduled = false;
                if (this.after.pump && !this.repumped) this.repumped = true;
                else this.after.pump = false;
            }
        }
        // REQ-C58: stopped from inside the flush; 07 REQ-C109: what it handed over is in `buffer`
        if (!goes) return;
        if (this._phase !== 'live' || this.inflight || this.buffer.length === 0) return;
        if (this._role !== 'writer') {
            this.resync('FORBIDDEN', 'this connection is read-only');
            return;
        }
        // REQ-C68 (round 15, R15P-B1): the clock is read before the batch is taken out of the buffer: a `now` that closes the
        // session finds the edits in the buffer, which close() reports; read after, they were in no queue (a local of
        // this call) and were reported nowhere
        const sentAt = this.now();
        // 07 REQ-C109 (round 29): looked at before anything is taken (`batchOf`), taken into the changeset in flight in one
        // statement, with no call between taking and having it there that a replaced built-in or the stack could stop
        const batch = batchOf(this.buffer, this.limits);
        if (batch.n === 0) {
            // REQ-C56 (R8P-B6): never under the limits the constructor takes; an empty changeset it built would be
            // committed (06 REQ-S7), acknowledged, and taken again, at the speed of the network, for ever
            this.resync('TOO_LARGE', 'no operation fits into a changeset under the session\'s limits');
            return;
        }
        if (batch.n === 1 && batch.first > this.limits.MAX_FRAME_CHARS - 1024) {
            // one operation that no frame can carry: the server would close the connection on it
            this.resync('TOO_LARGE', 'an operation is too large to be sent');
            return;
        }
        this.inflight = { ops: arraySplice.call(this.buffer, 0, batch.n) as Op[], seq: ++this.seq, sentAt, sends: 0, timeouts: 0, base0: this.serverRev, wired: false, gen: -1 };
        this.stats.submitted++;
        this.sendInflight();
    }

    /** Heartbeat and timeouts. Runs on a timer; simulations call it directly. REQ-C68: from inside a step, after it. */
    tick(): void {
        if (this.stepping) this.after.tick = true;
        else this.step(() => this.tickNow());
    }

    private tickNow(): void {
        if (this._phase === 'closed') return;
        // REQ-C85 (round 17, R17P-B2): what a copy that threw left in `handed` is taken by the next flush; the heartbeat
        // makes one, when no edit or ack did (a HALT in it ends this step at the clock's read below)
        // 07 REQ-C107 (round 29): so is what a pump left in `buffer` with nothing in flight (its clock threw after the flush:
        // `pumpNow` reads it before it takes a batch); it waited for the next edit or ack, a ping without `rev` (not
        // `settled`) has no digest in its answer, so no check took it either
        if ((this.handed.length > 0 || (this.inflight === null && this.buffer.length > 0)) && this._phase === 'live') quietly(() => this.pumpNow());
        const now = this.now();
        if (!this.opened) {
            // a connection that neither opens nor fails is given up like one that went silent
            if (this.wire && now - this.connectAt > this.limits.PING_TIMEOUT_MS) this.giveUp();
            return;
        }
        if (this.hellos > 0 && now - this.helloAt > this.limits.ACK_TIMEOUT_MS) return this.giveUp();
        // REQ-C102 (QSB1): a changeset whose connections the session gave up k times by its own timer is waited for 2^k times
        // as long, and so is silence while it is in flight: its frame may take longer than the timeouts to arrive whole (a
        // slow uplink), and a ping waits behind it
        const f = this.inflight;
        const stretch = f ? 2 ** f.timeouts : 1;
        if (f && this._phase === 'live' && now - f.sentAt > this.limits.ACK_TIMEOUT_MS * stretch) return this.giveUp();
        if (this.pingAt !== null) {
            // A ping is unanswered: nothing at all has arrived since it was sent. Silence is measured from the
            // ping, not from the last frame, so a timer that fires late does not drop a healthy connection (R2P-15).
            if (now - this.pingAt > this.limits.PING_TIMEOUT_MS * stretch) this.giveUp();
            return;
        }
        // the connection has held for a while: the next trouble starts from a short delay again (R2P-7)
        if (this.welcomedAt !== null && now - this.welcomedAt >= this.limits.PING_INTERVAL_MS) this.attempts = 0;
        this.pingAt = now;
        // with nothing unconfirmed, the ping names the revision and the answer carries its digest (REQ-G1)
        // REQ-C90 (round 22, the audit of R22P-B2): the server refuses a ping whose `t` is no finite number (05 REQ-P19), and
        // a clock that gives NaN made every ping, after every welcome, a non-fatal PROTOCOL; the session reads nothing of a
        // pong's `t`
        this.send({ type: 'ping', t: Number.isFinite(now) ? now : 0, ...(this.settled ? { rev: this.serverRev } : {}) });
    }

    // ---- plumbing -------------------------------------------------------------------------------------------

    /**
     * REQ-C68 (round 11, R11P-B1): one step at a time. A step that starts while another one runs (a frame or a close a
     * transport delivers at once, a start()) waits until that one has returned, and then runs, in the order they came;
     * `inline` (close(), a refusal the editor reports): it is part of the step it comes in. A pump(), a tick() and a
     * presence state asked for meanwhile follow, once each (`after`). What a step that waited throws reaches nobody: there
     * is no caller left to take it.
     */
    private step(fn: () => void, inline = false): void {
        if (this.stepping) {
            if (inline) this.halting(fn);
            else this.queued.push(fn);
            return;
        }
        this.stepping = true;
        this.repumped = false;
        this.reticked = false;
        this.afters = 0;
        this.steps++;
        try {
            this.halting(fn);
        } finally {
            try {
                this.drain();
            } finally {
                this.stepping = false;
            }
        }
    }


    /**
     * REQ-C84 (round 16, R16P-B2): runs a step, or the part of one an inline step is; a close() inside a host call made in
     * it ends it where that call returned (HALT)
     */
    private halting(fn: () => void): void {
        try {
            fn();
        } catch (e) {
            // 05 REQ-P62: what was caught is handled first (HALT is no promise: nothing to do)
            handled(e);
            if (e !== HALT) throw e;
        }
    }

    /** REQ-C84: after a host call: closed by it (or before it), the step goes no further */
    private halt(): void {
        if (this._phase === 'closed') throw HALT;
    }

    /** REQ-C84: the clock's `now()`, read in a step: a close() inside it ends the step */
    private now(): number {
        this.halt();
        const t = this.clock.now();
        this.halt();
        return t;
    }

    /**
     * REQ-C84: a timer of the session let go of. Also from `shut` (the session closed already): a close() inside it ends the
     * step only if the session was open before it
     */
    private clear(timer: unknown): void {
        const open = this._phase !== 'closed';
        // round 19 (R19P-B3): a closed session's through `clearClosed` (see `shut`)
        if (!open) return this.clearClosed(timer);
        this.clock.clearTimeout(timer);
        this.halt();
    }

    /**
     * 10 LIM-105 (round 19, R19P-B3): the clock's `clearTimeout` of a closed session. What it throws is ignored: one that
     * kept throwing kept `shut()` from finishing at the end of every step. But a RangeError while the stop's own `shut()` or
     * the one `drain` does again runs (the host's stack may have run out: 05 REQ-P51 cannot tell the two) is thrown, as before
     * the first fix of B3: `shut()` is done again, whole, from the step's frame (REQ-C65). Ignored there, `shut()` went on
     * at the same depth, and the editor's unsubscribe after it ran out of stack too, which `quietly` took for the host's
     * own exception: the registration was never let go of (B's chaos batch c8 on the first fix: 6 worlds of 1 500)
     */
    private clearClosed(timer: unknown): void {
        const r = attempt(() => this.clock.clearTimeout(timer));
        if ('value' in r) return whenRejected(r.value);
        if (!this.shutDone && this.shuts <= RESHUTS && stackOut(r.error, '') instanceof OutOfStack) throw r.error;
    }

    /** REQ-C71: what the session could not take from the editor (one event for a step); REQ-C84: a stop tells it before `closed` */
    private tellUntaken(): void {
        if (this.untaken === null) return;
        const { msg, more } = this.untaken;
        this.untaken = null;
        this.emit('error', { code: 'CAPTURE_FAILED', msg: more ? `${msg} (and ${more} more such failures in the same step)` : msg, fatal: false });
    }

    /** REQ-C68: what waits for the end of a step; what is asked for while a pump, a tick or a pace runs is part of it */
    private drain(): void {
        let rearmed = false;
        // REQ-C103 point 2 (round 27, R27P-A1): whether this end of a step queued its fallback (`afterLeftover`) yet
        let fallback = false;
        // 07 REQ-C109 (round 29): whether this end of a step reported `unreported` (once: a report whose listener could not
        // be called is the fallback's)
        let reported = false;
        for (;;) {
            // 05 REQ-P60 (round 19, R19P-B5): what the session refused in this step gets REQ-P57's rule, after the step (a
            // snapshot welcome's load) and before anything waits; on a closed session too. Round 29: one value at a time,
            // taken out of `refused` once the rule ran (a throw before leaves it there; they were taken out all at once
            // first), each once in the life of the session (`ruled`: a copy that threw refused it, the next copy again);
            // and before the `shut()` below (reviewer B's R29P-B1: a `shut()` that threw left them for the next step, and
            // a rejected promise among them ended a Node process at the end of the turn: exit code 1)
            if (this.refused.length > 0) {
                const v = this.refused[0];
                const object = v !== null && (typeof v === 'object' || typeof v === 'function');
                if (!object || !this.ruled.has(v)) {
                    ruleFor(v);
                    if (object) this.ruled.add(v);
                }
                arrayShift.call(this.refused);
                continue;
            }
            // REQ-C65 (round 18, R18P-B2, R18P-B8): a stop that threw before its `shut()` finished (the host's stack ran out
            // at its call, or inside it) is finished here, at the end of its step (or of what waited, which it may have
            // been), from the step's own frame. It was not: a `shut()` that threw at its call left the session `resyncing`
            // and `stopping` (close() did nothing: `repay` had nothing owed), one that threw inside left it `closed` with a
            // connection, a room member and an editor registration (nobody called it again). Before anything waits runs
            if (this.stopping && !this.shutDone) this.shut();
            // REQ-C84 (round 16, R16P-B2): once closed, nothing that waits is done: it ran on the closed session (a pump, a
            // presence frame). What it could not take was told by the stop (REQ-C71: `tellUntaken`)
            if (this._phase === 'closed') {
                // REQ-C103 (pw2, RWP-B1): a flush put back into `handed` after the stop took the queues (a close() from inside
                // its copy, which then ran out of stack) is the stop's still: reported here, on its own, as REQ-C58 reports
                // such a flush whose copy finished. A stop that owes the queues (`ask`, `again`) takes it with them
                const left = this.handed.length > 0 && this.owed !== 'ask' && this.owed !== 'again';
                if (left || (this.unreported.length > 0 && !reported)) {
                    // REQ-C103 point 2 (round 27, reviewer A's R27P-A1): the fallback first, before anything here can run out
                    // of the stack (once in this call: the step it makes copies whatever is left then), and the copy and the
                    // report are this function's own (`copyHanded` and `emit` ran in this step already). Both were in a
                    // function that ran on this path only, its fallback in that function's `finally`: the first time a
                    // process got here it was compiled here, on what the host's stack had left, which was some 40 KB short;
                    // it threw at its call, before its `try`, nothing was queued, and the edits waited in `handed` of the
                    // closed session for the host's next call (reviewer A's f1-cold: 128 depths of 2 401 at K = 1 000, 1 at
                    // K = 150; none once the function had run on a shallow stack)
                    if (!fallback) {
                        fallback = true;
                        promiseThen.call(nextTurn, this.afterLeftover);
                    }
                    // 07 REQ-C109 (round 29): the copy puts what it takes into `unreported`, the session's until the first
                    // listener of the report is called (`giving`); it was in a local from the copy to that call
                    if (this.unreported.length > 0 && !reported) {
                        reported = true;
                        this.giving = 'unreported';
                        try {
                            this.emit('stopped', { code: 'CLOSED', discarded: this.unreported, uncertain: [] });
                        } finally {
                            this.giving = null;
                        }
                    } else this.copyHanded();
                    continue;
                }
                this.queued.length = 0;
                this.after.pump = this.after.tick = this.after.presence = false;
                this.untaken = null;
                return;
            }
            if (this.untaken !== null) {
                // REQ-C71: first, before what waits
                this.halting(() => this.tellUntaken());
                continue;
            }
            const next = this.queued.shift();
            // REQ-C68 point 1, REQ-C79 (round 14, R14P-B2, QB1): each request is taken before it runs, so that one made while
            // it runs (a `setPresence()` in the transport's `send`, an edit there) is done after it. Taken after it, a
            // state set in `send` was never sent (a peer saw the old one 120 s and four commits later). The request this
            // pump's own `flush` makes is part of it (`pumpNow(true)` takes it after the flush): done again, it followed
            // itself for ever
            // REQ-C104 (round 28, the family of reviewer A's R28P-A1): at most AFTERS requests are done after a step, of all
            // three kinds; one asked for after that is not done here: a pump or a tick is dropped (as the pump's own request
            // that is done no more, REQ-C79: the next pump, or the heartbeat, does what it would have), a presence state goes
            // out from a timer (`presenceLater`: a step of its own). Each kind bounds what it asks of itself (the pump's
            // `repumped`, the tick's `reticked`), but not what they ask of each other: a clock whose `now()` asks for a pump
            // and an editor whose `flush` asks for a tick had them follow each other for ever; with PRESENCE_INTERVAL_MS 0
            // a `send` that sets a state sent frames without end (REQ-C52), in one call of the host's
            if (next) quietly(next);
            else if (this.after.pump) {
                this.after.pump = false;
                if (this.afters++ < AFTERS) quietly(() => this.pumpNow(true));
                else this.pumpScheduled = false;
            } else if (this.after.tick) {
                this.after.tick = false;
                if (this.afters++ < AFTERS) {
                    quietly(() => this.tickNow());
                    // REQ-C104 (round 28, reviewer A's R28P-A1): a tick asked for inside it (a clock whose `now()` calls
                    // tick()) is done once more in this step, and then no more, as the pump's own request: it was done
                    // again for ever, and neither the host's tick() nor the heartbeat's timer returned (A's t1-now-tick)
                    if (this.after.tick) {
                        if (this.reticked) this.after.tick = false;
                        else this.reticked = true;
                    }
                }
            } else if (this.after.presence) {
                this.after.presence = false;
                if (this.afters++ < AFTERS) quietly(() => this.pacePresence());
                else quietly(() => this.presenceLater());
            } else if (!rearmed && this.started && !this.stopping) {
                // REQ-C86 (round 19, R19P-B2): once a step (it may not get as far as arming or connecting: what it does is
                // not done again here), and then what it asked for (a listener of the phase). 07 REQ-C107 (round 29,
                // reviewer B's R29P-B2): the session's chains of timers too (`rearmChains`)
                rearmed = true;
                if (this.wire === null) quietly(() => this.reconnectIfStranded());
                quietly(() => this.rearmChains());
            } else {
                // 07 REQ-C110 (round 29): last, when nothing is left to do (a throw here is the host's stack, and loses nothing)
                quietly(keepWarm);
                return;
            }
        }
    }

    /**
     * 07 REQ-C103 (pw2, RWP-B1): the oldest flush left in `handed` of a closed session whose stop took the queues (`owed` is
     * null, or a `Lost` a stop that threw owes the next close()). It got there because a close() from inside its copy (an
     * element's `toJSON`, a getter, a Proxy trap: host code, REQ-C85) finished the stop, and the copy then ran out of the
     * host's stack and put it back: REQ-C85's "the next flush or close() copies it" had no next flush (`flushEditor` does
     * nothing once closed) and no close() that took it (`repay` had nothing owed), and the edit was in no account (reviewer
     * B's e1, e1b). It is copied at the end of the step (`drain`), and reported on its own (never with the queues: they were
     * reported, and are still there) in a `stopped` event with the code CLOSED, as REQ-C58 reports such a flush whose copy
     * finished; no further call of the host's is needed. A copy there that runs out of the stack too (it is a few frames
     * above the one that did) puts it back again, and the throw goes on to the host's call as in REQ-C85: this is the step
     * on a fresh stack (`drain` queued it before it copied, round 27, R27P-A1) whose end copies it (REQ-C71's RECOPIES bounds
     * the throws: an element still running out there, a host's `toJSON` that throws the stack's RangeError itself, is no
     * operation the third time; what this step throws reaches nobody, `quietly`, as a step that waited). Nothing left: it
     * does nothing (the copy at the end of the step that queued it finished)
     */
    private readonly afterLeftover = (): void =>
        // round 29: all of it inside `quietly`: what it throws rejects no promise nobody handles (the one the intrinsic `then` made)
        quietly(() => {
            if (this.handed.length > 0 || this.unreported.length > 0) this.step(() => undefined);
        });

    /**
     * REQ-C86 (round 19, R19P-B2): started, not stopping, with no connection. The host's stack ran out between letting go
     * of a connection and arming the reconnect (`dropWire`, `onClose`, a `connect` that failed): the session read `live` or
     * `resyncing` with nothing that would ever connect it, and no call of the host's brought it back (10 LIM-182 (3) said
     * one would). None armed: one is armed (`afterClose`). One armed and past due: its callback ran out of the stack
     * before the session's step in it ran, and the session waited for it for ever; it is let go of, and the session
     * connects, as it would have (a clock that is late only has it done a little sooner). A connection made and not yet
     * the session's (`connect` cut short after the transport made it) is not known here: a second is made, and the first
     * one's frames are ignored (its `gen`)
     */
    private reconnectIfStranded(): void {
        if (this._phase === 'closed') return;
        if (this.reconnectDue === null) return this.afterClose();
        if (this.now() <= this.reconnectDue) return;
        this.clear(this.reconnectTimer);
        this.reconnectDue = null;
        this.connect();
    }

    /**
     * 07 REQ-C107 (round 29, reviewer B's R29P-B2 and its family): what goes on only from a timer of the session's, armed
     * again at the end of a step if the step that should have armed it threw on the way (the clock threw once in its
     * `now()`, `setTimeout` or `clearTimeout`; the host's stack ran out): the heartbeat (none armed: the session never
     * pinged again, and a connection that did not answer was never given up), a catch-up's next slice and the frames
     * behind it (the session stayed `offline`), the latest presence state (it waited for the host's next one; it goes out
     * from a timer, as one asked for past AFTERS, REQ-C104). The reconnect is REQ-C86's (`reconnectIfStranded`); a
     * back-off timer of a resync that was lost has its hello given up by the heartbeat (`ACK_TIMEOUT_MS`), and the
     * deferred pump by the next pump of any kind. A throw here (the clock again) is the next step's to try again
     */
    private rearmChains(): void {
        if (this._phase === 'closed') return;
        if (this.tickTimer === undefined) this.armTick();
        if (this.sliceTimer === undefined && (this.catchup !== null || this.held.length > 0)) this.armSlice();
        if (this.presenceDue && this.presenceTimer === undefined) this.presenceLater();
    }

    /**
     * A timer of the session (REQ-C68: each one a step). REQ-C51 point 3, REQ-C78 (round 14, R14P-B1): none once the
     * session has stopped, wherever it stopped: an option called on the way here (`random` for the back-off, the clock's
     * `now`, `clearTimeout`) may have closed it after the caller looked, and the clock's `setTimeout` itself may close it
     * before it hands the timer back (QB5): that timer is taken back at once.
     */
    private later(fn: () => void, ms: number): unknown {
        // 07 REQ-C107, 05's summary (round 28, reviewer B's QB3): what the step throws reaches nobody (`quietly`), as a step that waited
        // (REQ-C68): the timer has no caller to give it to. A host's `toJSON` that threw the stack's RangeError at the closed
        // session's copy (REQ-C103 point 2) let it out of the timer's callback, into the runtime (an uncaught exception)
        // REQ-C84 (round 16): a step that goes on after the session closed ends here (HALT) instead of arming nothing
        this.halt();
        const timer = this.clock.setTimeout(() => quietly(() => this.step(fn)), ms);
        if (!this.isClosed()) return timer;
        this.clock.clearTimeout(timer);
        throw HALT;
    }

    private emit<K extends keyof SessionEvents>(event: K, ...args: Parameters<SessionEvents[K]>): void {
        // REQ-C84 (round 16, R16P-B2): a listener that closed the session ends the event (the listeners after it do not hear
        // it) and the step; the events of a stop itself (`closed`, `stopped`) are emitted when it is closed already
        const open = this._phase !== 'closed';
        // REQ-C84, REQ-C51 point 1 (round 17, R17P-B1): but `resync`, the one report of what a snapshot welcome took from the
        // queues (close() does not report it again), is heard by every listener it was emitted to: a listener before the
        // others that closed the session left them with no account of those edits (08 INV-10). The step still ends after it
        const all = event === 'resync';
        // REQ-C85 (round 18, R18P-B1): the account this event gives (`giving`), taken by this emit alone. It is the host's
        // from the moment the first listener is called, and the session's until then: the host's stack could not hold the
        // `emit` or the listener's call (which `quietly` takes for the listener's own throw), and the edits, cleared before,
        // were nowhere. A close() inside the listener is told of nothing (it is cleared before the listener runs)
        // 07 REQ-C109 (round 29): only by the event it was set for (`stopped`: what a stop owes, what a copy took after the
        // stop; `resync`: what a snapshot welcome took), each set right before its own `emit`: one left set by a throw
        // before that `emit` (its caller's `finally` cut short) was taken by the next event of any kind, a `phase` in the
        // guard's resync, and the account it stood for was cleared by a listener that was never told of it
        let giving = (event === 'stopped' && this.giving !== 'untold') || (event === 'resync' && this.giving === 'untold') ? this.giving : null;
        if (giving !== null) this.giving = null;
        const give = (): void => {
            if (giving === 'owed') this.owed = null;
            else if (giving === 'untold') this.untold = null;
            else if (giving === 'unreported') this.unreported = [];
            giving = null;
        };
        const fns = [...this.listeners[event]];
        if (fns.length === 0) give();
        // REQ-C28: what a listener throws, and the rejection of what it returns, is ignored (05 REQ-P51)
        for (const fn of fns) {
            if (open && !all) this.halt();
            quietly(() => {
                give();
                return (fn as (...a: unknown[]) => unknown)(...args);
            });
        }
        if (open) this.halt();
    }

    /** REQ-C47: a local edit the editor refused before it happened; a copy goes to the application */
    private onRefusedEdit(r: EditRefusal): void {
        if (this._phase === 'closed') return;
        this.stats.refused++;
        // REQ-C65 (round 10): each member read once (05 REQ-P50): a refusal whose members cannot be read threw into the
        // editor's call of this callback
        const reason = memberOf(r, 'reason');
        const op = memberOf(r, 'op');
        const mutation = memberOf(r, 'mutation');
        const sheet = memberOf(r, 'sheet');
        this.emit('refused', { reason: typeof reason === 'string' ? reason : reasonOf(reason), ...(op !== undefined ? { op: op as Op } : {}), ...(mutation !== undefined ? { mutation: mutation as string } : {}), ...(sheet !== undefined ? { sheet: sheet as string } : {}) });
    }

    /**
     * REQ-C51 (R7P-B1, R7P-B6): whether the session is closed, asked again after every event it emits: a listener may
     * have called close(), and then the handler that emitted does nothing more (a method, so that the check is not
     * taken for one already made).
     */
    private isClosed(): boolean {
        return this._phase === 'closed';
    }

    private setPhase(p: Phase): void {
        if (this._phase === p || this._phase === 'closed') return;
        this._phase = p;
        this.emit('phase', p);
    }

    private requestPump(): void {
        // REQ-C84 (round 17, R17P-B4): a closed session calls nothing of the host's, also for an editor that kept calling
        // back after close() (its `onDirty` gave no unsubscribe function, or threw after it registered: outside 04
        // REQ-AD14): such an edit had the session call the `schedule` option
        if (this.pumpScheduled || this._phase === 'closed') return;
        this.pumpScheduled = true;
        // REQ-C67 (round 10): a `schedule` that throws threw into the editor's call of this callback, and no pump came
        // until another one; it is the default then (a microtask). 07 REQ-C107 (round 28, reviewer B's QB3): what the
        // pump throws reaches nobody (`quietly`): the scheduler, a microtask or a timer, has no use for it
        const run = () => quietly(() => this.pump());
        // REQ-C72 (round 13, QB1): with the options as `this` (the session was `this`)
        const r = attempt(() => this.schedule.call(this.given, run));
        if ('value' in r) whenRejected(r.value);
        // REQ-C84 (round 16, R16P-B2): closed inside `schedule`: no pump (called from the editor outside a step too, so
        // no HALT here: a step that made the call looks after it returns)
        else if (!this.isClosed()) queueMicrotask(run);
    }

    /**
     * REQ-C41 (Q3): at most one presence frame per PRESENCE_INTERVAL_MS. A state set within the interval only
     * replaces what goes out at its end, so the server never gets more than a few hundred of them before the
     * heartbeat gives up a connection it does not read.
     */
    private pacePresence(): void {
        if (!this.opened || this.hellos > 0 || this.catchup !== null) {
            // goes out after the next welcome (REQ-C27): not this one's any more (07 REQ-C107, round 29)
            this.presenceDue = false;
            return;
        }
        if (this.presenceTimer !== undefined) return; // the end of the interval sends the latest state
        const wait = this.presenceAt + this.limits.PRESENCE_INTERVAL_MS - this.now();
        if (wait > 0) {
            this.presenceTimer = this.later(() => {
                this.presenceTimer = undefined;
                this.pacePresence();
            }, wait);
            return;
        }
        this.presenceNow();
    }

    /**
     * REQ-C104 (round 28): a presence state asked for after a step had done AFTERS requests goes out from a timer of 0 ms (a
     * step of its own), as the end of an interval sends the latest state: never dropped (a peer saw the old state until
     * the next one, R14P-B2), and never in the same call of the host's
     */
    private presenceLater(): void {
        if (this.presenceTimer !== undefined) return;
        this.presenceTimer = this.later(() => {
            this.presenceTimer = undefined;
            this.pacePresence();
        }, 0);
    }

    /** A presence frame with the latest state, now; it starts a new interval. */
    private presenceNow(): void {
        if (this.presenceTimer !== undefined) this.clear(this.presenceTimer);
        this.presenceTimer = undefined;
        this.presenceAt = this.now();
        this.presenceHeld = this.myPresence !== null;
        // 07 REQ-C107 (round 29): sent (or, with no connection, the next welcome's)
        this.presenceDue = false;
        // the checked text itself (REQ-C44): written as JSON.stringify writes the whole frame (05 REQ-P28)
        this.send(`{"type":"presence","state":${this.myPresence ?? 'null'}}`);
    }

    private armTick(): void {
        this.tickTimer = this.later(() => {
            // 07 REQ-C107 (round 29, reviewer B's R29P-B2): none armed from here on, until the next one is: the end of the step
            // (`drain`, `rearmChains`) arms one if this step did not
            this.tickTimer = undefined;
            if (this._phase === 'closed') return;
            // the next one first, then the tick: a tick that threw (a clock that threw once in its `now()`) armed none, and
            // the session never pinged again, never gave up a connection that did not answer (B's e3a: 0 pings in ten
            // minutes). A tick that closes the session (REQ-C51, R7P-B6: it gave the connection up and a listener of that
            // closed it) lets go of this one in its `shut()`, as of every timer of the session's
            this.armTick();
            this.tickNow();
        }, this.limits.PING_INTERVAL_MS);
    }

    private backoff(n: number): number {
        const { minMs, maxMs } = this.backoffMs;
        return Math.min(maxMs, minMs * 2 ** Math.min(n, 20)) * (0.5 + this.fraction() / 2);
    }

    /** Hand a frame (or its text) to the connection. False: there is none, or it failed (and was dropped). */
    private send(msg: ClientMessage | string): boolean {
        if (!this.wire || !this.opened) return false;
        try {
            this.wire.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
        } catch (e) {
            // 05 REQ-P62 (round 14, R14P-A3): what the connection throws may be a rejected promise
            handled(e);
            // REQ-C84 (round 16): closed inside `send`: nothing more (close() let go of the connection)
            this.halt();
            this.dropWire(true);
            return false;
        }
        // REQ-C84: closed inside `send` (after it wrote the frame, or before): the step ends; what was handed over is
        // accounted for by close() (REQ-C81)
        this.halt();
        return true;
    }

    /**
     * REQ-C64 (round 10, R10P-B1): `connect` that throws, or returns what is no Wire (an object or function whose `send`
     * and `close` are functions, read once: 05 REQ-P50), on the first attempt (from `start`) throws to the caller of
     * start(); on a later one, the attempt failed as a connection that closed at once: an `error` event `CONNECT_FAILED`
     * (not fatal) says why, and the next attempt follows the back-off (REQ-C61). The exception escaped from the reconnect
     * timer, and nothing tried again.
     */
    private connect(first = false): void {
        if (this._phase === 'closed' || this.wire) return;
        const gen = ++this.gen;
        // REQ-C59: a new connection is a new member to the server, with no state
        this.presenceHeld = false;
        this.conns++;
        this.stats.connects++;
        this.connectAt = this.now();
        // REQ-C68: each a step; one the transport calls inside this call, or inside a step of the session (a transport that
        // delivers at once), runs after that step, when the connection is in place. 07 REQ-C107 (round 28, reviewer B's
        // QB3): what the step throws reaches nobody (`quietly`), as a timer's: never into the transport's handler
        const made = attempt(() =>
            Reflect.apply(this.connectTo, this.given, [{
                open: () => quietly(() => this.step(() => {
                    if (gen === this.gen) this.onOpen();
                })),
                message: (raw) => quietly(() => this.step(() => {
                    if (gen === this.gen) this.onMessage(raw);
                })),
                close: () => quietly(() => this.step(() => {
                    if (gen === this.gen) this.onClose();
                })),
            }]) as unknown
        );
        const wire = 'value' in made ? wireOf(made.value) : null;
        if (this.isClosed()) {
            // REQ-C84 (round 16, R16P-B2): closed inside `connect`: what it handed back is let go of, and the step ends (no
            // CONNECT_FAILED, no back-off: they were for a session that goes on)
            if (wire) quietly(() => wire.close());
            else if ('value' in made) whenRejected(made.value);
            throw HALT;
        }
        if (!wire) {
            if ('value' in made) whenRejected(made.value);
            const why = 'error' in made ? `connect threw ${reasonOf(made.error)}` : `connect returned ${shownValue(made.value)}, no Wire`;
            // a close() from inside the call (REQ-C68: the transport's own close comes after it) has stopped the session
            const reported = gen !== this.gen;
            if (!reported) this.gen++;
            if (first) throw 'error' in made ? made.error : new TypeError(why);
            this.emit('error', { code: 'CONNECT_FAILED', msg: why, fatal: false });
            if (!reported && !this.isClosed()) this.afterClose();
            return;
        }
        if (gen !== this.gen) {
            quietly(() => wire.close());
            return;
        }
        this.wire = wire;
    }

    private onOpen(): void {
        // QB1 (round 22, REQ-C84): a stop that threw before it let the connection go (the host's stack ran out in `shut()`)
        // leaves it to the end of the step: its `open` calls nothing of the host's (the token function was called once on
        // a closed session, reviewer B's seed 1201192)
        if (this.stopping || this.isClosed()) return;
        this.opened = true;
        this.pingAt = null;
        this.welcomedAt = null;
        this.hellos = 0;
        this.sendHello();
    }

    private sendHello(): void {
        if (!this.opened) return;
        let token: unknown = this.token;
        if (typeof token === 'function') {
            // REQ-C63 (round 10, R10P-B1): a token function that throws fails this attempt: an `error` event TOKEN_FAILED
            // (not fatal) says why, and the next attempt follows the back-off (REQ-C61), with the token function called
            // again. Its exception escaped into the transport's `open` handler, and a ping went out as the first frame.
            // REQ-C72 (round 13, QB1): with the options as `this` (it had none)
            const r = attempt(() => (token as () => unknown).call(this.given));
            if ('value' in r) whenRejected(r.value);
            // REQ-C84 (round 16): closed inside the token function: no TOKEN_FAILED, no hello
            this.halt();
            if ('error' in r) {
                this.emit('error', { code: 'TOKEN_FAILED', msg: `the token function threw ${reasonOf(r.error)}`, fatal: false });
                if (!this.isClosed()) this.dropWire(true);
                return;
            }
            token = r.value;
        }
        const snapshot = !this.loaded || this.needSnapshot;
        this.hellos++;
        this.helloAt = this.now();
        this.askedSnapshot = snapshot;
        if (token !== undefined && (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS)) {
            // REQ-C43 (R6P-B5): the server refuses every hello with it (AUTH, fatal); said here, with the reason
            const what = typeof token === 'string' ? `a token of ${token.length} characters` : token === null ? 'null' : `${/^[aeiou]/.test(typeof token) ? 'an' : 'a'} ${typeof token}`;
            return this.fatal('AUTH', `the token function returned ${what}; the server takes a string of at most ${MAX_TOKEN_CHARS} characters`);
        }
        this.send({
            type: 'hello',
            v: PROTOCOL_VERSION,
            ot: OT_VERSION,
            unit: this.unit,
            key: this.key,
            conn: this.conns,
            ...(token !== undefined ? { token } : {}),
            ...(snapshot ? {} : { have: { rev: this.serverRev, h: this.hash } }),
            families: [...this.families],
        });
    }

    /**
     * REQ-C49 (R7P-A3): the session gives the connection up by its own timer (no opening, no answer to the hello or
     * to the changeset, a ping unanswered). Nothing says the changeset did it: a room waiting on a slow storage is
     * silent too, and the UNAVAILABLE it sends when the storage fails comes on this connection after it is gone
     * (REQ-C21). So the send on it is not counted. A connection the transport or the server closes still counts
     * (REQ-C24: a changeset that always breaks the connection is given up).
     * REQ-C102 (QSB1): it is counted apart instead (`timeouts`): a slow uplink is silent too, and a healthy server never
     * sees the changeset whole, so nobody else would ever close the connection (a transport that answers the server's
     * pings between the fragments of a long message is not cut, 06 REQ-S41). The next connection waits longer for it
     * (`tickNow`); after the MAX_TIMEOUTS-th, it is given up at its next send (`sendInflight`).
     */
    private giveUp(): void {
        const f = this.inflight;
        if (f && f.gen === this.gen && f.sends > 0) {
            f.sends--;
            f.timeouts++;
        }
        this.dropWire(true);
    }

    /** The send of the changeset in flight, if it was on this connection, is not held against it (REQ-C21). */
    private forgive(): void {
        const f = this.inflight;
        if (f && f.gen === this.gen && f.sends > 0) f.sends--;
    }

    /** Let go of the connection. Frames still on their way from it are ignored. */
    private dropWire(reconnect: boolean): void {
        const w = this.wire;
        this.gen++;
        this.wire = null;
        this.opened = false;
        this.hellos = 0;
        this.welcomedAt = null;
        this.pingAt = null;
        // REQ-C84 (round 16, R16P-B2): the connection taken out of `wire` is let go of first: a close() inside one of the
        // host calls after it ends the step there, and close() no longer sees it (also from `shut`, the session closed)
        if (w) {
            const open = this._phase !== 'closed';
            try {
                w.close();
            } catch (e) {
                // already closed (05 REQ-P62: what it throws is handled)
                handled(e);
            }
            if (open) this.halt();
        }
        this.clear(this.resyncTimer);
        this.forgetConnection();
        if (reconnect) this.afterClose();
    }

    private onClose(): void {
        // REQ-C40: an error the server sent before it closed is heard, even if it was waiting behind a catch-up
        const said = this.heldError();
        if (said) return this.onError(said);
        this.gen++;
        this.wire = null;
        this.opened = false;
        this.hellos = 0;
        this.welcomedAt = null;
        this.pingAt = null;
        this.clear(this.resyncTimer);
        this.forgetConnection();
        this.afterClose();
    }

    /**
     * The connection is gone, and with it an unfinished catch-up and the frames waiting behind it (REQ-C40): the
     * session stays at the revision it reached, and its next hello says so. A presence interval ends too (REQ-C41).
     */
    private forgetConnection(): void {
        this.catchup = null;
        this.held = [];
        this.clear(this.sliceTimer);
        this.sliceTimer = undefined;
        this.clear(this.presenceTimer);
        this.presenceTimer = undefined;
    }

    /** The first error among the frames that wait (REQ-C40). */
    private heldError(): ErrorMessage | undefined {
        for (const raw of this.held) {
            const parsed = parseServerMessage(raw);
            if (parsed.ok && parsed.msg.type === 'error') return parsed.msg;
        }
        return undefined;
    }

    private afterClose(): void {
        if (this._phase === 'closed') return;
        this.setPhase(this.loaded ? 'offline' : 'connecting');
        // REQ-C51 (R7P-B6): a listener of the phase may have closed the session; then nothing is armed
        if (this.isClosed()) return;
        this.clear(this.reconnectTimer);
        const ms = this.attempts === 0 ? 0 : this.backoff(this.attempts - 1);
        // REQ-C86 (round 19): when it falls due
        const due = this.now() + ms;
        this.reconnectTimer = this.later(() => {
            this.reconnectDue = null;
            this.connect();
        }, ms);
        this.reconnectDue = due;
        this.attempts++;
    }

    /**
     * Take a new key, and with it a new client id. What is in flight under the old one can no longer be accounted for by
     * `seq`. `counted`: towards the stop of REQ-C36 (an acknowledgement whose hash differs does not count, REQ-C54).
     */
    private renewId(counted = true): boolean {
        if (counted && ++this.idChanges > MAX_ID_CHANGES) {
            this.fatal('CLIENT_ID', 'could not obtain a client id of its own');
            return false;
        }
        // REQ-C66 (round 10): a generator that fails, or gives what is no key or start, stops the session as REQ-C36 does
        const id = this.drawId();
        if ('fault' in id) {
            this.fatal('CLIENT_ID', `could not make a new key: ${id.fault}`);
            return false;
        }
        this.key = id.key;
        this.client = '';
        this.seq = this.seq0 = id.seq;
        if (this.inflight) this.inflight.orphan = true;
        return true;
    }

    /** Stop for good, and say what had not been confirmed (INV-10; R2P-4). */
    private fatal(code: string, msg: string, known?: Lost): void {
        // REQ-C68 (round 12, B's QB4 and S28): never while a stop is in progress (no fatal error comes from inside the
        // editor's final flush or a listener of the stop: what those call waits until the step is over), so `closed` is
        // the only state that ends it here
        if (this._phase === 'closed') return;
        // taken once: a close() from a listener of the error below is told of nothing again (R5P-B2, INV-10), and
        // does not ask the editor again either: one that fails keeps handing over what it captured (R6P-B3); set
        // before the editor's final flush, for a close() from inside it (REQ-C57, QB5)
        this.stopping = true;
        // REQ-C85 (round 17, R17P-B2): what is unconfirmed is owed (`owed`) from the moment it is known until `stopped` reports
        // it: a final flush, a copy, the `error` event or the tell before `closed` that throws (the host's stack ran out)
        // leaves it to the next close(); the session stops all the same (REQ-C65), and the throw goes on. A close() from
        // inside the stop (the editor's final flush, a listener of the error) is told of nothing (`taking`, R6P-B3): it was
        // `lost` here, a local, from the end of the copy to `stopped`, and a throw on the way lost it. Nothing is caught
        // (05 REQ-P62): the session is shut in a `finally` of a stop that did not get as far as `stopped`, and the throw
        // goes on (one of the shut instead, if the stack ran out in it too)
        this.taking = true;
        let lost: Lost;
        let told = false;
        try {
            if (known !== undefined) lost = known;
            else {
                this.owed = 'ask';
                this.finalFlush();
                this.owed = 'again';
                lost = this.unconfirmed();
            }
            this.owed = lost;
            // 07 REQ-C109 (round 29): what a snapshot welcome took and did not report is in it (and in `known`, LOAD_FAILED)
            this.untold = null;
            this.inflight = null;
            this.buffer = [];
            this.emit('error', { code, msg, fatal: true });
            // REQ-C84 (round 16, B's QB7): what the session could not take (REQ-C71; its final flush too) is told before
            // `closed` and `stopped`; it came after `stopped`, from the end of the step
            this.tellUntaken();
            told = true;
        } finally {
            // round 18 (R18P-B2): a stop that threw on the way is shut by the end of its step (`drain`), from the step's frame
            if (!told) this.taking = false;
        }
        try {
            this.shut();
        } finally {
            this.taking = false;
        }
        // REQ-C55, REQ-C85 (round 18, R18P-B2): reported once the session is shut; a shut() that threw (the host's stack ran
        // out at its call or in it; since round 10 nothing else within the contracts: the clock is trusted, 10 LIM-105, the
        // unsubscribe functions are called through `quietly`) is finished by the end of the step, and the edits are owed to
        // the next close(), as for every other throw of the stop. REQ-C85 (round 18, R18P-B1): owed until a listener of
        // `stopped` is called (`giving`); cleared before the `emit`, an `emit` the host's stack could not hold left them nowhere
        this.giving = 'owed';
        try {
            this.emit('stopped', { code, ...lost });
        } finally {
            this.giving = null;
        }
    }

    // ---- messages -------------------------------------------------------------------------------------------

    private onMessage(raw: unknown): void {
        if (this._phase === 'closed') return;
        // whatever arrives shows that the connection is alive, also a frame that has to wait for its turn (REQ-C11, REQ-C40)
        this.pingAt = null;
        if (this.catchup !== null || this.held.length > 0) {
            // R4P-A4: behind an unfinished catch-up, or behind frames that wait already, a frame waits its turn (REQ-C40)
            this.held.push(raw);
            this.stats.held++;
            return;
        }
        this.sliceWork = 0;
        this.sliceStart = this.now();
        this.guard(() => this.dispatch(raw));
        this.proceed();
    }

    private guard(handle: () => void): void {
        try {
            handle();
        } catch (e) {
            handled(e);
            // REQ-C84 (round 16): the session closed inside a host call: the step ends, nothing is wrong with the frame
            // REQ-C65 (round 18, R18P-B2): nor is a stop that threw (the host's stack ran out in it): the step ends, and its end
            // finishes the stop (`drain`). It was taken for a fault of the frame and resynced: a fatal error whose `shut()`
            // threw at its call left the session `resyncing` and `stopping`
            if (e === HALT || this.stopping) throw HALT;
            // Nothing a server sends may take the session down or leave it half-way (R2P-12): start over from its state.
            this.resync('protocol', `could not handle a message: ${reasonOf(e)}`);
        }
    }

    /**
     * Go on with what waits: the rest of a catch-up, then the frames that arrived meanwhile, in their order. Once
     * the transform work of this slice exceeds CATCHUP_SLICE_WORK, or CATCHUP_SLICE_MS have passed since it began
     * (applying costs time and no transform work, R5P-A1), the rest goes on from a timer, so the thread (the
     * editor's) is given back in between (REQ-C39, R4P-A4). One step is never split: the slice ends after it.
     */
    private proceed(): void {
        const gen = this.gen;
        while (this._phase !== 'closed' && this.gen === gen) {
            const c = this.catchup;
            if (c) this.guard(() => this.catchUpStep(c));
            else if (this.held.length) {
                const raw = this.held.shift();
                this.guard(() => this.dispatch(raw));
            } else return;
            const spent = this.sliceWork > this.limits.CATCHUP_SLICE_WORK || this.now() - this.sliceStart >= this.limits.CATCHUP_SLICE_MS;
            if (spent && (this.catchup !== null || this.held.length > 0)) {
                this.stats.slices++;
                this.armSlice();
                return;
            }
        }
    }

    /**
     * REQ-C39: the rest of a catch-up and the frames behind it go on from a timer. 07 REQ-C107 (round 29, reviewer B's
     * R29P-B2): none armed from the moment it fires; a step that left work waiting and none armed (the clock threw in its
     * `now()` below, in `proceed`, or in its `setTimeout`) has one armed at its end (`drain`, `rearmChains`): it was the
     * only thing that went on with them, and the session stayed `offline` behind a healthy connection (B's e3b)
     */
    private armSlice(): void {
        this.sliceTimer = this.later(() => {
            this.sliceTimer = undefined;
            this.sliceWork = 0;
            this.sliceStart = this.now();
            this.proceed();
        }, 0);
    }

    /** The next entry of an unfinished catch-up; after the last one, what follows a catch-up (REQ-C16, REQ-C39). */
    private catchUpStep(c: CatchUp): void {
        const entries = c.msg.ops ?? [];
        if (this.hellos > 0 || this.needSnapshot) {
            // gave up on the way (a reload, a new hello): the rest of the catch-up does not count any more
            this.catchup = null;
            return;
        }
        if (c.next < entries.length) {
            this.onEntry(entries[c.next++]!);
            // the connection went away, the session stopped or gave up, or there is more
            if (this.catchup !== c || this.hellos > 0 || this.needSnapshot || c.next < entries.length) return;
        }
        this.catchup = null;
        this.caughtUp(c.msg);
    }

    private dispatch(raw: unknown): void {
        const parsed = parseServerMessage(raw);
        if (!parsed.ok) {
            if (this.hellos > 0) {
                // This may have been the answer to the hello; waiting for another one could take for ever.
                this.emit('error', { code: 'PROTOCOL', msg: parsed.error, fatal: false });
                if (this.isClosed()) return; // REQ-C51
                this.needSnapshot = true;
                this.reason ??= 'protocol';
                this.detail ??= parsed.error;
                this.dropWire(true);
                return;
            }
            this.resync('protocol', parsed.error);
            return;
        }
        const msg = parsed.msg;
        // Until the server has answered the newest hello, everything else on the connection belongs to a
        // conversation this session has given up (spec 07 §6.1, REQ-C9).
        if (this.hellos > 0 && msg.type !== 'welcome' && msg.type !== 'error' && msg.type !== 'pong') return;
        switch (msg.type) {
            case 'welcome':
                return this.onWelcome(msg);
            case 'op':
                this.onEntry(msg);
                if (this._phase === 'live') this.pumpNow();
                return;
            case 'ack':
                return this.onAck(msg.seq, msg.rev, msg.h);
            case 'reject':
                if (this.inflight && msg.seq === this.inflight.seq) {
                    this.inflight.refused = true;
                    this.resync(msg.code, msg.msg);
                }
                return;
            case 'check':
                return this.onCheck(msg.rev, msg.digest);
            case 'presence':
                if (msg.leave) this.peerMap.delete(msg.client);
                else this.peerMap.set(msg.client, { client: msg.client, user: msg.user, state: msg.state ?? null });
                this.emit('presence', this.peerMap);
                return;
            case 'pong':
                if (msg.rev !== undefined && msg.digest !== undefined) this.onCheck(msg.rev, msg.digest);
                return;
            case 'error':
                return this.onError(msg);
        }
    }

    private onError(msg: ErrorMessage): void {
        if (msg.code === 'VERSION' || msg.code === 'AUTH' || msg.code === 'NOT_FOUND') return this.fatal(msg.code, msg.msg);
        // REQ-C88 (round 22, R22P-B2, 05 REQ-P68): the server refused the presence state this session sent ("presence:
        // ..."): the session holds none from now on, and sends none after the next welcome (it was sent again, and refused
        // again, after every welcome, if this session's check and the server's ever disagree). The tidy fix (R24P-B1): the
        // state is dropped before the `error` event, so that a state the host sets again from its listener, where it hears
        // why, is the one kept (dropped after the event, it was lost, and never sent after a welcome)
        if (msg.code === 'PROTOCOL' && msg.msg.startsWith('presence:')) this.myPresence = null;
        this.emit('error', { code: msg.code, msg: msg.msg, fatal: false });
        if (this.isClosed()) return; // REQ-C51
        if (msg.code === 'REPLACED') {
            // This is the connection the session is using, and it never has two: somebody else said
            // hello with this session's key. Go on under a key of its own (R2P-3); the two would
            // otherwise push each other out for as long as neither commits anything.
            if (!this.renewId()) return;
        } else if (msg.code === 'PROTOCOL') {
            // the server will not go on with this conversation: come back for its state
            this.needSnapshot = true;
            this.reason ??= 'protocol';
            this.detail ??= msg.msg;
        } else if (msg.code === 'UNAVAILABLE') {
            // The server says the fault is its own (R2P-7): the changeset it did not answer on this
            // connection is not held against the changeset.
            this.forgive();
        }
        this.dropWire(true);
    }

    private onWelcome(msg: Welcome): void {
        if (this.hellos === 0) return; // not asked for
        if (--this.hellos > 0) return; // a newer hello is on its way; its answer counts
        this.welcomedAt = this.now();
        // The id follows from the key. If the server derives another one than before, what was sent under the
        // old one cannot be matched any more.
        if (this.client !== '' && msg.client !== this.client && this.inflight) this.inflight.orphan = true;
        this.client = msg.client;
        this._role = msg.role;
        this._user = msg.user;
        this._caps = msg.caps;
        this.peerMap.clear();
        for (const p of msg.peers) if (p && typeof p.client === 'string') this.peerMap.set(p.client, p);
        this.emit('presence', this.peerMap);
        // REQ-C51 (R7P-B1): closed by a listener: close() has reported what is unconfirmed, nothing is loaded
        if (this.isClosed()) return;

        if (msg.seq !== 0 && (msg.seq > this.seq || msg.seq <= this.seq0)) {
            // The last changeset the server committed under this id has a number this session never used:
            // somebody else uses the id. Take a new one and start from the server's state (R1P-6, R2P-3).
            if (!this.renewId()) return;
            this.needSnapshot = true;
            this.reason ??= 'protocol';
            this.detail ??= 'client id was in use';
            this.sendHello();
            return;
        }

        if (msg.snapshot === undefined) {
            if (this.askedSnapshot || !this.loaded) return this.resync('protocol', 'the server continued a history it was not asked to continue');
            // A changeset sent under an id that was given up may be among the entries, as somebody else's.
            // Nothing is applied on top of it: the server's state settles what became of it.
            if (this.inflight?.orphan) return this.resync('protocol', 'the client id changed while a changeset was in flight');
            // R4P-A4: the entries are applied in slices of transform work, from `proceed` (REQ-C39); until the last
            // one the session stays where it is (not live) and frames that arrive wait (REQ-C40)
            this.catchup = { msg, next: 0 };
            return;
        }

        // The server's state replaces ours. Everything local that it does not contain is given up, and said so (INV-10).
        // What becomes of the changeset in flight:
        //   never handed to a connection, or rejected         -> not committed
        //   sent under a client id that was given up          -> cannot be known
        //   the server's last seq for this client is its seq  -> committed (seqs are not shared, see firstSeq)
        //   last sent on this very connection                 -> not committed: the server handled it before
        //                                                        this hello, and does not forget a client that is connected
        //   the server remembers every changeset committed after the revision it was first sent on -> not committed
        //   otherwise the server may have forgotten it        -> cannot be known (R2P-6)
        const mine = this.inflight;
        let fate: 'committed' | 'discarded' | 'uncertain' = 'discarded';
        if (mine) {
            if (!mine.wired || mine.refused) fate = 'discarded';
            else if (mine.orphan) fate = 'uncertain';
            else if (msg.seq === mine.seq) fate = 'committed';
            else if (mine.gen === this.gen) fate = 'discarded';
            else if (mine.base0 + 1 >= msg.forgot) fate = 'discarded';
            else fate = 'uncertain';
        }
        try {
            // final: the load below forgets what the editor still waits for, so it hands over everything now (04 REQ-AD73);
            // into `buffer` (07 REQ-C109). REQ-C58: stopped from inside the flush
            if (!this.flushEditor(true)) return;
        } catch (e) {
            // REQ-C85 (round 17, R17P-B2): what is no failure of the editor (a RangeError: the host's stack ran out) left what
            // the editor handed over in `handed`, or the editor not asked at all; the load below would make the one an edit
            // on the new document and forget the other: this welcome is not taken (guard: the session asks for another one,
            // whose final flush takes both and reports them)
            handled(e);
            if (!(e instanceof FlushFailed)) throw e;
            // the editor failed; what it had captured before it failed (or what of its flush is an operation) is in
            // `buffer` now, replaced below and reported (04 LIM-AD13, REQ-C69)
        }
        // REQ-C85 (round 18, R18P-B1): what an earlier welcome took and did not report (its `resync` cut short before a
        // listener was called, or the step before it) is older: first. It was replaced, and lost
        const left = this.untold ?? { discarded: [], uncertain: [] };
        const discarded = [...left.discarded, ...(mine && fate === 'discarded' ? mine.ops : []), ...this.buffer];
        const uncertain = [...left.uncertain, ...(mine && fate === 'uncertain' ? mine.ops : [])];
        // REQ-C51 (R7P-B1), REQ-C58 (R9P-B1): taken from the queues and not reported yet, before the editor loads: a
        // close() or a fatal error from inside `load` (or from a listener of the events below) reports it (unconfirmed),
        // and then this welcome says nothing more
        this.inflight = null;
        this.buffer = [];
        this.untold = { discarded, uncertain };
        try {
            whenRejected(this.editor.load(bookFromJson(msg.snapshot)));
        } catch (e) {
            // 05 REQ-P62 (round 14, R14P-A3): what the editor throws may be a rejected promise
            handled(e);
            if (this.stopping || this.isClosed()) return;
            // 07 REQ-C109 (round 29): `untold` until the stop owes it (`fatal` forgets it then); forgotten before the call, a
            // call the host's stack could not make lost it
            return this.fatal('LOAD_FAILED', `the document could not be loaded: ${reasonOf(e)}`, { discarded, uncertain });
        }
        // 07 REQ-C106 (round 28, reviewer B's R28P-B1): a welcome taken, the welcomes not taken are counted afresh
        this.rewelcomed = 0;
        // REQ-C69 point 3 (R12P-B2), REQ-C74 (round 13, R13P-B2): the editor's failure ends with this load (04 REQ-AD59),
        // so what was taken of it is forgotten once the editor has loaded, not before: a close() the host made from inside
        // `load` met the same failure (its `captured` giving copies) with the count already gone, and took and reported
        // the edits this welcome had taken a second time
        this.capturedTaken = new WeakMap();
        this.capturedUnread = new WeakSet();
        if (this.isClosed()) return;
        const first = !this.loaded;
        const reason = this.reason ?? 'server';
        const detail = this.detail;
        this.loaded = true;
        this.needSnapshot = false;
        this.reason = undefined;
        this.detail = undefined;
        this.serverRev = msg.rev;
        this.hash = msg.h;
        this.setPhase('live');
        if (this.isClosed()) return;
        if (first) this.emit('ready');
        if (this.isClosed()) return;
        if (!first || discarded.length || uncertain.length) {
            this.stats.resyncs++;
            this.stats.discardedOps += discarded.length + uncertain.length;
            // REQ-C85 (round 18, R18P-B1): `untold` until a listener of `resync` is called (`giving`); cleared before the
            // `emit`, an `emit` the host's stack could not hold left the edits nowhere
            this.giving = 'untold';
            try {
                this.emit('resync', { reason, ...(detail !== undefined ? { detail } : {}), discarded, uncertain });
            } finally {
                this.giving = null;
            }
            if (this.isClosed()) return;
        } else this.untold = null;
        // REQ-C27, REQ-C59 (R9P-B2): a state; or none, when the server holds one of this connection
        if (this.myPresence !== null || this.presenceHeld) this.presenceNow();
        this.pumpNow();
    }

    /** What follows the last entry of a catch-up (REQ-C16), in the slice that applied it. */
    private caughtUp(msg: Welcome): void {
        if (this.serverRev !== msg.rev || this.hash !== msg.h) return this.resync('protocol', 'catch-up does not reach the announced revision');
        if (this.inflight) {
            if (msg.seq >= this.inflight.seq) return this.resync('protocol', 'the server holds a changeset it did not report');
            // REQ-C45 (R6P-B4): not committed, and it never will be under the frame that was lost (the connection that
            // carried it has no say any more, REQ-P2). The transforms of the catch-up may have made it longer than a
            // changeset may be (a removal split around an insert): what does not fit goes back to the front of the
            // buffer, for the changesets after it. It keeps its seq, now naming the part that is resent.
            const rest = [...this.inflight.ops];
            const head = takeBatch(rest, this.limits);
            // REQ-C56 (R8P-B6): what is resent is never a changeset emptied here (never under the constructor's limits)
            if (rest.length && head.length === 0) return this.resync('TOO_LARGE', 'no operation fits into a changeset under the session\'s limits');
            if (rest.length) {
                // 07 REQ-C109 (round 29): what goes back is put before the buffer in a local first, and the two stores that
                // move it call nothing; `appendAll` between them could run out of the host's stack, and what did not fit
                // was then in neither the changeset in flight nor the buffer
                appendAll(rest, this.buffer);
                this.inflight.ops = head;
                this.buffer = rest;
            }
            this.sendInflight(); // R1P-1: resent as it is now, on the revision reached now
            if (!this.opened || this.needSnapshot) return; // the connection broke on the way, or the changeset was given up
        }
        this.setPhase('live');
        if (this.isClosed()) return; // REQ-C51
        // REQ-C27, REQ-C59 (R9P-B2): a state; or none, when the server holds one of this connection
        if (this.myPresence !== null || this.presenceHeld) this.presenceNow();
        this.pumpNow();
    }

    /** A committed changeset, live or while catching up. */
    private onEntry(e: Entry): void {
        if (!this.loaded) return;
        if (e.rev <= this.serverRev) return; // seen already
        if (e.rev !== this.serverRev + 1) return this.resync('protocol', `revision ${e.rev} after ${this.serverRev}`);
        // REQ-P26: the server commits no longer entry; a longer one would cost what the budget below does not bound
        if (e.ops.length > this.limits.MAX_OPS_PER_ENTRY) return this.resync('protocol', `revision ${e.rev} has ${e.ops.length} operations; an entry has at most ${this.limits.MAX_OPS_PER_ENTRY}`);
        if (e.client === this.client) {
            // our own changeset, reported in the history instead of by an ack (REQ-P5)
            if (!this.inflight || e.seq !== this.inflight.seq) return this.resync('protocol', 'the history holds a changeset of ours that is not in flight');
            return this.onAck(e.seq, e.rev, e.h);
        }
        // checked before anything else looks at the operations
        const malformed = validateOps(e.ops, { families: this.familySet });
        if (malformed) return this.resync('apply-failed', malformed);
        if (chainHash(this.hash, e.client, e.seq, e.ops) !== e.h) return this.resync('diverged', `history hash mismatch at revision ${e.rev}`);
        // local changes first: the remote operations must be transformed against all of them
        try {
            // REQ-C58: stopped from inside the flush; 07 REQ-C109: what it handed over is in `buffer`
            if (!this.flushEditor()) return;
        } catch (err) {
            handled(err);
            return this.resync('capture-failed', reasonOf(err));
        }
        // REQ-C35: the work is metered like the server's, with one budget for the changeset in flight and the
        // buffer together; beyond it the session reloads instead of freezing for seconds (R3P-3)
        let remote: Op[] = e.ops;
        let budget = this.limits.MAX_TRANSFORM_WORK;
        const tooMuch = () => this.resync('too-much-work', `revision ${e.rev}: transforming the local changes against it would take more than MAX_TRANSFORM_WORK`);
        if (this.inflight) {
            const r = transformSeq(remote, this.inflight.ops, budget);
            if (r.exceeded) return tooMuch();
            // what a slice of a catch-up has spent (REQ-C39)
            this.sliceWork += r.work;
            if (r.conflict) return this.resync('conflict', `${r.conflict.rule}: ${r.conflict.reason}`);
            budget -= r.work;
            remote = r.A1;
            this.inflight.ops = r.B1;
        }
        if (this.buffer.length) {
            const r = transformSeq(remote, this.buffer, budget);
            if (r.exceeded) return tooMuch();
            this.sliceWork += r.work;
            if (r.conflict) return this.resync('conflict', `${r.conflict.rule}: ${r.conflict.reason}`);
            remote = r.A1;
            this.buffer = r.B1;
        }
        try {
            whenRejected(this.editor.apply(remote));
        } catch (err) {
            // 05 REQ-P62 (round 14, R14P-A3): what the editor throws may be a rejected promise
            handled(err);
            if (this.isClosed()) return;
            return this.resync('apply-failed', reasonOf(err));
        }
        // REQ-C58: closed from inside `apply` (what was unconfirmed was reported then): nothing more
        if (this.isClosed()) return;
        this.serverRev = e.rev;
        this.hash = e.h;
        this.stats.remote++;
        this.emit('commit', { rev: e.rev, own: false, ops: remote });
    }

    private onAck(seq: number, rev: number, h: string): void {
        const mine = this.inflight;
        if (!mine || seq !== mine.seq) return; // an answer to something already settled
        if (rev <= this.serverRev) return;
        if (rev !== this.serverRev + 1) return this.resync('protocol', `ack for revision ${rev} after ${this.serverRev}`);
        // REQ-C1: what the server committed must be exactly what this session has applied locally
        if (chainHash(this.hash, this.client, seq, mine.ops) !== h) {
            // Either the two sides transformed differently, or somebody else commits under this id (R1P-6).
            // In both cases the changeset counts as lost, and this session goes on under an id of its own. REQ-C54
            // (R6T-B2): not counted towards CLIENT_ID: a state that differs again and again is not a key in other hands,
            // and every changeset it costs is reported (uncertain); another holder of the key shows itself in a welcome
            // (REQ-C18) or a REPLACED (REQ-C21), which count
            this.renewId(false);
            return this.resync('diverged', `changeset ${seq} was committed differently from how it was applied here`);
        }
        this.serverRev = rev;
        this.hash = h;
        this.inflight = null;
        this.resyncs = 0;
        this.attempts = 0;
        // REQ-C36: a commit under this key, matched by its hash, shows the key is this session's own
        this.idChanges = 0;
        this.stats.acked++;
        this.emit('commit', { rev, own: true, ops: mine.ops });
        if (this._phase === 'live') this.pumpNow();
    }

    private onCheck(rev: number, digest: string): void {
        if (this._phase !== 'live' || rev !== this.serverRev || this.inflight || this.buffer.length) return;
        try {
            // REQ-C58: stopped from inside the flush
            if (!this.flushEditor()) return;
            // REQ-C20: not settled, no check this time. 07 REQ-C109 (round 29, reviewer B's R29P-B4): what the flush put into
            // `buffer`, a flush put back before (REQ-C85) too; only what this flush returned was looked at, and the edit
            // that waited in `handed` was in the editor's digest and not in the server's: a false `diverged`, the edit
            // reported discarded instead of committed
            if (this.buffer.length > 0) {
                this.pumpNow();
                return;
            }
        } catch (e) {
            handled(e);
            // REQ-C84 (round 16): the pump above ended at a close inside a host call
            if (e === HALT) throw e;
            return this.resync('capture-failed', reasonOf(e));
        }
        // REQ-C65 (round 10): a digest the editor cannot give (it throws, or gives what is no string) is a state the
        // session cannot vouch for: it is reloaded, as one that differs (`capture-failed`, paced by REQ-C3)
        const d = attempt(() => this.editor.digest());
        if ('value' in d) whenRejected(d.value);
        // REQ-C84 (round 16): closed inside `digest`
        this.halt();
        if ('error' in d) return this.resync('capture-failed', `the editor could not give its digest: ${reasonOf(d.error)}`);
        if (typeof d.value !== 'string') return this.resync('capture-failed', `the editor's digest is ${shownValue(d.value)}`);
        if (d.value !== digest) this.resync('diverged', `state differs from the server's at revision ${rev}`);
    }

    private sendInflight(): void {
        const f = this.inflight;
        if (!f) return;
        if (f.sends >= MAX_SENDS) return this.resync('undeliverable', `changeset ${f.seq} could not be delivered`);
        // REQ-C102 (QSB1): waited for on MAX_TIMEOUTS connections (60 + 120 + 240 + 480 s at most), each given up
        if (f.timeouts >= MAX_TIMEOUTS) return this.resync('undeliverable', `changeset ${f.seq} could not be delivered: no answer on ${f.timeouts} connections`);
        f.sends++;
        f.sentAt = this.now();
        f.gen = this.gen;
        // REQ-C24, REQ-C68 (round 15, R15P-B2): counted as handed over before the transport's `send` runs: a close() inside
        // it, after it wrote the frame, reports the changeset uncertain (a network that delivers what was written before
        // the close commits it); set after `send` returned, it was reported discarded and committed too (INV-10). A send
        // that did not hand it over (no connection, a throw) puts back what it was
        const was = f.wired;
        f.wired = true;
        if (!this.send({ type: 'submit', seq: f.seq, base: this.serverRev, ops: f.ops })) f.wired = was;
    }

    /**
     * Give up on being in step: ask for the server's state. Local unconfirmed changes are discarded when it
     * arrives, and reported then. Repeated trouble backs off (REQ-C3).
     */
    private resync(reason: ResyncReason, detail?: string): void {
        if (this._phase === 'closed') return;
        this.reason ??= reason;
        if (detail !== undefined) this.detail ??= detail;
        this.needSnapshot = true;
        if (this.hellos > 0 && this.askedSnapshot) return; // already on its way
        if (!this.opened) return; // the next connection asks for it
        // REQ-C6: the rest of a catch-up does not count any more (a catch-up is unfinished only while `offline`); the
        // frames that wait behind it are handled as before, and those of this conversation ignored (REQ-C9)
        this.catchup = null;
        this.setPhase(this.loaded ? 'resyncing' : 'connecting');
        if (this.isClosed()) return; // REQ-C51 (R7P-B6): closed by a listener of the phase
        const n = this.resyncs++;
        // from here on, frames are ignored until the answer to the hello below
        this.hellos++;
        this.helloAt = this.now();
        this.askedSnapshot = true;
        const go = () => {
            this.hellos--;
            this.sendHello();
        };
        if (n === 0) go();
        else {
            this.clear(this.resyncTimer);
            this.resyncTimer = this.later(go, this.backoff(n - 1));
        }
    }
}
