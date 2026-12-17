<script setup lang="ts">
  // This page is reachable on the public internet in every environment, so it names no account and
  // no password — where seeded accounts exist at all (SEED_DEMO_ACCOUNTS, development), they belong
  // in the runbook. `LoginView.spec.ts` pins that, in the markup and in the locale catalogue.
  import { ref, reactive, nextTick, onMounted } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import { useAuthStore } from '@/stores/auth'
  import { authProvider, type AuthResult } from '@/auth/authProvider'
  import { useAppLoading } from '@/composables/useAppLoading'
  import { rememberSsoReturn, safeRedirect, takeSsoResume } from '@/utils/safeRedirect'
  import { createRequestSequence } from '@/utils/asyncGuard'

  const auth = useAuthStore()
  const route = useRoute()
  const router = useRouter()
  const { t } = useI18n()
  const loading = useAppLoading()

  const form = reactive({ username: '', password: '' })
  const error = ref('')
  const fieldError = reactive({ username: '', password: '' })
  const submitting = ref(false)
  const ssoEnabled = ref(false)
  // Shown until the probe says otherwise, so a slow probe never blanks a debug box's only way in.
  const localLogin = ref(true)

  onMounted(async () => {
    // Back from a connector's authorization page (rememberSsoResume): resume the SSO sign-in. Taken
    // first so a denied or failed sign-in also clears the mark, and never resumed over its message.
    const resume = takeSsoResume()
    if (resume !== null && !route.query.sso) {
      loading.beginEntering('login.ssoCompleting')
      rememberSsoReturn(resume)
      window.location.href = '/api/auth/oidc/start'
      return
    }
    // Set the redirect messages first: they must show even if the SSO probe is slow or throws.
    if (route.query.sso === 'denied') {
      error.value = t('login.ssoDenied')
    } else if (route.query.sso === 'failed') {
      error.value = t('login.ssoFailed')
    }
    try {
      const methods = await authProvider.loginMethods()
      ssoEnabled.value = methods.sso
      localLogin.value = methods.local
    } catch {
      // No SSO button is the safe fallback; the backend still decides whether a password works.
      ssoEnabled.value = false
    }
  })

  function signInWithMicrosoft() {
    rememberSsoReturn(route.query.redirect)
    window.location.href = '/api/auth/oidc/start'
  }

  // A wrong password never says which field was wrong; a lockout and an outage say what they are.
  function loginFailureText(result: AuthResult & { ok: false }): string {
    if (result.code === 'rate_limited') {
      const wait = 'retryAfterSeconds' in result ? result.retryAfterSeconds : undefined
      return wait
        ? t('login.rateLimited', { minutes: Math.ceil(wait / 60) })
        : t('login.rateLimitedNoTime')
    }
    return result.code === 'unavailable' ? t('login.unavailable') : t('login.invalid')
  }

  // Only the latest attempt's answer reaches the page. `submitting` keeps attempts from overlapping
  // today; the token keeps a late answer out if that ever changes.
  const attempts = createRequestSequence()

  async function onSubmit() {
    if (submitting.value) return
    error.value = ''
    fieldError.username = form.username ? '' : t('login.usernameRequired')
    fieldError.password = form.password ? '' : t('login.passwordRequired')
    if (fieldError.username || fieldError.password) return
    submitting.value = true
    try {
      const token = attempts.begin()
      const result = await auth.login(form.username, form.password)
      if (!attempts.isCurrent(token)) return
      if (result.ok) {
        // Target routes are lazy `import()`s, so the push does not settle until the chunk has been
        // fetched and the view mounted. Cover that window instead of leaving a frozen login card up;
        // `nextTick` waits for the flush that actually paints the new view.
        loading.beginEntering('login.entering')
        try {
          await router.push(safeRedirect(route.query.redirect))
          await nextTick()
        } catch {
          // A rejected navigation (aborted by a guard, chunk fetch failed) just leaves the user on
          // this page to retry. Swallow it so the click handler doesn't reject unhandled; the
          // `finally` below is what guarantees the loading layer comes down either way.
        } finally {
          loading.endEntering()
        }
      } else {
        error.value = loginFailureText(result)
      }
    } finally {
      submitting.value = false
    }
  }
