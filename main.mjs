import { fork, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const input = (name) => process.env[`INPUT_${name.toUpperCase()}`] ?? ''
const event = process.env.GITHUB_EVENT_NAME
// Runs for other events can hold a stranger's code and yet write to the default
// branch's cache, as pull_request_target does.
const trusted = ['push', 'pull_request', 'merge_group', 'schedule', 'workflow_dispatch'].includes(event)

// The token can write to the cache, so nothing but the server gets it.
const { ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RESULTS_URL: results, ...env } = process.env

function run(script, more) {
  const { status } = spawnSync('bash', [join(import.meta.dirname, script)], { stdio: 'inherit', env: { ...env, ...more } })
  if (status !== 0) process.exit(status ?? 1)
}

run('install.sh', { SIX_VERSION: input('version'), SIX_SHA256: input('sha256') })
env.PATH = `${join(env.RUNNER_TEMP, 'setup-six')}:${env.PATH}`

if (input('cache') === 'true' && trusted && token && results) {
  const place = join(env.RUNNER_TEMP, 'setup-six-cache')
  mkdirSync(place, { recursive: true })
  const log = join(place, 'log')
  const out = openSync(log, 'a')
  const child = fork(join(import.meta.dirname, 'cache.mjs'), ['serve'], {
    detached: true,
    stdio: ['ignore', out, out, 'ipc'],
    env: { ...env, ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RESULTS_URL: results, SCRATCH: join(place, 'files'), SECRET: randomUUID() },
  })
  const url = await new Promise((resolve) => {
    child.once('message', resolve)
    child.once('exit', () => resolve(''))
  })
  if (url) {
    child.unref()
    env.SIX_CACHE_SERVER = url
    appendFileSync(env.GITHUB_ENV, `SIX_CACHE_SERVER=${url}\n`)
    appendFileSync(env.GITHUB_STATE, `url=${url}\nlog=${log}\n`)
  } else console.log("::warning::Six's cache did not start, so this run builds everything.")
}

if (input('infer') === 'true') run('infer.sh', { SCHEDULE: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).schedule ?? '' })
