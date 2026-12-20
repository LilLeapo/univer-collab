/**
 * Batch "adapters-capture", families option-validation and unbounded-read (R13A-B3; R13A-own5 is a source rule, see the
 * record): the timing options a host gives are clamped into what a timer takes, never refused.
 *
 * - SO1 (04 REQ-AD156, REQ-AD146, REQ-AD145, REQ-AD120): `delay(value, floor, fallback)` on generated values (finite
 *   numbers of every size and sign, fractions, -0, NaN, ±Infinity, 2^31 and more, numeric texts, null, undefined,
 *   objects) and floors: the result is a number a timer takes as given, between the floor and `MAX_DELAY_MS`; a value
 *   that is not a number (NaN included) gives the fallback; a number within the bounds is kept, one below is the floor,
 *   one above is `MAX_DELAY_MS`.
 * - SO2 (04 REQ-AD156): `passesOf(value)` on the same values: a whole number of at least 1; a finite number gives its
 *   floor (at least 1), anything else `MAX_PASSES`.
 * - SO3 (04 REQ-AD156): an editor with generated `rest`, `stuck` and `maxPasses` (the same values) is made: the
 *   options are clamped, not refused. (Whether its engine then comes to rest depends on the quiet time given: `rest`
 *   of 2^31 ms is a quiet time of 24.8 days, so it is not waited for here.)
 */
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { emptyBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { check, holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { delay, ENGINE_DEBOUNCE_MS, MAX_DELAY_MS, MAX_PASSES, passesOf, REST_MS, STUCK_MS } from '../../src/univer/stable';
import { UniverEditor } from '../../src/index';
import { attempt, withWorld } from './adcap-world';

const SEED = propsSeed(20271561);

const valueArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.double(),
    fc.integer({ min: -(2 ** 33), max: 2 ** 33 }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 0, 2 ** 31, 2 ** 31 - 1, 2 ** 31 + 0.5, 2 ** 40, Number.MAX_VALUE, Number.MIN_VALUE, 0.5, 2.7, -1, 10, 11),
    fc.constantFrom('100', '', 'NaN', null, undefined, true, {}, [5]),
);
const floorArb = fc.constantFrom(0, 1, ENGINE_DEBOUNCE_MS, 50, 1000);
const fallbackArb = fc.constantFrom(REST_MS, STUCK_MS, 0);

/** A value for a message: numbers as JavaScript writes them (NaN, Infinity, -0), the rest as JSON. */
const fmt = (x: unknown) => (typeof x === 'number' ? (Object.is(x, -0) ? '-0' : String(x)) : x === undefined ? 'undefined' : show(x));

/** What a timer takes as given: a finite whole-or-fractional number from 0 to 2^31 - 1 (larger, NaN, Infinity: 1 ms). */
const timerTakes = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 2 ** 31 - 1;

describe('adcap stable-options: timing options are clamped into what a timer takes [04 REQ-AD156, REQ-AD146, REQ-AD145, REQ-AD120]', () => {
    it('SO1: delay keeps, floors or caps a number, and gives the fallback for anything else (NaN included)', () => {
        check(
            SEED,
            5000,
            fc.property(valueArb, floorArb, fallbackArb, (value, floor, fallback) => {
                const d = delay(value, floor, fallback);
                const isNum = typeof value === 'number' && !Number.isNaN(value);
                if (!isNum) {
                    holds(Object.is(d, fallback), 'REQ-AD156', () => `delay(${fmt(value)}, ${floor}, ${fallback}) = ${fmt(d)}, not the fallback`);
                    return;
                }
                holds(timerTakes(d), 'REQ-AD156', () => `delay(${String(value)}, ${floor}, ${fallback}) = ${String(d)}: a timer does not take it as given`);
                holds(d >= floor && d <= MAX_DELAY_MS, 'REQ-AD156, REQ-AD146', () => `delay(${String(value)}, ${floor}) = ${String(d)} outside [${floor}, ${MAX_DELAY_MS}]`);
                const v = value as number;
                const want = v < floor ? floor : v > MAX_DELAY_MS ? MAX_DELAY_MS : v;
                holds(d === want, 'REQ-AD156', () => `delay(${String(v)}, ${floor}) = ${String(d)}, want ${String(want)}`);
            }),
        );
    });

    it('SO2: passesOf gives a whole number of at least 1: the floor of a finite number, MAX_PASSES for anything else', () => {
        check(
            SEED + 1,
            5000,
            fc.property(valueArb, (value) => {
                const p = passesOf(value);
                holds(Number.isInteger(p) && p >= 1, 'REQ-AD156', () => `passesOf(${fmt(value)}) = ${String(p)}`);
                const finite = typeof value === 'number' && Number.isFinite(value);
                const want = finite ? Math.max(1, Math.floor(value as number)) : MAX_PASSES;
                holds(p === want, 'REQ-AD156', () => `passesOf(${fmt(value)}) = ${String(p)}, want ${String(want)}`);
            }),
        );
    });

    it('SO3: an editor with such options is made (clamped, not refused)', async () => {
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(valueArb, valueArb, valueArb, async (restMs, stuck, maxPasses) => {
                await withWorld(async (w) => {
                    const b = emptyBook();
                    b.props.name = 'Book';
                    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 6, columnCount: 4, cellData: { 0: { 0: { v: 2, t: 2 }, 1: { f: '=A1*3' } }, 1: { 0: { f: '=SUM(A1:B1)' } } } } as never));
                    b.order.push('s1');
                    const h = w.univer(normalizeBook(b));
                    const made = attempt(() => new UniverEditor(h, { undo: 'never', rest: restMs, stuck, maxPasses } as never));
                    holds(made.thrown === undefined, 'REQ-AD156', () => `options ${show({ restMs, stuck, maxPasses })} refused: ${made.thrown}`);
                    w.later(() => made.value!.dispose());
                });
            }),
        );
    });
});
