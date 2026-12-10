<script setup lang="ts">
  import { computed, onMounted, reactive, ref, watch } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { ApiError } from '@/api'
  import { createRequestSequence } from '@/utils/asyncGuard'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { integrationSettingsService as svc } from '@/integrations/fetchProvider'
  import type {
    GroupView,
    LookupItem,
    LookupKind,
    OAuthProbe,
    SettingGroup,
    SettingView,
    TestResult,
  } from '@/integrations/contract'
  import { sectionsOf, type Section } from './sections'

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  // Picker keys: which GitLab lookup feeds them, whether the stored value is a comma-separated list
  // (the backend splits those on ','), and for a branch picker the sibling key(s) holding its
  // project (the first one with a value wins; a list contributes its first entry). `hostKey`: the
  // value lives on the host this key names; the lookup searches GITLAB_BASE_URL, so the picker is
  // offered only while both are the same origin.
  interface Picker {
    kind: LookupKind
    multi?: boolean
    projectKeys?: string[]
    hostKey?: string
  }
  const PICKERS: Record<string, Picker> = {
    GITLAB_GROUP: { kind: 'groups' },
    LADDER_GITLAB_PROJECT: { kind: 'projects' },
    HARNESS_CONFIG_REPO: { kind: 'projects' },
    HARNESS_KNOWLEDGE_PLUGIN_REPO: { kind: 'projects' },
    KB_GITLAB_PROJECTS: { kind: 'projects', multi: true },
    KB_GITLAB_PROJECT: { kind: 'projects', multi: true },
    KB_GITLAB_WIKIS: { kind: 'projects', multi: true },
    WORKFLOW_REPOS: { kind: 'projects', multi: true },
    KB_GITLAB_BRANCH: {
      kind: 'branches',
      projectKeys: ['KB_GITLAB_PROJECTS', 'KB_GITLAB_PROJECT'],
    },
    LADDER_GITLAB_BRANCH: { kind: 'branches', projectKeys: ['LADDER_GITLAB_PROJECT'] },
    HARNESS_CONFIG_REF: { kind: 'branches', projectKeys: ['HARNESS_CONFIG_REPO'] },
    KB_WRITE_GENERAL_WIKI: { kind: 'projects', hostKey: 'KB_WIKI_BASE_URL' },
  }
  // Free text on purpose, with a hint: GitLab cannot list a wiki repository's branches, and the
  // project wikis are project=wiki pairs, which no single picker expresses. A Jira field id is read
  // off the site's field configuration, which only a person's own Jira token could list.
  const HINTS: Record<string, string> = {
    KB_WIKI_BRANCH: 'KB_WIKI_BRANCH',
    KB_PROJECT_WIKIS: 'KB_PROJECT_WIKIS',
    JIRA_PROJECT_KEYS: 'JIRA_PROJECT_KEYS',
    JIRA_FIELD_REPO: 'jiraField',
    JIRA_FIELD_REQUIREMENT_REF: 'jiraField',
    JIRA_FIELD_DIRECTION: 'jiraField',
  }
  // Keys with a fixed set of values: a plain select, never typed. Every advisor key is an on/off
  // switch (the master switch and one per built capability).
  const ON_OFF = ['true', 'false']
  const choicesOf = (key: string): string[] | undefined =>
    key === 'INTERNAL_TICKETS_ENABLED' || key.startsWith('ADVISOR_') ? ON_OFF : undefined
  // Groups with a connection test of their own (the ticket sources and the advisors' switches hold
  // no deployment credential).
  const TESTED = new Set<SettingGroup>(['gitlab', 'erpnext'])
  const BRANCH_KEYS = Object.keys(PICKERS).filter((k) => PICKERS[k].kind === 'branches')
  const SEARCH_DELAY_MS = 250

  type Draft = string | string[]
  const groups = ref<GroupView[]>([])
  // The group shown, picked from the segmented control above the sections.
  const activeGroup = ref('')
  // Expanded collapse items per group: the first section starts open, the rest closed.
  const open = reactive<Record<string, string[]>>({})
  const loadError = ref('')
  const drafts = reactive<Record<string, Draft>>({})
  // What each draft was seeded with: Save stays off while the draft equals it (E15).
  const seeded = reactive<Record<string, string>>({})
  const errors = reactive<Record<string, string>>({})
  const busy = reactive<Record<string, boolean>>({})
  const results = reactive<Record<string, TestResult[]>>({})
  const oauthProbes = reactive<Record<string, OAuthProbe | undefined>>({})
  const options = reactive<Record<string, { label: string; value: string }[]>>({})
  const searching = reactive<Record<string, boolean>>({})
  // Fields whose last lookup failed, with the reason as a note. Only a field that never got a list
  // falls back to a text input; the next lookup that succeeds clears both.
  const lookupDown = reactive<Record<string, string>>({})
  const timers: Record<string, ReturnType<typeof setTimeout>> = {}

  const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))
  // A multi draft is compared as its joined string; UiSelect's clear may leave undefined.
  const joined = (d: Draft | undefined | null) => (Array.isArray(d) ? d.join(',') : (d ?? ''))

  function seed(s: SettingView) {
    const v = s.secret ? '' : (s.value ?? '')
    drafts[s.key] = PICKERS[s.key]?.multi ? v.split(',').filter(Boolean) : v
    seeded[s.key] = v
  }

  const dirty = (s: SettingView) => joined(drafts[s.key]) !== seeded[s.key]

  function projectOf(p: Picker): string | undefined {
    for (const k of p.projectKeys ?? []) {
      const first = joined(drafts[k]).split(',')[0]?.trim()
      if (first) return first
    }
    return undefined
  }

  async function fetchOptions(key: string, search = '') {
    const p = PICKERS[key]
    const project = projectOf(p)
    if (p.kind === 'branches' && !project) {
      options[key] = []
      return
    }
    searching[key] = true
    try {
      const { items } = await svc.lookup(p.kind, search, project)
      options[key] = items.map((i: LookupItem) => ({
        label: `${i.name} (${i.path})`,
        value: i.path,
      }))
      delete lookupDown[key]
    } catch (e) {
      lookupDown[key] = reason(e)
    } finally {
      searching[key] = false
    }
  }

  // Typing in a picker asks GitLab, debounced; a typed value that matches nothing is still accepted.
  function search(key: string, query: string) {
    clearTimeout(timers[key])
    timers[key] = setTimeout(() => void fetchOptions(key, query), SEARCH_DELAY_MS)
  }

  // A reload after a save supersedes the one still in flight, so an older answer never lands last.
  const loads = createRequestSequence()

  async function load() {
    const token = loads.begin()
    loadError.value = ''
    try {
      const { groups: fresh } = await svc.list()
      if (!loads.isCurrent(token)) return
      groups.value = fresh
    } catch (e) {
      if (loads.isCurrent(token)) loadError.value = reason(e)
      return
    }
    groups.value.forEach((g) => g.settings.forEach(seed))
    if (!groups.value.some((g) => g.id === activeGroup.value))
      activeGroup.value = groups.value[0]?.id ?? ''
    for (const g of groups.value)
      open[g.id] ??= sectionsOf(g.id, g.settings)
        .slice(0, 1)
        .map((x) => x.id)
    const keys = groups.value.flatMap((g) =>
      g.settings.map((s) => s.key).filter((k) => PICKERS[k] && !otherHost(PICKERS[k])),
    )
    await Promise.all(keys.map((k) => fetchOptions(k)))
  }

  // A branch picker follows its project: when the sibling draft changes, its list is fetched again.
  watch(
    () => BRANCH_KEYS.map((k) => projectOf(PICKERS[k]) ?? ''),
    (now, before) => {
      now.forEach((project, i) => {
        if (project !== before[i] && seeded[BRANCH_KEYS[i]] !== undefined)
          void fetchOptions(BRANCH_KEYS[i])
      })
    },
  )

  function apply(view: SettingView) {
    for (const g of groups.value) {
      const i = g.settings.findIndex((s) => s.key === view.key)
      if (i >= 0) g.settings[i] = view
    }
    seed(view)
  }

  class Cancelled extends Error {}

  async function run(key: string, action: () => Promise<SettingView>, ok: string) {
    busy[key] = true
    errors[key] = ''
    try {
      apply(await action())
      ElMessage.success(t(ok))
    } catch (e) {
      if (e instanceof Cancelled) return
      errors[key] = e instanceof ApiError ? e.message : t('integrations.saveFailed')
    } finally {
      busy[key] = false
    }
  }

  // A base-URL change that would carry stored tokens to another host answers 409 with the tokens'
  // labels (`keys`) and setting keys (`settingKeys`); the Admin confirms (they are rebound to the new
  // origin) or the save does not happen.
  function staleTokens(e: unknown): { keys: string[]; settingKeys: string[] } | undefined {
    if (!(e instanceof ApiError) || e.status !== 409) return undefined
    const { keys, settingKeys } = (e.body ?? {}) as { keys?: unknown; settingKeys?: unknown }
    if (!Array.isArray(keys) || !Array.isArray(settingKeys)) return undefined
    return { keys: keys.map(String), settingKeys: settingKeys.map(String) }
  }

  // Runs a save or reset; on a 409 the Admin confirms the listed tokens and the call repeats with
  // exactly their keys. The server answers 409 again when the list changed meanwhile: that list is
  // confirmed afresh, so no token is rebound without having been shown.
  async function confirmingRebind(
    call: (confirmTokens?: string[]) => Promise<SettingView>,
  ): Promise<SettingView> {
    let confirmed: string[] | undefined
    for (;;) {
      try {
        return await call(confirmed)
      } catch (e) {
        const stale = staleTokens(e)
        if (!stale) throw e
        try {
          await ElMessageBox.confirm(
            t('integrations.rebindConfirm', { keys: stale.keys.join(', ') }),
            t('integrations.rebindTitle'),
          )
        } catch {
          throw new Cancelled()
        }
        confirmed = stale.settingKeys
      }
    }
  }

  const saveValue = (key: string, value: string) =>
    confirmingRebind((c) => (c ? svc.save(key, value, c) : svc.save(key, value)))

  // UiSelect's clear control may emit undefined/null for a single select; '' is the explicit unset.
  function save(s: SettingView) {
    return run(s.key, () => saveValue(s.key, joined(drafts[s.key])), 'integrations.saved')
  }

  // A secret cannot be cleared by emptying its input (Save stays disabled), so unsetting is its own
  // confirmed action: it stores '' and the environment value stops applying.
  async function unset(s: SettingView) {
    try {
      await ElMessageBox.confirm(
        t('integrations.unsetConfirm', { name: s.label }),
        t('integrations.unsetTitle'),
      )
    } catch {
      return // cancelled
    }
    await run(s.key, () => svc.save(s.key, ''), 'integrations.unsetDone')
  }
  const reset = (s: SettingView) =>
    run(
      s.key,
      () => confirmingRebind((c) => (c ? svc.reset(s.key, c) : svc.reset(s.key))),
      'integrations.resetDone',
    )

  async function test(g: GroupView) {
    busy[g.id] = true
    try {
      const res = await svc.test(g.id as Exclude<SettingGroup, 'tickets' | 'agents'>)
      results[g.id] = res.results
      oauthProbes[g.id] = res.oauth
    } catch (e) {
      ElMessage.error(reason(e))
    } finally {
      busy[g.id] = false
    }
  }

  async function copy(uri: string) {
    try {
      await navigator.clipboard.writeText(uri)
      ElMessage.success(t('integrations.copied'))
    } catch {
      ElMessage.error(t('integrations.copyFailed'))
    }
  }

  const sourceType = (s: SettingView) => {
    if (s.source === 'page') return 'success'
    if (s.source === 'environment') return 'info'
    if (s.source === 'unrestored') return 'danger'
    return 'warning'
  }
  const variantType = (v: string) => {
    if (v === 'real') return 'success'
    if (v === 'mock') return 'warning'
    return 'danger'
  }
  const stored = (key: string) =>
    groups.value.flatMap((g) => g.settings).find((s) => s.key === key)?.value
  // An unset or unparsable URL has no origin.
  const origin = (url: string | undefined) =>
    url && URL.canParse(url) ? new URL(url).origin : undefined
  // The picker's host is set and is not the GitLab the lookup searches.
  const otherHost = (p: Picker) => {
    const host = p.hostKey && origin(stored(p.hostKey))
    return !!host && host !== origin(stored('GITLAB_BASE_URL'))
  }
  const picker = (s: SettingView) => {
    const p = PICKERS[s.key]
    return p && !otherHost(p) && !(lookupDown[s.key] && !options[s.key]) ? p : undefined
  }
  const hint = (s: SettingView) => {
    if (HINTS[s.key]) return t(`integrations.hint.${HINTS[s.key]}`)
    if (PICKERS[s.key] && otherHost(PICKERS[s.key])) return t('integrations.hint.wikiOtherHost')
    return undefined
  }
  const hasRow = (s: SettingView) => s.source === 'page' || s.source === 'unrestored'

  const groupOptions = computed(() =>
    groups.value.map((g) => ({ label: t(`integrations.group.${g.id}`), value: g.id })),
  )
  const current = computed(() => groups.value.find((g) => g.id === activeGroup.value))
  const sections = computed(() =>
    current.value ? sectionsOf(current.value.id, current.value.settings) : [],
  )
  const configured = (sec: Section) => sec.settings.filter((s) => s.configured).length
  // A section needs attention when one of its rows cannot be used as stored.
  const attention = (sec: Section) =>
    sec.settings.some((s) => s.unrestored || s.staleOrigin || s.pending)
  // Feature states of the group, counted per variant for the status item's title.
  const variantCounts = (g: GroupView) =>
    (['real', 'mock', 'unavailable'] as const)
      .map((v) => ({ variant: v, n: g.features.filter((f) => f.variant === v).length }))
      .filter((c) => c.n > 0)

  onMounted(load)
