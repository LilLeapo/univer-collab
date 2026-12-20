/**
 * Worlds of one document's writes, played on the hub's guard (the `appendGuard` the hub hands each room of the document,
 * internal: `roomOptions`) as a room plays it (06 §3.10 steps 1c, 6b, 7 and §3.11: the verdict, a probe's snapshot,
 * the append, the room's `busy` around each storage call, `told` once a refusal reached its author, `away` after a refused
 * probe and after a stop, `known` at a welcome, periodic snapshots), and on the reference of `spec-ledger.ts` alike.
 * Every answer the hub gives (a verdict and its refusal's number, REQ-S125's `waits`, REQ-S206's `holdsBack`, whether the
 * document is down, whether it has a ledger and how many records) is compared with the reference's.
 *
 * Generated: the limits (R, M, MAX, W), one to six identities with one to three clients each, whether the document has a
 * room (the sweep keeps a stale ledger of a document that is down only then, REQ-S92), the storage's behaviour (up, down
 * plainly or with the mark of REQ-S57 or both, appends only, snapshots only, one identity or client refused, refusals by
 * chance; it changes now and then), who is connected when a stop disconnects writers, refusals told at once, late or
 * never, told again with an older number, storage calls that take time, appends refused that the log holds after all
 * (REQ-S21: the welcome's `known`), hellos while the kept rooms are full (`waits`), floods of 1 000 to 1 100 changesets of
 * new clients (one identity, a few, or one each) that fill the ledger (REQ-S154, REQ-S168 point 1, LIM-166), the clock in
 * steps of every size, set back, jumping a day ahead and back, and (`faults`) throwing or giving what is no finite number.
 */
import type { Rng } from '../../../testkit/src/rng';
import type { LedgerLimits, Verdict } from './spec-ledger';
import { LIMITS } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../src/index';
import { SpecClock, SpecLedger } from './spec-ledger';

export interface Guard {
    verdict(client: string, seq: number, who?: string, out?: { refusal?: number }): Verdict;
    failed(client: string, seq: number, reload: boolean, who?: string): void;
    stored(client: string, seq: number, who?: string): void;
    known?(client: string, seq: number): void;
    snapshot(outcome: 'stored' | 'refused' | 'reload', probe: boolean): void;
    down?(): boolean;
    told?(client: string, seq: number, refusal?: number): void;
    away?(who: string, stop?: boolean): void;
    busy?(on: boolean): void;
}
export interface LedgerInside {
    records: Map<string, unknown>;
    up: boolean;
    holdsBack(): boolean;
    waits(client: string, who?: string): boolean;
}
export interface HubInside {
    ledgers: Map<string, LedgerInside>;
    rooms: Map<string, Promise<unknown>>;
    kept: Map<string, unknown>;
    refs: Map<string, number>;
    roomOptions(u: string): { appendGuard: Guard; now: () => number };
    now: () => number;
}
export const inside = (hub: Hub): HubInside => hub as unknown as HubInside;

const S = 1000;
const MIN = 60 * S;
const DAY = 24 * 60 * MIN;

/** what the raw clock gives: a number, or a fault (REQ-S142 / REQ-S153 point 1) */
type Raw = { t: 'num'; v: number } | { t: 'throw' } | { t: 'bad'; v: unknown };
const BAD: (() => unknown)[] = [() => Number.NaN, () => Infinity, () => -Infinity, () => '5', () => ({ valueOf: () => 7 }), () => null, () => 10n];

/**
 * The reference hub of one document: the ledger made at a failure, forgotten when a store or `known` leaves it empty, and
 * by the sweep after a failure when it is stale and its document is up or has no room (REQ-S44 point 4, REQ-S92: one
 * document, no connection, so REQ-S126 and the cap do not apply); the refusals numbered for the hub (REQ-S154 point 1).
 */
export class SpecDoc {
    ledger: SpecLedger | undefined;
    readonly numbered = { n: 0 };
    constructor(
        readonly clock: SpecClock,
        readonly now: () => number,
        readonly L: LedgerLimits,
        readonly hasRoom: boolean
    ) {}

