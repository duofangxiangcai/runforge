import { readonly, ref } from 'vue'

// Transient shell-level loading state. Deliberately module-level rather than a Pinia store: no
// business data lives here, only "what should the app shell be painting right now", and it must be
// readable from the router guard, which runs outside any component.
//
// Two layers, kept separate on purpose:
// - `enteringMessage` — the full-screen brand layer, shown while an auth entry point (password
//   sign-in, SSO landing) hands the user over to the app. Holds the i18n key to display, or null.
//   Route components are lazy `import()`s, so `router.push` only settles once the chunk has been
//   fetched; without this layer the login card just sits there, frozen, for that whole window.
// - `navigating` — the thin top progress bar for in-app route changes, which must NOT hide the
//   chrome the user is already looking at.
// The entry points' messages. A union rather than `string`, so a typo'd or empty key is a compile
// error instead of a layer that renders the raw key, or (for `''`) no layer at all.
export type EnteringMessageKey = 'login.entering' | 'login.ssoCompleting'

const enteringMessage = ref<EnteringMessageKey | null>(null)
const navigating = ref(false)
// Which navigation armed the bar. vue-router still runs afterEach for a navigation a newer one
// cancelled, once its lazy chunk lands, and that can be while the newer one waits on its own chunk.
let navigationOwner: unknown = null

export function useAppLoading() {
  return {
    enteringMessage: readonly(enteringMessage),
    navigating: readonly(navigating),

    beginEntering(messageKey: EnteringMessageKey) {
      enteringMessage.value = messageKey
    },

    // Idempotent, so callers can put it in a `finally` on every path and the router can call it as a
    // backstop — an aborted or failed navigation must never strand the user on the full-screen layer.
    endEntering() {
      enteringMessage.value = null
    },

    // `owner` is the navigation (the router passes its `to` location, the same object every guard,
    // afterEach and onError of that navigation receives).
    beginNavigating(owner: unknown = null) {
      navigationOwner = owner
      navigating.value = true
    },

    // Clears only for the navigation that armed the bar, so a superseded one ending leaves its
    // successor's bar up. Without an owner it clears unconditionally (test teardown).
    endNavigating(owner?: unknown) {
      if (owner !== undefined && owner !== navigationOwner) return
      navigationOwner = null
      navigating.value = false
    },
  }
}
