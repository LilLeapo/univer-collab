/**
 * Round 20 of the protocol review (docs/reviews/2026-12-13-r20-triage-protocol.md), the hub:
 *
 * - R20P-A1 (06 REQ-S181, REQ-S15, REQ-S40): per-identity fair queueing seen through the hub. Anonymous writers are one
 *   identity (`anonymous`, REQ-S169), so one of their changesets is in the room's queue at a time; a connection's own
 *   frames stay in the order they came (the hub hands the room one frame of a connection at a time, REQ-S15, so what a
 *   connection sends after a held changeset waits behind it); what waits behind a held changeset is bounded by REQ-S40's
 *   pending frames, which close the connection with the same error as before; a connection that goes while its changeset
 *   is held leaves after it, and its room unloads.
 * - R20P-A2 (06 REQ-S55, 05 REQ-P50): a numeric option that is no number is refused with REQ-S55's RangeError, whatever it
 *   is (reviewer A's a2-options: a symbol, a revoked proxy, an object without a prototype, one whose `toString` or
 *   `Symbol.toPrimitive` throws made `String` throw instead).
 * - QA1 (06 REQ-S55): `room.clientId`, `now`, `room.now`, `room.onEvent` are functions or left out.
 * - QA2: `room.limits.APPEND_WAITER_MS`'s message names what it takes (the generic rule's named 0 and Infinity).
 * - R20P-A3 / R20P-B5 (10 LIM-166 (1), 06 REQ-S129): reviewer A's a8 (= B's H01 killer k20h: an identity that stored and
 *   then failed is no longer "never failed", A's mutant N3) and a9 (the 2M rule at exactly 2M, A's N2).
 * - R20P-B5: a fast killer of B's H04 (a ledger kept by its failed append, with no room, ends the sweep; `continue` there
 *   looked at it again for ever): the hub's ledgers are a Map that counts its reads in one call of the guard.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Identity, Peer } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../src/index';

const M = LIMITS.APPEND_RETRY_MAX_MS;
const R = LIMITS.APPEND_RETRY_MS;
const MAX_LEDGERS = 1024;
const cool = (n: number) => Math.min(M, R * 2 ** (n - 1));

// ---------------------------------------------------------------------------------------------------------------- A1

/** what happened, in order, across every connection and the storage */
const log: string[] = [];

/** A storage whose appends each wait until `release` lets the oldest go */
class Gate extends MemoryStorage {
    private readonly waiting: (() => void)[] = [];
    open = true;
    override async append(unit: string, entry: Entry) {
        log.push(`append ${entry.client}:${entry.seq}`);
        if (!this.open) await new Promise<void>((r) => this.waiting.push(r));
        return super.append(unit, entry);
    }
    release(): void {
        this.waiting.shift()?.();
    }
}

const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r));
};

let connNo = 0;
const helloText = (key: string, token?: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: ++connNo, ...(token === undefined ? {} : { token }) });
const submitText = (seq: number, base: number, text: string) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] });
const presenceText = (x: number) => JSON.stringify({ type: 'presence', state: { x } });
const PING = JSON.stringify({ type: 'ping', t: 1 });

interface Client {
    name: string;
    peer: Peer;
    frames: Record<string, unknown>[];
    closed: boolean;
    send(raw: string): Promise<void>;
}

