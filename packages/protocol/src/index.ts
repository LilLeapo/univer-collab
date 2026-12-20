/**
 * Wire protocol (spec 05). One JSON object per text frame, in both directions.
 * Everything that arrives from the network goes through `parseClientMessage` / `parseServerMessage`.
 */
import type { JsonObject, Op } from '@univer-collab/ot';
import { canon, hashStr, indexKeySalt, isObject, OT_VERSION, seedIndexKeys } from '@univer-collab/ot';

export const PROTOCOL_VERSION = 7;
export { OT_VERSION };

export const LIMITS = {
    /**
     * largest frame a client may send, in UTF-16 code units of the JSON text; no committed entry is larger either
     * (05 REQ-P27, R4P-A5). A hub's rooms use the hub's `maxFrameChars` for both, never a value of their own (R5P-A3)
     */
    MAX_FRAME_CHARS: 4 * 1024 * 1024,
    /** what a client packs into one changeset; leaves room for the envelope and for multi-byte text */
    MAX_CHANGESET_CHARS: 2 * 1024 * 1024,
    MAX_OPS_PER_CHANGESET: 2000,
    /**
     * most operations one committed entry may have. A transform may split operations, so an entry can be longer
     * than the changeset it came from; the server refuses one beyond this (TOO_LARGE), a session takes one as a
     * protocol error (R3P-1)
     */
    MAX_OPS_PER_ENTRY: 4000,
    MAX_CELLS_PER_CHANGESET: 200_000,
    /** how many revisions a changeset or a reconnecting client may be behind */
    MAX_BEHIND: 5000,
    /**
     * budget of one transform, metered while it runs (05 REQ-P25): every transform costs `SEQ_WORK`, every pair
     * `PAIR_WORK` plus what the pair's rule walks of its two operations, charged before the rule runs (the table of
     * 05 §14, REQ-P34: rows, keys, cells, style entries, rectangles, each with its weight), every operation passed
     * through one. A unit is what the yardstick of 05 §14 costs, 45 to 55 ns; no shape costs more than 1.5 units of it
     * a unit charged, honest work at most 15 times less (REQ-P35), so the bound is at most about 3 s of CPU (R3P-1,
     * R3P-2, R4P-A1, R4T-A1, R5T-A1, R5T-A2). There is no estimate before it.
     * The same budget bounds what a session spends on one remote entry (07 REQ-C35)
     */
    MAX_TRANSFORM_WORK: 40_000_000,
    /** catch-up larger than this is replaced by a snapshot */
    MAX_CATCHUP_CHARS: 4 * 1024 * 1024,
    /**
     * the entries a room keeps in memory (for transforms and catch-ups) hold at most this many characters of JSON
     * besides at most MAX_BEHIND entries; a client based on an older one gets the state (06 REQ-S43, R3P-8)
     */
    MAX_LOG_CHARS: 32 * 1024 * 1024,
    PING_INTERVAL_MS: 15_000,
    PING_TIMEOUT_MS: 45_000,
    ACK_TIMEOUT_MS: 60_000,
    SNAPSHOT_EVERY: 200,
    /** a snapshot is also taken when the entries committed since the last one exceed this many characters of JSON */
    SNAPSHOT_CHARS: 32 * 1024 * 1024,
    /**
     * a pong carries a digest the room has not computed yet only if it computed none within this interval (R3P-12);
     * the room sends the one it computes to the other members as a check too (06 REQ-S45, R4P-A2)
     */
    DIGEST_INTERVAL_MS: 10_000,
    /**
     * how long a changeset whose append failed waits before it is tried again, doubling with every failure; and how
     * long a document whose storage looks down waits after its first failed probe, doubling with every further one
     * (06 REQ-S44, R5P-A2): from this ...
     */
    APPEND_RETRY_MS: 1000,
    /** ... up to this */
    APPEND_RETRY_MAX_MS: 300_000,
    /**
     * 06 REQ-S168 (round 15, R15P-A1): a writer sent away while its document is down keeps its turn for the document's
     * next try this long: a session comes back within its longest back-off (07 `backoff.maxMs`, at most
     * RECONNECT_MOST_MS) and the time its connection and `hello` take. Round 16 (R16P-A2, 06 REQ-S178, 07 REQ-C82): at
     * least APPEND_WAITER_LEAST_MS (twice RECONNECT_MOST_MS), which is the default; it was 30 s, the longest back-off
     * itself, and 07 let `maxMs` go to 2^31 - 1: a session whose back-off was 45 s or 60 s lost its turn in every gap
     */
    APPEND_WAITER_MS: 60_000,
    /**
     * a changeset whose append failed this often, at least once after the storage had stored something else (another
     * changeset, or a snapshot such as the probe), is refused for good (UNSTORABLE, R3P-9). If nothing else was stored,
     * the room first stores a snapshot before it tries again (06 REQ-S44, R4P-A3, R5P-A2)
     */
    MAX_APPEND_FAILURES: 3,
    MAX_ID_LENGTH: 128,
    MAX_PRESENCE_CHARS: 4096,
    MAX_FAMILIES: 64,
    /** deepest nesting of a frame; deeper JSON is refused before anything walks it recursively */
    MAX_FRAME_DEPTH: 128,
    /** hellos one connection may send within HELLO_WINDOW_MS; each one costs the server a snapshot */
    MAX_HELLOS: 20,
    HELLO_WINDOW_MS: 10_000,
} as const;
export type Limits = { [K in keyof typeof LIMITS]: number };

/**
 * 07 REQ-C82 (round 16, R16P-A2): the longest back-off a session may be given (`backoff.maxMs`), so the longest it waits
 * between two connections (07 §5.4), B in 06 REQ-S168. 07 let it go to 2^31 - 1, and the hub's turn (APPEND_WAITER_MS,
 * 30 s) forgot a writer whose back-off was longer than that before it came back
 */
export const RECONNECT_MOST_MS = 30_000;

/**
 * 06 REQ-S178 (round 16, R16P-A2): the least APPEND_WAITER_MS a hub takes: the longest back-off (RECONNECT_MOST_MS) and as
 * much again for the connection, the `hello` and the changeset sent after the welcome. A hub given 10 s forgot every
 * waiting writer before it came back (an honest writer waited 9 840 s where REQ-S168 says 630 s)
 */
export const APPEND_WAITER_LEAST_MS = 2 * RECONNECT_MOST_MS;

/**
 * REQ-P30 (R6P-A1): the levels a presence state may have. A state sits deepest in a welcome, inside `peers`, inside
 * the peer: three levels below the top of the frame, so a deeper one would make every later member's welcome a frame
 * no session reads. The server's parser refuses a deeper state, and `Session.setPresence` throws on one.
 */
export const MAX_PRESENCE_DEPTH = LIMITS.MAX_FRAME_DEPTH - 3;

/** The longest token a hello may carry (05 §2.1); `Session` throws on a longer one (REQ-C43). */
export const MAX_TOKEN_CHARS = 8192;

/**
 * REQ-P40 (R7P-B8): the longest hello a session following 07 writes: every string field at its longest (the token, the
 * unit, the key, MAX_FAMILIES families, the hash of `have`) with every character written as `\uXXXX`, and 4 096
 * characters for the rest of the frame.
 */
export const MAX_HELLO_CHARS = 6 * (MAX_TOKEN_CHARS + (2 + LIMITS.MAX_FAMILIES) * LIMITS.MAX_ID_LENGTH + 64) + 4096;

/** REQ-P40: the longest presence frame a session writes: its envelope and a state of MAX_PRESENCE_CHARS (07 REQ-C44). */
export const MAX_PRESENCE_FRAME_CHARS = '{"type":"presence","state":}'.length + LIMITS.MAX_PRESENCE_CHARS;

/**
 * REQ-P40 (R7P-B8): whether `raw` is a frame a session following 07 sends again, unchanged, on every attempt, so that a
 * server that refuses it for its length refuses it for ever: its hello (REQ-P31) or its presence state (sent again after
 * every welcome, 07 REQ-C27), each no longer than a session writes it. Read from the start of the text, as the session
 * writes these frames (`JSON.stringify` of the frame; the presence frame around the checked text, 07 REQ-C44); the rest
 * of the text is not looked at. `null` for anything else.
 */
export function unshrinkable(raw: string): 'hello' | 'presence' | null {
    if (raw.startsWith('{"type":"hello",') && raw.length <= MAX_HELLO_CHARS) return 'hello';
    if (raw.startsWith('{"type":"presence","state":') && raw.length <= MAX_PRESENCE_FRAME_CHARS) return 'presence';
    return null;
}

/**
 * 05 REQ-P45 (the OT review's R7T-A1, 02 REQ-M50): the salt of the maps the model keys by row and column indexes, from
 * a random source, unless this process has one already. `ot` takes no randomness itself, and with the salt 0 anyone
 * can choose rows that share a bucket of V8's hash tables (apply then costs several times 02 REQ-M47's bound). Every
 * `Room` (a hub's too) and every `Session` calls this when it is constructed, before it reads any state: the room's
 * state is read from the snapshot's JSON there (the book a hub's `create` returns included), the session's from each
 * welcome. A map keeps the salt it was made with: a host whose own code keeps books with rows (outside a room or an
 * editor loaded by a session) seeds first, with `seedIndexKeys`. A salt set before is kept. REQ-P47 (R9P-B7): whether
 * the salt is random (or was set before); false when neither `crypto` nor `Math.random` gave one in a few draws, and
 * the salt is a fixed one (10 LIM-96).
 */
export function seedIndexKeysOnce(): boolean {
    if (indexKeySalt() !== 0) return true;
    const salt = drawSalt();
    seedIndexKeys(salt ?? FIXED_SALT);
    return salt !== null;
}

/** REQ-P47: the salt of a random source that gives none (10 LIM-96): odd, not 0 in its low 30 bits */
const FIXED_SALT = 0x2545f491 & 0x3fffffff;
/** REQ-P47: draws from each source before the next is tried */
const SALT_DRAWS = 8;

/**
 * 05 REQ-P47 (R9P-B7): a salt that is not 0 (only the low 30 bits are used; one chance in 2^30 a draw is 0), or null.
 * At most SALT_DRAWS draws from `crypto.getRandomValues`, reading the array it was given (it fills that one; what it
 * returns is not looked at: an implementation that returns nothing was a TypeError), a source that is no function or
 * throws skipped; then at most SALT_DRAWS from `Math.random`. A source that gives 0 every time (a stub that fills
 * nothing) made the loop run for ever, and every Room and Session constructor with it. REQ-P52 (R10P-A5, R10P-B3):
 * every read of the two sources goes through `attempt` and `memberOf` (REQ-P50, REQ-P51): `globalThis.crypto` that
 * cannot be read, a `Math.random` that throws (SES's `lockdown()` replaces it with one that does) or gives what is no
 * number from 0 up to 1 (a symbol, a BigInt, an object whose `valueOf` throws) is no source, and the next is tried; the
 * Room and Session constructors threw what it threw.
 */
