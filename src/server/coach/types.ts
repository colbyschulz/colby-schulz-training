import type { Anthropic } from "@anthropic-ai/sdk";

/** "system" is a turn-scoped system message: sent to the model, never shown in the chat. */
export type Role = "user" | "assistant" | "system";

// Re-shaped subset of Anthropic message content blocks we care about.
export type ContentBlock = Anthropic.ContentBlockParam;

export type StoredMessage = {
  id: string;
  role: Role;
  plan_id: string | null;
  content: ContentBlock[];
  created_at: Date;
  /** Set only on a summary row: the last message it covers (see messages.ts). */
  compacted_through?: Date | null;
};

export type ToolName =
  | "get_active_plan"
  | "list_plans"
  | "get_plan"
  | "create_plan"
  | "update_workouts"
  | "set_active_plan"
  | "archive_plan"
  | "finalize_plan"
  | "get_recent_activities"
  | "get_activity_laps"
  | "update_activity_match"
  | "get_athlete_summary"
  | "update_coach_notes"
  | "update_plan_notes"
  | "read_uploaded_file"
  | "request_deep_planning";

export type ToolContext = {
  userId: string;
  planId?: string | null;
  coldStartBuild?: boolean;
  /** YYYY-MM-DD in the athlete's timezone. Used for default read windows. */
  today?: string;
};

export type ToolHandler<I = unknown, O = unknown> = (input: I, ctx: ToolContext) => Promise<O>;

export type SSEEvent =
  | { type: "text-delta"; delta: string }
  /** A short note from the coach between steps. Notes are optional, so there may be none. */
  | { type: "progress-delta"; delta: string }
  /** A tool call has begun being written. Its details follow in `tool-use`. */
  | { type: "tool-start"; id: string; name: string }
  | { type: "tool-use"; id: string; name: ToolName; input: unknown }
  | { type: "tool-result"; id: string; name: string; result_summary: string }
  | { type: "plan-created"; plan_id: string }
  | { type: "plan-finalized"; plan_id: string }
  | { type: "done"; message_id: string }
  | { type: "error"; error: string };

export type ChatRequestBody = {
  message: string;
  from_route?: string; // e.g. "/today", "/training", "/plans"
  from_label?: string; // e.g. "Threshold — 2026-09-10" when opened from a workout sheet
  plan_file_id?: string;
  plan_id?: string | null;
  /** The app's id for this message, the same on a re-send of it. */
  request_id?: string;
};

export type BuildRequestBody = {
  /**
   * Id for the new plan, chosen by the app so it can find the build again if
   * the connection drops before the server answers. Generated when absent.
   */
  plan_id?: string;
  sport: "run" | "bike";
  goal_type: "race" | "indefinite";
  race_date?: string; // YYYY-MM-DD, required when goal_type === "race"
  race_event?: string; // required when goal_type === "race"
  target_time?: string; // optional
  weekly_mileage?: number; // optional; paired with weekly_mileage_unit
  weekly_mileage_unit?: "mi" | "km";
  context?: string; // optional free-text "Goals & context"
};
