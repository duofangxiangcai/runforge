/** Resolve after `ms` milliseconds. The one timer-backed sleep; injected seams take it by name. */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}
