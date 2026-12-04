import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { maskCommands, outputLines, parseInputs, run } from './index.mjs'

const IDENTITY = '00000000-0000-4000-8000-000000000000'
const PEM = '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIFAKEFAKEFAKE\n-----END PRIVATE KEY-----'

// A job's environment, and a fetch standing in for GitHub's token service and
// Doppler: it records what was asked and answers from `doppler`, as the live
// API does (checked on signing/release): only the named secrets, a name the
// config lacks skipped with HTTP 200, and Doppler's own metadata keys always.
function job(t, inputs = {}, doppler = { RAILWAY_TOKEN: 'railway-value-123', MIGRATION_URL: 'postgres://u:p@h/db', APP_KEY: PEM }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doppler-action-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/id?api-version=2.0',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
    GITHUB_OUTPUT: path.join(dir, 'output'),
    INPUT_IDENTITY: IDENTITY, INPUT_CONFIG: 'production_deploy', INPUT_PROJECT: 'app',
    INPUT_SECRETS: 'RAILWAY_TOKEN\nMIGRATION_URL APP_KEY',
  }
  for (const [key, value] of Object.entries(inputs)) env[`INPUT_${key.toUpperCase()}`] = value
  const calls = [], log = []
  const fetch = async (url, options = {}) => {
    url = new URL(url)
    calls.push({ url, options })
    const answer = (status, body) => ({ ok: status < 300, status, json: async () => body })
    if (url.host === 'token.actions.example') return answer(200, { value: 'github-id-token' })
    if (url.pathname === '/v3/auth/oidc') return answer(200, { token: 'dp.sa.short-lived', expires_at: 'later' })
    if (url.pathname === '/v3/configs/config/secrets/download') {
      const wanted = url.searchParams.get('secrets')?.split(',')
      return answer(200, {
        ...Object.fromEntries(Object.entries(doppler).filter(([key]) => !wanted || wanted.includes(key))),
        DOPPLER_PROJECT: url.searchParams.get('project'), DOPPLER_CONFIG: url.searchParams.get('config'), DOPPLER_ENVIRONMENT: url.searchParams.get('config'),
      })
    }
    return answer(404, { messages: ['not found'] })
  }
  return { env, fetch, calls, log, write: line => log.push(line), output: () => fs.readFileSync(env.GITHUB_OUTPUT, 'utf8') }
}

// Parses NAME<<DELIM ... DELIM blocks the way the runner does.
function outputs(text) {
  const result = {}, lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^([^<]+)<<(.+)$/.exec(lines[i])
    if (!m) continue
    const end = lines.indexOf(m[2], i + 1)
    result[m[1]] = lines.slice(i + 1, end).join('\n'); i = end
  }
  return result
}

test('signs in by OIDC and reads only the named secrets of the one config', async t => {
  const j = job(t)
  await run(j)
  const [id, auth, download] = j.calls
  assert.equal(id.url.searchParams.get('audience'), 'doppler')
  assert.equal(id.options.headers.Authorization, 'Bearer request-token')
  assert.deepEqual(JSON.parse(auth.options.body), { identity: IDENTITY, token: 'github-id-token' })
  assert.equal(auth.options.method, 'POST')
  assert.equal(download.url.searchParams.get('project'), 'app')
  assert.equal(download.url.searchParams.get('config'), 'production_deploy')
  assert.equal(download.url.searchParams.get('secrets'), 'RAILWAY_TOKEN,MIGRATION_URL,APP_KEY')
  assert.equal(download.options.headers.Authorization, 'Bearer dp.sa.short-lived')
  assert.deepEqual(outputs(j.output()), { RAILWAY_TOKEN: 'railway-value-123', MIGRATION_URL: 'postgres://u:p@h/db', APP_KEY: PEM })
})

test('every value and token is masked before anything is written, and printed nowhere', async t => {
  const j = job(t)
  await run(j)
  for (const secret of ['github-id-token', 'dp.sa.short-lived', 'railway-value-123', 'postgres://u:p@h/db', 'MC4CAQAwBQYDK2VwBCIEIFAKEFAKEFAKE']) {
    assert.ok(j.log.includes(`::add-mask::${secret}`), `${secret} was not masked`)
  }
  assert.ok(j.log.includes('::add-mask::' + PEM.replaceAll('\n', '%0A')), 'the whole PEM was not masked')
  assert.ok(j.log.every(line => line.startsWith('::add-mask::')), 'something other than a mask was printed')
  assert.ok(!j.output().includes('dp.sa.short-lived'), 'the Doppler token became an output unasked')
})

test('a missing or empty secret fails the step by name, and nothing is output', async t => {
  const j = job(t, {}, { RAILWAY_TOKEN: '', MIGRATION_URL: 'postgres://u:p@h/db' })
  await assert.rejects(run(j), /app\/production_deploy has no value for RAILWAY_TOKEN, APP_KEY$/)
  assert.ok(!fs.existsSync(j.env.GITHUB_OUTPUT))
  assert.ok(j.log.includes('::add-mask::postgres://u:p@h/db'), 'what did come back was not masked')
})

