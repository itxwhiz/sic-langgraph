import assert from "node:assert/strict";
import { balances } from "./verify.mjs";
import { sicTools } from "./tools.mjs";

export async function extraChecks(local, completed) {
  const { poster, worker, reader, anvil } = local;
  const before = await balances(local);
  const now = async () => (await reader.getBlock({ blockTag: "latest" })).timestamp;
  const readerTools = sicTools(poster);
  const job = {
    amount: "0.001001", spec: "Local refund fixture", deadline: Number(await now()) + 3600
  };
  const refused = sicTools(poster, { role: "poster", writes: true, authorize: () => false });
  await assert.rejects(refused.post.invoke(job), /declined/);
  const approved = [];
  const enabled = {
    writes: true, now,
    authorize(intent) {
      if (intent.chainId !== 31337 || intent.escrow !== poster.escrow) return false;
      approved.push(intent.action);
      return true;
    }
  };
  const buyer = sicTools(poster, { ...enabled, role: "poster" });
  const seller = sicTools(worker, { ...enabled, role: "worker" });
  await assert.rejects(buyer.accept.invoke({
    taskId: completed.posted.taskId, worker: worker.account,
    spec: completed.job.spec, result: completed.result
  }), /submitted task/);
  assert.deepEqual(await balances(local), before);
  assert.deepEqual(approved, []);
  console.log("PASS  Denied post and replayed acceptance sent no transaction.");

  const quote = await readerTools.quote.invoke({ amount: job.amount });
  assert.deepEqual(quote, { amountUSDC: "0.001001", workerUSDC: "0.000996", feeUSDC: "0.000005" });
  const { taskId } = await buyer.post.invoke(job);
  const open = await readerTools.list.invoke({ openOnly: true });
  assert.deepEqual(open.tasks.map(task => task.taskId), [taskId]);
  await assert.rejects(seller.claim.invoke({ taskId, spec: job.spec + " " }), /specification/);
  const target = { taskId, spec: job.spec };
  await seller.claim.invoke(target);
  await assert.rejects(buyer.refund.invoke(target), /deadline/);
  assert.equal((await balances(local)).locked, before.locked + 1001n);
  assert.deepEqual(approved, ["post", "claim"]);
  console.log("PASS  Fee rounding, open list, spec mismatch and premature refund.");

  await anvil.increaseTime({ seconds: 3601 });
  await anvil.mine({ blocks: 1 });
  await buyer.refund.invoke(target);
  assert.equal((await readerTools.read.invoke({ taskId })).status, "Refunded");
  assert.deepEqual(await balances(local), before);
  assert.deepEqual(approved, ["post", "claim", "refund"]);
  console.log("PASS  Expired assignment refunded in full. Balances restored.");
}
