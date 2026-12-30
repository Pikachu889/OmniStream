const nodemailer = require('nodemailer');

class MailConfigurationError extends Error {
  constructor(message, missingEnvVars) {
    super(message);
    this.name = 'MailConfigurationError';
    this.code = 'MAIL_CONFIG_MISSING';
    this.statusCode = 503;
    this.missingEnvVars = missingEnvVars;
  }
}

function parseSmtpConfig(env = process.env) {
  const host = String(env.SMTP_HOST || '').trim();
  const port = Number(env.SMTP_PORT);
  const secure = String(env.SMTP_SECURE || '').toLowerCase() === 'true';
  const user = String(env.SMTP_USER || '').trim();
  const pass = String(env.SMTP_PASS || '');
  const from = String(env.SMTP_FROM || '').trim();
  const missingEnvVars = [];
  if (!host) missingEnvVars.push('SMTP_HOST');
  if (!Number.isInteger(port) || port < 1 || port > 65535) missingEnvVars.push('SMTP_PORT');
  if (!user) missingEnvVars.push('SMTP_USER');
  if (!pass.trim()) missingEnvVars.push('SMTP_PASS');
  if (!from) missingEnvVars.push('SMTP_FROM');
  if (missingEnvVars.length) {
    throw new MailConfigurationError(
      'Email delivery is not configured. Contact support or try again later.',
      missingEnvVars
    );
  }
  return { host, port, secure, auth: { user, pass }, from };
}

function parseResendConfig(env = process.env) {
  const apiKey = String(env.RESEND_API_KEY || '').trim();
  const from = String(env.RESEND_FROM || '').trim();
  const missingEnvVars = [];
  if (!apiKey) missingEnvVars.push('RESEND_API_KEY');
  if (!from) missingEnvVars.push('RESEND_FROM');
  if (missingEnvVars.length) {
    throw new MailConfigurationError(
      'Resend email delivery is not configured. Contact support or try again later.',
      missingEnvVars
    );
  }
  return { apiKey, from };
}