function drawSalt(): number | null {
    const c = memberOf(globalThis, 'crypto');
    const getRandomValues = memberOf(c, 'getRandomValues');
    for (let i = 0; i < SALT_DRAWS && typeof getRandomValues === 'function'; i++) {
        const a = new Uint32Array(1);
        if ('error' in unawaited(() => getRandomValues.call(c, a))) break;
        const salt = a[0]! & 0x3fffffff;
        if (salt !== 0) return salt;
    }
    for (let i = 0; i < SALT_DRAWS; i++) {
        const r = unawaited(() => Math.random());
        if ('error' in r) break;
        const v: unknown = r.value;
        if (typeof v !== 'number' || !(v >= 0 && v < 1)) break;
        const salt = Math.floor(v * 2 ** 32) & 0x3fffffff;
        if (salt !== 0) return salt;
    }
    return null;
}

/** 05 REQ-P56 (round 11, QB1): the most characters `reasonOf` gives */
export const REASON_CHARS = 2000;

/**
 * 05 REQ-P46 (R9P-B5, R9P-B6): what a caught exception or a rejection says, for a message: an `Error`'s `message`,
 * anything else as `String` writes it (`undefined`, `null`, a string). Never throws: a value `String` cannot convert (an
 * object without a prototype, one whose `toString` throws or returns no string, a revoked proxy) is named as
 * `Object.prototype.toString` names it, and if even that throws, `an unreadable value`. Every place of the server and
 * the session that puts a caught value into a message uses this one function: reading `(e as Error).message` threw a
 * TypeError inside the `catch` for `undefined` and `null` (a storage that rejects with nothing stopped a room for a
 * failed snapshot, which REQ-S10 says must not stop it; an editor that throws nothing made the session resync for
 * ever instead of stopping with LOAD_FAILED).
 */
export function reasonOf(e: unknown): string {
    try {
        // REQ-P56 (round 12, R12P-B5): an array is written by `shownValue`, whose cost is bounded; `String` joined every
        // element (999 references to one long string wrote 2.5 * 10^8 characters before the cut below)
        // REQ-P61 (round 13, R13P-A4): and so is a typed array, a Buffer or a DataView (`String` joined every element of one:
        // 45 ms for 10^7)
        const textOf = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'object' && v !== null && (Array.isArray(v) || ArrayBuffer.isView(v)) ? shownValue(v) : String(v));
        let text: string;
        if (e instanceof Error) {
            const m: unknown = e.message;
            // 05 REQ-P57 (round 15, R16SA-4): a member read and only written as text is dropped; a promise a getter made
            // for it gets a handler (`handled`), or its rejection ended the process
            handled(m);
            text = textOf(m);
        } else text = textOf(e);
        // REQ-P56 (round 11, QB1): at most REASON_CHARS characters (and a mark that more were cut): every message, event and
        // `detail` it goes into is bounded by it, whatever a storage or an editor throws (5 * 10^7 characters went through)
        return text.length > REASON_CHARS ? `${text.slice(0, REASON_CHARS)}… (${text.length} characters)` : text;
    } catch (x) {
        // 05 REQ-P62 (round 14, R14P-A3): what reading a caught value throws (a getter, a `toString`) is handled too
        handled(x);
        try {
            return Object.prototype.toString.call(e);
        } catch (y) {
            handled(y);
            return 'an unreadable value';
        }
    }
}

/**
 * 05 REQ-P51 (round 10, R10P-B1..B5): call a function of the caller's (a callback, a storage method, a random source):
 * what it returns, or what it throws, whatever that is. Every place of the server and the session that calls something it
 * was given and must go on whatever it throws calls it through this, and reads what it caught with `reasonOf` and
 * `memberOf`; nothing of a caught value is read anywhere else.
 */
export function attempt<T>(call: () => T): { value: T } | { error: unknown } {
    try {
        return { value: call() };
    } catch (error) {
        // REQ-P59 (round 13, R14SA-3): what is thrown is never awaited; a promise thrown (`throw log.write(m)`) gets a
        // handler that does nothing, so that its rejection does not end the process
        handled(error);
        return { error };
    }
}

/**
 * 05 REQ-P51 point 2, REQ-P55 (round 11, R11P-B5): `attempt` for a source whose value is used at once and never
 * awaited (a random source, a clock): what it returns gets `whenRejected` too. A random source written as an `async`
 * function (a `vi.fn().mockRejectedValue`, a polyfill) left a rejection nobody handled, which ends a Node process.
 */
export function unawaited<T>(call: () => T): { value: T } | { error: unknown } {
    const r = attempt(call);
    if ('value' in r) whenRejected(r.value);
    return r;
}

/**
 * 06 REQ-S142, REQ-S153 (round 13, R13P-A5): one reading of a clock (through `unawaited`): the time, or what is wrong with
 * it, in words that follow "the clock", and what to hand the operator. A reading that is no finite number (NaN, ±Infinity,
 * anything but a number) is wrong as a throw is: NaN stamped into `seen` made its entry never expire, so the queue's front
 * stood still for ever after the clock had recovered, and a value with a `valueOf` of its own ran the caller's code in
 * every comparison.
 */
export function clockReading(r: { value: unknown } | { error: unknown }): number | { fault: string; error: unknown } {
    if ('error' in r) return { fault: `threw ${reasonOf(r.error)}`, error: r.error };
    const v = r.value;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    return { fault: `gave ${typeof v === 'number' ? String(v) : shownValue(v)}, which is no finite number`, error: v };
}

/**
 * 05 REQ-P50 (round 10, R10P-B2, R10P-B4): one member of a value from outside (a caught exception, a reason of a
 * rejection, what a callback returned), read once: `undefined` when the value is no object or function, when it has no
 * such member (with `own`: no own one), or when reading it throws (a getter that throws, a revoked Proxy, a Proxy whose
 * trap throws). Never throws.
 */
export function memberOf(x: unknown, key: string, own = false): unknown {
    if (x === null || (typeof x !== 'object' && typeof x !== 'function')) return undefined;
    const r = attempt(() => (own && !Object.prototype.hasOwnProperty.call(x, key) ? undefined : (x as Record<string, unknown>)[key]));
    if (!('value' in r)) return undefined;
    // 05 REQ-P57 (round 15, R16SA-4): what is read is never awaited, and most of it is refused and dropped (a `reload`
    // that is not `true`, a `send` that is no function); a promise a getter made for it gets a handler here, at the
    // read, or its rejection ended the process
    handled(r.value);
    return r.value;
}

/**
 * 05 REQ-P50: a copy of an array from outside (what an editor's flush returned, the `captured` of what it threw), each
 * element read once; `null` when it is no array or reading it throws (`Array.isArray` throws on a revoked Proxy, and a
 * Proxy's `length` or element may). REQ-P54 (round 11, R11P-B3): `null` too when its length is more than `most`, the
 * caller's limit, before any element is read: a Proxy whose length is 2^32 - 1 took an hour of CPU, a sparse array of
 * 5 * 10^7 elements most of a second. Never throws.
 */
export function arrayFrom(x: unknown, most: number): unknown[] | null {
    const r = attempt(() => {
        if (!Array.isArray(x)) return null;
        // REQ-P54 (round 12, R12P-A2, R12P-B3, QB1): read once, and a number, or nothing is read: a string "3" was read as 3,
        // and an object whose `valueOf` gave 0 to the check and then Infinity to the loop read without end
        const n: unknown = x.length;
        if (typeof n !== 'number' || !(n <= most)) return null;
        const out: unknown[] = [];
        for (let i = 0; i < n; i++) out.push(x[i]);
        return out;
    });
    return 'value' in r ? r.value : null;
}

/** REQ-P57 (round 12): the intrinsic `then`, taken when this module loads; a later change of `Promise.prototype.then` changes nothing here */
const promiseThen = Promise.prototype.then;
/**
 * REQ-P57 (round 19, R19P-B4): and the `Promise` constructor and its `resolve`, taken when this module loads: a host that
 * replaced `Promise.resolve`, or the global `Promise` with a function that throws, made `settle`, `whenRejected` and
 * `quietly` throw. What the intrinsic `then` reads itself (`Promise[Symbol.species]`) is not taken: a host that makes it
 * throw makes every promise of this realm unusable (10 LIM-113)
 */
const NativePromise = Promise;
const promiseResolve = Promise.resolve.bind(Promise);
const ignore = (): void => {};

/**
 * 05 REQ-P57 (round 12, R12P-B1, R12SA-5): give `p`, if it is a promise of any realm, the two handlers the way `await`
 * gives them, without reading its own `then` (one whose own `then` throws, or is a getter that throws, is a promise like
 * any other). False when `p` is no promise (the intrinsic `then` throws before it does anything), or a promise that
 * cannot be given them: its species constructor cannot be found or made to work (10 LIM-113). Never throws.
 */
function attach(p: unknown, onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void): boolean {
    try {
        promiseThen.call(p, onFulfilled, onRejected);
        return true;
    } catch {
        return false;
    }
}

/**
 * 05 REQ-P59 (round 13, R14SA-3, R13P-B3): a value from outside that nobody awaits (a reason of a failure, what a thenable
 * handed over after its first callback, a value the code read and refused, what a caller's function threw): if it is a
 * promise of any realm, a handler that does nothing, given the way `attach` gives it (its own `then` never read). Anything
 * else is left alone: a thenable that is not a promise rejects nothing until its `then` is called, and nothing here calls
 * it. REQ-P62 (round 14, R14P-A3): the handler handles the reason of its rejection the same way, at most THENABLE_DEPTH
 * deep (a thrown `Promise.reject(Promise.reject(e))`, an `async` function that throws a rejected promise, thrown), and
 * every place of the protocol layer that catches something gives it here first. Never throws.
 */
export function handled(x: unknown, depth = 0): void {
    if (x !== null && (typeof x === 'object' || typeof x === 'function')) attach(x, ignore, depth < THENABLE_DEPTH ? (r) => handled(r, depth + 1) : ignore);
}

/** REQ-P51, REQ-P57: thenables a thenable may hand over, one inside the other, before the rule gives up on it */
export const THENABLE_DEPTH = 8;

/**
 * 05 REQ-P57 (round 12, R12P-B1, R13SA-5): THE rule for a value from outside that may be a thenable (what a callback, a
 * storage method, an observer returned); every helper below and the server's `observe`/`handleRejection` (06 REQ-S30)
 * are this function. Its outcome, as a promise of this realm that never rejects: `{ value }` or `{ error }`.
 * 1. No object or function: the value itself.
 * 2. A promise of any realm: given its handlers as `await` gives them (`attach`), its own `then` never read.
 * 3. Anything else: its `then` read once (reading it throws: that is the error); no function: the value itself (what
 *    was read gets `handled`, round 15, R16SA-4: a getter for `then` that made a rejected promise ended the process).
 *    Otherwise called once, on it, with a function that fulfils and one that rejects (the first call of either counts,
 *    once: R11P-B4); what calling it throws is the error, and what it returns, if it is a promise, gets a handler that
 *    does nothing (R11SA-2). What it is fulfilled with is followed by the same rule, at most THENABLE_DEPTH thenables
 *    deep (a promise is attached at any depth, as point 2 does not run any of its code); deeper is an error.
 * 4. REQ-P59 (round 13, R14SA-3): a promise handed over by a callback after the first, and a promise that is the reason
 *    of a failure (a rejection, what reading or calling `then` threw), is never followed: it gets a handler that does
 *    nothing (`handled`), its own `then` not read. The value handed over and the depth bound are what they were.
 * Not handled, and so a rejection nobody handles (10 LIM-113): a rejected promise this rule cannot reach (inside a
 * `Proxy`, behind more than THENABLE_DEPTH thenables) or cannot give a handler (its species constructor fails), and
 * (round 15, R16SA-4) one a getter or a conversion makes while a value is walked as data or written as text (LIM-113 (d)).
 * A thenable that never calls back leaves the outcome pending (10 LIM-107).
 */
