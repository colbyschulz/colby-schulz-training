import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SSEEvent } from "../types";
import type { StravaPreload } from "../strava-preload";

// ---------------------------------------------------------------------------
// DB mock
// ---------------------------------------------------------------------------
const mockUserRow = {
  units: { units: "mi" },
  coach_notes: "athlete is strong",
};
const mockPlanRow = {
  id: "plan-1",
  title: "Marathon Base",
  mode: "goal",
  end_date: "2026-12-01",
};
const mockWorkoutCounts = { total: 20, completed: 5 };

// We need to mimic drizzle's chained query builder
function makeSelectChain(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  const methods = ["from", "where", "limit", "select", "orderBy"];
  for (const m of methods) {
    chain[m] = vi.fn(() => chain);
  }
  // .limit() resolves
  (chain.limit as ReturnType<typeof vi.fn>).mockResolvedValue(rows);
  // also allow awaiting the chain itself (for count queries without .limit)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (chain as any).then = (
    onfulfilled?: ((value: unknown) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null
  ) => Promise.resolve(rows).then(onfulfilled ?? undefined, onrejected ?? undefined);
  return chain;
}

let userSelectChain = makeSelectChain([mockUserRow]);
let planSelectChain = makeSelectChain([mockPlanRow]);
let workoutSelectChain = makeSelectChain([mockWorkoutCounts]);
let selectCallCount = 0;

vi.mock("@/server/db", () => ({
  db: {
    select: vi.fn(() => {
      selectCallCount++;
      // Call 1 = user query, Call 2 = plans query, Call 3 = workout counts
      if (selectCallCount === 1) return userSelectChain;
      if (selectCallCount === 2) return planSelectChain;
      return workoutSelectChain;
    }),
  },
}));

vi.mock("@/server/db/schema", () => ({
  users: { id: "id", preferences: "preferences", coach_notes: "coach_notes" },
  plans: {
    id: "id",
    title: "title",
    mode: "mode",
    end_date: "end_date",
    userId: "userId",
    is_active: "is_active",
  },
  workouts: { plan_id: "plan_id", date: "date" },
  messages: {},
}));

// ---------------------------------------------------------------------------
// Messages mock
// ---------------------------------------------------------------------------
const mockAppendMessage = vi.fn();
const mockLoadHistory = vi.fn();

vi.mock("@/server/coach/messages", () => ({
  appendMessage: (...args: unknown[]) => mockAppendMessage(...args),
  loadModelHistory: (...args: unknown[]) => mockLoadHistory(...args),
}));

const mockCompact = vi.fn();
vi.mock("../compaction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../compaction")>()),
  compactConversation: (...args: unknown[]) => mockCompact(...args),
}));

// ---------------------------------------------------------------------------
// Anthropic mock
// ---------------------------------------------------------------------------
const mockStream = vi.fn();

vi.mock("@/server/coach/anthropic", () => ({
  getAnthropic: () => ({
    messages: {
      stream: mockStream,
    },
  }),
  COACH_MODEL: "claude-test",
  COACH_BUILD_MODEL: "claude-test-build",
  COACH_DEEP_MODEL: "claude-test-deep",
  COACH_CHAT_EFFORT: "xhigh",
  COACH_BUILD_EFFORT: "high",
  COACH_DEEP_EFFORT: "xhigh",
  COACH_CHAT_MAX_TOKENS: 32000,
  COACH_BUILD_MAX_TOKENS: 32000,
}));

// ---------------------------------------------------------------------------
// Recent-training mock — the planned-vs-actual block has its own DB queries;
// stub it so the db.select call-order mock above stays simple.
// ---------------------------------------------------------------------------
const mockFetchRecentTraining = vi.fn();
vi.mock("@/server/coach/recent-training", () => ({
  fetchRecentTraining: (...args: unknown[]) => mockFetchRecentTraining(...args),
  renderRecentTraining: () => "Recent training — planned vs actual (stub)",
}));

