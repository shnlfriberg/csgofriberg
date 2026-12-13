import { useEffect } from 'react';
import { Link, useRouteError } from 'react-router-dom';
import { AlertTriangle, Home, RotateCcw } from 'lucide-react';
import Page from './Page';
import { useTranslation } from 'react-i18next';
import { isChunkLoadError, tryRecoverFromChunkError } from '../utils/chunkRecovery';

/** 路由级错误兜底:任何页面渲染异常都落到这里,而不是整页空白 */
export default function RouteError() {
  const { t } = useTranslation();
  const error = useRouteError();
  const chunkError = isChunkLoadError(error);

  useEffect(() => {
    if (chunkError) {
      tryRecoverFromChunkError();
      return;
    }
    if (error) {
      console.error('[RouteError]', error);
    }
  }, [chunkError, error]);

  const title = chunkError ? t('resourceUpdate.title') : t('errorPage.title');
  const message = chunkError ? t('resourceUpdate.message') : t('errorPage.message');
  const reloadLabel = chunkError ? t('resourceUpdate.refresh') : t('errorPage.reload');

  return (
    <Page title={title} icon={<AlertTriangle size={17} />}>
      <div className="game-empty">
        <AlertTriangle size={32} strokeWidth={1.5} />
        <p className="game-empty-title">{title}</p>
        <p>{message}</p>
        <div className="game-empty-actions">
          <button className="btn" type="button" onClick={() => window.location.reload()}>
            <RotateCcw size={15} />
            {reloadLabel}
          </button>
          <Link to="/" className="btn btn-ghost">
            <Home size={15} />
            {t('common.home')}
          </Link>
        </div>
      </div>
    </Page>
  );
}
