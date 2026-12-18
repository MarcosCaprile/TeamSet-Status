import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const api = 'https://api.teamset.minutmate.com'
const browser = 'https://app.teamset.minutmate.com'
const interval = 5 * 60_000
const actions = 'https://api.github.com'
const railway = 'https://railway.com/project/b4ccc77d-9866-4a98-8be6-65a0616c8d6a/service/8fb67982-70b6-4707-a575-1d9efeefde8e'
const labels = {
  api: 'API und Anmeldung',
  database: 'API und Datenbankzugriff',
  browser: 'Browserzugang',
  auth: 'Anmeldung und Profil',
  slow: 'Antwortzeit der Datenbankprüfung',
  monitor: 'Authentifizierter Prüfzugang',
}
const suggestions = {
  api: 'Railway-Startprotokolle und den letzten Deploymentwechsel prüfen. Bei Verbindungsfehlern zuerst den Datenbankzugang aus dem Railway-Netz prüfen.',
  database: 'Datenbankverbindungen, Ablehnungen und Zeitüberschreitungen in Railway und beim Datenbankanbieter abgleichen.',
  browser: 'Vercel-Laufzeitprotokolle und den Aufruf der Railway-API vom Browser-Hosting prüfen.',
  auth: 'API-Protokolle der Anmeldung und des Profilabrufs prüfen und Fehler mit dem Deployment-Zeitpunkt abgleichen.',
  slow: 'Dauer der Datenbankabfrage mit Verbindungs- und Auslastungsmetriken vergleichen.',
  monitor: 'Gültigkeit und Berechtigungen des isolierten Prüfkontos prüfen.',
}

function json(data) {
  return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
}

export async function inspect(fetcher = fetch, env = process.env) {
  async function check(url, validate, options) {
    const start = Date.now()
    try {
      const response = await fetcher(url, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
        cache: 'no-store',
      })
      if (!response.ok) {
        await response.body?.cancel()
        return { error: `HTTP ${response.status}`, status: response.status }
      }
      const payload = response.status === 204 ? undefined : await response.json()
      return validate(payload) ? { payload, ms: Date.now() - start } : { error: 'Unerwartete Antwort' }
    } catch (error) {
      return { error: error.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'Abruf fehlgeschlagen' }
    }
  }

  const [live, ready, web] = await Promise.all([
    check(api + '/health', (body) => body?.status === 'ok'),
    check(api + '/ready', (body) => body?.status === 'ready' && body.database === 'reachable'),
    check(browser + '/api/service-status', (body) => body?.status === 'ready'),
  ])
  if (live.error) return { kind: 'api', error: live.error }
  if (ready.error) return { kind: 'database', error: ready.error }
  if (web.error) return { kind: 'browser', error: web.error }

  if (env.PROBE_EMAIL && env.PROBE_PASSWORD) {
    const login = await check(api + '/v1/auth/login', (body) => typeof body?.data?.tokens?.accessToken === 'string', {
      method: 'POST',
      ...json({
        email: env.PROBE_EMAIL,
        password: env.PROBE_PASSWORD,
        device: { installationId: 'teamset-external-monitor', name: 'TeamSet Monitoring', platform: 'OTHER' },
      }),
    })
    if (login.error) {
      const kind = [400, 401, 403, 429].includes(login.status) ? 'monitor' : 'auth'
      return { kind, error: login.error }
    }

    const headers = { authorization: `Bearer ${login.payload.data.tokens.accessToken}` }
    const profile = await check(api + '/v1/me', (body) =>
      body?.data?.id === login.payload.data.user?.id &&
      typeof body?.data?.id === 'string' &&
      body.data.emailVerified === true &&
      Array.isArray(body.data.memberships) &&
      body.data.memberships.length === 0, { headers })
    const logout = await check(api + '/v1/auth/logout', (body) => body === undefined, { headers, method: 'POST' })
    if (profile.error) return { kind: 'auth', error: profile.error }
    if (logout.error) return { kind: 'auth', error: logout.error }
  }
  if (ready.ms >= 2_500) return { kind: 'slow', error: 'DB-Prüfung mindestens 2,5 Sekunden' }
  return { kind: 'healthy' }
}

