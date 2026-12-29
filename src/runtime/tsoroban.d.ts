// Ambient types for editing tsoroban contracts in your editor.
// The compiler reads type annotations by name; this file only teaches your editor
// what `Address`, `Map`, `i128` and the builtins mean. It is never executed.

type u32 = number;
type u64 = bigint;
type i64 = bigint;
type i128 = bigint;

interface Address {
  requireAuth(): void;
}

/** Accepts G..., C... and multiplexed M... addresses; only as a contract method parameter. */
interface MuxedAddress {
  address(): Address;
  id(): u64 | undefined;
}

interface Map<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  has(key: K): boolean;
}

declare function emit(event: unknown, fields: Record<string, unknown>): void;
declare function tokenTransfer(token: Address, from: Address, to: Address, amount: i128): void;
declare function contractAddress(): Address;
declare function now(): u64;
declare function ledgerSequence(): u32;
