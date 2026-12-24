// Waits until the results of this job are in GitHub's cache.
import { readFileSync } from 'node:fs'

const { STATE_url: url, STATE_log: log } = process.env
if (url) {
  try {
    const { found, missed, saved, failed } = await (await fetch(`${url}/finish`, { method: 'POST' })).json()
    console.log(`Six's cache had ${found} of ${found + missed} results. Saved ${saved}${failed ? `, and could not save ${failed}` : ''}.`)
  } catch (error) {
    console.log(`::warning::Six's cache stopped early: ${error.message}`)
  }
  const text = readFileSync(log, 'utf8')
  if (text) console.log(text)
}
