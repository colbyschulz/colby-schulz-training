import { describe, it, expect, vi, beforeEach } from "vitest";

const mockCreate = vi.fn();
vi.mock("@/server/coach/anthropic", () => ({
  getAnthropic: () => ({ messages: { create: mockCreate } }),
  COACH_MODEL: "claude-test",
}));

const mockLoadModelHistory = vi.fn();
const mockAppendSummary = vi.fn();
vi.mock("@/server/coach/messages", () => ({
  loadModelHistory: (...args: unknown[]) => mockLoadModelHistory(...args),
  appendSummary: (...args: unknown[]) => mockAppendSummary(...args),
}));

import { compactionCut, compactConversation, coachSystemBlocks } from "../compaction";
import type { CoachMessage } from "../history";

const text = (t: string) => [{ type: "text" as const, text: t }];
const human = (t: string): CoachMessage => ({ role: "user", content: text(t) });
const reply = (t: string): CoachMessage => ({ role: "assistant", content: text(t) });
const system = (t: string): CoachMessage => ({
  role: "system",
  clear_at: "next_user_message",
  content: text(t),
});

describe("compactionCut", () => {
  it("cuts at the athlete message opening the second-newest exchange", () => {
    const msgs: CoachMessage[] = [
      human("one"),
      system("training"),
      reply("r1"),
      human("two"),
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "get_plan", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "{}" }] },
      reply("r2"),
      human("three"),
      reply("r3"),
    ];
    expect(compactionCut(msgs, 2, 1)).toBe(3);
    expect(compactionCut(msgs, 1, 1)).toBe(7);
  });

  it("returns null when there is nothing older than the kept exchanges", () => {
    expect(compactionCut([human("one"), reply("r1"), human("two"), reply("r2")], 2, 1)).toBeNull();
  });

  it("waits for several exchanges to build up before the kept ones", () => {
    const exchanges = (n: number) =>
      Array.from({ length: n }, (_, i) => [human(`h${i}`), reply(`r${i}`)]).flat();
    // Two kept plus three to summarize by default.
    expect(compactionCut(exchanges(4))).toBeNull();
    expect(compactionCut(exchanges(5))).toBe(6);
  });

  it("returns null when the message before the cut isn't a finished reply", () => {
    // A turn that failed before any reply: two athlete messages in a row.
    expect(
      compactionCut(
        [human("one"), reply("r1"), human("failed"), human("two"), reply("r2"), human("three")],
        2,
        1
      )
    ).toBeNull();
    expect(
      compactionCut(
        [
          human("one"),
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "get_plan", input: {} }] },
          human("two"),
          reply("r2"),
          human("three"),
        ],
        2,
        1
      )
    ).toBeNull();
  });
});

function row(id: string, role: "user" | "assistant" | "system", t: string, extra: object = {}) {
  return { id, role, content: text(t), plan_id: "p1", created_at: new Date(), ...extra };
}

const SUMMARY_BLOCK = { type: "compaction", content: "Summary.", signature: "sig" };
const summaryRow = () => ({
  ...row("s1", "assistant", ""),
  content: [SUMMARY_BLOCK],
  compacted_through: new Date(),
});
/** Exchanges as stored rows: athlete message m{n}, reply m{n+1}. */
function exchanges(firstId: number, count: number) {
  return Array.from({ length: count }, (_, i) => [
    row(`m${firstId + 2 * i}`, "user", `h${i}`),
    row(`m${firstId + 2 * i + 1}`, "assistant", `r${i}`),
  ]).flat();
}

describe("compactConversation", () => {
  let params: Parameters<typeof compactConversation>[0];

  beforeEach(() => {
    params = {
      userId: "u1",
      planId: "p1",
      system: coachSystemBlocks(),
      tools: [],
      deadline: Date.now() + 200_000,
    };
    mockCreate.mockReset().mockResolvedValue({
      stop_reason: "compaction",
      content: [SUMMARY_BLOCK],
      usage: { input_tokens: 0, output_tokens: 0, iterations: [{ type: "compaction" }] },
    });
    // Five exchanges, the first with its turn-scoped training message.
    mockLoadModelHistory.mockReset().mockResolvedValue([
      row("m1", "user", "one"),
      row("m2", "system", "training"),
      row("m3", "assistant", "r1"),
      ...exchanges(4, 4),
    ]);
    mockAppendSummary.mockReset().mockResolvedValue(true);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("summarizes everything before the kept exchanges and saves the summary", async () => {
    await compactConversation(params);

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const [body, options] = mockCreate.mock.calls[0];
    expect(body.model).toBe("claude-test");
    expect(body.system).toEqual(params.system);
    expect(body.thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(body.compaction).toEqual({ type: "summarize", instructions: expect.any(String) });
    // The first three exchanges; the last two are kept.
    expect(body.messages.map((m: CoachMessage) => m.role)).toEqual([
      "user",
      "system",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(options.headers["anthropic-beta"]).toContain("compact-2026-09-04");
    expect(options.maxRetries).toBe(0);
    expect(options.timeout).toBeLessThanOrEqual(200_000);
    expect(mockAppendSummary).toHaveBeenCalledWith({
      userId: "u1",
      planId: "p1",
      content: [SUMMARY_BLOCK],
      lastSummarizedId: "m7",
      basedOnSummaryId: null,
    });
  });

  it("summarizes an earlier summary along with the messages after it", async () => {
    mockLoadModelHistory.mockResolvedValue([summaryRow(), ...exchanges(4, 5)]);
    await compactConversation(params);

    const [body] = mockCreate.mock.calls[0];
    expect(body.messages[0].content).toEqual([SUMMARY_BLOCK]);
    expect(body.messages).toHaveLength(7);
    expect(mockAppendSummary).toHaveBeenCalledWith(
      expect.objectContaining({ lastSummarizedId: "m9", basedOnSummaryId: "s1" })
    );
  });

  it("waits until enough exchanges follow the last summary", async () => {
    mockLoadModelHistory.mockResolvedValue([summaryRow(), ...exchanges(4, 4)]);
    await compactConversation(params);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("doesn't start when too little of the invocation's time is left", async () => {
    await compactConversation({ ...params, deadline: Date.now() + 30_000 });
    expect(mockLoadModelHistory).not.toHaveBeenCalled();
  });

  it("saves nothing when no summary comes back", async () => {
    mockCreate.mockResolvedValue({ stop_reason: "max_tokens", content: [], usage: {} });
    await compactConversation(params);
    expect(mockAppendSummary).not.toHaveBeenCalled();
  });

  it("never throws: a failed summary leaves the conversation whole", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    mockCreate.mockRejectedValue(new Error("400 bound to a different conversation"));
    await expect(compactConversation(params)).resolves.toBeUndefined();
    expect(mockAppendSummary).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      "coach compaction failed",
      { userId: "u1", planId: "p1" },
      expect.any(Error)
    );
    errorLog.mockRestore();
  });
});