function outcomeOf(x: unknown, depth: number): Promise<{ value: unknown } | { error: unknown }> {
    if (x === null || (typeof x !== 'object' && typeof x !== 'function')) return promiseResolve({ value: x });
    return new NativePromise((resolve, reject) => {
        let done = false;
        const first = (f: () => void): void => {
            if (done) return;
            done = true;
            f();
        };
        // REQ-P59: a reason is never followed; one that is a promise is handled, whether it counts or comes too late
        const fail = (error: unknown): void => {
            handled(error);
            first(() => resolve({ error }));
        };
        if (attach(x, (value) => first(() => resolve({ value })), fail)) return;
        const t = attempt(() => (x as { then?: unknown }).then);
        if ('error' in t) return fail(t.error);
        const then = t.value;
        // round 15 (R16SA-4): a `then` that is no function is read and dropped; a promise a getter made for it gets a
        // handler (`handled`), or its rejection ended the process
        if (typeof then !== 'function') {
            handled(then);
            return first(() => resolve({ value: x }));
        }
        if (depth >= THENABLE_DEPTH) return fail(new TypeError(`a thenable fulfilled with thenables more than ${THENABLE_DEPTH} deep`));
        const made = attempt(() =>
            then.call(
                x,
                (v: unknown) => {
                    // REQ-P59: what a callback after the first hands over is not followed (R11P-B4); a promise gets a handler
                    if (done) return handled(v);
                    // round 18 (R18P-B3): adopted through the intrinsic `then`; `resolve` with a promise reads the live one
                    first(() => promiseThen.call(outcomeOf(v, depth + 1), resolve, reject));
                },
                (error: unknown) => fail(error)
            )
        );
        if ('error' in made) fail(made.error);
        else attach(made.value, ignore, ignore);
    });
}

/**
 * 05 REQ-P51 (round 10, R10P-B1, R11SA-2), REQ-P57 (round 12): what a caller's function returned, when it may be a
 * thenable nobody else awaits (a rejection nobody handles ends a Node process by default): its rejection is handled by
 * the rule of `outcomeOf`, and `onRejected` is told of it (called through `quietly`): a rejection, what reading or
 * calling its `then` threw, a nesting too deep. Never throws (as no call can promise when the caller's stack has run out:
 * 10 LIM-182). Round 17 (R17P-B2, found in the author's final runs): with the caller's stack nearly full the rule itself
 * can run out of it in its promise's executor, which rejects that promise with the RangeError: that rejection is handled
 * here, and `x` is given a handler from the fresh stack of the callback (the rule may not have got as far as giving it
 * one; its `then` is not called again: it may have been called once); neither is told to `onRejected`, as what `x` does
 * is not known. Or the rule ran out of it where it catches (`attach`, which then takes a promise for no promise; reading
 * or calling `then`), and its outcome is that failure while `x` has no handler: so a failed outcome gives `x` one too,
 * from the fresh stack (for a promise the rule did reach, a second handler that does nothing). Before, both were
 * rejections nobody handled (16 in session.r17's sweeps; protocol.r17.test.ts).
 */
export function whenRejected(x: unknown, onRejected?: (e: unknown) => void): void {
    if (x === null || (typeof x !== 'object' && typeof x !== 'function')) return;
    // round 18 (R18P-B3): the intrinsic `then` (REQ-P57 point 2), not the live one: a host that replaced
    // `Promise.prototype.then` after this module loaded made this throw, and so `quietly` and every listener call. Round
    // 19 (R19P-B4): given through `attach`, which never throws: a `Promise[Symbol.species]` that throws (10 LIM-113) left
    // the rule's own promise without the handlers, and this threw
    const given = attach(
        outcomeOf(x, 0),
        (r) => {
            const o = r as { value: unknown } | { error: unknown };
            if (!('error' in o)) return;
            handled(x);
            if (onRejected) quietly(() => onRejected(o.error));
        },
        (e: unknown) => {
            handled(e);
            handled(x);
        }
    );
    if (!given) handled(x);
}

/**
 * 05 REQ-P51 (round 10, R10P-B4, R10P-B5), REQ-P57: call a function of the caller's whose result may be a promise (a
 * storage method, `authenticate`, `create`) and have its outcome as a promise of this realm that never rejects: `{ value }`
 * or `{ error }`. A synchronous throw is a failure like a rejection (a storage that is not `async` and throws: the room
 * stopped for a snapshot it could not store, R10P-B5); a thenable goes by the rule of `outcomeOf`. The value is handed
 * over wrapped, so that nothing reads its `then` again.
 */
export function settle(call: () => unknown): Promise<{ value: unknown } | { error: unknown }> {
    const r = attempt(call);
    return 'error' in r ? promiseResolve(r) : outcomeOf(r.value, 0);
}

/**
 * 05 REQ-P51: call an observer of the caller's (a session's listener, 07 REQ-C28): what it throws is ignored, and so is
 * the rejection of what it returns (`whenRejected`).
 */
export function quietly(call: () => unknown): void {
    const r = attempt(call);
    if ('value' in r) whenRejected(r.value);
}

/**
 * The defaults, with what is given on top; a value given as `undefined` is not given (06 REQ-S55, R7SB-3: spread over
 * the defaults it replaced them, and every comparison with `undefined` is false).
 */
export function limitsWith<T extends object>(defaults: T, given?: Partial<T>): T {
    const out = { ...defaults };
    if (given) for (const [k, v] of Object.entries(given)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
    return out;
}

export type Role = 'writer' | 'reader';

/**
 * Why a changeset was turned down. In every case the client gives up its unconfirmed changes and reloads (spec 07 §6.6, REQ-C15).
 * CONFLICT     no transform rule for it against what was committed meanwhile
 * TOO_OLD      based on a revision the server no longer transforms against, or too much work to transform
 * APPLY_FAILED not valid on the current state
 * INVALID      malformed
 * UNSUPPORTED  uses something this server does not replicate
 * FORBIDDEN    the connection may not write
 * TOO_LARGE    over a size limit (also: transformed into an entry with more than MAX_OPS_PER_ENTRY operations)
 * UNSTORABLE   the storage kept refusing it while it stored other changesets (R3P-9)
 */
export type RejectCode = 'CONFLICT' | 'TOO_OLD' | 'APPLY_FAILED' | 'INVALID' | 'UNSUPPORTED' | 'FORBIDDEN' | 'TOO_LARGE' | 'UNSTORABLE';

/**
 * VERSION, AUTH, NOT_FOUND: the client must stop. PROTOCOL: the client must reload from a snapshot.
 * INTERNAL: the server could not go on with this connection; the client reconnects later.
 * UNAVAILABLE: the server cannot serve the document right now (its storage failed, or it is shutting down).
 * Nothing is wrong with what the client sent; it reconnects later and sends it again.
 * REPLACED: another connection said hello with the same key and took over the client id. A session that gets
 * this on the connection it is using knows that somebody else holds its key, and goes on with a new one.
 */
export type ErrorCode = 'VERSION' | 'AUTH' | 'NOT_FOUND' | 'PROTOCOL' | 'INTERNAL' | 'UNAVAILABLE' | 'REPLACED';

/** A committed changeset, as stored in the log and sent to clients. `seq` counts the changesets of one client. */
export interface Entry {
    rev: number;
    client: string;
    seq: number;
    user: string;
    ops: Op[];
    /** hash of the whole history up to and including this entry (`chainHash`) */
    h: string;
}

export interface Caps {
    /** opaque families the server replicates */
    families: string[];
    /** whether uninterpreted (exclusive) operations are accepted */
    exclusive: boolean;
}

export interface PeerInfo {
    client: string;
    user: string;
    state?: JsonObject | null;
}

export type ClientMessage =
    /**
     * `key` is a secret of the session. The server derives the public client id from it, so nobody who only
     * knows an id (ids are in every `op` and in presence) can speak for that client.
     */
    /**
     * `conn`: the number of this connection among those the session has opened (it grows with every one). A hello
     * replaces a connection of the same client id only if its number is larger (REQ-P24); absent counts as 0.
     */
    | { type: 'hello'; v: number; ot: number; unit: string; key: string; conn?: number; token?: string; have?: { rev: number; h: string }; families?: string[] }
    | { type: 'submit'; seq: number; base: number; ops: Op[] }
    | { type: 'presence'; state: JsonObject | null }
    /** `rev`: sent when the client has nothing unconfirmed; asks for the digest of that revision */
    | { type: 'ping'; t: number; rev?: number };

export type ServerMessage =
    | {
        type: 'welcome';
        rev: number;
        h: string;
        /** the id of this client, derived from the key in its hello */
        client: string;
        /** the highest `seq` of this client the server has committed (0: none it remembers) */
        seq: number;
        /**
         * The server may have forgotten the last changeset of a client if it was committed below this
         * revision; from here on it remembers all of them (0: nothing was ever forgotten).
         */
        forgot: number;
        /** the model at `rev` (`bookToJson`); absent when `ops` continues from what the client has */
        snapshot?: JsonObject;
        ops?: Entry[];
        role: Role;
        user: string;
        peers: PeerInfo[];
        caps: Caps;
    }
    | { type: 'ack'; seq: number; rev: number; h: string }
    | ({ type: 'op' } & Entry)
    | { type: 'reject'; seq: number; code: RejectCode; msg: string }
    | { type: 'check'; rev: number; digest: string }
    | { type: 'presence'; client: string; user: string; state?: JsonObject | null; leave?: boolean }
    /** `rev` and `digest`: the state digest of the revision the ping named, when the server is at that revision */
    | { type: 'pong'; t: number; rev?: number; digest?: string }
    | { type: 'error'; code: ErrorCode; msg: string; fatal: boolean };

/** Hash of a history: the previous hash, who committed, and what. Detects forks, not attackers. */
export function chainHash(prev: string, client: string, seq: number, ops: readonly Op[]): string {
    return hashStr(`${prev}\n${client}\n${seq}\n${canon(ops as never)}`);
}

/*
 * The predicates of the parsers, one per kind of field. The server checks what reaches its frames from elsewhere (a
 * storage, a deployment's functions) with the same ones (REQ-P30; 06 REQ-S73, REQ-S74).
 */
/** a revision, a seq, a number of a connection: a whole number from 0 up */
export const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
/** a unit, a key, a client id, a family: 1 to MAX_ID_LENGTH characters */
export const isId = (x: unknown): x is string => typeof x === 'string' && x.length >= 1 && x.length <= LIMITS.MAX_ID_LENGTH;
/** a history hash or a digest: at most 64 characters */
export const isHash = (x: unknown): x is string => typeof x === 'string' && x.length <= 64;

/**
 * REQ-P39 (R7P-B4): a list of families as a hello and a welcome's `caps` carry it: an array of at most MAX_FAMILIES ids.
 * Every index up to its length holds one: a hole is no id (`every` skips it, `JSON.stringify` writes it as `null`).
 * Each element is read once, and the copy that was checked is returned: what is sent is what was checked. `null` if it
 * is not one. The parsers, the room, the hub and the session check families with this, and nothing else. Round 21
 * (R21P-A3, 05 REQ-P50): read by `arrayFrom`, which never throws: a revoked Proxy, a trap or an element getter that
 * throws, a `length` that throws anything made `new Hub` and `Room.create` throw that, not their RangeError (06 REQ-S76)
 */
export function familiesOf(x: unknown): string[] | null {
    // REQ-P54 (round 12, R12P-B3): the length read once, and a number at most MAX_FAMILIES, or the list is none
    const list = arrayFrom(x, LIMITS.MAX_FAMILIES);
    if (list === null) return null;
    for (const f of list) if (!isId(f)) return null;
    return list as string[];
}

/** 05 REQ-P56 (round 11, QB1): the most members and elements `shownValue` reads of a value */
export const SHOWN_VISITS = 1000;
/**
 * 05 REQ-P56 (round 12, R12P-B5, R12P-A3): the most characters of keys and strings `shownValue` lets `JSON.stringify`
 * write (each string cut to SHOWN_STRING first); with SHOWN_VISITS, at most SHOWN_CHARS + 32 * SHOWN_VISITS characters
 * are written for one name, whatever the value
 */
export const SHOWN_CHARS = 4000;
const SHOWN_STRING = 80;

/** REQ-P61 (round 13, R13P-A4): the intrinsic getters of typed arrays, taken when this module loads */
const typedArrays = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrays, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrays, 'length')!.get!;

