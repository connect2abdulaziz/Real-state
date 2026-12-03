/**
 * Eva-style seller intake helpers for /chat:
 * slot tracking, estimate gating, and shared prompt rules.
 */

import type { Answers } from "@/lib/types";
import { STEPS } from "@/lib/valuation/steps";
import {
  toExtractableStep,
  type ExtractableStep,
} from "@/lib/conversation/extract-answers";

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
  streetAddress:
    "What’s the full address — street number, street name, and city or neighbourhood? (A postal code alone works too for now.) I’ll use it to personalize your estimate.",
  city: "Which city or neighbourhood is that in? (If it’s already in the address, just confirm.)",
  propertyType:
    "What type of home is it? For example: detached single-family, bungalow, cottage, condo, townhouse, duplex, or triplex — whatever fits best.",
  bedrooms:
    "How many bedrooms does it have? (Include any basement bedroom if it’s legal / finished.)",
  fullBathrooms:
    "How many bathrooms — full and half / powder rooms? (Example: “2 full + 1 powder” works great.)",
  chatSellMotivation:
    "Quick one on timing — what’s the main reason for the estimate today? Thinking of selling soon, refinancing, or mostly curiosity?",
  yearBuilt:
    "About what year was it built? Ballpark is fine — we’re not digging through the national archives! 😂",
  condition:
    "How would you describe the overall condition — excellent, good, fair, or needs work? Any recent big updates (kitchen, roof, windows) help too.",
  hasRenovations:
    "Any major renovations in the last few years — kitchen, baths, basement, roof, windows, or similar?",
  garageType:
    "Parking: is there a garage (none, single, double, or attached)? A driveway-only setup is useful too.",
  hasPool: "Does the property have a swimming pool — yes or no?",
  chatWaterInsurance:
    "Now a couple of pro questions that help refine things: have you ever had water infiltrations, a sewer backup, or water damage you reported to insurance? (Honest “never” is a great answer.)",
  livingArea:
    "Do you know the **living area** (interior sq ft or m²)? A rough ballpark is fine — lot size alone doesn’t replace it.",
  lotSize:
    "Rough lot size if you know it (sq ft, m², or “average for the street”). Totally OK to skip if you’re not sure.",
};

