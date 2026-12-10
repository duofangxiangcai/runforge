<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, reactive, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { useTerminalStore } from '@/stores/terminal'
  import {
    AUTH_METHODS,
    HOST_KEY_POLICIES,
    type ConnectionProfile,
    type ProfileDraft,
  } from '@/terminal/contract'
  import { emptyDraft, validateProfileDraft } from '@/terminal/validation'

  // The connection-settings manager (DESIGN-0022 §ConnectionSettings.vue): owner-scoped profile CRUD.
  // A profile binds a credential **by `authRef` only** — the "Store credential" action writes the
  // secret to the secret store and yields the ref; the form never shows a stored secret back.
  const open = defineModel<boolean>({ default: false })
  const store = useTerminalStore()
  const { t } = useI18n()

  // UiList renders a custom cell from `template` (the slot name), not `slot`/`key`.
  // Computed, not a constant: the header has to redraw when the locale changes under it.
  const columns = computed(() => [
    { prop: 'label', label: t('terminal.connections.colLabel') },
    { prop: 'host', label: t('terminal.connections.colHost') },
    { prop: 'sshUser', label: t('terminal.connections.colUser'), width: 100 },
    {
      prop: 'hostKeyPolicy',
      label: t('terminal.connections.colHostKey'),
      template: 'policy',
      width: 110,
    },
    { prop: 'actions', label: '', template: 'actions', width: 120 },
  ])

  // Enum values stay the backend's wire values; only their labels are localized. Computed so a
  // locale switch redraws the select options and the policy tags.
  const authMethodOptions = computed(() =>
    AUTH_METHODS.map((v) => ({ label: t(`terminal.connections.authMethods.${v}`), value: v })),
  )
  const policyOptions = computed(() =>
    HOST_KEY_POLICIES.map((v) => ({
      label: t(`terminal.connections.hostKeyPolicies.${v}`),
      value: v,
    })),
  )

  // --- edit form ---
  const editOpen = ref(false)
  const editingId = ref<string | null>(null)
  const form = reactive<ProfileDraft>(emptyDraft())

  function openAdd() {
    Object.assign(form, emptyDraft())
    editingId.value = null
    editOpen.value = true
  }

  function openEdit(row: ConnectionProfile) {
    Object.assign(form, {
      label: row.label,
      host: row.host,
      port: row.port,
      sshUser: row.sshUser,
      authMethod: row.authMethod,
      authRef: row.authRef,
      hostKeyPolicy: row.hostKeyPolicy,
    })
    editingId.value = row.id
    editOpen.value = true
  }

  const errors = computed(() => validateProfileDraft(form, t))

  async function save(raw: unknown) {
    const values = raw as ProfileDraft
    const errs = validateProfileDraft(values, t)
    if (Object.keys(errs).length > 0) {
      ElMessage.error(Object.values(errs)[0] as string)
      return false
    }
    try {
      if (editingId.value) await store.updateProfile(editingId.value, values, t)
      else await store.createProfile(values, t)
      ElMessage.success(t('terminal.connections.profileSaved'))
    } catch {
      ElMessage.error(t('terminal.connections.profileSaveFailed'))
      return false
    }
  }

  async function remove(row: ConnectionProfile) {
    // Was a bare await: a rejected delete (a 403, or the profile already gone) rejected out of the
    // row's click handler as an unhandled rejection AND still toasted "deleted", telling the
    // operator a profile was removed that is still there. The store records the message too.
    try {
      await store.deleteProfile(row.id, t)
    } catch {
      // The store's own message rather than a new catalogue key: it carries the backend's reason
      // (a 403, or a profile already gone), which is what the operator needs to see here.
      ElMessage.error(store.error ?? t('terminal.errors.deleteProfile'))
      return
    }
    ElMessage.success(t('terminal.connections.profileDeleted'))
  }

  // --- store-credential sub-dialog ---
  const credOpen = ref(false)
  const cred = reactive<{ authRef: string; value: string }>({ authRef: '', value: '' })

  function openStoreCredential() {
    cred.authRef = form.authRef || ''
    cred.value = ''
    credOpen.value = true
  }

  async function saveCredential(raw: unknown) {
    const values = raw as { authRef: string; value: string }
    if (!values.authRef.trim() || !values.value.trim()) {
      ElMessage.error(t('terminal.connections.secretRequired'))
      return false
    }
    try {
      const { authRef } = await store.storeCredential({
        authRef: values.authRef,
        value: values.value,
      })
      form.authRef = authRef // bind the ref; the secret itself is never shown back
      ElMessage.success(t('terminal.connections.credentialStored'))
    } catch {
      ElMessage.error(t('terminal.connections.credentialFailed'))
      return false
    }
  }
</script>

