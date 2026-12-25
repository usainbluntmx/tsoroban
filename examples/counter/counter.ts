/// <reference path="../../src/runtime/tsoroban.d.ts" />

@contract
export class Counter {
  @instance count: u32;

  // @public: demo counter with no funds or privileged state; anyone may increment it.
  @public
  increment(): u32 {
    const next: u32 = this.count + 1;
    this.count = next;
    return next;
  }

  value(): u32 {
    return this.count;
  }
}