function createMailer({
  env = process.env,
  transportFactory = nodemailer.createTransport,
  fetchImpl = global.fetch,
  logger = console,
} = {}) {
  let transport;
  function getTransport(config) {
    if (!transport) {
      transport = transportFactory({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: config.auth,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 12000,
      });
    }
    return transport;
  }

  function assertEmailDeliveryConfigured() {
    const hasResendApiConfig = Boolean(
      String(env.RESEND_API_KEY || '').trim() || String(env.RESEND_FROM || '').trim()
    );
    const isResendSmtpConfig = String(env.SMTP_HOST || '').trim().toLowerCase() === 'smtp.resend.com'
      && String(env.SMTP_USER || '').trim().toLowerCase() === 'resend';
    if (hasResendApiConfig || isResendSmtpConfig) {
      parseResendConfig({
        RESEND_API_KEY: env.RESEND_API_KEY || (isResendSmtpConfig ? env.SMTP_PASS : ''),
        RESEND_FROM: env.RESEND_FROM || (isResendSmtpConfig ? env.SMTP_FROM : ''),
      });
    } else {
      parseSmtpConfig(env);
    }
    return true;
  }

  async function sendOtp({ to, code, purpose }) {
    const isLogin = purpose === 'login';
    const subject = isLogin ? 'Your OmniStream sign-in code' : 'Your OmniStream verification code';
    const description = isLogin ? 'sign-in' : 'registration';
    const text = `Your OmniStream ${description} code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`;
    const html = `<p>Your OmniStream ${description} code is:</p><p style="font-size:24px;font-weight:700;letter-spacing:0.2em">${String(code).replace(/[^0-9]/g, '')}</p><p>It expires in 10 minutes. If you did not request this, you can ignore this email.</p>`;
    return sendEmail({ to, subject, text, html, purpose });
  }

  async function sendEmail({ to, subject, text, html, purpose }) {
    const hasResendApiConfig = Boolean(
      String(env.RESEND_API_KEY || '').trim() || String(env.RESEND_FROM || '').trim()
    );
    const isResendSmtpConfig = String(env.SMTP_HOST || '').trim().toLowerCase() === 'smtp.resend.com'
      && String(env.SMTP_USER || '').trim().toLowerCase() === 'resend';
    const useResendApi = hasResendApiConfig || isResendSmtpConfig;
    const provider = useResendApi ? 'resend_api' : 'smtp';
    let config;
    try {
      if (useResendApi) {
        config = parseResendConfig({
          RESEND_API_KEY: env.RESEND_API_KEY || (isResendSmtpConfig ? env.SMTP_PASS : ''),
          RESEND_FROM: env.RESEND_FROM || (isResendSmtpConfig ? env.SMTP_FROM : ''),
        });
        const response = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ from: config.from, to: [to], subject, text, html }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          const error = new Error('Resend rejected the email request');
          error.code = `RESEND_HTTP_${response.status}`;
          error.responseCode = response.status;
          throw error;
        }
      } else {
        config = parseSmtpConfig(env);
        await getTransport(config).sendMail({
          from: config.from,
          to,
          subject,
          text,
          html,
        });
      }
    } catch (cause) {
      const causeCode = cause?.code || cause?.cause?.code;
      const diagnostic = {
        purpose,
        provider,
        code: /^[A-Z0-9_-]{1,40}$/i.test(String(causeCode || ''))
          ? causeCode
          : cause?.name === 'MailConfigurationError' ? cause.code : 'MAIL_DELIVERY_FAILED',
        ...(Number.isInteger(cause?.responseCode) ? { response_code: cause.responseCode } : {}),
        ...(typeof cause?.command === 'string' && /^[A-Z _-]{1,40}$/i.test(cause.command)
          ? { command: cause.command }
          : {}),
        ...(Array.isArray(cause?.missingEnvVars) ? { missing_env: cause.missingEnvVars } : {}),
        ...(config && provider === 'smtp' ? {
          smtp_host: config.host,
          smtp_port: config.port,
          smtp_secure: config.secure,
        } : {}),
      };
      logger.warn('[mail-delivery-error]', JSON.stringify(diagnostic));
      if (cause?.name === 'MailConfigurationError') throw cause;
      const error = new Error('Email code could not be sent. Please retry later.');
      error.name = 'MailDeliveryError';
      error.code = 'MAIL_DELIVERY_FAILED';
      error.statusCode = 503;
      throw error;
    }
  }

  async function sendPasswordReset({ to, resetUrl }) {
    const safeUrl = String(resetUrl || '');
    const escapedUrl = safeUrl.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return sendEmail({
      to,
      purpose: 'password_reset',
      subject: 'Reset your OmniStream password',
      text: `Use this link to reset your OmniStream password. It expires in 30 minutes: ${safeUrl}\n\nIf you did not request this, you can ignore this email.`,
      html: `<p>Use this link to reset your OmniStream password. It expires in 30 minutes:</p><p><a href="${escapedUrl}">Reset password</a></p><p>If you did not request this, you can ignore this email.</p>`,
    });
  }

  async function sendEmailChangeOtp({ to, code }) {
    const safeCode = String(code).replace(/[^0-9]/g, '');
    return sendEmail({
      to,
      purpose: 'email_change',
      subject: 'Confirm your new OmniStream email address',
      text: `Your OmniStream email change verification code is ${safeCode}. It expires in 10 minutes. If you did not request this, you can ignore this email.`,
      html: `<p>Your OmniStream email change verification code is:</p><p style="font-size:24px;font-weight:700;letter-spacing:0.2em">${safeCode}</p><p>It expires in 10 minutes. If you did not request this, you can ignore this email.</p>`,
    });
  }

  return {
    sendRegistrationOtp: ({ to, code }) => sendOtp({ to, code, purpose: 'registration' }),
    sendLoginOtp: ({ to, code }) => sendOtp({ to, code, purpose: 'login' }),
    sendEmailChangeOtp,
    sendPasswordReset,
    assertEmailDeliveryConfigured,
  };
}

const defaultMailer = createMailer();

module.exports = {
  MailConfigurationError,
  parseSmtpConfig,
  parseResendConfig,
  createMailer,
  sendRegistrationOtp: defaultMailer.sendRegistrationOtp,
  sendLoginOtp: defaultMailer.sendLoginOtp,
  sendEmailChangeOtp: defaultMailer.sendEmailChangeOtp,
  sendPasswordReset: defaultMailer.sendPasswordReset,
  assertEmailDeliveryConfigured: defaultMailer.assertEmailDeliveryConfigured,
};
