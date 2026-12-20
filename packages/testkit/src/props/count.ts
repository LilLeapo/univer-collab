/**
 * Counting calls, for the properties that state a cost as a count of work done instead of a time (09 §1 resources):
 * `counted(f, probes)` runs `f` with each probe's method replaced by one that counts its calls and then calls the
 * original, and puts every original back afterwards, also when `f` throws. A call the engine makes internally (not
 * through the property) is not counted; a call through the property is, also from optimised code.
 */

export interface Probe {
    readonly name: string;
    readonly on: object;
    readonly key: PropertyKey;
    /** what one call adds (default 1); `self` is the receiver */
    readonly weight?: (self: unknown, args: readonly unknown[]) => number;
}

export const PROBES = {
    charCodeAt: { name: 'charCodeAt', on: String.prototype, key: 'charCodeAt' },
    sort: { name: 'sort', on: Array.prototype, key: 'sort' },
    stringify: { name: 'stringify', on: JSON, key: 'stringify' },
    keys: { name: 'keys', on: Object, key: 'keys' },
    getOwnPropertyNames: { name: 'getOwnPropertyNames', on: Object, key: 'getOwnPropertyNames' },
    ownKeys: { name: 'ownKeys', on: Reflect, key: 'ownKeys' },
    entries: { name: 'entries', on: Object, key: 'entries' },
} as const satisfies Record<string, Probe>;

/** `f` gets the live counts, so that it can read them part way. */
export function counted<T>(f: (counts: Readonly<Record<string, number>>) => T, probes: readonly Probe[]): { result: T; counts: Record<string, number> } {
    const counts: Record<string, number> = {};
    const saved: [object, PropertyKey, PropertyDescriptor][] = [];
    try {
        for (const p of probes) {
            counts[p.name] = 0;
            const desc = Object.getOwnPropertyDescriptor(p.on, p.key)!;
            const orig = desc.value as (...a: unknown[]) => unknown;
            saved.push([p.on, p.key, desc]);
            const weight = p.weight;
            Object.defineProperty(p.on, p.key, {
                ...desc,
                value: function (this: unknown, ...args: unknown[]) {
                    counts[p.name]! += weight ? weight(this, args) : 1;
                    return orig.apply(this, args);
                },
            });
        }
        return { result: f(counts), counts };
    } finally {
        for (let i = saved.length - 1; i >= 0; i--) {
            const [on, key, desc] = saved[i]!;
            Object.defineProperty(on, key, desc);
        }
    }
}
