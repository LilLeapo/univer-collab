/**
 * Engineering constraints that can be checked by reading the sources (spec 08 ENG-1..4, spec 01 REQ-A1..A4,
 * spec 00 REQ-G5): who may import what, no proprietary Univer packages anywhere, Univer pinned exactly.
 *
 * R9T-B1: the sources are read through TypeScript's syntax tree and type checker, not with regular expressions over
 * the text (which a `//` inside a string, a comment inside the braces of an import, `${Date.now()}` in a template or
 * `global.Date` got past); reviewer B's forms are the fixtures of the scan (`WORD_FORMS`, `IMPORT_FORMS`).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * The files under `dir` at any depth with an extension the rules read, in any case. `all` also walks the directories
 * the walk of the whole repository skips (`node_modules`, `dist`, dot directories): a package's sources are walked so
 * (R8T-B1, as the keyed scan of packages/ot/test/keyed.test.ts walks them), since a file there can be imported too.
 */
function files(dir: string, out: string[] = [], all = false): string[] {
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
        if (!all && (name === 'node_modules' || name === 'dist' || name.startsWith('.'))) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) files(p, out, all);
        else if (/\.(ts|mts|cts|tsx|js|mjs|cjs|jsx|json)$/i.test(name)) out.push(p);
    }
    return out;
}

/** a source file's syntax tree (the kind of script from its extension, in any case) */
function parse(src: string, name = 'x.ts'): ts.SourceFile {
    const ext = /\.[^.]*$/.exec(name)?.[0]?.toLowerCase() ?? '.ts';
    const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : /^\.[cm]?js$/.test(ext) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    return ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true, kind);
}

/**
 * Module specifiers a source file imports or re-exports, statically or dynamically, in the order they appear: import
 * and export declarations (types too), `import x = require(...)`, `import(...)`, `require(...)` and import types. A
 * dynamic import or a `require` whose specifier is not a literal is `<computed: ...>`, which no rule allows (R9T-B1).
 */
function imports(src: string, name = 'x.ts'): string[] {
    const sf = parse(src, name);
    const out: string[] = [];
    const spec = (e: ts.Node | undefined, at: ts.Node): void => {
        if (e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))) out.push(e.text);
        else if (e && ts.isLiteralTypeNode(e) && ts.isStringLiteral(e.literal)) out.push(e.literal.text);
        else out.push(`<computed: ${at.getText(sf)}>`);
    };
    const visit = (n: ts.Node): void => {
        if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) spec(n.moduleSpecifier, n);
        else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) spec(n.moduleReference.expression, n);
        else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) spec(n.arguments[0], n);
        else if (ts.isImportTypeNode(n)) spec(n.argument, n);
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
}

/**
 * The ways a source file has of going on after a failure (ENG-7), from its syntax tree: `catch` clauses, and the
 * members `catch` read (a promise's handler) by a dot or a string literal. With `wide` (the count of packages/ot/src,
 * R10T-B4; the other packages are counted without it, their owners' to widen) also: a key `catch` written as a
 * template or held in anything whose type is the literal "catch" (the file's own checker, without the library), a
 * `catch` taken by destructuring, `.then` given a second handler, a `finally` that returns, breaks or continues out of
 * itself (which drops what was thrown), and a member `allSettled` read; R11T-B3 (reviewer B's p4f F3): `.then` given a
 * spread of handlers, and `Promise.any` and `Promise.race` (a member `any` or `race` of the name `Promise`, or of a local
 * constant that holds it), which settle with one promise and drop what the others throw. What neither sees: 08 ENG-7.
 */
function catches(src: string, name = 'x.ts', wide = true): number {
    const sf = parse(src, name);
    let checker: ts.TypeChecker | undefined;
    if (wide) {
        const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], noEmit: true, allowJs: true, target: ts.ScriptTarget.ES2022 };
        const host = ts.createCompilerHost(options);
        // the one file, by whatever path it is asked for
        host.getSourceFile = () => sf;
        host.fileExists = () => true;
        host.readFile = () => src;
        checker = ts.createProgram([name], options, host).getTypeChecker();
    }
    /** whether the key `e` reads is `k`: a string literal; wide, also a template or anything of that literal type */
    const keyIs = (e: ts.Expression, k: string): boolean => {
        if (ts.isStringLiteral(e)) return e.text === k;
        if (!checker) return false;
        if (ts.isNoSubstitutionTemplateLiteral(e)) return e.text === k;
        const t = checker.getTypeAtLocation(e);
        return (t.isUnion() ? t.types : [t]).some((x) => x.isStringLiteral() && x.value === k);
    };
    const member = (x: ts.Node, k: string): boolean => (ts.isPropertyAccessExpression(x) && x.name.text === k) || (ts.isElementAccessExpression(x) && keyIs(x.argumentExpression, k));
    const nameIs = (p: ts.Node | undefined, k: string): boolean =>
        !!p && (ts.isIdentifier(p) || ts.isStringLiteral(p) || ts.isNoSubstitutionTemplateLiteral(p) ? p.text === k : ts.isComputedPropertyName(p) && keyIs(p.expression, k));
    /** an object literal that is (part of) the target of an assignment: `({ catch: c } = p)` */
    const assigned = (o: ts.Node): boolean => {
        for (let n = o; n.parent; n = n.parent) {
            const p = n.parent;
            if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return p.left === n;
            if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === n;
            if (!(ts.isParenthesizedExpression(p) || ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === n))) return false;
        }
        return false;
    };
    /** a finally block that returns, or breaks or continues to a statement outside itself */
    const leaves = (block: ts.Block): boolean => {
        let out = false;
        const walk = (x: ts.Node, loop: boolean, breakable: boolean, labels: ReadonlySet<string>): void => {
            if (out || ts.isFunctionLike(x) || ts.isClassLike(x)) return;
            if (ts.isReturnStatement(x)) out = true;
            else if (ts.isBreakStatement(x)) out = x.label ? !labels.has(x.label.text) : !breakable;
            else if (ts.isContinueStatement(x)) out = x.label ? !labels.has(x.label.text) : !loop;
            else if (ts.isLabeledStatement(x)) walk(x.statement, loop, breakable, new Set([...labels, x.label.text]));
            else if (ts.isIterationStatement(x, false)) ts.forEachChild(x, (c) => walk(c, true, true, labels));
            else if (ts.isSwitchStatement(x)) ts.forEachChild(x, (c) => walk(c, loop, true, labels));
            else ts.forEachChild(x, (c) => walk(c, loop, breakable, labels));
        };
        walk(block, false, false, new Set());
        return out;
    };
    /** the name `Promise` (no declaration of the file's), through parentheses, assertions and local constants that hold it */
    const isPromise = (e: ts.Expression, depth = 0): boolean => {
        while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
        if (!ts.isIdentifier(e) || depth > 8) return false;
        const decl = checker?.getSymbolAtLocation(e)?.declarations?.[0];
        if (!decl) return e.text === 'Promise';
        return ts.isVariableDeclaration(decl) && decl.initializer !== undefined && isPromise(decl.initializer, depth + 1);
    };
    let n = 0;
    const visit = (x: ts.Node): void => {
        if (ts.isCatchClause(x)) n++;
        if (member(x, 'catch')) n++;
        if (checker) {
            if (ts.isBindingElement(x) && ts.isObjectBindingPattern(x.parent) && nameIs(x.propertyName ?? x.name, 'catch')) n++;
            if ((ts.isPropertyAssignment(x) || ts.isShorthandPropertyAssignment(x)) && nameIs(x.name, 'catch') && assigned(x.parent)) n++;
            if (ts.isCallExpression(x) && member(x.expression, 'then') && (x.arguments.length >= 2 || x.arguments.some(ts.isSpreadElement))) n++;
            if (member(x, 'allSettled')) n++;
            if ((member(x, 'any') || member(x, 'race')) && isPromise((x as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression)) n++;
            if (ts.isTryStatement(x) && x.finallyBlock && leaves(x.finallyBlock)) n++;
        }
        ts.forEachChild(x, visit);
    };
    visit(sf);
    return n;
}

/**
 * What ENG-1 forbids the `ot` package (01 REQ-A1): the clock, randomness, the environment and the host (`Date`,
 * `process`, the timers, the global object under any of its names, ...), read as a global (the checker resolves the
 * name to the standard library, to an ambient declaration, or to nothing).
 */
const GLOBALS = new Set([
    'Date', 'process', 'globalThis', 'global', 'self', 'window', 'frames', 'require', 'module', 'exports', '__dirname', '__filename', 'performance', 'crypto',
    'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask', 'requestAnimationFrame', 'requestIdleCallback',
    'fetch', 'console', 'Intl', 'Temporal', 'navigator', 'document', 'location', 'localStorage', 'sessionStorage', 'indexedDB', 'Deno', 'Bun', 'Buffer',
    'eval', 'Function', 'Atomics', 'SharedArrayBuffer', 'WebAssembly', 'Worker',
    // R11T-B2 (reviewer B's p4f F2): the clock through a timeout signal, the collector, the network, the host's channels
    'AbortSignal', 'AbortController', 'WeakRef', 'FinalizationRegistry', 'WebSocket', 'XMLHttpRequest', 'EventSource', 'MessageChannel', 'MessagePort', 'BroadcastChannel',
    'Notification', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'postMessage', 'reportError', 'importScripts', 'caches', 'history', 'screen', 'origin',
    'alert', 'confirm', 'prompt', 'open', 'close',
]);
/** members whose result depends on the locale of the engine, on whatever they are read */
const LOCALE_MEMBERS = new Set(['localeCompare', 'toLocaleString', 'toLocaleLowerCase', 'toLocaleUpperCase', 'toLocaleDateString', 'toLocaleTimeString']);
/** R11T-B2: members that read the host's stack (its files and lines) or set how it is read, on whatever they are read */
const HOST_MEMBERS = new Set(['stack', 'captureStackTrace', 'prepareStackTrace', 'stackTraceLimit']);
/**
 * The final tidy (wrap-up reviewer A's RW-A5): RegExp's legacy statics, the last successful match of any regular
 * expression in the realm, whatever the host matched last; read of `RegExp` (the library declares them in
 * `RegExpConstructor`), not of anything else that has a member of the name (`input` is a common one)
 */
