const test = require('node:test');
const assert = require('node:assert/strict');
const { createMailer, parseSmtpConfig } = require('../../src/backend/services/mailer');

const smtpEnv = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: '465',
  SMTP_SECURE: 'true',
  SMTP_USER: 'smtp-user',
  SMTP_PASS: 'smtp-secret',
  SMTP_FROM: 'OmniStream <no-reply@example.test>',
};

test('SMTP configuration errors identify missing variable names without values', () => {
  assert.throws(
    () => parseSmtpConfig({ SMTP_PASS: 'must-not-appear' }),
    (error) => {
      assert.equal(error.code, 'MAIL_CONFIG_MISSING');
      assert.deepEqual(error.missingEnvVars, [
        'SMTP_HOST',
        'SMTP_PORT',
        'SMTP_USER',
        'SMTP_FROM',
      ]);
      assert.doesNotMatch(error.message, /must-not-appear/);
      return true;
    }
  );
});

test('SMTP failures are logged with safe diagnostics and hidden from email responses', async () => {
  const logs = [];
  const mailer = createMailer({
    env: smtpEnv,
    logger: { warn: (...args) => logs.push(args) },
    transportFactory: () => ({
      sendMail: async () => {
        const error = new Error('Rejected private@example.test using smtp-secret');
        error.code = 'EAUTH';
        error.responseCode = 535;
        error.command = 'AUTH PLAIN';
        throw error;
      },
    }),
  });

  await assert.rejects(
    mailer.sendRegistrationOtp({ to: 'private@example.test', code: '123456' }),
    { name: 'MailDeliveryError', code: 'MAIL_DELIVERY_FAILED', statusCode: 503 }
  );

  const diagnostic = JSON.stringify(logs);
  assert.match(diagnostic, /mail-delivery-error/);
  assert.match(diagnostic, /EAUTH/);
  assert.match(diagnostic, /535/);
  assert.doesNotMatch(diagnostic, /private@example\.test|123456|smtp-secret|Rejected/);
});

test('Resend API sends over HTTPS when its configuration is present', async () => {
  const requests = [];
  const mailer = createMailer({
    env: {
      RESEND_API_KEY: 're_test_secret',
      RESEND_FROM: 'OmniStream <no-reply@example.test>',
    },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, status: 200 };
    },
    transportFactory: () => {
      throw new Error('SMTP should not be used when Resend API configuration is present');
    },
    logger: { warn: () => {} },
  });

  await mailer.sendLoginOtp({ to: 'listener@example.test', code: '654321' });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.resend.com/emails');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer re_test_secret');
  const payload = JSON.parse(requests[0].options.body);
  assert.deepEqual(payload.to, ['listener@example.test']);
  assert.equal(payload.from, 'OmniStream <no-reply@example.test>');
  assert.equal(payload.subject, 'Your OmniStream sign-in code');
  assert.match(payload.text, /654321/);
});

test('Resend SMTP variables are reused through HTTPS for Render Free compatibility', async () => {
  const requests = [];
  const mailer = createMailer({
    env: {
      SMTP_HOST: 'smtp.resend.com',
      SMTP_PORT: '465',
      SMTP_SECURE: 'true',
      SMTP_USER: 'resend',
      SMTP_PASS: 're_existing_resend_api_key',
      SMTP_FROM: 'OmniStream <no-reply@example.test>',
    },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, status: 200 };
    },
    transportFactory: () => {
      throw new Error('Blocked SMTP must not be used for Resend configuration');
    },
    logger: { warn: () => {} },
  });

  await mailer.sendRegistrationOtp({ to: 'listener@example.test', code: '246810' });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.headers.Authorization, 'Bearer re_existing_resend_api_key');
  const payload = JSON.parse(requests[0].options.body);
  assert.equal(payload.from, 'OmniStream <no-reply@example.test>');
  assert.deepEqual(payload.to, ['listener@example.test']);
});

test('Resend API failures log provider status without exposing secrets or recipients', async () => {
  const logs = [];
  const apiKey = 're_very_secret_key';
  const recipient = 'private@example.test';
  const mailer = createMailer({
    env: {
      RESEND_API_KEY: apiKey,
      RESEND_FROM: 'OmniStream <no-reply@example.test>',
    },
    fetchImpl: async () => ({ ok: false, status: 403 }),
    logger: { warn: (...args) => logs.push(args) },
  });

  await assert.rejects(
    mailer.sendRegistrationOtp({ to: recipient, code: '987654' }),
    { name: 'MailDeliveryError', code: 'MAIL_DELIVERY_FAILED', statusCode: 503 }
  );

  const diagnostic = JSON.stringify(logs);
  assert.match(diagnostic, /resend_api/);
  assert.match(diagnostic, /RESEND_HTTP_403/);
  assert.match(diagnostic, /403/);
  assert.doesNotMatch(diagnostic, /re_very_secret_key|private@example\.test|987654/);
});

test('password reset email failures never log the recipient, reset URL, or token', async () => {
  const logs = [];
  const recipient = 'private@example.test';
  const resetToken = 'a'.repeat(64);
  const resetUrl = `https://omni-stream.live/#password_reset=${resetToken}`;
  const mailer = createMailer({
    env: { RESEND_API_KEY: 're_test_secret', RESEND_FROM: 'OmniStream <no-reply@example.test>' },
    fetchImpl: async () => {
      throw new Error(`${recipient} ${resetUrl}`);
    },
    logger: { warn: (...args) => logs.push(args) },
  });

  await assert.rejects(
    mailer.sendPasswordReset({ to: recipient, resetUrl }),
    { name: 'MailDeliveryError', code: 'MAIL_DELIVERY_FAILED', statusCode: 503 }
  );
  const diagnostic = JSON.stringify(logs);
  assert.match(diagnostic, /password_reset/);
  assert.doesNotMatch(diagnostic, /private@example\.test|password_reset=|a{64}|omni-stream\.live/);
});
