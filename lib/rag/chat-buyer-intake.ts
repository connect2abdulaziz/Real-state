/**
 * Buyer intake: evaluate one property (fair price) or search / budget fit.
 */

import type { Answers } from "@/lib/types";
import { STEPS } from "@/lib/valuation/steps";
import {
  toExtractableStep,
  type ExtractableStep,
} from "@/lib/conversation/extract-answers";
import type { ChatMode } from "@/lib/rag/chat-mode";
import type { ChatIntakeState } from "@/lib/rag/chat-intake";
import { hasLocation } from "@/lib/rag/chat-intake";
import { sanitizeChatReply } from "@/lib/rag/sanitize-reply";

const PROPERTY_OPTIONAL = new Set<string>([
  "livingArea",
  "lotSize",
  "chatListPrice",
  "hasRenovations",
]);
const SEARCH_OPTIONAL = new Set<string>(["chatBuyConditionPref", "fullBathrooms"]);

const SHARED_PROPERTY_SLOTS = [
  "streetAddress",
  "city",
  "propertyType",
  "bedrooms",
  "fullBathrooms",
  "yearBuilt",
  "condition",
  "hasRenovations",
  "garageType",
  "hasPool",
  "livingArea",
  "lotSize",
] as const;

const PROPERTY_ONLY_SLOTS = [
  "chatBuyMotivation",
  "chatListPrice",
] as const;

const SEARCH_ONLY_SLOTS = [
  "chatBuyBudget",
  "chatBuyTimeline",
  "chatBuyPriorities",
  "chatBuyConditionPref",
] as const;

export const CHAT_BUYER_PROPERTY_SLOT_IDS = [
  ...SHARED_PROPERTY_SLOTS,
  ...PROPERTY_ONLY_SLOTS,
] as const;

export const CHAT_BUYER_SEARCH_SLOT_IDS = [
  "chatBuyBudget",
  "city",
  "propertyType",
  "bedrooms",
  "fullBathrooms",
  ...SEARCH_ONLY_SLOTS.filter((id) => id !== "chatBuyBudget"),
] as const;

const PROPERTY_ASK_ORDER = [
  "streetAddress",
  "city",
  "propertyType",
  "bedrooms",
  "fullBathrooms",
  "chatBuyMotivation",
  "chatListPrice",
  "yearBuilt",
  "condition",
  "hasRenovations",
  "garageType",
  "hasPool",
  "livingArea",
  "lotSize",
] as const;

const SEARCH_ASK_ORDER = [
  "chatBuyBudget",
  "city",
  "propertyType",
  "bedrooms",
  "fullBathrooms",
  "chatBuyTimeline",
  "chatBuyPriorities",
  "chatBuyConditionPref",
] as const;

const SLOT_SET_PROPERTY = new Set<string>(CHAT_BUYER_PROPERTY_SLOT_IDS);
const SLOT_SET_SEARCH = new Set<string>(CHAT_BUYER_SEARCH_SLOT_IDS);

function filled(answers: Answers, id: string): boolean {
  const v = answers[id];
  return typeof v === "string" && v.trim().length > 0;
}

export type BuyerIntakePhase = "welcome" | "discovery" | "ready";

export type BuyerIntakeState = {
  variant: "buyer_property" | "buyer_search";
  intakeMode: true;
  readyForFinalSummary: boolean;
  summaryAlreadyGiven: boolean;
  phase: BuyerIntakePhase;
  showDisclaimer: boolean;
  knownFacts: string[];
  missingIds: string[];
  nextAskId: string | null;
  nextAskHint: string | null;
  stateBlock: string;
};

export function buyerSummaryAlreadyGiven(answers: Answers): boolean {
  return answers._buyerSummaryGiven === "1";
}

export function shouldShowBuyerDisclaimer(answers: Answers): boolean {
  return answers._chatBuyerDisclaimerShown !== "1";
}

