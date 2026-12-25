// Runtime roundtrip for state writes of numeric literals (T1) and Vec field `get(...) ?? default`
// (T4): compiles a contract with literal state writes and reads every value back on the Soroban
// host VM. Without the explicit storage type, `set(&DataKey::N, &0)` stores an i32 and reads fail.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { appendFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "../dist/src/compiler/check.js";
import { writeBuildProject } from "../dist/src/compiler/emit-rust.js";

const source = `@contract
export class Literals {
  @instance n: u32;
  @instance b: u64;
  @instance k: i64;
  @instance big: i128;
  @instance flag: bool;
  @persistent m: Map<u32, i128>;
  @persistent idx: Map<u32, u32>;
  @persistent list: Vec<u32>;

  @constructor
  init(): void {
    this.n = 0;
    this.b = 5n;
    this.k = 7n;
    this.big = 9n;
    this.flag = true;
  }

  @public
  write(): void {
    this.n = 3;
    this.n = 3 + 4;
    this.b = 8n;
    this.k = 9n;
    this.big = 10n;
    this.m.set(1, 9n);
    this.idx.set(1, 2);
    this.list.push(4);
  }

  @view
  nval(): u32 {
    return this.n;
  }

  @view
  bval(): u64 {
    return this.b;
  }

  @view
  kval(): i64 {
    return this.k;
  }

  @view
  bigval(): i128 {
    return this.big;
  }

  @view
  flagval(): bool {
    return this.flag;
  }

  @view
  mval(key: u32): i128 {
    return this.m.get(key) ?? 0n;
  }

  @view
  idxval(key: u32): u32 {
    return this.idx.get(key) ?? 0;
  }

  @view
  first(): u32 {
    return this.list.get(0) ?? 0;
  }
}
`;

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache", "tsoroban-target");

const check = checkSource(source, "literals.ts");
const errors = check.diagnostics.filter((d) => d.severity === "error");
if (errors.length > 0 || !check.ir) {
  console.error("literal-state-check: fixture does not pass check", errors);
  process.exit(1);
}
const outRoot = join(ROOT, "out", "literal-state");
rmSync(outRoot, { recursive: true, force: true });
const project = writeBuildProject(check.ir, outRoot, { tests: true });

const rustTest = `
#[test]
fn literal_state_roundtrip() {
    let env = soroban_sdk::Env::default();
    env.mock_all_auths();
    let contract_id = env.register(crate::Literals, ());
    let client = crate::LiteralsClient::new(&env, &contract_id);
    assert_eq!(client.nval(), 0u32);
    assert_eq!(client.bval(), 5u64);
    assert_eq!(client.kval(), 7i64);
    assert_eq!(client.bigval(), 9i128);
    assert_eq!(client.flagval(), true);
    assert_eq!(client.first(), 0u32);
    assert_eq!(client.mval(&1u32), 0i128);
    assert_eq!(client.idxval(&1u32), 0u32);
    client.write();
    assert_eq!(client.nval(), 7u32);
    assert_eq!(client.bval(), 8u64);
    assert_eq!(client.kval(), 9i64);
    assert_eq!(client.bigval(), 10i128);
    assert_eq!(client.mval(&1u32), 9i128);
    assert_eq!(client.idxval(&1u32), 2u32);
    assert_eq!(client.first(), 4u32);
}
`;
appendFileSync(join(project.dir, "src", "tests.rs"), rustTest);

const result = spawnSync("cargo", ["test", "literal_state_roundtrip"], {
  cwd: project.dir,
  encoding: "utf8",
});
const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
if (result.status !== 0 || !output.includes("literal_state_roundtrip") || !output.includes("test result: ok")) {
  console.error("literal-state-check: literal_state_roundtrip failed");
  console.error(output.split("\n").slice(-35).join("\n"));
  process.exit(1);
}
console.log("ok: numeric literal state writes and Vec get(...) ?? default roundtrip on the host");
