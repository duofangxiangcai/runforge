<script setup lang="ts">
  import { computed } from 'vue'
  import { personHue } from '@/pipeline/ticketDesk'
  import { personInitials } from '@/relay/personInitials'

  // One person as a round badge with their initials, in a hue that stays theirs wherever they appear.
  // `person` is the id the ticket holds (an ERPNext email, a Jira account id, a login); `name`, when
  // known, is what the initials and the tooltip are taken from.
  const props = withDefaults(defineProps<{ person: string; name?: string; size?: 'sm' | 'md' }>(), {
    name: '',
    size: 'md',
  })

  const label = computed(() => props.name || props.person)
  const initials = computed(() => personInitials(label.value))
  const hue = computed(() => personHue(props.person))
</script>

<template>
  <span
    class="ticket-avatar"
    :class="`ticket-avatar--${size}`"
    :style="{ '--avatar-hue': hue }"
    :title="label"
    role="img"
    :aria-label="label"
  >
    {{ initials }}
  </span>
</template>

<style scoped>
  /* The hue is the person's; lightness and saturation are the theme's (styles/theme.css), so every
     avatar sits at the same weight on the page and stays readable in both themes. */
  .ticket-avatar {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: hsl(var(--avatar-hue) var(--wb-person-saturation) var(--wb-person-lightness));
    color: var(--wb-person-fg);
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 1;
    user-select: none;
  }

  .ticket-avatar--md {
    width: 2rem;
    height: 2rem;
    font-size: 0.75rem;
  }

  .ticket-avatar--sm {
    width: 1.5rem;
    height: 1.5rem;
    font-size: 0.625rem;
  }
</style>
