import assert from "node:assert/strict";
import { erc20Abi, formatUnits, isAddressEqual, parseEventLogs, parseUnits } from "viem";
import { sicEscrowAbi } from "sic-escrow-mcp";
import { textHash } from "./tools.mjs";

export async function balances({ poster, worker, treasury }) {
  const [buyer, seller, fees, locked] = await Promise.all([
    poster.balanceOf(poster.account), poster.balanceOf(worker.account),
    poster.balanceOf(treasury), poster.balanceOf(poster.escrow)
  ]);
  return { buyer, seller, fees, locked };
}

function events(receipt, address, abi, eventName) {
  assert.equal(receipt.status, "success");
  const logs = receipt.logs.filter(log => isAddressEqual(address, log.address));
  return parseEventLogs({ logs, abi, eventName, strict: true }).map(log => log.args);
}

// Intended for the isolated demo chain. Ambient transfers in a shared wallet
// would invalidate a before/after assertion, so also inspect the exact receipts.
export async function verifyPayment(local, state, before) {
  const { reader, poster, worker, treasury } = local;
  const taskId = BigInt(state.posted.taskId);
  const amount = parseUnits(state.quote.amountUSDC, 6);
  const fee = parseUnits(state.quote.feeUSDC, 6);
  const workerNet = parseUnits(state.quote.workerUSDC, 6);
  const expected = [
    ["posted", "TaskPosted", poster.account],
    ["claimed", "TaskClaimed", worker.account],
    ["submitted", "ResultSubmitted", worker.account],
    ["accepted", "TaskAccepted", poster.account]
  ];
  const proof = [];
  let previous = -1n;
  let settlement;
  for (const [step, name, signer] of expected) {
    const receipt = await reader.getTransactionReceipt({ hash: state[step].transaction });
    assert.ok(isAddressEqual(signer, receipt.from) && isAddressEqual(poster.escrow, receipt.to));
    assert.ok(receipt.blockNumber > previous, "Local Anvil mines each send in a fresh block.");
    previous = receipt.blockNumber;
    const matches = events(receipt, poster.escrow, sicEscrowAbi, name);
    assert.equal(matches.length, 1, name);
    const [event] = matches;
    assert.equal(event.taskId, taskId);
    if (name === "TaskPosted") {
      assert.equal(event.poster, poster.account);
      assert.equal(event.amount, amount);
      assert.equal(BigInt(event.deadline), BigInt(state.job.deadline));
      assert.equal(event.specHash, textHash(state.job.spec));
      const deposits = events(receipt, poster.usdc, erc20Abi, "Transfer");
      assert.deepEqual(deposits, [{ from: poster.account, to: poster.escrow, value: amount }]);
    } else {
      assert.equal(event.worker, worker.account);
    }
    if (name === "ResultSubmitted") assert.equal(event.resultHash, textHash(state.result));
    if (name === "TaskAccepted") {
      assert.equal(event.workerNet, workerNet);
      assert.equal(event.fee, fee);
      settlement = receipt;
    }
    proof.push({ event: name, block: String(receipt.blockNumber), transaction: receipt.transactionHash });
  }
  assert.equal(workerNet + fee, amount);
  const transfers = events(settlement, poster.usdc, erc20Abi, "Transfer");
  const recipients = [{ to: worker.account, value: workerNet }, { to: treasury, value: fee }];
  assert.deepEqual(transfers, recipients.filter(item => item.value > 0n).map(item => ({ from: poster.escrow, ...item })));
  const after = await balances(local);
  assert.equal(before.buyer - after.buyer, amount);
  assert.equal(after.seller - before.seller, workerNet);
  assert.equal(after.fees - before.fees, fee);
  assert.equal(after.locked, before.locked);
  const task = await poster.readTask(taskId);
  assert.equal(task.statusName, "Accepted");
  assert.equal(task.amount, 0n);
  return {
    chainId: poster.chainId, taskId: String(taskId), status: task.statusName,
    workerUSDC: formatUnits(workerNet, 6), feeUSDC: formatUnits(fee, 6),
    heldUSDC: formatUnits(task.amount, 6), steps: proof
  };
}