</script>

<template>
  <div
    class="integrations"
    data-test="integrations-tab"
  >
    <LoadErrorAlert
      v-if="loadError"
      :title="t('integrations.loadFailed')"
      :detail="loadError"
      @retry="load"
    />

    <div
      v-if="current"
      class="integrations__toolbar"
    >
      <el-radio-group
        v-model="activeGroup"
        data-test="group-picker"
      >
        <el-radio-button
          v-for="opt in groupOptions"
          :key="opt.value"
          :value="opt.value"
        >
          {{ opt.label }}
        </el-radio-button>
      </el-radio-group>
      <el-button
        v-if="TESTED.has(current.id)"
        :loading="busy[current.id]"
        :data-test="`test-${current.id}`"
        @click="test(current)"
      >
        {{ t('integrations.test') }}
      </el-button>
    </div>

    <div
      v-if="current"
      :key="current.id"
      class="integrations__group"
      :data-test="`group-${current.id}`"
    >
      <div
        v-if="results[current.id] || oauthProbes[current.id]"
        class="integrations__results"
      >
        <ul
          v-if="results[current.id]"
          :data-test="`results-${current.id}`"
        >
          <li
            v-for="r in results[current.id]"
            :key="r.key"
          >
            <el-tag :type="r.ok ? 'success' : 'danger'">
              {{ r.ok ? t('integrations.ok') : t('integrations.failed') }}
            </el-tag>
            {{ r.label ?? r.key }}
            <template v-if="r.account">({{ r.account }})</template>
            <span
              v-if="!r.ok && r.error"
              class="muted"
            >
              {{ r.error }}
            </span>
            <span
              v-if="r.scopes?.length"
              class="muted"
              :data-test="`scopes-${r.key}`"
            >
              {{ t('integrations.scopes') }}: {{ r.scopes.join(', ') }}
            </span>
          </li>
        </ul>
        <p
          v-if="oauthProbes[current.id]"
          :data-test="`oauth-${current.id}`"
        >
          <el-tag :type="oauthProbes[current.id]?.ok ? 'success' : 'danger'">
            {{
              oauthProbes[current.id]?.ok
                ? t('integrations.oauth.ok')
                : t(`integrations.oauth.${oauthProbes[current.id]?.reason ?? 'unreachable'}`)
            }}
          </el-tag>
          <code v-if="oauthProbes[current.id]?.redirectUri">
            {{ oauthProbes[current.id]?.redirectUri }}
          </code>
        </p>
      </div>

      <el-collapse v-model="open[current.id]">
        <el-collapse-item
          v-for="sec in sections"
          :key="sec.id"
          :name="sec.id"
          :data-test="`section-${sec.id}`"
        >
          <template #title>
            <span class="integrations__section-title">
              {{ t(`integrations.section.${sec.id}`) }}
            </span>
            <span class="muted">
              {{
                t('integrations.configuredCount', {
                  n: configured(sec),
                  total: sec.settings.length,
                })
              }}
            </span>
            <el-tag
              v-if="attention(sec)"
              type="warning"
              size="small"
            >
              {{ t('integrations.attention') }}
            </el-tag>
          </template>

          <div
            v-for="s in sec.settings"
            :key="s.key"
            class="integrations__row"
            :data-test="`row-${s.key}`"
          >
            <div class="integrations__label">
              <strong>{{ s.label }}</strong>
              <code class="integrations__key">{{ s.key }}</code>
              <div class="integrations__tags">
                <el-tag
                  :type="sourceType(s)"
                  size="small"
                >
                  {{ t(`integrations.source.${s.source}`) }}
                </el-tag>
                <el-tag
                  v-if="s.unrestored"
                  type="danger"
                  size="small"
                  :data-test="`unrestored-${s.key}`"
                >
                  {{ t(`integrations.unrestored.${s.unrestored}`) }}
                </el-tag>
                <el-tag
                  v-if="s.pending"
                  type="warning"
                  size="small"
                  :data-test="`pending-${s.key}`"
                >
                  {{ t('integrations.pending') }}
                </el-tag>
                <el-tag
                  v-if="s.staleOrigin"
                  type="warning"
                  size="small"
                  :data-test="`stale-${s.key}`"
                >
                  {{ t('integrations.staleOrigin', { origin: s.boundTo ?? '' }) }}
                </el-tag>
                <span
                  v-if="s.secret"
                  class="muted"
                >
                  {{ s.configured ? t('integrations.set') : t('integrations.unset') }}
                </span>
              </div>
            </div>

            <div class="integrations__field">
              <el-select
                v-if="choicesOf(s.key)"
                v-model="drafts[s.key]"
                :data-test="`input-${s.key}`"
              >
                <el-option
                  v-for="opt in (choicesOf(s.key) ?? []).map((v) => ({
                    label: t(`integrations.choice.${v}`),
                    value: v,
                  }))"
                  :key="opt.value"
                  :label="opt.label"
                  :value="opt.value"
                />
              </el-select>
              <el-select
                v-else-if="picker(s)"
                v-model="drafts[s.key]"
                :multiple="PICKERS[s.key].multi"
                filterable
                allow-create
                remote
                :remote-method="(q: string) => search(s.key, q)"
                :loading="searching[s.key]"
                :data-test="`input-${s.key}`"
              >
                <el-option
                  v-for="opt in options[s.key] ?? []"
                  :key="opt.value"
                  :label="opt.label"
                  :value="opt.value"
                />
              </el-select>
              <el-input
                v-else
                v-model="drafts[s.key] as string"
                :type="s.secret ? 'password' : 'text'"
                :placeholder="s.secret ? t('integrations.secretPlaceholder') : ''"
                autocomplete="off"
                :data-test="`input-${s.key}`"
              />
              <p
                v-if="hint(s)"
                class="muted"
                :data-test="`hint-${s.key}`"
              >
                {{ hint(s) }}
              </p>
              <p
                v-if="lookupDown[s.key]"
                class="muted"
                :data-test="`note-${s.key}`"
              >
                {{ t('integrations.lookupDown') }} {{ lookupDown[s.key] }}
              </p>
              <p
                v-if="s.updatedAt"
                class="muted"
              >
                {{ t('integrations.updated') }} {{ dateTime(s.updatedAt) }} / {{ s.updatedBy }}
              </p>
              <p
                v-if="errors[s.key]"
                class="integrations__error"
                :data-test="`error-${s.key}`"
              >
                {{ errors[s.key] }}
              </p>
            </div>

            <div class="integrations__actions">
              <el-button
                type="primary"
                :disabled="busy[s.key] || !dirty(s)"
                :data-test="`save-${s.key}`"
                @click="save(s)"
              >
                {{ t('common.save') }}
              </el-button>
              <el-button
                v-if="s.secret && s.configured"
                link
                :disabled="busy[s.key]"
                :data-test="`unset-${s.key}`"
                @click="unset(s)"
              >
                {{ t('integrations.unsetAction') }}
              </el-button>
              <el-button
                v-if="hasRow(s)"
                link
                :disabled="busy[s.key]"
                :data-test="`reset-${s.key}`"
                @click="reset(s)"
              >
                {{ t('integrations.resetToEnv') }}
              </el-button>
            </div>
          </div>

          <div
            v-if="sec.id === 'oauth' && current.oauthRedirectUri"
            class="integrations__redirect"
          >
            <span class="muted">{{ t('integrations.redirectUri') }}</span>
            <code>{{ current.oauthRedirectUri }}</code>
            <el-button
              link
              :data-test="`copy-${current.id}`"
              @click="copy(current.oauthRedirectUri)"
            >
              {{ t('common.copy') }}
            </el-button>
          </div>
        </el-collapse-item>

        <el-collapse-item
          v-if="current.features.length"
          name="status"
          data-test="section-status"
        >
          <template #title>
            <span class="integrations__section-title">{{ t('integrations.section.status') }}</span>
            <el-tag
              v-for="c in variantCounts(current)"
              :key="c.variant"
              :type="variantType(c.variant)"
              size="small"
            >
              {{ c.n }} {{ t(`integrations.variant.${c.variant}`) }}
            </el-tag>
          </template>
          <ul class="integrations__features">
            <li
              v-for="f in current.features"
              :key="f.label"
            >
              <el-tag
                :type="variantType(f.variant)"
                size="small"
              >
                {{ t(`integrations.variant.${f.variant}`) }}
              </el-tag>
              <span>{{ f.label }}</span>
              <span
                v-if="f.reason"
                class="muted"
              >
                {{ f.reason }}
              </span>
            </li>
          </ul>
        </el-collapse-item>
      </el-collapse>
    </div>
  </div>
