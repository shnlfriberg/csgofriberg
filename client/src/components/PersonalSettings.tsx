import { Settings, Sparkles, X } from 'lucide-react';
import axios from 'axios';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { getMotionEnabled, setMotionEnabled, subscribeMotion } from '../store/motion';
import ModalPortal from './ModalPortal';
import { useModalA11y } from '../hooks/useModalA11y';
import { useCountdown } from '../hooks/useCountdown';
import { api, errMsg } from '../api/client';
import { useAuth } from '../store/auth';
import { toast } from './Toast';
import { requestGeeTest } from '../api/geetest';

function maskVerifiedEmail(email: string | null | undefined): string {
  if (!email) return '';
  const separator = email.indexOf('@');
  if (separator <= 0) return email;
  return `${email.slice(0, 1)}**${email.slice(separator)}`;
}

function EmailCooldownSubmitButton({
  cooldownUntil,
  disabled,
  onExpired,
}: {
  cooldownUntil: number;
  disabled: boolean;
  onExpired: () => void;
}) {
  const { t } = useTranslation();
  const seconds = useCountdown(cooldownUntil || null);

  useEffect(() => {
    if (cooldownUntil > 0 && seconds <= 0) onExpired();
  }, [cooldownUntil, seconds, onExpired]);

  return (
    <button className="btn btn-sm" type="submit" disabled={disabled || seconds > 0}>
      {seconds > 0
        ? t('settings.sendVerificationCooldown', { seconds })
        : t('settings.sendVerification')}
    </button>
  );
}