const REGEXP_STATICS = new Set(['$1', '$2', '$3', '$4', '$5', '$6', '$7', '$8', '$9', 'input', '$_', 'lastMatch', '$&', 'lastParen', '$+', 'leftContext', '$`', 'rightContext', "$'"]);

/**
 * ENG-1's findings in `texts` (file name -> source), as "<file> uses <what>": a global of `GLOBALS` (also as a member of
 * `this`), `Math.random` (a member read by a dot, by brackets with a literal, by destructuring, of `Math` or of anything
 * the checker types as `Math`), a member of `LOCALE_MEMBERS` or `HOST_MEMBERS`, a legacy static of `RegExp` (`REGEXP_STATICS`,
 * read of `RegExp` or of anything the checker types so, in the same ways; the final tidy, RW-A5), `.constructor` (a way to `Function`),
 * `import.meta`, and an ambient declaration (`declare`: something the environment defines). One program for all the
 * files, so that a name is resolved across them; types, comments and strings are not code.
 *
 * R11T-B1 (reviewer B's p4f F1): destructuring is read wherever a pattern takes a value (a declaration, a parameter, its
 * default, a for-of or for-in, an assignment, nested), the value being what the checker types the pattern as; a key
 * may be computed, from a literal or from anything of a literal type; and `import x = A.b` (`export import` too) is
 * the read of the member `b` of `A` it runs as.
 */
function impurities(texts: Map<string, string>, old?: ts.Program): { found: string[]; program: ts.Program } {
    const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2023.d.ts', 'lib.dom.d.ts'], types: [], allowJs: true, noEmit: true, skipLibCheck: true, strict: true };
    const host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host);
    const exists = host.fileExists.bind(host);
    const get = host.getSourceFile.bind(host);
    host.readFile = (f) => texts.get(f) ?? read(f);
    host.fileExists = (f) => texts.has(f) || exists(f);
    host.getSourceFile = (f, lang, onError, fresh) => {
        const t = texts.get(f);
        return t === undefined ? get(f, lang, onError, fresh) : parse(t, f);
    };
    const program = ts.createProgram([...texts.keys()], options, host, old);
    const checker = program.getTypeChecker();
    /**
     * A declaration at the top of a script (a file that is no module): its names are globals, and merge with the
     * library's (R10T-B2: `var Date: DateConstructor;`, `namespace Date {}`, `interface Date {}`, `var process: any;`
     * in such a file made every use of the name in every file resolve to it)
     */
    const inScript = (d: ts.Declaration): boolean => {
        let n: ts.Node = d;
        while (ts.isVariableDeclaration(n) || ts.isVariableDeclarationList(n) || ts.isVariableStatement(n)) n = n.parent;
        return ts.isSourceFile(n) && !ts.isExternalModule(n);
    };
    const fromLib = (d: ts.Declaration): boolean => program.isSourceFileDefaultLibrary(d.getSourceFile()) || d.getSourceFile().isDeclarationFile || (ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Ambient) !== 0 || inScript(d);
    /** a name the environment gives: declared by nothing, by the library (whatever merges with it there), or by the environment */
    const isGlobal = (id: ts.Identifier): boolean => {
        const sym = ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
        const decls = sym?.declarations ?? [];
        return decls.length === 0 || decls.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile())) || decls.every(fromLib);
    };
    const strip = (e: ts.Expression): ts.Expression => {
        while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
        return e;
    };
    /**
     * whether a type is the library's `Math` (or a union holding it) as far as its `random` goes: the member `random`
     * of the type (of its constraint, for a type parameter) is the one the library declares in `Math`. QB4 of round 12:
     * so also `T extends Math`, `Math & {...}`, `Pick<Math, 'random'>`, `Readonly<Math>`, `Object.freeze(Math)`, not
     * only `Math` and its aliases
     */
    const isMathType = (t: ts.Type): boolean =>
        (t.isUnion() ? t.types : [t]).some((x) => {
            const random = checker.getPropertyOfType(checker.getApparentType(x), 'random');
            return (random?.declarations ?? []).some((d) => fromLib(d) && ts.isInterfaceDeclaration(d.parent) && d.parent.name.text === 'Math');
        });
    const isMath = (e: ts.Expression): boolean => {
        const x = strip(e);
        if (ts.isIdentifier(x) && x.text === 'Math' && isGlobal(x)) return true;
        return isMathType(checker.getTypeAtLocation(x));
    };
    /**
     * RW-A5: whether the member `name` of a value of type `t` is the one the library declares in `RegExpConstructor`
     * (the value is `RegExp`, an alias of it, a `typeof RegExp`; for a union, any of its types)
     */
    const isRegExpType = (t: ts.Type, name: string): boolean =>
        (t.isUnion() ? t.types : [t]).some((x) => (checker.getPropertyOfType(checker.getApparentType(x), name)?.declarations ?? []).some((d) => fromLib(d) && ts.isInterfaceDeclaration(d.parent) && d.parent.name.text === 'RegExpConstructor'));
    /** RW-A5: whether `e` is the global `RegExp` (through parentheses and assertions) or typed so that its member `name` is RegExp's */
    const isRegExp = (e: ts.Expression, name: string): boolean => {
        const x = strip(e);
        if (ts.isIdentifier(x) && x.text === 'RegExp' && isGlobal(x)) return true;
        return isRegExpType(checker.getTypeAtLocation(x), name);
    };
    /**
     * the names a key in brackets can be: a literal, or anything of a string literal type or a union of them (an enum
     * member, a constant, a member of an `as const` object): R11T-B1 for a computed key of a pattern, R12T-B1 for a
     * member read in brackets
     */
    const literalKeys = (k: ts.Expression): string[] => {
        const e = strip(k);
        if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text];
        const t = checker.getTypeAtLocation(e);
        return (t.isUnion() ? t.types : [t]).filter((x) => x.isStringLiteral()).map((x) => (x as ts.StringLiteralType).value);
    };
    /** the names a member read can be: `x.name`, `x['name']`, `x[k]` with `k` of a literal type (R12T-B1) */
    const memberOf = (n: ts.Node): { object: ts.Expression; names: string[] } | undefined => {
        if (ts.isPropertyAccessExpression(n)) return { object: n.expression, names: [n.name.text] };
        if (ts.isElementAccessExpression(n)) return { object: n.expression, names: literalKeys(n.argumentExpression) };
        return undefined;
    };
    /** the names a key of a pattern can be: an identifier, a literal, or a computed key of a literal or of a literal type (R11T-B1) */
    const keyNames = (k: ts.Node | undefined): string[] => {
        if (!k) return [];
        if (ts.isIdentifier(k) || ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k) || ts.isNumericLiteral(k)) return [k.text];
        if (!ts.isComputedPropertyName(k)) return [];
        return literalKeys(k.expression);
    };
    /** what taking the member `name` of a value reads, `math()` when the value is `Math` (asked only for `random`) */
    const took = (name: string, math: () => boolean, at: (what: string) => void): void => {
        if (name === 'random' && math()) at('Math.random');
        if (LOCALE_MEMBERS.has(name)) at(name);
        if (HOST_MEMBERS.has(name)) at(name);
        if (name === 'constructor') at('.constructor');
    };
    /** RW-A5: what taking the member `name` of a value reads when the value is RegExp (`regexpValue()`, asked only for a legacy static) */
    const tookStatic = (name: string, regexpValue: () => boolean, at: (what: string) => void): void => {
        if (REGEXP_STATICS.has(name) && regexpValue()) at(`RegExp.${name}`);
    };
    /** an object literal that is (part of) the target of an assignment: `({ random } = Math)`, `for ({ random } of [Math])` */
    const assignedPattern = (o: ts.Node): boolean => {
        for (let n = o; n.parent; n = n.parent) {
            const p = n.parent;
            if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return p.left === n;
            if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return n === p.initializer;
            if (!(ts.isParenthesizedExpression(p) || ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === n))) return false;
        }
        return false;
    };
    /** an identifier that names a value here, not a member, a property of a literal, a declaration or a label */
    const isReference = (id: ts.Identifier): boolean => {
        const p = id.parent;
        if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
        if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isEnumMember(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p)) && p.name === id) return false;
        if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isBindingElement(p)) && (p.name === id || (ts.isBindingElement(p) && p.propertyName === id))) return false;
        if ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) ) return false;
        if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p) || ts.isQualifiedName(p) || ts.isJsxAttribute(p)) return false;
        return true;
    };
    const found: string[] = [];
    for (const [file, text] of texts) {
        const sf = program.getSourceFile(file);
        if (!sf) throw new Error(`not in the program: ${file}`);
        const at = (what: string): void => void found.push(`${rel(file)} uses ${what}`);
        void text;
        // R10T-B2: a script's declarations are globals of every file (ENG-1 asks for modules)
        if (!ts.isExternalModule(sf) && !sf.isDeclarationFile) at('a script (not a module): its declarations are globals');
        const visit = (n: ts.Node): void => {
            // types are not values; a class's heritage is
            if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
            if (ts.isExpressionWithTypeArguments(n)) {
                // a heritage clause other than a class's extends is a type; anywhere else this is an instantiation
                // expression, `(Date<number>).now()`, which runs as its expression (R10T-B1)
                if (!ts.isHeritageClause(n.parent) || (n.parent.token === ts.SyntaxKind.ExtendsKeyword && (ts.isClassDeclaration(n.parent.parent) || ts.isClassExpression(n.parent.parent)))) visit(n.expression);
                return;
            }
            if (ts.isTypeNode(n)) return;
            if (ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
                at(`declare (${n.getText(sf).slice(0, 60)})`);
                return;
            }
            if (ts.isIdentifier(n) && GLOBALS.has(n.text) && isReference(n) && isGlobal(n)) at(n.text);
            if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) at('import.meta');
            const m = memberOf(n);
            if (m) {
                for (const name of m.names) {
                    took(name, () => isMath(m.object), at);
                    if (strip(m.object).kind === ts.SyntaxKind.ThisKeyword && GLOBALS.has(name)) at(`this.${name}`);
                    // RW-A5: RegExp.$1, RegExp['$&'], R.lastMatch with R = RegExp
                    tookStatic(name, () => isRegExp(m.object, name), at);
                }
            }
            // destructuring, wherever a pattern takes a value: const { random } = Math; ({ random }: Math) => ...;
            // ({ random } = Math) => ...; for (const { random } of [Math]); const { ['random']: r } = Math (R11T-B1)
            if (ts.isObjectBindingPattern(n)) {
                const from = ts.isVariableDeclaration(n.parent) || ts.isParameter(n.parent) || ts.isBindingElement(n.parent) ? n.parent.initializer : undefined;
                const math = (): boolean => isMathType(checker.getTypeAtLocation(n)) || (from !== undefined && isMath(from));
                for (const e of n.elements) for (const name of keyNames(e.propertyName ?? e.name)) took(name, math, at);
                // RW-A5: const { lastMatch } = RegExp
                for (const e of n.elements) {
                    for (const name of keyNames(e.propertyName ?? e.name)) tookStatic(name, () => isRegExpType(checker.getTypeAtLocation(n), name) || (from !== undefined && isRegExp(from, name)), at);
                }
            }
            // and in an assignment: ({ random } = Math); for ({ random } of [Math]); ({ ['random']: r } = Math)
            if (ts.isObjectLiteralExpression(n) && assignedPattern(n)) {
                const p = n.parent;
                const right = ts.isBinaryExpression(p) && p.left === n ? p.right : undefined;
                const math = (): boolean => isMathType(checker.getTypeOfAssignmentPattern(n)) || (right !== undefined && isMath(right));
                for (const e of n.properties) if (ts.isPropertyAssignment(e) || ts.isShorthandPropertyAssignment(e)) for (const name of keyNames(e.name)) took(name, math, at);
                // RW-A5: ({ lastMatch: s } = RegExp)
                for (const e of n.properties) {
                    if (!ts.isPropertyAssignment(e) && !ts.isShorthandPropertyAssignment(e)) continue;
                    for (const name of keyNames(e.name)) tookStatic(name, () => isRegExpType(checker.getTypeOfAssignmentPattern(n), name) || (right !== undefined && isRegExp(right, name)), at);
                }
            }
            // R11T-B1: `import now = Date.now` (and `export import`) runs as `const now = Date.now`: its first name is a
            // value, each name after it a member read
            if (ts.isImportEqualsDeclaration(n) && !ts.isExternalModuleReference(n.moduleReference) && ts.isQualifiedName(n.moduleReference)) {
                let q: ts.EntityName = n.moduleReference;
                const members: ts.QualifiedName[] = [];
                while (ts.isQualifiedName(q)) {
                    members.unshift(q);
                    q = q.left;
                }
                if (GLOBALS.has(q.text) && isGlobal(q)) at(q.text);
                for (const x of members) took(x.right.text, () => ts.isIdentifier(x.left) && isMath(x.left), at);
                // RW-A5: import m = RegExp.$1
                for (const x of members) tookStatic(x.right.text, () => ts.isIdentifier(x.left) && isRegExp(x.left, x.right.text), at);
            }
            ts.forEachChild(n, visit);
        };
        visit(sf);
    }
    return { found, program };
}

