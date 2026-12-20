/**
 * The schedules of the session's worlds (`world.ts`): what the user, the network, the server, time and the host do, in
 * the order a property generates, and the end every world has (healed, then closed by the host, then checked).
 */
import fc from 'fast-check';
import { holds, show } from '../../../testkit/src/props/harness';
import { type Act, type FailKind, type Hook, type Pos, type ScheduleKind, type Site, World, type WorldOptions, type Wrap } from './world';

export type Step =
    | { k: 'edit'; n: number }
    | { k: 'pump' }
    | { k: 'tick' }
    | { k: 'presence' }
    | { k: 'clearPresence' }
    | { k: 'start' }
    | { k: 'close' }
    | { k: 'refuse' }
    | { k: 'tasks' }
    | { k: 'up'; n: number }
    | { k: 'down'; n: number }
    | { k: 'fire' }
    | { k: 'advance'; ms: number }
    | { k: 'peer'; kind: number }
    | { k: 'cut' }
    | { k: 'restart' }
    | { k: 'fail'; kind: FailKind }
    | { k: 'fatal' }
    | { k: 'protocol' }
    | { k: 'refusePresence' }
    | { k: 'lateEdit' }
    | { k: 'dup' }
    | { k: 'unavailable' }
    | { k: 'garbage' }
    | { k: 'stopCode'; code: string }
    | { k: 'reject'; code: string };

export type StepKind = Step['k'];

/** the weights of the kinds of steps a property draws (absent: never) */
export type Weights = Partial<Record<StepKind, number>>;

export const BASE_WEIGHTS: Weights = {
    edit: 6, pump: 2, tick: 1, presence: 1, tasks: 3, up: 4, down: 5, fire: 2, advance: 1, peer: 2, cut: 1, fail: 1, protocol: 1, close: 1,
};

const stepArb = (kind: StepKind, fails: readonly FailKind[]): fc.Arbitrary<Step> => {
    switch (kind) {
        case 'edit':
            return fc.integer({ min: 1, max: 3 }).map((n) => ({ k: 'edit', n }));
        case 'up':
        case 'down':
            return fc.integer({ min: 1, max: 4 }).map((n) => ({ k: kind, n }));
        case 'advance':
            return fc.constantFrom(10, 100, 1_000, 16_000, 61_000).map((ms) => ({ k: 'advance', ms }));
        case 'peer':
            return fc.integer({ min: 0, max: 2 }).map((kind) => ({ k: 'peer', kind }));
        case 'fail':
            return fc.constantFrom(...fails).map((kind) => ({ k: 'fail', kind }));
        case 'stopCode':
            return fc.constantFrom('VERSION', 'AUTH', 'NOT_FOUND').map((code) => ({ k: 'stopCode', code }));
        case 'reject':
            return fc.constantFrom('INVALID', 'CONFLICT', 'TOO_OLD', 'FORBIDDEN', 'TOO_LARGE', 'UNSTORABLE').map((code) => ({ k: 'reject', code }));
        default:
            return fc.constant({ k: kind } as Step);
    }
};

export function stepsArb(weights: Weights, opts: { min?: number; max?: number; fails?: readonly FailKind[] } = {}): fc.Arbitrary<Step[]> {
    const fails = opts.fails ?? ['plain', 'copies', 'twice', 'fresh'];
    const arbs = Object.entries(weights)
        .filter(([, w]) => (w ?? 0) > 0)
        .map(([k, w]) => ({ arbitrary: stepArb(k as StepKind, fails), weight: w! }));
    return fc.array(fc.oneof(...arbs), { minLength: opts.min ?? 1, maxLength: opts.max ?? 24 });
}

export interface HookOpts {
    max?: number;
    nth?: number;
    times?: number;
    pos?: readonly Pos[];
    /** the acts of a first hook every plan has (absent: no such hook) */
    lead?: readonly Act[];
}

const hookArb = (sites: readonly Site[], acts: readonly Act[], opts: HookOpts): fc.Arbitrary<Hook> =>
    fc.record({
        site: fc.constantFrom(...sites),
        pos: fc.constantFrom(...(opts.pos ?? (['pre', 'post'] as const))),
        nth: fc.oneof(fc.integer({ min: 1, max: opts.nth ?? 8 }), fc.integer({ min: 1, max: 60 })),
        times: fc.integer({ min: 1, max: opts.times ?? 3 }),
        act: fc.constantFrom(...acts),
    }).map((h) => (h.site === 'any' ? { ...h, nth: h.nth * 4 } : h));

