/**
 * Round 15 of the protocol review (05 REQ-P64, REQ-P57, REQ-P50; 10 LIM-113 (d); storage reviewer A's R16SA-4; record
 * docs/reviews/2026-12-11-r15-triage-protocol.md): what the protocol package reads from a caller's object by name and does
 * not use (a `then` that is no function, the `message` of a reason, a member `memberOf` reads) is handed to `handled`
 * where it is read: a getter that made a plain rejected promise there ended the process. `shownValue` names a getter
 * instead of calling it. Whether a promise was given a handler is seen here without a child process: a Promise subclass
 * counts its constructions, and the intrinsic `then` makes one more (its species) for each handler it gives. The table
 * of every place, in child processes, is thenable.r12.test.ts's "R16SA-4".
 */
import { describe, expect, it } from 'vitest';
import { memberOf, reasonOf, settle, shownValue, whenRejected } from '@univer-collab/protocol';

/** a rejected promise that counts the promises of its kind made: by `reject`, and by every `then` called on one */
function watch() {
    let made = 0;
    let rejected = 0;
    class Watched extends Promise<unknown> {
        constructor(executor: (ok: (v: unknown) => void, no: (e: unknown) => void) => void) {
            super(executor);
            made++;
        }
    }
    const make = (): Promise<unknown> => {
        rejected++;
        return Watched.reject(new Error('the logging service is down'));
    };
    /** every promise a getter made got exactly one handler (one more construction each) */
    const allHandled = () => ({ rejected, handlers: made - rejected });
    return { make, allHandled };
}

describe('R16SA-4 / 05 REQ-P64: a member read by name and dropped gets a handler where it is read', () => {
    it('memberOf: the value a getter makes is handed to `handled` (a `reload` that is not true, a `send` that is no function)', () => {
        const w = watch();
        const reason = Object.defineProperty(new Error('the storage is down'), 'reload', { get: w.make });
        expect(memberOf(reason, 'reload', true)).toBeInstanceOf(Promise);
        expect(memberOf({ get send() { return w.make(); } }, 'send')).toBeInstanceOf(Promise);
        expect(w.allHandled()).toEqual({ rejected: 2, handlers: 2 });
    });

    it('REQ-P57 point 3: a `then` that is no function is the value itself, and what the getter made has a handler', async () => {
        const w = watch();
        const x = { get then() { return w.make(); } };
        const r = await settle(() => x);
        expect(r).toEqual({ value: x });
        whenRejected({ get then() { return w.make(); } });
        await new Promise((ok) => setTimeout(ok, 10));
        expect(w.allHandled()).toEqual({ rejected: 2, handlers: 2 });
    });

    it('reasonOf: the `message` a getter made is written as text and handed to `handled`', () => {
        const w = watch();
        const e = Object.defineProperty(new Error('x'), 'message', { get: w.make });
        expect(reasonOf(e)).toBe('[object Promise]');
        expect(w.allHandled()).toEqual({ rejected: 1, handlers: 1 });
    });

    it('shownValue names a getter and does not call it: nothing is made to be dropped', () => {
        const w = watch();
        const x = { a: 1, get then() { return w.make(); }, get b() { return w.make(); } };
        expect(shownValue(x)).toBe('{"a":1,"then":"a getter","b":"a getter"}');
        const arr = [0];
        Object.defineProperty(arr, 0, { get: w.make, enumerable: true });
        expect(shownValue(arr)).toBe('["a getter"]');
        expect(w.allHandled().rejected).toBe(0);
    });
});
