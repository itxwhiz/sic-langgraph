import { z } from "zod";

// A tiny deterministic reporting job keeps the demo runnable without an LLM.
// Cash values are integer cents, and a repeated invoice must agree on amount.
export const sampleSpec = JSON.stringify({
  instruction: "Count unique invoices and sum their cents. Deduplicate by id.",
  invoices: [{ id: "A-007", cents: 1250 }, { id: "B-021", cents: 749 }, { id: "A-007", cents: 1250 }]
});
const request = z.strictObject({
  instruction: z.literal("Count unique invoices and sum their cents. Deduplicate by id."),
  invoices: z.array(z.strictObject({
    id: z.string().regex(/^[A-Z]-\d{3}$/), cents: z.number().int().nonnegative().max(1000000000)
  })).min(1).max(250)
});

export function report(spec) {
  const { invoices } = request.parse(JSON.parse(spec));
  const amounts = new Map();
  for (const { id, cents } of invoices) {
    if (amounts.has(id) && amounts.get(id) !== cents) throw Error("Conflicting invoice values.");
    amounts.set(id, cents);
  }
  return JSON.stringify({
    unique: amounts.size, duplicates: invoices.length - amounts.size,
    totalCents: [...amounts.values()].reduce((total, cents) => total + cents, 0)
  });
}

// The poster checks the fixture independently of the worker implementation.
export function checkReport(spec, result) {
  return spec === sampleSpec && result === '{"unique":2,"duplicates":1,"totalCents":1999}';
}
