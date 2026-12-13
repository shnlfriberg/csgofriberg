import { lazy, Suspense, useCallback, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FriendLink } from '../config/friendLinks';

const loadFriendLinksDialog = () => import('./HomeFriendLinksDialog');
const LazyFriendLinksDialog = lazy(loadFriendLinksDialog);

export default function HomeFriendLinks({ links }: { links?: readonly FriendLink[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const preload = useCallback(() => {
    void loadFriendLinksDialog();
  }, []);

  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-accent"
        onMouseEnter={preload}
        onFocus={preload}
        onPointerDown={preload}
        onClick={() => setOpen(true)}
        data-umami-event="home-friend-links-open"
      >
        <Link2 size={17} />
        {t('home.friendLinks')}
      </button>
      {open && (
        <Suspense fallback={null}>
          <LazyFriendLinksDialog links={links} onClose={close} returnFocusRef={triggerRef} />
        </Suspense>
      )}
    </>
  );
}