export function detectBuyerSummaryRefresh(
  message: string,
  locale: "en" | "fr"
): boolean {
  const t = message.toLowerCase();
  if (locale === "fr") {
    return /\b(mettez\s+à\s+jour|résumé|actualisez|recommencez|nouvelle\s+analyse)\b/.test(
      t
    );
  }
  return /\b(update\s+(the\s+)?(summary|analysis)|refresh|new\s+summary|start\s+over|share\s+again)\b/.test(
    t
  );
}

function missingForOrder(
  answers: Answers,
  order: readonly string[],
  optional: Set<string>
): string[] {
  const missing: string[] = [];
  for (const id of order) {
    if (id === "city" && filled(answers, "streetAddress")) {
      const addr = answers.streetAddress || "";
      if (/,/.test(addr) || filled(answers, "city")) continue;
    }
    if (optional.has(id) && !filled(answers, id)) continue;
    if (!filled(answers, id)) missing.push(id);
  }
  if (answers.propertyType === "Condo") {
    return missing.filter(
      (id) => id !== "garageType" && id !== "hasPool" && id !== "lotSize"
    );
  }
  return missing;
}

export function isReadyForBuyerSummary(
  answers: Answers,
  variant: "buyer_property" | "buyer_search"
): boolean {
  const order = variant === "buyer_property" ? PROPERTY_ASK_ORDER : SEARCH_ASK_ORDER;
  const optional =
    variant === "buyer_property" ? PROPERTY_OPTIONAL : SEARCH_OPTIONAL;
  const missing = missingForOrder(answers, order, optional);
  const critical = missing.filter((id) => !optional.has(id));
  return critical.length === 0;
}

const LABELS_EN: Record<string, string> = {
  streetAddress: "address",
  city: "city or area",
  propertyType: "property type",
  bedrooms: "bedrooms",
  fullBathrooms: "bathrooms",
  chatBuyMotivation: "buyer goal",
  chatListPrice: "known asking price",
  yearBuilt: "year built",
  condition: "condition",
  hasRenovations: "renovations",
  garageType: "garage",
  hasPool: "pool",
  livingArea: "living area",
  lotSize: "lot size",
  chatBuyBudget: "purchase budget",
  chatBuyTimeline: "move timeline",
  chatBuyPriorities: "priorities",
  chatBuyConditionPref: "condition preference",
};

const LABELS_FR: Record<string, string> = {
  streetAddress: "adresse",
  city: "ville ou secteur",
  propertyType: "type de propriété",
  bedrooms: "chambres",
  fullBathrooms: "salles de bain",
  chatBuyMotivation: "objectif d'achat",
  chatListPrice: "prix demandé connu",
  yearBuilt: "année de construction",
  condition: "état",
  hasRenovations: "rénovations",
  garageType: "garage",
  hasPool: "piscine",
  livingArea: "superficie habitable",
  lotSize: "terrain",
  chatBuyBudget: "budget d'achat",
  chatBuyTimeline: "échéancier",
  chatBuyPriorities: "priorités",
  chatBuyConditionPref: "préférence d'état",
};

const NEXT_ASK_EN_PROPERTY: Record<string, string> = {
  streetAddress:
    "What’s the full address of the home you’re considering? Street, city, and neighbourhood help me judge whether the ask is in line with the market.",
  city: "Which city or neighbourhood is that in?",
  propertyType:
    "What type of property is it — detached, condo, townhouse, duplex, etc.?",
  bedrooms: "How many bedrooms does it have?",
  fullBathrooms: "How many bathrooms (full and half / powder)?",
  chatBuyMotivation:
    "What’s your goal right now — making an offer soon, still comparing, or mostly checking if the price is fair before you commit?",
  chatListPrice:
    "Do you know the **listing or asking price**? A number or “not sure yet” both work — it helps me say if it looks high, low, or typical.",
  yearBuilt:
    "About what year was it built? Ballpark is fine — we’re not at the national archives! 😂",
  condition:
    "How does the condition look — excellent, good, fair, or needs work? Recent updates (kitchen, roof) matter for value.",
  hasRenovations: "Any major renovations lately worth noting?",
  garageType: "Garage or parking situation — none, single, double, driveway?",
  hasPool: "Swimming pool — yes or no?",
  livingArea: "Do you know the interior living area (sq ft or m²)? OK to skip if unknown.",
  lotSize: "Rough lot size if you know it — optional.",
};

