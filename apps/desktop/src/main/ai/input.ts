import {
  AiError,
  type AiPrivacyPrefs,
  type AiRole,
  type AiRunRequest,
  type ModelRef,
} from "@cal/ai";

/*
 * Checks on what a window sends. TypeScript promises these shapes, but only inside one
 * process. The errors name the field and never quote its value, which could be a key.
 */

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (what: string) => new AiError("provider_error", `Invalid AI request: ${what}.`);

export function checkObject(
  value: unknown,
  what: string,
): asserts value is Record<string, unknown> {
  if (!isObject(value)) throw invalid(what);
}
export function checkText(value: unknown, what: string): asserts value is string {
  if (typeof value !== "string") throw invalid(what);
}
export function checkId(value: unknown, what: string): asserts value is string {
  if (typeof value !== "string" || value === "") throw invalid(what);
}
export function checkFlag(value: unknown, what: string): asserts value is boolean {
  if (typeof value !== "boolean") throw invalid(what);
}
export function checkRole(value: unknown): asserts value is AiRole {
  if (value !== "fast" && value !== "smart") throw invalid("role");
}
export function checkModelRef(value: unknown): asserts value is ModelRef {
  checkObject(value, "model");
  checkId(value.connectionId, "model.connectionId");
  checkId(value.modelId, "model.modelId");
}
export function checkPrivacy(value: unknown): asserts value is Partial<AiPrivacyPrefs> {
  checkObject(value, "privacy");
  for (const flag of ["includeEventTitles", "includeEventNotes", "shareAvailability"])
    if (value[flag] !== undefined) checkFlag(value[flag], flag);
}
export function checkRunRequest(value: unknown): asserts value is AiRunRequest {
  checkObject(value, "request");
  const { requestId, role, system, prompt, model, effort, schema, stream } = value;
  checkId(requestId, "requestId");
  checkRole(role);
  checkText(system, "system");
  checkText(prompt, "prompt");
  if (model !== undefined) checkModelRef(model);
  if (effort !== undefined) checkText(effort, "effort");
  if (stream !== undefined) checkFlag(stream, "stream");
  if (schema !== undefined) {
    checkObject(schema, "schema");
    checkId(schema.name, "schema.name");
    checkObject(schema.schema, "schema.schema");
  }
}
