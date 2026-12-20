/**
 * Round 13 of the protocol review, the session (record docs/reviews/2026-12-10-r13-triage-protocol.md):
 * - R13P-B1 (07 REQ-C73, 05 REQ-P58): what the session reads back of an operation the editor hands over follows the rules
 *   REQ-P28 and REQ-P29 hold for frames. LIM-46's engine defect poisons the whole process, so each case runs in a child
 *   process of its own (the vitest worker other tests run in is never poisoned): a refused operation with a key that has a
 *   backslash builds no object of that shape; in a process that already has one (the host's own JSON.parse), a legitimate
 *   edit with an escaped key is committed. With UC_SWAP_DIR holding `session.ts` (and `protocol.ts`), the old code runs.
 * - R13P-B2 (REQ-C74): the position count of a failure's `captured` is forgotten only once the editor has loaded.
 * - QB2 (REQ-C75): one failure, told once until the session is live again.
 * - R13P-B3 (05 REQ-P59, REQ-P60): an element the session refuses that is a rejected promise is handled.
 * - R13P-B6: reviewer B's killers K-B03, K-B04/K-B06, K-B08, K-B37, K-B54, and B76.
 */
import type { Op } from '@univer-collab/ot';
import type { Wire } from '../src/index';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { SHOWN_VISITS, shownValue } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-session-r13-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));

/** Node runs the sources itself; UC_SWAP_DIR swaps session.ts and protocol.ts (the old code); UC_MUTANT as the vitest plugin */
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
        if (swap) {
            if (url.endsWith('/packages/client/src/session.ts') && existsSync(swap + '/session.ts')) code = readFileSync(swap + '/session.ts', 'utf8');
            if (url.endsWith('/packages/protocol/src/index.ts') && existsSync(swap + '/protocol.ts')) code = readFileSync(swap + '/protocol.ts', 'utf8');
        }
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (m && url.endsWith(m.file)) {
            if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
            code = code.replace(m.find, m.replace);
        }
        return { ...r, source: code };
    },
});
`;

/**
 * One edit in a world of one hub and one session. `clean`: nobody poisoned this process. `poisoned`: the host parsed data
 * of its own with a key that is a backslash first (LIM-46's shape), then the user makes a legitimate edit whose custom
 * data has a key written with an escape (a newline). `refused`: the editor hands over an operation with a key that IS a
 * backslash (02 REQ-M41: refused); afterwards this process parses an escaped key. The operations are built by assignment,
 * never by a literal or a parse of a text with such a key.
 */
const CHILD = `
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from ${JSON.stringify(`${repo}packages/server/src/index.ts`)};
import { genBook } from ${JSON.stringify(`${repo}packages/testkit/src/gen.ts`)};
import { FakeClock, Net } from ${JSON.stringify(`${repo}packages/testkit/src/net.ts`)};
import { seeded } from ${JSON.stringify(`${repo}packages/testkit/src/rng.ts`)};
import { ModelEditor, Session } from '@univer-collab/client';
const [scenario, key] = process.argv.slice(2);
const initial = genBook(seeded(5));
const sheet = [...initial.order][0];
if (scenario === 'poisoned') {
    const host = JSON.parse('{"a":0,"\\\\\\\\":0}');
    if (Object.keys(host)[1] !== '\\\\') throw new Error('the host data was not read as written');
}
class Handing extends ModelEditor {
    next: any = null;
    flush(final?: boolean): any {
        const out = super.flush(final);
        if (this.next === null) return out;
        const n = this.next;
        this.next = null;
        return n;
    }
}
const clock = new FakeClock();
/** what was appended, as the room handed it over (MemoryStorage's load parses its text, which LIM-49 refuses in a poisoned process) */
const appended: any[] = [];
class Recording extends MemoryStorage {
    async append(unit: string, entry: any) {
        await super.append(unit, entry);
        appended.push(entry);
    }
}
const storage = new Recording();
const net = new Net(new Hub({ anonymousWriters: true, storage, create: () => initial, now: () => clock.t }));
const ed = new Handing(emptyBook());
const s = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => 'A.key', firstSeq: () => 0 });
const lost: unknown[] = [];
const errors: string[] = [];
s.on('resync', (i: any) => lost.push(i.discarded, i.uncertain));
s.on('stopped', (i: any) => lost.push(i.discarded, i.uncertain));
s.on('error', (e: any) => errors.push(e.code + ': ' + e.msg));
const run = async (rounds: number) => {
    for (let i = 0; i < rounds; i++) {
        await net.settle();
        clock.advance(1000);
    }
    await net.settle();
};
s.start();
await run(3);
const x: Record<string, unknown> = { a: 0 };
x[scenario === 'refused' ? '\\\\' : key] = 'm_custom';
ed.next = [{ t: 'cells.set', sheet, cells: { 0: { 0: { c: { v: 'm_one', t: 1 }, x } } } }];
s.pump();
await run(6);
const entries = appended;
const after = Object.keys(JSON.parse('{"a":0,"\\\\n":0}'));
console.log(JSON.stringify({
    committed: entries.some((e: any) => JSON.stringify(e.ops).includes('m_custom')),
    keyCommitted: entries.some((e: any) => e.ops.some((op: any) => Object.keys(op.cells?.[0]?.[0]?.x ?? {}).includes(key))),
    inLost: JSON.stringify(lost).includes('m_custom'),
    errors,
    after,
    phase: s.phase,
}));
process.exit(0);
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.ts'), CHILD);

