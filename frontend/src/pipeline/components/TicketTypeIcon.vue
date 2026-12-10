<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed } from 'vue'
  import { ticketTypeIcon, ticketTypeKind } from '@/pipeline/runRow'
  import { useTicketLabels } from '@/relay/components/ticketShared'

  // A ticket's type as its icon, in the type's colour, named for a screen reader and on hover. The
  // same icon the pipeline's run rows use, so a ticket looks alike on both pages.
  const props = defineProps<{ type: string }>()

  const { typeLabel } = useTicketLabels()
  const label = computed(() => typeLabel(props.type))
</script>

<template>
  <span
    class="ticket-type-mark"
    :data-tone="ticketTypeKind(type)"
    role="img"
    :aria-label="label"
    :title="label"
  >
    <AppIcon
      :name="ticketTypeIcon(type)"
      class="ticket-type-mark__glyph"
    />
  </span>
</template>

<style scoped>
  .ticket-type-mark {
    --type-ink: var(--el-text-color-secondary);
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 1.375rem;
    height: 1.375rem;
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--type-ink) 14%, transparent);
    color: color-mix(in srgb, var(--type-ink) 80%, var(--el-text-color-primary));
    font-size: 0.75rem;
  }

  /* Centred in its square wherever it is drawn: a dropdown item gives every icon in it a right
     margin (Element Plus's `.el-dropdown-menu__item i`), which pushed the glyph off centre. */
  .ticket-type-mark__glyph {
    margin: 0;
  }

  .ticket-type-mark[data-tone='bug'] {
    --type-ink: var(--el-color-danger);
  }

  .ticket-type-mark[data-tone='feature'] {
    --type-ink: var(--el-color-success);
  }

  .ticket-type-mark[data-tone='question'] {
    --type-ink: var(--el-color-warning);
  }

  .ticket-type-mark[data-tone='spec'] {
    --type-ink: var(--el-color-primary);
  }
</style>
