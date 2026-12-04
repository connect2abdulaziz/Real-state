/**
 * Phase 4 — listing policy, casual acks, post-summary behaviour.
 */

export function detectListingLinkRequest(
  message: string,
  _locale: "en" | "fr"
): boolean {
  const t = message.toLowerCase();
  return /\b(centris|realtor\.ca|duproprio|du\s*proprio|housesigma|house\s*sigma|kijiji|zillow|mls\b|listing\s+url|link\s+to\s+(?:the\s+)?listing|send\s+(?:me\s+)?(?:the\s+)?link|show\s+me\s+(?:the\s+)?listings|active\s+listings|annonces?\s+(?:actives?|en\s+ligne)|lien\s+(?:d['’]?)?annonces?|url\s+d['’]?annonces?|portal|portail)\b/i.test(
    t
  );
}

export function buildListingPolicyReply(locale: "en" | "fr"): string {
  return locale === "fr"
    ? "Je ne peux pas partager de liens d’annonces ou de portails (Centris, etc.) dans le clavardage. Ashkan Shamloo peut vous envoyer des propriétés qui correspondent et organiser des visites. En attendant, je peux vous aider sur le marché, votre budget, ou si un prix demandé semble raisonnable — dites-moi l’adresse ou le secteur."
    : "I can’t share live listing links or portal URLs (Centris, etc.) in chat. Ashkan Shamloo can send matching properties and set up tours. I can still help with market context, your budget, or whether an asking price looks fair — tell me the address or area.";
}

export function isCasualAckMessage(message: string): boolean {
  const t = message.trim().toLowerCase().replace(/[!?.…]+$/g, "");
  return /^(ok|okay|k|thanks|thank you|thx|ty|got it|sounds good|perfect|great|awesome|merci|merci beaucoup|d'accord|dac|parfait|super|bien recu|bien reçu|cool)$/.test(
    t
  );
}

export function buildCasualAckReply(
  locale: "en" | "fr",
  kind: "seller_after_estimate" | "buyer_after_summary"
): string {
  if (locale === "fr") {
    return kind === "seller_after_estimate"
      ? "Avec plaisir! Si vous voulez ajuster l’estimation ou parler prochaines étapes, je suis là — Ashkan peut aussi affiner en détail."
      : "Avec plaisir! Si vous avez d’autres questions sur le résumé ou la prochaine étape, dites-moi — Ashkan peut approfondir avec vous.";
  }
  return kind === "seller_after_estimate"
    ? "You’re welcome! If you want to update the ballpark or talk next steps, I’m here — Ashkan can refine the details too."
    : "You’re welcome! If you have more questions about the summary or next steps, just ask — Ashkan can go deeper with you.";
}

export function chatModeDisplayLabel(
  mode: string | null | undefined,
  locale: "en" | "fr"
): string | null {
  if (!mode || mode === "market") return null;
  const mapEn: Record<string, string> = {
    seller: "Selling / estimate",
    buyer_property: "Buying — one property",
    buyer_search: "Buying — search",
  };
  const mapFr: Record<string, string> = {
    seller: "Vente / estimation",
    buyer_property: "Achat — une propriété",
    buyer_search: "Achat — recherche",
  };
  const m = locale === "fr" ? mapFr : mapEn;
  return m[mode] ?? null;
}