/** A request that can't be compiled, with a message fit to show whoever made it. */
export class IntentError extends Error {
  override readonly name = "IntentError";
}
