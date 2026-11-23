import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: vi.fn() };
});
const mockClaimTurn = vi.fn();
const mockUpsertTurnStatus = vi.fn();
vi.mock("@/server/coach/turn-status", () => ({
  upsertTurnStatus: (...args: unknown[]) => mockUpsertTurnStatus(...args),
  claimTurn: (...args: unknown[]) => mockClaimTurn(...args),
}));

const mockAuth = vi.fn();
vi.mock("@/server/auth", () => ({ auth: () => mockAuth() }));

const mockRunCoach = vi.fn();
vi.mock("@/server/coach/runner", () => ({
  runCoach: (...args: unknown[]) => mockRunCoach(...args),
}));

import { POST } from "../route";

describe("POST /api/coach/chat", () => {
  beforeEach(() => {
    mockAuth.mockReset();
    mockRunCoach.mockReset();
    mockClaimTurn.mockReset().mockResolvedValue(true);
    mockUpsertTurnStatus.mockReset().mockResolvedValue(undefined);
  });

  it("returns 401 if not authenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const req = new Request("http://test/api/coach/chat", {
      method: "POST",
      body: JSON.stringify({ message: "hello" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("returns 400 if message is missing", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    const req = new Request("http://test/api/coach/chat", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it("returns 400 if message is empty/whitespace", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    const req = new Request("http://test/api/coach/chat", {
      method: "POST",
      body: JSON.stringify({ message: "   " }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it("streams SSE events for valid request", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });

    async function* fakeEvents() {
      yield { type: "text-delta" as const, delta: "hello" };
      yield { type: "done" as const, message_id: "m1" };
    }
    mockRunCoach.mockReturnValue(fakeEvents());

    const req = new Request("http://test/api/coach/chat", {
      method: "POST",
      body: JSON.stringify({ message: "How am I doing?" }),
    });
    const res = await POST(req);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");

    const text = await res.text();
    expect(text).toContain("event: text-delta\ndata: ");
    expect(text).toContain(JSON.stringify({ type: "text-delta", delta: "hello" }));
    expect(text).toContain("event: done\ndata: ");
    expect(text).toContain(JSON.stringify({ type: "done", message_id: "m1" }));
  });

  it("claims the turn with the message's request id and doesn't mark it running twice", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockRunCoach.mockReturnValue(
      (async function* () {
        yield { type: "done" as const, message_id: "m1" };
      })()
    );
    const req = new Request("http://test/api/coach/chat", {
      method: "POST",
      body: JSON.stringify({ message: "Hi", plan_id: "p1", request_id: "r1" }),
    });
    const res = await POST(req);
    await res.text();

    expect(mockClaimTurn).toHaveBeenCalledWith("u1", "p1", "r1");
    expect(mockUpsertTurnStatus).not.toHaveBeenCalledWith("u1", "p1", "running", null);
    expect(mockUpsertTurnStatus).toHaveBeenCalledWith("u1", "p1", "done", null);
  });

  it("refuses the message when the turn can't be claimed", async () => {
    // A reply is still running, or this is a re-send of a message already taken.
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockClaimTurn.mockResolvedValue(false);
    const req = new Request("http://test/api/coach/chat", {
      method: "POST",
      body: JSON.stringify({ message: "Are you there?", plan_id: "p1", request_id: "r1" }),
    });
    const res = await POST(req);

    expect(res.status).toBe(409);
    expect(mockRunCoach).not.toHaveBeenCalled();
  });

  it("claims without a request id when the app sends none or a malformed one", async () => {
    mockAuth.mockResolvedValue({ user: { id: "u1" } });
    mockRunCoach.mockReturnValue((async function* () {})());
    for (const request_id of [undefined, 42, "x".repeat(65)]) {
      const req = new Request("http://test/api/coach/chat", {
        method: "POST",
        body: JSON.stringify({ message: "Hi", request_id }),
      });
      await POST(req);
    }
    expect(mockClaimTurn.mock.calls).toEqual([
      ["u1", null, null],
      ["u1", null, null],
      ["u1", null, null],
    ]);
  });
});
