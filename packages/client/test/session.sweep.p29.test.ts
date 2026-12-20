/**
 * Round 29 of the protocol review (docs/reviews/2026-12-15-r29-triage-protocol.md), reviewer B's R29P-B3 and its family
 * (07 REQ-C109, 08 INV-10): every statement of the session's functions that take what the session owes and give it back
 * (a copy and its put-back, the marks of a failure's `captured`, what a stop owes, a `Lost`, a report until its first
 * listener, the flush left after a stop, what was refused, the batch of a pump, a catch-up's resent part) throws the
 * stack's RangeError once, at its first, second and third run inside a scenario (a put-back, a failure's `captured` put
 * back, a close() from inside a copy, reviewer A's m7, a fatal error, a snapshot welcome, refused values, a close() from
 * inside a copy that finishes); then the host goes on with an honest stack. Every edit must have one account, no
 * rejection may be left unhandled, nothing may escape a timer, and a session that was not closed must commit a new edit.
 * The sweep runs in a plain-Node child process of its own: a loader puts `globalThis.__inj?.("<function>:<line>")` before
 * every statement of those functions (the TypeScript compiler's parser, as `instrument` below). What may fail, and only
 * that (`classOf`): a statement that calls nothing (a store, `try {`, `if (x) {`: no engine runs out of the stack there,
 * so it is no window; the statement model throws there all the same), the call of a listener (10 LIM-182 (1)), and a session left
 * `resyncing` when its `resync` threw on the way (10 LIM-182 (3); every edit still has its account). A run that does not
 * come to rest is ended (`LIVELOCK` statements of the family) and is bad, of the class of the statement that threw: a throw
 * the model puts where nothing is called can leave a mark set (`copying`, between its assignment and the copy's `try`, or
 * at the head of the copy's `finally`), and a closed session's fallback (`afterLeftover`) then queues itself for ever, a
 * copy that cannot begin in each turn. Before the fix: 2 801
 * runs, 328 bad, 86 of them in statements that call something (the put-back `unshift` and the statements before it, the
 * `push` of a flush onto `handed`, `appendAll` into the buffer, the batch taken before `JSON.stringify` looked at it, ...).
 * UC_SWAP_DIR (a directory holding `session.ts`) runs the child on that file instead; UC_MUTANT works in the child.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-session-sweep-p29-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));

const HOOKS = `
// p29 fix: plain-Node loader for the probes. \`@univer-collab/<pkg>\` -> packages/<pkg>/src/index.ts, extensionless relative
// imports -> .ts. UC_SWAP_DIR: session.ts read from that directory. UC_MUTANT: {file,find,replace} or an array of them.
// UC_INJ=1: session.ts instrumented (instrument.mjs): \`globalThis.__inj("<fn>:<line>")\` before every statement of the
// functions named in UC_INJ_FNS (comma list; default: the family of R29P-B3).
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { instrument } from './instrument.mjs';
const root = '__REPO__/';
registerHooks({
    resolve(spec, ctx, next) {
        const m = /^@univer-collab\\/(\\w+)$/.exec(spec);
        if (m) return next(pathToFileURL(\`\${root}packages/\${m[1]}/src/index.ts\`).href, ctx);
        if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.startsWith('file:') && !/\\.[cm]?[jt]s$/.test(spec)) {
            const base = resolve(dirname(fileURLToPath(ctx.parentURL)), spec);
            for (const cand of [\`\${base}.ts\`, \`\${base}/index.ts\`]) if (existsSync(cand)) return next(pathToFileURL(cand).href, ctx);
        }
        return next(spec, ctx);
    },
    load(url, ctx, next) {
        const r = next(url, ctx);
        const path = url.split('?')[0];
        const isSession = path.endsWith('/packages/client/src/session.ts');
        const swap = process.env.UC_SWAP_DIR;
        const mut = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        const specs = mut === null ? [] : (Array.isArray(mut) ? mut : [mut]).filter((s) => path.endsWith(s.file));
        if (!(isSession && (swap || process.env.UC_INJ)) && specs.length === 0) return r;
        let src = isSession && swap ? readFileSync(\`\${swap}/session.ts\`, 'utf8') : typeof r.source === 'string' ? r.source : Buffer.from(r.source).toString('utf8');
        for (const s of specs) {
            if (!src.includes(s.find)) throw new Error(\`mutant: text not found in \${s.file}\`);
            src = src.replace(s.find, s.replace);
        }
        if (isSession && process.env.UC_INJ) src = instrument(src, (process.env.UC_INJ_FNS ?? '').split(',').filter(Boolean));
        return { ...r, source: src };
    },
});
`;

const INSTRUMENT = `
// p29 fix: insert \`globalThis.__inj("<fn>:<line>")\` before every statement of a block inside the named functions of
// session.ts (methods of Session, arrow-function properties of it, top-level functions), nested blocks included.
import { createRequire } from 'node:module';
const ts = createRequire('__REPO__/package.json')('typescript');
export const FAMILY = ['caughtUp', 'ruleFor', 'rearmChains', 'copyHanded', 'takeFlush', 'capturedOf', 'takeOp', 'flushEditor', 'finalFlush', 'unconfirmed', 'repay', 'close', 'closeNow', 'fatal', 'drain', 'emit', 'onWelcome', 'afterLeftover', 'pumpNow', 'onEntry', 'onCheck', 'appendAll', 'shut', 'step', 'halting', 'reportUnreported', 'uncopied', 'batchOf'];
export function instrument(src, fns) {
    const want = new Set(fns.length ? fns : FAMILY);
    const sf = ts.createSourceFile('session.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const at = [];
    const visitBlocks = (node, fn) => {
        const stmts = ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node) ? node.statements : null;
        if (stmts) for (const s of stmts) {
            const pos = s.getStart(sf);
            const lc = sf.getLineAndCharacterOfPosition(pos);
            const text = s.getText(sf).split('\\n')[0].trim().slice(0, 90);
            at.push({ pos, id: \`\${fn}:\${lc.line + 1}\`, text });
        }
        ts.forEachChild(node, (c) => visitBlocks(c, fn));
    };
    const visit = (node) => {
        let name = null;
        let body = null;
        if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isGetAccessor(node)) && node.name && node.body) {
            name = node.name.getText(sf);
            body = node.body;
        } else if (ts.isPropertyDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) {
            name = node.name.getText(sf);
            body = node.initializer.body;
        }
        if (name !== null && want.has(name) && body) {
            visitBlocks(body, name);
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    // two statements on one line: tell them apart
    const seen = new Map();
    for (const a of at) {
        const n = seen.get(a.id) ?? 0;
        seen.set(a.id, n + 1);
        if (n > 0) a.id = \`\${a.id}.\${n}\`;
    }
    globalThis.__injText = Object.fromEntries(at.map((a) => [a.id, a.text]));
    at.sort((x, y) => y.pos - x.pos);
    let out = src;
    for (const a of at) out = \`\${out.slice(0, a.pos)}globalThis.__inj?.(\${JSON.stringify(a.id)}); \${out.slice(a.pos)}\`;
    return out;
}
`;

const WORLD = `
// p29 fix, item 1 (R29P-B3 family): small worlds for the statement-injection sweep. Real Hub, Net, FakeClock; a host
// editor (ModelEditor) whose next flush can be shaped. Every scenario returns what INV-10 needs.
import type { Op } from '__REPO__/packages/ot/src/index.ts';
import type { Entry } from '__REPO__/packages/protocol/src/index.ts';
import { Hub, MemoryStorage } from '__REPO__/packages/server/src/index.ts';
import { ModelEditor, Session, type Lost } from '__REPO__/packages/client/src/index.ts';
import { checkAccounting } from '__REPO__/packages/testkit/src/check.ts';
import { FakeClock, Net } from '__REPO__/packages/testkit/src/net.ts';
import { genBook } from '__REPO__/packages/testkit/src/gen.ts';
import { seeded } from '__REPO__/packages/testkit/src/rng.ts';

export const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
export const cell = (m: string, row: number, col: number): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
export const overflow = (): RangeError => new RangeError('Maximum call stack size exceeded');

class Store extends MemoryStorage {
    readonly log: Entry[] = [];
    override async append(unit: string, entry: Entry): Promise<void> {
        await super.append(unit, entry);
        this.log.push(JSON.parse(JSON.stringify(entry)) as Entry);
    }
}

export class Host extends ModelEditor {
    /** shapes the next flush (final or not, as \`finalToo\` says) */
    shape: ((ops: Op[]) => unknown) | null = null;
    finalToo = false;
    override flush(final?: boolean): Op[] {
        const ops = super.flush(final);
        const s = this.shape;
        if (s === null || (final && !this.finalToo)) return ops;
        this.shape = null;
        return s(ops) as Op[];
    }
}

