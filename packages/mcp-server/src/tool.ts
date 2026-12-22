import type { McpScope } from "@cal/intents";
import { z } from "zod";
import type { Session } from "./dispatch";
import { ToolError } from "./errors";
import type { JsonObject } from "./protocol";
import { problemsOf } from "./schemas";
import type { CalMcpBackend } from "./types";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  // Whether it reaches beyond Cal's own records.
  openWorldHint: boolean;
}

export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export interface Tool {
  name: string;
  scopes: readonly McpScope[];
  // The page that shows its results, for hosts that can.
  uiResource?: string;
  available(backend: CalMcpBackend): boolean;
  // As `tools/list` gives it.
  definition: JsonObject;
  // Checks `args`, then runs. The caller has checked `available` and `scopes`.
  call(args: unknown, session: Session): Promise<object>;
}

export function defineTool<S extends z.ZodType>(spec: {
  name: string;
  title: string;
  description: string;
  scopes: readonly McpScope[];
  annotations: ToolAnnotations;
  uiResource?: string;
  available?: (backend: CalMcpBackend) => boolean;
  input: S;
  run(args: z.output<S>, session: Session): Promise<object>;
}): Tool {
  const { name, title, description, scopes, annotations, uiResource, input } = spec;
  return {
    name,
    scopes,
    uiResource,
    available: spec.available ?? (() => true),
    definition: {
      name,
      title,
      description,
      inputSchema: z.toJSONSchema(input, { io: "input" }),
      annotations: { title, ...annotations },
      ...(uiResource && { _meta: { ui: { resourceUri: uiResource } } }),
    },
    async call(args, session) {
      const parsed = input.safeParse(args);
      if (!parsed.success) throw new ToolError("INVALID_INPUT", problemsOf(parsed.error));
      return spec.run(parsed.data, session);
    },
  };
}
