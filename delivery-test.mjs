import { githubAlert, publish, transition } from './monitor.mjs'

const alert = githubAlert(process.env, fetch, true)
const interval = 5 * 60_000
const now = Date.now()
let state = { status: 'healthy', checkedAt: now, pending: null, incident: null }

try {
  for (const [step, kind] of ['api', 'api', 'healthy', 'healthy', 'healthy'].entries()) {
    const time = now + step * interval
    const next = transition(state, kind, time)
    await publish(state, next, { kind, error: 'Simulierter Ausfall' }, time, {
      alert: (incident, recovered, text) => alert(incident, recovered, 'Simulierter Zustelltest\n\n' + text),
      save: async (value) => { state = value },
    })
  }
  console.log('Testalarm und Testentwarnung über GitHub bestätigt.')
} catch (error) {
  console.error(error.message.match(/^(GitHub-Alarm HTTP|Privater E-Mail-Alarm HTTP) \d{3}$/)?.[0]
    ?? 'Testzustellung fehlgeschlagen. Zuordnung und GitHub-Berechtigungen prüfen.')
  process.exitCode = 1
}
