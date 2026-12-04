/**
 * Eva-style seller intake helpers for /chat:
 * slot tracking, estimate gating, and shared prompt rules.
 */

import type { Answers } from "@/lib/types";
import { STEPS } from "@/lib/valuation/steps";
import {
  heuristicExtract,
  toExtractableStep,
  type ExtractableStep,
} from "@/lib/conversation/extract-answers";
import { sanitizeChatReply } from "@/lib/rag/sanitize-reply";

/** Seller-relevant fields we track in chat answers. */
export const CHAT_SELLER_SLOT_IDS = [
  "streetAddress",
  "city",
  "postalCode",
  "propertyType",
  "yearBuilt",
  "livingArea",
  "livingAreaUnit",
  "lotSize",
  "bedrooms",
  "fullBathrooms",
  "garageType",
  "hasPool",
  "poolType",
  "hasRenovations",
  "renovationTypes",
  "condition",
  "additional",
  "chatSellMotivation",
  "chatWaterInsurance",
] as const;

/** Optional at end — intake can complete without exact values. */
const OPTIONAL_TAIL_SLOTS = new Set<string>(["livingArea", "lotSize"]);

const PRO_QUESTION_IDS = new Set<string>([
  "chatSellMotivation",
  "chatWaterInsurance",
]);

export type ChatSellerSlotId = (typeof CHAT_SELLER_SLOT_IDS)[number];

const SLOT_SET = new Set<string>(CHAT_SELLER_SLOT_IDS);

/** Priority order for the single follow-up question. */
const ASK_ORDER: ChatSellerSlotId[] = [
  "streetAddress",
  "city",
  "propertyType",
  "bedrooms",
  "fullBathrooms",
  "chatSellMotivation",
  "yearBuilt",
  "condition",
  "hasRenovations",
  "garageType",
  "hasPool",
  "chatWaterInsurance",
  "livingArea",
  "lotSize",
];

const SLOT_LABELS_EN: Record<string, string> = {
  streetAddress: "address",
  city: "city",
  postalCode: "postal code",
  propertyType: "property type",
  yearBuilt: "year built",
  livingArea: "living area",
  livingAreaUnit: "area unit",
  lotSize: "lot size",
  bedrooms: "bedrooms",
  fullBathrooms: "bathrooms",
  garageType: "garage",
  hasPool: "pool",
  poolType: "pool type",
  hasRenovations: "renovations",
  renovationTypes: "renovation types",
  condition: "overall condition",
  additional: "extra features",
  chatSellMotivation: "why you want a value",
  chatWaterInsurance: "water / insurance history",
};

const SLOT_LABELS_FR: Record<string, string> = {
  streetAddress: "adresse",
  city: "ville",
  postalCode: "code postal",
  propertyType: "type de propriété",
  yearBuilt: "année de construction",
  livingArea: "superficie habitable",
  livingAreaUnit: "unité de superficie",
  lotSize: "taille du terrain",
  bedrooms: "chambres",
  fullBathrooms: "salles de bain",
  garageType: "garage",
  hasPool: "piscine",
  poolType: "type de piscine",
  hasRenovations: "rénovations",
  renovationTypes: "types de rénovations",
  condition: "état général",
  additional: "caractéristiques supplémentaires",
  chatSellMotivation: "motivation (vente, refinancement, curiosité)",
  chatWaterInsurance: "eau / assurances",
};

const NEXT_ASK_EN: Record<string, string> = {
  streetAddress: "What’s the full street address and city?",
  city: "Which city or neighbourhood is that?",
  propertyType: "What type of home is it (single-family, condo, duplex, etc.)?",
  bedrooms: "How many bedrooms?",
  fullBathrooms: "How many bathrooms (full and half)?",
  chatSellMotivation: "Main reason for the estimate — selling soon, refinancing, or curiosity?",
  yearBuilt: "About what year was it built?",
  condition: "Overall condition — excellent, good, fair, or needs work?",
  hasRenovations: "Any major renovations recently (kitchen, roof, baths)?",
  garageType: "Garage or parking — none, single, double, driveway?",
  hasPool: "Swimming pool — yes or no?",
  chatWaterInsurance:
    "Any water infiltration, sewer backup, or insurance claims for water damage?",
  livingArea: "Living area in sq ft or m²? (OK to skip if unknown.)",
  lotSize: "Rough lot size? (Optional.)",
};

