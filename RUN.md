# Local verification record

Captured on December 25, 2026, using Node.js 24.24 on Windows x64, Anvil 1.7.1, LangGraph.js 1.8.2 and the published `sic-escrow-mcp@0.1.0`. The transactions below are local to a disposable chain. Fresh runs generate new addresses and transaction hashes.

```text
$ node demo.mjs --execute --check
LOCAL ANVIL | chain 31337 | ephemeral accounts | mock USDC only
1  Poster quoted 10 mock USDC | worker 9.95 | fee 0.05
2  Poster opened task 1 | 10 mock USDC locked
3  Worker claimed and submitted {"unique":2,"duplicates":1,"totalCents":1999}
4  Review paused | exact result hash verified | worker paid 0
5  Resumed and accepted | one task | four SIC actions
6  Verified balances | worker +9.95 | treasury +0.05 | held 0 mock USDC
   block 7 TaskPosted 0xc903166b826bfdbe5e772eeb680451847afb528c4d288f275551804009a2c632
   block 8 TaskClaimed 0xe139bfbf02e233567dcfa72569cca3468fa734839600948ca18acb18e0df59d0
   block 9 ResultSubmitted 0x4961bf045f1d5cb18142e0f224733cba85c06c769483c167b1fdc5b7666ab121
   block 10 TaskAccepted 0xd5c963a340c024479992af8a7d04bdbb94049bc56192dc9b1863d97ed6dc3e49
PASS  Denied post and replayed acceptance sent no transaction.
PASS  Fee rounding, open list, spec mismatch and premature refund.
PASS  Expired assignment refunded in full. Balances restored.
Anvil stopped.
```

[Receipt checks](./verify.mjs) verify the event sources, transaction signers, task ID, amount, deadline, spec, result, fee and token recipients. The first five blocks deploy and configure the contracts and mint tokens. Block 6 approves the deposit. The four task operations follow in blocks 7–10. [Additional checks](./checks.mjs) use a second task to exercise a real refund after advancing the local chain clock.

## Upstream source checksums

These SHA-256 values cover the exact files at [the pinned SIC revision](https://github.com/siccfo/sic-escrow/tree/834b12def092c0008672f57defca35391e0a1e04/src).

```text
c9cc67f513f584c1c207b80a0290352f54ec77441497a41c964ea924b9163b98  MockUSDC.sol
cb07e21811deb7ea67fb412a96af3c7e072d3c07dc24fa635aa8e0ce7d7e93a6  SICEscrow.sol
472b23c53580c999b74afd791d8c2d373e5863daf5b63fb855133c268af6cfca  SicSupportedChain.sol
```
