// Runs `tsoroban test` on contracts where the static evaluator must not emit a wrong behavior
// test: the U1/U2 fixtures of the fifth review (a self-growing Vec loop that must terminate and
// cases where the host aborts before the simulated point) and the V5 fixtures of the sixth review
// (client calls, trap inside an emit payload, unwrapCall and pushing an unknown element into a
// local Vec). Every fixture must end with 0 failed tests.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = {
  "u1-growing-vec": `@contract
export class Crece {
  @persistent list: Vec<u32>;
  @constructor init(): void { this.list = [1]; }
  @public f(): u32 {
    for (const x of this.list) { this.list.push(x); }
    return this.list.len();
  }
}
`,
  "u2-underflow": `@contract
export class C {
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  f(x: u32): u32 { return x - 1; }
}
`,
  "u2-div-zero": `@contract
export class C {
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  f(x: u32): u32 { const q: u32 = 10 / x; return 5; }
}
`,
  "u2-div-before-throw": `@error
export enum Error { Bad = 1 }
@contract
export class C {
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  f(x: u32): u32 { const y: u32 = 10 / x; if (x == 0) throw Error.Bad; return 5; }
}
`,
  "u2-unset-owner": `@contract
export class C {
  @instance owner: Address;
  setup(): u32 { this.owner.requireAuth(); return 1; }
}
`,
  "u2-vec-set-out-of-range": `@contract
export class C {
  @persistent list: Vec<u32>;
  f(i: u32): u32 { this.list.set(i, 5); return 7; }
}
`,
  "u2-auth-twice": `@contract
export class C {
  f(who: Address): u32 { who.requireAuth(); who.requireAuth(); return 1; }
}
`,
  "v5-client-call": `@client
export interface Tok {
  // @view
  balance(owner: Address): i128;
}
@contract
export class C {
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  @public
  f(a: Address): u32 {
    const t: Tok = clientAt(Tok, this.tk);
    const b: i128 = t.balance(a);
    return 5;
  }
}
`,
  "v5-emit-trap": `@event
export interface Ev {
  x: u32;
}
@contract
export class C {
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  @public
  f(x: u32): u32 {
    emit(Ev, { x: 10 / x });
    return 3;
  }
}
`,
  "v5-unwrapcall": `@client
export interface Tok {
  // @view
  balance(owner: Address): i128;
}
@error
export enum Error {
  Bad = 1,
}
@contract
export class C {
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  @public
  f(a: Address): u32 {
    const t: Tok = clientAt(Tok, this.tk);
    const res: Result<i128> = tryCall(t.balance(a));
    const b: i128 = unwrapCall(res, Error.Bad);
    return 5;
  }
}
`,
  "v5-push-unknown": `@contract
export class C {
  @persistent list: Vec<Address>;
  @public
  f(a: Address): u32 {
    let v: Vec<Address> = [];
    v.push(a);
    return v.len();
  }
}
`,
  "u2-vec-copy": `@contract
export class C {
  @persistent list: Vec<u32>;
  f(): u32 { let v: Vec<u32> = this.list; v.push(1); return this.list.len(); }
}
`,
};

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache", "tsoroban-target");
const fixturesDir = join(root, "out", "behavior-fixtures");
const outDir = join(root, "out", "behavior-fixtures-projects");
rmSync(fixturesDir, { recursive: true, force: true });
rmSync(outDir, { recursive: true, force: true });
mkdirSync(fixturesDir, { recursive: true });
const cli = join(root, "dist", "src", "cli.js");

for (const [name, source] of Object.entries(fixtures)) {
  const file = join(fixturesDir, `${name}.ts`);
  writeFileSync(file, source);
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    [cli, "test", file, "--out", outDir],
    { cwd: root, encoding: "utf8", timeout: 120_000, env: process.env },
  );
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const elapsed = Date.now() - started;
  if (result.error || result.status !== 0 || !/rust tests: \d+ passed, 0 failed/.test(output)) {
    console.error(`behavior-fixtures-check: ${name} failed (${elapsed} ms)`);
    if (result.error) console.error(String(result.error));
    console.error(output.split("\n").slice(-30).join("\n"));
    process.exit(1);
  }
  console.log(`ok ${name} (${elapsed} ms)`);
}
console.log(`all ${Object.keys(fixtures).length} behavior fixtures pass tsoroban test`);
