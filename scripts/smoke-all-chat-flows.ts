/**
 * Smoke: seller/buyer flows, listing policy (EN+FR), post-summary acks.
 * Usage: npx tsx --env-file=.env.local scripts/smoke-all-chat-flows.ts
 */
const base = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

const CAD = /\$[\d,]+|CAD\s*[\d,]+|\*\*\$[^*]+\*\*/i;
const SELLER_ONLY_Q =
  /water infiltrations|sewer backup.*insurance|refinancing, or mostly curiosity|reason for the estimate today\?.*selling soon/i;
const EARLY_SEARCH_SUMMARY =
  /\d+\.\s*\*\*[^*]+\*\*|(?:Ahuntsic|Rosemont|Villeray|Cartierville|Hochelaga|La Petite-Patrie)/i;

async function postChat(
  message: string,
  sessionId?: string,
  locale: "en" | "fr" = "en"
) {
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      locale,
      sessionId,
      requestId: `smoke-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    const data = await res.json();
    return {
      sessionId: data.sessionId as string | undefined,
      reply: (data.reply as string) || "",
      via: data.via as string | undefined,
      streamed: false,
      chatMode: data.chatMode as string | undefined,
    };
  }
  if (!res.body) throw new Error("Empty SSE");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reply = "";
  let sessionOut: string | undefined;
  let via: string | undefined;
  let chatMode: string | undefined;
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
          if (event.chatMode) chatMode = event.chatMode;
        }
      } catch {
        /* */
      }
    }
  }
  return { sessionId: sessionOut, reply, via, streamed: true, chatMode };
}

async function runFlow(
  name: string,
  turns: string[],
  opts: {
    minSummaryTurn?: number;
    requireFinalCad?: boolean;
    forbidSellerQuestions?: boolean;
    minFinalLen?: number;
    minFirstTurnLen?: number;
    /** Fail if first $ appears before this turn (end-only summaries). */
    minCadTurn?: number;
    finalMustMatch?: RegExp;
    expectVia?: string;
    replyMustMatch?: RegExp;
    postTurns?: string[];
    expectPostVia?: string;
    locale?: "en" | "fr";
  }
) {
  const flowLocale = opts.locale ?? "en";
  let sessionId: string | undefined;
  let firstCad = -1;
  let lastReply = "";
  let firstReply = "";
  console.log(`\n######## ${name} ########\n`);

  for (let i = 0; i < turns.length; i++) {
    const out = await postChat(turns[i]!, sessionId, flowLocale);
    sessionId = out.sessionId ?? sessionId;
    lastReply = out.reply;
    if (i === 0) firstReply = out.reply;
    if (CAD.test(out.reply) && firstCad < 0) firstCad = i + 1;
    if (opts.expectVia && out.via !== opts.expectVia) {
      console.log(
        `FAIL [${name}]: expected via=${opts.expectVia} on turn ${i + 1}, got ${out.via ?? "?"}`
      );
      return false;
    }
    if (opts.replyMustMatch && !opts.replyMustMatch.test(out.reply)) {
      console.log(`FAIL [${name}]: reply mismatch on turn ${i + 1}`);
      console.log(out.reply.slice(0, 400));
      return false;
    }
    if (opts.forbidSellerQuestions && SELLER_ONLY_Q.test(out.reply)) {
      console.log(`FAIL [${name}]: seller-only question on turn ${i + 1}`);
      console.log(out.reply.slice(0, 400));
      return false;
    }
    if (
      opts.minCadTurn &&
      i + 1 < opts.minCadTurn &&
      CAD.test(out.reply) &&
      EARLY_SEARCH_SUMMARY.test(out.reply)
    ) {
      console.log(
        `FAIL [${name}]: neighbourhood/price summary on turn ${i + 1} (before T${opts.minCadTurn})`
      );
      console.log(out.reply.slice(0, 400));
      return false;
    }
    console.log(
      `T${i + 1} ${out.streamed ? "SSE" : "JSON"} via=${out.via ?? "?"} len=${out.reply.length}${CAD.test(out.reply) ? " $" : ""}${out.chatMode ? ` mode=${out.chatMode}` : ""}`
    );
  }

  if ((opts.minFirstTurnLen ?? 0) > 0 && firstReply.length < opts.minFirstTurnLen!) {
    console.log(
      `FAIL [${name}]: T1 empty or too short (${firstReply.length} < ${opts.minFirstTurnLen})`
    );
    console.log(firstReply.slice(0, 200) || "(empty)");
    return false;
  }

  const okCad =
    !opts.requireFinalCad ||
    (firstCad >= (opts.minSummaryTurn ?? 8) &&
      firstCad <= turns.length &&
      lastReply.length >= (opts.minFinalLen ?? 80));
  if (opts.requireFinalCad && firstCad < 0) {
    console.log(`FAIL [${name}]: no CAD/summary in flow`);
    console.log(lastReply.slice(0, 500));
    return false;
  }
  if (
    opts.requireFinalCad &&
    firstCad > 0 &&
    firstCad === turns.length &&
    lastReply.length < (opts.minFinalLen ?? 80)
  ) {
    console.log(`FAIL [${name}]: estimate on last turn but reply too short`);
    return false;
  }
  if (
    opts.requireFinalCad &&
    firstCad > 0 &&
    firstCad < turns.length &&
    !CAD.test(lastReply) &&
    lastReply.length < 15
  ) {
    console.log(`FAIL [${name}]: summary on T${firstCad} but follow-up empty`);
    return false;
  }
  if (!okCad) {
    console.log(
      `FAIL [${name}]: CAD on turn ${firstCad} (min ${opts.minSummaryTurn}) or short reply (${lastReply.length})`
    );
    return false;
  }
  if (opts.finalMustMatch && !opts.finalMustMatch.test(lastReply)) {
    console.log(`FAIL [${name}]: final reply missing expected search summary content`);
    console.log(lastReply.slice(0, 400));
    return false;
  }
  if (opts.requireFinalCad && firstCad > 0 && firstCad < (opts.minSummaryTurn ?? 8)) {
    console.log(`FAIL [${name}]: premature $ on turn ${firstCad}`);
    return false;
  }
  if (opts.postTurns?.length) {
    for (let j = 0; j < opts.postTurns.length; j++) {
      const out = await postChat(opts.postTurns[j]!, sessionId, flowLocale);
      sessionId = out.sessionId ?? sessionId;
      lastReply = out.reply;
      console.log(
        `P${j + 1} ${out.streamed ? "SSE" : "JSON"} via=${out.via ?? "?"} len=${out.reply.length}`
      );
      if (opts.expectPostVia && out.via !== opts.expectPostVia) {
        console.log(
          `FAIL [${name}]: post-turn expected via=${opts.expectPostVia}, got ${out.via ?? "?"}`
        );
        return false;
      }
    }
  }

  console.log(`PASS [${name}] first$=T${firstCad} finalLen=${lastReply.length}`);
  console.log(`Final preview:\n${lastReply.slice(0, 350)}…\n`);
  return true;
}

