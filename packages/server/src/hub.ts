/**
 * Connections to documents: parses frames, authenticates, opens rooms on demand and unloads them when empty.
 * Transport-agnostic; `ws.ts` plugs WebSockets in, tests plug in-memory pipes.
 */
import type { Book } from '@univer-collab/ot';
import type { Limits, ServerMessage } from '@univer-collab/protocol';
import type { AppendGuard, Connection, Identity, Refusal, RoomOptions } from './room';
import type { Storage } from './storage';
import { OT_VERSION } from '@univer-collab/ot';
import { APPEND_WAITER_LEAST_MS, attempt, clockReading, handled, LIMITS, limitsWith, parseClientMessage, PROTOCOL_VERSION, reasonOf, settle, shownValue, unawaited, unshrinkable, whenRejected } from '@univer-collab/protocol';
import { clientIdFault, clientIdOf, identityOf } from './identity';
import { familiesFrom, frameText, handleRejection, observe, Room } from './room';

/** Decide who a connection is and what it may do with a document. Null: not allowed. */
export type Authenticate = (token: string | undefined, unit: string) => Identity | null | Promise<Identity | null>;

export interface HubOptions {
    storage: Storage;
    /**
     * Who a connection is (§2.4). Default: everybody is `anonymous`, a reader unless `anonymousWriters` is true. Set
     * this for anything but a trusted network (ASM-3). A function or `undefined`, checked when the hub is made (REQ-S55,
     * round 18: a truthy non-function made every `hello` a non-fatal INTERNAL).
     */
    authenticate?: Authenticate;
    /**
     * REQ-S169 (round 15, the user's decision after 10 LIM-146): without `authenticate`, may everybody write? Default
     * false: every connection is `{ user: 'anonymous', role: 'reader' }`; it reads, and its changesets are refused
     * FORBIDDEN. True: `{ user: 'anonymous', role: 'writer' }`, as before round 15, and one writer whose appends always
     * fail holds every other writer back (all are one identity, LIM-146). Ignored when `authenticate` is given. Checked
     * when the hub is made: true, false or undefined (REQ-S55).
     */
    anonymousWriters?: boolean;
    room?: RoomOptions;
    /**
     * Initial content for a document that does not exist yet; it may answer null (refused). Left out (the default):
     * unknown documents are refused. A function or `undefined`, checked when the hub is made (REQ-S55, round 18).
     */
    create?: (unit: string, identity: Identity) => Book | null | Promise<Book | null>;
    /**
     * The longest frame a client may send, in UTF-16 code units (REQ-P8, REQ-S40). Default MAX_FRAME_CHARS; a
     * whole number from 1 to 2^29. The numeric options are checked when the hub is constructed (REQ-S55).
     */
    maxFrameChars?: number;
    /**
     * Frames of one connection that may wait to be dealt with (REQ-S40): a connection that sends more while
     * these wait is refused. Default 1024; a whole number, 1 or more.
     */
    maxPendingFrames?: number;
    /**
     * Characters the waiting frames of one connection may hold together. Default: two frames of the largest size;
     * a whole number, 1 or more, or Infinity (then only `maxPendingFrames` bounds them).
     */
    maxPendingChars?: number;
    /**
     * What the operator should know and the client is told only in fixed words (REQ-S56): why a document could
     * not be loaded, why the authentication failed, an unexpected exception, a transport that threw. `unit` is the
     * document of the connection, when it has said which. What it throws, and the rejection of a promise it returns,
     * are ignored (R5P-B3).
     */
    onError?: (unit: string | undefined, message: string, error: unknown) => void;
    /**
     * Milliseconds on a monotonic clock, for the hello rate limit, the waits after a failed append and the pacing
     * of digests (REQ-S15, REQ-S44, REQ-S45). Default: `performance.now`. A wall clock (`Date.now`) would let a
     * clock that is set back lock connections out (R3P-5).
     */
    now?: () => number;
}

/**
 * One changeset (client id and seq) whose append failed (REQ-S44). It waits before it is tried again
 * (APPEND_RETRY_MS, doubling with every failure up to APPEND_RETRY_MAX_MS), and is refused for good (REQ-S71) once
 * MAX_APPEND_FAILURES − 1 of its failures came each after the storage had stored something since the one before: the
 * storage takes other writes but not this one. Each changeset keeps its own record: with one record per document, two
 * such changesets sent in turn reset each other and were tried every time, never refused.
 */
class FailedAppend {
    /** its failures, with the mark of REQ-S57 or without: its wait doubles with each (R6SA-3) */
    tries = 0;
    /**
     * its failures that came after a store since the one before (REQ-S71), with the mark of REQ-S57 or without it
     * (R9P-A1: a storage that refuses one changeset with the mark every time, and stores the others after each load,
     * never refused it). The verdict tries a changeset that has a record again only after a store (`go` once the
     * document is up, a probe, the forced append), so every failure after the first is one; a storage that refuses
     * everything with the mark until it is loaded again (R6SA-3) stores nothing between two tries, and gives none
     */
    strikes = 0;
    /**
     * the storage stored something (another changeset, or any snapshot) since its last failure: its next failure is a
     * strike, and it may be the forced append of a document that is down (REQ-S70)
     */
    storedSince = false;
    /**
     * REQ-S154 point 1 (round 16, R16P-A4): the verdict refused this record: only then may a `told` mark it. A `told` that
     * settled after the refused record had gone marked a newer record under the same key (the same changeset, sent again
     * and failed again), which was never refused: it made room, and REQ-S125 answered as for no record
     */
    refused = false;
    /**
     * REQ-S154 point 1 (round 17, R17P-A2): the number of its latest refusal (`refused`), which a `told` must bring: a
     * `told` of the old record's refusal marked the new record all the same once the new one had been refused too, though
     * the new refusal had not reached its author (its send was rejected: REQ-S155)
     */
    refusal = 0;
    constructor(
        /** when it was last tried (REQ-S153: never later than now once the ledger has caught up with the clock) */
        public at: number,
        readonly client: string,
        readonly seq: number,
        /** its key in the ledger: the told set holds this same string, no second copy of it (R15P-A4) */
        readonly key: string,
        /** REQ-S168 (round 15, R15P-A1): the identity (`user`) whose append made it, '' when the room did not say */
        readonly who: string
    ) {}
}

/**
 * 06 REQ-S153 (round 14, R14P-A1): the hub's clock as its guard saw it: `steps` counts the readings lower than the time
 * the hub took before (the last reading, or the stand-in of REQ-S142: the clock stepped back, a reading that had jumped
 * ahead came back, a wall clock was set back, a reading far behind), `back` is the last of them. Every time taken since
 * is `back` or later, each no lower than the one before.
 */
interface ClockSteps {
    steps: number;
    back: number;
}

/**
 * 06 REQ-S154 point 1 (round 18, R18P-A2): the number of the hub's latest refusal. Every ledger of the hub numbers its
 * refusals from it, so a number names one refusal for the hub's lifetime: each ledger counted from 1, and a late `told` of
 * a forgotten ledger's refusal #1 marked the new ledger's #1, whose reject had not been handed over (A's `told-reborn`)
 */
interface RefusalCount {
    refusals: number;
}

/**
 * At most this many records per document (R5P-A2: 64, the oldest created forgotten, let more than 64 changesets evict each
 * other). A record whose changeset has not been tried for twice the longest wait is forgotten (its author has moved on,
 * or will start again from no wait). REQ-S154 (round 13, R13P-A3): when it is full, a record that expired goes, or else
 * one whose author was told it is refused; while none may go, a changeset that has no record waits and is not tried
 * (`full`). The one tried longest ago went: with more than this many changesets failing in turn, each lost its record
 * before it was tried again, none was ever refused, and every visit stopped the room (2 000 writers, 30 minutes: 166 627
 * stops, 0 refused).
 */
const APPEND_LEDGER_SIZE = 1024;

/**
 * REQ-S168 (round 15, R15P-A1): at most this many identities sent away are remembered as waiting for the document's turn;
 * past it, the one tried most recently is forgotten first
 */
const MAX_WAITERS = 64;

/**
 * REQ-S168: an identity's tries on one document. REQ-S176 (round 16, R16P-A1): and its cool-down. Every failed append
 * stops the room (REQ-S2) and disconnects every member; `stops` counts the failed appends of this identity here since
 * it was last quiet (none for longer than 2 × APPEND_RETRY_MAX_MS), `stopAt` is when the last of them was. For
 * min(APPEND_RETRY_MAX_MS, APPEND_RETRY_MS × 2^(stops − 1)) after it, the identity's changesets wait (`cooling`): they
 * are sent away without being tried, so they stop nothing. A writer whose appends the storage refused plainly came
 * every 20 ms with `hello` and `submit` at once, each visit a stop (135 000 an hour), and an honest writer of another
 * identity whose round trip was 50 ms was disconnected before its changeset arrived, every time (none stored in 12
 * minutes)
 */
interface Tried {
    /** where its last try (an append that failed or was stored) stands in the order of tries */
    n: number;
    /** an append of it ever failed here */
    failed: boolean;
    /** REQ-S176: its failed appends since it was last quiet */
    stops: number;
    /** REQ-S176: when the last of them was (−Infinity: none) */
    stopAt: number;
}

/** At most this many ledgers of documents that have no room, the one whose last failure is oldest forgotten (R5P-B6). */
const MAX_LEDGERS = 1024;

/**
 * 06 REQ-S141 (round 12, R12P-A1): the most kept ledgers one sweep moves behind the others; what it forgets (ledgers,
 * entries of `seen`) each went in once, so that is paid for when it went in. A sweep walked every ledger and all of
 * `seen`: with N documents down and kept (REQ-S129) each connection cost about 100 ns × N, the hub N² (8 000 documents
 * early in an outage: 677 ms of thread CPU a clock-second, 94 % of it sweeping).
 */
const SWEEP_STEPS = 32;

/** REQ-S142 (round 12, R12P-A5): a clock that throws is reported the first time and then once in so many throws */
const CLOCK_REPORTS_EVERY = 1024;

/**
 * 06 REQ-S141 (round 12, R12P-A1): keys in the order they were last moved to the end (`touch`), the oldest first, at a
 * cost that does not grow with their number: a key moved again, or dropped, leaves its earlier place behind, skipped
 * (once) when it reaches the front. (A Map moved to the end by `delete` and `set` keeps the holes it leaves until it
 * grows, and every walk from its front skips them again.)
 *
 * REQ-S152 (round 13, R13P-A2, R13P-A6; round 14, R14P-A4): the places left behind are cut after every move (`touch`,
 * `drop`, `shift`), once they are more than twice the keys there are and 64, whatever walks the queue. They were cut only when a sweep walked the front (`first`): a hub that
 * did not sweep (hellos refused before a room is looked for) kept two places for every hello of a document with a ledger,
 * without bound (300 000 hellos: 54.6 MiB), and a front that stood still (R13P-A5) kept every place behind it. Each cut
 * copies the keys there are, fewer than the places it removes, and each of those was left by a move: a bounded cost per
 * move, amortized, and at most 2 × size + 64 places after each (R14P-A4: cut only in `touch`, a sweep that took keys
 * left their places, 0 keys in 5 000).
 */
class Queue {
    private keys: string[] = [];
    private marks: number[] = [];
    private head = 0;
    private readonly mark = new Map<string, number>();
    private next = 0;

    get size(): number {
        return this.mark.size;
    }

    has(key: string): boolean {
        return this.mark.has(key);
    }

    touch(key: string): void {
        const m = this.next++;
        this.mark.set(key, m);
        this.keys.push(key);
        this.marks.push(m);
        this.trim();
    }

    drop(key: string): void {
        if (this.mark.delete(key)) this.trim();
    }

    /**
     * REQ-S152 (round 14, R14P-A4): after every move, at most 2 × the keys + 64 places. Cut only in `touch`, a sweep that
     * took keys (`drop`, `shift`) left their places: 0 keys in 5 000 places, 1 024 in 5 016
     */
    private trim(): void {
        if (this.keys.length > 2 * this.mark.size + 64) this.cut();
    }

    /** REQ-S152: only the places of the keys there are, in their order */
    private cut(): void {
        const keys: string[] = [];
        const marks: number[] = [];
        for (let i = this.head; i < this.keys.length; i++) {
            if (this.mark.get(this.keys[i]!) !== this.marks[i]) continue;
            keys.push(this.keys[i]!);
            marks.push(this.marks[i]!);
        }
        this.keys = keys;
        this.marks = marks;
        this.head = 0;
    }

    /** the key moved to the end longest ago, or undefined */
    first(): string | undefined {
        while (this.head < this.keys.length) {
            const k = this.keys[this.head]!;
            if (this.mark.get(k) === this.marks[this.head]) return k;
            this.head++;
        }
        return undefined;
    }

