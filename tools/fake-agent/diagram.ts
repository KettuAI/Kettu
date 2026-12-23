// The diagram the artifacts scenario makes from Mermaid text: a swimlane flow and a second page.

export const DIAGRAM_TITLE = 'Fake refund flow'

const FLOW = [
  '---',
  'title: A refund',
  '---',
  'flowchart LR',
  '  subgraph customer [Customer]',
  '    ask([Asks for a refund])',
  '    told([Hears back])',
  '  end',
  '  subgraph support [Support]',
  '    check{Within 30 days?}',
  '    explain[Explain the policy]',
  '    approve[Approve the refund]',
  '  end',
  '  subgraph finance [Finance]',
  '    pay[Pay back]:::green',
  '    ledger[(Ledger)]',
  '  end',
  '  ask --> check',
  '  check -->|yes| approve',
  '  check -->|no| explain',
  '  approve --> pay',
  '  pay --> ledger',
  '  pay -.->|by email| told',
  '  explain --> told',
].join('\n')

const SYSTEM = [
  '---',
  'title: The services',
  '---',
  'flowchart TB',
  '  app[Web app] --> api[Refund service]:::blue',
  '  api --> queue[(Payout queue)]',
  '  api --> mail[Mail service]',
  '  queue --> bank[Bank gateway]:::amber',
  '  note1>Runs every hour] -.- queue',
].join('\n')

export const DIAGRAM_FILES = [
  { path: 'refund.mmd', content: FLOW },
  { path: 'services.mmd', content: SYSTEM },
]

/** The edit a later run makes to one step, by the text of the file: its words change back and forth. */
export function diagramEdit(text: string): { old_text: string; new_text: string } | null {
  for (const [from, to] of [
    ['"text": "Approve the refund"', '"text": "Approve and log it"'],
    ['"text": "Approve and log it"', '"text": "Approve the refund"'],
    ['"text":"Approve the refund"', '"text":"Approve and log it"'],
    ['"text":"Approve and log it"', '"text":"Approve the refund"'],
  ] as const) {
    if (text.includes(from)) return { old_text: from, new_text: to }
  }
  return null
}
