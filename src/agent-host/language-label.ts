// Human-readable language labels for BCP 47 tags passed to lightweight model prompts.

const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  'zh-cn': 'Simplified Chinese',
  'zh-hans': 'Simplified Chinese',
  'zh-tw': 'Traditional Chinese',
  'zh-hant': 'Traditional Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
}

/** Formats a validated BCP 47 tag as a clear language label for model instructions. */
export function targetLanguageLabel(tag: string): string {
  const known = LANGUAGE_LABELS[tag.toLowerCase()]
  return known ? `${known} (BCP 47 tag ${tag})` : `the language with BCP 47 tag ${tag}`
}
