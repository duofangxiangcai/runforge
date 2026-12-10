<script setup lang="ts">
  // Page title block for UiPage's #header slot: title, optional subtitle, optional #actions.
  // Styles live in styles/app.css (.page-head, .subtitle).
  defineProps<{ title: string; subtitle?: string }>()
</script>

<template>
  <div class="page-head">
    <div>
      <h2 class="page-head__title">{{ title }}</h2>
      <p
        v-if="subtitle"
        class="subtitle"
      >
        {{ subtitle }}
      </p>
    </div>
    <div
      v-if="$slots.actions"
      class="page-head__actions"
    >
      <slot name="actions" />
    </div>
  </div>
</template>