/**
 * 05 REQ-P61 (round 13, R13P-A4): a typed array (a Buffer is one), or a DataView, named by its kind and length, no element
 * read: the engine lists every index of one before a replacer sees any (0.4 s for 10^7 elements). Null for anything
 * else. Runs no code of the value's (the intrinsic getters; `ArrayBuffer.isView`); never throws.
 */
function bulkName(v: object): string | null {
    const name: unknown = typedArrayName.call(v);
    if (typeof name === 'string') return `a ${name} of ${typedArrayLength.call(v) as number} elements`;
    return ArrayBuffer.isView(v) ? 'a DataView' : null;
}

/**
 * 05 REQ-P65 (round 16, R16P-B3): how many elements a typed array (a Buffer is one) has, by the intrinsic getter (no code
 * of the value's runs, and a Proxy is none); -1 for anything else. `JSON.stringify` writes every one of them (a Buffer's
 * `toJSON` gives an array of them), and `Object.keys` makes a string for each: 2 * 10^7 of them ran a 512 MB heap out
 */
function typedLength(v: object): number {
    return typeof typedArrayName.call(v) === 'string' ? (typedArrayLength.call(v) as number) : -1;
}

/**
 * 05 REQ-P65 (round 21, R21P-B4): Node's `Buffer.prototype.toJSON` where there is one (taken when this module loads, read
 * by `memberOf`), which gives every element of the Buffer: `valuesMoreThan` counts a typed array whose `toJSON` it is by
 * its elements, any other `toJSON` as one value
 */
const bufferToJSON: unknown = memberOf(memberOf(memberOf(globalThis, 'Buffer'), 'prototype'), 'toJSON');

/** the intrinsic `String.prototype.valueOf`: a brand check, which runs no code of the value's */
const stringValueOf = String.prototype.valueOf as (this: unknown) => string;
/** 05 REQ-P65 (the wrap-up of rounds 25 and 26, R26P-B3): the intrinsic brand checks of a Number and a Boolean object */
const numberValueOf = Number.prototype.valueOf as (this: unknown) => number;
const booleanValueOf = Boolean.prototype.valueOf as (this: unknown) => boolean;
const ownProperty = Object.prototype.hasOwnProperty;

/**
 * 05 REQ-P65 (round 16, R16P-B3): the string a String object (`new String(s)`) holds, or null for anything else.
 * `JSON.stringify` writes one as that string, not by its members, and `Object.keys` of one makes a string for each of its
 * characters (1.6 * 10^7 of them ran a 1 GB heap out). The brand check runs no code of the value's (a Proxy is none). A
 * boxed number or boolean has no members of its own to list. What looking throws (a revoked Proxy, a Proxy's trap for
 * `length`) is handled (REQ-P62) and the value is no String object: the callers go on to list it, and meet the same throw
 * there (`shownValue` never throws).
 * REQ-P71 (round 27, reviewer B's R27P-B1, B's fix-b1b): its own `length` is looked at first, by its descriptor: a String
 * object's is a data member that is not writable, not enumerable and not configurable (StringCreate), and only an object
 * with such a `length` pays for the brand check (a Proxy that claims one, or a host's object made so, still pays for one
 * that throws). An own `length` was enough: every JSON object with the key `length` (any client's, before it is known,
 * in every frame the server parses: `nestsDeeperThan`) paid for a brand check that threw twice (its TypeError and
 * `attach`'s for `handled`) at the default `stackTraceLimit`: a frame of 3.9 MB of `{"length":1}` cost the server 1.35 to
 * 1.65 s of CPU where the same frame with another key cost 24 to 27 ms (B's p5, p6). A JSON object's members are all
 * writable, enumerable and configurable: no brand check throws here for anything a frame holds
 */
function boxedString(v: object): string | null {
    try {
        if (Array.isArray(v)) return null;
        const d = Object.getOwnPropertyDescriptor(v, 'length');
        if (d === undefined || d.writable !== false || d.enumerable !== false || d.configurable !== false) return null;
        return stringValueOf.call(v);
    } catch (e) {
        handled(e);
        return null;
    }
}

/**
 * 05 REQ-P65 (the wrap-up of rounds 25 and 26, R26P-B3): whether `JSON.stringify` writes `v` as one value of no level of
 * its own: a Number or a Boolean object (the number, the boolean it holds; by the intrinsic brand checks, `boxedValue`,
 * which run no code of the value's and throw for anything else, so `nestsDeeperThan` asks only of the objects on the path
 * of a value it found deeper, each once, and then of that value), or what is shaped as a raw JSON value (`rawText`: its
 * text, a number, a string, true, false or null). The brand checks go through `attempt`, which hands what they throw to
 * `handled` (REQ-P62). pw2 (RWP-B3): what a throw costs, `boxedValue`
 */
function writtenAsValue(v: object): boolean {
    if (rawText(v) !== null) return true;
    return boxedValue(v);
}

/**
 * 05 REQ-P65 (pw2, reviewer B's RWP-B3): the `Error` this module found when it loaded. V8 (and JavaScriptCore) take as many
 * frames of the stack as its `stackTraceLimit` for every error the engine makes, and that is most of what a throw costs:
 * each brand check that fails throws twice (its TypeError, and `attach`'s for `handled`), 10.4 us an object at the default
 * 10 frames, 0.11 ms at 100 frames 150 deep (B's d2, d3), where 0 frames cost 2.5 us
 */
const errorType: { stackTraceLimit?: unknown } = Error;

/**
 * 05 REQ-P65 (pw2, RWP-B3): whether `v` is a Number or a Boolean object, by the intrinsic brand checks (exact: by the
 * internal slot, whatever its prototype, its keys or its `Symbol.toStringTag`; no code of the value's runs, a Proxy is
 * none). While they run, the `stackTraceLimit` of `errorType` is 0 when it is a writable data member of its own (reading
 * its descriptor and writing it run no code of anybody's), and is given back after them whatever happens: no code but the
 * two brand checks and `handled` runs meanwhile, so no error made by anybody else has a shorter stack. Where it is not one
 * (another engine; a host that froze `Error` or made it an accessor), the throws cost what that engine or setting makes
 * them cost (10 LIM-222)
 */
function boxedValue(v: object): boolean {
    const d = Reflect.getOwnPropertyDescriptor(errorType, 'stackTraceLimit');
    const quiet = d !== undefined && 'value' in d && d.writable === true;
    if (quiet) errorType.stackTraceLimit = 0;
    try {
        if ('value' in attempt(() => numberValueOf.call(v))) return true;
        return 'value' in attempt(() => booleanValueOf.call(v));
    } finally {
        if (quiet) errorType.stackTraceLimit = d!.value as unknown;
    }
}

/**
 * 05 REQ-P60 (round 28, reviewer B's R28P-B2): `handled` for each of `xs` from `from` on (07: what a copy of the editor's
 * flush that was cut short did not get to, and what it refused before; `copyHanded`, `takeFlush`, `capturedOf`). An object
 * that is no promise costs a brand check that throws (`attach`); while they run, the `stackTraceLimit` of `errorType` is 0
 * as in `boxedValue` (about 2.5 us an element where the default 10 frames cost about 10 us), given back after them
 * whatever happens. What may run meanwhile besides the brand checks is the intrinsic `then`'s look-up of a promise's
 * species (a host's getter of its `constructor`): an error made there has no frames. Never throws (but at its call, where
 * the host's stack has run out)
 */
export function handledEach(xs: readonly unknown[], from: number): void {
    const limit = Reflect.getOwnPropertyDescriptor(errorType, 'stackTraceLimit');
    const hush = limit !== undefined && 'value' in limit && limit.writable === true;
    if (hush) errorType.stackTraceLimit = 0;
    try {
        for (let i = from; i < xs.length; i++) handled(xs[i]);
    } finally {
        if (hush) errorType.stackTraceLimit = limit!.value as unknown;
    }
}

/** REQ-P74: an object that is no promise and whose `then` is no function: it runs nobody's code, and nothing waits on it */
const WARM_ITEMS: readonly unknown[] = [{ then: 0 }];

/**
 * 05 REQ-P74 (round 29, the residue of reviewer A's R29P-A1, reviewer B's QB5; 07 REQ-C110): run once what gives a value
 * its handler (`handledEach`, `handled`, the brand check of `attach`) and REQ-P57's rule for an object (`whenRejected`,
 * `outcomeOf` and its executor), on a value that runs nobody's code: an object that is no promise (the intrinsic `then`
 * throws its TypeError at the brand check, caught) and whose `then` is no function (the rule's outcome is fulfilled at
 * once; its handlers, given as `whenRejected` gives them, are one job that does nothing). `stackTraceLimit` is 0
 * meanwhile, as in `handledEach`. For a
 * caller that keeps them compiled: V8 compiles a function at its first call, drops its bytecode once it has not run in
 * `--bytecode-old-age` (6) major collections, and compiles it again at its next call; where that call is at the end of
 * the host's stack, the compile does not fit and the call throws. Never throws (but at its call, where the host's stack
 * has run out)
 */
