/**
 * Maps and sets keyed by row and column indexes, whose keys reach V8's hash table mixed with a salt (02 REQ-M50,
 * R7T-A1).
 *
 * V8 hashes a small integer key of a `Map` or `Set` with `ComputeUnseededHash`, which has no per-process seed: anyone
 * can compute offline which row indexes share a bucket (about 1 950 below 10^6 share one of 512), and a table of
 * such rows is one chain that every insertion and lookup walks. Reviewer A's 1 900 rows made the apply path 3 to 46
 * times as slow as random rows and broke 02 REQ-M47 by up to 4 times; the rows stay in the document, so every later
 * edit of the sheet pays too.
 *
 * Here an index `k` (an integer in [0, 2^30), which every index of the model is) is stored as `k ^ salt`, still a
 * small integer, and read back as `stored ^ salt`; other keys are stored as they are (the two ranges do not meet, so
 * the mapping is one to one). Every method of `Map` and `Set` that takes or gives a key is overridden, the set methods
 * of ES2025 too (R9T-A4), so that code reading these maps sees the indexes it put in, in the order it put them in
 * (insertion order does not depend on the salt); `indexed.test.ts` fails when the engine has a method of `Map` or
 * `Set` that is neither overridden nor known to read no key. What reads the engine's table without the methods sees
 * the stored keys: `structuredClone` and the serializer of `node:v8` (a worker's message too), a method of
 * `Map.prototype` or `Set.prototype` called on such a map (10 LIM-130). The salt is the one `seedIndexKeys` last set
 * when the map was made; a copy keeps it.
 *
 * With a salt the attacker does not know, the keys that share a bucket are the ones whose salted values do. Whether
 * two indexes do depends, over the salt, only on their difference `e = k1 ^ k2`; no `e` makes them share a bucket
 * whatever the salt, and for nearly every `e` the probability is that of random keys (1 / B for B buckets). A few `e`
 * are more likely, and more so in larger tables (V8 has one bucket per two entries): 1.49 / 1.80 / 1.93 times that of
 * random keys for 256 / 1 024 / 4 096 buckets (R8T-B3, R8 reviewer B), and, computed over all 2^30 salts by R9
 * reviewer A (R9T-A3), 4.40 / 8.81 for e = 256 in 2^18 / 2^19 buckets and up to 23.98 for e = 8 389 376 in 2^19.
 * Found, not proven the largest. So for one pair there is no "about twice". For a set it does not change the chains:
 * the pairs of n indexes with one difference `e` are disjoint, so at most n / 2, and n <= 2 B, so an `e` that is r times
 * as likely adds at most r - 1 expected pairs in a bucket, against about n^2 / (2 B) for random keys. Only a set most of
 * whose differences are more likely would be worse; none is known. The structured sets measured (consecutive rows,
 * every 2^k-th row, n / 2 pairs at the worst differences, 130 000 to 10^6 indexes) have 0.997 to 1.002 times the
 * pairs of random keys and chains as long (02 REQ-M50's basis): they stay short, and 02 REQ-M47's statement holds
 * (10 LIM-83). No bound for every set is proven.
 * What is left: a salt of 0 (no host gave one) protects nothing, and an attacker who learns the salt (for example by
 * timing the server's answers to many submits) can choose colliding rows again.
 */
const SMALL = 0x40000000;
let current = 0;

/**
 * Sets the salt of the maps and sets made from now on: a random number, given once by the host when the process
 * starts (the server, the client's session; the model itself has no source of randomness, ENG-1). Only its low 30
 * bits are used. 0, the value until a host sets one, leaves the keys as they are.
 */
export function seedIndexKeys(seed: number): void {
    current = Number.isInteger(seed) ? seed & (SMALL - 1) : 0;
}

/** The salt `seedIndexKeys` last set. */
export function indexKeySalt(): number {
    return current;
}

/**
 * `k` as stored with salt `s`, and a stored key as read back: the same function. A key that is not a number (a
 * bigint, a symbol, an object, a string) is stored as it is and never read, as a `Map` never reads it (R12T-B2:
 * `k >>> 0` called an object key's `valueOf` and threw on a bigint or a symbol).
 */
function mix(k: number, s: number): number {
    return typeof k === 'number' && (k >>> 0) === k && k < SMALL ? k ^ s : k;
}

const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const mapForEach = Map.prototype.forEach;
const setAdd = Set.prototype.add;

// The iterators (R12T-B2): what they hold is in private fields, so that an iterator has no own member, as one of a
// `Map` or a `Set` has none (`JSON.stringify`, `Object.keys` and `util.inspect` of an iterator showed the stored keys'
// iterator and the salt itself); each says what it is as those of a `Map` or a `Set` do (`Object.prototype.toString`).

/** An iterator of a map's entries, the stored keys read back. */
class MapEntries<V> {
    readonly #it: Iterator<[number, V]>;
    readonly #s: number;

