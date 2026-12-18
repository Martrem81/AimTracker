export type Language = 'es' | 'en';

const defaults: Record<Language, string> = { es: 'es-MX', en: 'en-US' };

function supported(value: string): value is Language {
  return Object.hasOwn(defaults, value);
}

/** A saved choice always wins. A browser hint never changes stored preferences. */
export function initialLanguage(saved: string, preferences: readonly string[]): Language {
  if (supported(saved)) return saved;
  for (const tag of preferences) {
    const base = tag.split('-')[0].toLowerCase();
    if (supported(base)) return base;
  }
  return 'en';
}

/** Honour the user's region if it matches the UI language, including after a language switch. */
export function regionalLocale(
  language: Language,
  preferences: readonly string[] = typeof navigator === 'undefined' ? [] : navigator.languages,
): string {
  for (const tag of preferences) {
    if (!tag.toLowerCase().startsWith(language + '-')) continue;
    try {
      const locale = new Intl.Locale(tag);
      if (locale.region) return locale.baseName;
    } catch {
      // Ignore malformed environment hints.
    }
  }
  return defaults[language];
}

/** A calendar day is not an instant. Avoid moving it to yesterday in western time zones. */
export function calendarDate(iso: string, language: Language, hints?: readonly string[]): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const day = new Date(iso + 'T00:00:00Z');
  if (!Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== iso) return iso;
  return new Intl.DateTimeFormat(regionalLocale(language, hints), {
    timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric',
  }).format(day);
}
