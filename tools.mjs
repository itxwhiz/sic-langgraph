import { tool } from "@langchain/core/tools";
import { assertSupportedChain } from "sic-escrow-mcp";
import { formatUnits, getAddress, isAddress, keccak256, parseUnits, stringToBytes } from "viem";
import { z } from "zod";

const amount = z.string().regex(/^(?:0|[1-9]\d{0,2})(?:\.\d{1,6})?$/)
  .refine(value => /[1-9]/.test(value), "Use a positive USDC amount.")
  .describe("Decimal USDC as text with up to six fractional digits.");
const taskId = z.string().regex(/^[1-9]\d{0,76}$/).describe("Positive SIC task ID as text.");
const payload = z.string().min(1).max(16384).refine(s => s.trim().length > 0 && s.isWellFormed())
  .describe("Exact UTF-8 text. Whitespace matters, even for hex-looking text.");
const deadline = z.number().int().positive().max(253402300799).describe("UTC Unix timestamp in seconds.");
const address = z.string().refine(value => isAddress(value) && !/^0x0{40}$/i.test(value));
const target = { taskId, spec: payload };
const money = value => formatUnits(value, 6);

export function textHash(text) {
  return keccak256(stringToBytes(payload.parse(text)));
}

export function checkChain(chainId) {
  // Use a literal opt-in even if the SDK also accepts "yes" or "1".
  assertSupportedChain(chainId, process.env.SIC_MAINNET === "true");
}

function summary(task) {
  return {
    taskId: String(task.id), status: task.statusName, poster: task.poster, worker: task.worker,
    heldUSDC: money(task.amount), deadline: Number(task.deadline), feeBps: task.feeBpsSnapshot,
    specHash: task.specHash, resultHash: task.resultHash
  };
}

function releaseAmounts(quote) {
  return { feeUSDC: money(quote.fee), workerUSDC: money(quote.workerNet) };
}