    /** the keys, the one moved to the end longest ago first (tests, tooling: walks them all) */
    list(): string[] {
        const out: string[] = [];
        for (let i = this.head; i < this.keys.length; i++) if (this.mark.get(this.keys[i]!) === this.marks[i]) out.push(this.keys[i]!);
        return out;
    }

    /** `first()` taken out */
    shift(): void {
        const key = this.first();
        if (key !== undefined) this.drop(key);
    }
}

/**
 * REQ-S102 (R9P-A2..A4): at most this many rooms of documents that are down are kept after their last member left;
 * once this many are kept, a room let go later is unloaded (round 10, R10P-A1: it was the one kept longest).
 */
const MAX_KEPT_ROOMS = 64;

/**
 * What the hub remembers of one document's writes (REQ-S44), across reloads and unloads of its room: a record per
 * failed changeset, and whether the document is down. It is down from a failed try (an append, or a probe) until
 * anything is stored; a snapshot no verdict asked for is no try (REQ-S77). While it is down, a changeset is tried
 * only after a probe (a snapshot, just before the append) was stored, unless a failure since the last store carried
 * the mark (a probe may stop the room as an append does) or, for one that failed since the last store, two probes
 * were refused with it (REQ-S78); the tries are paced by the document's wait, which doubles with every failed try after
 * the first. No probe is made whose refusal would make that wait end later than APPEND_RETRY_MAX_MS after the
 * document went down (REQ-S91). And once APPEND_RETRY_MAX_MS has passed since the room was last stopped, a changeset
 * that has not failed since the last store is tried without a probe (REQ-S70: a storage that refuses snapshots but
 * takes appends is found again; a storage that refuses everything stops the room at most once per
 * APPEND_RETRY_MAX_MS after its first failure, REQ-S72).
 */
class AppendLedger implements AppendGuard {
    /** the records, in the order of their last try: by REQ-S153 also in the order of their stamps, the oldest first */
    private readonly records = new Map<string, FailedAppend>();
    /**
     * REQ-S154 (round 13, R13P-A3; round 14, R14P-A2): the keys of the records whose refusal was handed to their author's
     * connection (`told`): the session sends that changeset no more (07 REQ-C16), so its record may make room for
     * another. One refused but not yet told keeps its record: forgotten before its author came back, it was tried from
     * the start again. Told when the verdict said `refuse`, a record whose author had gone made room all the same, and
     * the changeset, sent again later, was tried 2 × MAX times with no UNSTORABLE between (R14P-A2). Round 15 (R15P-A4):
     * each is the record's own key, the string the records are keyed by, not a second copy built from the arguments
     */
    private readonly toldKeys = new Set<string>();
    /**
     * REQ-S168 (round 15, R15P-A1): the records of each identity, in the order of their stamps, and the identities by how
     * many records they hold (`holders[n]`, `most` the largest n): while the ledger is full and none may go, an identity
     * that holds two fewer than the one holding the most takes that one's oldest record (`taken`). A writer whose
     * appends the storage refuses held every record with fresh changesets, timed to their expiry, and every other writer
     * of the document waited for as long as it kept on (one hour: 116 visits, 0 stored)
     */
    private readonly byWho = new Map<string, FailedAppend | Set<FailedAppend>>();
    private readonly holders = new Map<number, Set<string>>();
    private most = 0;
    /**
     * REQ-S168: for each identity, where its last try here (an append of it that failed or was stored) stands in the
     * order of tries (`n`, a count, which no step of the clock moves), and whether an append of it ever failed here; at
     * most APPEND_LEDGER_SIZE identities, the one tried least recently forgotten first. And the identities sent away, for
     * anything (the turn too), and when; at most MAX_WAITERS. While the document failed within 2M + APPEND_WAITER_MS, an
     * identity that has failed gives the document's next try to one sent away within APPEND_WAITER_MS whose last try came
     * before its own (`yields`). A writer whose appends the storage refused with the mark took every try the document's
     * wait let through (it came every 5 ms, the others every 30 s at most), and the others waited for as long as it kept on
     */
    private readonly tried = new Map<string, Tried>();
    /**
     * 10 LIM-166 (1) (round 19, R19P-A1): the identities in `tried` that never failed here, in the order of their last try:
     * past APPEND_LEDGER_SIZE identities, one of these is forgotten first. The one tried least recently went whatever it
     * was: 1 024 identities that only stored (one store each) took an attacker's cool-down and its "failed before" away
     */
    private readonly unfailed = new Set<string>();
    private tries = 0;
    private readonly waiters = new Map<string, number>();
    /** REQ-S176, REQ-S153: no identity's last failed append here is stamped later than this (`stopAt`) */
    private latestStop = -Infinity;
    /** REQ-S176: the last time the ledger read (`empty` asks no clock of its own) */
    private read = -Infinity;
    /**
     * REQ-S102 (the wrap-up of rounds 25 and 26, R26P-A1 = R26P-B1): when a changeset of this document was last sent away
     * here by `verdict` (`wait`, for whatever reason: its identity's cool-down, the turn, its record's own wait or the
     * document's, the full ledger). Its writer comes back within APPEND_WAITER_MS (REQ-S178), and the hub keeps the room for
     * it (`holdsBack`) while the document is up too: the room was unloaded once the document was up, and a writer the turn
     * or its cool-down kept sending away loaded the whole document at every reconnect (reviewer A's a1: 10 loads in 40 s;
     * reviewer B's worlds: 26, 71, 140 loads after the outage with 2, 3, 4 writers of their own identities)
     */
    private sentAwayAt = -Infinity;
    /** REQ-S177: the identity of the last failed append had failed here before it (`away` after a stop) */
    private again = false;
    /**
     * REQ-S180 (round 17, R17P-A1, A's QA4): the calls of the storage a room of this document waits for (`busy`), and when
     * the first of them began. While there are any, the waiters' APPEND_WAITER_MS does not run: once the last settles,
     * every waiter's stamp moves on by as long
     */
    private busyCalls = 0;
    private busySince = -Infinity;
    /**
     * REQ-S125 (round 14, A's QA2): the seqs of the records of each client, a number while there is one (a session has one
     * changeset in flight, 07 REQ-C16; a set for each was half the memory of a full ledger, 10 LIM-110). `waits` walked
     * every key, with `indexOf` and `slice`, on every hello of a writer while the document was down: 1 024 keys a hello
     */
    private readonly seqs = new Map<string, number | Set<number>>();
    /** tries that failed since the last store: above 0 the document is down; the document's wait doubles with each */
    private fails = 0;
    /** when a try last failed here: the document's wait runs from it, and the hub forgets the ledger by it (R5P-B6) */
    private failedAt: number;
    /**
     * when the document went down (the first failed try since the last store): no probe is made whose refusal would
     * hold the next try back beyond APPEND_RETRY_MAX_MS from it (REQ-S91, R8P-A1)
     */
    private downAt = -Infinity;
    /**
     * when a failure last stopped the room: the forced append waits APPEND_RETRY_MAX_MS from it (REQ-S70, REQ-S72).
     * Not moved by a strike while the document was up: that failure is the changeset's, not the storage's (REQ-S71)
     */
    private stoppedAt = -Infinity;
    /**
     * a failed try since the last store carried the mark of REQ-S57: a probe may stop the room just as an append does,
     * so a changeset that may be the forced append is appended (REQ-S70 for a storage that marks its refusals of
     * snapshots). Since the last store, not only the last failure (R8P-A1): a probe refused without the mark between a
     * marked one and the next try held back every changeset that had not failed until the forced append, M after
     * the marked one
     */
    private markedSince = false;
    /**
     * probes refused with the mark since the last failed append or store, with or without probes refused plainly in
     * between (REQ-S78, R7P-A2, R8P-A1: it counted only those in a row). From the second one, made by a room loaded
     * after the first (the first stopped the room), the storage refuses snapshots with the mark even just after a load:
     * probing cannot find out more, and every refused probe stops the room and holds back the forced append, so a
     * changeset that failed since the last store is appended too
     */
    private markedProbes = 0;
    /** REQ-S153: the steps back of the clock this ledger has caught up with (`catchUp`) */
    private steps: number;
    /** REQ-S153: no record is stamped later than this (the last record's stamp, or more) */
    private latest = -Infinity;
    /**
     * `numbered`: REQ-S154 point 1 (round 17, R17P-A2): the refusals the verdict gives, each its own number (`refused`);
     * round 18 (R18P-A2): the hub's, so that the number is not given again by the ledger that replaces this one
     */
    constructor(private readonly now: () => number, private readonly limits: Limits, private readonly clock: ClockSteps, private readonly numbered: RefusalCount) {
        this.failedAt = now();
        this.steps = clock.steps;
    }

    /** now, read once for what one call does, and the ledger caught up with the clock (REQ-S153) */
    private time(): number {
        const now = this.now();
        this.catchUp();
        this.read = now;
        return now;
    }

    /**
     * REQ-S153 (round 13, R13P-A5; round 14, R14P-A1): a time stamped later than now is taken as now. Since the clock last
     * stepped back, every stamp later than where it stepped back to (`back`) is taken as that, the first time the ledger
     * is used after the step: the document's wait, the forced append, REQ-S91, and every record's own wait and expiry.
     * Every reading since is `back` or later, so from then on nothing here is later than now, the records stay in the
     * order of their stamps (each is the time of its last try, and a stamp lowered to `back` is still no lower than the
     * stamps before it), and once the clock has read sanely for 2M everything stamped before has expired. Round 13 took
     * a stamp as now only when it was looked at: the first record of a full ledger, stamped a day ahead and never looked
     * at again (its author had gone), held every changeset of the document back for the day (R14P-A1, `spare`); and one
     * looked at first long after the clock had come back was taken as then, 2M later than the clock allowed. Costs
     * nothing while the clock does not step back; else one walk of the records (at most APPEND_LEDGER_SIZE), only when
     * one of them is stamped later than `back`. True when the last failure was later than `back` (the hub's sweep)
     */
    private catchUp(): boolean {
        if (this.steps === this.clock.steps) return false;
        this.steps = this.clock.steps;
        const back = this.clock.back;
        const moved = this.failedAt > back;
        if (moved) this.failedAt = back;
        if (this.downAt > back) this.downAt = back;
        if (this.stoppedAt > back) this.stoppedAt = back;
        if (this.latest > back) {
            this.latest = back;
            for (const l of this.records.values()) if (l.at > back) l.at = back;
        }
        for (const [who, at] of this.waiters) if (at > back) this.waiters.set(who, back);
        // REQ-S180 (round 17): and when the storage calls in flight began
        if (this.busySince > back) this.busySince = back;
        // REQ-S102 (R26P-A1): and the last send-away
        if (this.sentAwayAt > back) this.sentAwayAt = back;
        // REQ-S176 (round 16): the identities' last failed appends too (at most APPEND_LEDGER_SIZE, only when one is later)
        if (this.latestStop > back) {
            this.latestStop = back;
            for (const t of this.tried.values()) if (t.stopAt > back) t.stopAt = back;
        }
        return moved;
    }

    /** REQ-S153: for the hub's sweep, the ledger caught up with the clock; true if its last failure was later than `back` */
    caughtUp(): boolean {
        return this.catchUp();
    }

    /**
     * not tried for twice the longest wait: forgotten. Round 15 (R15P-A3): later than 2M after it, not at 2M (REQ-S44's
     * `now() − at > 2M`, which REQ-S167 now states its bound by: after T + 2M, and by T + 2M + B inclusive)
     */
    private expired(at: number, now: number): boolean {
        return now - at > 2 * this.limits.APPEND_RETRY_MAX_MS;
    }

    /**
     * REQ-S154 (round 13, R13P-A3): a record that may go to make room: the one tried longest ago, if it has expired (the
     * records are in the order of their stamps, REQ-S153, so none has if it has not), or else one whose author was told
     * it is refused. Constant time (round 14, R14P-A1: it walked the records while the ledger was full, and the first was
     * the only one it looked at for expiry, whatever its stamp)
     */
    private spare(now: number): string | undefined {
        const first = this.records.values().next();
        if (first.done) return undefined;
        if (this.expired(first.value.at, now)) return first.value.key;
        return this.toldKeys.values().next().value;
    }

    /**
     * REQ-S168 (round 15, R15P-A1): when the ledger is full and no record may go (`spare`), the record a changeset of `who`
     * that has none takes: the oldest of an identity holding the most records, if that is at least two more than `who`
     * holds (taking it leaves that identity still holding as many as `who` then does, or more, so two identities never
     * take records from each other in turn). Constant time
     */
    private taken(who: string): string | undefined {
        const top = this.holders.get(this.most)?.values().next().value;
        if (top === undefined || this.most < this.held(who) + 2) return undefined;
        const theirs = this.byWho.get(top)!;
        return theirs instanceof Set ? theirs.values().next().value!.key : theirs.key;
    }

    /** REQ-S168: how many records `who` holds (one is kept as the record itself, as `seqs` keeps one seq: LIM-110) */
    private held(who: string): number {
        const mine = this.byWho.get(who);
        return mine === undefined ? 0 : mine instanceof Set ? mine.size : 1;
    }