    private failure(rec: (l: SpecLedger) => void): void {
        const l = (this.ledger ??= new SpecLedger(this.clock, this.now, this.L, this.numbered));
        rec(l);
        const now = this.now();
        l.catchUp();
        if (l.stale(now) && (l.up || !this.hasRoom)) this.ledger = undefined;
    }

    private success(rec: (l: SpecLedger) => void): void {
        const l = this.ledger;
        if (!l) return;
        rec(l);
        if (l.empty) this.ledger = undefined;
    }

    verdict(c: string, s: number, who: string, out: { refusal?: number }): Verdict {
        return this.ledger ? this.ledger.verdict(c, s, who, out) : 'go';
    }
    failed(c: string, s: number, marked: boolean, who: string): void {
        this.failure((l) => l.failed(c, s, marked, who));
    }
    stored(c: string, s: number, who: string): void {
        this.success((l) => l.stored(c, s, who));
    }
    known(c: string, s: number): void {
        this.success((l) => l.known(c, s));
    }
    snapshot(outcome: 'stored' | 'refused' | 'reload', probe: boolean): void {
        if (outcome === 'stored') this.success((l) => l.snapshotStored());
        else if (probe) this.failure((l) => l.probeRefused(outcome === 'reload'));
    }
    told(c: string, s: number, refusal: number | undefined): void {
        this.ledger?.told(c, s, refusal);
    }
    away(who: string, stop: boolean): void {
        this.ledger?.away(who, stop);
    }
    busy(on: boolean): void {
        this.ledger?.busy(on);
    }
}

type Answer = 'ok' | 'plain' | 'marked';

/** appends refused (now and then stored), probes refused mostly with the mark, a plain refusal now and then, rarely stored */
function probing(r: Rng): Behaviour {
    return {
        name: 'probes',
        append: () => (r.int(0, 9) === 0 ? 'ok' : r.int(0, 2) === 0 ? 'plain' : 'marked'),
        snapshot: () => {
            const k = r.int(0, 11);
            return k < 7 ? 'marked' : k < 11 ? 'plain' : 'ok';
        },
    };
}
interface Behaviour {
    name: string;
    append(client: string, who: string): Answer;
    snapshot(): Answer;
}

function behaviour(r: Rng, ids: readonly string[], clients: readonly string[]): Behaviour {
    const coin = (): Answer => (r.int(0, 1) === 1 ? 'marked' : 'plain');
    const mark = r.int(0, 2);
    const refusal = (): Answer => (mark === 0 ? 'plain' : mark === 1 ? 'marked' : coin());
    const badWho = ids[r.int(0, ids.length - 1)]!;
    const badClient = clients[r.int(0, clients.length - 1)]!;
    const chance = r.int(1, 6);
    switch (r.int(0, 9)) {
        case 0:
        case 1:
            return { name: 'up', append: () => 'ok', snapshot: () => 'ok' };
        case 2:
            return { name: 'down', append: refusal, snapshot: refusal };
        case 3:
            return { name: 'appends-only', append: () => 'ok', snapshot: refusal };
        case 4:
            return { name: 'snapshots-only', append: refusal, snapshot: () => 'ok' };
        case 5:
            return { name: `poison-who ${badWho}`, append: (_c, who) => (who === badWho ? refusal() : 'ok'), snapshot: () => 'ok' };
        case 6:
            return { name: `poison-client ${badClient}`, append: (c) => (c === badClient ? refusal() : 'ok'), snapshot: () => 'ok' };
        case 7:
            return { name: `poison-who-down ${badWho}`, append: (_c, who) => (who === badWho ? refusal() : 'ok'), snapshot: () => (r.int(0, 2) === 0 ? refusal() : 'ok') };
        default:
            return { name: `chance ${chance}/10`, append: () => (r.int(1, 10) <= chance ? refusal() : 'ok'), snapshot: () => (r.int(1, 10) <= chance ? refusal() : 'ok') };
    }
}

