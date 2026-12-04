// Deploy one published image to the Railway service RAILWAY_SERVICE_ID names,
// in the project and environment RAILWAY_PROJECT_ID and RAILWAY_ENVIRONMENT_ID
// name, with RAILWAY_TOKEN:
//
//   node deploy.mjs <commit> ghcr.io/…@sha256:…
//
// Only while <commit> is still main's head (deployIfHead, which reads it with
// GH_TOKEN and GITHUB_REPOSITORY): the service's source is set to that image
// digest, put back if the deploy definitely fails (deployImage), and the
// deploy waits for its deployment to reach SUCCESS with that image.
import { deployIfHead, deployImage, required, IMAGE } from './railway.mjs'

const [commit = '', reference = ''] = process.argv.slice(2)
try {
  if (!/^[0-9a-f]{40}$/.test(commit) || !IMAGE.test(reference)) throw Error('Usage: deploy.mjs <commit> ghcr.io/<image>@sha256:<digest>')
  const service = required('RAILWAY_SERVICE_ID')
  await deployIfHead(commit, reference, { run: ref => deployImage(service, ref) })
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
