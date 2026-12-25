import test from "node:test";
import assert from "node:assert/strict";
import { Command, MemorySaver } from "@langchain/langgraph";
import { getAddress } from "viem";
import { checkReport, report, sampleSpec } from "./invoices.mjs";
import { checkChain, sicTools, textHash } from "./tools.mjs";
import { hiringGraph } from "./graph.mjs";

const address = digit => getAddress("0x" + digit.repeat(40));
const contract = { chainId: 31337, usdc: address("1"), escrow: address("2") };
const buyer = address("3");
const seller = address("4");
const release = { workerNet: 9950000n, fee: 50000n, posterRefund: 0n };
const deadline = Math.floor(Date.now() / 1000) + 3600;
const job = { spec: sampleSpec, amount: "10", deadline };
const result = report(sampleSpec);
const tx = n => ({ hash: "0x" + String(n).repeat(64) });
const target = { taskId: "1", spec: sampleSpec };
const decision = (state, approve) => new Command({
  resume: { approve, reviewId: state.__interrupt__[0].value.reviewId }
});
const config = { configurable: { thread_id: "invoice-1" } };

function fixture() {
  const sent = [];
  const task = {
    id: 1n, statusName: "Open", poster: buyer, worker: address("0"), amount: 10000000n,
    deadline: BigInt(deadline), feeBpsSnapshot: 50, specHash: textHash(sampleSpec), resultHash: tx(0).hash
  };
  const reader = {
    ...contract, readConfig: async () => ({
      maxTaskAmount: 100000000n, maxTotalEscrowed: 1000000000n, totalEscrowed: 0n, nextTaskId: 2n
    }),
    quoteFee: async () => release, previewRelease: async () => release, readTask: async () => ({ ...task })
  };
  const poster = {
    ...reader, account: buyer,
    postTask: async (amount, until, hash) => {
      assert.equal(amount, task.amount);
      assert.equal(until, task.deadline);
      assert.equal(hash, task.specHash);
      sent.push("post");
      return { taskId: 1n, ...tx(1) };
    },
    acceptTask: async () => {
      sent.push("accept");
      task.statusName = "Accepted";
      task.amount = 0n;
      return tx(4);
    },
    refundTask: async () => { sent.push("refund"); return tx(5); }
  };
  const worker = {
    ...reader, account: seller,
    claimTask: async () => {
      sent.push("claim");
      task.worker = seller;
      task.statusName = "Assigned";
      return tx(2);
    },
    submitResult: async (id, hash) => {
      assert.equal(id, task.id);
      sent.push("submit");
      task.resultHash = hash;
      task.statusName = "Submitted";
      return tx(3);
    }
  };
  const options = {
    poster, worker, writes: true, authorize: () => true, work: report, verify: checkReport,
    checkpointer: new MemorySaver()
  };
  return { task, sent, poster, worker, options };
}

test("read-only default and strict role separation", () => {
  const { poster, worker, options } = fixture();
  for (const settings of [{}, { role: "poster" }, { role: "worker", writes: "true" }]) {
    assert.deepEqual(Object.keys(sicTools(poster, settings)), ["quote", "read", "list"]);
  }
  assert.throws(() => sicTools(poster, { role: "poster", writes: true }), /authorization/);
  assert.deepEqual(Object.keys(sicTools(poster, { ...options, role: "poster" })),
    ["quote", "read", "list", "post", "accept", "refund"]);
  assert.deepEqual(Object.keys(sicTools(worker, { ...options, role: "worker" })),
    ["quote", "read", "list", "claim", "submit"]);
});

test("Base requires exactly SIC_MAINNET=true and unknown chains fail closed", () => {
  const original = process.env.SIC_MAINNET;
  try {
    for (const value of ["", "1", "yes", "TRUE", "false", "true "]) {
      process.env.SIC_MAINNET = value;
      assert.throws(() => checkChain(8453), /mainnet/);
    }
    process.env.SIC_MAINNET = "true";
    checkChain(8453);
    assert.throws(() => checkChain(1));
    checkChain(31337);
    checkChain(84532);
  } finally {
    if (original === undefined) delete process.env.SIC_MAINNET;
    else process.env.SIC_MAINNET = original;
  }
});

test("precise decimal checks, strict fields and JSON-safe quotes", async () => {
  const { poster } = fixture();
  const { quote } = sicTools(poster);
  for (const value of ["0", "0.000000", "-1", "1e2", "1.0000001", " 10", "001", 0.5]) {
    await assert.rejects(quote.invoke({ amount: value }));
  }
  await assert.rejects(quote.invoke({ amount: "10", writes: true }));
  const response = await quote.invoke({ amount: "10.000000" });
  assert.deepEqual(response, { amountUSDC: "10", workerUSDC: "9.95", feeUSDC: "0.05" });
  assert.doesNotThrow(() => JSON.stringify(response));
});

test("UTF-8 result binding includes line endings and literal hex strings", () => {
  assert.notEqual(textHash(result), textHash(result + "\n"));
  assert.notEqual(textHash("0x" + "a".repeat(64)), "0x" + "a".repeat(64));
  assert.notEqual(textHash("0x61"), textHash("a"));
  assert.throws(() => textHash("\ud800"));
  assert.throws(() => textHash("   "));
});