const rel = (p: string) => relative(ROOT, p);
/** R8T-B1: the source files under `dir` at any depth and in any directory, whatever their TypeScript or JavaScript extension (`.mts`, `.cts`, `.tsx` do not end in `.ts`) */
const sources = (dir: string) => files(dir, [], true).filter((f) => /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/i.test(f));
const src = (pkg: string, sub = 'src') => sources(join(ROOT, 'packages', pkg, sub));

/**
 * The text of a source file as the other tests see it: with the mutant of UC_MUTANT (spec 09 §2, `scripts/mutants.ts`)
 * when it is in that file, as the plugin of `vitest.config.ts` serves it, so that a mutant which adds an import, a
 * global or a `catch` is seen (the scans read the files themselves, past the plugin; R9T-B3, as keyed.test.ts does).
 */
function sourceText(file: string): string {
    const text = readFileSync(file, 'utf8');
    const m = process.env.UC_MUTANT ? (JSON.parse(process.env.UC_MUTANT) as { file: string; find: string; replace: string }) : undefined;
    return m && file === join(ROOT, m.file) && text.includes(m.find) ? text.replace(m.find, m.replace) : text;
}

/**
 * ENG-1's import rule for the ot package, whose sources are under `dir`: a specifier that starts with ./ and, resolved
 * against the importing file, lands under `dir` (R10T-B3: `./../../protocol/src/index` starts with ./ and is another
 * package)
 */
const importsItself = (dir: string) => (spec: string, file: string): boolean => {
    if (!spec.startsWith('./')) return false;
    const to = relative(dir, resolve(dirname(file), spec));
    return to === '' || (!to.startsWith('..') && !isAbsolute(to));
};

function check(list: string[], allowed: (spec: string, file: string) => boolean): string[] {
    const bad: string[] = [];
    for (const f of list) for (const spec of imports(sourceText(f), f)) if (!allowed(spec, f)) bad.push(`${rel(f)} imports ${spec}`);
    return bad;
}

/**
 * Reviewer B's forms of reading the clock, randomness, the environment or the locale (round 9, R9T-B1,
 * `.review-scratch/r9-ot-b/mk-purity-tree.mjs`), each the whole text of a file: the scan must report every one.
 */
const WORD_FORMS: [string, string][] = [
    ['w_date_new', 'export const a = () => new Date();'],
    ['w_date_now', 'export const a = () => Date.now();'],
    ['w_global_date', 'export const a = () => (global as any).Date.now();'],
    ['w_self_date', 'export const a = () => (self as any).Date.now();'],
    ['w_window_date', 'export const a = () => (window as any).Date.now();'],
    ['w_this_date', 'export const a = function (this: any) { return this.Date.now(); };'],
    ['w_globalThis_date', 'export const a = () => (globalThis as any).Date.now();'],
    ['w_math_random', 'export const a = () => Math.random();'],
    ['w_math_random_str', "export const a = () => (Math as any)['random']();"],
    ['w_math_destructured', 'export const a = () => { const { random } = Math; return random(); };'],
    ['w_math_alias', 'export const M = Math; export const a = () => (M as any).random();'],
    ['w_crypto', 'export const a = () => crypto.getRandomValues(new Uint8Array(1));'],
    ['w_process_env', 'export const a = () => process.env.HOME;'],
    ['w_process_hrtime', 'export const a = () => process.hrtime();'],
    ['w_performance', 'export const a = () => performance.now();'],
    ['w_settimeout', 'export const a = () => setTimeout(() => 1, 1);'],
    ['w_setimmediate', 'export const a = () => setImmediate(() => 1);'],
    ['w_queuemicrotask', 'export const a = () => queueMicrotask(() => 1);'],
    ['w_temporal', 'export const a = () => (globalThis as any).Temporal;'],
    ['w_temporal_bare', 'declare const Temporal: any; export const a = () => Temporal.Now.instant();'],
    ['w_navigator', 'declare const navigator: any; export const a = () => navigator.language;'],
    ['w_document', 'declare const document: any; export const a = () => document.cookie;'],
    ['w_location', 'declare const location: any; export const a = () => location.href;'],
    ['w_localstorage', 'declare const localStorage: any; export const a = () => localStorage.getItem("x");'],
    ['w_deno', 'declare const Deno: any; export const a = () => Deno.env.get("X");'],
    ['w_bun', 'declare const Bun: any; export const a = () => Bun.env.X;'],
    ['w_import_meta_env', 'export const a = () => (import.meta as any).env;'],
    ['w_intl', 'export const a = () => new Intl.Collator().compare("a", "b");'],
    ['w_tolocalelower', 'export const a = (s: string) => s.toLocaleLowerCase();'],
    ['w_tolocaleupper', "export const a = (s: string) => s.toLocaleUpperCase('tr');"],
    ['w_tolocalestring', 'export const a = (n: number) => n.toLocaleString();'],
    ['w_tolocaledatestring', 'export const a = () => 1 .toLocaleDateString;'],
    ['w_localecompare', 'export const a = (x: string, y: string) => x.localeCompare(y);'],
    ['w_localecompare_str', "export const a = (x: any, y: string) => x['localeCompare'](y);"],
    ['w_sort_localeCompare_ref', 'export const a = (xs: string[]) => xs.sort(String.prototype.localeCompare);'],
    ['w_eval', 'export const a = () => (0, eval)("Date.now()");'],
    ['w_function', 'export const a = () => new Function("return Date.now()")();'],
    ['w_atomics', 'export const a = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);'],
    ['w_date_in_template', 'export const a = () => `${Date.now()}`;'],
    ['w_date_after_slashes_in_string', 'export const a = (): number => { const u = "http://x"; return Date.now(); };'],
    ['w_date_between_comment_marks_in_strings', 'const open = "/*"; export const a = (): number => Date.now(); const close = "*/";'],
    ['w_date_unicode_escape', 'export const a = () => (globalThis as any)["\\u0044ate"].now();'],
    ['w_new_Date_paren', 'export const a = () => new (Date)();'],
    ['w_Date_via_alias', 'const D = Date; export const a = () => D.now();'],
    ['w_object_getprop_Date', 'export const a = () => Reflect.get(Object.getPrototypeOf(async function () {}).constructor, "x");'],
    // and these: a local Math typed as the library's, a Date member taken by destructuring from the global object
    ['x_math_typed', 'export const a = (m: Math) => m.random();'],
    ['x_globalthis_destructured', 'export const a = () => { const { Date: D } = globalThis; return D.now(); };'],
    ['x_shorthand', 'export const a = () => ({ Date }).Date.now();'],
    ['x_class_extends', 'export class T extends Date {}'],
    ['x_math_assign_destructured', 'let random: () => number; export const a = () => { ({ random } = Math); return random(); };'],
    // R10T-B1 (reviewer B's p4b P1, p4c): instantiation expressions, which run as the value they instantiate
    ['x_inst_date', 'export const a = (): number => (Date<number>).now();'],
    ['x_inst_timer', 'export const a = () => (setTimeout<[number]>)(() => 1, 1, 2);'],
    ['x_inst_math', 'export const a = (): number => (Math.random<never>)();'],
    ['x_inst_microtask', 'export const a = () => (structuredClone<number>)(1) + (queueMicrotask<[]> as unknown as number);'],
];
/**
 * R11T-B1, R11T-B2 (round 11 reviewer B's p4f F1 and F2): destructuring with a computed key, in a parameter, its
 * default, a for-of; `import x = A.b`, also exported (tsc refuses `Date.now` as a namespace, TS2702, but esbuild, which
 * vitest runs, emits `const now = Date.now`); globals that read the clock through a timeout, the collector, the network
 * or the host's channels, and the stack the host writes
 */
