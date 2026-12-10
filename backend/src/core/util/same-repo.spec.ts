import { byRepo, repoKey, sameRepo } from './same-repo'

describe('same-repo', () => {
  it('names one repository whatever the capitals', () => {
    expect(sameRepo('bitbucket/PPA/sampleapp', 'bitbucket/ppa/SampleApp')).toBe(true)
    expect(sameRepo('workbench-demo/api', 'workbench-demo/api2')).toBe(false)
    expect(repoKey('workbench-demo/API')).toBe('workbench-demo/api')
  })

  it('orders by the path in lower case, equal for two spellings of one repository', () => {
    expect(['workbench-demo/b', 'workbench-demo/A', 'workbench-demo/a-x', 'workbench-demo/C'].sort(byRepo)).toEqual([
      'workbench-demo/A',
      'workbench-demo/a-x',
      'workbench-demo/b',
      'workbench-demo/C',
    ])
    expect(byRepo('workbench-demo/Api', 'workbench-demo/api')).toBe(0)
  })
})
