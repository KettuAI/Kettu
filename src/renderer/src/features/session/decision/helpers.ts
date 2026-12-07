import { decisionOptionLetter, type DecisionOption } from '@shared/decision'

/** Short badge text for an option in swipe tags, flip tabs, and compare pair dropdown. */
export function optionShortTag(
  option: DecisionOption,
  options: readonly DecisionOption[],
  currentLabel: string,
): string {
  if (option.role === 'current') return currentLabel
  return decisionOptionLetter(option, options) ?? option.label
}
