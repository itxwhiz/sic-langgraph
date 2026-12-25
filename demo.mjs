import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { checkReport, report, sampleSpec } from "./invoices.mjs";

// Keep this local exercise independent of any host tracing configuration.
for (const key of ["LANGSMITH_TRACING", "LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING_V2"]) {
  process.env[key] = "false";
}
const flags = new Set(process.argv.slice(2));
const log = console.log;

async function ask(review) {
  if (!flags.has("--interactive")) return true;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    log(JSON.stringify(review, null, 2));
    const answer = await terminal.question("Type " + review.action + " to approve this local action: ");
    return answer === review.action;
  } finally {
    terminal.close();
  }
}

async function run(local) {
  const { Command, MemorySaver } = await import("@langchain/langgraph");
  const { hiringGraph } = await import("./graph.mjs");
  const { balances, verifyPayment } = await import("./verify.mjs");
  const { sicTools, textHash } = await import("./tools.mjs");
  const { poster, worker } = local;
  const job = { spec: sampleSpec, amount: "10", deadline: Math.floor(Date.now() / 1000) + 3600 };
  const checkpointer = new MemorySaver();
  const config = { configurable: { thread_id: randomUUID() } };
  const actions = [];
  const approvedOrder = ["post", "claim", "submit", "accept"];
  function authorize(intent) {
    if (intent.chainId !== 31337 || intent.escrow !== poster.escrow || intent.usdc !== poster.usdc ||
        intent.specHash !== textHash(sampleSpec) || intent.deadline !== job.deadline ||
        (intent.amountUSDC ?? intent.heldUSDC) !== job.amount ||
        intent.action !== approvedOrder[actions.length]) return false;
    actions.push(intent.action);
    return true;
  }
  const options = { poster, worker, work: report, verify: checkReport, writes: true, authorize, checkpointer };
  const before = await balances(local);
  const graph = hiringGraph(options);
  const start = await graph.invoke({ job }, config);
  const funding = start.__interrupt__[0].value;
  assert.equal(funding.action, "post");
  assert.equal(funding.workerUSDC, "9.95");
  assert.equal(funding.feeUSDC, "0.05");
  assert.deepEqual(actions, []);
  log("1  Poster quoted 10 mock USDC | worker 9.95 | fee 0.05");
  const fund = await ask(funding);
  const pending = await graph.invoke(new Command({
    resume: { reviewId: funding.reviewId, approve: fund }
  }), config);
  if (!fund) {
    assert.equal(pending.status, "funding_declined");
    assert.deepEqual(await balances(local), before);
    log("Funding declined. No task opened.");
    return;
  }
  const review = pending.__interrupt__[0].value;
  const current = await sicTools(poster).read.invoke({ taskId: review.taskId });
  assert.deepEqual(actions, ["post", "claim", "submit"]);
  assert.equal(current.status, "Submitted");
  assert.equal(current.heldUSDC, "10");
  assert.equal((await balances(local)).seller, before.seller);
  assert.equal(review.action, "accept");
  assert.equal(review.resultHash, current.resultHash);
  assert.equal(review.worker, worker.account);
  log("2  Poster opened task " + review.taskId + " | 10 mock USDC locked");
  log("3  Worker claimed and submitted " + review.result);
  log("4  Review paused | exact result hash verified | worker paid 0");
  const pay = await ask(review);

  // Rebuild the graph to exercise checkpoint resume. MemorySaver lives in
  // this process; signing clients are injected again and never checkpointed.
  const resumed = hiringGraph(options);
  const final = await resumed.invoke(new Command({
    resume: { reviewId: review.reviewId, approve: pay }
  }), config);
  if (!pay) {
    assert.equal(final.status, "needs_attention");
    log("Release withheld. The contract remains Submitted. Review before the finalization window.");
    return;
  }
  assert.deepEqual(actions, approvedOrder);
  const proof = await verifyPayment(local, final, before);
  assert.equal((await poster.readConfig()).nextTaskId, 2n);
  log("5  Resumed and accepted | one task | four SIC actions");
  log("6  Verified balances | worker +" + proof.workerUSDC + " | treasury +" + proof.feeUSDC +
      " | held " + proof.heldUSDC + " mock USDC");
  for (const step of proof.steps) log("   block", step.block, step.event, step.transaction);
  if (flags.has("--check")) {
    const { extraChecks } = await import("./checks.mjs");
    await extraChecks(local, final);
  }
}

async function main() {
  if ([...flags].some(f => !["--execute", "--check", "--interactive"].includes(f)) ||
      (flags.has("--interactive") && flags.has("--check"))) throw Error("Invalid command flags.");
  if (!flags.has("--execute")) {
    if (flags.size) throw Error("Interactive and check modes need --execute.");
    log("DRY RUN | local plan only | no RPC, keys or transactions");
    log("Poster: open a 10 mock USDC invoice reporting task after approval.");
    log("Worker: claim, deduplicate and submit " + report(sampleSpec));
    log("Poster: check the report, pause before paying, then reconcile receipts and balances.");
    log("Run node demo.mjs --execute to start a disposable Anvil.");
    return;
  }
  log("LOCAL ANVIL | chain 31337 | ephemeral accounts | mock USDC only");
  const { withLocalEscrow } = await import("./anvil.mjs");
  await withLocalEscrow(run);
  log("Anvil stopped.");
}

main().catch(error => {
  // Do not dump signer objects, traces or transport errors to the terminal.
  const message = String(error.message).split("\n")[0].replace(/0x[0-9a-f]{64,}/gi, "[redacted]");
  console.error("Demo stopped:", message.slice(0, 240));
  process.exitCode = 1;
});
