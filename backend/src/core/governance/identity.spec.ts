import { actorKindOf } from './identity'

// One rule for every reader that tells a person's action from the machine's: who entered a station
// (`stationEntrantOf`) and the category of a row in the run's history.
describe('actorKindOf', () => {
  it('reads a person acting in their own session as a person', () => {
    expect(actorKindOf({ username: 'mmg', role: 'Admin' })).toBe('person')
    expect(actorKindOf({ username: 'wang' })).toBe('person')
  })

  it('reads the agent lane, an agent account and the MCP service as an agent', () => {
    expect(actorKindOf({ username: 'lorin', role: 'developer', via: 'agent' })).toBe('agent')
    expect(actorKindOf({ username: 'bot', role: 'Agent' })).toBe('agent')
    expect(actorKindOf({ username: 'mcp-service', role: 'developer' })).toBe('agent')
    expect(actorKindOf({ username: 'mcp-service' })).toBe('agent')
  })

  it('reads a system role, a bot and the named service identities as the system', () => {
    for (const actor of [
      { username: 'workflow-sweep-bot', role: 'system' },
      { username: 'harness-escalation-bot', role: 'Admin' },
      { username: 'station3-bot' },
      { username: 'agent-runner' },
      { username: 'system', role: 'Admin' },
      { username: 'sweep' },
      { username: 'anonymous', role: 'anonymous' },
      { username: 'kpi-collector', role: 'system' },
    ]) {
      expect(actorKindOf(actor)).toBe('system')
    }
  })
})
