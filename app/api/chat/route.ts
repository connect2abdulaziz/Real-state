import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createOpenAIClient } from "@/lib/openai/client";
import type { Answers, TranscriptMessage } from "@/lib/types";
import {
  buildChatSystemPrompt,
  formatRetrievedContext,
  retrieveChunks,
  uniqueSources,
} from "@/lib/rag/retrieve";
import {
  answerWithWebSearch,
  resolveChatModel,
} from "@/lib/rag/web-search";
import { sanitizeChatReply } from "@/lib/rag/sanitize-reply";
import {
  extractAnswersFromMessage,
  heuristicExtract,
} from "@/lib/conversation/extract-answers";
import {
  buildChatIntakeState,
  detectEstimateRefreshRequest,
  detectSellEstimateIntent,
  getChatExtractableSteps,
  heuristicChatAddress,
  heuristicChatIntakeExtras,
  type ChatIntakeState,
} from "@/lib/rag/chat-intake";
import { createChatSseStream } from "@/lib/rag/chat-stream";

/** Keep enough turns so follow-ups ("that area", "compare to…") still resolve. */
const MAX_HISTORY = 24;
/** Cap each turn so the web_search prompt stays within context. */
const MAX_TURN_CHARS = 1200;

/** Fast model for intake Q&A (no web). */
const INTAKE_MODEL =
  process.env.OPENAI_CHAT_INTAKE_MODEL || "gpt-4o-mini";

function now() {
  return new Date().toISOString();
}

type ChatSource = {
  title: string;
  region: string | null;
  status: string | null;
  property_type: string | null;
  source_file: string;
  kind?: "comp" | "web";
};

type HistoryTurn = { role: "user" | "assistant"; content: string };

function buildHistory(transcript: TranscriptMessage[]): HistoryTurn[] {
  return transcript
    .filter((m) => m.from === "user" || m.from === "ai")
    .slice(-MAX_HISTORY)
    .map((m) => {
      const raw = (m.text || "").trim();
      const content =
        raw.length > MAX_TURN_CHARS
          ? `${raw.slice(0, MAX_TURN_CHARS)}…`
          : raw;
      return {
        role: (m.from === "user" ? "user" : "assistant") as
          | "user"
          | "assistant",
        content,
      };
    })
    .filter((m) => m.content.length > 0);
}

