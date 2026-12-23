import type { ComponentData } from '../catalog'

const bar = (label: string, value: string, share: number, peak = false) => ({
  label,
  value,
  share,
  peak,
})

export const TRAY_SAMPLES = {
  'tray.widget': {
    kind: 'usage',
    size: '4x2',
    state: 'ready',
    title: 'Usage',
    short: 'Usage',
    value: '$4.20',
    unit: 'today',
    detail: '1.8M',
    saved: '86% cached',
    refreshing: false,
    pages: [],
    ranges: [
      { id: 'today', label: 'Today', selected: true },
      { id: '7d', label: '7 days', selected: false },
    ],
    bars: [
      bar('00:00', '$0.10', 0.07),
      bar('03:00', '$0.00', 0),
      bar('06:00', '$0.40', 0.29),
      bar('09:00', '$1.40', 1, true),
      bar('12:00', '$0.90', 0.64),
      bar('15:00', '$1.10', 0.79),
      bar('18:00', '$0.30', 0.21),
    ],
    agents: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        tokens: '1.2M',
        cost: '$3.10',
        share: 0.7,
        color: 'var(--k-ok)',
      },
      {
        id: 'codex',
        name: 'Codex',
        tokens: '0.6M',
        cost: '$1.10',
        share: 0.3,
        color: 'var(--k-mid)',
      },
    ],
  } satisfies ComponentData<'tray.widget'>,
}
