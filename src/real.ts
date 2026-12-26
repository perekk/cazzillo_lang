// Real: 10-digit decimal floating point, the Sharp
// PC-1500 ROM BCD format as a language type. Eight
// bytes: signed binary exponent (d.ddd form), sign
// byte ($80 negative), ten BCD mantissa digits, guard
// byte (zero at rest). Range about +-1E-99 ..
// 9.999999999E99; underflow becomes zero, overflow /
// division by zero / domain errors are runtime errors
// (ROM codes 37/38/39). Every operation rounds to ten
// digits. This module is the software definition the
// simulator runs; the Sharp backend calls the ROM
// routines verified against the same semantics.

export class RealError extends Error {
    code: number;
    constructor(code: number) {
        super(`ERR REAL ${code}`);
        this.code = code;
    }
}

export type RealValue = {
    neg: boolean,
    digits: bigint, // 10 digits, first nonzero; 0 = zero
    exp: number,    // value = digits * 10^(exp-9)
};

const ZERO: RealValue = { neg: false, digits: 0n, exp: 0 };
const TEN10 = 10000000000n;

function normalize(neg: boolean, digits: bigint,
    exp: number): RealValue {
    if (digits === 0n) return { ...ZERO };
    // Round to ten digits, half up on magnitude.
    while (digits >= TEN10) {
        const rest = digits % 10n;
        digits = digits / 10n + (rest >= 5n ? 1n : 0n);
        exp++;
    }
    while (digits < 1000000000n) {
        digits *= 10n;
        exp--;
    }
    if (digits >= TEN10) { digits /= 10n; exp++; }
    if (exp > 99) throw new RealError(37);
    if (exp < -99) return { ...ZERO };
    return { neg, digits, exp };
}

export function parseReal(text: string): RealValue {
    const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/
        .exec(text.trim());
    if (m === null || (m[2] === "" && (m[3] ?? "") === "")) {
        throw new RealError(39);
    }
    const all = (m[2] + (m[3] ?? "")).replace(/^0+/, "");
    if (all === "") return { ...ZERO };
    const intDigits = m[2].replace(/^0+/, "").length;
    const leadZeros = m[2] === "" || /^0+$/.test(m[2])
        ? (m[3] ?? "").match(/^0*/)![0].length + 1 : 0;
    let exp = intDigits > 0 ? intDigits - 1 : -leadZeros;
    exp += m[4] === undefined ? 0 : Number(m[4]);
    // Keep 11 digits for rounding, drop the rest.
    let digits = BigInt(all.slice(0, 11));
    if (all.length < 11) digits *= 10n ** BigInt(11 - all.length);
    // digits now has 11 digits representing d.dddddddddd
    // with one guard digit: normalize rounds it.
    const v = normalize(m[1] === "-", digits, exp - 1);
    if (v.digits === 0n && exp >= -99) return v;
    if (exp < -99) throw new RealError(39);
    return v;
}

export function realToBytes(v: RealValue): number[] {
    const bytes = new Array(8).fill(0);
    if (v.digits === 0n) return bytes;
    bytes[0] = v.exp & 0xff;
    bytes[1] = v.neg ? 0x80 : 0;
    const s = v.digits.toString().padStart(10, "0");
    for (let i = 0; i < 5; i++) {
        bytes[2 + i] = Number(s[2 * i]) * 16 + Number(s[2 * i + 1]);
    }
    return bytes;
}

export function realFromBytes(bytes: number[]): RealValue {
    let digits = 0n;
    for (let i = 0; i < 5; i++) {
        digits = digits * 100n
            + BigInt((bytes[2 + i] >> 4) * 10 + (bytes[2 + i] & 15));
    }
    if (digits === 0n) return { ...ZERO };
    const exp = bytes[0] > 127 ? bytes[0] - 256 : bytes[0];
    return { neg: (bytes[1] & 0x80) !== 0, digits, exp };
}