const WORD_FORMS_R11: [string, string][] = [
    ['r11_import_equals_member', '// @ts-ignore\nimport now = Date.now;\nexport const t = (): number => now();'],
    ['r11_import_equals_member_math', '// @ts-ignore\nimport rnd = Math.random;\nexport const t = (): number => rnd();'],
    ['r11_export_import_equals_member', '// @ts-ignore\nexport import now = Date.now;'],
    ['r11_destructure_computed_literal', "export const t = (): number => { const { ['random']: r } = Math; return r(); };"],
    ['r11_destructure_computed_constant', "export const t = (): number => { const k = 'random'; const { [k]: r } = Math; return r(); };"],
    ['r11_destructure_computed_literal_assign', "let r: () => number; export const t = (): number => { ({ ['random']: r } = Math); return r(); };"],
    ['r11_destructure_param_typed', 'export const f = ({ random }: Math): number => random();'],
    ['r11_destructure_param_default', 'export const f = ({ random } = Math): number => random();'],
    ['r11_destructure_for_of', 'export const t = (): number => { let x = 0; for (const { random } of [Math]) x += random(); return x; };'],
    ['r11_destructure_for_of_assign', 'let random: () => number; export const t = (): number => { for ({ random } of [Math]); return random(); };'],
    ['r11_destructure_nested', 'export const t = (): number => { const { m: { random } } = { m: Math }; return random(); };'],
    ['r11_destructure_param_locale', 'export const f = ({ localeCompare }: string): unknown => localeCompare;'],
    ['r11_abort_signal_timeout', 'export const t = () => AbortSignal.timeout(1);'],
    ['r11_abort_controller', 'export const t = () => new AbortController();'],
    ['r11_weakref_deref', 'export const t = (o: object) => new WeakRef(o).deref();'],
    ['r11_finalization_registry', 'export const t = (o: object) => new FinalizationRegistry(() => 1).register(o, 1);'],
    ['r11_websocket', 'export const t = () => new WebSocket("ws://x");'],
    ['r11_xmlhttprequest', 'export const t = () => new XMLHttpRequest();'],
    ['r11_event_source', 'export const t = () => new EventSource("x");'],
    ['r11_message_channel', 'export const t = () => new MessageChannel();'],
    ['r11_broadcast_channel', 'export const t = () => new BroadcastChannel("x");'],
    ['r11_post_message', 'export const t = () => postMessage(1);'],
    ['r11_error_stack', 'export const t = (): string | undefined => new Error().stack;'],
    ['r11_error_capture_stack', 'export const t = (o: object) => (Error as any).captureStackTrace(o);'],
    ['r11_error_stack_limit', "export const t = () => { (Error as any)['stackTraceLimit'] = 0; };"],
];
/**
 * R11T-B1: what ENG-1 says the scan does not see (08 ENG-1): a pattern whose value the checker does not type as
 * `Math` (a catch binding is `any` or `unknown`), and these controls, which it must not report
 */
const CONTROLS_R11: [string, string][] = [
    ['r11_control_local_math', 'export const t = (m: { random(): number }): number => { const { random } = m; return random(); };'],
    ['r11_control_local_names', 'export const t = (open: number, close: number, origin: string): string => `${open + close}${origin}`;'],
    ['r11_control_member_names', 'export const t = (o: { open(): number; stack: number[] }): number => o.open() + 1;'],
];
const UNSEEN_R11: [string, string][] = [
    ['r11_unseen_destructure_catch', 'export const t = (): number => { try { throw Math; } catch ({ random }: any) { return random(); } };'],
    // R12T-B1: a key in brackets that is neither a literal nor of a literal type (08 ENG-1's "看不见")
    ['r12_unseen_bracket_string', 'export const t = (k: string): number => (Math as unknown as Record<string, () => number>)[k]!();'],
    ['r12_unseen_bracket_template_substitution', 'export const t = (k: string): number => (Math as any)[`${k}dom`]();'],
];
/**
 * R12T-B1 (round 12 reviewer B's p4b-eng1-findings): a member read in brackets whose key is of a literal type (a
 * constant, `as const`, a union, an enum member, a member of an `as const` object), for each member ENG-1 sees by a
 * dot; QB4 (B's p4a-eng1): `random` of a value whose type is the library's `Math` by another type than `Math` itself
 */
const WORD_FORMS_R12: [string, string][] = [
    ['r12_bracket_const_literal_type', "const k = 'random';\nexport const t = (): number => Math[k]();"],
    ['r12_bracket_as_const', "export const t = (): number => { const k = 'random' as const; return Math[k](); };"],
    ['r12_bracket_union_literal_type', "export const t = (k: 'random' | 'abs'): number => (Math[k] as () => number)();"],
    ['r12_bracket_enum_member_literal', "enum K { R = 'random' }\nexport const t = (): number => Math[K.R]();"],
    ['r12_bracket_typed_const_obj_prop', "const keys = { r: 'random' } as const;\nexport const t = (): number => Math[keys.r]();"],
    // a template whose substitutions are of literal types is of a literal type too (B's p4a took it for unseen)
    ['r12_bracket_template_literal_type', "export const t = (): number => { const k = 'ran' as const; return (Math as any)[`${k}dom`](); };"],
    ['r12_bracket_const_localeCompare', "const k = 'localeCompare';\nexport const t = (): number => 'a'[k]('b');"],
    ['r12_bracket_const_stack', "const k = 'stack';\nexport const t = (e: Error): unknown => e[k];"],
    ['r12_bracket_const_constructor_to_Function', "const k = 'constructor';\nexport const t = (): number => ({})[k][k]('return Date.now()')() as number;"],
    ['r12_type_param_constraint_member', 'export const t = <T extends Math>(m: T): number => m.random();'],
    ['r12_type_param_constraint_dstr', 'export const t = <T extends Math>(m: T): number => { const { random } = m; return random(); };'],
    ['r12_intersection_member', 'export const t = (m: Math & { x?: 1 }): number => m.random();'],
    ['r12_intersection_dstr', 'export const t = ({ random }: Math & { x?: 1 }): number => random();'],
    ['r12_pick_member', "export const t = (m: Pick<Math, 'random'>): number => m.random();"],
    ['r12_readonly_member', 'export const t = (m: Readonly<Math>): number => m.random();'],
    ['r12_object_freeze_math', 'export const t = (): number => Object.freeze(Math).random();'],
    ['r12_object_freeze_math_dstr', 'export const t = (): number => { const { random } = Object.freeze(Math); return random(); };'],
];
/** R12T-B1, QB4: what reads no member ENG-1 sees, and is not reported */
const CONTROLS_R12: [string, string][] = [
    ['r12_control_bracket_abs', "const k = 'abs';\nexport const t = (): number => Math[k](-1);"],
    ['r12_control_bracket_number', 'export const t = (xs: number[], i: 0 | 1): number => xs[i]!;'],
    ['r12_control_pick_local', "export const t = (m: Pick<{ random(): number; x: 1 }, 'random'>): number => m.random();"],
    ['r12_control_local_interface', 'interface Dice { random(): number }\nexport const t = (d: Dice & { x?: 1 }): number => d.random();'],
    ['r12_control_bracket_key_union_of_names', "export const t = (o: { a: number; b: number }, k: 'a' | 'b'): number => o[k];"],
];
/**
 * The final tidy (wrap-up reviewer A's RW-A5, its S1-S3): RegExp's legacy statics, the realm's last match (the host's), read
 * by a dot, in brackets, through an alias, `typeof RegExp`, destructuring, an assignment pattern, `import x = RegExp.$2`
 */
const WORD_FORMS_RWA5: [string, string][] = [
    ['rwa5_regexp_dollar1', 'export const t = (): string => RegExp.$1;'],
    ['rwa5_regexp_lastmatch', 'export const t = (): string => RegExp.lastMatch;'],
    ['rwa5_regexp_input', 'export const t = (): string => RegExp.input;'],
    ['rwa5_regexp_bracket_amp', "export const t = (): string => RegExp['$&'];"],
    ['rwa5_regexp_bracket_quote', 'export const t = (): string => RegExp["$\'"] + RegExp[\'$`\'];'],
    ['rwa5_regexp_bracket_const', "const k = '$_';\nexport const t = (): string => RegExp[k];"],
    ['rwa5_regexp_as_any', 'export const t = (): string => (RegExp as any).$9;'],
    ['rwa5_regexp_alias', 'const R = RegExp;\nexport const t = (): string => R.leftContext;'],
    ['rwa5_regexp_typeof', "export const t = (r: typeof RegExp): string => r['$+'] + r.lastParen;"],
    ['rwa5_regexp_destructured', 'export const t = (): string => { const { rightContext } = RegExp; return rightContext; };'],
    ['rwa5_regexp_assign_destructured', 'let p: string; export const t = (): string => { ({ lastParen: p } = RegExp); return p; };'],
    ['rwa5_regexp_import_equals', '// @ts-ignore\nimport m = RegExp.$2;\nexport const t = (): string => m;'],
];
/** RW-A5: what reads no legacy static of RegExp, and is not reported: its other members, a match's own result, members of the names elsewhere */
const CONTROLS_RWA5: [string, string][] = [
    ['rwa5_control_regexp_members', "export const t = (s: string): boolean => new RegExp('a', 'g').test(s) && RegExp.prototype.flags !== '' && /x/.source.length > 0;"],
    ['rwa5_control_match_result', 'export const t = (s: string): string | undefined => /(a)(b)/.exec(s)?.[1] ?? s.match(/c/)?.input;'],
    ['rwa5_control_names_elsewhere', 'export const t = (o: { input: string; $1: string; lastMatch: string }): string => { const { input } = o; return input + o.$1 + o.lastMatch; };'],
];
/**
 * RW-A5 (A's S4, S5, S7): what 08 ENG-1 says the scan does not see: `Math` (or `RegExp`) handed to a variable, a type
 * parameter or a parameter whose type is a structural type of the file's own; the member read there is declared by that
 * type, not by the library, and handing a value on is no member read
 */
