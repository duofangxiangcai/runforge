<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import TicketTypeIcon from '@/pipeline/components/TicketTypeIcon.vue'
  import { useTicketLabels } from '@/relay/components/ticketShared'

  // A ticket's type as its icon; a click opens the source's types, each with its icon, and picking one
  // changes it. Picking the type already held changes nothing. At the head of a ticket it is the icon
  // alone; `labelled` draws it as a form field (icon and name, or the placeholder while none is
  // picked), the way the new-ticket form asks for it.
  const props = withDefaults(
    defineProps<{
      type: string
      // The source's vocabulary; the type held is offered even when it never listed it.
      options: string[]
      saving?: boolean
      labelled?: boolean
      placeholder?: string
      // As a form field: whether it is missing its required pick, and the message that says so.
      invalid?: boolean
      describedby?: string
      testId?: string
    }>(),
    {
      saving: false,
      labelled: false,
      placeholder: '',
      invalid: false,
      describedby: undefined,
      testId: 'desk-type',
    },
  )

  const emit = defineEmits<{ change: [type: string] }>()

  const { t } = useI18n()
  const { typeLabel } = useTicketLabels()

  const choices = computed(() =>
    props.type && !props.options.includes(props.type)
      ? [props.type, ...props.options]
      : props.options,
  )

  function pick(command: unknown) {
    const next = String(command)
    if (next !== props.type) emit('change', next)
  }
</script>

<template>
  <el-dropdown
    trigger="click"
    placement="bottom-start"
    :disabled="saving"
    @command="pick"
  >
    <button
      type="button"
      class="type-menu"
      :class="{ 'type-menu--field': labelled }"
      :aria-label="
        labelled
          ? t('pipelineTickets.typeField', { type: type ? typeLabel(type) : placeholder })
          : t('pipelineTickets.typeMenu', { type: typeLabel(type) })
      "
      :title="labelled ? undefined : t('pipelineTickets.typeMenu', { type: typeLabel(type) })"
      :aria-invalid="labelled ? invalid : undefined"
      :aria-describedby="describedby"
      :data-test="testId"
    >
      <TicketTypeIcon
        v-if="type || !labelled"
        :type="type"
      />
      <span
        v-if="labelled"
        class="type-menu__label"
        :class="{ 'is-placeholder': !type }"
      >
        {{ type ? typeLabel(type) : placeholder }}
      </span>
      <AppIcon
        :name="saving ? 'spinner' : 'chevron-down'"
        :spin="saving"
        class="type-menu__caret"
      />
    </button>
    <template #dropdown>
      <el-dropdown-item
        v-for="typeName in choices"
        :key="typeName"
        :command="typeName"
        :data-test="`desk-type-${typeName}`"
      >
        <span class="type-menu__item">
          <TicketTypeIcon :type="typeName" />
          {{ typeLabel(typeName) }}
        </span>
      </el-dropdown-item>
    </template>
  </el-dropdown>
</template>

<style scoped>
  .type-menu {
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-xxs);
    padding: var(--spacing-xxs);
    border: 1px solid transparent;
    border-radius: var(--radius-md);
    background: none;
    color: var(--el-text-color-secondary);
    cursor: pointer;
  }

  .type-menu:hover {
    border-color: var(--el-border-color);
  }

  .type-menu:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 1px;
  }

  .type-menu:disabled {
    cursor: progress;
  }

  .type-menu__caret {
    font-size: 0.625rem;
  }

  /* As a form field: drawn like the Ui selects beside it, from their own tokens (row height, the
     filled arrow block on the right). */
  .type-menu--field {
    justify-content: flex-start;
    gap: var(--spacing-sm);
    width: 100%;
    height: calc(var(--ui-input-row-height, 20px) + 4px);
    padding: 2px 2px 2px var(--spacing-sm-plus);
    border-color: var(--el-border-color);
    border-radius: var(--radius-base);
    background: var(--el-fill-color-blank);
    color: var(--el-text-color-regular);
    font: inherit;
    font-size: var(--font-size-micro);
    text-align: left;
  }

  .type-menu--field .ticket-type-mark {
    width: 1.125rem;
    height: 1.125rem;
    font-size: 0.625rem;
  }

  .type-menu--field .type-menu__caret {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--ui-input-row-height, 20px);
    height: var(--ui-input-row-height, 20px);
    margin-left: auto;
    border-radius: var(--radius-base);
    background: var(--color-primary);
    color: var(--color-white);
  }

  .type-menu--field[aria-invalid='true'] {
    border-color: var(--el-color-danger);
  }

  .type-menu__label.is-placeholder {
    color: var(--el-text-color-placeholder);
  }

  .type-menu__item {
    display: inline-flex;
    align-items: center;
    gap: var(--spacing-sm);
  }
</style>