const severity = (kind) => kind === 'healthy' ? 'healthy' : ['slow', 'database'].includes(kind) ? 'degraded' : 'outage'
const empty = () => ({ status: 'unknown', checkedAt: null, pending: null, incident: null })

export function transition(previous, kind, now) {
  // A bad sentinel credential is an operator warning and cannot confirm either outage or recovery.
  if (kind === 'monitor') return { ...previous, pending: null }
  const status = severity(kind)
  if (status === previous.status) {
    return {
      ...previous,
      pending: null,
      checkedAt: !previous.checkedAt || now - previous.checkedAt >= 15 * 60_000 ? now : previous.checkedAt,
    }
  }
  const pending = previous.pending?.status === status && now - previous.pending.last <= 20 * 60_000
    ? previous.pending
    : { status, since: now, last: now, count: 0 }
  if (pending.count && now - pending.last < interval / 2) return previous
  const next = { ...previous, pending: { ...pending, last: now, count: pending.count + 1 } }
  const threshold = status === 'healthy' ? (previous.incident ? 3 : 1) : 2
  if (next.pending.count < threshold) return next
  const incident = status === 'healthy' ? null : previous.incident ?? { since: pending.since }
  return { status, checkedAt: now, pending: null, incident }
}

const iso = (time) => new Date(time).toISOString()
const nowText = (time) => iso(time).replace('T', ' ').slice(0, 16) + ' UTC'
const statusText = {
  unknown: 'Warte auf erste bestätigte Prüfung.',
  healthy: 'TeamSet ist erreichbar.',
  degraded: 'TeamSet ist teilweise beeinträchtigt.',
  outage: 'TeamSet hat eine bestätigte Störung.',
}

export function publicStatus(state) {
  const started = state.incident ? `\nErste Auffälligkeit: ${nowText(state.incident.since)}\n` : ''
  const checked = state.checkedAt ? `\nZuletzt aktualisiert: ${nowText(state.checkedAt)}\n` : ''
  return `# TeamSet-Status\n\n**${statusText[state.status]}**\n${started}${checked}
Die Überwachung läuft unabhängig von der TeamSet-API. Ist die letzte Aktualisierung älter als 30 Minuten, kann der angezeigte Status veraltet sein.

[TeamSet im Browser](${browser})
`
}

export function report(observation, incident, now, recovered) {
  const details = recovered
    ? 'Drei aufeinanderfolgende vollständige Prüfungen waren erfolgreich.'
    : `Betroffene Prüfung: ${labels[observation.kind]}\nBeobachtet: ${observation.error}\nNächster Schritt: ${suggestions[observation.kind]}`
  return `Beginn: ${iso(incident.since)}\n${recovered ? 'Entwarnung' : 'Bestätigung'}: ${iso(now)}\n${details}\nRailway-Deployments und Logs: ${railway}`
}

export async function publish(previous, next, observation, now, adapters) {
  let emailFailure
  if (next.incident && !previous.incident) {
    emailFailure = await adapters.alert(next.incident, false, report(observation, next.incident, now, false))
  }
  if (!next.incident && previous.incident) {
    emailFailure = await adapters.alert(previous.incident, true, report(observation, previous.incident, now, true))
  }
  if (JSON.stringify(next) !== JSON.stringify(previous)) await adapters.save(next)
  // The GitHub alert and public state remain available when the mail provider fails.
  if (emailFailure) throw emailFailure
}

