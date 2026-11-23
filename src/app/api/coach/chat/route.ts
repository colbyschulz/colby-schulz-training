import { NextResponse } from "next/server";
import { runCoach } from "@/server/coach/runner";
import { todayIso } from "@/lib/dates";
import { sseResponse } from "@/lib/sse-server";
import type { ChatRequestBody } from "@/server/coach/types";
import { requireUser } from "@/lib/api-auth";
import { claimTurn } from "@/server/coach/turn-status";

export const maxDuration = 300;

export async function POST(req: Request): Promise<Response> {
  const user = await requireUser();
  if (user instanceof NextResponse) return user;
  let body: ChatRequestBody;
  try {
    body = (await req.json()) as ChatRequestBody;
  } catch {
    return new Response(JSON.stringify({ error: "invalid JSON" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }
  if (!body.message?.trim()) {
    return new Response(JSON.stringify({ error: "message required" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const today = todayIso(user.preferences?.timezone);
  const planId: string | null = body.plan_id ?? null;

  // One turn at a time per conversation. The app also re-sends a message whose
  // request looked dropped (a phone does this when the app is backgrounded).
  // If the first copy did arrive, the re-send must not start a second reply,
  // even when the first reply has already finished.
  const requestId =
    typeof body.request_id === "string" && body.request_id.length <= 64 ? body.request_id : null;
  if (!(await claimTurn(user.userId, planId, requestId))) {
    return NextResponse.json(
      { error: "this message is already being answered, or a reply is in progress" },
      { status: 409 }
    );
  }

  return sseResponse(
    runCoach({
      userId: user.userId,
      message: body.message,
      planId,
      fromRoute: body.from_route,
      fromLabel: typeof body.from_label === "string" ? body.from_label.slice(0, 200) : undefined,
      planFileId: body.plan_file_id,
      today,
    }),
    { userId: user.userId, planId, claimed: true }
  );
}
