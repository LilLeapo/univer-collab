/**
 * Round 10 of the protocol review, the server's side: the hostile-caller harness (record
 * docs/reviews/2026-12-09-r10-triage-protocol.md, R10P-B4, R10P-B5).
 *
 * Every value the hub and its rooms take from the deployment is made hostile in turn: `authenticate` (and the members of
 * the identity it returns), `clientId`, `create`, the observers `onError` and `onEvent`, each method of the storage, and
 * the reasons the storage rejects with. The behaviours are those of the session's harness: a synchronous throw of any
 * value, a rejected promise, a thenable whose `then` throws, rejects later or returns a rejected promise, a value of the
 * wrong type, an object whose members cannot be read. Each is hostile for its first call (`once`) or for the first 30 s
 * of the hub's clock (`window`), and then behaves. 06 REQ-S104, REQ-S123, REQ-S124 say what the hub does with each; the
 * properties checked are:
 *
 * - E: nothing the hub's `Peer.message`/`Peer.closed` return rejects, no exception is uncaught and no rejection unhandled;
 * - I: 08 INV-10 for every session: each local edit is committed or reported exactly once;
 * - A: no acknowledged edit is lost (every edit of an own `commit` event is in what the storage stored);
 * - P: once the deployment behaves again, the sessions are live with nothing unconfirmed, and a new session is served;
 * - S: 06 REQ-S10: a snapshot the storage does not take (without the mark of REQ-S57) never stops a room.
 *
 * The size: HOSTILE_SEEDS seeds per case (default 1).
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Lost } from '../../client/src/index';
import type { HubOptions, RoomEvent, Storage, StoredSnapshot } from '../src/index';
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { ModelEditor, Session } from '../../client/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage } from '../src/index';

const SEEDS = Number(process.env.HOSTILE_SEEDS ?? 1);
const HEAL_AT = 30_000;
const END_AT = 20 * 60_000;

const revoked = (): object => {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
};
const trapAll = (): object => {
    const no = () => {
        throw new Error('trap');
    };
    return new Proxy({}, { get: no, has: no, getOwnPropertyDescriptor: no, ownKeys: no, getPrototypeOf: no, defineProperty: no, set: no });
};
const VALUES: readonly [string, () => unknown][] = [
    ['undefined', () => undefined],
    ['null', () => null],
    ['a string', () => 'text'],
    ['NaN', () => NaN],
    ['-1', () => -1],
    ['a symbol', () => Symbol('s')],
    ['a BigInt', () => 10n],
    ['a revoked proxy', revoked],
    ['a proxy whose every trap throws', trapAll],
    [
        'an object whose toString throws',
        () => ({
            toString() {
                throw new Error('toString threw');
            },
        }),
    ],
    ['an object without prototype', () => Object.create(null)],
    ['an Error', () => new Error('plain')],
    [
        'an Error whose reload getter throws',
        () =>
            Object.defineProperty(new Error('refused'), 'reload', {
                enumerable: true,
                get() {
                    throw new Error('reload getter threw');
                },
            }),
    ],
    ['an object with an own reload that is a revoked proxy', () => ({ reload: revoked() })],
];

type Behaviour = { name: string; act: () => unknown };
const BEHAVIOURS: readonly Behaviour[] = [
    ...VALUES.map(([n, v]): Behaviour => ({
        name: `throws ${n}`,
        act: () => {
            throw v();
        },
    })),
    ...VALUES.map(([n, v]): Behaviour => ({ name: `returns ${n}`, act: () => v() })),
    ...VALUES.map(([n, v]): Behaviour => ({ name: `rejects with ${n}`, act: () => Promise.reject(v()) })),
    {
        name: 'returns a thenable whose then throws',
        act: () => ({
            then() {
                throw new Error('then threw');
            },
        }),
    },
    { name: 'returns a thenable that rejects later', act: () => ({ then: (_ok: unknown, fail: (e: unknown) => void) => queueMicrotask(() => fail(trapAll())) }) },
    // it settles (rejects) too: a thenable that never settles is a callback that never returns (10 LIM-107)
    {
        name: 'returns a thenable whose then rejects it and returns a rejected promise',
        act: () => ({
            then: async (_ok: unknown, fail: (e: unknown) => void) => {
                fail(new Error('rejected'));
                return Promise.reject(new Error('then returned a rejection'));
            },
        }),
    },
    {
        name: 'returns a thenable whose then getter throws',
        act: () => ({
            get then() {
                throw new Error('then getter threw');
            },
        }),
    },
];

const memberOrNull = (x: unknown, k: string): unknown => {
    if (x === null || (typeof x !== 'object' && typeof x !== 'function')) return null;
    try {
        return (x as Record<string, unknown>)[k] ?? null;
    } catch {
        return 'unreadable';
    }
};

const marksOf = (ops: readonly Op[]): string[] => {
    const out: string[] = [];
    for (const m of JSON.stringify(ops).matchAll(/"(m_[A-Za-z0-9_]+)"/g)) out.push(m[1]!);
    return out;
};

/** `instanceof` asks a Proxy for its prototype, which a revoked one refuses */
const isPromise = (v: unknown): boolean => {
    try {
        return v instanceof Promise;
    } catch {
        return false;
    }
};

