// Marks automatic startup view transitions (such as launch restoration and stale-pane pruning)
// so pending cold-start deep links are not mistakenly cancelled as manual user navigation.

let automaticNavigationDepth = 0

/** Runs `fn` while marking any synchronous view changes as automatic startup navigation. */
export function withAutomaticNavigation<T>(fn: () => T): T {
  automaticNavigationDepth += 1
  try {
    return fn()
  } finally {
    automaticNavigationDepth -= 1
  }
}

/** Whether the current synchronous call stack is performing automatic startup navigation. */
export function isAutomaticNavigation(): boolean {
  return automaticNavigationDepth > 0
}
