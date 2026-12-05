import type { Firestore } from 'firebase-admin/firestore'
import type { Auth } from 'firebase-admin/auth'
import { getAdminFirestore, getAdminAuth } from '../../utils/firebase/admin.js'
import logger from '../../utils/logger.js'

// Firestore batches cap at 500 writes; leave headroom.
const MAX_BATCH_WRITES = 450

const emailKeyFor = (email: string): string => email.replace(/[.#$\[\]]/g, '_')

/** Deletes every document in a collection matching an equality filter, paged. */
const deleteQueryBatch = async (
  db: Firestore,
  collectionName: string,
  field: string,
  value: string
): Promise<number> => {
  let deleted = 0
  for (;;) {
    const snap = await db
      .collection(collectionName)
      .where(field, '==', value)
      .limit(MAX_BATCH_WRITES)
      .get()
    if (snap.empty) break

    const batch = db.batch()
    snap.docs.forEach(doc => batch.delete(doc.ref))
    await batch.commit()
    deleted += snap.size

    if (snap.size < MAX_BATCH_WRITES) break
  }
  return deleted
}

/** Deletes a single document by id when it exists. */
const deleteDocIfExists = async (
  db: Firestore,
  collectionName: string,
  docId: string
): Promise<boolean> => {
  const ref = db.collection(collectionName).doc(docId)
  const snap = await ref.get()
  if (!snap.exists) return false
  await ref.delete()
  return true
}

export interface DeletePatientDeps {
  db?: Firestore
  auth?: Auth
}

export interface DeletePatientResult {
  patientId: string
  email?: string
  counts: Record<string, number>
  authUserDeleted: boolean
}

/**
 * Permanently removes a patient and all of their related data from Firestore
 * and Firebase Auth. Mirrors the manual scripts/deletePatient.ts cleanup so a
 * single helper defines what "delete their data" means for the automated job.
 */
export const deletePatientData = async (
  patientId: string,
  email: string | undefined,
  deps: DeletePatientDeps = {}
): Promise<DeletePatientResult> => {
  const db = deps.db || getAdminFirestore()
  const auth = deps.auth || getAdminAuth()
  const counts: Record<string, number> = {}

  // 1. Consultations and their dependent collections
  const consultationsSnap = await db
    .collection('consultations')
    .where('patientId', '==', patientId)
    .get()
  counts.consultations = consultationsSnap.size
  for (const doc of consultationsSnap.docs) {
    const consultationId = doc.id
    await deleteQueryBatch(db, 'consultations-chats', 'consultationsChat', consultationId)
    await deleteQueryBatch(db, 'consultation-transactions', 'consultationId', consultationId)
    await deleteDocIfExists(db, 'consultations-patient-reviews', consultationId)
    await doc.ref.delete()
  }

  // 2. Standalone collections keyed by patient id
  counts.notifications = await deleteQueryBatch(db, 'notifications', 'userId', patientId)
  counts.fcmTokens = await deleteQueryBatch(db, 'userFCMTokens', 'userId', patientId)
  counts.prescriptions = await deleteQueryBatch(db, 'prescriptions', 'patientId', patientId)
  counts.investigations = await deleteQueryBatch(db, 'investigations', 'patientId', patientId)
  counts.calls = await deleteQueryBatch(db, 'calls', 'patientId', patientId)

  // 3. Singleton documents id'd by the patient id
  for (const collectionName of [
    'patients',
    'patient-wallet',
    'referral-links',
    'referral-associations'
  ]) {
    if (await deleteDocIfExists(db, collectionName, patientId)) {
      counts[collectionName] = 1
    }
  }

  // 4. Email verification OTP (keyed by the sanitized email)
  if (email) {
    if (await deleteDocIfExists(db, 'email-verification-otps', emailKeyFor(email))) {
      counts['email-verification-otps'] = 1
    }
  }

  // 5. Firebase Auth user
  let authUserDeleted = false
  try {
    await auth.deleteUser(patientId)
    authUserDeleted = true
  } catch (err: any) {
    if (err?.code !== 'auth/user-not-found') {
      logger.error('deletePatientData: failed to delete Firebase Auth user', {
        patientId,
        error: err?.message || err
      })
    }
  }

  logger.info('deletePatientData: patient data removed', {
    patientId,
    email,
    counts,
    authUserDeleted
  })

  return { patientId, email, counts, authUserDeleted }
}