    /** REQ-S154: full, and no record may go: a changeset of `who` that has none waits, untried (REQ-S168: nor taken) */
    private full(now: number, who: string): boolean {
        return this.records.size >= APPEND_LEDGER_SIZE && this.spare(now) === undefined && this.taken(who) === undefined;
    }

    /** REQ-S168: an identity holds one more record (`by` 1) or one fewer (`by` −1) */
    private count(who: string, by: 1 | -1): void {
        const n = this.held(who);
        const was = this.holders.get(n - by);
        if (was) {
            was.delete(who);
            if (was.size === 0) this.holders.delete(n - by);
        }
        if (n > 0) {
            const now = this.holders.get(n);
            if (now) now.add(who);
            else this.holders.set(n, new Set([who]));
        }
        if (n > this.most) this.most = n;
        while (this.most > 0 && !this.holders.has(this.most)) this.most--;
    }

    /** a record goes, and its key from the indexes */
    private remove(key: string): void {
        const l = this.records.get(key);
        if (!l) return;
        this.records.delete(key);
        this.toldKeys.delete(key);
        const seqs = this.seqs.get(l.client);
        if (typeof seqs !== 'object') this.seqs.delete(l.client);
        else {
            seqs.delete(l.seq);
            if (seqs.size === 1) this.seqs.set(l.client, seqs.values().next().value!);
        }
        const mine = this.byWho.get(l.who)!;
        if (!(mine instanceof Set)) this.byWho.delete(l.who);
        else {
            mine.delete(l);
            if (mine.size === 1) this.byWho.set(l.who, mine.values().next().value!);
        }
        this.count(l.who, -1);
    }

    /**
     * nothing to remember. REQ-S176 (round 16): nor a cool-down that has not ended (no identity's failed append here within
     * 2M of the last reading): the ledger went with its last record at the next store, and an attacker whose changeset
     * the storage refused sent that seq again with something it stores, to start again from R
     */
    get empty(): boolean {
        return this.records.size === 0 && this.fails === 0 && (this.latestStop === -Infinity || this.expired(this.latestStop, this.read));
    }

    /** when a try last failed here (REQ-S141: the order of the hub's sweep) */
    get lastFailure(): number {
        return this.failedAt;
    }

    /** everything in it has expired (after `caughtUp`) */
    stale(now: number): boolean {
        return this.expired(this.failedAt, now);
    }

    /**
     * REQ-S129 (round 19, R19P-A1): an append failed here within 2M (after `caughtUp`): the identities' cool-downs
     * (REQ-S176), whether they failed here (REQ-S177) and the turn are in use, and MAX_LEDGERS does not forget it
     */
    failedLately(now: number): boolean {
        return this.latestStop !== -Infinity && !this.expired(this.latestStop, now);
    }

    /** the document is up: nothing failed since the last store */
    get up(): boolean {
        return this.fails === 0;
    }

    /**
     * REQ-S102 (R26P-A1): a changeset was sent away here within APPEND_WAITER_MS (`sentAwayAt`): its writer comes back
     * within it (REQ-S178), and its room is kept for it, the document up or down. While the document is up only a
     * cool-down, the turn, a record's own wait or the full ledger send a changeset away, and none of them does later than
     * 2M + APPEND_WAITER_MS after the document's last failure (`yields`; each record expires 2M after its last try, every
     * cool-down and record's wait ends within M of it), so this ends by 2M + 2 APPEND_WAITER_MS after it. The pw2 fix
     * (reviewer A's RWP-A2): a room kept for it lasts longer: the last member may leave up to APPEND_WAITER_MS after the
     * last send-away (this is still true then), and the room is kept APPEND_WAITER_MS from that release: until the last
     * send-away plus 2 APPEND_WAITER_MS, at the latest 2M + 3 APPEND_WAITER_MS after the last failure (06 REQ-S206 point 2).
     * Round 27 (reviewer A's R27P-A2): the release reads this before its flush (REQ-S207) and keeps the room from the end of
     * the flush, so add the flush's own time D (a snapshot stored, the appends its room still had queued, REQ-S180; the room
     * is loaded for all of it, and a hello meanwhile waits for it, REQ-S127): until the last send-away plus
     * 2 APPEND_WAITER_MS + D, at the latest 2M + 3 APPEND_WAITER_MS + D after the last failure
     */
    holdsBack(): boolean {
        return this.time() - this.sentAwayAt < this.limits.APPEND_WAITER_MS;
    }

    /**
     * REQ-S125 (round 10, R10P-A1): what `verdict` would answer now for the changeset `client` sends next is `wait`. A
     * session sends the changeset it has in flight again after every welcome, with the same seq, until it is stored or
     * refused (07 REQ-C16), so that changeset is the client's latest record here; a client without one sends a changeset
     * that has not failed, which waits only while the document's wait holds every changeset back and the forced append
     * is not due (nothing can be stored for the document then, so nothing in it can change either). Round 15 (R15P-A5):
     * a latest record whose refusal was told (`told`) is not what the client sends next: the session sends that changeset
     * no more (07 REQ-C16), so the answer is the one for a changeset without a record (it answered for the told record,
     * `refuse`, and the hub loaded the document at every reconnect only for the next changeset to be sent away).
     * REQ-S168: `who` is the writer's identity; a writer sent away here is waiting for the document's turn as one sent
     * away by `verdict` is
     */
    waits(client: string, who = ''): boolean {
        const now = this.time();
        const seqs = this.seqs.get(client);
        let l: FailedAppend | undefined;
        if (seqs !== undefined) {
            let seq = -1;
            if (typeof seqs === 'number') seq = seqs;
            else for (const s of seqs) if (s > seq) seq = s;
            l = this.records.get(`${seq} ${client}`);
            if (l && this.toldKeys.has(l.key)) l = undefined;
        }
        const v = this.judge(l, who, now);
        // REQ-S176 (round 16): one cooling down waits, and is not waiting for the turn; nor one the full ledger sends away
        if (v === 'wait') this.waited(who, now);
        return v !== 'go' && v !== 'probe' && v !== 'refuse';
    }

    /** REQ-S168: `who` is the identity of the changeset's author (`user`); '' (left out) is one identity like any other */
    verdict(client: string, seq: number, who = '', out?: Refusal): 'go' | 'wait' | 'probe' | 'refuse' {
        const now = this.time();
        const l = this.records.get(`${seq} ${client}`);
        const v = this.judge(l, who, now);
        if (v === 'wait') this.waited(who, now);
        // REQ-S154 point 1 (round 16, R16P-A4): this record was refused; a `told` may mark it, and no other. Round 17
        // (R17P-A2): and only a `told` of this refusal, by its number
        if (v === 'refuse') {
            l!.refused = true;
            l!.refusal = ++this.numbered.refusals;
            if (out) out.refusal = l!.refusal;
        }
        // REQ-S176 (round 16, R16P-A1): the identity cools down: sent away, stopping nothing, and not waiting for the turn.
        // Round 16 (the author's, found when R13P-A3's writers got identities of their own): nor is one the full ledger
        // sends away (REQ-S154), which could not take the turn either: every identity holding a record gave way to it, no
        // record came to its refusal (which makes room), and 1 100 writers in turn were none of them refused
        // REQ-S102 (R26P-A1): sent away (the room answers UNAVAILABLE and closes the connection), for whatever reason
        if (v === 'wait' || v === 'cool' || v === 'full') this.sentAwayAt = now;
        return v === 'cool' || v === 'full' ? 'wait' : v;
    }

    /**
     * REQ-S177 (round 16, R16P-A1): a writer of `who` was disconnected without a verdict that said `wait`: a stop
     * (REQ-S2, REQ-S57) disconnected it with every member, or its probe was refused (REQ-S44 point 5). It comes back
     * within APPEND_WAITER_MS (07 REQ-C82, REQ-S178) and is waiting for the document's turn as one sent away is. A
     * writer of another identity whose round trip was longer than the hostile writer's pace was disconnected by a stop
     * before its changeset arrived, every time: it was never judged, so never sent away, and the turn never came to it
     * (A's QA1: one whose probe was refused was not waiting either)
     */
    away(who: string, stop = false): void {
        // the stop of a failed append (`stop`, called right after `failed`) counts only when that identity had failed here
        // before: an honest writer whose append failed once gives no turn to the writers who were connected with it and
        // may have nothing to send (they would hold it back APPEND_WAITER_MS, where its cool-down is R: LIM-147)
        if (stop && !this.again) return;
        this.waited(who, this.time());
    }

    /**
     * REQ-S180 (round 17, R17P-A1, A's QA4): a room of this document waits for its storage (`on`), or a call it waited for
     * settled. While it waits nobody it would serve is answered, so a writer waiting for the turn cannot come back: its
     * APPEND_WAITER_MS does not run meanwhile. A load that took longer than that after a stop forgot every writer the stop
     * had registered before any could be served, and the next hostile try went first; so did an honest writer's slow append
     * in front of them. A call that never settles (outside the storage's contract, 10 LIM-45) holds the stamps, and the
     * turn still ends 2M + APPEND_WAITER_MS after the document's last failure (`yields`)
     */
    busy(on: boolean): void {
        const now = this.time();
        if (on) {
            if (this.busyCalls++ === 0) this.busySince = now;
            return;
        }
        // a ledger made, or forgotten and made again, while a call was in flight did not see it begin
        if (this.busyCalls === 0 || --this.busyCalls > 0) return;
        const d = now - this.busySince;
        if (d > 0) for (const [who, at] of this.waiters) this.waiters.set(who, Math.min(now, at + d));
    }

    /**
     * REQ-S168 (round 15, R15P-A1): `who` was sent away now, for whatever reason (the turn too): it waits for the
     * document's turn (`yields`); past MAX_WAITERS the one tried most recently is forgotten
     */
    private waited(who: string, now: number): void {
        this.waiters.delete(who);
        this.waiters.set(who, now);
        if (this.waiters.size <= MAX_WAITERS) return;
        let drop: string | undefined;
        let worst = -Infinity;
        for (const v of this.waiters.keys()) {
            const n = this.tried.get(v)?.n ?? -Infinity;
            if (drop === undefined || n > worst) {
                drop = v;
                worst = n;
            }
        }
        this.waiters.delete(drop!);
    }

    /**
     * REQ-S168 (round 15, R15P-A1): while the document failed within 2M + APPEND_WAITER_MS, a changeset of `who`, an
     * identity that has failed here, gives the document's turn to another identity sent away within APPEND_WAITER_MS (it
     * comes back within it, 07's longest back-off) whose last try came before `who`'s; whether the document is down or
     * up. So of the writers that want the document's next try, the one tried least recently gets it, however often the
     * others come; an identity that has never failed here gives way to none, and after T + 2M + APPEND_WAITER_MS
     * (REQ-S167: the document's last failure is no later than T) nobody is sent away for the turn, though writers sent
     * away for it are waiting for it too. At most MAX_WAITERS to look at; the stale ones go. Round 15, the
     * author's further runs of the property (seeds 1043, 3105): the order was of the clock (a step made two failures
     * one moment, and the tie went to whoever came first), a store did not move its identity behind (one that had
     * failed long ago took the turn again with its next changeset), the turn held only while the document was down (a
     * store let the hostile writer fail at once, and the document's wait began again), and a writer sent away for the
     * turn was not waiting for it (held back for longer than APPEND_WAITER_MS, it lost its place); an honest writer was
     * stored up to 77 s past REQ-S168's bound as it then was, without j (with j, that version holds too). Not an
     * identity's own failure within 2M: two hostile identities taking the forced append in turn each came to it with its
     * last failure 2M old, and took it (1 851 runs of 5 000 broke the bound without j); nor the document's within 2M:
     * when every record had to expire first, the forced append came due 2M after the last failure, just as the turn
     * ended, and the hostile writer took it (5 runs of 5 000 without j; 2 with j, mutant H221)
     */
    private yields(who: string, now: number): boolean {
        if (this.waiters.size === 0) return false;
        const mine = this.tried.get(who);
        const { APPEND_RETRY_MAX_MS: most, APPEND_WAITER_MS: waiting } = this.limits;
        if (mine === undefined || !mine.failed || now - this.failedAt > 2 * most + waiting) return false;
        // REQ-S180 (round 17): the waiters' time stands still while the document waits for its storage
        const idle = this.busyCalls > 0 ? Math.min(now, this.busySince) : now;
        for (const [v, at] of this.waiters) {
            if (idle - at >= waiting) this.waiters.delete(v);
            // REQ-S176 (round 16): not to one cooling down, which could not take the turn
            else if (v !== who && (this.tried.get(v)?.n ?? -Infinity) < mine.n && !this.cooling(v, now)) return true;
        }
        return false;
    }