interface Seen { committed: boolean; keyCommitted: boolean; inLost: boolean; errors: string[]; after: string[]; phase: string }
const child = (scenario: string, key = '\n') =>
    new Promise<Seen>((resolve, reject) => {
        execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), scenario, key], { timeout: 120_000 }, (e, out, err) => {
            if (e) return reject(new Error(`${scenario}: exit ${(e as { code?: number }).code}: ${String(err).slice(0, 600)}`));
            resolve(JSON.parse(String(out).trim().split('\n').at(-1)!) as Seen);
        });
    });

describe('R13P-B1 / REQ-C73 / REQ-P58: what the session reads back of an operation, in a process of its own', () => {
    it('control: in a process nobody poisoned, an edit whose custom data has a key written with an escape is committed', async () => {
        const r = await child('clean');
        expect([r.committed, r.keyCommitted, r.inLost, r.errors]).toEqual([true, true, false, []]);
    }, 120_000);

    for (const [name, key] of [['a newline', '\n'], ['a tab', '\t'], ['a quote', '"'], ['U+0001', '\u0001']] as const) {
        it(`in a process where the host built LIM-46's shape, a legitimate edit with ${name} in a key is committed with that key (INV-10)`, async () => {
            const r = await child('poisoned', key);
            expect({ committed: r.committed, keyCommitted: r.keyCommitted, errors: r.errors }).toEqual({ committed: true, keyCommitted: true, errors: [] });
        }, 120_000);
    }

    it('an operation with a key that is a backslash is refused before its text is read: the process does not misread escaped keys afterwards, and the reason is true', async () => {
        const r = await child('refused');
        expect(r.after).toEqual(['a', '\n']);
        expect(r.committed).toBe(false);
        expect(r.errors).toHaveLength(1);
        expect(r.errors[0]).toMatch(/^CAPTURE_FAILED: .*its text has a key with a backslash/);
    }, 120_000);
});

// ---- in this process: nothing below builds a key with a backslash, by literal or by parse ----


const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));

/** a ModelEditor whose next flush hands over `next` instead of what it took (reviewer B's `Handing`) */
class Handing extends ModelEditor {
    next: unknown = null;
    override flush(final?: boolean): Op[] {
        const out = super.flush(final);
        if (this.next === null) return out;
        const n = this.next as Op[];
        this.next = null;
        return n;
    }
}

function world() {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    const mk = <E extends ModelEditor>(name: string, editor: E = new ModelEditor(emptyBook()) as E, extra: Record<string, unknown> = {}) => {
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => `${name}.key`, firstSeq: () => 0, ...extra } as never);
        const reported: string[] = [];
        const errors: { code: string; msg: string }[] = [];
        const order: string[] = [];
        session.on('resync', (i) => {
            reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain));
            order.push('resync');
        });
        session.on('stopped', (i) => reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
        session.on('error', (e) => {
            errors.push(e);
            order.push(`error ${e.code}`);
        });
        return { session, editor, reported, errors, order };
    };
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, storage, hub, net, mk, run };
}
const told = (errors: { code: string; msg: string }[]) => errors.filter((e) => e.code === 'CAPTURE_FAILED').map((e) => e.msg);

