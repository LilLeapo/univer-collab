/**
 * Round 18 of the protocol review (docs/reviews/2026-12-12-r18-triage-protocol.md), the hub and the room:
 * - R18P-A2 (06 REQ-S154 point 1): a refusal's number names that refusal for the hub's lifetime: each ledger counted from 1,
 *   and a late `told` of a forgotten ledger's refusal #1 marked the #1 of the ledger made again (A's `told-reborn`);
 * - R18P-A3 (06 REQ-S180): the room's snapshot goes through `waitFor` as its load, create and append do (A's mutant N11
 *   took it through `settle`, and survived every project test; A's `snapshot-busy` shows the effect on the turn);
 * - R18P-A4 (06 REQ-S55): `authenticate` and `create` are checked when the hub is made: a truthy non-function made every
 *   `hello` a non-fatal INTERNAL (the clients came back for ever), a falsy one counted as not given;
 * - R18P-B7 (06 REQ-S179, REQ-S180): B's killers of R03 (`k18-joining`: a join served and gone is not waiting in the
 *   queue) and H05 (`k18-busy cap`: a waiter registered while a call is in flight is not moved past now).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Connection, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../src/index';

const M = LIMITS.APPEND_RETRY_MAX_MS;
const R = LIMITS.APPEND_RETRY_MS;
const S = 1000;

type Verdict = 'go' | 'wait' | 'probe' | 'refuse';
interface Guard {
    verdict(c: string, s: number, who?: string, out?: { refusal?: number }): Verdict;
    failed(c: string, s: number, r: boolean, who?: string): void;
    stored(c: string, s: number, who?: string): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
    told(c: string, s: number, refusal?: number): void;
    away(who: string, stop?: boolean): void;
    busy(on: boolean): void;
}
interface Ledger {
    records: Map<string, { at: number; refused: boolean; refusal: number }>;
    toldKeys: Set<string>;
    waiters: Map<string, number>;
}
interface HubInside {
    ledgers: Map<string, Ledger>;
    roomOptions(unit: string): RoomOptions & { appendGuard: Guard };
}

/** the cool-down after the n-th failed append of an identity since it was quiet (REQ-S176) */
const cool = (n: number) => Math.min(M, R * 2 ** (n - 1));

function hubAt() {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, onError: () => {}, room: { clientId: (k: string) => k } });
    const H = hub as unknown as HubInside;
    return { clock, H, guard: () => H.roomOptions('doc').appendGuard, ledger: () => H.ledgers.get('doc') };
}

/** a try at the guard: the probe stored, the append as `append` says; what it came to */
function attempt(g: Guard, client: string, seq: number, who: string, append: 'ok' | 'refuse'): Verdict | 'failed' | 'stored' {
    const verdict = g.verdict(client, seq, who);
    if (verdict === 'wait' || verdict === 'refuse') return verdict;
    if (verdict === 'probe') g.snapshot('stored', true);
    if (append === 'ok') {
        g.stored(client, seq, who);
        return 'stored';
    }
    g.failed(client, seq, false, who);
    return 'failed';
}

/** a storage call held until the test settles it */
class Held {
    readonly promise: Promise<void>;
    release!: () => void;
    refuse!: (e: Error) => void;
    constructor() {
        this.promise = new Promise<void>((resolve, reject) => {
            this.release = resolve;
            this.refuse = reject;
        });
    }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
}

const conn = (): Connection => ({ send: () => {}, close: () => {} });
const hello = (key: string, n: number) => ({ type: 'hello' as const, v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'u', key, conn: n });
const submit = (seq: number) => ({ type: 'submit' as const, seq, base: 0, ops: [setCell(0, 0, { c: v(`v${seq}`) })] });

