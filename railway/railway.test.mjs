import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertIdle, command, deploy, deployIfHead, deployImage, deploymentLogs, firstPublicDomain, image, mainHead, publicDomain, readFailureLimit, requestedDeployment, successfulImage } from './railway.mjs'

const IMAGE = 'ghcr.io/example/app@sha256:' + 'b'.repeat(64)
const HERE = path.dirname(fileURLToPath(import.meta.url))

test('tracks the returned deployment ID and rejects concurrent deployments, including the same image', () => {
  const previous = new Set(['old'])
  assert.equal(requestedDeployment([{ id: 'old' }], previous, 'requested', 'wanted'), undefined)
  assert.throws(() => requestedDeployment([{ id: 'requested', meta: { image: 'other' } }], previous, 'requested', 'wanted'))
  assert.throws(() => requestedDeployment([{ id: 'other', meta: { image: 'wanted' }, status: 'SUCCESS' }], previous, 'requested', 'wanted'))
  assert.throws(() => requestedDeployment([{ id: 'requested', meta: { image: 'wanted' } }, { id: 'other', meta: { image: 'wanted' } }], previous, 'requested', 'wanted'))
  assert.equal(requestedDeployment([{ id: 'old' }, { id: 'requested', meta: { image: 'wanted' } }], previous, 'requested', 'wanted').id, 'requested')
})

test('refuses overlapping deployments but allows completed history', () => {
  for (const status of ['INITIALIZING', 'QUEUED', 'WAITING', 'BUILDING', 'DEPLOYING']) assert.throws(() => assertIdle([{ status }]))
  assert.doesNotThrow(() => assertIdle([{ status: 'SUCCESS' }, { status: 'FAILED' }]))
})

test('only an immutable GHCR digest is set as the source, before Railway is asked', () => {
  for (const reference of ['ghcr.io/example/app:main', 'docker.io/x/y@sha256:' + 'a'.repeat(64), IMAGE + '\n']) {
    assert.throws(() => image('service', reference), /immutable GHCR image digest/)
  }
})

test('the last successful immutable image is the one to go back to', () => {
  const image = 'ghcr.io/example/dashboard@sha256:' + 'a'.repeat(64)
  assert.equal(successfulImage([{ status: 'FAILED', meta: { image: 'other' } }, { status: 'SUCCESS', meta: { image } }]), image)
  for (const items of [[], [{ status: 'SUCCESS', meta: { image: 'image:main' } }], [{ status: 'QUEUED' }, { status: 'SUCCESS', meta: { image } }]]) assert.throws(() => successfulImage(items))
})