// ---------------------------------------------------------------------------
// Tools mock — replace HANDLERS with a simple mock
// ---------------------------------------------------------------------------
vi.mock("@/server/coach/tools", () => ({
  getTools: vi.fn().mockReturnValue([]),
  getColdStartTools: vi.fn().mockReturnValue([]),
  HANDLERS: {
    get_active_plan: vi.fn().mockResolvedValue({ id: "plan-1", title: "Marathon Base" }),
    finalize_plan: vi.fn().mockResolvedValue({ ok: true }),
  },
  summarizeToolResult: vi.fn().mockReturnValue("Read active plan"),
}));

// ---------------------------------------------------------------------------
// Helper: collect all events from the async generator
// ---------------------------------------------------------------------------
async function collectEvents(gen: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of gen) {
    events.push(e);
  }
  return events;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("runCoach", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectCallCount = 0;
    userSelectChain = makeSelectChain([mockUserRow]);
    planSelectChain = makeSelectChain([mockPlanRow]);
    workoutSelectChain = makeSelectChain([mockWorkoutCounts]);

    // appendMessage returns an id per role; the assistant's is "msg-asst-1".
    mockAppendMessage.mockReset().mockImplementation(async (_userId: string, role: string) => ({
      id: role === "assistant" ? "msg-asst-1" : `msg-${role}-1`,
    }));

    // loadHistory returns a simple user message
    mockLoadHistory.mockResolvedValue([
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "ctx\n\nHello" }],
        created_at: new Date(),
      },
    ]);
  });

  it("logs an unexpected failure and tells the athlete something safe", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const dbError = new Error('Failed query: select "date" from "workout" params: plan-1');
    mockStream.mockImplementation(() => {
      throw dbError;
    });

    const { runCoach } = await import("../runner");
    const { COACH_FAILED_MESSAGE } = await import("../errors");
    const events = await collectEvents(
      runCoach({ userId: "u1", message: "Hi coach", today: "2026-04-26" })
    );

    expect(events.at(-1)).toEqual({ type: "error", error: COACH_FAILED_MESSAGE });
    expect(errorLog).toHaveBeenCalledWith(
      "coach turn failed",
      expect.objectContaining({ userId: "u1" }),
      dbError
    );
    errorLog.mockRestore();
  });

  it("says the coach is busy when the model provider is overloaded", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    mockStream.mockImplementation(() => {
      throw Object.assign(new Error("Overloaded"), { status: 529 });
    });

    const { runCoach } = await import("../runner");
    const { COACH_BUSY_MESSAGE } = await import("../errors");
    const events = await collectEvents(
      runCoach({ userId: "u1", message: "Hi coach", today: "2026-04-26" })
    );

    expect(events.at(-1)).toEqual({ type: "error", error: COACH_BUSY_MESSAGE });
    errorLog.mockRestore();
  });

  it("emits text-delta, done; calls appendMessage for user and assistant", async () => {
    // Single turn: text only, no tools
    const streamEvents = [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello!" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "end_turn",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" },
    ] as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];

    const fakeStream = {
      [Symbol.asyncIterator]: async function* () {
        for (const e of streamEvents) yield e;
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Hello!" }],
      }),
    };
    mockStream.mockReturnValue(fakeStream);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const { runCoach } = await import("../runner");
    const events = await collectEvents(
      runCoach({ userId: "u1", message: "Hi coach", fromRoute: "/today", today: "2026-04-26" })
    );

    // One timing line for the turn, saying how long before anything showed.
    const turnLine = logSpy.mock.calls
      .map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
      .find((entry) => entry?.evt === "coach_turn");
    logSpy.mockRestore();
    expect(turnLine).toMatchObject({ outcome: "done", route: "chat", calls: 1, cold_start: false });
    expect(typeof turnLine.duration_ms).toBe("number");
    expect(typeof turnLine.first_output_ms).toBe("number");

    // Verify SSE event order
    expect(events[0]).toMatchObject({ type: "text-delta", delta: "Hello!" });
    expect(events[events.length - 1]).toMatchObject({ type: "done", message_id: "msg-asst-1" });

    // appendMessage called for the user message, its recent training, and the reply
    expect(mockAppendMessage.mock.calls.map((c) => c[1])).toEqual(["user", "system", "assistant"]);

    // Chat route: chat model, adaptive thinking, explicit effort, 5-minute cache on system.
    const params = mockStream.mock.calls[0][0] as {
      model: string;
      thinking: { type: string };
      output_config?: { effort?: string };
      system: { cache_control?: { type: string; ttl?: string } }[];
    };
    expect(params.model).toBe("claude-test");
    expect(params.thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(mockStream.mock.calls[0][1]).toEqual({
      headers: {
        "anthropic-beta":
          "thinking-display-updates-2026-08-18,mid-conversation-system-clear-at-2026-08-21,compact-2026-09-04",
      },
    });
    expect(params.output_config).toEqual({ effort: "xhigh" });
    expect(params.system[0].cache_control).toEqual({ type: "ephemeral" });

    // The planned-vs-actual block goes in a turn-scoped system message after
    // the athlete's message, not in the message itself.
    expect(mockFetchRecentTraining).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", planId: "plan-1", today: "2026-04-26" })
    );
    const userText = (mockAppendMessage.mock.calls[0][2] as { text: string }[])[0].text;
    expect(userText).not.toContain("<recent_training>");
    expect(mockAppendMessage.mock.calls[1][2]).toEqual([
      {
        type: "text",
        text: "<recent_training>\nRecent training — planned vs actual (stub)\n</recent_training>",
      },
    ]);
  });

  function replyStream(usage: Record<string, number>) {
    return {
      [Symbol.asyncIterator]: async function* () {
        yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } };
        yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } };
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Hi" }],
        usage,
      }),
    };
  }

  it("summarizes older history after the reply once the conversation is large", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockStream.mockReturnValue(
      replyStream({ input_tokens: 2_000, cache_read_input_tokens: 85_000, output_tokens: 1_000 })
    );
    const order: string[] = [];
    mockCompact.mockImplementation(async () => {
      order.push("compact");
    });

    const { runCoach } = await import("../runner");
    for await (const e of runCoach({ userId: "u1", message: "Hi", planId: "plan-1", today: "2026-04-26" })) {
      order.push(e.type);
    }

    expect(order.slice(-2)).toEqual(["done", "compact"]);
    expect(mockCompact).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "u1",
        planId: "plan-1",
        tools: [],
        deadline: expect.any(Number),
      })
    );
    // Logged before the summary starts, so the turn's timing excludes it.
    expect(
      logSpy.mock.calls.some(([line]) => typeof line === "string" && line.includes('"coach_turn"'))
    ).toBe(true);
    logSpy.mockRestore();
  });

  it("leaves a small conversation whole", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockStream.mockReturnValue(replyStream({ input_tokens: 2_000, cache_read_input_tokens: 20_000 }));
    const { runCoach } = await import("../runner");
    await collectEvents(runCoach({ userId: "u1", message: "Hi", today: "2026-04-26" }));
    logSpy.mockRestore();
    expect(mockCompact).not.toHaveBeenCalled();
  });

  it("writes notes out only when they differ from the newest copy in view", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runCoach } = await import("../runner");

    // No copy in view yet: written out in full.
    mockStream.mockReturnValue(replyStream({}));
    await collectEvents(runCoach({ userId: "u1", message: "Hi", today: "2026-04-26" }));
    const first = (mockAppendMessage.mock.calls[0][2] as { text: string }[])[0].text;
    expect(first).toContain("<general_coach_notes>\nathlete is strong\n</general_coach_notes>");

    // The same notes already in view: not repeated.
    selectCallCount = 0;
    mockAppendMessage.mockClear();
    mockLoadHistory.mockResolvedValue([
      { id: "m1", role: "user", content: [{ type: "text", text: first }], created_at: new Date() },
      { id: "m2", role: "assistant", content: [{ type: "text", text: "Hi" }], created_at: new Date() },
    ]);
    mockStream.mockReturnValue(replyStream({}));
    await collectEvents(runCoach({ userId: "u1", message: "Again", today: "2026-04-26" }));
    const second = (mockAppendMessage.mock.calls[0][2] as { text: string }[])[0].text;
    logSpy.mockRestore();
    expect(second).toContain("General coach notes: unchanged");
    expect(second).not.toContain("athlete is strong");
  });

  it("uses the build model with high effort on cold-start builds and skips recent training", async () => {
    const streamEvents = [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Q?" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "end_turn",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" },
    ] as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];
    mockStream.mockReturnValue({
      [Symbol.asyncIterator]: async function* () {
        for (const e of streamEvents) yield e;
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Q?" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    });

    const { runCoach } = await import("../runner");
    await collectEvents(
      runCoach({ userId: "u1", message: "build", today: "2026-04-26", coldStartBuild: true })
    );

    const params = mockStream.mock.calls[0][0] as {
      model: string;
      output_config?: { effort?: string };
      max_tokens: number;
      system: { cache_control?: unknown }[];
    };
    expect(params.model).toBe("claude-test-build");
    expect(params.output_config).toEqual({ effort: "high" });
    expect(params.max_tokens).toBe(32000);
    // A build call can write for minutes, so its entries outlast five minutes.
    expect(params.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(mockFetchRecentTraining).not.toHaveBeenCalled();
  });

  it("switches to the deep model for the rest of the turn after request_deep_planning", async () => {
    const turn1 = [
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "tu-deep",
          name: "request_deep_planning",
          input: {},
        },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "tool_use",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 10 },
      },
      { type: "message_stop" },
    ] as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];
    const turn2 = [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Plan." } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "end_turn",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" },
    ] as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];

    mockStream
      .mockReturnValueOnce({
        [Symbol.asyncIterator]: async function* () {
          for (const e of turn1) yield e;
        },
        finalMessage: vi.fn().mockResolvedValue({
          id: "msg-1",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu-deep",
              name: "request_deep_planning",
              input: { reason: "x" },
            },
          ],
        }),
      })
      .mockReturnValueOnce({
        [Symbol.asyncIterator]: async function* () {
          for (const e of turn2) yield e;
        },
        finalMessage: vi.fn().mockResolvedValue({
          id: "msg-2",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Plan." }],
        }),
      });
    mockAppendMessage
      .mockResolvedValueOnce({ id: "msg-user-1" })
      .mockResolvedValueOnce({ id: "msg-asst-1" });

    const { HANDLERS } = await import("@/server/coach/tools");
    (HANDLERS as Record<string, unknown>).request_deep_planning = vi
      .fn()
      .mockResolvedValue({ ok: true });

    const { runCoach } = await import("../runner");
    const events = await collectEvents(
      runCoach({ userId: "u1", message: "rebuild weeks 6-12", today: "2026-04-26" })
    );

    expect(events.map((e) => e.type)).toContain("tool-use");
    expect(mockStream).toHaveBeenCalledTimes(2);
    expect((mockStream.mock.calls[0][0] as { model: string }).model).toBe("claude-test");
    expect((mockStream.mock.calls[1][0] as { model: string }).model).toBe("claude-test-deep");
  });

  it("calls tool handler with correct userId and emits tool-use / tool-result events", async () => {
    // Turn 1: tool_use; Turn 2: text + end_turn
    const turn1StreamEvents = [
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "tu-1", name: "get_active_plan", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: "{}" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "tool_use",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 10 },
      },
      { type: "message_stop" },
    ] as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];

    const turn2StreamEvents = [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Plan found." } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "end_turn",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" },
    ] as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];

    const fakeStream1 = {
      [Symbol.asyncIterator]: async function* () {
        for (const e of turn1StreamEvents) yield e;
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api-1",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tu-1", name: "get_active_plan", input: {} }],
      }),
    };

    const fakeStream2 = {
      [Symbol.asyncIterator]: async function* () {
        for (const e of turn2StreamEvents) yield e;
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api-2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Plan found." }],
      }),
    };

    mockStream.mockReturnValueOnce(fakeStream1).mockReturnValueOnce(fakeStream2);

    // Need a second appendMessage for this test too
    mockAppendMessage
      .mockResolvedValueOnce({ id: "msg-user-1" })
      .mockResolvedValueOnce({ id: "msg-asst-1" });

    const { runCoach } = await import("../runner");
    const events = await collectEvents(
      runCoach({ userId: "u1", message: "What's my plan?", today: "2026-04-26" })
    );

    const types = events.map((e) => e.type);
    expect(types).toContain("tool-use");
    expect(types).toContain("tool-result");
    expect(types).toContain("text-delta");
    expect(types[types.length - 1]).toBe("done");

    // Verify tool handler was called with userId
    const { HANDLERS } = await import("@/server/coach/tools");
    expect(HANDLERS.get_active_plan).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "u1" })
    );
  });

  it("announces a tool as soon as it starts, and streams progress notes", async () => {
    const streamEvents = [
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Checking your plan first." },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "thinking_delta",
          thinking: "This part of the response was interrupted before it finished.",
        },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "tu-9", name: "get_active_plan", input: {} },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: "{}" },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "tool_use",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 10 },
      },
    ] as unknown as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];

    mockStream
      .mockReturnValueOnce({
        [Symbol.asyncIterator]: async function* () {
          for (const e of streamEvents) yield e;
        },
        finalMessage: vi.fn().mockResolvedValue({
          id: "msg-api-1",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu-9", name: "get_active_plan", input: {} }],
        }),
      })
      .mockReturnValueOnce({
        [Symbol.asyncIterator]: async function* () {
          yield {
            type: "message_delta",
            delta: {
              stop_reason: "end_turn",
              stop_sequence: null,
              container: null,
              stop_details: null,
            },
            usage: { output_tokens: 1 },
          };
        },
        finalMessage: vi.fn().mockResolvedValue({
          id: "msg-api-2",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Done." }],
        }),
      });
    mockAppendMessage
      .mockResolvedValueOnce({ id: "msg-user-1" })
      .mockResolvedValueOnce({ id: "msg-asst-1" });

    const { runCoach } = await import("../runner");
    const events = await collectEvents(
      runCoach({ userId: "u1", message: "Plan?", today: "2026-04-26" })
    );

    const notes = events.filter((e) => e.type === "progress-delta");
    expect(notes).toEqual([{ type: "progress-delta", delta: "Checking your plan first." }]);

    const start = events.findIndex((e) => e.type === "tool-start");
    const use = events.findIndex((e) => e.type === "tool-use");
    const result = events.findIndex((e) => e.type === "tool-result");
    expect(events[start]).toEqual({ type: "tool-start", id: "tu-9", name: "get_active_plan" });
    expect(start).toBeLessThan(use);
    expect(use).toBeLessThan(result);
    expect(events[result]).toMatchObject({ id: "tu-9" });
  });

  it("stores and replays a turn's blocks exactly as the API returned them", async () => {
    // Thinking blocks are checked against everything before them, so fields
    // like a text block's citations or a tool call's caller must survive.
    const toolTurn = [
      { type: "thinking", thinking: "", signature: "sig-1" },
      {
        type: "server_tool_use",
        id: "srvtoolu_1",
        name: "web_search",
        input: { query: "taper" },
        caller: { type: "direct" },
      },
      { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
      {
        type: "text",
        text: "Two weeks is typical.",
        citations: [{ type: "web_search_result_location", url: "https://x.test", cited_text: "two weeks" }],
      },
      { type: "thinking", thinking: "", signature: "sig-2" },
      {
        type: "tool_use",
        id: "tu-9",
        name: "get_active_plan",
        input: {},
        caller: { type: "direct" },
      },
    ];
    const done = (content: unknown[]) => ({
      [Symbol.asyncIterator]: async function* () {
        yield {
          type: "message_delta",
          delta: { stop_reason: content === toolTurn ? "tool_use" : "end_turn" },
          usage: { output_tokens: 1 },
        };
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api",
        stop_reason: content === toolTurn ? "tool_use" : "end_turn",
        content,
      }),
    });
    const finalTurn = [{ type: "text", text: "Done.", citations: null }];
    mockStream.mockReturnValueOnce(done(toolTurn)).mockReturnValueOnce(done(finalTurn));
    mockAppendMessage.mockReset().mockResolvedValue({ id: "msg-x" });

    const { runCoach } = await import("../runner");
    await collectEvents(runCoach({ userId: "u1", message: "Taper?", today: "2026-04-26" }));

    const stored = mockAppendMessage.mock.calls.filter(([, role]) => role === "assistant");
    expect(stored.map(([, , content]) => content)).toEqual([toolTurn, finalTurn]);

    // The tool results clear the first training copy, so a fresh one follows them.
    expect(mockAppendMessage.mock.calls.map(([, role]) => role)).toEqual([
      "user",
      "system",
      "assistant",
      "user",
      "system",
      "assistant",
    ]);
    const second = mockStream.mock.calls[1][0] as { messages: { role: string; content: unknown }[] };
    expect(second.messages.at(-1)).toMatchObject({ role: "system", clear_at: "next_user_message" });

    // The second request carries the tool turn unchanged. (The cache
    // breakpoint sits on the tool results, before the training copy.)
    const replayed = second.messages.find((m) => m.role === "assistant");
    expect(replayed?.content).toEqual(toolTurn);
  });

  describe("plans paused at a check-in", () => {
    const history = (week: number, total: number) => [
      {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "build" }],
        created_at: new Date(),
      },
      {
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu-w",
            name: "update_workouts",
            input: { plan_id: "plan-1", week_number: week, total_weeks: total, operations: [] },
          },
        ],
        created_at: new Date(),
      },
      {
        id: "u2",
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu-w", content: "{}" }],
        created_at: new Date(),
      },
      {
        id: "u3",
        role: "user",
        content: [{ type: "text", text: "Looks good" }],
        created_at: new Date(),
      },
    ];

    const endTurnStream = (text = "Here's the first 12 weeks.") => ({
      [Symbol.asyncIterator]: async function* () {
        yield {
          type: "message_delta",
          delta: {
            stop_reason: "end_turn",
            stop_sequence: null,
            container: null,
            stop_details: null,
          },
          usage: { output_tokens: 1 },
        };
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api",
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      }),
    });

    async function run(firstWorkout: string | null = "2026-11-09") {
      mockAppendMessage.mockResolvedValue({ id: "msg-any" });
      workoutSelectChain = makeSelectChain([{ first: firstWorkout, total: 84, completed: 0 }]);
      const { runCoach } = await import("../runner");
      const { HANDLERS, getColdStartTools } = await import("@/server/coach/tools");
      const events = await collectEvents(
        runCoach({
          userId: "u1",
          message: "Looks good",
          planId: "plan-1",
          today: "2026-11-04",
          coldStartBuild: true,
        })
      );
      return { events, HANDLERS, getColdStartTools };
    }

    it("doesn't finalize when weeks remain, and lets the coach re-read what it wrote", async () => {
      mockLoadHistory.mockResolvedValue(history(12, 19));
      mockStream.mockReturnValue(endTurnStream());
      const { events, HANDLERS, getColdStartTools } = await run();

      expect(HANDLERS.finalize_plan).not.toHaveBeenCalled();
      expect(events.map((e) => e.type)).not.toContain("plan-finalized");
      expect(getColdStartTools).toHaveBeenCalledWith("plan-1", { canReadPlan: true });
    });

    it("still finalizes once the last week is written", async () => {
      mockLoadHistory.mockResolvedValue(history(19, 19));
      mockStream.mockReturnValue(endTurnStream("All done."));
      const { events, HANDLERS } = await run();

      expect(HANDLERS.finalize_plan).toHaveBeenCalledTimes(1);
      expect(HANDLERS.finalize_plan).toHaveBeenCalledWith(
        { plan_id: "plan-1", start_date: "2026-11-09" },
        expect.objectContaining({ userId: "u1" })
      );
      expect(events.map((e) => e.type)).toContain("plan-finalized");
    });

    it("ends a clarifying-question turn cleanly while the plan has no workouts", async () => {
      mockLoadHistory.mockResolvedValue([]);
      mockStream.mockReturnValue(endTurnStream("How should running fit around your riding?"));
      const { events, HANDLERS } = await run(null);

      expect(HANDLERS.finalize_plan).not.toHaveBeenCalled();
      expect(events.map((e) => e.type)).not.toContain("error");
      expect(events.at(-1)).toMatchObject({ type: "done" });
    });

    it("refuses the coach's own finalize call while weeks remain", async () => {
      mockLoadHistory.mockResolvedValue(history(12, 19));
      const finalizeCall = {
        type: "tool_use",
        id: "tu-f",
        name: "finalize_plan",
        input: { plan_id: "plan-1" },
      };
      mockStream
        .mockReturnValueOnce({
          [Symbol.asyncIterator]: async function* () {
            yield { type: "content_block_start", index: 0, content_block: finalizeCall };
            yield {
              type: "message_delta",
              delta: {
                stop_reason: "tool_use",
                stop_sequence: null,
                container: null,
                stop_details: null,
              },
              usage: { output_tokens: 1 },
            };
          },
          finalMessage: vi
            .fn()
            .mockResolvedValue({ id: "m", stop_reason: "tool_use", content: [finalizeCall] }),
        })
        .mockReturnValueOnce(endTurnStream());
      const { events, HANDLERS } = await run();

      expect(HANDLERS.finalize_plan).not.toHaveBeenCalled();
      expect(events.map((e) => e.type)).not.toContain("plan-finalized");
      // No tool-use event: that's what the client treats as a finished plan.
      expect(events.some((e) => e.type === "tool-use")).toBe(false);
      const toolResults = mockAppendMessage.mock.calls
        .map((c) => c[2] as { type: string; is_error?: boolean }[])
        .flat()
        .filter((b) => b.type === "tool_result");
      expect(toolResults).toEqual([
        expect.objectContaining({ tool_use_id: "tu-f", is_error: true }),
      ]);
    });
  });

  it("passes stravaPreload and coldStartBuild to renderContextPrefix", async () => {
    const preload: StravaPreload = {
      athlete_summary: {
        four_week: {
          count: 0,
          total_distance_meters: 0,
          total_moving_time_seconds: 0,
          by_type: {},
        },
        twelve_week: {
          count: 0,
          total_distance_meters: 0,
          total_moving_time_seconds: 0,
          by_type: {},
        },
        fifty_two_week: {
          count: 0,
          total_distance_meters: 0,
          total_moving_time_seconds: 0,
          by_type: {},
        },
      },
      recent_activities_summary: {
        count: 0,
        total_distance_meters: 0,
        total_moving_time_seconds: 0,
      },
      minimal: true,
    };

    const streamEvents = [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello!" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: {
          stop_reason: "end_turn",
          stop_sequence: null,
          container: null,
          stop_details: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: "message_stop" },
    ] as import("@anthropic-ai/sdk/resources/messages").RawMessageStreamEvent[];

    const fakeStream = {
      [Symbol.asyncIterator]: async function* () {
        for (const e of streamEvents) yield e;
      },
      finalMessage: vi.fn().mockResolvedValue({
        id: "msg-api",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Hello!" }],
      }),
    };
    mockStream.mockReturnValue(fakeStream);

    const { runCoach } = await import("../runner");
    const gen = runCoach({
      userId: "u1",
      message: "hi",
      today: "2026-04-27",
      stravaPreload: preload,
      coldStartBuild: true,
    });
    // Drain the generator (mocks short-circuit the Anthropic call).
    for await (const _ of gen) {
      /* drain */
    }

    // The first appendMessage call (role="user") should contain a context prefix
    // that includes both new sections.
    const firstUserCall = (
      mockAppendMessage as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls.find((c) => c[1] === "user");
    const content = firstUserCall?.[2] as { type: string; text: string }[];
    const text = content[0]?.text ?? "";
    expect(text).toContain("Cold-start plan build: true");
    expect(text).toContain("Strava history: minimal");
  });
});