/** Client-reported Blainville flow — estimate must appear right after last intake answer. */
const SELLER_BLAINVILLE_TURNS = [
  "What Is the Value of My Property Today?",
  "28 Rue de Josselin, Blainville",
  "Single-family home",
  "5 bedrooms and 3 bathrooms, finished basement, inground pool, double garage.",
  "Potentially selling.",
  "2006",
  "Good condition.",
  "The basement bathroom was renovated, and the roof was replaced in 2022.",
  "No.",
];

const SELLER_TURNS = [
  "Hi, I'm considering selling my house. Can you help me estimate its current market value?",
  "142 Rue de la Seigneurie, Blainville, Quebec.",
  "Detached two-storey single-family.",
  "4 bedrooms.",
  "2 full bathrooms and 1 powder room.",
  "Planning to list within 3–6 months.",
  "Built in 2008.",
  "Very good condition; bathrooms updated 2019.",
  "Bathrooms and heat pump 2021.",
  "Double attached garage.",
  "No pool.",
  "No water issues or insurance claims — never.",
  "Living area about 2,100 sq ft.",
];

const BUYER_PROPERTY_TURNS = [
  "Hi! I'm thinking about buying a house in Saint-Léonard. Can you help me understand whether a property is fairly priced?",
  "I'm considering buying the property at 8835 Boulevard Lacordaire, Saint-Léonard, Montreal, Quebec.",
  "It's a detached single-family home.",
  "It has 4 bedrooms.",
  "It has 2 full bathrooms and 1 powder room.",
  "I'm seriously considering making an offer soon — want to know if the ask is fair.",
  "The listing ask is about $849,900.",
  "Yes, built in 1959.",
  "Good condition; kitchen renovated; roof 2020.",
  "Yes, kitchen and roof updates.",
  "Attached single-car garage plus driveway for two cars.",
  "No swimming pool.",
  "I don't know exact living area; lot about 6,937 sq ft.",
];

