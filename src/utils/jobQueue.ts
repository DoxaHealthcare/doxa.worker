import { Job, Queue, Worker } from 'bullmq'
import { getAdminFirestore } from './firebase/admin.js'
import { updateDBAdmin } from './firebase/admin-database.js'
import logger from './logger.js'
import { sendEmail as sendUnseenMessageEmail } from '../controllers/consultation/messageController.js'
import { sendPendingConsultationPaymentReminder } from './scheduler/pendingReminder.js'
import { expirePendingConsultationTransaction } from './scheduler/pendingExpiry.js'
import { sendDailyStats, sendWeeklyStats } from './scheduler/dailyStatsJob.js'
import { processDoctorInviteFollowUps } from './scheduler/doctorInviteFollowUp.js'
import { processPatientRetentionFollowUps } from './scheduler/patientRetentionFollowUp.js'
import { processConsultationStartReminders } from './scheduler/consultationStartReminder.js'
import { processConsultationEndReminders } from './scheduler/consultationEndReminder.js'
import { runConsultationSweep } from './scheduler/consultationSweep.js'
import { runUnverifiedSignupCleanup } from './scheduler/unverifiedSignupCleanup.js'
import { getBullMQConnectionOptions, getRedisUrl } from './redis.js'

export const SCHEDULED_JOBS_QUEUE = 'doxa-scheduled-jobs'

export type ScheduledJobName =
  | 'unseen-message'
  | 'pending-transaction-check'
  | 'pending-transaction-expiry'
  | 'daily-stats'
  | 'weekly-stats'
  | 'doctor-invite-followup'
  | 'patient-retention-followup'
  | 'consultation-start-reminder'
  | 'consultation-end-reminder'
  | 'consultation-sweep'
  | 'unverified-signup-cleanup'

type SupportedJobName = ScheduledJobName

let queue: Queue | null = null

export const isRedisQueueEnabled = (): boolean => Boolean(getRedisUrl())

export const getScheduledJobsQueue = (): Queue => {
  if (!queue) {
    queue = new Queue(SCHEDULED_JOBS_QUEUE, {
      connection: getBullMQConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
        removeOnFail: { age: 7 * 24 * 60 * 60, count: 5000 }
      }
    })
  }

  return queue
}

export const replaceDelayedJob = async ({
  id,
  name,
  data,
  runAt
}: {
  id: string
  name: ScheduledJobName
  data: Record<string, unknown>
  runAt: Date
}) => {
  const scheduledJobsQueue = getScheduledJobsQueue()
  const existingJob = await scheduledJobsQueue.getJob(id)
  if (existingJob) await existingJob.remove()

  return scheduledJobsQueue.add(name, data, {
    jobId: id,
    delay: Math.max(runAt.getTime() - Date.now(), 0)
  })
}

export const removeDelayedJob = async (id: string) => {
  const job = await getScheduledJobsQueue().getJob(id)
  if (job) await job.remove()
}

export const closeScheduledJobsQueue = async () => {
  if (!queue) return
  await queue.close()
  queue = null
}

const processScheduledJob = async (job: Job) => {
  switch (job.name as SupportedJobName) {
    case 'unseen-message': {
      const result = await sendUnseenMessageEmail(job.data)
      if (job.id && !job.id.startsWith('repeat:')) {
        await updateDBAdmin('scheduled-jobs', job.id, {
          status: 'executed',
          executedAt: new Date().toISOString()
        }).catch(() => {})
      }
      return result
    }
    case 'pending-transaction-check': {
      const result = await sendPendingConsultationPaymentReminder(job.data.transactionId)
      if (job.id && !job.id.startsWith('repeat:')) {
        await updateDBAdmin('scheduled-jobs', job.id, {
          status: 'executed',
          executedAt: new Date().toISOString()
        }).catch(() => {})
      }
      return result
    }
    case 'pending-transaction-expiry': {
      const result = await expirePendingConsultationTransaction(job.data.transactionId)
      if (job.id && !job.id.startsWith('repeat:')) {
        await updateDBAdmin('scheduled-jobs', job.id, {
          status: 'executed',
          executedAt: new Date().toISOString()
        }).catch(() => {})
      }
      return result
    }
    case 'daily-stats':
      return sendDailyStats()
    case 'weekly-stats':
      return sendWeeklyStats()
    case 'doctor-invite-followup':
      return processDoctorInviteFollowUps()
    case 'patient-retention-followup':
      return processPatientRetentionFollowUps()
    case 'consultation-start-reminder':
      return processConsultationStartReminders()
    case 'consultation-end-reminder':
      return processConsultationEndReminders()
    case 'consultation-sweep':
      return runConsultationSweep()
    case 'unverified-signup-cleanup':
      return runUnverifiedSignupCleanup()
    default:
      throw new Error(`Unsupported scheduled job: ${job.name}`)
  }
}

