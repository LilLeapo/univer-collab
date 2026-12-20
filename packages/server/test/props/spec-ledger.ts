/**
 * A reference of the hub's ledger of failed appends, written from the text of 06 §2.8 (REQ-S44 points 1–5, REQ-S70,
 * REQ-S71, REQ-S77, REQ-S78, REQ-S91, REQ-S103), the turn of REQ-S168, the cool-down of REQ-S176, the writers sent away
 * of REQ-S177, the storage calls in flight of REQ-S180, the full ledger of REQ-S154, the hello's question of REQ-S125,
 * the records a welcome clears (REQ-S130), the send-away the hub keeps a room for (REQ-S206 / REQ-S207), and the clock of
 * REQ-S142 / REQ-S153 (the hub's guarded reading, its steps back and the catch-up of every stamp).
 *
 * It is not the code: the records are one ordered map (the order of their last failure, which REQ-S153 point 2 says is
 * the order of their stamps), the identities another (the order of their last try, REQ-S168 point 2), and everything the
 * code keeps as an index (holders, seqs, the latest stamps) is computed here by walking. Ties the spec leaves open are
 * broken as the text's own words order them: "the identity holding the most" is the one that reached that count first;
 * "the earliest told" is the one told first; a waiter dropped past MAX_WAITERS is the one tried most recently, the first
 * such in the order they were sent away.
 */

/** the limits of 05 the ledger reads (room.limits, with the defaults) */
export interface LedgerLimits {
    /** APPEND_RETRY_MS */
    R: number;
    /** APPEND_RETRY_MAX_MS */
    M: number;
    /** MAX_APPEND_FAILURES */
    MAX: number;
    /** APPEND_WAITER_MS */
    W: number;
}

/** REQ-S44 point 4: APPEND_LEDGER_SIZE; REQ-S168 point 2: MAX_WAITERS */
export const SIZE = 1024;
export const MAX_WAITERS = 64;

/**
 * The hub's clock as REQ-S142 / REQ-S153 point 1 and 2 read it: a reading that is a finite number is the time (a reading
 * lower than the time taken before is a step back, to it); anything else (a throw, NaN, ±Infinity, a string, an object)
 * is a fault, and the last time taken stands in (0 before any).
 */
export class SpecClock {
    last = 0;
    read = false;
    steps = 0;
    back = 0;
    faults = 0;
    reading(raw: { value: unknown } | { error: unknown }): number {
        const v = 'value' in raw ? raw.value : undefined;
        if ('value' in raw && typeof v === 'number' && Number.isFinite(v)) {
            if (this.read && v < this.last) {
                this.steps++;
                this.back = v;
            }
            this.read = true;
            this.last = v;
            return v;
        }
        this.faults++;
        this.read = true;
        return this.last;
    }
}

interface Rec {
    client: string;
    seq: number;
    key: string;
    who: string;
    /** REQ-S44: its failures, its strikes (failures after a store since the one before, REQ-S103), a store since */
    tries: number;
    strikes: number;
    storedSince: boolean;
    /** its last failure */
    at: number;
    /** REQ-S154 point 1: the number of its latest refusal (0: never refused) */
    refusal: number;
}

interface Ident {
    /** REQ-S168 point 2: where its last try stands in the order of tries (a count) */
    n: number;
    /** an append of it ever failed here */
    failed: boolean;
    /** REQ-S176: its failed appends since it was last quiet, the last of them */
    stops: number;
    stopAt: number;
}

export type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
type Judged = Verdict | 'cool' | 'full';

/** One document's ledger (REQ-S44). `now` reads the hub's clock once (`SpecClock.reading` of the raw value). */
export class SpecLedger {
    /** the records, in the order of their last failure */
    readonly recs = new Map<string, Rec>();
    /** REQ-S154 point 1: the keys of the records whose refusal reached their author, in the order they were told */
    readonly toldKeys: string[] = [];
    fails = 0;
    failedAt: number;
    stoppedAt = -Infinity;
    downAt = -Infinity;
    markedSince = false;
    markedProbes = 0;
    /** REQ-S168: the identities by the order of their last try (the least recently tried first) */
    readonly ids = new Map<string, Ident>();
    tries = 0;
    /** REQ-S168: the writers sent away, in the order they were (last) sent away, and when */
    readonly waiters = new Map<string, number>();
    /** REQ-S177: the identity of the last failed append had failed here before it */
    again = false;
    /** REQ-S180 */
    busyCalls = 0;
    busySince = -Infinity;
    /** REQ-S206 / REQ-S102: when a changeset was last sent away by the verdict */
    sentAwayAt = -Infinity;
    /** REQ-S176 / REQ-S44 point 4: the last failed append here (its stamp, caught up as the others) */
    lastStop = -Infinity;
    /** the last time the ledger read the clock (what `empty` measures by) */
    readAt = -Infinity;
    /** REQ-S153: the steps of the clock this ledger caught up with */
    steps: number;
    /** REQ-S168 point 1: when each identity's count of records last changed */
    private readonly countAt = new Map<string, number>();
    private changes = 0;

