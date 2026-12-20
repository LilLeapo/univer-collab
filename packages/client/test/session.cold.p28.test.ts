/**
 * Round 28 of the protocol review (docs/reviews/2026-12-15-r28-triage-protocol.md), the session in plain-Node child
 * processes of their own (no vitest in them; each test one child):
 * - R28P-A4 (07 REQ-C71, REQ-C79; 10 LIM-182): at the real end of the stack, an element whose `toJSON` asks for a tick()
 *   and a legal element that recurses K frames; the host's pump() at every depth from 1 500 frames to the stack's end (a
 *   sweep in one process: reviewer A's `cold/run.mjs livelock`; cold: nothing but the setup before it, warm: one shallow
 *   world through the same path first). Counted, not timed: the `toJSON`'s tick() calls in one world stop at GUARD (the
 *   old code copied at the same depth for ever: 10^6 copies, 24 s of CPU); no world may reach it, and every edit has one
 *   account before the host's next call (or after it, where a close() threw: LIM-182 (1)).
 * - R28P-A5 (07 REQ-C71): the same element asking for a pump() and recursing K = 300 frames, one host pump() at every
 *   depth: the legal element is never no operation after one call (reviewer A's l1, real).
 * - R28P-A6 (07 REQ-C103 point 2; reviewer A's F1, the killers of MA1, MA2, MA3): the fallback of the end of a step on a
 *   closed session against a host that changed the promise machinery after the module loaded (`Promise.prototype.then`
 *   throwing or doing nothing, `Promise[Symbol.species]` or `Promise.prototype.constructor` a getter that throws): every
 *   edit has one account before the host's next call, pump() throws only the stack's RangeError, nothing unhandled.
 * - R28P-B2 (05 REQ-P60; reviewer B's p9-exit): a rejected promise in a flush put back: the process ends with code 0.
 * UC_SWAP_DIR (a directory holding `session.ts`) runs the child on that file instead (the code before the fix:
 * `.review-scratch/p28-fix/orig/packages/client/src`); UC_MUTANT works in the child as in the project's config.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-session-cold-p28-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));

/** Node runs the sources itself (session.cold.p27's hooks); UC_SWAP_DIR swaps session.ts; UC_MUTANT as the vitest plugin */
const HOOKS = `
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
registerHooks({
    resolve(spec, ctx, next) {
        const m = /^@univer-collab\\/(\\w+)$/.exec(spec);
        if (m) return { url: pathToFileURL(${JSON.stringify(repo)} + 'packages/' + m[1] + '/src/index.ts').href, shortCircuit: true };
        if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.endsWith('.ts') && !/\\.[cm]?[jt]s$/.test(spec)) {
            const p = fileURLToPath(new URL(spec, ctx.parentURL));
            for (const c of [p + '.ts', p + '/index.ts']) if (existsSync(c)) return { url: pathToFileURL(c).href, shortCircuit: true };
        }
        return next(spec, ctx);
    },
    load(url, ctx, next) {
        const r = next(url, ctx);
        let code = String(r.source);
        const swap = process.env.UC_SWAP_DIR;
        if (swap && url.endsWith('/packages/client/src/session.ts') && existsSync(swap + '/session.ts')) code = readFileSync(swap + '/session.ts', 'utf8');
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (m && url.endsWith(m.file)) {
            if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
            code = code.replace(m.find, m.replace);
        }
        return { ...r, source: code };
    },
});
`;

