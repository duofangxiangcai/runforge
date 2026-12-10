import { ref } from 'vue'
import { ElMessage } from 'element-plus'
import { useI18n } from '@/i18n/composable'
import { postAction } from './actionsApi'
import type { ActionRequest } from './contract'
import { outcomeOf, type ActionOutcome } from './genericViewsApi'

// One action sent from a generic page: POST /api/actions, then a toast that names the outcome
// (a refusal shows its RefusalKind and the backend's own text). `busy` names the action in flight so
// its button spins and the others wait. `onLanded` runs after every answer.
export function useHumanAction(onLanded: () => void) {
  const { t } = useI18n()
  const busy = ref<string | null>(null)
  const last = ref<ActionOutcome | null>(null)

  async function act(request: ActionRequest): Promise<ActionOutcome | null> {
    if (busy.value) return null
    busy.value = String(request.args?.action ?? request.action)
    try {
      const outcome = outcomeOf(await postAction(request))
      last.value = outcome
      if (outcome.kind === 'refused') {
        // The backend sends a closed RefusalKind; name it through the catalogue rather than
        // showing the machine word. An unknown kind falls back to the wire value.
        const key = `runActions.refusal.${outcome.refusal}`
        const kind = t(key) === key ? outcome.refusal : t(key)
        ElMessage.error(t('genericViews.outcome.refused', { kind, text: outcome.text }))
      } else if (outcome.kind === 'deferred') {
        const key = `runViews.status.hold.${outcome.holdReason}`
        const reason = t(key) === key ? outcome.holdReason : t(key)
        ElMessage.warning(t('genericViews.outcome.deferred', { reason, text: outcome.text }))
      } else {
        ElMessage.success(
          outcome.kind === 'recorded' && outcome.need !== undefined
            ? t('genericViews.outcome.quorum', { have: outcome.have ?? 0, need: outcome.need })
            : outcome.kind === 'queued'
              ? t('genericViews.outcome.queued', { effects: outcome.effects.join(', ') })
              : t(`genericViews.outcome.${outcome.kind}`),
        )
      }
      // A refusal reloads too: a stale entry key or a moved item is fixed by reading again.
      onLanded()
      return outcome
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : String(e))
      return null
    } finally {
      busy.value = null
    }
  }

  return { busy, last, act }
}