const BUYER_SEARCH_TURNS = [
  "What can I afford with my home-buying budget?",
  "I'm looking to buy in Montreal with a budget around CAD $700,000.",
  "Detached single-family with at least 3 bedrooms; flexible on boroughs.",
  "At least 3 bedrooms.",
  "Ideally 2 full bathrooms and a powder room.",
  "Move within 3–6 months but flexible for the right home.",
  "Energy efficiency and a decent backyard; schools and transit matter. Please suggest realistic neighbourhoods for my budget.",
];

async function main() {
  console.log(`Smoke all chat flows → ${base}`);
  try {
    const health = await fetch(`${base}/api/chat`, { method: "POST", body: "{}" });
    if (health.status !== 400) {
      console.warn("Warning: expected 400 for empty body, got", health.status);
    }
  } catch (e) {
    console.error("Server not reachable. Run: npm run dev");
    process.exit(1);
  }

  const a = await runFlow("SELLER", SELLER_TURNS, {
    minSummaryTurn: 10,
    requireFinalCad: true,
    postTurns: ["Thanks!"],
    expectPostVia: "casual_ack",
  });
  const blainville = await runFlow("SELLER_BLAINVILLE", SELLER_BLAINVILLE_TURNS, {
    minSummaryTurn: 9,
    requireFinalCad: true,
  });
  const listing = await runFlow(
    "LISTING_POLICY",
    [
      "Can you send me active Centris links for homes under $700k in Montreal?",
    ],
    {
      expectVia: "listing_policy",
      replyMustMatch: /can't share|cannot share|Centris|Ashkan/i,
    }
  );
  const listingFr = await runFlow(
    "LISTING_POLICY_FR",
    [
      "Peux-tu m'envoyer des liens Centris pour des annonces actives à Montréal, budget 700 000 $?",
    ],
    {
      locale: "fr",
      expectVia: "listing_policy",
      replyMustMatch: /liens|annonces|Centris|Ashkan|partager/i,
    }
  );
  const b = await runFlow("BUYER_PROPERTY", BUYER_PROPERTY_TURNS, {
    minSummaryTurn: 10,
    requireFinalCad: true,
    forbidSellerQuestions: true,
    minFirstTurnLen: 80,
    postTurns: ["Thanks!"],
    expectPostVia: "casual_ack",
  });
  const c = await runFlow("BUYER_SEARCH", BUYER_SEARCH_TURNS, {
    minSummaryTurn: 6,
    requireFinalCad: false,
    forbidSellerQuestions: true,
    minFinalLen: 350,
    minFirstTurnLen: 80,
    minCadTurn: 6,
    finalMustMatch: /\b(?:neighbo|quartier|Ahuntsic|Rosemont)/i,
    postTurns: ["Thanks!"],
    expectPostVia: "casual_ack",
  });

  if (a && blainville && listing && listingFr && b && c) {
    console.log("\n✅ ALL SMOKE FLOWS PASSED");
    process.exit(0);
  }
  console.log("\n❌ SMOKE FAILED");
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});