import { MessageFlags } from 'discord.js'
import { discordClient } from '../../../discord/index.js'
import logger from '../../utils/logger.js'
import { getAdminFirestore } from '../../utils/firebase/admin.js'
import { parseCustomId } from './tokens.js'
import { consultationPaymentService } from '../consultation/payment.js'
import { withdrawalService } from '../consultation/withdrawal.js'
import { doctorService } from '../doctor/index.js'
import { pharmacyService } from '../pharmacy/index.js'
import { initializeFirebaseAdmin } from '../../utils/firebase/admin.js'
import { getAuth } from 'firebase-admin/auth'
import { sendEmail } from '../emailService.js'
import { v4 as uuidv4 } from 'uuid'

type DoctorOnboardingMessage = {
  email?: string
  fullName?: string
  password?: string
}

type PharmacyOnboardingMessage = DoctorOnboardingMessage & {
  pharmacyName?: string
  licenseNumber?: string
  phoneNumber?: string
  address?: string
  location?: string
}

const extractEmail = (text: string): string | null => {
  const match = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)
  return match ? match[0] : null
}

const extractField = (text: string, key: string): string | null => {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`${escapedKey}\\s*[:=]\\s*("([^"]+)"|'([^']+)'|([^,\n]+))`, 'i')
  const m = text.match(re)
  if (!m) return null
  return (m[2] || m[3] || m[4] || '').trim()
}

const splitMessageParts = (content: string): string[] =>
  content.split(/[,\n]/).map(p => p.trim()).filter(Boolean)

const parseDoctorOnboardingMessage = (content: string): DoctorOnboardingMessage => {
  const email = extractEmail(content) || extractField(content, 'email') || undefined
  const fullName = extractField(content, 'fullname') || extractField(content, 'fullName') || extractField(content, 'name') || undefined
  const password = extractField(content, 'password') || undefined

  if (!fullName || !password) {
    const parts = splitMessageParts(content)
    if (parts.length >= 3) {
      const pEmail = email || parts.find(p => /@/.test(p))
      const idxEmail = parts.findIndex(p => p === pEmail)
      const pFullName = idxEmail >= 0 ? parts[idxEmail + 1] : undefined
      const pPassword = idxEmail >= 0 ? parts[idxEmail + 2] : undefined
      return { email: pEmail || email, fullName: pFullName || fullName, password: pPassword || password }
    }
  }

  return { email, fullName, password }
}

const parsePharmacyOnboardingMessage = (content: string): PharmacyOnboardingMessage => {
  const parsed = parseDoctorOnboardingMessage(content)
  const pharmacyName = extractField(content, 'pharmacyName') || extractField(content, 'pharmacy') || undefined
  const licenseNumber = extractField(content, 'licenseNumber') || extractField(content, 'license') || undefined
  const phoneNumber = extractField(content, 'phoneNumber') || extractField(content, 'phone') || undefined
  const address = extractField(content, 'address') || undefined
  const location = extractField(content, 'location') || undefined

  if (!pharmacyName || !licenseNumber || !phoneNumber) {
    const parts = splitMessageParts(content)
    const pEmail = parsed.email || parts.find(p => /@/.test(p))
    const idxEmail = parts.findIndex(p => p === pEmail)

    if (idxEmail >= 0 && parts.length >= idxEmail + 6) {
      return {
        email: pEmail || parsed.email,
        fullName: parsed.fullName || parts[idxEmail + 1],
        password: parsed.password || parts[idxEmail + 2],
        pharmacyName: pharmacyName || parts[idxEmail + 3],
        licenseNumber: licenseNumber || parts[idxEmail + 4],
        phoneNumber: phoneNumber || parts[idxEmail + 5],
        address: address || parts[idxEmail + 6],
        location: location || parts[idxEmail + 7]
      }
    }
  }

  return {
    ...parsed,
    pharmacyName,
    licenseNumber,
    phoneNumber,
    address,
    location
  }
}

