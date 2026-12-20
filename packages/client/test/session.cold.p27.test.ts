/**
 * Round 27 of the protocol review (docs/reviews/2026-12-15-r27-triage-protocol.md), reviewer A's R27P-A1 (07 REQ-C103
 * point 2, 10 LIM-182, 08 INV-10): the report of a flush put back after the stop, at the real end of the stack, in a process
 * where that report never ran before. Each sweep runs in a child process of its own (plain Node, no vitest in it): the
 * session's own code on that path, and whatever it calls (Node's `queueMicrotask` is JavaScript, compiled at its first
 * call), is cold there exactly as in a host's process the first time it gets there. In the vitest worker, an earlier test
 * of the same file compiles it, and nothing at the stack's end can fail any more (reviewer A's warm control).
 *
 * Reviewer A's f1-cold world (`.review-scratch/r27-protocol-a/f1-cold.test.ts`, `lib.ts`): a real Hub, the testkit's Net
 * and FakeClock, a Session whose editor hands over [op0, op1] in a pump the host calls at `slack` frames of a one-line
 * recursion from the stack's end. op0's `toJSON` calls close() (the nested stop takes and reports the queues and the
 * editor's final flush, m_c); op1's is legal but recurses K frames, so the outer copy can run out of the stack after the
 * nested stop and put the flush back (REQ-C85). Counted after the microtasks and the fake clock's timers, before any
 * further call of the host's: every edit committed or reported exactly once (INV-10), in every world where no close()
 * threw (LIM-182 (1)) and the editor handed both flushes over; then once more after a shallow close().
 *
 * UC_SWAP_DIR (a directory holding `session.ts`) runs the child on that file instead (the code before the fix:
 * `.review-scratch/p27-fix/orig/packages/client/src`); UC_MUTANT works in the child as in the project's config.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-session-cold-p27-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));

/** Node runs the sources itself (session.r13's hooks); UC_SWAP_DIR swaps session.ts; UC_MUTANT as the vitest plugin */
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
const [K, FROM, TO, WARM, MAX_THROWN] = process.argv.slice(2).map(Number);
const cpuMs = () => { const u = process.threadCpuUsage(); return (u.user + u.system) / 1000; };
const t0 = cpuMs();
const initial = genBook(seeded(5));
const sheet = [...initial.order][0];
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]));
const yieldNow = () => new Promise<void>((r) => setImmediate(r));
/** atomic, as ModelEditor's: an entry of the script is used up only once its result is in hand */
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
    const ed = new Scripted(emptyBook());
    const session = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'A.key', firstSeq: () => 0 } as never);
    session.on('resync', (i: any) => void heard.push([...marksOf(i.discarded), ...marksOf(i.uncertain)]));
    session.on('stopped', (i: any) => void heard.push([...marksOf(i.discarded), ...marksOf(i.uncertain)]));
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
    return { ed, session, heard, run, history };
}
type W = ReturnType<typeof world>;
const accounts = async (w: W, returned: string[]) => {
    const all = [...(await w.history()), ...w.heard.flat(), ...returned];
    const out: Record<string, number> = {};
    for (const m of ['m_a', 'm_b', 'm_c']) out[m] = all.filter((x) => x === m).length;
    return out;
};
/** round 22's atDepth: fn with slack frames of down above the deepest frame the stack holds */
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
const lostMarks = (l: any): string[] => [...marksOf(l.discarded), ...marksOf(l.uncertain)];
async function live() {
    const w = world();
    w.session.start();
    await w.run(4);
    return w;
}
/** RWP-B1's flush: op0 closes from its toJSON, op1 is stack hungry (or throws the stack's RangeError inject times) */
function arm(w: W, inject = 0) {
    const rec = { closes: [] as unknown[], closeThrew: 0 };
    let injected = 0;
    const OP_A = cell('m_a', 1, 0);
    const OP_B = cell('m_b', 2, 0);
    const OP_C = cell('m_c', 3, 0);
    const op0 = {
        toJSON: () => {
            let l: unknown;
            try {
                l = w.session.close();
            } catch (e) {
                rec.closeThrew++;
                throw e;
            }
            rec.closes[rec.closes.length] = l;
            return OP_A;
        },
    };
    const op1 = {
        toJSON: () => {
            if (injected < inject) {
                injected++;
                throw new RangeError('Maximum call stack size exceeded');
            }
            return burn(K, OP_B);
        },
    };
    w.ed.script.push(() => [op0, op1], () => [OP_C]);
    return rec;
}
const bad = (acc: Record<string, number>) => Object.entries(acc).filter(([, n]) => n !== 1);
// warm-up, shallow: the nested close() path, the copy path, burn, the toJSON closures; no put-back
for (let i = 0; i < 3; i++) {
    const w = await live();
    const rec = arm(w);
    w.session.pump();
    await w.run(2);
    const acc = await accounts(w, rec.closes.flatMap(lostMarks));
    if (bad(acc).length) throw new Error('warm-up: ' + JSON.stringify(acc));
}
if (WARM) {
    // the control: the report of a flush put back after the stop made once, on a shallow stack, and its fallback (two
    // injected RangeErrors: the outer copy's and the one at the end of the step)
    const w = await live();
    const rec = arm(w, 2);
    try {
        w.session.pump();
    } catch {
        // the injected RangeError
    }
    await yieldNow();
    await w.run(2);
    const acc = await accounts(w, rec.closes.flatMap(lostMarks));
    if (bad(acc).length) throw new Error('warm control: ' + JSON.stringify(acc));
}
const made: { slack: number; w: W; rec: ReturnType<typeof arm>; threw: boolean }[] = [];
let thrown = 0;
for (let slack = FROM; slack >= TO; slack--) {
    const w = await live();
    const rec = arm(w);
    const r = atDepth(slack, () => w.session.pump());
    // REQ-C103's fallback (microtasks) and the fake clock's timers; no call of the session's
    await yieldNow();
    await yieldNow();
    await w.run(2);
    made.push({ slack, w, rec, threw: 'error' in r });
    if ('error' in r) thrown++;
    if (thrown >= MAX_THROWN) break;
}
const before: string[] = [];
let nested = 0;
for (const m of made) {
    const acc = await accounts(m.w, m.rec.closes.flatMap(lostMarks));
    // the nested close() returned and the step then threw (the outer copy ran out of the stack after the nested stop)
    if (m.rec.closes.length > 0 && m.threw) nested++;
    const b = bad(acc);
    if (b.length && m.rec.closeThrew === 0 && m.w.ed.script.length === 0) before.push(m.slack + ': ' + b.map(([k, n]) => k + '=' + n).join(' '));
}
const after: string[] = [];
for (const m of made) {
    let extra: string[] = [];
    try {
        extra = lostMarks(m.w.session.close());
    } catch (e) {
        extra = ['threw'];
    }
    await m.w.run(1);
    const acc = await accounts(m.w, [...m.rec.closes.flatMap(lostMarks), ...extra]);
    const held = m.w.ed.script.length >= 1 ? ['m_c'] : [];
    const b = Object.entries(acc).filter(([k, n]) => n !== 1 && !(n === 0 && held.includes(k)));
    if (b.length) after.push(m.slack + ': ' + b.map(([k, n]) => k + '=' + n).join(' '));
}
console.log(JSON.stringify({ worlds: made.length, from: made[0]?.slack, to: made[made.length - 1]?.slack, thrown, nested, before, after, cpuMs: Math.round(cpuMs() - t0) }));
process.exit(0);
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.ts'), CHILD);