/** 04 REQ-AD59's sticky failure: every flush and apply throws the same value until `load` */
class Sticky extends ModelEditor {
    failure: (Error & { captured?: unknown }) | null = null;
    closeInLoad: Session | null = null;
    closed: string[] = [];
    /** what the failure captured: the edits not handed over yet; `clones`: a copy at every read of `captured` */
    fail(clones: boolean): void {
        const kept = [...super.flush()];
        const e = new Error('capture failed') as Error & { captured?: unknown };
        Object.defineProperty(e, 'captured', { get: () => (clones ? kept.map((o) => structuredClone(o)) : [...kept]) });
        this.failure = e;
    }
    override flush(final?: boolean): Op[] {
        if (this.failure) throw this.failure;
        return super.flush(final);
    }
    override apply(ops: readonly Op[]): void {
        if (this.failure) throw this.failure;
        super.apply(ops);
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        // the host's code runs while the editor still holds the failure (reviewer B's x2)
        if (this.closeInLoad) {
            const s = this.closeInLoad;
            this.closeInLoad = null;
            const lost = s.close();
            this.closed.push(...marksOf(lost.discarded), ...marksOf(lost.uncertain));
        }
        this.failure = null;
        super.load(b);
    }
}

describe('R13P-B2 / REQ-C74: the position count of a failure is forgotten once the editor has loaded', () => {
    for (const clones of [false, true]) {
        it(`close() from inside the editor's load, a sticky failure whose captured gives ${clones ? 'copies' : 'the same objects'}: the edit is reported once (INV-10)`, async () => {
            const w = world();
            const ed = new Sticky(emptyBook());
            const a = w.mk('A', ed);
            a.session.start();
            await w.run(3);
            expect(a.session.phase).toBe('live');
            expect(ed.local(cell('m_one'))).toBeNull();
            ed.fail(clones);
            ed.closeInLoad = a.session;
            a.session.pump();
            await w.run(6);
            expect([...a.reported, ...ed.closed].filter((m) => m === 'm_one')).toEqual(['m_one']);
        });
    }
});

describe('QB2 / REQ-C75: one failure is told once until the editor has loaded', () => {
    for (const kind of ['a revoked Proxy', 'a getter that throws', 'no array'] as const) {
        it(`a sticky failure whose captured is ${kind}: one CAPTURE_FAILED, though the pump, the snapshot welcome and close() each meet it`, async () => {
            const w = world();
            const ed = new Sticky(emptyBook());
            const a = w.mk('A', ed);
            a.session.start();
            await w.run(3);
            ed.local(cell('m_one'));
            const e = new Error('the editor failed');
            if (kind === 'a revoked Proxy') {
                const r = Proxy.revocable([], {});
                r.revoke();
                (e as unknown as { captured: unknown }).captured = r.proxy;
            } else if (kind === 'a getter that throws') {
                Object.defineProperty(e, 'captured', { get() { throw new Error('getter'); } });
            } else (e as unknown as { captured: unknown }).captured = 5;
            ed.failure = e;
            a.session.pump();
            await w.run(6);
            expect(a.session.phase).toBe('live');
            a.session.close();
            expect(told(a.errors)).toHaveLength(1);
        });
    }

    it('a failure of the editor met again after a load (the same value thrown again, a new failure) is told again', async () => {
        const w = world();
        const ed = new Sticky(emptyBook());
        const a = w.mk('A', ed);
        a.session.start();
        await w.run(3);
        const e = new Error('the editor failed');
        Object.defineProperty(e, 'captured', { get() { throw new Error('getter'); } });
        ed.failure = e;
        a.session.pump();
        await w.run(6);
        expect(told(a.errors)).toHaveLength(1);
        ed.failure = e;
        a.session.pump();
        await w.run(6);
        expect(told(a.errors)).toHaveLength(2);
    });
});