export function warmRules(): void {
    const limit = Reflect.getOwnPropertyDescriptor(errorType, 'stackTraceLimit');
    const hush = limit !== undefined && 'value' in limit && limit.writable === true;
    if (hush) errorType.stackTraceLimit = 0;
    try {
        handledEach(WARM_ITEMS, 0);
        whenRejected(WARM_ITEMS[0]);
    } finally {
        if (hush) errorType.stackTraceLimit = limit!.value as unknown;
    }
}

/**
 * 05 REQ-P63, REQ-P67 (round 22, R22P-B1): the text of what is shaped as a raw JSON value (`JSON.rawJSON(text)`, Node 22
 * and later): no prototype, one own key, `rawJSON`, an enumerable data member holding a string of one character or more;
 * null for anything else. `JSON.stringify` writes a raw JSON value as that text, whatever its length, and no replacer
 * sees anything of it: `writtenWithin` and `valuesMoreThan` counted it as one value, so a state that refers 2 000 times to
 * one raw number of 2 * 10^5 digits (a few KB of the host's) was written out to 381 MiB before it was refused, and at
 * 2.7 * 10^5 digits the engine threw its own `RangeError: Invalid string length` (reviewer B's q1). Anything else so
 * shaped (an object the host made so, a Proxy of a raw value) the engine writes as an object holding that text as a
 * string, which is longer, or not at all (a boxed BigInt so shaped: its TypeError): so no value this gives a text for is
 * written shorter than it. The engine's own brand check (`JSON.isRawJSON`) is not taken: these files take nothing of
 * `JSON` but `JSON.stringify` outside the two readers (05 REQ-P58, `parse.r13.test.ts`; the first fix took it, and that
 * audit failed); `writtenWithin` tells the two apart where it matters (the engine walks into the second). Looking runs no
 * code of an object's; of a Proxy's, the trap for an own `rawJSON` and, when it has one, for its prototype, its keys and
 * that member (as REQ-P65's look for `length`). An array, a typed array and a String object (whose keys are their
 * elements) are none.
 * REQ-P72 (round 27, reviewer B's R27P-B2): nor a Number or a Boolean object (`boxedValue`, asked only of an object with
 * no prototype and the one own key): the engine writes one by its internal slot, whatever its prototype and members (a
 * Boolean object as `true` or `false`; a Number object without a prototype is a TypeError of its `ToNumber`). A Boolean
 * object so shaped was taken for its text: a state written as 10 characters (`{"k":true}`) was counted as its `rawJSON`
 * of 5 000, and `setPresence` refused what the server takes (B's p10). No JSON value has no prototype: the server's
 * parse never gets this far
 */
export function rawText(v: unknown): string | null {
    if (v === null || typeof v !== 'object' || !ownProperty.call(v, 'rawJSON')) return null;
    if (Array.isArray(v) || typedLength(v) >= 0 || boxedString(v) !== null || Object.getPrototypeOf(v) !== null) return null;
    if (Reflect.ownKeys(v).length !== 1) return null;
    if (boxedValue(v)) return null;
    const d = Object.getOwnPropertyDescriptor(v, 'rawJSON');
    return d !== undefined && d.enumerable === true && typeof d.value === 'string' && d.value.length > 0 ? d.value : null;
}

/**
 * How a value that failed a check is named in a message: short, whatever it is. REQ-P53 (round 10): never throws: a value
 * `JSON.stringify` cannot write is named by its kind, and one whose kind cannot be told (a revoked Proxy, on which
 * `Array.isArray` throws) is "an object"; it names what was wrong while a failure is handled. REQ-P56 (round 11, QB1):
 * it reads at most SHOWN_VISITS members and elements; a larger value is named by its kind too (an editor's flush that
 * returned an array claiming 2^32 - 1 elements had every one read here, after `arrayFrom` had read none).
 */
export function shownValue(x: unknown): string {
    if (typeof x === 'string') return x.length > 40 ? `a string of ${x.length} characters` : JSON.stringify(x);
    if (typeof x === 'number' || typeof x === 'boolean' || x === null || x === undefined) return String(x);
    if (typeof x !== 'object') return typeof x;
    // REQ-P61: a typed array, a Buffer, a DataView: by its kind, nothing of it read
    const bulk = bulkName(x);
    if (bulk !== null) return bulk;
    // REQ-P65 (round 16): a String object by the string it holds (as a member, below, too)
    const str = boxedString(x);
    if (str !== null) return str.length > 40 ? `a String object of ${str.length} characters` : `a String object (${JSON.stringify(str)})`;
    let visits = 0;
    let chars = 0;
    let listed = 0;
    const copies = new Map<object, unknown>();
    /**
     * REQ-P61 (round 13, R13P-A4): what JSON.stringify writes for an object, made here first, so that the work is bounded
     * and not only the visits. Each object is listed once (`Object.keys`; the engine looks at every own key, the
     * non-enumerable ones too, which no visit counted: 200 references to an object of 10^5 of them, 0.28 s), an array by
     * its length; the keys and elements listed count against SHOWN_VISITS (more: too large); JSON.stringify gets a copy of
     * the members, each read once, in which a typed array or a DataView is already its name (`bulkName`: JSON.stringify
     * calls a member's `toJSON` before any replacer sees it, and a Buffer's built a 5 * 10^7 element array, 1.4 s);
     * another reference to the same object is the same copy (not listed again). Round 15 (05 REQ-P57, R16SA-4): a member
     * is taken as it is held, by its descriptor: a getter is named ("a getter"), never called; a getter read again here,
     * after the code had read the member by name and handled what it gave, made a rejected promise nobody handled.
     */
    // round 16 (05 REQ-P65, R16P-B3): a String object is the string it holds (`Object.keys` of one listed every character
    // before the budget was counted)
    const member = (m: unknown): unknown => (typeof m === 'object' && m !== null ? (bulkName(m) ?? boxedString(m) ?? m) : m);
    const held = (v: object, k: PropertyKey): unknown => {
        const d = Object.getOwnPropertyDescriptor(v, k);
        return d === undefined ? undefined : 'value' in d ? member(d.value) : d.get === undefined ? undefined : 'a getter';
    };
    const written = (v: object): unknown => {
        const known = copies.get(v);
        if (known !== undefined) return known;
        let copy: unknown;
        if (Array.isArray(v)) {
            const n: unknown = v.length;
            if (typeof n !== 'number' || !((listed += n) <= SHOWN_VISITS)) throw new RangeError('too large to show');
            const out: unknown[] = [];
            for (let i = 0; i < n; i++) out.push(held(v, i));
            copy = out;
        } else {
            const names = Object.keys(v);
            if (!((listed += names.length) <= SHOWN_VISITS)) throw new RangeError('too large to show');
            const out = Object.create(null) as Record<string, unknown>;
            for (const n of names) {
                const m = held(v, n);
                if (n === '__proto__') Object.defineProperty(out, n, { value: m, writable: true, enumerable: true, configurable: true });
                else out[n] = m;
            }
            copy = out;
        }
        copies.set(v, copy);
        return copy;
    };
    const r = attempt(
        () =>
            JSON.stringify(x, (k: string, v: unknown) => {
                if (++visits > SHOWN_VISITS) throw new RangeError('too large to show');
                // REQ-P56 (round 12, R12P-B5): what is written counts, not only what is visited: 1 000 members sharing one
                // string of a MiB wrote a GiB here (476 ms) before the text was cut to 80 characters
                chars += k.length;
                const w = typeof v === 'string' && v.length > SHOWN_STRING ? `${v.slice(0, SHOWN_STRING)}…` : typeof v === 'object' && v !== null ? written(v) : v;
                if (typeof w === 'string') chars += w.length;
                if (chars > SHOWN_CHARS) throw new RangeError('too large to show');
                return w;
            }) ?? typeof x
    );
    if ('error' in r) {
        const array = attempt(() => Array.isArray(x));
        return 'value' in array && array.value ? 'an array' : 'an object';
    }
    const text = r.value;
    return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/**
 * Whether a JSON value nests deeper than `max` levels. Walks with a stack of its own: the input is untrusted. An object
 * by its own enumerable members, the ones `JSON.stringify` writes (round 9, reviewer B's QB1: an object whose prototype
 * had a deep enumerable member was taken for a deep state by `setPresence`, though its text is shallow and the server
 * takes it); a value read from JSON has no others. REQ-P63 (round 14, QB3): it walks paths, so `most` bounds the values it
 * looks at; past them it answers false (not found deeper within them): a caller that gives it checks the size too. Round
 * 15 (R15P-B5): it takes no more members of an object or an array than that bound leaves room for, so its work and its
 * stack are bounded by `most` too, not by the width of what it is given; (R15P-B4) with `written`, an object with a
 * `toJSON` function is a value of its own, its members not walked, as `JSON.stringify` writes what that gives. Round 16
 * (REQ-P65, R16P-B3): a typed array (a level, whose elements are numbers) and a String object (a string) are not listed:
 * no kind of object is (but by what its own keys are: an object with many, a Proxy, 10 LIM-169). The wrap-up of rounds 25
 * and 26 (REQ-P65, R26P-B3): with `written`, the depth is that of the text: a value found deeper counts only when it and
 * every object it is inside are written as levels; a Number or a Boolean object and a raw JSON value are written as one
 * value (`writtenAsValue`), so neither is a level, and what is inside one (members of its own) is in no text. Before,
 * each was one more level: a presence state of MAX_PRESENCE_DEPTH levels with `new Number(1)` or `JSON.rawJSON('1')` at
 * the bottom was refused by the session, its text taken by the server (reviewer B's `p5-boxed.mjs`, `pr1.test.ts`). Asked
 * only of the objects on such a value's path, each once (`level`): a value within the limit pays nothing for it.
 */
export function nestsDeeperThan(value: unknown, max: number, most = Infinity, written = false): boolean {
    // [the value, its depth, the index in `listed` of the object it is a member of (-1: none)]
    const stack: [unknown, number, number][] = [[value, 1, -1]];
    // R26P-B3 (`written` only): the objects listed, the index of the one each is a member of, and whether it and every
    // object it is inside are written as levels (0: not known yet, 1: they are, 2: one of them is written as one value)
    const listed: object[] = [];
    const above: number[] = [];
    const level: number[] = [];
    const levels = (at: number): boolean => {
        const path: number[] = [];
        let i = at;
        while (i >= 0 && level[i] === 0) {
            path.push(i);
            i = above[i]!;
        }
        let all = i < 0 || level[i] === 1;
        for (let k = path.length - 1; k >= 0; k--) {
            all &&= !writtenAsValue(listed[path[k]!]!);
            level[path[k]!] = all ? 1 : 2;
        }
        return all;
    };
    let seen = 0;
    while (stack.length) {
        const [v, depth, at] = stack.pop()!;
        if (++seen > most) return false;
        if (v === null || typeof v !== 'object') continue;
        // R16P-B3 (round 16, REQ-P65): a String object is written as one value (a string), a typed array as numbers one
        // level below it: neither is listed (`Object.keys` of either makes a string for every element before the budget
        // below is counted: 2 * 10^7 elements ran a 512 MB heap out)
        if (boxedString(v) !== null) continue;
        // R15P-B4: `written`, the value as `JSON.stringify` writes it: an object with a `toJSON` is what that gives, not
        // its own members (as `valuesMoreThan` counts it)
        if (written && typeof (v as { toJSON?: unknown }).toJSON === 'function') continue;
        if (depth > max) {
            // R26P-B3: with `written`, only a level inside levels. pw2 (RWP-B3): the path first, which is asked once for all
            // the values below it (`level`): what is inside a value (B's d2: 4 000 members of one Number object) asks nothing
            // more of its own
            if (!written || (levels(at) && !writtenAsValue(v))) return true;
            continue;
        }
        if (typedLength(v) >= 0) continue;
        let me = -1;
        if (written) {
            me = listed.push(v) - 1;
            above.push(at);
            level.push(0);
        }
        // R15P-B5 (round 15): no more members taken than `most` leaves room for: every member was pushed before the budget
        // was counted (a sparse array of length 2^32 - 1, a few bytes of the host's, ran the process out of memory)
        if (Array.isArray(v)) for (let i = 0; i < v.length && seen + stack.length < most; i++) stack.push([v[i], depth + 1, me]);
        else
            for (const k of Object.keys(v)) {
                if (seen + stack.length >= most) break;
                stack.push([(v as Record<string, unknown>)[k], depth + 1, me]);
            }
    }
    return false;
}

/**
 * 05 REQ-P63 (round 14, B's doubt QB3): whether `JSON.stringify` would write more than `most` values of `value` (each at
 * least one character of the text), found by looking at no more than `most + 1` of them. `nestsDeeperThan` and
 * `JSON.stringify` walk paths, not objects: a value whose members share their sub-objects (a diamond 30 levels deep, the
 * host's own) has 2^30 of them, a minute of the walk and more of the writing, though no level is deep. Members that are
 * written as nothing (`undefined`, a function, a symbol) are not counted; an object with a `toJSON` counts as one (what
 * it gives is not looked at). Walks with a stack of its own. What reading a member throws is thrown. Round 16 (REQ-P65,
 * R16P-B3): a typed array counts its elements (a Buffer's `toJSON` gives them all), read from its length, and a String
 * object is one value; neither is listed. Round 21 (R21P-B4): as `JSON.stringify`, the `toJSON` first: a typed array with
 * one counts as one value (what it gives is not looked at), but for Node's `Buffer.prototype.toJSON`, which gives them all.
 * pw2 (reviewer B's RWP-B2): a Number or a Boolean object is one value, as it is written (the number, the boolean it
 * holds): members of its own are in no text. They were counted, and a state whose text the server takes (`{"a":1}`, its
 * box holding 5 000 members) was refused as too large. Each object it would list is asked first (`boxedValue`, the brand
 * checks: no code of the value's runs), in the same one walk: no value is read twice, and no more than `most + 1` are
 * looked at (R15P-B5). A first version walked twice (the brand checks only once the count was over `most`) and read up
 * to twice as many (`session.r15`, `session.killers.r15`: 202 reads where 101 are the bound)
 */
export function valuesMoreThan(value: unknown, most: number): boolean {
    const stack: unknown[] = [value];
    let seen = 0;
    while (stack.length) {
        const v = stack.pop();
        if (++seen > most) return true;
        if (v === null || typeof v !== 'object') continue;
        // R22P-B1 (round 22, REQ-P63): a raw JSON value is written as its text, as many characters as it has (the one
        // counted above among them); none of it is listed. An object only shaped as one is written as more (`rawText`)
        const raw = rawText(v);
        if (raw !== null) {
            if ((seen += raw.length - 1) > most) return true;
            continue;
        }
        const toJSON: unknown = (v as { toJSON?: unknown }).toJSON;
        // R16P-B3 (round 16, REQ-P65): a typed array (a Buffer, whose `toJSON` gives them all) counts its elements, read
        // from its length, none listed; a String object is one value. `Object.keys` made a string for each element first.
        // R21P-B4 (round 21): one with a `toJSON` of its own kind's or its own is what that gives, as anything with a
        // `toJSON` (a subclass whose `toJSON` gives a short text in hex was refused for its 10^4 elements)
        const n = typedLength(v);
        if (n >= 0 && (typeof toJSON !== 'function' || toJSON === bufferToJSON)) {
            if ((seen += n) > most) return true;
            continue;
        }
        if (n >= 0 || boxedString(v) !== null || typeof toJSON === 'function') continue;
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length && stack.length <= most; i++) stack.push(v[i]);
            continue;
        }
        if (boxedValue(v)) continue;
        for (const k of Object.keys(v)) {
            const m: unknown = (v as Record<string, unknown>)[k];
            if (m !== undefined && typeof m !== 'function' && typeof m !== 'symbol') stack.push(m);
            if (stack.length > most) break;
        }
    }
    return false;
}

