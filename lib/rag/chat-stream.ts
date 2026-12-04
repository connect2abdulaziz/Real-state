/**
 * SSE helpers for /api/chat streaming estimate replies.
 */

export type ChatSseEvent =
  | {
      type: "meta";
      sessionId: string;
      requestId: string;
      enoughForEstimate: boolean;
      readyForFinalEstimate?: boolean;
      phase?: string;
      mode:
        | "intake"
        | "estimate"
        | "market"
        | "buyer_property"
        | "buyer_search";
    }
  | { type: "token"; text: string }
  | {
      type: "done";
      reply: string;
      via: string;
      at: string;
      requestId: string;
      sessionId: string;
      chatMode?: string;
    }
  | { type: "superseded"; requestId: string; sessionId: string }
  | { type: "error"; error: string };

export function encodeSse(event: ChatSseEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export function createChatSseStream(
  handler: (send: (event: ChatSseEvent) => void) => Promise<void>
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: ChatSseEvent) => {
        controller.enqueue(encoder.encode(encodeSse(event)));
      };
      try {
        await handler(send);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Chat failed";
        try {
          send({ type: "error", error: msg });
        } catch {
          /* closed */
        }
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
