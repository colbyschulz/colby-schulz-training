import "server-only";

// Summarizing older turns. Every request sends the whole conversation, so a
// long-running plan chat grew past 380k tokens, and a message sent after the
// cache had expired paid to write all of it again (about $3 on Opus 5.5)
// before the coach wrote a word. Once a turn leaves the conversation past
// COMPACT_AT_TOKENS, everything before the last KEEP_HUMAN_TURNS exchanges is
// replaced by a summary the API writes (on-demand compaction). The summary is
// stored as its own row; the chat on screen keeps every message.
//
// Opus 5.5 checks each replayed thinking block against what came before it, so
// the summary request sends exactly the messages the conversation already
// sent (same system prompt, tools and history path), and the kept exchanges
// follow the summary unchanged. Turns answered while a summary is being
// written stay valid after it too, which is what lets this run after the
// reply instead of before it.
import type { Anthropic } from "@anthropic-ai/sdk";
import { getAnthropic, COACH_MODEL } from "./anthropic";
import { COACH_SYSTEM_PROMPT } from "./system-prompt";
import {
  CACHE_5M,
  COACH_BETAS,
  THINKING_DISPLAY_UPDATES,
  type CacheControl,
  type CoachMessage,
  isHumanMessage,
  prepareHistory,
  toCoachMessages,
} from "./history";
import { appendSummary, loadModelHistory } from "./messages";
import type { ContentBlock } from "./types";

/** Summarize once a turn leaves the conversation at least this large. */
export const COMPACT_AT_TOKENS = 80_000;
/** The newest exchanges kept word for word after the summary. */
export const KEEP_HUMAN_TURNS = 2;
/**
 * Exchanges that must have built up before the kept ones. When the kept
 * exchanges alone are large, the size check passes after every turn, and this
 * keeps a summary from being paid for each time to absorb a single exchange.
 */
export const MIN_SUMMARIZED_TURNS = 3;
/**
 * The summary shares the turn's 300-second limit. A request cut off by the
 * platform is still billed, so it's only started with at least this much time
 * left, and given no more than what's left.
 */
export const MIN_COMPACTION_WINDOW_MS = 90_000;

const COMPACTION_MAX_TOKENS = 16_000;
// Summarizing doesn't need the depth coaching calls run at.
const COMPACTION_EFFORT = "high";

const COMPACTION_INSTRUCTIONS = `Summarize this conversation between an athlete and their running and cycling coach, so the coach can carry on without the earlier messages.

Keep:
- What the athlete said about their goals and races (names, dates, target times), injuries and niggles, how recent sessions felt, and their preferences and constraints.
- Every change made to the plan, with dates, and why it was made.
- Disagreements and how they were settled, including anything the athlete pushed back on or overruled.
- Decisions still pending, promises the coach made, and the athlete's open questions.
- Specific numbers a later turn may need: paces, splits, race results, weekly volumes.

The coach's general notes and plan notes are shown separately, so don't restate them. Write plain prose, oldest first, with dates. Do not call tools; respond with the summary text only.`;

/** The system prompt as every coach request sends it. */
export function coachSystemBlocks(cache: CacheControl = CACHE_5M): Anthropic.Messages.TextBlockParam[] {
  return [
    {
      type: "text",
      text: COACH_SYSTEM_PROMPT,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cache_control: cache as any,
    },
  ];
}

function humanIndices(messages: CoachMessage[]): number[] {
  return messages.flatMap((m, i) => (isHumanMessage(m) ? [i] : []));
}

/**
 * Where the kept exchanges start: the index of the athlete message that opens
 * the KEEP-th newest exchange. Null when fewer than `minSummarized` exchanges
 * come before it, or when the message before it isn't a finished reply (a
 * failed turn), which the API needs for a clean split.
 */
