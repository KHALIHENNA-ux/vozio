/**
 * Helpers every flow shares.
 *
 * These started inside cod-confirm.ts, where they were written for the first
 * flow but were never specific to it: rendering a template, reading items back,
 * formatting money, and choosing which language a flow opens in are the same
 * job whatever the flow does. wismo is the second caller, so they moved here
 * instead of being copied. Two copies of the interpolator would eventually mean
 * two behaviours for an unknown {{token}}, and the only thing worse than a gap
 * in a spoken line is a literal "{{customer_name}}" read out loud.
 *
 * cod-confirm.ts re-exports every one of these, so no existing import changed.
 */

export type OrderItem = { name: string; qty?: number };

/** The slice of a flow config that language selection needs. */
export type FlowLanguageConfig = {
  default_language: string;
  disclosure_lines: Record<string, string>;
};

const LANGUAGE_NAMES: Record<string, string> = {
  ar: "Moroccan Darija",
  fr: "French",
  en: "English",
};

/** "ar" -> "Moroccan Darija", for prompts that name the language in words. */
export function languageName(code: string): string {
  return LANGUAGE_NAMES[code] ?? code;
}

/**
 * Fills {{token}} placeholders. Vapi supports LiquidJS templating via
 * variableValues, but we render server-side instead: the exact string that will
 * be spoken is then visible in our logs and cannot depend on Vapi's escaping of
 * Arabic. Unknown tokens are dropped rather than left in place, because a
 * literal "{{customer_name}}" read aloud on a real call is worse than a gap.
 */
export function interpolate(template: string, vars: Record<string, string>): string {
  return template
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) => vars[key] ?? "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** "2 tajine, 1 mint tea" - spoken back to the customer. */
export function describeItems(items: OrderItem[] | null): string {
  if (!items?.length) return "";
  return items
    .map((i) => (i.qty && i.qty > 1 ? `${i.qty} ${i.name}` : i.name))
    .join(", ");
}

export function formatAmount(amount: number | string | null, currency: string): string {
  if (amount === null || amount === undefined || amount === "") return "";
  return `${amount} ${currency}`;
}

/**
 * Picks the language a flow opens in.
 *
 * Only outbound needs this - there is no first utterance to detect from. An
 * inbound flow inherits the agent's own greeting and never calls it.
 */
export function pickLanguage(hint: string | null, config: FlowLanguageConfig): string {
  const available = Object.keys(config.disclosure_lines);
  for (const candidate of [hint, config.default_language, "ar"]) {
    if (candidate && available.includes(candidate)) return candidate;
  }
  return available[0] ?? "en";
}