test("worker flags duplicate IDs with conflicting cents", () => {
  assert.equal(checkReport(sampleSpec, result), true);
  const other = JSON.parse(sampleSpec);
  other.invoices[2].cents++;
  assert.throws(() => report(JSON.stringify(other)), /Conflicting/);
  assert.equal(checkReport(sampleSpec, result + " "), false);
});

test("a host must explicitly authorize each write and caps precede approval", async () => {
  const { poster, sent } = fixture();
  const approvals = [];
  const { post } = sicTools(poster, {
    role: "poster", writes: true, authorize: intent => { approvals.push(intent); return "yes"; }
  });
  await assert.rejects(post.invoke({ ...job, amount: "101" }), /caps/);
  await assert.rejects(post.invoke({ ...job, deadline: 1 }), /passed/);
  assert.equal(approvals.length, 0);
  await assert.rejects(post.invoke(job), /declined/);
  assert.equal(approvals.length, 1);
  assert.equal(Object.isFrozen(approvals[0]), true);
  assert.equal(approvals[0].specHash, textHash(sampleSpec));
  assert.deepEqual(sent, []);
});

test("transport errors stay outside tool results", async () => {
  const { poster } = fixture();
  poster.quoteFee = async () => { throw Error("example secret in a transport error"); };
  await assert.rejects(sicTools(poster).quote.invoke({ amount: "5" }), error =>
    /quote failed/.test(error.message) && !error.message.includes("secret"));
});

test("read and list paginate without scanning unbounded history", async () => {
  const { poster, task } = fixture();
  poster.readConfig = async () => ({ nextTaskId: 500000n });
  poster.readTask = async id => ({ ...task, id, statusName: id % 2n ? "Open" : "Assigned" });
  const { list, read } = sicTools(poster);
  const page = await list.invoke({ limit: 2, openOnly: true });
  assert.deepEqual(page.tasks.map(t => t.taskId), ["499999"]);
  assert.equal(page.nextBefore, "499998");
  assert.equal((await list.invoke({ before: page.nextBefore, limit: 1 })).tasks[0].taskId, "499997");
  await assert.rejects(list.invoke({ limit: 21 }));
  await assert.rejects(read.invoke({ taskId: "0" }));
});

test("a different account, spec or result cannot be accepted", async () => {
  const { poster, options, sent, task } = fixture();
  Object.assign(task, { statusName: "Submitted", resultHash: textHash(result), worker: seller });
  const { accept } = sicTools(poster, { ...options, role: "poster" });
  const approved = { ...target, worker: seller, result };
  for (const patch of [{ worker: buyer }, { spec: sampleSpec + "\n" }, { result: result + " " }]) {
    await assert.rejects(accept.invoke({ ...approved, ...patch }), /differs/);
  }
  poster.previewRelease = async () => ({ ...release, fee: 0n });
  await assert.rejects(accept.invoke(approved), /reconcile/);
  assert.deepEqual(sent, []);
});

test("graph rejects role and deployment mixups", () => {
  const { options, poster, worker } = fixture();
  for (const wrong of [poster, { ...worker, chainId: 84532 }, { ...worker, escrow: address("7") },
    { ...worker, usdc: address("5") }]) {
    assert.throws(() => hiringGraph({ ...options, worker: wrong }), /distinct/);
  }
});

test("read-only graph and refused funding do not post", async () => {
  for (const approve of [true, false]) {
    const { options, sent } = fixture();
    const graph = hiringGraph({ ...options, writes: false });
    const start = await graph.invoke({ job }, config);
    const response = graph.invoke(decision(start, approve), config);
    if (approve) await assert.rejects(response, /Read-only/);
    else assert.equal((await response).status, "funding_declined");
    assert.deepEqual(sent, []);
  }
});

test("rebuild and resume from the same checkpoint without repeating the deposit", async () => {
  const { options, sent } = fixture();
  const graph = hiringGraph(options);
  const start = await graph.invoke({ job }, config);
  assert.deepEqual(sent, []);
  const pending = await graph.invoke(decision(start, true), config);
  assert.deepEqual(sent, ["post", "claim", "submit"]);
  assert.equal(pending.__interrupt__[0].value.result, result);
  const finished = await hiringGraph(options).invoke(decision(pending, true), config);
  assert.equal(finished.status, "accepted");
  assert.deepEqual(sent, ["post", "claim", "submit", "accept"]);
  const saved = await graph.getState(config);
  assert.doesNotMatch(JSON.stringify(saved.values), /privateKey|authorize|rpcUrl|checkpointer/);
});

test("stale approval does not release a submitted result", async () => {
  const { options, sent } = fixture();
  const graph = hiringGraph(options);
  const start = await graph.invoke({ job }, config);
  await graph.invoke(decision(start, true), config);
  await assert.rejects(graph.invoke(decision(start, true), config), /exact review/);
  assert.deepEqual(sent, ["post", "claim", "submit"]);
});

test("different worker output or a denied release leaves funds under review", async () => {
  for (const valid of [true, false]) {
    const { options, sent } = fixture();
    const graph = hiringGraph({ ...options, work: () => valid ? result : "wrong total" });
    const start = await graph.invoke({ job }, config);
    const state = await graph.invoke(decision(start, true), config);
    const final = valid ? await graph.invoke(decision(state, false), config) : state;
    assert.equal(final.status, "needs_attention");
    assert.deepEqual(sent, ["post", "claim", "submit"]);
  }
});
