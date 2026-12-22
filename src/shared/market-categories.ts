/**
 * Kettu's categories a listing picks from, by slug. Themes and avatar packs are found by their
 * look, so they take none.
 */
export const CATEGORIES = [
  'development',
  'documents',
  'frontend',
  'backend',
  'cloud',
  'design',
  'security',
  'research',
  'automation',
] as const
export type MarketCategory = (typeof CATEGORIES)[number]