// Supply the SDK client from a trusted host. No credentials, RPC endpoints or
// spending switches are tool inputs. Roles expose disjoint writing capabilities.
export function sicTools(client, {
  role = "reader", writes = false, authorize, now = () => BigInt(Math.floor(Date.now() / 1000))
} = {}) {
  checkChain(client.chainId);
  if (!["reader", "poster", "worker"].includes(role)) throw Error("Unknown SIC role.");
  const canWrite = writes === true && role !== "reader";
  if (canWrite && (!client.account || typeof authorize !== "function")) {
    throw Error("Writes need a signing client and host authorization policy.");
  }
  const tools = {};
  function register(name, description, fields, handler) {
    const schema = z.strictObject(fields);
    tools[name] = tool(async input => {
      checkChain(client.chainId);
      try {
        return await handler(input);
      } catch (error) {
        if (error instanceof PolicyError) throw error;
        // SDK transport errors can contain an RPC URL or raw transaction.
        throw Error(name + " failed. Check the chain and task before retrying.");
      }
    }, { name: "sic_" + name, description, schema });
  }

  async function taskFor(input) {
    const task = await client.readTask(BigInt(input.taskId));
    if (input.spec !== undefined && task.specHash !== textHash(input.spec)) {
      throw new PolicyError("The task specification differs.");
    }
    return task;
  }

  register("quote", "Quote SIC's fee and worker payout in USDC.", { amount }, async input => {
    const units = parseUnits(input.amount, 6);
    const quote = await client.quoteFee(units);
    return { amountUSDC: money(units), ...releaseAmounts(quote) };
  });

  register("read", "Read one SIC task, showing the balance currently held.", { taskId },
    async input => summary(await taskFor(input)));

  register("list", "Read up to 20 task IDs, newest first. Pass nextBefore to page back.", {
    before: taskId.optional(), limit: z.number().int().min(1).max(20).optional(),
    openOnly: z.boolean().optional()
  }, async ({ before, limit = 10, openOnly = false }) => {
    const config = await client.readConfig();
    let id = before && BigInt(before) < config.nextTaskId ? BigInt(before) : config.nextTaskId;
    const tasks = [];
    for (let i = 0; i < limit && id > 1n; i++) {
      const task = await client.readTask(--id);
      if (!openOnly || task.statusName === "Open") tasks.push(summary(task));
    }
    return { tasks, nextBefore: id > 1n ? String(id) : null };
  });

  if (!canWrite) return tools;

  async function send(action, details, run) {
    const intent = Object.freeze({
      action, chainId: client.chainId, escrow: client.escrow, usdc: client.usdc,
      signer: client.account, ...details
    });
    if (await authorize(intent) !== true) throw new PolicyError("Host declined " + action + ".");
    checkChain(client.chainId);
    const tx = await run();
    return { taskId: String(tx.taskId ?? details.taskId), transaction: tx.hash };
  }

  if (role === "worker") {
    register("claim", "Claim an open task after checking its exact specification.", target, async input => {
      const task = await taskFor(input);
      if (task.statusName !== "Open" || task.poster === client.account || task.deadline < BigInt(await now())) {
        throw new PolicyError("Expected an open task from another poster.");
      }
      return send("claim", summary(task), () => client.claimTask(task.id));
    });

    register("submit", "Submit the exact UTF-8 result for this worker's assigned task.",
      { ...target, result: payload }, async input => {
        const task = await taskFor(input);
        if (task.statusName !== "Assigned" || task.worker !== client.account || task.deadline < BigInt(await now())) {
          throw new PolicyError("Task is not assigned to this signer.");
        }
        const resultHash = textHash(input.result);
        return send("submit", { ...summary(task), resultHash }, () => client.submitResult(task.id, resultHash));
      });
    return tools;
  }

  register("post", "Approve the token amount as needed and post a public SIC task.",
    { amount, deadline, spec: payload }, async input => {
      const units = parseUnits(input.amount, 6);
      const config = await client.readConfig();
      if (config.newTasksPaused || units > config.maxTaskAmount ||
          units + config.totalEscrowed > config.maxTotalEscrowed) {
        throw new PolicyError("Posting is paused or the amount exceeds SIC caps.");
      }
      if (BigInt(input.deadline) <= BigInt(await now())) throw new PolicyError("Deadline has passed.");
      const specHash = textHash(input.spec);
      const quote = await client.quoteFee(units);
      const details = {
        amountUSDC: money(units), deadline: input.deadline, specHash, ...releaseAmounts(quote)
      };
      return send("post", details, () => client.postTask(units, BigInt(input.deadline), specHash));
    });

  register("accept", "Pay the checked worker after verifying both exact texts and the release quote.",
    { ...target, result: payload, worker: address }, async input => {
      const task = await taskFor(input);
      if (task.poster !== client.account || task.statusName !== "Submitted") {
        throw new PolicyError("Expected this poster's submitted task.");
      }
      if (task.worker !== getAddress(input.worker) || task.resultHash !== textHash(input.result)) {
        throw new PolicyError("Worker or result differs from the reviewed delivery.");
      }
      const release = await client.previewRelease(task.id);
      if (release.workerNet + release.fee !== task.amount || release.posterRefund !== 0n) {
        throw new PolicyError("Release does not reconcile with the escrow balance.");
      }
      return send("accept", { ...summary(task), ...releaseAmounts(release) }, () => client.acceptTask(task.id));
    });

  register("refund", "Recover the poster's funds for expired, undelivered work.", target, async input => {
    const task = await taskFor(input);
    if (task.poster !== client.account || !["Open", "Assigned"].includes(task.statusName)) {
      throw new PolicyError("Expected an open or assigned task owned by this poster.");
    }
    if (BigInt(await now()) <= task.deadline) {
      throw new PolicyError("Wait until after the deadline.");
    }
    return send("refund", summary(task), () => client.refundTask(task.id));
  });
  return tools;
}

class PolicyError extends Error {}
