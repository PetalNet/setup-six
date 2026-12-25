// Keeps each of Six's results as its own entry in GitHub's cache, which deletes
// the entries that nobody uses. Six asks this server, on this machine only, for
// one action at a time. main.mjs starts it, and post.mjs waits for its uploads.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'

// Change this if the meaning of an entry changes. Six's keys cover its own changes.
const version = createHash('sha256').update('setup-six result v1').digest('hex')
// GitHub takes 200 new entries a minute from a repository, which other jobs share.
const interval = 60_000 / 150

class Refused extends Error {
  constructor(status, wait) {
    super(`GitHub's cache answered ${status}`)
    this.status = status
    this.wait = wait
  }
}

async function check(response) {
  if (response.ok) return response
  await response.body?.cancel()
  throw new Refused(response.status, Number(response.headers.get('retry-after')) || 0)
}

export async function start({ results, token, scratch, secret, writable, log = console.log }) {
  await mkdir(scratch, { recursive: true })
  const counts = { found: 0, missed: 0, saved: 0, failed: 0 }
  // Six can ask for the start of a result and later for all of it.
  const counted = new Set()
  const links = new Map()
  const uploads = []
  let next = 0
  let limitedUntil = 0

  async function call(method, body) {
    const url = new URL(`/twirp/github.actions.results.api.v1.CacheService/${method}`, results)
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
    return (await check(response)).json()
  }

  async function find(name) {
    const known = links.get(name)
    // GitHub's links work for 10 minutes.
    if (known && Date.now() < known.until) return known.link
    const until = Date.now() + 5 * 60_000
    // The cache also matches the start of a key.
    const found = await call('GetCacheEntryDownloadURL', { key: name, restore_keys: [], version })
    if (!found.ok || found.matched_key !== name) return
    links.set(name, { link: found.signed_download_url, until })
    return found.signed_download_url
  }

  /** Returns the status of the answer, whose body is then in `file`. */
  async function download(name, range, file) {
    const link = await find(name)
    if (!link) return 404
    const response = await check(await fetch(link, { headers: range ? { range } : {} }))
    await pipeline(Readable.fromWeb(response.body), createWriteStream(file))
    return response.status
  }

  function count(name, what) {
    if (!counted.has(name)) counts[what]++
    counted.add(name)
  }

  async function save(name, file) {
    const made = await call('CreateCacheEntry', { key: name, version })
    // Another job has saved it, or this one may not.
    if (!made.ok) return false
    const { size } = await stat(file)
    const headers = { 'x-ms-blob-type': 'BlockBlob', 'x-ms-version': '2021-12-02', 'content-type': 'application/octet-stream' }
    await check(await fetch(made.signed_upload_url, { method: 'PUT', headers, body: await openAsBlob(file) }))
    const done = await call('FinalizeCacheEntryUpload', { key: name, size_bytes: String(size), version })
    if (!done.ok) throw new Error(`GitHub's cache did not keep ${name}`)
    return true
  }

  async function upload(name, file) {
    try {
      for (let attempt = 0; ; attempt++) {
        next = Math.max(Date.now(), next + interval, limitedUntil)
        await sleep(next - Date.now())
        try {
          if (await save(name, file)) counts.saved++
          return
        } catch (error) {
          if (error.status === 429) limitedUntil = Date.now() + Math.max(error.wait, 5) * 1000
          if (attempt === 2 || (error.status < 500 && error.status !== 429)) throw error
        }
      }
    } catch (error) {
      counts.failed++
      log(`cannot save ${name}: ${error.message}`)
    } finally {
      await rm(file, { force: true })
    }
  }

  async function answer(request, response) {
    const [, path, kind, key = ''] = request.url.split('/')
    if (path !== secret) return response.writeHead(404).end()
    if (request.method === 'POST' && kind === 'finish') {
      const limit = AbortSignal.timeout(10 * 60_000)
      await Promise.race([Promise.all(uploads), new Promise((resolve) => limit.addEventListener('abort', resolve))])
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(counts), () => server.emit('finished'))
      return
    }
    if (kind !== 'actions' || !/^[0-9a-f]{64}$/.test(key)) return response.writeHead(404).end()
    const name = `six-${key}`
    const file = `${scratch}/${randomUUID()}`
    if (request.method === 'PUT') {
      await pipeline(request, createWriteStream(file))
      if (writable) uploads.push(upload(name, file))
      else await rm(file, { force: true })
      return response.writeHead(201).end()
    }
    if (request.method !== 'GET') return response.writeHead(405).end()
    let size, body
    try {
      const status = Date.now() < limitedUntil ? 404 : await download(name, request.headers.range, file)
      if (status === 404) {
        count(name, 'missed')
        return response.writeHead(404).end()
      }
      count(name, 'found')
      size = (await stat(file)).size
      body = createReadStream(file)
      response.writeHead(status, { 'content-length': size })
      await pipeline(body, response)
    } catch (error) {
      // Six hangs up once it has the last byte, which can be before the stream ends.
      if (body && body.bytesRead === size) return
      if (error.status === 429) limitedUntil = Date.now() + Math.max(error.wait, 5) * 1000
      log(`cannot restore ${name}: ${error.message}`)
      if (!response.headersSent) response.writeHead(502).end()
      else response.destroy()
    } finally {
      await rm(file, { force: true })
    }
  }

  const server = createServer((request, response) =>
    answer(request, response).catch((error) => {
      log(error.message)
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }),
  )
  server.requestTimeout = 0
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${server.address().port}/${secret}`, counts }
}

if (process.argv[2] === 'serve') {
  const { ACTIONS_RESULTS_URL, ACTIONS_RUNTIME_TOKEN, ACTIONS_CACHE_MODE = '', SCRATCH, SECRET } = process.env
  const writable = !['read', 'none'].includes(ACTIONS_CACHE_MODE.trim().toLowerCase())
  const { server, url } = await start({ results: ACTIONS_RESULTS_URL, token: ACTIONS_RUNTIME_TOKEN, scratch: SCRATCH, secret: SECRET, writable })
  server.on('finished', () => process.exit(0))
  process.send(url)
  process.disconnect()
}
