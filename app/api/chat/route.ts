import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createOpenAIClient } from "@/lib/openai/client";
import { withOptionalTemperature } from "@/lib/openai/completion-params";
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
  type ExtractableStep,
} from "@/lib/conversation/extract-answers";
import {
  buildChatIntakeState,
  buildSellerFastIntakeReply,
  detectEstimateRefreshRequest,
  detectExplicitEstimateRequest,
  detectSellEstimateIntent,
  getChatExtractableSteps,
  heuristicChatAddress,
  heuristicChatIntakeExtras,
  heuristicSellerBundle,
  type ChatIntakeState,
} from "@/lib/rag/chat-intake";
import {
  applyBuyerOptionalDefaults,
  buildBuyerFastIntakeReply,
  buildBuyerIntakeState,
  buildBuyerSystemPrompt,
  buyerToWebIntakeAdapter,
  detectBuyerSummaryRefresh,
  getBuyerExtractableSteps,
  heuristicBuyerIntakeExtras,
} from "@/lib/rag/chat-buyer-intake";
import { detectChatMode, isBuyerMode, type ChatMode } from "@/lib/rag/chat-mode";
import { createChatSseStream } from "@/lib/rag/chat-stream";
import {
  buildCasualAckReply,
  buildListingPolicyReply,
  detectListingLinkRequest,
  isCasualAckMessage,
} from "@/lib/rag/chat-phase4";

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
    if (
      args.mergedAnswers._chatMode === "buyer_property" ||
      args.mergedAnswers._chatMode === "buyer_search"
    ) {
      nextAnswers._chatBuyerDisclaimerShown = "1";
    } else {
      nextAnswers._chatDisclaimerShown = "1";
    }
  }

  if (
    (args.mergedAnswers._chatMode === "buyer_property" ||
      args.mergedAnswers._chatMode === "buyer_search") &&
    args.intake.readyForFinalEstimate &&
    (args.via === "stream_comps" ||
      args.via === "web_search" ||
      args.via === "buyer_fallback" ||
      /\$[\d,]/.test(args.aiMsg.text))
  ) {
    nextAnswers._buyerSummaryGiven = "1";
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

    let chatMode: ChatMode = detectChatMode({
      message,
      history,
      answers: mergedAnswers,
    });
    mergedAnswers._chatMode = chatMode;

    const userMsg: TranscriptMessage = {
      from: "user",
      text: message,
      at: now(),
    };

    if (detectListingLinkRequest(message, locale)) {
      const reply = buildListingPolicyReply(locale);
      const aiMsg: TranscriptMessage = { from: "ai", text: reply, at: now() };
      const intakeStub = isBuyerMode(chatMode)
        ? buyerToWebIntakeAdapter(
            buildBuyerIntakeState({
              answers: mergedAnswers,
              locale,
              variant: chatMode,
            })
          )
        : buildChatIntakeState({
            answers: mergedAnswers,
            locale,
            intakeMode: chatMode === "seller",
          });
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
        via: "listing_policy",
        intake: intakeStub,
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
        via: "listing_policy",
        model: INTAKE_MODEL,
        at: aiMsg.at,
        requestId,
        streamed: false,
        chatMode,
      });
    }

    const openai = createOpenAIClient();
    const chatModel = resolveChatModel();

  async function runSlotExtract(openSteps: ExtractableStep[]) {
    if (openSteps.length === 0) return;
    const heuristic = heuristicExtract(message, openSteps, mergedAnswers);
    mergedAnswers = { ...mergedAnswers, ...heuristic };
    const stillOpen = openSteps.filter((s) => !mergedAnswers[s.id]);
    const wordCount = message.trim().split(/\s+/).filter(Boolean).length;
    const shortYesNo = /^(yes|no|oui|non|never|jamais|aucun)\.?$/i.test(
      message.trim()
    );
    const needsLlm =
      stillOpen.length > 0 &&
      (wordCount > 8 ||
        shortYesNo ||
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

    // ——— BUYER intake (property or search) ———
    if (isBuyerMode(chatMode)) {
      mergedAnswers._chatBuyerIntake = "1";
      const addrBits = heuristicChatAddress(message, mergedAnswers);
      mergedAnswers = { ...mergedAnswers, ...addrBits };
      chatMode = detectChatMode({
        message,
        history,
        answers: mergedAnswers,
      });
      mergedAnswers._chatMode = chatMode;
      if (!isBuyerMode(chatMode)) {
        /* fell through to seller/market — continue below */
      } else {
      const variant = chatMode;
      const openBuyer = getBuyerExtractableSteps(mergedAnswers, variant);
      await runSlotExtract(openBuyer);
      mergedAnswers = {
        ...mergedAnswers,
        ...heuristicBuyerIntakeExtras(message, mergedAnswers, variant),
      };
      mergedAnswers = applyBuyerOptionalDefaults(mergedAnswers, variant);

      const buyer = buildBuyerIntakeState({
        answers: mergedAnswers,
        locale,
        variant,
      });

      const wantsRefresh = detectBuyerSummaryRefresh(message, locale);
      const streamFinalSummary =
        buyer.readyForFinalSummary &&
        (!buyer.summaryAlreadyGiven || wantsRefresh) &&
        !(
          buyer.summaryAlreadyGiven &&
          isCasualAckMessage(message) &&
          !wantsRefresh
        );
      const useFastBuyer = !streamFinalSummary;

      if (
        buyer.summaryAlreadyGiven &&
        isCasualAckMessage(message) &&
        !wantsRefresh
      ) {
        const reply = buildCasualAckReply(locale, "buyer_after_summary");
        const aiMsg: TranscriptMessage = { from: "ai", text: reply, at: now() };
        const intakeAdapter = {
          ...buyerToWebIntakeAdapter(buyer),
          showDisclaimer: buyer.showDisclaimer,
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
          via: "casual_ack",
          intake: intakeAdapter,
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
          via: "casual_ack",
          model: INTAKE_MODEL,
          at: aiMsg.at,
          requestId,
          streamed: false,
          chatMode: variant,
        });
      }

      if (useFastBuyer) {
        let reply = "";
        let via: "intake_fast" | "failed" = "failed";
        const stillBeforeSummary =
          !buyer.readyForFinalSummary && !buyer.summaryAlreadyGiven;
        try {
          const completion = await openai.chat.completions.create({
            model: INTAKE_MODEL,
            ...withOptionalTemperature(INTAKE_MODEL, 0.58),
            max_tokens: 220,
            messages: [
              {
                role: "system",
                content: buildBuyerSystemPrompt(locale, buyer),
              },
              {
                role: "system",
                content: `Intake state:\n${buyer.stateBlock}\n\nEva buyer voice (short + warm). ${
                  buyer.summaryAlreadyGiven
                    ? "Summary already given: friendly brief reply — answer their note, no new intake questions, no full CAD repeat unless refresh."
                    : stillBeforeSummary
                      ? variant === "buyer_search"
                        ? "NO neighbourhood lists or price tables yet — warm ack + one intake question. Never seller-only topics."
                        : "NO final CAD band yet. Warm ack (mirror their words, 0–1 emoji) + one question. Never seller-only topics."
                      : "Brief warm reply only; do not repeat the full summary unless refresh requested."
                }`,
              },
              ...history,
              { role: "user", content: message },
            ],
          });
          const raw = completion.choices[0]?.message?.content?.trim() || "";
          reply = buildBuyerFastIntakeReply(locale, buyer, raw);
          via = "intake_fast";
        } catch (err) {
          console.error("[chat] buyer intake_fast failed:", err);
          reply = buildBuyerFastIntakeReply(locale, buyer, "");
        }
        const aiMsg: TranscriptMessage = { from: "ai", text: reply, at: now() };
        const intakeAdapter = {
          ...buyerToWebIntakeAdapter(buyer),
          showDisclaimer: buyer.showDisclaimer,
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
          intake: intakeAdapter,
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
          chatMode: variant,
          intake: {
            readyForFinalSummary: buyer.readyForFinalSummary,
            missing: buyer.missingIds.slice(0, 8),
            phase: buyer.phase,
          },
        });
      }

      const ragQuery =
        variant === "buyer_property" && mergedAnswers.streetAddress
          ? [
              mergedAnswers.streetAddress,
              mergedAnswers.city,
              mergedAnswers.propertyType,
              mergedAnswers.chatListPrice,
              "buyer fair price",
              message,
            ]
              .filter(Boolean)
              .join(" ")
          : [
              mergedAnswers.city,
              mergedAnswers.propertyType,
              mergedAnswers.bedrooms
                ? `${mergedAnswers.bedrooms} bedrooms`
                : "",
              mergedAnswers.chatBuyBudget,
              "Montreal buyer neighbourhoods",
              message,
            ]
              .filter(Boolean)
              .join(" ");

      const intakeAdapter = buyerToWebIntakeAdapter(buyer);

      return createChatSseStream(async (send) => {
        send({
          type: "meta",
          sessionId: sessionId!,
          requestId,
          enoughForEstimate: buyer.readyForFinalSummary,
          readyForFinalEstimate: buyer.readyForFinalSummary,
          mode: variant,
          phase: buyer.phase,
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
          intake: intakeAdapter,
        });

        let via = "failed";
        let webContext = "";
        if (web.via === "web_search" && web.text) {
          via = "web_search";
          webContext = web.text;
        }

        const summaryHint =
          variant === "buyer_property"
            ? locale === "fr"
              ? "Résumé FINAL acheteur: fourchette marché indicative en **gras**, comparer au prix demandé si connu, 2–3 phrases sur équité du prix et facteurs clés. Pas de question. Pas d'URL. Ashkan peut affiner."
              : "FINAL buyer summary: indicative market **bold** CAD range, compare to asking price if known, 2–3 sentences on whether the ask looks fair/investment context. No new question. No URLs. Ashkan can refine."
            : locale === "fr"
              ? "Résumé FINAL recherche: 2–4 quartiers réalistes, contexte prix pour budget/type, honnête si serré. Pas d'annonces ni URLs. Ashkan pour visites."
              : "FINAL search summary: 2–4 realistic neighbourhoods, price context for budget/type, honest if tight. No listing URLs or fake addresses. Ashkan for tours.";

        let full = "";
        try {
          const stream = await openai.chat.completions.create({
            model: chatModel,
            ...withOptionalTemperature(chatModel, 0.45),
            stream: true,
            messages: [
              {
                role: "system",
                content: buildBuyerSystemPrompt(locale, buyer),
              },
              {
                role: "system",
                content: `${buyer.stateBlock}

Internal comps (silent):\n${compsContext}

${webContext ? `Web notes (silent):\n${webContext}` : ""}

${summaryHint}`,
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
          console.error("[chat] buyer stream failed:", err);
          try {
            const fallback = await openai.chat.completions.create({
              model: INTAKE_MODEL,
              ...withOptionalTemperature(INTAKE_MODEL, 0.45),
              max_tokens: 600,
              messages: [
                {
                  role: "system",
                  content: buildBuyerSystemPrompt(locale, buyer),
                },
                {
                  role: "system",
                  content: `${summaryHint}\n\nComps:\n${compsContext.slice(0, 4000)}`,
                },
                ...history,
                { role: "user", content: message },
              ],
            });
            full =
              fallback.choices[0]?.message?.content?.trim() ||
              (locale === "fr"
                ? "Je n'ai pas pu générer le résumé pour le moment."
                : "I couldn't generate the buyer summary just now.");
          } catch {
            full =
              locale === "fr"
                ? "Je n'ai pas pu générer le résumé pour le moment."
                : "I couldn't generate the buyer summary just now.";
          }
          send({ type: "token", text: full });
          via = "buyer_fallback";
        }

        const reply = sanitizeChatReply(full);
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
          intake: {
            ...intakeAdapter,
            showDisclaimer: buyer.showDisclaimer,
          },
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
          chatMode: variant,
        });
      });
      }
    }

    if (chatMode === "seller") {
      mergedAnswers = {
        ...mergedAnswers,
        ...heuristicSellerBundle(message, mergedAnswers),
        ...heuristicChatIntakeExtras(message, mergedAnswers),
      };
    }
    const openSteps = getChatExtractableSteps(mergedAnswers);
    await runSlotExtract(openSteps);
    const addrBits = heuristicChatAddress(message, mergedAnswers);
    mergedAnswers = { ...mergedAnswers, ...addrBits };

    const intakeMode =
      chatMode === "seller" &&
      detectSellEstimateIntent({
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

    const wantsEstimateRefresh = detectEstimateRefreshRequest(message, locale);
    const wantsExplicitEstimate = detectExplicitEstimateRequest(
      message,
      locale
    );
    const streamFinalEstimate =
      intakeMode &&
      intake.readyForFinalEstimate &&
      (!intake.estimateAlreadyGiven ||
        wantsEstimateRefresh ||
        wantsExplicitEstimate) &&
      !(
        intake.estimateAlreadyGiven &&
        isCasualAckMessage(message) &&
        !wantsEstimateRefresh &&
        !wantsExplicitEstimate
      );

    const useFastIntake = intakeMode && !streamFinalEstimate;

    if (
      intakeMode &&
      intake.estimateAlreadyGiven &&
      isCasualAckMessage(message) &&
      !wantsEstimateRefresh &&
      !wantsExplicitEstimate
    ) {
      const reply = buildCasualAckReply(locale, "seller_after_estimate");
      const aiMsg: TranscriptMessage = { from: "ai", text: reply, at: now() };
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
        via: "casual_ack",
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
        via: "casual_ack",
        model: INTAKE_MODEL,
        at: aiMsg.at,
        requestId,
        streamed: false,
        chatMode: "seller",
        intake: {
          mode: true,
          enoughForEstimate: intake.readyForFinalEstimate,
          readyForFinalEstimate: intake.readyForFinalEstimate,
          missing: intake.missingIds.slice(0, 8),
          phase: intake.phase,
        },
      });
    }

    // ——— FAST INTAKE: no web, no RAG, Eva-style Q&A ———
    if (useFastIntake) {
      let reply = "";
      let via: "intake_fast" | "failed" = "failed";
      const stillBeforeEstimate =
        !intake.readyForFinalEstimate && !intake.estimateAlreadyGiven;
      try {
        const completion = await openai.chat.completions.create({
          model: INTAKE_MODEL,
          ...withOptionalTemperature(INTAKE_MODEL, 0.58),
          max_tokens: 220,
          messages: [
            { role: "system", content: buildChatSystemPrompt(locale, intake) },
            {
              role: "system",
              content: `Intake state (authoritative):\n${intake.stateBlock}\n\nEva tone — warm but concise. ${
                intake.estimateAlreadyGiven
                  ? "Friendly short reply; do not repeat the ballpark unless refresh requested."
                  : stillBeforeEstimate
                    ? wantsExplicitEstimate
                      ? "User asked for value but intake not complete: NO dollar amounts. Warm line + name the single missing detail, then that question."
                      : "NO dollar amounts. Eva-style ack (mirror their words, 0–1 emoji) + suggested question — max 2–3 short sentences. Never promise an estimate without the range."
                    : "Short warm reply only."
              }`,
            },
            ...history,
            { role: "user", content: message },
          ],
        });
        const raw = completion.choices[0]?.message?.content?.trim() || "";
        reply = buildSellerFastIntakeReply(locale, intake, raw);
        via = "intake_fast";
      } catch (err) {
        console.error("[chat] intake_fast failed:", err);
        reply = buildSellerFastIntakeReply(locale, intake, "");
      }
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
        chatMode:
          mergedAnswers._chatMode === "seller" ? "seller" : mergedAnswers._chatMode,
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
            mergedAnswers.fullBathrooms
              ? `${mergedAnswers.fullBathrooms} bathrooms`
              : "",
            mergedAnswers.yearBuilt
              ? `built ${mergedAnswers.yearBuilt}`
              : "",
            mergedAnswers.hasPool,
            mergedAnswers.garageType,
            mergedAnswers.condition,
            streamFinalEstimate
              ? "Montreal area sold prices market value estimate single family"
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
          ...withOptionalTemperature(chatModel, 0.4),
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
    ? "This is the ONE final seller ballpark turn: warm Eva delivery — one **bold** CAD range, 1–2 human sentences of context, invite Ashkan to refine. No new intake questions."
    : "Stream a warm Eva-style reply (concise)."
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
        chatMode:
          mergedAnswers._chatMode === "seller"
            ? streamFinalEstimate
              ? "seller"
              : "market"
            : mergedAnswers._chatMode,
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

  const answers = (data.answers as Answers) || {};
  return NextResponse.json({
    session: data,
    chatMode: answers._chatMode ?? null,
  });
}