export function registerApprovalButtonsHandler() {
  const safeRespond = async (
    interaction: any,
    content: string
  ) => {
    try {
      if (!interaction.deferred && !interaction.replied) {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral })
      } else {
        await interaction.editReply({ content })
      }
    } catch (err) {
      logger.error('Discord response failure', { error: (err as Error).message })
    }
  }

  discordClient.on('interactionCreate', async (interaction: any) => {
    try {
      if (!interaction.isButton()) return

      const { action, tokenId } = parseCustomId(interaction.customId)
      if (!['approve', 'reject'].includes(action)) return

      await interaction.deferReply({ ephemeral: true })

      if (!tokenId) {
        return safeRespond(interaction, 'Unknown interaction: missing token id.')
      }

      const adminDb = getAdminFirestore()
      const tokenSnap = await adminDb.collection('discord-approval-tokens').doc(tokenId).get()
      if (!tokenSnap.exists) {
        return safeRespond(interaction, 'Unknown interaction: token not found.')
      }

      const tokenData = tokenSnap.data() || {}
      const tokenKind = tokenData.kind || 'CONSULTATION_PAYOUT'

      if (tokenKind === 'CONSULTATION_PAYOUT') {
        const p = tokenData?.payload || {}
        if (action === 'approve') {
          await consultationPaymentService.approveInitializedPaymentToDoctorWallet(
            p.consultationId,
            p.doctorId,
            p.patientId,
            p.walletTransactionId
          )
          await adminDb.collection('discord-approval-tokens').doc(tokenId).update({ status: 'APPROVED', processedAt: new Date().toISOString() })
          return safeRespond(interaction, 'Consultation payout approved.')
        } else {
          await consultationPaymentService.rejectInitializedPaymentToDoctorWallet(
            p.consultationId,
            p.doctorId,
            p.patientId,
            p.walletTransactionId,
            'Rejected via Discord'
          )
          await adminDb.collection('discord-approval-tokens').doc(tokenId).update({ status: 'REJECTED', processedAt: new Date().toISOString() })
          return safeRespond(interaction, 'Consultation payout rejected.')
        }
      }

      if (tokenKind === 'WITHDRAWAL') {
        const wid = tokenData?.payload?.withdrawalId
        if (action === 'approve') {
          const result = await withdrawalService.approveWithdrawal(wid, { approvedBy: interaction?.user?.id })
          await adminDb.collection('discord-approval-tokens').doc(tokenId).update({ status: 'APPROVED', processedAt: new Date().toISOString() })
          return safeRespond(interaction, result.message || 'Withdrawal approved.')
        } else {
          const result = await withdrawalService.rejectWithdrawal(wid, { rejectedBy: interaction?.user?.id, reason: 'Rejected via Discord' })
          await adminDb.collection('discord-approval-tokens').doc(tokenId).update({ status: 'REJECTED', processedAt: new Date().toISOString() })
          return safeRespond(interaction, result.message || 'Withdrawal rejected.')
        }
      }

      if (tokenKind === 'DOCTOR_APPLICATION') {
        const doctorId = tokenData?.payload?.doctorId
        const adminKey = process.env.ADMIN_API_KEY
        const backendUrl = process.env.BACKEND_API_URL || 'http://localhost:4000'

        if (!doctorId) {
          return safeRespond(interaction, 'Unknown interaction: missing doctor id.')
        }
        if (!adminKey) {
          return safeRespond(interaction, 'ADMIN_API_KEY not configured in environment.')
        }

        const endpoint = action === 'approve' ? 'approve' : 'reject'

        try {
          const response = await fetch(
            `${backendUrl}/v1/api/doctors/admin/${doctorId}/${endpoint}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-admin-key': adminKey
              },
              body: JSON.stringify({
                reason: 'Rejected via Discord',
                reviewedBy: interaction?.user?.id
              })
            }
          )

          const result = await response.json()

          if (result.success) {
            await adminDb
              .collection('discord-approval-tokens')
              .doc(tokenId)
              .update({
                status: action === 'approve' ? 'APPROVED' : 'REJECTED',
                processedAt: new Date().toISOString(),
                processedBy: interaction?.user?.id
              })
            return safeRespond(
              interaction,
              action === 'approve'
                ? 'Doctor application approved. 🎉'
                : 'Doctor application rejected.'
            )
          }

          return safeRespond(
            interaction,
            `Failed: ${result.message || 'Unknown error'}`
          )
        } catch (err: any) {
          logger.error('Failed to process doctor application action', {
            error: err?.message || err
          })
          return safeRespond(
            interaction,
            'Failed to process the application. Check server logs.'
          )
        }
      }

      return safeRespond(interaction, 'Unknown token kind.')
    } catch (error) {
      logger.error('Error handling Discord interaction', { error: (error as Error).message })
      try {
        await safeRespond(interaction, 'An error occurred while processing your action.')
      } catch { }
    }
  })

  logger.info('Discord approval button handler registered')
}

export function registerDoctorOnboardingHandler() {
  const CHANNEL_ID = process.env.DISCORD_DOCTOR_ONBOARDING_CHANNEL_ID

  discordClient.on('messageCreate', async message => {
    try {
      if (message.author.bot) return
      // Strict channel gating: only listen in the designated channel
      if (!CHANNEL_ID || message.channelId !== CHANNEL_ID) return

      const rawContent = (message.content || '').trim()

      // Handle invite generation command: e.g. !invite, !invite-doctor, invite doctor, /invite-doctor
      const isInviteCommand =
        rawContent.startsWith('!invite') ||
        rawContent.toLowerCase().startsWith('invite doctor') ||
        rawContent.startsWith('/invite')

      // Handle resend pending notifications command
      const isResendPendingCommand =
        rawContent === '!resend-pending' ||
        rawContent === '!resend-pending-doctors' ||
        rawContent.toLowerCase().startsWith('resend pending')

      // Handle view pending doctors command
      const isViewPendingCommand =
        rawContent === '!pending-doctors' ||
        rawContent === '!view-pending' ||
        rawContent.toLowerCase().startsWith('view pending')

      if (isViewPendingCommand) {
        try {
          const adminKey = process.env.ADMIN_API_KEY
          if (!adminKey) {
            await message.reply('ADMIN_API_KEY not configured in environment.')
            return
          }

          const backendUrl = process.env.BACKEND_API_URL || 'http://localhost:4000'
          const response = await fetch(`${backendUrl}/v1/api/doctors/admin/pending-doctors`, {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              'x-admin-key': adminKey
            }
          })

          const result = await response.json()

          if (result.success && result.data && result.data.length > 0) {
            const doctors = result.data
            const notificationStatus = doctors.map((d: any) => {
              const status = d.discordNotificationSent ? '✅ Sent' : '❌ Not sent'
              const sentAt = d.discordNotificationSentAt ? ` (${new Date(d.discordNotificationSentAt).toLocaleDateString()})` : ''
              return `${status}${sentAt}`
            }).join('\n')

            const doctorList = doctors.map((d: any, i: number) => {
              return `${i + 1}. **${d.fullName}** (${d.email})\n   MDCN: ${d.mdcnRegistrationNumber || '—'}\n   Applied: ${new Date(d.createdAt).toLocaleDateString()}`
            }).join('\n\n')

            await message.reply(
              `📋 **Pending Doctor Applications (${doctors.length})**\n\n${doctorList}\n\n**Notification Status:**\n${notificationStatus}`
            )
          } else if (result.success && (!result.data || result.data.length === 0)) {
            await message.reply('✅ No pending doctor applications found.')
          } else {
            await message.reply(`❌ Failed to fetch pending doctors: ${result.message || 'Unknown error'}`)
          }
        } catch (err: any) {
          logger.error('Failed to fetch pending doctors', { error: err?.message || err })
          await message.reply('❌ Failed to fetch pending doctors. Check server logs.')
        }
        return
      }

      if (isResendPendingCommand) {
        try {
          const adminKey = process.env.ADMIN_API_KEY
          if (!adminKey) {
            await message.reply('ADMIN_API_KEY not configured in environment.')
            return
          }

          const backendUrl = process.env.BACKEND_API_URL || 'http://localhost:4000'
          const response = await fetch(`${backendUrl}/v1/api/doctors/admin/resend-pending-notifications`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-admin-key': adminKey
            }
          })

          const result = await response.json()

          if (result.success) {
            const { total, success, failure } = result.data || {}
            await message.reply(
              `✅ Resent ${success}/${total} pending doctor notification(s).${failure > 0 ? ` ${failure} failed.` : ''}`
            )
          } else {
            await message.reply(`❌ Failed to resend notifications: ${result.message || 'Unknown error'}`)
          }
        } catch (err: any) {
          logger.error('Failed to resend pending doctor notifications', { error: err?.message || err })
          await message.reply('❌ Failed to resend notifications. Check server logs.')
        }
        return
      }

      if (isInviteCommand) {
        const email = extractEmail(rawContent) || extractField(rawContent, 'email') || null
        const tokenId = uuidv4()
        const now = new Date()
        const expiresAt = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString() // 14 days expiry

        const adminDb = getAdminFirestore()
        await adminDb.collection('doctor-invites').doc(tokenId).set({
          id: tokenId,
          email: email ? email.toLowerCase().trim() : null,
          status: 'PENDING',
          createdBy: message.author.id,
          createdByName: message.author.username || message.author.tag,
          createdAt: now.toISOString(),
          expiresAt
        })

        const frontendBaseUrl = (process.env.FRONTEND_BASE_URL || 'https://doxahealth.ng').replace(/\/$/, '')
        const inviteUrl = `${frontendBaseUrl}/become-a-doctor?token=${tokenId}`

        await message.reply({
          content: [
            `🩺 **Doctor Invite Link Generated!**`,
            email ? `👤 **Pre-filled Email:** \`${email.toLowerCase().trim()}\`` : `👤 **Pre-filled Email:** *(None - doctor will enter their own)*`,
            `🔗 **Invite URL:** ${inviteUrl}`,
            `⏱️ **Expires:** in 14 days`,
            `\n*Share this link with the doctor to complete their registration & onboarding.*`
          ].join('\n')
        })
        return
      }

      const { email, fullName, password } = parseDoctorOnboardingMessage(message.content || '')
      if (!email || !password) {
        await message.reply(
          'Format error: To generate an invite link, type `!invite-doctor email=doctor@example.com` or simply `!invite-doctor`.\nTo directly create an account, provide email and password. Example: `email=user@example.com fullname="Jane Doe" password=Secr3t!`'
        )
        return
      }

      const name = (fullName || 'Doctor').trim()
      const result = await doctorService.onboardDoctor({ email, password, fullName: name })

      if (result.success) {
        // Generate reset link and send onboarding email
        try {
          initializeFirebaseAdmin()
          const auth = getAuth()
          const targetEmail = result.data?.email || email

          let resetLink: string
          const continueUrlEnv = process.env.FRONTEND_BASE_URL
          try {
            if (continueUrlEnv) {
              let continueUrl = continueUrlEnv
              try {
                const u = new URL(continueUrlEnv)
                u.searchParams.set('email', targetEmail)
                continueUrl = u.toString()
              } catch (e) {
                logger.warn('FRONTEND_BASE_URL invalid; using as-is', { FRONTEND_BASE_URL: continueUrlEnv })
              }
              resetLink = await auth.generatePasswordResetLink(targetEmail, { url: continueUrl })
            } else {
              resetLink = await auth.generatePasswordResetLink(targetEmail)
            }
          } catch (err: any) {
            if (err?.errorInfo?.code === 'auth/unauthorized-continue-uri') {
              resetLink = await auth.generatePasswordResetLink(targetEmail)
            } else {
              throw err
            }
          }

          await sendEmail(
            targetEmail,
            'Welcome to Doxa Healthcare — Doctor Onboarding',
            'onboarded-doctor',
            {
              fullName: name,
              resetLink
            },
            'doctor'
          )
        } catch (emailErr: any) {
          logger.error('Discord onboarding: Failed to send email', { error: emailErr?.message || String(emailErr) })
        }

        await message.reply(`Onboarded ✅ — ${name} (${email.replace(/(.{2}).*(@.*)/, '$1***$2')}). A password reset email has been sent.`)
      } else {
        const msg = result.message || result.error || 'Failed to onboard doctor'
        await message.reply(`Onboard failed ❌ — ${msg}`)
      }
    } catch (err: any) {
      logger.error('registerDoctorOnboardingHandler: Failed handling message', { error: err?.message || String(err) })
      try {
        await message.reply('Internal error while onboarding doctor.')
      } catch { }
    }
  })

  logger.info('Discord doctor onboarding handler registered')
}

