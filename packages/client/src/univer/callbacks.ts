/**
 * The host's callbacks the editor calls (04 REQ-AD14 as of round 15, R15A-B5, B's QB5): each in its own `try`, so that
 * one that throws stops no other callback and nothing of the editor's; what it threw is handed to the host a microtask
 * later, never into capture (where it was a capture failure: the session loaded the workbook again, and the edit that
 * made the call was gone).
 */

/**
 * Call `fn` (a host's callback, given as a closure of no arguments: nothing is spread, 05 REQ-P32). What it throws goes
 * to `report` a microtask later, or, with no `report`, is thrown from that microtask: the runtime reports it as an
 * uncaught error (a browser's `error` event, Node's `uncaughtException`), as it reports what `onRefused` and `onStuck`
 * throw, which are called a microtask later themselves.
 */
export function hostCall(fn: () => void, report: ((error: unknown) => void) | undefined): void {
    try {
        fn();
    } catch (e) {
        queueMicrotask(() => {
            if (report) report(e);
            else throw e;
        });
    }
}
