import { getAdminFirestore } from '../firebase/admin.js'
import { sendEmail } from '../../services/emailService.js'
import { discordBotService } from '../../services/discord-bot/index.js'
import { formatProviderName } from '../providerTitle.js'
import logger from '../logger.js'

/**
 * Daily "please end your consultation" reminder emails to doctors.
 *
 * Targets consultations that have started but not been ended
 * (INPROGRESS / COMPLETED). The first email fires 24h after the
 * consultation's scheduled time and repeats every 24h at the same
 * wall-clock time until the doctor ends the session.
 *
 * Cadence is tracked with `endReminderSentIndex` on the consultation
 * doc: dueIndex = floor((now - anchorMs) / 24h). Because the anchor is
 * fixed, each dueIndex maps to the same time-of-day every day, and a
 * worker that was down for several days only sends the latest due
 * reminder (no backlog spam).
 */

// Consultations the doctor can still end. ENDED/CANCELED set
// active=false and leave this query automatically.
const REMINDER_STATUSES = ['INPROGRESS', 'COMPLETED']

const DAY_MS = 24 * 60 * 60 * 1000

// Africa/Lagos (WAT) is UTC+1 year-round with no DST. Consultation
// date/time are stored in this zone.
const LAGOS_OFFSET_MS = 60 * 60 * 1000

const parseTime = (value: unknown): number | null => {
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * The instant the daily reminder cadence anchors to, in epoch ms.
 * Prefers the scheduled date/time (Lagos wall-clock, matching the
 * start-reminder job); falls back to startedAt for docs missing a
 * schedule.
 */
export const getConsultationAnchorMs = (
  consultation: Record<string, any>
): number | null => {
  const date = consultation?.date || consultation?.scheduledDate
  const time = consultation?.time || consultation?.scheduledTime
  if (date && time) {
    const parsed = Date.parse(`${date}T${time}:00Z`)
    if (Number.isFinite(parsed)) return parsed - LAGOS_OFFSET_MS
  }
  return parseTime(consultation?.startedAt)
}

/**
 * Which 24h period the current time falls into, relative to the anchor.
 * Returns -1 before the first 24h elapses (no reminder yet).
 */
export const computeDueReminderIndex = (
  anchorMs: number,
  nowMs: number
): number => Math.floor((nowMs - anchorMs) / DAY_MS)

export interface EndReminderDeps {
  db?: FirebaseFirestore.Firestore
  sendEmailFn?: typeof sendEmail
  discord?: { sendLogMessage: (msg: string) => Promise<unknown> }
  now?: () => number
}

/**
 * Claims the reminder slot for `index` inside a transaction so
 * concurrent workers can't double-send. Returns true when this caller
 * won and should send the email.
 */
const claimReminderIndex = async (
  db: FirebaseFirestore.Firestore,
  docRef: FirebaseFirestore.DocumentReference,
  index: number
): Promise<boolean> => {
  const nowIso = new Date().toISOString()
  return db.runTransaction(async tx => {
    const snap = await tx.get(docRef)
    if (!snap.exists) return false
    const data = snap.data() as Record<string, any>
    const sentIndex = Number(data?.endReminderSentIndex ?? -1)
    if (sentIndex >= index) return false
    tx.update(docRef, {
      endReminderSentIndex: index,
      endReminderLastSentAt: nowIso
    })
    return true
  })
}

export const processConsultationEndReminders = async (
  deps: EndReminderDeps = {}
): Promise<void> => {
  try {
    const db = deps.db || getAdminFirestore()
    const send = deps.sendEmailFn || sendEmail
    const discord =
      deps.discord ||
      ({ sendLogMessage: (m: string) => discordBotService.sendLogMessage(m) } as any)
    const now = deps.now ? deps.now() : Date.now()

    const frontendBaseUrl = (process.env.FRONTEND_BASE_URL || 'https://doxahealth.ng').replace(/\/$/, '')
    const consultationDashboardLink = `${frontendBaseUrl}/doctor/consultations`

    logger.info('Running consultation end reminder check...')

    const snapshot = await db
      .collection('consultations')
      .where('active', '==', true)
      .where('status', 'in', REMINDER_STATUSES)
      .get()

    if (snapshot.empty) {
      logger.info('No un-ended consultations found')
      return
    }

    for (const doc of snapshot.docs) {
      const consultation = doc.data() as any
      const consultationId = doc.id

      const anchorMs = getConsultationAnchorMs(consultation)
      if (anchorMs === null) continue

      const dueIndex = computeDueReminderIndex(anchorMs, now)
      // First reminder is due 24h after the consultation time; before
      // that there is nothing to send.
      if (dueIndex < 1) continue

      const sentIndex = Number(consultation?.endReminderSentIndex ?? -1)
      if (sentIndex >= dueIndex) continue

      // Don't email while the doctor is actively on the call.
      if (consultation?.activeCall) continue

      const doctorId = consultation?.doctorId
      const patientId = consultation?.patientId
      if (!doctorId || !patientId) continue

      try {
        const claimed = await claimReminderIndex(db, doc.ref, dueIndex)
        if (!claimed) continue

        const [doctorDoc, patientDoc] = await Promise.all([
          db.collection('doctors').doc(doctorId).get(),
          db.collection('patients').doc(patientId).get()
        ])

        const doctorInfo = (doctorDoc.data() as any) || {}
        const patientInfo = (patientDoc.data() as any) || {}

        const doctorEmail = String(doctorInfo?.email || doctorInfo?.doxaEmail || '').trim()
        const doctorName = formatProviderName(doctorInfo, undefined, 'Doctor')
        const patientName =
          patientInfo?.fullName || patientInfo?.preferredName || 'your patient'
        const date = consultation?.date || consultation?.scheduledDate || ''
        const time = consultation?.time || consultation?.scheduledTime || ''

        if (doctorEmail) {
          await send(
            doctorEmail,
            `Reminder: consultation with ${patientName} still not ended`,
            'doctor-consultation-end-reminder',
            {
              doctorName,
              patientName,
              date,
              time,
              timezone: 'WAT',
              consultationId,
              daysPending: String(dueIndex),
              consultationDashboardLink
            },
            'consultation-remind'
          )
        } else {
          logger.warn('Consultation end reminder: doctor email not available', {
            consultationId,
            doctorId
          })
        }

        await discord
          .sendLogMessage(
            `⏰ **[Consultation End Reminder] Doctor Email Sent**\n` +
            `• **Doctor:** ${doctorName}${doctorEmail ? ` (<${doctorEmail}>)` : ''}\n` +
            `• **Patient:** ${patientName}\n` +
            `• **Consultation ID:** \`${consultationId}\`\n` +
            `• **Status:** ${consultation?.status} • **Day ${dueIndex}** since scheduled time.`
          )
          .catch(() => {})

        logger.info('Consultation end reminder sent', {
          consultationId,
          doctorId,
          dueIndex
        })
      } catch (err: any) {
        logger.error('Failed to send consultation end reminder', {
          consultationId,
          error: err?.message || err
        })
      }
    }

    logger.info('Consultation end reminder check completed')
  } catch (error: any) {
    logger.error('Error in processConsultationEndReminders:', {
      error: error?.message || error
    })
  }
}