export function githubAlert(env, fetcher = fetch, fixture = false) {
  const endpoint = `${actions}/repos/${env.GITHUB_REPOSITORY}/issues`
  let latestIssue
  async function request(url, method = 'GET', body) {
    const response = await fetcher(url, {
      method,
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
      headers: {
        ...json(null).headers,
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: 'application/vnd.github+json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`GitHub-Alarm HTTP ${response.status}`)
    return response.json()
  }

  return async (incident, recovered, text) => {
    const title = fixture
      ? `[TEST] TeamSet-Alarm und Entwarnung am ${nowText(incident.since)}`
      : `TeamSet-Störung am ${nowText(incident.since)}`
    const recent = latestIssue?.title === title
      ? [latestIssue]
      : await request(endpoint + '?state=all&per_page=30')
    let issue = recent.find((candidate) => candidate.title === title)
    if (!issue && !recovered) {
      issue = await request(endpoint, 'POST', {
        title,
        body: fixture
          ? 'Isolierter Zustelltest mit simuliertem Ausfall. Der TeamSet-Produktionsstatus wird separat geprüft.'
          : 'Die externe Überwachung hat eine Störung bestätigt. Weitere Informationen stehen im aktuellen Status.',
        assignees: [env.ALARM_GITHUB_USER],
      })
    }
    latestIssue = issue
    if (!issue?.assignees.some(({ login }) => login.toLowerCase() === env.ALARM_GITHUB_USER.toLowerCase())) {
      throw new Error('GitHub-Alarm konnte nicht persönlich zugeordnet werden')
    }
    if (recovered && issue.state === 'open') {
      const commentsUrl = `${endpoint}/${issue.number}/comments`
      const marker = '<!-- teamset-monitor-recovered -->'
      const comments = await request(commentsUrl + '?per_page=100')
      if (!comments.some(({ body, user }) => user?.login === 'github-actions[bot]' && body?.includes(marker))) {
        await request(commentsUrl, 'POST', {
          body: `@${env.ALARM_GITHUB_USER} ${fixture ? '[TEST] Simulierte Entwarnung nach drei erfolgreichen Prüfungen.' : 'TeamSet ist wieder erreichbar. Drei erfolgreiche Prüfungen haben die Entwarnung bestätigt.'}\n\n${marker}`,
        })
      }
      await request(`${endpoint}/${issue.number}`, 'PATCH', {
        state: 'closed',
        body: fixture ? 'Isolierter Zustelltest abgeschlossen.' : 'TeamSet ist wieder erreichbar. Drei erfolgreiche Prüfungen haben die Entwarnung bestätigt.',
      })
    }
    if (env.RESEND_MONITOR_KEY && env.ALARM_EMAIL && env.ALARM_FROM) {
      const emailRequest = {
        method: 'POST',
        redirect: 'error',
        headers: {
          ...json(null).headers,
          authorization: `Bearer ${env.RESEND_MONITOR_KEY}`,
          'Idempotency-Key': `teamset/${incident.since}/${recovered ? 'recovery' : 'outage'}`,
        },
        body: JSON.stringify({
          from: env.ALARM_FROM,
          to: [env.ALARM_EMAIL],
          subject: (fixture ? '[TEST] ' : '') + (recovered ? 'TeamSet – Entwarnung' : 'TeamSet – bestätigte Störung'),
          text,
        }),
      }
      let failure = new Error('Privater E-Mail-Alarm nicht erreichbar')
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetcher('https://api.resend.com/emails', {
          ...emailRequest,
          signal: AbortSignal.timeout(8_000),
        }).catch(() => undefined)
        if (response?.ok) return
        if (response) {
          failure = new Error(`Privater E-Mail-Alarm HTTP ${response.status}`)
          if (response.status < 500 && response.status !== 429) break
        }
      }
      return failure
    }
  }
}

async function main() {
  const previous = await readFile('state.json', 'utf8').then(JSON.parse).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return empty()
  })
  const now = Date.now()
  const observation = await inspect()
  if (observation.kind === 'healthy') {
    console.log(process.env.PROBE_EMAIL && process.env.PROBE_PASSWORD
      ? 'Öffentliche Prüfungen, Anmeldung, Profil und Abmeldung erfolgreich.'
      : 'Öffentliche Prüfungen erfolgreich. Anmeldung ist noch nicht konfiguriert.')
  }
  const next = transition(previous, observation.kind, now)
  await publish(previous, next, observation, now, {
    alert: githubAlert(process.env),
    save: async (state) => {
      await writeFile('README.md', publicStatus(state))
      await writeFile('state.json', JSON.stringify(state, null, 2) + '\n')
    },
  })
  if (observation.kind === 'monitor') {
    console.error('Prüfkonto abgewiesen. Zugang kontrollieren.')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Surface only controlled errors. Never print provider responses or request credentials.
    console.error(error.message.match(/^(?:(?:GitHub-Alarm HTTP|Privater E-Mail-Alarm HTTP) \d{3}|Privater E-Mail-Alarm nicht erreichbar)$/)?.[0]
      ?? 'Monitorlauf fehlgeschlagen. Workflow und Alarmkonfiguration prüfen.')
    process.exitCode = 1
  })
}
