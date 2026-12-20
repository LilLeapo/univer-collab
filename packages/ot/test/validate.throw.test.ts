/**
 * R8T-B2 / 02 REQ-M52: `validateOp` and `validateOps` never throw. The room and the session call them on what arrives,
 * where a throw is no refusal (the room's queue stops the room, the session starts over); a value whose reading
 * throws (a `Proxy` whose trap throws, a revoked one, one whose trap breaks an invariant of the language) is refused
 * with a reason, and a `Proxy` whose throwing trap is never run is judged as its target (10 LIM-82).
 *
 * Every trap of a `Proxy`, in every place of an operation that holds an object or an array, and the list of
 * operations itself.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { UNREADABLE_OP, UNREADABLE_OPS, validateOp, validateOps } from '../src/index';
import { normalRaw } from './cases';

const TRAPS = [
    'getPrototypeOf',
    'setPrototypeOf',
    'isExtensible',
    'preventExtensions',
    'getOwnPropertyDescriptor',
    'defineProperty',
    'has',
    'get',
    'set',
    'deleteProperty',
    'ownKeys',
    'apply',
    'construct',
] as const satisfies readonly (keyof ProxyHandler<object>)[];

/** A Proxy of `target` whose `trap` throws, and whether it ran */
function trapping(target: object, trap: (typeof TRAPS)[number]): { proxy: object; ran: () => boolean } {
    let ran = false;
    const handler: ProxyHandler<object> = {
        [trap]: () => {
            ran = true;
            throw new Error(`boom in ${trap}`);
        },
    };
    return { proxy: new Proxy(target, handler), ran: () => ran };
}

function revoked(target: object): object {
    const { proxy, revoke } = Proxy.revocable(target, {});
    revoke();
    return proxy;
}

const cell = (p: unknown): unknown => ({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: p } } });
const rect = (): object => ({ r0: 0, r1: 1, c0: 0, c1: 0 });

/** [where, the plain value that is well formed there, the operation with a value there] */
const PLACES: [string, () => object, (v: unknown) => unknown][] = [
    ['the operation', () => ({ t: 'rows.insert', sheet: 's1', at: 0, n: 1 }), (v) => v],
    ['the rows of a cells.set', () => ({ 0: { 0: { c: { v: 1, t: 2 } } } }), (v) => ({ t: 'cells.set', sheet: 's1', cells: v })],
    ['a row of a cells.set', () => ({ 0: { c: { v: 1, t: 2 } } }), (v) => ({ t: 'cells.set', sheet: 's1', cells: { 0: v } })],
    ['a cell patch', () => ({ c: { v: 1, t: 2 }, s: { bl: 1 } }), (v) => cell(v)],
    ['a cell content', () => ({ v: 1, t: 2 }), (v) => cell({ c: v })],
    ['a cell style patch', () => ({ bl: 1 }), (v) => cell({ s: v })],
    ['a cell custom data', () => ({ k: 'a' }), (v) => cell({ x: v })],
    ['an array in a cell custom data', () => [1, 'a'], (v) => cell({ x: { k: v } })],
    ['the rows of a rows.set', () => ({ 0: { h: 30 } }), (v) => ({ t: 'rows.set', sheet: 's1', rows: v })],
    ['a row properties patch', () => ({ h: 30 }), (v) => ({ t: 'rows.set', sheet: 's1', rows: { 0: v } })],
    ['a row custom data', () => ({ a: 1 }), (v) => ({ t: 'rows.set', sheet: 's1', rows: { 0: { custom: v } } })],
    ['the rectangles of a merges.add', () => [rect()], (v) => ({ t: 'merges.add', sheet: 's1', rects: v })],
    ['a rectangle', rect, (v) => ({ t: 'merges.add', sheet: 's1', rects: [v] })],
    ['the mutations of an opaque', () => [{ id: 'm', params: 1 }], (v) => ({ t: 'opaque', family: 'chart', sheet: 's1', muts: v })],
    ['a mutation', () => ({ id: 'm', params: 1 }), (v) => ({ t: 'opaque', family: 'chart', sheet: 's1', muts: [v] })],
    ['the params of a mutation', () => ({ a: [1] }), (v) => ({ t: 'opaque', family: 'chart', sheet: 's1', muts: [{ id: 'm', params: v }] })],
    ['the raw of a sheet.insert', () => normalRaw('n1'), (v) => ({ t: 'sheet.insert', sheet: 'n1', index: 0, raw: v })],
    ['the properties of a book.set', () => ({ name: 'b' }), (v) => ({ t: 'book.set', props: v })],
];

