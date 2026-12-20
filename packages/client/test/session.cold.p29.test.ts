/**
 * Round 29 of the protocol review (docs/reviews/2026-12-15-r29-triage-protocol.md), the session in plain-Node child
 * processes of their own (no vitest in them; each test one child, where no code of the session ran before):
 * - R29P-A1 (07 REQ-C110, 05 REQ-P73, 10 LIM-182): reviewer A's p3-exit. A live session; the editor's flush hands over
 *   [m_a, an element whose toJSON recurses K = 1 000 frames before it gives m_b, a promise rejected right after the host's
 *   call]; the host's pump() at SLACK frames from the real stack's end (100, 200, 300, 600): the copy runs out of the stack,
 *   the flush is put back, and the put-back's `handledEach` is the only call that gives the promise its handler before
 *   the next copy. No 'unhandledRejection' listener: Node's default decides (exit code 1 for a rejection nobody handled).
 *   Before round 29 `handledEach` was compiled at its first call, there, where the compile did not fit: exit 1 at 100,
 *   200 and 300. Every edit has one account afterwards.
 * - R29P-A1, V8's bytecode flushing (10 LIM-182, QB5): V8 drops the bytecode of a function that has not run in
 *   `--bytecode-old-age` major collections (6 by default) and compiles it again at its next call, so the module-load
 *   warm-up does not last; here the child runs with 1, and garbage between edits makes V8 collect (a collection that
 *   gc() forces ages nothing). The session runs the functions of the put-back path at the end of every step
 *   (07 REQ-C110, 05 REQ-P74), so a session that ran steps meanwhile has them compiled (without it: exit code 1).
 * UC_SWAP_DIR (a directory holding `session.ts`) runs the child on that file instead (the code before the fix:
 * `.review-scratch/p29-fix/orig/packages/client/src`); UC_MUTANT works in the child as in the project's config.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-session-cold-p29-'));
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
import { writeSync } from 'node:fs';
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

if (cfg.mode === 'p3') {
    // reviewer A's p3-exit.ts (WARM=1), in this file's world: no listener of 'unhandledRejection' (removed: Node's default)
    process.removeAllListeners('unhandledRejection');
    const w = world();
    w.session.start();
    await w.run(4);
    let rejectIt: (e: unknown) => void = () => {};
    const p = new Promise((_, rej) => void (rejectIt = rej));
    let delivered = false;
    const op1 = { toJSON: () => burn(cfg.K, cell('m_b', 2, 0)) };
    const give = () => ((delivered = true), [cell('m_a', 1, 0), op1, p]);
    const callPump = () => w.session.pump();
    // the probe's own functions and the session's path of a flush copied whole, on a shallow stack first (A's WARM=1):
    // nothing is ever put back, so what runs only on a put-back has never run
    give();
    delivered = false;
    w.ed.local(cell('m_w', 0, 0));
    callPump();
    await w.run(2);
    burn(cfg.K, cell('m_x', 0, 1));
    if (cfg.flushOld) {
        // the session's steps go on (edits pumped and committed on a shallow stack), and V8 collects between them: with
        // --bytecode-old-age=1 what has not run since the collection before is flushed, the module's warm-up included
        // garbage that lives long enough to be promoted: major collections of V8's own choosing (one that gc() forces
        // ages no bytecode)
        const churn = (): void => {
            let keep: number[][] = [];
            for (let k = 0; k < 300; k++) {
                keep.push(new Array(100_000).fill(k));
                if (keep.length > 30) keep = [];
            }
        };
        for (let i = 0; i < 3; i++) {
            churn();
            // the probe's own functions run again (they are flushed too)
            give();
            delivered = false;
            op1.toJSON();
            w.ed.local(cell('m_w' + i, 1, i));
            callPump();
            await w.run(2);
        }
    }
    w.ed.script.push(give);
    const r = atDepth(cfg.slack, callPump);
    const putBack = (w.session as unknown as { handed: unknown[] }).handed.length > 0;
    rejectIt(new Error('a rejected element the editor handed over'));
    // written at once: a process Node ends at the end of this turn prints nothing after it
    writeSync(1, JSON.stringify({ call: 'error' in r ? nameOf(r.error) : 'returned', delivered, putBack }) + '\\n');
    await yieldNow();
    await yieldNow();
    await w.run(20);
    const lost = w.session.close();
    console.log(JSON.stringify({ call: 'error' in r ? nameOf(r.error) : 'returned', delivered, putBack, accounts: await accounts(w, ['m_a', 'm_b'], lostMarks(lost)) }));
}
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.ts'), CHILD);

const child = (cfg: Record<string, unknown>, flags: string[] = []) =>
    new Promise<{ code: number; lines: string[]; out: Record<string, unknown> | null; err: string }>((resolve) => {
        execFile(process.execPath, [...flags, '--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), JSON.stringify(cfg)], { timeout: 300_000, maxBuffer: 1 << 24 }, (e, out, err) => {
            const lines = String(out).trim().split('\n');
            let parsed: Record<string, unknown> | null = null;
            try {
                parsed = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
            } catch {
                // none
            }
            resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, lines, out: parsed, err: String(err).slice(0, 1500) });
        });
    });

describe("R29P-A1 / 07 REQ-C110, 05 REQ-P73, 10 LIM-182: a flush put back at the real stack's end, in a process where the session never ran before, ends no process", () => {
    for (const slack of [100, 200, 300, 600]) {
        it(`reviewer A's p3-exit, SLACK ${slack}, K 1 000: exit code 0, the flush put back, every edit one account`, async () => {
            const r = await child({ mode: 'p3', slack, K: 1000 });
            expect(r.code, `${r.lines.join(' | ')} ${r.err}`).toBe(0);
            expect(r.out, r.err).toMatchObject({ call: 'RangeError: Maximum call stack size exceeded', delivered: true, putBack: true, accounts: { m_a: 1, m_b: 1 } });
        }, 120_000);
    }
});

describe("R29P-A1 / 07 REQ-C110, 10 LIM-182 (QB5): after V8 flushed what the module's load compiled, a session that ran steps meanwhile still has its put-back path compiled", () => {
    for (const slack of [100, 200]) {
        it(`--bytecode-old-age=1, major collections between steps before the host's call, SLACK ${slack}: exit code 0, every edit one account (the killer of keepWarm's removal)`, async () => {
            const r = await child({ mode: 'p3', slack, K: 1000, flushOld: true }, ['--bytecode-old-age=1']);
            expect(r.code, `${r.lines.join(' | ')} ${r.err}`).toBe(0);
            expect(r.out, r.err).toMatchObject({ call: 'RangeError: Maximum call stack size exceeded', delivered: true, putBack: true, accounts: { m_a: 1, m_b: 1 } });
        }, 120_000);
    }
});