export function hooksArb(sites: readonly Site[], acts: readonly Act[], opts: HookOpts = {}): fc.Arbitrary<Hook[]> {
    const rest = fc.array(hookArb(sites, acts, opts), { minLength: 0, maxLength: opts.max ?? 3 });
    if (!opts.lead) return rest;
    return fc.tuple(hookArb(sites, opts.lead, opts), rest).map(([a, r]) => [a, ...r]);
}

export interface Plan {
    steps: Step[];
    hooks: Hook[];
    schedule: ScheduleKind;
    peer: boolean;
    /** the world's other dimensions (`WorldOptions`): the network, the editor, the token, slices */
    lag?: boolean;
    tokenFn?: boolean;
    wrap?: Partial<Wrap>;
    offThrows?: boolean;
    dirty?: 'ok' | 'throw-after' | 'no-off';
    slices?: boolean;
    inject?: { method: string; nth: number; times: number }[];
    actor?: 0 | 1;
    /** steps done after A's start() and before its first welcome is delivered (absent: none) */
    early?: Step[];
}

/** the world's other dimensions, drawn (each one on only in some worlds) */
export const extrasArb = (o: { junk?: boolean; outs?: boolean; dirty?: boolean } = {}): fc.Arbitrary<Omit<Plan, 'steps' | 'hooks' | 'schedule' | 'peer'>> =>
    fc.record({
        lag: fc.boolean(),
        tokenFn: fc.boolean(),
        wrap: fc.record({
            toJSON: fc.boolean(),
            length: fc.boolean(),
            from: fc.integer({ min: 1, max: 4 }),
            outs: o.outs ? fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 2 })), { maxLength: 2 }).map((xs) => new Map(xs)) : fc.constant(new Map<number, number>()),
            junk: o.junk ? fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 2 }) : fc.constant([]),
        }),
        offThrows: fc.boolean(),
        dirty: o.dirty ? fc.constantFrom<'ok' | 'throw-after' | 'no-off'>('ok', 'ok', 'throw-after', 'no-off') : fc.constant<'ok'>('ok'),
        slices: fc.boolean(),
    });

export function planArb(weights: Weights, sites: readonly Site[], acts: readonly Act[], o: { steps?: { min?: number; max?: number; fails?: readonly FailKind[] }; hooks?: HookOpts; schedules?: readonly ScheduleKind[]; extras?: Parameters<typeof extrasArb>[0] | false } = {}): fc.Arbitrary<Plan> {
    const base = fc.record({
        steps: stepsArb(weights, o.steps),
        hooks: hooksArb(sites, acts, o.hooks),
        schedule: fc.constantFrom(...(o.schedules ?? (['deferred', 'sync', 'never'] as const))),
        peer: fc.boolean(),
    });
    if (o.extras === false) return base;
    return fc.tuple(base, extrasArb(o.extras ?? {})).map(([b, x]) => ({ ...b, ...x }));
}

const FATAL = JSON.stringify({ type: 'error', code: 'NOT_FOUND', msg: 'the document is gone (the property)', fatal: true });
const PROTOCOL = JSON.stringify({ type: 'error', code: 'PROTOCOL', msg: 'the server will not go on (the property)', fatal: false });
/** the server refused the presence state A sent (05 REQ-P68) */
const PRESENCE_REFUSED = JSON.stringify({ type: 'error', code: 'PROTOCOL', msg: 'presence: refused (the property)', fatal: false });

export async function doStep(w: World, s: Step): Promise<void> {
    switch (s.k) {
        case 'edit':
            for (let i = 0; i < s.n; i++) w.entry('user.edit', () => w.edit());
            return;
        case 'pump':
        case 'tick':
        case 'clearPresence':
            return w.setPresence(true);
        case 'presence':
        case 'start':
        case 'close':
        case 'refuse':
            w.host(s.k);
            return;
        case 'tasks':
            w.runTasks();
            return;
        case 'up':
            return w.up(s.n);
        case 'down':
            return w.down(s.n);
        case 'fire':
            return w.fireNext();
        case 'advance':
            return w.advance(s.ms);
        case 'peer':
            return w.peerEdit(s.kind);
        case 'cut':
            return w.cut();
        case 'restart':
            return w.restart();
        case 'fail':
            w.entry('user.fail', () => w.editor.fail(s.kind));
            return;
        case 'fatal':
            return w.frame(FATAL);
        case 'protocol':
            return w.frame(PROTOCOL);
        case 'dup':
            return w.dup();
        case 'unavailable':
            return w.frame(JSON.stringify({ type: 'error', code: 'UNAVAILABLE', msg: 'the storage is down (the property)', fatal: false }));
        case 'garbage':
            return w.frame('{"type":"welcome","rev":');
        case 'stopCode':
            // the code alone stops the session (05: VERSION, AUTH, NOT_FOUND), whatever `fatal` says
            return w.frame(JSON.stringify({ type: 'error', code: s.code, msg: 'stop (the property)', fatal: false }));
        case 'lateEdit':
            w.entry('user.edit', () => w.lateEdit());
            return;
        case 'refusePresence':
            // 07 REQ-C88: the session holds no state from then on (unless the host sets one, in the listener or later)
            if (w.linkA()?.alive && w.session.phase !== 'closed') w.lastPresence = null;
            return w.frame(PRESENCE_REFUSED);
        case 'reject':
            return w.reject(s.code);
    }
}

