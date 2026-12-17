<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { runPageLocation } from '@/pipeline/runPageLink'
  import type { PendingItemRow } from '@/workflow/contract'
  import { useHumanAction } from '@/workflow/useHumanAction'

  // The generic PendingItem: an item a station left for a person (PKD `pendingItems`), which outlives
  // its Run (K-205). It shows the findings and offers the item's declared actions, each sent as
  // `pendingItem.act` with the version the page showed (a moved item is refused, not overwritten).
  // A station's own material (e.g. the docs draft) goes in the default slot.
  const props = defineProps<{ item: PendingItemRow }>()
  const emit = defineEmits<{ acted: [] }>()
  const { t } = useI18n()
  const { busy, act } = useHumanAction(() => emit('acted'))

  const reason = ref('')
  watch(
    () => `${props.item.id}:${props.item.version}`,
    () => (reason.value = ''),
  )

  // `actions` is the declared action list (names), or a map keyed by name.
  const actions = computed<string[]>(() => {
    const a = props.item.actions
    if (Array.isArray(a)) return a.map(String)
    return a && typeof a === 'object' ? Object.keys(a) : []
  })
  const findings = computed(() =>
    Array.isArray(props.item.findings) ? (props.item.findings as Record<string, unknown>[]) : [],
  )
  const open = computed(() => props.item.state === 'open')

  // The declared actions are machine names from the backend. The common ones have a translated
  // label; an action a newer backend declares is shown verbatim rather than as a missing key.
  const ACTION_KEYS: Record<string, string> = {
    confirm: 'genericViews.pending.action.confirm',
    redraft: 'genericViews.pending.action.redraft',
    discard: 'genericViews.pending.action.discard',
    accept: 'genericViews.pending.action.accept',
  }
  const actionLabel = (a: string) => (ACTION_KEYS[a] ? t(ACTION_KEYS[a]) : a)
  const STATE_KEYS: Record<string, string> = {
    open: 'genericViews.pending.stateNames.open',
    acting: 'genericViews.pending.stateNames.acting',
    settled: 'genericViews.pending.stateNames.settled',
    disposed: 'genericViews.pending.stateNames.disposed',
  }
  const RUN_STATE_KEYS: Record<string, string> = {
    active: 'runViews.state.active',
    held: 'runViews.state.held',
    done: 'runViews.state.done',
    cancelled: 'runViews.state.cancelled',
  }
  const stateLabel = (s: string) => (STATE_KEYS[s] ? t(STATE_KEYS[s]) : s)
  const runStateLabel = (s: string) => (RUN_STATE_KEYS[s] ? t(RUN_STATE_KEYS[s]) : s)

  function text(f: Record<string, unknown>): string {
    return String(f.title ?? f.detail ?? f.message ?? f.ref ?? JSON.stringify(f))
  }

  function send(action: string) {
    void act({
      action: 'pendingItem.act',
      target: { pendingItem: props.item.id, version: props.item.version },
      reason: reason.value.trim(),
      args: { action },
    })
  }
</script>

<template>
  <div
    class="pending"
    data-test="pending-item"
  >
    <dl class="pending__facts">
      <dt>{{ t('genericViews.pending.station') }}</dt>
      <dd>{{ item.station }}</dd>
      <dt>{{ t('genericViews.pending.ticket') }}</dt>
      <dd>{{ item.ticketRef ?? '—' }}</dd>
      <dt>{{ t('genericViews.pending.fromKind') }}</dt>
      <dd>{{ item.fromKind }}</dd>
      <dt>{{ t('genericViews.pending.state') }}</dt>
      <dd>{{ stateLabel(item.state) }} (v{{ item.version }})</dd>
      <template v-if="item.runId">
        <dt>{{ t('genericViews.pending.run') }}</dt>
        <dd>
          <RouterLink :to="runPageLocation(item.runId)">
            {{ item.runId.slice(0, 8) }}
          </RouterLink>
          <span v-if="item.runState">({{ runStateLabel(item.runState) }})</span>
        </dd>
      </template>
    </dl>

    <ul
      v-if="findings.length > 0"
      class="pending__findings"
      data-test="pending-findings"
    >
      <li
        v-for="(f, i) in findings"
        :key="i"
      >
        <el-tag
          v-if="f.severity"
          :type="f.severity === 'blocker' ? 'danger' : f.severity === 'major' ? 'warning' : 'info'"
        >
          {{ f.severity }}
        </el-tag>
        {{ text(f) }}
      </li>
    </ul>

    <slot />

    <template v-if="open && actions.length > 0">
      <el-form-item :label="t('genericViews.reason')">
        <el-input
          v-model="reason"
          type="textarea"
          :rows="2"
          :placeholder="t('genericViews.reasonPlaceholder')"
          data-test="pending-reason"
        />
      </el-form-item>
      <div class="pending__actions">
        <el-button
          v-for="a in actions"
          :key="a"
          :type="a === 'confirm' || a === 'accept' ? 'primary' : 'default'"
          :loading="busy === a"
          :disabled="reason.trim() === '' || (busy !== null && busy !== a)"
          :data-test="`pending-action-${a}`"
          @click="send(a)"
        >
          {{ actionLabel(a) }}
        </el-button>
      </div>
    </template>
  </div>
</template>

<style scoped>
  .pending {
    display: grid;
    min-width: 0;
    gap: var(--spacing-md);
  }

  .pending__facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--spacing-xs) var(--spacing-md);
    margin: 0;
  }

  .pending__facts dt {
    color: var(--el-text-color-secondary);
  }

  .pending__facts dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .pending__findings {
    margin: 0;
    padding-left: 1.25rem;
  }

  .pending__actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
</style>
