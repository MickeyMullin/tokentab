/**
 * Exact decimal arithmetic for prices.
 *
 * Every price is held as a bigint count of attodollars (1e-18 USD), so a
 * per-token price such as 2e-7 USD becomes 200_000_000_000n. Multiplying by an
 * integer token count is then exact, and sums never drift. Only the final
 * conversion to a JavaScript number for `costUsd` rounds, and that rounding is
 * the correctly rounded nearest double of the exact decimal string.
 */

export const SCALE_DIGITS = 18;
const SCALE = 10n ** BigInt(SCALE_DIGITS);
const MICRO_PER_MTOK = 10n ** 6n;

/** Parse a decimal number (as JSON gives it, exponent allowed) into attodollars. */
export function toAtto(value: number | string): bigint {
  const text = typeof value === "number" ? numberToPlainString(value) : value.trim();
  const match = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match || (match[2] === "" && (match[3] ?? "") === "")) {
    throw new Error(`not a decimal number: ${String(value)}`);
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2] || "0";
  const fracPart = match[3] ?? "";
  const exponent = Number(match[4] ?? "0");
  // digits * 10^(exponent - fracPart.length) * 10^SCALE_DIGITS
  const digits = BigInt(intPart + fracPart);
  const shift = exponent - fracPart.length + SCALE_DIGITS;
  if (shift >= 0) return sign * digits * 10n ** BigInt(shift);
  // Finer than one attodollar (upstream floats such as 2.857142857142857e-7): round half
  // away from zero, an error of at most 5e-19 USD per token. A positive price that would
  // round to zero is refused rather than becoming free.
  const divisor = 10n ** BigInt(-shift);
  const quotient = digits / divisor;
  const remainder = digits % divisor;
  const rounded = remainder * 2n >= divisor ? quotient + 1n : quotient;
  if (rounded === 0n && digits !== 0n) throw new Error(`price is below 5e-19 USD and would round to 0: ${String(value)}`);
  return sign * rounded;
}

/** Whether toAtto can hold a value without it rounding to zero. */
export function isRepresentableAtto(value: number | string): boolean {
  try {
    toAtto(value);
    return true;
  } catch {
    return false;
  }
}

function numberToPlainString(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
  return String(value);
}

/** Exact decimal string for an attodollar amount, trailing zeros trimmed. */
export function attoToDecimalString(atto: bigint): string {
  const negative = atto < 0n;
  const abs = negative ? -atto : atto;
  const whole = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(SCALE_DIGITS, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** Nearest double to an attodollar amount, in dollars. */
export function attoToNumber(atto: bigint): number {
  return Number(attoToDecimalString(atto));
}

/** A per-token price in attodollars expressed as dollars per million tokens. */
export function perTokenToPerMTok(perTokenAtto: bigint): number {
  return attoToNumber(perTokenAtto * MICRO_PER_MTOK);
}