</script>

<template>
  <div class="login">
    <div class="login__card">
      <h1 class="login__title">{{ $t('login.title') }}</h1>
      <p class="login__subtitle">{{ $t('login.subtitle') }}</p>

      <el-alert
        v-if="error"
        type="error"
        :title="error"
        :closable="false"
        role="alert"
        class="login__error"
      />

      <!-- The native submit is caught here, on its way up from the form: UiForm declares
           `submit` as its own event (fired only by its footer slot), so a listener on the component
           never sees the native one and the browser would reload the page instead. -->
      <div
        v-if="localLogin"
        @submit.prevent="onSubmit"
      >
        <el-form
          :model="form"
          label-position="top"
          max-width="100%"
        >
          <el-form-item
            :label="$t('login.username')"
            prop="username"
            required
            html-for="login-username"
          >
            <el-input
              id="login-username"
              v-model="form.username"
              autocomplete="username"
            />
            <div
              v-if="fieldError.username"
              class="login__field-error"
              role="alert"
            >
              {{ fieldError.username }}
            </div>
          </el-form-item>

          <el-form-item
            :label="$t('login.password')"
            prop="password"
            required
            html-for="login-password"
          >
            <el-input
              id="login-password"
              v-model="form.password"
              type="password"
              show-password
              autocomplete="current-password"
            />
            <div
              v-if="fieldError.password"
              class="login__field-error"
              role="alert"
            >
              {{ fieldError.password }}
            </div>
          </el-form-item>

          <el-button
            type="primary"
            native-type="submit"
            :loading="submitting"
            class="login__submit"
          >
            {{ $t('login.signIn') }}
          </el-button>
        </el-form>
      </div>

      <template v-if="ssoEnabled">
        <div
          v-if="localLogin"
          class="login__or"
        >
          {{ $t('login.or') }}
        </div>
        <el-button
          class="login__sso"
          @click="signInWithMicrosoft"
        >
          <svg
            class="login__sso-icon"
            viewBox="0 0 23 23"
            aria-hidden="true"
          >
            <path
              fill="#f35325"
              d="M1 1h10v10H1z"
            />
            <path
              fill="#81bc06"
              d="M12 1h10v10H12z"
            />
            <path
              fill="#05a6f0"
              d="M1 12h10v10H1z"
            />
            <path
              fill="#ffba08"
              d="M12 12h10v10H12z"
            />
          </svg>
          {{ $t('login.signInWithMicrosoft') }}
        </el-button>
      </template>
    </div>
  </div>
</template>

<style scoped>
  .login {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100%;
    padding: 2rem;
  }

  .login__card {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    width: 100%;
    max-width: 380px;
    padding: 2.5rem;
    background: var(--el-bg-color, #fff);
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-xl);
    box-shadow: var(--wb-shadow-raised);
  }

  .login__title {
    margin: 0;
    font-size: 1.7rem;
    font-weight: 700;
    letter-spacing: -0.025em;
  }

  .login__subtitle {
    margin: 0 0 1.25rem;
    color: var(--el-text-color-secondary, #909399);
    font-size: 0.92rem;
  }

  .login__error {
    margin-bottom: 0.5rem;
  }

  .login__submit {
    margin-top: 1rem;
  }

  /* Full width, which UiButton's `block` prop gave before ui-kit 0.3 removed it. */
  .login__submit,
  .login__sso {
    width: 100%;
  }

  .login__field-error {
    color: var(--el-color-danger);
    font-size: 0.8rem;
    line-height: 1.4;
  }

  .login__or {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin-top: 0.5rem;
    color: var(--el-text-color-secondary, #909399);
    font-size: 0.85rem;
  }

  .login__or::before,
  .login__or::after {
    flex: 1;
    height: 1px;
    background: var(--el-border-color, #e4e7ed);
    content: '';
  }

  .login__sso-icon {
    margin-right: 0.5rem;
  }
</style>