export interface Played {
    w: World;
    /** A came to rest (settled or closed) when healed */
    healed: boolean;
    /** A was settled, not closed, when healed */
    open: boolean;
    /** the first problem of being in step (07 §1.2, INV-1) once healed, or null */
    step: string | null;
    /** healed and not closed, A had no timer of its own armed (07 REQ-C86, REQ-C107) */
    unarmed?: boolean;
    /** the first problem of the presence B sees once healed, or null */
    presence: string | null;
}

/** the world of `plan`: begun, every step done, healed, then closed by the host */
export async function play(plan: Plan, o: Omit<WorldOptions, 'hooks' | 'schedule' | 'peer'> & { wait?: boolean; healRounds?: number; healMs?: number } = {}): Promise<Played> {
    const { steps: _steps, hooks, schedule, peer, early, ...extras } = plan;
    const w = new World({ ...o, ...extras, hooks, schedule, peer });
    await w.begin(early ? async () => {
        for (const s of early) await doStep(w, s);
    } : undefined);
    for (const s of plan.steps) await doStep(w, s);
    let healed = await w.heal(o.healRounds ?? 40, true, o.wait ?? true, o.healMs);
    // an editor that broke 04 (what it handed over is no operation, or could not be read) is found out by the digest check
    // (and so may one whose host's stack ran out where 10 LIM-182 lets an edit go)
    if (healed && (o.wait ?? true) && w.session.phase !== 'closed' && (w.editor.mayDiverge() || w.stackActs > 0)) {
        await w.digestRound();
        healed = await w.heal(o.healRounds ?? 40, true, true, o.healMs);
    }
    const open = w.session.phase !== 'closed';
    // 07 REQ-C86, REQ-C107: a session that is not closed always has a timer of its own armed (its heartbeat, a reconnect)
    const unarmed = open && w.clockA.earliest() === Infinity;
    const step = healed && open ? await w.inStep() : null;
    const presence = healed && open ? w.presenceSeen() : null;
    await w.finish();
    return { w, healed, open, step, presence, unarmed };
}

/** the checks every world ends with; `ids` names the invariants the property states */
export function verdict(p: Played, ids: { accounts?: string; closed?: string; left?: string; escapes?: string; step?: string; presence?: string; phases?: string; closeThrows?: string; bound?: { ids: string; most: number } }): void {
    const { w } = p;
    const ctx = () => `\n  resync reasons ${show(w.resyncReasons)}; errors ${show(w.errors.map((e) => e.code))}; threw ${show(w.threw.map(String).slice(0, 3))}`;
    if (ids.bound) {
        holds(!w.guarded, ids.bound.ids, () => `the host's re-entries within one ${w.mostAt} reached the guard (a call that does not return)`);
        holds(w.most <= ids.bound.most, ids.bound.ids, () => `${w.most} re-entries within one ${w.mostAt} (at most ${ids.bound!.most})`);
    }
    if (ids.accounts) {
        const a = w.accounts();
        holds(a === null, ids.accounts, () => `${a}${ctx()}`);
    }
    if (ids.closed) {
        const c = w.afterClosed();
        holds(c === null, ids.closed, () => `${c}${ctx()}`);
    }
    if (ids.left) {
        const l = w.leftOver();
        holds(l === null, ids.left, () => `${l}${ctx()}`);
    }
    if (ids.escapes) {
        const e = w.escapes();
        holds(e === null, ids.escapes, () => `escaped: ${e}${ctx()}`);
    }
    if (ids.phases) {
        const ph = w.phases();
        holds(ph === null, ids.phases, () => `${ph}${ctx()}`);
    }
    if (ids.closeThrows) {
        const t = w.closeThrows();
        holds(t === null, ids.closeThrows, () => `${t}${ctx()}`);
    }
    if (ids.presence) holds(p.presence === null, ids.presence, () => `${p.presence}${ctx()}`);
    if (ids.step && !w.startThrew) {
        holds(p.healed, ids.step, () => `A did not come to rest when healed (${w.session.phase})${ctx()}`);
        holds(p.step === null, ids.step, () => `${p.step}${ctx()}`);
    }
}