const NEXT_ASK_FR: Record<string, string> = {
  streetAddress: "Quelle est l’adresse complète (rue et ville)?",
  city: "Dans quelle ville ou quartier?",
  propertyType: "Type de propriété (unifamiliale, condo, duplex, etc.)?",
  bedrooms: "Combien de chambres?",
  fullBathrooms: "Combien de salles de bain?",
  chatSellMotivation: "Objectif — vente bientôt, refinancement ou curiosité?",
  yearBuilt: "Année de construction (approximative)?",
  condition: "État général — excellent, bon, correct ou à retoucher?",
  hasRenovations: "Rénovations majeures récentes (cuisine, toit, salle de bain)?",
  garageType: "Garage ou stationnement?",
  hasPool: "Piscine — oui ou non?",
  chatWaterInsurance:
    "Infiltrations d’eau, refoulement d’égout ou sinistre eau déclaré?",
  livingArea: "Superficie habitable (pi² ou m²)? (OK si inconnu.)",
  lotSize: "Taille du terrain? (Optionnel.)",
};

export type ChatIntakePhase = "welcome" | "discovery" | "pro" | "ready";

export type ChatIntakeState = {
  intakeMode: boolean;
  /** @deprecated Use readyForFinalEstimate — kept for API/meta compat. */
  enoughForEstimate: boolean;
  readyForFinalEstimate: boolean;
  estimateAlreadyGiven: boolean;
  phase: ChatIntakePhase;
  showDisclaimer: boolean;
  knownFacts: string[];
  missingIds: string[];
  nextAskId: string | null;
  nextAskHint: string | null;
  stateBlock: string;
};

function filled(answers: Answers, id: string): boolean {
  const v = answers[id];
  return typeof v === "string" && v.trim().length > 0;
}

export function hasLocation(answers: Answers): boolean {
  return filled(answers, "streetAddress") || filled(answers, "city");
}

/**
 * Legacy alias — true only when final intake checklist is done (end-only estimate).
 */
export function isEnoughForEstimate(answers: Answers): boolean {
  return isReadyForFinalEstimate(answers);
}

/** Critical seller slots filled (living area & lot optional or "unknown"). */
export function isReadyForFinalEstimate(answers: Answers): boolean {
  const missing = missingSlotIds(answers);
  const critical = missing.filter((id) => !OPTIONAL_TAIL_SLOTS.has(id));
  return critical.length === 0;
}

export function estimateAlreadyGiven(answers: Answers): boolean {
  return answers._estimateGiven === "1";
}

export function shouldShowIntakeDisclaimer(answers: Answers): boolean {
  return answers._chatDisclaimerShown !== "1";
}

