<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { useI18n } from '@/i18n/composable'
  import type { WorkflowDefinitionView } from '@/workflow/contract'
  import {
    elapsedLabel,
    secondsLabel,
    type JourneyAttempt,
    type JourneyEvent,
    type JourneyVisit,
    type RunTone,
  } from '@/workflow/runJourney'
  import { stationIcon, stationLabel } from '@/workflow/stationDisplay'

  // The run's process as chapters: one card per station visit (entryKey), oldest first, with its
  // Attempts and every history event in sequence. The page supplies the already-shaped visits
  // (runJourney.buildJourney); this component only words them through the active locale.
  defineProps<{
    visits: JourneyVisit[]
    definition: WorkflowDefinitionView | null
    tone: RunTone
  }>()

  const { t } = useI18n()
  const { dateTime, time } = useTimeFormat()

  const HOLD_REASONS = new Set([
    'decision',
    'question',
    'limit',
    'failure',
    'stopped',
    'outOfRepo',
    'awaiting',
    'interrupt',
  ])
  const KNOWN_ACTIONS = new Set([
    'resume',
    'accept',
    'sendback',
    'rejudge',
    'comment',
    'advance',
    'kill',
    'stop',
    'repin',
    'start',
    'raiseCostBudget',
  ])
  const ATTEMPT_STATES = new Set([
    'passed',
    'failed',
    'abandoned',
    'running',
    'queued',
    'cancelled',
  ])

  const textOf = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)

  function eventText(ev: JourneyEvent): string {
    const p = ev.payload ?? {}
    if (ev.kind === 'enter') {
      if (p.created === true)
        return t('runViews.run.journey.event.start', {
          station: stationLabel(ev.toStation ?? '', t),
        })
      if (ev.fromStation && ev.toStation && ev.fromStation !== ev.toStation)
        return t('runViews.run.journey.event.enterFrom', {
          from: stationLabel(ev.fromStation, t),
          to: stationLabel(ev.toStation, t),
        })
      return t('runViews.run.journey.event.enter', {
        station: stationLabel(ev.toStation ?? ev.fromStation ?? '', t),
      })
    }
    if (ev.kind === 'hold') {
      const reason = textOf(p.reason)
      return reason && HOLD_REASONS.has(reason)
        ? t(`runViews.status.hold.${reason}`)
        : t('runViews.run.journey.event.other', { kind: ev.kind })
    }
    if (ev.kind === 'release') {
      const action = ev.decision?.action
      return action && KNOWN_ACTIONS.has(action)
        ? t('runViews.run.journey.event.releaseBy', {
            action: t(`runActions.action.${action}`),
          })
        : t('runViews.run.journey.event.release')
    }
    if (ev.kind === 'phase') {
      const phase = textOf(p.phase)
      return phase
        ? t('runViews.run.journey.event.phase', { phase })
        : t('runViews.run.journey.event.other', { kind: ev.kind })
    }
    if (ev.kind === 'effectOutcome') {
      const name = ev.effect?.effectName
      if (!name) return t('runViews.run.journey.event.effectGeneric')
      return t(
        p.applied === false
          ? 'runViews.run.journey.event.effectFailed'
          : 'runViews.run.journey.event.effectApplied',
        { name },
      )
    }
    return t('runViews.run.journey.event.other', { kind: ev.kind })
  }

  function eventNote(ev: JourneyEvent): string {
    const p = ev.payload ?? {}
    if ((ev.kind === 'enter' || ev.kind === 'release') && ev.decision?.reason)
      return t('runViews.run.journey.reason', { reason: ev.decision.reason })
    if (ev.kind === 'effectOutcome') {
      const evidence = p.evidence
      const fromPayload =
        typeof evidence === 'object' && evidence !== null
          ? textOf((evidence as Record<string, unknown>).externalRef)
          : null
      return ev.effect?.externalRef ?? fromPayload ?? ''
    }
    if (ev.kind === 'other' && ev.decision?.reason)
      return t('runViews.run.journey.reason', { reason: ev.decision.reason })
    return ''
  }

  function attemptStateLabel(state: string | null): string {
    return state && ATTEMPT_STATES.has(state)
      ? t(`runViews.run.journey.attempt.state.${state}`)
      : (state ?? '')
  }

  function attemptDuration(a: JourneyAttempt): string {
    if (a.durationS !== null) return secondsLabel(a.durationS, t)
    return elapsedLabel(a.startedAt, a.endedAt, t)
  }

  function visitDuration(v: JourneyVisit): string {
    return elapsedLabel(v.startedAt, v.endedAt, t)
  }