export interface WorldOptions {
    steps: number;
    /** floods that fill the ledger */
    flood: boolean;
    /** a clock that throws or gives what is no finite number for a while */
    faults: boolean;
    /** a clock set back and jumping ahead */
    steps_back: boolean;
    /**
     * one writer and one client, and a storage that refuses its appends and, mostly with the mark (REQ-S57), its probes:
     * REQ-S78's two probes refused with the mark (a plain refusal between them changes nothing, R8P-A1), REQ-S91's late one
     */
    probes?: boolean;
}

export interface WorldResult {
    diff: string | null;
    tally: Record<string, number>;
}

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

/** One world. The first answer of the hub that is not the reference's, with the steps before it; tallies of what came up. */
export function ledgerWorld(r: Rng, o: WorldOptions): WorldResult {
    const tally: Record<string, number> = {};
    const count = (k: string, n = 1) => void (tally[k] = (tally[k] ?? 0) + n);
    const L: LedgerLimits = {
        R: pick(r, [1000, 1000, 1000, 250, 4000]),
        M: pick(r, [300_000, 300_000, 60_000, 20_000]),
        MAX: pick(r, [3, 3, 3, 2, 4, 1, 0]),
        W: pick(r, [60_000, 60_000, 90_000, 150_000]),
    };
    const hasRoom = r.int(0, 1) === 1;
    let raw: Raw = { t: 'num', v: r.int(0, 3) === 0 ? 0 : r.int(1, 10_000) * S };
    const rawRead = (): { value: unknown } | { error: unknown } => (raw.t === 'num' ? { value: raw.v } : raw.t === 'throw' ? { error: new Error('the clock is broken') } : { value: raw.v });
    const hubClock = (): number => {
        if (raw.t === 'throw') throw new Error('the clock is broken');
        return raw.t === 'num' ? raw.v : (raw.v as number);
    };
    const hub = new Hub({
        anonymousWriters: true,
        storage: new MemoryStorage(),
        now: hubClock,
        onError: () => undefined,
        room: { limits: { APPEND_RETRY_MS: L.R, APPEND_RETRY_MAX_MS: L.M, MAX_APPEND_FAILURES: L.MAX, APPEND_WAITER_MS: L.W } },
    });
    const h = inside(hub);
    if (hasRoom) h.rooms.set('doc', Promise.resolve(null));
    const g = h.roomOptions('doc').appendGuard;
    const clock = new SpecClock();
    const spec = new SpecDoc(clock, () => clock.reading(rawRead()), L, hasRoom);
    /** the test reads the hub's clock after every change of it, as the reference does (REQ-S153: a step is seen there) */
    const readClock = () => {
        h.now();
        clock.reading(rawRead());
    };

    const nIds = o.probes ? 1 : r.int(1, 6);
    const ids = Array.from({ length: nIds }, (_, i) => (i === 0 && r.int(0, 4) === 0 ? '' : `w${i}`));
    const clientsOf = ids.map((_, i) => Array.from({ length: o.probes ? 1 : r.int(1, 3) }, (_, j) => `c${i}.${j}`));
    const allClients = clientsOf.flat();
    const seq = new Map<string, number>(allClients.map((c) => [c, 1]));
    const whoOf = new Map<string, string>();
    clientsOf.forEach((cs, i) => cs.forEach((c) => whoOf.set(c, ids[i]!)));
    let storage = o.probes ? probing(r) : behaviour(r, ids, allClients);
    /** refusals told late (the transport's promise settles later), and every refusal given, by key */
    const pending: { c: string; s: number; n: number | undefined }[] = [];
    const refusals: { c: string; s: number; n: number }[] = [];
    /** appends refused that the log holds after all (REQ-S21): the welcome tells the ledger (REQ-S130) */
    const phantoms: { c: string; s: number }[] = [];
    let inFlight = 0;
    let faultFor = 0;
    let jumpBack: number | null = null;
    let flooded = 0;

    const log: string[] = [];
    const note = (s: string) => {
        log.push(`${raw.t === 'num' ? `${raw.v / S} s` : `clock ${raw.t}`} ${s}`);
        if (log.length > 24) log.shift();
    };
    let diff: string | null = null;
    const same = (what: string, hubSays: unknown, specSays: unknown): boolean => {
        if (diff !== null) return false;
        if (Object.is(hubSays, specSays)) return true;
        diff = `${what}: the hub says ${String(hubSays)}, the reference ${String(specSays)}\nlimits ${JSON.stringify(L)}, room ${hasRoom}, storage ${storage.name}\n${log.join('\n')}`;
        return false;
    };
    /** after every step: the ledger there or not, its records, up or down */
    const state = (): boolean => {
        const hl = h.ledgers.get('doc');
        const sl = spec.ledger;
        if (!same('a ledger of the document (REQ-S44 point 4)', hl !== undefined, sl !== undefined)) return false;
        if (!hl || !sl) return true;
        if (!same('its records (REQ-S44 point 4, REQ-S154)', hl.records.size, sl.records)) return false;
        return same('the document down (REQ-S101)', g.down?.() ?? false, !sl.up);
    };
    const tick = (ms: number) => {
        if (raw.t !== 'num') return;
        raw = { t: 'num', v: raw.v + ms };
        readClock();
    };

    /** one storage call of the room: `busy` around it (REQ-S180), time passing in it when it is slow */
    const call = <T>(answer: () => T): T => {
        g.busy?.(true);
        spec.busy(true);
        if (r.int(0, 5) === 0) {
            count('slow call');
            tick(r.int(1, 120) * S);
            if (r.int(0, 2) === 0) hello(pick(r, allClients));
        }
        const a = answer();
        g.busy?.(false);
        spec.busy(false);
        return a;
    };

    /** REQ-S125: a hello of a writer while the kept rooms are full */
    const hello = (c: string) => {
        const who = whoOf.get(c) ?? c;
        const hl = h.ledgers.get('doc');
        const hw = hl ? hl.waits(c, who) : false;
        const sw = spec.ledger ? spec.ledger.waits(c, who) : false;
        note(`hello ${c} (${who}): waits hub ${hw} ref ${sw}`);
        count(`waits ${sw}`);
        same(`waits(${c}) (REQ-S125)`, hw, sw);
    };

    /** a submit of `c`, through the pipeline's steps that reach the guard (06 §3.10) */
    const submit = (c: string, connected: readonly string[]) => {
        const who = whoOf.get(c) ?? c;
        const s = seq.get(c)!;
        const hout: { refusal?: number } = {};
        const sout: { refusal?: number } = {};
        const hv = g.verdict(c, s, who, hout);
        const sv = spec.verdict(c, s, who, sout);
        note(`submit ${s} ${c} (${who}): hub ${hv} ref ${sv}`);
        count(`verdict ${sv}`);
        if (!same(`the verdict for ${s} ${c} (REQ-S44 point 3)`, hv, sv)) return;
        if (!same(`the refusal's number for ${s} ${c} (REQ-S154 point 1)`, hout.refusal, sout.refusal)) return;
        if (hv === 'wait') return;
        if (hv === 'refuse') {
            refusals.push({ c, s, n: hout.refusal! });
            const k = r.int(0, 9);
            if (k < 6) {
                g.told?.(c, s, hout.refusal);
                spec.told(c, s, sout.refusal);
                seq.set(c, s + 1);
                count('told now');
            } else if (k < 8) {
                pending.push({ c, s, n: hout.refusal });
                seq.set(c, s + 1);
                count('told late');
            } else count('not told');
            return;
        }
        if (hv === 'probe') {
            const p = call(() => storage.snapshot());
            note(`  probe snapshot ${p}`);
            count(`probe ${p}`);
            if (p === 'ok') {
                g.snapshot('stored', true);
                spec.snapshot('stored', true);
            } else {
                g.snapshot(p === 'marked' ? 'reload' : 'refused', true);
                spec.snapshot(p === 'marked' ? 'reload' : 'refused', true);
                // §3.11: a refusal with the mark stops the room (no `away`); a plain one sends the author away (REQ-S177 (1))
                if (p === 'plain') {
                    g.away?.(who);
                    spec.away(who, false);
                }
                return;
            }
        }
        const a = call(() => storage.append(c, who));
        note(`  append ${a}`);
        count(`append ${a}`);
        if (a === 'ok') {
            g.stored(c, s, who);
            spec.stored(c, s, who);
            seq.set(c, s + 1);
            return;
        }
        g.failed(c, s, a === 'marked', who);
        spec.failed(c, s, a === 'marked', who);
        if (r.int(0, 9) === 0) phantoms.push({ c, s });
        // §3.4 / REQ-S177 (2), REQ-S179: the stop disconnects every writer there or joining, each identity once
        for (const w of new Set([who, ...connected])) {
            g.away?.(w, true);
            spec.away(w, true);
        }
    };

    /** REQ-S154, REQ-S168 point 1: changesets of new clients that the storage refuses, enough to fill the ledger */
    const flood = () => {
        const n = r.int(1000, 1100);
        const mode = r.int(0, 2);
        const few = Array.from({ length: r.int(2, 4) }, (_, i) => `f${flooded}.${i}`);
        const marked = r.int(0, 3) === 0;
        count(`flood ${['one', 'few', 'each'][mode]}`);
        note(`flood of ${n} (${['one identity', 'a few identities', 'one identity each'][mode]})`);
        for (let i = 0; i < n && diff === null; i++) {
            const c = `f${flooded}:${i}`;
            const who = mode === 0 ? `f${flooded}` : mode === 1 ? few[i % few.length]! : c;
            whoOf.set(c, who);
            const hout: { refusal?: number } = {};
            const hv = g.verdict(c, 1, who, hout);
            const sv = spec.verdict(c, 1, who, {});
            if (!same(`the verdict for flood changeset ${c} (REQ-S154, REQ-S168)`, hv, sv)) return;
            count(`flood ${sv}`);
            if (hv === 'wait' || hv === 'refuse') {
                if (r.int(0, 50) === 0) tick(r.int(1, 3) * L.R);
                continue;
            }
            if (hv === 'probe') {
                g.snapshot('stored', true);
                spec.snapshot('stored', true);
            }
            g.failed(c, 1, marked, who);
            spec.failed(c, 1, marked, who);
            if (r.int(0, 30) === 0) tick(r.int(0, 2) * S);
        }
        flooded++;
        state();
    };

    for (let step = 0; step < o.steps && diff === null; step++) {
        if (!o.probes && r.int(0, 30) === 0) storage = behaviour(r, ids, allClients);
        if (faultFor > 0 && --faultFor === 0) {
            raw = { t: 'num', v: Math.max(0, clock.last + r.int(-3, 60) * S) };
            note('the clock gives numbers again');
            readClock();
        }
        if (jumpBack !== null && r.int(0, 2) === 0) {
            raw = { t: 'num', v: jumpBack };
            jumpBack = null;
            note('the clock comes back from its jump');
            count('jump back');
            readClock();
        }
        const op = r.int(0, 99);
        if (op < 40) {
            const c = pick(r, allClients);
            const connected = ids.filter(() => r.int(0, 2) === 0);
            submit(c, connected);
        } else if (op < 50) tick(r.int(0, 5) * S);
        else if (op < 57) tick(r.int(6, 70) * S);
        else if (op < 61) tick(r.int(100, 700) * S);
        else if (op < 63) {
            const around = pick(r, [L.R, L.M, 2 * L.M, 2 * L.M + L.W, L.W]);
            tick(around + r.int(-2, 2) * S);
            count('tick at a bound');
        } else if (op < 66) {
            if (o.steps_back && raw.t === 'num') {
                const back = pick(r, [S, 30 * S, 10 * MIN, 2 * 60 * MIN]);
                raw = { t: 'num', v: raw.v - r.int(1, back) };
                note('the clock steps back');
                count('step back');
                readClock();
            } else tick(r.int(0, 3) * S);
        } else if (op < 67) {
            if (o.steps_back && raw.t === 'num' && jumpBack === null) {
                jumpBack = raw.v + r.int(0, 30) * S;
                raw = { t: 'num', v: raw.v + pick(r, [DAY, 1e12, 3 * 60 * MIN]) };
                note('the clock jumps ahead');
                count('jump ahead');
                readClock();
            }
        } else if (op < 69) {
            if (o.faults && raw.t === 'num' && faultFor === 0) {
                faultFor = r.int(1, 12);
                raw = r.int(0, 2) === 0 ? { t: 'throw' } : { t: 'bad', v: pick(r, BAD)() };
                note(`the clock faults (${raw.t})`);
                count('clock fault');
                readClock();
            }
        } else if (op < 74) {
            // §3.11: a periodic (or flush) snapshot: stored, a store; refused, no try (REQ-S77)
            const p = call(() => storage.snapshot());
            note(`periodic snapshot ${p}`);
            count(`periodic ${p}`);
            g.snapshot(p === 'ok' ? 'stored' : p === 'marked' ? 'reload' : 'refused', false);
            spec.snapshot(p === 'ok' ? 'stored' : p === 'marked' ? 'reload' : 'refused', false);
        } else if (op < 78) {
            if (pending.length > 0) {
                const t = pending.splice(r.int(0, pending.length - 1), 1)[0]!;
                // now and then the number of an earlier refusal of the same changeset (R17P-A2)
                const older = refusals.filter((x) => x.c === t.c && x.s === t.s && x.n !== t.n);
                const n = older.length > 0 && r.int(0, 2) === 0 ? pick(r, older).n : r.int(0, 9) === 0 ? undefined : t.n;
                note(`told late ${t.s} ${t.c} #${n}`);
                count('late told');
                g.told?.(t.c, t.s, n);
                spec.told(t.c, t.s, n);
            } else if (refusals.length > 0) {
                const t = pick(r, refusals);
                note(`told again ${t.s} ${t.c} #${t.n}`);
                g.told?.(t.c, t.s, t.n);
                spec.told(t.c, t.s, t.n);
            }
        } else if (op < 81) {
            // REQ-S130: a welcome (or a resend) tells the ledger of a changeset the log holds
            if (phantoms.length > 0 && r.int(0, 1) === 0) {
                const p = phantoms.splice(r.int(0, phantoms.length - 1), 1)[0]!;
                note(`known ${p.s} ${p.c} (stored after all)`);
                count('known phantom');
                g.known?.(p.c, p.s);
                spec.known(p.c, p.s);
                if (seq.get(p.c) === p.s) seq.set(p.c, p.s + 1);
            } else {
                const c = pick(r, allClients);
                const s = Math.max(1, seq.get(c)! - r.int(0, 2));
                note(`known ${s} ${c}`);
                g.known?.(c, s);
                spec.known(c, s);
            }
        } else if (op < 85) hello(pick(r, allClients));
        else if (op < 88) {
            const hb = h.ledgers.get('doc')?.holdsBack() === true;
            const sb = spec.ledger?.holdsBack() === true;
            note(`holdsBack hub ${hb} ref ${sb}`);
            count(`holdsBack ${sb}`);
            same('holdsBack (REQ-S206)', hb, sb);
        } else if (op < 91) {
            // REQ-S180: a load or a snapshot in flight (another room's call, or one that has not settled)
            if (inFlight > 0 && r.int(0, 1) === 0) {
                inFlight--;
                g.busy?.(false);
                spec.busy(false);
                note('a storage call settles');
            } else {
                inFlight++;
                g.busy?.(true);
                spec.busy(true);
                note('a storage call begins');
                count('busy');
            }
        } else if (op < 93) {
            if (o.flood && flooded < 2) flood();
        } else {
            // REQ-S177 (1): a writer whose probe was refused, or (2) one a stop disconnected
            const w = pick(r, ids);
            const stop = r.int(0, 1) === 0;
            note(`away ${w} ${stop ? '(stop)' : ''}`);
            g.away?.(w, stop);
            spec.away(w, stop);
        }
        if (diff === null) state();
    }
    return { diff, tally };
}
