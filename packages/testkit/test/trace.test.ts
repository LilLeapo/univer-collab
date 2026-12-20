/**
 * Traceability (spec 09 §6, REQ-T4): every numbered requirement of the spec is referred to by a test, or is
 * listed in the exemption table of spec 09 with the reason; and nothing refers to an id the spec does not define.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const ID = /\b(?:REQ-[A-Z]{1,2}\d+[a-z]?|INV-[A-Z]?\d+|T-[A-Z]\d+[a-z]?|T-\d+|LIM-\d+|ASM-\d+|ENG-\d+)\b/g;

function walk(dir: string, keep: (name: string) => boolean, out: string[] = []): string[] {
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name.startsWith('.') || name === '_failures') continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p, keep, out);
        else if (keep(name)) out.push(p);
    }
    return out;
}

const ids = (text: string): string[] => text.match(ID) ?? [];
const rel = (p: string) => relative(ROOT, p);

/** A spec file without its "retired ids" section, and the ids that section lists. */
function splitRetired(text: string): { live: string; retired: string[] } {
    const lines = text.split('\n');
    const live: string[] = [];
    const retired: string[] = [];
    let level = 0;
    for (const line of lines) {
        const h = /^(#+)\s/.exec(line);
        if (h) {
            if (line.includes('已废弃的编号')) level = h[1]!.length;
            else if (level && h[1]!.length <= level) level = 0;
        }
        if (level) retired.push(...ids(line));
        else live.push(line);
    }
    return { live: live.join('\n'), retired };
}

const specFiles = walk(join(ROOT, 'docs/spec'), (n) => /^\d\d-.*\.md$/.test(n)).sort();
const defined = new Map<string, string>();
const retired = new Set<string>();
for (const f of specFiles) {
    const { live, retired: r } = splitRetired(readFileSync(f, 'utf8'));
    for (const id of ids(live)) if (!defined.has(id)) defined.set(id, rel(f));
    for (const id of r) retired.add(id);
}

const testFiles = [
    ...walk(join(ROOT, 'packages'), (n) => n.endsWith('.ts')).filter((f) => /\/test\//.test(f) || /packages\/testkit\/src\//.test(f)),
    ...walk(join(ROOT, 'regressions'), (n) => n.endsWith('.json')),
    join(ROOT, 'scripts/mutants.ts'),
].filter((f) => !f.endsWith('trace.test.ts'));
const tested = new Map<string, string>();
for (const f of testFiles) for (const id of ids(readFileSync(f, 'utf8'))) if (!tested.has(id)) tested.set(id, rel(f));

const sourceFiles = walk(join(ROOT, 'packages'), (n) => n.endsWith('.ts')).filter((f) => /\/src\//.test(f) && !/packages\/testkit\//.test(f));
const mentioned = new Map<string, string>();
for (const f of sourceFiles) for (const id of ids(readFileSync(f, 'utf8'))) if (!mentioned.has(id)) mentioned.set(id, rel(f));

/** the exemption table of spec 09: id -> reason */
function exemptions(): Map<string, string> {
    const text = readFileSync(join(ROOT, 'docs/spec/09-test-strategy.md'), 'utf8');
    const a = text.indexOf('<!-- trace-exempt:begin -->');
    const b = text.indexOf('<!-- trace-exempt:end -->');
    const out = new Map<string, string>();
    if (a < 0 || b < a) return out;
    for (const line of text.slice(a, b).split('\n')) {
        const cells = line.split('|').map((c) => c.trim());
        if (cells.length < 4) continue;
        for (const id of ids(cells[1]!)) out.set(id, cells[2]!);
    }
    return out;
}

describe('traceability', () => {
    const exempt = exemptions();

    it('the scan finds the spec, the tests and a plausible number of ids', () => {
        expect(specFiles.length).toBeGreaterThanOrEqual(11);
        expect(testFiles.length).toBeGreaterThan(20);
        expect(defined.size).toBeGreaterThan(60);
        expect(tested.size).toBeGreaterThan(30);
    });

    it('every id of the spec is referred to by a test, or exempted with a reason', () => {
        const missing = [...defined].filter(([id]) => !tested.has(id) && !exempt.has(id)).map(([id, file]) => `${id} (${file})`);
        expect(missing, 'ids without a test and without an entry in the exemption table of docs/spec/09-test-strategy.md').toEqual([]);
        const noReason = [...exempt].filter(([, why]) => why.length < 8).map(([id]) => id);
        expect(noReason, 'exemptions need a reason').toEqual([]);
    });

    it('the exemption table lists only ids that exist and that no test refers to', () => {
        expect([...exempt.keys()].filter((id) => !defined.has(id)), 'exempted but not in the spec').toEqual([]);
        expect([...exempt.keys()].filter((id) => tested.has(id)).map((id) => `${id} (${tested.get(id)})`), 'exempted although a test refers to it').toEqual([]);
    });

    it('tests refer only to ids the spec defines', () => {
        const unknown = [...tested].filter(([id]) => !defined.has(id)).map(([id, file]) => `${id} (${file})`);
        expect(unknown).toEqual([]);
    });

    it('source comments refer only to ids the spec defines', () => {
        const unknown = [...mentioned].filter(([id]) => !defined.has(id)).map(([id, file]) => `${id} (${file})`);
        expect(unknown).toEqual([]);
    });

    it('a retired id is not defined again and not used anywhere', () => {
        expect([...retired].filter((id) => defined.has(id)).map((id) => `${id} (${defined.get(id)})`), 'retired but still used in the spec').toEqual([]);
        expect([...retired].filter((id) => tested.has(id) || mentioned.has(id))).toEqual([]);
    });
});