/** 05 REQ-P67 (round 20, R20P-B3): what `writtenWithin` gives for a value whose text would be longer than its bound */
export const TOO_LONG: unique symbol = Symbol('too long');
/**
 * 05 REQ-P67 (round 21, R21P-A1): what `writtenWithin` gives for a value `JSON.stringify` refuses to write: a cycle, or a
 * BigInt (after its `toJSON`), which the engine throws its own TypeError for
 */
export const NOT_JSON: unique symbol = Symbol('not JSON');

/**
 * 05 REQ-P67 (round 20, R20P-B3): `JSON.stringify(value)`, given up (TOO_LONG) as soon as its text is sure to be longer
 * than `most` characters. `valuesMoreThan` counts an object with a `toJSON` as one value and looks at nothing that gives,
 * and `JSON.stringify` then wrote whatever it was: a diamond 24 levels deep (2^24 paths) in 1.3 s and 537 MiB, a typed
 * array of 5 * 10^7 elements in 5.8 s and 2.2 GiB (reviewer B's p5). Here a replacer sees every value as it is written,
 * after its `toJSON`: each takes one character of the text at least, a string one more for each of its own, a String
 * object as many as the string it holds (REQ-P65's look, which `valuesMoreThan` makes too: one shared a thousand times
 * is written a thousand times); a typed array writes a member for each element, every one of which the engine lists
 * before it writes the first, so one with more than `most` stops it first. A value written as nothing (`undefined`, a
 * function, a symbol) counts nothing as a member of an object, and one, `null`, as an element of an array (a hole too:
 * an array of 10^8 holes is 5 * 10^8 characters of text). So no text is taken for longer than it is. Of the value's own
 * code nothing runs that `JSON.stringify` would not run (each `toJSON` and getter once, as before) but a Proxy's trap for
 * an own `length` (REQ-P65's look) and its traps for `rawText`'s look. What a `toJSON`, a getter or a conversion throws is
 * thrown.
 *
 * Round 22 (R22P-B1): a raw JSON value counts its text, as many characters as it has: the engine writes it whole and
 * shows the replacer nothing of it. An object only shaped as one (`rawText`) is counted so too, and again as an object
 * once the engine walks into it (its text counted then as one character: what it is written as is longer). One the
 * engine writes otherwise without walking into it (a Proxy whose keys are gone when the engine lists them: `{}`) keeps
 * the count of its text, at least one character, and is written as at most five: within the 25 above. A boxed boolean so
 * shaped, its prototype taken away, is no raw value (round 27, R27P-B2, REQ-P72: `rawText` asks `boxedValue`): one
 * value, written as `true` or `false`; it kept the count of its text, and a state the server takes was refused.
 *
 * Round 21 (R21P-A1): a member of an object counts its key too, `"<key>":`, its length and three (an escape only makes it
 * longer): a key is written once for every path to its object, and a diamond 10 levels deep with two keys of 10^5
 * characters (some 200 KB of the host's) was written out to 2 * 10^8 characters before it was refused, and with keys of
 * 3 * 10^5 the engine threw its own `RangeError: Invalid string length` (reviewer A's b3). Every character counted is at
 * most 25 of the text (a number counted as one is at most 24, a comma before it), so the text written before it gives up
 * is at most 25 * `most` characters, far below any engine's longest string for the bounds it is given (07 REQ-C80: at
 * most 4096). The engine's other failures on what the replacer gives it are seen first and given as NOT_JSON: a BigInt,
 * and an object that is on the path being written (a cycle: the engine keeps the same path). Then no failure of the
 * engine's own comes out of it but its stack's (10 LIM-182) and one more: a boxed BigInt (`Object(1n)`) is still
 * thrown as the engine's TypeError.
 */
export function writtenWithin(value: unknown, most: number): string | undefined | typeof TOO_LONG | typeof NOT_JSON {
    let chars = 0;
    const stop: object = {};
    const notJson: object = {};
    // R21P-A1: the objects being written, from the outermost (JSON.stringify's own holder of the value) to the one whose
    // member is written now, which is `this` (every holder is an object the replacer gave back); and the same as a set
    const path: unknown[] = [];
    const onPath = new Set<unknown>();
    // R22P-B1 (round 22): the value last counted by its text as a raw JSON value (`rawText`), and that count but one. The
    // engine walks into it only when it is an object shaped as one (the next call is for its member, with it as `this`):
    // from then on it is counted as an object, one, and its member as any other
    let shaped: unknown = null;
    let shapedOver = 0;
    const r = attempt(() =>
        JSON.stringify(value, function (this: unknown, key: string, v: unknown) {
            if (shaped !== null) {
                if (this === shaped) chars -= shapedOver;
                shaped = null;
            }
            if (path.length === 0) {
                path.push(this);
                onPath.add(this);
            } else {
                while (path.length > 1 && path[path.length - 1] !== this) onPath.delete(path.pop());
            }
            const member = path.length > 1 && !Array.isArray(this);
            if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
                if (Array.isArray(this)) chars += 1;
            } else {
                // R21P-A1: the key of a member of an object, once on every path it is written on (the top value has none)
                if (member) chars += key.length + 3;
                const raw = v !== null && typeof v === 'object' ? rawText(v) : null;
                if (typeof v === 'string') {
                    chars += 1 + v.length;
                } else if (raw !== null) {
                    // R22P-B1 (round 22): a raw JSON value, written as its text (nothing of it is seen afterwards); on the
                    // path as any object, for when it is only shaped as one and the engine walks into it
                    if (onPath.has(v)) throw notJson;
                    path.push(v);
                    onPath.add(v);
                    chars += raw.length;
                    shaped = v;
                    shapedOver = raw.length - 1;
                } else if (v !== null && typeof v === 'object') {
                    if (onPath.has(v)) throw notJson;
                    path.push(v);
                    onPath.add(v);
                    const n = typedLength(v);
                    chars += n > most ? n : 1 + (boxedString(v)?.length ?? 0);
                } else if (typeof v === 'bigint') {
                    throw notJson;
                } else {
                    chars += 1;
                }
            }
            if (chars > most) throw stop;
            return v;
        })
    );
    if ('value' in r) return r.value as string | undefined;
    if (r.error === stop) return TOO_LONG;
    if (r.error === notJson) return NOT_JSON;
    // R22P-B1 (round 22): the engine's own failure to make a text that long (V8's words) is a text too long, not a throw
    // (none is left that the counting lets through; a `toJSON` that throws a RangeError in these words is taken so too)
    if (engineTooLong(r.error)) return TOO_LONG;
    throw r.error;
}

