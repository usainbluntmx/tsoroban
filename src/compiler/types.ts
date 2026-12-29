export type Durability = "instance" | "persistent" | "temporary";

export interface TypeRef {
  name: string;
  args: TypeRef[];
}

export const INTEGER_TYPES = ["u32", "u64", "i64", "i128"] as const;

export const SCALAR_TYPES = [
  "u32",
  "u64",
  "i64",
  "i128",
  "bool",
  "Address",
  "Symbol",
  "string",
] as const;

/** A `G...`, `C...` or multiplexed `M...` address: only a contract method parameter can have it. */
export const MUXED_ADDRESS = "MuxedAddress";

export function t(name: string, args: TypeRef[] = []): TypeRef {
  return { name, args };
}

export function sameType(a: TypeRef, b: TypeRef): boolean {
  if (a.name !== b.name || a.args.length !== b.args.length) return false;
  return a.args.every((arg, index) => sameType(arg, b.args[index] as TypeRef));
}

export function isInteger(type: TypeRef): boolean {
  return (INTEGER_TYPES as readonly string[]).includes(type.name);
}

export function isScalar(type: TypeRef): boolean {
  return (SCALAR_TYPES as readonly string[]).includes(type.name);
}

export function isMap(type: TypeRef): boolean {
  return type.name === "Map";
}

export function isVec(type: TypeRef): boolean {
  return type.name === "Vec";
}

/** Default value used when reading an unset numeric or bool storage entry. */
export function zeroDefault(type: TypeRef): string | undefined {
  if (isInteger(type)) return "0";
  if (type.name === "bool") return "false";
  return undefined;
}

/** Rust type name for a TypeRef (structs and Map keep their name). */
export function rustType(type: TypeRef): string {
  if (type.name === "string") return "String";
  if (type.name === "Result") {
    const inner = type.args[0];
    const value = !inner || inner.name === "void" ? "()" : rustType(inner);
    return `Result<${value}, soroban_sdk::InvokeError>`;
  }
  if (type.name === "InvokeError") return "soroban_sdk::InvokeError";
  if (type.name === "Vec" && type.args.length === 1) {
    return `Vec<${rustType(type.args[0] as TypeRef)}>`;
  }
  return type.name;
}

export function describe(type: TypeRef): string {
  if (type.args.length === 0) return type.name;
  return `${type.name}<${type.args.map(describe).join(", ")}>`;
}
