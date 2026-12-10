// The old harness GateVerdict, which the copied discipline checks return.
export interface GateVerdict {
  gate: string
  passed: boolean
  detail: string
  source: 'local' | 'substrate'
}
