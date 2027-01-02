import { addressParts, type AddressRisk } from '@shared/address-risk'

/** The whole address, with what it seems to carry marked. */
export function RiskyAddress({ url, risk }: { url: string; risk: AddressRisk }) {
  const { before, part, after } = addressParts(url, risk)
  return (
    <span
      dir="ltr"
      className="block max-h-40 overflow-y-auto font-mono text-small text-secondary select-text [overflow-wrap:anywhere]"
    >
      {before}
      <mark className="rounded-xs bg-risk-mark text-primary">{part}</mark>
      {after}
    </span>
  )
}
