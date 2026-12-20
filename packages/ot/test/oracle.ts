/**
 * Reference implementations kept for tests only (not exported by the package).
 *
 * `tryApplyOpsCloneAll` is `tryApplyOps` as it was before copy on write (R3T-2), verbatim but for the order of the
 * checks (round 6, REQ-M45): the first operation
 * that names a sheet replaces it by a deep copy (`cloneSheet`), then every operation is checked and applied in
 * place. It is slow on big sheets and obviously right; the copy-on-write version must give the same verdicts and
 * the same states (tryapply.test.ts).
 */
import type { ApplyUsage, Book, Op, TryApply } from '../src/index';
import { applyOp, cloneSheet, precheckBounded, precheckMerges } from '../src/index';

export function tryApplyOpsCloneAll(book: Book, ops: readonly Op[], extra?: (book: Book, op: Op, usage: ApplyUsage) => string | null): TryApply {
    const next: Book = { props: { ...book.props }, order: [...book.order], sheets: new Map(book.sheets), opaque: new Map(book.opaque) };
    const own = new Set<string>();
    const usage: ApplyUsage = { work: 0 };
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        const id = 'sheet' in op ? op.sheet : undefined;
        if (id !== undefined && !own.has(id)) {
            const s = next.sheets.get(id);
            if (s) next.sheets.set(id, cloneSheet(s));
            own.add(id);
        }
        // the order of the checks of 02 §9 since round 6 (REQ-M45): the limits before the overlap of merges
        const why = precheckBounded(next, op) ?? extra?.(next, op, usage) ?? precheckMerges(next, op);
        if (why) return { ok: false, index: i, why };
        applyOp(next, op);
    }
    return { ok: true, book: next };
}

/**
 * Freeze a state all the way down, maps included: `Object.freeze` does not stop `Map.prototype.set`, so each map
 * gets own `set`, `delete` and `clear` that throw. Any write into the state afterwards throws (modules are strict).
 */
export function deepFreeze<T>(x: T): T {
    if (x instanceof Map) {
        // shared with a state frozen before (copy on write)
        if (Object.isFrozen(x)) return x;
        for (const [, v] of x) deepFreeze(v);
        const fail = (): never => {
            throw new TypeError('write into a frozen map');
        };
        Object.defineProperty(x, 'set', { value: fail });
        Object.defineProperty(x, 'delete', { value: fail });
        Object.defineProperty(x, 'clear', { value: fail });
        Object.freeze(x);
        return x;
    }
    if (typeof x === 'object' && x !== null && !Object.isFrozen(x)) {
        Object.freeze(x);
        for (const v of Object.values(x)) deepFreeze(v);
    }
    return x;
}
