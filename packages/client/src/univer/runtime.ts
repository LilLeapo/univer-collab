/**
 * One collaborative Univer per JavaScript runtime (04 REQ-AD138, the user's decision of 2026-12-12 after LIM-AD41).
 *
 * Univer 1.6.3's `SUMIF` and `AVERAGEIF` resize in place a range object that the formula engine keeps in a module-level
 * cache by the text of the reference (`referenceToRangeCache`), shared by every formula, sheet, workbook and Univer that
 * loads that copy of the engine, and cleared at the start and the end of each calculation (ASM-AD89). Two Univers whose
 * calculations interleave can come to rest on different values (LIM-AD41). So the editors of this module take turns:
 * one holds the runtime's place while it is attached and synchronising, and another refuses to attach meanwhile
 * (`shared-runtime`), before it listens to or writes anything.
 *
 * The place is given up by every way an editor ends (REQ-AD138, REQ-AD139: `Capture.end`): `dispose`; the Univer
 * disposed (its unit service completes `unitAdded$`) or the editor's workbook disposed (`unitDisposed$`, ASM-AD90,
 * ASM-AD91); an editor that ended never takes it again (every later call throws its end). And by the stop of REQ-AD131
 * (`Capture.halt`, which stops the stable result's procedure, `Stable.halt`), and by the last `onDirty` subscriber gone
 * (a session removes its own when it ends, 07 REQ-C55) when that subscriber took the place or the editor was used since
 * it came (REQ-AD141: a session whose start failed leaves the place as it found it). An editor that gave it up takes it
 * again before it synchronises again: a `load`, a new `onDirty` subscriber (a session's start, 07 REQ-C64), each
 * throwing `shared-runtime` while another holds it. An attach or a load that throws gives back what it took.
 *
 * What an editor cannot see is the host's (04 §4): no other Univer, with an editor or without, computes in the runtime
 * (one whose editor ended included), and the page loads one copy of this module (each copy has a place of its own).
 * A page that shows several documents gives each its own runtime: an iframe or a worker.
 */
import type { UniverHandle } from './handle';
import { AdapterError } from './handle';

/** The editor that holds the runtime's place and the workbook it is attached to; undefined while it is free. */
let holder: { owner: object; unitId: string } | undefined;

/** The Univers (by their unit service, `h.instances`) whose editors share the runtime on purpose (`unsafeShareRuntime`). */
const sharing = new WeakSet<object>();

/**
 * UNSAFE, for tests only; not exported from the package (`src/index.ts`): the editors of the Univer whose unit service
 * is `instances` neither take the runtime's place nor meet its check, so that one test process can run several clients
 * at once (the testkit's `headless` marks every Univer it makes unless told otherwise). Such clients share the runtime on
 * purpose, and where a workbook has `SUMIF` or `AVERAGEIF` they can come to rest on different values (LIM-AD41).
 */
export function unsafeShareRuntime(instances: object): void {
    sharing.add(instances);
}

/** Whether the editors of the Univer of `h` share the runtime on purpose (`unsafeShareRuntime`). */
export function sharesRuntime(h: Pick<UniverHandle, 'instances'>): boolean {
    return sharing.has(h.instances);
}

/** Whether `owner` holds the runtime's place. */
export function holdsRuntime(owner: object): boolean {
    return holder?.owner === owner;
}

/**
 * Take the runtime's place for `owner`, an editor attached to the workbook of `h` (REQ-AD138). Throws `shared-runtime`,
 * having changed nothing, while another editor holds it. Returns whether `owner` took it now: false when it held it
 * already, and for a Univer that shares the runtime on purpose (which never holds it).
 */
export function takeRuntime(owner: object, h: UniverHandle, what: 'attach' | 'load' | 'start'): boolean {
    if (sharing.has(h.instances) || holder?.owner === owner) return false;
    if (holder) throw sharedRuntime(h, holder.unitId, what);
    holder = { owner, unitId: h.unitId };
    return true;
}

/** `owner` gives the runtime's place up (an editor that ended, REQ-AD138); nothing when it does not hold it. */
export function freeRuntime(owner: object): void {
    if (holder?.owner === owner) holder = undefined;
}

function sharedRuntime(h: UniverHandle, other: string, what: 'attach' | 'load' | 'start'): AdapterError {
    const why = `another collaborative editor (of workbook ${other}) is attached in this JavaScript runtime: one collaborative Univer per runtime (04 REQ-AD138); give each document its own iframe or worker`;
    const message = what === 'attach'
        ? `UniverEditor: will not attach: ${why}`
        : what === 'load'
            ? `UniverEditor: will not load: ${why}`
            : `UniverEditor: will not synchronise: ${why}`;
    return new AdapterError('shared-runtime', message, { unitId: h.unitId, other });
}