/** V8's words for a string longer than it can make (`JSON.stringify`, `String.prototype.repeat`, a `+`) */
const ENGINE_TOO_LONG = 'Invalid string length';

/**
 * 05 REQ-P67 (2) (round 23, R23P-B1; REQ-P50, REQ-P62): whether what `JSON.stringify` threw is the engine's own failure to
 * make a text that long: an object whose own `message` is a data member, a string beginning with V8's words, and whose
 * prototype is this realm's `RangeError.prototype`, in that order. Read as the session's `stackOut` reads (07 REQ-C71):
 * only intrinsics taken when this module loads, inside `attempt`; no getter runs, and what a revoked Proxy or a trap throws
 * is a no: the value is thrown on as it was. Round 22 asked `instanceof RangeError` first: a revoked Proxy thrown by a
 * `toJSON` came out as the engine's TypeError instead, and a `getPrototypeOf` trap of any value thrown ran (reviewer B's
 * q8 (a), (b)). A Proxy's traps for these two reads still run, the second only when the first answers the engine's words
 */
function engineTooLong(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const r = attempt(() => {
        const m = ownDescriptorOf(error, 'message');
        return m !== undefined && typeof m.value === 'string' && stringStartsWith.call(m.value, ENGINE_TOO_LONG) && prototypeOf(error) === rangeErrorPrototype;
    });
    return 'value' in r && r.value;
}
const ownDescriptorOf = Object.getOwnPropertyDescriptor;
const prototypeOf = Object.getPrototypeOf;
const stringStartsWith = String.prototype.startsWith;
const rangeErrorPrototype = RangeError.prototype;

/**
 * A parse that failed says why, and, for a hello whose field shows that the session cannot be served however often it
 * tries, the code of the fatal error the server answers with (05 REQ-P31): `VERSION` for what the build of the client
 * decides, `AUTH` for the token. Without a code the server answers `PROTOCOL`, not fatal.
 */
export type Parsed<T> = { ok: true; msg: T } | { ok: false; error: string; code?: 'VERSION' | 'AUTH' };
const bad = (error: string, code?: 'VERSION' | 'AUTH'): { ok: false; error: string; code?: 'VERSION' | 'AUTH' } => (code ? { ok: false, error, code } : { ok: false, error });

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const isJsonSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/**
 * REQ-P29: whether a JSON text has an object key that, decoded, contains a backslash (written `\\`, or `\u005c`
 * with the `c` in either case). Read before JSON.parse, so that no such object is ever built from a frame (R4T-F2).
 * One pass, each character looked at a bounded number of times, on any text: a string token is a key when the next
 * character that is not JSON whitespace is a colon. Exact on JSON; on other text the answer does not matter (it is
 * refused anyway).
 */
export function hasKeyWithBackslash(text: string): boolean {
    const n = text.length;
    let i = 0;
    while (i < n) {
        if (text.charCodeAt(i) !== QUOTE) {
            i++;
            continue;
        }
        // a string token: up to the next quote that is not escaped
        let j = i + 1;
        let backslash = false;
        while (j < n) {
            const c = text.charCodeAt(j);
            if (c === QUOTE) break;
            if (c !== BACKSLASH) {
                j++;
                continue;
            }
            const e = text.charCodeAt(j + 1);
            if (e === BACKSLASH) backslash = true;
            else if (e === 0x75 && text.charCodeAt(j + 2) === 0x30 && text.charCodeAt(j + 3) === 0x30 && text.charCodeAt(j + 4) === 0x35 && (text.charCodeAt(j + 5) | 0x20) === 0x63) backslash = true;
            // the escaped character (or `u`; its four digits are read as plain characters)
            j += 2;
        }
        if (j >= n) return false; // not closed: not JSON
        i = j + 1;
        if (!backslash) continue;
        let k = i;
        while (k < n && isJsonSpace(text.charCodeAt(k))) k++;
        if (k < n && text.charCodeAt(k) === COLON) return true;
    }
    return false;
}

function parseJson(raw: unknown, maxChars: number): Parsed<Record<string, unknown>> {
    if (typeof raw !== 'string') return bad('frame is not text');
    if (raw.length > maxChars) return bad('frame too large');
    // REQ-P29 (R4T-F2): on Node 24 (V8 13.6) an object of a shape that has a key with a backslash makes JSON.parse
    // read a later escaped key in that place as that key, in the whole process. No frame builds such an object.
    const escapes = raw.includes('\\');
    if (escapes && hasKeyWithBackslash(raw)) return bad('frame has a key with a backslash');
    let v: unknown;
    try {
        v = JSON.parse(raw);
    } catch {
        return bad('frame is not JSON');
    }
    if (!isObject(v)) return bad('frame is not an object');
    // everything after this point may recurse over the frame (canonical form, validation, size checks)
    if (nestsDeeperThan(v, LIMITS.MAX_FRAME_DEPTH)) return bad('frame is nested too deeply');
    // REQ-P28 (R4T-F2): the engine may still misread an escaped key if an object of that shape came from anywhere
    // else in the process (the application's own code, an object literal): a frame with an escape is taken only if
    // it is what JSON.stringify makes of what was read, which is what both ends send. Without a backslash there is
    // no escape, and nothing to misread.
    // REQ-P58 point 3 (round 13, R13P-B1): a frame JSON.stringify wrote that this engine misread (LIM-46: such an object
    // came from somewhere else in the process) is read again member by member, and taken if that reads back as written:
    // it was refused, and the author's edit with an escaped key was reported as discarded at every try
    if (escapes && JSON.stringify(v) !== raw) {
        const again = attempt(() => readText(raw));
        if ('error' in again || JSON.stringify(again.value) !== raw) return bad('frame with an escape is not written as JSON.stringify writes it');
        v = again.value;
    }
    return { ok: true, msg: v as Record<string, unknown> };
}

/**
 * 05 REQ-P58 (round 13, R13P-B1): a text this process wrote with `JSON.stringify` (an operation the editor handed over, a
 * presence state, a state written to be read back, a test's copy), read back by the rules REQ-P28 and REQ-P29 hold for
 * frames. Every text-to-object read of the protocol package, the server's room, hub and identity, the session and the
 * test kit's simulation, network and checker is `parseJson` (frames) or this (`parse.r13.test.ts` counts them):
 * 1. a key with a backslash (02 REQ-M41: no operation, no presence state and no state holds one) is refused before the
 *    text is read, so that no object of LIM-46's shape is built from it;
 * 2. a text with an escape is taken from `JSON.parse` only if what was read writes the same text (REQ-P28's way);
 * 3. otherwise the engine misread a key (LIM-46: an object of that shape came from somewhere else in the process: the
 *    host's own `JSON.parse`, an object literal) and the text is read again by `readText`, which builds each object
 *    member by member and so cannot misread a key; what it read must write the same text too.
 * The fault, in words that finish "its text …", when it is refused; a text JSON.stringify did not write (whitespace,
 * `\u0061`) is refused by rule 2 or 3 when it has an escape. Never throws on any text. Round 17 (REQ-P66, reviewer B's R17P-B2):
 * a caller whose own frames left almost no stack gets the RangeError of a call inside this one that is not in an
 * `attempt`, passed on (not made a fault, which the session's copy of an operation, 07 REQ-C71, takes for "no operation");
 * one inside an `attempt` (JSON.parse, the writing back) is a fault, also for a good text (10 LIM-182). Round 19 (R19P-B1):
 * such a fault carries what was caught (`error`), so that the session's copy can tell a RangeError (07 REQ-C71).
 */
export function parseWritten(text: string): { value: unknown } | { fault: string; error?: unknown } {
    const escapes = text.includes('\\');
    if (escapes && hasKeyWithBackslash(text)) return { fault: 'has a key with a backslash (02 REQ-M41)' };
    const v = attempt((): unknown => JSON.parse(text));
    if ('error' in v) return { fault: `is not JSON (${reasonOf(v.error)})`, error: v.error };
    if (!escapes) return v;
    // REQ-P66 (round 16): writing what was read may throw (a text some 20 000 levels deep runs the stack out in
    // JSON.stringify, though JSON.parse read it): that is a fault too, not a throw
    const back = attempt(() => JSON.stringify(v.value));
    if ('error' in back) return { fault: `is not read back as written (${reasonOf(back.error)})`, error: back.error };
    if (back.value === text) return v;
    // LIM-46: read wrong by this engine; read again without its JSON parser
    const again = attempt(() => readText(text));
    if ('error' in again) return { fault: `is not read back as written (${reasonOf(again.error)})`, error: again.error };
    return JSON.stringify(again.value) === text ? again : { fault: 'is not read back as written' };
}

const ESCAPED: Record<number, string> = { 0x22: '"', 0x5c: '\\', 0x2f: '/', 0x62: '\b', 0x66: '\f', 0x6e: '\n', 0x72: '\r', 0x74: '\t' };
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * REQ-P58 point 3: a JSON text read by this module, each object made member by member (a key `__proto__` an own member,
 * as JSON.parse makes it), at most MAX_FRAME_DEPTH levels of objects and arrays deep, as `nestsDeeperThan` counts them
 * (deeper throws: no text of what this is used for nests deeper; REQ-P66). Throws a SyntaxError on what is not JSON. Used only when the engine's JSON.parse misread a text.
 */
