/**
 * 05 REQ-P45: a Session in a process nothing has seeded (a page with an editor and a session, no server) seeds the salt
 * of the index maps when it is constructed, before any book of a welcome is read. (Its own file: the salt is per
 * process, and vitest gives each test file its own module state.)
 */
import { describe, expect, it } from 'vitest';
import { emptyBook, indexKeySalt } from '@univer-collab/ot';
import { ModelEditor } from '../src/editor';
import { Session } from '../src/session';

describe('REQ-P45: a session alone', () => {
    it('REQ-P45: new Session(...) seeds a process nothing has seeded, and a second keeps the salt', () => {
        expect(indexKeySalt()).toBe(0);
        const a = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) });
        const salt = indexKeySalt();
        expect(salt).not.toBe(0);
        const b = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) });
        expect(indexKeySalt()).toBe(salt);
        a.close();
        b.close();
    });
});