    constructor(it: Iterator<[number, V]>, s: number) {
        this.#it = it;
        this.#s = s;
    }

    next(): IteratorResult<[number, V], undefined> {
        const r = this.#it.next();
        if (!r.done) r.value[0] = mix(r.value[0], this.#s);
        return r as IteratorResult<[number, V], undefined>;
    }
}

/** An iterator of a map's keys, the stored keys read back. */
class MapKeys {
    readonly #it: Iterator<number>;
    readonly #s: number;

    constructor(it: Iterator<number>, s: number) {
        this.#it = it;
        this.#s = s;
    }

    next(): IteratorResult<number, undefined> {
        const r = this.#it.next();
        if (!r.done) r.value = mix(r.value, this.#s);
        return r as IteratorResult<number, undefined>;
    }
}

/** An iterator of a set's values (and keys), the stored keys read back. */
class SetValues {
    readonly #it: Iterator<number>;
    readonly #s: number;

    constructor(it: Iterator<number>, s: number) {
        this.#it = it;
        this.#s = s;
    }

    next(): IteratorResult<number, undefined> {
        const r = this.#it.next();
        if (!r.done) r.value = mix(r.value, this.#s);
        return r as IteratorResult<number, undefined>;
    }
}

/** An iterator of a set's entries, `[k, k]`, the stored keys read back. */
class SetEntries {
    readonly #it: Iterator<[number, number]>;
    readonly #s: number;

    constructor(it: Iterator<[number, number]>, s: number) {
        this.#it = it;
        this.#s = s;
    }

    next(): IteratorResult<[number, number], undefined> {
        const r = this.#it.next();
        if (!r.done) {
            const k = mix(r.value[0], this.#s);
            r.value[0] = k;
            r.value[1] = k;
        }
        return r as IteratorResult<[number, number], undefined>;
    }
}

// QA6 (R8 review): the iterators inherit from the engine's iterator prototype (%IteratorPrototype%), as those of a
// `Map` and a `Set` do, so that what the engine gives an iterator (`map`, `filter`, `toArray`, and
// `[Symbol.iterator]`, which gives the iterator itself) works on them too; the tag is that of the engine's iterators
const ITERATOR_PROTOTYPE = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())) as object;
const TAG = { configurable: true, enumerable: false, writable: false } as const;
for (const [c, tag] of [[MapEntries, 'Map Iterator'], [MapKeys, 'Map Iterator'], [SetValues, 'Set Iterator'], [SetEntries, 'Set Iterator']] as const) {
    Object.setPrototypeOf(c.prototype, ITERATOR_PROTOTYPE);
    Object.defineProperty(c.prototype, Symbol.toStringTag, { ...TAG, value: tag });
}

/** A `Map` keyed by indexes (REQ-M50). */
export class IndexMap<V> extends Map<number, V> {
    #s: number;

    constructor(entries?: Iterable<readonly [number, V]> | null) {
        super();
        this.#s = current;
        if (entries) for (const [k, v] of entries) this.set(k, v);
    }