test('expose-token adds the short-lived token as the token output', async t => {
  const j = job(t, { secrets: 'RAILWAY_TOKEN', 'expose-token': 'true' })
  await run(j)
  assert.deepEqual(outputs(j.output()), { RAILWAY_TOKEN: 'railway-value-123', token: 'dp.sa.short-lived' })
})

test('without id-token: write the job is told what to grant', async t => {
  const j = job(t)
  delete j.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  await assert.rejects(run(j), /permissions: id-token: write/)
  assert.equal(j.calls.length, 0)
})

test("Doppler's refusal names its status and messages, never a body", async t => {
  const j = job(t)
  const fetch = j.fetch
  j.fetch = async (url, options) => new URL(url).pathname === '/v3/auth/oidc'
    ? { ok: false, status: 401, json: async () => ({ messages: ['Subject claim mismatch'], echoed: 'github-id-token' }) }
    : fetch(url, options)
  await assert.rejects(run(j), error => error.message === 'Doppler sign-in: HTTP 401 (Subject claim mismatch)')
})

test('inputs are checked before anything is asked', () => {
  const base = { INPUT_IDENTITY: IDENTITY, INPUT_CONFIG: 'release', INPUT_PROJECT: 'app', INPUT_SECRETS: 'A B' }
  assert.deepEqual(parseInputs(base), { identity: IDENTITY, serviceToken: '', config: 'release', project: 'app', names: ['A', 'B'], exposeToken: false, allowMissing: false })
  for (const [change, error] of [
    [{ INPUT_IDENTITY: 'dp.st.a-real-token' }, /identity must be/],
    [{ INPUT_CONFIG: '../prd' }, /config must be/],
    [{ INPUT_PROJECT: '' }, /project is required/],
    [{ INPUT_PROJECT: 'My App' }, /project must be/],
    [{ INPUT_SECRETS: '' }, /names nothing/],
    [{ INPUT_SECRETS: 'A lower' }, /not secret names: lower/],
    [{ INPUT_SECRETS: 'TOKEN' }, /not secret names: TOKEN/],
    [{ INPUT_SECRETS: 'A A' }, /twice/],
    [{ 'INPUT_EXPOSE-TOKEN': 'yes' }, /expose-token must be true or false/],
    [{ 'INPUT_ALLOW-MISSING': 'yes' }, /allow-missing must be true or false/],
    [{ 'INPUT_SERVICE-TOKEN': 'dp.st.release.abc' }, /give one/],
    [{ INPUT_IDENTITY: '', 'INPUT_SERVICE-TOKEN': 'dp.sa.not-a-service-token' }, error => error.message.includes('dp.st.') && !error.message.includes('not-a-service-token')],
    [{ INPUT_IDENTITY: '', 'INPUT_SERVICE-TOKEN': 'dp.st.release.abc', 'INPUT_EXPOSE-TOKEN': 'true' }, /expose-token is for an OIDC sign-in/],
  ]) assert.throws(() => parseInputs({ ...base, ...change }), error)
})

test('a service token reads its config with no OIDC sign-in, and is masked', async t => {
  const j = job(t, { identity: '', 'service-token': 'dp.st.release.service-value', config: 'release', secrets: 'RAILWAY_TOKEN' })
  delete j.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  await run(j)
  assert.equal(j.calls.length, 1)
  const [download] = j.calls
  assert.equal(download.url.pathname, '/v3/configs/config/secrets/download')
  assert.equal(download.url.searchParams.get('config'), 'release')
  assert.equal(download.options.headers.Authorization, 'Bearer dp.st.release.service-value')
  assert.ok(j.log.includes('::add-mask::dp.st.release.service-value'), 'the service token was not masked')
  assert.deepEqual(outputs(j.output()), { RAILWAY_TOKEN: 'railway-value-123' })
})

test('allow-missing still reads only the named secrets, and outputs a missing or empty one empty', async t => {
  const j = job(t, { secrets: 'RAILWAY_TOKEN ABSENT EMPTY', 'allow-missing': 'true' }, { RAILWAY_TOKEN: 'railway-value-123', OTHER: 'other-value-456', EMPTY: '' })
  await run(j)
  const download = j.calls.at(-1)
  assert.equal(download.url.searchParams.get('secrets'), 'RAILWAY_TOKEN,ABSENT,EMPTY')
  assert.ok(!j.log.some(line => line.includes('other-value-456')), 'a secret not named was read')
  assert.deepEqual(outputs(j.output()), { RAILWAY_TOKEN: 'railway-value-123', ABSENT: '', EMPTY: '' })
})

// The release job's read (release.yml, the macOS signing secrets): Doppler's
// download filters by its `secrets` parameter ("Comma-delimited list of
// secrets to include in the download. Defaults to all secrets if left
// unspecified.", docs.doppler.com/reference/secrets-download), so the request
// must name the six and nothing else, never fall back to the whole config.
const APPLE = ['APPLE_DEVELOPER_ID_CERT_P12', 'APPLE_DEVELOPER_ID_CERT_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_ASC_KEY_ID', 'APPLE_ASC_ISSUER_ID', 'APPLE_ASC_PRIVATE_KEY']

