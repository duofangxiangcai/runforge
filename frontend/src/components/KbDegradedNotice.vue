<script setup lang="ts">
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { degradedDescriptionKey, type DegradedReasonLike } from '@/kb/degraded'

  // The degraded-retrieval caveat (design 2026-08-04 §6.1), shared by every surface that stands on a
  // KB retrieval: the ask stream and the diagram assistant. `type="warning"`, not `"error"` — the
  // result is still produced and still worth reading, it just must not be trusted as complete; an
  // error-red banner would teach people to read it as "this failed, ignore it". Not closable: a
  // caveat a skimming reader can flick away is a caveat nobody sees, which is the failure mode itself.
  const props = defineProps<{ reason: DegradedReasonLike }>()
  const { t } = useI18n()

  // A reason this build cannot name still gets the headline — dropping an unrecognised caveat is
  // precisely the bug being fixed here.
  const description = computed(() => {
    const key = degradedDescriptionKey(props.reason)
    return key ? t(key) : ''
  })
</script>

<template>
  <el-alert
    class="kb-degraded"
    type="warning"
    :title="t('knowledge.degradedTitle')"
    :description="description"
    :closable="false"
    show-icon
  />
</template>

<style scoped>
  .kb-degraded {
    margin: 0.4rem 0 0.6rem;
  }
</style>
