const nodemailer = require('nodemailer');

class MailConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MailConfigurationError';
    this.statusCode = 503;
  }
}

function parseSmtpConfig(env = process.env) {
  const host = String(env.SMTP_HOST || '').trim();
  const port = Number(env.SMTP_PORT);
  const secure = String(env.SMTP_SECURE || '').toLowerCase() === 'true';
  const user = String(env.SMTP_USER || '').trim();
  const pass = String(env.SMTP_PASS || '');
  const from = String(env.SMTP_FROM || '').trim();
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !user || !pass || !from) {
    throw new MailConfigurationError('Email delivery is not configured. Contact support or try again later.');
  }
  return { host, port, secure, auth: { user, pass }, from };
}

function createMailer({ env = process.env, transportFactory = nodemailer.createTransport } = {}) {
  let transport;
  function getTransport() {
    if (!transport) {
      const config = parseSmtpConfig(env);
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

  async function sendOtp({ to, code, purpose }) {
    const config = parseSmtpConfig(env);
    const isLogin = purpose === 'login';
    const subject = isLogin ? 'Your OmniStream sign-in code' : 'Your OmniStream verification code';
    const description = isLogin ? 'sign-in' : 'registration';
    try {
      await getTransport().sendMail({
        from: config.from,
        to,
        subject,
        text: `Your OmniStream ${description} code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`,
        html: `<p>Your OmniStream ${description} code is:</p><p style="font-size:24px;font-weight:700;letter-spacing:0.2em">${String(code).replace(/[^0-9]/g, '')}</p><p>It expires in 10 minutes. If you did not request this, you can ignore this email.</p>`,
      });
    } catch {
      // Do not leak SMTP host responses, credentials, or message content.
      const error = new Error('Email code could not be sent. Please retry later.');
      error.name = 'MailDeliveryError';
      error.statusCode = 503;
      throw error;
    }
  }

  return {
    sendRegistrationOtp: ({ to, code }) => sendOtp({ to, code, purpose: 'registration' }),
    sendLoginOtp: ({ to, code }) => sendOtp({ to, code, purpose: 'login' }),
  };
}

const defaultMailer = createMailer();

module.exports = {
  MailConfigurationError,
  parseSmtpConfig,
  createMailer,
  sendRegistrationOtp: defaultMailer.sendRegistrationOtp,
  sendLoginOtp: defaultMailer.sendLoginOtp,
};
