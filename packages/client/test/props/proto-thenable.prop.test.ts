/**
 * Family thenable (15 bugs: R11P-B4, R11P-B5, R12-THENABLE, R12P-B1, R13-THENABLES, R14SA-3, R13P-B3, R14P-A3, R16SA-4,
 * R17-WHENREJECTED, R18P-B3, R19P-B4, R28P-B2, R5P-B3): whatever a host hands the protocol module, the session, the room or
 * the hub (what a function returns or throws, a member read, a reason), 05 REQ-P57's one rule takes it, and no rejection is
 * left for nobody to handle (REQ-P51: one ends a Node process by default).
 *
 * - TH1, REQ-P51 / REQ-P55 / REQ-P57 / REQ-P59 / REQ-P62 / REQ-P64: each shape of `proto-thenables.ts` at each place of the
 *   protocol module: what `whenRejected`, `settle`, `quietly` and `unawaited` are given follows the rule (`settle`'s outcome
 *   a failure exactly for a shape that rejects; `whenRejected`'s `onRejected` called once exactly then); what `attempt`
 *   catches, what `handled` is given, what `memberOf` reads, what `reasonOf` reads or catches is handled; `shownValue`
 *   calls no getter. After any of them no rejection is left unhandled, and no value a thenable hands over after its first
 *   callback is followed (REQ-P51 point 3, REQ-P59).
 * - TH2, REQ-P57 point 2 / 10 LIM-113: the rule takes the intrinsics when the module loads: with `Promise.prototype.then`
 *   replaced (by one that throws, or does nothing), `Promise.resolve` replaced, the global `Promise` replaced, or
 *   `Promise[Symbol.species]` a getter that throws, none of `whenRejected`, `settle`, `quietly`, `handled` throws, `settle`
 *   gives the rule's outcome, and (but under the species, LIM-113) nothing is left unhandled.
 * - TH3, REQ-P60 / REQ-P62 / REQ-P73 / 07 REQ-C70 / REQ-C66: the session's places: an element of a flush that is no
 *   operation, a flush that throws what captured no array, a flush (and a failure's `captured`) cut short by the host's
 *   stack before a rejected promise (`handledEach`), an editor's `load` that throws, a listener's return, the default key's
 *   `crypto.getRandomValues`, and the WebSocket connector's `url` and constructor: nothing left unhandled.
 * - TH4, REQ-P60 / REQ-P62 / REQ-P57 / 06 REQ-S30: the room's and the hub's places: an identity's `user` and `role` refused
 *   (a thenable is followed once by the rule), `clientId` and `Sink.send` that throw, the room's observer's return, a job of
 *   the room's queue that rejects, a connection let go whose leave rejects: nothing left unhandled.
 * - TH5, REQ-P51 / REQ-P57 / 10 LIM-182: `whenRejected` called at every depth of the last few hundred the stack allows
 *   (real stack: the rule's own promise may be rejected by the stack running out in its executor) leaves no rejection of
 *   anybody's unhandled, for values that are no promise (a rejected promise's own is LIM-182 (4)).
 *
 * Deviations (declared in the record): TH4 calls the room's private `enqueue` and replaces `leave` on the hub's room
 * instance (white-box injection, as earlier batches); TH3 replaces `crypto.getRandomValues` for the run; TH2 replaces
 * intrinsics for a synchronous call and puts them back before anything is awaited.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { attempt, handled, memberOf, quietly, reasonOf, settle, shownValue, unawaited, whenRejected } from '@univer-collab/protocol';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room } from '../../../server/src/index';
import { helloFrame, hubOf } from '../../../server/test/props/hub-world';
import { connOf, hello, submit } from '../../../server/test/props/room-world';
import { emptyBook } from '@univer-collab/ot';
import { ModelEditor, webSocketConnect } from '../../src/index';
import { cell, Peer } from './proto-peer';
import { newThenProbe, type Shape, SHAPES, turns, Unhandled } from './proto-thenables';

const SEED = propsSeed(20271302);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
/** a shape whose rejection exists before anybody calls a `then` of it, other than as a native promise (a member) */
const MEMBER = new Set(['object whose then is a rejected promise']);
/** the shapes a place that gives `handled` only (no rule) may get: their rejections are native promises, or made only by a call of `then` */
const HELD = SHAPES.filter((s) => !MEMBER.has(s.name));
const outcome = (o: unknown): string => (o === undefined ? 'nothing (not settled)' : typeof o === 'object' && o !== null && 'error' in o ? 'a failure' : 'a value');

