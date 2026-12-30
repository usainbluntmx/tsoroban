# SEP-41 token demo — one command on testnet

`scripts/demo-sep41.sh` scaffolds the complete SEP-41 token from the `sep41` template, deploys it on
testnet and walks its interface end to end. Like `scripts/demo-fresh.sh`, it creates its own
identities and contract: no existing key, contract or address is needed, and no secret is printed.

```bash
git clone https://github.com/usainbluntmx/tsoroban.git
cd tsoroban && npm ci
bash scripts/demo-sep41.sh
```

Requires Node.js 22.12+, Rust with the `wasm32v1-none` target, and the Stellar CLI (`tsoroban
doctor` prints what is missing). Takes about a minute on a warm cargo cache.

## What it does

1. Builds the CLI and the demo client (the client carries `@stellar/stellar-sdk`, used to derive
   the `M...` muxed address).
2. Ensures two testnet identities, `tso-sep41-admin` and `tso-sep41-user`, funding them from the
   testnet faucet on first run.
3. Scaffolds a project with `tsoroban init sep41-demo --template sep41` in a temporary directory
   and runs `tsoroban check` on the generated `sep41-demo.ts`.
4. Deploys it with `tsoroban deploy ... --alias tso-sep41-<timestamp> -- --admin <admin> --decimals 7
   --name "Judge SEP-41" --symbol J41`, and prints the contract id and the deploy `tx` hash.
5. Calls the contract through `tsoroban invoke` (simulated reads, and `--send` for the writes):
   - `mint` 1000 to admin and 500 to user
   - `approve` admin → user for 200, `live_until_ledger` = current ledger + 2000
   - `transfer_from` by user for 50 (allowance drops to 150)
   - `transfer` 100 admin → user
   - `transfer` 25 admin → `M...` (the user's address with muxed id 42); the `Transfer` event shows
     `to_muxed_id: 42`
   - `burn` 30 from admin
   - an over-allowance `transfer_from` in simulation, which must be rejected with
     `Error(Contract, #3) InsufficientAllowance`
6. Prints the final state: `decimals`, `symbol`, both balances and the remaining allowance.

Every write prints its `tx` hash and the event the contract emitted, for example:

```
== transfer: 100 admin -> user, and 25 admin -> a muxed (M...) address of user, id 42
  event Transfer (transfer), from: "G...", to: "G...", amount: "25", to_muxed_id: 42
  tx 3e3e5db831d19809b5bc3531138bfa424206625ecf0e5c53fbba28d93772e59a
```

With the default numbers the run ends at: admin `795`, user `675`, allowance `150`.

## Running the same steps by hand

```bash
tsoroban init sep41-demo --template sep41
tsoroban check sep41-demo/sep41-demo.ts
tsoroban build sep41-demo/sep41-demo.ts --out out
tsoroban deploy sep41-demo/sep41-demo.ts --out out --network testnet --source dev --alias my-sep41 \
  -- --admin G... --decimals 7 --name "My Token" --symbol MTK
tsoroban invoke my-sep41 --network testnet --source dev -- balance --id G...
tsoroban invoke my-sep41 --network testnet --source dev --send -- mint --to G... --amount 1000
```

The method signatures are the SEP-41 ones (see `examples/sep41/sep41.ts`): `transfer` takes
`--from --to --amount` (a `G...`, `C...` or `M...` destination), `approve` and `transfer_from` take
`--from`/`--spender` and `--live_until_ledger`, and `balance` takes `--id`.

## Notes

- The RPC retry only fires on the public testnet's `preflight queue full` error, which happens
  before a transaction is submitted, so repeating a command is safe.
- Allowances in the example live in persistent storage and expire by ledger number; the script
  asks for a ledger 2000 ahead of the current one.
- The demo contract is a fresh deployment; it does not touch the contracts listed in the README.
