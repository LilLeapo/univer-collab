/**
 * Which command is executing a mutation, as the adapters know it, and the `trigger` Univer gives the mutation set right
 * (04 REQ-AD158, REQ-AD159; R14A-A1).
 *
 * Univer 1.6.3 keeps a stack of what it is executing (`CommandService._commandExecutionStack`) and gives each mutation
 * the id of the last command on it as `trigger` (`_attachMutationTrigger`, ASM-AD109). An execution cut short (a
 * before-listener throws: a host's cancel, the facade's `cancel`, Univer's own permission check; the handler throws; an
 * `onCommandExecuted` listener throws) leaves its entry there for good, and an `executeCommand` keeps its entry until its
 * promise settles (ASM-AD109). From then on Univer gives a mutation executed alone (by an application, by the adapters'
 * own writes) the id of a command that is not executing it: the formula plugin then keeps a value write from the engine
 * (ASM-AD110), and capture took such a mutation for one of that command (R14A-A1).
 *
 * The adapters do not read that stack. They wrap the command service's two execution methods on the instance (as
 * `kept.ts` wraps the engine's, by `call`, never spread: 05 REQ-P32): each call is a frame while it runs synchronously,
 * and Univer's own lookup of the call (`_attachMutationTrigger`, called first thing in both methods with the registered
 * command, ASM-AD109) gives the frame its type. They wrap Univer's call of the handler too (`_syncExecute`, `_execute`,
 * which both methods call through the instance after the before-listeners and before `onCommandExecuted`, ASM-AD116):
 * a frame's handler runs between the two (round 15, R15A-A1). The command executing a mutation is the command whose
 * handler runs it, and only that: walking out from the mutation's frame, an operation's handler is passed through, a
 * command's handler is the executor, and anything else makes the mutation one executed alone: a command's or an
 * operation's before-listeners or `onCommandExecuted` and collab listeners, and another mutation's listeners or
 * handler (an application's listener reacting to a mutation). One exception keeps the formula plugin's own rewrite
 * with the mutation it follows: a mutation executed `onlyLocal` from another mutation's before-listener (the plugin's
 * `_handleSetRangeValuesMutation`, ASM-AD30, ASM-AD37) counts as that mutation's. A command awaiting (an
 * `executeCommand` whose handler awaits, ASM-AD111) is no frame, and neither is one cut short: a mutation executed
 * meanwhile counts as executed alone, and so does what a command executes after an `await` (LIM-AD49).
 *
 * While the adapters write into Univer (`ours`: remote operations, a load, capture's quiet repairs), each mutation that
 * is not one of their own writes (`own`) is put to `refuse` at its lookup, before any of its listeners runs (REQ-AD167),
 * with whether a command executes it (a command's frame comes before an own write's, walking out): what `refuse`
 * returns is thrown there, and Univer's `syncExecuteCommand`/`executeCommand` return false for a
 * `CustomCommandExecutionError` (ASM-AD29), having run nothing of the mutation.
 */
import type { ICommandService } from '@univerjs/core';
import { CommandType } from '@univerjs/core';

/**
 * The ids of the commands whose `set-range-values` the formula plugin of `@univerjs/sheets-formula` 1.6.3 keeps from the
 * formula engine by their `trigger` (ASM-AD110): `ActiveDirtyController.shouldTrigger` (the first three; nothing is
 * marked dirty) and `shouldSkipFormulaUpdateForSetRangeValues` (all four; the formula data are not updated).
 */
export const PLUGIN_SKIPS: ReadonlySet<string> = new Set([
    'sheet.command.set-style', 'sheet.command.set-border', 'sheet.command.clear-selection-format', 'sheet.command.set-range-custom-metadata',
]);

/**
 * A call of `executeCommand` or `syncExecuteCommand` while it runs synchronously; its type once Univer looked it up;
 * where it is: its lookup and before-listeners (`before`), its handler (`handler`), its listeners after it (`after`).
 */
interface Frame {
    readonly id: string;
    /** the call's parameters; those Univer looks up, when a host's wrapper below the editor's passed a copy on (REQ-AD188) */
    params: unknown;
    readonly options: unknown;
    /** one of the adapters' own writes (`ownWrites`) */
    readonly own: boolean;
    type: number | undefined;
    phase: 'before' | 'handler' | 'after';
}

