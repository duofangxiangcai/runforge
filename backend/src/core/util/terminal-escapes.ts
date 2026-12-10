// Every CSI sequence (ECMA-48: `ESC [` or the one-byte CSI, parameter bytes, intermediate bytes,
// one final byte), not only the colours. Karma rewrites its progress line in place with cursor-up
// and erase-line (`ESC[1A ESC[2K`), which then stand in front of every FAILED line: stripping the
// colours alone left all of them unread in the 2026-10-16 live run of ticket 151 (run 41).
const CSI = new RegExp(String.raw`(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]`, 'g')

/**
 * The text without its terminal control sequences: the one helper for every reader of test output
 * (the test-delta CLI and baseline in the Pod, and the gate readers in `gate/discipline/run-output.ts`).
 * Kept here, apart from all of them, so a reader takes nothing else with it.
 */
export function stripTerminalEscapes(text: string): string {
  return text.replace(CSI, '')
}