const UNSEEN_RWA5: [string, string][] = [
    ['rwa5_unseen_math_structural_variable', 'export const t = (): number => { const M: { random(): number } = Math; return M.random(); };'],
    ['rwa5_unseen_math_structural_type_parameter', 'const g = <T extends { random(): number }>(m: T): number => m.random();\nexport const t = (): number => g(Math);'],
    ['rwa5_unseen_math_structural_parameter', 'export const t = (f: (m: { random(): number }) => number = (m) => m.random()): number => f(Math);'],
    ['rwa5_unseen_regexp_structural_variable', 'export const t = (): string => { const R: { $1: string } = RegExp; return R.$1; };'],
];

/** what the scan must not report: comments, strings, members and locals that only share a name */
const CONTROLS: [string, string][] = [
    ['w_date_in_comment_then_code', '/* Date */ export const a = () => 1; // Date.now()\n'],
    ['c_strings', 'export const a = () => ["Date.now()", `Math.random()`, \'process\'];'],
    ['c_members', 'export const a = (o: { Date: number; random(): number; process: string }) => o.Date + o.random() + o.process.length;'],
    ['c_locals', 'export const a = () => { const Date = 1; const process = 2; return Date + process; };'],
    ['c_types', 'export type T = Date; export interface I { d: Date; p: typeof Math.random }'],
    ['c_math', 'export const a = (x: number) => Math.min(x, Math.max(0, Math.imul(x, 3)));'],
    ['c_object_keys', 'export const o = { Date: 1, random: 2, setTimeout: 3 };'],
];
/** reviewer B's import forms (R9T-B1): each imports a module that is not ./ (the reference directive is the control) */
const IMPORT_FORMS: [string, string][] = [
    ['i_comment_in_braces', "import { /* why */ readFileSync } from 'node:fs';\nexport const a = readFileSync;"],
    ['i_line_comment_in_braces', "import {\n  readFileSync, // reads\n  statSync,\n} from 'node:fs';\nexport const a = [readFileSync, statSync];"],
    ['i_import_equals_require', "import fs = require('node:fs');\nexport const a = fs;"],
    ['i_dynamic_backtick', 'export const a = () => import(`node:fs`);'],
    ['i_dynamic_variable', "const spec = 'node:' + 'fs'; export const a = () => import(spec);"],
    ['i_namespace', "import * as fs from 'node:fs';\nexport const a = fs;"],
    ['i_export_star', "export * from 'node:fs';"],
    ['i_type_only', "import type { Stats } from 'node:fs';\nexport type A = Stats;"],
    ['i_alias', 'import { readFileSync as r } from "node:fs";\nexport const a = r;'],
    ['i_tight', "import fs from'node:fs';\nexport const a = fs;"],
    ['i_nospace_braces', "import{readFileSync}from'node:fs';\nexport const a = readFileSync;"],
    ['i_nospace_export', "export{readFileSync}from'node:fs';"],
    ['i_default_and_named', "import fs, { statSync } from 'node:fs';\nexport const a = [fs, statSync];"],
    ['i_dynamic_plain', "export const a = () => import('node:fs');"],
    ['i_dynamic_spaced', "export const a = () => import ( 'node:fs' );"],
    ['i_attributes', "import data from 'node:fs' with { type: 'json' };\nexport const a = data;"],
    ['i_require_call', "declare const require: any;\nexport const a = require('node:fs');"],
    ['i_require_spaced_newline', "declare const require: any;\nexport const a = require(\n  'node:fs'\n);"],
    ['i_createRequire', "import { createRequire } from 'module';\nexport const a = createRequire(import.meta.url)('fs');"],
    ['i_univer', "import { Univer } from '@univerjs/core';\nexport const a = Univer;"],
    ['i_univer_comment', "import { /* x */ Univer } from '@univerjs/core';\nexport const a = Univer;"],
    ['i_pkg_bare', "import x from 'lodash';\nexport const a = x;"],
    ['i_pkg_comment', "import { /* x */ chunk } from 'lodash';\nexport const a = chunk;"],
    ['i_side_effect', "import 'node:fs';"],
    ['i_side_effect_comment_before', "/* x */ import 'node:fs';"],
    ['i_after_statement_same_line', "export const z = 1; import fs from 'node:fs'; export const a = fs;"],
    ['i_export_after_semicolon', "export const z = 1; export { readFileSync } from 'node:fs';"],
    ['x_import_type', "export type S = import('node:fs').Stats;"],
];

