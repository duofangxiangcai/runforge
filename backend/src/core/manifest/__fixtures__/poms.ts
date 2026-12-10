import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPom, type PomModel } from '../pom'

// The fixture repositories: one directory per GitLab project, each holding its poms at the paths
// the repository would. A parent chain with properties-pinned versions (platform-parent ->
// sampleapp-core -> sampleapp-pca), an imported BOM (platform-bom) and two multi-module repositories.
export const FIXTURE_REPOS: Record<string, string[]> = {
  'workbench-demo/platform-parent': ['pom.xml'],
  'workbench-demo/platform-bom': ['pom.xml'],
  'workbench-demo/sampleapp-core': ['pom.xml'],
  'workbench-demo/sampleapp-pca': ['pom.xml', 'pca-model/pom.xml', 'pca-service/pom.xml'],
  'workbench-demo/psa-customer': ['pom.xml', 'client/pom.xml'],
}

export function fixtureText(project: string, path: string): string {
  return readFileSync(join(__dirname, 'poms', project.split('/')[1], path), 'utf8')
}

export function fixturePom(project: string, path = 'pom.xml'): PomModel {
  const out = readPom(fixtureText(project, path))
  if (!out.ok) throw new Error(`${project}/${path}: ${out.reason}`)
  return out.value
}
