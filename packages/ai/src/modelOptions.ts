import type { AiConnectionPublic, AiRole, AiState, CatalogModel, ModelRef } from "./types";

// A string that is the same for the same model on the same connection.
export const modelKey = (ref: ModelRef) => JSON.stringify([ref.connectionId, ref.modelId]);

export const sameModelRef = (a: ModelRef, b: ModelRef) =>
  a.connectionId === b.connectionId && a.modelId === b.modelId;

// `effort` if the model takes it, otherwise undefined: leave the setting out.
export const normalizeEffort = (model: CatalogModel, effort: string | undefined) =>
  effort !== undefined && model.capabilities.effortLevels.includes(effort) ? effort : undefined;

export interface ModelSelection {
  model: CatalogModel;
  effort?: string;
}

// An "error" connection may work again (credit added, say), so it isn't ruled out.
const usable = (connection: AiConnectionPublic) =>
  connection.status === "ready" || connection.status === "error";

/**
 * The model and effort for a request, or undefined when the user has to choose one.
 * `override` is this request's own choice, so it is never swapped for another model. A
 * role's default that is gone from its connection's list falls back to another model on
 * that same connection, never to one that bills a different account; if that connection is
 * gone, there is no model. A role without a default takes the first favorite, then the first
 * model, but only while there is a single connection and so no doubt about who pays.
 */
export function resolveModelSelection(
  state: Pick<AiState, "connections" | "models" | "preferences">,
  role: AiRole,
  override: { model?: ModelRef; effort?: string } = {},
): ModelSelection | undefined {
  const { defaults, favorites } = state.preferences;
  const models = state.connections
    .filter(usable)
    .flatMap(({ id }) =>
      state.models
        .filter((model) => model.connectionId === id)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    );
  const find = (ref: ModelRef) => models.find((model) => sameModelRef(model, ref));
  const first = (list: readonly CatalogModel[]) => list.find((model) => !model.deprecated);
  const select = (model: CatalogModel | undefined, effort?: string) => {
    if (!model) return undefined;
    const level = normalizeEffort(model, override.effort ?? effort);
    return { model, ...(level !== undefined && { effort: level }) };
  };

  const chosen = defaults[role];
  if (override.model) {
    const same = chosen && sameModelRef(chosen.model, override.model);
    return select(find(override.model), same ? chosen.effort : undefined);
  }
  if (chosen) {
    const { connectionId } = chosen.model;
    const model = find(chosen.model);
    if (model) return select(model, chosen.effort);
    return select(first(models.filter((each) => each.connectionId === connectionId)));
  }
  if (state.connections.length !== 1) return undefined;
  const favorite = favorites.map(find).find((model) => model !== undefined);
  return select(favorite ?? first(models));
}

// What settings show for a role, in step with what `resolveModelSelection` would run.
export type RoleChoice =
  // The user's own choice. `model` is missing while its connection's list is.
  | { kind: "saved"; ref: ModelRef; model?: CatalogModel; effort?: string }
  // The saved model is gone from its account's list, so another one of that account runs.
  // `ref` and `model` are the one that runs; the saved choice stays, in case it comes back.
  | { kind: "fallback"; ref: ModelRef; model: CatalogModel; effort?: string }
  // Nothing saved, and a single account to run on: what Cal takes from it.
  | { kind: "auto"; ref: ModelRef; model: CatalogModel; effort?: string }
  // The chosen model's account is gone or signed out. Nothing takes its place.
  | { kind: "disconnected"; ref: ModelRef }
  // Several accounts and no choice between them.
  | { kind: "undecided" }
  // No account, or the only one has no model to offer right now.
  | { kind: "unavailable" };

export function roleChoice(
  state: Pick<AiState, "connections" | "models" | "preferences">,
  role: AiRole,
): RoleChoice {
  const saved = state.preferences.defaults[role];
  const runs = resolveModelSelection(state, role);
  if (saved) {
    const { model: ref, effort } = saved;
    const owner = state.connections.find(({ id }) => id === ref.connectionId);
    if (!owner || !usable(owner)) return { kind: "disconnected", ref };
    if (runs && !sameModelRef(runs.model, ref))
      return { kind: "fallback", ref: runs.model, ...runs };
    return { kind: "saved", ref, model: runs?.model, effort };
  }
  if (state.connections.length > 1) return { kind: "undecided" };
  return runs ? { kind: "auto", ref: runs.model, ...runs } : { kind: "unavailable" };
}
