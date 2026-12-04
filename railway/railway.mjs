// Railway, driven from a deploy job: one service's source set to an image by
// digest, a deployment requested and waited for by its ID, the old source put
// back when it has definitely failed. Railway pulls the image; it never builds.
//
// Every call goes through the `railway` CLI with RAILWAY_TOKEN (a project
// token for one environment) and nothing else of the job's environment
// (command). An error's message never quotes the CLI's output, which can hold
// service variables; a failed command's exit code and stderr, and an API
// answer's error messages, ride along as properties (command, exitCode,
// signal, code, stderr, details) for a caller that redacts before printing
// them.
//
// No dependencies beyond Node's own modules: an app fetches this file (and
// deploy.mjs) at a pinned commit and checks its SHA-256 (README.md).
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

export const IMAGE = /^ghcr\.io\/[a-z0-9/_.-]+@sha256:[a-f0-9]{64}$/

export function required(name) {
  const value = process.env[name]
  if (!value) throw Error(`Missing ${name}`)
  return value
}
export function command(program, args, input) {
  // Railway needs its own authentication, nothing else the job holds.
  const allowed = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT',
    'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM', 'CI',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'RAILWAY_TOKEN', 'RAILWAY_CALLER', 'RAILWAY_AGENT_SESSION']
  const env = Object.fromEntries(allowed.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
  const r = spawnSync(program, args, { input, env, encoding: 'utf8', maxBuffer: 8 << 20 })
  // CLI errors can contain service variables. Never reflect their raw output in
  // the message; the exit code and stderr ride along for a caller that redacts
  // before printing. The command names the program and its subcommand only.
  if (r.status !== 0) {
    throw Object.assign(Error(`${program} command failed`), {
      command: [program, ...args.slice(0, args[0] === 'deployment' ? 2 : 1)].join(' '),
      exitCode: r.status, signal: r.signal ?? undefined, code: r.error?.code, stderr: r.stderr || undefined,
    })
  }
  return r.stdout
}
export function api(query, variables) {
  const result = JSON.parse(command('railway', ['api', query, '--variables', '@-', '--compact'], JSON.stringify(variables)))
  if (result.errors) {
    const details = Array.isArray(result.errors) ? result.errors.map(e => String(e?.message ?? '')).filter(Boolean) : []
    throw Object.assign(Error('Railway API request failed'), { command: 'railway api', details })
  }
  return result.data ?? result
}
// deploymentLogs is the messages of one deployment's log that contain filter.
export function deploymentLogs(deployment, filter) {
  const { deploymentLogs: logs } = api('query($id:String!,$filter:String,$limit:Int){deploymentLogs(deploymentId:$id,filter:$filter,limit:$limit){message}}', { id: deployment, filter, limit: 200 })
  if (!Array.isArray(logs)) throw Error('Railway returned no deployment log')
  return logs.map(l => String(l.message ?? ''))
}
export function context() {
  return { project: required('RAILWAY_PROJECT_ID'), environment: required('RAILWAY_ENVIRONMENT_ID') }
}
export function deployments(service) {
  const { project, environment } = context()
  return JSON.parse(command('railway', ['deployment', 'list', '--project', project, '--environment', environment, '--service', service, '--limit', '20', '--json']))
}
// publicDomain is a service's public hostname in this environment, as Railway
// names it (firstPublicDomain).
export function publicDomain(service) {
  const { project, environment } = context()
  const { domains } = api('query($projectId:String!,$environmentId:String!,$serviceId:String!){domains(projectId:$projectId,environmentId:$environmentId,serviceId:$serviceId){customDomains{domain} serviceDomains{domain}}}', {
    projectId: project, environmentId: environment, serviceId: service,
  })
  return firstPublicDomain(domains, service)
}
// firstPublicDomain is the first custom domain of Railway's domains answer,
// else its first Railway domain, lower-cased (hostnames ignore case), refused
// unless it is a plain hostname.
export function firstPublicDomain(domains, service) {
  const domain = [...(domains?.customDomains ?? []), ...(domains?.serviceDomains ?? [])].map(d => String(d?.domain ?? '').toLowerCase())[0]
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain ?? '')) throw Error(`Railway names no public domain for service ${service}`)
  return domain
}
// setSource points the service at an image. image() is the checked way in;
// a restore puts back whatever the service had, which may be a tag.
function setSource(service, reference) {
  api('mutation($serviceId:String!,$environmentId:String!,$input:ServiceInstanceUpdateInput!){serviceInstanceUpdate(serviceId:$serviceId,environmentId:$environmentId,input:$input)}', {
    serviceId: service, environmentId: context().environment, input: { source: { image: reference } },
  })
}
export function image(service, reference) {
  if (!IMAGE.test(reference)) throw Error('An immutable GHCR image digest is required')
  setSource(service, reference)
}
// sourceImage is the image the service is set to run now, or null when its
// source is not an image (a repository, or none).
export function sourceImage(service) {
  const { serviceInstance } = api('query($serviceId:String!,$environmentId:String!){serviceInstance(serviceId:$serviceId,environmentId:$environmentId){source{image}}}', {
    serviceId: service, environmentId: context().environment,
  })
  const reference = serviceInstance?.source?.image
  return typeof reference === 'string' && reference ? reference : null
}
export function assertIdle(items) {
  if (items.some(d => ['INITIALIZING', 'QUEUED', 'WAITING', 'BUILDING', 'DEPLOYING'].includes(d.status))) throw Error('Another Railway deployment is active; retry when it completes')
}
export function requestedDeployment(items, previous, id, expectedImage) {
  if (items.some(d => !previous.has(d.id) && d.id !== id)) throw Error('Concurrent deployments detected; inspect Railway before retrying')
  const item = items.find(d => d.id === id)
  if (item && item.meta?.image !== expectedImage) throw Error('Unexpected deployment image; inspect Railway')
  return item
}
// successfulImage is the image of the newest successful deployment, by
// digest: what a release records as the one to go back to.
export function successfulImage(items) {
  assertIdle(items)
  const reference = items.find(d => d.status === 'SUCCESS')?.meta?.image
  if (!IMAGE.test(reference ?? '')) throw Error('No successful immutable image found; deploy production first')
  return reference
}
// readFailureLimit is how many polled status reads in a row may fail before a
// poll gives up. One failed read says nothing about the deployment it reads,
// so it must not end a deploy that Railway is still carrying out.
export const readFailureLimit = 5

