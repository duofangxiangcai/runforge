import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { runPageHref, runPageLocation } from './runPageLink'

const ID = '0b7c6a52-6f0e-4a8e-9a8e-1c2d3e4f5a6b'

describe('runPageLocation', () => {
  it('names the run page route with the run id as its parameter', () => {
    expect(runPageLocation(ID)).toEqual({ name: 'pipeline-run', params: { id: ID } })
  })

  it('names the same route as the plain href', () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/pipeline/runs/:id', name: 'pipeline-run', component: {} }],
    })
    expect(router.resolve(runPageLocation(ID)).fullPath).toBe(runPageHref(ID))
  })
})
