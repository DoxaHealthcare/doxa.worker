import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type TextChannel
} from 'discord.js'
import { discordClient } from '../../../discord/index.js'
import logger from '../../utils/logger.js'
import { getAdminFirestore } from '../../utils/firebase/admin.js'
import { createApprovalToken, buildCustomId } from './tokens.js'
import type {
  ApprovalPayload,
  ApprovalTokenData,
  DoctorApplicationPayload,
  WithdrawalApprovalPayload,
  ContactUsPayload
} from './types.js'

export async function sendApprovalPrompt (
  channelId: string,
  content: string,
  payload: ApprovalPayload
) {
  const adminDb = getAdminFirestore()

  const tokenData: ApprovalTokenData = {
    kind: 'CONSULTATION_PAYOUT',
    payload,
    status: 'PENDING',
    createdAt: new Date().toISOString()
  }
  const tokenId = await createApprovalToken(tokenData)

  const embed = new EmbedBuilder()
    .setTitle('Consultation Payout Approval')
    .setDescription(content)
    .addFields([
      { name: 'Consultation ID', value: payload.consultationId, inline: true },
      { name: 'Doctor ID', value: payload.doctorId, inline: true },
      ...(payload.amount != null
        ? [{ name: 'Amount', value: `${payload.amount}`, inline: true }]
        : [])
    ])
    .setTimestamp(new Date())

  const approveId = buildCustomId('approve', tokenId)
  const rejectId = buildCustomId('reject', tokenId)
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(approveId)
      .setLabel('Approve')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(rejectId)
      .setLabel('Reject')
      .setStyle(ButtonStyle.Danger)
  )

  const channel = discordClient.channels.cache.get(channelId)

  if (!channel || !channel.isTextBased())
    throw new Error(`Discord channel not found: ${channelId}`)

  const message = await (channel as TextChannel).send({
    embeds: [embed],
    flags: MessageFlags.SuppressNotifications
  })
  await message.edit({ components: [row] })

  await adminDb
    .collection('discord-approval-tokens')
    .doc(tokenId)
    .update({ channelId, messageId: message.id })
  logger.info('Sent consultation payout approval prompt', {
    tokenId,
    channelId,
    messageId: message.id
  })

  return { tokenId, messageId: message.id }
}

export async function sendWithdrawalApprovalPrompt (
  channelId: string,
  content: string,
  payload: WithdrawalApprovalPayload
) {
  const adminDb = getAdminFirestore()

  const tokenData: ApprovalTokenData = {
    kind: 'WITHDRAWAL',
    payload,
    status: 'PENDING',
    createdAt: new Date().toISOString()
  }
  const wallet = await adminDb
    .collection('wallets')
    .doc(payload.doctorId)
    .get()
  if (!wallet.exists)
    throw new Error(`Wallet not found: ${payload.doctorId}`)
  

  const tokenId = await createApprovalToken(tokenData)

  const embed = new EmbedBuilder()
    .setTitle('Withdrawal Approval')
    .setDescription(content)
    .addFields([
      { name: 'Withdrawal ID', value: payload.withdrawalId, inline: true },
      { name: 'Doctor ID', value: payload.doctorId, inline: true },
      ...(payload.amount != null
        ? [{ name: 'Amount', value: `${payload.amount}`, inline: true }]
        : []),
      ...(wallet.data()?.balance != null
        ? [{ name: 'Wallet', value: `${wallet.data()?.balance}`, inline: true }]
        : []),
      ...(payload.bankName
        ? [{ name: 'Bank', value: payload.bankName, inline: true }]
        : []),
      ...(payload.accountName
        ? [{ name: 'Account Name', value: payload.accountName, inline: true }]
        : []),
      ...(payload.accountNumber
        ? [
            {
              name: 'Account Number',
              value: payload.accountNumber,
              inline: true
            }
          ]
        : [])
    ])
    .setTimestamp(new Date())

  const approveId = buildCustomId('approve', tokenId)
  const rejectId = buildCustomId('reject', tokenId)
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(approveId)
      .setLabel('Approve')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(rejectId)
      .setLabel('Reject')
      .setStyle(ButtonStyle.Danger)
  )

  const channel = discordClient.channels.cache.get(channelId)

  if (!channel || !channel.isTextBased())
    throw new Error(`Discord channel not found: ${channelId}`)

  const message = await (channel as any).send({
    embeds: [embed],
    flags: MessageFlags.SuppressNotifications
  })
  await message.edit({ components: [row] })

  await adminDb
    .collection('discord-approval-tokens')
    .doc(tokenId)
    .update({ channelId, messageId: message.id })
  logger.info('Sent withdrawal approval prompt', {
    tokenId,
    channelId,
    messageId: message.id
  })

  return { tokenId, messageId: message.id }
}