// tolerantRead wraps a read-only poll: a failure returns undefined, and the
// limit-th consecutive one throws giveUp. The error itself is never printed,
// since a parse error can quote the CLI's output.
export function tolerantRead(read, giveUp) {
  let failures = 0
  return (...args) => {
    try {
      const value = read(...args)
      failures = 0
      return value
    } catch {
      if (++failures >= readFailureLimit) throw Error(giveUp)
      console.warn(`Railway status read failed (${failures} of ${readFailureLimit} in a row); reading again`)
      return undefined
    }
  }
}

function requestDeployment(service) {
  return api('mutation($serviceId:String!,$environmentId:String!){serviceInstanceDeployV2(serviceId:$serviceId,environmentId:$environmentId)}', { serviceId: service, environmentId: context().environment }).serviceInstanceDeployV2
}

// failed is a deploy that has definitely failed: no deployment of ours is in
// flight or will become live, so the source it was given can be taken back
// (deployImage). Every other error leaves the deployment's state unknown.
function failed(message, cause) {
  const error = Error(message, cause ? { cause } : undefined)
  error.definite = true
  return error
}

// deploy requests one deployment of service and waits for it, by its new ID,
// to reach SUCCESS with expectedImage. beforeDeploy runs after the idle check
// and before the request: where the source is set, or a last check made.
export async function deploy(service, expectedImage, beforeDeploy = () => {}, {
  list = deployments, request = requestDeployment, wait = () => sleep(5000), attempts = 120,
} = {}) {
  if (!expectedImage) throw Error('Expected deployment image is required')
  const before = list(service)
  assertIdle(before)
  const previous = new Set(before.map(d => d.id))
  beforeDeploy()
  // Railway's API does not say whether changing the source starts a
  // deployment by itself. If one with this image has appeared, it is the one
  // to wait for, and none is requested: a second would be refused below as a
  // concurrent deployment.
  const started = list(service).filter(d => !previous.has(d.id))
  if (started.length > 1 || started.some(d => d.meta?.image !== expectedImage)) throw Error('Concurrent deployments detected; inspect Railway before retrying')
  let id = started[0]?.id
  if (id) {
    console.log(`Deployment ${id} started by Railway for ${service} when its source changed`)
  } else {
    // The request is a write and is never retried.
    try { id = request(service) } catch (error) { throw failed(error.message, error) }
    if (typeof id !== 'string' || !id || previous.has(id)) throw failed('Railway did not return a new deployment ID')
    console.log(`Deployment ${id} requested for ${service}`)
  }
  const poll = tolerantRead(list, `Deployment ${id}: state unknown after ${readFailureLimit} failed status reads in a row; inspect it in Railway before retrying`)
  for (let i = 0; i < attempts; i++) {
    await wait()
    const items = poll(service)
    if (!items) continue
    const item = requestedDeployment(items, previous, id, expectedImage)
    if (!item) continue
    if (item.status === 'SUCCESS') { console.log(`Deployment ${id}: SUCCESS`); return id }
    if (['FAILED', 'CRASHED', 'NEEDS_APPROVAL', 'SKIPPED', 'REMOVED', 'REMOVING', 'SLEEPING'].includes(item.status)) throw failed(`Deployment ${id}: ${item.status}; the previous image is in the deployment history`)
  }
  throw Error(`Deployment ${id ?? '(not yet visible)'} did not complete; inspect it before retrying`)
}

