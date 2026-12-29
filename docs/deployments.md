# Verified testnet runs

The current contracts, their wasm hashes and ids are in the table of the
[README](../README.md#verified-testnet-deployments).

Transactions from the verified runs:

- escrow release (demo run): `d4da5af90b7b1372801560c4b5f428402d9fd45a249da307520822bd813dc886`
- registry register/bump (deploy script run): tx `efc0fa77a07f3b9d31244fdc71fd05dbc76fad55e02c3213942a71e227bce488`
- self-contained judge demo run: token `CAYPZOHUEPFIFAVFRPL3UEDBSWC6OD4GXRYI6JIY6GOWP4T5YLU2NH5X`, release tx
  `c2793bfc7bcea8890b6538c5d571b0cd5ee5c77691c6a9360c585bfb4506895f`
- escrow refund after the deadline, signed by the buyer (`tso-escrow-late`): balance 8,498,400 →
  8,499,400, tx `22af6239f019b85a19767705556b44d911fe454a0625a1c6c05e16d7e033fe10`
- escrow refund before the deadline, signed by the seller (`tso-escrow-cancel`): tx
  `6975eedce876b1eb3fa2c1558e3e86b956893e588b867b9444407d00e9129542`
- escrow release smoke with 700 units (`tso-escrow-release`): tx
  `41b923cf812b57688ac28dd6202f9a4ef934128bc483424188e96ce01ef1a4af`; registry redeployed as
  `tso-registry`: `register` → `has` true → `bump` 3 → 8 → `scoreOf` 8 → `count` 1
- current `tso-escrow` funded (250,000 TSO): tx `ba23a1c9c888a2571fd92b0704b6f75f510203c32da26644010df94541f5079e`;
  a zero-amount escrow is rejected in `fund` with `Error(Contract, #4)` (InvalidAmount)
- previous `tso-registry` `CBZXHRN4…` (capacity 10, before the `register` cap): `register` tx
  `b941c1ed3c1987a4c4e78a0955934c31274821a021f26980d55bb7794f3b80f7`, `bump` by 100 caps at 100,
  `deactivate` tx `b7c8646683d9068865d990ef617da42671fbe50a5f72eb20a0704cd6672e4613` (has → false,
  count → 0), re-`register` tx `397fecb4ef743c0c0d42e4d6115c2b9b099eb436c8f8672e5b3a29a0c7ebd8ef`
  (has → true, count → 1, score 7)
- current `tso-registry` `CBWHAYIJ…` (capacity 10): `register(dev, 500)` tx
  `556a4d02da2e4bc0918607267fcf7940ac37de8506931c52fe6aeaf55f7d5bdc` → `has` true, `scoreOf` **100**
  and `count` 1 (register clamps above 100), `bump(dev, 100)` tx
  `b6377aa00c5e3e42c62faba70247a2c89d23af7eb82d9499d61067cf3149b3fa` → still 100
- current `tso-staking` `CA7ASNY2…`: `fundRewards(dev, 1000)` tx
  `966bea0aacad0d2ce9c46d1a143ee358d72eed6a891ca560c40fd08bed68f0d6` → pool 1000; `claim(dev)` tx
  `393f569c5f2428b51050e73c0a3baf3d3ae58a953ae4d123673b6f2797a555d2` → position 15, pool 990
  (an early `claim` is `#3 TooEarly`, and a claim with an empty pool is `#4 RewardsExhausted`)
- current `tso-notes`: `add` tx `66b1f43e914e9bca2126955e30eb64afc720c32f6adb94001810c0c2373b0306`; `hasNote(0)`
  → true with `pinnedCount` still 0 (pure view); `pin(0)` tx
  `b02598c6f61486e7cacba30eaab0dd0b0f428e7a2ca449fa4e31cfd7a2007ce9` → `pinnedCount` 1; `pin(5)`
  fails with `Error(Contract, #2)` (NotFound)

The flows exercised on testnet: `mint` → `balance` → `transfer` (with `Error(Contract, #2)` on
insufficient balance and `Error(Auth, InvalidAction)` without the owner's signature), `fund` →
`release` (buyer) and `refund` on the escrow — before the deadline `refund` requires the seller's
signature, from the deadline on it requires the buyer's, a second `release`/`refund` returns
`#3 AlreadyReleased`, and `fund` rejects a non-positive amount with `#4 InvalidAmount` —,
`register` (clamps above 100) → `has` → `bump` (while loop, struct field reads, `@temporary` write,
cap at 100) → `deactivate` (`has` false, `total` 0) → `register` again reusing the slot →
`scoreOf` → `count` on the registry, `addLine` → `pay` → `ship` on the order (`statusOf` returns
`Created` → `Paid` → `Shipped`, `lineStatus` returns the enum stored in the map), and `deposit` →
`withdraw` on the vault (which calls the token contract through its generated `TokenClient`:
share and `tokenBalance` move 1000 → 600, and the token records the vault's own balance), and
`add` → `noteAt` → `hasNote` (pure view) → `pin` (auth + Vec push on state, rejects unknown indexes
with `#2 NotFound`) → `setTag` → `tagAt` on the notes (Vec state and locals, strings, `for` loops
with `break`/`continue`); a `pay` with an amount larger than the balance returns
`Error(Contract, #3)` — the `tryCall` boolean turning the token's error into `TransferFailed`
instead of a trap), and `describe`/`apply` on the board take a `Command` `@union` value
(`Pause` for the unit variant; `{"Rename":"alpha"}` and `{"Add":["G...","5"]}` for payload
variants), switch over it, bind the payload and update state/events; `Pause` then makes `Add`
return `Error(Contract, #1)`.
