import { describe, it, expect, vi, beforeEach } from "vitest";

const fromChain = {
  where: vi.fn().mockReturnThis(),
  orderBy: vi.fn().mockReturnThis(),
};
const selectChain = { from: vi.fn(() => fromChain) };
const insertChain = {
  values: vi.fn().mockReturnThis(),
  returning: vi.fn(),
};
const deleteChain = { where: vi.fn().mockResolvedValue(undefined) };

vi.mock("@/server/db", () => ({
  db: {
    select: () => selectChain,
    insert: () => insertChain,
    delete: () => deleteChain,
  },
}));
const isNullSpy = vi.hoisted(() => vi.fn());
vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    isNull: (column: unknown) => {
      isNullSpy(column);
      return actual.isNull(column as never);
    },
  };
});
vi.mock("@/server/db/schema", () => ({
  messages: {
    id: "id",
    user_id: "user_id",
    plan_id: "plan_id",
    role: "role",
    content: "content",
    created_at: "created_at",
    compacted_through: "compacted_through",
  },
}));

import {
  loadHistory,
  loadModelHistory,
  appendMessage,
  appendSummary,
  clearMessages,
} from "../messages";

describe("loadHistory", () => {
  beforeEach(() => {
    fromChain.where.mockClear().mockReturnThis();
    fromChain.orderBy.mockClear().mockReturnThis();
  });
  it("returns rows ordered by created_at asc", async () => {
    fromChain.orderBy.mockResolvedValueOnce([{ id: "m1" }, { id: "m2" }]);
    const out = await loadHistory("u1", null);
    expect(out).toEqual([{ id: "m1" }, { id: "m2" }]);
    expect(fromChain.where).toHaveBeenCalled();
    expect(fromChain.orderBy).toHaveBeenCalled();
  });

  it("leaves summary rows out of the chat", async () => {
    isNullSpy.mockClear();
    fromChain.orderBy.mockResolvedValueOnce([]);
    await loadHistory("u1", "p1");
    expect(isNullSpy).toHaveBeenCalledWith("compacted_through");
  });
});

describe("loadModelHistory", () => {
  beforeEach(() => {
    fromChain.where.mockClear().mockReturnThis();
    fromChain.orderBy.mockReset();
  });

  it("starts from the newest summary when the conversation has one", async () => {
    const summary = { id: "s1", compacted_through: new Date() };
    fromChain.orderBy
      .mockReturnValueOnce({ limit: vi.fn().mockResolvedValue([summary]) })
      .mockResolvedValueOnce([{ id: "m5" }, { id: "m6" }]);
    expect(await loadModelHistory("u1", "p1")).toEqual([summary, { id: "m5" }, { id: "m6" }]);
  });

  it("returns every message when there is no summary", async () => {
    fromChain.orderBy
      .mockReturnValueOnce({ limit: vi.fn().mockResolvedValue([]) })
      .mockResolvedValueOnce([{ id: "m1" }, { id: "m2" }]);
    expect(await loadModelHistory("u1", null)).toEqual([{ id: "m1" }, { id: "m2" }]);
  });
});

describe("appendSummary", () => {
  const block = [{ type: "compaction", content: "Summary.", signature: "sig" }] as never;
  beforeEach(() => {
    fromChain.where.mockClear().mockReturnThis();
    fromChain.orderBy.mockReset();
    insertChain.values.mockClear().mockResolvedValue(undefined);
  });

  it("saves the summary as an assistant row covering up to the given message", async () => {
    fromChain.orderBy.mockReturnValueOnce({ limit: vi.fn().mockResolvedValue([{ id: "s1" }]) });
    const saved = await appendSummary({
      userId: "u1",
      planId: "p1",
      content: block,
      lastSummarizedId: "m3",
      basedOnSummaryId: "s1",
    });
    expect(saved).toBe(true);
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "u1",
        plan_id: "p1",
        role: "assistant",
        content: block,
        compacted_through: expect.anything(),
      })
    );
  });

  it("drops a summary when a newer one was saved while it was written", async () => {
    fromChain.orderBy.mockReturnValueOnce({ limit: vi.fn().mockResolvedValue([{ id: "s2" }]) });
    const saved = await appendSummary({
      userId: "u1",
      planId: "p1",
      content: block,
      lastSummarizedId: "m3",
      basedOnSummaryId: "s1",
    });
    expect(saved).toBe(false);
    expect(insertChain.values).not.toHaveBeenCalled();
  });
});

describe("appendMessage", () => {
  beforeEach(() => {
    insertChain.values.mockClear().mockReturnThis();
    insertChain.returning.mockReset();
  });
  it("inserts and returns new row", async () => {
    insertChain.returning.mockResolvedValueOnce([{ id: "m-new" }]);
    const out = await appendMessage("u1", "user", [{ type: "text", text: "hi" }]);
    expect(out.id).toBe("m-new");
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: "u1", role: "user" })
    );
  });
});

describe("clearMessages", () => {
  beforeEach(() => {
    deleteChain.where.mockClear().mockResolvedValue(undefined);
  });
  it("issues DELETE scoped to user", async () => {
    await clearMessages("u1", null);
    expect(deleteChain.where).toHaveBeenCalledOnce();
  });
});
