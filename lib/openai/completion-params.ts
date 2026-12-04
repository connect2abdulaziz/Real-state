/**
 * Some OpenAI models (e.g. gpt-6.x / terra, o-series) only accept the default
 * temperature. Omit the parameter instead of sending a custom value.
 */

export function modelSupportsCustomTemperature(model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m) return true;
  if (/^o[1-9]/.test(m)) return false;
  if (/^gpt-6/.test(m)) return false;
  if (m.includes("terra")) return false;
  return true;
}

/** Spread into chat.completions.create when you want a non-default temperature. */
export function withOptionalTemperature(
  model: string,
  temperature: number
): { temperature?: number } {
  if (!modelSupportsCustomTemperature(model)) return {};
  return { temperature };
}