const shown = (e: unknown): string => {
    try {
        return e instanceof Error ? `${e.name}: ${e.message}` : typeof e === 'symbol' ? 'a symbol' : String(e);
    } catch {
        return 'an unreadable value';
    }
};

type Target = 'authenticate' | 'identity' | 'clientId' | 'create' | 'onError' | 'onEvent' | 'load' | 'storage.create' | 'append' | 'saveSnapshot';
type Mode = 'once' | 'window';

let acted = 0;
function hostile<A extends unknown[], R>(mode: Mode, clock: FakeClock, b: Behaviour, healthy: (...a: A) => R, effect = false): (...a: A) => R {
    let calls = 0;
    return (...a: A) => {
        calls++;
        if (mode === 'once' ? calls === 1 : clock.t < HEAL_AT) {
            acted++;
            const r = b.act();
            if (effect) void healthy(...a);
            return r as R;
        }
        return healthy(...a);
    };
}

/** a storage whose methods can be hostile; what the memory storage took is what counts as stored */
class HostileStorage implements Storage {
    readonly stored: Entry[] = [];
    readonly inner = new MemoryStorage();
    load: Storage['load'] = (u) => this.inner.load(u);
    create: Storage['create'] = (u, s) => this.inner.create(u, s);
    append: Storage['append'] = async (u, e) => {
        await this.inner.append(u, e);
        this.stored.push(JSON.parse(JSON.stringify(e)) as Entry);
    };
    saveSnapshot: Storage['saveSnapshot'] = (u: string, s: StoredSnapshot) => this.inner.saveSnapshot(u, s);
}

interface Result {
    failures: string[];
}