    /**
     * REQ-S168: an append of `who` was tried now (`failed`: and failed): last in the order of tries. REQ-S176 (round 16):
     * a failed one stopped the room: one more stop of `who`'s, or the first since it was quiet for longer than 2M
     */
    private triedNow(who: string, failed: boolean, now: number): void {
        const was = this.tried.get(who);
        this.tried.delete(who);
        this.unfailed.delete(who);
        let stops = was?.stops ?? 0;
        let stopAt = was?.stopAt ?? -Infinity;
        if (failed) {
            stops = now - stopAt > 2 * this.limits.APPEND_RETRY_MAX_MS ? 1 : stops + 1;
            stopAt = now;
            if (now > this.latestStop) this.latestStop = now;
            this.again = was?.failed === true;
        }
        const t: Tried = { n: ++this.tries, failed: failed || was?.failed === true, stops, stopAt };
        this.tried.set(who, t);
        if (!t.failed) this.unfailed.add(who);
        // LIM-166 (1): at most APPEND_LEDGER_SIZE identities. Round 19: one that never failed here goes first (forgotten, it
        // counts as never tried, first in the turn: it waits no longer for it); one that failed, only when every one here has
        if (this.tried.size > APPEND_LEDGER_SIZE) {
            const drop = this.unfailed.values().next().value ?? this.tried.keys().next().value!;
            this.tried.delete(drop);
            this.unfailed.delete(drop);
        }
    }

    /**
     * REQ-S176 (round 16, R16P-A1): `who` cools down: its last failed append here stopped the room less than
     * min(M, R × 2^(stops − 1)) ago. Its changesets are sent away (`wait`) untried, so they stop nothing; it is not
     * waiting for the turn while it cools down, and nobody gives the turn to it (`yields`)
     */
    private cooling(who: string, now: number): boolean {
        const t = this.tried.get(who);
        if (t === undefined || t.stops === 0) return false;
        const { APPEND_RETRY_MS: retry, APPEND_RETRY_MAX_MS: most } = this.limits;
        return now - t.stopAt < Math.min(most, retry * 2 ** (t.stops - 1));
    }

    /** l: the changeset's record, if it has one (an expired one is none). `cool`: `wait`, for the cool-down (REQ-S176) */
    private judge(l: FailedAppend | undefined, who: string, now: number): 'go' | 'wait' | 'cool' | 'full' | 'probe' | 'refuse' {
        const { APPEND_RETRY_MS: retry, APPEND_RETRY_MAX_MS: most, MAX_APPEND_FAILURES: max } = this.limits;
        if (l && this.expired(l.at, now)) l = undefined;
        // REQ-S71: refused once MAX − 1 of its failures came after a store (at least one: a single failure may be the
        // start of an outage, REQ-S72). REQ-S154: once the refusal has reached its author (`told`), its record may make
        // room for another
        if (l && l.strikes >= Math.max(1, max - 1)) return 'refuse';
        // REQ-S176 (round 16, R16P-A1): the identity's cool-down after its last failed append; before the turn and the
        // full ledger, so it is never counted as waiting
        if (this.cooling(who, now)) return 'cool';
        // REQ-S154 (round 13, R13P-A3): no record may go to make room for its own: it is not tried (round 16: nor waiting
        // for the turn, `verdict`)
        if (!l && this.full(now, who)) return 'full';
        // the changeset's own wait: doubling with every failure
        if (l && now - l.at < Math.min(most, retry * 2 ** (l.tries - 1))) return 'wait';
        // REQ-S168 (round 15, R15P-A1): an identity that has failed waits for the turn of one tried less recently
        if (this.yields(who, now)) return 'wait';
        if (this.fails === 0) return 'go';
        // may be the forced append: it has not failed since the last store (REQ-S71 (2): one that has may be the one
        // the storage keeps refusing, and would take every forced append)
        const free = !l || l.storedSince;
        // REQ-S70: the forced append, once the room has not been stopped for the longest wait
        if (free && now - this.stoppedAt >= most) return 'go';
        // the document's wait: none after the first failure, then doubling with every failed try
        if (this.fails > 1 && now - this.failedAt < Math.min(most, retry * 2 ** (this.fails - 1))) return 'wait';
        // REQ-S57: after a failure with the mark a probe may cost what an append costs; REQ-S78: after two probes
        // refused with the mark, one a load did not help, a probe can find out nothing more
        if (free ? this.markedSince : this.markedProbes >= 2) return 'go';
        // REQ-S91 (R8P-A1): a probe refused with the mark stops the room, moving the forced append on by M, and every
        // refusal lengthens the document's wait. Once the storage has refused with the mark since the last store, no
        // probe is made whose refusal would make that wait end later than M after the document went down: the
        // changeset (one that failed since the last store) waits for its record to expire, 2M after its failure, and
        // is then the forced append. Before any refusal with the mark the probe is made (REQ-S71 needs it: a storage
        // that takes snapshots and refuses this changeset), and the first such refusal of a late probe is no failure
        // of the document (`snapshot`)
        if (this.markedSince && this.late(now)) return 'wait';
        return 'probe';
    }

    /** the document is down, and a probe refused now would make its wait end later than M after it went down (REQ-S91) */
    private late(now: number): boolean {
        const { APPEND_RETRY_MS: retry, APPEND_RETRY_MAX_MS: most } = this.limits;
        return this.fails > 0 && now + Math.min(most, retry * 2 ** this.fails) > this.downAt + most;
    }

    /**
     * a try failed: the document is down. `stop`: the forced append waits from it (a failure that stopped the room,
     * but not a strike while the document was up, which stopped it too); `marked`: with the mark of REQ-S57; `probe`:
     * the try was a probe
     */
    private fault(now: number, stop: boolean, marked: boolean, probe: boolean): void {
        if (this.fails === 0) this.downAt = now;
        this.fails++;
        this.failedAt = now;
        if (marked) this.markedSince = true;
        // REQ-S78: a failed append starts the count again; a probe refused without the mark changes nothing (R8P-A1)
        if (!probe) this.markedProbes = 0;
        else if (marked) this.markedProbes++;
        if (stop) this.stoppedAt = this.failedAt;
    }

    /** REQ-S168: `who` is the identity of the changeset's author (`user`); '' (left out) is one identity like any other */
    failed(client: string, seq: number, reload: boolean, who = ''): void {
        const now = this.time();
        const key = `${seq} ${client}`;
        let l = this.records.get(key);
        // tried now: it goes to the end, where the records tried most recently are (REQ-S153: stamped now, no earlier
        // than any of them), in the ledger and among its identity's records
        if (l && !this.expired(l.at, now)) {
            this.records.delete(key);
            const mine = this.byWho.get(l.who)!;
            if (mine instanceof Set) {
                mine.delete(l);
                mine.add(l);
            }
        } else {
            this.remove(key);
            // REQ-S154: one that expired, or was refused and told, makes room; REQ-S168: else one an identity holding two
            // more than `who` takes; `verdict` tries no changeset without a record while none may go, so the one tried
            // longest ago goes only if one got here all the same
            if (this.records.size >= APPEND_LEDGER_SIZE) this.remove(this.spare(now) ?? this.taken(who) ?? this.records.keys().next().value!);
            l = new FailedAppend(now, client, seq, key, who);
            const seqs = this.seqs.get(client);
            if (seqs === undefined) this.seqs.set(client, seq);
            else if (typeof seqs === 'number') this.seqs.set(client, new Set([seqs, seq]));
            else seqs.add(seq);
        }
        // R15P-A4: keyed by the record's own key, one string however often it fails
        this.records.set(l.key, l);
        if (l.tries === 0) {
            const mine = this.byWho.get(l.who);
            if (mine === undefined) this.byWho.set(l.who, l);
            else if (mine instanceof Set) mine.add(l);
            else this.byWho.set(l.who, new Set([mine, l]));
            this.count(l.who, 1);
        }
        l.tries++;
        l.at = now;
        this.latest = now;
        // REQ-S168: the identity whose append failed now was tried most recently of all; REQ-S176: its cool-down
        this.triedNow(who, true, now);
        // REQ-S71 (R9P-A1): a failure after a store since its last one is a strike, with the mark or without it. A
        // strike while the document was up: the storage stores others, so the forced append need not wait
        const strike = l.storedSince;
        if (strike) l.strikes++;
        l.storedSince = false;
        this.fault(now, !(strike && this.fails === 0), reload, false);
    }

    /**
     * REQ-S168: `who`, the identity of the changeset's author, is waiting for nothing now, and was tried most recently of
     * all (round 15, seed 1043: one that had failed long before the others took the turn again with its next changeset)
     */
    stored(client: string, seq: number, who = ''): void {
        const now = this.time();
        this.remove(`${seq} ${client}`);
        this.waiters.delete(who);
        this.triedNow(who, false, now);
        this.store(now);
    }

    /**
     * REQ-S154 (round 14, R14P-A2): the refusal of this changeset (`refuse`) was handed to its author's connection: its
     * record may make room for another (`spare`). R15P-A4: the set holds the record's own key
     */
    told(client: string, seq: number, refusal: number | undefined): void {
        const l = this.records.get(`${seq} ${client}`);
        // REQ-S154 point 1 (round 16, R16P-A4): only the record the verdict refused; a `told` that settles after it went
        // records nothing, even when the same changeset failed again meanwhile (a new record under the same key). Round 17
        // (R17P-A2): and only for the refusal it answers: not when that new record was refused too (its own refusal has
        // not reached its author yet); one without a number answers none
        if (l && l.refused && l.refusal === refusal) this.toldKeys.add(l.key);
    }

    /**
     * REQ-S130 (round 11, R11P-A2): the changeset is in the document's log, stored by an append that failed (06 REQ-S21:
     * a refused append may be in the next load). Its record goes, and nothing else changes: that it was stored says
     * nothing of the storage now. The record answered REQ-S125 for the client's next changeset until it expired (2M): a
     * writer was sent away for up to M beyond REQ-S70's T + M + B (605 s where 335 s is the bound).
     */
    known(client: string, seq: number): void {
        this.remove(`${seq} ${client}`);
    }

    /**
     * Any snapshot stored; a probe refused (the hub tells only of these: a snapshot no verdict asked for, refused
     * with the mark or without it, tried nobody's changeset and says nothing about appends, REQ-S77). With the mark
     * the room stopped (REQ-S57); without it only the author was sent away.
     */
    snapshot(outcome: 'stored' | 'refused' | 'reload'): void {
        const now = this.time();
        if (outcome === 'stored') return this.store(now);
        const marked = outcome === 'reload';
        // REQ-S91: the first refusal with the mark since the last store, of a probe made after the document's wait
        // passed M from when it went down (`late`), stopped the room (REQ-S57) but moves neither the forced append
        // nor the document's wait: counted, it held back by up to M every changeset that had not failed (the forced
        // append) and the one that had (its record's expiry), past REQ-S70's bounds. Every later refusal with the mark
        // is a failure as before: no probe is made late once there was one (`verdict`)
        if (marked && !this.markedSince && this.late(now)) {
            this.markedSince = true;
            this.markedProbes++;
            return;
        }
        this.fault(now, marked, marked, true);
    }

    /** the storage took something: the document is up, and a failure of any changeset from now on is a strike */
    private store(now: number): void {
        // nothing failed since the last store: every record has been marked, and only the expired ones (the first ones,
        // REQ-S153) go. Else every record is walked, once per store that ends an outage
        const marked = this.fails === 0;
        this.fails = 0;
        this.markedSince = false;
        this.markedProbes = 0;
        for (const [key, l] of this.records) {
            if (this.expired(l.at, now)) this.remove(key);
            else if (marked) break;
            else l.storedSince = true;
        }
    }
}

/**
 * 06 REQ-S189 (round 23, R23P-A1): a connection's presence place in its room's queue, as the hub counts it (REQ-S40): one
 * frame of `chars` characters, the frame whose state the room keeps for the place, until the room's promise for it,
 * `queued`, is settled. `counted` is false once it counts no more
 */
interface Place {
    readonly queued: Promise<void>;
    chars: number;
    counted: boolean;
}

/** What the transport holds per connection. */
export interface Peer {
    /** a text frame arrived; resolves when it has been handled */
    message(raw: unknown): Promise<void>;
    /** the connection is gone; the transport must call this exactly when its side is closed, also after `Sink.close` */
    closed(): Promise<void>;
}

/**
 * What the transport gives the hub per connection. Neither may throw (REQ-S32); see `accept` for one that does. What they
 * return is not waited for; a promise they return (an `async` function) that is rejected is taken for a throw (REQ-S155).
 */
export interface Sink {
    send(raw: string): void;
    close(): void;
}

/**
 * The largest `maxFrameChars`: no string is longer (V8 13.6 holds at most 2^29 − 24 code units, `0x1fffffe8`; 2^29
 * itself was allowed, a limit no frame could reach: the storage record's §4.2), and three times it in bytes is still a frame limit ws
 * enforces, so the transport's default `maxPayload` can follow it (REQ-S31).
 */
const MAX_FRAME_LIMIT = 0x1fffffe8;

