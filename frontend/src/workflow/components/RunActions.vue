<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, reactive, ref, shallowRef } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import TerminalPane from '@/components/TerminalPane.vue'
  import { useAuthStore } from '@/stores/auth'
  import type { StreamSession } from '@/terminal/contract'
  import ActionDialog from '@/workflow/components/ActionDialog.vue'
  import type {
    ActionRequest,
    ActionResponse,
    ActionTarget,
    HumanActionName,
    PlanView,
    RunPageView,
  } from '@/workflow/contract'
  import { FINDING_RULINGS, type FindingRuling } from '@/workflow/genericViewsApi'
  import { runActionGroups } from '@/workflow/runActionGroups'
  import { openDebugTerminalSession } from '@/workflow/runTerminal'

  // The Run page's human actions (HAC §2.1): the Hold's releasers, the ManualInterventions, the
  // operator buttons, the Plan actions and the debug terminal. Which buttons show follows the
  // admit table (runActionGroups); whether the action is allowed for this person is decided by the
  // backend's admit pipeline, whose refusal the dialog shows. `open()` is exposed so the page can
  // send row actions (outbox retry / drop) through the same dialog.
  const props = defineProps<{ run: RunPageView; plan: PlanView | null }>()
  const emit = defineEmits<{ changed: [] }>()

  const { t } = useI18n()
  const auth = useAuthStore()

  const groups = computed(() => runActionGroups(props.run))

  // ---- the dialog: one action at a time, with that action's fields
  const dialogOpen = ref(false)
  const current = ref<{
    action: HumanActionName
    target?: ActionTarget
    args?: Record<string, unknown>
  }>({
    action: 'comment',
  })
  const f = reactive({
    answers: {} as Record<string, string>,
    override: false,
    rulings: {} as Record<string, FindingRuling | ''>,
    routeTarget: '',
    reopenUnits: '' as '' | 'faulted' | 'all',
    targetVersion: undefined as number | undefined,
    costLimit: undefined as number | undefined,
    artifactStation: '',
    artifactType: '',
    content: '',
    credDecision: 'allow' as 'allow' | 'discard',
    fingerprints: [] as string[],
    groupId: '',
    fanout: false,
  })

  const evidence = computed(() => props.run.holdEvidence)
  const questions = computed(() => evidence.value?.questions ?? [])
  const findings = computed(() => evidence.value?.findings ?? [])
  const credentialHits = computed(() =>
    evidence.value?.error?.failureReason === 'core/external:credential-in-bundle'
      ? ((evidence.value.hits as Array<{ fingerprint: string; path?: string }> | undefined) ?? [])
      : [],
  )
  const routeOptions = computed(() => {
    const seen = new Set<string>()
    for (const h of props.run.history) {
      if (h.fromStation) seen.add(h.fromStation)
      if (h.toStation) seen.add(h.toStation)
    }
    seen.delete(props.run.station)
    return [
      { label: t('runActions.field.routeDefault'), value: '' },
      { label: t('runActions.field.self'), value: 'self' },
      ...[...seen].map((s) => ({ label: s, value: s })),
    ]
  })
  const unitOptions = computed(() => [
    { label: t('runActions.field.routeDefault'), value: '' },
    { label: t('runActions.field.unitsFaulted'), value: 'faulted' },
    { label: t('runActions.field.unitsAll'), value: 'all' },
  ])
  const rulingOptions = computed(() => [
    { label: t('runActions.field.rulingNone'), value: '' },
    ...FINDING_RULINGS.map((r) => ({
      label: t(`runActions.field.ruling.${r}`),
      value: r,
    })),
  ])
  const credOptions = computed(() => [
    { label: t('runActions.field.credAllow'), value: 'allow' },
    { label: t('runActions.field.credDiscard'), value: 'discard' },
  ])
  const groupOptions = computed(() =>
    [...new Set((props.plan?.members ?? []).map((m) => m.groupId))].map((g) => ({
      label: g,
      value: g,
    })),
  )

  const a = computed(() => current.value.action)
  const isFanoutAction = computed(
    () => !!props.run.planId && ['resume', 'accept', 'sendback', 'rejudge'].includes(a.value),
  )

  function open(action: HumanActionName, target?: ActionTarget, args?: Record<string, unknown>) {
    current.value = { action, target, args }
    Object.assign(f, {
      answers: Object.fromEntries(questions.value.map((q) => [q.id, ''])),
      override: false,
      rulings: Object.fromEntries(findings.value.map((x) => [x.ref, ''])),
      routeTarget: '',
      reopenUnits: '',
      targetVersion: undefined,
      costLimit: undefined,
      artifactStation: '',
      artifactType: '',
      content: '',
      credDecision: 'allow',
      fingerprints: credentialHits.value.map((h) => h.fingerprint),
      groupId: groupOptions.value[0]?.value ?? '',
      fanout: false,
    })
    dialogOpen.value = true
  }
  defineExpose({ open })

  function request(): Omit<ActionRequest, 'reason'> {
    const r = props.run
    const { action } = current.value
    const req: Omit<ActionRequest, 'reason'> = {
      action,
      target: current.value.target ?? { run: r.runId, entryKey: r.entryKey },
    }
    const args: Record<string, unknown> = { ...(current.value.args ?? {}) }
    // HI-5: what the page showed the decision on, when the Hold evidence names it.
    if (['resume', 'accept', 'sendback', 'rejudge'].includes(action) && evidence.value?.boundTo) {
      args.boundTo = evidence.value.boundTo
    }
    if (action === 'resume' && questions.value.length > 0) req.answers = { ...f.answers }
    if (action === 'resume' && credentialHits.value.length > 0) {
      req.credentialDecision = { decision: f.credDecision, fingerprints: [...f.fingerprints] }
    }
    if (action === 'accept') {
      if (f.override) req.override = true
      const rulings = Object.entries(f.rulings).filter(([, v]) => v !== '')
      if (rulings.length > 0) {
        req.findingRulings = rulings.map(([findingRef, ruling]) => ({
          findingRef,
          ruling: ruling as FindingRuling,
        }))
      }
    }
    if (action === 'sendback' && f.routeTarget) {
      req.route = {
        target: f.routeTarget,
        ...(f.reopenUnits ? { reopen: { units: f.reopenUnits } } : {}),
      }
    }
    if (isFanoutAction.value) req.fanout = f.fanout ? 'members' : 'self'
    if (action === 'repin' && f.targetVersion !== undefined) req.targetVersion = f.targetVersion
    if (action === 'raiseCostBudget' && f.costLimit !== undefined) args.limit = f.costLimit
    if (action === 'interrupt.reviseUpstream') {
      args.artifact = { station: f.artifactStation, type: f.artifactType }
      args.content = f.content
    }
    if ((action === 'plan.dropGroup' || action === 'plan.retryMember') && f.groupId)
      args.groupId = f.groupId
    if (action === 'startFresh') {
      req.target = {
        start: {
          workflow: r.workflowName,
          repo: r.repo,
          previousRunId: r.runId,
          ...(r.ticketSynthetic ? {} : { ticket: r.ticketRef }),
        },
      }
    }
    if (Object.keys(args).length > 0) req.args = args
    return req
  }

  // ---- Plan actions (target: the Plan and the version the page showed)
  const planActions = computed(() => {
    const p = props.plan
    if (!p) return []
    if (p.status === 'active') return ['plan.confirmOrder'] as const
    if (p.status === 'stalled') {
      return [
        'plan.dropGroup',
        'plan.retryMember',
        'plan.closePartial',
        'plan.reselectRepoSet',
      ] as const
    }
    return []
  })
  function openPlan(action: HumanActionName) {
    const p = props.plan!
    open(action, { plan: p.id, planVersion: Number(p.version) })
  }

  // ---- debug terminal (D-13.5)
  const workspaces = computed(() =>
    (props.run.workspaces ?? []).filter((w) => w.state !== 'destroyed' && w.state !== 'terminated'),
  )
  const terminalOpen = ref(false)
  const session = shallowRef<StreamSession | null>(null)
  const terminalError = ref<string | null>(null)

  async function attach(streamId: string) {
    terminalError.value = null
    try {
      session.value = await openDebugTerminalSession(streamId, auth.token, t)
      terminalOpen.value = true
    } catch (e) {
      terminalError.value = t('runActions.terminal.failed', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }
  function closeTerminal() {
    session.value?.close()
    session.value = null
  }

  function onDone(res: ActionResponse) {
    emit('changed')
    if (current.value.action === 'terminal.open' && res.result === 'applied') {
      const streamId = (res.move as { streamId?: unknown } | null)?.streamId
      if (typeof streamId === 'string') void attach(streamId)
    }
  }
</script>

<template>
  <el-card
    v-if="groups.length > 0 || planActions.length > 0 || workspaces.length > 0"
    :header="t('runActions.title')"
    data-test="run-actions"
  >
    <div
      v-for="g in groups"
      :key="g.name"
      class="action-group"
    >
      <span class="action-group__label">{{ t(`runActions.groups.${g.name}`) }}</span>
      <el-button
        v-for="name in g.actions"
        :key="name"
        :type="name === 'kill' ? 'danger' : g.name === 'decision' ? 'primary' : 'default'"
        :data-test="`action-${name}`"
        @click="open(name)"
      >
        {{ t(`runActions.action.${name}`) }}
      </el-button>
    </div>
    <div
      v-if="planActions.length > 0"
      class="action-group"
    >
      <span class="action-group__label">{{ t('runViews.run.plan') }}</span>
      <el-button
        v-for="name in planActions"
        :key="name"
        type="default"
        :data-test="`action-${name}`"
        @click="openPlan(name)"
      >
        {{ t(`runActions.action.${name}`) }}
      </el-button>
    </div>
    <div
      v-if="workspaces.length > 0"
      class="action-group"
    >
      <span class="action-group__label">{{ t('runActions.terminal.title') }}</span>
      <el-button
        v-for="w in workspaces"
        :key="w.id"
        type="default"
        :data-test="`terminal-open-${w.id}`"
        @click="open('terminal.open', undefined, { workspaceId: w.id })"
      >
        <AppIcon name="terminal" />
        {{ w.name }} ({{ w.state }})
      </el-button>
      <el-button
        type="default"
        data-test="action-terminal.close"
        @click="open('terminal.close')"
      >
        {{ t('runActions.action.terminal.close') }}
      </el-button>
    </div>
    <el-alert
      v-if="terminalError"
      type="error"
      :closable="false"
      :title="terminalError"
    />
  </el-card>

  <ActionDialog
    v-model="dialogOpen"
    :request="request"
    @done="onDone"
  >
    <template v-if="a === 'resume'">
      <el-form-item
        v-for="q in questions"
        :key="q.id"
        :label="q.text"
        required
      >
        <el-input
          v-model="f.answers[q.id]"
          type="textarea"
          :data-test="`answer-${q.id}`"
        />
      </el-form-item>
      <template v-if="credentialHits.length > 0">
        <el-form-item
          :label="t('runActions.field.credentialDecision')"
          required
        >
          <el-select
            v-model="f.credDecision"
            :clearable="false"
            :filterable="false"
          >
            <el-option
              v-for="opt in credOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('runActions.field.fingerprints')">
          <el-select
            v-model="f.fingerprints"
            multiple
            :clearable="false"
            :filterable="false"
          >
            <el-option
              v-for="opt in credentialHits.map((h) => ({
                label: h.path ? `${h.path} (${h.fingerprint})` : h.fingerprint,
                value: h.fingerprint,
              }))"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </el-form-item>
      </template>
    </template>
    <template v-if="a === 'accept'">
      <el-form-item>
        <el-checkbox
          v-model="f.override"
          :label="t('runActions.field.override')"
          data-test="accept-override"
        />
      </el-form-item>
      <el-form-item
        v-if="findings.length > 0"
        :label="t('runActions.field.rulings')"
      >
        <div class="action-rulings">
          <template
            v-for="x in findings"
            :key="x.ref"
          >
            <span>[{{ x.severity }}] {{ x.ref }}</span>
            <el-select
              v-model="f.rulings[x.ref]"
              :clearable="false"
              :filterable="false"
            >
              <el-option
                v-for="opt in rulingOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
          </template>
        </div>
      </el-form-item>
    </template>
    <template v-if="a === 'sendback'">
      <el-form-item :label="t('runActions.field.routeTarget')">
        <el-select
          v-model="f.routeTarget"
          :clearable="false"
          data-test="sendback-target"
        >
          <el-option
            v-for="opt in routeOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item
        v-if="f.routeTarget"
        :label="t('runActions.field.reopenUnits')"
      >
        <el-select
          v-model="f.reopenUnits"
          :clearable="false"
          :filterable="false"
        >
          <el-option
            v-for="opt in unitOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
    </template>
    <el-form-item v-if="isFanoutAction">
      <el-checkbox
        v-model="f.fanout"
        :label="t('runActions.field.fanout')"
      />
    </el-form-item>
    <el-form-item
      v-if="a === 'repin'"
      :label="t('runActions.field.targetVersion')"
      required
    >
      <el-input-number
        v-model="f.targetVersion"
        :min="1"
        data-test="repin-version"
      />
    </el-form-item>
    <el-form-item
      v-if="a === 'raiseCostBudget'"
      :label="t('runActions.field.costLimit')"
      required
    >
      <el-input-number
        v-model="f.costLimit"
        :min="0.01"
        data-test="cost-limit"
      />
    </el-form-item>
    <template v-if="a === 'interrupt.reviseUpstream'">
      <el-form-item
        :label="t('runActions.field.artifactStation')"
        required
      >
        <el-input v-model="f.artifactStation" />
      </el-form-item>
      <el-form-item
        :label="t('runActions.field.artifactType')"
        required
      >
        <el-input v-model="f.artifactType" />
      </el-form-item>
      <el-form-item
        :label="t('runActions.field.content')"
        required
      >
        <el-input
          v-model="f.content"
          type="textarea"
        />
      </el-form-item>
    </template>
    <el-form-item
      v-if="a === 'plan.dropGroup' || a === 'plan.retryMember'"
      :label="t('runActions.field.group')"
      required
    >
      <el-select
        v-model="f.groupId"
        :clearable="false"
      >
        <el-option
          v-for="opt in groupOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
    </el-form-item>
  </ActionDialog>

  <el-dialog
    v-model="terminalOpen"
    :title="t('runActions.terminal.title')"
    width="80%"
    :show-footer="false"
    @closed="closeTerminal"
  >
    <TerminalPane
      v-if="session"
      :session="session"
      class="action-terminal"
    />
  </el-dialog>
</template>

<style scoped>
  .action-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-sm);
  }

  .action-group__label {
    min-width: 140px;
    color: var(--el-text-color-secondary);
  }

  .action-rulings {
    display: grid;
    grid-template-columns: 1fr 180px;
    gap: var(--spacing-xs) var(--spacing-sm);
    width: 100%;
  }

  .action-terminal {
    height: 60vh;
  }
</style>
