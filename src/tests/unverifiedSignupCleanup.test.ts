import assert from 'node:assert/strict'
import test from 'node:test'

import {
  processUnverifiedSignupCleanup,
  runUnverifiedSignupCleanup
} from '../utils/scheduler/unverifiedSignupCleanup.js'

/**
 * Tests for the unverified-signup cleanup (unverifiedSignupCleanup.ts).
 * Runs against a minimal in-memory fake via injectable deps - no emulator
 * and no real deletion.
 */

const DAY = 24 * 60 * 60 * 1000
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

const makeFakeDb = (
  patients: Array<{ id: string; data: Record<string, any>; fresh?: Record<string, any> }>
) =>
  ({
    collection: (_name: string) => ({
      where: (field: string, _op: string, value: any) => {
        const matched = patients.filter(p => p.data?.[field] === value)
        return {
          get: async () => ({
            size: matched.length,
            empty: matched.length === 0,
            docs: matched.map(p => ({
              id: p.id,
              data: () => p.data,
              ref: {
                get: async () => {
                  const fresh = p.fresh ?? p.data
                  return { exists: fresh != null, data: () => fresh }
                }
              }
            }))
          })
        }
      }
    })
  }) as any

const makeFakeAuth = (creationTimes: Record<string, string>) =>
  ({
    getUser: async (id: string) => ({ metadata: { creationTime: creationTimes[id] } })
  }) as any

test('deletes unverified signups older than the grace period', async () => {
  const patients = [
    { id: 'old-unverified', data: { email: 'old@x.com', emailVerification: false, createdAt: iso(8 * DAY) } },
    { id: 'recent-unverified', data: { email: 'new@x.com', emailVerification: false, createdAt: iso(1 * DAY) } },
    { id: 'old-verified', data: { email: 'v@x.com', emailVerification: true, createdAt: iso(9 * DAY) } }
  ]
  const deleted: string[] = []

  const result = await processUnverifiedSignupCleanup({
    db: makeFakeDb(patients),
    auth: makeFakeAuth({}),
    dryRun: false,
    deletePatient: async id => {
      deleted.push(id)
    },
    sendDiscord: async () => {}
  })

  // The verified user is excluded by the query itself.
  assert.equal(result.scanned, 2)
  assert.equal(result.deleted, 1)
  assert.deepEqual(deleted, ['old-unverified'])
  assert.equal(result.skippedRecent, 1)
  assert.equal(result.failures, 0)
})

test('dry-run never deletes', async () => {
  const patients = [
    { id: 'old-unverified', data: { email: 'old@x.com', emailVerification: false, createdAt: iso(8 * DAY) } }
  ]
  const deleted: string[] = []

  const result = await processUnverifiedSignupCleanup({
    db: makeFakeDb(patients),
    auth: makeFakeAuth({}),
    dryRun: true,
    deletePatient: async id => {
      deleted.push(id)
    },
    sendDiscord: async () => {}
  })

  assert.equal(result.dryRun, true)
  assert.equal(result.candidates, 1)
  assert.equal(result.deleted, 0)
  assert.deepEqual(deleted, [])
})

test('spares a user who verified between the query and deletion', async () => {
  const patients = [
    {
      id: 'raced',
      data: { email: 'raced@x.com', emailVerification: false, createdAt: iso(8 * DAY) },
      fresh: { emailVerification: true }
    }
  ]
  const deleted: string[] = []

  const result = await processUnverifiedSignupCleanup({
    db: makeFakeDb(patients),
    auth: makeFakeAuth({}),
    dryRun: false,
    deletePatient: async id => {
      deleted.push(id)
    },
    sendDiscord: async () => {}
  })

  assert.equal(result.candidates, 0)
  assert.equal(result.skippedVerified, 1)
  assert.equal(result.deleted, 0)
  assert.deepEqual(deleted, [])
})

test('falls back to Firebase Auth creationTime when createdAt is missing', async () => {
  const patients = [
    { id: 'legacy', data: { email: 'legacy@x.com', emailVerification: false } }
  ]
  const deleted: string[] = []

  const result = await processUnverifiedSignupCleanup({
    db: makeFakeDb(patients),
    auth: makeFakeAuth({ legacy: new Date(Date.now() - 8 * DAY).toUTCString() }),
    dryRun: false,
    deletePatient: async id => {
      deleted.push(id)
    },
    sendDiscord: async () => {}
  })

  assert.equal(result.deleted, 1)
  assert.deepEqual(deleted, ['legacy'])
})

test('refuses to run live against production without explicit confirmation', async () => {
  const previousDryRun = process.env.UNVERIFIED_CLEANUP_DRY_RUN
  const previousProject = process.env.FIREBASE_PROJECT_ID
  const previousConfirm = process.env.UNVERIFIED_CLEANUP_CONFIRM_PROD

  process.env.UNVERIFIED_CLEANUP_DRY_RUN = 'false'
  process.env.FIREBASE_PROJECT_ID = 'doxa-1e19d'
  delete process.env.UNVERIFIED_CLEANUP_CONFIRM_PROD

  try {
    // Should return early (no Firebase init, no throw) because of the guard.
    await runUnverifiedSignupCleanup()
  } finally {
    process.env.UNVERIFIED_CLEANUP_DRY_RUN = previousDryRun
    process.env.FIREBASE_PROJECT_ID = previousProject
    process.env.UNVERIFIED_CLEANUP_CONFIRM_PROD = previousConfirm
  }
})
