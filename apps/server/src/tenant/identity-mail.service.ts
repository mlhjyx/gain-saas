import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import {
  assertSafeMailHost, resolveAndAssertSafeMailHost, retryableMailConnectError,
} from '../outreach/outreach-host-guard.js';
import { APP_CONFIG } from '../shared/config.module.js';
import {
  assertSafeEnvelopeAddress, beginSmtpMessage, buildMimeMessage, openSmtpSession,
  quitSmtpSession, submitSmtpMessage,
} from '../shared/smtp-client.js';

const subjects = {
  'owner-activation': 'GainOS 负责人激活验证码',
  'employee-activation': 'GainOS 员工激活验证码',
  'registration-progress': 'GainOS 申请进度验证码',
  'registration-supplement': 'GainOS 申请补件验证码',
  'employee-reminder': 'GainOS 员工账号激活提醒',
};

type IdentityMessage = { email: string } & (
  | { kind: 'owner-activation' | 'employee-activation'; code: string }
  | { kind: 'registration-progress' | 'registration-supplement'; code: string; reference: string }
  | { kind: 'employee-reminder' }
);

const loopbackHosts = new Map([
  ['127.0.0.1', '127.0.0.1'],
  ['localhost', '127.0.0.1'],
  ['::1', '::1'],
]);
const senderAddress = z.email();
const unavailable = () => new ServiceUnavailableException({ error: { code: 'VERIFICATION_UNAVAILABLE' } });

function messageBody(message: IdentityMessage): string {
  if (message.kind === 'employee-reminder') {
    return '企业管理员已为你开通员工账号。请在 GainOS 登录页选择员工账号激活，使用收到本邮件的邮箱申请验证码。';
  }
  const reference = 'reference' in message ? '受理编号：' + message.reference + '\n' : '';
  return reference + '验证码：' + message.code + '\n验证码有效期为 10 分钟。请勿转发。如非本人操作，请忽略此邮件。';
}

@Injectable()
export class IdentityMailService {
  private readonly logger = new Logger(IdentityMailService.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private settings() {
    const {
      IDENTITY_MAIL_ENABLED: enabled, IDENTITY_MAIL_SMTP_HOST: host, IDENTITY_MAIL_SMTP_PORT: port,
      IDENTITY_MAIL_FROM_ADDRESS: fromAddress, IDENTITY_MAIL_FROM_NAME: fromName,
      IDENTITY_MAIL_SMTP_SECURE: secure, IDENTITY_MAIL_SMTP_STARTTLS: starttls,
      IDENTITY_MAIL_SMTP_USER: user, IDENTITY_MAIL_SMTP_PASSWORD: password,
      IDENTITY_MAIL_ALLOWED_HOSTS: allowedHosts, NODE_ENV,
    } = this.config;
    if (!enabled || !host || !port || !senderAddress.safeParse(fromAddress).success) return null;
    if (!allowedHosts.split(',').some(entry => entry.trim().toLowerCase() === host)) return null;

    const loopback = loopbackHosts.get(host);
    if (loopback && NODE_ENV !== 'development' && NODE_ENV !== 'test') return null;
    if (Boolean(user) !== Boolean(password)) return null;
    if (!loopback && !user) return null;
    if (user && !(secure || starttls)) return null;
    if (!loopback) {
      try {
        assertSafeMailHost(host, port, 'smtp');
      } catch {
        return null;
      }
    }

    return { host, port, secure, starttls, user, password, fromAddress, fromName, loopback, authMode: 'password' as const };
  }

  isAvailable(): boolean {
    return this.settings() !== null;
  }

  async send(message: IdentityMessage): Promise<void> {
    const settings = this.settings();
    if (!settings) throw unavailable();
    try {
      const { host, port, loopback, fromAddress, fromName } = settings;
      const to = assertSafeEnvelopeAddress(message.email, 'RCPT TO');
      const mime = buildMimeMessage({
        fromAddress, fromName, to,
        subject: subjects[message.kind],
        body: messageBody(message),
        messageId: `${randomUUID()}@${fromAddress.split('@')[1]}`,
        date: new Date(),
      });
      // A loopback alias is pinned to a loopback address. Public SMTP connects
      // only to the validated DNS answers and verifies TLS for the configured host.
      const hosts = loopback ? [loopback] : (await resolveAndAssertSafeMailHost(host, port, 'smtp')).addresses;
      const session = await openSmtpSession(settings, hosts, fromAddress, 15_000, true, retryableMailConnectError);
      try {
        await beginSmtpMessage(session, fromAddress, to);
        await submitSmtpMessage(session, mime);
        await quitSmtpSession(session);
      } finally {
        session.close();
      }
      this.logger.log(`Identity mail accepted (${message.kind})`);
    } catch {
      // A relay may echo message content or AUTH data in its response.
      this.logger.warn(`Identity mail failed (${message.kind})`);
      throw unavailable();
    }
  }
}
