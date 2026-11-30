const domain = process.env.DOMAIN_NAME || 'doxahealth.ng'

export const EMAIL_FROM = process.env.EMAIL_FROM as string
export const EMAILS_FROM = {
  noreply: EMAIL_FROM || `noreply@${domain}`,
  doctor: 'doctor@doxahealth.ng',
  patient: 'patient@doxahealth.ng',
  welcome: 'welcome@doxahealth.ng',
  pharmacy: 'pharmacy@doxahealth.ng',
  security: 'security@doxahealth.ng',
  messages: 'messages@doxahealth.ng',
  feedback: 'feedback@doxahealth.ng',
  wallet: 'wallet@doxahealth.ng',
  system: 'system@doxahealth.ng',
  onboarding: 'onboarding@doxahealth.ng',
  consultation: 'consultation@doxahealth.ng',
  'consultation-remind': 'consultation-remind@doxahealth.ng',
  consumer: 'consumer@doxahealth.ng',
  support: 'support@doxahealth.ng'
}

export type EmailFrom = keyof typeof EMAILS_FROM