export type Clockish = { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };

export class World {
    clock = new FakeClock();
    store = new Store();
    hub: Hub;
    net: Net;
    editor = new Host(initial);
    session: Session;
    marks = new Map<string, string>();
    reports: Lost[] = [];
    events: string[] = [];
    clockHook: Partial<Clockish> = {};
    constructor(opts: { writers?: boolean } = {}) {
        this.hub = new Hub({ storage: this.store, create: () => initial, now: () => this.clock.t, anonymousWriters: opts.writers ?? true });
        this.net = new Net(this.hub);
        const c = this.clock;
        const clock: Clockish = {
            now: () => (this.clockHook.now ? this.clockHook.now() : c.now()),
            setTimeout: (fn, ms) => (this.clockHook.setTimeout ? this.clockHook.setTimeout(fn, ms) : c.setTimeout(fn, ms)),
            clearTimeout: (h) => (this.clockHook.clearTimeout ? this.clockHook.clearTimeout(h) : c.clearTimeout(h)),
        };
        this.session = new Session({ unit: 'doc', editor: this.editor, connect: this.net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 });
        this.session.on('stopped', (i) => {
            this.reports.push(i);
            this.events.push(\`stopped:\${i.code}\`);
        });
        this.session.on('resync', (i) => {
            this.reports.push(i);
            this.events.push(\`resync:\${i.reason}\`);
        });
    }
    edit(m: string, row: number): void {
        const why = this.editor.local(cell(m, row % 6, Math.floor(row / 6) % 3));
        if (why) throw new Error(\`edit refused: \${why}\`);
        this.marks.set(m, 'A');
    }
    async run(n: number, ms = 1000): Promise<void> {
        for (let i = 0; i < n; i++) {
            await this.net.settle();
            this.clock.advance(ms);
        }
        await this.net.settle();
    }
    /** a timer callback / host call that throws is the host's: kept out of the runner */
    safe(f: () => unknown): void {
        try {
            f();
        } catch {
            /* the host's */
        }
    }
    async closeAll(): Promise<void> {
        for (let i = 0; i < 6; i++) {
            try {
                this.reports.push(this.session.close());
                break;
            } catch {
                /* again */
            }
        }
        await this.net.settle();
        await this.hub.close();
    }
    accounting(): string | null {
        return checkAccounting(this.marks, this.store.log, this.reports);
    }
}
`;

const SWEEP = `
// p29 fix, item 1 (R29P-B3 family): every statement of the session's functions that take what it owes and give it back
// (instrument.mjs puts \`globalThis.__inj("<fn>:<line>")\` before each) throws the stack's RangeError once, at its n-th
// run inside the scenario's window (n = 1..NMAX); then the host goes on with an honest stack (the network settles, the
// heartbeat runs, close() until it returns). Checked: every edit one account (08 INV-10), no rejection nobody handled,
// no exception out of a timer, and a session that was not closed still commits a new edit.
//   node --experimental-transform-types --no-warnings --import ./hooks.mjs sweep.ts <scenario|all> [NMAX]
// env UC_INJ=1 (required), UC_SWAP_DIR (old session.ts), UC_INJ_ONLY=<id> (one point).
import { World, cell, overflow } from './world.ts';

type Inj = { target: string | null; nth: number; seen: Map<string, number>; fired: boolean; armed: boolean; calls: number; storm: boolean };
const inj: Inj = { target: null, nth: 0, seen: new Map(), fired: false, armed: false, calls: 0, storm: false };
// a run that does not come to rest (a chain of turns that queues itself again behind a mark the model's throw left set
// where nothing is called: "no call" in the test) is ended: from its LIVELOCK-th statement of the family on, every one
// throws, and the run is bad ("livelock"), of the class of the statement that threw first
const LIVELOCK = 400_000;
(globalThis as { __inj?: (id: string) => void }).__inj = (id: string) => {
    if (++inj.calls > LIVELOCK) {
        inj.storm = true;
        throw overflow();
    }
    if (!inj.armed) return;
    const n = (inj.seen.get(id) ?? 0) + 1;
    inj.seen.set(id, n);
    if (!inj.fired && id === inj.target && n === inj.nth) {
        inj.fired = true;
        throw overflow();
    }
};
let unhandled = 0;
process.on('unhandledRejection', () => {
    unhandled++;
});
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

type Scenario = { name: string; writers?: boolean; prepare?: (w: World) => Promise<void>; trigger: (w: World) => Promise<void>; closes?: boolean };

const toJSONOnce = (op: unknown, f: () => unknown): unknown => {
    let once = true;
    return { toJSON: () => (once ? ((once = false), f()) : op) };
};

const S: Scenario[] = [
    {
        // REQ-C85: a copy put back (the second element runs out of stack once), the host's pump()
        name: 'putback',
        trigger: async (w) => {
            w.edit('m1_c1', 1);
            w.edit('m1_c2', 2);
            w.edit('m1_c3', 3);
            w.editor.shape = (ops) => ops.map((op, i) => (i === 1 ? toJSONOnce(op, () => { throw overflow(); }) : op));
            w.safe(() => w.session.pump());
        },
    },
    {
        // REQ-C69 point 3, REQ-C85: a failure whose \`captured\` copy is put back (marks), then the reload
        name: 'captured',
        trigger: async (w) => {
            w.edit('m2_c1', 1);
            w.edit('m2_c2', 2);
            w.edit('m2_c3', 3);
            w.editor.shape = (ops) => {
                const e = new Error('the editor failed') as Error & { captured: unknown };
                e.captured = ops.map((op, i) => (i === 1 ? toJSONOnce(op, () => { throw overflow(); }) : op));
                throw e;
            };
            w.safe(() => w.session.pump());
        },
    },
    {
        // REQ-C103: a close() from inside the copy, then the copy runs out (leftover reported at the end of the step)
        name: 'leftover',
        closes: true,
        trigger: async (w) => {
            w.edit('m3_c1', 1);
            w.edit('m3_c2', 2);
            w.edit('m3_c3', 3);
            w.editor.shape = (ops) =>
                ops.map((op, i) =>
                    i === 1
                        ? toJSONOnce(op, () => {
                              w.safe(() => w.reports.push(w.session.close()));
                              throw overflow();
                          })
                        : op
                );
            w.safe(() => w.session.pump());
        },
    },
    {
        // REQ-C108 (A's m7, t = 2): the inner close() throws (clearTimeout, twice), owing the queues; op1 runs out twice
        name: 'owedlost',
        closes: true,
        trigger: async (w) => {
            w.edit('m4_c3', 4);
            await w.net.cut(w.net.live('A')[0]!);
            w.safe(() => w.session.pump());
            let armed = 0;
            w.clockHook.clearTimeout = (h) => {
                if (armed > 0) {
                    armed--;
                    throw overflow();
                }
                w.clock.clearTimeout(h as number);
            };
            let calls0 = 0;
            let ran = 0;
            w.edit('m4_c1', 1);
            w.edit('m4_c2', 2);
            w.editor.shape = (ops) => [
                {
                    toJSON: () => {
                        if (calls0++ === 0) {
                            armed = 2;
                            w.safe(() => w.reports.push(w.session.close()));
                        }
                        return ops[0];
                    },
                },
                { toJSON: () => (ran++ < 2 ? (() => { throw overflow(); })() : ops[1]) },
                ...ops.slice(2),
            ];
            w.safe(() => w.session.pump());
        },
    },
    {
        // REQ-C85 (R18P-B1): a fatal error with edits unconfirmed (owed until the first listener of \`stopped\`)
        name: 'fatal',
        closes: true,
        trigger: async (w) => {
            w.edit('m5_c1', 1);
            await w.net.cut(w.net.live('A')[0]!);
            w.safe(() => w.session.pump());
            w.clock.advance(100_000);
            await w.net.settle();
            w.edit('m5_c2', 2);
            const link = w.net.live('A')[0];
            w.edit('m5_c3', 3);
            w.safe(() => w.session.pump());
            if (link) w.safe(() => link.handlers.message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'no', fatal: true })));
        },
    },
    {
        // REQ-C51, REQ-C85 (R18P-B1): a snapshot welcome reports what it took (\`untold\` until the first listener of \`resync\`)
        name: 'untold',
        closes: true,
        writers: false,
        trigger: async (w) => {
            w.edit('m6_c1', 1);
            w.edit('m6_c2', 2);
            w.safe(() => w.session.pump());
        },
    },
    {
        // 05 REQ-P60: what a flush hands over that is refused (a rejected promise), and a copy cut short with one
        name: 'refused',
        trigger: async (w) => {
            w.edit('m7_c1', 1);
            w.edit('m7_c2', 2);
            w.editor.shape = (ops) => [ops[0], Promise.reject(new Error('refused element')), toJSONOnce(ops[1], () => { throw overflow(); }), ...ops.slice(2)];
            w.safe(() => w.session.pump());
            await w.run(2, 30_000);
            w.editor.shape = () => Promise.reject(new Error('refused flush'));
            w.safe(() => w.session.pump());
        },
    },
    {
        // REQ-C58: a close() from inside a copy that finishes (reported in \`stopped\`, CLOSED)
        name: 'stopcopy',
        closes: true,
        trigger: async (w) => {
            w.edit('m8_c1', 1);
            w.edit('m8_c2', 2);
            w.editor.shape = (ops) => [ops[0], toJSONOnce(ops[1], () => (w.safe(() => w.reports.push(w.session.close())), ops[1])), ...ops.slice(2)];
            w.safe(() => w.session.pump());
        },
    },
];

async function once(s: Scenario, target: string | null, nth: number): Promise<{ bad: string | null; seen: Map<string, number>; fired: boolean }> {
    inj.calls = 0;
    inj.storm = false;
    // once a run was ended (LIVELOCK), what the runner does next may throw: that is the end of it, no fault of the runner's
    const ended = (e: unknown): void => {
        if (!inj.storm) throw e;
    };
    const w = new World({ writers: s.writers });
    w.session.start();
    await w.run(4);
    if (s.prepare) await s.prepare(w);
    inj.target = target;
    inj.nth = nth;
    inj.seen = new Map();
    inj.fired = false;
    unhandled = 0;
    let escaped = 0;
    inj.armed = true;
    try {
        await s.trigger(w);
        for (let i = 0; i < 10; i++) {
            await w.net.settle();
            try {
                w.clock.advance(30_000);
            } catch {
                escaped++;
            }
        }
        await w.net.settle();
    } catch (e) {
        ended(e);
    } finally {
        inj.armed = false;
    }
    if (process.env.UC_INJ_DEBUG && target !== null) {
        const q = w.session as unknown as Record<string, unknown>;
        console.log('AFTER-RECOVERY', JSON.stringify({ phase: w.session.phase, inflight: q.inflight ? (q.inflight as { seq: number }).seq : null, buffer: (q.buffer as unknown[]).length, hellos: q.hellos, needSnapshot: q.needSnapshot, opened: q.opened, stepping: q.stepping, queued: (q.queued as unknown[]).length, loaded: q.loaded, events: w.events, t: w.clock.t }));
    }
    // liveness: a session that was not closed commits a new edit
    let stuck: string | null = null;
    if (w.session.phase !== 'closed' && !s.closes && !inj.storm) try {
        // the scenario's shaped flush, if no flush took it yet (\`schedule\` never pumps), is the scenario's: not this edit's
        w.editor.shape = null;
        w.safe(() => w.session.pump());
        await w.net.settle();
        w.edit('m99_c9', 9);
        w.safe(() => w.session.pump());
        for (let i = 0; i < 4; i++) {
            await w.net.settle();
            w.clock.advance(30_000);
        }
        await w.net.settle();
        if (!JSON.stringify(w.store.log).includes('m99_c9')) stuck = \`not committed: a new edit (phase \${w.session.phase})\`;
    } catch (e) {
        ended(e);
    }
    await w.closeAll().catch(ended);
    await turn();
    await turn();
    const acc = w.accounting();
    if (process.env.UC_INJ_DEBUG && target !== null) {
        const ses = w.session as unknown as { handed: unknown[]; buffer: unknown[]; owed: unknown; unreported?: unknown[] };
        console.log('DEBUG', target, nth, JSON.stringify({ events: w.events, reports: w.reports.map((r) => JSON.stringify(r).match(/m\\d+_c\\d+/g)), handed: ses.handed.length, owed: ses.owed === null ? null : typeof ses.owed, unreported: ses.unreported?.length, log: w.store.log.map((e) => JSON.stringify(e.ops).match(/m\\d+_c\\d+/g)), phase: w.session.phase }));
    }
    const bad = [inj.storm ? 'livelock: the run did not come to rest' : null, acc, stuck, unhandled ? \`unhandled rejections \${unhandled}\` : null, escaped ? \`escaped \${escaped}\` : null].filter(Boolean).join('; ') || null;
    return { bad, seen: inj.seen, fired: inj.fired };
}

const which = process.argv[2] ?? 'all';
const NMAX = Number(process.argv[3] ?? 3);
const only = process.env.UC_INJ_ONLY;
let total = 0;
let bads = 0;
const summary: { total: number; controls: string[]; bad: { scenario: string; fn: string; text: string; why: string }[]; seen: string[] } = { total: 0, controls: [], bad: [], seen: [] };
const textOf = (id: string): string => (globalThis as { __injText?: Record<string, string> }).__injText?.[id] ?? '';
for (const s of S) {
    if (which !== 'all' && which !== s.name) continue;
    const dry = await once(s, null, 0);
    if (dry.bad) console.log(\`\${s.name}: CONTROL BAD \${dry.bad}\`);
    if (dry.bad) summary.controls.push(\`\${s.name}: \${dry.bad}\`);
    for (const id of dry.seen.keys()) summary.seen.push(\`\${id.split(':')[0]}: \${textOf(id)}\`);
    if (process.env.UC_INJ_LIST) console.log(\`\${s.name} seen: \${[...dry.seen].map(([k, v]) => \`\${k}x\${v}\`).join(" ")}\`);
    const byFn = new Map<string, { runs: number; bad: number; ids: string[] }>();
    for (const [id, c] of dry.seen) {
        if (only && id !== only) continue;
        for (let n = 1; n <= Math.min(c, NMAX); n++) {
            const r = await once(s, id, n);
            total++;
            const fn = id.split(':')[0]!;
            const e = byFn.get(fn) ?? { runs: 0, bad: 0, ids: [] };
            e.runs++;
            if (r.bad) {
                e.bad++;
                bads++;
                e.ids.push(\`\${id}#\${n}\`);
                console.log(\`\${s.name} \${id}#\${n}: \${r.bad} || \${textOf(id)}\`);
                summary.bad.push({ scenario: s.name, fn, text: textOf(id), why: r.bad });
            }
            byFn.set(fn, e);
        }
    }
    console.log(\`\${s.name}: points \${dry.seen.size}, \` + [...byFn].map(([fn, e]) => \`\${fn} \${e.bad}/\${e.runs}\`).join(', '));
}
console.log(\`total runs \${total}, bad \${bads}\`);
summary.total = total;
if (process.env.UC_INJ_JSON) console.log(\`SUMMARY \${JSON.stringify(summary)}\`);
`;

for (const [name, text] of [['hooks.mjs', HOOKS], ['instrument.mjs', INSTRUMENT], ['world.ts', WORLD], ['sweep.ts', SWEEP]] as const) writeFileSync(join(dir, name), text.replaceAll('__REPO__/', repo));

type Bad = { scenario: string; fn: string; text: string; why: string };
type Summary = { total: number; controls: string[]; bad: Bad[]; seen: string[] };

/** what may fail, and why (see the header); anything else is a statement of the family that loses or stalls */
function classOf(b: Bad): 'no call' | 'listener' | 'resyncing' | 'family' {
    if (b.fn === 'emit' && b.text.startsWith('return (fn as')) return 'listener';
    if (b.why.startsWith('not committed') && b.why.includes('phase resyncing') && b.fn === 'emit') return 'resyncing';
    // a name or a closing bracket before `(` that is no keyword (`if (`, `for (`, `while (` call nothing), `new`, a spread,
    // a for-of (the iterator's `next`), a template (its parts' `toString`)
    if (!/(?<![\w$])(?!(?:if|for|while|switch|catch|return|typeof|function)\b)[A-Za-z_$][\w$]*\s*\(|[\])]\s*\(|\bnew\b|\.\.\.|\bfor\s*\(\s*const\b.*\bof\b|`/.test(b.text)) return 'no call';
    return 'family';
}

const sweep = () =>
    new Promise<{ code: number; summary: Summary | null; err: string }>((resolve) => {
        execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'sweep.ts'), 'all', '3'], { timeout: 600_000, maxBuffer: 1 << 26, env: { ...process.env, UC_INJ: '1', UC_INJ_JSON: '1' } }, (e, out, err) => {
            const line = String(out).split('\n').find((l) => l.startsWith('SUMMARY '));
            let summary: Summary | null = null;
            try {
                summary = line ? (JSON.parse(line.slice('SUMMARY '.length)) as Summary) : null;
            } catch {
                // none
            }
            resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, summary, err: String(err).slice(0, 2000) });
        });
    });

describe('R29P-B3 family / 07 REQ-C109, 08 INV-10: every statement of the functions that take what the session owes throws once', () => {
    it('no edit without its account, no rejection unhandled, no session stalled, but where a statement calls nothing, a listener is called (LIM-182 (1)) or a resync threw on the way (LIM-182 (3))', async () => {
        const r = await sweep();
        expect(r.summary, r.err).not.toBeNull();
        const s = r.summary!;
        expect(s.controls, 'the scenarios without a throw').toEqual([]);
        expect(s.total, 'runs').toBeGreaterThan(2500);
        const by: Record<string, number> = {};
        for (const b of s.bad) by[classOf(b)] = (by[classOf(b)] ?? 0) + 1;
        const livelocks = s.bad.filter((b) => b.why.startsWith('livelock')).length;
        console.log(`R29P-B3 family sweep: ${s.total} runs, ${s.bad.length} bad ${JSON.stringify(by)}, of them ended (livelock) ${livelocks}`);
        expect(s.bad.filter((b) => classOf(b) === 'family')).toEqual([]);
        // the moves themselves were reached (a sweep that misses them proves nothing)
        for (const must of [
            'flushEditor: arrayPush.call(this.handed, attempt(() => this.editor.flush(final)));',
            'copyHanded: for (let i = 0; i < got.ops.length; i++) arrayPush.call(to, got.ops[i]);',
            'copyHanded: arraySplice.call(this.handed, at, 1);',
            'drain: arrayShift.call(this.refused);',
            'repay: this.owed = this.unconfirmed();',
        ])
            expect(s.seen, must).toContain(must);
        expect(s.seen.some((x) => x.startsWith('pumpNow: this.inflight = { ops: arraySplice.call(this.buffer, 0, batch.n)')), 'the batch taken').toBe(true);
    }, 600_000);
});
