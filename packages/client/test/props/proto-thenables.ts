/**
 * The thenable shapes of the protocol batch (`proto-thenable.prop.test.ts`), after reviews R12-THENABLE, R13-THENABLES and
 * R14SA-3 (05 REQ-P57's "natural" shapes; the 11 of 10 LIM-113 that end a process whatever is done are left out), and a
 * watch on the rejections nobody handled (05 REQ-P51: one ends a Node process by default).
 *
 * Each shape is made fresh by `make`; what it does later (a promise rejected later, a thenable that calls back later) is
 * pushed on `later`, which the property runs when it chooses. `probe.followed` counts the calls of the `then` of a value a
 * thenable hands over after its first callback (05 REQ-P51 point 3, REQ-P59: only the first callback counts, and a value
 * handed over afterwards is never followed).
 *
 * Test side only (10 LIM-130: `process` stays out of `packages/*\/src`).
 */

export interface ThenProbe {
    /** calls of the `then` of a value handed over after a first callback (never: REQ-P59) */
    followed: number;
    /** calls of the shape's own `then` function, when it is a thenable that is no promise */
    calls: number;
}
export const newThenProbe = (): ThenProbe => ({ followed: 0, calls: 0 });

export interface Shape {
    name: string;
    /** whether 05 REQ-P57's rule finds a rejection in it (its outcome is a failure) */
    rejects: boolean;
    /** a thenable that is no promise, whose `then` function the rule calls once */
    thenable: boolean;
    make: (later: (() => void)[], probe: ThenProbe) => unknown;
}

const err = (s: string): Error => new Error(`thenable: ${s}`);
type Ok = (v: unknown) => void;
type No = (e: unknown) => void;
/** a thenable whose `then` is counted on `probe.calls` */
const counted = (probe: ThenProbe, then: (ok: Ok, no: No) => unknown): object => ({
    then(ok: Ok, no: No) {
        probe.calls++;
        return then(ok, no);
    },
});
/** a value whose `then` must never be called (handed over after a first callback) */
const never = (probe: ThenProbe): object => ({
    then(_ok: Ok, no: No) {
        probe.followed++;
        no(err('a value handed over after the first callback was followed'));
    },
});

export const SHAPES: readonly Shape[] = [
    { name: 'rejected promise', rejects: true, thenable: false, make: () => Promise.reject(err('rejected')) },
    { name: 'promise rejected later', rejects: true, thenable: false, make: (later) => new Promise((_, no) => later.push(() => no(err('later')))) },
    {
        name: 'async function that throws',
        rejects: true,
        thenable: false,
        make: () =>
            (async () => {
                throw err('async');
            })(),
    },
    { name: 'promise rejected with a rejected promise', rejects: true, thenable: false, make: () => Promise.reject(Promise.reject(err('inner reason'))) },
    { name: 'thenable that rejects', rejects: true, thenable: true, make: (_l, p) => counted(p, (_ok, no) => no(err('thenable'))) },
    { name: 'thenable that rejects later', rejects: true, thenable: true, make: (later, p) => counted(p, (_ok, no) => void later.push(() => no(err('thenable later')))) },
    { name: 'thenable that rejects with a rejected promise', rejects: true, thenable: true, make: (_l, p) => counted(p, (_ok, no) => no(Promise.reject(err('reason')))) },
    { name: 'thenable fulfilled with a rejected promise', rejects: true, thenable: true, make: (_l, p) => counted(p, (ok) => ok(Promise.reject(err('inside')))) },
    { name: 'thenable fulfilled later with a rejected promise', rejects: true, thenable: true, make: (later, p) => counted(p, (ok) => void later.push(() => ok(Promise.reject(err('inside later'))))) },
    { name: 'thenable fulfilled with a thenable that rejects', rejects: true, thenable: true, make: (_l, p) => counted(p, (ok) => ok({ then: (_o: Ok, no: No) => no(err('inner thenable')) })) },
    {
        name: 'thenable that rejects, then fulfils with a rejected promise',
        rejects: true,
        thenable: true,
        make: (_l, p) =>
            counted(p, (ok, no) => {
                no(err('first'));
                ok(Promise.reject(err('second')));
            }),
    },
    {
        name: 'thenable that fulfils twice, the second time with a rejected promise',
        rejects: false,
        thenable: true,
        make: (_l, p) =>
            counted(p, (ok) => {
                ok('k');
                ok(Promise.reject(err('second')));
            }),
    },
    {
        name: 'thenable that fulfils, then hands over a thenable',
        rejects: false,
        thenable: true,
        make: (_l, p) =>
            counted(p, (ok, no) => {
                ok('k');
                ok(never(p));
                no(never(p));
            }),
    },
    {
        name: 'thenable whose then throws',
        rejects: true,
        thenable: true,
        make: (_l, p) =>
            counted(p, () => {
                throw err('then threw');
            }),
    },
    {
        name: 'thenable whose then throws a rejected promise',
        rejects: true,
        thenable: true,
        make: (_l, p) =>
            counted(p, () => {
                throw Promise.reject(err('then threw a promise'));
            }),
    },
    {
        name: 'thenable whose then getter throws',
        rejects: true,
        thenable: false,
        make: () =>
            Object.defineProperty({}, 'then', {
                get: () => {
                    throw err('getter');
                },
            }),
    },
    { name: 'object whose then is a rejected promise', rejects: false, thenable: false, make: () => ({ then: Promise.reject(err('then member')) }) },
    { name: 'rejected promise whose own then does nothing', rejects: true, thenable: false, make: () => Object.assign(Promise.reject(err('own then')), { then: () => undefined }) },
    {
        name: 'rejected promise whose own then throws',
        rejects: true,
        thenable: false,
        make: () =>
            Object.assign(Promise.reject(err('own then throws')), {
                then: () => {
                    throw err('own then');
                },
            }),
    },
    {
        name: 'thenable whose then returns a rejected promise',
        rejects: false,
        thenable: true,
        make: (_l, p) =>
            counted(p, (ok) => {
                ok('k');
                return Promise.reject(err('what then returned'));
            }),
    },
    { name: 'fulfilled promise', rejects: false, thenable: false, make: () => Promise.resolve('k') },
    { name: 'thenable that fulfils', rejects: false, thenable: true, make: (_l, p) => counted(p, (ok) => ok('k')) },
    { name: 'thenable fulfilled later', rejects: false, thenable: true, make: (later, p) => counted(p, (ok) => void later.push(() => ok('k'))) },
    { name: 'thenable fulfilled with a fulfilled promise', rejects: false, thenable: true, make: (_l, p) => counted(p, (ok) => ok(Promise.resolve('k'))) },
    { name: 'object without then', rejects: false, thenable: false, make: () => ({ a: 1 }) },
];

/** settles the microtasks and a few turns of the event loop (the unhandled rejections are reported at a turn's end) */
export async function turns(n = 3): Promise<void> {
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < 40; j++) await Promise.resolve();
        await new Promise((r) => setImmediate(r));
    }
}

/** The rejections nobody handled while it is on (`on`), as text. */
export class Unhandled {
    readonly seen: string[] = [];
    private readonly catcher = (e: unknown): void => {
        this.seen.push(e instanceof Error ? `${e.name}: ${e.message}` : typeof e === 'object' && e !== null ? Object.prototype.toString.call(e) : String(e));
    };
    on(): this {
        process.on('unhandledRejection', this.catcher);
        return this;
    }
    off(): void {
        process.off('unhandledRejection', this.catcher);
    }
    /** what was seen since the last call */
    take(): string[] {
        return this.seen.splice(0);
    }
}