const NEXT_ASK_FR_PROPERTY: Record<string, string> = {
  streetAddress:
    "Quelle est l’adresse complète de la propriété que vous envisagez? Rue, ville et quartier m’aident à voir si le prix demandé est cohérent.",
  city: "Dans quelle ville ou quartier?",
  propertyType:
    "Quel type — unifamiliale, condo, maison de ville, duplex, etc.?",
  bedrooms: "Combien de chambres?",
  fullBathrooms: "Combien de salles de bain (complètes et d’eau)?",
  chatBuyMotivation:
    "Votre objectif — offre bientôt, encore en comparaison, ou surtout vérifier si le prix est raisonnable?",
  chatListPrice:
    "Connaissez-vous le **prix demandé**? Un montant ou « pas encore sûr » — les deux aident.",
  yearBuilt:
    "Année de construction approximative? Pas besoin d’être aux Archives nationales! 😂",
  condition: "État général — excellent, bon, correct, à retoucher?",
  hasRenovations: "Rénovations majeures récentes?",
  garageType: "Garage ou stationnement?",
  hasPool: "Piscine — oui ou non?",
  livingArea: "Superficie habitable (pi² ou m²)? OK de passer si inconnu.",
  lotSize: "Taille du terrain si connue — optionnel.",
};

const NEXT_ASK_EN_SEARCH: Record<string, string> = {
  chatBuyBudget:
    "What **total purchase budget** are you hoping to stay within (CAD)? Ballpark is perfect — e.g. around 700 thousand.",
  city: "Which city or areas are you open to — e.g. Montreal, specific boroughs, or flexible within the island?",
  propertyType:
    "What type are you after — detached single-family, condo, townhouse, or flexible?",
  bedrooms: "Minimum bedrooms you need?",
  fullBathrooms: "How many bathrooms would you ideally want?",
  chatBuyTimeline:
    "When are you hoping to move — next few months, 3–6 months, or flexible if the right place shows up?",
  chatBuyPriorities:
    "Any must-haves or nice-to-haves — schools, transit, backyard, energy efficiency, garage? (I won’t list live URLs, but I can point you to realistic areas.)",
  chatBuyConditionPref:
    "Prefer move-in ready, or OK with light reno if the price is right?",
};

const NEXT_ASK_FR_SEARCH: Record<string, string> = {
  chatBuyBudget:
    "Quel **budget d’achat total** (CAD) visiez-vous? Ex. environ 700 mille.",
  city: "Quelles villes ou secteurs — Montréal, arrondissements précis, ou flexible?",
  propertyType: "Type recherché — unifamiliale, condo, maison de ville, flexible?",
  bedrooms: "Nombre minimum de chambres?",
  fullBathrooms: "Combien de salles de bain idéalement?",
  chatBuyTimeline:
    "Échéancier — prochains mois, 3–6 mois, ou flexible?",
  chatBuyPriorities:
    "Priorités — écoles, transport, cour, efficacité énergétique, garage?",
  chatBuyConditionPref:
    "Prêt à emménager, ou rénovations légères acceptables?",
};

function formatFacts(answers: Answers, ids: readonly string[], locale: "en" | "fr") {
  const labels = locale === "fr" ? LABELS_FR : LABELS_EN;
  const facts: string[] = [];
  for (const id of ids) {
    if (!filled(answers, id)) continue;
    facts.push(`${labels[id] || id}: ${answers[id]!.trim()}`);
  }
  return facts;
}