    constructor(
        private readonly clock: SpecClock,
        private readonly now: () => number,
        private readonly L: LedgerLimits,
        private readonly numbered: { n: number }
    ) {
        this.failedAt = now();
        this.steps = clock.steps;
    }

    // ---- REQ-S153 point 2: the first use after a step back takes every stamp later than `back` as `back` -----------
    private time(): number {
        const now = this.now();
        this.catchUp();
        this.readAt = now;
        return now;
    }

    /** REQ-S44: `now() − at > 2M` is as no record (round 15: later than 2M, not at it) */
    private expired(at: number, now: number): boolean {
        return now - at > 2 * this.L.M;
    }

    private held(who: string): number {
        let n = 0;
        for (const r of this.recs.values()) if (r.who === who) n++;
        return n;
    }

    private recount(who: string): void {
        this.countAt.set(who, ++this.changes);
    }

    // ---- REQ-S154 / REQ-S168 point 1: making room ----------------------------------------------------------------
    /** the record that may go: the one failed longest ago if it expired, else the earliest told */
    private spare(now: number): string | undefined {
        const first = this.recs.values().next();
        if (first.done) return undefined;
        if (this.expired(first.value.at, now)) return first.value.key;
        return this.toldKeys[0];
    }

    /** the oldest record of the identity holding the most records, if that is at least two more than `who` holds */
    private taken(who: string): string | undefined {
        const counts = new Map<string, number>();
        for (const r of this.recs.values()) counts.set(r.who, (counts.get(r.who) ?? 0) + 1);
        let top: string | undefined;
        let most = 0;
        for (const [w, n] of counts) {
            if (n > most || (n === most && top !== undefined && this.countAt.get(w)! < this.countAt.get(top)!)) {
                top = w;
                most = n;
            }
        }
        if (top === undefined || most < (counts.get(who) ?? 0) + 2) return undefined;
        for (const r of this.recs.values()) if (r.who === top) return r.key;
        return undefined;
    }

    private full(now: number, who: string): boolean {
        return this.recs.size >= SIZE && this.spare(now) === undefined && this.taken(who) === undefined;
    }

    private remove(key: string): void {
        const r = this.recs.get(key);
        if (!r) return;
        this.recs.delete(key);
        const i = this.toldKeys.indexOf(key);
        if (i >= 0) this.toldKeys.splice(i, 1);
        this.recount(r.who);
    }

    // ---- REQ-S176: the cool-down; REQ-S168 point 2: the turn ------------------------------------------------------
    private cooling(who: string, now: number): boolean {
        const t = this.ids.get(who);
        if (t === undefined || t.stops === 0) return false;
        return now - t.stopAt < Math.min(this.L.M, this.L.R * 2 ** (t.stops - 1));
    }

    /** sent away now: waiting for the turn; past MAX_WAITERS the one tried most recently goes */
    private waited(who: string, now: number): void {
        this.waiters.delete(who);
        this.waiters.set(who, now);
        if (this.waiters.size <= MAX_WAITERS) return;
        let drop: string | undefined;
        let worst = -Infinity;
        for (const v of this.waiters.keys()) {
            const n = this.ids.get(v)?.n ?? -Infinity;
            if (drop === undefined || n > worst) {
                drop = v;
                worst = n;
            }
        }
        this.waiters.delete(drop!);
    }

    /**
     * REQ-S168 point 2: within 2M + W of the document's last failure, an identity that failed here gives the turn to one
     * sent away within W (REQ-S180: whose time stood still while a storage call was in flight), not cooling down, tried
     * before it. The waiters are looked at in the order they were sent away; a stale one goes as it is looked at.
     */
    private yields(who: string, now: number): boolean {
        if (this.waiters.size === 0) return false;
        const mine = this.ids.get(who);
        if (mine === undefined || !mine.failed || now - this.failedAt > 2 * this.L.M + this.L.W) return false;
        const idle = this.busyCalls > 0 ? Math.min(now, this.busySince) : now;
        for (const [v, at] of [...this.waiters]) {
            if (idle - at >= this.L.W) this.waiters.delete(v);
            else if (v !== who && (this.ids.get(v)?.n ?? -Infinity) < mine.n && !this.cooling(v, now)) return true;
        }
        return false;
    }

