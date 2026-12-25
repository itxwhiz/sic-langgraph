import { Annotation, END, interrupt, MemorySaver, START, StateGraph } from "@langchain/langgraph";
import { z } from "zod";
import { formatUnits, keccak256, stringToBytes } from "viem";
import { sicTools, textHash } from "./tools.mjs";

const jobInput = z.strictObject({
  spec: z.string().min(1).max(16384),
  amount: z.string(),
  deadline: z.number().int().positive().max(253402300799)
});
const State = Annotation.Root({
  job: Annotation(),
  quote: Annotation(),
  approval: Annotation(),
  posted: Annotation(),
  claimed: Annotation(),
  result: Annotation(),
  submitted: Annotation(),
  review: Annotation(),
  accepted: Annotation(),
  status: Annotation()
});

// A review node never sends a transaction. LangGraph restarts the node on
// resume, so each side effect lives in a separate, subsequent node.
function decision(details) {
  const reviewId = keccak256(stringToBytes(JSON.stringify(details)));
  const answer = interrupt({ ...details, reviewId });
  if (answer?.reviewId !== reviewId || typeof answer.approve !== "boolean") {
    throw Error("Reply to this exact review using a boolean decision.");
  }
  return answer.approve;
}

function heldTask(read, state, poster, worker, status) {
  const matches = read.status === status && read.taskId === state.posted.taskId &&
    read.poster === poster.account && read.heldUSDC === state.quote.amountUSDC &&
    read.specHash === textHash(state.job.spec) && read.deadline === state.job.deadline;
  if (!matches || (status !== "Open" && read.worker !== worker.account)) {
    throw Error("The on-chain task does not match the approved work order.");
  }
}

// Each graph is bound to two SDK clients. The caller owns the host policy,
// checkpoint storage and the two functions implementing and checking the work.
export function hiringGraph({
  poster, worker, work, verify, writes = false, authorize,
  checkpointer = new MemorySaver()
}) {
  if (poster.chainId !== worker.chainId || poster.escrow !== worker.escrow || poster.usdc !== worker.usdc ||
      !poster.account || !worker.account || poster.account === worker.account) {
    throw Error("Use distinct accounts on the same SIC deployment.");
  }
  const reader = sicTools(poster);
  const network = { chainId: poster.chainId, escrow: poster.escrow, usdc: poster.usdc };
  const actors = { poster: poster.account, worker: worker.account };
  const target = state => ({ taskId: state.posted.taskId, spec: state.job.spec });

  function tools(role, state) {
    if (writes !== true || typeof authorize !== "function") throw Error("Read-only graph.");
    return sicTools(role === "poster" ? poster : worker, {
      role, writes: true,
      authorize(intent) {
        if (intent.specHash !== textHash(state.job.spec) || intent.deadline !== state.job.deadline) return false;
        if (intent.action === "post") {
          if (state.status !== "funding_approved" || intent.amountUSDC !== state.quote.amountUSDC) return false;
        } else if (intent.taskId !== state.posted.taskId || intent.poster !== poster.account ||
                   intent.heldUSDC !== state.quote.amountUSDC) return false;
        if (intent.action === "accept" && (state.status !== "release_approved" ||
            intent.resultHash !== state.review.resultHash || intent.worker !== worker.account)) return false;
        if (role === "poster" && (intent.workerUSDC !== state.quote.workerUSDC ||
            intent.feeUSDC !== state.quote.feeUSDC)) return false;
        return authorize(intent);
      }
    });
  }

  return new StateGraph(State)
    .addNode("estimate", async ({ job }) => {
      const input = jobInput.parse(job);
      textHash(input.spec);
      const quote = await reader.quote.invoke({ amount: input.amount });
      return { job: input, quote, status: "quoted" };
    })
    .addNode("fundingReview", state => {
      const approval = decision({
        action: "post", ...network, ...actors, ...state.quote, deadline: state.job.deadline,
        spec: state.job.spec, specHash: textHash(state.job.spec), openClaim: true
      });
      return { approval, status: approval ? "funding_approved" : "funding_declined" };
    })
    .addNode("hire", async state => {
      const posted = await tools("poster", state).post.invoke(state.job);
      return { posted, status: "posted" };
    })
    .addNode("take", async state => {
      const task = await reader.read.invoke({ taskId: state.posted.taskId });
      heldTask(task, state, poster, worker, "Open");
      const claimed = await tools("worker", state).claim.invoke(target(state));
      return { claimed, status: "claimed" };
    })
    .addNode("deliverable", async state => {
      const task = await reader.read.invoke({ taskId: state.posted.taskId });
      heldTask(task, state, poster, worker, "Assigned");
      const result = await work(state.job.spec);
      textHash(result);
      return { result };
    })
    .addNode("deliver", async state => {
      const submitted = await tools("worker", state).submit.invoke({ ...target(state), result: state.result });
      return { submitted, status: "submitted" };
    })
    .addNode("inspect", async state => {
      const task = await reader.read.invoke({ taskId: state.posted.taskId });
      heldTask(task, state, poster, worker, "Submitted");
      if (task.resultHash !== textHash(state.result) || await verify(state.job.spec, state.result) !== true) {
        return { status: "needs_attention" };
      }
      const release = await poster.previewRelease(BigInt(task.taskId));
      const quote = formatUnits(release.workerNet, 6);
      const fee = formatUnits(release.fee, 6);
      if (quote !== state.quote.workerUSDC || fee !== state.quote.feeUSDC || release.posterRefund !== 0n) {
        return { status: "needs_attention" };
      }
      const review = {
        action: "accept", ...network, ...actors, taskId: task.taskId, specHash: task.specHash,
        resultHash: task.resultHash, result: state.result, amountUSDC: task.heldUSDC,
        workerUSDC: quote, feeUSDC: fee
      };
      return { review, status: "checked" };
    })
    .addNode("releaseReview", state => {
      const approval = decision(state.review);
      return { approval, status: approval ? "release_approved" : "needs_attention" };
    })
    .addNode("pay", async state => {
      const accepted = await tools("poster", state).accept.invoke({
        ...target(state), result: state.result, worker: worker.account
      });
      return { accepted, status: "accepted" };
    })
    .addEdge(START, "estimate")
    .addEdge("estimate", "fundingReview")
    .addConditionalEdges("fundingReview", state => state.approval ? "hire" : END, ["hire", END])
    .addEdge("hire", "take")
    .addEdge("take", "deliverable")
    .addEdge("deliverable", "deliver")
    .addEdge("deliver", "inspect")
    .addConditionalEdges("inspect", state => state.status === "checked" ? "releaseReview" : END, ["releaseReview", END])
    .addConditionalEdges("releaseReview", state => state.approval ? "pay" : END, ["pay", END])
    .addEdge("pay", END)
    .compile({ checkpointer });
}
