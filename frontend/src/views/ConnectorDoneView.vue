<script setup lang="ts">
  import { onMounted } from 'vue'
  import { useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import { endConnectPopup } from '@/connectors/popup'

  // The end of a Connect run in a popup (connectors/popup.ts). The router guard normally closes the
  // popup before this renders; opened any other way (no opener), it continues to the settings page.
  const { t } = useI18n()
  const router = useRouter()

  onMounted(() => {
    if (!endConnectPopup()) void router.replace('/settings')
  })
</script>

<template>
  <p
    class="connector-done"
    data-test="connector-done"
  >
    {{ t('settings.connectDone') }}
  </p>
</template>

<style scoped>
  .connector-done {
    padding: var(--spacing-lg);
  }
</style>