</script>

<template>
  <ol
    class="journey"
    :class="`is-tone-${tone}`"
    data-test="run-journey"
  >
    <li
      v-for="visit in visits"
      :key="visit.key"
      class="visit"
      :class="{ 'is-current': visit.current }"
      :data-test="`visit-${visit.order}`"
    >
      <span class="visit__rail">
        <span class="visit__dot">
          <AppIcon :name="stationIcon(definition, visit.station)" />
        </span>
      </span>

      <div class="visit__card">
        <header class="visit__head">
          <div class="visit__title">
            <strong>{{ stationLabel(visit.station, t) }}</strong>
            <span class="visit__chip">
              {{ t('runViews.run.journey.visitNo', { n: visit.visitNo }) }}
            </span>
            <span
              v-if="visit.current"
              class="visit__chip is-current"
            >
              {{ t('runViews.run.journey.current') }}
            </span>
          </div>
          <div class="visit__times">
            <span v-if="visit.startedAt">{{ dateTime(visit.startedAt) }}</span>
            <span
              v-if="visitDuration(visit)"
              class="visit__stay"
            >
              {{ t('runViews.run.journey.stay', { n: visitDuration(visit) }) }}
            </span>
          </div>
        </header>

        <div
          v-if="visit.attempts.length > 0"
          class="attempts"
        >
          <div
            v-for="a in visit.attempts"
            :key="a.attemptId || a.index"
            class="attempt"
            :class="`is-${a.state ?? 'unknown'}`"
          >
            <span class="attempt__title">
              {{ t('runViews.run.journey.attempt.label', { n: a.index }) }}
            </span>
            <span
              v-if="a.state"
              class="attempt__state"
            >
              {{ attemptStateLabel(a.state) }}
            </span>
            <span
              v-if="attemptDuration(a)"
              class="attempt__meta"
            >
              {{ attemptDuration(a) }}
            </span>
            <span
              v-if="a.failure"
              class="attempt__failure"
            >
              {{ t('runViews.run.journey.attempt.failure', { reason: a.failure }) }}
            </span>
          </div>
        </div>

        <ol
          v-if="visit.events.length > 0"
          class="events"
        >
          <li
            v-for="ev in visit.events"
            :key="ev.key"
            class="event"
            :class="`is-${ev.tone}`"
          >
            <span
              class="event__time"
              :title="ev.at ? dateTime(ev.at) : ''"
            >
              {{ ev.at ? time(ev.at) : '' }}
            </span>
            <span
              class="event__dot"
              aria-hidden="true"
            />
            <span class="event__main">
              <span class="event__text">{{ eventText(ev) }}</span>
              <span
                v-if="eventNote(ev)"
                class="event__note"
              >
                {{ eventNote(ev) }}
              </span>
            </span>
            <span
              v-if="ev.by"
              class="event__by"
            >
              {{ ev.by }}
            </span>
          </li>
        </ol>

        <p
          v-if="visit.events.length === 0 && visit.attempts.length === 0"
          class="visit__empty"
        >
          {{ t('runViews.run.journey.empty') }}
        </p>
      </div>
    </li>
  </ol>
</template>

