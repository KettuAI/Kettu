// Leaf hook letting view actions request an explicit on-demand host wake without pulling
// `stores/hosts.ts` (and browser-only `platform.ts`) into `stores/view.ts` or breaking
// partial `vi.mock('@renderer/stores/view')` test doubles.

let wakeHandler: ((hostId: string) => void) | null = null

/** Registers the host-store wake handler invoked on explicit user navigation to a host. */
export function registerOnDemandHostWaker(waker: (hostId: string) => void): void {
  wakeHandler = waker
}

/** Triggers the registered on-demand host wake handler for `hostId`, if installed. */
export function triggerOnDemandHostWake(hostId: string): void {
  wakeHandler?.(hostId)
}