export function compactionCut(
  messages: CoachMessage[],
  keep = KEEP_HUMAN_TURNS,
  minSummarized = MIN_SUMMARIZED_TURNS
): number | null {
  const humans = humanIndices(messages);
  if (humans.length < keep + Math.max(1, minSummarized)) return null;
  const cut = humans[humans.length - keep];
  const before = messages[cut - 1];
  if (!before || before.role !== "assistant") return null;
  const blocks = Array.isArray(before.content) ? before.content : [];
  if (blocks.some((b) => (b as { type: string }).type === "tool_use")) return null;
  return cut;
}

function firstText(m: CoachMessage | undefined): string | null {
  if (!m || !Array.isArray(m.content)) return null;
  const block = (m.content as { type: string; text?: string }[]).find((b) => b.type === "text");
  return block?.text ?? null;
}

/**
 * Summarizes everything before the newest exchanges and saves the summary.
 * Never throws: on any failure the conversation stays whole and a later turn
 * tries again.
 */
export async function compactConversation(params: {
  userId: string;
  planId: string | null;
  system: Anthropic.Messages.TextBlockParam[];
  tools: Anthropic.Messages.ToolUnion[];
  /** When the platform ends the invocation (epoch ms). */
  deadline: number;
}): Promise<void> {
  const { userId, planId } = params;
  const started = Date.now();
  if (params.deadline - started < MIN_COMPACTION_WINDOW_MS) return;
  try {
    // Read fresh: a turn may have been answered since this one loaded history.
    const rows = await loadModelHistory(userId, planId);
    const basedOnSummaryId = rows[0]?.compacted_through ? rows[0].id : null;
    const stored = toCoachMessages(rows);
    const messages = prepareHistory(stored);

    const cut = compactionCut(messages);
    if (cut == null) return;
    // Loading history took time too.
    if (params.deadline - Date.now() < MIN_COMPACTION_WINDOW_MS) return;

    // The same exchange in stored rows: preparing history never drops an
    // athlete message, so the KEEP-th newest one is the same in both.
    const storedHumans = humanIndices(stored);
    const rowCut = storedHumans[storedHumans.length - KEEP_HUMAN_TURNS];
    const lastSummarized = rows[rowCut - 1];
    if (
      rowCut == null ||
      !lastSummarized ||
      lastSummarized.compacted_through ||
      firstText(stored[rowCut]) !== firstText(messages[cut])
    ) {
      return;
    }

    const client = getAnthropic();
    const response = (await client.messages.create(
      {
        model: COACH_MODEL,
        max_tokens: COMPACTION_MAX_TOKENS,
        system: params.system,
        tools: params.tools,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        thinking: THINKING_DISPLAY_UPDATES as any,
        output_config: { effort: COMPACTION_EFFORT },
        messages: messages.slice(0, cut) as Anthropic.MessageParam[],
        // Not in the SDK's types yet.
        compaction: { type: "summarize", instructions: COMPACTION_INSTRUCTIONS },
      } as Anthropic.MessageCreateParamsNonStreaming,
      {
        headers: { "anthropic-beta": COACH_BETAS.join(",") },
        // Give up before the platform cuts the invocation off, and don't retry:
        // a retry would start the whole summary again with less time left.
        timeout: Math.max(1, params.deadline - Date.now()),
        maxRetries: 0,
      }
    )) as Anthropic.Message;

    const block = (response.content as unknown as { type: string }[]).find(
      (b) => b.type === "compaction"
    );
    const saved =
      response.stop_reason === ("compaction" as Anthropic.Message["stop_reason"]) && block
        ? await appendSummary({
            userId,
            planId,
            content: [block as unknown as ContentBlock],
            lastSummarizedId: lastSummarized.id,
            basedOnSummaryId,
          })
        : false;

    console.log(
      JSON.stringify({
        evt: "coach_compaction",
        plan_id: planId,
        stop_reason: response.stop_reason,
        saved,
        summarized_messages: cut,
        kept_messages: messages.length - cut,
        // The summary call's real token counts are here, not in the top-level fields.
        iterations: (response.usage as unknown as { iterations?: unknown }).iterations ?? null,
        duration_ms: Date.now() - started,
      })
    );
  } catch (err) {
    console.error("coach compaction failed", { userId, planId }, err);
  }
}