describe("R18P-A2 / 06 REQ-S154 point 1: a refusal's number is the hub's, not the ledger's", () => {
    /** X's changeset 1 fails three times with H's stores between (from `hs`): its next verdict is `refuse` */
    const strike = (w: ReturnType<typeof hubAt>, g: Guard, hs: number) => {
        for (let n = 1; n <= 3; n++) {
            expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
            expect(attempt(g, 'H', hs + n, 'h', 'ok')).toBe('stored');
            w.clock.t += cool(n);
        }
        return hs + 3;
    };

    it("A's told-reborn: the ledger is forgotten and made again; the late told of the old refusal does not mark the new one", () => {
        const w = hubAt();
        const g = w.guard();
        let hs = strike(w, g, 0);
        const old: { refusal?: number } = {};
        expect(g.verdict('X', 1, 'x', old)).toBe('refuse');
        const first = w.ledger()!;
        const refused = first.records.get('1 X')!;
        // the reject's send is pending. Nothing fails for 2M: the record expires; H stores and the empty ledger goes
        w.clock.t = refused.at + 2 * M + 1;
        expect(attempt(g, 'H', ++hs, 'h', 'ok')).toBe('stored');
        expect(w.ledger()).toBeUndefined();
        // the same changeset comes again (the session never got the reject) and fails three times: a new ledger
        w.clock.t += S;
        hs = strike(w, g, hs);
        const second = w.ledger()!;
        expect(second).not.toBe(first);
        const now: { refusal?: number } = {};
        expect(g.verdict('X', 1, 'x', now)).toBe('refuse');
        // the new reject's send was rejected (no told for it); the old send is fulfilled now: it answers its own refusal only
        g.told('X', 1, old.refusal);
        expect(second.toldKeys.has('1 X')).toBe(false);
        expect(now.refusal).not.toBe(old.refusal);
        g.told('X', 1, now.refusal);
        expect(second.toldKeys.has('1 X')).toBe(true);
    });

    it('two documents: each refusal its own number', () => {
        const w = hubAt();
        const ga = w.H.roomOptions('a').appendGuard;
        const gb = w.H.roomOptions('b').appendGuard;
        const numbers: (number | undefined)[] = [];
        for (const g of [ga, gb]) {
            strike(w, g, numbers.length * 10);
            const out: { refusal?: number } = {};
            expect(g.verdict('X', 1, 'x', out)).toBe('refuse');
            numbers.push(out.refusal);
        }
        expect(new Set(numbers).size).toBe(2);
    });
});

describe("R18P-A3 / 06 REQ-S180: the room's snapshot is a call the room waits for, as the load, create and append are", () => {
    it("A's N11: the ledger is told busy while a snapshot is in flight, and told when it settles", async () => {
        const busy: boolean[] = [];
        const guard = { verdict: () => 'go' as const, failed: () => {}, stored: () => {}, snapshot: () => {}, busy: (on: boolean) => void busy.push(on) };
        const storage = new MemoryStorage();
        const save = storage.saveSnapshot.bind(storage);
        let held: Held | null = null;
        storage.saveSnapshot = async (unit, s) => {
            if (held) await held.promise;
            return save(unit, s);
        };
        const room = await Room.create('u', storage, book(1, 2, 2), { clientId: (k: string) => k, appendGuard: guard, limits: { SNAPSHOT_EVERY: 1 } } as RoomOptions);
        const inFlight = () => busy.filter((b) => b).length - busy.filter((b) => !b).length;
        expect(inFlight()).toBe(0);
        const c = conn();
        await room.join(c, hello('X', 1), { user: 'x', role: 'writer' });
        held = new Held();
        const sent = room.receive(c, submit(1));
        await settle();
        // the append is stored; the periodic snapshot after it (SNAPSHOT_EVERY 1) is in flight
        expect(inFlight()).toBe(1);
        held.release();
        await sent;
        await settle();
        expect(inFlight()).toBe(0);
    });
});

describe('R18P-A4 / 06 REQ-S55: `authenticate` and `create` are functions or left out', () => {
    const make = (opts: Record<string, unknown>) => () => new Hub({ storage: new MemoryStorage(), ...opts } as unknown as ConstructorParameters<typeof Hub>[0]);
    it('anything else throws a TypeError when the hub is made', () => {
        for (const name of ['authenticate', 'create'])
            for (const bad of [null, false, 0, '', 'yes', 1, {}, [], Promise.resolve(() => null)]) {
                expect(make({ [name]: bad }), `${name}: ${String(bad)}`).toThrow(TypeError);
                expect(make({ [name]: bad }), `${name}: ${String(bad)}`).toThrow(new RegExp(`^Hub: ${name} must be a function or left out, got `));
            }
    });
    it('a function, or undefined (not given), is taken', () => {
        for (const name of ['authenticate', 'create']) {
            expect(make({ [name]: undefined })).not.toThrow();
            expect(make({ [name]: () => null })).not.toThrow();
            expect(make({ [name]: async () => null })).not.toThrow();
        }
    });
});

