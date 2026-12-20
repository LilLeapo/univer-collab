/**
 * Family transport-error (R5SB-5): the errors of a caller's server are the caller's. With one to three transports on the
 * server, the caller's `'error'` listeners (none to three, `on`, `once`, `prependListener`, `prependOnceListener`, added
 * before, between or after the transports), transports closed before the error, and errors emitted by hand or a real
 * `listen` on a port that is taken (EADDRINUSE): the transports add no `'error'` listener, and every error reaches the
 * caller's listeners exactly as without the transports, thrown out of `emit` exactly when nobody listens (06 §7 `server`,
 * REQ-S31). The property is `error-routing.ts`'s; here a real failed `listen` is generated more often.
 */
import { describe, it } from 'vitest';
import { propsSeed } from '../../../testkit/src/props/harness';
import { errorRouting } from './error-routing';

const SEED = propsSeed(20270119);

describe('transport-error: the errors of a caller\'s server go to the caller alone', () => {
    it('REQ-S31: a caller\'s server that cannot listen, or emits an error, with transports on it: the caller\'s listeners hear it as without transports, nothing swallowed or thrown besides', async () => {
        await errorRouting(SEED, 150, 'REQ-S31', 2);
    });
});
