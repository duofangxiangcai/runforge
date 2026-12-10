import type { DiagnosticCheck, Probe, ProbeOutcome } from './diagnostics.types'
import { runProbes } from './run-probes'

const probe = (id: string, run: Probe['run']): Probe => ({
  id,
  category: 'config',
  label: `Probe ${id}`,
  run,
})

describe('runProbes', () => {
  it('returns one row per single-outcome probe with latency', async () => {
    const out: ProbeOutcome = { status: 'ok' }
    const rows = await runProbes([probe('a', async () => out)], [])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'a', category: 'config', label: 'Probe a', status: 'ok' })
    expect(rows[0].latencyMs).toBeGreaterThanOrEqual(0)
  })

  it('fails a probe that does not settle within the timeout', async () => {
    const rows = await runProbes([probe('slow', () => new Promise(() => {}))], [], 50)
    expect(rows[0]).toMatchObject({
      id: 'slow',
      status: 'fail',
      reason: 'timeout after 50 ms',
    })
  })

  it('turns a thrown error into a fail row without failing the others', async () => {
    const rows = await runProbes(
      [
        probe('bad', async () => {
          throw new Error('boom')
        }),
        probe('good', async () => ({ status: 'ok' })),
      ],
      [],
    )
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ['bad', 'fail'],
      ['good', 'ok'],
    ])
    expect(rows[0].reason).toBe('boom')
  })

  it('passes multi-row results through and redacts them', async () => {
    const multi: DiagnosticCheck[] = [
      {
        id: 'm1',
        category: 'source',
        label: 'M1',
        status: 'fail',
        reason: 'token s3cr3t rejected',
        hint: 'rotate s3cr3t',
      },
      { id: 'm2', category: 'source', label: 'M2', status: 'ok' },
    ]
    const rows = await runProbes([probe('multi', async () => multi)], ['s3cr3t', undefined])
    expect(rows.map((r) => r.id)).toEqual(['m1', 'm2'])
    expect(rows[0].reason).toBe('token *** rejected')
    expect(rows[0].hint).toBe('rotate ***')
  })

  it('aborts the signal on timeout', async () => {
    let seen: AbortSignal | undefined
    await runProbes(
      [
        probe('hang', (signal) => {
          seen = signal
          return new Promise(() => {})
        }),
      ],
      [],
      20,
    )
    expect(seen?.aborted).toBe(true)
  })

  it('keeps the timeout reason when the probe rejects on abort', async () => {
    const rows = await runProbes(
      [
        probe(
          'abort',
          (signal) =>
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(new Error('aborted'))),
            ),
        ),
      ],
      [],
      20,
    )
    expect(rows[0].reason).toBe('timeout after 20 ms')
  })
})