describe('R18P-B7 / 06 REQ-S179, REQ-S180: B\'s killers of R03 and H05', () => {
    it("R03 (B's k18-joining served): a writer whose join was served and who left is not waiting in the queue at a later stop", async () => {
        const away: string[] = [];
        const guard = { verdict: () => 'go' as const, failed: () => {}, stored: () => {}, snapshot: () => {}, away: (who: string, stop?: boolean) => void away.push(`${who}${stop ? '!' : ''}`) };
        const storage = new MemoryStorage();
        const append = storage.append.bind(storage);
        const x = new Held();
        storage.append = async (unit: string, entry: Entry) => {
            await x.promise;
            return append(unit, entry);
        };
        const room = await Room.create('u', storage, book(1, 2, 2), { clientId: (k: string) => k, appendGuard: guard } as RoomOptions);
        const [cw, cx] = [conn(), conn()];
        await room.join(cw, hello('W', 1), { user: 'w', role: 'writer' });
        await room.leave(cw);
        await room.join(cx, hello('X', 1), { user: 'x', role: 'writer' });
        const sent = room.receive(cx, submit(1));
        await settle();
        x.refuse(new Error('append of X refused'));
        await sent;
        await settle();
        expect(away.sort()).toEqual(['x!']);
    });

    it("H05 (B's k18-busy cap): a writer registered while a call is in flight is moved, when it settles, to now and no later", () => {
        const w = hubAt();
        const g = w.guard();
        w.clock.t = 1_000_000;
        g.verdict('X1', 1, 'x');
        g.failed('X1', 1, false, 'x');
        w.clock.t += cool(1);
        g.verdict('X1', 2, 'x');
        g.failed('X1', 2, false, 'x');
        const t0 = w.clock.t;
        g.busy(true);
        w.clock.t += 30 * S;
        g.away('h', true);
        expect(w.ledger()!.waiters.get('h')).toBe(t0 + 30 * S);
        w.clock.t += 30 * S;
        g.busy(false);
        expect(w.ledger()!.waiters.get('h')).toBe(t0 + 60 * S);
    });
});

describe("LIM-184 (the storage fix's hand-over, storage reviewer A's QA3): a probe snapshot the storage reports refused is a failed try, written or not", () => {
    it('the document is down once more: its next wait doubles, and the changeset is stored once at the next probe', () => {
        const w = hubAt();
        const g = w.guard();
        w.clock.t = 1_000_000;
        // X's append fails: the document is down (a first failure; X cools down for R)
        expect(attempt(g, 'X', 1, 'x', 'refuse')).toBe('failed');
        // W's changeset, which has not failed: a probe first (REQ-S44 point 5)
        w.clock.t += 10;
        expect(g.verdict('W', 1, 'w')).toBe('probe');
        // the snapshot is on disk (its rename was made) but the storage cannot tell and refuses it (REQ-S26): to the hub
        // it is a refused probe, a failed try of the document (`snapshot('refused', true)`); W is sent away
        g.snapshot('refused', true);
        const failedAt = w.clock.t;
        const fails = (w.ledger() as unknown as { fails: number }).fails;
        expect(fails).toBe(2);
        // the document's wait after two failed tries is 2R: W is sent away until then, and probes again after it
        w.clock.t = failedAt + 2 * R - 1;
        expect(g.verdict('W', 1, 'w')).toBe('wait');
        w.clock.t = failedAt + 2 * R;
        expect(attempt(g, 'W', 1, 'w', 'ok')).toBe('stored');
        // stored: the document is up; nothing of W's is recorded, so nothing of it is tried again
        expect(w.ledger()!.records.size).toBe(1);
        expect(g.verdict('W', 2, 'w')).toBe('go');
    });
});
