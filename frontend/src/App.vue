<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, ref, watch } from 'vue'
  import { RouterLink, RouterView, useRoute } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import AppLoadingScreen from '@/components/AppLoadingScreen.vue'
  import AppNavProgress from '@/components/AppNavProgress.vue'
  import NotificationBell from '@/components/NotificationBell.vue'
  import AppMenu from '@/shell/AppMenu.vue'
  import AppUserMenu from '@/shell/AppUserMenu.vue'
  import Wordmark from '@/shell/Wordmark.vue'
  import { categoryLabelKey, locateRoute, visibleMenu } from '@/shell/menu'
  import { useAuthStore } from '@/stores/auth'
  import { useLogStatus } from '@/logs/status'
  import { useThemeStore } from '@/stores/theme'
  import { useAppLoading } from '@/composables/useAppLoading'

  const auth = useAuthStore()
  const i18n = useI18n()
  const route = useRoute()
  // Created at the root so the theme follows the person on every page, the login page included.
  const theme = useThemeStore()

  // Destructured so the template gets auto-unwrapped refs (properties of a plain object are not).
  const { enteringMessage, navigating } = useAppLoading()

  const logStatus = useLogStatus()
  const menu = computed(() =>
    visibleMenu(auth.isAdmin, { logging: logStatus.value?.enabled === true }),
  )
  const location = computed(() => locateRoute(route.path, menu.value))
  const isDark = computed(() => theme.theme === 'dark')

  // The page scrolls inside .app-body rather than the document, so the browser's own scroll handling
  // on navigation does not reach it: each new page starts at its top.
  const body = ref<HTMLElement | null>(null)
  watch(
    () => route.path,
    () => {
      if (body.value) body.value.scrollTop = 0
    },
  )
  const themeToggleLabel = computed(() =>
    isDark.value ? 'shell.theme.toLight' : 'shell.theme.toDark',
  )
</script>

<template>
  <div class="app-shell">
    <!-- Suppressed while the full-screen layer is up, so the two never stack. -->
    <AppNavProgress
      :active="navigating && !enteringMessage"
      :below-bar="auth.isAuthenticated"
    />

    <!-- The whole bar is hidden until signed in, so /login shows no chrome. -->
    <header
      v-if="auth.isAuthenticated"
      class="app-bar"
    >
      <AppMenu
        :categories="menu"
        :current="location"
        :path="route.fullPath"
      />

      <RouterLink
        to="/pipeline/tickets"
        class="app-bar__brand"
        :aria-label="$t('shell.tickets')"
      >
        <Wordmark />
      </RouterLink>

      <!-- Where the current page sits in the menu, since the menu itself is folded away. -->
      <div
        v-if="location"
        class="app-bar__where"
      >
        <span class="app-bar__where-category">{{ $t(categoryLabelKey(location.category)) }}</span>
        <AppIcon
          class="app-bar__where-separator"
          name="chevron-right"
        />
        <span class="app-bar__where-page">{{ $t(location.item.labelKey) }}</span>
      </div>

      <div class="app-bar__actions">
        <NotificationBell />
        <el-button
          class="app-bar__theme wb-bar-button wb-bar-button--icon"
          :icon="isDark ? 'sun' : 'moon'"
          :aria-label="$t(themeToggleLabel)"
          :title="$t(themeToggleLabel)"
          @click="theme.toggle()"
        />
        <span
          class="app-bar__divider"
          aria-hidden="true"
        />
        <AppUserMenu />
      </div>
    </header>

    <main
      ref="body"
      class="app-body"
    >
      <!-- Keyed by locale so the active page remounts on a language switch; this picks up
           labels built with t() at setup time (select options, table columns) that aren't
           reactive on their own. The bar above uses $t directly and updates instantly.
           The cost, accepted on purpose: a switch discards the page's unsaved state (a half-filled
           form, filters, scroll position) and re-runs its mount-time fetches. -->
      <RouterView v-slot="{ Component }">
        <component
          :is="Component"
          :key="i18n.locale"
        />
      </RouterView>
    </main>

    <!-- Covers the whole shell (bar included) while an auth entry hands the user over to the app. -->
    <AppLoadingScreen
      v-if="enteringMessage"
      :message="$t(enteringMessage)"
    />
  </div>
</template>

<style scoped>
  .app-shell {
    /* Single source of truth for the bar height: AppNavProgress parks itself on the bar's bottom
       edge with it, and the menu's scrim starts below it. */
    --app-bar-height: 56px;

    display: flex;
    flex-direction: column;
    height: 100%;
  }

  /* Above the page, so the menu panel hanging from the bar covers it, but below the knowledge
     assistant (a floating panel at 1000 that may be dragged up over the bar and must stay
     reachable there) and Element Plus's overlays (2000 and up, the bar's own popovers included). */
  .app-bar {
    position: relative;
    z-index: 900;
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 0.4rem;
    height: var(--app-bar-height);
    padding: 0 0.9rem 0 0.6rem;
    border-bottom: 1px solid var(--wb-bar-border);
    background: var(--wb-bar-bg);
    /* Nothing scrolls underneath the bar, so this only softens what a fixed overlay shows through;
       it is what keeps the strip reading as glass rather than as a grey band. */
    backdrop-filter: var(--wb-blur);
    box-shadow: var(--wb-bar-shadow);
    color: var(--wb-bar-fg);
  }

  .app-bar__brand {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    height: 40px;
    padding: 0 0.6rem;
    border-radius: var(--radius-sm);
    color: inherit;
    transition: background-color 0.2s ease;
  }

  .app-bar__brand:hover {
    background: var(--wb-bar-hover);
  }

  .app-bar__brand:focus-visible {
    /* box-shadow, not outline: see the focus ring in styles/shell.css. */
    box-shadow: 0 0 0 3px var(--wb-focus-ring);
  }

  .app-bar__where {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    min-width: 0;
    height: 1.5rem;
    margin-left: 0.6rem;
    padding-left: 1.1rem;
    border-left: 1px solid var(--wb-bar-divider);
    color: var(--wb-bar-fg-muted);
    font-size: 0.88rem;
    white-space: nowrap;
  }

  .app-bar__where-separator {
    font-size: 0.65rem;
    opacity: 0.8;
  }

  .app-bar__where-page {
    overflow: hidden;
    color: var(--wb-bar-fg);
    font-weight: 600;
    text-overflow: ellipsis;
  }

  .app-bar__actions {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: 0.3rem;
    margin-left: auto;
  }

  .app-bar__divider {
    width: 1px;
    height: 1.5rem;
    margin: 0 0.35rem;
    background: var(--wb-bar-divider);
  }

  @media (max-width: 900px) {
    .app-bar__where {
      display: none;
    }
  }

  /* A phone: everything in the bar has to fit beside the menu button without scrolling sideways. */
  @media (max-width: 480px) {
    .app-bar {
      gap: 0.2rem;
      padding: 0 0.4rem 0 0.25rem;
    }

    .app-bar__brand {
      padding: 0 0.35rem;
    }

    .app-bar__brand :deep(.wb-wordmark) {
      height: 24px;
    }

    .app-bar__divider {
      display: none;
    }
  }

  /* The page scrolls here, not the document, so the bar and the menu hanging from it stay put. */
  .app-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    /* The frame is AppPage's own margin (UiPage semantics); keeping padding here as well
       used to double the gutter after the migration. */
    padding: 0;
  }
</style>