<style scoped>
  .journey {
    --journey-tone: var(--el-color-primary);
    display: grid;
    gap: 14px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .journey.is-tone-warning {
    --journey-tone: var(--el-color-warning);
  }

  .journey.is-tone-success {
    --journey-tone: var(--el-color-success);
  }

  .journey.is-tone-danger {
    --journey-tone: var(--el-color-danger);
  }

  .journey.is-tone-muted {
    --journey-tone: var(--el-text-color-secondary);
  }

  .visit {
    display: grid;
    grid-template-columns: 34px minmax(0, 1fr);
    gap: 0 12px;
    min-width: 0;
  }

  .visit__rail {
    position: relative;
    display: flex;
    justify-content: center;
  }

  /* The line that ties one station visit to the next. */
  .visit__rail::after {
    position: absolute;
    top: 38px;
    bottom: -18px;
    width: 2px;
    background: var(--el-border-color-lighter);
    content: '';
  }

  .visit:last-child .visit__rail::after {
    display: none;
  }

  .visit__dot {
    z-index: 1;
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: 50%;
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-size: 16px;
  }

  .visit.is-current .visit__dot {
    border-color: var(--journey-tone);
    background: color-mix(in srgb, var(--journey-tone) 16%, transparent);
    color: var(--journey-tone);
  }

  .visit__card {
    display: grid;
    gap: 10px;
    min-width: 0;
    padding: 12px 16px;
    border: 1px solid var(--el-border-color-extra-light);
    border-radius: var(--radius-md, 16px);
    background: var(--el-fill-color-light);
  }

  .visit.is-current .visit__card {
    border-color: color-mix(in srgb, var(--journey-tone) 45%, var(--el-border-color-lighter));
    background: color-mix(in srgb, var(--journey-tone) 5%, var(--el-bg-color-overlay));
  }

  .visit__head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 4px 16px;
  }

  .visit__title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .visit__title strong {
    font-size: 14px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }

  .visit__chip {
    padding: 1px 8px;
    border-radius: var(--radius-pill, 999px);
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }

  .visit__chip.is-current {
    background: color-mix(in srgb, var(--journey-tone) 16%, transparent);
    color: var(--journey-tone);
  }

  .visit__times {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 12px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }

  .visit__stay {
    font-weight: 600;
    color: var(--el-text-color-regular);
  }

  .attempts {
    display: grid;
    gap: 6px;
  }

  .attempt {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    padding: 6px 10px;
    border-radius: var(--radius-sm, 10px);
    background: var(--el-bg-color-overlay);
    font-size: 12px;
  }

  .attempt__title {
    font-weight: 650;
  }

  .attempt__state {
    padding: 1px 8px;
    border-radius: var(--radius-pill, 999px);
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-weight: 600;
  }

  .attempt.is-passed .attempt__state {
    background: color-mix(in srgb, var(--el-color-success) 14%, transparent);
    color: var(--el-color-success);
  }

  .attempt.is-abandoned .attempt__state,
  .attempt.is-failed .attempt__state,
  .attempt.is-cancelled .attempt__state {
    background: color-mix(in srgb, var(--el-color-danger) 12%, transparent);
    color: var(--el-color-danger);
  }

  .attempt.is-running .attempt__state,
  .attempt.is-queued .attempt__state {
    background: color-mix(in srgb, var(--el-color-primary) 12%, transparent);
    color: var(--el-color-primary);
  }

  .attempt__meta {
    color: var(--el-text-color-secondary);
    font-variant-numeric: tabular-nums;
  }

  .attempt__failure {
    flex-basis: 100%;
    color: var(--el-color-danger);
    overflow-wrap: anywhere;
  }

  .events {
    display: grid;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .event {
    display: grid;
    grid-template-columns: 62px 10px minmax(0, 1fr) auto;
    align-items: start;
    gap: 0 8px;
    padding: 5px 0;
    font-size: 12.5px;
  }

  .event + .event {
    border-top: 1px solid var(--el-border-color-extra-light);
  }

  .event__time {
    color: var(--el-text-color-secondary);
    font-variant-numeric: tabular-nums;
    line-height: 1.5;
  }

  .event__dot {
    width: 8px;
    height: 8px;
    margin-top: 5px;
    border-radius: 50%;
    background: var(--el-text-color-disabled);
  }

  .event.is-move .event__dot {
    background: var(--el-color-primary);
  }

  .event.is-hold .event__dot {
    background: var(--el-color-warning);
  }

  .event.is-release .event__dot {
    background: var(--el-color-success);
  }

  .event.is-effect .event__dot {
    background: var(--el-color-primary);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--el-color-primary) 18%, transparent);
  }

  .event__main {
    display: grid;
    gap: 1px;
    min-width: 0;
  }

  .event__text {
    color: var(--el-text-color-primary);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }

  .event.is-hold .event__text {
    color: var(--el-color-warning);
    font-weight: 600;
  }

  .event.is-other .event__text {
    color: var(--el-text-color-secondary);
  }

  .event__note {
    color: var(--el-text-color-secondary);
    font-size: 12px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .event__by {
    align-self: center;
    padding: 1px 8px;
    border-radius: var(--radius-pill, 999px);
    background: var(--el-fill-color);
    color: var(--el-text-color-regular);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }

  .visit__empty {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  @media (max-width: 720px) {
    .event {
      grid-template-columns: 58px 10px minmax(0, 1fr);
    }

    .event__by {
      grid-column: 3;
      justify-self: start;
      margin-top: 4px;
    }
  }
</style>
