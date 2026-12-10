<script setup lang="ts">
  import { computed, onMounted, ref } from 'vue'
  import { useRoute } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import { CONNECTORS } from '@/auth/connectors'
  import { markConnectPopup, requestConnectGo } from '@/connectors/popup'
  import erpnextLogo from '@/connectors/logos/erpnext.svg'
  import gitlabLogo from '@/connectors/logos/gitlab.svg'

  // The first page of a Connect popup (connectors/popup.ts): which system, and one button. The
  // window that opened it holds the session and the chain, so the button only asks it to go on.
  const { t } = useI18n()
  const route = useRoute()

  const id = computed(() => String(route.query.connector ?? ''))
  // Opened without a known system (typed in, or a stale link), the page only points back.
  const system = computed(() => CONNECTORS.find((c) => c.id === id.value)?.label ?? '')
  const logos: Record<string, string> = { erpnext: erpnextLogo, gitlab: gitlabLogo }

  const going = ref(false)
  const orphan = ref(false)

  onMounted(() => {
    if (window.opener && system.value) markConnectPopup()
    else orphan.value = true
  })

  function go() {
    if (going.value) return
    if (requestConnectGo()) going.value = true
    else orphan.value = true
  }
</script>

<template>
  <div class="connector-start">
    <div class="connector-start__card">
      <img
        v-if="logos[id]"
        :src="logos[id]"
        :alt="system"
        class="connector-start__logo"
        data-test="connector-start-logo"
      />
      <template v-if="system">
        <h2 class="connector-start__title">{{ t('settings.connectStartTitle', { system }) }}</h2>
        <p class="connector-start__text">{{ t('settings.connectStartText', { system }) }}</p>
      </template>
      <p
        v-if="orphan"
        class="connector-start__text"
        data-test="connector-start-orphan"
      >
        {{ t('settings.connectStartOrphan') }}
      </p>
      <el-button
        v-else
        type="primary"
        :loading="going"
        class="connector-start__go"
        data-test="connector-start-go"
        @click="go"
      >
        {{ going ? t('settings.connectStarting') : t('settings.connectStartButton', { system }) }}
      </el-button>
    </div>
  </div>
</template>

<style scoped>
  .connector-start {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100%;
    padding: var(--spacing-xl);
  }

  .connector-start__card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--spacing-md);
    width: 100%;
    max-width: 360px;
    text-align: center;
  }

  .connector-start__logo {
    width: 72px;
    height: 72px;
  }

  .connector-start__title {
    margin: 0;
    color: var(--color-text-title);
    font-size: var(--font-size-extra-large);
  }

  .connector-start__text {
    margin: 0;
    color: var(--color-text-muted);
  }

  .connector-start__go {
    width: 100%;
  }
</style>
