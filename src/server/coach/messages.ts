import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/server/db";
import { messages } from "@/server/db/schema";
import type { ContentBlock, Role, StoredMessage } from "./types";

function planFilter(userId: string, planId: string | null) {
  return planId
    ? and(eq(messages.user_id, userId), eq(messages.plan_id, planId))
    : and(eq(messages.user_id, userId), isNull(messages.plan_id));
}

/** The conversation as the athlete sees it: no turn-scoped system messages or summaries. */
export async function loadHistory(userId: string, planId: string | null): Promise<StoredMessage[]> {
  return db
    .select()
    .from(messages)
    .where(
      and(planFilter(userId, planId), ne(messages.role, "system"), isNull(messages.compacted_through))
    )
    .orderBy(asc(messages.created_at)) as Promise<StoredMessage[]>;
}

/** The newest summary row of a conversation, if it has been compacted. */
export async function latestSummary(
  userId: string,
  planId: string | null
): Promise<StoredMessage | null> {
  const [row] = (await db
    .select()
    .from(messages)
    .where(and(planFilter(userId, planId), isNotNull(messages.compacted_through)))
    .orderBy(desc(messages.created_at))
    .limit(1)) as StoredMessage[];
  return row ?? null;
}

/**
 * The conversation as the model sees it, in stored order: the newest summary
 * (when there is one) followed by every message after the point it covers,
 * system messages included.
 */
export async function loadModelHistory(
  userId: string,
  planId: string | null
): Promise<StoredMessage[]> {
  const summary = await latestSummary(userId, planId);
  const rest = (await db
    .select()
    .from(messages)
    .where(
      and(
        planFilter(userId, planId),
        isNull(messages.compacted_through),
        // Compared in the database: a JS Date drops the microseconds Postgres
        // keeps, which would bring the last summarized message back.
        summary
          ? sql`${messages.created_at} > (select s.compacted_through from message s where s.id = ${summary.id})`
          : undefined
      )
    )
    .orderBy(asc(messages.created_at))) as StoredMessage[];
  return summary ? [summary, ...rest] : rest;
}

export async function appendMessage(
  userId: string,
  role: Role,
  content: ContentBlock[],
  planId: string | null = null
): Promise<StoredMessage> {
  const result = await db
    .insert(messages)
    .values({ user_id: userId, plan_id: planId ?? undefined, role, content })
    .returning();
  if (!result[0]) throw new Error("appendMessage: no row returned");
  return result[0] as StoredMessage;
}

/**
 * Saves a summary of every message up to and including the stored message
 * `lastSummarizedId`, unless a newer summary appeared since `basedOnSummaryId`
 * was read (two summaries written at once): the later one would cover turns
 * that were answered after the earlier one. Returns whether it was saved.
 */
export async function appendSummary(params: {
  userId: string;
  planId: string | null;
  content: ContentBlock[];
  lastSummarizedId: string;
  basedOnSummaryId: string | null;
}): Promise<boolean> {
  const current = await latestSummary(params.userId, params.planId);
  if ((current?.id ?? null) !== params.basedOnSummaryId) return false;
  await db.insert(messages).values({
    user_id: params.userId,
    plan_id: params.planId ?? undefined,
    role: "assistant",
    content: params.content,
    // Copied in the database, keeping the microseconds a JS Date would drop.
    compacted_through: sql`(select m.created_at from message m where m.id = ${params.lastSummarizedId})`,
  });
  return true;
}

export async function clearMessages(userId: string, planId: string | null): Promise<void> {
  await db.delete(messages).where(planFilter(userId, planId));
}
