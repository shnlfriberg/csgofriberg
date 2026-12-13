import nodemailer from 'nodemailer';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config';
import { initRedis, redis, redisKey } from '../../src/redis';
import {
  buildSmtpTransportOptions,
  buildVerificationEmail,
  claimEmailVerificationCooldown,
  EmailVerificationCooldownError,
  sendEmail,
} from '../../src/services/emailVerification';

describe('email verification cooldown', () => {
  const userId = 2_000_000_000 + Math.floor(Math.random() * 100_000_000);
  const key = redisKey(`email-verification-cooldown:${userId}`);

  beforeAll(async () => {
    await initRedis();
  });

  afterEach(async () => {
    await redis()?.del(key);
  });

  it('allows one request per user every 30 seconds', async () => {
    const before = Date.now();
    const retryAt = await claimEmailVerificationCooldown(userId);

    expect(retryAt).toBeGreaterThanOrEqual(before + 29_000);
    expect(retryAt).toBeLessThanOrEqual(before + 31_000);
    await expect(claimEmailVerificationCooldown(userId)).rejects.toMatchObject({
      message: 'EMAIL_VERIFICATION_COOLDOWN',
      retryAt,
    } satisfies Partial<EmailVerificationCooldownError>);
  });
});

describe('verification email template', () => {
  it('keeps the body generic while including the code and safety guidance', () => {
    const body = buildVerificationEmail({
      code: '123456',
      ttlSeconds: 1_800,
    });

    expect(body).toContain('您好：');
    expect(body).not.toContain('alice');
    expect(body).not.toContain('@example.com');
    expect(body).toContain('123456');
    expect(body).toContain('验证码有效期：30 分钟');
    expect(body).not.toContain('http');
    expect(body).toContain('如果您没有进行此操作，请忽略本邮件。');
  });
});

describe('nodemailer SMTP transport', () => {
  const originalEmailConfig = { ...config.email };

  afterEach(() => {
    Object.assign(config.email, originalEmailConfig);
    vi.restoreAllMocks();
  });

  it('rejects when SMTP host or sender address is unconfigured', async () => {
    config.email.host = '';
    config.email.from = '';
    await expect(sendEmail('user@example.com', 'Subject', 'Body')).rejects.toThrow('EMAIL_NOT_CONFIGURED');
  });

  it('builds strict timeout and TLS transport options matching config.email', () => {
    config.email.host = 'smtp.example.com';
    config.email.port = 587;
    config.email.secure = false;
    config.email.startTls = true;
    config.email.username = 'mailer';
    config.email.password = 'secret';

    expect(buildSmtpTransportOptions()).toEqual({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
      name: 'csgofriberg',
      auth: { user: 'mailer', pass: 'secret' },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 15_000,
      tls: { servername: 'smtp.example.com' },
    });

    config.email.secure = true;
    config.email.username = '';
    const secureOpts = buildSmtpTransportOptions();
    expect(secureOpts.secure).toBe(true);
    expect(secureOpts.requireTLS).toBe(false);
    expect(secureOpts.ignoreTLS).toBe(false);
    expect(secureOpts.auth).toBeUndefined();
  });

  it('sends via nodemailer and always closes the transporter on success and timeout failure', async () => {
    config.email.host = 'smtp.example.com';
    config.email.port = 587;
    config.email.secure = false;
    config.email.startTls = true;
    config.email.from = 'noreply@example.com';

    const sendMail = vi.fn().mockResolvedValue({ messageId: '<ok@smtp.example.com>' });
    const close = vi.fn();
    const createTransportSpy = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail,
      close,
    } as any);

    await sendEmail('player@example.com', '验证码', '您的验证码是 123456');
    expect(createTransportSpy).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.example.com',
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 15_000,
    }));
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: 'noreply@example.com',
      to: 'player@example.com',
      subject: '验证码',
      text: '您的验证码是 123456',
    }));
    expect(close).toHaveBeenCalledTimes(1);

    sendMail.mockRejectedValueOnce(new Error('Connection timeout'));
    await expect(sendEmail('player@example.com', '验证码', 'Body')).rejects.toThrow('Connection timeout');
    expect(close).toHaveBeenCalledTimes(2);
  });
});