const NEXT_ASK_FR: Record<string, string> = {
  streetAddress:
    "Quelle est l’adresse complète — numéro civique, rue et ville ou quartier? (Un code postal seul peut suffire pour l’instant.) Ça m’aide à personnaliser l’estimation.",
  city: "Dans quelle ville ou quartier? (Si c’est déjà dans l’adresse, confirmez seulement.)",
  propertyType:
    "Quel type de propriété? Ex.: unifamiliale, bungalow, cottage, condo, maison de ville, duplex ou triplex.",
  bedrooms:
    "Combien de chambres? (Incluez une chambre au sous-sol si elle est légale / finie.)",
  fullBathrooms:
    "Combien de salles de bain — complètes et demi / salle d’eau? (Ex.: « 2 complètes + 1 salle d’eau ».)",
  chatSellMotivation:
    "Question rapide sur l’objectif — pourquoi l’estimation aujourd’hui? Vente bientôt, refinancement, ou surtout par curiosité?",
  yearBuilt:
    "Environ en quelle année a-t-elle été construite? Une approximation suffit — on n’est pas aux Archives nationales! 😂",
  condition:
    "Comment décririez l’état général — excellent, bon, correct, ou à retoucher? Rénovations récentes (cuisine, toit, fenêtres) aussi.",
  hasRenovations:
    "Des rénovations majeures ces dernières années — cuisine, salles de bain, sous-sol, toit, fenêtres?",
  garageType:
    "Stationnement : garage (aucun, simple, double, attenant)? Un entrée seulement, c’est utile aussi.",
  hasPool: "Y a-t-il une piscine — oui ou non?",
  chatWaterInsurance:
    "Maintenant quelques questions « pro » pour affiner : infiltrations d’eau, refoulement d’égout ou dégât d’eau déclaré à l’assurance? (« Jamais », c’est parfait.)",
  livingArea:
    "Connaissez-vous la **superficie habitable** (pi² ou m²)? Une fourchette suffit — la taille du terrain ne remplace pas.",
  lotSize:
    "Taille approximative du terrain si vous la connaissez. OK de passer si vous n’êtes pas sûr.",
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

export function getChatExtractableSteps(already: Answers): ExtractableStep[] {
  return STEPS.filter((s) => SLOT_SET.has(s.id) && !filled(already, s.id)).map(
    toExtractableStep
  );
}

/** Detect sell / home-worth / estimate intent (or ongoing intake with slots). */
export function detectSellEstimateIntent(args: {
  message: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  answers: Answers;
}): boolean {
  if (hasLocation(args.answers) || filled(args.answers, "bedrooms")) {
    return true;
  }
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
  // Civic-looking address in this turn
  if (looksLikeCivicAddress(args.message)) return true;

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
    if (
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

  return out;
}

function missingSlotIds(answers: Answers): string[] {
  const missing: string[] = [];
  for (const id of ASK_ORDER) {
    if (id === "city" && filled(answers, "streetAddress") && filled(answers, "city")) {
      continue;
    }
    if (id === "city" && filled(answers, "streetAddress")) {
      // City often embedded in address text — only ask if clearly absent
      const addr = answers.streetAddress || "";
      if (/,/.test(addr) || filled(answers, "city")) continue;
    }
    if (id === "poolType") continue;
    if (!filled(answers, id)) missing.push(id);
  }
  // Skip garage/pool asks if condo
  if (answers.propertyType === "Condo") {
    return missing.filter(
      (id) => id !== "garageType" && id !== "hasPool" && id !== "lotSize"
    );
  }
  return missing;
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
        ? `Still missing (ask only ONE — use the detailed script for the first): ${missingLabels.join(", ")}`
        : "Still missing: none critical — deliver final estimate if not yet given"
    );
    if (nextAskHint) {
      lines.push(
        `Suggested next question (paraphrase richly; keep one question):\n${nextAskHint}`
      );
    }
    lines.push(
      args.locale === "fr"
        ? "Ton Eva: valide en reprenant leurs mots; 1–2 emojis; une blague légère environ tous les 2–3 tours si naturel; compliment de quartier bref si adresse connue."
        : "Eva tone: mirror their words; 1–2 emojis; a light joke about every 2–3 turns when natural; brief neighbourhood compliment when address is known."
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

  const voiceFr = `VOIX (priorité absolue — comme un assistant immobilier chaleureux type Eva.IA):
- Parle comme une vraie personne serviable: souriante, calme, confiante — JAMAIS robotique ni « rapport ».
- Tours d'intake: 1) validation chaleureuse 2) petit compliment de quartier si adresse connue 3) reformule la question suggérée de façon DÉTAILLÉE (exemples OK) 4) UNE seule question principale.
- Environ tous les 2–3 tours, une blague légère si naturel (archives, etc.) — jamais forcé.
- Exemples: « Absolument, avec plaisir! 🏠 », « Parfait — 28 Rue de Josselin à Blainville, noté! 📍 », « Super, une unifamiliale. 👍 ».
- Transitions: « Absolument », « Parfait », « Super », « Maintenant, la partie intéressante… ».
- 1–2 emojis max (🏠📍👍😂). INTERDIT: titres « Estimation », listes formulaire, ton froid.
- Messages intake: 3–6 phrases courtes — une question. Vouvoiement poli (Québec).`;

  const voiceEn = `VOICE (highest priority — warm Eva.IA-style real-estate chat):
- Sound like a helpful real person: friendly, calm, confident — NEVER robotic or "report-like".
- Intake turns: 1) warm acknowledgement mirroring their words 2) optional brief neighbourhood compliment when address/city known 3) paraphrase the Suggested next question in a friendly, DETAILED way (examples/options OK) 4) exactly ONE main question.
- About every 2–3 intake turns, add ONE light joke or playful line when it fits (e.g. archives quip on year built) — never forced.
- Acknowledgement examples: "Absolutely — happy to help! 🏠", "Perfect — 28 Rue de Josselin in Blainville, got it! 📍", "Great, a single-family home. 👍".
- Natural bridges: "Absolutely", "Perfect", "Great", "Got it", "That said…", "Now for the fun part…".
- At most 1–2 light emojis per message (🏠📍👍😂) — never spam.
- FORBIDDEN: headings like "Preliminary Estimate", "Updated Estimate", "Answer", bullet dumps of "please provide: address, type…", cold jargon, form tone, --- dividers except when showing a $ range.
- Intake messages can be 3–6 short sentences (Eva richness) — still one question.`;

  if (locale === "fr") {
    const intakeRules = intake.intakeMode
      ? `Mode estimation / vente:
- Suit la VOIX ci-dessus.
- Si « Ready for FINAL… NO »: AUCUN montant $, JAMAIS de prix d'annonce. Validation + question détaillée.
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
- Messages courts (souvent 2–5 phrases). **Gras** seulement pour les montants clés.
- Pas de tableaux. Pas de # titres. Pas de structure « Rapport ».

Recherche:
${searchRulesFr}
- Comps Estate Valora: utilise en silence. Ne dis jamais « PDF » / « knowledge base ».
- Mémoire: « Recent conversation » + état d'intake.
- N'invente pas de prix. Réponds en français (Québec).`,
      turnHint: intake.intakeMode
        ? intake.readyForFinalEstimate && !intake.estimateAlreadyGiven
          ? `- Livrer UNE fourchette CAD finale indicative en **gras** (faits connus). Pas de question de plus. Ne cite pas d'annonce à $X.`
          : intake.estimateAlreadyGiven
            ? `- PAS de fourchette répétée. Accueille et réponds brièvement.`
            : `- Mode amical: PAS de $. Question détaillée Eva + blague légère si naturel (tous les 2–3 tours).`
        : `- Mode amical: bref contexte si utile + EXACTEMENT une question de clarification.
- Pas d'essai. Si « vendre / estimer », passe en intake (une question).`,
    };
  }

  const intakeRulesEn = intake.intakeMode
    ? `Seller / estimate mode:
- Follow VOICE above.
- If "Ready for FINAL… NO": NO dollar amounts whatsoever, no listing prices. Warm detailed question.
- If "Ready… YES" AND "Estimate already delivered: NO": deliver ONE final **bold** CAD ballpark, then wrap up (no extra intake question). Do not quote raw listing ask prices.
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
- Keep replies short (often 2–5 sentences). **Bold** only for key dollar figures.
- No tables. No # headings. No "report" structure.

Search:
${searchRulesEn}
- Estate Valora comps: use silently. Never say "PDF" / "knowledge base".
- Memory: "Recent conversation" plus intake state.
- Do not invent prices. Reply in English.`,
    turnHint: intake.intakeMode
      ? intake.readyForFinalEstimate && !intake.estimateAlreadyGiven
        ? `- Deliver ONE final indicative **bold** CAD range from known facts. No follow-up intake question. No listing price callouts.`
        : intake.estimateAlreadyGiven
          ? `- Do NOT repeat the ballpark. Warm brief reply only.`
          : `- Friendly Eva intake: NO $. Rich suggested question; light joke every ~2–3 turns when natural.`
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

Intake state:
${intake.stateBlock}`;
}
