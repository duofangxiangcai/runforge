<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, ref } from 'vue'
  import { useRouter } from 'vue-router'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { useAuthStore } from '@/stores/auth'
  import { useSettingsStore } from '@/stores/settings'
  import { useThemeStore, type ThemePreference } from '@/stores/theme'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { languageOptions } from '@/i18n'
  import type { TimeZone } from '@/utils/datetime'
  import { failureMessage } from '@/utils/asyncGuard'

  // The person in the top bar's right corner: who is signed in, the three display preferences
  // (language, time zone, appearance), their own settings and signing out. The preferences used to be
  // two dropdowns of their own in the bar.

  const auth = useAuthStore()
  const i18n = useI18n()
  const settings = useSettingsStore()
  const theme = useThemeStore()
  const router = useRouter()
  const { timezone } = useTimeFormat()

  const panelOpen = ref(false)

  const initials = computed(() =>
    (auth.currentUser?.name ?? '')
      .split(/\s+/)
      .map((part) => part[0])
      .filter(Boolean)
      .slice(0, 2)
      .join('')
      .toUpperCase(),
  )

  // Labels in each language's own form, so a person can find theirs whatever is on screen.
  const languageChoices = languageOptions.map((l) => ({ value: l.value, label: l.label }))
  const timezoneChoices: { value: TimeZone; key: string }[] = [
    { value: 'Europe/Berlin', key: 'shell.timezone.de' },
    { value: 'Asia/Shanghai', key: 'shell.timezone.cn' },
  ]
  const themeChoices: ThemePreference[] = ['light', 'dark', 'system']

  // Switching loads the target locale's messages, which can fail. The fallback is plain English on
  // purpose: the locale that would translate it is the one that did not load.
  async function setLocale(locale: unknown) {
    try {
      await i18n.setLocale(String(locale))
    } catch (err) {
      ElMessage.error(failureMessage(err, 'Could not switch the language'))
    }
  }

  function setTimezone(tz: unknown) {
    settings.setTimezone(tz as TimeZone)
  }

  function setTheme(preference: unknown) {
    theme.setPreference(preference as ThemePreference)
  }

  function openSettings() {
    panelOpen.value = false
    void router.push('/settings')
  }

  // The store revokes the session on the backend and reloads the whole page onto /login, which is
  // what drops every store, terminal socket and notification stream; no router push is needed.
  function logout() {
    void auth.logout()
  }
</script>

