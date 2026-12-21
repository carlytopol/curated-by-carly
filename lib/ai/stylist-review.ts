import "server-only";
import { getOpenAI, OPENAI_MODEL } from "@/lib/ai/openai";
import type { StylistModelCall } from "@/lib/recommendations/engine/stylist-review";

/** Stylist Review must never hold the morning hostage; the rule-ranked edit is the fallback. */
const STYLIST_TIMEOUT_MS = 35_000;

export const callStylistModel: StylistModelCall = async ({ instructions, input, schema }) => {
  const response = await getOpenAI().responses.create({
    model: OPENAI_MODEL,
    store: false,
    max_output_tokens: 6_000,
    reasoning: { effort: "low" },
    instructions,
    input: [{ role: "user", content: [{ type: "input_text", text: input }] }],
    text: {
      format: {
        type: "json_schema",
        name: "stylist_review",
        strict: true,
        schema: schema as Record<string, unknown>,
      },
    },
  }, { timeout: STYLIST_TIMEOUT_MS, maxRetries: 0 });
  return response.output_text ?? "";
};
