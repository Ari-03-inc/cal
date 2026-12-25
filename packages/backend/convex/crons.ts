import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("clear old MCP proposals", { hours: 1 }, internal.mcp.store.cleanupExpired, {});
crons.interval("clear old busy times", { hours: 1 }, internal.mcp.store.pruneBusySlots, {});
crons.interval("clear old OAuth codes and tokens", { hours: 1 }, internal.oauth.store.prune, {});

export default crons;