/** validateOp, or the test fails with what it threw */
function judge(op: unknown): string | null {
    try {
        return validateOp(op);
    } catch (e) {
        throw new Error(`validateOp threw ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`);
    }
}

function judgeOps(ops: unknown): string | null {
    try {
        return validateOps(ops);
    } catch (e) {
        throw new Error(`validateOps threw ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`);
    }
}

describe('R8T-B2 / REQ-M52: validateOp never throws, it refuses what it cannot read', () => {
    it('the places hold well formed values', () => {
        for (const [where, plain, put] of PLACES) expect(validateOp(put(plain())), where).toBe(null);
    });

    for (const [where, plain, put] of PLACES) {
        it(`a Proxy in ${where}, each trap throwing: a refusal when the trap ran, otherwise the verdict on its target`, () => {
            let ran = 0;
            for (const trap of TRAPS) {
                // `apply` and `construct` are traps of a callable target only; a function is no JSON
                const callable = trap === 'apply' || trap === 'construct';
                const target = callable ? function f() {} : plain();
                const t = trapping(target, trap);
                const got = judge(put(t.proxy));
                if (t.ran()) {
                    ran++;
                    expect(got, `${trap}`).toBe(UNREADABLE_OP);
                } else {
                    expect(got, `${trap}`).toBe(validateOp(put(callable ? target : plain())));
                }
            }
            // at least the traps every check runs (the prototype, the own names, a member's descriptor)
            expect(ran).toBeGreaterThanOrEqual(3);
        });

        it(`a revoked Proxy in ${where} is refused`, () => {
            expect(judge(put(revoked(plain())))).toBe(UNREADABLE_OP);
        });
    }

    it('a trap that breaks an invariant of the language (the engine throws, not the trap) is refused', () => {
        // ownKeys listing a name twice, or leaving out a member that cannot be configured
        const twice = new Proxy({ a: 1 }, { ownKeys: () => ['a', 'a'] });
        const fixed = Object.defineProperty({}, 'a', { value: 1, enumerable: true, configurable: false });
        const hiding = new Proxy(fixed, { ownKeys: () => [] });
        // getPrototypeOf answering something else for an object that cannot be extended
        const frozen = new Proxy(Object.preventExtensions({ a: 1 }), { getPrototypeOf: () => Array.prototype });
        for (const v of [twice, hiding, frozen]) {
            expect(judge(cell({ x: v }))).toBe(UNREADABLE_OP);
            expect(judge({ t: 'opaque', family: 'chart', muts: [{ id: 'm', params: v }] })).toBe(UNREADABLE_OP);
        }
    });

    it('options whose families throw: refused, not thrown', () => {
        const families = new Proxy(new Set(['chart']), {
            get: () => {
                throw new Error('boom');
            },
        }) as unknown as ReadonlySet<string>;
        const op = { t: 'opaque', family: 'chart', muts: [{ id: 'm', params: 1 }] };
        expect(validateOp(op, { families })).toBe(UNREADABLE_OP);
        expect(validateOps([op], { families })).toBe(`ops[0]: ${UNREADABLE_OP}`);
    });
});

describe('R8T-B2 / REQ-M52: validateOps never throws', () => {
    const good = { t: 'rows.insert', sheet: 's1', at: 0, n: 1 };

    it('a list that is a Proxy, each trap throwing: a refusal when the trap ran, otherwise the verdict on its target', () => {
        let ran = 0;
        for (const trap of TRAPS) {
            const callable = trap === 'apply' || trap === 'construct';
            const target = callable ? function f() {} : [good, good];
            const t = trapping(target, trap);
            const got = judgeOps(t.proxy);
            if (t.ran()) {
                ran++;
                expect(got, trap).toBe(UNREADABLE_OPS);
            } else {
                expect(got, trap).toBe(validateOps(callable ? target : [good, good]));
            }
        }
        // `get` (the length, an element) at least
        expect(ran).toBeGreaterThanOrEqual(1);
    });

    it('a revoked list is refused (Array.isArray throws on it)', () => {
        expect(judgeOps(revoked([good]))).toBe(UNREADABLE_OPS);
    });

    it('an operation that cannot be read is refused with its index', () => {
        const bad = trapping({ ...good }, 'ownKeys').proxy;
        expect(judgeOps([good, bad, good])).toBe(`ops[1]: ${UNREADABLE_OP}`);
        expect(judgeOps([good, revoked({ ...good })])).toBe(`ops[1]: ${UNREADABLE_OP}`);
        // and in a place inside it
        expect(judgeOps([good, cell({ x: revoked({}) })])).toBe(`ops[1]: ${UNREADABLE_OP}`);
    });
});