    /** REQ-S168: `who` tried now (`failed`: and failed): last in the order of tries; at most SIZE identities */
    private triedNow(who: string, failed: boolean, now: number): void {
        const was = this.ids.get(who);
        this.ids.delete(who);
        let stops = was?.stops ?? 0;
        let stopAt = was?.stopAt ?? -Infinity;
        if (failed) {
            // REQ-S176: s = 1 when its last failed append is more than 2M ago (or none), else s + 1
            stops = now - stopAt > 2 * this.L.M ? 1 : stops + 1;
            stopAt = now;
            if (now > this.lastStop) this.lastStop = now;
            this.again = was?.failed === true;
        }
        this.ids.set(who, { n: ++this.tries, failed: failed || was?.failed === true, stops, stopAt });
        if (this.ids.size > SIZE) {
            // LIM-166 (1): the least recently tried of those that never failed here first, else the least recently tried
            let drop: string | undefined;
            for (const [w, t] of this.ids) {
                if (!t.failed) {
                    drop = w;
                    break;
                }
            }
            this.ids.delete(drop ?? this.ids.keys().next().value!);
        }
    }

    // ---- REQ-S44 point 3: the verdict ------------------------------------------------------------------------------
    private late(now: number): boolean {
        return this.fails > 0 && now + Math.min(this.L.M, this.L.R * 2 ** this.fails) > this.downAt + this.L.M;
    }

    private judge(l: Rec | undefined, who: string, now: number): Judged {
        const { R, M, MAX } = this.L;
        if (l && this.expired(l.at, now)) l = undefined;
        if (l && l.strikes >= Math.max(1, MAX - 1)) return 'refuse';
        if (this.cooling(who, now)) return 'cool';
        if (!l && this.full(now, who)) return 'full';
        if (l && now - l.at < Math.min(M, R * 2 ** (l.tries - 1))) return 'wait';
        if (this.yields(who, now)) return 'wait';
        if (this.fails === 0) return 'go';
        const free = !l || l.storedSince;
        if (free && now - this.stoppedAt >= M) return 'go';
        if (this.fails > 1 && now - this.failedAt < Math.min(M, R * 2 ** (this.fails - 1))) return 'wait';
        if (free ? this.markedSince : this.markedProbes >= 2) return 'go';
        if (this.markedSince && this.late(now)) return 'wait';
        return 'probe';
    }

    verdict(client: string, seq: number, who: string, out: { refusal?: number }): Verdict {
        const now = this.time();
        const l = this.recs.get(`${seq} ${client}`);
        const v = this.judge(l, who, now);
        if (v === 'wait') this.waited(who, now);
        if (v === 'refuse') {
            l!.refusal = ++this.numbered.n;
            out.refusal = l!.refusal;
        }
        if (v === 'wait' || v === 'cool' || v === 'full') this.sentAwayAt = now;
        return v === 'cool' || v === 'full' ? 'wait' : v;
    }

    /** REQ-S125: what the verdict would say now for the changeset `client` sends next is `wait` */
    waits(client: string, who: string): boolean {
        const now = this.time();
        let l: Rec | undefined;
        let seq = -1;
        for (const r of this.recs.values()) if (r.client === client && r.seq > seq) seq = r.seq;
        if (seq >= 0) {
            l = this.recs.get(`${seq} ${client}`);
            if (l && this.toldKeys.includes(l.key)) l = undefined;
        }
        const v = this.judge(l, who, now);
        if (v === 'wait') this.waited(who, now);
        return v === 'wait' || v === 'cool' || v === 'full';
    }

    // ---- REQ-S44 point 1: failures --------------------------------------------------------------------------------
    /** "记一次失败（F）"; `timed`: the forced append waits from it */
    private F(now: number, timed: boolean, marked: boolean, probe: boolean): void {
        if (this.fails === 0) this.downAt = now;
        this.fails += 1;
        this.failedAt = now;
        if (marked) this.markedSince = true;
        if (!probe) this.markedProbes = 0;
        else if (marked) this.markedProbes += 1;
        if (timed) this.stoppedAt = now;
    }

