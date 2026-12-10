<script setup lang="ts">
  import { nextTick, onBeforeUnmount, onMounted } from 'vue'
  import { useRouter } from 'vue-router'
  import { authProvider } from '@/auth/authProvider'
  import { useAuthStore } from '@/stores/auth'
  import { useAppLoading } from '@/composables/useAppLoading'
  import { createConnectorCredentialService, navigateTo } from '@/connectors/fetchProvider'
  import { rememberSsoResume, takeSsoReturn } from '@/utils/safeRedirect'

  // The SSO landing: the backend callback 302s here after setting a one-shot ticket cookie. Redeem it,
  // set the user, and enter the app — or fall back to the login page's denied or failed message.
  // The full-screen layer carries the message here, so this view renders nothing of its own; it stays
  // up across the redeem *and* the onward navigation, with no blank frame in between.
  const auth = useAuthStore()
  const router = useRouter()
  const loading = useAppLoading()

  // Back from the provider's page can restore this view from the bfcache with the "entering" layer
  // still up and nothing left to redeem: end the layer and go to the app root.
  function onPageShow(e: PageTransitionEvent) {
    if (!e.persisted) return
    loading.endEntering()
    void router.replace('/')
  }
  window.addEventListener('pageshow', onPageShow)
  onBeforeUnmount(() => window.removeEventListener('pageshow', onPageShow))

  onMounted(async () => {
    let leaving = false
    loading.beginEntering('login.ssoCompleting')
    try {
      const result = await authProvider.completeSso()
      if (result.ok) {
        auth.setUser(result.user, result.token)
        // Next stop: the first system still to authorize. The layer stays up across the leave.
        // A chain failure must never turn a successful login into sso=failed.
        // The page the person was going to (validated at the login) rides along as returnTo.
        const returnTo = takeSsoReturn()
        let url: string | null = null
        try {
          url = (await createConnectorCredentialService(() => result.token).chain(returnTo)).url
        } catch (error) {
          console.error('[sso] connector chain failed', error)
        }
        if (url) {
          // Leaving the SPA: the page unloads, so the layer is never cleared in between.
          leaving = true
          rememberSsoResume(returnTo)
          navigateTo(url)
          return
        }
        await router.replace(returnTo)
      } else {
        // An outage is not a refusal: "try again" (failed), not "your account is not allowed".
        await router.replace(
          result.code === 'unavailable' ? '/login?sso=failed' : '/login?sso=denied',
        )
      }
      await nextTick()
    } catch (error) {
      // `completeSso()` swallows transport failures but NOT the response-body parse, and this view
      // renders nothing of its own -- so an unparseable body left the full-screen layer up forever
      // with no way out and no message. The login page's failed state is the surface this view has;
      // it says "try again", not "your account is not allowed", because nothing was denied.
      console.error('[sso] completing the sign-in failed', error)
      await router.replace('/login?sso=failed')
    } finally {
      if (!leaving) loading.endEntering()
    }
  })
</script>

<template>
  <div class="callback" />
</template>

<style scoped>
  .callback {
    min-height: 100%;
  }
</style>