const migrateFirestoreJobs = async (queue: Queue) => {
  const snapshot = await getAdminFirestore()
    .collection('scheduled-jobs')
    .where('status', '==', 'scheduled')
    .get()

  for (const document of snapshot.docs) {
    const data = document.data()
    const name = data.type as SupportedJobName
    if (
      ![
        'unseen-message',
        'pending-transaction-check',
        'pending-transaction-expiry'
      ].includes(name)
    ) {
      continue
    }

    const existing = await queue.getJob(document.id)
    if (!existing) {
      const runAt = new Date(data.runAt)
      const runAtMillis = runAt.getTime()
      if (!Number.isFinite(runAtMillis)) {
        logger.warn('Skipping scheduled job with invalid runAt', {
          id: document.id,
          runAt: data.runAt
        })
        continue
      }

      await queue.add(name, data.payload || {}, {
        jobId: document.id,
        delay: Math.max(runAtMillis - Date.now(), 0),
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
        removeOnFail: { age: 7 * 24 * 60 * 60, count: 5000 }
      })
    }

    await updateDBAdmin('scheduled-jobs', document.id, {
      status: 'queued-redis',
      queuedAt: new Date().toISOString()
    })
  }

  logger.info('Migrated Firestore scheduled jobs to Redis', {
    count: snapshot.size
  })
}

export const startRedisJobWorker = async () => {
  const connection = getBullMQConnectionOptions()
  const queue = new Queue(SCHEDULED_JOBS_QUEUE, {
    connection
  })

  await queue.upsertJobScheduler(
    'daily-stats-7pm',
    { pattern: '0 19 * * *', tz: 'Africa/Lagos' },
    {
      name: 'daily-stats',
      data: {},
      opts: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await queue.upsertJobScheduler(
    'weekly-stats-sunday-7pm',
    { pattern: '0 19 * * 0', tz: 'Africa/Lagos' },
    {
      name: 'weekly-stats',
      data: {},
      opts: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await queue.upsertJobScheduler(
    'doctor-invite-followup-20m',
    { pattern: '*/20 * * * *', tz: 'Africa/Lagos' },
    {
      name: 'doctor-invite-followup',
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await queue.upsertJobScheduler(
    'patient-retention-followup-20m',
    { pattern: '*/20 * * * *', tz: 'Africa/Lagos' },
    {
      name: 'patient-retention-followup',
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await queue.upsertJobScheduler(
    'consultation-start-reminder-5m',
    { pattern: '*/5 * * * *', tz: 'Africa/Lagos' },
    {
      name: 'consultation-start-reminder',
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await queue.upsertJobScheduler(
    'consultation-end-reminder-15m',
    { pattern: '*/15 * * * *', tz: 'Africa/Lagos' },
    {
      name: 'consultation-end-reminder',
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await queue.upsertJobScheduler(
    'consultation-sweep-15m',
    { pattern: '*/15 * * * *', tz: 'Africa/Lagos' },
    {
      name: 'consultation-sweep',
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await queue.upsertJobScheduler(
    'unverified-signup-cleanup-daily',
    { pattern: '0 3 * * *', tz: 'Africa/Lagos' },
    {
      name: 'unverified-signup-cleanup',
      data: {},
      opts: {
        attempts: 1,
        removeOnComplete: 30,
        removeOnFail: 100
      }
    }
  )
  await migrateFirestoreJobs(queue)

  const worker = new Worker(SCHEDULED_JOBS_QUEUE, processScheduledJob, {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY || 5)
  })

  worker.on('completed', job => {
    logger.info('Redis job completed', { id: job.id, name: job.name })
    // Status is updated within the job handler for crash safety
    // No redundant status update needed here
  })

  worker.on('failed', (job, error) => {
    logger.error('Redis job failed', {
      id: job?.id,
      name: job?.name,
      error: error.message
    })
    const maxAttempts = Number(job?.opts.attempts || 1)
    if (
      job?.id
      && !job.id.startsWith('repeat:')
      && job.attemptsMade >= maxAttempts
    ) {
      updateDBAdmin('scheduled-jobs', job.id, {
        status: 'failed',
        failedAt: new Date().toISOString(),
        error: error.message
      }).catch(() => {})
    }
  })

  logger.info('Redis job worker started', {
    concurrency: Number(process.env.WORKER_CONCURRENCY || 5)
  })

  return async () => {
    await Promise.allSettled([
      worker.close(),
      queue.close()
    ])
  }
}
