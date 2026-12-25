export { fingerprint, inCollection } from "./collections";
export { compileIntents, recompileProposal } from "./compile";
export { IntentError } from "./errors";
export {
  compileMeetingTaskIntent,
  type MeetingOutcomes,
  type MeetingProposalInput,
  type MeetingProposalPayload,
  meetingFollowUpEventDraft,
  meetingProposals,
  normalizedTitle,
  proposalIdentity,
  readProposalPayload,
} from "./meetings";
export type * from "./types";