const CHILD = `
import type { Op } from '@univer-collab/ot';
import { bookToJson, emptyBook } from '@univer-collab/ot';
import { Hub } from ${JSON.stringify(`${repo}packages/server/src/hub.ts`)};
import { MemoryStorage } from ${JSON.stringify(`${repo}packages/server/src/storage.ts`)};
import { ModelEditor } from ${JSON.stringify(`${repo}packages/client/src/editor.ts`)};
import { Session } from ${JSON.stringify(`${repo}packages/client/src/session.ts`)};
import { genBook } from ${JSON.stringify(`${repo}packages/testkit/src/gen.ts`)};
import { seeded } from ${JSON.stringify(`${repo}packages/testkit/src/rng.ts`)};
import { FakeClock, Net } from ${JSON.stringify(`${repo}packages/testkit/src/net.ts`)};
const cfg = JSON.parse(process.argv[2]);
const STACK = 'Maximum call stack size exceeded';
const cpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
const t0 = cpuMs();
const unhandled: string[] = [];
process.on('unhandledRejection', (r) => void unhandled.push(String((r as Error)?.message ?? r)));
const initial = genBook(seeded(5));
const sheet = [...initial.order][0];
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]));
const lostMarks = (l: any): string[] => [...marksOf(l.discarded), ...marksOf(l.uncertain)];
const yieldNow = () => new Promise<void>((r) => setImmediate(r));
const nameOf = (e: unknown): string => (e instanceof Error ? e.name + ': ' + e.message.slice(0, 60) : String(e));
class Scripted extends ModelEditor {
    script: ((final: boolean) => unknown)[] = [];
    override flush(final: boolean): never {
        const f = this.script[0];
        const out = f ? f(final) : super.flush(final);
        if (f) this.script.shift();
        return out as never;
    }
}
function world() {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ storage, create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const heard: string[][] = [];
    const errors: string[] = [];
    const ed = new Scripted(emptyBook());
    const session = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'A.key', firstSeq: () => 0 } as never);
    session.on('resync', (i: any) => void heard.push([...marksOf(i.discarded), ...marksOf(i.uncertain)]));
    session.on('stopped', (i: any) => void heard.push([...marksOf(i.discarded), ...marksOf(i.uncertain)]));
    session.on('error', (e: any) => void errors.push(e.code));
    const run = async (rounds: number) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(1000);
        }
        await net.settle();
    };
    const history = async (): Promise<string[]> => {
        const room = await hub.peek('doc');
        const stored = await storage.load('doc');
        const text = (room ? JSON.stringify(bookToJson(room.state())) : '') + ' ' + (stored ? JSON.stringify(stored) : '');
        return [...new Set([...text.matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]))];
    };
    return { clock, net, ed, session, heard, errors, run, history };
}
type W = ReturnType<typeof world>;
const accounts = async (w: W, marks: string[], returned: string[]) => {
    const all = [...(await w.history()), ...w.heard.flat(), ...returned];
    const out: Record<string, number> = {};
    for (const m of marks) out[m] = all.filter((x) => x === m).length;
    return out;
};
function atDepth(slack: number, fn: () => unknown): { value: unknown } | { error: unknown } {
    let deepest = -1;
    let out: { value: unknown } | { error: unknown } | undefined;
    const down = (d: number): void => {
        try {
            down(d + 1);
        } catch {
            if (deepest < 0) deepest = d;
        }
        if (d === deepest - slack) {
            try {
                out = { value: fn() };
            } catch (e) {
                out = { error: e };
            }
        }
    };
    down(0);
    return out ?? { error: new RangeError('the stack ran out at the call') };
}
function burn(k: number, op: Op): Op {
    return k <= 0 ? op : burnNext(k - 1, op);
}
function burnNext(k: number, op: Op): Op {
    const r = burn(k, op);
    return r;
}
async function live() {
    const w = world();
    w.session.start();
    await w.run(4);
    return w;
}

if (cfg.mode === 'livelock' || cfg.mode === 'live') {
    // R28P-A4 (livelock: the element asks for a tick(); the stop's final flush m_c is scripted for a close later) and
    // R28P-A5 (live: it asks for a pump(); one host call)
    const GUARD = 10_000;
    async function oneWorld(slack: number, shallow: boolean) {
        const w = await live();
        let calls = 0;
        let guard = false;
        const op0 = {
            toJSON: () => {
                if (++calls > GUARD) {
                    guard = true;
                    throw new Error('guard: the host code was called too often');
                }
                if (cfg.mode === 'livelock') w.session.tick();
                else w.session.pump();
                return cell('m_a', 1, 0);
            },
        };
        const op1 = { toJSON: () => burn(cfg.K, cell('m_b', 2, 0)) };
        w.ed.script.push(() => [op0, op1], () => [cell('m_c', 3, 0)]);
        const r = shallow ? { value: w.session.pump() } : atDepth(slack, () => w.session.pump());
        const threw = 'error' in r;
        const handed = (w.session as any).handed.length;
        const errorsInCall = [...w.errors];
        await yieldNow();
        await yieldNow();
        await w.run(20);
        const acc0 = await accounts(w, ['m_a', 'm_b'], []);
        const extra: string[] = [];
        for (let i = 0; i < 4; i++) {
            try {
                extra.push(...lostMarks(w.session.close()));
                break;
            } catch {
                // LIM-182 (1): again
            }
        }
        await w.run(1);
        const acc1 = await accounts(w, ['m_a', 'm_b', 'm_c'], extra);
        return { threw, guard, calls, handed, errorsInCall, acc0, acc1 };
    }
    if (cfg.warm) {
        const o = await oneWorld(0, true);
        if (o.guard || Object.values(o.acc1).some((n) => n !== 1)) throw new Error('warm-up: ' + JSON.stringify(o));
    }
    const guarded: string[] = [];
    const before: string[] = [];
    const after: string[] = [];
    const oneCall: string[] = [];
    let thrown = 0;
    let worlds = 0;
    let most = 0;
    for (let slack = cfg.from; slack >= 0; slack--) {
        const o = await oneWorld(slack, false);
        worlds++;
        most = Math.max(most, o.calls);
        if (o.threw) thrown++;
        if (o.guard) guarded.push(slack + ':' + o.calls);
        const b0 = Object.entries(o.acc0).filter(([, n]) => n !== 1);
        if (b0.length) before.push(slack + ': ' + b0.map(([k, n]) => k + '=' + n).join(' '));
        const b1 = Object.entries(o.acc1).filter(([, n]) => n !== 1);
        if (b1.length) after.push(slack + ': ' + b1.map(([k, n]) => k + '=' + n).join(' '));
        // R28P-A5: after the one host call the legal element is no operation (CAPTURE_FAILED, nothing put back)
        if (cfg.mode === 'live' && o.handed === 0 && o.errorsInCall.includes('CAPTURE_FAILED')) oneCall.push(String(slack));
        if (thrown >= cfg.maxThrown) break;
        if (worlds % 50 === 0) await yieldNow();
    }
    console.log(JSON.stringify({ worlds, thrown, most, guarded, before, after, oneCall, unhandled, cpuMs: Math.round(cpuMs() - t0) }));
    process.exit(0);
}

if (cfg.mode === 'hostile') {
    // reviewer A's F1 (fallback/hostile.ts): changed after the module loaded, right before the host's pump()
    const saved = {
        then: Promise.prototype.then,
        species: Object.getOwnPropertyDescriptor(Promise, Symbol.species)!,
        ctor: Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor')!,
    };
    let hostCalls = 0;
    const patch = () => {
        if (cfg.hostile === 'then-throws') Promise.prototype.then = function () { hostCalls++; throw new Error('host then'); } as any;
        if (cfg.hostile === 'then-noop') Promise.prototype.then = function () { hostCalls++; return undefined; } as any;
        if (cfg.hostile === 'species-throws') Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { hostCalls++; throw new Error('host species'); } });
        if (cfg.hostile === 'ctor-throws') Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { hostCalls++; throw new Error('host constructor'); } });
    };
    const restore = () => {
        Promise.prototype.then = saved.then;
        Object.defineProperty(Promise, Symbol.species, saved.species);
        Object.defineProperty(Promise.prototype, 'constructor', saved.ctor);
    };
    const w = await live();
    const closes: string[] = [];
    let injected = 0;
    const op0 = { toJSON: () => (closes.push(...lostMarks(w.session.close())), cell('m_a', 1, 0)) };
    const op1 = {
        toJSON: () => {
            if (injected < cfg.T) {
                injected++;
                throw new RangeError(STACK);
            }
            return cell('m_b', 2, 0);
        },
    };
    w.ed.script.push(() => [op0, op1], () => [cell('m_c', 3, 0)]);
    patch();
    let threw = '';
    try {
        w.session.pump();
    } catch (e) {
        threw = nameOf(e);
    }
    // no await (it reads a promise's constructor): a macrotask, by then the fallback's microtask has run
    setImmediate(() => {
        restore();
        const heard = w.heard.flat();
        const all = [...heard, ...closes];
        const acc: Record<string, number> = {};
        for (const m of ['m_a', 'm_b', 'm_c']) acc[m] = all.filter((x) => x === m).length;
        setImmediate(() => {
            console.log(JSON.stringify({ hostile: cfg.hostile, T: cfg.T, threw, hostCalls, accounts: acc, unhandled, cpuMs: Math.round(cpuMs() - t0) }));
            process.exit(0);
        });
    });
}

if (cfg.mode === 'exit') {
    // reviewer B's p9-exit: [op, op, Promise.reject(..)], one op's toJSON throws the stack's RangeError once; Node's default
    // for a rejection nobody handled by the end of the turn ends the process with code 1
    process.removeAllListeners('unhandledRejection');
    class Host extends ModelEditor {
        armed = false;
        override flush(final?: boolean): Op[] {
            const ops = super.flush(final);
            if (!this.armed || final || ops.length === 0) return ops;
            this.armed = false;
            let thrown = 1;
            const items: unknown[] = ops.map((op, k) => ({ ...op, toJSON: () => { if (k === 0 && thrown-- > 0) throw new RangeError(STACK); return op; } }));
            items.push(Promise.reject(new Error('a rejected element')));
            return items as Op[];
        }
    }
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const editor = new Host(initial);
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
    session.start();
    for (let i = 0; i < 3; i++) { await net.settle(); clock.advance(1000); }
    editor.local(cell('m_1', 0, 0));
    editor.local(cell('m_2', 0, 1));
    editor.armed = true;
    let threw = '';
    try { session.pump(); } catch (e) { threw = nameOf(e); }
    await yieldNow();
    await yieldNow();
    console.log(JSON.stringify({ threw, reached: true }));
}
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.ts'), CHILD);

const child = (cfg: Record<string, unknown>) =>
    new Promise<{ code: number; out: Record<string, unknown> | null; err: string }>((resolve) => {
        execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), JSON.stringify(cfg)], { timeout: 300_000, maxBuffer: 1 << 24 }, (e, out, err) => {
            let parsed: Record<string, unknown> | null = null;
            try {
                parsed = JSON.parse(String(out).trim().split('\n').at(-1)!) as Record<string, unknown>;
            } catch {
                // none
            }
            resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: parsed, err: String(err).slice(0, 1500) });
        });
    });

describe('R28P-A4 / 07 REQ-C71, REQ-C79, REQ-C104, REQ-C105: the copy that runs out of the real stack while an element asks for a tick() (a sweep in a process of its own)', () => {
    for (const K of [150, 1000])
        for (const warm of [false, true])
            it(`K = ${K}, ${warm ? 'warm (one shallow world first)' : 'cold'}: no world reaches GUARD, every edit has one account`, async () => {
                const r = await child({ mode: 'livelock', K, from: 1500, warm, maxThrown: 400 });
                console.log(`R28P-A4 K=${K} ${warm ? 'warm' : 'cold'}: ${JSON.stringify(r.out)}`);
                expect(r.out, r.err).not.toBeNull();
                const o = r.out as { worlds: number; thrown: number; most: number; guarded: string[]; before: string[]; after: string[]; unhandled: string[] };
                expect(o.guarded, 'worlds whose toJSON was called GUARD times (a livelock)').toEqual([]);
                expect(o.before, "every edit one account before the host's next call").toEqual([]);
                expect(o.after, "every edit one account after the host's close()").toEqual([]);
                expect(o.unhandled).toEqual([]);
                expect(o.thrown, "the sweep crossed the stack's end").toBeGreaterThanOrEqual(20);
            }, 300_000);
});

describe("R28P-A5 / 07 REQ-C71, REQ-C105: one host pump() at the real stack's end, the element asking for a pump(), never makes a legal element no operation", () => {
    it("reviewer A's l1 (real, K = 300): at every depth", async () => {
        const r = await child({ mode: 'live', K: 300, from: 1500, warm: false, maxThrown: 400 });
        console.log(`R28P-A5 K=300: ${JSON.stringify(r.out)}`);
        expect(r.out, r.err).not.toBeNull();
        const o = r.out as { thrown: number; guarded: string[]; oneCall: string[]; after: string[] };
        expect(o.oneCall, 'depths where one host call made m_b no operation').toEqual([]);
        expect(o.guarded).toEqual([]);
        expect(o.after).toEqual([]);
        expect(o.thrown).toBeGreaterThanOrEqual(20);
    }, 300_000);
});

describe('R28P-A6 / 07 REQ-C103 point 2: the fallback against a host that changed the promise machinery after the module loaded (the killers of MA1, MA2, MA3)', () => {
    for (const hostile of ['then-throws', 'then-noop', 'species-throws', 'ctor-throws'])
        for (const T of [1, 2])
            it(`${hostile}, the element throws the stack's RangeError ${T} time(s): every edit has one account before the host's next call; pump() throws only the stack's RangeError`, async () => {
                const r = await child({ mode: 'hostile', hostile, T });
                console.log(`R28P-A6 ${hostile} T=${T}: ${JSON.stringify(r.out)}`);
                expect(r.out, r.err).not.toBeNull();
                const o = r.out as { threw: string; accounts: Record<string, number>; unhandled: string[] };
                expect(o.threw).toBe('RangeError: Maximum call stack size exceeded');
                expect(o.accounts).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
                expect(o.unhandled).toEqual([]);
            }, 120_000);
});

describe('R28P-B2 / 05 REQ-P60, REQ-P73: a rejected promise in a flush put back ends no process', () => {
    it("reviewer B's p9-exit: exit code 0", async () => {
        const r = await child({ mode: 'exit' });
        expect(r.out, r.err).toEqual({ threw: 'RangeError: Maximum call stack size exceeded', reached: true });
        expect(r.code, r.err).toBe(0);
    }, 120_000);
});
