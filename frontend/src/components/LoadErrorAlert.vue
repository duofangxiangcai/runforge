<script setup lang="ts">
  // Shown when a load FAILS. Rule: on a failed load render this and NOT the list's #empty slot,
  // otherwise a read error looks like "nothing here". `title` is a localized sentence (e.g.
  // t('common.loadFailed')); `detail` is the raw backend message, shown as secondary body text.
  import { useI18n } from '@/i18n/composable'

  defineProps<{ title: string; detail?: string }>()
  defineEmits<{ retry: [] }>()
  const { t } = useI18n()
</script>

<template>
  <el-alert
    type="error"
    :title="title"
    :closable="false"
  >
    <p
      v-if="detail"
      class="muted"
      data-test="load-error-detail"
    >
      {{ detail }}
    </p>
    <el-button
      data-test="load-error-retry"
      @click="$emit('retry')"
    >
      {{ t('common.retry') }}
    </el-button>
  </el-alert>
</template>