// withFakeRailway puts a `railway` on PATH that records its arguments and
// stdin, and answers with answer.
function withFakeRailway(answer, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-railway-'))
  const saved = process.env.PATH
  try {
    fs.writeFileSync(path.join(dir, 'answer'), answer)
    fs.writeFileSync(path.join(dir, 'railway'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\ncat > '${dir}/stdin'\ncat '${dir}/answer'\n`, { mode: 0o755 })
    process.env.PATH = `${dir}${path.delimiter}${saved}`
    return run({ args: () => fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n'), stdin: () => JSON.parse(fs.readFileSync(path.join(dir, 'stdin'), 'utf8')) })
  } finally {
    process.env.PATH = saved
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("a deployment's log lines are read through the CLI's API call, the filter as a variable", { skip: process.platform === 'win32' }, () => {
  withFakeRailway(JSON.stringify({ data: { deploymentLogs: [{ message: 'tables are readable' }, { message: null }] } }), fake => {
    assert.deepEqual(deploymentLogs('dep-1', 'tables'), ['tables are readable', ''])
    assert.equal(fake.args()[0], 'api')
    assert.deepEqual(fake.stdin(), { id: 'dep-1', filter: 'tables', limit: 200 })
  })
  withFakeRailway(JSON.stringify({ errors: [{ message: 'secret-looking text' }, {}] }), () => {
    // The answer's messages ride along for a caller that redacts them, never in the message.
    assert.throws(() => deploymentLogs('dep-1'), error => {
      assert.equal(String(error), 'Error: Railway API request failed')
      assert.equal(error.command, 'railway api')
      assert.deepEqual(error.details, ['secret-looking text'])
      return true
    })
  })
  withFakeRailway(JSON.stringify({ data: { deploymentLogs: null } }), () => {
    assert.throws(() => deploymentLogs('dep-1'), /no deployment log/)
  })
})

test("a service's public domain is read through the CLI's API call, in the job's project and environment", { skip: process.platform === 'win32' }, () => {
  const saved = { project: process.env.RAILWAY_PROJECT_ID, environment: process.env.RAILWAY_ENVIRONMENT_ID }
  try {
    process.env.RAILWAY_PROJECT_ID = 'proj-1'
    process.env.RAILWAY_ENVIRONMENT_ID = 'env-1'
    withFakeRailway(JSON.stringify({ data: { domains: { customDomains: [], serviceDomains: [{ domain: 'example.up.railway.app' }] } } }), fake => {
      assert.equal(publicDomain('dash'), 'example.up.railway.app')
      assert.equal(fake.args()[0], 'api')
      assert.deepEqual(fake.stdin(), { projectId: 'proj-1', environmentId: 'env-1', serviceId: 'dash' })
    })
  } finally {
    for (const [key, name] of [['project', 'RAILWAY_PROJECT_ID'], ['environment', 'RAILWAY_ENVIRONMENT_ID']]) {
      if (saved[key] === undefined) delete process.env[name]
      else process.env[name] = saved[key]
    }
  }
})

test("a service's public domain is its custom domain, else its Railway domain, and only a hostname", () => {
  assert.equal(firstPublicDomain({ customDomains: [{ domain: 'staging.example.com' }], serviceDomains: [{ domain: 'example.up.railway.app' }] }, 'dash'), 'staging.example.com')
  assert.equal(firstPublicDomain({ customDomains: [], serviceDomains: [{ domain: 'example.up.railway.app' }] }, 'dash'), 'example.up.railway.app')
  assert.equal(firstPublicDomain({ customDomains: [{ domain: 'Staging.Example.COM' }] }, 'dash'), 'staging.example.com')
  for (const domains of [undefined, {}, { customDomains: [], serviceDomains: [] }, { customDomains: [{ domain: 'evil.example/path' }] }, { serviceDomains: [{ domain: 'localhost' }] }, { serviceDomains: [{}] }]) {
    assert.throws(() => firstPublicDomain(domains, 'dash'), /Railway names no public domain for service dash/)
  }
})

test("a failed command's message quotes none of its output; its exit code and stderr ride along", () => {
  assert.throws(() => command(process.execPath, ['-e', "process.stdout.write('OUT_SECRET=1'); process.stderr.write('ERR_SECRET=2'); process.exit(3)"]), error => {
    assert.equal(error.message, `${process.execPath} command failed`)
    assert.equal(error.command, `${process.execPath} -e`)
    assert.equal(error.exitCode, 3)
    assert.equal(error.stderr, 'ERR_SECRET=2')
    assert.equal(error.signal, undefined)
    return true
  })
})

test("a failed deployment command names its subcommand, never its arguments", { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-railway-'))
  const saved = process.env.PATH
  try {
    fs.writeFileSync(path.join(dir, 'railway'), '#!/bin/sh\necho "failed for $*" >&2\nexit 4\n', { mode: 0o755 })
    process.env.PATH = `${dir}${path.delimiter}${saved}`
    assert.throws(() => command('railway', ['deployment', 'list', '--service', 'svc-secret']), error => {
      assert.equal(error.message, 'railway command failed')
      assert.equal(error.command, 'railway deployment list')
      assert.equal(error.exitCode, 4)
      assert.match(error.stderr, /svc-secret/)
      return true
    })
  } finally {
    process.env.PATH = saved
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the deploy command refuses bad arguments and a missing service before reaching anything', () => {
  const run = (args, env = {}) => spawnSync(process.execPath, [path.join(HERE, 'deploy.mjs'), ...args],
    { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' })
  for (const args of [[], ['abc', IMAGE], ['c'.repeat(40), 'ghcr.io/example/app:main']]) {
    const r = run(args)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /^Usage: deploy\.mjs <commit> ghcr\.io\/<image>@sha256:<digest>/)
  }
  const r = run(['c'.repeat(40), IMAGE])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^Missing RAILWAY_SERVICE_ID/)
})

test('CLI child environment excludes unrelated credentials while retaining Railway authentication', () => {
  const names = ['APP_API_TOKEN', 'MODULE_SSH_KEY', 'DOPPLER_TOKEN', 'GH_TOKEN', 'MIGRATION_DATABASE_URL',
    'PUBLISH_KEY', 'RELEASE_SIGNING_KEY', 'RAILWAY_TOKEN']
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]))
  try {
    for (const name of names) process.env[name] = 'test-sentinel'
    const child = JSON.parse(command(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))']))
    assert(child.includes('RAILWAY_TOKEN'))
    assert(child.includes('PATH') || child.includes('Path'))
    for (const name of names.filter(name => name !== 'RAILWAY_TOKEN')) assert(!child.includes(name), `${name} leaked to child`)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

// A fake Railway for deploy(): the first two lists are the history, before
// and just after the source change (Railway started nothing), and each later
// one is the next poll's answer, or an Error to throw.
const HISTORY = [{ id: 'old', status: 'SUCCESS', meta: { image: 'previous' } }]
function fakeRailway(polls) {
  const answers = [HISTORY, HISTORY, ...polls]
  let reads = 0
  const options = {
    list: service => {
      assert.equal(service, 'app')
      const answer = answers[Math.min(reads++, answers.length - 1)]
      if (answer instanceof Error) throw answer
      return answer
    },
    request: () => 'requested', wait: async () => {}, attempts: 20,
  }
  return { options, reads: () => reads }
}
const at = (status, image) => [{ id: 'old', status: 'SUCCESS' }, { id: 'requested', status, meta: { image } }]

test('the source is set after the idle check and before the one request', async () => {
  const order = []
  const { options } = fakeRailway([at('SUCCESS', IMAGE)])
  const list = options.list
  options.list = service => { order.push('list'); return list(service) }
  options.request = () => { order.push('request'); return 'requested' }
  assert.equal(await deploy('app', IMAGE, () => order.push('image'), options), 'requested')
  assert.deepEqual(order.slice(0, 4), ['list', 'image', 'list', 'request'])
  assert.equal(order.filter(step => step === 'request').length, 1)
})

test('a failed status read while polling does not end the deploy', async () => {
  const { options, reads } = fakeRailway([at('DEPLOYING', IMAGE), Error('railway command failed'), at('SUCCESS', IMAGE)])
  assert.equal(await deploy('app', IMAGE, () => {}, options), 'requested')
  assert.equal(reads(), 5)
})

test('reads failing readFailureLimit times in a row leave the deployment to be inspected', async () => {
  const failures = Array(readFailureLimit - 1).fill(Error('railway command failed'))
  // A success in between starts the count again.
  const { options: recovers } = fakeRailway([...failures, at('DEPLOYING', IMAGE), ...failures, at('SUCCESS', IMAGE)])
  assert.equal(await deploy('app', IMAGE, () => {}, recovers), 'requested')
  const { options, reads } = fakeRailway([at('DEPLOYING', IMAGE), ...failures, Error('railway command failed'), at('SUCCESS', IMAGE)])
  await assert.rejects(deploy('app', IMAGE, () => {}, options), /Deployment requested: state unknown after 5 failed status reads in a row; inspect it in Railway/)
  assert.equal(reads(), 3 + readFailureLimit)
})

test('a terminal status and a concurrent deployment still end the deploy at once', async () => {
  for (const status of ['FAILED', 'CRASHED', 'REMOVED']) {
    const { options } = fakeRailway([Error('railway command failed'), at(status, IMAGE)])
    await assert.rejects(deploy('app', IMAGE, () => {}, options), new RegExp(`Deployment requested: ${status}`))
  }
  const { options } = fakeRailway([[...at('DEPLOYING', IMAGE), { id: 'other', status: 'QUEUED' }]])
  await assert.rejects(deploy('app', IMAGE, () => {}, options), /Concurrent deployments detected/)
})

test('a failed read before the request is not forgiven, and the request is made once', async () => {
  let requests = 0
  await assert.rejects(deploy('app', IMAGE, () => {}, {
    list: () => { throw Error('railway command failed') }, request: () => { requests++; return 'requested' }, wait: async () => {},
  }), /railway command failed/)
  assert.equal(requests, 0)
  await assert.rejects(deploy('app', IMAGE, () => {}, {
    list: () => [], request: () => { requests++; throw Error('Railway API request failed') }, wait: async () => {},
  }), /Railway API request failed/)
  assert.equal(requests, 1)
})

const COMMIT = 'c'.repeat(40), NEWER = 'd'.repeat(40)

test('a run whose commit is still main deploys its image', async () => {
  const deployed = []
  assert.equal(await deployIfHead(COMMIT, IMAGE, { readHead: async () => COMMIT, run: async ref => deployed.push(ref), log: () => {} }), true)
  assert.deepEqual(deployed, [IMAGE])
})

test('a run main has moved past skips, saying so, and deploys nothing', async () => {
  const deployed = [], lines = []
  assert.equal(await deployIfHead(COMMIT, IMAGE, { readHead: async () => NEWER, run: async ref => deployed.push(ref), log: line => lines.push(line) }), false)
  assert.deepEqual(deployed, [])
  assert.deepEqual(lines, [`Skipped: main is at ${NEWER}, not ${COMMIT}; the run for ${NEWER} deploys it`])
})

test("main's head unread stops the deploy, and bad arguments are refused before it is read", async () => {
  let deployed = 0, reads = 0
  const run = async () => { deployed++ }
  await assert.rejects(deployIfHead(COMMIT, IMAGE, { readHead: async () => { throw Error('Reading main\'s head: HTTP 502') }, run }), /HTTP 502/)
  for (const [commit, reference] of [['abc', IMAGE], [COMMIT, 'ghcr.io/example/app:main']]) {
    await assert.rejects(deployIfHead(commit, reference, { readHead: async () => { reads++; return commit }, run }))
  }
  assert.equal(deployed, 0)
  assert.equal(reads, 0)
})

test("main's head is read from GitHub's ref with the run's token", async () => {
  const calls = []
  const fetch = async (url, options) => { calls.push({ url, options }); return { ok: true, status: 200, json: async () => ({ object: { sha: NEWER } }) } }
  assert.equal(await mainHead({ env: { GITHUB_REPOSITORY: 'example/app', GH_TOKEN: 'run-token' }, fetch }), NEWER)
  assert.equal(calls[0].url, 'https://api.github.com/repos/example/app/git/ref/heads/main')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer run-token')
  const answer = (status, body) => async () => ({ ok: status < 300, status, json: async () => body })
  await assert.rejects(mainHead({ env: { GITHUB_REPOSITORY: 'example/app', GH_TOKEN: 't' }, fetch: answer(404, {}) }), /HTTP 404/)
  await assert.rejects(mainHead({ env: { GITHUB_REPOSITORY: 'example/app', GH_TOKEN: 't' }, fetch: answer(200, { object: {} }) }), /no commit/)
  await assert.rejects(mainHead({ env: { GH_TOKEN: 't' }, fetch }), /GITHUB_REPOSITORY/)
})

test('a deployment Railway started for the source change is waited for, and none is requested', async () => {
  const started = [...HISTORY, { id: 'auto', status: 'DEPLOYING', meta: { image: IMAGE } }]
  const answers = [HISTORY, started, [...HISTORY, { id: 'auto', status: 'SUCCESS', meta: { image: IMAGE } }]]
  let reads = 0, requests = 0
  const id = await deploy('app', IMAGE, () => {}, {
    list: () => answers[Math.min(reads++, answers.length - 1)], request: () => { requests++; return 'requested' }, wait: async () => {},
  })
  assert.equal(id, 'auto')
  assert.equal(requests, 0)
  // One that started with another image is someone else's.
  const other = [...HISTORY, { id: 'auto', status: 'DEPLOYING', meta: { image: 'ghcr.io/x/y@sha256:' + 'e'.repeat(64) } }]
  reads = 0
  await assert.rejects(deploy('app', IMAGE, () => {}, {
    list: () => [HISTORY, other][Math.min(reads++, 1)], request: () => { requests++; return 'requested' }, wait: async () => {},
  }), /Concurrent deployments detected/)
  assert.equal(requests, 0)
})

const OLD = 'ghcr.io/example/app@sha256:' + 'a'.repeat(64)

// deployImage over the real deploy() against a fake Railway, recording the
// source changes it makes and what it logs.
function sourceRailway(polls, { old = OLD, request = () => 'requested', restoreFails = false } = {}) {
  const sources = [], lines = []
  const { options } = fakeRailway(polls)
  options.request = request
  const opts = {
    readSource: () => old,
    setImage: (service, ref) => sources.push(ref),
    restoreSource: (service, ref) => { if (restoreFails) throw Error('Railway API request failed'); sources.push(ref) },
    run: (service, ref, before) => deploy(service, ref, before, options),
    log: line => lines.push(line),
  }
  return { opts, sources, lines }
}

test('a failed deploy request puts the old source back', async () => {
  const { opts, sources, lines } = sourceRailway([], { request: () => { throw Error('Railway API request failed') } })
  await assert.rejects(deployImage('app', IMAGE, opts), /Railway API request failed/)
  assert.deepEqual(sources, [IMAGE, OLD])
  assert.deepEqual(lines, [`The service's source is back on ${OLD}`])
})

test('a failed deployment puts the old source back', async () => {
  for (const status of ['FAILED', 'CRASHED']) {
    const { opts, sources } = sourceRailway([at('DEPLOYING', IMAGE), at(status, IMAGE)])
    await assert.rejects(deployImage('app', IMAGE, opts), new RegExp(`Deployment requested: ${status}`))
    assert.deepEqual(sources, [IMAGE, OLD])
  }
})

test('a successful deploy leaves the new source, and a failure before the change touches nothing', async () => {
  const ok = sourceRailway([at('SUCCESS', IMAGE)])
  assert.equal(await deployImage('app', IMAGE, ok.opts), 'requested')
  assert.deepEqual(ok.sources, [IMAGE])
  const busy = sourceRailway([])
  busy.opts.run = (service, ref, before) => deploy(service, ref, before, { list: () => [{ id: 'x', status: 'DEPLOYING' }], request: () => 'requested', wait: async () => {} })
  await assert.rejects(deployImage('app', IMAGE, busy.opts), /Another Railway deployment is active/)
  assert.deepEqual(busy.sources, [])
})

test('a restore that cannot happen is said, and the deploy still fails with its own error', async () => {
  const none = sourceRailway([at('FAILED', IMAGE)], { old: null })
  await assert.rejects(deployImage('app', IMAGE, none.opts), /Deployment requested: FAILED/)
  assert.deepEqual(none.sources, [IMAGE])
  assert.deepEqual(none.lines, [`The service's source stays ${IMAGE}: it had no image before to put back`])
  const broken = sourceRailway([at('FAILED', IMAGE)], { restoreFails: true })
  await assert.rejects(deployImage('app', IMAGE, broken.opts), /Deployment requested: FAILED/)
  assert.match(broken.lines[0], /^Putting the service's source back on .* failed \(Railway API request failed\): it stays /)
})

test("a deployment whose state is unknown keeps the new source: it may yet be live", async () => {
  const failures = Array(readFailureLimit).fill(Error('railway command failed'))
  const cases = [
    ['status unreadable', [at('DEPLOYING', IMAGE), ...failures], /state unknown/],
    ['timed out', [at('DEPLOYING', IMAGE)], /did not complete/],
    ['another deployment beside it', [[...at('DEPLOYING', IMAGE), { id: 'other', status: 'QUEUED' }]], /Concurrent deployments detected/],
  ]
  for (const [name, polls, error] of cases) {
    const { opts, sources, lines } = sourceRailway(polls)
    await assert.rejects(deployImage('app', IMAGE, opts), error, name)
    assert.deepEqual(sources, [IMAGE], name)
    assert.deepEqual(lines, [`The service's source stays ${IMAGE}: the deployment's state is unknown; inspect Railway before redeploying`], name)
  }
})
