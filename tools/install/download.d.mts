export function download(
  url: string,
  options?: {
    sha256?: string
    waitMs?: number
    retryAfterMostMs?: number
    stallMs?: number
    limitMs?: number
    sleep?: (ms: number) => Promise<unknown>
  },
): Promise<Buffer>
