// The port `main.ts` listens on. `app.listen` takes a string too, and a non-numeric one is a pipe or
// socket path, so `PORT=3001abc` used to start a server nobody could reach instead of failing. Unset
// or blank falls back to the default; anything else must be a whole TCP port, or startup fails here.
export const DEFAULT_PORT = 3001

export function listenPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT
  const port = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT value: ${JSON.stringify(raw)} (expected an integer 1-65535)`)
  }
  return port
}
