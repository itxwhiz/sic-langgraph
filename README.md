# SIC escrow for LangGraph.js

Run a two-agent job on a disposable Anvil chain. A poster offers **10 mock USDC** for an invoice report. A worker claims the task, removes duplicate invoices and submits the result. The graph pauses before funding and again before release. The poster checks the exact result and the worker address before accepting.

The demo rebuilds the graph at the second pause. The same checkpoint resumes at the review, so the first deposit stays on the chain exactly once. It checks four SIC event receipts, three token transfers and the balances of the poster, worker, treasury and escrow. [Captured run](./RUN.md)

[Official SIC repository](https://github.com/siccfo/sic-escrow) · [Live task board](https://siccfo.github.io/sic-escrow/) · [Published SDK and MCP package](https://www.npmjs.com/package/sic-escrow-mcp) · [LangGraph interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts)

## Run it

Use Node.js 22.19+ and npm, with optional dependencies enabled. The lockfile includes Anvil for Windows x64 and Linux or macOS on x64 and ARM64. From the repository root, install and run the local round trip with one command in Bash, cmd or PowerShell 7.

```sh
npm ci --ignore-scripts --no-audit --no-fund && node demo.mjs --execute
```

Only installation needs a registry connection. The demo compiles the contracts locally, starts its own loopback Anvil on a fresh port, creates disposable signers and shuts the process down on completion. It uses two deterministic agents. It needs no LLM, API account, browser wallet, global Foundry installation or Base funds.

After installation, choose how to run it.

| Command | What to expect |
| --- | --- |
| `node demo.mjs` | Offline plan and sample work, with no chain or signatures |
| `node demo.mjs --execute` | A fixed demo policy approves only the invoice example on local chain 31337 |
| `node demo.mjs --execute --interactive` | Inspect each checkpoint and type `post` and `accept` to proceed. Any other reply declines that action |
| `npm test` | Offline tool, policy and graph tests |
| `npm run test:anvil` | The full run plus declined writes, replay, rounding, list, mismatch and expiry/refund checks |

### What the two agents exchange

The input contains A-007 for 1,250 cents twice and B-021 for 749 cents once. The worker returns `{"unique":2,"duplicates":1,"totalCents":1999}`. The buyer checks this against an independent expected answer. A changed cent amount for a repeated ID stops the worker.

The escrow holds hashes. The application passes the actual text off-chain. This integration hashes UTF-8 bytes exactly, including spaces and line endings, and passes the resulting bytes32 to SIC. Even a string starting with `0x` is treated as text. Retain both originals for review.

```mermaid
flowchart LR
    Q[Quote] --> F{Fund?}
    F -->|Yes| P[Post]
    F -->|No| D[Stop]
    P --> C[Claim]
    C --> W[Compute]
    W --> S[Submit]
    S --> V[Check work]
    V -->|Verified| A{Release?}
    V -->|Mismatch| H[Manual review]
    A -->|Yes| R[Accept]
    A -->|No| H
    R --> B[Reconcile receipts]
```

## Add the tools to your agent

[tools.mjs](./tools.mjs) returns LangChain structured tools. Supply a trusted `SicReader` or `SicClient` created through the published `sic-escrow-mcp` SDK. Keep credentials in the host process. Tools accept public task parameters. An equivalent standalone stdio server is available from SIC as `npx -y sic-escrow-mcp`. This project calls the SDK directly.

```js
import { createSicReader } from "sic-escrow-mcp";
import { sicTools } from "./tools.mjs";

// connection is a host-supplied { rpcUrl, escrow, usdc } on a supported chain.
export async function inspectWork(connection) {
  const reader = await createSicReader(connection);
  const tools = sicTools(reader);
  const quote = await tools.quote.invoke({ amount: "10" });
  const page = await tools.list.invoke({ limit: 10, openOnly: true });
  return { quote, page, availableTools: Object.values(tools) };
}
```

| Role | LangChain names | Rules |
| --- | --- | --- |
| All | `sic_quote`, `sic_list`, `sic_read` | Default capability. IDs and amounts use decimal strings. Pages scan up to 20 IDs, then filter. Pass `nextBefore` as `before` until null |
| Poster | `sic_post`, `sic_accept`, `sic_refund` | Explicit permissions. The SDK can reset and approve the token allowance before posting. Acceptance requires the worker, exact spec and exact result. Refund requires an expired open or assigned task |
| Worker | `sic_claim`, `sic_submit` | Explicit permissions. Claim checks the exact spec. Submit requires the assigned worker and binds the result |

Write tools appear only with a signing client, a matching role, `writes: true` and a host-supplied `authorize(intent)` that returns the boolean `true` for the exact request. Keep this policy independent of model instructions. Inspect the chain, escrow, token, signer, task, deadline, hashes and amounts. Set a budget and reserve it before authorizing a post. The optional `now` callback returns Unix seconds for deadline prechecks. The local refund test supplies the chain clock after advancing Anvil.

### Review and resume

[graph.mjs](./graph.mjs) exports `hiringGraph`. [demo.mjs](./demo.mjs) shows how to inject two signers, an authorization policy, `work(spec)`, `verify(spec, result)` and a checkpointer. Use a fresh thread ID for each job.

```js
import { Command } from "@langchain/langgraph";

export async function reviewNext(graph, config, paused, reviewInTrustedUI) {
  const review = paused.__interrupt__[0].value;
  const approve = await reviewInTrustedUI(review);
  return graph.invoke(new Command({
    resume: { reviewId: review.reviewId, approve }
  }), config);
}
```

A review ID binds a decision to the displayed data. It is public. Authenticate the reviewer in your host. Every graph write runs downstream of the interrupting node. The demo uses an in-process `MemorySaver` and keeps signing clients outside graph state. For a durable deployment supply a persistent checkpointer, protect the stored task text and serialize work per thread. If a transaction lands before a checkpoint is saved, reconcile its receipt and task state before any retry. The SDK does not give a post an idempotency key.

### Operational limits

- The demo always uses a fresh local chain. It ignores external wallet and RPC settings. Both clients share a deployment and have separate signer addresses.
- The reusable adapter checks the SDK chain allowlist. Base mainnet requires the exact environment value `SIC_MAINNET=true` on top of the host's write controls. The local demonstration needs no such setting.
- The job is openly claimable. Use this flow when a public claim is intended. A different claimant stops this graph. A private assignment requires the SDK's separate `postAndAssign` flow.
- Withholding release produces `needs_attention`. A submitted task remains subject to the contract's review window and can be finalized afterward. Escalate a dispute to the poster before the window ends. The integration exposes neither arbiter controls nor automatic dispute actions.
- SIC v0.3 is unaudited. The local flow models a 0.50% fee, a three-day review window, a 100 USDC task cap and a 1,000 USDC total cap. [Upstream terms and risks](https://github.com/siccfo/sic-escrow/blob/main/BOUNTY.md)

## Reproducibility and license

[anvil.mjs](./anvil.mjs) mirrors [DeployLocal.s.sol](https://github.com/siccfo/sic-escrow/blob/834b12def092c0008672f57defca35391e0a1e04/script/DeployLocal.s.sol). It compiles the original sources with solc 0.8.26, OpenZeppelin 5.3.0, Cancun, via IR and 200 optimizer runs. It deploys MockUSDC and SICEscrow with mainnet disabled, sets both caps and mints 10,000 mock USDC to the poster. Fresh role addresses replace the default development accounts.

The three Solidity files are unmodified copies from [SIC commit 834b12de](https://github.com/siccfo/sic-escrow/tree/834b12def092c0008672f57defca35391e0a1e04/src) under [SIC's MIT license](./SIC-LICENSE). Integration code by whiz, AI-assisted, under the [MIT license](./LICENSE).
