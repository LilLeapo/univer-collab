/**
 * Who a connection speaks for (spec 05 §2, REQ-P22). A session holds a secret key; the id everybody sees is
 * derived from it with a one-way function, so knowing an id is not enough to use it.
 */
import { createHash } from 'node:crypto';
import { isAllowedKey } from '@univer-collab/ot';
import type { Role } from '@univer-collab/protocol';
import { attempt, isId, memberOf, shownValue, whenRejected } from '@univer-collab/protocol';

/** The public client id of the session that holds `key`. */
export function clientIdOf(key: string): string {
    return createHash('sha256').update(key, 'utf8').digest('base64url').slice(0, 22);
}

/**
 * 06 REQ-S74 (R6P-B6): what `authenticate` returned goes into every welcome and presence frame of the connection, so
 * it is checked as the client's parser checks those frames (05 REQ-P30): an object whose `user` is a string and whose
 * `role` is `writer` or `reader`. REQ-S82 (R7P-B3): `user` and `role` are read once each, and what was checked is a
 * copy of those two values, which is what the hub hands the room and the room keeps: an object whose members answer
 * differently on a later read (a getter, a Proxy) passed every check and reached the welcome as it was on the third.
 * The copy, or what is wrong.
 */
export function identityOf(x: unknown): { identity: { user: string; role: Role } } | { fault: string } {
    // REQ-S123 (round 10): read with 05 REQ-P50's guards: a revoked Proxy (on which `Array.isArray` throws) or a member
    // whose getter throws is an identity no session could read, not an unexpected error of the hub
    const array = attempt(() => Array.isArray(x));
    if (x === null || typeof x !== 'object' || !('value' in array) || array.value) return { fault: `it is ${shownValue(x)}` };
    const user = memberOf(x, 'user');
    const role = memberOf(x, 'role');
    // 05 REQ-P60 (round 13, R13P-B3): a member refused may be a promise nobody else holds: its rejection is handled
    // (`whenRejected`), or it ended the process (REQ-P51)
    if (typeof user !== 'string') {
        whenRejected(user);
        whenRejected(role);
        return { fault: `user is ${shownValue(user)}` };
    }
    if (role !== 'writer' && role !== 'reader') {
        whenRejected(role);
        return { fault: `role is ${shownValue(role)}` };
    }
    return { identity: { user, role } };
}

/**
 * 06 REQ-S74 (R6P-B6, LIM-51): what a deployment's `clientId` returned is the id of the client in every frame about
 * it, and a key of the snapshot's `seqs`: an id the parser takes (05 REQ-P30) that is also a key a stored snapshot may
 * hold (`isAllowedKey`, 06 REQ-S65). What is wrong, or `null`.
 */
export function clientIdFault(x: unknown): string | null {
    return isId(x) && isAllowedKey(x) ? null : shownValue(x);
}