/** A mutation put to `refuse` (REQ-AD167): its id, parameters and options, and whether a command executes it. */
export interface Call {
    readonly id: string;
    readonly params: unknown;
    readonly options: unknown;
    /** a command's frame comes before any of the adapters' own writes, walking out from the mutation's */
    readonly inCommand: boolean;
    /**
     * the call just outside it is one of the adapters' own writes, in its lookup and before-listeners: a side effect a
     * before-listener of their write executed (the formula plugin's rewrite of the cells it writes, ASM-AD30), not a
     * reaction to it (REQ-AD176)
     */
    readonly inOwnBefore: boolean;
}

/**
 * The parameters of the adapters' own writes (`exec`, `run`), put here just before they execute them: their frames are
 * theirs (REQ-AD167), whatever options they carry.
 */
export const ownWrites = new WeakSet<object>();

/**
 * The id of the adapters' own write being called now (`exec`, `run`), until the call reaches the editor's wrapper
 * (`enter`), which takes it as theirs whatever parameter object it gets (REQ-AD175, R16A-A7): a host's wrapper of
 * `syncExecuteCommand` put on after the attach that passes a copy of the parameters on (outside the editor's wrapper)
 * made the editor refuse its own write as the host's (`WHILE_WRITING`), and capture failed. Taken by the first call of
 * that id to reach the wrapper, and given up when the write returns.
 */
export const ownCall: { id: string | undefined } = { id: undefined };

/** The command executing a mutation (REQ-AD158): one per call, so that two calls of a command are two. */
export interface Executor {
    readonly id: string;
}

export interface Execution {
    /**
     * The command that was executing the mutation of these parameters when Univer executed it (REQ-AD158): read at
     * Univer's lookup of the mutation, which comes before its before-listeners. Undefined when it ran alone, and when the
     * adapters did not see it executed (another mutation's parameters, or a Univer whose lookup they do not hook).
     */
    executorOf(params: unknown): Executor | undefined;
    /**
     * The parameters of the mutation from whose before-listeners the mutation of these parameters was executed `onlyLocal`:
     * the formula plugin's rewrite of the cells a `set-range-values` writes, executed before capture's before-listener of
     * that write (`_handleSetRangeValuesMutation`, ASM-AD163: `v` and `t` taken off every cell of the write with an `f` or
     * an `si`), as `executorOf` counts it that mutation's. Read at Univer's lookup; undefined for any other mutation
     * (round 27, R27A-E2, REQ-AD224).
     */
    rewriteOf(params: unknown): object | undefined;
    /**
     * Whether Univer began executing the mutation of these parameters while the adapters followed it: false for one
     * whose execution began before (an `executeCommand` of a mutation in flight at attach, whose handler ran before and
     * whose report comes after: REQ-AD150 item 3, R14A-A5) and for parameters that are no object.
     */
    began(params: unknown): boolean;
    /**
     * Whether the mutation of these parameters is being executed now and Univer has not finished its handler (REQ-AD172,
     * ASM-AD130): its call is in its lookup and before-listeners, or in its handler. False once its handler returned or
     * threw, once its call is no frame (returned, threw, or was cut short by a before-listener), and for parameters that
     * are no object.
     */
    unexecuted(params: unknown): boolean;
    /** Take the wrappers out (the editor's end, REQ-AD139). */
    off(): void;
}

/** The methods wrapped here take at most three arguments (`executeCommand(id, params, options)`, `_attachMutationTrigger(command, params)`). */
type Method = (this: unknown, a?: unknown, b?: unknown, c?: unknown) => unknown;

/**
 * Put `wrap` in place of `obj[key]` on the object itself; returns what takes it out again (or makes it inert, should
 * another wrapper sit on it now). Undefined, and nothing put, when `obj` does not give back what is put on it: a host's
 * handle whose command service is a proxy or a wrapper of Univer's (its own function read, its target's written: the
 * wrapper would call itself; LIM-AD50).
 */
function wrapOwn(obj: object, key: string, wrap: (inner: Method) => Method): (() => void) | undefined {
    const o = obj as Record<string, unknown>;
    const inner = o[key];
    if (typeof inner !== 'function') return undefined;
    const own = Object.prototype.hasOwnProperty.call(o, key);
    let active = true;
    const wrapped = wrap(inner as Method);
    const outer: Method = function (this: unknown, a?: unknown, b?: unknown, c?: unknown) {
        return active ? wrapped.call(this, a, b, c) : (inner as Method).call(this, a, b, c);
    };
    const off = (): void => {
        active = false;
        if (o[key] !== outer) return;
        if (own) o[key] = inner;
        else delete o[key];
    };
    o[key] = outer;
    if (o[key] === outer) return off;
    active = false;
    if (own) o[key] = inner;
    else delete o[key];
    return undefined;
}

