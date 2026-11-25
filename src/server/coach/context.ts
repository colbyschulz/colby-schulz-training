import "server-only";

import type { StravaPreload } from "./strava-preload";

type ActivePlanSummary = {
  title: string;
  weeks_left: number | null;
  workout_count: number;
  completed: number;
};

type PlanFileSummary = {
  id: string;
  original_filename: string;
  status: "extracting" | "extracted" | "failed";
  extraction_error: string | null;
};

export const RECENT_TRAINING_OPEN = "<recent_training>";
export const RECENT_TRAINING_CLOSE = "</recent_training>";

/**
 * The per-turn planned-vs-actual block, sent as a turn-scoped system message
 * after the athlete's message (see history.ts). It used to sit inside the
 * context prefix; older stored messages still carry it there.
 */
export function renderRecentTrainingMessage(recentTraining: string): string {
  return `${RECENT_TRAINING_OPEN}\n${recentTraining.trim()}\n${RECENT_TRAINING_CLOSE}`;
}

// The context block is saved inside each athlete message, and the whole
// conversation is sent on every request, so repeating unchanged notes every
// turn piled up copies the model had already seen. Notes are written out in
// full only when they differ from the newest copy still in view; otherwise the
// block says they're unchanged. The notes tools replace the whole text, so the
// current version must always be somewhere the model can read it.
const NOTES_TAGS = {
  general: ["<general_coach_notes>", "</general_coach_notes>"],
  plan: ["<plan_notes>", "</plan_notes>"],
} as const;
const NOTES_UNCHANGED = "unchanged since they were last shown in this conversation.";

function wrapNotes(kind: keyof typeof NOTES_TAGS, notes: string): string {
  const [open, close] = NOTES_TAGS[kind];
  return `${open}\n${notes.trim()}\n${close}`;
}

type HistoryMessage = { role: string; content: unknown };

/**
 * The notes as most recently written out in an athlete message of `messages`
 * (the conversation the model will see), or null when no copy is in view.
 */
export function lastShownNotes(
  messages: readonly HistoryMessage[],
  kind: keyof typeof NOTES_TAGS
): string | null {
  const [open, close] = NOTES_TAGS[kind];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    for (const block of m.content as { type?: string; text?: string }[]) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const start = block.text.indexOf(`${open}\n`);
      if (start < 0) continue;
      const end = block.text.indexOf(`\n${close}`, start);
      if (end < 0) continue;
      return block.text.slice(start + open.length + 1, end);
    }
  }
  return null;
}

/** True when `notes` match the newest copy the model can already see. */
export function notesInView(
  messages: readonly HistoryMessage[],
  kind: keyof typeof NOTES_TAGS,
  notes: string
): boolean {
  const trimmed = notes.trim();
  return trimmed !== "" && lastShownNotes(messages, kind) === trimmed;
}

export function renderContextPrefix(params: {
  today: string;
  units: "mi" | "km";
  activePlan: ActivePlanSummary | null;
  coachNotes: string;
  planCoachNotes?: string;
  fromLabel: string | null;
  /** Free-text detail from the client, e.g. the workout the athlete tapped. */
  fromDetail?: string | null;
  planFile?: PlanFileSummary | null;
  stravaPreload?: StravaPreload | null;
  coldStartBuild?: boolean;
  coldStartPlanId?: string | null;
  /** Set when the previous turn escalated to deep planning. */
  deepPlanning?: boolean;
  /** The general notes, as they are now, are already in view earlier in the conversation. */
  coachNotesShown?: boolean;
  /** The plan notes, as they are now, are already in view earlier in the conversation. */
  planNotesShown?: boolean;
}): string {
  const lines: string[] = [];
  lines.push(`<context>`);
  const dayName = new Date(`${params.today}T12:00:00`).toLocaleDateString("en-US", {
    weekday: "long",
  });
  lines.push(`Today: ${params.today} (${dayName})`);
  lines.push(`User units: ${params.units}`);
  if (params.activePlan && !params.coldStartBuild) {
    const a = params.activePlan;
    const wks = a.weeks_left == null ? "indefinite" : `${a.weeks_left} weeks left`;
    lines.push(
      `Active plan: ${a.title} — ${wks}, ${a.completed} / ${a.workout_count} workout days elapsed`
    );
  }
  if (params.coachNotes.trim()) {
    lines.push(``);
    if (params.coachNotesShown) {
      lines.push(`General coach notes: ${NOTES_UNCHANGED}`);
    } else {
      lines.push(`General coach notes:`);
      lines.push(wrapNotes("general", params.coachNotes));
    }
  }
  if (params.planCoachNotes?.trim()) {
    lines.push(``);
    if (params.planNotesShown) {
      lines.push(`Plan notes (this plan only): ${NOTES_UNCHANGED}`);
    } else {
      lines.push(`Plan notes (this plan only):`);
      lines.push(wrapNotes("plan", params.planCoachNotes));
    }
  }
  if (params.fromLabel) {
    lines.push(``);
    const detail = params.fromDetail?.trim();
    lines.push(
      `User opened coach from: ${params.fromLabel}${detail ? ` — specifically: ${detail}` : ""}`
    );
  }
  if (params.deepPlanning) {
    lines.push(``);
    lines.push(`Deep planning mode: active (carried over from the previous turn).`);
  }
  if (params.planFile) {
    lines.push(``);
    lines.push(`The user wants help with an unprocessed plan file.`);
    lines.push(`File id: ${params.planFile.id}`);
    lines.push(`Filename: ${params.planFile.original_filename}`);
    lines.push(
      `Status: ${params.planFile.status}${params.planFile.extraction_error ? ` (error: ${params.planFile.extraction_error.slice(0, 256)})` : ""}`
    );
    lines.push(`Call \`read_uploaded_file({ plan_file_id })\` to read it and help build a plan.`);
  }
  if (params.coldStartBuild) {
    lines.push(``);
    lines.push(`Cold-start plan build: true`);
    if (params.coldStartPlanId) {
      lines.push(`Plan ID for this build: ${params.coldStartPlanId}`);
      lines.push(`Use this ID for update_workouts, update_plan_notes, and finalize_plan.`);
    }
  }
  if (params.stravaPreload) {
    lines.push(``);
    lines.push(`Strava preload (last 12 weeks + 4/12/52 rollups):`);
    lines.push(
      JSON.stringify(
        {
          athlete_summary: params.stravaPreload.athlete_summary,
          recent_activities_summary: params.stravaPreload.recent_activities_summary,
        },
        null,
        2
      )
    );
    if (params.stravaPreload.minimal) {
      lines.push(``);
      lines.push(`Strava history: minimal`);
    }
  }
  lines.push(`</context>`);
  return lines.join("\n");
}
