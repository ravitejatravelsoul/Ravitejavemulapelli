import "server-only";
import { z } from "zod";
import { structuredOutputSchema } from "../shared/structured-output-contract.ts";
import { estimateTokens } from "../../context/token-estimate.ts";

/** One definition for actual wire format and its input-budget overhead. */
export function compatibleResponseFormat(provider: string, model: string, responseMode?: string) {
  const configured=(process.env[`AI_OFFICE_${provider.toUpperCase()}_JSON_SCHEMA_MODELS`] ?? "").split(",").map(value=>value.trim());
  return responseMode !== "verdict" && configured.includes(model)
    ? {type:"json_schema" as const,json_schema:{name:"agent_output",strict:false,schema:z.toJSONSchema(structuredOutputSchema)}}
    : {type:"json_object" as const};
}
export function compatibleSchemaInputTokens(provider: string, model: string, responseMode?: string): number {
  if(!["groq","openrouter"].includes(provider))return 0;
  const format=compatibleResponseFormat(provider,model,responseMode);
  return format.type==="json_schema" ? estimateTokens(JSON.stringify(format))+32 : 0;
}


/** Low effort leaves more room for review input without increasing its answer
 * allowance. Unknown models/settings retain the existing conservative reserve. */
export function compatibleReviewReasoningReserve(provider: string, model: string): number {
  return provider === "groq" && ["openai/gpt-oss-20b","openai/gpt-oss-120b"].includes(model)
    && process.env.AI_OFFICE_GROQ_REASONING_EFFORT === "low" ? 2048 : 4096;
}
