import { FormEvent, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { KeyRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Page from '../components/Page';
import { api, errMsg } from '../api/client';
import { requestGeeTest } from '../api/geetest';
import { clearAuthenticated } from '../api/authSession';
import { useAuth } from '../store/auth';
import { validNewPassword } from '../utils/password';
import { useCountdown } from '../hooks/useCountdown';

function RecoverySendButton({
  retryAt,
  busy,
  onClick,
}: {
  retryAt: number;
  busy: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const seconds = useCountdown(retryAt || null);
  return (
    <button
      type="button"
      className="btn btn-ghost recovery-send"
      disabled={busy || seconds > 0}
      onClick={onClick}
    >
      {seconds > 0 ? t('settings.sendVerificationCooldown', { seconds }) : t('settings.sendVerification')}
    </button>
  );
}

export default function PasswordReset() {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [retryAt, setRetryAt] = useState(0);
  const [sent, setSent] = useState(false);
  // null while the form is shown; '' when the server did not name the recovered account.
  const [recovered, setRecovered] = useState<string | null>(null);
  const [error, setError] = useState('');

  const validEmail = () => email.trim().length <= 320 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError('');
    try { await action(); }
    catch (err) {
      setError(err instanceof Error && err.message.startsWith('GEETEST_') ? t('errors.GEETEST_FAILED') : errMsg(err));
    } finally { inFlight.current = false; setBusy(false); }
  };
  const send = () => {
    if (retryAt > Date.now()) return;
    if (!validEmail()) { setError(t('auth.emailInvalid')); return; }
    void run(async () => {
      const challenge = await requestGeeTest();
      if (challenge.enabled && !challenge.proof) return;
      const response = await api.post('/auth/password/request', { email: email.trim(), ...(challenge.proof ?? {}) });
      setRetryAt(Date.now() + (response.data.retryAfterSeconds || 30) * 1000);
      setSent(true);
    });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!validEmail()) { setError(t('auth.emailInvalid')); return; }
    if (!/^\d{6}$/.test(code)) { setError(t('recovery.codeFormat')); return; }
    if (!validNewPassword(password)) { setError(t('auth.passwordLength')); return; }
    if (password !== confirmation) { setError(t('auth.mismatch')); return; }
    void run(async () => {
      const response = await api.post('/auth/password/reset', { email: email.trim(), code, password });
      clearAuthenticated(); useAuth.getState().setUser(null);
      const { closeSocket } = await import('../api/socket');
      closeSocket();
      setPassword(''); setConfirmation(''); setCode('');
      setRecovered(typeof response.data?.username === 'string' ? response.data.username : '');
    });
  };

  return <Page title={t('recovery.title')} icon={<KeyRound size={17} />}>
    <div className="card auth-card recovery-card">
      {recovered !== null ? <>
        <p role="status" className="recovery-done">
          {recovered ? t('recovery.success', { username: recovered }) : t('recovery.successGeneric')}
        </p>
        <Link className="btn" to="/login">{t('recovery.back')}</Link>
      </> : <>
        <p className="muted recovery-intro">{t('recovery.description')}</p>
        <form className="form recovery-form" onSubmit={submit} noValidate aria-busy={busy}>
          <label className="auth-field">{t('recovery.email')}
            <input className="input" type="email" autoComplete="email" maxLength={320} value={email} disabled={busy}
              onChange={(e) => { setEmail(e.target.value); setSent(false); setCode(''); }} />
          </label>
          <div className="auth-field">
            <label htmlFor="recovery-code">{t('settings.emailCode')}</label>
            <div className="recovery-code-row">
              <input id="recovery-code" className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                value={code} disabled={busy} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
              <RecoverySendButton retryAt={retryAt} busy={busy} onClick={send} />
            </div>
            {sent && <p role="status" className="recovery-hint">{t('recovery.sent')}</p>}
          </div>
          <div className="auth-password-fields">
            <label className="auth-field">{t('recovery.newPassword')}
              <input className="input" type="password" autoComplete="new-password" maxLength={128} value={password}
                disabled={busy} onChange={(e) => setPassword(e.target.value)} />
            </label>
            <label className="auth-field">{t('auth.confirmPassword')}
              <input className="input" type="password" autoComplete="new-password" maxLength={128} value={confirmation}
                disabled={busy} onChange={(e) => setConfirmation(e.target.value)} />
            </label>
          </div>
          {error && <p role="alert" className="auth-field-error">{error}</p>}
          <button type="submit" className="btn" disabled={busy}>{busy ? t('common.loading') : t('recovery.submit')}</button>
        </form>
        <Link className="auth-text-link recovery-back" to="/login">{t('recovery.back')}</Link>
      </>}
    </div>
  </Page>;
}
