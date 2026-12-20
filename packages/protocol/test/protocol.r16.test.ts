/**
 * Round 16 of the protocol review, the protocol package (record .review-scratch/r16-protocol-fix/record-b.md, then the
 * round's triage record):
 * - R16P-B4 (reviewer B's G08) and 05 REQ-P66: `readText`, the second reading of REQ-P58 point 3, reads at most
 *   MAX_FRAME_DEPTH levels of objects and arrays, as `nestsDeeperThan` counts them. In a child process of its own (LIM-46's
 *   defect poisons the process), at every depth from 1 to 140, in objects, in arrays and in both, and at 5 000 and
 *   100 000 levels: what `parseWritten` takes is exactly what `nestsDeeperThan` does not call too deep, and what it refuses
 *   it refuses for its depth. Before, a text 128 levels deep was refused (a string or a number one level below its
 *   deepest object counted as one more level): a frame of that depth that the engine misread was refused by
 *   `parseClientMessage` as not written by JSON.stringify, though it passed the depth check. And `parseWritten` never
 *   throws, whatever the depth: a text 20 000 levels deep with an escape ran the stack out in its JSON.stringify, which
 *   threw out of it.
 * - Mutation survivors P88 and P95 (scripts/mutants.ts): what `shownValue` lists and what `nestsDeeperThan` answers when
 *   its budget is spent.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { nestsDeeperThan, parseWritten, shownValue, SHOWN_VISITS, valuesMoreThan } from '../src/index';

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-protocol-r16-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The child: LIM-46's shape first (the host's own JSON.parse of a key that is a backslash), then texts whose innermost
 * object has an escaped key the engine misreads, wrapped in objects, arrays, or both, `depth` levels in all. With
 * UC_SWAP_DIR holding `protocol.ts`, that file instead of the package (the old code).
 */
