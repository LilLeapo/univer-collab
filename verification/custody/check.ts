/**
 * The custody check (see .claude/skills/verify-session-custody/SKILL.md): for each world, run it once with no fault and record
 * which probes of session.ts ran inside the window; then run it again once per chosen probe execution, with that one probe
 * throwing the stack's RangeError, and check 08 INV-10 at the end. The choice: every execution, or the first `--per` executions of
 * each statement (default 4). Exit 0: no world lost, duplicated or double-reported an edit; exit 1: counterexamples printed.
 *
 * Run through run.mjs (it sets the loader and a watchdog): node verification/custody/run.mjs [--worlds a,b] [--per N | --all] [--stack] [--plain] [--json]
 * The fault points armed: by default the host's calls and the session's calls through live built-ins (register.mjs says why);
 * `--stack` adds the session's own calls, function entries and property accesses (the real stack running out, over-approximated).
 */
import { readFileSync } from 'node:fs';
import { WORLDS, probes, world } from './worlds.ts';

/** findings already reported (findings.json): a failure at one of these statements is marked with its id, any other is new */
const known = JSON.parse(readFileSync(new URL('./findings.json', import.meta.url), 'utf8')) as { id: string; fn: string; text: string; status: string }[];
const knownAt = (id: number): string | null => {
    const p = probes.table[id];
    return p ? (known.find((k) => k.status === 'open' && p.fn === k.fn && p.text.startsWith(k.text))?.id ?? null) : null;
};

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const all = args.includes('--all');
const per = Number(opt('--per') ?? 4);
const chosen = (opt('--worlds') ?? WORLDS.join(',')).split(',');
const json = args.includes('--json');
if (args.includes('--stack') || args.includes('--plain')) for (const k of ['call', 'entry', 'access']) probes.kinds.add(k);
if (args.includes('--plain')) probes.kinds.add('local');

// a promise of the session's that rejected and nobody handled (a microtask the session queued, REQ-C103 point 2) escaped too:
// counted, not left to stop the process
let rejected = 0;
process.on('unhandledRejection', () => {
    rejected++;
});
const turn = () => new Promise<void>((r) => setImmediate(r));
const escapedAt: { world: string; at: number; probe: number }[] = [];

type Failure = { world: string; at: number; probe: number; verdict: string; hostThrew: number; escaped: number };
const failures: Failure[] = [];
let runs = 0;
let statements = 0;
let escapes = 0;
const t0 = process.cpuUsage();

for (const name of chosen) {
    // the trace without a fault, twice: the worlds must be deterministic for an index to name the same execution
    probes.ids = [];
    probes.fireAt = -1;
    const clean = await world(name);
    const trace = probes.ids;
    probes.ids = [];
    await world(name);
    const again = probes.ids;
    probes.ids = null;
    if (trace.length !== again.length || trace.some((x, i) => x !== again[i])) throw new Error(`world ${name} is not deterministic (${trace.length} / ${again.length} probe executions)`);
    if (clean.verdict !== null) {
        failures.push({ world: name, at: -1, probe: -1, verdict: clean.verdict, hostThrew: clean.hostThrew, escaped: clean.escaped });
        continue;
    }
    const seen = new Map<number, number>();
    const picks: number[] = [];
    trace.forEach((id, i) => {
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        if (all || n < per) picks.push(i);
    });
    statements += seen.size;
    for (const at of picks) {
        probes.fireAt = at;
        const before = rejected;
        const o = await world(name);
        await turn();
        runs++;
        o.escaped += rejected - before;
        escapes += o.escaped;
        if (o.escaped > 0) escapedAt.push({ world: name, at, probe: probes.fired });
        if (o.verdict !== null) failures.push({ world: name, at, probe: probes.fired, verdict: o.verdict, hostThrew: o.hostThrew, escaped: o.escaped });
    }
    probes.fireAt = -1;
    if (!json) console.log(`world ${name}: ${trace.length} probe executions in the window, ${seen.size} statements, ${picks.length} faults tried`);
}

const cpu = process.cpuUsage(t0);
const where = (id: number): string => {
    const p = probes.table[id];
    return p ? `session.ts:${p.line} (${p.fn}; ${p.kind}) \`${p.text}\`` : `probe ${id}`;
};
if (json) {
    console.log(JSON.stringify({ runs, statements, escapes, failures: failures.map((f) => ({ ...f, where: f.probe >= 0 ? where(f.probe) : null })) }));
} else {
    // one line per statement that broke INV-10, with its first counterexample
    const byProbe = new Map<string, Failure[]>();
    for (const f of failures) {
        const key = `${f.world}:${f.probe}`;
        byProbe.set(key, [...(byProbe.get(key) ?? []), f]);
    }
    let fresh = 0;
    for (const fs of byProbe.values()) {
        const f = fs[0]!;
        const id = f.probe < 0 ? null : knownAt(f.probe);
        if (id === null) fresh++;
        const tag = id === null ? 'NEW' : `known ${id}`;
        if (f.probe < 0) console.log(`FAIL (${tag}) ${f.world}: without any fault: ${f.verdict}`);
        else console.log(`FAIL (${tag}) ${f.world}: one stack RangeError at ${where(f.probe)} (execution ${f.at}${fs.length > 1 ? `, and ${fs.length - 1} more executions of it` : ''}): ${f.verdict}`);
    }
    const firstEscapes = [...new Map(escapedAt.map((e) => [`${e.world}:${e.probe}`, e])).values()];
    for (const e of firstEscapes) console.log(`ESCAPE ${e.world}: one stack RangeError at ${where(e.probe)} (execution ${e.at}): an exception escaped into a timer, a microtask or the network (07 REQ-C107)`);
    console.log(`${runs} faulted runs over ${statements} statements; ${failures.length} broke INV-10 (${fresh} new statement(s)); ${escapes} exceptions escaped into a timer, a microtask or the network; CPU ${((cpu.user + cpu.system) / 1e6).toFixed(1)} s`);
}
process.exitCode = failures.length ? 1 : 0;