type RuleSite = 'whenRejected' | 'settle' | 'quietly' | 'unawaited';
type HeldSite = 'attempt' | 'handled' | 'memberOf' | 'memberOfGetter' | 'reasonOfMessage' | 'reasonOfToString' | 'reasonOfGetter' | 'shownValueGetter';
const RULE_SITES: readonly RuleSite[] = ['whenRejected', 'settle', 'quietly', 'unawaited'];
const HELD_SITES: readonly HeldSite[] = ['attempt', 'handled', 'memberOf', 'memberOfGetter', 'reasonOfMessage', 'reasonOfToString', 'reasonOfGetter', 'shownValueGetter'];
const IDS: Record<RuleSite | HeldSite, string> = {
    whenRejected: 'REQ-P57',
    settle: 'REQ-P51,REQ-P57',
    quietly: 'REQ-P57',
    unawaited: 'REQ-P55,REQ-P57',
    attempt: 'REQ-P59',
    handled: 'REQ-P59',
    memberOf: 'REQ-P64',
    memberOfGetter: 'REQ-P64',
    reasonOfMessage: 'REQ-P64',
    reasonOfToString: 'REQ-P62',
    reasonOfGetter: 'REQ-P62',
    shownValueGetter: 'REQ-P57,REQ-P64',
};

/** runs `later` and the turns of the event loop until nothing more is pushed (a few rounds) */
async function settleAll(later: (() => void)[]): Promise<void> {
    await turns(2);
    for (let i = 0; i < 4 && later.length; i++) {
        for (const f of later.splice(0)) f();
        await turns(2);
    }
}

