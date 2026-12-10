import { AuditStore } from '../audit/audit.store'
import { GovernanceService } from '../governance/governance.service'
import { SecretStore } from '../secrets/secret-store'
import { ToolGatewayService } from '../../gateway/tool-gateway.service'
import type { Identity } from '../governance/identity'
import { InMemoryPromptRepository } from './prompt-repository'
import { promptResource } from './prompt-resource'
import { PromptService } from './prompt.service'
import type { ResolvedPrompt } from './prompt-shape'

// End-to-end: the `prompt.read` resource exposed through the *real* governance front door — the same
// envelope every other tool passes (DESIGN-0023 §Faces). Proves a prompt resolution is governed +
// audited like any call, and that the resource is a local read carrying no backend credential.
describe('prompt.read through the gateway envelope', () => {
  let audit: AuditStore
  let gateway: ToolGatewayService
  const wang: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

  beforeEach(() => {
    audit = new AuditStore()
    const gov = new GovernanceService(audit)
    const secrets = new SecretStore()
    const prompts = new PromptService(new InMemoryPromptRepository())
    gateway = new ToolGatewayService(gov, audit, secrets, promptResource(prompts))
    gateway.onModuleInit()
  })

  it('lists the prompt.read read tool with no credential reference', () => {
    const list = gateway.list()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ name: 'prompt.read', axis: 'prompt', kind: 'read' })
    expect('authRef' in list[0]).toBe(false)
  })

  it('resolves a prompt by entry point and audits one ok read', async () => {
    const result = await gateway.invoke({
      identity: wang,
      tool: 'prompt.read',
      input: { entry_point: 'commit', locale: 'de' },
    })
    const data = result.data as ResolvedPrompt
    expect(data.locale).toBe('de')
    expect(data.fellBack).toBe(false)
    expect(data.content).toContain('Conventional')

    const log = audit.list({ actor: 'wang' })
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ action: 'prompt.read', target: 'prompt.read', outcome: 'ok' })
  })

  it('falls back to en for an absent locale through the gateway input', async () => {
    const result = await gateway.invoke({
      identity: wang,
      tool: 'prompt.read',
      input: { entry_point: 'code-review', locale: 'zh' },
    })
    const data = result.data as ResolvedPrompt
    expect(data.locale).toBe('en')
    expect(data.fellBack).toBe(true)
  })

  it('defaults to en when no locale is supplied', async () => {
    const result = await gateway.invoke({
      identity: wang,
      tool: 'prompt.read',
      input: { entry_point: 'diagram' },
    })
    expect((result.data as ResolvedPrompt).locale).toBe('en')
  })
})
