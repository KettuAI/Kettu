import { describe, expect, it } from 'vitest'
import { visibleRewoundTurns } from './rewound-header'
import type { SessionStatus } from './thread'

describe('visibleRewoundTurns', () => {
  it('shows the rewound turn count when idle or stopped with a pending rewind', () => {
    const visibleStatuses: SessionStatus[] = ['ready', 'closed', 'failed', 'auth_required']
    for (const status of visibleStatuses) {
      expect(visibleRewoundTurns({ rewound: { turns: 1 }, status })).toBe(1)
      expect(visibleRewoundTurns({ rewound: { turns: 3 }, status, sending: false })).toBe(3)
    }
  })

  it('hides immediately while the session is starting, running, or awaiting permission', () => {
    const hiddenStatuses: SessionStatus[] = ['starting', 'running', 'awaiting_permission']
    for (const status of hiddenStatuses) {
      expect(visibleRewoundTurns({ rewound: { turns: 1 }, status })).toBeNull()
      expect(visibleRewoundTurns({ rewound: { turns: 2 }, status, sending: false })).toBeNull()
    }
  })

  it('hides immediately while a composer send is in flight before status turns running', () => {
    expect(
      visibleRewoundTurns({ rewound: { turns: 1 }, status: 'ready', sending: true }),
    ).toBeNull()
    expect(
      visibleRewoundTurns({ rewound: { turns: 2 }, status: 'closed', sending: true }),
    ).toBeNull()
  })

  it('hides when rewound is missing or has no positive turn count', () => {
    expect(visibleRewoundTurns({ rewound: null, status: 'ready' })).toBeNull()
    expect(visibleRewoundTurns({ rewound: undefined, status: 'closed' })).toBeNull()
    expect(visibleRewoundTurns({ rewound: { turns: 0 }, status: 'ready' })).toBeNull()
    expect(visibleRewoundTurns({ rewound: { turns: -1 }, status: 'ready' })).toBeNull()
  })

  it('tracks the full rewind -> send -> run -> complete and failed-rewind recovery lifecycles', () => {
    // 1) Rewound while idle -> visible.
    expect(visibleRewoundTurns({ rewound: { turns: 1 }, status: 'closed', sending: false })).toBe(1)
    // 2) User clicks Send -> hidden optimistically before host patch arrives.
    expect(
      visibleRewoundTurns({ rewound: { turns: 1 }, status: 'closed', sending: true }),
    ).toBeNull()
    // 3) Host enters running (even if session.rewound has not cleared yet) -> stays hidden.
    expect(
      visibleRewoundTurns({ rewound: { turns: 1 }, status: 'running', sending: false }),
    ).toBeNull()
    // 4) Normal completion clears session.rewound and returns to ready -> stays hidden.
    expect(visibleRewoundTurns({ rewound: null, status: 'ready', sending: false })).toBeNull()
    // 5) Failed applyRewind preserves session.rewound and returns to idle -> re-appears for Put back.
    expect(visibleRewoundTurns({ rewound: { turns: 1 }, status: 'ready', sending: false })).toBe(1)
    expect(visibleRewoundTurns({ rewound: { turns: 1 }, status: 'failed', sending: false })).toBe(1)
  })
})