<template>
  <el-dialog
    v-model="open"
    :title="t('terminal.connectionSettings')"
    width="720px"
  >
    <WorkTable
      :columns="columns"
      :data="store.profiles"
      :loading="store.loading"
      :show-pagination="false"
      :show-filter-select="false"
    >
      <template #toolbar-right>
        <el-button
          type="primary"
          @click="openAdd"
        >
          <AppIcon name="plus" />
          {{ t('terminal.connections.addProfile') }}
        </el-button>
      </template>

      <template #policy="{ row }">
        <el-tag :type="row.hostKeyPolicy === 'strict' ? 'success' : 'warning'">
          {{ $t(`terminal.connections.hostKeyPolicies.${row.hostKeyPolicy}`) }}
        </el-tag>
      </template>

      <template #actions="{ row }">
        <div class="row-actions">
          <el-button
            icon="edit"
            type="primary"
            :aria-label="t('terminal.connections.editRow')"
            @click="openEdit(row)"
          />
          <el-button
            icon="trash"
            color="danger"
            :aria-label="t('terminal.connections.deleteRow')"
            @click="remove(row)"
          />
        </div>
      </template>
    </WorkTable>

    <!-- Edit / add profile -->
    <el-dialog
      v-model="editOpen"
      v-model:form-value="form"
      :title="
        editingId ? t('terminal.connections.editProfile') : t('terminal.connections.addProfile')
      "
      :on-submit="save"
    >
      <el-form
        :model="form"
        @submit.prevent
      >
        <el-form-item
          prop="label"
          :label="t('terminal.connections.label')"
          required
          label-width="90px"
        >
          <el-input
            v-model="form.label"
            :placeholder="t('terminal.connections.labelPlaceholder')"
          />
        </el-form-item>
        <el-form-item
          prop="host"
          :label="t('terminal.connections.host')"
          required
          label-width="90px"
        >
          <el-input
            v-model="form.host"
            placeholder="server.example.com"
          />
        </el-form-item>
        <el-form-item
          prop="port"
          :label="t('terminal.connections.port')"
          required
          label-width="90px"
        >
          <el-input-number
            v-model="form.port"
            :min="1"
            :max="65535"
            controls-position="right"
          />
        </el-form-item>
        <el-form-item
          prop="sshUser"
          :label="t('terminal.connections.sshUser')"
          required
          label-width="90px"
        >
          <el-input
            v-model="form.sshUser"
            :placeholder="t('terminal.connections.sshUserPlaceholder')"
          />
        </el-form-item>
        <el-form-item
          prop="authMethod"
          :label="t('terminal.connections.authMethod')"
          label-width="90px"
        >
          <el-select
            v-model="form.authMethod"
            :clearable="false"
            :filterable="false"
          >
            <el-option
              v-for="opt in authMethodOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </el-form-item>
        <el-form-item
          prop="hostKeyPolicy"
          :label="t('terminal.connections.hostKeyPolicy')"
          label-width="90px"
        >
          <el-select
            v-model="form.hostKeyPolicy"
            :clearable="false"
            :filterable="false"
          >
            <el-option
              v-for="opt in policyOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </el-form-item>
        <el-form-item
          prop="authRef"
          :label="t('terminal.connections.credential')"
          label-width="90px"
          :tooltip="t('terminal.connections.credentialTooltip')"
        >
          <div class="cred-row">
            <el-input
              v-model="form.authRef"
              :placeholder="t('terminal.connections.authRefPlaceholder')"
              readonly
            />
            <el-button
              @click="openStoreCredential"
            >
              <AppIcon name="key" />
              {{ t('terminal.connections.storeCredential') }}
            </el-button>
          </div>
          <small
            v-if="errors.authRef"
            class="field-error"
          >
            {{ errors.authRef }}
          </small>
        </el-form-item>
      </el-form>
    </el-dialog>

    <!-- Store credential (writes the secret store, yields an authRef; never echoes a secret) -->
    <el-dialog
      v-model="credOpen"
      v-model:form-value="cred"
      :title="t('terminal.connections.storeCredential')"
      :on-submit="saveCredential"
    >
      <el-form
        :model="cred"
        @submit.prevent
      >
        <el-form-item
          prop="authRef"
          :label="t('terminal.connections.reference')"
          required
        >
          <el-input
            v-model="cred.authRef"
            :placeholder="t('terminal.connections.referencePlaceholder')"
          />
        </el-form-item>
        <el-form-item
          prop="value"
          :label="t('terminal.connections.secret')"
          required
        >
          <el-input
            v-model="cred.value"
            type="password"
            :placeholder="t('terminal.connections.secretPlaceholder')"
          />
        </el-form-item>
      </el-form>
    </el-dialog>
  </el-dialog>
</template>

<style scoped>
  .row-actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .cred-row {
    display: flex;
    gap: 0.5rem;
    width: 100%;
  }

  .field-error {
    color: var(--el-color-danger, #dc2626);
    font-size: 0.78rem;
  }
</style>
