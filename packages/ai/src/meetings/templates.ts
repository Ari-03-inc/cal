import { z } from "zod";

/*
 * What a meeting's notes should cover. A template only steers the headings and what to look
 * for: every one of them is answered in the same fixed schema (./schema.ts).
 */

export interface MeetingTemplate {
  id: string;
  name: string;
  description: string;
  // The headings to write under, in order.
  sections: string[];
  // Extra guidance for the model, in the user's words.
  instructions: string;
  builtIn: boolean;
}

export const DEFAULT_MEETING_TEMPLATE = "general";

export const BUILTIN_MEETING_TEMPLATES: readonly MeetingTemplate[] = [
  {
    id: "general",
    name: "General",
    description: "Any meeting: what was covered and what comes next.",
    sections: ["Key points", "Details"],
    instructions:
      "Group what was said by topic, not in the order it came up. Leave out small talk.",
    builtIn: true,
  },
  {
    id: "one_on_one",
    name: "1:1",
    description: "A regular catch-up between two people.",
    sections: ["Updates", "Feedback", "Growth and support", "Concerns"],
    instructions:
      "Note feedback given in either direction and what each person asked the other for. Keep personal matters short and neutral.",
    builtIn: true,
  },
  {
    id: "standup",
    name: "Standup",
    description: "A short team check-in.",
    sections: ["Done", "In progress", "Blockers"],
    instructions:
      "One short bullet per piece of work, naming who it belongs to when that was said. Put anything someone is waiting for under Blockers.",
    builtIn: true,
  },
  {
    id: "customer_sales",
    name: "Customer call",
    description: "A call with a customer or prospect.",
    sections: ["Background", "Needs and problems", "Objections", "Budget and timeline"],
    instructions:
      "Keep the customer's own wording for their problems. Note prices, dates, competitors and who decides only when they were said.",
    builtIn: true,
  },
  {
    id: "technical_design",
    name: "Technical design",
    description: "A design or architecture discussion.",
    sections: ["Problem", "Options considered", "Chosen approach", "Risks"],
    instructions:
      "Give each option's trade-offs as they were argued. Keep names of systems, APIs and numbers exact.",
    builtIn: true,
  },
];

const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\n\r]*$/);

// A template as the user may save it: long enough for real guidance, short enough to send.
export const meetingTemplateInputSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9_-]{1,64}$/i),
  name: line(80),
  description: z.string().trim().max(300),
  sections: z.array(line(80)).min(1).max(12),
  instructions: z.string().trim().max(4000),
});
export type MeetingTemplateInput = z.infer<typeof meetingTemplateInputSchema>;

/**
 * The templates there are: the built-in ones, with the user's edits over them, then the
 * user's own. `saved` holds both kinds, by id.
 */
export function meetingTemplates(saved: readonly MeetingTemplateInput[]): MeetingTemplate[] {
  const edits = new Map(saved.map((each) => [each.id, each]));
  const builtIn = new Set(BUILTIN_MEETING_TEMPLATES.map(({ id }) => id));
  return [
    ...BUILTIN_MEETING_TEMPLATES.map((each) => ({ ...each, ...edits.get(each.id) })),
    ...saved.filter(({ id }) => !builtIn.has(id)).map((each) => ({ ...each, builtIn: false })),
  ];
}
