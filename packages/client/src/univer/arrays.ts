/**
 * Array helpers of the adapters. Not exported from the package (`index.ts`): the tests import them from here.
 */

/**
 * Append `items` to `to`, one by one: `to.push(...items)` throws a RangeError beyond about 124 000 items, the most
 * arguments a call takes on V8 13.6 (05 REQ-P32, 04 REQ-AD83).
 */
export function appendAll<T>(to: T[], items: readonly T[]): void {
    for (const x of items) to.push(x);
}
