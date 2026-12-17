import type { RouteLocationNamedRaw } from 'vue-router'

// The one way any page links to a run's own page (`/pipeline/runs/:id`, route `pipeline-run`).
// Run ids are uuids in the new engine.

/** The run page as a route location, for `router.push` and `RouterLink`. */
export function runPageLocation(id: string): RouteLocationNamedRaw {
  return { name: 'pipeline-run', params: { id } }
}