export function buildBuyerIntakeState(args: {
  answers: Answers;
  locale: "en" | "fr";
  variant: "buyer_property" | "buyer_search";
}): BuyerIntakeState {
  const order =
    args.variant === "buyer_property" ? PROPERTY_ASK_ORDER : SEARCH_ASK_ORDER;
  const optional =
    args.variant === "buyer_property" ? PROPERTY_OPTIONAL : SEARCH_OPTIONAL;
  const askMap =
    args.variant === "buyer_property"
      ? args.locale === "fr"
        ? NEXT_ASK_FR_PROPERTY
        : NEXT_ASK_EN_PROPERTY
      : args.locale === "fr"
        ? NEXT_ASK_FR_SEARCH
        : NEXT_ASK_EN_SEARCH;
  const factIds =
    args.variant === "buyer_property"
      ? CHAT_BUYER_PROPERTY_SLOT_IDS
      : CHAT_BUYER_SEARCH_SLOT_IDS;

  const missingIds = missingForOrder(args.answers, order, optional);
  const nextAskId = missingIds[0] || null;
  const nextAskHint = nextAskId ? askMap[nextAskId] || null : null;
  const ready = isReadyForBuyerSummary(args.answers, args.variant);
  const summaryGiven = buyerSummaryAlreadyGiven(args.answers);
  const showDisclaimer = shouldShowBuyerDisclaimer(args.answers);
  const knownFacts = formatFacts(args.answers, factIds, args.locale);
  const labels = args.locale === "fr" ? LABELS_FR : LABELS_EN;

  let phase: BuyerIntakePhase = "discovery";
  if (ready) phase = "ready";
  else if (
    args.variant === "buyer_property" &&
    !hasLocation(args.answers)
  ) {
    phase = "welcome";
  } else if (args.variant === "buyer_search" && !filled(args.answers, "chatBuyBudget")) {
    phase = "welcome";
  }

  const disclaimerEn =
    "First buyer turn: one short line — you share helpful market context, not a certified appraisal; Ashkan Shamloo can review listings and numbers with them. No listing URLs in chat.";
  const disclaimerFr =
    "Premier tour acheteur: une phrase — contexte informatif, pas d’évaluation certifiée; Ashkan peut approfondir. Pas d’URL d’annonces.";

  const lines: string[] = [
    `Buyer mode: ${args.variant === "buyer_property" ? "evaluate one property (fair price)" : "search / budget fit"}`,
    `Ready for FINAL buyer summary: ${ready ? "YES — deliver one summary this turn only" : "NO — no full market verdict yet"}`,
    `Summary already delivered: ${summaryGiven ? "YES — do not repeat unless user asks to refresh" : "NO"}`,
  ];
  if (showDisclaimer) lines.push(args.locale === "fr" ? disclaimerFr : disclaimerEn);
  if (knownFacts.length) {
    lines.push(`Known facts:\n- ${knownFacts.join("\n- ")}`);
  }
  if (missingIds.length) {
    lines.push(
      `Still missing (one question — first): ${missingIds.slice(0, 8).map((id) => labels[id] || id).join(", ")}`
    );
  }
  if (nextAskHint) {
    lines.push(`Suggested next question:\n${nextAskHint}`);
  }
  lines.push(
    args.locale === "fr"
      ? "Voix Eva acheteur: 2–3 phrases chaleureuses + une question. Pas de questions vendeur ni d’URL. 0–1 emoji; blague légère si naturel."
      : "Eva buyer voice: 2–3 warm short sentences + one question. No seller-only questions or listing URLs. 0–1 emoji; light humour if natural."
  );

  return {
    variant: args.variant,
    intakeMode: true,
    readyForFinalSummary: ready,
    summaryAlreadyGiven: summaryGiven,
    phase,
    showDisclaimer,
    knownFacts,
    missingIds,
    nextAskId,
    nextAskHint,
    stateBlock: lines.join("\n"),
  };
}

/** One slot at a time — avoids LLM/heuristic filling far-ahead fields and early summaries. */
export function getBuyerExtractableSteps(
  already: Answers,
  variant: "buyer_property" | "buyer_search"
): ExtractableStep[] {
  const order =
    variant === "buyer_property" ? PROPERTY_ASK_ORDER : SEARCH_ASK_ORDER;
  const optional =
    variant === "buyer_property" ? PROPERTY_OPTIONAL : SEARCH_OPTIONAL;
  const missing = missingForOrder(already, order, optional);
  const nextId = missing[0];
  if (!nextId) return [];
  const set =
    variant === "buyer_property" ? SLOT_SET_PROPERTY : SLOT_SET_SEARCH;
  if (!set.has(nextId)) return [];
  const step = STEPS.find((s) => s.id === nextId);
  return step ? [toExtractableStep(step)] : [];
}

