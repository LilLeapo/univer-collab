/**
 * Round 14 of the protocol review, R14P-A3 (05 REQ-P62, REQ-P59; 10 LIM-113; record
 * docs/reviews/2026-12-10-r14-triage-protocol.md): every place of the code the protocol layer owns that catches something
 * gives what it caught to `handled` before anything else, so that a rejected promise thrown by code from outside (a
 * transport's `send`, a `clientId`, an editor's `load`) gets a handler and does not end the process. Eight places caught
 * with a plain `catch` and only reported or ignored what they caught (R14P-A3); this finds every catch, as
 * `parse.r13.test.ts` finds every `JSON.parse`, and fails when one appears that does not follow the rule:
 *
 * - a `catch (x)` clause whose first statement is `handled(x)` (`attempt`'s own is one);
 * - a `.catch(f)`, or the second function of a `.then(f, g)`, that is a function whose body begins with `handled(<its
 *   parameter>)`;
 * - the places listed below, each with the reason it catches nothing from outside code that could be a promise.
 *
 * OUTSIDE_AUDIT_ROOT: another copy of the files (the fix's `orig/`: the code before it). UC_MUTANT applies to the text.
 *
 * And storage reviewer A's doubt QA2 of round 15 (05 REQ-P57 point 3, 06 REQ-S111): the rule reads and calls a thenable's
 * `then` inside the call that hands the thenable over, not in a later microtask as `await` does; so the `then` is part of
 * that code from outside (`onNotice` must not call the same storage synchronously, and neither may its `then`).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { settle, whenRejected } from '../src/index';

const ROOT = process.env.OUTSIDE_AUDIT_ROOT ?? fileURLToPath(new URL('../../..', import.meta.url));
const MUTANT = process.env.UC_MUTANT ? (JSON.parse(process.env.UC_MUTANT) as { file: string; find: string; replace: string }) : null;
function source(file: string): string {
    const src = readFileSync(join(ROOT, file), 'utf8');
    if (!MUTANT || MUTANT.file !== file) return src;
    if (!src.includes(MUTANT.find)) throw new Error(`mutant: text not found in ${file}`);
    return src.replace(MUTANT.find, MUTANT.replace);
}

/** the files of the protocol layer (09 §5.2), and the client transport the session uses */
const FILES = [
    'packages/protocol/src/index.ts',
    'packages/server/src/room.ts',
    'packages/server/src/hub.ts',
    'packages/server/src/identity.ts',
    'packages/client/src/session.ts',
    'packages/client/src/editor.ts',
    'packages/client/src/ws.ts',
    'packages/testkit/src/sim.ts',
    'packages/testkit/src/net.ts',
    'packages/testkit/src/check.ts',
    'packages/testkit/src/storages.ts',
];

/** `file / function`: catches that do not follow the rule, and why that is right */
const LISTED: Record<string, string> = {
    // the intrinsic `then` throws a TypeError for what is no promise; for a promise whose species cannot be found or made,
    // what the species code throws (LIM-113 (b): neither that promise nor what its species code throws gets a handler;
    // handing the TypeError to `handled` would call `attach` again, without end)
    'packages/protocol/src/index.ts / attach': 'the rule itself: LIM-113 (b)',
    // the intrinsic JSON.parse (REQ-P58: the only caller) throws its own SyntaxError, and runs no code from outside
    'packages/protocol/src/index.ts / parseJson': 'JSON.parse throws a SyntaxError of its own',
};

interface Site {
    where: string;
    line: number;
    ok: boolean;
    why: string;
}

/** the name of the function (or method, or variable a function is assigned to) a node is in */
function enclosing(node: ts.Node): string {
    for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
        if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent)) return n.parent.name.getText();
        if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isPropertyAssignment(n.parent)) return n.parent.name.getText();
    }
    return '(top)';
}

/** the body of a handler function begins with `handled(<its first parameter>)` */
function handlerHandles(f: ts.Expression): boolean {
    if (!ts.isArrowFunction(f) && !ts.isFunctionExpression(f)) return false;
    const p = f.parameters[0];
    if (!p) return false;
    const name = p.name.getText();
    let body: ts.Node = f.body;
    while (ts.isParenthesizedExpression(body)) body = body.expression;
    let first: ts.Node | undefined;
    if (ts.isBlock(body)) {
        const s = body.statements[0];
        first = s && ts.isExpressionStatement(s) ? s.expression : undefined;
    } else first = ts.isBinaryExpression(body) && body.operatorToken.kind === ts.SyntaxKind.CommaToken ? body.left : body;
    return !!first && /^handled\(\s*(\w+)\s*[,)]/.exec(first.getText())?.[1] === name;
}

