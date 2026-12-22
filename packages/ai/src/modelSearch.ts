import { modelKey } from "./modelOptions";
import type { AiConnectionPublic, CatalogModel, ModelRef, ProviderId } from "./types";

export const PROVIDER_NAMES: Record<ProviderId, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  xai: "xAI Grok",
  chatgpt: "ChatGPT",
  claude_agent: "Claude",
};

// The models matching every word of `query`, in their given order. An empty query matches
// them all.
export function searchModels(
  models: readonly CatalogModel[],
  connections: readonly AiConnectionPublic[],
  query: string,
): CatalogModel[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...models];
  const byId = new Map(connections.map((connection) => [connection.id, connection]));
  return models.filter((model) => {
    const connection = byId.get(model.connectionId);
    const text = [
      model.displayName,
      model.modelId,
      PROVIDER_NAMES[model.provider],
      connection?.label,
      connection?.accountLabel,
    ]
      .join("\n")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export type ModelGroup =
  | { kind: "favorites"; models: CatalogModel[] }
  | { kind: "connection"; connection: AiConnectionPublic; models: CatalogModel[] };

// The picker's sections: favorites in the order they were starred, then each connection's
// other models in its catalog's order. Sections with nothing to show are left out.
export function groupModelsForPicker(
  models: readonly CatalogModel[],
  connections: readonly AiConnectionPublic[],
  favorites: readonly ModelRef[],
  query = "",
): ModelGroup[] {
  const found = new Map(
    searchModels(models, connections, query).map((model) => [modelKey(model), model]),
  );
  const starred: CatalogModel[] = [];
  for (const key of new Set(favorites.map(modelKey))) {
    const model = found.get(key);
    // A favorite whose connection is gone has nothing to run on.
    if (!model || !connections.some(({ id }) => id === model.connectionId)) continue;
    starred.push(model);
    found.delete(key);
  }
  const groups: ModelGroup[] = connections.map((connection) => ({
    kind: "connection",
    connection,
    models: [...found.values()]
      .filter((model) => model.connectionId === connection.id)
      .sort((a, b) => a.sortOrder - b.sortOrder),
  }));
  return [{ kind: "favorites" as const, models: starred }, ...groups].filter(
    (group) => group.models.length > 0,
  );
}