async function runCase(target: Target, b: Behaviour, mode: Mode, seed: number): Promise<string[]> {
    const unhandled: string[] = [];
    const uncaught: string[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(shown(e));
    const onUncaught = (e: unknown) => uncaught.push(shown(e));
    const savedR = process.listeners('unhandledRejection');
    const savedU = process.listeners('uncaughtException');
    process.removeAllListeners('unhandledRejection');
    process.removeAllListeners('uncaughtException');
    process.on('unhandledRejection', onUnhandled);
    process.on('uncaughtException', onUncaught);
    let out: string[];
    try {
        out = await runInner(target, b, mode, seed);
    } finally {
        for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
        process.removeListener('unhandledRejection', onUnhandled);
        process.removeListener('uncaughtException', onUncaught);
        for (const l of savedR) process.on('unhandledRejection', l as never);
        for (const l of savedU) process.on('uncaughtException', l as never);
    }
    for (const u of unhandled) out.push(`E unhandled rejection: ${u}`);
    for (const u of uncaught) out.push(`E uncaught: ${u}`);
    return out;
}

async function runInner(target: Target, b: Behaviour, mode: Mode, seed: number): Promise<string[]> {
    acted = 0;
    const out: string[] = [];
    const rng = seeded(seed * 104729 + 7);
    const clock = new FakeClock();
    const storage = new HostileStorage();
    const H = <A extends unknown[], R>(healthy: (...a: A) => R) => hostile(mode, clock, b, healthy);
    const HE = <A extends unknown[], R>(healthy: (...a: A) => R) => hostile(mode, clock, b, healthy, true);
    const events: RoomEvent[] = [];
    const opts: HubOptions = {
        anonymousWriters: true,
        storage,
        create: () => genBook(seeded(seed)),
        now: () => clock.t,
        room: { limits: { SNAPSHOT_EVERY: 3 }, onEvent: (e) => void events.push(e) },
        onError: () => {},
    };
    if (target === 'authenticate') opts.authenticate = H(() => ({ user: 'u', role: 'writer' as const })) as never;
    if (target === 'identity') {
        const v = H(() => 'u');
        opts.authenticate = () =>
            ({
                get user() {
                    const u: unknown = v();
                    // a member is data: the hub calls nothing of it, so the rejection of a promise found there is the deployment's
                    if (isPromise(u)) (u as Promise<unknown>).catch(() => {});
                    return u;
                },
                role: 'writer',
            }) as never;
    }
    if (target === 'clientId') opts.room!.clientId = H((key: string) => `c${key.replace(/[^A-Za-z0-9]/g, '')}`) as never;
    if (target === 'create') opts.create = H(() => genBook(seeded(seed))) as never;
    if (target === 'onError') {
        opts.onError = HE(() => undefined) as never;
        // something to tell the operator of, while the observer is hostile
        opts.authenticate = () => {
            if (clock.t < HEAL_AT + 10_000) throw new Error('the directory is down');
            return { user: 'u', role: 'writer' };
        };
    }
    if (target === 'onEvent') opts.room!.onEvent = HE((e: RoomEvent) => void events.push(e)) as never;
    if (target === 'load') storage.load = H((u: string) => storage.inner.load(u)) as never;
    if (target === 'storage.create') storage.create = H((u: string, s: StoredSnapshot) => storage.inner.create(u, s)) as never;
    if (target === 'append') {
        // hostile before it stores (it stores nothing and fails), or after it stored (it returns what it returns)
        const healthy = storage.append;
        const h = H(() => null);
        storage.append = (u, e) => {
            const r = h();
            if (r === null) return healthy(u, e);
            // a thenable fails (or does not store); any other value is what an implementation that stored returned
            if (r !== undefined && memberOrNull(r, 'then') !== null) return r as never;
            return healthy(u, e).then(() => r) as never;
        };
    }
    if (target === 'saveSnapshot') storage.saveSnapshot = H((u: string, s: StoredSnapshot) => storage.inner.saveSnapshot(u, s)) as never;

    const hub = new Hub(opts);
    const net = new Net(hub);
    const tasks: (() => void)[] = [];
    type S = { session: Session; editor: ModelEditor; reports: Lost[]; acked: string[]; taken: Set<string>; stopped: number };
    const mk = (name: string): S => {
        const editor = new ModelEditor(emptyBook());
        let k = 0;
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (fn) => tasks.push(fn), newKey: () => `${name}${seed}k${k++}`, firstSeq: () => 0 });
        const s: S = { session, editor, reports: [], acked: [], taken: new Set(), stopped: 0 };
        session.on('resync', (i) => void s.reports.push({ discarded: i.discarded, uncertain: i.uncertain }));
        session.on('stopped', (i) => {
            s.stopped++;
            s.reports.push({ discarded: i.discarded, uncertain: i.uncertain });
        });
        session.on('commit', (c) => {
            if (c.own) s.acked.push(...marksOf(c.ops));
        });
        session.start();
        return s;
    };
    const sessions = [mk('a'), mk('b')];
    const step = async () => {
        while (tasks.length) tasks.shift()!();
        try {
            await net.settle();
        } catch (e) {
            out.push(`E the network: ${shown(e)}`);
        }
    };
    let n = 0;
    while (clock.t < END_AT) {
        const r = rng.int(0, 99);
        if (r < 40 && clock.t < 120_000) {
            const s = sessions[rng.int(0, 1)]!;
            if (s.session.phase !== 'closed') {
                const tag = `m_${n++}`;
                const why = s.editor.local({ t: 'cells.set', sheet: 's1', cells: { [rng.int(0, 2)]: { [rng.int(0, 2)]: { c: { v: tag, t: 1 } } } } } as unknown as Op);
                if (why === null) s.taken.add(tag);
            }
        } else if (r < 44) {
            const l = net.live(rng.int(0, 1) ? 'a' : 'b')[0];
            if (l) await net.cut(l);
        }
        await step();
        clock.advance(rng.int(50, 3000));
        await step();
        if (clock.t > 240_000 && sessions.every((s) => s.session.settled || (s.session.phase === 'closed' && s.stopped > 0))) break;
    }
    await step();
    // progress, or the terminal state 06 says (AUTH, fatal: authenticate said no; NOT_FOUND: create gave no document)
    for (const [i, s] of sessions.entries()) if (!s.session.settled && !(s.session.phase === 'closed' && s.stopped > 0)) out.push(`P session ${i}: phase ${s.session.phase}, settled false, stopped ${s.stopped}`);
    // a new session is served once the deployment behaves
    const late = mk('c');
    for (let i = 0; i < 40 && !late.session.settled; i++) {
        await step();
        clock.advance(2000);
    }
    await step();
    if (!late.session.settled) out.push(`P a new session is not served: phase ${late.session.phase}`);
    for (const s of [...sessions, late]) s.reports.push(s.session.close());
    await step();
    await hub.close().catch((e: unknown) => out.push(`E hub.close(): ${shown(e)}`));

    const hist = new Map<string, number>();
    for (const e of storage.stored) for (const m of marksOf(e.ops)) hist.set(m, (hist.get(m) ?? 0) + 1);
    for (const [i, s] of sessions.entries()) {
        const disc = new Map<string, number>();
        const unc = new Map<string, number>();
        for (const l of s.reports) {
            for (const m of marksOf(l.discarded)) disc.set(m, (disc.get(m) ?? 0) + 1);
            for (const m of marksOf(l.uncertain)) unc.set(m, (unc.get(m) ?? 0) + 1);
        }
        for (const m of s.taken) {
            const h = hist.get(m) ?? 0;
            const d = disc.get(m) ?? 0;
            const u = unc.get(m) ?? 0;
            const ok = h > 1 ? false : h === 1 ? d === 0 && u <= 1 : d + u === 1;
            if (!ok) out.push(`I session ${i} ${m}: history ${h}, discarded ${d}, uncertain ${u}`);
        }
        for (const m of s.acked) if (!hist.has(m)) out.push(`A session ${i}: ${m} was acknowledged and is not stored`);
    }
    if (target === 'saveSnapshot') {
        const failed = events.filter((e) => e.type === 'failed');
        // a reason with an own `reload` that is true is the mark of REQ-S57; no behaviour here gives one
        if (failed.length) out.push(`S a snapshot that was not saved stopped the room: ${failed.map((e) => (e as { msg: string }).msg).join(' | ').slice(0, 200)}`);
    }
    if (acted === 0) out.push('X the hostile behaviour was never acted out');
    return out;
}

