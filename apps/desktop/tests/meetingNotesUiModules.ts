// What meetingNotesUi.test.ts uses from React and the renderer, loaded together once it has a page.
export { CalProvider, createCal } from "@cal/app-core";
export { act, createElement } from "react";
export { createRoot } from "react-dom/client";
export { EventPopover } from "../src/renderer/src/components/EventPopover";
export { MeetingNotes } from "../src/renderer/src/components/meetings/MeetingNotes";
export { MeetingsSection } from "../src/renderer/src/components/settings/MeetingsSection";
export { AppContext, type AppState } from "../src/renderer/src/lib/app";
export { closeEditor, openEdit } from "../src/renderer/src/lib/events";
export { highlighted } from "../src/renderer/src/lib/meetingNotes";
export { toasts } from "../src/renderer/src/lib/toast";
export { closeOverlay, openMeetingNotes, ui, useUi } from "../src/renderer/src/lib/ui";