/** The innermost frame of `type`, `self` (the mutation's own) left out. */
function innermost(frames: readonly Frame[], self: Frame | undefined, type: number): Frame | undefined {
    for (let i = frames.length - 1; i >= 0; i--) {
        const f = frames[i]!;
        if (f !== self && f.type === type) return f;
    }
    return undefined;
}

/**
 * Whether a mutation's options are those of the formula plugin's own rewrite (`onlyLocal`, ASM-AD30, ASM-AD37: its
 * nested `set-range-values`, `SetTriggerFormulaCalculationStart`, `SetFormulaData`, `SetArrayFormulaData`).
 */
function pluginOwn(options: unknown): boolean {
    return (options as { onlyLocal?: unknown } | null | undefined)?.onlyLocal === true;
}

/**
 * Follow the executions of `commands` (REQ-AD158) and set the `trigger` of each mutation right (REQ-AD159). `ours`: the
 * adapters are writing (remote operations, a load, capture's quiet writes), whose mutations no command executes.
 * `refuse`: asked about each mutation not the adapters' own while they write (REQ-AD167). `looked`: told the id of each
 * call Univer looks up, before any of its before-listeners runs (ASM-AD109; REQ-AD209: a calculation's start a host's
 * before-listener cancels before capture's hears it). Undefined when the service has not the shape of 1.6.3 (no
 * `_attachMutationTrigger`, or the two methods or `_syncExecute`, `_execute` are no functions): nothing is followed or set,
 * and every mutation counts as executed alone (LIM-AD50).
 */
