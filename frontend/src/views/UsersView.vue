<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { ref, reactive, computed, onMounted } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable' // toast service is imperative
  import { apiFetch } from '@/api'
  import { useAuthStore } from '@/stores/auth'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  type Tab = 'accounts' | 'mapping' | 'members'
  const tab = ref<Tab>('accounts')
  const tabs = computed(() => [
    { id: 'accounts', label: t('users.loginAccounts') },
    ...(isAdmin.value ? [{ id: 'mapping', label: t('users.groupMapping') }] : []),
    { id: 'members', label: t('users.memberDirectory') },
  ])

  // Values stay the English role names the backend and the other pages use; only the label is localized.
  const ROLE_KEYS: Record<string, string> = {
    Admin: 'users.roleAdmin',
    'DE Developer': 'users.roleDeDeveloper',
    'CN Developer': 'users.roleCnDeveloper',
    Viewer: 'users.roleViewer',
  }
  // One label width for every row of the add/edit dialog, so the three inputs start at the same x
  // (auto-sized labels follow the label text).
  const FORM_LABEL_WIDTH = '64px'
  const roleLabel = (role: string) => (ROLE_KEYS[role] ? t(ROLE_KEYS[role]) : role)

  // The demo bearer seam (see frontend/src/stores/aiOps.ts and activity/fetchProvider.ts): every
  // governed call is signed with the current user's demo token, resolved lazily so it always reflects
  // who is actually signed in.
  // Writes are Admin-only server-side since F-01. The server is the real gate; this only avoids
  // rendering a button that is certain to be refused - what this codebase calls a button that lies.
  // Same posture as ProjectsView.
  const isAdmin = computed(() => useAuthStore().isAdmin)

  interface User {
    id: number | null
    name: string
    email: string
    role: string
  }

  const loading = ref(false)
  const rowsError = ref<string | null>(null)
  const accountsError = ref<string | null>(null)
  const mappingsError = ref<string | null>(null)
  const rows = ref<User[]>([])

  // UiList renders a custom cell from `template` (the slot name), not `slot`/`key`.
  const columns = [
    { prop: 'name', label: t('common.name') },
    { prop: 'email', label: t('users.email') },
    { prop: 'role', label: t('users.role'), template: 'role', width: 140 },
    { prop: 'actions', label: '', template: 'actions', width: 120 },
  ]

  // The real workbench roles (matching the backend demo accounts / governance roles / KNOWN_ROLES).
  const roleOptions = computed(() =>
    Object.keys(ROLE_KEYS).map((value) => ({ label: roleLabel(value), value })),
  )

  interface AccountRow {
    username: string
    name: string
    role: string
    side: string
    authSource: string
    groups: string[]
    lastLoginAt: string | null
  }

  interface MappingRow {
    groupPath: string
    role: string
    updatedAt: string
    updatedBy: string
  }

  const accounts = ref<AccountRow[]>([])
  const accountQuery = ref('')
  // The accounts list stays read-only; the search box only narrows what is already loaded.
  const filteredAccounts = computed(() => {
    const q = accountQuery.value.trim().toLowerCase()
    if (!q) return accounts.value
    return accounts.value.filter((a) =>
      [a.username, a.name, a.role, a.side, a.authSource, ...a.groups]
        .join(' ')
        .toLowerCase()
        .includes(q),
    )
  })
  const accountsLoading = ref(false)
  const mappings = ref<MappingRow[]>([])
  const mappingsLoading = ref(false)
  const mappingForm = reactive({ groupPath: '', role: 'Admin' })

  const accountColumns = [
    { prop: 'username', label: t('common.name') },
    { prop: 'authSource', label: t('users.source'), width: 90 },
    { prop: 'side', label: t('users.side'), width: 80 },
    { prop: 'role', label: t('users.role'), template: 'accountRole', width: 140 },
    { prop: 'groups', label: t('users.groups'), template: 'accountGroups' },
    { prop: 'lastLoginAt', label: t('users.lastLogin'), template: 'accountLastLogin', width: 180 },
  ]

  const mappingColumns = [
    { prop: 'groupPath', label: t('users.groupPath') },
    { prop: 'role', label: t('users.role'), template: 'mappingRole', width: 140 },
    { prop: 'updatedBy', label: t('users.updatedBy'), width: 140 },
    { prop: 'actions', label: '', template: 'mappingActions', width: 120 },
  ]

  async function loadAccounts() {
    accountsLoading.value = true
    try {
      accounts.value = (await apiFetch<AccountRow[]>('/api/auth/accounts')) ?? []
      accountsError.value = null
    } catch (e) {
      accountsError.value = e instanceof Error ? e.message : String(e)
    } finally {
      accountsLoading.value = false
    }
  }

  async function loadMappings() {
    mappingsLoading.value = true
    try {
      mappings.value = (await apiFetch<MappingRow[]>('/api/auth/group-roles')) ?? []
      mappingsError.value = null
    } catch (e) {
      mappingsError.value = e instanceof Error ? e.message : String(e)
    } finally {
      mappingsLoading.value = false
    }
  }

  // Group paths contain slashes (e.g. /example/ai-workbench-admins), so they travel in the request
  // body, never as a URL route parameter.
  // No endpoint lists Keycloak groups, so the path stays typed; validate its shape before sending.
  const groupPathError = computed(() => {
    const p = mappingForm.groupPath.trim()
    return p && !/^\/[^\s/]+(\/[^\s/]+)*$/.test(p) ? t('users.groupPathInvalid') : ''
  })
  const mappingValid = computed(() => !!mappingForm.groupPath.trim() && !groupPathError.value)
  const mappingSaving = ref(false)

  async function saveMapping() {
    if (!mappingValid.value) return
    mappingSaving.value = true
    try {
      await apiFetch('/api/auth/group-roles', {
        method: 'PUT',
        body: { groupPath: mappingForm.groupPath.trim(), role: mappingForm.role },
        parse: 'text',
      })
      mappingForm.groupPath = ''
      ElMessage.success(t('users.mappingSaved'))
      await loadMappings()
    } catch {
      ElMessage.error(t('users.saveFailed'))
    } finally {
      mappingSaving.value = false
    }
  }

  async function clearMapping(row: MappingRow) {
    try {
      await apiFetch('/api/auth/group-roles/clear', {
        method: 'PUT',
        body: { groupPath: row.groupPath },
        parse: 'text',
      })
      ElMessage.success(t('users.mappingCleared'))
      await loadMappings()
    } catch {
      ElMessage.error(t('users.saveFailed'))
    }
  }

  onMounted(() => {
    void loadAccounts()
    // Every group-roles call is Admin-only server-side; skip the read for everyone else.
    if (isAdmin.value) void loadMappings()
  })

  async function confirmed(message: string): Promise<boolean> {
    try {
      await ElMessageBox.confirm(message)
      return true
    } catch {
      return false // cancelled
    }
  }
  async function confirmClear(row: MappingRow) {
    if (await confirmed(t('users.clearConfirm', { group: row.groupPath }))) await clearMapping(row)
  }
  async function confirmRemove(row: User) {
    if (await confirmed(t('users.deactivateConfirm', { name: row.name }))) await remove(row)
  }

  defineExpose({
    mappingForm,
    saveMapping,
    clearMapping,
    save,
    remove,
    confirmClear,
    confirmRemove,
    loadAccounts,
    loadMappings,
    load,
  })

  async function load() {
    loading.value = true
    try {
      rows.value = (await apiFetch<User[]>('/api/users')) ?? []
      rowsError.value = null
    } catch (e) {
      rowsError.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }
  onMounted(load)

  const dialogOpen = ref(false)
  const form = reactive<User>({ id: null, name: '', email: '', role: 'DE Developer' })

  function openAdd() {
    Object.assign(form, { id: null, name: '', email: '', role: 'DE Developer' })
    dialogOpen.value = true
  }
  function openEdit(row: User) {
    Object.assign(form, row)
    dialogOpen.value = true
  }

  // onSubmit runs on submit; return false to keep the dialog open on error.
  async function save(values: User) {
    try {
      const isNew = values.id == null
      await apiFetch(isNew ? '/api/users' : `/api/users/${values.id}`, {
        method: isNew ? 'POST' : 'PUT',
        body: values,
        parse: 'text',
      })
      await load()
      ElMessage.success(t('users.saved'))
    } catch {
      ElMessage.error(t('users.saveFailed'))
      return false
    }
  }

  // Retires the member rather than deleting the row (the backend archives it) — the copy says
  // "deactivate" for that reason, not "delete".
  async function remove(row: User) {
    try {
      await apiFetch(`/api/users/${row.id}`, { method: 'DELETE', parse: 'text' })
    } catch {
      ElMessage.error(t('users.deactivateFailed'))
      return
    }
    await load()
    ElMessage.success(t('users.deactivated'))
  }
</script>

<template>
  <AppPage :loading="loading">
    <template #header>
      <PageHeader :title="t('users.title')" />
    </template>

    <el-tabs
      v-model="tab"
      class="users__tabs"
    >
      <el-tab-pane
        v-for="item in tabs"
        :key="item.id"
        :label="item.label"
        :name="item.id"
      />
    </el-tabs>

    <el-card v-show="tab === 'accounts'">
      <template #header>
        <span class="card-title">{{ t('users.loginAccounts') }}</span>
      </template>
      <p class="muted users__hint">{{ t('users.loginAccountsHint') }}</p>
      <LoadErrorAlert
        v-if="accountsError"
        :title="t('users.loadFailed')"
        :detail="accountsError"
        @retry="loadAccounts"
      />
      <template v-else>
        <div class="users__search">
          <el-input
            v-model="accountQuery"
            clearable
            :aria-label="t('common.search')"
          >
            <template #append>
              <el-button
                type="primary"
                :aria-label="t('common.search')"
              >
                <AppIcon name="search" />
              </el-button>
            </template>
          </el-input>
        </div>
        <WorkTable
          :data="filteredAccounts"
          :columns="accountColumns"
          :loading="accountsLoading"
          :show-filter-select="false"
          :show-pagination="false"
        >
          <template #accountRole="{ row }">
            <el-tag>{{ roleLabel(row.role) }}</el-tag>
          </template>
          <template #accountGroups="{ row }">
            <span v-if="!row.groups.length">{{ t('users.noGroups') }}</span>
            <el-tag
              v-for="g in row.groups"
              :key="g"
            >
              {{ g }}
            </el-tag>
          </template>
          <template #accountLastLogin="{ row }">
            {{ row.lastLoginAt ? dateTime(row.lastLoginAt) : t('users.never') }}
          </template>
        </WorkTable>
      </template>
    </el-card>

    <el-card
      v-if="isAdmin"
      v-show="tab === 'mapping'"
    >
      <template #header>
        <span class="card-title">{{ t('users.groupMapping') }}</span>
      </template>
      <p class="muted users__hint">{{ t('users.groupMappingHint') }}</p>
      <div class="users__mapping-form">
        <el-form-item
          :label="t('users.groupPath')"
          class="users__mapping-path"
        >
          <el-input
            v-model="mappingForm.groupPath"
            :placeholder="t('users.groupPathPlaceholder')"
            @keyup.enter="saveMapping"
          />
          <p
            v-if="groupPathError"
            class="users__error"
            data-test="group-path-error"
          >
            {{ groupPathError }}
          </p>
        </el-form-item>
        <el-form-item :label="t('users.role')">
          <el-select
            v-model="mappingForm.role"
            :clearable="false"
            :filterable="false"
          >
            <el-option
              v-for="opt in roleOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </el-form-item>
        <el-button
          type="primary"
          :disabled="!mappingValid"
          :loading="mappingSaving"
          @click="saveMapping"
        >
          {{ t('users.addMapping') }}
        </el-button>
      </div>
      <LoadErrorAlert
        v-if="mappingsError"
        :title="t('users.loadFailed')"
        :detail="mappingsError"
        @retry="loadMappings"
      />
      <WorkTable
        v-else
        :data="mappings"
        :columns="mappingColumns"
        :loading="mappingsLoading"
        :show-filter-select="false"
        :show-pagination="false"
      >
        <template #mappingRole="{ row }">
          <el-tag>{{ roleLabel(row.role) }}</el-tag>
        </template>
        <template #mappingActions="{ row }">
          <el-button
            type="danger"
            @click="confirmClear(row)"
          >
            {{ t('users.clearMapping') }}
          </el-button>
        </template>
      </WorkTable>
    </el-card>

    <el-card v-show="tab === 'members'">
      <template #header>
        <span class="card-title">{{ t('users.memberDirectory') }}</span>
      </template>
      <LoadErrorAlert
        v-if="rowsError"
        :title="t('users.loadFailed')"
        :detail="rowsError"
        @retry="load"
      />
      <WorkTable
        v-else
        :columns="columns"
        :data="rows"
        :loading="loading"
        row-key="id"
        :show-filter-select="false"
        :show-pagination="false"
      >
        <template #toolbar-right>
          <!-- Same gate as the row actions below: this opens the Admin-only POST, so rendering it
               for anyone else is the button that lies the row actions were gated to avoid. -->
          <el-button
            v-if="isAdmin"
            type="primary"
            @click="openAdd"
          >
            {{ t('users.addUser') }}
          </el-button>
        </template>

        <template #role="{ row }">
          <el-tag>{{ roleLabel(row.role) }}</el-tag>
        </template>

        <template #actions="{ row }">
          <div
            v-if="isAdmin"
            class="users-actions"
          >
            <el-button
              icon="edit"
              type="primary"
              :title="t('common.edit')"
              :aria-label="t('common.edit')"
              @click="openEdit(row)"
            />
            <el-button
              icon="ban"
              type="danger"
              :title="t('users.deleteShort')"
              :aria-label="t('users.deleteShort')"
              @click="confirmRemove(row)"
            />
          </div>
        </template>
      </WorkTable>
    </el-card>

    <!-- Edit dialog: v-model = open, v-model:formValue = data, :on-submit = handler -->
    <el-dialog
      v-model="dialogOpen"
      v-model:form-value="form"
      :title="form.id == null ? t('users.addUser') : t('users.editUser')"
      :on-submit="(values: unknown) => save(values as User)"
    >
      <el-form-item
        prop="name"
        :label="t('common.name')"
        required
        :label-width="FORM_LABEL_WIDTH"
      >
        <el-input
          v-model="form.name"
          :placeholder="t('users.namePlaceholder')"
        />
      </el-form-item>

      <el-form-item
        prop="email"
        :label="t('users.email')"
        required
        :label-width="FORM_LABEL_WIDTH"
      >
        <el-input
          v-model="form.email"
          :placeholder="t('users.emailPlaceholder')"
        />
      </el-form-item>

      <el-form-item
        prop="role"
        :label="t('users.role')"
        :label-width="FORM_LABEL_WIDTH"
      >
        <el-select
          v-model="form.role"
          :clearable="false"
          :filterable="false"
        >
          <el-option
            v-for="opt in roleOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
    </el-dialog>
  </AppPage>
</template>

<style scoped>
  /* el-card's `title` was a Ui prop; Element Plus only draws a header from the #header slot. */
  .card-title {
    font-size: var(--font-size-mini, 14px);
    font-weight: var(--font-weight-primary, 600);
    line-height: var(--line-height-lg, 24px);
  }

  /* The account table's search field is a plain input with a filled square search button. */
  .users__search {
    margin-bottom: 0.75rem;
  }

  :deep(.users__search .el-input-group__append) {
    padding: 0;
    border-color: var(--el-color-primary);
    background: var(--el-color-primary);
    box-shadow: none;
  }

  :deep(.users__search .el-input-group__append .el-button) {
    padding: 8px 12px;
    border: 0;
    background: var(--el-color-primary);
    color: #fff;
  }

  .users__tabs {
    margin-bottom: 0.75rem;
  }

  .users-actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .users__hint {
    margin: 0 0 0.75rem;
  }

  .users__mapping-form {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }

  .users__mapping-path {
    flex: 1 1 auto;
  }

  .users__error {
    margin: 0.25rem 0 0;
    color: var(--el-color-danger);
    font-size: 0.85rem;
  }
</style>
