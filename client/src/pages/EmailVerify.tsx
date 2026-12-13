import { useEffect, useState } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { MailCheck } from 'lucide-react';
import Page from '../components/Page';
import { api } from '../api/client';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../store/auth';

type AuthUser = Parameters<ReturnType<typeof useAuth.getState>['setUser']>[0];
interface VerifyResult {
  ok: boolean;
  user?: AuthUser;
}

const MAX_CACHED_VERIFICATIONS = 16;
const verifyRequests = new Map<string, Promise<VerifyResult>>();

function redeemTokenOnce(token: string): Promise<VerifyResult> {
  const existing = verifyRequests.get(token);
  if (existing) return existing;

  const task: Promise<VerifyResult> = api
    .get('/auth/email/verify', { params: { token } })
    .then(async (response): Promise<VerifyResult> => {
      if (!response.data?.ok) return { ok: false };
      const current = await api.get('/auth/me').catch(() => null);
      return { ok: true, user: current?.data?.user ?? undefined };
    })
    .catch((): VerifyResult => ({ ok: false }));

  if (verifyRequests.size >= MAX_CACHED_VERIFICATIONS) {
    const oldest = verifyRequests.keys().next().value;
    if (oldest !== undefined) verifyRequests.delete(oldest);
  }
  verifyRequests.set(token, task);
  return task;
}

export default function EmailVerify() {
  const { t } = useTranslation();
  const setUser = useAuth((auth) => auth.setUser);
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const [state, setState] = useState<'loading' | 'success' | 'error'>('loading');

  useEffect(() => {
    let alive = true;
    setState('loading');
    void redeemTokenOnce(token).then((result) => {
      if (!alive) return;
      if (!result.ok) {
        setState('error');
        return;
      }
      setState('success');
      if (result.user) setUser(result.user);
    });
    return () => {
      alive = false;
    };
  }, [token, setUser]);

  return <Page title={t('emailVerify.title')} icon={<MailCheck size={17} />}>
    <div className="card auth-card" style={{ textAlign: 'center' }}>
      <p>{state === 'loading' ? t('emailVerify.loading') : state === 'success' ? t('emailVerify.success') : t('emailVerify.error')}</p>
      <Link className="btn btn-ghost" to="/">{t('emailVerify.home')}</Link>
    </div>
  </Page>;
}