export function registerPharmacyOnboardingHandler() {
  const CHANNEL_ID = process.env.DISCORD_PHARMACY_ONBOARDING_CHANNEL_ID

  discordClient.on('messageCreate', async message => {
    try {
      if (message.author.bot) return
      if (message.channelId !== CHANNEL_ID) return

      const {
        email,
        fullName,
        password,
        pharmacyName,
        licenseNumber,
        phoneNumber,
        address,
        location
      } = parsePharmacyOnboardingMessage(message.content || '')

      if (!email || !password || !fullName || !pharmacyName || !licenseNumber || !phoneNumber) {
        await message.reply(
          'Format error: please include email, fullName, password, pharmacyName, licenseNumber, and phoneNumber. Example: email=pharmacy@example.com fullName="Jane Doe" password=Secr3t! pharmacyName="Doxa Pharmacy" licenseNumber=PCN-123 phoneNumber=08012345678 address="12 Road" location=Lagos'
        )
        return
      }

      const result = await pharmacyService.onboardPharmacy({
        email,
        password,
        fullName,
        pharmacyName,
        licenseNumber,
        phoneNumber,
        address,
        location
      })

      if (result.success) {
        await message.reply(
          `Onboarded ✅ — ${pharmacyName} (${email.replace(/(.{2}).*(@.*)/, '$1***$2')}). A password reset email has been sent.`
        )
      } else {
        const msg = result.message || result.error || 'Failed to onboard pharmacy'
        await message.reply(`Onboard failed ❌ — ${msg}`)
      }
    } catch (err: any) {
      logger.error('registerPharmacyOnboardingHandler: Failed handling message', { error: err?.message || String(err) })
      try {
        await message.reply('Internal error while onboarding pharmacy.')
      } catch { }
    }
  })

  logger.info('Discord pharmacy onboarding handler registered', {
    channelId: CHANNEL_ID || null
  })
}