function hubWorld(opts: { named?: boolean; maxPendingFrames?: number } = {}) {
    log.length = 0;
    const storage = new Gate();
    const authenticate = opts.named ? (token: unknown) => ({ user: String(token), role: token === 'r' ? 'reader' : 'writer' }) as Identity : undefined;
    const hub = new Hub({ storage, create: () => book(1, 4, 4), anonymousWriters: true, authenticate, maxPendingFrames: opts.maxPendingFrames, room: { clientId: (k: string) => k }, onError: () => {} });
    const open = async (name: string, token?: string): Promise<Client> => {
        const c: Client = {
            name,
            frames: [],
            closed: false,
            peer: undefined as unknown as Peer,
            send: (raw) => c.peer.message(raw),
        };
        c.peer = hub.accept({
            send: (raw) => {
                const m = JSON.parse(raw) as Record<string, unknown>;
                c.frames.push(m);
                if (m.type === 'presence') log.push(`${name} hears ${String(m.client)}${m.leave ? ' leave' : ''}`);
                else log.push(`${name} ${String(m.type)}${m.rev !== undefined ? ` ${String(m.rev)}` : ''}${m.type === 'error' ? ` ${String(m.msg)}` : ''}`);
            },
            close: () => {
                c.closed = true;
            },
        });
        void c.send(helloText(name, token));
        await settle();
        return c;
    };
    const turns = async () => ((await hub.peek('doc')) as unknown as { turns?: Map<string, unknown[]> } | undefined)?.turns ?? new Map<string, unknown[]>();
    return { storage, hub, open, turns };
}

describe('R20P-A1 / 06 REQ-S181 through the hub: anonymous writers are one identity', () => {
    it("two anonymous writers' changesets and a third one's hello: the hello waits for the first changeset only, the second goes in behind it", async () => {
        const { storage, open, turns } = hubWorld();
        const a = await open('A');
        const b = await open('B');
        storage.open = false;
        log.length = 0;
        void a.send(submitText(1, 0, 'a'));
        await settle();
        void b.send(submitText(1, 0, 'b'));
        await settle();
        const c = open('C');
        await settle();
        expect(log).toEqual(['append A:1']);
        // B's changeset is held outside the queue: the identity `anonymous` has one in it
        expect((await turns()).get('anonymous')?.length).toBe(1);
        storage.release();
        await settle();
        expect(log.filter((x) => /^append|ack|welcome/.test(x))).toEqual(['append A:1', 'A ack 1', 'C welcome 1', 'append B:1']);
        storage.open = true;
        storage.release();
        await settle();
        expect(log).toContain('B ack 2');
        await c;
        expect((await turns()).size).toBe(0);
    });
});