export function watchExecution(commands: ICommandService, ours: () => boolean, refuse?: (call: Call) => Error | undefined, looked?: (id: string) => void): Execution | undefined {
    const frames: Frame[] = [];
    // by the mutation's parameters (the object Univer passes to its listeners): null when it ran alone
    const executors = new WeakMap<object, Frame | null>();
    // by the parameters of the formula plugin's rewrite: those of the mutation from whose before-listeners it ran (R27A-E2)
    const rewrites = new WeakMap<object, object>();
    /**
     * The command executing the mutation of frame `self` (REQ-AD158 as of round 15): walking out from it, through
     * operations' handlers, the first command whose handler runs; null when something else comes first (see the head).
     */
    const executorOf = (self: Frame | undefined): Frame | null => {
        const from = self !== undefined ? frames.lastIndexOf(self) : frames.length;
        for (let i = from - 1; i >= 0; i--) {
            const f = frames[i]!;
            if (f.type === CommandType.OPERATION && f.phase === 'handler') continue;
            if (f.type === CommandType.COMMAND && f.phase === 'handler') return f;
            // the formula plugin's rewrite from the before-listener of the mutation it follows: that mutation's
            if (f.type === CommandType.MUTATION && f.phase === 'before' && self !== undefined && pluginOwn(self.options) && f.params !== null && typeof f.params === 'object') {
                return executors.get(f.params) ?? null;
            }
            return null;
        }
        return null;
    };
    /** Whether a command's frame comes before an own write's, walking out from `self` (REQ-AD167). */
    const inCommand = (self: Frame): boolean => {
        for (let i = frames.lastIndexOf(self) - 1; i >= 0; i--) {
            const f = frames[i]!;
            if (f.own) return false;
            if (f.type === CommandType.COMMAND) return true;
        }
        return false;
    };
    const enter = (inner: Method): Method => function (this: unknown, id?: unknown, params?: unknown, options?: unknown) {
        // the adapters' own write: its parameters marked, or the call they are making now (a host's wrapper between them
        // and this one may have copied the parameters, REQ-AD175), which the first call of its id takes
        const next = ownCall.id !== undefined && ownCall.id === String(id);
        if (next) ownCall.id = undefined;
        const own = next || (params !== null && typeof params === 'object' && ownWrites.has(params));
        const frame: Frame = { id: String(id), params, options, own, type: undefined, phase: 'before' };
        frames.push(frame);
        try {
            return inner.call(this, id, params, options);
        } finally {
            // synchronously, the way it came in: the call returned, threw, or (`executeCommand`) awaits from here on
            const at = frames.lastIndexOf(frame);
            if (at >= 0) frames.splice(at, 1);
        }
    };
    const offLookup = wrapOwn(commands, '_attachMutationTrigger', (inner) => function (this: unknown, command?: unknown, params?: unknown) {
        const cmd = command as { id?: unknown; type?: unknown } | null | undefined;
        // the call Univer looks up now is the innermost frame: each pushes its frame just before Univer's own code runs,
        // and Univer looks the call up before anything else of it (ASM-AD109)
        const top = frames[frames.length - 1];
        const self = top !== undefined && top.type === undefined && top.id === cmd?.id ? top : undefined;
        // a host's wrapper below the editor's (put on the instance before the attach) passed a copy of the parameters on:
        // the call is this one all the same, and Univer, its listeners and the handler use the copy (REQ-AD188, R17A-A5:
        // else every mutation counted as executed alone, and a flush in a host's before-listener took the marks of an
        // edit not yet written, LIM-AD50)
        if (self && self.params !== params) self.params = params;
        if (self) self.type = typeof cmd?.type === 'number' ? cmd.type : undefined;
        if (looked) looked(String(cmd?.id));
        // a mutation that is not the adapters' while they write into Univer: refused before anything of it runs (REQ-AD167)
        const mine = ours();
        if (mine && refuse && self && !self.own && self.type === CommandType.MUTATION) {
            const parent = frames[frames.lastIndexOf(self) - 1];
            const no = refuse({ id: self.id, params, options: self.options, inCommand: inCommand(self), inOwnBefore: parent !== undefined && parent.own && parent.phase === 'before' });
            if (no) throw no;
        }
        const p = cmd?.type === CommandType.MUTATION && params !== null && typeof params === 'object' ? params as Record<string, unknown> : undefined;
        const had = p !== undefined && 'trigger' in p;
        const was = p?.trigger;
        const out = inner.call(this, command, params);
        if (!p) return out;
        const executor = executorOf(self);
        executors.set(p, executor);
        // the formula plugin's rewrite from the before-listener of the mutation it follows (`executorOf`'s exception)
        const parent = self !== undefined && pluginOwn(self.options) ? frames[frames.lastIndexOf(self) - 1] : undefined;
        if (parent !== undefined && parent.type === CommandType.MUTATION && parent.phase === 'before' && parent.params !== null && typeof parent.params === 'object') rewrites.set(p, parent.params);
        // the trigger Univer would give if its stack held only what executes synchronously now (ASM-AD109): the command
        // executing it; else the caller's own; else the operation executing it. The adapters' own writes: the caller's
        // own only (REQ-AD159)
        const right = mine ? was : (executor?.id ?? (was !== undefined ? was : innermost(frames, self, CommandType.OPERATION)?.id));
        const given = p.trigger;
        // set right where it differs, for the adapters' own writes always; for any other mutation where the formula plugin
        // reads it (ASM-AD110), leaving Univer's `trigger` as it is for whatever else (a command's mutations after an
        // `await`, LIM-AD49)
        if (given === right || (!mine && !PLUGIN_SKIPS.has(given as string) && !PLUGIN_SKIPS.has(right as string))) return out;
        if (right === undefined && !had) delete p.trigger;
        else p.trigger = right;
        return out;
    });
    if (!offLookup) return undefined;
    // the handler of a call runs between these two (ASM-AD116): Univer calls them through the instance, after the
    // before-listeners, with the registered command and the call's own parameters; the call is the innermost frame then
    const handling = (inner: Method): Method => function (this: unknown, command?: unknown, params?: unknown, options?: unknown) {
        const top = frames[frames.length - 1];
        const frame = top !== undefined && top.phase === 'before' && top.id === (command as { id?: unknown } | null | undefined)?.id && top.params === params ? top : undefined;
        if (frame) frame.phase = 'handler';
        try {
            return inner.call(this, command, params, options);
        } finally {
            // returned or threw; an `_execute` awaits from here on, and its call is no frame a moment later
            if (frame) frame.phase = 'after';
        }
    };
    const offs = [offLookup];
    for (const [key, wrap] of [['_syncExecute', handling], ['_execute', handling], ['syncExecuteCommand', enter], ['executeCommand', enter]] as const) {
        const off = wrapOwn(commands, key, wrap);
        if (!off) {
            for (const o of offs.reverse()) o();
            return undefined;
        }
        offs.push(off);
    }
    return {
        executorOf: (params) => (params !== null && typeof params === 'object' ? (executors.get(params) ?? undefined) : undefined),
        rewriteOf: (params) => (params !== null && typeof params === 'object' ? rewrites.get(params) : undefined),
        began: (params) => params !== null && typeof params === 'object' && executors.has(params),
        unexecuted: (params) => params !== null && typeof params === 'object' && frames.some((f) => f.params === params && f.type === CommandType.MUTATION && f.phase !== 'after'),
        off: () => {
            for (const o of [...offs].reverse()) o();
            frames.length = 0;
        },
    };
}
