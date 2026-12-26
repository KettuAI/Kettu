// How wide the Marketplace's dialogs are, each by what it holds.

export type MarketDialogWidth =
  'tiny' | 'small' | 'note' | 'form' | 'version' | 'wide' | 'ask' | 'broad'

export const DIALOG_WIDTHS: Record<MarketDialogWidth, string> = {
  tiny: 'sm:max-w-100',
  small: 'sm:max-w-110',
  note: 'sm:max-w-115',
  form: 'sm:max-w-120',
  version: 'sm:max-w-125',
  wide: 'sm:max-w-130',
  ask: 'sm:max-w-135',
  broad: 'sm:max-w-150',
}
