import test from 'node:test'
import assert from 'node:assert/strict'
import { githubAlert, inspect, publicStatus, publish, transition } from './monitor.mjs'

const start = Date.UTC(2026, 11, 18)
const interval = 5 * 60_000
const initial = { status: 'healthy', checkedAt: start, pending: null, incident: null }

test('isolated outage, restart of the monitor, deduplication and recovery', async () => {
  let state = initial
  let down = true
  const emails = []
  const comments = []
  let issue
  const env = {
    GITHUB_REPOSITORY: 'fixture/status', ALARM_GITHUB_USER: 'operator',
    RESEND_MONITOR_KEY: 'fixture', ALARM_FROM: 'alerts@example.test', ALARM_EMAIL: 'operator@example.test',
  }
  const alert = githubAlert(env, async (url, opts) => {
    const body = opts.body && JSON.parse(opts.body)
    if (url.startsWith('https://api.resend.com/')) {
      emails.push({ body, id: opts.headers['Idempotency-Key'] })
      return Response.json({ id: 'fixture' })
    }
    if (url.includes('/comments')) {
      if (opts.method === 'POST') comments.push({ body: body.body, user: { login: 'github-actions[bot]' } })
      return Response.json(comments)
    }
    if (opts.method === 'POST') {
      assert.deepEqual(body.assignees, ['operator'])
      issue = { ...body, assignees: [{ login: 'operator' }], state: 'open', number: 1 }
      return Response.json(issue)
    }
    if (opts.method === 'PATCH') {
      Object.assign(issue, body)
      return Response.json(issue)
    }
    return Response.json(issue ? [issue] : [])
  })
  const fetcher = async (url) => {
    if (url.endsWith('/health')) return Response.json({ status: 'ok' })
    if (down) return Response.json({ status: 'unavailable', secret: 'private fixture' }, { status: 503 })
    return Response.json({ status: 'ready', database: 'reachable' })
  }
  const run = async (step) => {
    const now = start + step * interval
    const observation = await inspect(fetcher, {})
    const next = transition(state, observation.kind, now)
    await publish(state, next, observation, now, {
      alert,
      save: async (value) => { state = JSON.parse(JSON.stringify(value)) },
    })
  }
  await run(1)
  await run(1)
  assert.equal(emails.length, 0)
  await run(2)
  await run(3)
  assert.equal(emails.length, 1)
  assert.match(emails[0].body.text, /HTTP 503/)
  assert.match(publicStatus(state), /teilweise beeinträchtigt/)
  assert.doesNotMatch(JSON.stringify({ issue, state }) + publicStatus(state), /private fixture|HTTP 503/)
  down = false
  await run(4)
  await run(5)
  assert.equal(emails.length, 1)
  await run(6)
  await run(7)
  assert.equal(emails.length, 2)
  assert.equal(comments.length, 1)
  assert.equal(issue.state, 'closed')
  assert.match(publicStatus(state), /ist erreichbar/)
  assert.match(emails[1].body.text, /Drei aufeinanderfolgende/)
})

test('login, membership-free profile and logout use only fixed HTTPS routes', async () => {
  const calls = []
  const result = await inspect(async (url, options) => {
    calls.push([new URL(url).pathname, options])
    if (url.endsWith('/login')) return Response.json({ data: { user: { id: 'fixture' }, tokens: { accessToken: 'internal' } } })
    if (url.endsWith('/me')) return Response.json({ data: { id: 'fixture', emailVerified: true, memberships: [] } })
    if (url.endsWith('/logout')) return new Response(null, { status: 204 })
    return Response.json({ status: url.endsWith('/health') ? 'ok' : 'ready', database: 'reachable' })
  }, { PROBE_EMAIL: 'probe@example.test', PROBE_PASSWORD: 'fixture' })
  assert.equal(result.kind, 'healthy')
  assert.deepEqual(calls.slice(3).map(([path]) => path), ['/v1/auth/login', '/v1/me', '/v1/auth/logout'])
  assert.equal(calls[4][1].headers.authorization, 'Bearer internal')
  assert.ok(calls.every(([, options]) => options.redirect === 'error'))
})

test('API failure is confirmed and flapping does not create multiple incidents', () => {
  let state = transition(initial, 'api', start + interval)
  assert.equal(state.incident, null)
  state = transition(state, 'api', start + 2 * interval)
  const incident = state.incident
  assert.equal(state.status, 'outage')
  state = transition(state, 'healthy', start + 3 * interval)
  state = transition(state, 'monitor', start + 4 * interval)
  assert.equal(state.pending, null)
  assert.deepEqual(state.incident, incident)
})

test('email failure leaves the confirmed public status available', async () => {
  const pending = transition(initial, 'api', start + interval)
  const next = transition(pending, 'api', start + 2 * interval)
  let saved
  const emailFailure = new Error('Privater E-Mail-Alarm HTTP 503')
  await assert.rejects(publish(pending, next, { kind: 'api', error: 'HTTP 503' }, start + 2 * interval, {
    alert: async () => emailFailure,
    save: async (state) => { saved = state },
  }), emailFailure)
  assert.equal(saved.status, 'outage')
})
