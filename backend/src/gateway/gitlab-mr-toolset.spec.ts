import { BadRequestException } from '@nestjs/common'
import { gitlabMrToolset } from './gitlab-mr-toolset'

const wang = { username: 'wang', role: 'CN Developer' }
const build = () => {
  const mr = {
    get: jest.fn(async () => ({ iid: '5' })),
    comment: jest.fn(async () => ({ iid: '5' })),
  }
  const tools = gitlabMrToolset(mr as never)
  const by = (n: string) => tools.find((t) => t.name === n)!
  return { mr, by }
}

describe('gitlabMrToolset', () => {
  it('declares one read and one write on the gitlab axis with no shared credential', () => {
    const { by } = build()
    expect(by('gitlab.mr.read')).toMatchObject({ axis: 'gitlab', kind: 'read', action: 'mr.read' })
    expect(by('gitlab.mr.comment')).toMatchObject({
      axis: 'gitlab',
      kind: 'write',
      action: 'mr.comment',
    })
    expect(by('gitlab.mr.read').authRef).toBeUndefined()
    expect(by('gitlab.mr.comment').authRef).toBeUndefined()
  })

  it('reads and comments as the caller, with trimmed arguments', async () => {
    const { mr, by } = build()
    await by('gitlab.mr.read').handler({
      identity: wang,
      tool: 'gitlab.mr.read',
      input: { project: 'g/p', iid: '5' },
    })
    expect(mr.get).toHaveBeenCalledWith(wang, 'g/p', '5')
    await by('gitlab.mr.comment').handler({
      identity: wang,
      tool: 'gitlab.mr.comment',
      input: { project: 'g/p', iid: '5', note: ' hi ' },
    })
    expect(mr.comment).toHaveBeenCalledWith(wang, 'g/p', '5', 'hi')
  })

  it('refuses a missing project, iid or note instead of defaulting to MR 42', async () => {
    const { mr, by } = build()
    const call = async (name: string, input: Record<string, unknown>) =>
      by(name).handler({ identity: wang, tool: name, input })
    await expect(call('gitlab.mr.read', { project: 'g/p' })).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(call('gitlab.mr.comment', { project: 'g/p', iid: '5' })).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(mr.get).not.toHaveBeenCalled()
    expect(mr.comment).not.toHaveBeenCalled()
  })
})
