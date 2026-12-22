// What remoteProposal.test.ts uses from React and the renderer, loaded together once it has a page.
export { CalProvider, createCal } from "@cal/app-core";
export { act, createElement } from "react";
export { createRoot } from "react-dom/client";
export { ProposalReviewSheet } from "../src/renderer/src/components/mcp/ProposalReviewSheet";
export { AppContext, type AppState } from "../src/renderer/src/lib/app";
export { toasts } from "../src/renderer/src/lib/toast";
export { closeOverlay, openProposal, ui, useUi } from "../src/renderer/src/lib/ui";