describe('thenable: one rule for what may be a thenable, and no rejection left for nobody', () => {
    it('TH1, REQ-P51 / REQ-P55 / REQ-P57 / REQ-P59 / REQ-P62 / REQ-P64: every shape at every place of the protocol module', async () => {
        const watch = new Unhandled().on();
        const tally: Record<string, number> = {};
        try {
            await checkAsync(
                SEED,
                700,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const rule = r.int(0, 1) === 0;
                    const site: RuleSite | HeldSite = rule ? pick(r, RULE_SITES) : pick(r, HELD_SITES);
                    const shape: Shape = rule ? pick(r, SHAPES) : pick(r, HELD);
                    tally[rule ? 'rule' : 'held'] = (tally[rule ? 'rule' : 'held'] ?? 0) + 1;
                    const later: (() => void)[] = [];
                    const probe = newThenProbe();
                    watch.take();
                    let settled: unknown;
                    let told = 0;
                    let getterCalls = 0;
                    const make = (): unknown => shape.make(later, probe);
                    const name = `${shape.name} at ${site}`;
                    const call = (): void => {
                        switch (site) {
                            case 'whenRejected':
                                whenRejected(make(), () => void told++);
                                return;
                            case 'settle':
                                void settle(make).then((o) => void (settled = o));
                                return;
                            case 'quietly':
                                quietly(make);
                                return;
                            case 'unawaited':
                                unawaited(make);
                                return;
                            case 'attempt': {
                                const x = make();
                                attempt(() => {
                                    throw x;
                                });
                                return;
                            }
                            case 'handled':
                                handled(make());
                                return;
                            case 'memberOf':
                                memberOf({ k: make() }, 'k');
                                return;
                            case 'memberOfGetter': {
                                const x = make();
                                memberOf(Object.defineProperty({}, 'k', { get: () => x, enumerable: true }), 'k');
                                return;
                            }
                            case 'reasonOfMessage': {
                                const e = new Error('m');
                                Object.defineProperty(e, 'message', { value: make(), writable: true, configurable: true });
                                reasonOf(e);
                                return;
                            }
                            case 'reasonOfToString': {
                                const x = make();
                                reasonOf({
                                    toString: () => {
                                        throw x;
                                    },
                                });
                                return;
                            }
                            case 'reasonOfGetter': {
                                const x = make();
                                reasonOf(
                                    Object.defineProperty(new Error('m'), 'message', {
                                        get: () => {
                                            throw x;
                                        },
                                    })
                                );
                                return;
                            }
                            case 'shownValueGetter':
                                shownValue({
                                    a: 1,
                                    get k() {
                                        getterCalls++;
                                        return make();
                                    },
                                });
                                return;
                        }
                    };
                    let threw: unknown = null;
                    try {
                        call();
                    } catch (e) {
                        threw = e;
                    }
                    await settleAll(later);
                    const left = watch.take();
                    holds(threw === null, IDS[site], () => `${name}: the call threw ${String(threw)}`);
                    holds(left.length === 0, `REQ-P51,${IDS[site]}`, () => `${name}: rejections nobody handled: ${show(left)}`);
                    holds(probe.followed === 0, 'REQ-P51,REQ-P59', () => `${name}: a value handed over after the first callback was followed (${probe.followed} calls of its then)`);
                    if (site === 'settle') holds(outcome(settled) === (shape.rejects ? 'a failure' : 'a value'), 'REQ-P51,REQ-P57', () => `${name}: settle gave ${outcome(settled)}`);
                    if (site === 'whenRejected') holds(told === (shape.rejects ? 1 : 0), 'REQ-P57', () => `${name}: onRejected was called ${told} times`);
                    if (site === 'shownValueGetter') holds(getterCalls === 0, 'REQ-P57,REQ-P64', () => `${name}: shownValue called the getter ${getterCalls} times`);
                })
            );
        } finally {
            watch.off();
        }
        holds((tally.rule ?? 0) > 100 && (tally.held ?? 0) > 100, 'generator', () => show(tally));
    });

    it('TH1b, REQ-P57: a thenable that fulfils with thenables without end is given up at the rule\'s depth, a failure', async () => {
        const watch = new Unhandled().on();
        try {
            await checkAsync(
                SEED + 1,
                60,
                fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.boolean(), async (start, rejectAtEnd) => {
                    const later: (() => void)[] = [];
                    let made = 0;
                    // each level calls back later (a turn the property drives), with the next level
                    const level = (): object => ({
                        then: (ok: (v: unknown) => void) => {
                            made++;
                            later.push(() => ok(made > 40 && rejectAtEnd ? Promise.reject(new Error('the end')) : level()));
                        },
                    });
                    let settled: unknown;
                    void settle(() => level()).then((o) => void (settled = o));
                    for (let i = 0; i < 14 + start; i++) {
                        for (const f of later.splice(0)) f();
                        await turns(1);
                    }
                    const left = watch.take();
                    later.length = 0;
                    holds(outcome(settled) === 'a failure', 'REQ-P57', () => `a thenable fulfilled with thenables without end (${made} levels followed) gave ${outcome(settled)}`);
                    holds(made <= 9, 'REQ-P57', () => `${made} levels of a thenable without end were followed`);
                    holds(left.length === 0, 'REQ-P51', () => `rejections nobody handled: ${show(left)}`);
                })
            );
        } finally {
            watch.off();
        }
    });

    it('TH2, REQ-P57 / 10 LIM-113: the rule runs on the intrinsics the module took, whatever the host replaced afterwards', async () => {
        type Patch = 'then-throws' | 'then-nothing' | 'resolve-throws' | 'Promise-throws' | 'species-throws';
        const PATCHES: readonly Patch[] = ['then-throws', 'then-nothing', 'resolve-throws', 'Promise-throws', 'species-throws'];
        // under the species, no native promise can be given a handler by anybody (LIM-113): shapes that make no rejected promise
        const QUIET = new Set(['object without then', 'thenable that fulfils', 'thenable that rejects', 'thenable whose then throws', 'thenable whose then getter throws']);
        const watch = new Unhandled().on();
        const realThen = Promise.prototype.then;
        const realResolve = Promise.resolve;
        const RealPromise = Promise;
        const species = Object.getOwnPropertyDescriptor(Promise, Symbol.species)!;
        try {
            await checkAsync(
                SEED + 2,
                400,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const patch = pick(r, PATCHES);
                    const site = pick(r, ['whenRejected', 'settle', 'quietly', 'handled'] as const);
                    // a thenable whose own then makes a promise would meet the host's replacement itself (its then throws)
                    const own = (s: Shape): boolean => !(s.thenable && /promise/.test(s.name) && (patch === 'resolve-throws' || patch === 'Promise-throws'));
                    const pool = (patch === 'species-throws' ? SHAPES.filter((s) => QUIET.has(s.name)) : site === 'handled' ? HELD : SHAPES).filter(own);
                    const prim = r.int(0, 3) === 0;
                    const shape = pick(r, pool);
                    const later: (() => void)[] = [];
                    const probe = newThenProbe();
                    watch.take();
                    const x: unknown = prim ? pick(r, [0, 'k', null, undefined, true]) : shape.make(later, probe);
                    const xName = prim ? `the primitive ${String(x)}` : shape.name;
                    let told = 0;
                    let pending: Promise<unknown> | null = null;
                    let threw: unknown = null;
                    try {
                        switch (patch) {
                            case 'then-throws':
                                Promise.prototype.then = function () {
                                    throw new Error('the host replaced then');
                                } as never;
                                break;
                            case 'then-nothing':
                                Promise.prototype.then = function () {
                                    return undefined;
                                } as never;
                                break;
                            case 'resolve-throws':
                                Promise.resolve = (() => {
                                    throw new Error('the host replaced Promise.resolve');
                                }) as never;
                                break;
                            case 'Promise-throws':
                                (globalThis as { Promise: unknown }).Promise = function () {
                                    throw new Error('the host replaced Promise');
                                };
                                break;
                            case 'species-throws':
                                Object.defineProperty(Promise, Symbol.species, {
                                    get: () => {
                                        throw new Error('the host made the species throw');
                                    },
                                    configurable: true,
                                });
                                break;
                        }
                        switch (site) {
                            case 'whenRejected':
                                whenRejected(x, () => void told++);
                                break;
                            case 'settle':
                                pending = settle(() => x);
                                break;
                            case 'quietly':
                                quietly(() => x);
                                break;
                            case 'handled':
                                handled(x);
                                break;
                        }
                    } catch (e) {
                        threw = e;
                    } finally {
                        Promise.prototype.then = realThen;
                        Promise.resolve = realResolve;
                        (globalThis as { Promise: unknown }).Promise = RealPromise;
                        Object.defineProperty(Promise, Symbol.species, species);
                    }
                    let settled: unknown;
                    let rejected: unknown = null;
                    if (pending) (pending as Promise<unknown>).then((o) => void (settled = o), (e) => void (rejected = e ?? 'undefined'));
                    await settleAll(later);
                    const left = watch.take();
                    const name = `${xName} at ${site}, with ${patch}`;
                    holds(threw === null, 'REQ-P57', () => `${name}: it threw ${String(threw)}`);
                    if (patch !== 'species-throws') {
                        holds(left.length === 0, 'REQ-P51,REQ-P57', () => `${name}: rejections nobody handled: ${show(left)}`);
                        const rejects = !prim && shape.rejects;
                        if (site === 'settle') holds(rejected === null && outcome(settled) === (rejects ? 'a failure' : 'a value'), 'REQ-P57', () => `${name}: settle gave ${rejected !== null ? `a rejection (${String(rejected)})` : outcome(settled)}`);
                        if (site === 'whenRejected') holds(told === (rejects ? 1 : 0), 'REQ-P57', () => `${name}: onRejected was called ${told} times`);
                    }
                })
            );
        } finally {
            Promise.prototype.then = realThen;
            Promise.resolve = realResolve;
            (globalThis as { Promise: unknown }).Promise = RealPromise;
            Object.defineProperty(Promise, Symbol.species, species);
            watch.off();
        }
    });

    it('TH3, REQ-P60 / REQ-P62 / REQ-P73 / REQ-C70: the session gives what it refuses, catches or cuts short a handler', async () => {
        type Site = 'element' | 'capturedNone' | 'cutFlush' | 'cutCaptured' | 'load' | 'listener' | 'randomValues' | 'wsUrl' | 'wsCtor';
        const SITES: readonly Site[] = ['element', 'capturedNone', 'cutFlush', 'cutCaptured', 'load', 'listener', 'randomValues', 'wsUrl', 'wsCtor'];
        const IDS3: Record<Site, string> = {
            element: 'REQ-P60',
            capturedNone: 'REQ-P64',
            cutFlush: 'REQ-P60,REQ-P73',
            cutCaptured: 'REQ-P60,REQ-P73',
            load: 'REQ-P62',
            listener: 'REQ-P57',
            randomValues: 'REQ-P55,REQ-C70',
            wsUrl: 'REQ-P62',
            wsCtor: 'REQ-P62',
        };
        /** an element whose copy runs out of the host's stack, as the engine says it (07 REQ-C71's `stackOut`) */
        const stackOut = (): object => ({
            toJSON: () => {
                throw new RangeError('Maximum call stack size exceeded');
            },
        });
        const watch = new Unhandled().on();
        const tally: Record<string, number> = {};
        try {
            await checkAsync(
                SEED + 3,
                500,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const site = pick(r, SITES);
                    // places that apply the rule get any shape; the others only handle (`handled`, `handledEach`)
                    const ruled = site === 'element' || site === 'listener' || site === 'randomValues';
                    const shape = pick(r, ruled ? SHAPES : HELD);
                    tally[site] = (tally[site] ?? 0) + 1;
                    const later: (() => void)[] = [];
                    const probe = newThenProbe();
                    const make = (): unknown => shape.make(later, probe);
                    watch.take();
                    let threw: unknown = null;
                    let armed = false;
                    const many = r.int(1, 3);
                    class Hostile extends ModelEditor {
                        override flush(f?: boolean): never {
                            const ops = super.flush(f);
                            if (!armed || site === 'load') return ops as never;
                            armed = false;
                            switch (site) {
                                case 'element':
                                    return [cell(0, 0, 'a'), ...Array.from({ length: many }, make)] as never;
                                case 'cutFlush':
                                    return [cell(0, 0, 'a'), stackOut(), ...Array.from({ length: many }, make)] as never;
                                case 'capturedNone':
                                    throw Object.assign(new Error('the flush failed'), { captured: make() });
                                case 'cutCaptured':
                                    throw Object.assign(new Error('the flush failed'), { captured: [cell(0, 0, 'a'), stackOut(), ...Array.from({ length: many }, make)] });
                                default:
                                    return ops as never;
                            }
                        }
                        override load(b: Parameters<ModelEditor['load']>[0]): void {
                            if (site === 'load' && armed) {
                                armed = false;
                                throw make();
                            }
                            super.load(b);
                        }
                    }
                    const editor = new Hostile(emptyBook());
                    let peer: InstanceType<typeof Peer> | null = null;
                    const c = globalThis.crypto as unknown as Record<string, unknown>;
                    try {
                        if (site === 'wsUrl' || site === 'wsCtor') {
                            const x = make();
                            const connect = webSocketConnect(
                                site === 'wsUrl'
                                    ? () => {
                                          throw x;
                                      }
                                    : 'ws://nowhere',
                                class {
                                    constructor() {
                                        if (site === 'wsCtor') throw x;
                                    }
                                } as never
                            );
                            let closes = 0;
                            connect({ open: () => {}, message: () => {}, close: () => void closes++ });
                        } else if (site === 'randomValues') {
                            Object.defineProperty(c, 'getRandomValues', {
                                value: (a: Uint8Array) => {
                                    a.fill(7);
                                    return make();
                                },
                                configurable: true,
                                writable: true,
                            });
                            try {
                                peer = new Peer({ editor, options: { newKey: undefined } });
                                peer.live();
                            } finally {
                                delete c.getRandomValues;
                            }
                        } else {
                            peer = new Peer({ editor });
                            if (site === 'listener') peer.session.on('commit', (() => make()) as never);
                            if (site === 'load') armed = true;
                            peer.live();
                            if (site === 'listener') {
                                peer.deliver({ type: 'op', ...peer.entry([cell(1, 1, 'b')]) });
                            } else if (site !== 'load') {
                                armed = true;
                                try {
                                    peer.session.pump();
                                } catch (e) {
                                    // the stack ran out in the copy (`cutFlush`): the RangeError goes on (07 REQ-C85)
                                    if (!(e instanceof RangeError)) throw e;
                                }
                                peer.runTasks();
                            }
                        }
                        // a turn of the event loop before anything else copies again: a rejected promise is reported at its end
                        await turns(1);
                    } catch (e) {
                        threw = e;
                    } finally {
                        peer?.end();
                    }
                    await settleAll(later);
                    const left = watch.take();
                    const name = `${shape.name} at ${site}`;
                    holds(threw === null, IDS3[site], () => `${name}: it threw ${String(threw)}`);
                    holds(left.length === 0, `REQ-P51,${IDS3[site]}`, () => `${name}: rejections nobody handled: ${show(left)}`);
                })
            );
        } finally {
            watch.off();
        }
        holds(Object.keys(tally).length === 9, 'generator', () => show(tally));
    });

    it('TH4, REQ-P60 / REQ-P62 / REQ-P57 / REQ-S30: the room and the hub give what they refuse or catch a handler', async () => {
        type Site = 'user' | 'role' | 'roomClientId' | 'hubClientId' | 'send' | 'observer' | 'queue' | 'leave';
        const SITES: readonly Site[] = ['user', 'role', 'roomClientId', 'hubClientId', 'send', 'observer', 'queue', 'leave'];
        const IDS4: Record<Site, string> = { user: 'REQ-P60', role: 'REQ-P60', roomClientId: 'REQ-P62', hubClientId: 'REQ-P62', send: 'REQ-P62', observer: 'REQ-P57,REQ-S30', queue: 'REQ-P62', leave: 'REQ-P62' };
        const watch = new Unhandled().on();
        const tally: Record<string, number> = {};
        try {
            await checkAsync(
                SEED + 4,
                400,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const site = pick(r, SITES);
                    const ruled = site === 'user' || site === 'role' || site === 'observer';
                    const shape = pick(r, ruled ? SHAPES : HELD);
                    tally[site] = (tally[site] ?? 0) + 1;
                    const later: (() => void)[] = [];
                    const probe = newThenProbe();
                    const make = (): unknown => shape.make(later, probe);
                    watch.take();
                    let threw: unknown = null;
                    try {
                        if (site === 'hubClientId' || site === 'send' || site === 'leave') {
                            const hub = hubOf({
                                storage: new MemoryStorage(),
                                create: () => book(1, 4, 4),
                                room: site === 'hubClientId' ? { clientId: () => { throw make(); } } : {},
                            });
                            let sends = 0;
                            const peer = hub.accept({
                                send: () => {
                                    if (site === 'send' && sends++ === 0) throw make();
                                },
                                close: () => {},
                            });
                            await peer.message(helloFrame('ka', { token: 'ua' }));
                            await turns(1);
                            if (site === 'leave') {
                                const room = await (hub as unknown as { rooms: Map<string, Promise<Room>> }).rooms.get('doc');
                                if (room) (room as unknown as { leave: () => Promise<void> }).leave = () => Promise.reject(make());
                            }
                            await peer.closed();
                            await turns(1);
                            await hub.close();
                        } else {
                            const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), {
                                clientId: site === 'roomClientId' ? () => { throw make(); } : (k) => k,
                                onEvent: site === 'observer' ? (() => make()) as never : undefined,
                            });
                            const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                            const identity = site === 'user' ? { user: make(), role: 'writer' } : site === 'role' ? { user: 'ua', role: make() } : a.identity;
                            await room.join(a.conn, hello('ka', { conn: 1 }), identity as never);
                            // a commit, which the observer hears (06 REQ-S30)
                            if (site === 'observer') await room.receive(a.conn, submit(1, room.head, [setCell(0, 0, { c: v('a') })]));
                            if (site === 'queue') {
                                await (room as unknown as { enqueue: (job: () => unknown) => Promise<void> }).enqueue(() => {
                                    throw make();
                                });
                            }
                            await room.idle();
                            await room.close();
                        }
                    } catch (e) {
                        threw = e;
                    }
                    await settleAll(later);
                    const left = watch.take();
                    const name = `${shape.name} at ${site}`;
                    holds(threw === null, IDS4[site], () => `${name}: it threw ${String(threw)}`);
                    holds(left.length === 0, `REQ-P51,${IDS4[site]}`, () => `${name}: rejections nobody handled: ${show(left)}`);
                    // REQ-P60: a member refused goes through the rule, which follows a thenable once
                    if ((site === 'user' || site === 'role') && shape.thenable) holds(probe.calls === 1, 'REQ-P60,REQ-P57', () => `${name}: its then was called ${probe.calls} times`);
                })
            );
        } finally {
            watch.off();
        }
        holds(Object.keys(tally).length === 8, 'generator', () => show(tally));
    });

    it('TH5, REQ-P51 / REQ-P57 / LIM-182: whenRejected at the end of the host\'s stack leaves nothing unhandled', async () => {
        const watch = new Unhandled().on();
        try {
            await checkAsync(
                SEED + 5,
                6,
                fc.asyncProperty(fc.constantFrom('object without then', 'thenable that rejects', 'thenable that fulfils'), fc.integer({ min: 300, max: 700 }), async (kind, window) => {
                    watch.take();
                    const make = (): unknown =>
                        kind === 'object without then' ? { a: 1 } : kind === 'thenable that rejects' ? { then: (_o: unknown, no: (e: unknown) => void) => no(new Error('refused')) } : { then: (ok: (v: unknown) => void) => ok(1) };
                    // the deepest the recursion below reaches here
                    let end = 0;
                    const probe = (n: number): void => {
                        end = n;
                        probe(n + 1);
                    };
                    try {
                        probe(0);
                    } catch {
                        // the stack's end
                    }
                    let reached = 0;
                    let threw = 0;
                    for (let target = Math.max(0, end - window); target <= end + 50; target++) {
                        const value = make();
                        let at = false;
                        const deep = (n: number): void => {
                            if (n < target) return deep(n + 1);
                            at = true;
                            whenRejected(value);
                        };
                        try {
                            deep(0);
                        } catch {
                            // the stack ran out on the way in (10 LIM-182: any call may): the caller knows
                            if (at) threw++;
                        }
                        if (at) reached++;
                    }
                    for (let i = 0; i < 5; i++) await turns(1);
                    const left = watch.take();
                    holds(left.length === 0, 'REQ-P51,REQ-P57', () => `${kind}: whenRejected at ${reached} depths near the stack's end (${threw} threw on the way in) left ${left.length} rejections unhandled: ${show(left.slice(0, 5))}`);
                })
            );
        } finally {
            watch.off();
        }
    });
});
