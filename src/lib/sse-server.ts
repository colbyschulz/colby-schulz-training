import "server-only";
import { after } from "next/server";
import type { SSEEvent } from "@/types/coach";
import { upsertTurnStatus } from "@/server/coach/turn-status";
import { athleteMessage } from "@/server/coach/errors";
import { SSE_HEADERS, sseEvent } from "./sse";

export type TurnTracking = {
  userId: string;
  planId: string | null;
  /** The route already marked the turn running (see claimTurn). */
  claimed?: boolean;
};

export function sseResponse(gen: AsyncIterable<SSEEvent>, turnTracking?: TurnTracking): Response {
  const enc = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let clientGone = false;

  const drained = (async () => {
    let settled = false;
    try {
      if (turnTracking && !turnTracking.claimed) {
        await upsertTurnStatus(turnTracking.userId, turnTracking.planId, "running", null);
      }
      for await (const event of gen) {
        if (!clientGone) {
          try {
            controller!.enqueue(enc.encode(sseEvent(event)));
            // The turn is over for the athlete. Close now: the generator may
            // still do work afterwards (summarizing older history), and the
            // app treats the end of the stream as the end of the turn.
            if (event.type === "done" || event.type === "error") {
              clientGone = true;
              controller!.close();
            }
          } catch {
            clientGone = true;
          }
        }
        if (turnTracking && event.type === "done") {
          settled = true;
          await upsertTurnStatus(turnTracking.userId, turnTracking.planId, "done", null);
        } else if (turnTracking && event.type === "error") {
          settled = true;
          await upsertTurnStatus(turnTracking.userId, turnTracking.planId, "error", event.error);
        }
      }
      if (turnTracking && !settled) {
        await upsertTurnStatus(
          turnTracking.userId,
          turnTracking.planId,
          "error",
          "Stream ended without completing"
        );
      }
    } catch (err) {
      console.error("coach stream failed", turnTracking ?? {}, err);
      const msg = athleteMessage(err);
      if (!clientGone) {
        try {
          controller!.enqueue(enc.encode(sseEvent({ type: "error", error: msg })));
        } catch {
          clientGone = true;
        }
      }
      if (turnTracking) {
        try {
          await upsertTurnStatus(turnTracking.userId, turnTracking.planId, "error", msg);
        } catch (statusErr) {
          console.error("recording the failed coach turn failed", turnTracking, statusErr);
        }
      }
    } finally {
      if (!clientGone) {
        try {
          controller!.close();
        } catch {
          /* already closed */
        }
      }
    }
  })();

  // Keeps this invocation alive (up to the route's maxDuration) until `drained`
  // settles, even if the client disconnects before then.
  after(drained);

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      clientGone = true;
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}