describe('R13P-B3 / REQ-P60: an element the session refuses that is a rejected promise is handled', () => {
    const later = () => new Promise((r) => setImmediate(r));
    for (const where of ['flush', 'captured'] as const) {
        it(`a rejected promise as an element of ${where === 'flush' ? "flush's result" : "a failure's captured"} leaves no rejection unhandled, and is told`, async () => {
            const rejections: unknown[] = [];
            const on = (e: unknown) => void rejections.push(e);
            process.on('unhandledRejection', on);
            try {
                const w = world();
                const ed = new Handing(emptyBook());
                const a = w.mk('A', ed);
                a.session.start();
                await w.run(3);
                const p = Promise.reject(new Error('an element that rejects'));
                if (where === 'flush') ed.next = [p];
                else {
                    ed.flush = () => {
                        ed.flush = Handing.prototype.flush;
                        throw Object.assign(new Error('capture failed'), { captured: [p] });
                    };
                }
                a.session.pump();
                await w.run(2);
                for (let i = 0; i < 5; i++) await later();
                expect(told(a.errors)).toHaveLength(1);
                expect(rejections).toEqual([]);
            } finally {
                process.off('unhandledRejection', on);
            }
        });
    }
});

describe("R13P-B6: reviewer B's killers (k1-killers.test.ts)", () => {
    async function live() {
        const w = world();
        const ed = new Handing(emptyBook());
        const a = w.mk('A', ed);
        a.session.start();
        await w.run(3);
        return { w, ed, a };
    }

    it('K-B08 (REQ-C71): a flush that returns no array is told to the host as CAPTURE_FAILED', async () => {
        const { w, ed, a } = await live();
        ed.next = 5;
        a.session.pump();
        await w.run(2);
        expect(told(a.errors).join('|')).toMatch(/no array of at most/);
    });

    it('K-B03 (REQ-C71): an element with no JSON text is refused with the reason of validateOp, not as one whose text cannot be read back', async () => {
        const { w, ed, a } = await live();
        ed.next = [undefined];
        a.session.pump();
        await w.run(2);
        expect(told(a.errors)).toHaveLength(1);
        expect(told(a.errors)[0]).not.toMatch(/cannot be read back|its text/);
    });

    it('K-B04/K-B06 (REQ-C71): two things the session cannot take in ONE step are told once, with the count of the others', async () => {
        // the snapshot welcome's flush(true) is the first, the close() the host makes from the `ready` listener the second
        const w = world();
        const ed = new Handing(emptyBook());
        ed.flush = () => [{ t: 'no-such-operation' } as never];
        const a = w.mk('A', ed);
        a.session.on('ready', () => {
            a.session.close();
        });
        a.session.start();
        await w.run(3);
        expect(told(a.errors)).toHaveLength(1);
        expect(told(a.errors)[0]).toMatch(/\(and 1 more such failures in the same step\)/);
    });

    it('K-B37 (REQ-C70): a write to the shared key count that does not take (a setter that ignores it) is not believed: default keys from a constant source differ', () => {
        const sym = Symbol.for('@univer-collab/client: default keys made');
        const g = globalThis as unknown as Record<symbol, unknown>;
        const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        Object.defineProperty(globalThis, 'crypto', { configurable: true, get: () => ({ getRandomValues: (a: Uint8Array) => a.fill(0x41) }) });
        Object.defineProperty(globalThis, sym, { configurable: true, get: () => 5, set: () => {} });
        try {
            const keys = Array.from({ length: 3 }, () => (new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) }) as unknown as { key: string }).key);
            expect(new Set(keys).size).toBe(3);
        } finally {
            delete g[sym];
            if (realCrypto) Object.defineProperty(globalThis, 'crypto', realCrypto);
        }
    });

    it('K-B54 (05 REQ-P56): a plain array or object of more members than SHOWN_VISITS is named by its kind, not written out', () => {
        expect(shownValue(Array.from({ length: SHOWN_VISITS + 1 }, () => 0))).toBe('an array');
        expect(shownValue(Object.fromEntries(Array.from({ length: SHOWN_VISITS + 1 }, (_, i) => [String.fromCharCode(0x4e00 + i), 0])))).toBe('an object');
        expect(shownValue(Array.from({ length: SHOWN_VISITS - 1 }, () => 0))).toMatch(/^\[0,0,.*…$/);
    });

    it("B76 (REQ-C71): CAPTURE_FAILED is told before what waits: a welcome the transport hands over inside the step comes after it", async () => {
        // a transport that answers the resync's hello at once, inside the step that found what the session cannot take,
        // with the welcome the server gave before (nothing was committed since): the welcome waits behind the step
        const w = world();
        let reply: string | null = null;
        let first: string | null = null;
        const connect = (h: Parameters<ReturnType<Net['connector']>>[0]): Wire => {
            const inner = w.net.connector('A')({ ...h, message: (raw: string) => {
                if (first === null && raw.startsWith('{"type":"welcome"')) first = raw;
                h.message(raw);
            } });
            return {
                send: (raw: string) => {
                    if (reply !== null && raw.startsWith('{"type":"hello"')) {
                        const r = reply;
                        reply = null;
                        return h.message(r);
                    }
                    inner.send(raw);
                },
                close: () => inner.close(),
            };
        };
        const ed = new Handing(emptyBook());
        const a = w.mk('A', ed, { connect });
        a.session.start();
        await w.run(3);
        expect(first).not.toBeNull();
        reply = first;
        ed.next = [5];
        a.order.length = 0;
        a.session.pump();
        expect(a.order.slice(0, 2)).toEqual(['error CAPTURE_FAILED', 'resync']);
    });
});

