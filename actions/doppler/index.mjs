// Doppler secrets for a workflow job, by OIDC (README.md, The Doppler action).
//
// The job's GitHub ID token is exchanged for a short-lived Doppler API token
// (a service account identity trusts the job's subject), the named secrets of
// one config are downloaded, every value is masked before anything else is
// written, and each becomes a step output. Outputs rather than the job's
// environment, so each step still names exactly the secrets it is given.
//
// Or, with service-token, a Doppler service token scoped to one config (one
// only a single GitHub environment holds) stands in for the sign-in. With
// allow-missing, a name the config has no value for is an empty output rather
// than a failure: for settings a job can do without.
//
// The project is always named by the workflow: the action serves every app,
// and a default would read one app's secrets for another.
//
// Nothing here prints a value, a token or a response body. No dependencies,
// so nothing is installed or bundled per run.
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const API = 'https://api.doppler.com'
const AUDIENCE = 'doppler'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SLUG = /^[a-z0-9][a-z0-9_-]{0,79}$/
const NAME = /^[A-Z_][A-Z0-9_]{0,127}$/
// Doppler adds these to every download: the project's, config's and
// environment's names, not secrets. Masking them would star out words like
// "release" or "signing" in every later log line of the job. One a job names
// in `secrets` is masked like any other value it asked for.
const METADATA = new Set(['DOPPLER_PROJECT', 'DOPPLER_CONFIG', 'DOPPLER_ENVIRONMENT'])

export function parseInputs(env) {
  const input = name => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
  const flag = name => {
    const value = input(name) || 'false'
    if (value !== 'true' && value !== 'false') throw Error(`${name} must be true or false`)
    return value === 'true'
  }
  const identity = input('identity'), serviceToken = input('service-token'), config = input('config'), project = input('project')
  if (serviceToken) {
    if (identity) throw Error('identity and service-token are two ways to sign in: give one')
    // Never echo it: a token that is not a service token may still be a secret.
    if (!serviceToken.startsWith('dp.st.')) throw Error('service-token must be a Doppler service token (dp.st.…)')
  } else if (!UUID.test(identity)) throw Error('identity must be a Doppler service account identity ID (a UUID): set the GitHub variable this workflow reads it from')
  if (!SLUG.test(config)) throw Error('config must be a Doppler config name')
  if (!project) throw Error("project is required: name the app's Doppler project in the step's `with:`")
  if (!SLUG.test(project)) throw Error('project must be a Doppler project name')
  const names = input('secrets').split(/\s+/).filter(Boolean)
  if (!names.length) throw Error('secrets names nothing to read')
  const bad = names.filter(name => !NAME.test(name) || name === 'TOKEN')
  if (bad.length) throw Error(`not secret names: ${bad.join(', ')}`)
  if (new Set(names).size !== names.length) throw Error('secrets names a secret twice')
  const exposeToken = flag('expose-token')
  if (serviceToken && exposeToken) throw Error('expose-token is for an OIDC sign-in; a service token is the caller\'s already')
  return { identity, serviceToken, config, project, names, exposeToken, allowMissing: flag('allow-missing') }
}

// mask registers a value with the runner, which then hides it in every log
// line. A multi-line value is also masked line by line: the runner matches a
// registered value within a line, so a PEM or P12 printed across lines would
// otherwise show.
export function maskCommands(value) {
  const escape = s => s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
  const parts = new Set([value, ...value.split(/\r?\n/).map(line => line.trim())])
  return [...parts].filter(Boolean).map(part => `::add-mask::${escape(part)}`)
}

// outputLines writes NAME<<delimiter … delimiter, the form a multi-line value
// needs, with a delimiter the value cannot contain.
export function outputLines(name, value) {
  let delimiter
  do delimiter = `doppler_${randomBytes(16).toString('hex')}`
  while (value.includes(delimiter))
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`
}

async function call(fetch, what, url, options) {
  let response
  try { response = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) }) }
  catch (error) { throw Error(`${what}: ${error.name === 'TimeoutError' ? 'no answer in 30 s' : 'request failed'}`) }
  let body
  try { body = await response.json() } catch { body = null }
  if (!response.ok) {
    // Doppler's error answers carry `messages`; never echo anything else.
    const messages = Array.isArray(body?.messages) ? body.messages.filter(m => typeof m === 'string').join('; ').slice(0, 300) : ''
    throw Error(`${what}: HTTP ${response.status}${messages ? ` (${messages})` : ''}`)
  }
  if (!body || typeof body !== 'object') throw Error(`${what}: the answer was not JSON`)
  return body
}

// signIn exchanges this job's GitHub ID token for a short-lived Doppler token.
async function signIn(fetch, env, identity, mask) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw Error('no GitHub OIDC token for this job: give it `permissions: id-token: write`')
  }
  const idURL = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL)
  idURL.searchParams.set('audience', AUDIENCE)
  const id = await call(fetch, 'GitHub OIDC token', idURL, { headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } })
  if (typeof id.value !== 'string' || !id.value) throw Error('GitHub OIDC token: none in the answer')
  mask(id.value)
  const auth = await call(fetch, 'Doppler sign-in', `${API}/v3/auth/oidc`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identity, token: id.value }),
  })
  if (typeof auth.token !== 'string' || !auth.token) throw Error('Doppler sign-in: no token in the answer')
  return auth
}

export async function run({ env = process.env, fetch = globalThis.fetch, write = line => process.stdout.write(line + '\n') } = {}) {
  const inputs = parseInputs(env)
  const mask = value => { for (const line of maskCommands(value)) write(line) }
  const auth = inputs.serviceToken ? { token: inputs.serviceToken } : await signIn(fetch, env, inputs.identity, mask)
  mask(auth.token)
  const download = new URL(`${API}/v3/configs/config/secrets/download`)
  for (const [key, value] of Object.entries({ project: inputs.project, config: inputs.config, format: 'json', secrets: inputs.names.join(',') })) download.searchParams.set(key, value)
  const values = await call(fetch, `Doppler ${inputs.project}/${inputs.config}`, download, { headers: { Authorization: `Bearer ${auth.token}`, Accept: 'application/json' } })
  // Mask everything that came back, but Doppler's own metadata the job did
  // not ask for, before deciding anything about it.
  const unasked = name => METADATA.has(name) && !inputs.names.includes(name)
  for (const [name, value] of Object.entries(values)) if (!unasked(name) && typeof value === 'string' && value) mask(value)
  const missing = inputs.names.filter(name => typeof values[name] !== 'string' || values[name] === '')
  if (missing.length && !inputs.allowMissing) throw Error(`Doppler ${inputs.project}/${inputs.config} has no value for ${missing.join(', ')}`)
  if (!env.GITHUB_OUTPUT) throw Error('GITHUB_OUTPUT is not set')
  let lines = inputs.names.map(name => outputLines(name, missing.includes(name) ? '' : values[name])).join('')
  if (inputs.exposeToken) lines += outputLines('token', auth.token)
  fs.appendFileSync(env.GITHUB_OUTPUT, lines)
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch(error => {
    process.stdout.write(`::error::${error.message}\n`)
    process.exitCode = 1
  })
}
