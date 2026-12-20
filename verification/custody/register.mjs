// Module hooks for the custody check (see .claude/skills/verify-session-custody/SKILL.md).
// 1. Resolve the workspace sources: `@univer-collab/<pkg>` -> packages/<pkg>/src/index.ts; extensionless relative imports -> .ts.
// 2. UC_MUTANT={"file","find","replace"} (or an array of them) replaces text in a source file in memory, as in vitest.config.ts.
// 3. Instrument packages/client/src/session.ts: a probe `__ucfp(<id>);` before every statement inside a function body,
//    on the same line (line numbers stay the same). A probe does nothing unless the check arms it; armed, it counts, and
//    at the chosen count it throws the engine's stack RangeError once, as a call that runs out of stack would there.
//    UC_NOPROBES=1 loads session.ts uninstrumented.
import { registerHooks, createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(import.meta.url)(`${root}node_modules/typescript`);
const TARGET = '/packages/client/src/session.ts';

// Kinds of fault point (what the statement's first part to run does; see the skill for the evidence behind each):
//   host     a call into the host's code (the worlds' editor, element toJSON, clock, listeners register these themselves)
//   builtin  calls a built-in through a live prototype or global (`this.handed.push`, `map.set`, `JSON.parse`): a host that
//            replaced it after load may throw there (in scope: R28P-A2, R29P-B3)
//   call     calls the session's own code, or loops;  entry  a function's first statement;  access  reads or writes a property
//            (on V8 a cold inline cache can run out of stack there: R29P-B3 on the real stack)
//   local    nothing of the above: nothing can throw there
// Armed by default: host, builtin. `--stack` adds call, entry, access (the real stack running out: an over-approximation,
// since a call that fits after a deeper one succeeded fails only in code not compiled yet). `--plain` adds local.
const F = (globalThis.__ucf = { armed: false, count: 0, fireAt: -1, fired: -1, ids: null, table: [], kinds: new Set(['host', 'builtin']) });
globalThis.__ucfp = (id) => {
    if (!F.armed || !F.kinds.has(F.table[id].kind)) return;
    const n = F.count++;
    if (F.ids !== null) F.ids.push(id);
    if (n === F.fireAt) {
        F.fired = id;
        throw new RangeError('Maximum call stack size exceeded');
    }
};

function nameOf(fn, sf) {
    if (ts.isConstructorDeclaration(fn)) return 'constructor';
    if (fn.name) return fn.name.getText(sf);
    const p = fn.parent;
    if (p && (ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p)) && p.name) return p.name.getText(sf);
    if (p && ts.isBinaryExpression(p) && p.left) return p.left.getText(sf).replace(/^this\./, '');
    return null;
}

function where(node, sf) {
    const parts = [];
    for (let p = node.parent; p; p = p.parent) {
        if (ts.isFunctionLike(p) && p.body) {
            const n = nameOf(p, sf);
            parts.push(n ?? 'λ');
            if (n !== null && !ts.isArrowFunction(p) && !ts.isFunctionExpression(p)) break;
        }
    }
    return parts.reverse().join(' > ') || '(top)';
}

function inFunction(node) {
    for (let p = node.parent; p; p = p.parent) if (ts.isFunctionLike(p) && p.body) return p;
    return null;
}

/** whether evaluating `node` does something `test` matches (not looking into functions it only defines) */
function finds(node, test) {
    if (!node) return false;
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
    if (test(node)) return true;
    return ts.forEachChild(node, (c) => (finds(c, test) ? true : undefined)) === true;
}
const BUILTINS = new Set(('push pop shift unshift splice slice concat indexOf lastIndexOf includes map filter forEach some every find findIndex ' +
    'findLast findLastIndex reduce join reverse sort fill flat flatMap at set get has delete add clear keys values entries call apply bind ' +
    'stringify parse then catch finally toString valueOf startsWith endsWith charCodeAt codePointAt test exec replace replaceAll split trim ' +
    'padStart padEnd repeat from of isArray assign freeze getPrototypeOf getOwnPropertyDescriptor defineProperty min max floor ceil round abs').split(' '));
/** identifiers bound at the module's top level to a value read when it loads (`const ownDescriptor = Object.getOwnPropertyDescriptor`): intrinsics the host cannot replace afterwards */
let captured = new Set();
const isCall = (n) => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n);
const isBuiltinCall = (n) => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return false;
    const target = n.expression.expression;
    if (!BUILTINS.has(n.expression.name.text) || target.kind === ts.SyntaxKind.ThisKeyword) return false;
    return !(ts.isIdentifier(target) && captured.has(target.text));
};
const isAccess = (n) => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);