/** A numeric option (REQ-S55): `undefined` is the default; anything else must pass `ok`, or a RangeError names it. */
/**
 * 06 REQ-S55 (round 18, R18P-A4): a function option, read once (REQ-S128): a function, or not given (`undefined`);
 * anything else (`null` and `false` too) is a TypeError when the hub is made
 */
function functionOption<T>(name: string, value: T | undefined): T | undefined {
    const given: unknown = value;
    if (given === undefined || typeof given === 'function') return value;
    // 05 REQ-P50 (round 19, R19P-A3): `Array.isArray` through `attempt`: on a revoked Proxy it throws, and `new Hub` threw the
    // engine's TypeError instead of this one
    const isArray = attempt(() => Array.isArray(given));
    throw new TypeError(`Hub: ${name} must be a function or left out, got ${given === null ? 'null' : 'value' in isArray && isArray.value ? 'an array' : typeof given}`);
}

/**
 * 06 REQ-S55 (round 21, reviewer A's QA1): `room` and `room.limits`, each read once (REQ-S128): a copy of the own members
 * of an object that is no array, or `{}` when left out; anything else (`null`, a string, an array, a revoked Proxy, one
 * whose trap or getter throws) is a TypeError when the hub is made. A string's characters and an array's indexes were
 * taken for limits (`[5]` was accepted), and a revoked Proxy threw the engine's TypeError. Inherited members are not read
 */
function objectOption(name: string, value: unknown): Record<string, unknown> {
    if (value === undefined) return {};
    const copy = attempt(() => (typeof value === 'object' && value !== null && !Array.isArray(value) ? ownMembers(value) : null));
    if ('value' in copy && copy.value !== null) return copy.value;
    throw new TypeError(`Hub: ${name} must be an object or left out, got ${shownValue(value)}`);
}

/**
 * 06 REQ-S55 (round 23, R23P-B2): the own members of `room`, by one listing of its keys, the non-enumerable ones too, each
 * read once, as `limitsOption` reads `room.limits` (the spread left them out: `limits`, `families`, `now`, `clientId` or
 * `onEvent` defined not enumerable were ignored silently, an invalid one never checked). A symbol names no option: not read
 */
function ownMembers(value: object): Record<string, unknown> {
    const copy: Record<string, unknown> = {};
    for (const k of Reflect.ownKeys(value)) {
        // (as the spread: `__proto__` an own member of the copy, not its prototype)
        if (typeof k === 'string') Object.defineProperty(copy, k, { value: (value as Record<string, unknown>)[k], enumerable: true, writable: true, configurable: true });
    }
    return copy;
}

/**
 * 06 REQ-S55 (round 22, reviewer A's QA3): `room.limits`, read once (REQ-S128): every own member of an object that is no
 * array, by one listing of its keys, the non-enumerable ones too (the spread left them out: `MAX_BEHIND` defined as -1 and
 * not enumerable was taken silently, and the default used); a symbol key names no limit (RangeError, as a misspelt name).
 * Anything else is the TypeError of `objectOption`
 */
function limitsOption(value: unknown): Record<string, unknown> {
    if (value === undefined) return {};
    const read = attempt(() => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
        const copy: Record<string, unknown> = {};
        let symbol = false;
        for (const k of Reflect.ownKeys(value)) {
            if (typeof k === 'symbol') symbol = true;
            // (as the spread: `__proto__` an own member of the copy, not its prototype)
            else Object.defineProperty(copy, k, { value: (value as Record<string, unknown>)[k], enumerable: true, writable: true, configurable: true });
        }
        return { copy, symbol };
    });
    if (!('value' in read) || read.value === null) throw new TypeError(`Hub: room.limits must be an object or left out, got ${shownValue(value)}`);
    if (read.value.symbol) throw new RangeError(`Hub: room.limits must name only limits of the protocol's LIMITS, got a symbol`);
    return read.value.copy;
}

function numberOption(name: string, value: unknown, fallback: number, ok: (n: number) => boolean, what: string): number {
    if (value === undefined) return fallback;
    // 05 REQ-P50 (round 20, R20P-A2): the value as `shownValue` writes it, which reads nothing of it that may throw. `String`
    // threw a TypeError for a symbol, a revoked Proxy or an object without a prototype, and whatever an object's
    // `toString` or `Symbol.toPrimitive` threw, instead of this RangeError (reviewer A's a2-options)
    if (typeof value !== 'number' || !ok(value)) throw new RangeError(`Hub: ${name} must be ${what}, got ${shownValue(value)}`);
    return value;
}

export class Hub {
    private readonly rooms = new Map<string, Promise<Room | null>>();
    private closing = false;
    private readonly now: () => number;
    /** REQ-S153 (round 14, R14P-A1): where the clock last stepped back to, as `now` reads it */
    private readonly steps: ClockSteps = { steps: 0, back: 0 };
    /** REQ-S154 point 1 (round 18, R18P-A2): the refusals of all the hub's ledgers, numbered once for the hub's lifetime */
    private readonly numbered: RefusalCount = { refusals: 0 };
    /** what the storage did with each document's writes, while there is something to remember (REQ-S44, R5P-B6) */
    private readonly ledgers = new Map<string, AppendLedger>();
    /** The frame limit in effect, in UTF-16 code units (read-only). The transport's default `maxPayload` follows it. */
    readonly maxFrameChars: number;
    private readonly maxPendingFrames: number;
    private readonly maxPendingChars: number;
    /** `room.families` as it was checked (REQ-S86) */
    private readonly families: string[];
    /** how long the room of a document that is down is kept after its last member left (REQ-S102): APPEND_RETRY_MAX_MS */
    private readonly keepMs: number;
    /**
     * REQ-S102 (R26P-A1): how long the room of a document that is up is kept after its last member left, when its ledger
     * sent a writer away within this long (`holdsBack`): APPEND_WAITER_MS, the time that writer comes back within (REQ-S178)
     */
    private readonly waiterKeepMs: number;
    /**
     * REQ-S128 (round 11, R11P-A4): the deployment's options, each read once, here, and only these copies used: a getter
     * `authenticate` that threw later gave a hello `unexpected error` instead of REQ-S123's answer, and `room.limits`
     * changed after REQ-S55 had checked it (a NaN) stopped every room opened afterwards at its first snapshot
     */
    private readonly storage: Storage;
    private readonly authenticate: Authenticate | undefined;
    /** REQ-S169: the identity of every connection when there is no `authenticate` */
    private readonly anonymous: Identity;
    private readonly create: HubOptions['create'];
    private readonly onError: HubOptions['onError'];
    /** `room`, a copy, with `limits` the copy that was checked and `families` the checked copy (REQ-S86) */
    private readonly roomOpts: RoomOptions;
    private readonly clientId: ((key: string) => unknown) | undefined;

    constructor(opts: HubOptions) {
        this.storage = opts.storage;
        // REQ-S55 (round 18, R18P-A4): a function or left out, as `onError`. A falsy value counted as not given (everybody
        // `anonymous`), and anything else truthy made every `hello` a non-fatal INTERNAL, so the clients came back for ever
        this.authenticate = functionOption('authenticate', opts.authenticate);
        // REQ-S169: read once (REQ-S128), and only `true` lets anybody write: a string "false" from a setting is no yes
        const anonymousWriters: unknown = opts.anonymousWriters;
        if (anonymousWriters !== undefined && typeof anonymousWriters !== 'boolean') throw new TypeError(`Hub: anonymousWriters must be true, false or left out, got ${typeof anonymousWriters === 'string' ? JSON.stringify(anonymousWriters) : anonymousWriters === null ? 'null' : typeof anonymousWriters}`);
        this.anonymous = { user: 'anonymous', role: anonymousWriters === true ? 'writer' : 'reader' };
        // REQ-S55 (round 18, R18P-A4): `create` the same: anything else truthy failed every load of an unknown document
        this.create = functionOption('create', opts.create);
        // REQ-S55 (round 21, reviewer A's QA2): `onError` as the other functions, with the same words
        const onError = functionOption('onError', opts.onError);
        // REQ-S55 (round 21, reviewer A's QA1): `room` and `room.limits` objects or left out, each copied once (REQ-S128)
        const room = objectOption('room', opts.room) as RoomOptions;
        room.limits = limitsOption(room.limits) as Partial<Limits>;
        // REQ-S55 (round 20, reviewer A's QA1): the rooms' functions as `authenticate`: a function or left out. A string as
        // `clientId` made every hello a non-fatal INTERNAL (the clients came back for ever); as `room.now` every reading was a
        // fault (REQ-S142: the rooms' time stood still); as `room.onEvent` every call threw, and was ignored (REQ-S30)
        this.clientId = functionOption('room.clientId', room.clientId);
        functionOption('room.now', room.now);
        functionOption('room.onEvent', room.onEvent);
        // REQ-S142 (round 12, R12P-A5, QA3): the hub's clock, and the rooms' when they have none of their own, read through
        // one guard: what it throws is reported to onError (the first time, then once in CLOCK_REPORTS_EVERY) and the last
        // time it gave stands in, so the hub's time stands still while the clock throws. A throw in `release` left the
        // connection counted for ever (its room never unloaded, its ledger protected), and nobody was told
        // REQ-S153 (round 13, R13P-A5): a reading that is no finite number is such a fault too (`clockReading`)
        // REQ-S55 (round 20, A's QA1): a function or left out; a string stood still at 0 for ever (every reading a fault)
        const clock = functionOption('now', opts.now) ?? (() => performance.now());
        // REQ-S153 (round 14, R14P-A1): a reading lower than the time taken before (a reading, or the stand-in) is a step
        // back (`steps`), which the ledgers catch up with. The stand-in before the clock has given anything is 0: things
        // are stamped with it, so a first reading below it is a step too (the property's seed 520: a clock that threw,
        // then read four hours below 0, held a writer back for the four hours)
        let last = 0;
        let read = false;
        let faults = 0;
        const steps = this.steps;
        this.now = () => {
            const r = clockReading(unawaited(() => clock()));
            if (typeof r === 'number') {
                if (read && r < last) {
                    steps.steps++;
                    steps.back = r;
                }
                read = true;
                return (last = r);
            }
            if (faults++ % CLOCK_REPORTS_EVERY === 0) this.report(undefined, `the clock ${r.fault}; the last time it gave (${last}) stands in (${faults} time(s) so far)`, r.error);
            read = true;
            return last;
        };
        // Checked here, not when they are first used: NaN, from a setting that is not there, turned every limit of
        // REQ-S40 off (R5SA-6).
        this.maxFrameChars = numberOption('maxFrameChars', opts.maxFrameChars, LIMITS.MAX_FRAME_CHARS, (n) => Number.isInteger(n) && n >= 1 && n <= MAX_FRAME_LIMIT, `a whole number from 1 to ${MAX_FRAME_LIMIT} (0x1fffffe8, the longest string)`);
        // No Infinity here: frames of no characters count nothing towards maxPendingChars, only this bounds them.
        this.maxPendingFrames = numberOption('maxPendingFrames', opts.maxPendingFrames, 1024, (n) => Number.isSafeInteger(n) && n >= 1, 'a whole number, 1 or more');
        this.maxPendingChars = numberOption('maxPendingChars', opts.maxPendingChars, 2 * this.maxFrameChars, (n) => n === Infinity || (Number.isSafeInteger(n) && n >= 1), 'a whole number, 1 or more, or Infinity');
        this.onError = onError;
        // The rooms' limits are numbers too. The frame limit has one source: a room checks its entries against the
        // frames the hub admits, and a different value here would silently lose to one or the other (R5P-A3).
        const limits: Record<string, unknown> = room.limits;
        // (round 20, A's QA2: APPEND_WAITER_MS by its own rule below, not this one, whose message named 0 and Infinity, two
        // values it does not take)
        // REQ-S55 (round 21, reviewer A's QA1): and each a limit: a name that is none (a misspelt one, a session's limit) was
        // taken and never looked at
        for (const name of Object.keys(limits)) if (!Object.prototype.hasOwnProperty.call(LIMITS, name)) throw new RangeError(`Hub: room.limits must name only limits of the protocol's LIMITS, got ${shownValue(name)}`);
        for (const [name, value] of Object.entries(limits)) if (name !== 'APPEND_WAITER_MS') numberOption(`room.limits.${name}`, value, 0, (n) => n === Infinity || (Number.isSafeInteger(n) && n >= 0), 'a whole number, 0 or more, or Infinity');
        // REQ-S178 (round 16, R16P-A2): the turn keeps a writer that was sent away until it can be back: its back-off (07
        // REQ-C82, at most RECONNECT_MOST_MS) and as much again for the connection. 10 s forgot every waiting writer before
        // it came back (an honest writer waited 9 840 s where REQ-S168 says 630 s); Infinity would never end the turn
        numberOption('room.limits.APPEND_WAITER_MS', limits.APPEND_WAITER_MS, 0, (n) => Number.isSafeInteger(n) && n >= APPEND_WAITER_LEAST_MS, `a whole number, ${APPEND_WAITER_LEAST_MS} or more`);
        if (limits.MAX_FRAME_CHARS !== undefined && limits.MAX_FRAME_CHARS !== this.maxFrameChars) throw new RangeError(`Hub: room.limits.MAX_FRAME_CHARS must be left out or equal maxFrameChars (${this.maxFrameChars}), got ${String(limits.MAX_FRAME_CHARS)}`);
        // REQ-S76: the families go into every welcome; checked here, not when the first room opens. REQ-S86 (R7P-B4):
        // with the parser's predicate, and the copy that was checked is what every room is given
        const families = familiesFrom(room.families);
        if ('fault' in families) throw new RangeError(`Hub: room.families ${families.fault}`);
        this.families = families.families;
        room.families = this.families;
        this.roomOpts = room;
        this.keepMs = limitsWith(LIMITS, room.limits).APPEND_RETRY_MAX_MS;
        this.waiterKeepMs = limitsWith(LIMITS, room.limits).APPEND_WAITER_MS;
    }

