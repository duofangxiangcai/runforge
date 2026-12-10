// The module's only caller of the transport (design I-21): an in-process model call leaves the
// module only with an `Admission`, which only `Budgets.reserve()` makes, and it is settled exactly
// once, whatever way the call ends.
import {
  chatStream,
  type ChatInput,
  type ChatOptions,
  type SettledCall,
} from '../model-http/chat-stream'
import type { HttpModelRoute } from '../model-http/route'
import type { Admission } from './budgets'

type SettleCall = (admission: Admission, r: SettledCall) => Promise<void>

export async function* sendChat(
  admission: Admission,
  route: HttpModelRoute,
  input: ChatInput,
  opts: Omit<ChatOptions, 'onSettled'>,
  settle: SettleCall,
): AsyncGenerator<string> {
  let settled = false
  const once = async (r: SettledCall): Promise<void> => {
    if (settled) return
    settled = true
    await settle(admission, r)
  }
  const started = Date.now()
  try {
    yield* chatStream(route, input, { ...opts, onSettled: once })
  } finally {
    // A refusal the transport raises before its first attempt (its verification lock) never
    // reaches the hook; the row is closed here instead of waiting for the boot sweep.
    await once({
      usage: null,
      finishReason: null,
      attempts: 0,
      waitMs: 0,
      durationMs: Date.now() - started,
      outcome: 'transport-refused',
      outputChars: 0,
    })
  }
}