// Format like the ROM ARX_2_STRNG: plain decimal in
// the everyday range, scientific outside it.
export function formatReal(v: RealValue): string {
    if (v.digits === 0n) return "0";
    const s = v.digits.toString().padStart(10, "0")
        .replace(/0+$/, "");
    const sign = v.neg ? "-" : "";
    let plain: string;
    if (v.exp >= 0) {
        const int = s.slice(0, v.exp + 1).padEnd(v.exp + 1, "0");
        const frac = s.slice(v.exp + 1);
        plain = sign + int + (frac === "" ? "" : `.${frac}`);
    } else {
        plain = `${sign}0.${"0".repeat(-v.exp - 1)}${s}`;
    }
    // ROM ARX_2_STRNG form, probed: plain up to eleven
    // characters and exponent below 10, otherwise
    // scientific with a two-digit signed exponent.
    if (v.exp < 10 && plain.length <= 11) return plain;
    const mant = s.length === 1 ? s : `${s[0]}.${s.slice(1)}`;
    const exp = String(Math.abs(v.exp)).padStart(2, "0");
    return `${sign}${mant}E${v.exp < 0 ? "-" : " "}${exp}`;
}

function scaled(v: RealValue, exp: number): bigint {
    // digits aligned to the given exponent (exp <= v.exp):
    // value = digits * 10^(v.exp-9) = scaled * 10^(exp-9)
    return v.digits * 10n ** BigInt(v.exp - exp);
}

export function realAdd(a: RealValue, b: RealValue): RealValue {
    if (a.digits === 0n) return b;
    if (b.digits === 0n) return a;
    const exp = Math.min(a.exp, b.exp);
    if (Math.max(a.exp, b.exp) - exp > 12) {
        return a.exp > b.exp ? a : b;
    }
    const sum = (a.neg ? -scaled(a, exp) : scaled(a, exp))
        + (b.neg ? -scaled(b, exp) : scaled(b, exp));
    return normalize(sum < 0n, sum < 0n ? -sum : sum, exp);
}

export function realNeg(a: RealValue): RealValue {
    return a.digits === 0n ? a : { ...a, neg: !a.neg };
}

export function realSub(a: RealValue, b: RealValue): RealValue {
    return realAdd(a, realNeg(b));
}

export function realMul(a: RealValue, b: RealValue): RealValue {
    if (a.digits === 0n || b.digits === 0n) return { ...ZERO };
    // 20-digit product, normalize rounds to ten.
    return normalize(a.neg !== b.neg, a.digits * b.digits,
        a.exp + b.exp - 9);
}

export function realDiv(a: RealValue, b: RealValue): RealValue {
    if (b.digits === 0n) throw new RealError(38);
    if (a.digits === 0n) return { ...ZERO };
    // 12 significant digits of quotient, normalize rounds.
    const q = (a.digits * 10n ** 12n) / b.digits;
    return normalize(a.neg !== b.neg, q, a.exp - b.exp - 3);
}

export function realCmp(a: RealValue, b: RealValue): number {
    const d = realSub(a, b);
    return d.digits === 0n ? 0 : d.neg ? -1 : 1;
}

export function realFromInt(n: bigint): RealValue {
    return normalize(n < 0n, n < 0n ? -n : n, 9);
}

export function realToInt(a: RealValue): bigint {
    // Truncate toward zero; range checked by caller.
    if (a.digits === 0n) return 0n;
    const shift = a.exp - 9;
    const mag = shift >= 0 ? a.digits * 10n ** BigInt(shift)
        : a.digits / 10n ** BigInt(-shift);
    return a.neg ? -mag : mag;
}

export function realFromNumber(x: number): RealValue {
    if (!Number.isFinite(x)) throw new RealError(37);
    if (x === 0) return { ...ZERO };
    return parseReal(x.toPrecision(12));
}

export function realToNumber(a: RealValue): number {
    return Number(formatReal(a).replace("E ", "E"));
}

// Packed transport: the eight BCD bytes as one BigInt,
// byte 0 most significant. Simulator cells and Sharp
// stack words both carry this order.
export function bytesToPacked(bytes: number[]): bigint {
    let v = 0n;
    for (const b of bytes) v = (v << 8n) | BigInt(b & 0xff);
    return v;
}
export function packedToBytes(v: bigint): number[] {
    const bytes = new Array(8).fill(0);
    for (let i = 7; i >= 0; i--) {
        bytes[i] = Number(v & 0xffn);
        v >>= 8n;
    }
    return bytes;
}
