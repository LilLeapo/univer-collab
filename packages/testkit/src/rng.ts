/** Random source abstraction so that the same generators run under fast-check (shrinkable) and under a seeded PRNG (fast). */
export interface Rng {
    /** Uniform integer in [min, max], both inclusive. */
    int(min: number, max: number): number;
}

/** mulberry32: small, fast, reproducible. */
export function seeded(seed: number): Rng {
    let a = seed >>> 0;
    const next = (): number => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        int(min, max) {
            if (max <= min) return min;
            return min + Math.floor(next() * (max - min + 1));
        },
    };
}

export function pick<T>(rng: Rng, arr: readonly T[]): T {
    return arr[rng.int(0, arr.length - 1)]!;
}

/** True with probability num/den. */
export function chance(rng: Rng, num: number, den: number): boolean {
    return rng.int(1, den) <= num;
}

export function weighted<T>(rng: Rng, items: readonly (readonly [T, number])[]): T {
    let total = 0;
    for (const [, w] of items) total += w;
    let x = rng.int(1, total);
    for (const [v, w] of items) {
        x -= w;
        if (x <= 0) return v;
    }
    return items[items.length - 1]![0];
}
