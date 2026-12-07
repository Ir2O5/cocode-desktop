// Stand-in for @deepseek-ai/dsh-credentials (0.2.1): the same key grammar and
// helpers. The service itself is `ctx.credentials`, provided by the runner.
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

export function isCredentialRefName(value) {
  return typeof value === 'string' && REF_PATTERN.test(value)
}

export function credentialRef(value) {
  if (!isCredentialRefName(value)) throw new TypeError(`credential ref "${value}" must match ${String(REF_PATTERN)}`)
  return value
}

export function isCredentialKeySegment(value) {
  return typeof value === 'string' && KEY_SEGMENT_PATTERN.test(value)
}

export function credentialKey(scope, id) {
  for (const segment of [scope, id]) {
    if (!isCredentialKeySegment(segment)) throw new TypeError(`credential key segment "${segment}" must match ${String(KEY_SEGMENT_PATTERN)}`)
  }
  return `${scope}/${id}`
}

export function parseCredentialKey(value) {
  const segments = String(value).split('/')
  if (segments.length !== 2) throw new TypeError(`credential key "${value}" must be "<scope>/<id>"`)
  return credentialKey(segments[0], segments[1])
}

export const credentialKeyScope = (key) => key.slice(0, key.indexOf('/'))
export const credentialKeyId = (key) => key.slice(key.indexOf('/') + 1)

/** DSH's abstract base; CoCode's provider is the runner's ctx.credentials. */
export class CredentialProvider {
  constructor(ctx) { this.ctx = ctx }
}

export default CredentialProvider
