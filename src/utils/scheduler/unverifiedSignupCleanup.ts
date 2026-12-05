import type { Firestore } from 'firebase-admin/firestore'
import type { Auth } from 'firebase-admin/auth'
import { getAdminFirestore, getAdminAuth } from '../firebase/admin.js'
import { deletePatientData } from '../../services/patient/deletePatientData.js'
import { discordBotService } from '../../services/discord-bot/index.js'
import logger from '../logger.js'

/**
 * Deletes patient accounts that signed up but never verified their email
 * within the grace period. The patient record is written with
 * `emailVerification: false` at signup and flipped to `true` on verification,
 * so an equality filter on `false` yields exactly the abandoned signups.
 *
 * Safety:
 * - Dry-run is the default. Set UNVERIFIED_CLEANUP_DRY_RUN=false to delete.
 * - Live runs refuse against the production project unless
 *   UNVERIFIED_CLEANUP_CONFIRM_PROD=true is also set.
 * - Each candidate is re-read right before deletion so a user who verifies in
 *   the meantime is spared.
 * - At most maxDeletesPerRun accounts are removed per run.
 */
export const UNVERIFIED_CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_DELETES_PER_RUN = 50
const PROD_PROJECT_ID = 'doxa-1e19d'

export const isUnverifiedCleanupDryRun = (): boolean =>
  process.env.UNVERIFIED_CLEANUP_DRY_RUN !== 'false'

const parseTime = (value: unknown): number | null => {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Resolves when the account was created. Prefers the stored `createdAt`, then
 * falls back to Firebase Auth's metadata.creationTime - the only timestamp
 * guaranteed to exist for users created before `createdAt` was written.
 */
const resolveSignupMs = async (
  patient: Record<string, any>,
  patientId: string,
  auth: Auth
): Promise<number | null> => {
  const fromField = parseTime(patient?.createdAt)
  if (fromField !== null) return fromField

  try {
    const user = await auth.getUser(patientId)
    return parseTime(user?.metadata?.creationTime)
  } catch (err: any) {
    if (err?.code !== 'auth/user-not-found') {
      logger.error('unverifiedCleanup: failed to read Auth creationTime', {
        patientId,
        error: err?.message || err
      })
    }
    return null
  }
}

export interface CleanupDeps {
  db?: Firestore
  auth?: Auth
  now?: number
  dryRun?: boolean
  ageMs?: number
  maxDeletesPerRun?: number
  deletePatient?: (patientId: string, email: string | undefined) => Promise<unknown>
  sendDiscord?: (message: string) => Promise<unknown>
}

export interface CleanupResult {
  scanned: number
  candidates: number
  deleted: number
  skippedRecent: number
  skippedVerified: number
  failures: number
  dryRun: boolean
}

export const processUnverifiedSignupCleanup = async (
  deps: CleanupDeps = {}
): Promise<CleanupResult> => {
  const db = deps.db || getAdminFirestore()
  const auth = deps.auth || getAdminAuth()
  const now = deps.now ?? Date.now()
  const dryRun = deps.dryRun ?? isUnverifiedCleanupDryRun()
  const ageMs = deps.ageMs ?? UNVERIFIED_CLEANUP_AGE_MS
  const cap = deps.maxDeletesPerRun ?? DEFAULT_MAX_DELETES_PER_RUN
  const removePatient =
    deps.deletePatient ?? ((id, email) => deletePatientData(id, email, { db, auth }))
  const discord =
    deps.sendDiscord ?? ((message: string) => discordBotService.sendLogMessage(message))

  const result: CleanupResult = {
    scanned: 0,
    candidates: 0,
    deleted: 0,
    skippedRecent: 0,
    skippedVerified: 0,
    failures: 0,
    dryRun
  }

  const snapshot = await db
    .collection('patients')
    .where('emailVerification', '==', false)
    .get()
  result.scanned = snapshot.size

  for (const doc of snapshot.docs) {
    const patientId = doc.id
    const patient = doc.data() as Record<string, any>
    const email = patient?.email as string | undefined

    const signupMs = await resolveSignupMs(patient, patientId, auth)
    if (signupMs === null || now - signupMs < ageMs) {
      result.skippedRecent++
      continue
    }

    // Race guard: the user may have verified since the query ran.
    const fresh = await doc.ref.get()
    const freshData = fresh.data() as Record<string, any> | undefined
    if (!fresh.exists || freshData?.emailVerification === true) {
      result.skippedVerified++
      continue
    }

    result.candidates++
    const ageDays = ((now - signupMs) / (24 * 60 * 60 * 1000)).toFixed(1)

    if (dryRun) {
      logger.info('[unverifiedCleanup:dry-run] would delete unverified signup', {
        patientId,
        email,
        ageDays
      })
      continue
    }

    if (result.deleted >= cap) break

    try {
      await removePatient(patientId, email)
      result.deleted++
      logger.info('unverifiedCleanup: deleted unverified signup', {
        patientId,
        email,
        ageDays
      })
    } catch (err: any) {
      result.failures++
      logger.error('unverifiedCleanup: failed to delete unverified signup', {
        patientId,
        email,
        error: err?.message || err
      })
    }
  }

  if (result.candidates > 0) {
    const graceDays = Math.round(ageMs / (24 * 60 * 60 * 1000))
    const summary = dryRun
      ? `[DRY-RUN] ${result.candidates} account(s) unverified for over ${graceDays} days would be deleted.`
      : `Deleted ${result.deleted} account(s) unverified for over ${graceDays} days` +
        (result.failures ? ` (${result.failures} failed).` : '.')
    await discord(`🧹 **[Unverified signup cleanup]** ${summary}`).catch(() => {})
  }

  return result
}

/** Cron entrypoint: enforces the production guard, then runs a cleanup pass. */
export const runUnverifiedSignupCleanup = async (): Promise<void> => {
  try {
    const dryRun = isUnverifiedCleanupDryRun()
    if (
      !dryRun &&
      process.env.FIREBASE_PROJECT_ID === PROD_PROJECT_ID &&
      process.env.UNVERIFIED_CLEANUP_CONFIRM_PROD !== 'true'
    ) {
      logger.error(
        'unverifiedCleanup: REFUSING to run live against production. ' +
          'Set UNVERIFIED_CLEANUP_CONFIRM_PROD=true to confirm, or keep ' +
          'UNVERIFIED_CLEANUP_DRY_RUN=true (default).'
      )
      return
    }

    const result = await processUnverifiedSignupCleanup()
    logger.info('unverifiedCleanup: run complete', { ...result })
  } catch (err: any) {
    logger.error('unverifiedCleanup: run failed', { error: err?.message || err })
  }
}