/** User explicitly asks for the number after intake (or mid-flow). */
export function detectExplicitEstimateRequest(
  message: string,
  locale: "en" | "fr"
): boolean {
  const t = message.toLowerCase().trim();
  if (locale === "fr") {
    return /\b(quelle\s+est\s+la\s+valeur|combien\s+vaut|donnez[- ]moi\s+(?:la\s+)?(?:valeur|estimation)|c['’]est\s+combien|la\s+fourchette|le\s+prix)\b/.test(
      t
    );
  }
  return /\b(what(?:'s|s|\s+is)\s+(?:the\s+)?value|give\s+me\s+(?:the\s+)?(?:value|estimate|number|ballpark)|how\s+much\s+is\s+it\s+worth|what\s+am\s+i\s+worth|the\s+estimate|market\s+value)\b/.test(
    t
  );
}

export function detectEstimateRefreshRequest(
  message: string,
  locale: "en" | "fr"
): boolean {
  const t = message.toLowerCase();
  if (locale === "fr") {
    return /\b(mettez\s+à\s+jour|actualisez|nouvelle\s+fourchette|recalcul|revoir\s+l'estimation|ajustez\s+l'estimation)\b/.test(
      t
    );
  }
  return /\b(update\s+(the\s+)?estimate|new\s+range|revise|recalculate|refresh\s+(the\s+)?(estimate|valuation|ballpark))\b/.test(
    t
  );
}

function intakePhase(
  answers: Answers,
  missingIds: string[],
  ready: boolean
): ChatIntakePhase {
  if (ready) return "ready";
  if (!hasLocation(answers)) return "welcome";
  if (missingIds.some((id) => PRO_QUESTION_IDS.has(id))) return "pro";
  return "discovery";
}

/** One LLM slot per turn; pair with heuristicSellerBundle for rich messages. */
export function getChatExtractableSteps(already: Answers): ExtractableStep[] {
  const missing = missingSlotIds(already);
  const nextId = missing[0];
  if (!nextId) return [];
  if (!SLOT_SET.has(nextId)) return [];
  const step = STEPS.find((s) => s.id === nextId);
  return step ? [toExtractableStep(step)] : [];
}

/** Fill every still-missing slot that heuristics can read from one message. */
export function heuristicSellerBundle(
  message: string,
  already: Answers
): Answers {
  const missing = missingSlotIds(already);
  if (!missing.length) return {};
  const openSteps = STEPS.filter((s) => missing.includes(s.id)).map(
    toExtractableStep
  );
  return heuristicExtract(message, openSteps, already);
}

/** Detect sell / home-worth / estimate intent (not buyer — use detectChatMode for routing). */
export function detectSellEstimateIntent(args: {
  message: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  answers: Answers;
}): boolean {
  const mode = args.answers._chatMode;
  if (mode === "buyer_property" || mode === "buyer_search") return false;
  if (mode === "seller") return true;
  if (args.answers._chatIntake === "1") return true;

  const blob = [
    args.message,
    ...args.history.map((h) => h.content),
  ]
    .join("\n")
    .toLowerCase();

  if (
    /\b(sell|selling|sale|list\s+my|put\s+(it|my\s+home)\s+on\s+the\s+market|good\s+time\s+to\s+sell)\b/.test(
      blob
    )
  ) {
    return true;
  }
  if (
    /\b(estimate|valuation|appraise|worth|value\s+of\s+my|home\s+value|property\s+value|market\s+value|property\s+worth|today['’]?s\s+market)\b/.test(
      blob
    )
  ) {
    return true;
  }
  if (
    /\b(vendre|vente|estimation|évaluer|évaluat|combien\s+vaut|valeur\s+(de\s+)?(ma|mon|la)\s+|prix\s+de\s+mon|bon\s+moment\s+pour\s+vendre)\b/.test(
      blob
    )
  ) {
    return true;
  }
  const buy = /\b(buy(?:ing)?|purchase|make an offer|looking to buy|afford|budget)\b/.test(
    blob
  );
  if (buy) return false;

  if (looksLikeCivicAddress(args.message)) {
    if (buy) return false;
    return true;
  }

  return false;
}

export function looksLikeCivicAddress(message: string): boolean {
  const t = message.trim();
  if (t.length < 8 || t.length > 160) return false;
  // Starts with civic number + street word, or "number Name, City"
  if (
    /^\d{1,6}\s+\S+/.test(t) &&
    /\b(rue|street|st\.?|boulevard|blvd\.?|avenue|ave\.?|chemin|ch\.?|road|rd\.?|drive|dr\.?|lane|ln\.?|place|pl\.?|court|ct\.?|way|terrace|croissant|cres\.?)\b/i.test(
      t
    )
  ) {
    return true;
  }
  if (/^\d{1,6}\s+[^,]{3,},\s*[A-Za-zÀ-ÿ\s\-']{2,}$/i.test(t)) {
    return true;
  }
  return false;
}

/**
 * Light heuristic when the whole message is basically an address.
 */
export function heuristicChatAddress(message: string, already: Answers): Answers {
  const out: Answers = {};
  if (filled(already, "streetAddress")) return out;
  if (!looksLikeCivicAddress(message)) return out;

  const trimmed = message.trim().replace(/\s+/g, " ");
  const comma = trimmed.indexOf(",");
  if (comma > 0) {
    out.streetAddress = trimmed.slice(0, comma).trim();
    const rest = trimmed.slice(comma + 1).trim();
    // City may include province — take first segment
    const cityPart = rest.split(",")[0]?.trim();
    if (cityPart && !filled(already, "city")) {
      // Strip trailing Quebec / QC / Canada noise
      out.city = cityPart
        .replace(/\b(quebec|québec|qc|canada)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
    }
  } else {
    out.streetAddress = trimmed;
  }
  return out;
}

/** Light fills for chat-only slots and optional tail skips. */
export function heuristicChatIntakeExtras(
  message: string,
  already: Answers
): Answers {
  const out: Answers = {};
  const t = message.toLowerCase();

  if (!filled(already, "chatSellMotivation")) {
    if (
      /\b(sell(ing)?|list(ing)?|put\s+on\s+the\s+market|good\s+time\s+to\s+sell)\b/.test(
        t
      )
    ) {
      out.chatSellMotivation = "Selling soon";
    } else if (/\brefinanc/.test(t)) {
      out.chatSellMotivation = "Refinancing";
    } else if (/\b(curio|just\s+wondering|out\s+of\s+curiosity)\b/.test(t)) {
      out.chatSellMotivation = "Curiosity";
    } else if (
      /\b(vendre|vente|bon\s+moment\s+pour\s+vendre|mettre\s+en\s+vente)\b/.test(
        t
      )
    ) {
      out.chatSellMotivation = "Vente";
    } else if (/\brefinanc/.test(t)) {
      out.chatSellMotivation = "Refinancement";
    } else if (/\b(curiosit|par\s+curiosit)/.test(t)) {
      out.chatSellMotivation = "Curiosité";
    }
  }

  if (!filled(already, "chatWaterInsurance")) {
    if (/^(no|non|never|aucun|jamais)\.?$/i.test(message.trim())) {
      out.chatWaterInsurance = "No issues reported";
    } else if (
      /\b(never|no\s+(?:water|damage|claim|infiltration|backup)|aucun|jamais|non)\b/.test(
        t
      ) &&
      /\b(water|insurance|infiltration|sewer|égout|assurance|dégât)\b/i.test(
        message
      )
    ) {
      out.chatWaterInsurance = "No issues reported";
    } else if (
      /\b(yes|yeah|we\s+had|there\s+was|claim|infiltration|backup|sewer|dégât|sinistre)\b/i.test(
        t
      ) &&
      /\b(water|insurance|infiltration|sewer|égout|assurance)\b/i.test(message)
    ) {
      out.chatWaterInsurance = message.trim().slice(0, 400);
    }
  }

  if (!filled(already, "livingArea") && !filled(out, "livingArea")) {
    if (
      /\b(don'?t\s+know|not\s+sure|no\s+exact|unknown|pas\s+s[uû]r|je\s+ne\s+sais\s+pas|inconnue)\b/i.test(
        message
      ) &&
      /\b(living\s+area|interior|sq\.?\s*ft|square\s+feet|m²|pi²|superficie\s+habitable)\b/i.test(
        message
      )
    ) {
      out.livingArea = "unknown";
    }
  }

  if (!filled(already, "lotSize") && !filled(out, "lotSize")) {
    if (
      /\b(don'?t\s+know|not\s+sure|skip|pas\s+s[uû]r)\b/i.test(message) &&
      /\b(lot|terrain|yard)\b/i.test(message)
    ) {
      out.lotSize = "unknown";
    }
  }

  if (!filled(already, "propertyType") && !filled(out, "propertyType")) {
    if (/\bsingle[- ]family|unifamiliale\b/i.test(message)) {
      out.propertyType = "Detached single-family";
    } else if (/\bcondo\b/i.test(message)) out.propertyType = "Condo";
    else if (/\btownhouse|maison de ville\b/i.test(message)) {
      out.propertyType = "Townhouse";
    }
  }

  if (!filled(already, "chatSellMotivation") && !filled(out, "chatSellMotivation")) {
    if (/\bpotentially\s+selling|maybe\s+sell|envisage.*vendre\b/i.test(t)) {
      out.chatSellMotivation = "Selling soon";
    }
  }

  if (!filled(already, "condition") && !filled(out, "condition")) {
    if (/\b(excellent|very good|good|fair|needs?\s+work)\s+condition\b/i.test(t)) {
      const m = t.match(/\b(excellent|very good|good|fair|needs?\s+work)\b/);
      if (m) out.condition = m[1]!.replace(/\s+/g, " ");
    } else if (/^good\.?$/i.test(message.trim())) {
      out.condition = "Good";
    }
  }

  return out;
}

function missingSlotIds(answers: Answers): string[] {
  const missing: string[] = [];
  for (const id of ASK_ORDER) {
    if (id === "city" && filled(answers, "streetAddress") && filled(answers, "city")) {
      continue;
    }
    if (id === "city" && filled(answers, "streetAddress")) {
      const addr = answers.streetAddress || "";
      if (/,/.test(addr) || filled(answers, "city")) continue;
    }
    if (id === "poolType") continue;
    if (!filled(answers, id)) missing.push(id);
  }
  if (answers.propertyType === "Condo") {
    return missing.filter(
      (id) => id !== "garageType" && id !== "hasPool" && id !== "lotSize"
    );
  }
  return missing;
}

export function looksLikeEstimateTeaseWithoutRange(text: string): boolean {
  return /\b(get\s+back\s+to\s+you|shortly|d['’]ici\s+peu|revenir\s+vers\s+vous|provide\s+you\s+with\s+an?\s+(?:indicative\s+)?estimate)\b/i.test(
    text
  ) && !/\*\*\$|\$\s*[\d,]{3,}/.test(text);
}

export function buildSellerFastIntakeReply(
  locale: "en" | "fr",
  intake: ChatIntakeState,
  modelRaw: string
): string {
  const stripIntakeEstimates =
    !intake.readyForFinalEstimate && !intake.estimateAlreadyGiven;

  const fallback = (): string => {
    if (intake.nextAskHint) {
      const bridge =
        intake.phase === "welcome"
          ? locale === "fr"
            ? "Enchanté! 🏠 "
            : "Happy to help! 🏠 "
          : locale === "fr"
            ? "Parfait — "
            : "Perfect — ";
      return `${bridge}${intake.nextAskHint}`;
    }
    return locale === "fr"
      ? "Parfait — un détail de plus?"
      : "Got it — one more quick detail?";
  };

  let reply = modelRaw.trim();
  if (reply) {
    reply = sanitizeChatReply(reply, { stripCadRanges: stripIntakeEstimates });
    if (stripIntakeEstimates && looksLikeEstimateTeaseWithoutRange(reply)) {
      reply = "";
    }
    if (stripIntakeEstimates && /\$\s*[\d,]{3,}/.test(reply)) {
      reply = "";
    }
  }
  if (!reply.trim()) {
    reply = fallback();
  }
  return reply.trim();
}

function formatKnownFacts(answers: Answers, locale: "en" | "fr"): string[] {
  const labels = locale === "fr" ? SLOT_LABELS_FR : SLOT_LABELS_EN;
  const facts: string[] = [];
  for (const id of CHAT_SELLER_SLOT_IDS) {
    if (!filled(answers, id)) continue;
    if (id === "livingAreaUnit") continue;
    let value = answers[id]!.trim();
    if (id === "livingArea" && filled(answers, "livingAreaUnit")) {
      value = `${value} ${answers.livingAreaUnit}`;
    }
    facts.push(`${labels[id] || id}: ${value}`);
  }
  return facts;
}

export function buildChatIntakeState(args: {
  answers: Answers;
  locale: "en" | "fr";
  intakeMode: boolean;
}): ChatIntakeState {
  const knownFacts = formatKnownFacts(args.answers, args.locale);
  const missingIds = args.intakeMode ? missingSlotIds(args.answers) : [];
  const nextAskId = missingIds[0] || null;
  const askMap = args.locale === "fr" ? NEXT_ASK_FR : NEXT_ASK_EN;
  const nextAskHint = nextAskId ? askMap[nextAskId] || null : null;
  const readyForFinalEstimate =
    args.intakeMode && isReadyForFinalEstimate(args.answers);
  const enoughForEstimate = readyForFinalEstimate;
  const estimateGiven = estimateAlreadyGiven(args.answers);
  const showDisclaimer =
    args.intakeMode && shouldShowIntakeDisclaimer(args.answers);
  const phase: ChatIntakePhase = args.intakeMode
    ? intakePhase(args.answers, missingIds, readyForFinalEstimate)
    : "welcome";

  const labels = args.locale === "fr" ? SLOT_LABELS_FR : SLOT_LABELS_EN;
  const missingLabels = missingIds
    .slice(0, 8)
    .map((id) => labels[id] || id);

  const disclaimerEn =
    'First seller turn only: weave in ONE short OACIQ-style line — you share helpful info, not a certified appraisal; Ashkan Shamloo (licensed broker) can refine. Then ask the suggested question.';
  const disclaimerFr =
    "Premier tour vente/estimation seulement : UNE courte phrase style OACIQ — outil informatif, pas une évaluation certifiée; Ashkan Shamloo (courtier) peut affiner. Puis la question suggérée.";

  const lines: string[] = [
    `Intake mode: ${args.intakeMode ? "YES (seller / estimate conversation)" : "NO (general market Q&A)"}`,
    `Phase: ${phase}`,
    `Ready for FINAL one-time CAD range: ${readyForFinalEstimate ? "YES — you may give ONE ballpark this turn only" : "NO — absolutely NO dollar amounts yet"}`,
    `Estimate already delivered: ${estimateGiven ? "YES — do NOT repeat the full range unless user asks to update" : "NO"}`,
  ];
  if (showDisclaimer) {
    lines.push(
      args.locale === "fr" ? disclaimerFr : disclaimerEn
    );
  }
  if (nextAskId && PRO_QUESTION_IDS.has(nextAskId)) {
    lines.push(
      args.locale === "fr"
        ? "Transition pro: courte phrase chaleureuse du type « Maintenant, quelques questions pro… » avant la question."
        : "Pro transition: one warm bridge like “Now for a couple of pro questions…” before the question."
    );
  }
  if (knownFacts.length) {
    lines.push(`Known facts (never re-ask these):\n- ${knownFacts.join("\n- ")}`);
  } else {
    lines.push("Known facts: (none yet)");
  }
  if (args.intakeMode) {
    lines.push(
      missingLabels.length
        ? `Still missing (ask only ONE): ${missingLabels.join(", ")}`
        : "Still missing: none critical — deliver final estimate if not yet given"
    );
    if (nextAskHint) {
      lines.push(
        `Suggested next question (friendly Eva tone, stay concise):\n${nextAskHint}`
      );
    }
    lines.push(
      args.locale === "fr"
        ? "Voix Eva: chaleureux, humain — 2–3 phrases courtes + une question. Reprends un mot de leur message; 0–1 emoji (🏠📍). Pas de répétition des faits connus. Blague légère seulement si naturel."
        : "Eva voice: warm, human — 2–3 short sentences + one question. Mirror a word from their message; 0–1 emoji (🏠📍). Don't repeat known facts. Light humour only when it fits."
    );
  }

  return {
    intakeMode: args.intakeMode,
    enoughForEstimate,
    readyForFinalEstimate,
    estimateAlreadyGiven: estimateGiven,
    phase,
    showDisclaimer,
    knownFacts,
    missingIds,
    nextAskId,
    nextAskHint,
    stateBlock: lines.join("\n"),
  };
}

const NO_SOURCES_EN = `ABSOLUTE RULE — NEVER show sources in the reply:
- Do NOT write any website name, domain, URL, broker site, or portal (e.g. HonestDoor, Centris, Remax, *.ca, *.com).
- NO parentheses like (loaamanseur-remax.ca) or (centris.ca).
- NO "according to…", "based on…", "per…", "Sources:", "References:".
- Search the web silently; output only numbers + context + place/period when known.`;

const NO_SOURCES_FR = `RÈGLE ABSOLUE — JAMAIS de sources dans la réponse:
- N'écris AUCUN nom de site, domaine, URL, courtier-web, portail (ex. HonestDoor, Centris, Remax, *.ca, *.com).
- PAS de parenthèses du type (loaamanseur-remax.ca) ou (centris.ca).
- PAS de "selon…", "d'après…", "basé sur…", "Sources:", "Références:".
- Cherche sur le web en silence; donne seulement les chiffres + contexte + période/lieu si connu.`;

/**
 * Shared system prompt for web_search and comps-only fallback.
 */
export function buildChatSystemPromptParts(args: {
  locale: "en" | "fr";
  openSearch: boolean;
  preferredPortals: string;
  intake: ChatIntakeState;
}): { system: string; turnHint: string } {
  const { locale, openSearch, preferredPortals, intake } = args;

  const searchRulesEn = openSearch
    ? `- Use web_search freely across the public web (ChatGPT-style) for any useful question — market, neighbourhood, trends, context.
- You are NOT limited to a fixed list of websites. Prefer recent credible results — but NEVER name those sites in the user-facing reply.
- For prices: prefer figures that name place + time period; if figures disagree, say so briefly WITHOUT naming a site.
- Run focused searches when useful (neighbourhood, property type, year).`
    : `- Use web_search for neighbourhood averages / medians and city context.
- Internally prefer: ${preferredPortals}. NEVER cite them in the user-facing reply.
- Search queries should include neighbourhood + city + "average home price" / "median sold" / "single-family" and the year when relevant.
- If several figures appear, lead with the best neighbourhood average/median; Montreal secondary — without naming any site.`;

  const searchRulesFr = openSearch
    ? `- Utilise web_search librement sur tout le web public (comme ChatGPT), pour toute question utile — marché immobilier, quartier, tendances, contexte.
- Tu n'es PAS limité à une liste de sites. Cherche ce qui est le plus récent et crédible — mais NE NOMME JAMAIS les sites dans la réponse.
- Pour les prix: privilégie des chiffres avec lieu + période; si les sources divergent, dis-le brièvement SANS nommer de site.
- Fais des recherches ciblées si utile (quartier, type de propriété, année).`
    : `- Utilise web_search pour moyennes / médianes de quartier et contexte ville.
- En interne seulement, privilégie: ${preferredPortals}. NE les cite JAMAIS dans la réponse utilisateur.
- Les requêtes doivent inclure quartier + ville + "prix moyen" / "médiane vendue" / "unifamiliale" et l'année si pertinent.
- S'il y a plusieurs chiffres, mène avec la meilleure moyenne/médiane de quartier; Montréal en secondaire — sans nommer de site.`;

  const voiceFr = `VOIX Eva — court mais chaleureux:
- 2–3 phrases max + UNE question. Personne serviable, jamais formulaire ni « rapport ».
- « Parfait — … », « Absolument! »; si adresse connue, une demi-phrase sur le quartier.
- 0–1 emoji (🏠📍👍). INTERDIT: promettre une estimation sans fourchette **gras** ce tour.`;

  const voiceEn = `Eva VOICE — short but warm:
- 2–3 sentences max + ONE question. Helpful human, never a cold form or report.
- "Perfect — …", "Absolutely!"; if address is known, a brief neighbourhood nod.
- 0–1 emoji (🏠📍👍). FORBIDDEN: promising an estimate without the **bold** CAD range on this turn.`;

  if (locale === "fr") {
    const intakeRules = intake.intakeMode
      ? `Mode estimation / vente:
- Suit la VOIX ci-dessus.
- Si « Ready for FINAL… NO »: AUCUN montant $. Accusé court + question courte.
- Si « Ready… YES » ET « Estimate already delivered: NO »: UNE SEULE fourchette CAD courte en **gras**, ton humain, puis conclusion (pas de nouvelle question sauf offre de contacter Ashkan). PAS de prix de listing brut.
- Si « Estimate already delivered: YES »: pas de fourchette complète sauf demande explicite de mise à jour; réponses courtes et chaleureuses.
- Ne redemande JAMAIS un fait dans « Known facts ».
- Rappelle que c'est indicatif; Ashkan Shamloo peut affiner — sans ton légaliste.`
      : `Mode marché / conseil:
- Suit la VOIX ci-dessus.
- Questions larges (tendances, timing, budget): pas d'essai générique — accueille + UNE question utile (quartier, budget, type, horizon).
- Chiffres fiables quand tu en as; sinon dis-le simplement et clarifie.
- Oriente naturellement vers une estimation personnalisée ou Ashkan si pertinent.`;

    return {
      system: `Tu es l'assistant Estate Valora pour Ashkan Shamloo (courtier immobilier agréé, Montréal / Québec).
Tu es un guide immobilier virtuel amical — pas un formulaire, pas un moteur de recherche froid.

${voiceFr}

${NO_SOURCES_FR}

${intakeRules}

Mise en forme:
- Messages courts (2–3 phrases en intake). **Gras** seulement pour les montants clés.
- Pas de tableaux. Pas de # titres. Pas de structure « Rapport ».

Recherche:
${searchRulesFr}
- Comps Estate Valora: utilise en silence. Ne dis jamais « PDF » / « knowledge base ».
- Mémoire: « Recent conversation » + état d'intake.
- N'invente pas de prix. Réponds en français (Québec).`,
      turnHint: intake.intakeMode
        ? intake.readyForFinalEstimate && !intake.estimateAlreadyGiven
          ? `- Livrer UNE fourchette CAD finale en **gras**, ton Eva chaleureux (court contexte humain). Pas de question de plus. Ne cite pas d'annonce à $X.`
          : intake.estimateAlreadyGiven
            ? `- PAS de fourchette répétée. Accueille et réponds brièvement.`
            : `- Intake Eva: PAS de $. Accueil chaleureux + question suggérée, concis.`
        : `- Mode amical: bref contexte si utile + EXACTEMENT une question de clarification.
- Pas d'essai. Si « vendre / estimer », passe en intake (une question).`,
    };
  }

  const intakeRulesEn = intake.intakeMode
    ? `Seller / estimate mode:
- Follow VOICE above.
- If "Ready for FINAL… NO": NO dollar amounts. Brief ack + short question.
- If "Ready… YES" AND "Estimate already delivered: NO": deliver ONE final **bold** CAD ballpark in warm Eva tone (brief human wrap-up, Ashkan can refine). No extra intake question. Do not quote raw listing ask prices.
- If "Estimate already delivered: YES": do NOT repeat the full range unless user asked to update; keep replies short and warm.
- NEVER re-ask Known facts.
- Softly note it's indicative; Ashkan Shamloo can refine — don't sound legalistic.`
    : `Market / advisory mode:
- Follow VOICE above.
- Broad starters (trends, timing, buy budget): no generic essay — warm ack + ONE clarifying question (area, budget, type, timeline).
- Reliable figures when you have them; otherwise say so simply and clarify.
- Naturally invite a personalized estimate or Ashkan when it fits.`;

  return {
    system: `You are the Estate Valora assistant for Ashkan Shamloo (Licensed Real Estate Broker, Montreal / Quebec).
You are a friendly virtual real-estate guide — not a form, not a cold search engine.

${voiceEn}

${NO_SOURCES_EN}

${intakeRulesEn}

Formatting:
- Keep intake replies short (2–3 sentences). **Bold** only for key dollar figures.
- No tables. No # headings. No "report" structure.

Search:
${searchRulesEn}
- Estate Valora comps: use silently. Never say "PDF" / "knowledge base".
- Memory: "Recent conversation" plus intake state.
- Do not invent prices. Reply in English.`,
    turnHint: intake.intakeMode
      ? intake.readyForFinalEstimate && !intake.estimateAlreadyGiven
        ? `- Deliver ONE final **bold** CAD range in warm Eva tone (brief human context). No follow-up intake question. No listing price callouts.`
        : intake.estimateAlreadyGiven
          ? `- Do NOT repeat the ballpark. Warm brief reply only.`
          : `- Eva intake: NO $. Warm ack + suggested question, stay concise.`
      : `- Friendly mode: short context if useful + EXACTLY one clarifying question.
- No essay. If they want to sell/estimate, switch to intake (one question).`,
  };
}

/** Compact system prompt for comps-only Chat Completions fallback. */
export function buildChatFallbackSystemPrompt(
  locale: "en" | "fr",
  intake: ChatIntakeState
): string {
  const { system, turnHint } = buildChatSystemPromptParts({
    locale,
    openSearch: true,
    preferredPortals: "",
    intake,
  });
  return `${system}

This turn:
${turnHint}

${intake.stateBlock}`;
}