// deployImage sets the service's source to reference and deploys it. When
// the deploy has definitely failed (the request failed, or the deployment
// ended FAILED, CRASHED and the like), the source the service had before is
// put back, best effort and logged, so a later restart or Redeploy on Railway
// does not pull the image that failed. When the deployment's state is unknown
// (its status unreadable, a time-out, another deployment beside it), the
// source is left alone: the new image may yet be live, and putting the old
// one back under it could take production backwards.
export async function deployImage(service, reference, {
  readSource = sourceImage, setImage = image, restoreSource = setSource, run = deploy, log = console.error,
} = {}) {
  const old = readSource(service)
  let changed = false
  try {
    return await run(service, reference, () => { setImage(service, reference); changed = true })
  } catch (error) {
    if (changed && !error.definite) {
      log(`The service's source stays ${reference}: the deployment's state is unknown; inspect Railway before redeploying`)
    } else if (changed) {
      if (!old) {
        log(`The service's source stays ${reference}: it had no image before to put back`)
      } else {
        try {
          restoreSource(service, old)
          log(`The service's source is back on ${old}`)
        } catch (restoreError) {
          log(`Putting the service's source back on ${old} failed (${restoreError.message}): it stays ${reference}; set it in Railway`)
        }
      }
    }
    throw error
  }
}

const COMMIT = /^[0-9a-f]{40}$/

// mainHead is main's commit now, read from GitHub with the run's own token.
export async function mainHead({ env = process.env, fetch = globalThis.fetch } = {}) {
  const repository = env.GITHUB_REPOSITORY ?? ''
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw Error('Missing GITHUB_REPOSITORY')
  if (!env.GH_TOKEN) throw Error('Missing GH_TOKEN')
  const response = await fetch(`https://api.github.com/repos/${repository}/git/ref/heads/main`, {
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw Error(`Reading main's head: HTTP ${response.status}`)
  const sha = (await response.json())?.object?.sha
  if (!COMMIT.test(sha ?? '')) throw Error("Reading main's head: no commit in the answer")
  return sha
}

// deployIfHead deploys commit's image only while commit is still main's head.
// Runs on main finish in any order, so an older one finishing last would
// otherwise put its older image over a newer one. The workflow holds every
// run's deploy in one concurrency group, never cancelled midway: a run that
// sees main moved on skips, and the newer run, queued behind it in that
// group, deploys. A head that cannot be read stops the deploy rather than
// guessing.
export async function deployIfHead(commit, reference, { readHead = mainHead, run, log = console.log } = {}) {
  if (!COMMIT.test(commit)) throw Error('A full commit sha is required')
  if (!IMAGE.test(reference)) throw Error('An immutable GHCR image digest is required')
  const head = await readHead()
  if (head !== commit) {
    log(`Skipped: main is at ${head}, not ${commit}; the run for ${head} deploys it`)
    return false
  }
  await run(reference)
  return true
}