test('the release read asks Doppler for exactly the six signing secrets', async t => {
  const config = { ...Object.fromEntries(APPLE.map(name => [name, `${name.toLowerCase()}-value`])), UNRELATED: 'unrelated-value-789' }
  const j = job(t, { identity: '', 'service-token': 'dp.st.release.service-value', project: 'signing', config: 'release', 'allow-missing': 'true', secrets: APPLE.join(' ') }, config)
  await run(j)
  assert.equal(j.calls.length, 1)
  assert.equal(j.calls[0].url.searchParams.get('project'), 'signing')
  assert.equal(j.calls[0].url.searchParams.get('config'), 'release')
  const asked = j.calls[0].url.searchParams.get('secrets')
  assert.ok(asked !== null, 'the download named no secrets, so Doppler sends the whole config')
  assert.deepEqual(asked.split(','), APPLE)
  assert.ok(!j.log.some(line => line.includes('unrelated-value-789')), 'a secret not named was read')
  assert.deepEqual(Object.keys(outputs(j.output())), APPLE)
})

test("Doppler's own metadata (project, config, environment names) is not masked; the secrets are", async t => {
  const j = job(t, { identity: '', 'service-token': 'dp.st.release.service-value', project: 'signing', config: 'release', 'allow-missing': 'true', secrets: 'RAILWAY_TOKEN' })
  await run(j)
  for (const word of ['signing', 'release']) assert.ok(!j.log.includes(`::add-mask::${word}`), `${word} was masked`)
  assert.ok(j.log.includes('::add-mask::railway-value-123'), 'a named secret was not masked')
  assert.deepEqual(outputs(j.output()), { RAILWAY_TOKEN: 'railway-value-123' })
})

test('a metadata key the job names is masked like any value it asked for', async t => {
  const j = job(t, { project: 'signing', config: 'release', secrets: 'RAILWAY_TOKEN DOPPLER_CONFIG' })
  await run(j)
  assert.ok(j.log.includes('::add-mask::release'), 'a named DOPPLER_CONFIG was not masked')
  assert.ok(!j.log.includes('::add-mask::signing'), 'an unnamed DOPPLER_PROJECT was masked')
  assert.deepEqual(outputs(j.output()), { RAILWAY_TOKEN: 'railway-value-123', DOPPLER_CONFIG: 'release' })
})

test('allow-missing does not turn a Doppler refusal into empty outputs', async t => {
  const j = job(t, { secrets: 'RAILWAY_TOKEN ABSENT', 'allow-missing': 'true' })
  const fetch = j.fetch
  j.fetch = async (url, options) => new URL(url).pathname === '/v3/configs/config/secrets/download'
    ? { ok: false, status: 400, json: async () => ({ messages: ['Secret ABSENT not found'] }) }
    : fetch(url, options)
  await assert.rejects(run(j), error => error.message === 'Doppler app/production_deploy: HTTP 400 (Secret ABSENT not found)')
  assert.ok(!fs.existsSync(j.env.GITHUB_OUTPUT), 'a refusal still wrote outputs')
})

test('allow-missing with nothing there outputs every name empty', async t => {
  const j = job(t, { secrets: 'A B', 'allow-missing': 'true' }, {})
  await run(j)
  assert.deepEqual(outputs(j.output()), { A: '', B: '' })
})

test('a value never ends its own output block', () => {
  assert.match(outputLines('A', 'x\ny'), /^A<<(doppler_[0-9a-f]{32})\nx\ny\n\1\n$/)
  assert.deepEqual(maskCommands('a%b\r\nc'), ['::add-mask::a%25b%0D%0Ac', '::add-mask::a%25b', '::add-mask::c'])
})

// action.yml is what a workflow's `with:` is checked against: every input the
// code reads is declared there, nothing else is, and project has no default,
// since the action serves every app.
test('action.yml declares exactly the inputs the code reads, project without a default', () => {
  const yml = fs.readFileSync(new URL('./action.yml', import.meta.url), 'utf8')
  const block = name => yml.split(/^(?=\S)/m).find(part => part.startsWith(`${name}:`)) ?? ''
  const declared = [...block('inputs').matchAll(/^ {2}([a-z-]+):$/gm)].map(m => m[1]).sort()
  assert.deepEqual(declared, ['allow-missing', 'config', 'expose-token', 'identity', 'project', 'secrets', 'service-token'])
  const project = block('inputs').split(/^ {2}(?=[a-z])/m).find(part => part.startsWith('project:'))
  assert.match(project, /required: true/)
  assert.doesNotMatch(project, /default:/)
  assert.deepEqual([...block('outputs').matchAll(/^ {2}([A-Za-z_-]+):$/gm)].map(m => m[1]), ['token'])
  assert.match(block('runs'), /using: node24\n {2}main: index\.mjs/)
})