    /**
     * Tell the operator what the client is told only in fixed words (REQ-S56): the reason may name paths or hosts
     * of the server (QB4). An observer that throws or rejects does not break the hub, as for the rooms' (REQ-S30, R5P-B3).
     */
    private report(unit: string | undefined, message: string, error: unknown): void {
        const onError = this.onError;
        observe(() => onError?.(unit, message, error));
    }

    /**
     * What a room of this document is opened with: the hub's clock, the hub's frame limit (an entry larger than the
     * frames the hub admits, or than the default when the hub admits larger ones, was the wrong bound: R5P-A3), and
     * the hub's memory of failed appends.
     */
    private roomOptions(unit: string): RoomOptions {
        // REQ-S55 (R7SB-3): a limit given as undefined is the default, here and in the room
        const limits: Limits = { ...limitsWith(LIMITS, this.roomOpts.limits), MAX_FRAME_CHARS: this.maxFrameChars };
        const ledgers = this.ledgers;
        /**
         * something failed: the ledger of this document, made if needed, becomes the most recently active one. One that
         * is stale is not replaced (REQ-S92, R8P-A2): the document has a room (it failed), so the ledger was kept for
         * it, and nothing was stored since; a new one began the document's wait again at R, every try of which stopped
         * the room in an outage with the mark
         */
        const failure = (record: (l: AppendLedger) => void) => {
            let l = ledgers.get(unit);
            const made = !l;
            if (!l) l = new AppendLedger(this.now, limits, this.steps, this.numbered);
            ledgers.set(unit, l);
            const before = l.lastFailure;
            record(l);
            // REQ-S141: the order the sweep goes by is that of the last failures (QA2, round 9: a refusal that is no
            // failure, REQ-S91, does not move it)
            if (made || l.lastFailure !== before) {
                this.order.touch(unit);
                this.parked.delete(unit);
            }
            this.sweepLedgers();
        };
        /** something was stored: only a ledger there is changes, and one with nothing left goes */
        const success = (record: (l: AppendLedger) => void) => {
            const l = ledgers.get(unit);
            if (!l) return;
            record(l);
            if (l.empty) this.forget(unit);
            // REQ-S141: up again, REQ-S126 keeps it no more
            else if (l.up) this.unpark(unit);
        };
        const appendGuard: AppendGuard = {
            // REQ-S168 (round 15, R15P-A1): with the identity of the changeset's author
            verdict: (client, seq, who, out) => ledgers.get(unit)?.verdict(client, seq, who, out) ?? 'go',
            failed: (client, seq, reload, who) => failure((l) => l.failed(client, seq, reload, who)),
            stored: (client, seq, who) => success((l) => l.stored(client, seq, who)),
            known: (client, seq) => success((l) => l.known(client, seq)),
            snapshot: (outcome, probe) => {
                // REQ-S77 (R7P-A1): a snapshot that no verdict asked for (periodic, `flush`, `close`) tried nobody's
                // changeset; refused, with the mark or without it, it is no try: it makes no ledger, starts no wait
                // and holds back no forced append (the mark still stops the room, REQ-S57). Stored, it is a store.
                if (outcome !== 'stored' && !probe) return;
                (outcome === 'stored' ? success : failure)((l) => l.snapshot(outcome));
            },
            // REQ-S101 (R9P-A3, A4): a try failed since the last store
            down: () => ledgers.get(unit)?.up === false,
            // REQ-S154 (round 14, R14P-A2): the refusal reached the author's connection
            told: (client, seq, refusal) => ledgers.get(unit)?.told(client, seq, refusal),
            // REQ-S177 (round 16, R16P-A1): a writer disconnected by a stop, or after a refused probe, waits for the turn
            away: (who, stop) => ledgers.get(unit)?.away(who, stop),
            // REQ-S180 (round 17, R17P-A1): the room waits for the storage, or a call settled
            busy: (on) => ledgers.get(unit)?.busy(on),
        };
        // REQ-S142, REQ-S55 (round 15, R15P-A6): `room.now` given as undefined is not given, and the rooms use the hub's clock
        // (the spread of `{ now: undefined }` put `undefined` over it, and the rooms used `performance.now`)
        return { ...this.roomOpts, now: this.roomOpts.now ?? this.now, families: this.families, limits: { ...this.roomOpts.limits, MAX_FRAME_CHARS: this.maxFrameChars }, appendGuard };
    }

    /**
     * R5P-B6: ledgers are forgotten without a success in their document. Those whose last failure is older than twice
     * APPEND_RETRY_MAX_MS hold nothing that has not expired, and go, unless their document has a room (loaded or
     * loading, or kept: REQ-S102) and is down (REQ-S92, R8P-A2): its ledger is what keeps the stops of an outage within
     * REQ-S72 (1) while somebody is there, and a document with a room costs more than its ledger. Beyond MAX_LEDGERS, the
     * ledgers of documents that have no room go, the one that failed longest ago first; REQ-S129 (round 11, R11P-A1): not
     * one REQ-S126 keeps either (with more than MAX_LEDGERS documents down, each writer coming back without a ledger had
     * the ledger of another one forgotten: 0.89 loads a connection with 1 200 documents down), so those are kept beyond
     * MAX_LEDGERS. Called when something fails, and when a room is loaded or unloaded.
     *
     * REQ-S141 (round 12, R12P-A1): a sweep looks at the ledgers in the order of their last failure (`order`), from the
     * oldest, while they are stale or more than MAX_LEDGERS: one that may go goes; one REQ-S126 keeps is set aside
     * (`parked`) until its `seen` expires or its document is up again, and then put back at the end; one its room keeps
     * moves to the end (at most SWEEP_STEPS a sweep). It walked every ledger and all of `seen` (N² for the hub). Each
     * ledger and each `seen` goes, and is set aside or put back, once per event that made it (a failure, a connection
     * counted or let go, a store), so a sweep costs a bounded amount, amortized, whatever N. A ledger put back that is no
     * longer kept goes when it reaches the front: within 2M; only memory is kept meanwhile, never less.
     */
    private sweepLedgers(): void {
        this.dropKept();
        const now = this.now();
        // REQ-S126 (round 10, R10P-A2): when connections of a document were last counted or let go, while within M; an
        // entry older than that counts for nothing (`keeps`), and goes from the front (each entry once: paid for by its
        // `see`). REQ-S141: a ledger set aside while it protected it is looked at again
        for (;;) {
            const unit = this.seenOrder.first();
            if (unit === undefined) break;
            // REQ-S153 (round 13, R13P-A5): one stamped later than now is taken as seen now, and goes to the end (once:
            // paid for by the `see` that stamped it). It stood at the front: no entry behind it expired, no ledger set
            // aside came back, until the clock reached it (a day), after the clock had recovered
            const at = this.seen.get(unit)!;
            if (at > now) {
                this.see(unit, now);
                continue;
            }
            if (!(now - at >= this.keepMs)) break;
            this.seenOrder.shift();
            this.seen.delete(unit);
            this.unpark(unit);
        }
        let moved = 0;
        for (;;) {
            const unit = this.order.first();
            if (unit === undefined) break;
            const l = this.ledgers.get(unit)!;
            // REQ-S153: its last failure stamped later than where the clock last stepped back to is taken as that; it goes to
            // the end (once a step and a ledger)
            if (l.caughtUp()) {
                this.order.touch(unit);
                continue;
            }
            // REQ-S129 (round 19, R19P-A1): the ledgers set aside are beyond the cap, and do not count towards it. Counted, 1 025
            // documents an attacker had made fail once and kept a connection to held it over the cap for ever, and every other
            // ledger went whenever its document was up and had no room, its identities' cool-downs with it
            const over = this.ledgers.size - this.parked.size > MAX_LEDGERS;
            // the order is by last failure (REQ-S141), so mostly the ones behind it failed later. Not always (round 20, reviewer
            // A's QA6): one kept by its room, one put back (`unpark`) and one caught up after a step of the clock went to the
            // end whenever they had failed. A stale one behind this one then stays until this one is stale too or leaves the
            // front, at most 2M later (this one failed within 2M): memory, within 10 LIM-110's "2M after"
            if (!l.stale(now) && !over) break;
            // REQ-S92, REQ-S126, REQ-S129: kept while its document is down and has a connection (or one on its way), or had
            // one within M, at any count: set aside until that may have ended (`unpark`), not looked at again meanwhile
            if (this.keeps(unit, l, now)) {
                this.order.drop(unit);
                this.parked.add(unit);
                continue;
            }
            // a stale one stays while its document is down and has a room (REQ-S92); beyond MAX_LEDGERS, one with a room, and
            // (round 19, R19P-A1) one whose document had a failed append within 2M: forgetting it began the attackers' cool-downs
            // again at R, and their every failure was a first one, which registers nobody (REQ-S177)
            const room = this.rooms.has(unit);
            if (l.stale(now) ? !(!l.up && room) : !room && !l.failedLately(now)) {
                this.forget(unit);
                continue;
            }
            // kept by its failed append (no room): it ends the sweep as one that is not stale does below the cap (the ones behind
            // it failed later, but for those that went to the end, above). Moved behind them, the order was by last failure
            // no more: stale ledgers stood behind it while the cap no longer applied
            if (!room) break;
            // kept by its room: behind the others, at most SWEEP_STEPS a sweep (rooms without a connection are at most the
            // MAX_KEPT_ROOMS kept and those being unloaded)
            if (++moved > SWEEP_STEPS) break;
            this.order.touch(unit);
        }
    }

    /**
     * REQ-S141: a ledger set aside because REQ-S126 kept it goes back into the order (at its end) when that may have
     * ended: its `seen` expired, or its document is up again (`success`); a failure puts it back too (`failure`)
     */
    private unpark(unit: string): void {
        if (this.parked.delete(unit) && this.ledgers.has(unit)) this.order.touch(unit);
    }

    /** a ledger goes (and its place in the order) */
    private forget(unit: string): void {
        this.ledgers.delete(unit);
        this.order.drop(unit);
        this.parked.delete(unit);
    }

    /** REQ-S126: a connection of a document that has a ledger was counted or let go now (moved to the end of `seenOrder`) */
    private see(unit: string, at: number): void {
        this.seen.set(unit, at);
        this.seenOrder.touch(unit);
    }

    /** REQ-S126: a ledger of a document that is down and has a connection (or one on its way), or had one within M */
    private keeps(unit: string, l: AppendLedger, now: number): boolean {
        if (l.up) return false;
        if (this.refs.has(unit)) return true;
        const at = this.seen.get(unit);
        return at !== undefined && !(now - at >= this.keepMs);
    }

    /**
     * The room of a document, opened (or created) on first use. A room that failed is opened afresh. A document
     * that is not there is not created once the hub is shutting down (R5P-B4): `close()` waits for this promise,
     * and nothing may reach the storage after it has returned. The caller then refuses the hello as shutting down.
     */
    private room(unit: string, identity: Identity): Promise<Room | null> {
        if (this.dropKept()) this.sweepLedgers();
        const have = this.rooms.get(unit);
        if (have) {
            // REQ-S102: somebody joins a room that was kept
            this.kept.delete(unit);
            return have;
        }
        const p = (async () => {
            const options = this.roomOptions(unit);
            const room = await Room.open(unit, this.storage, options);
            if (room || this.closing) return room;
            // REQ-S123 (round 10): called through `settle` (05 REQ-P51), as `authenticate` is
            const create = this.create;
            const made = create ? await settle(() => create(unit, identity)) : { value: null };
            if ('error' in made) throw made.error;
            const initial = made.value as Book | null;
            return initial && !this.closing ? Room.create(unit, this.storage, initial, options) : null;
        })();
        this.rooms.set(unit, p);
        this.sweepLedgers();
        p.then(
            (room) => {
                if (!room && this.rooms.get(unit) === p) this.rooms.delete(unit);
            },
            (e: unknown) => {
                handled(e);
                if (this.rooms.get(unit) === p) this.rooms.delete(unit);
            }
        );
        return p;
    }