const TARGETS: readonly Target[] = ['authenticate', 'identity', 'clientId', 'create', 'onError', 'onEvent', 'load', 'storage.create', 'append', 'saveSnapshot'];

describe('the hub and its rooms under a hostile deployment (06 REQ-S104, REQ-S123, REQ-S124, 08 INV-10)', () => {
    for (const target of TARGETS) {
        it(`${target}: every behaviour, once and for a while`, async () => {
            const failures: string[] = [];
            let cases = 0;
            for (const b of BEHAVIOURS) {
                for (const mode of ['once', 'window'] as const) {
                    for (let s = 1; s <= SEEDS; s++) {
                        cases++;
                        const what = `${target} ${b.name} (${mode}, seed ${s})`;
                        for (const f of await runCase(target, b, mode, s)) failures.push(`${f[0]} ${what}: ${f.slice(2)}`);
                    }
                }
            }
            const kinds: Record<string, number> = { E: 0, I: 0, A: 0, P: 0, S: 0, X: 0 };
            const seen = new Set<string>();
            for (const f of failures) {
                const key = f.slice(0, f.indexOf(':'));
                if (seen.has(key)) continue;
                seen.add(key);
                kinds[f[0]!] = (kinds[f[0]!] ?? 0) + 1;
            }
            const line = `hostile ${target}: ${cases} cases, failed E ${kinds.E}, I ${kinds.I}, A ${kinds.A}, P ${kinds.P}, S ${kinds.S}, not exercised ${kinds.X}`;
            console.log(`${line}${failures.length ? `\n  ${failures.slice(0, 12).join('\n  ')}` : ''}`);
            if (process.env.HOSTILE_OUT) appendFileSync(process.env.HOSTILE_OUT, `${line}\n${failures.map((f) => `  ${f}\n`).join('')}`);
            expect(failures, failures.slice(0, 5).join('\n')).toEqual([]);
        });
    }
});