export function heuristicBuyerIntakeExtras(
  message: string,
  already: Answers,
  variant: ChatMode
): Answers {
  const out: Answers = {};
  const t = message.toLowerCase();

  if (
    (variant === "buyer_search" || variant === "buyer_property") &&
    !filled(already, "city")
  ) {
    const mtl = message.match(/\b(?:in|à)\s+(Montréal|Montreal)\b/i);
    if (mtl) {
      out.city = "Montreal";
    } else {
      const borough = message.match(
        /\b(?:in|à|around|near)\s+(Saint-[\wÀ-ÿ-]+|Laval|Longueuil|Brossard|Westmount|Verdun|LaSalle|Ahuntsic|Rosemont)\b/i
      );
      if (borough) out.city = borough[1]!.trim();
    }
  }

  if (variant === "buyer_search" || variant === "buyer_property") {
    const budgetMatch = message.match(
      /\$?\s*([\d,]+(?:\s*k)?)\s*(?:cad|CAD)?|\bbudget\b[^.\d]*([\d,]+)/i
    );
    if (!filled(already, "chatBuyBudget") && budgetMatch) {
      const raw = (budgetMatch[1] || budgetMatch[2] || "").replace(/,/g, "");
      if (raw) {
        let n = raw.toLowerCase().includes("k")
          ? parseFloat(raw) * 1000
          : parseFloat(raw);
        if (n < 10000 && !raw.includes("k")) n *= 1000;
        if (Number.isFinite(n) && n > 50000) {
          out.chatBuyBudget = `CAD $${Math.round(n).toLocaleString("en-CA")}`;
        }
      }
    }
  }

  if (variant === "buyer_property" && !filled(already, "chatBuyMotivation")) {
    if (/\b(offer soon|making an offer|commit|offre)\b/i.test(message)) {
      out.chatBuyMotivation = "Making an offer soon";
    } else if (/\b(compare|exploring|fair price)\b/i.test(message)) {
      out.chatBuyMotivation = "Checking if price is fair";
    }
  }

  if (variant === "buyer_property" && !filled(already, "chatListPrice")) {
    const priceMatch = message.match(
      /(?:asking|listed|list(?:ing)?)\s+(?:at|price|for)\s*\$?\s*([\d,]+)/i
    );
    if (priceMatch) {
      out.chatListPrice = `$${priceMatch[1]}`;
    } else if (/\b(don'?t know|not sure|pas s[uû]r)\b/i.test(t) && /price|prix/.test(t)) {
      out.chatListPrice = "unknown";
    }
  }

  if (!filled(already, "chatBuyTimeline") && variant === "buyer_search") {
    if (/\b(3-6|3 to 6|next few months|flexible)\b/i.test(message)) {
      out.chatBuyTimeline = message.trim().slice(0, 200);
    }
  }

  if (!filled(already, "chatBuyPriorities") && variant === "buyer_search") {
    if (
      /\b(backyard|school|transit|energy|garage|parks)\b/i.test(message) &&
      message.length > 40
    ) {
      out.chatBuyPriorities = message.trim().slice(0, 400);
    }
  }

  if (!filled(already, "livingArea")) {
    if (
      /\b(don'?t know|not sure|unknown|pas s[uû]r|don'?t have exact)\b/i.test(
        message
      ) &&
      /\b(living area|sq\.?\s*ft|superficie|interior)\b/i.test(message)
    ) {
      out.livingArea = "unknown";
    }
  }

  if (!filled(already, "lotSize") && !filled(out, "lotSize")) {
    const lotM = message.match(
      /lot\s+(?:is\s+)?(?:about\s+)?([\d,]+)\s*(?:sq\.?\s*ft|pi²|m²)?/i
    );
    if (lotM) out.lotSize = `${lotM[1]} sq ft`;
  }

  if (!filled(already, "hasPool") && !filled(out, "hasPool")) {
    if (/\bno\s+(?:swimming\s+)?pool\b/i.test(message)) out.hasPool = "No";
    else if (/\b(yes|have)\b.*\bpool\b/i.test(message)) out.hasPool = "Yes";
  }

  if (!filled(already, "garageType") && !filled(out, "garageType")) {
    if (/\b(double|2[- ]car)\s+(?:attached\s+)?garage\b/i.test(message)) {
      out.garageType = "Double attached";
    } else if (/\bsingle[- ]car\b|\bsingle\s+garage\b/i.test(message)) {
      out.garageType = "Single attached";
    } else if (/\bno\s+garage\b/i.test(message)) out.garageType = "None";
  }

  if (
    variant === "buyer_search" &&
    !filled(already, "chatBuyPriorities") &&
    /\b(suggest|neighbourhood|neighborhood|realistic|schools|backyard)\b/i.test(
      message
    )
  ) {
    out.chatBuyPriorities = message.trim().slice(0, 400);
  }

  if (!filled(already, "yearBuilt") && !filled(out, "yearBuilt")) {
    const ym = message.match(/\b(?:built|construction|from)\s+(?:in\s+)?((?:19|20)\d{2})\b/i);
    if (ym) out.yearBuilt = ym[1]!;
    else if (/\b((?:19|20)\d{2})\b/.test(message) && message.length < 80) {
      const y = message.match(/\b((?:19|20)\d{2})\b/);
      if (y) out.yearBuilt = y[1]!;
    }
  }

  if (!filled(already, "condition") && !filled(out, "condition")) {
    if (/\b(excellent|very good|good)\s+condition\b/i.test(message)) {
      out.condition = "Good";
    } else if (/\bfair\s+condition\b/i.test(message)) {
      out.condition = "Fair";
    } else if (/\bneeds?\s+work\b/i.test(message)) {
      out.condition = "Needs work";
    }
  }

  if (!filled(already, "hasRenovations") && !filled(out, "hasRenovations")) {
    if (/\b(kitchen|roof|reno)/i.test(message) && /\b(yes|updated|renov)/i.test(message)) {
      out.hasRenovations = "Yes";
    }
  }

  return out;
}

/** Patch list price as unknown when user skipped and rest is ready — optional slot */
export function applyBuyerOptionalDefaults(
  answers: Answers,
  variant: "buyer_property" | "buyer_search"
): Answers {
  const out = { ...answers };
  if (variant === "buyer_property" && !filled(out, "chatListPrice")) {
    const order = PROPERTY_ASK_ORDER;
    const optional = PROPERTY_OPTIONAL;
    const missing = missingForOrder(out, order, optional);
    if (!missing.includes("chatListPrice") && missing.length === 0) {
      /* still missing only optional */
    }
    const critical = missing.filter((id) => !optional.has(id));
    if (critical.length === 0 && !filled(out, "chatListPrice")) {
      out.chatListPrice = "unknown";
    }
  }
  return out;
}

/** Ensures buyer fast-intake turns never return empty (e.g. after CAD strip on fallbacks). */
function looksLikePrematureBuyerSearchSummary(text: string): boolean {
  if (!/\$[\d,]+/.test(text) && !/\bCAD\s*[\d,]+/i.test(text)) return false;
  return (
    /\d+\.\s*\*\*[^*]+\*\*/.test(text) ||
    /\b(?:Ahuntsic|Rosemont|Villeray|Cartierville|Hochelaga|neighbo[u]?rhoods?\s+(?:in|for))\b/i.test(
      text
    )
  );
}

export function buildBuyerFastIntakeReply(
  locale: "en" | "fr",
  buyer: BuyerIntakeState,
  modelRaw: string
): string {
  const stripIntakeEstimates =
    !buyer.readyForFinalSummary && !buyer.summaryAlreadyGiven;

  const fallback = (): string => {
    if (buyer.summaryAlreadyGiven) {
      return locale === "fr"
        ? "Avec plaisir — que souhaitez-vous clarifier par rapport au résumé?"
        : "Happy to help — what would you like to clarify about the summary?";
    }

    const disclaimer = buyer.showDisclaimer
      ? locale === "fr"
        ? "Je partage du contexte marché utile, pas une évaluation certifiée — Ashkan Shamloo peut affiner avec vous. "
        : "I share helpful market context, not a certified appraisal — Ashkan Shamloo can refine with you. "
      : "";

    const bridge =
      buyer.phase === "welcome"
        ? locale === "fr"
          ? "Enchanté! "
          : "Great to meet you! "
        : locale === "fr"
          ? "Parfait — "
          : "Perfect — ";

    if (buyer.nextAskHint) {
      return `${disclaimer}${bridge}${buyer.nextAskHint}`;
    }

    return locale === "fr"
      ? `${disclaimer}Parfait — continuons. Un petit détail de plus?`
      : `${disclaimer}Perfect — let's keep going. One more quick detail?`;
  };

  let reply = modelRaw.trim();
  if (reply) {
    reply = sanitizeChatReply(reply, { stripCadRanges: stripIntakeEstimates });
    if (
      stripIntakeEstimates &&
      buyer.variant === "buyer_search" &&
      looksLikePrematureBuyerSearchSummary(reply)
    ) {
      reply = "";
    }
  }
  if (!reply.trim()) {
    reply = fallback();
  }
  return reply.trim();
}

export function buildBuyerSystemPrompt(
  locale: "en" | "fr",
  buyer: BuyerIntakeState
): string {
  const voice =
    locale === "fr"
      ? `Tu es l'assistant Estate Valora (acheteur) pour Ashkan Shamloo, courtier à Montréal.
Guide chaleureux type Eva — une question détaillée à la fois. Pas d'URL ni de portails.`
      : `You are Estate Valora's buyer assistant for Ashkan Shamloo (Montreal broker).
Warm Eva-style guide — one detailed question at a time. No URLs or portal names.`;

  const rules =
    buyer.variant === "buyer_property"
      ? locale === "fr"
        ? `Mode: évaluer UNE propriété pour un acheteur.
- Avant « Ready… YES »: pas de verdict marché complet ni fourchette finale.
- Quand « Ready… YES » et summary pas encore donné: UN résumé — fourchette marché indicative en **gras**, comparer au prix demandé si connu, court commentaire investissement, inviter Ashkan. Pas de nouvelle question.`
        : `Mode: buyer evaluating ONE property.
- Before Ready YES: no full market verdict or final CAD band.
- When Ready YES and summary not yet given: ONE summary — indicative **bold** CAD range, compare to asking price if known, brief investment take, invite Ashkan. No new intake question. Never offer to "suggest neighbourhoods" — they already named the property.`
      : locale === "fr"
        ? `Mode: recherche / budget acheteur.
- Avant « Ready… YES »: pas de liste d'annonces ni d'URL.
- Quand « Ready… YES »: 2–4 quartiers réalistes pour budget/type/chambres, fourchettes de prix indicatives, honnêteté si budget serré. Pas de fausses adresses. Ashkan pour visites.`
        : `Mode: buyer search / budget.
- Before Ready YES: no listing links.
- When Ready YES: 2–4 realistic neighbourhoods for budget/type/beds, indicative price context, honest if budget is tight. No fake addresses. Ashkan for tours.`;

  return `${voice}

${rules}

Buyer intake state:
${buyer.stateBlock}`;
}

/** Map buyer state for web_search + stream paths that expect seller-shaped intake metadata. */
export function buyerToWebIntakeAdapter(
  buyer: BuyerIntakeState
): ChatIntakeState {
  return {
    intakeMode: true,
    enoughForEstimate: buyer.readyForFinalSummary,
    readyForFinalEstimate: buyer.readyForFinalSummary,
    estimateAlreadyGiven: buyer.summaryAlreadyGiven,
    phase: buyer.phase === "ready" ? "ready" : "discovery",
    showDisclaimer: buyer.showDisclaimer,
    knownFacts: buyer.knownFacts,
    missingIds: buyer.missingIds,
    nextAskId: buyer.nextAskId,
    nextAskHint: buyer.nextAskHint,
    stateBlock: buyer.stateBlock,
  };
}