/** What a session on a model API reports when its harness will not run the model the launch names. */
export function providerModelRefusal(wanted: string, reason: string | null): string {
  const detail = reason ? `: ${reason}` : ''
  return `The harness did not take the model ${wanted}${detail}. The session was not started, so that no other model answers in its place.`
}