interface Swept { worlds: number; from: number; to: number; thrown: number; nested: number; before: string[]; after: string[]; cpuMs: number }
const sweep = (k: number, from: number, to: number, warm: boolean, maxThrown: number) =>
    new Promise<Swept>((resolve, reject) => {
        execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), String(k), String(from), String(to), warm ? '1' : '0', String(maxThrown)], { timeout: 300_000, maxBuffer: 1 << 24 }, (e, out, err) => {
            if (e) return reject(new Error(`K=${k} warm=${warm}: exit ${(e as { code?: number }).code}: ${String(err).slice(0, 800)}`));
            resolve(JSON.parse(String(out).trim().split('\n').at(-1)!) as Swept);
        });
    });

const show = (name: string, r: Swept): string =>
    `${name}: ${r.worlds} worlds (slack ${r.from}..${r.to}), pump threw in ${r.thrown}, after the nested stop in ${r.nested}; wrong before the host's next call: ${r.before.length ? r.before.slice(0, 12).join(', ') + (r.before.length > 12 ? ` …(${r.before.length})` : '') : 'none'}; after one more shallow close(): ${r.after.length ? r.after.join(', ') : 'none'} (${r.cpuMs} ms of the child's thread CPU)`;

describe('R27P-A1 / 07 REQ-C103 point 2: a flush put back after the stop, reported with no further call of the host\'s, at the real end of the stack, in a process where its report never ran (each sweep a child process of its own)', () => {
    for (const [k, from, maxThrown, least] of [
        [1000, 1200, 400, 50],
        [150, 900, 60, 1],
    ] as const) {
        for (const warm of [false, true]) {
            it(`K = ${k}, ${warm ? 'warm (the control: the report made once on a shallow stack first)' : 'cold'}: every edit has an account before the host's next call`, async () => {
                const r = await sweep(k, from, 0, warm, maxThrown);
                console.log(show(`R27P-A1 K=${k} ${warm ? 'warm' : 'cold'}`, r));
                expect(r.before).toEqual([]);
                expect(r.after).toEqual([]);
                // the sweep crossed the stack's end where the outer copy ran out of it after the nested stop
                expect(r.thrown, 'pump() ran out of the stack at some depths').toBeGreaterThanOrEqual(least);
                expect(r.nested, 'the step threw after the nested close() returned at some depths').toBeGreaterThanOrEqual(least);
            }, 300_000);
        }
    }
});