function sites(file: string): Site[] {
    const sf = ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out: Site[] = [];
    const visit = (node: ts.Node): void => {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        if (ts.isCatchClause(node)) {
            const fn = enclosing(node);
            const listed = LISTED[`${file} / ${fn}`];
            const name = node.variableDeclaration?.name.getText();
            const s = node.block.statements[0];
            const ok = !!name && !!s && ts.isExpressionStatement(s) && /^handled\(\s*(\w+)\s*[,)]/.exec(s.expression.getText())?.[1] === name;
            out.push({ where: `${file}:${line} catch in ${fn}`, line, ok: ok || !!listed, why: ok ? 'handled first' : listed ?? 'does not give what it caught to handled first' });
        } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const method = node.expression.name.getText();
            const handler = method === 'catch' && node.arguments.length === 1 ? node.arguments[0] : method === 'then' && node.arguments.length === 2 ? node.arguments[1] : undefined;
            if (handler) {
                const fn = enclosing(node);
                const listed = LISTED[`${file} / ${fn}`];
                const ok = handlerHandles(handler);
                out.push({ where: `${file}:${line} .${method}(…) in ${fn}`, line, ok: ok || !!listed, why: ok ? 'handled first' : listed ?? 'its rejection handler does not give the reason to handled first' });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
}

describe('R14P-A3 / 05 REQ-P62: every place that catches something gives it to `handled` first', () => {
    it('the catches of the protocol layer, each by the rule or listed with its reason', () => {
        const all = FILES.flatMap(sites);
        const bad = all.filter((s) => !s.ok).map((s) => `${s.where}: ${s.why}`);
        console.log(`R14P-A3 audit: ${all.length} catches in ${FILES.length} files, ${all.length - bad.length} by the rule or listed`);
        expect(bad).toEqual([]);
        // the listed ones are still there (a listed place that went away is taken off the list)
        const found = new Set(all.map((s) => s.where.replace(/:\d+ (catch|\.\w+\(…\)) in /, ' / ')));
        for (const key of Object.keys(LISTED)) expect(found.has(key), key).toBe(true);
    });

    it('the audit sees a catch written any way: with no binding, as `.catch`, as the second function of `.then`', () => {
        const parse = (text: string) => {
            const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
            let found = 0;
            const visit = (n: ts.Node): void => {
                if (ts.isCatchClause(n)) found++;
                if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ((n.expression.name.text === 'catch' && n.arguments.length === 1) || (n.expression.name.text === 'then' && n.arguments.length === 2))) found++;
                ts.forEachChild(n, visit);
            };
            visit(sf);
            return found;
        };
        expect(parse('try { f(); } catch { g(); }\np.catch(() => 1);\np.then(a, (e) => e);\np.then(a);')).toBe(3);
        const handler = (text: string) => {
            const sf = ts.createSourceFile('x.ts', `p.catch(${text});`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
            const call = (sf.statements[0] as ts.ExpressionStatement).expression as ts.CallExpression;
            return handlerHandles(call.arguments[0]!);
        };
        expect([handler('(e) => (handled(e), null)'), handler('(e: unknown) => { handled(e); report(e); }'), handler('(e) => report(e)'), handler('() => null'), handler('(e) => { report(e); handled(e); }')]).toEqual([true, true, false, false, false]);
    });
});

describe("QA2 (storage reviewer A, round 15) / 05 REQ-P57 point 3, 06 REQ-S111: a thenable's then runs inside the call that hands it over", () => {
    it('whenRejected and settle read and call `then` before they return; `await` calls it in a later microtask', async () => {
        const calls: string[] = [];
        const thenable = (name: string) => ({
            then(ok: (v: unknown) => void) {
                calls.push(name);
                ok(1);
            },
        });
        whenRejected(thenable('then (whenRejected)'));
        calls.push('whenRejected returned');
        void settle(() => thenable('then (settle)'));
        calls.push('settle returned');
        void (async () => {
            await thenable('then (await)');
        })();
        calls.push('the async function returned');
        expect(calls).toEqual(['then (whenRejected)', 'whenRejected returned', 'then (settle)', 'settle returned', 'the async function returned']);
        for (let i = 0; i < 3; i++) await Promise.resolve();
        expect(calls.at(-1)).toBe('then (await)');
    });
});