    /** A loaded room, if any (tests, tooling). */
    async peek(unit: string): Promise<Room | null> {
        return (await this.rooms.get(unit)) ?? null;
    }

    /** connections bound, or about to be bound, to each document; a room is only unloaded at zero */
    private readonly refs = new Map<string, number>();

    /**
     * REQ-S126 (round 10, R10P-A2): when a connection of each document that has a ledger was last counted (a hello) or
     * let go, kept while the document has connections or for M after that: the ledger of a document that is down is not
     * forgotten meanwhile. Only documents with a ledger: one that gets its ledger later has a connection then
     */
    private readonly seen = new Map<string, number>();
    /** REQ-S141: the entries of `seen`, the one set longest ago first */
    private readonly seenOrder = new Queue();
    /** REQ-S141: the ledgers, the one that failed longest ago first (but those set aside) */
    private readonly order = new Queue();
    /** REQ-S141: the ledgers set aside while REQ-S126 keeps them */
    private readonly parked = new Set<string>();

    /**
     * REQ-S127 (round 10, R10P-A6): the `flush` before a room is unloaded (or kept), per document, while it is pending: a
     * hello for the document waits for it before it joins, and joins the room only if that flush left it running (a
     * refusal with the mark of REQ-S57 that came back late stopped the room with the writer who had joined meanwhile)
     */
    private readonly unloading = new Map<string, Promise<void>>();

    /**
     * REQ-S102 (R9P-A2..A4): the rooms of documents that are down, kept after their last member left, and until when
     * (APPEND_RETRY_MAX_MS later), oldest first. A member that comes back in the meantime joins the same room: it is
     * not loaded again for every reconnect of a lone writer (R9P-A3: a load, a read-back and a refused snapshot each
     * time), and the document keeps its ledger (REQ-S92) when the only member's link drops for a moment (R9P-A2).
     * R26P-A1: and the rooms of documents that are up whose ledger sent a writer away within APPEND_WAITER_MS
     * (`holdsBack`), for APPEND_WAITER_MS (`ms`: how long it was kept for). Either is counted from the end of the release's
     * flush (`until`, round 27, reviewer A's R27P-A2: not from the moment the count reached 0, nor from the read of
     * `holdsBack` before the flush, REQ-S207: a flush longer than the keep would have let the room go as soon as it ended)
     */
    private readonly kept = new Map<string, { p: Promise<Room | null>; until: number; ms: number }>();

    /**
     * Unload the kept rooms whose time is up, without a snapshot (the document is down: REQ-S101; a room kept while it
     * was up, R26P-A1, made its snapshot at the `flush` of the release that kept it, and nobody joined it since). Called
     * at every sweep of the ledgers, before a room is looked for and when a connection is released, so a hub nobody talks
     * to keeps them until its next hello, or its close (10 LIM-95). Whether any was unloaded (its ledger may go at the
     * next sweep).
     */
    private dropKept(): boolean {
        const now = this.now();
        let dropped = false;
        for (const [unit, k] of this.kept) {
            // REQ-S153 (round 13, R13P-A5): one kept at a time later than now is taken as kept now. Each is looked at (at
            // most MAX_KEPT_ROOMS): one kept during a jump stayed for the jump and held back every one kept after it, and
            // taken as kept when it was reached, each held the next back by M more
            if (k.until - k.ms > now) k.until = now + k.ms;
            if (now < k.until) continue;
            this.kept.delete(unit);
            // a join that is on its way (counted, not yet looking) loads the document again
            if (this.rooms.get(unit) === k.p) {
                this.rooms.delete(unit);
                dropped = true;
            }
        }
        return dropped;
    }

    private async release(unit: string): Promise<void> {
        // REQ-S142 (round 12, R12P-A5): counted down before anything else is read
        const left = (this.refs.get(unit) ?? 1) - 1;
        if (left > 0) this.refs.set(unit, left);
        else this.refs.delete(unit);
        if (this.ledgers.has(unit)) this.see(unit, this.now());
        if (left > 0) return;
        if (this.dropKept()) this.sweepLedgers();
        const p = this.rooms.get(unit);
        if (!p) return;
        const room = await p.catch((e: unknown) => (handled(e), null));
        // REQ-S206 (pw2, RWP-A1): whether the ledger sent a writer away within APPEND_WAITER_MS, read before the flush: a
        // snapshot it stores is a store, and a ledger with nothing left then goes (`success`), so a writer the turn had sent
        // away a moment before found the room unloaded and loaded the document again (reviewer A's B3). Round 27 (reviewer B's
        // QB3): read once the room's promise settled, one `await` after the count reached 0; a ledger gone by then (a sweep
        // forgets a stale one of a document that is up, REQ-S44 point 4) reads as none (06 REQ-S207, 10 LIM-58 (1))
        const heldBack = this.ledgers.get(unit)?.holdsBack() === true;
        // REQ-S101: no snapshot while the document is down (it is the room's to decide, on its queue). REQ-S127: a hello
        // meanwhile waits for it
        if (room) {
            const flushed = room.flush();
            this.unloading.set(unit, flushed);
            await flushed;
            if (this.unloading.get(unit) === flushed) this.unloading.delete(unit);
        }
        // nothing may be awaited between this check and the removal: a join in between would be left on a room
        // that the next join does not find, and the document would have two rooms
        if (!this.refs.has(unit) && this.rooms.get(unit) === p) {
            // REQ-S102: the room of a document that is down is kept a while (once: a release that finds it kept
            // does not keep it longer). R26P-A1 (the wrap-up of rounds 25 and 26): and the room of a document that is up
            // whose ledger sent a writer away within APPEND_WAITER_MS (`holdsBack`: its cool-down, the turn of REQ-S168,
            // its record's own wait), for APPEND_WAITER_MS: that writer comes back within it. It was unloaded, and such a
            // writer loaded the whole document at every reconnect until the turn or its cool-down ended. Whether it is down
            // is read now (an append the room still had queued may have failed meanwhile); whether the ledger sent somebody
            // away, before the flush too (`heldBack`, pw2 RWP-A1: the ledger may be gone by now). Kept from now, the end of the
            // flush (06 REQ-S206 point 2, round 27, R27P-A2: so until the last send-away plus 2W and the flush's time)
            const ledger = this.ledgers.get(unit);
            const ms = !room || room.dead ? 0 : ledger?.up === false ? this.keepMs : heldBack || ledger?.holdsBack() === true ? this.waiterKeepMs : 0;
            if (ms > 0) {
                if (this.kept.get(unit)?.p === p) return;
                // REQ-S102 (round 10, R10P-A1): at most MAX_KEPT_ROOMS, and once that many are kept a room let go later
                // is unloaded as before: kept rooms that unloaded each other were loaded again at nearly every reconnect
                // of their writers (0.94 loads a connection with 256 documents down)
                if (this.dropKept()) this.sweepLedgers();
                if (this.kept.size < MAX_KEPT_ROOMS) {
                    this.kept.delete(unit);
                    this.kept.set(unit, { p, until: this.now() + ms, ms });
                    return;
                }
            }
            this.kept.delete(unit);
            this.rooms.delete(unit);
            this.sweepLedgers();
        }
    }

    /**
     * Shut down: from now on every hello is refused, every loaded room stores what is new and disconnects its
     * members. A room is never left running behind the hub's back (REQ-S29).
     */
    async close(): Promise<void> {
        this.closing = true;
        this.kept.clear();
        const all = [...this.rooms.values()];
        for (const p of all) {
            const room = await p.catch((e: unknown) => (handled(e), null));
            if (room) await room.close();
        }
        this.rooms.clear();
    }