    override get(k: number): V | undefined {
        return super.get(mix(k, this.#s));
    }

    override set(k: number, v: V): this {
        super.set(mix(k, this.#s), v);
        return this;
    }

    override has(k: number): boolean {
        return super.has(mix(k, this.#s));
    }

    override delete(k: number): boolean {
        return super.delete(mix(k, this.#s));
    }

    override forEach(f: (value: V, key: number, map: Map<number, V>) => void, self?: unknown): void {
        const s = this.#s;
        super.forEach((v, k) => f.call(self, v, mix(k, s), this));
    }

    override entries(): MapIterator<[number, V]> {
        return new MapEntries(super.entries(), this.#s) as unknown as MapIterator<[number, V]>;
    }

    override keys(): MapIterator<number> {
        return new MapKeys(super.keys(), this.#s) as unknown as MapIterator<number>;
    }

    // [Symbol.iterator] is entries itself, as in a Map: set on the prototype after the class (R12T-B2)

    /** A copy with the same salt: the stored keys are copied as they are. */
    copy(): IndexMap<V> {
        const out = new IndexMap<V>();
        out.#s = this.#s;
        super.forEach((v, k) => mapSet.call(out, k, v));
        return out;
    }

    /**
     * Replaces the value of each entry of `m` by what `f` gives for it, in place, in the order of `m`; deletes the
     * entry where `f` gives undefined. On an index map the stored keys are read and written as they are.
     */
    static replaceEach<V>(m: Map<number, V>, f: (v: V, k: number) => V | undefined): void {
        if (m instanceof IndexMap) {
            const s = m.#s;
            mapForEach.call(m, (v: V, k: number) => {
                const n = f(v, mix(k, s));
                if (n === undefined) mapDelete.call(m, k);
                else mapSet.call(m, k, n);
            });
        } else {
            m.forEach((v, k) => {
                const n = f(v, k);
                if (n === undefined) m.delete(k);
                else m.set(k, n);
            });
        }
    }

    /**
     * A new map of the entries of `m` under the keys `f` gives (none where it gives null), in the order of `m`, with
     * `m`'s salt when it is an index map (the stored keys are read and written without the overridden methods).
     */
    static remap<V>(m: ReadonlyMap<number, V>, f: (k: number) => number | null): IndexMap<V> {
        const out = new IndexMap<V>();
        if (m instanceof IndexMap) {
            const s = m.#s;
            out.#s = s;
            mapForEach.call(m, (v: V, k: number) => {
                const n = f(mix(k, s));
                if (n !== null) mapSet.call(out, mix(n, s), v);
            });
        } else {
            m.forEach((v, k) => {
                const n = f(k);
                if (n !== null) out.set(n, v);
            });
        }
        return out;
    }
}

/** A `Set` of indexes (REQ-M50). */
export class IndexSet extends Set<number> {
    #s: number;

    constructor(values?: Iterable<number> | null) {
        super();
        this.#s = current;
        if (values) for (const k of values) this.add(k);
    }

    override add(k: number): this {
        super.add(mix(k, this.#s));
        return this;
    }

    override has(k: number): boolean {
        return super.has(mix(k, this.#s));
    }

    override delete(k: number): boolean {
        return super.delete(mix(k, this.#s));
    }

    override forEach(f: (value: number, key: number, set: Set<number>) => void, self?: unknown): void {
        const s = this.#s;
        super.forEach((k) => {
            const x = mix(k, s);
            f.call(self, x, x, this);
        });
    }

    override values(): SetIterator<number> {
        return new SetValues(super.values(), this.#s) as unknown as SetIterator<number>;
    }

    // keys and [Symbol.iterator] are values itself, as in a Set: set on the prototype after the class (R12T-B2)

    override entries(): SetIterator<[number, number]> {
        return new SetEntries(super.entries(), this.#s) as unknown as SetIterator<[number, number]>;
    }

    /** A copy with the same salt. */
    copy(): IndexSet {
        const out = new IndexSet();
        out.#s = this.#s;
        super.forEach((k) => setAdd.call(out, k));
        return out;
    }

    // The set methods of ES2025 (R9T-A4): the engine's own read the stored keys of their receiver, so that
    // `indexSet.union(s)` gave salted numbers and `indexSet.isSubsetOf(indexSet)` false. Each is the engine's method on
    // a plain `Set` of the indexes read back: the same results, errors and reads of `other` as on a `Set` of them.

    union(other: SetLike): Set<number> {
        return setMethod('union', this, other) as Set<number>;
    }

    intersection(other: SetLike): Set<number> {
        return setMethod('intersection', this, other) as Set<number>;
    }

    difference(other: SetLike): Set<number> {
        return setMethod('difference', this, other) as Set<number>;
    }

    symmetricDifference(other: SetLike): Set<number> {
        return setMethod('symmetricDifference', this, other) as Set<number>;
    }

    isSubsetOf(other: SetLike): boolean {
        return setMethod('isSubsetOf', this, other) as boolean;
    }

    isSupersetOf(other: SetLike): boolean {
        return setMethod('isSupersetOf', this, other) as boolean;
    }

    isDisjointFrom(other: SetLike): boolean {
        return setMethod('isDisjointFrom', this, other) as boolean;
    }
}

// R12T-B2: the methods that are one function in a Map and a Set are one function here, with the attributes of a
// method of a class: a Map's [Symbol.iterator] is its entries, a Set's keys and [Symbol.iterator] are its values
const METHOD = { configurable: true, enumerable: false, writable: true } as const;
Object.defineProperty(IndexMap.prototype, Symbol.iterator, { ...METHOD, value: IndexMap.prototype.entries });
for (const k of ['keys', Symbol.iterator] as const) Object.defineProperty(IndexSet.prototype, k, { ...METHOD, value: IndexSet.prototype.values });

/** What the set methods of ES2025 take: anything with a size, `has` and `keys` (a `Set`, a `Map`, ...). */
export interface SetLike {
    readonly size: number;
    has: (k: number) => boolean;
    keys: () => Iterator<number>;
}

/** The engine's set method `name` (absent before ES2025: then a TypeError, as calling it on a `Set` would give). */
function setMethod(name: string, self: IndexSet, other: SetLike): unknown {
    const f = (Set.prototype as unknown as Record<string, unknown>)[name];
    if (typeof f !== 'function') throw new TypeError(`Set.prototype.${name} is not a function`);
    return (f as (o: SetLike) => unknown).call(new Set(self), other);
}

/** A copy of `m` as an `IndexMap`: the same salt when `m` is one, the current salt otherwise. */
export function copyIndexed<V>(m: ReadonlyMap<number, V>): IndexMap<V> {
    return m instanceof IndexMap ? (m.copy() as IndexMap<V>) : new IndexMap<V>(m);
}
