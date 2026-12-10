// GitLab paths, built from one segment rule. A segment is alphanumerics plus `.`, `_`, `-`, and may
// not START with one of those three, which is also what makes `..` unrepresentable.
const SEGMENT = '[A-Za-z0-9][A-Za-z0-9._-]*'

/** A project path: a project always sits in a namespace, so at least two segments. */
export const PROJECT_PATH = new RegExp(`^${SEGMENT}(?:/${SEGMENT})+$`)

/** A namespace path: a group, a subgroup path, or a user's name, so one segment or more. */
export const NAMESPACE_PATH = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`)
