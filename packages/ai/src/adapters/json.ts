// Reading JSON nobody has checked: a field of the wrong type is the same as a missing one.
export type Json = Record<string, unknown>;

export const asObject = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};
export const asList = (value: unknown): Json[] => (Array.isArray(value) ? value.map(asObject) : []);
export const asText = (value: unknown) => (typeof value === "string" ? value : undefined);
export const asNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
export const asFlag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
