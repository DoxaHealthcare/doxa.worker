import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * Tests for the daily "please end your consultation" reminder emails
 * (consultationEndReminder.ts). Runs against an in-memory Firestore
 * fake via injectable deps - no emulator needed.
 */

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

// --- minimal in-memory Firestore fake (same shape as consultationSweep.test.ts) ---

const createFakeDb = (seed: Record<string, any>) => {
  const store = new Map<string, any>(Object.entries(seed))

  const applyFilters = (docs: [string, any][], filters: any[]) =>
    docs.filter(([, data]) =>
      filters.every(({ field, op, value }) => {
        const actual = data?.[field]
        if (op === '==') return actual === value
        if (op === 'in') return (value as any[]).includes(actual)
        return false
      })
    )

  const makeDocRef = (name: string, id: string): any => ({
    id,
    _path: `${name}/${id}`,
    get: async () => {
      const data = store.get(`${name}/${id}`)
      return { exists: data !== undefined, data: () => data }
    },
    update: async (data: any) => {
      store.set(`${name}/${id}`, { ...store.get(`${name}/${id}`), ...data })
    }
  })

  const makeQuery = (name: string, filters: any[] = []): any => ({
    where: (field: string, op: string, value: any) =>
      makeQuery(name, [...filters, { field, op, value }]),
    get: async () => {
      const docs = applyFilters(
        [...store.entries()]
        .filter(([k]) => k.startsWith(`${name}/`))
        .map(([k, v]) => [k.slice(name.length + 1), v]),
        filters
      )
      return {
        empty: docs.length === 0,
        docs: docs.map(([id, data]) => ({
          id,
          data: () => data,
          ref: makeDocRef(name, id)
        }))
      }
    }
  })

  const db = {
    collection: (name: string) => ({
      ...makeQuery(name),
      doc: (id: string) => makeDocRef(name, id)
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: async (ref: any) => {
          const data = store.get(ref._path)
          return { exists: data !== undefined, data: () => data }
        },
        update: (ref: any, data: any) => {
          store.set(ref._path, { ...store.get(ref._path), ...data })
        }
      })
  }
  return { db: db as any, store }
}

// --- fixtures ---------------------------------------------------------------

const DOCTOR = 'doctor-1'
const PATIENT = 'patient-1'

const baseConsultation = (overrides: Record<string, any> = {}) => ({
  patientId: PATIENT,
  doctorId: DOCTOR,
  status: 'INPROGRESS',
  active: true,
  startedAt: iso(DAY + HOUR), // 25h ago -> dueIndex 1
  ...overrides
})

const seed = (consultationOverrides: Record<string, any> = {}) => ({
  [`consultations/c1`]: baseConsultation(consultationOverrides),
  'doctors/doctor-1': { email: 'doc@example.com', fullName: 'Dr Smith' },
  'patients/patient-1': { fullName: 'Jane Patient' }
})

const makeDeps = (consultationOverrides: Record<string, any> = {}) => {
  const { db, store } = createFakeDb(seed(consultationOverrides))
  const emails: any[] = []
  const discord: string[] = []
  return {
    store,
    emails,
    discord,
    deps: {
      db,
      sendEmailFn: async (...args: any[]) => {
        emails.push(args)
        return { success: true }
      },
      discord: {
        sendLogMessage: async (m: string) => {
          discord.push(m)
        }
      }
    }
  }
}

const {
  processConsultationEndReminders,
  getConsultationAnchorMs,
  computeDueReminderIndex
} = await import('../utils/scheduler/consultationEndReminder.js')

// --- pure helper tests --------------------------------------------------------

test('computeDueReminderIndex: no reminder before 24h', () => {
  const anchor = 1_000_000_000_000
  assert.equal(computeDueReminderIndex(anchor, anchor + DAY - 1), 0)
  assert.equal(computeDueReminderIndex(anchor, anchor + DAY), 1)
  assert.equal(computeDueReminderIndex(anchor, anchor + 2 * DAY + 5 * HOUR), 2)
})

test('getConsultationAnchorMs prefers scheduled Lagos date/time', () => {
  // 2026-11-20 20:20 Lagos = 19:20 UTC
  const c = { date: '2026-11-20', time: '20:20' }
  const expected = Date.parse('2026-11-20T20:20:00Z') - 60 * 60 * 1000
  assert.equal(getConsultationAnchorMs(c), expected)
})

test('getConsultationAnchorMs falls back to startedAt', () => {
  const started = '2026-11-20T19:20:00.000Z'
  assert.equal(
    getConsultationAnchorMs({ startedAt: started }),
    Date.parse(started)
  )
  assert.equal(getConsultationAnchorMs({}), null)
})

// --- processor tests ----------------------------------------------------------

test('sends one email to the doctor once 24h has passed', async () => {
  const { deps, emails, store } = makeDeps()
  await processConsultationEndReminders(deps)
  assert.equal(emails.length, 1)
  assert.equal(emails[0][0], 'doc@example.com')
  assert.equal(emails[0][2], 'doctor-consultation-end-reminder')
  assert.equal(emails[0][4], 'consultation-remind')
  assert.equal(store.get('consultations/c1').endReminderSentIndex, 1)
})

test('does not send before 24h elapsed', async () => {
  const { deps, emails } = makeDeps({ startedAt: iso(23 * HOUR) })
  await processConsultationEndReminders(deps)
  assert.equal(emails.length, 0)
})

test('does not resend for the same 24h period', async () => {
  const { deps, emails } = makeDeps({ endReminderSentIndex: 1 })
  await processConsultationEndReminders(deps)
  assert.equal(emails.length, 0)
})

test('sends again on the next 24h period', async () => {
  const { deps, emails, store } = makeDeps({
    startedAt: iso(2 * DAY + HOUR), // dueIndex 2
    endReminderSentIndex: 1
  })
  await processConsultationEndReminders(deps)
  assert.equal(emails.length, 1)
  assert.equal(store.get('consultations/c1').endReminderSentIndex, 2)
})

test('skips consultations on an active call', async () => {
  const { deps, emails } = makeDeps({ activeCall: true })
  await processConsultationEndReminders(deps)
  assert.equal(emails.length, 0)
})

test('ended consultations are not queried', async () => {
  const { db, store } = createFakeDb(seed({ status: 'ENDED', active: false }))
  const emails: any[] = []
  await processConsultationEndReminders({
    db,
    sendEmailFn: async (...args: any[]) => {
      emails.push(args)
      return { success: true }
    },
    discord: { sendLogMessage: async () => {} }
  })
  assert.equal(emails.length, 0)
  void store
})