const CHILD = `
import { existsSync } from 'node:fs';
const swap = process.env.UC_SWAP_DIR;
const P = await import(swap && existsSync(swap + '/protocol.ts') ? swap + '/protocol.ts' : ${JSON.stringify(`${repo}packages/protocol/src/index.ts`)});
// a first key no other object of the process starts with (the old code's module made other objects that start with "a",
// and the engine then read every text right)
const host = JSON.parse('{"zq":0,"\\\\\\\\":0}');
if (Object.keys(host).join() !== 'zq,\\\\') throw new Error('not poisoned as expected');
const MAX = P.LIMITS.MAX_FRAME_DEPTH;
const INNER = '{"zq":0,"\\\\n":[1,"x",null]}';
const wraps = {
    objects: (t: string) => '{"k":' + t + '}',
    arrays: (t: string) => '[' + t + ']',
    both: (t: string, i: number) => (i % 2 ? '[0,' + t + ']' : '{"k":' + t + ',"z":1}'),
};
const rows: { shape: string; depth: number; misread: boolean | null; deep: boolean; accepted: boolean; same: boolean; fault: string | null }[] = [];
const texts: [string, number, string][] = [];
for (const [shape, wrap] of Object.entries(wraps)) {
    let text = INNER;
    // INNER is two levels (an object and the array in it); each wrap one more
    for (let depth = 2; depth <= 140; depth++) {
        texts.push([shape, depth, text]);
        text = wrap(text, depth);
    }
}
for (const depth of [5000, 100000]) {
    let text = INNER;
    for (let i = 2; i < depth; i++) text = '[' + text + ']';
    texts.push(['arrays', depth, text]);
}
for (const [shape, depth, text] of texts) {
    const read = JSON.parse(text);
    // null: JSON.stringify cannot write what was read (the stack runs out: 100 000 levels)
    let misread: boolean | null = null;
    try {
        misread = JSON.stringify(read) !== text;
    } catch {}
    const deep = P.nestsDeeperThan(read, MAX);
    let r: { value: unknown } | { fault: string };
    try {
        r = P.parseWritten(text);
    } catch (e) {
        r = { fault: 'THREW ' + String(e) };
    }
    const accepted = 'value' in r;
    let same = false;
    try {
        same = accepted && JSON.stringify(r.value) === text;
    } catch {}
    rows.push({ shape, depth, misread, deep, accepted, same, fault: accepted ? null : r.fault });
}
// a frame (a presence state's frame: the type and the state are two of the levels) that passes the depth check is not refused
// as unwritten: it is read again and is too deep a state (REQ-C80), or taken
const frames: { depth: number; error: string | null; deep: boolean }[] = [];
for (let depth = 120; depth <= 131; depth++) {
    // the frame is one level, its state depth - 1
    let state = '{"zq":0,"\\\\n":1}';
    for (let i = 2; i < depth; i++) state = '{"k":' + state + '}';
    const frame = '{"type":"presence","state":' + state + '}';
    const deep = P.nestsDeeperThan(JSON.parse(frame), MAX);
    const m = P.parseClientMessage(frame, 1 << 22);
    frames.push({ depth, error: m.ok ? null : m.error, deep });
}
// the host's object is used to the end: once it is collected, its shape may go with it, and the engine reads right again
console.log(JSON.stringify({ MAX, rows, frames, host: Object.keys(host).length }));
process.exit(0);
`;
const HOOKS = `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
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
    // UC_MUTANT, as the vitest plugin applies it
    load(url, ctx, next) {
        const r = next(url, ctx);
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (!m || !url.endsWith(m.file)) return r;
        const code = String(r.source);
        if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
        return { ...r, source: code.replace(m.find, m.replace) };
    },
});
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.ts'), CHILD);

type Row = { shape: string; depth: number; misread: boolean | null; deep: boolean; accepted: boolean; same: boolean; fault: string | null };

describe('R16P-B4 (G08) / 05 REQ-P66, REQ-P58: the second reading counts levels as the depth check does', () => {
    it('in a process where something built LIM-46\'s shape: taken exactly when not too deep, as written; refused for its depth', async () => {
        const out = await new Promise<string>((resolve, reject) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--stack-size=984', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts')], { timeout: 300_000, maxBuffer: 1 << 26 }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr).slice(0, 600))) : resolve(String(stdout))));
        });
        const r = JSON.parse(out.trim().split('\n').at(-1)!) as { MAX: number; rows: Row[]; frames: { depth: number; error: string | null; deep: boolean }[]; host: number };
        expect(r.MAX).toBe(128);
        expect(r.host).toBe(2);
        expect(r.rows).toHaveLength(3 * 139 + 2);
        // the engine misread every one of them, so each was read by readText; but the deepest, which JSON.stringify cannot
        // write (the stack runs out), and which parseWritten refuses for that, without throwing (it threw before)
        expect.soft(r.rows.filter((x) => x.misread !== true).map((x) => [x.shape, x.depth, x.misread, x.fault])).toEqual([
            ['arrays', 100000, null, 'is not read back as written (Maximum call stack size exceeded)'],
        ]);
        const wrong: string[] = [];
        for (const x of r.rows.filter((y) => y.misread)) {
            const at = `${x.shape} ${x.depth}`;
            if (x.deep !== x.depth > r.MAX) wrong.push(`${at}: nestsDeeperThan ${x.deep}`);
            if (x.accepted === x.deep) wrong.push(`${at}: ${x.accepted ? 'taken' : `refused (${x.fault})`} though ${x.deep ? '' : 'not '}too deep`);
            if (x.accepted && !x.same) wrong.push(`${at}: taken, not as written`);
            if (!x.accepted && x.fault !== `is not read back as written (nested deeper than ${r.MAX} levels)`) wrong.push(`${at}: refused: ${x.fault}`);
        }
        expect.soft(wrong).toEqual([]);
        // the frames: every one that passes the depth check is read (a state of more than MAX_PRESENCE_DEPTH levels is
        // refused as too deep, REQ-C80), every deeper one is refused as nested too deeply; none as not written by JSON.stringify
        expect.soft(r.frames.map((f) => [f.depth, f.deep, f.error])).toEqual([
            ...[120, 121, 122, 123, 124, 125, 126].map((d) => [d, false, null]),
            ...[127, 128].map((d) => [d, false, 'presence: too deep']),
            ...[129, 130, 131].map((d) => [d, true, 'frame is nested too deeply']),
        ]);
    }, 300_000);
});

describe('05 REQ-P66: parseWritten never throws, whatever the depth (in this process, nothing misread)', () => {
    it('a text 100 000 levels deep with an escape is refused with the reason; without an escape it is read as JSON.parse reads it', () => {
        let text = '[1,"\\n"]';
        for (let i = 1; i < 100_000; i++) text = `[${text}]`;
        let r: ReturnType<typeof parseWritten> | string;
        try {
            r = parseWritten(text);
        } catch (e) {
            r = `threw ${String(e)}`;
        }
        // round 19 (R19P-B1): the fault carries what was caught, so that the session's copy can tell a RangeError
        expect(r).toEqual({ fault: 'is not read back as written (Maximum call stack size exceeded)', error: expect.any(RangeError) });
        // without an escape nothing is written back (REQ-P58 point 2): what JSON.parse read is taken, deep as it is (the
        // callers check the depth of what they read)
        expect('value' in parseWritten(text.replace('"\\n"', '2'))).toBe(true);
    });
});

/** the least thread CPU of three runs, in ms */
const cpuMs = (f: () => unknown): number => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
        const u0 = process.threadCpuUsage();
        f();
        const u = process.threadCpuUsage(u0);
        best = Math.min(best, (u.user + u.system) / 1000);
    }
    return best;
};

describe('mutation survivors P88 and P95 (scripts/mutants.ts)', () => {
    it('P88 / 05 REQ-P61: an object of 10^5 named keys costs shownValue one listing of them, not a copy of every member', () => {
        const many: Record<string, number> = {};
        for (let i = 0; i < 100_000; i++) many[`k${i}`] = i;
        const listing = cpuMs(() => Object.keys(many));
        expect(shownValue(many)).toBe('an object');
        // with the keys not counted, every member was copied before the visits ran out: 3.5 times the listing (35.3 ms
        // against 9.9; 623 ms against 169 at 10^6)
        expect(cpuMs(() => shownValue(many))).toBeLessThan(2 * listing + 5);
        expect(cpuMs(() => shownValue([many, many]))).toBeLessThan(2 * listing + 5);
        expect(SHOWN_VISITS).toBe(1000);
    });

    it('P95 / 05 REQ-P63: past its budget nestsDeeperThan answers no; a budget of 0 looks at nothing', () => {
        // with a budget of at least 1 the walk never pushes more than the budget leaves room for, so the budget is reached
        // only by a budget below 1; the rule ("at most `most` values looked at, then no") holds there too
        const deep = { a: { b: { c: 1 } } };
        expect(nestsDeeperThan(deep, 1, 0)).toBe(false);
        expect(nestsDeeperThan(deep, 1, 0.5)).toBe(false);
        expect(nestsDeeperThan(deep, 1)).toBe(true);
        expect(nestsDeeperThan(deep, 1, 2)).toBe(true);
        // the push bound: a value wider than the budget is looked at up to the budget and answered by what was looked at (the
        // walk takes the last member first): the deep member before the wide one is not reached
        expect(nestsDeeperThan({ a: new Array(5000).fill(0), b: { c: { d: 1 } } }, 2, 100)).toBe(true);
        expect(nestsDeeperThan({ b: { c: { d: 1 } }, a: new Array(5000).fill(0) }, 2, 100)).toBe(false);
    });
});

describe('R16P-B3 / 05 REQ-P65: the presence checks on kinds of objects they do not list', () => {
    it('a typed array counts its elements (read from its length), is not walked into, and a String object is one value', () => {
        // the state, the typed array, and its elements: JSON.stringify writes {"v":{"0":0,…}}
        expect(valuesMoreThan({ v: new Uint8Array(10) }, 12)).toBe(false);
        expect(valuesMoreThan({ v: new Uint8Array(10) }, 11)).toBe(true);
        expect(valuesMoreThan({ v: Buffer.alloc(10) }, 11)).toBe(true);
        expect(valuesMoreThan({ v: new BigInt64Array(2e7) }, 5000)).toBe(true);
        expect(valuesMoreThan({ v: new String('x'.repeat(2e7)) }, 2)).toBe(false);
        expect(valuesMoreThan({ v: new DataView(new ArrayBuffer(2e7)) }, 2)).toBe(false);
        // a typed array is numbers one level below it, never deeper
        expect(nestsDeeperThan({ v: new Uint8Array(2e7) }, 2)).toBe(false);
        expect(nestsDeeperThan({ a: { v: new Uint8Array(4) } }, 2)).toBe(true);
        expect(nestsDeeperThan({ v: new String('x'.repeat(2e7)) }, 1)).toBe(false);
        const wide = { a: [new Float64Array(2e7), new String('y'.repeat(2e7))] };
        expect(cpuMs(() => valuesMoreThan(wide, 5000))).toBeLessThan(5);
        expect(cpuMs(() => nestsDeeperThan(wide, 125, 5001))).toBeLessThan(5);
    });
});
