/**
 * Short bounded retry delays when binding a configured local port hits `EADDRINUSE`
 * (for example during an update restart or while another process finishes releasing the port).
 */
export const PORT_IN_USE_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000, 8000]
