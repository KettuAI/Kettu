/** A count that stops at what was read: "500+" once there are more. */
export function cappedCount(count: number, limit: number): string {
  return count > limit ? `${limit}+` : String(count)
}
