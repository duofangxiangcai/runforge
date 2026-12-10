<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { apiFetch } from '@/api'
  import { createRequestSequence } from '@/utils/asyncGuard'
  import { useProjectsStore, type ProjectMember } from '@/stores/projects'

  // The projects page's Members tab: who belongs to the open project. Adding and removing is
  // Admin-only; the server is the real gate, these controls are hidden for everyone else.
  const props = defineProps<{ projectId: number; isAdmin: boolean }>()
  const { t } = useI18n()
  const store = useProjectsStore()

  const allUsers = ref<{ id: number; name: string; email: string }[]>([])
  const selectedUserId = ref<number | undefined>(undefined)
  const loadError = ref<string | null>(null)

  // Role values are free strings from the API; localize the ones the Users page already names.
  const ROLE_KEYS: Record<string, string> = {
    Admin: 'users.roleAdmin',
    Editor: 'users.roleEditor',
    Viewer: 'users.roleViewer',
  }
  const roleLabel = (role: string) => (ROLE_KEYS[role] ? t(ROLE_KEYS[role]) : role)

  const columns = computed(() => [
    { prop: 'name', label: t('projects.memberName') },
    { prop: 'email', label: t('projects.memberEmail') },
    { prop: 'role', label: t('projects.memberRole'), template: 'role', width: 140 },
    ...(props.isAdmin ? [{ prop: 'actions', label: '', template: 'mactions', width: 90 }] : []),
  ])

  // Only this project's rows: until its read answers, and after a failed one, the store still
  // holds the project shown before, whose rows must not be listed (or removed) under this one.
  const members = computed(() => store.members.filter((m) => m.projectId === props.projectId))

  const userOptions = computed(() => {
    const taken = new Set(members.value.map((m) => m.userId))
    return allUsers.value
      .filter((u) => !taken.has(u.id))
      .map((u) => ({ label: `${u.name} (${u.email})`, value: u.id }))
  })

  const reads = createRequestSequence()
  const userReads = createRequestSequence()
  onBeforeUnmount(() => {
    reads.cancel()
    userReads.cancel()
  })

  // The member read follows the open project; a failure is shown here, not swallowed.
  async function load() {
    selectedUserId.value = undefined
    loadError.value = null
    const token = reads.begin()
    try {
      await store.loadMembers(props.projectId)
    } catch (e) {
      if (reads.isCurrent(token)) loadError.value = e instanceof Error ? e.message : ''
    }
  }
  watch(() => props.projectId, load, { immediate: true })

  // The picker's users do not depend on the project, so they are read once. /api/users needs the
  // bearer since F-01; without it the picker comes back empty and "Add member" offers nothing.
  async function loadUsers() {
    if (!props.isAdmin) return
    const token = userReads.begin()
    try {
      const users = (await apiFetch<typeof allUsers.value>('/api/users')) ?? []
      if (userReads.isCurrent(token)) allUsers.value = users
    } catch {
      if (userReads.isCurrent(token)) allUsers.value = []
    }
  }
  onMounted(loadUsers)

  function fail(key: string, e: unknown) {
    ElMessage.error(e instanceof Error ? `${t(key)}: ${e.message}` : t(key))
  }

  async function addMember() {
    if (selectedUserId.value == null) return
    try {
      await store.addMember(props.projectId, selectedUserId.value)
      selectedUserId.value = undefined
      ElMessage.success(t('projects.memberAdded'))
    } catch (e) {
      fail('projects.memberAddFailed', e)
    }
  }

  async function removeMember(m: ProjectMember) {
    try {
      await store.removeMember(props.projectId, m.userId)
      ElMessage.success(t('projects.memberRemoved'))
    } catch (e) {
      fail('projects.memberRemoveFailed', e)
    }
  }
</script>

<template>
  <section class="pmem">
    <div
      v-if="isAdmin"
      class="pmem__add"
    >
      <el-select
        v-model="selectedUserId"
        class="pmem__picker"
        :placeholder="t('projects.selectUser')"
        :aria-label="t('projects.selectUser')"
        :clearable="false"
        data-test="member-picker"
      >
        <el-option
          v-for="opt in userOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
      <el-button
        type="primary"
        :disabled="selectedUserId == null"
        data-test="add-member"
        @click="addMember"
      >
        <AppIcon name="user-plus" />
        {{ t('projects.addMember') }}
      </el-button>
    </div>

    <LoadErrorAlert
      v-if="loadError !== null"
      data-test="members-error"
      :title="t('projects.membersLoadFailed')"
      :detail="loadError"
      @retry="load"
    />

    <WorkTable
      :columns="columns"
      :data="members"
      :loading="store.membersLoading"
      row-key="userId"
      :show-filter-select="false"
      :show-pagination="false"
      :show-toolbar="false"
    >
      <template #role="{ row }">{{ roleLabel(row.role) }}</template>

      <template #empty>
        <el-empty
          v-if="loadError === null"
          :description="t('projects.noMembers')"
        />
      </template>

      <template #mactions="{ row }">
        <el-button
          v-if="isAdmin"
          icon="trash"
          color="danger"
          :aria-label="`${t('projects.removeMember')}: ${row.name}`"
          :title="t('projects.removeMember')"
          @click="removeMember(row)"
        />
      </template>
    </WorkTable>
  </section>
</template>

<style scoped>
  .pmem {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
  }

  .pmem__add {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-sm);
    max-width: 40rem;
  }

  .pmem__picker {
    flex: 1 1 16rem;
  }
</style>
