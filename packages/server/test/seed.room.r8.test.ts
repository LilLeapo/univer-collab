/**
 * 05 REQ-P45: a Room used without a hub seeds the salt of the index maps before it reads its state, and keeps a salt
 * the host set. (Its own file: the salt is per process, and vitest gives each test file its own module state.)
 */
import { describe, expect, it } from 'vitest';
import { indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { book } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

describe('REQ-P45: a room alone', () => {
    it('REQ-P45: Room.create in a process nothing has seeded seeds it; a later room keeps that salt, and a salt the host set first is kept', async () => {
        expect(indexKeySalt()).toBe(0);
        await Room.create('a', new MemoryStorage(), book());
        const salt = indexKeySalt();
        expect(salt).not.toBe(0);
        await Room.create('b', new MemoryStorage(), book());
        expect(indexKeySalt()).toBe(salt);
        const stored = new MemoryStorage();
        await Room.create('c', stored, book());
        seedIndexKeys(12345);
        await Room.open('c', stored);
        expect(indexKeySalt()).toBe(12345);
    });
});