    failed(client: string, seq: number, marked: boolean, who: string): void {
        const now = this.time();
        const key = `${seq} ${client}`;
        let l = this.recs.get(key);
        if (l && !this.expired(l.at, now)) {
            this.recs.delete(key);
        } else {
            this.remove(key);
            if (this.recs.size >= SIZE) this.remove(this.spare(now) ?? this.taken(who) ?? this.recs.keys().next().value!);
            l = { client, seq, key, who, tries: 0, strikes: 0, storedSince: false, at: now, refusal: 0 };
            this.recount(who);
        }
        this.recs.set(key, l);
        l.tries += 1;
        l.at = now;
        this.triedNow(who, true, now);
        const strike = l.storedSince;
        if (strike) l.strikes += 1;
        l.storedSince = false;
        this.F(now, !(strike && this.fails === 0), marked, false);
    }

    /** a probe's snapshot refused (REQ-S44 point 1, REQ-S91's exception) */
    probeRefused(marked: boolean): void {
        const now = this.time();
        if (marked && !this.markedSince && this.late(now)) {
            this.markedSince = true;
            this.markedProbes += 1;
            return;
        }
        this.F(now, marked, marked, true);
    }

    // ---- REQ-S44 point 2: stores ----------------------------------------------------------------------------------
    private store(now: number): void {
        this.fails = 0;
        this.markedSince = false;
        this.markedProbes = 0;
        for (const [k, r] of [...this.recs]) {
            if (this.expired(r.at, now)) this.remove(k);
            else r.storedSince = true;
        }
    }

    stored(client: string, seq: number, who: string): void {
        const now = this.time();
        this.remove(`${seq} ${client}`);
        this.waiters.delete(who);
        this.triedNow(who, false, now);
        this.store(now);
    }

    snapshotStored(): void {
        this.store(this.time());
    }

    /** REQ-S130: in the log already: its record goes, nothing else changes (no clock read) */
    known(client: string, seq: number): void {
        this.remove(`${seq} ${client}`);
    }

    /** REQ-S154 point 1: told only for the refusal it answers, of a record the verdict refused */
    told(client: string, seq: number, refusal: number | undefined): void {
        const l = this.recs.get(`${seq} ${client}`);
        if (l && l.refusal !== 0 && l.refusal === refusal && !this.toldKeys.includes(l.key)) this.toldKeys.push(l.key);
    }

    /** REQ-S177: a writer disconnected without a `wait` (a refused probe; `stop`: a stop, counted when `again`) */
    away(who: string, stop: boolean): void {
        if (stop && !this.again) return;
        this.waited(who, this.time());
    }

    /** REQ-S180 */
    busy(on: boolean): void {
        const now = this.time();
        if (on) {
            if (this.busyCalls++ === 0) this.busySince = now;
            return;
        }
        if (this.busyCalls === 0) return;
        if (--this.busyCalls > 0) return;
        const d = now - this.busySince;
        if (d > 0) for (const [w, at] of this.waiters) this.waiters.set(w, Math.min(now, at + d));
    }

    /** REQ-S206: sent a changeset away within W */
    holdsBack(): boolean {
        return this.time() - this.sentAwayAt < this.L.W;
    }

    // ---- what the hub reads ---------------------------------------------------------------------------------------
    get up(): boolean {
        return this.fails === 0;
    }

    /** REQ-S44 point 2 / REQ-S176: no record, up, and no failed append within 2M of its last reading */
    get empty(): boolean {
        return this.recs.size === 0 && this.fails === 0 && (this.lastStop === -Infinity || this.expired(this.lastStop, this.readAt));
    }

    /**
     * REQ-S153 point 2: the first use of the ledger after a step back (a method, or the sweep, which reads the clock
     * itself) takes every stamp later than `back` as `back`. True when its last failure was later than `back`.
     */
    catchUp(): boolean {
        if (this.steps === this.clock.steps) return false;
        this.steps = this.clock.steps;
        const b = this.clock.back;
        const low = (t: number) => (t > b ? b : t);
        const moved = this.failedAt > b;
        this.failedAt = low(this.failedAt);
        this.downAt = low(this.downAt);
        this.stoppedAt = low(this.stoppedAt);
        for (const r of this.recs.values()) r.at = low(r.at);
        for (const [w, at] of this.waiters) this.waiters.set(w, low(at));
        this.busySince = low(this.busySince);
        this.sentAwayAt = low(this.sentAwayAt);
        this.lastStop = low(this.lastStop);
        for (const t of this.ids.values()) t.stopAt = low(t.stopAt);
        return moved;
    }

    stale(now: number): boolean {
        return this.expired(this.failedAt, now);
    }

    failedLately(now: number): boolean {
        return this.lastStop !== -Infinity && !this.expired(this.lastStop, now);
    }

    get records(): number {
        return this.recs.size;
    }
}