describe('dependency rules', () => {
    it('the import scanner sees single-line, multi-line, type-only and re-exporting imports', () => {
        expect([...imports(readFileSync(join(ROOT, 'packages/server/src/room.ts'), 'utf8'))].sort()).toEqual(['@univer-collab/ot', '@univer-collab/protocol', './storage', '@univer-collab/ot', '@univer-collab/protocol', './identity'].sort());
        expect(imports(readFileSync(join(ROOT, 'packages/client/src/univer/capture.ts'), 'utf8'))).toContain('@univerjs/core');
        expect(imports(readFileSync(join(ROOT, 'packages/ot/src/index.ts'), 'utf8'))).toContain('./transform');
        expect(imports('import {\n  a,\n  b as c,\n} from "x";\nconst y = await import(\'z\');\nimport \'w\';\nexport * from "v";')).toEqual(['x', 'z', 'w', 'v']);
    });

    it('R8T-B1: the walk finds every source file at any depth, whatever its TypeScript or JavaScript extension', () => {
        const dir = mkdtempSync(join(tmpdir(), 'purity-walk-'));
        try {
            const names = ['a.ts', 'b.mts', 'c.cts', 'd.tsx', 'e.d.ts', 'f.js', 'g.mjs', 'h.cjs', 'i.jsx', 'J.TS'];
            mkdirSync(join(dir, 'x', 'y'), { recursive: true });
            for (const n of names) writeFileSync(join(dir, 'x', 'y', n), '');
            // and in the directories the walk of the whole repository skips (B's K5)
            const skipped = [join('x', '.hidden', 'k.ts'), join('x', 'dist', 'l.ts'), join('node_modules', 'm.ts')];
            for (const f of skipped) {
                mkdirSync(join(dir, dirname(f)), { recursive: true });
                writeFileSync(join(dir, f), '');
            }
            writeFileSync(join(dir, 'x', 'notes.md'), '');
            writeFileSync(join(dir, 'data.json'), '{}');
            expect(sources(dir).map((f) => relative(dir, f)).sort()).toEqual([...names.map((n) => join('x', 'y', n)), ...skipped].sort());
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('ENG-1 / REQ-A1: the ot package imports nothing but itself and uses no clock, randomness or environment', () => {
        const list = src('ot');
        expect(list.length).toBeGreaterThan(5);
        expect(check(list, importsItself(join(ROOT, 'packages/ot/src')))).toEqual([]);
        expect(impurities(new Map(list.map((f) => [f, sourceText(f)]))).found).toEqual([]);
    });

    it('R9T-B1 / ENG-1: the scan sees every form of reviewer B\'s (and reports none of the controls)', () => {
        const dir = join(ROOT, 'packages/ot/src/__purity_fixtures__');
        const texts = new Map<string, string>([...WORD_FORMS, ...CONTROLS].map(([name, text]) => [join(dir, `${name}.ts`), text]));
        const { found } = impurities(texts);
        const seen = (name: string): string[] => found.filter((f) => f.startsWith(`packages/ot/src/__purity_fixtures__/${name}.ts uses `));
        const missed = WORD_FORMS.filter(([name]) => seen(name).length === 0).map(([name]) => name);
        expect(missed, 'forms the scan does not see').toEqual([]);
        const wrong = CONTROLS.filter(([name]) => seen(name).length !== 0).map(([name]) => `${name}: ${seen(name).join('; ')}`);
        expect(wrong, 'controls the scan reports').toEqual([]);
        // what a few forms are reported as
        expect(seen('w_date_in_template')).toEqual(['packages/ot/src/__purity_fixtures__/w_date_in_template.ts uses Date']);
        expect(seen('w_math_destructured')).toEqual(['packages/ot/src/__purity_fixtures__/w_math_destructured.ts uses Math.random']);
        expect(seen('w_this_date')).toEqual(['packages/ot/src/__purity_fixtures__/w_this_date.ts uses this.Date']);
    });

    it('R11T-B1 / R11T-B2 / ENG-1: the scan sees the forms of reviewer B\'s round 11 (destructuring wherever a pattern takes a value, import-equals of a member, the host\'s globals and stack), none of the controls, and not what ENG-1 says it does not see', () => {
        const dir = join(ROOT, 'packages/ot/src/__purity_fixtures__');
        const texts = new Map<string, string>([...WORD_FORMS_R11, ...CONTROLS_R11, ...UNSEEN_R11].map(([name, text]) => [join(dir, `${name}.ts`), text]));
        const { found } = impurities(texts);
        const seen = (name: string): string[] => found.filter((f) => f.startsWith(`packages/ot/src/__purity_fixtures__/${name}.ts uses `));
        console.log(`R11T-B1 / R11T-B2 the scan, by form:\n${[...WORD_FORMS_R11, ...CONTROLS_R11, ...UNSEEN_R11].map(([name]) => `${name}: ${seen(name).map((f) => f.split(' uses ')[1]).join('; ') || 'not seen'}`).join('\n')}`);
        expect(WORD_FORMS_R11.filter(([name]) => seen(name).length === 0).map(([name]) => name), 'forms the scan does not see').toEqual([]);
        expect(CONTROLS_R11.filter(([name]) => seen(name).length !== 0).map(([name]) => `${name}: ${seen(name).join('; ')}`), 'controls the scan reports').toEqual([]);
        expect(UNSEEN_R11.filter(([name]) => seen(name).length !== 0).map(([name]) => name), 'forms 08 ENG-1 says the scan does not see: if it sees one now, say so there').toEqual([]);
        // what a few are reported as
        expect(seen('r11_import_equals_member')).toEqual(['packages/ot/src/__purity_fixtures__/r11_import_equals_member.ts uses Date']);
        expect(seen('r11_import_equals_member_math')).toEqual(['packages/ot/src/__purity_fixtures__/r11_import_equals_member_math.ts uses Math.random']);
        expect(seen('r11_destructure_param_typed')).toEqual(['packages/ot/src/__purity_fixtures__/r11_destructure_param_typed.ts uses Math.random']);
        expect(seen('r11_error_stack')).toEqual(['packages/ot/src/__purity_fixtures__/r11_error_stack.ts uses stack']);
    });

    it('R12T-B1 / QB4 / ENG-1: the scan sees a member read in brackets whose key is of a literal type (round 12 reviewer B\'s 8 forms: Math.random, localeCompare, stack, constructor) and random of a value typed as the library\'s Math by another type (T extends Math, an intersection, Pick, Readonly, Object.freeze), and none of the controls', () => {
        const dir = join(ROOT, 'packages/ot/src/__purity_fixtures__');
        const texts = new Map<string, string>([...WORD_FORMS_R12, ...CONTROLS_R12].map(([name, text]) => [join(dir, `${name}.ts`), text]));
        const { found } = impurities(texts);
        const seen = (name: string): string[] => found.filter((f) => f.startsWith(`packages/ot/src/__purity_fixtures__/${name}.ts uses `)).map((f) => f.split(' uses ')[1]!);
        expect(WORD_FORMS_R12.filter(([name]) => seen(name).length === 0).map(([name]) => name), 'forms the scan does not see').toEqual([]);
        expect(CONTROLS_R12.filter(([name]) => seen(name).length !== 0).map(([name]) => `${name}: ${seen(name).join('; ')}`), 'controls the scan reports').toEqual([]);
        // what they are reported as
        expect(['r12_bracket_const_literal_type', 'r12_bracket_union_literal_type', 'r12_bracket_enum_member_literal', 'r12_pick_member', 'r12_object_freeze_math_dstr'].map(seen)).toEqual([['Math.random'], ['Math.random'], ['Math.random'], ['Math.random'], ['Math.random']]);
        expect(['r12_bracket_const_localeCompare', 'r12_bracket_const_stack'].map(seen)).toEqual([['localeCompare'], ['stack']]);
        expect(seen('r12_bracket_const_constructor_to_Function')).toEqual(['.constructor', '.constructor']);
    });

    it('RW-A5 / ENG-1: the scan sees RegExp\'s legacy statics (the realm\'s last match: the host\'s) read of RegExp in every way it sees Math.random, none of the controls, and not what ENG-1 says it does not see (Math or RegExp handed on under a structural type)', () => {
        const dir = join(ROOT, 'packages/ot/src/__purity_fixtures__');
        const texts = new Map<string, string>([...WORD_FORMS_RWA5, ...CONTROLS_RWA5, ...UNSEEN_RWA5].map(([name, text]) => [join(dir, `${name}.ts`), text]));
        const { found } = impurities(texts);
        const seen = (name: string): string[] => found.filter((f) => f.startsWith(`packages/ot/src/__purity_fixtures__/${name}.ts uses `)).map((f) => f.split(' uses ')[1]!);
        expect(WORD_FORMS_RWA5.filter(([name]) => seen(name).length === 0).map(([name]) => name), 'forms the scan does not see').toEqual([]);
        expect(CONTROLS_RWA5.filter(([name]) => seen(name).length !== 0).map(([name]) => `${name}: ${seen(name).join('; ')}`), 'controls the scan reports').toEqual([]);
        expect(UNSEEN_RWA5.filter(([name]) => seen(name).length !== 0).map(([name]) => name), 'forms 08 ENG-1 says the scan does not see: if it sees one now, say so there').toEqual([]);
        // what they are reported as
        expect(['rwa5_regexp_dollar1', 'rwa5_regexp_lastmatch', 'rwa5_regexp_input', 'rwa5_regexp_bracket_amp', 'rwa5_regexp_destructured', 'rwa5_regexp_import_equals'].map(seen)).toEqual([['RegExp.$1'], ['RegExp.lastMatch'], ['RegExp.input'], ['RegExp.$&'], ['RegExp.rightContext'], ['RegExp.$2']]);
        expect(seen('rwa5_regexp_bracket_quote')).toEqual(["RegExp.$'", 'RegExp.$`']);
    });

    it('R9T-B1 / ENG-1 / REQ-A1: the import scan sees every import form of reviewer B\'s: a specifier that is not ./ is reported, and one that is not a literal is', () => {
        const missed: string[] = [];
        for (const [name, text] of IMPORT_FORMS) {
            const specs = imports(text, `${name}.ts`);
            if (!specs.some((x) => !x.startsWith('./'))) missed.push(`${name}: ${JSON.stringify(specs)}`);
        }
        expect(missed).toEqual([]);
        // the control: a reference directive imports nothing
        expect(imports('/// <reference types="node" />\nexport const a = 1;\n')).toEqual([]);
        expect(imports("const spec = 'node:' + 'fs'; export const a = () => import(spec);")).toEqual(['<computed: import(spec)>']);
        expect(imports("import {\n  readFileSync, // reads\n  statSync,\n} from 'node:fs';")).toEqual(['node:fs']);
    });

    it('R10T-B2 / ENG-1: a script file of the program that redeclares or merges with a global hides no use of it, and is reported itself (its declarations are globals)', () => {
        // reviewer B's p4b P2: each declaration below, in a file that is not a module, made the global's every use in
        // the other files resolve to a declaration that is not the library's
        const dir = join(ROOT, 'packages/ot/src/__purity_fixtures__');
        const user = join(dir, 'user.ts');
        const script = join(dir, 'globals.ts');
        const cases: [string, string, string][] = [
            ['var Date: DateConstructor;', 'export const now = (): number => Date.now();', 'Date'],
            ['namespace Date { }', 'export const now = (): number => Date.now();', 'Date'],
            ['interface Date { extra?: number }', 'export const now = (): number => Date.now();', 'Date'],
            ['var process: any;', 'export const env = (): unknown => process.env;', 'process'],
            ['function setTimeout(f: () => void): number { f(); return 0; }', 'export const later = (): number => setTimeout(() => 1);', 'setTimeout'],
        ];
        for (const [decl, use, name] of cases) {
            const { found } = impurities(new Map([[user, use], [script, decl]]));
            expect(found, decl).toContain(`packages/ot/src/__purity_fixtures__/user.ts uses ${name}`);
            expect(found.filter((f) => f.startsWith('packages/ot/src/__purity_fixtures__/globals.ts ')), decl).not.toEqual([]);
        }
        // the controls: a module that declares a local of the same name uses no global, and is no script
        const { found } = impurities(new Map([[user, 'export const now = (): number => Date.now();'], [script, 'const Date = { now: (): number => 1 };\nexport const d = Date.now();']]));
        expect(found).toEqual(['packages/ot/src/__purity_fixtures__/user.ts uses Date']);
    });

    it('R10T-B3 / ENG-1: the ot package\'s import rule is where a ./ specifier lands, not how it starts: one that leaves packages/ot/src is reported, in every form of import', () => {
        // reviewer B's p4b P3: `./../../protocol/src/index` starts with ./ and is the protocol package
        const root = mkdtempSync(join(tmpdir(), 'purity-r10t-b3-'));
        try {
            const dir = join(root, 'packages', 'ot', 'src');
            mkdirSync(join(dir, 'sub'), { recursive: true });
            const forms: [string, string, boolean][] = [
                ['leaves_import', "import { x } from './../../protocol/src/index';\nexport const a = x;", true],
                ['leaves_export_from', "export { x } from './../../protocol/src/index';", true],
                ['leaves_dynamic', "export const a = () => import('./../../server/src/room');", true],
                ['leaves_equals', "import p = require('./../../protocol/src/index');\nexport const a = p;", true],
                ['leaves_type', "import type { X } from './../../protocol/src/index';\nexport type A = X;", true],
                ['leaves_node_modules', "import x from './../../../node_modules/ws/index.js';\nexport const a = x;", true],
                ['leaves_to_sibling_dir', "import x from './../src2/index';\nexport const a = x;", true],
                ['leaves_import_type', "export type S = import('./../../protocol/src/index').X;", true],
                ['inside_sibling', "import { x } from './sub/../types';\nexport const a = x;", false],
                ['inside_sub', "export * from './sub/deep';", false],
                ['inside_dot', "import x from './';\nexport const a = x;", false],
            ];
            const files = forms.map(([name, text]) => {
                const f = join(dir, `${name}.ts`);
                writeFileSync(f, text);
                return f;
            });
            const bad = check(files, importsItself(dir));
            const reported = (name: string): boolean => bad.some((b) => b.startsWith(`${relative(ROOT, join(dir, name))}.ts imports `));
            expect(forms.filter(([name, , leaves]) => reported(name) !== leaves).map(([name]) => name)).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('REQ-A2: protocol and server do not depend on Univer', () => {
        expect(check(src('protocol'), (s) => s.startsWith('./') || s === '@univer-collab/ot')).toEqual([]);
        expect(check(src('server'), (s) => s.startsWith('./') || s === '@univer-collab/ot' || s === '@univer-collab/protocol' || s.startsWith('node:') || s === 'ws')).toEqual([]);
    });

    it('ENG-2 / REQ-A4: in the client, only src/univer touches Univer, and only its Apache-2.0 core and sheets packages', () => {
        const all = src('client');
        const adapters = all.filter((f) => rel(f).startsWith('packages/client/src/univer/'));
        const rest = all.filter((f) => !adapters.includes(f));
        expect(adapters.length).toBeGreaterThan(3);
        expect(check(rest, (s) => s.startsWith('./') || s === '@univer-collab/ot' || s === '@univer-collab/protocol')).toEqual([]);
        expect(check(adapters, (s) => s.startsWith('./') || s.startsWith('../') || s === '@univer-collab/ot' || s === '@univerjs/core' || s === '@univerjs/sheets')).toEqual([]);
        // and the session does not reach around the Editor interface
        expect(imports(readFileSync(join(ROOT, 'packages/client/src/session.ts'), 'utf8')).filter((s) => s.includes('univer/'))).toEqual([]);
    });

    it('ENG-3 / REQ-G5: no proprietary Univer package is named anywhere in sources, manifests or the lockfile', () => {
        const pro = ['@univerjs', 'pro'].join('-');
        const where = [...files(join(ROOT, 'packages')), ...files(join(ROOT, 'scripts')), ...files(join(ROOT, 'probes')), join(ROOT, 'package.json'), join(ROOT, 'pnpm-lock.yaml'), join(ROOT, 'vitest.config.ts')];
        const bad = where.filter((f) => existsSync(f) && readFileSync(f, 'utf8').includes(pro)).map(rel);
        expect(bad).toEqual([]);
        // the installed tree holds none either
        const scope = join(ROOT, 'node_modules', pro);
        expect(existsSync(scope)).toBe(false);
        const store = join(ROOT, 'node_modules/.pnpm');
        if (existsSync(store)) expect(readdirSync(store).filter((n) => n.startsWith(`${pro}+`))).toEqual([]);
    });

    it('ENG-4: every Univer package is pinned to one exact version, the same for all', () => {
        const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        const univer = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }).filter(([name]) => name.startsWith('@univerjs/'));
        expect(univer.length).toBeGreaterThanOrEqual(2);
        for (const [name, version] of univer) expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
        expect(new Set(univer.map(([, v]) => v)).size).toBe(1);
        // what tests and docs call "the Univer version" is the installed one
        const installed = JSON.parse(readFileSync(join(ROOT, 'node_modules/@univerjs/core/package.json'), 'utf8')) as { version: string };
        expect(installed.version).toBe(univer[0]![1]);
    });

    it('ENG-7: the room, the hub, the session, the protocol, the file storage and the transport have no catch block that goes on as if nothing happened, except the ones listed', () => {
        // Every `catch` in these files is listed with what it does instead of hiding the failure. A new one
        // must be added here, which is where a reviewer sees it.
        const expected: Record<string, number> = {
            // anything thrown inside the queue -> fail(); closing a dead connection;
            // a clientId that throws when a join derives the id -> the hello is
            // refused (INTERNAL), the room's error event says why (REQ-S74); a stored snapshot the model cannot copy or
            // write -> the room is not opened, with that as the reason (REQ-S81, R7P-B2). Round 10 (REQ-S124): an append
            // failure goes to the ledger and fail() through protocol's `settle`, which has no catch of its own here.
            // Round 12 of the protocol (05 REQ-P57, R12P-B1): `observe` and `handleRejection` are protocol's `quietly`
            // and `whenRejected`, and their three catch blocks (`observe`, `handleRejection`, `attach`) went with them
            // Round 14 (05 REQ-P62, R14P-A3): the clientId of a join and the connections of `disconnectAll` go through
            // protocol's `attempt` (two catch blocks fewer); the other two give what they caught to `handled` first
            'packages/server/src/room.ts': 2,
            // a failed open read by unload / close / idle (x3: the opener already answered INTERNAL); load -> INTERNAL; leaving after the connection is gone -> reported to onError (REQ-S142, R12P-A5: it was swallowed); handler -> INTERNAL; the transport's send throws ->
            // reported to onError, the connection dismissed (REQ-S32); the transport's close throws -> reported to onError;
            // the room's clientId throws -> INTERNAL, reported to onError (REQ-S74).
            // onError itself is called through room.ts's `observe` (R5P-B3). Round 10 (REQ-S123): authenticate -> INTERNAL
            // through protocol's `settle`
            // Round 14 (05 REQ-P62, R14P-A3): the transport's send and close and the room's clientId go through protocol's
            // `attempt` (three catch blocks fewer: a rejected promise they threw ended the process); every other one gives
            // what it caught to `handled` first (`outside.r14.test.ts`)
            'packages/server/src/hub.ts': 6,
            // flush in pump / before a remote entry / at a digest check -> resync (x3); send -> drop the wire;
            // closing a closed wire; flush before a reload (the state is replaced anyway); load -> fatal; apply -> resync;
            // anything thrown while a message is handled -> resync. Round 10 (05 REQ-P51, 07 REQ-C63..C67): everything else
            // the session calls of its caller's (a listener, the editor's flush when stopping and in `flushEditor`, the
            // token function, `connect`, `random`, `schedule`, `newKey`, `firstSeq`, `digest`, the unsubscribe functions)
            // goes through protocol's `attempt` and `quietly`, which have no catch here; so does the intake copy of what
            // the editor hands over (round 12, 07 REQ-C71: what cannot be copied is told, CAPTURE_FAILED). Round 16 (07 REQ-C84,
            // R16P-B2): `halting` ends a step at the session's own HALT (a close() inside a host call), and rethrows anything
            // else; `guard` and `onCheck` rethrow HALT. Round 17 (07 REQ-C85, R17P-B2; no new catch, 05 REQ-P62):
            // `copyHanded` puts back what a copy that threw changed (the host's stack ran out) in a `finally`, and `fatal`
            // shuts the session in one when its stop threw on the way; the throw goes on. Round 21 (07 REQ-C71, R21P-B1):
            // `stackOut` reads what a copy threw with intrinsics only, in a `try` of its own (no function of the session's
            // compiled lazily inside the guard, which ran out of stack and was taken for "not the stack"): what throws there
            // is the host's (a revoked Proxy, a trap), handed to `handled`, and the element is no operation
            'packages/client/src/session.ts': 11,
            // `reasonOf` (REQ-P46, round 9): a value String cannot convert is named by Object.prototype.toString, and one
            // that cannot be named at all is "an unreadable value" (it describes a failure being handled, it must not
            // throw); a frame JSON.parse refuses -> "frame is not JSON". Round 10: `attempt` (REQ-P51) hands what a
            // caller's function threw to its caller as a value, which decides (every other guarded call of the session
            // and the server, `drawSalt`'s and `shownValue`'s included, goes through it). Round 12 (05 REQ-P57, R12P-B1):
            // `attach` (it took `whenRejected`'s place, the one rule's only catch): a value the intrinsic `then` cannot be
            // applied to (no promise; one whose species cannot be made, LIM-113) gets no handler, and the caller goes on
            // with what it can still do; reading or calling a thenable's own `then` goes through `attempt`. Round 16 (05
            // REQ-P65, R16P-B3): `boxedString`: the intrinsic brand check of String.prototype.valueOf throws for anything but
            // a String object, which is the answer "not one"
            'packages/protocol/src/index.ts': 6,
            // `lookUp`: only "no such file" is "not there", anything else is thrown (REQ-S50); `discard`: the removal of
            // a temporary file is best effort (only the file made there, REQ-S26), the error being handled is the one thrown; `entryOf`: a line JSON cannot
            // parse is no entry -> the load throws `corrupt log`; `syncLevels`: a level this process may not open ends
            // the walk (LIM-48), anything else is thrown (REQ-S62); `placeNew` (a new file put in place): the copy is removed, rethrown;
            // `open`: a log that is gone refuses the document (REQ-S52), anything else is thrown; its fstat failing:
            // the descriptor is closed, rethrown; a snapshot JSON cannot parse -> `corrupt snapshot`; `append`: the
            // line is taken back, the document forgotten, rethrown; that truncation failing: the next load reads the
            // log again (REQ-S25); `compact`, the rewrite of the log: the copy is removed, rethrown (REQ-S26);
            // `identityOf`: the root (or a level) that is not there is null, anything else is thrown (REQ-S50, REQ-S66);
            // `fresh` (a new log, a temporary file, made exclusively): a file that is there after all (EEXIST) fails
            // the call with what happened, anything else is thrown (REQ-S97, REQ-S113); `create` linking its snapshot to its name: a name that is there (EEXIST) is a
            // document that exists, anything else is thrown (REQ-S97); `newTemp` (R11SA-3, REQ-S119): what cannot be taken
            // away from a temporary name fails the call (a directory, with a message that says so), "nothing there" goes on;
            // `restore` (R11SA-5, REQ-S115): a snapshot text put back without its revision that is no snapshot is taken, and
            // refused when it is loaded (`corrupt snapshot` moved from `read` to `snapshotOf`, which both storages use).
            // Round 12: `obstacle` (R12SA-6, REQ-S119): what is at a temporary name that cannot be told is "something", the
            // system's reason says the rest; `clear` (R12SA-2, REQ-S139): what a load cannot take away from a temporary
            // name is told to the operator, "nothing there" goes on; `saveSnapshot` (R12SA-3, REQ-S140): a rewrite of the
            // log that fails after the snapshot is stored is told to the operator and not tried again for a while, a
            // refusal of the document (REQ-S52) is rethrown; `create` (QA4, REQ-S138): a symbolic link at the log fails the
            // call with what it is, anything else is thrown. Round 13: `lookAt` (R13SA-2, REQ-S148): nothing at a name is
            // null, anything else is thrown (REQ-S50); `openHere` (REQ-S148): a symbolic link at a document's file fails the
            // load with what it is, anything else is thrown; `newTemp` (R12SA-2, QA2 of round 13, REQ-S139): what is at a
            // temporary name is told to the operator, and rethrown; `sharing` (R13SA-1, QA3 of round 13, REQ-S137): the
            // other document's log that is not there shares nothing, anything else is thrown; `compact` (R13SA-4, REQ-S149):
            // a rename that reports an error is judged by what is at the log's name, and a look there that fails forgets the
            // document and tells the operator; a directory fsync that fails after the rename is told, the record stays
            // the disk's and asks for the sync (REQ-S51). Round 14: `saveSnapshot` (QA1, REQ-S140): the read-only log
            // that cannot be closed after the snapshot is stored is told to the operator, the call's own outcome stays;
            // `compact` (R14SA-1, REQ-S149 point 4): a look at the log's name that fails after the rename forgets the
            // document and tells the operator, a refusal of the document is rethrown. Round 15 (no new catch): `placeNew`
            // (R15SA-1, R15SB-1, REQ-S139) also tells the operator of a temporary snapshot that cannot be made whole for a
            // lasting reason (its code), and rethrows; `openHere` (QA3 of round 15, REQ-S157 point 3): a symbolic link
            // found after an open that failed otherwise fails the load as one. Round 16 (four more): `cleanUp` (R16SA-3,
            // R16SA-5, R16SB-1, R16SB-2, REQ-S174): a clean-up step after the call failed (a close, a removal, an undo) is
            // taken, and what it throws dropped: the call is already failing with the first failure, which it rethrows;
            // `read` (R16SA-2, REQ-S37): a rename that sets the log aside and fails is judged by what is at the name (passed
            // over, or the load fails and says why); the new log that cannot be made, or the notice that throws, undoes the
            // set-aside (through `cleanUp`) and is rethrown; `toldOfDone` (R16SA-2, REQ-S27 step 3): a notice that throws
            // undoes the new log (through `cleanUp`) and is rethrown. Round 17 (no new catch): `read`'s rename catch also
            // takes a rename that reported an error and was made all the same for one made (R17SA-1, REQ-S37), and the
            // look at the name the log went to fails inside the undo; `noFileAt` (R17SB-1, REQ-S174 point 1): the look at
            // a name whose open failed goes through `cleanUp`, what it throws dropped
            'packages/server/src/storage.ts': 33,
            // `verify` throws -> the connection is refused with 500 (R4S-5); a text message the engine cannot make into
            // a string -> that connection is closed with 1009 and onError is told (REQ-S69, R7SB-4); `handleUpgrade`
            // throws (a socket given to ws already) -> reported to onError, the socket left alone (REQ-S112); the
            // dispatcher cannot be put on again -> reported to onError (REQ-S112); `dispatch` (R11SB-4): a request or a
            // socket that cannot be looked at or answered (emitted by hand) -> reported to onError, left alone (REQ-S112);
            // `quietly` (REQ-S117): the dispatcher's listeners of the connections and the requests note nothing for what
            // they cannot look at, and throw nothing out of the caller's server; `alone` (R13SB-2, REQ-S136): a request or
            // an answer of 'checkExpectation' or 'checkContinue' that cannot be looked at (emitted by hand) is not answered;
            // `hub.accept` throws (QB2 of round 14, REQ-S112 point 2) -> the connection is ended and onError is told;
            // `failureOf` (R15SB-4, REQ-S160): what a caller's 'newListener' or 'removeListener' listener throws at a
            // listener put on or taken off is kept, the steps after it are taken, and then it is thrown (`steps`: a failed
            // attach, a close() that rejects) or told to onError (`arrival`, REQ-S159 point 3). Round 16 (no new catch):
            // `hold` and `release` (R16SB-3, REQ-S175) go through `quietly`
            'packages/server/src/ws.ts': 9,
            // R9T-B3: `validateOp` and `validateOps` (02 REQ-M52): anything thrown while an operation or the list is
            // read is a refusal with a fixed text (UNREADABLE_OP, UNREADABLE_OPS), whatever was thrown; the caller (room,
            // session, editor) handles the refusal as any other (rejects the submit, resyncs). No inconsistency is hidden:
            // the value itself is refused
            'packages/ot/src/validate.ts': 2,
            // R9T-B3: `transform`, `transformSeq` unmetered and metered: a `Conflict` is the conflict result, an `OverBudget`
            // (metered) is `exceeded`; anything else is thrown again
            'packages/ot/src/transform.ts': 3,
        };
        for (const [file, n] of Object.entries(expected)) {
            // R10T-B4: the forms besides catch clauses and .catch members are counted in packages/ot/src (08 ENG-7)
            const found = catches(sourceText(join(ROOT, file)), file, file.startsWith('packages/ot/src/'));
            expect(found, `${file}: number of catch blocks changed; review each one against ENG-7 and update this list`).toBe(n);
        }
        // R9T-B3: every file of packages/ot/src with a catch clause is in the list (the other packages' files are
        // not yet: their owners' to list, see the triage record of round 9)
        const outside = src('ot').filter((f) => catches(sourceText(f), f) > 0 && !(rel(f) in expected)).map(rel);
        expect(outside, 'catch clauses in packages/ot/src that ENG-7 does not list').toEqual([]);
    });

    it('R10T-B4 / R11T-B3 / R11T-B6 / ENG-7: in packages/ot/src the count also sees the other ways of handling a failure: a key `catch` by a template or a constant, a destructured catch, .then with a handler, a finally that returns, breaks or continues, Promise.allSettled, Promise.any, Promise.race', () => {
        // reviewer B's p4b P4: each of these goes on after a failure as a catch clause does, and none was counted
        const forms: [string, string][] = [
            ['[`catch`] template key', 'export const a = (p: any) => p[`catch`](() => 0);'],
            ["const k = 'catch'; p[k]", "export const a = (p: any) => { const k = 'catch'; return p[k](() => 0); };"],
            ['a constant of another module\'s type', "type K = 'catch'; declare const k: K; export const a = (p: any) => p[k](() => 0);"],
            ['destructured { catch: c }', 'export const a = (p: any) => { const { catch: c } = p; return c.call(p, () => 0); };'],
            ["destructured { 'catch': c }", "export const a = (p: any) => { const { 'catch': c } = p; return c.call(p, () => 0); };"],
            ['destructuring assignment ({ catch: c } = p)', 'let c: unknown; export const a = (p: any) => { ({ catch: c } = p); return c; };'],
            ['.then(undefined, handler)', 'export const a = (p: Promise<number>) => p.then(undefined, () => 0);'],
            ['.then(f, handler)', 'export const a = (p: Promise<number>) => p.then((x) => x, () => 0);'],
            ["['then'](f, handler)", "export const a = (p: Promise<number>) => p['then']((x) => x, () => 0);"],
            ['finally { return }', 'export const a = (): number => { try { return f(); } finally { return 1; } };\ndeclare function f(): number;'],
            ['finally { break }', 'export const a = (): number => { for (;;) { try { f(); } finally { break; } } return 1; };\ndeclare function f(): number;'],
            ['finally { continue }', 'export const a = (): number => { let n = 0; for (; n < 2; n++) { try { f(); } finally { continue; } } return n; };\ndeclare function f(): number;'],
            ['finally { break outer }', 'export const a = (): number => { outer: for (;;) { try { f(); } finally { for (;;) break outer; } } return 1; };\ndeclare function f(): number;'],
            ['Promise.allSettled', 'export const a = (p: Promise<number>) => Promise.allSettled([p]);'],
            // R11T-B6 (reviewer B's p5: scan mutants P01, P04, P06, P08 left every fixture as it was)
            ['P01: finally { continue outer } out of a labelled loop', 'export function f(): void { outer: for (let i = 0; i < 2; i++) { try { throw new Error("x"); } finally { continue outer; } } }'],
            ['P04: for ({ catch: c } of list)', 'declare const list: Promise<number>[]; let c: any; export function f(): void { for ({ catch: c } of list) { c(() => 0); } }'],
            ['P06: a key of a union of literal types that holds "catch"', 'export const a = (p: any, k: "catch" | "then") => p[k](() => 0);'],
            ['P08: (Promise as any)["allSettled"]', 'export const a = (ps: Promise<number>[]) => (Promise as any)["allSettled"](ps);'],
            // R11T-B3 (reviewer B's p4f F3): settling with one promise drops what the others throw; a spread may hold a second handler
            ['Promise.any', 'export const a = (p: Promise<number>) => Promise.any([p, Promise.resolve(1)]);'],
            ['Promise.race', 'export const a = (p: Promise<number>) => Promise.race([p, Promise.resolve(1)]);'],
            ["Promise['race']", "export const a = (p: Promise<number>) => Promise['race']([p]);"],
            ['Promise.any through a local constant', 'const P = Promise; export const a = (p: Promise<number>) => P.any([p]);'],
            ['.then(...handlers)', 'export const a = (p: Promise<number>, h: [(x: number) => number, () => number]) => p.then(...h);'],
        ];
        expect(forms.filter(([, text]) => catches(text, 'x.ts') !== 1).map(([name, text]) => `${name}: ${catches(text, 'x.ts')}`)).toEqual([]);
        // P10 (reviewer B's p5): a catch clause and a finally that returns are two
        expect(catches('export function f(g: () => void): number { try { g(); } catch (e) { void e; } finally { return 0; } }', 'x.ts')).toBe(2);
        // and what goes on after nothing: a finally that only tidies up, a break or return of its own loop or function,
        // .then with one handler, a member or a string that is only called catch
        const controls: [string, string][] = [
            ['finally that tidies up', 'export const a = (): number => { let n = 0; try { n = f(); } finally { n++; } return n; };\ndeclare function f(): number;'],
            ['finally with its own loop', 'export const a = (): number => { let n = 0; try { n = f(); } finally { for (;;) { if (n++ > 2) break; continue; } } return n; };\ndeclare function f(): number;'],
            ['finally with its own switch', 'export const a = (x: number): number => { try { return f(); } finally { switch (x) { case 1: break; } } };\ndeclare function f(): number;'],
            ['finally with a function', 'export const a = (): number => { let g = (): number => 0; try { return f(); } finally { g = () => { return 2; }; } };\ndeclare function f(): number;'],
            ['finally with a labelled block of its own', 'export const a = (): number => { try { return f(); } finally { inner: { break inner; } } };\ndeclare function f(): number;'],
            ['.then with one handler', 'export const a = (p: Promise<number>) => p.then((x) => x);'],
            ['a key that is a string variable', "export const a = (p: any, k: string) => p[k](() => 0);"],
            ['an object literal with a member catch', 'export const o = { catch: 1 };'],
            ['a string', "export const s = 'catch';"],
            // R11T-B3: a member any or race of something that is not Promise (struct.ts's IndexSet has an `any`)
            ['a member any of a local value', 'export const a = (s: { any(n: number): boolean }) => s.any(1);'],
            ['a member race of a parameter named like a promise', 'export const a = (Promise2: { race(): number }) => Promise2.race();'],
            ['a local named Promise', 'export const a = () => { const Promise = { any: (x: number) => x }; return Promise.any(1); };'],
        ];
        expect(controls.filter(([, text]) => catches(text, 'x.ts') !== 0).map(([name, text]) => `${name}: ${catches(text, 'x.ts')}`)).toEqual([]);
    });

    it('R9T-B3 / ENG-7: the count is of catch clauses and .catch handlers in the syntax tree: a catch in a comment, a string or a template is none, one after a // in a string is one', () => {
        expect(catches('try { f(); } catch { g(); }')).toBe(1);
        expect(catches('// catch\n/* catch */ const s = "catch"; const t = `catch ${1}`;')).toBe(0);
        expect(catches('const u = "http://x"; try { f(); } catch (e) { throw e; }')).toBe(1);
        expect(catches('const o = "/*"; try { f(); } catch { } const c = "*/"; try { g(); } finally { }')).toBe(1);
        // a promise's handler is one too
        expect(catches('p.then(f).catch((e) => g(e)); q["catch"](h);')).toBe(2);
    });
});