describe('QB1 / REQ-C72: the option functions are called with the options as `this`', () => {
    it('token, random, schedule, connect and firstSeq get the options; newKey gets none', async () => {
        const w = world();
        const seen = new Map<string, unknown>();
        const opts: Record<string, unknown> = {
            unit: 'doc',
            editor: new ModelEditor(emptyBook()),
            clock: w.clock,
            token(this: unknown) {
                seen.set('token', this);
                return 'w';
            },
            random(this: unknown) {
                seen.set('random', this);
                return 0.5;
            },
            schedule(this: unknown, f: () => void) {
                seen.set('schedule', this);
                w.clock.setTimeout(f, 0);
            },
            connect(this: unknown, h: never) {
                seen.set('connect', this);
                return w.net.connector('A')(h);
            },
            newKey(this: unknown) {
                seen.set('newKey', this);
                return 'A.key';
            },
            firstSeq(this: unknown) {
                seen.set('firstSeq', this);
                return 0;
            },
        };
        const s = new Session(opts as never);
        s.start();
        await w.run(3);
        (opts.editor as ModelEditor).local(cell('m_x'));
        await w.run(3);
        // a resync draws from random (the back-off's jitter)
        s.close();
        expect(s.phase).toBe('closed');
        for (const k of ['token', 'schedule', 'connect', 'firstSeq']) expect(seen.get(k), k).toBe(opts);
        expect(seen.has('newKey') ? seen.get('newKey') : undefined).toBeUndefined();
        const r = (s as unknown as { fraction(): number }).fraction();
        expect(r).toBe(0.5);
        expect(seen.get('random')).toBe(opts);
    });
});

describe('QB4 / REQ-C77: a value in the shared key count that cannot be counted on from is not taken for none', () => {
    it('near 2^53, the default keys of this process still differ from the ones it gave before', () => {
        const sym = Symbol.for('@univer-collab/client: default keys made');
        const g = globalThis as unknown as Record<symbol, unknown>;
        const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        const was = g[sym];
        Object.defineProperty(globalThis, 'crypto', { configurable: true, get: () => ({ getRandomValues: (a: Uint8Array) => a.fill(0x41) }) });
        try {
            const key = () => (new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) }) as unknown as { key: string }).key;
            delete g[sym];
            const keys = [key(), key()];
            g[sym] = Number.MAX_SAFE_INTEGER - 1;
            keys.push(key(), key(), key());
            g[sym] = 'seven';
            keys.push(key());
            expect(new Set(keys).size).toBe(keys.length);
        } finally {
            g[sym] = was;
            if (realCrypto) Object.defineProperty(globalThis, 'crypto', realCrypto);
        }
    });
});
