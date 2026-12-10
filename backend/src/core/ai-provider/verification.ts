// Verification mode in the gateway (design I-13): the DB switch behind the transport's lock, and the
// resolve hook that refuses a route that is not structurally free while any lock is on.
import {
  isVerificationSafe,
  registerVerificationLock,
  verificationLock,
  type VerificationLock,
} from '../model-http/verification'
import { RESERVED_PROVIDER_IDS } from './purposes'
import { GatewayRefusal } from './refusal'
import type { ResolveDeps } from './resolve'

/** The `ai_gateway_setting.verification_mode` flag. On until it has been read once (fail closed). */
export class VerificationSwitch {
  private on = true
  private read = false

  constructor(private readonly load: () => Promise<boolean>) {}

  /** Called at init and on the 5 s tick; a failed read keeps the last value. */
  async refresh(): Promise<void> {
    try {
      this.on = await this.load()
      this.read = true
    } catch {
      // keep the last value; before the first read that is "on"
    }
  }

  lock(): VerificationLock | null {
    return !this.read || this.on ? 'db' : null
  }

  /** Hands the switch to the transport so `chat-stream` sees it without importing the module. */
  register(): void {
    registerVerificationLock(() => this.lock())
  }
}

const reserved: readonly string[] = RESERVED_PROVIDER_IDS

/** `ResolveDeps.verification`: the in-process `mock` provider makes no network call, so it passes. */
export const verificationHook: NonNullable<ResolveDeps['verification']> = (route, provider) => {
  const lock = verificationLock()
  if (!lock || reserved.includes(route.providerId)) return null
  const safe = { baseUrl: route.baseUrl, proxyUrl: provider?.proxyUrl }
  if (isVerificationSafe(safe, process.env.MODEL_BRIDGE_URL)) return null
  return new GatewayRefusal(
    'paid-call-denied',
    `verification mode (${lock}) allows only a free upstream; ${route.providerId} is not`,
  )
}