export async function sendDoctorApplicationPrompt (
  payload: DoctorApplicationPayload
) {
  const adminDb = getAdminFirestore()

  const tokenData: ApprovalTokenData = {
    kind: 'DOCTOR_APPLICATION',
    payload,
    status: 'PENDING',
    createdAt: new Date().toISOString()
  }
  const tokenId = await createApprovalToken(tokenData)

  const embed = new EmbedBuilder()
    .setTitle('🩺 New Doctor Application')
    .setColor(0x008080)
    .setDescription(
      payload.heading || 'A new self-serve doctor has applied to join Doxa.'
    )
    .addFields([
      { name: '👤 Full Name', value: payload.fullName || '—', inline: true },
      { name: '📧 Email', value: payload.email || '—', inline: true },
      { name: '📞 Phone', value: payload.phoneNumber || '—', inline: true },
      { name: '🚻 Gender', value: payload.gender || '—', inline: true },
      { name: '🎂 Date of Birth', value: payload.dateofbirth || '—', inline: true },
      { name: '📜 MDCN Number', value: payload.mdcnRegistrationNumber || '—', inline: true },
      { name: '🩺 Specialty', value: payload.specialty || 'General Practitioner', inline: true },
      { name: '⏳ Experience', value: payload.experience || '—', inline: true },
      { name: '🏥 Affiliated Hospital', value: payload.affiliatedHospital || '—', inline: true },
      {
        name: '💰 Consultation Fee',
        value: payload.consultationFee ? `₦${Number(payload.consultationFee).toLocaleString()}` : '—',
        inline: true
      },
      { name: '⏱️ Session Duration', value: payload.sessionDuration || '—', inline: true },
      { name: '📅 Available Days', value: payload.availableDaysSummary || '—', inline: true },
      ...(payload.aboutMe
        ? [{ name: '📝 About Doctor', value: payload.aboutMe.length > 500 ? `${payload.aboutMe.slice(0, 497)}...` : payload.aboutMe, inline: false }]
        : []),
      ...(payload.appliedAt
        ? [{ name: '📅 Applied At', value: payload.appliedAt, inline: true }]
        : []),
      { name: '🆔 Doctor ID', value: `\`${payload.doctorId}\``, inline: false }
    ])
    .setTimestamp(new Date())

  if (payload.profileImage && (payload.profileImage.startsWith('http://') || payload.profileImage.startsWith('https://'))) {
    embed.setThumbnail(payload.profileImage)
  }

  const approveId = buildCustomId('approve', tokenId)
  const rejectId = buildCustomId('reject', tokenId)
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(approveId)
      .setLabel('Approve')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(rejectId)
      .setLabel('Reject')
      .setStyle(ButtonStyle.Danger)
  )

  const channelId = process.env.DISCORD_DOCTOR_ONBOARDING_CHANNEL_ID?.trim()
  if (!channelId)
    throw new Error('DISCORD_DOCTOR_ONBOARDING_CHANNEL_ID not configured')

  const channel = discordClient.channels.cache.get(channelId)

  if (!channel || !channel.isTextBased())
    throw new Error(`Discord channel not found: ${channelId}`)

  const message = await (channel as TextChannel).send({
    embeds: [embed],
    flags: MessageFlags.SuppressNotifications
  })
  await message.edit({ components: [row] })

  await adminDb
    .collection('discord-approval-tokens')
    .doc(tokenId)
    .update({ channelId, messageId: message.id })
  logger.info('Sent doctor application prompt', {
    tokenId,
    channelId,
    messageId: message.id
  })

  return { tokenId, messageId: message.id }
}

export async function sendContactUsNotification(
  channelId: string,
  payload: ContactUsPayload
) {
  const embed = new EmbedBuilder()
    .setTitle('📩 New Contact Us Message')
    .setColor(0x00A896)
    .addFields([
      { name: 'Full Name', value: payload.fullName || 'N/A', inline: true },
      { name: 'Email', value: payload.email || 'N/A', inline: true },
      { name: 'Phone', value: payload.phone || 'N/A', inline: true },
      { name: 'Subject', value: payload.subject || 'N/A', inline: false },
      { name: 'Message', value: payload.message || 'N/A', inline: false }
    ])
    .setTimestamp(new Date())

  let channel = discordClient.channels.cache.get(channelId)
  if (!channel) {
    channel = (await discordClient.channels.fetch(channelId).catch(() => null)) ?? undefined
  }

  if (!channel || !channel.isTextBased()) {
    throw new Error(`Discord channel not found or not text-capable: ${channelId}`)
  }

  const message = await (channel as TextChannel).send({
    embeds: [embed]
  })

  logger.info('Sent contact us notification to Discord', {
    channelId,
    messageId: message.id
  })

  return { messageId: message.id }
}