describe("R20P-A1 / 06 REQ-S181, REQ-S15: a connection's frames after its held changeset wait behind it; others' do not", () => {
    it('B (u, held behind A of u) sends presence and a ping: they come after its ack; V of another identity is served meanwhile', async () => {
        const { storage, open } = hubWorld({ named: true });
        const a = await open('A', 'u');
        const b = await open('B', 'u');
        const w = await open('V', 'v');
        storage.open = false;
        log.length = 0;
        void a.send(submitText(1, 0, 'a'));
        await settle();
        void b.send(submitText(1, 0, 'b'));
        void b.send(presenceText(1));
        void b.send(PING);
        await settle();
        void w.send(PING);
        void w.send(presenceText(2));
        await settle();
        // V's ping and presence go into the queue behind A's append (not behind B's held changeset); nothing of B's yet
        expect(log).toEqual(['append A:1']);
        storage.open = true;
        storage.release();
        await settle();
        const at = (x: string) => log.indexOf(x);
        expect(at('A ack 1')).toBeGreaterThan(0);
        expect(at('B ack 2')).toBeGreaterThan(at('A ack 1'));
        // B's own frames in the order it sent them: its presence is heard and its ping answered after its ack
        expect(at('A hears B')).toBeGreaterThan(at('B ack 2'));
        expect(at('B pong')).toBeGreaterThan(at('B ack 2'));
        // V's ping went in behind A's changeset and before B's held one, which went in when A's was done; V's presence,
        // its next frame, went in right behind its ping (round 21, REQ-S186: a ping is followed once it is in the queue;
        // before, once it was answered, so behind B's): hub.r21.test.ts
        expect(at('V pong')).toBeGreaterThan(at('A ack 1'));
        expect(at('V pong')).toBeLessThan(at('B ack 2'));
        expect(at('A hears V')).toBeGreaterThan(at('V pong'));
        void [a, b, w];
    });

    it("REQ-S40: frames that wait behind a held changeset count as before: one more than maxPendingFrames closes the connection with 'too many frames waiting'", async () => {
        const { storage, open } = hubWorld({ named: true, maxPendingFrames: 3 });
        const a = await open('A', 'u');
        const b = await open('B', 'u');
        storage.open = false;
        log.length = 0;
        void a.send(submitText(1, 0, 'a'));
        await settle();
        void b.send(submitText(1, 0, 'b'));
        await settle();
        // the changeset is held (in the room's hands: one frame waiting), two more wait behind it in the hub; a third is one too many
        void b.send(PING);
        void b.send(PING);
        await settle();
        expect(log).toEqual(['append A:1']);
        void b.send(PING);
        await settle();
        expect(log).toContain('B error too many frames waiting');
        expect(b.closed).toBe(true);
        storage.open = true;
        storage.release();
        await settle();
        // the changeset B sent before is still stored (REQ-S15: what arrived is handled before the leave)
        expect(log).toContain('append B:1');
        void a;
    });

    it('a connection that goes while its changeset is held: the changeset is handled, then the connection leaves; the room unloads when all have gone', async () => {
        const { storage, hub, open, turns } = hubWorld({ named: true });
        const a = await open('A', 'u');
        const b = await open('B', 'u');
        storage.open = false;
        log.length = 0;
        void a.send(submitText(1, 0, 'a'));
        await settle();
        void b.send(submitText(1, 0, 'b'));
        await settle();
        const gone = b.peer.closed();
        await settle();
        expect(log).toEqual(['append A:1']);
        storage.open = true;
        storage.release();
        await gone;
        await settle();
        expect(log).toContain('append B:1');
        expect(log.indexOf('A hears B leave')).toBeGreaterThan(log.indexOf('append B:1'));
        expect((await turns()).size).toBe(0);
        await a.peer.closed();
        await settle();
        expect(await hub.peek('doc')).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------- A2, QA1, QA2

const revoked = (target: object = {}) => {
    const r = Proxy.revocable(target, {});
    r.revoke();
    return r.proxy;
};

function tryHub(opts: Record<string, unknown>): { ok: true } | { ok: false; kind: string; message: string } {
    try {
        new Hub({ storage: new MemoryStorage(), ...opts } as never);
        return { ok: true };
    } catch (e) {
        return { ok: false, kind: (e as Error)?.constructor?.name ?? typeof e, message: String((e as Error)?.message ?? e) };
    }
}

describe("R20P-A2 / 06 REQ-S55, 05 REQ-P50 (reviewer A's a2-options): a numeric option that is no number", () => {
    const odd: [string, () => unknown][] = [
        ['a revoked proxy', () => revoked()],
        ['an object without a prototype', () => Object.create(null)],
        [
            'an object whose toString throws',
            () => ({
                toString() {
                    throw new Error('toString was called');
                },
            }),
        ],
        [
            'an object whose Symbol.toPrimitive throws',
            () => ({
                [Symbol.toPrimitive]() {
                    throw new Error('toPrimitive was called');
                },
            }),
        ],
        ['a symbol', () => Symbol('s')],
        ['a plain object (control)', () => ({})],
        ['a string (control)', () => '12'],
    ];
    const options: [string, (v: unknown) => Record<string, unknown>][] = [
        ['maxFrameChars', (v) => ({ maxFrameChars: v })],
        ['maxPendingFrames', (v) => ({ maxPendingFrames: v })],
        ['maxPendingChars', (v) => ({ maxPendingChars: v })],
        ['room.limits.MAX_BEHIND', (v) => ({ room: { limits: { MAX_BEHIND: v } } })],
        ['room.limits.APPEND_WAITER_MS', (v) => ({ room: { limits: { APPEND_WAITER_MS: v } } })],
    ];
    for (const [option, build] of options) {
        it(`${option}: each is refused with RangeError "Hub: ${option} must be …", nothing of it called`, () => {
            const got = odd.map(([what, value]) => {
                const r = tryHub(build(value()));
                return `${what}: ${r.ok ? 'accepted' : `${r.kind}${r.message.startsWith(`Hub: ${option} must be`) ? '' : ` ${r.message}`}`}`;
            });
            expect(got).toEqual(odd.map(([what]) => `${what}: RangeError`));
        });
    }
});

describe("QA1 / 06 REQ-S55 (reviewer A's doubt): the rooms' functions and the clock are functions or left out", () => {
    for (const [option, build] of [
        ['room.clientId', (x: unknown) => ({ room: { clientId: x } })],
        ['now', (x: unknown) => ({ now: x })],
        ['room.now', (x: unknown) => ({ room: { now: x } })],
        ['room.onEvent', (x: unknown) => ({ room: { onEvent: x } })],
    ] as const) {
        it(`${option}: a string, a number, null, an array, a revoked proxy are refused with TypeError "Hub: ${option} must be a function or left out"; a function and undefined are taken`, () => {
            for (const x of ['k', 1, null, [], revoked()]) {
                const r = tryHub(build(x));
                expect(r.ok).toBe(false);
                if (!r.ok) {
                    expect(r.kind).toBe('TypeError');
                    expect(r.message.startsWith(`Hub: ${option} must be a function or left out`), r.message).toBe(true);
                }
            }
            expect(tryHub(build(() => 0)).ok).toBe(true);
            expect(tryHub(build(undefined)).ok).toBe(true);
        });
    }
});

describe("QA2 (reviewer A's doubt): room.limits.APPEND_WAITER_MS's message names what it takes", () => {
    it('0 and Infinity are refused by its own rule, whose message names its least value (not "0 or more, or Infinity")', () => {
        for (const x of [0, Infinity, -1, 1.5]) {
            const r = tryHub({ room: { limits: { APPEND_WAITER_MS: x } } });
            expect(r.ok).toBe(false);
            if (!r.ok) {
                expect(r.kind).toBe('RangeError');
                expect(r.message).toMatch(/^Hub: room\.limits\.APPEND_WAITER_MS must be a whole number, \d+ or more, got /);
                expect(r.message).not.toContain('Infinity,');
            }
        }
    });
});

// ------------------------------------------------------------------------------------------------- A3 / B5: the ledgers

interface Guard {
    verdict(c: string, s: number, who?: string): string;
    failed(c: string, s: number, r: boolean, who?: string): void;
    stored(c: string, s: number, who?: string): void;
    snapshot(o: 'stored' | 'refused' | 'reload', probe: boolean): void;
}
interface Inside {
    ledgers: Map<string, { up: boolean; tried: Map<string, { n: number; failed: boolean; stops: number; stopAt: number }>; unfailed: Set<string> }>;
    roomOptions(unit: string): { appendGuard: Guard };
}

function ledgerHub() {
    const clock = { t: 0 };
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), now: () => clock.t, onError: () => {}, room: { clientId: (k: string) => k } });
    const H = hub as unknown as Inside;
    return { clock, H, g: (u = 'doc') => H.roomOptions(u).appendGuard };
}

describe("R20P-A3 / 10 LIM-166 (1) (reviewer A's a8, B's k20h; mutants N3 = H01): an identity that stored before it failed", () => {
    it('X stored, then failed twice; 1 024 identities store once each: X keeps "failed before" and its cool-down, the one that stored longest ago goes', () => {
        const { clock, H, g } = ledgerHub();
        g().failed('Y', 1, false, 'y');
        clock.t += 10;
        g().stored('X', 1, 'x');
        clock.t += cool(1) + 10;
        g().failed('X', 2, false, 'x');
        clock.t += cool(1) + 10;
        g().failed('X', 3, false, 'x');
        const L = H.ledgers.get('doc')!;
        expect(L.tried.get('x')).toMatchObject({ failed: true, stops: 2 });
        for (let i = 0; i < 1024; i++) {
            clock.t += 1;
            g().stored(`c${i}`, 1, `u${i}`);
        }
        expect(L.tried.size).toBe(1024);
        expect(L.tried.get('x'), 'X is remembered').toMatchObject({ failed: true, stops: 2 });
        expect(L.tried.has('u0'), 'the identity that stored longest ago went').toBe(false);
        // its next failed append is its third: the cool-down after it is 4 R, not R
        clock.t = Math.max(clock.t, L.tried.get('x')!.stopAt + cool(2) + 1);
        g().failed('X', 4, false, 'x');
        expect(L.tried.get('x')?.stops).toBe(3);
        clock.t += cool(3) - 1;
        expect(g().verdict('X', 5, 'x'), 'cooling down 4 R').toBe('wait');
    });

    it('X stored, then failed once; with Y, 1 024 identities; one more: u0 (never failed, tried longest ago) goes, not X (B\'s k20h)', () => {
        const { clock, H, g } = ledgerHub();
        g().failed('Y', 1, false, 'y');
        clock.t += 1;
        g().stored('X', 1, 'x');
        clock.t += 1;
        g().failed('X', 2, false, 'x');
        for (let i = 0; i < 1022; i++) {
            clock.t += 1;
            g().stored(`c${i}`, 1, `u${i}`);
        }
        const L = H.ledgers.get('doc')!;
        expect(L.tried.size).toBe(1024);
        clock.t += 1;
        g().stored('last', 1, 'last');
        expect(L.tried.size).toBe(1024);
        expect([L.tried.has('x'), L.tried.has('u0')]).toEqual([true, false]);
        expect(L.tried.get('x')).toMatchObject({ failed: true, stops: 1 });
    });
});

/** a Map whose reads within one call of the guard are counted: a sweep that looks at a ledger again for ever is stopped */
class Counting<K, V> extends Map<K, V> {
    reads = 0;
    blown = false;
    override get(k: K): V | undefined {
        if (++this.reads > 100_000) {
            this.blown = true;
            throw new Error('the sweep did not end');
        }
        return super.get(k);
    }
}

describe("R20P-A3 / 06 REQ-S129, REQ-S44 (reviewer A's a9, mutant N2) and R20P-B5 (a fast killer of B's H04): the 2M rule at exactly 2M", () => {
    it('a ledger whose failed append was exactly 2M ago stays beyond the cap, and ends the sweep; 1 ms later it goes', () => {
        const { clock, H, g } = ledgerHub();
        const ledgers = new Counting<string, Inside['ledgers'] extends Map<string, infer L> ? L : never>();
        (H as unknown as { ledgers: unknown }).ledgers = ledgers;
        const call = (f: () => void) => {
            ledgers.reads = 0;
            f();
        };
        call(() => g('old').failed('X', 1, false, 'x'));
        clock.t = M + M / 2;
        call(() => g('old').snapshot('refused', true));
        call(() => g('old').stored('Y', 1, 'y'));
        expect(ledgers.get('old')?.up).toBe(true);
        clock.t = 2 * M - MAX_LEDGERS;
        for (let i = 0; i < MAX_LEDGERS; i++) {
            clock.t += 1;
            call(() => g(`p${i}`).snapshot('refused', true));
        }
        expect(ledgers.blown, 'every sweep ended').toBe(false);
        expect(clock.t - 2 * M).toBe(0);
        expect(ledgers.has('old'), "exactly 2M after its failed append: within 2M (REQ-S44's `> 2M`), the cap keeps it").toBe(true);
        expect(ledgers.size).toBe(MAX_LEDGERS + 1);
        clock.t += 1;
        call(() => g('last').snapshot('refused', true));
        expect(ledgers.has('old'), 'later than 2M: the cap forgets it').toBe(false);
        expect(ledgers.size).toBe(MAX_LEDGERS);
        expect(ledgers.blown).toBe(false);
    });
});