/** the part of a statement that runs before any statement nested in it */
function head(st) {
    if (ts.isIfStatement(st) || ts.isWhileStatement(st)) return [st.expression];
    if (ts.isForStatement(st)) return [st.initializer, st.condition];
    if (ts.isForOfStatement(st) || ts.isForInStatement(st)) return [st.expression];
    if (ts.isSwitchStatement(st)) return [st.expression];
    if (ts.isLabeledStatement(st)) return head(st.statement);
    if (ts.isBlock(st) || ts.isTryStatement(st) || ts.isDoStatement(st)) return [];
    return [st];
}
const loops = (st) => ts.isForStatement(st) || ts.isForOfStatement(st) || ts.isForInStatement(st) || ts.isWhileStatement(st) || ts.isDoStatement(st);

function instrument(src, file) {
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    captured = new Set();
    for (const st of sf.statements)
        if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer && (ts.isPropertyAccessExpression(d.initializer) || ts.isIdentifier(d.initializer))) captured.add(d.name.text);
    const at = [];
    const probe = (st, first) => {
        const pos = st.getStart(sf);
        const id = F.table.length;
        const h = head(st);
        const kind = h.some((x) => finds(x, isBuiltinCall)) ? 'builtin' : loops(st) || h.some((x) => finds(x, isCall)) ? 'call' : first ? 'entry' : h.some((x) => finds(x, isAccess)) ? 'access' : 'local';
        F.table.push({ line: sf.getLineAndCharacterOfPosition(pos).line + 1, fn: where(st, sf), kind, text: st.getText(sf).replace(/\s+/g, ' ').slice(0, 90) });
        return [pos, id];
    };
    const add = (st, first) => {
        if (ts.isEmptyStatement(st) || ts.isFunctionDeclaration(st)) return;
        if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) return;
        const [pos, id] = probe(st, first);
        at.push([pos, `__ucfp(${id}); `]);
    };
    // a branch or loop body that is not a block gets braces, so that its probe runs only when it runs
    const wrap = (st) => {
        if (!st || ts.isBlock(st) || ts.isEmptyStatement(st)) return;
        const [pos, id] = probe(st, false);
        at.push([pos, `{ __ucfp(${id}); `]);
        at.push([st.getEnd(), ' }']);
    };
    const visit = (node) => {
        const fn = inFunction(node);
        if (fn !== null && (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node))) {
            const body = ts.isBlock(node) && node.parent === fn;
            // a derived class's constructor may not run a statement before super(): its own body is left alone
            const derivedCtor = body && ts.isConstructorDeclaration(fn) && fn.parent.heritageClauses?.length;
            if (!derivedCtor) node.statements.forEach((st, i) => add(st, body && i === 0));
        }
        if (fn !== null) {
            if (ts.isIfStatement(node)) {
                wrap(node.thenStatement);
                wrap(node.elseStatement);
            } else if (loops(node)) wrap(node.statement);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    // from the end, so that earlier positions stay valid; at one position a closing brace goes before an opening one
    at.sort((a, b) => b[0] - a[0] || (a[1] === ' }' ? 1 : 0) - (b[1] === ' }' ? 1 : 0));
    let out = src;
    for (const [pos, text] of at) out = `${out.slice(0, pos)}${text}${out.slice(pos)}`;
    return out;
}

registerHooks({
    resolve(spec, ctx, next) {
        const m = /^@univer-collab\/(\w+)$/.exec(spec);
        if (m) return next(pathToFileURL(`${root}packages/${m[1]}/src/index.ts`).href, ctx);
        if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.startsWith('file:') && !/\.[cm]?[jt]s$/.test(spec)) {
            const base = resolve(dirname(fileURLToPath(ctx.parentURL)), spec);
            for (const cand of [`${base}.ts`, `${base}/index.ts`]) if (existsSync(cand)) return next(pathToFileURL(cand).href, ctx);
        }
        return next(spec, ctx);
    },
    load(url, ctx, next) {
        const r = next(url, ctx);
        if (r.source == null || !url.startsWith('file:')) return r;
        const path = fileURLToPath(url.split('?')[0]);
        let src = null;
        const m = process.env.UC_MUTANT;
        if (m) {
            const parsed = JSON.parse(m);
            for (const spec of Array.isArray(parsed) ? parsed : [parsed]) {
                if (!path.endsWith(spec.file)) continue;
                src ??= typeof r.source === 'string' ? r.source : Buffer.from(r.source).toString('utf8');
                if (!src.includes(spec.find)) throw new Error(`mutant: text not found in ${spec.file}`);
                src = src.replace(spec.find, spec.replace);
            }
        }
        if (path.endsWith(TARGET) && !process.env.UC_NOPROBES) {
            src ??= typeof r.source === 'string' ? r.source : Buffer.from(r.source).toString('utf8');
            src = instrument(src, path);
        }
        return src === null ? r : { ...r, source: src };
    },
});
