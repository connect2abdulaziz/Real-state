/**
 * English sell-intake flow smoke test (fast JSON + final SSE estimate).
 * Usage: npx tsx --env-file=.env.local scripts/test-intake-en-flow.ts
 */
const base = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

const CAD = /\$[\d,]+|CAD\s*[\d,]+|\*\*\$[^*]+\*\*/i;

const TURNS = [
  "Hi, I'm considering selling my house. Can you help me estimate its current market value?",
  "8835 Boulevard Lacordaire, Saint-Léonard, Montreal, Quebec.",
  "It's a detached single-family house.",
  "It has 4 bedrooms.",
  "It has 2 full bathrooms and 1 powder room.",
  "I'm mostly curious for now — maybe selling in the next year.",
  "Yes, the house was built in 1959.",
  "The overall condition is good. The kitchen was renovated a few years ago, and the roof was replaced in 2020.",
  "Yes, kitchen and roof renovations recently.",
  "Yes, it has an attached single-car garage, plus a driveway with space for two additional cars.",
  "No, the property does not have a swimming pool.",
  "No water issues, sewer backups, or insurance claims — never had any.",
  "I don't have the exact living area measurement available. The lot is approximately 6,937 sq. ft., though.",
];

async function postChat(
  message: string,
  sessionId?: string,
  requestId?: string
): Promise<{
  sessionId?: string;
  reply: string;
  via?: string;
  streamed: boolean;
  intake?: { readyForFinalEstimate?: boolean; missing?: string[] };
}> {
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      locale: "en",
      sessionId,
      requestId: requestId ?? `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    }),
  });

  const contentType = res.headers.get("content-type") || "";
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
  }

  if (!contentType.includes("text/event-stream")) {
    const data = await res.json();
    return {
      sessionId: data.sessionId,
      reply: data.reply || "",
      via: data.via,
      streamed: false,
      intake: data.intake,
    };
  }

  if (!res.body) throw new Error("Empty SSE body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reply = "";
  let sessionOut: string | undefined;
  let via: string | undefined;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() || "";
    for (const part of parts) {
      const line = part
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("data:"));
      if (!line) continue;
      try {
        const event = JSON.parse(line.replace(/^data:\s?/, ""));
        if (event.type === "token" && event.text) reply += event.text;
        if (event.type === "done") {
          reply = event.reply || reply;
          via = event.via;
          sessionOut = event.sessionId;
        }
      } catch {
        /* */
      }
    }
  }

  return { sessionId: sessionOut, reply, via, streamed: true };
}

async function main() {
  let sessionId: string | undefined;
  let prematureCad = 0;
  let estimateTurn = -1;

  console.log(`Testing English intake flow against ${base}\n`);

  for (let i = 0; i < TURNS.length; i++) {
    const msg = TURNS[i]!;
    const out = await postChat(msg, sessionId);
    sessionId = out.sessionId ?? sessionId;
    const hasCad = CAD.test(out.reply);
    const flag = hasCad ? "⚠️  HAS $$$" : "ok (no $)";
    if (hasCad && estimateTurn < 0) {
      prematureCad++;
      estimateTurn = i + 1;
    }
    console.log(`--- Turn ${i + 1} ---`);
    console.log(`User: ${msg.slice(0, 72)}${msg.length > 72 ? "…" : ""}`);
    console.log(`Via: ${out.via ?? "?"} | streamed: ${out.streamed} | ${flag}`);
    if (out.intake) {
      console.log(
        `Intake ready: ${out.intake.readyForFinalEstimate} | missing: ${(out.intake.missing || []).join(", ")}`
      );
    }
    console.log(`Assistant (${out.reply.length} chars):\n${out.reply.slice(0, 600)}${out.reply.length > 600 ? "…" : ""}\n`);
  }

  console.log("=== SUMMARY ===");
  console.log(`Session: ${sessionId}`);
  console.log(
    estimateTurn > 0
      ? `First $ on turn ${estimateTurn}${estimateTurn < TURNS.length ? " (check if end-only)" : " (expected final)"}`
      : "No CAD amounts detected in any turn"
  );
  // Fail if $ appears before core intake is done (heuristic: turn ≥ 10)
  if (estimateTurn > 0 && estimateTurn < 10) {
    console.log(`FAIL: estimate on turn ${estimateTurn} (too early).`);
    process.exit(1);
  }
  if (estimateTurn < 0) {
    console.log("WARN: no final estimate detected — check OpenAI/env.");
    process.exit(2);
  }
  console.log(`PASS: no $ for turns 1–${estimateTurn - 1}; final ballpark on turn ${estimateTurn}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});