    /** A new connection. Frames are handled strictly in the order they arrive. */
    accept(sink: Sink): Peer {
        let room: Room | null = null;
        let unit: string | undefined;
        let open = true;
        let chain: Promise<void> = Promise.resolve();
        /** arrival times of the hellos inside the current window */
        let hellos: number[] = [];
        const now = this.now;
        // REQ-S32: the transport's `send` and `close` must not throw. A `send` that throws all the same is taken for a
        // connection that is gone (QB3): it is dismissed, once, and nothing more is sent to it; what it threw goes to
        // the operator. It reaches neither the room that sent (a broadcast that threw stopped the room for every
        // member) nor the frame being handled (Peer.message() rejected, or threw).
        //
        // REQ-S155 (round 13, R13P-B5): what they return is no answer the hub waits for; a promise (a thenable) they return
        // that is rejected is a failure as a throw is, told the same way (a `send` while the connection is still open:
        // the first one dismisses it), and handled (05 REQ-P57). An `async` send that rejected when the connection dropped
        // ended the process. REQ-S151 (round 13, R13P-A1): the text is the message's, written once (`frameText`)
        const sendFailed = (e: unknown) => {
            if (!open) return;
            this.report(unit, `the transport could not send: ${reasonOf(e)}`, e);
            conn.close();
        };
        const closeFailed = (e: unknown) => this.report(unit, `the transport could not close: ${reasonOf(e)}`, e);
        /** REQ-S155 (round 16, R16P-A5): the transport answered that it did not send a frame: dismissed, once, not reported */
        const unsent = () => {
            if (open) conn.close();
        };
        // REQ-S154 (round 14, R14P-A2): `send` answers false when the message was not handed to the transport (the connection
        // was dismissed, or the transport threw). 05 REQ-P59 (round 14, R14P-A3): what the transport throws is caught by
        // `attempt`, so a promise thrown gets a handler (a thrown rejected promise ended the process)
        const conn: Connection = {
            send: (msg: ServerMessage) => {
                if (!open) return false;
                const raw = frameText(msg);
                const sent = attempt(() => sink.send(raw));
                if ('error' in sent) {
                    this.report(unit, `the transport could not send: ${reasonOf(sent.error)}`, sent.error);
                    conn.close();
                    return false;
                }
                // REQ-S155, REQ-S154 (round 15, R15P-A2): what the transport returns, if it may be a thenable, is a send that is
                // done when it is fulfilled: the answer is then a promise of whether it was (a rejection is a send that failed,
                // as a throw is, and the message was not handed over). It answered true at once, and a refusal whose send was
                // rejected counted as told: its record made room, and the changeset was tried 2 × MAX times
                const v: unknown = sent.value;
                // REQ-S155 (round 16, R16P-A5; 10 LIM-139): `false`, at once or as what its promise is fulfilled with, is the
                // transport saying the frame was not handed over: not sent, as with a throw, but no fault (nothing to
                // report): the connection, which missed a frame, is dismissed. It was taken for sent, and a refusal the
                // transport said it had not sent counted as told
                if (v === false) {
                    unsent();
                    return false;
                }
                if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return true;
                return settle(() => v).then((r) => {
                    if (!('value' in r)) sendFailed(r.error);
                    else if (r.value !== false) return true;
                    else unsent();
                    return false;
                });
            },
            close: () => {
                if (!open) return;
                open = false;
                const closed = attempt(() => sink.close());
                if ('error' in closed) this.report(unit, `the transport could not close: ${reasonOf(closed.error)}`, closed.error);
                else whenRejected(closed.value, closeFailed);
            },
        };
        const refuse = (code: 'PROTOCOL' | 'AUTH' | 'NOT_FOUND' | 'INTERNAL' | 'UNAVAILABLE' | 'VERSION', msg: string, fatal: boolean) => {
            conn.send({ type: 'error', code, msg, fatal });
            conn.close();
        };
        /**
         * REQ-S187, REQ-S189 (round 23, R23P-A1): the connection's last presence place in the room's queue. A presence merged
         * into it (the room returns the place's promise) takes the count of the frame it replaced; nothing of the frame
         * itself stays held. Round 22 kept each merged frame (its text, its closures, three promises) until the room handled
         * the place: with the queue waiting on storage, one connection sending presence frames one at a time grew the hub
         * without bound, each counting no more
         */
        let lastPlace: Place | null = null;
        /** REQ-S40, REQ-S189: the place counts no more (once) */
        const unplace = (place: Place) => {
            if (!place.counted) return;
            place.counted = false;
            waiting--;
            waitingChars -= place.chars;
        };
        /**
         * REQ-S189: a new place, counted as the frame that made it until the room's promise for it is settled (never rejected;
         * a reason goes to `handled` first, 05 REQ-P62). One reaction on that promise per place, made here and not in
         * `message` or `handle`, so that it holds no frame's text
         */
        const placed = (queued: Promise<void>, chars: number): Place => {
            const place: Place = { queued, chars, counted: true };
            void queued
                .then(
                    () => undefined,
                    (e: unknown) => handled(e)
                )
                .then(() => unplace(place));
            return place;
        };
        /** REQ-S188: whatever frame comes next would be let in (REQ-S40 points 3 and 4) */
        const early = () => waiting < maxWaiting && waitingChars + maxFrame <= maxWaitingChars;
        /**
         * REQ-S15. Settles once the connection's next frame may go to the room: a hello or a submit once the room is done
         * with it (a submit's time held outside the queue included, REQ-S181); a presence or a ping once it is in the room's
         * queue (REQ-S186, round 21, R21P-A2: they call no storage, and each waited a whole pass of the queue, the room putting
         * another identity's held changeset in ahead of the next one), while whatever frame comes next would be let in
         * (REQ-S188, round 22), else once the room is done with it. A ping then gives the room's promise for it in `queued`
         * (it counts until that is settled, REQ-S40); a presence's count goes to its place (`take`: this frame's characters,
         * and its own count ends, REQ-S189)
         */
        const handle = async (raw: unknown, take: () => number): Promise<{ queued: Promise<void> } | void> => {
            if (!open) return;
            const parsed = parseClientMessage(raw, this.maxFrameChars);
            // REQ-P31 (R6P-B5): a hello whose field the session cannot change is refused with the code that stops it
            if (!parsed.ok) return refuse(parsed.code ?? 'PROTOCOL', parsed.error, parsed.code !== undefined);
            const msg = parsed.msg;
            if (msg.type !== 'hello') {
                if (!room) return refuse('PROTOCOL', 'hello must come first', false);
                const queued = room.receive(conn, msg);
                // REQ-S188 (round 22, R22P-A1): a presence or a ping lets the next frame follow at once only while the frame
                // that comes next, whatever it is, would be let in (`early`): a transport that pauses reading (REQ-S41) is
                // then never refused for what it was let read; else the next frame follows once the room is done with this
                // one, as before round 21
                if (msg.type === 'presence') {
                    // REQ-S187, REQ-S189 (round 23, R23P-A1): this frame's count goes to its place. The room gave the last
                    // place, still waiting in its queue, this one's state (the same promise; only before that place's task
                    // starts, so before the place counts no more): the frame it replaced counts no more and this one counts
                    // in its stead. Else this frame makes a new place
                    const chars = take();
                    let place = lastPlace;
                    if (place?.queued === queued) {
                        waiting--;
                        waitingChars -= place.chars;
                        place.chars = chars;
                    } else lastPlace = place = placed(queued, chars);
                    if (early()) return;
                    await queued;
                    unplace(place);
                    return;
                }
                if (msg.type === 'ping' && early()) return { queued };
                await queued;
                return;
            }
            if (unit !== undefined && msg.unit !== unit) return refuse('PROTOCOL', 'a connection serves one document', false);
            if (this.closing) return refuse('UNAVAILABLE', 'the server is shutting down; reconnect', false);
            // a client of another version is told so before anything is looked up or loaded for it
            if (msg.v !== PROTOCOL_VERSION || msg.ot !== OT_VERSION) return refuse('VERSION', `server speaks protocol ${PROTOCOL_VERSION}, transform ${OT_VERSION}`, true);
            // every hello may cost a snapshot: a connection gets only so many per window (R2P-8)
            const t = now();
            hellos = hellos.filter((x) => t - x < LIMITS.HELLO_WINDOW_MS);
            if (hellos.length >= LIMITS.MAX_HELLOS) return refuse('PROTOCOL', 'too many hellos', false);
            hellos.push(t);
            if (unit === undefined) {
                // counted before anything is awaited, so that the room cannot be unloaded under this join
                unit = msg.unit;
                this.refs.set(unit, (this.refs.get(unit) ?? 0) + 1);
            }
            // REQ-S126, REQ-S152 (round 13, QA2): no `see` here. While the connection is counted, `keeps` does not read
            // `seen`, and its `release` stamps it when it is let go; this one only left a place in the queue
            // REQ-S123 (round 10, R10P-B1's server side): `authenticate` is called through `settle` (05 REQ-P51): a throw is
            // a failure as a rejection is, and a thenable it returns has its `then` called once, what that returns handled
            // (`await` left a promise it returned unhandled, which ends a Node process)
            const authenticate = this.authenticate;
            // REQ-S169: without it, the reader `anonymous`, or the writer if the deployment said so (`anonymousWriters`)
            const auth = authenticate ? await settle(() => authenticate(msg.token, msg.unit)) : { value: this.anonymous };
            if ('error' in auth) {
                this.report(msg.unit, `authentication is unavailable: ${reasonOf(auth.error)}`, auth.error);
                return refuse('INTERNAL', 'authentication is unavailable', false);
            }
            let identity = auth.value as Identity | null;
            if (!identity) return refuse('AUTH', 'not allowed', true);
            // REQ-S74 (R6P-B6): what goes into this connection's frames is checked before anything is loaded for it
            // (the room checks it again, and takes a copy, when the connection joins). The session is told only in
            // fixed words (REQ-S56); the operator why.
            // REQ-S82 (R7P-B3): read once; the copy that was checked is what the room is given
            const checked = identityOf(identity);
            if ('fault' in checked) {
                this.report(msg.unit, `authentication returned an identity no session could read: ${checked.fault}`, identity);
                return refuse('INTERNAL', 'authentication is unavailable', false);
            }
            identity = checked.identity;
            // REQ-P22: the id is derived from the key, never taken from the client. 05 REQ-P62 (round 14, R14P-A3): through
            // `attempt`, so a rejected promise it throws is handled (a plain `catch` left it to end the process)
            const derived = attempt(() => (this.clientId ?? clientIdOf)(msg.key));
            if ('error' in derived) {
                this.report(msg.unit, `clientId failed: ${reasonOf(derived.error)}`, derived.error);
                return refuse('INTERNAL', 'the client id is unavailable', false);
            }
            const client: unknown = derived.value;
            // REQ-S74 (R8P-B3): a promise is no id (refused below), and its rejection is told, not left unhandled
            const forUnit = msg.unit;
            handleRejection(client, (e) => this.report(forUnit, `clientId returned a promise that was rejected: ${reasonOf(e)}`, e));
            const badId = clientIdFault(client);
            if (badId !== null) {
                this.report(msg.unit, `clientId returned what is no client id: ${badId}`, client);
                return refuse('INTERNAL', 'the client id is unavailable', false);
            }
            // REQ-S125 (round 10, R10P-A1): while MAX_KEPT_ROOMS rooms are kept (REQ-S102), a writer of a document that is
            // down and has no room, whose next changeset the ledger would hold back now, is told so without the document
            // being loaded: it would be loaded (replayed, read back, REQ-S81) only for that changeset to be sent away, at
            // every reconnect, once more documents are down than rooms are kept. A reader is served (the ledger sends it
            // nowhere), and so is a writer whose changeset would be tried or refused
            // REQ-S125 (round 11, R11P-A2): only while the document is down, as it says: a document that is up is loaded
            const ledger = this.ledgers.get(msg.unit);
            if (identity.role === 'writer' && this.kept.size >= MAX_KEPT_ROOMS && !this.rooms.has(msg.unit) && ledger?.up === false && ledger.waits(client as string, identity.user)) {
                return refuse('UNAVAILABLE', 'the document cannot store anything right now; reconnect later', false);
            }
            // REQ-S127 (round 10, R10P-A6): the flush before the room is unloaded settles first
            const unloading = this.unloading.get(msg.unit);
            if (unloading) await unloading;
            if (!open) return;
            let target: Room | null = null;
            try {
                for (let tries = 0; ; tries++) {
                    // R5P-B4: after an await (the authentication, a dead room) the hub may have begun to shut down;
                    // from then on nothing is loaded or created for a hello
                    if (this.closing) return refuse('UNAVAILABLE', 'the server is shutting down; reconnect', false);
                    const p = this.room(msg.unit, identity);
                    target = await p;
                    if (!target?.dead) break;
                    // It failed since it was loaded: load the document again from storage. Only the promise
                    // that gave the dead room is removed, and nothing is awaited between the check and the
                    // removal, so two joins cannot each replace the room (R2P-1).
                    if (this.rooms.get(msg.unit) === p) this.rooms.delete(msg.unit);
                    if (tries >= 2) return refuse('UNAVAILABLE', 'the document cannot be served right now', false);
                }
            } catch (e) {
                handled(e);
                // the client is not told why: the reason may name paths of the server (QB4)
                this.report(msg.unit, `the document could not be loaded: ${reasonOf(e)}`, e);
                return refuse('INTERNAL', 'the document could not be loaded', false);
            }
            if (!open) return;
            // before NOT_FOUND: a document that was not created because the hub is shutting down may exist later
            if (this.closing) return refuse('UNAVAILABLE', 'the server is shutting down; reconnect', false);
            if (!target) return refuse('NOT_FOUND', 'no such document', true);
            if (room && room !== target) await room.leave(conn);
            room = target;
            await room.join(conn, msg, identity, client as string);
        };
        let finished = false;
        const finish = (): Promise<void> => {
            open = false;
            if (finished) return chain;
            finished = true;
            chain = chain
                .then(async () => {
                    const r = room;
                    room = null;
                    if (r) await r.leave(conn);
                    if (unit !== undefined) await this.release(unit);
                })
                // REQ-S142 (round 12, R12P-A5): told, not swallowed
                .catch((e: unknown) => {
                    handled(e);
                    this.report(unit, `letting the connection go failed: ${reasonOf(e)}`, e);
                });
            return chain;
        };
        // REQ-S40: what a connection sends while it is not being served (authentication, a document that
        // loads, a busy room) is kept only up to an allowance. A transport that can stop reading does so
        // (REQ-S41); this bounds what arrives all the same, whoever the sender is (R3P-10).
        const maxFrame = this.maxFrameChars;
        /**
         * REQ-S84 (R7P-B8): a frame larger than maxFrameChars that a session sends again, unchanged, on every attempt (its
         * hello, its presence state: 05 REQ-P40) would be refused on every attempt, and the session would reconnect for
         * ever. That session is stopped (VERSION, fatal: 05 REQ-P31), and the operator is told, since the cause is this
         * hub's setting. Any other frame that is too large is refused as before, not fatal (REQ-S40).
         */
        const tooLarge = (raw: string) => {
            const kind = unshrinkable(raw);
            if (!kind) return refuse('PROTOCOL', 'frame too large', false);
            this.report(unit, `a session's ${kind} of ${raw.length} characters is larger than maxFrameChars (${maxFrame}), and the session would send it again on every attempt: it is stopped (REQ-S84)`, undefined);
            refuse('VERSION', `frame too large: this server takes frames of at most ${maxFrame} characters`, true);
        };
        const maxWaiting = this.maxPendingFrames;
        const maxWaitingChars = this.maxPendingChars;
        let waiting = 0;
        let waitingChars = 0;
        return {
            message: (raw) => {
                // a connection that was closed here is not listened to any more
                if (finished || !open) return chain;
                // only text has a length that can be counted towards what waits (REQ-S40)
                const chars = typeof raw === 'string' ? raw.length : 0;
                if (typeof raw !== 'string') refuse('PROTOCOL', 'frame is not text', false);
                else if (chars > maxFrame) tooLarge(raw);
                else if (waiting >= maxWaiting) refuse('PROTOCOL', 'too many frames waiting', false);
                else if (waiting > 0 && waitingChars + chars > maxWaitingChars) refuse('PROTOCOL', 'too much waiting', false);
                if (!open) return chain;
                waiting++;
                waitingChars += chars;
                // REQ-S40: once, when the room is done with the frame; a presence's count goes to its place instead (`take`,
                // REQ-S189)
                let counted = true;
                const release = () => {
                    if (!counted) return;
                    counted = false;
                    waiting--;
                    waitingChars -= chars;
                };
                const take = () => {
                    counted = false;
                    return chars;
                };
                const step = chain.then(() => handle(raw, take)).catch((e: unknown) => {
                    handled(e);
                    this.report(unit, `unexpected error: ${reasonOf(e)}`, e);
                    refuse('INTERNAL', 'unexpected error', false);
                });
                // REQ-S15, REQ-S186: the connection's next frame goes to the room once `handle` says it may; so does the
                // transport's next read (06 §2.2, REQ-S41). REQ-S188 (round 22): a frame the hub waited for counts no more
                // before then, so the frame a pausing transport reads next is never refused for it (it counted until three
                // reactions later, and with `maxPendingFrames` 1 every frame read on was "too many frames waiting")
                chain = step.then((r) => {
                    if (r === undefined) release();
                });
                // REQ-S40: the frame waits until the room is done with it, a ping in the room's queue too (the room's promise
                // is never rejected; settled either way, the frame counts no more; a reason goes to `handled` first, 05
                // REQ-P62). A presence's place does so (REQ-S189): `handle` gives none here
                void step
                    .then((r) => r?.queued)
                    .then(
                        () => undefined,
                        (e: unknown) => handled(e)
                    )
                    .then(release);
                return chain;
            },
            closed: finish,
        };
    }

    /** Resolves when every frame received so far has been handled (tests). */
    async idle(): Promise<void> {
        for (const p of this.rooms.values()) {
            const room = await p.catch((e: unknown) => (handled(e), null));
            if (room) await room.idle();
        }
    }
}
