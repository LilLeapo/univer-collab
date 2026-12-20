/**
 * 05 REQ-P32 (R6P-B2): no call spreads an array whose length a user decides into its arguments. A call takes at most
 * about 124 000 arguments on this engine (V8 13.6, Node 24); `buffer.push(...local)` threw a RangeError once a flush
 * handed over more operations, after they had left the editor, and nothing reported them (INV-10).
 *
 * The scan reads `packages/protocol/src`, `packages/server/src` and `packages/client/src` with the TypeScript parser
 * and lists every call or `new` that has a spread argument (`f(...xs)`), and every `.apply(this, xs)`. Each one must
 * be listed below with the reason its length is bounded. The scan reads the files itself, past vitest's mutant
 * plugin, so it applies the mutant of UC_MUTANT to the file it names (09 §5): a mutant that adds a site is seen.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const DIRS = ['packages/protocol/src', 'packages/server/src', 'packages/client/src'];

/** Sites judged bounded, as "<file> <function>: <call>", with the reason. */
const BOUNDED: Record<string, string> = {
    'packages/client/src/session.ts batchOf: buffer.splice(i, 1, ...halves)': 'two halves of one operation (round 29: takeBatch became batchOf, 07 REQ-C109)',
    'packages/client/src/session.ts emit: (fn as (...a: unknown[]) => unknown)(...args)': 'the arguments of one event: at most one',
    'packages/client/src/univer/handle.ts readPart: keyedObject(...byRow.get(rk)!)': 'a pair: the keys and the values of one row',
    'packages/client/src/univer/capture.ts settleSheet: keyedObject(...byRow.get(rk)!)': 'a pair: the keys and the values of one row',
};

/**
 * Sites in `packages/client/src/univer`, which belongs to the adapters' fix, whose length is not bounded: listed here
 * so that the scan names them. None since the adapters' follow-up to the round-6 protocol fix: the two that were here
 * (`settleMerges: this.pending.push(...ops)`, `flush: Math.min(...this.inflight.map((r) => r.mark))`) append and
 * compare one by one (04 REQ-AD83, 10 LIM-61).
 */
const ELSEWHERE: Record<string, string> = {};

function walk(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p));
        else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(p);
    }
    return out;
}

/** The text of a source file as the tests see it: with the mutant of UC_MUTANT applied, if it names this file. */
function sourceText(file: string): string {
    const text = readFileSync(file, 'utf8');
    const m = process.env.UC_MUTANT ? (JSON.parse(process.env.UC_MUTANT) as { file: string; find: string; replace: string }) : undefined;
    return m && join(ROOT, m.file) === file && text.includes(m.find) ? text.replace(m.find, m.replace) : text;
}

/** The sites of one file's text. */
function sitesOf(file: string, text: string): string[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
    const rel = relative(ROOT, file);
    const fn = (n: ts.Node): string => {
        for (let p = n.parent; p; p = p.parent) {
            if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText(sf);
            if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && p.initializer && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))) return p.name.text;
            if (ts.isClassDeclaration(p)) break;
        }
        return '<top>';
    };
    const sites: string[] = [];
    const visit = (n: ts.Node): void => {
        if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && n.arguments) {
            const spread = n.arguments.some((a) => ts.isSpreadElement(a));
            const apply = ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'apply' && n.arguments.length === 2;
            if (spread || apply) sites.push(`${rel} ${fn(n)}: ${n.getText(sf).replace(/\s+/g, ' ')}`);
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return sites;
}

const scan = (): string[] => DIRS.flatMap((d) => walk(join(ROOT, d))).flatMap((f) => sitesOf(f, sourceText(f)));

describe('REQ-P32 / R6P-B2: no call spreads an array of a length a user decides', () => {
    it('REQ-P32: every call with a spread argument in protocol, server and client is listed as bounded (or, in the adapters, as the adapters\' fix\'s)', () => {
        const found = scan();
        console.log(`REQ-P32 sites:\n${found.join('\n')}`);
        expect(found.filter((s) => !(s in BOUNDED) && !(s in ELSEWHERE)), 'sites not listed: append in a loop, or list them with the reason their length is bounded').toEqual([]);
        expect(Object.keys(BOUNDED).filter((s) => !found.includes(s)), 'listed sites that are gone').toEqual([]);
        const gone = Object.keys(ELSEWHERE).filter((s) => !found.includes(s));
        if (gone.length) console.log(`REQ-P32: sites of the adapters that are gone (remove them from ELSEWHERE): ${gone.join('; ')}`);
    });

    it('REQ-P32: the scan sees each form it looks for, and not a spread into an array or an object', () => {
        const at = (code: string) => sitesOf(join(ROOT, 'packages/client/src/x.ts'), `function f(a: number[], o: object) { ${code} }`);
        expect(at('a.push(...a);')).toEqual(['packages/client/src/x.ts f: a.push(...a)']);
        expect(at('Math.max(...a);')).toEqual(['packages/client/src/x.ts f: Math.max(...a)']);
        expect(at('new Set(...[a]);')).toEqual(['packages/client/src/x.ts f: new Set(...[a])']);
        expect(at('String.fromCharCode.apply(null, a);')).toEqual(['packages/client/src/x.ts f: String.fromCharCode.apply(null, a)']);
        expect(at('const b = [...a]; const p = { ...o }; return [b, p];')).toEqual([]);
    });

    it('REQ-P32: a spread over more arguments than a call takes throws, where a loop does not (why the rule exists)', () => {
        const many = new Array<number>(200_000).fill(0);
        expect(() => [].push(...(many as never[]))).toThrow(RangeError);
        const into: number[] = [];
        for (const x of many) into.push(x);
        expect(into).toHaveLength(200_000);
    });
});