</template>

<style scoped>
  .integrations__toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-sm);
    align-items: center;
    justify-content: space-between;
    margin-bottom: var(--spacing-md);
  }

  .integrations__results {
    margin-bottom: var(--spacing-md);
  }

  .integrations__results ul,
  .integrations__features {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .integrations__results li,
  .integrations__features li {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs);
    align-items: center;
    padding: var(--spacing-xxs) 0;
  }

  .integrations__section-title {
    margin-right: var(--spacing-sm);
    font-weight: var(--font-weight-primary);
  }

  .integrations__row {
    display: grid;
    grid-template-columns: minmax(12rem, 18rem) minmax(0, 1fr) 18rem;
    gap: var(--spacing-sm) var(--spacing-md);
    align-items: start;
    padding: var(--spacing-sm) 0;
    border-bottom: 1px solid var(--color-border-light);
  }

  .integrations__row:last-of-type {
    border-bottom: none;
  }

  .integrations__label {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xxs);
    min-width: 0;
  }

  .integrations__key {
    color: var(--color-text-muted);
    font-size: var(--font-size-micro);
    overflow-wrap: anywhere;
  }

  .integrations__tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs);
    align-items: center;
  }

  .integrations__field {
    min-width: 0;
  }

  .integrations__field p {
    margin: var(--spacing-xxs) 0 0;
  }

  .integrations__actions {
    display: flex;
    gap: var(--spacing-xs);
    align-items: center;
    white-space: nowrap;
  }

  .integrations__redirect {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs);
    align-items: center;
    padding-top: var(--spacing-sm);
  }

  .integrations__error {
    color: var(--color-text-danger);
  }

  @media (width <= 768px) {
    .integrations__row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
