/**
 * Chat mode routing: seller intake vs buyer flows vs general market Q&A.
 */

import type { Answers } from "@/lib/types";
import { looksLikeCivicAddress } from "@/lib/rag/chat-intake";

export type ChatMode = "market" | "seller" | "buyer_property" | "buyer_search";

function filled(answers: Answers, id: string): boolean {
  const v = answers[id];
  return typeof v === "string" && v.trim().length > 0;
}

function conversationBlob(
  message: string,
  history: Array<{ role: string; content: string }>
): string {
  return [message, ...history.map((h) => h.content)].join("\n").toLowerCase();
}

function buySignals(blob: string): boolean {
  return /\b(buy(?:ing)?|purchase|purchasing|make an offer|making an offer|offer on|fair(?:ly)?\s+priced|asking price|good investment|looking to buy|thinking about buying|considering buying|home-buying|home buying|afford|within my budget|what can i afford)\b/.test(
    blob
  );
}

/** Evaluating a specific listing / fair ask — not broad “what can I afford” search. */
function buyerEvaluateOnePropertySignals(blob: string): boolean {
  return /\b(fair(?:ly)?\s+priced|whether\s+(?:the\s+)?(?:ask|price|listing)\s+is\s+fair|is\s+the\s+ask\s+fair|good\s+investment|this\s+(?:listing|property|home)\b|property\s+you'?re\s+considering|considering\s+buying\s+the\s+property)\b/.test(
    blob
  );
}

function buyerSearchOnlySignals(blob: string): boolean {
  return /\b(what\s+can\s+i\s+afford|home-?buying\s+budget|purchase\s+budget|within\s+my\s+budget|suggest\s+(?:realistic\s+)?neighbo|which\s+areas|where\s+should\s+i\s+look)\b/.test(
    blob
  );
}

function sellSignals(blob: string): boolean {
  return /\b(sell(?:ing)?|list\s+my|put\s+(?:it|my\s+home)\s+on\s+the\s+market|good\s+time\s+to\s+sell|considering selling)\b/.test(
    blob
  );
}

function sellerEstimateSignals(blob: string): boolean {
  return /\b(estimate|valuation|appraise|worth|value\s+of\s+my|home\s+value|property\s+value|market\s+value|property\s+worth)\b/.test(
    blob
  );
}

function sellerEstimateSignalsFr(blob: string): boolean {
  return /\b(vendre|vente|estimation|évaluer|évaluat|combien\s+vaut|valeur\s+(?:de\s+)?(?:ma|mon|la)\s+|prix\s+de\s+mon|bon\s+moment\s+pour\s+vendre)\b/.test(
    blob
  );
}

/**
 * Sticky per session — set on first clear intent; stored in answers._chatMode.
 */
export function detectChatMode(args: {
  message: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  answers: Answers;
}): ChatMode {
  const blob = conversationBlob(args.message, args.history);
  const sticky = args.answers._chatMode;

  if (sticky === "seller") return "seller";
  if (sticky === "buyer_property") return "buyer_property";

  if (sticky === "buyer_search") {
    const hasAddr =
      looksLikeCivicAddress(args.message) ||
      filled(args.answers, "streetAddress") ||
      /\b(property at|propriété au|propriete au|buying the property at)\s*\d/i.test(
        blob
      );
    if (hasAddr && buySignals(blob)) return "buyer_property";
    return "buyer_search";
  }

  if (args.answers._chatIntake === "1" && !sticky) {
    return "seller";
  }

  const msg = args.message.toLowerCase();
  const buy = buySignals(blob);
  const sell = sellSignals(blob);
  const estimate = sellerEstimateSignals(blob) || sellerEstimateSignalsFr(blob);

  if (sell && !buy) return "seller";
  if (estimate && !buy) return "seller";

  if (sell && buy) {
    if (/\b(buy|purchase|offer|acheter|offre)\b/.test(msg)) {
      return filled(args.answers, "streetAddress") || looksLikeCivicAddress(args.message)
        ? "buyer_property"
        : "buyer_search";
    }
    return "seller";
  }

  if (buy) {
    const hasAddr =
      looksLikeCivicAddress(args.message) ||
      filled(args.answers, "streetAddress") ||
      /\b(property at|propriété au|propriete au)\s*\d/i.test(blob);
    if (hasAddr) return "buyer_property";
    if (
      buyerEvaluateOnePropertySignals(blob) &&
      !buyerSearchOnlySignals(blob)
    ) {
      return "buyer_property";
    }
    if (/\b(afford|budget|what can i|combien puis-je)\b/.test(blob)) {
      return "buyer_search";
    }
    if (looksLikeCivicAddress(args.message)) return "buyer_property";
    return "buyer_search";
  }

  if (looksLikeCivicAddress(args.message)) {
    if (estimate || sell) return "seller";
    return "market";
  }

  return "market";
}

export function isBuyerMode(mode: ChatMode): mode is "buyer_property" | "buyer_search" {
  return mode === "buyer_property" || mode === "buyer_search";
}