interface PersonalSettingsProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export default function PersonalSettings({ open: openProp, onOpenChange }: PersonalSettingsProps = {}) {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const motionEnabled = useSyncExternalStore(subscribeMotion, getMotionEnabled, () => true);
  const user = useAuth((state) => state.user);
  const setUser = useAuth((state) => state.setUser);
  const [email, setEmail] = useState('');
  const [emailLoading, setEmailLoading] = useState(false);
  const [emailCode, setEmailCode] = useState('');
  const [emailCodeLoading, setEmailCodeLoading] = useState(false);
  const [emailCooldownUntil, setEmailCooldownUntil] = useState(0);
  const clearEmailCooldown = useCallback(() => setEmailCooldownUntil(0), []);
  const titleId = useId();
  const emailInputId = useId();
  const emailCodeInputId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const setOpen = useCallback((next: boolean) => {
    if (openProp === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange, openProp]);

  const close = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  useModalA11y({
    open,
    containerRef: dialogRef,
    initialFocusRef: closeRef,
    returnFocusRef: triggerRef,
    onClose: close,
  });

  useEffect(() => {
    if (!open || !user) return;
    let alive = true;
    void api.get('/auth/me').then((response) => {
      if (alive && response.data?.user) setUser(response.data.user);
    }).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open, setUser, user?.id]);

  const applyEmailCooldown = useCallback((data: unknown) => {
    const value = data as { retryAt?: unknown; serverNow?: unknown } | null;
    const retryAt = Number(value?.retryAt);
    const serverNow = Number(value?.serverNow);
    if (!Number.isFinite(retryAt)) return;
    const remaining = Number.isFinite(serverNow)
      ? Math.max(0, retryAt - serverNow)
      : Math.max(0, retryAt - Date.now());
    setEmailCooldownUntil(Date.now() + remaining);
  }, []);
  const emailToVerify = email.trim() || user?.email?.trim() || '';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-ghost btn-sm personal-settings-trigger"
        aria-label={t('settings.title')}
        title={t('settings.title')}
        onClick={() => setOpen(true)}
        data-umami-event="personal-settings-open"
      >
        <Settings size={15} />
        <span className="btn-text">{t('settings.title')}</span>
      </button>
      {open && (
        <ModalPortal>
          <div
            className="confirm-backdrop"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) close();
            }}
          >
            <div
              ref={dialogRef}
              className="confirm-dialog settings-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
            >
              <div className="confirm-icon settings-dialog-icon" aria-hidden="true">
                <Settings size={22} />
              </div>
              <div className="confirm-content">
                <div className="confirm-heading">
                  <h2 id={titleId}>{t('settings.title')}</h2>
                  <button
                    ref={closeRef}
                    className="confirm-close"
                    type="button"
                    aria-label={t('common.close')}
                    onClick={close}
                  >
                    <X size={18} />
                  </button>
                </div>
                <label className="settings-option">
                  <span className="settings-option-label">
                    <Sparkles size={18} aria-hidden="true" />
                    {t('settings.motion')}
                  </span>
                  <input
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    checked={motionEnabled}
                    aria-label={t('settings.motion')}
                    onChange={(event) => setMotionEnabled(event.target.checked)}
                  />
                </label>
                {user && (
                  <>
                  <form className="settings-email" onSubmit={async (event) => {
                    event.preventDefault();
                    if (!emailToVerify || emailCooldownUntil > Date.now()) return;
                    setEmailLoading(true);
                    try {
                      const geeTest = await requestGeeTest();
                      if (geeTest?.enabled && !geeTest.proof) return;
                      const response = await api.post('/auth/email/request', { email: emailToVerify, ...(geeTest?.proof ?? {}) });
                      applyEmailCooldown(response.data);
                      setUser({ ...user, email: emailToVerify.toLowerCase(), emailVerified: false });
                      setEmailCode('');
                      toast.success(t('settings.emailSent'));
                    } catch (error) {
                      if (axios.isAxiosError(error) && error.response?.data?.code === 'EMAIL_VERIFICATION_COOLDOWN') {
                        applyEmailCooldown(error.response.data);
                      }
                      toast.error(error instanceof Error && error.message.startsWith('GEETEST_')
                        ? t('errors.GEETEST_FAILED')
                        : errMsg(error));
                    }
                    finally { setEmailLoading(false); }
                  }}>
                    <label htmlFor={emailInputId} className="settings-option-label">{t('settings.email')}</label>
                    <input id={emailInputId} className="input" type="email" value={user.emailVerified ? maskVerifiedEmail(user.email) : email || user.email || ''} disabled={user.emailVerified} onChange={(event) => setEmail(event.target.value)} placeholder={t('settings.emailPlaceholder')} />
                    <span className="muted">{user.emailVerified ? t('settings.emailLocked') : t('settings.emailUnverified')}</span>
                    <EmailCooldownSubmitButton
                      cooldownUntil={emailCooldownUntil}
                      disabled={user.emailVerified || emailLoading || !emailToVerify}
                      onExpired={clearEmailCooldown}
                    />
                  </form>
                  {!user.emailVerified && user.email && (
                    <form className="settings-email settings-email-code" onSubmit={async (event) => {
                      event.preventDefault();
                      const code = emailCode.trim();
                      if (!/^\d{6}$/.test(code)) return;
                      setEmailCodeLoading(true);
                      try {
                        await api.post('/auth/email/verify-code', { code });
                        const current = await api.get('/auth/me');
                        if (current.data?.user) setUser(current.data.user);
                        setEmailCode('');
                        toast.success(t('settings.emailVerifiedSuccess'));
                      } catch (error) {
                        toast.error(errMsg(error));
                      } finally {
                        setEmailCodeLoading(false);
                      }
                    }}>
                      <label htmlFor={emailCodeInputId} className="settings-option-label">{t('settings.emailCode')}</label>
                      <input
                        id={emailCodeInputId}
                        className="input"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        value={emailCode}
                        onChange={(event) => setEmailCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder={t('settings.emailCodePlaceholder')}
                      />
                      <button className="btn btn-sm" type="submit" disabled={emailCodeLoading || !/^\d{6}$/.test(emailCode)}>
                        {emailCodeLoading ? t('settings.verifyingEmailCode') : t('settings.verifyEmailCode')}
                      </button>
                    </form>
                  )}
                  </>
                )}
              </div>
            </div>
          </div>
        </ModalPortal>
      )}
    </>
  );
}