/** A Proxy of `target` whose `trap` throws what `thrown` gives (evaluated when the trap runs) */
function throwingWith(target: object, trap: (typeof TRAPS)[number], thrown: () => unknown): object {
    return new Proxy(target, {
        [trap]: () => {
            throw thrown();
        },
    });
}
/** recursion without end: the engine's own RangeError, thrown inside the trap */
const overflow = (): unknown => {
    const f = (n: number): number => f(n + 1) + 1;
    return f(0);
};

describe('R9T-B4 / REQ-M52: whatever reading throws is a refusal, with the texts REQ-M52 writes', () => {
    const good = { t: 'rows.insert', sheet: 's1', at: 0, n: 1 };
    /** what a trap may throw: anything (reviewer B's p1-throw): not only an Error of this realm */
    const THROWN: [string, () => unknown][] = [
        ['a string', () => 'boom'],
        ['a number', () => 42],
        ['undefined', () => undefined],
        ['null', () => null],
        ['a Symbol', () => Symbol('s')],
        ['a BigInt', () => 10n],
        ['a plain object', () => ({ code: 1 })],
        ['an object without a prototype', () => Object.create(null)],
        ['an object whose toString throws', () => ({ toString: () => { throw new Error('ts'); } })],
        ['an Error of another realm', () => runInNewContext('new Error("other realm")')],
        ['a revoked Proxy', () => revoked({})],
        ['a RangeError', () => new RangeError('Maximum call stack size exceeded')],
        ['a TypeError', () => new TypeError('x')],
    ];

    it('a trap that throws something that is not an Error of this realm, or a RangeError: refused, never thrown, in validateOp and validateOps', () => {
        for (const [what, thrown] of THROWN) {
            for (const [where, plain, put] of PLACES) {
                const op = put(throwingWith(plain(), 'ownKeys', thrown));
                expect(judge(op), `${what} in ${where}`).toBe('op cannot be read: reading it threw');
                expect(judgeOps([good, op]), `${what} in ${where}`).toBe('ops[1]: op cannot be read: reading it threw');
            }
            expect(judgeOps(throwingWith([good], 'get', thrown)), what).toBe('ops cannot be read: reading them threw');
        }
    });

    it('a stack overflow while reading (the engine\'s own RangeError, in a trap and in a getter of the options) is refused, never thrown', () => {
        for (const [where, plain, put] of PLACES) {
            const op = put(throwingWith(plain(), 'getOwnPropertyDescriptor', overflow));
            expect(judge(op), where).toBe('op cannot be read: reading it threw');
        }
        expect(judgeOps(throwingWith([good], 'get', overflow))).toBe('ops cannot be read: reading them threw');
        const families = { has: overflow } as unknown as ReadonlySet<string>;
        const op = { t: 'opaque', family: 'chart', muts: [{ id: 'm', params: 1 }] };
        expect(validateOp(op, { families })).toBe('op cannot be read: reading it threw');
        expect(validateOps([op], { families })).toBe('ops[0]: op cannot be read: reading it threw');
    });

    it('the refusal texts are the ones REQ-M52 writes, as literals (and the exported constants are they)', () => {
        expect(validateOp(revoked({}))).toBe('op cannot be read: reading it threw');
        expect(validateOps(revoked([]))).toBe('ops cannot be read: reading them threw');
        expect(validateOps([good, revoked({})])).toBe('ops[1]: op cannot be read: reading it threw');
        expect([UNREADABLE_OP, UNREADABLE_OPS]).toEqual(['op cannot be read: reading it threw', 'ops cannot be read: reading them threw']);
    });
});
