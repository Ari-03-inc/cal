// What went wrong with a call to `window.cal.mcp`, in main's words where it has some.
export const mcpErrorMessage = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  typeof error.message === "string"
    ? error.message
    : "Something went wrong with MCP. Try again.";