function readText(text: string): unknown {
    let i = 0;
    const wrong = (): never => {
        throw new SyntaxError(`not JSON at ${i}`);
    };
    const string = (): string => {
        let out = '';
        let from = ++i;
        for (;;) {
            const c = text.charCodeAt(i);
            if (c === QUOTE) {
                out += text.slice(from, i++);
                return out;
            }
            if (c === BACKSLASH) {
                out += text.slice(from, i);
                const e = text.charCodeAt(i + 1);
                if (e === 0x75) {
                    const hex = text.slice(i + 2, i + 6);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) wrong();
                    out += String.fromCharCode(parseInt(hex, 16));
                    i += 6;
                } else {
                    const d = ESCAPED[e];
                    if (d === undefined) wrong();
                    out += d;
                    i += 2;
                }
                from = i;
                continue;
            }
            // the end of the text (NaN), or a control character no JSON string holds
            if (!(c >= 0x20)) wrong();
            i++;
        }
    };
    const value = (depth: number): unknown => {
        const c = text.charCodeAt(i);
        // REQ-P66 (round 16): the levels are those of objects and arrays, as `nestsDeeperThan` counts them (a string or a
        // number at the 129th level of a text 128 levels deep was counted as one more: a frame that passed the depth check
        // and that the engine misread was refused here)
        if ((c === 0x7b || c === 0x5b) && depth > LIMITS.MAX_FRAME_DEPTH) throw new RangeError(`nested deeper than ${LIMITS.MAX_FRAME_DEPTH} levels`);
        if (c === 0x7b) {
            i++;
            const o: Record<string, unknown> = {};
            if (text.charCodeAt(i) === 0x7d) return i++, o;
            for (;;) {
                if (text.charCodeAt(i) !== QUOTE) wrong();
                const k = string();
                if (text.charCodeAt(i++) !== COLON) wrong();
                const v = value(depth + 1);
                if (k === '__proto__') Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true });
                else o[k] = v;
                const d = text.charCodeAt(i++);
                if (d === 0x7d) return o;
                if (d !== 0x2c) wrong();
            }
        }
        if (c === 0x5b) {
            i++;
            const a: unknown[] = [];
            if (text.charCodeAt(i) === 0x5d) return i++, a;
            for (;;) {
                a.push(value(depth + 1));
                const d = text.charCodeAt(i++);
                if (d === 0x5d) return a;
                if (d !== 0x2c) wrong();
            }
        }
        if (c === QUOTE) return string();
        for (const [word, v] of [['true', true], ['false', false], ['null', null]] as const) {
            if (text.startsWith(word, i)) {
                i += word.length;
                return v;
            }
        }
        NUMBER.lastIndex = i;
        const n = NUMBER.exec(text);
        if (!n) return wrong();
        i = NUMBER.lastIndex;
        return Number(n[0]);
    };
    const v = value(1);
    if (i !== text.length) wrong();
    return v;
}

/**
 * Parse and shape-check a frame from a client. The result holds only known fields.
 * Operations inside `submit` are not validated here; the room does that, so a bad changeset gets a `reject`.
 */
export function parseClientMessage(raw: unknown, maxChars: number = LIMITS.MAX_FRAME_CHARS): Parsed<ClientMessage> {
    const p = parseJson(raw, maxChars);
    if (!p.ok) return p;
    const m = p.msg;
    switch (m.type) {
        case 'hello': {
            // REQ-P31 (R6P-B6): a field the session takes from its build, its options or its token function is the
            // same on every attempt; refused as not fatal, the session would send it again on every reconnect
            if (!isCount(m.v) || !isCount(m.ot)) return bad('hello: bad version', 'VERSION');
            if (!isId(m.unit)) return bad('hello: bad unit or key', 'VERSION');
            // the key is the session's own, made anew on every reconnect: not fatal (05 LIM-59)
            if (!isId(m.key)) return bad('hello: bad unit or key');
            if (m.token !== undefined && (typeof m.token !== 'string' || m.token.length > MAX_TOKEN_CHARS)) return bad('hello: bad token', 'AUTH');
            if (m.conn !== undefined && !isCount(m.conn)) return bad('hello: bad conn', 'VERSION');
            const out: Extract<ClientMessage, { type: 'hello' }> = { type: 'hello', v: m.v, ot: m.ot, unit: m.unit, key: m.key };
            if (m.conn !== undefined) out.conn = m.conn as number;
            if (m.token !== undefined) out.token = m.token as string;
            if (m.have !== undefined) {
                const h = m.have as Record<string, unknown>;
                if (!isObject(h) || !isCount(h.rev) || !isHash(h.h)) return bad('hello: bad have', 'VERSION');
                out.have = { rev: h.rev, h: h.h };
            }
            if (m.families !== undefined) {
                const families = familiesOf(m.families);
                if (!families) return bad('hello: bad families', 'VERSION');
                out.families = families;
            }
            return { ok: true, msg: out };
        }
        case 'submit':
            if (!isCount(m.seq) || m.seq < 1 || !isCount(m.base) || !Array.isArray(m.ops)) return bad('submit: bad shape');
            return { ok: true, msg: { type: 'submit', seq: m.seq, base: m.base, ops: m.ops as Op[] } };
        case 'presence':
            if (m.state !== null && !isObject(m.state)) return bad('presence: bad state');
            if (JSON.stringify(m.state).length > LIMITS.MAX_PRESENCE_CHARS) return bad('presence: too large');
            // REQ-P30 (R6P-A1): a state deeper than this would make every later welcome deeper than a frame may be
            if (nestsDeeperThan(m.state, MAX_PRESENCE_DEPTH)) return bad('presence: too deep');
            return { ok: true, msg: { type: 'presence', state: m.state as JsonObject | null } };
        case 'ping':
            if (typeof m.t !== 'number' || !Number.isFinite(m.t)) return bad('ping: bad t');
            if (m.rev !== undefined && !isCount(m.rev)) return bad('ping: bad rev');
            return { ok: true, msg: { type: 'ping', t: m.t, ...(m.rev !== undefined ? { rev: m.rev } : {}) } };
        default:
            return bad(`unknown message type ${JSON.stringify(m.type)}`.slice(0, 80));
    }
}

/**
 * What in an entry no session would read in an `op` frame or a welcome, field by field in the order `rev`, `client`,
 * `seq`, `user`, `ops`, `h`; `null` if nothing. The server checks the entries it reads from its storage with this
 * (06 REQ-S73), so that it refuses them where they enter rather than send them.
 */
export function entryFault(e: unknown): string | null {
    if (!isObject(e)) return `it is ${shownValue(e)}`;
    const x = e as Record<string, unknown>;
    if (!isCount(x.rev)) return `rev is ${shownValue(x.rev)}`;
    if (!isId(x.client)) return `client is ${shownValue(x.client)}`;
    if (!isCount(x.seq)) return `seq is ${shownValue(x.seq)}`;
    if (typeof x.user !== 'string') return `user is ${shownValue(x.user)}`;
    if (!Array.isArray(x.ops)) return `ops is ${shownValue(x.ops)}`;
    if (!isHash(x.h)) return `h is ${shownValue(x.h)}`;
    return null;
}

/** an entry as `op` frames and welcomes carry it (REQ-P30) */
export const isEntry = (e: unknown): e is Entry => entryFault(e) === null;

const REJECTS: ReadonlySet<string> = new Set(['CONFLICT', 'TOO_OLD', 'APPLY_FAILED', 'INVALID', 'UNSUPPORTED', 'FORBIDDEN', 'TOO_LARGE', 'UNSTORABLE']);
const ERRORS: ReadonlySet<string> = new Set(['VERSION', 'AUTH', 'NOT_FOUND', 'PROTOCOL', 'INTERNAL', 'UNAVAILABLE', 'REPLACED']);

function parsePeer(p: unknown): PeerInfo | null {
    if (!isObject(p)) return null;
    const x = p as Record<string, unknown>;
    if (!isId(x.client) || typeof x.user !== 'string') return null;
    if (x.state !== undefined && x.state !== null && !isObject(x.state)) return null;
    return { client: x.client, user: x.user, state: (x.state ?? null) as JsonObject | null };
}

/** Parse and shape-check a frame from the server. Operations are validated by the session before use. */
export function parseServerMessage(raw: unknown, maxChars: number = 256 * 1024 * 1024): Parsed<ServerMessage> {
    const p = parseJson(raw, maxChars);
    if (!p.ok) return p;
    const m = p.msg;
    switch (m.type) {
        case 'welcome': {
            if (!isCount(m.rev) || !isHash(m.h) || !isCount(m.seq) || !isId(m.client) || !isCount(m.forgot)) return bad('welcome: bad shape');
            if ((m.role !== 'writer' && m.role !== 'reader') || typeof m.user !== 'string' || !Array.isArray(m.peers)) return bad('welcome: bad shape');
            if (m.snapshot !== undefined && !isObject(m.snapshot)) return bad('welcome: bad snapshot');
            if (m.ops !== undefined && (!Array.isArray(m.ops) || !m.ops.every(isEntry))) return bad('welcome: bad ops');
            if ((m.snapshot === undefined) === (m.ops === undefined)) return bad('welcome: exactly one of snapshot and ops');
            const caps = m.caps as Record<string, unknown>;
            const families = isObject(caps) ? familiesOf(caps.families) : null;
            if (!families || typeof caps.exclusive !== 'boolean') return bad('welcome: bad caps');
            const peers = m.peers.map(parsePeer);
            if (peers.includes(null)) return bad('welcome: bad peers');
            return {
                ok: true,
                msg: {
                    type: 'welcome',
                    rev: m.rev,
                    h: m.h,
                    client: m.client,
                    seq: m.seq,
                    forgot: m.forgot,
                    ...(m.snapshot !== undefined ? { snapshot: m.snapshot as JsonObject } : { ops: (m.ops as Entry[]).map((e) => ({ rev: e.rev, client: e.client, seq: e.seq, user: e.user, ops: e.ops, h: e.h })) }),
                    role: m.role,
                    user: m.user,
                    peers: peers as PeerInfo[],
                    caps: { families, exclusive: caps.exclusive },
                },
            };
        }
        case 'ack':
            if (!isCount(m.seq) || !isCount(m.rev) || !isHash(m.h)) return bad('ack: bad shape');
            return { ok: true, msg: { type: 'ack', seq: m.seq, rev: m.rev, h: m.h } };
        case 'op':
            if (!isEntry(m)) return bad('op: bad shape');
            return { ok: true, msg: { type: 'op', rev: m.rev, client: m.client, seq: m.seq, user: m.user, ops: m.ops, h: m.h } };
        case 'reject':
            if (!isCount(m.seq) || typeof m.code !== 'string' || !REJECTS.has(m.code) || typeof m.msg !== 'string') return bad('reject: bad shape');
            return { ok: true, msg: { type: 'reject', seq: m.seq, code: m.code as RejectCode, msg: m.msg } };
        case 'check':
            if (!isCount(m.rev) || !isHash(m.digest)) return bad('check: bad shape');
            return { ok: true, msg: { type: 'check', rev: m.rev, digest: m.digest } };
        case 'presence':
            if (!isId(m.client) || typeof m.user !== 'string') return bad('presence: bad shape');
            if (m.state !== undefined && m.state !== null && !isObject(m.state)) return bad('presence: bad state');
            return { ok: true, msg: { type: 'presence', client: m.client, user: m.user, ...(m.leave === true ? { leave: true } : { state: (m.state ?? null) as JsonObject | null }) } };
        case 'pong':
            if (typeof m.t !== 'number') return bad('pong: bad shape');
            if (m.rev === undefined && m.digest === undefined) return { ok: true, msg: { type: 'pong', t: m.t } };
            if (!isCount(m.rev) || !isHash(m.digest)) return bad('pong: bad shape');
            return { ok: true, msg: { type: 'pong', t: m.t, rev: m.rev, digest: m.digest } };
        case 'error':
            if (typeof m.code !== 'string' || !ERRORS.has(m.code) || typeof m.msg !== 'string') return bad('error: bad shape');
            return { ok: true, msg: { type: 'error', code: m.code as ErrorCode, msg: m.msg, fatal: m.fatal === true } };
        default:
            return bad(`unknown message type ${JSON.stringify(m.type)}`.slice(0, 80));
    }
}