async function persistTurn(args: {
  supabase: ReturnType<typeof createAdminClient>;
  sessionId: string;
  requestId: string;
  transcript: TranscriptMessage[];
  userMsg: TranscriptMessage;
  aiMsg: TranscriptMessage;
  mergedAnswers: Answers;
  locale: "en" | "fr";
  sources: ChatSource[];
  via: string;
  intake: ChatIntakeState;
}): Promise<"ok" | "superseded"> {
  const { data: latest } = await args.supabase
    .from("conversations")
    .select("answers, transcript")
    .eq("id", args.sessionId)
    .maybeSingle();
  const latestAnswers = (latest?.answers as Answers) || {};
  if (
    latestAnswers.chatRequestId &&
    latestAnswers.chatRequestId !== args.requestId
  ) {
    return "superseded";
  }

  const baseTranscript = Array.isArray(latest?.transcript)
    ? (latest!.transcript as TranscriptMessage[])
    : args.transcript;

  const nextAnswers: Answers = {
    ...args.mergedAnswers,
    locale: args.locale,
    inputMode: "chat",
    chatRequestId: args.requestId,
    lastSources: JSON.stringify(args.sources),
    lastVia: args.via,
    enoughForEstimate: args.intake.readyForFinalEstimate ? "1" : "0",
    readyForFinalEstimate: args.intake.readyForFinalEstimate ? "1" : "0",
  };

  if (
    args.intake.intakeMode &&
    args.intake.readyForFinalEstimate &&
    (args.via === "stream_comps" ||
      args.via === "web_search" ||
      /\$[\d,]/.test(args.aiMsg.text))
  ) {
    nextAnswers._estimateGiven = "1";
  }
  if (
    args.intake.intakeMode &&
    args.intake.showDisclaimer &&
    args.via === "intake_fast"
  ) {
    nextAnswers._chatDisclaimerShown = "1";
  }

  await args.supabase
    .from("conversations")
    .update({
      transcript: [...baseTranscript, args.userMsg, args.aiMsg],
      answers: nextAnswers,
      lead_type: "chat",
      locale: args.locale,
    })
    .eq("id", args.sessionId);

  return "ok";
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const message =
      typeof body.message === "string" ? body.message.trim() : "";
    const locale = body.locale === "fr" ? "fr" : "en";
    const requestId =
      typeof body.requestId === "string" && body.requestId.trim()
        ? body.requestId.trim()
        : `req-${Date.now()}`;
    let sessionId =
      typeof body.sessionId === "string" && body.sessionId
        ? body.sessionId
        : null;

    if (!message) {
      return NextResponse.json({ error: "Message required" }, { status: 400 });
    }

    const supabase = createAdminClient();

    if (sessionId) {
      const { data: existing } = await supabase
        .from("conversations")
        .select("id, transcript, answers, lead_type")
        .eq("id", sessionId)
        .maybeSingle();
      if (!existing) sessionId = null;
    }

    if (!sessionId) {
      const { data: created, error: createErr } = await supabase
        .from("conversations")
        .insert({
          status: "in_progress",
          transcript: [],
          answers: { locale, inputMode: "chat", chatRequestId: requestId },
          lead_type: "chat",
          locale,
        })
        .select("id")
        .single();

      if (createErr || !created) {
        const { data: fallback, error: fbErr } = await supabase
          .from("conversations")
          .insert({
            status: "in_progress",
            transcript: [],
            answers: {
              locale,
              inputMode: "chat",
              leadType: "chat",
              chatRequestId: requestId,
            },
            locale,
          })
          .select("id")
          .single();
        if (fbErr || !fallback) {
          console.error("chat session create failed:", createErr || fbErr);
          return NextResponse.json(
            { error: "Could not start chat session" },
            { status: 500 }
          );
        }
        sessionId = fallback.id;
      } else {
        sessionId = created.id;
      }
    }

    const { data: session, error: loadErr } = await supabase
      .from("conversations")
      .select("id, transcript, answers")
      .eq("id", sessionId)
      .single();

    if (loadErr || !session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const transcript = Array.isArray(session.transcript)
      ? (session.transcript as TranscriptMessage[])
      : [];

    const prevAnswers: Answers = {
      ...((session.answers as Answers) || {}),
    };

    await supabase
      .from("conversations")
      .update({
        answers: {
          ...prevAnswers,
          locale,
          inputMode: "chat",
          chatRequestId: requestId,
        },
      })
      .eq("id", sessionId);

    const history = buildHistory(transcript);

    let mergedAnswers: Answers = { ...prevAnswers };
    const openSteps = getChatExtractableSteps(mergedAnswers);

    // Fast extract: heuristics first; LLM only when needed
    if (openSteps.length > 0) {
      const heuristic = heuristicExtract(message, openSteps, mergedAnswers);
      mergedAnswers = { ...mergedAnswers, ...heuristic };
      const stillOpen = openSteps.filter((s) => !mergedAnswers[s.id]);
      const wordCount = message.trim().split(/\s+/).filter(Boolean).length;
      const needsLlm =
        stillOpen.length > 0 &&
        (wordCount > 8 ||
          /[,;]| and | et | with | avec |\d+\s*(bed|bath|chambre)/i.test(
            message
          ));
      if (needsLlm) {
        try {
          const { extracted } = await extractAnswersFromMessage({
            message,
            locale,
            openSteps: stillOpen,
            alreadyAnswered: mergedAnswers,
          });
          mergedAnswers = { ...mergedAnswers, ...extracted };
        } catch (err) {
          console.warn("[chat] slot extract failed:", err);
        }
      }
    }
    const addrBits = heuristicChatAddress(message, mergedAnswers);
    mergedAnswers = { ...mergedAnswers, ...addrBits };
    const extraBits = heuristicChatIntakeExtras(message, mergedAnswers);
    mergedAnswers = { ...mergedAnswers, ...extraBits };

    const intakeMode = detectSellEstimateIntent({
      message,
      history,
      answers: mergedAnswers,
    });
    if (intakeMode) {
      mergedAnswers._chatIntake = "1";
    }

    const intake = buildChatIntakeState({
      answers: mergedAnswers,
      locale,
      intakeMode,
    });

    const userMsg: TranscriptMessage = {
      from: "user",
      text: message,
      at: now(),
    };

    const openai = createOpenAIClient();
    const chatModel = resolveChatModel();

    const wantsEstimateRefresh = detectEstimateRefreshRequest(message, locale);
    const streamFinalEstimate =
      intakeMode &&
      intake.readyForFinalEstimate &&
      (!intake.estimateAlreadyGiven || wantsEstimateRefresh);

    const useFastIntake = intakeMode && !streamFinalEstimate;

    // ——— FAST INTAKE: no web, no RAG, Eva-style Q&A ———
    if (useFastIntake) {
      let reply = "";
      let via: "intake_fast" | "failed" = "failed";
      const noDollars =
        !intake.readyForFinalEstimate || intake.estimateAlreadyGiven;
      try {
        const completion = await openai.chat.completions.create({
          model: INTAKE_MODEL,
          temperature: 0.58,
          max_tokens: 380,
          messages: [
            { role: "system", content: buildChatSystemPrompt(locale, intake) },
            {
              role: "system",
              content: `Intake state (authoritative):\n${intake.stateBlock}\n\nReply in warm Eva-style voice. ${
                noDollars
                  ? "NO dollar amounts or listing prices. Paraphrase the suggested question with helpful detail; one main question. Light humour OK every few turns."
                  : "Do NOT repeat a prior ballpark unless the user asked to update. Warm short reply only."
              }`,
            },
            ...history,
            { role: "user", content: message },
          ],
        });
        reply =
          completion.choices[0]?.message?.content?.trim() ||
          (locale === "fr"
            ? "Parfait — on continue. Pouvez-vous me donner un peu plus de détails?"
            : "Perfect — let's keep going. Could you share a bit more detail?");
        via = "intake_fast";
      } catch (err) {
        console.error("[chat] intake_fast failed:", err);
        reply =
          locale === "fr"
            ? "Je n'ai pas pu répondre pour le moment. Réessayez?"
            : "I couldn't reply just now. Try again?";
      }

      reply = sanitizeChatReply(reply, { stripCadRanges: noDollars });
      const aiMsg: TranscriptMessage = {
        from: "ai",
        text: reply,
        at: now(),
      };

      const persist = await persistTurn({
        supabase,
        sessionId,
        requestId,
        transcript,
        userMsg,
        aiMsg,
        mergedAnswers,
        locale,
        sources: [],
        via,
        intake,
      });

      if (persist === "superseded") {
        return NextResponse.json({
          ok: true,
          sessionId,
          superseded: true,
          requestId,
        });
      }

      return NextResponse.json({
        ok: true,
        sessionId,
        reply,
        sources: [],
        via,
        model: INTAKE_MODEL,
        at: aiMsg.at,
        requestId,
        streamed: false,
        intake: {
          mode: true,
          enoughForEstimate: intake.readyForFinalEstimate,
          readyForFinalEstimate: intake.readyForFinalEstimate,
          missing: intake.missingIds.slice(0, 8),
          phase: intake.phase,
        },
      });
    }

    // ——— FINAL SELLER ESTIMATE or MARKET: stream tokens (web + comps first) ———
    const mode = streamFinalEstimate ? "estimate" : "market";
    const ragQuery =
      intakeMode && mergedAnswers.streetAddress
        ? [
            mergedAnswers.streetAddress,
            mergedAnswers.city,
            mergedAnswers.propertyType,
            mergedAnswers.bedrooms
              ? `${mergedAnswers.bedrooms} bedrooms`
              : "",
            message,
          ]
            .filter(Boolean)
            .join(" ")
        : message;

    return createChatSseStream(async (send) => {
      send({
        type: "meta",
        sessionId: sessionId!,
        requestId,
        enoughForEstimate: intake.readyForFinalEstimate,
        readyForFinalEstimate: intake.readyForFinalEstimate,
        mode,
        phase: intake.phase,
      });

      let chunks: Awaited<ReturnType<typeof retrieveChunks>> = [];
      try {
        chunks = await retrieveChunks(ragQuery, { matchCount: 8 });
      } catch (err) {
        console.warn("[chat] RAG retrieve failed:", err);
      }
      const compsContext = formatRetrievedContext(chunks);
      const sources: ChatSource[] = uniqueSources(chunks).map((s) => ({
        ...s,
        kind: "comp" as const,
      }));

      const web = await answerWithWebSearch({
        message,
        locale,
        compsContext,
        history,
        intake,
      });

      let via = "failed";
      let webContext = "";
      if (web.via === "web_search" && web.text) {
        via = "web_search";
        webContext = web.text;
        for (const url of web.sources) {
          let title = url;
          try {
            title = new URL(url).hostname.replace(/^www\./, "");
          } catch {
            /* */
          }
          sources.push({
            title,
            region: null,
            status: null,
            property_type: null,
            source_file: url,
            kind: "web",
          });
        }
      }

      let full = "";
      try {
        const stream = await openai.chat.completions.create({
          model: chatModel,
          temperature: 0.4,
          stream: true,
          messages: [
            { role: "system", content: buildChatSystemPrompt(locale, intake) },
            {
              role: "system",
              content: `Intake state:\n${intake.stateBlock}

Internal comps (use silently):\n${compsContext}

${
  webContext
    ? `Web research notes (use silently; never name sites; rewrite warmly in your own words):\n${webContext}`
    : "No live web brief — use comps + known facts; say if uncertain."
}

${
  streamFinalEstimate
    ? "This is the ONE final seller ballpark turn: give a single warm **bold** CAD range, no new intake questions, no listing ask prices. Mention Ashkan can refine."
    : "Stream a warm Eva-style reply."
}`,
            },
            ...history,
            { role: "user", content: message },
          ],
        });

        for await (const part of stream) {
          const delta = part.choices[0]?.delta?.content;
          if (!delta) continue;
          full += delta;
          send({ type: "token", text: delta });
        }
        if (!via || via === "failed") via = "stream_comps";
      } catch (err) {
        console.error("[chat] stream completion failed:", err);
        if (webContext) {
          full = sanitizeChatReply(webContext);
          send({ type: "token", text: full });
          via = "web_search";
        } else {
          full =
            locale === "fr"
              ? "Je n'ai pas pu générer de réponse pour le moment."
              : "I couldn't generate a reply right now.";
          send({ type: "token", text: full });
          via = "failed";
        }
      }

      const reply = sanitizeChatReply(full, {
        stripCadRanges:
          intake.intakeMode &&
          !streamFinalEstimate &&
          !wantsEstimateRefresh,
      });
      const at = now();
      const aiMsg: TranscriptMessage = { from: "ai", text: reply, at };

      const persist = await persistTurn({
        supabase,
        sessionId: sessionId!,
        requestId,
        transcript,
        userMsg,
        aiMsg,
        mergedAnswers,
        locale,
        sources,
        via,
        intake,
      });

      if (persist === "superseded") {
        send({ type: "superseded", requestId, sessionId: sessionId! });
        return;
      }

      send({
        type: "done",
        reply,
        via,
        at,
        requestId,
        sessionId: sessionId!,
      });
    });
  } catch (err) {
    console.error("POST /api/chat failed:", err);
    const msg = err instanceof Error ? err.message : "Chat failed";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function GET(req: Request) {
  const searchParams = new URL(req.url).searchParams;
  const sessionId = searchParams.get("sessionId");
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId required" }, { status: 400 });
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("conversations")
    .select("id, transcript, answers, locale, status, created_at, updated_at")
    .eq("id", sessionId)
    .maybeSingle();

  if (error || !data) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }

  return NextResponse.json({ session: data });
}