<template>
  <!-- The dialog role: Element Plus derives the trigger's aria-haspopup and aria-expanded from the
       popover's role, and strips any the trigger set itself. -->
  <el-popover
    v-model:visible="panelOpen"
    role="dialog"
    trigger="click"
    placement="bottom-end"
    :width="320"
    :show-arrow="false"
  >
    <template #reference>
      <el-button
        class="user-menu__trigger wb-bar-button wb-bar-button--pill"
        :class="{ 'is-open': panelOpen }"
        :aria-label="$t('shell.user.menu', { name: auth.currentUser?.name ?? '' })"
      >
        <el-avatar
          :fallback-text="initials"
          shape="circle"
          :size="30"
        />
        <span class="user-menu__name">{{ auth.currentUser?.name }}</span>
        <AppIcon
          class="user-menu__chevron"
          name="chevron-down"
        />
      </el-button>
    </template>

    <div class="user-menu">
      <div class="user-menu__who">
        <el-avatar
          :fallback-text="initials"
          shape="circle"
          :size="40"
        />
        <div class="user-menu__identity">
          <strong class="user-menu__full-name">{{ auth.currentUser?.name }}</strong>
          <span
            v-if="auth.currentUser"
            class="user-menu__account"
          >
            {{
              $t('shell.user.signedIn', {
                username: auth.currentUser.username,
                side: auth.currentUser.side,
              })
            }}
          </span>
        </div>
        <!-- Admin has a localized label; any other role is a free-form backend string, shown as is. -->
        <el-tag
          class="user-menu__role"
          size="small"
        >
          {{ auth.isAdmin ? $t('users.roleAdmin') : auth.currentUser?.role }}
        </el-tag>
      </div>

      <div class="user-menu__prefs">
        <div class="user-menu__pref">
          <span class="user-menu__pref-label">{{ $t('shell.language') }}</span>
          <el-radio-group
            size="small"
            :aria-label="$t('shell.language')"
            :model-value="i18n.locale"
            @update:model-value="setLocale"
          >
            <el-radio-button
              v-for="opt in languageChoices"
              :key="opt.value"
              :value="opt.value"
            >
              {{ opt.label }}
            </el-radio-button>
          </el-radio-group>
        </div>

        <div class="user-menu__pref">
          <span class="user-menu__pref-label">{{ $t('shell.timezoneLabel') }}</span>
          <el-radio-group
            size="small"
            :aria-label="$t('shell.timezoneLabel')"
            :model-value="timezone"
            @update:model-value="setTimezone"
          >
            <el-radio-button
              v-for="opt in timezoneChoices.map((z) => ({ value: z.value, label: $t(z.key) }))"
              :key="opt.value"
              :value="opt.value"
            >
              {{ opt.label }}
            </el-radio-button>
          </el-radio-group>
        </div>

        <div class="user-menu__pref">
          <span class="user-menu__pref-label">{{ $t('shell.theme.label') }}</span>
          <el-radio-group
            size="small"
            :aria-label="$t('shell.theme.label')"
            :model-value="theme.preference"
            @update:model-value="setTheme"
          >
            <el-radio-button
              v-for="opt in themeChoices.map((p) => ({ value: p, label: $t(`shell.theme.${p}`) }))"
              :key="opt.value"
              :value="opt.value"
            >
              {{ opt.label }}
            </el-radio-button>
          </el-radio-group>
        </div>
      </div>

      <div class="user-menu__actions">
        <el-button
          link
          @click="openSettings"
        >
          <AppIcon name="sliders-h" />
          {{ $t('nav.settings') }}
        </el-button>
        <el-button
          link
          @click="logout"
        >
          <AppIcon name="sign-out-alt" />
          {{ $t('shell.logout') }}
        </el-button>
      </div>
    </div>
  </el-popover>
</template>

<style scoped>
  /* ---- trigger: the shared bar pill (styles/shell.css) with avatar, name and a chevron ---- */

  .user-menu__trigger {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    min-width: 0;
  }

  /* The one personal mark in the shell: the person's initials on the accent colour. */
  .user-menu__trigger :deep(.el-avatar),
  .user-menu__who :deep(.el-avatar) {
    background: var(--wb-avatar-bg);
    color: var(--wb-avatar-fg);
    font-size: 0.75rem;
  }

  .user-menu__who :deep(.el-avatar) {
    font-size: 0.95rem;
  }

  .user-menu__name {
    max-width: 14rem;
    overflow: hidden;
    font-size: 0.9rem;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .user-menu__chevron {
    color: var(--wb-bar-fg-muted);
    font-size: 0.7rem;
  }

  @media (max-width: 900px) {
    .user-menu__name {
      display: none;
    }
  }

  @media (max-width: 480px) {
    .user-menu__chevron {
      display: none;
    }
  }

  /* ---- panel ------------------------------------------------------------------------------ */

  .user-menu {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    color: var(--el-text-color-primary);
  }

  .user-menu__who {
    display: flex;
    align-items: center;
    gap: 0.7rem;
  }

  .user-menu__identity {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-width: 0;
  }

  .user-menu__full-name {
    overflow: hidden;
    font-size: 0.95rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .user-menu__account {
    color: var(--el-text-color-secondary);
    font-size: 0.78rem;
  }

  .user-menu__role {
    flex: 0 0 auto;
    align-self: flex-start;
  }

  .user-menu__prefs {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    padding: 0.85rem 0;
    border-top: 1px solid var(--el-border-color-lighter);
    border-bottom: 1px solid var(--el-border-color-lighter);
  }

  .user-menu__pref {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .user-menu__pref-label {
    color: var(--el-text-color-secondary);
    font-size: 0.78rem;
    font-weight: 600;
  }

  .user-menu__actions {
    display: flex;
    justify-content: space-between;
  }
</style>
