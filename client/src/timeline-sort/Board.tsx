import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  ExternalLink,
  CalendarDays,
  Check,
  Trophy,
  Map as MapIcon,
  Users,
  Star,
  ChartColumn,
  Repeat,
  Flag,
  Settings,
  TriangleAlert,
  Medal,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { modeLabel, read, write, timelineDraftKey, type Card, type Game } from './types';
import { usePointerCardDrag } from '../hooks/usePointerCardDrag';
import { getMotionEnabled } from '../store/motion';
import './timeline.css';

const categoryIcons = {
  top20: ChartColumn,
  transfer: Repeat,
  iconic_moment: Star,
  team_event: Users,
  system_change: Settings,
  major_winner: Trophy,
  controversy: TriangleAlert,
  map_pool: MapIcon,
  record: Medal,
  retirement: Flag,
};
export function Board({
  game,
  identity,
  busy,
  onSubmit,
  draft,
  actions,
  children,
}: {
  game: Game;
  identity: string;
  busy: boolean;
  onSubmit?: (order: string[], requestId: string) => Promise<void>;
  draft?: { order: string[]; change: (order: string[]) => void };
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const key = timelineDraftKey(identity, game);
  const [localOrder, setOrder] = useState<string[]>(() => {
    const keys = game.cards.map((c) => c.key);
    if (draft) return keys;
    try {
      const saved = JSON.parse(read(key) ?? 'null');
      if (
        Array.isArray(saved) &&
        saved.length === keys.length &&
        new Set(saved).size === keys.length &&
        saved.every((k) => keys.includes(k))
      )
        return saved;
    } catch {
      /* Ignore an outdated local draft. */
    }
    return keys;
  });
  const order = draft?.order ?? localOrder;
  const currentOrder = useRef(order);
  currentOrder.current = order;
  const [correct, setCorrect] = useState(false),
    [bilingual, setBilingual] = useState(false),
    [announcement, announce] = useState('');
  const list = useRef<HTMLOListElement>(null);
  const beforeMove = useRef<Map<Element, DOMRect> | null>(null);
  const pending = useRef<{ order: string; id: string } | null>(null);
  const editable = game.status === 'playing' && !!onSubmit;
  const writable = editable && !busy;
  const result = game.result;
  const shown = result ? (correct ? result.correct : result.order) : (game.submittedOrder ?? order);
  const cards = new Map(game.cards.map((c) => [c.key, c]));
  const label = (c: Card) => (i18n.language === 'zh' ? c.cn : c.en);
  const mistake = result?.mistake;
  const mistakeDescription = mistake && t('timeline.mistake', {
    a: label(cards.get(mistake.first)!), b: label(cards.get(mistake.second)!), days: mistake.days,
  });
  const drag = usePointerCardDrag<string>(key, writable, {
    previewClass: 'ts-preview', sourceClass: 'ts-dragging', targetClass: 'ts-target',
    scrollEdges: true, dragFromMouseButtons: true, selectOnTouch: () => true,
    zoneAt: (source, x, y) => {
      const hit = document.elementFromPoint(x, y);
      const board = list.current;
      if (!hit || !board?.contains(hit)) return null;
      const rows = Array.from(board.children) as HTMLElement[];
      let row = hit.closest<HTMLElement>('.ts-entry');
      if (!row) {
        // Divide the gap at its midpoint even if one card wraps onto several lines.
        const next = rows.findIndex(item => item.getBoundingClientRect().top > y);
        if (next < 1) return null;
        const middle = (rows[next - 1].getBoundingClientRect().bottom + rows[next].getBoundingClientRect().top) / 2;
        row = rows[y < middle ? next - 1 : next];
      }
      return row === source ? null : { element: row, index: rows.indexOf(row) };
    },
    drop: move,
  });
  useLayoutEffect(() => {
    const positions = beforeMove.current;
    beforeMove.current = null;
    if (!positions) return;
    const animations: Animation[] = [];
    for (const [node, old] of positions) {
      const rect = node.getBoundingClientRect();
      const dx = old.left - rect.left, dy = old.top - rect.top;
      if (dx || dy) animations.push(node.animate([
        { transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' },
      ], { duration: 180, easing: 'cubic-bezier(.2,.75,.25,1)' }));
    }
    return () => animations.forEach(animation => animation.cancel());
  }, [order]);
  useEffect(() => {
    if (draft) return;
    if (game.status === 'playing') write(key, JSON.stringify(order));
    else write(key, null);
  }, [key, order, game.status, draft]);
  function move(id: string, to: number, preview?: DOMRect) {
    const old = currentOrder.current;
    const from = old.indexOf(id);
    if (!writable || to < 0 || to >= old.length || from === to || from < 0) return;
    if (list.current?.animate && getMotionEnabled() && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      beforeMove.current = new Map(Array.from(list.current.children, node =>
        [node, preview && (node as HTMLElement).dataset.key === id ? preview : node.getBoundingClientRect()]));
    }
    const next = old.slice();
    next.splice(from, 1);
    next.splice(to, 0, id);
    currentOrder.current = next;
    if (draft) draft.change(next);
    else setOrder(next);
    announce(t('timeline.moved', { n: to + 1 }));
  }
  async function submit() {
    if (!onSubmit || !writable) return;
    const signature = order.join(',');
    if (pending.current?.order !== signature)
      pending.current = { order: signature, id: crypto.randomUUID() };
    await onSubmit(order, pending.current.id);
  }
  return (
    <section className={'ts-board ts-board-' + game.scene}>
      <div className="ts-board-side">
        <div className="ts-board-info">
          <header className="ts-gamebar">
            <div>
              {game.day && <strong>{game.day}</strong>}
              <p className="muted">
                {i18n.language === 'ja' && t('timeline.english') + ' · '}
                {t(modeLabel(game.mode, game.rule))} · {t('timeline.gap', { gap: game.gap, size: game.cards.length })}
              </p>
            </div>
            {actions && <div className="ts-game-actions">{actions}</div>}
          </header>
          {result && (
            <div className="ts-result">
              <div className="ts-scores">
                <div><strong>{result.score} / {game.cards.length}</strong> {t('timeline.positions')}</div>
                <p>{t('timeline.pairs')} · {result.pairs} / {result.totalPairs}</p>
              </div>
              {result.autoSubmitted && <p>{t('timeline.autoSubmitted')}</p>}
              {mistake && (
                <p>
                  <span className="ts-mistake-full">{mistakeDescription}</span>
                  <span className="ts-mistake-short" title={mistakeDescription || undefined}>
                    {t('timeline.mistakePositions', {
                      a: String(shown.indexOf(mistake.first) + 1).padStart(2, '0'),
                      b: String(shown.indexOf(mistake.second) + 1).padStart(2, '0'),
                      days: mistake.days,
                    })}
                  </span>
                </p>
              )}
              <div className="ts-view-controls">
                <strong>{t(correct ? 'timeline.answer' : 'timeline.yours')}</strong>
                <button className="btn btn-ghost btn-sm" onClick={() => setCorrect(!correct)}>
                  {t(correct ? 'timeline.yours' : 'timeline.answer')}
                </button>
              </div>
            </div>
          )}
          {game.status === 'sealed' && <p role="status">{t('timeline.sealed')}</p>}
          <label>
            <input type="checkbox" checked={bilingual} onChange={(e) => setBilingual(e.target.checked)} />{' '}
            {t('timeline.language')}
          </label>
          {editable && <p className="ts-guide">
            <span className="ts-mouse-guide">{t('timeline.guide')}</span>
            <span className="ts-touch-guide">{t('timeline.touchGuide')}</span>
          </p>}
        </div>
        {children && <div className="ts-board-extra">{children}</div>}
      </div>
      <ol className="ts-cards" ref={list} aria-label={result ? t(correct ? 'timeline.answer' : 'timeline.yours') : undefined}>
        {shown.map((id, i) => {
          const c = cards.get(id)!;
          const rightPosition = result && result.correct.indexOf(id) + 1;
          const misplaced = result && rightPosition !== i + 1;
          const Icon = categoryIcons[c.category as keyof typeof categoryIcons] ?? CalendarDays;
          return (
            <li
              key={id}
              data-key={id}
              className={'ts-entry' + (result ? (misplaced ? ' ts-incorrect' : ' ts-correct') : '')}
              data-draggable={writable || undefined}
              data-selected={drag.touchSelected === id || undefined}
              onDragStart={e => { if (writable) e.preventDefault(); }}
              onPointerDown={e => drag.start(e, id)}
              onKeyDown={(e) => {
                if (writable && e.altKey && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
                  e.preventDefault();
                  move(id, i + (e.key === 'ArrowUp' ? -1 : 1));
                }
              }}
            >
              <b className="ts-number">
                {String(i + 1).padStart(2, '0')}
                {result && (misplaced ? <X size={13} aria-hidden="true" /> : <Check size={13} aria-hidden="true" />)}
              </b>
              <div className="ts-copy">
                <strong>{label(c)}</strong>
                {bilingual && (
                  <span lang={i18n.language === 'zh' ? 'en' : 'zh'}>
                    {i18n.language === 'zh' ? c.en : c.cn}
                  </span>
                )}
                <div className="ts-facts">
                  <small>
                    {c.image ? (
                      <img width={36} height={36} loading="lazy" alt="" src={c.image} />
                    ) : (
                      <Icon size={14} aria-hidden="true" />
                    )}{' '}
                    {t('timeline.' + c.category)}
                    {result && c.importance && ' · ' + t('timeline.importance_' + c.importance)}
                  </small>
                  {result && (
                    <>
                      <span>
                        <CalendarDays size={14} /> {t('timeline.date_' + c.kind)} · {c.date}
                      </span>
                      {misplaced && (
                        <small className="ts-correction">{t('timeline.reviewPosition', { n: rightPosition })}</small>
                      )}
                      {c.url && (
                        <a href={c.url} target="_blank" rel="noopener noreferrer">
                          {t('timeline.source')} <ExternalLink size={13} />
                        </a>
                      )}
                    </>
                  )}
                </div>
              </div>
              {editable && (
                <div className="ts-moves">
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t('timeline.up') + ' ' + label(c)}
                    aria-disabled={i === 0}
                    onClick={() => move(id, i - 1)}
                  >
                    <ArrowUp />
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t('timeline.down') + ' ' + label(c)}
                    aria-disabled={i === order.length - 1}
                    onClick={() => move(id, i + 1)}
                  >
                    <ArrowDown />
                  </button>
                  <GripVertical className="ts-grip" size={16} aria-hidden="true" />
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>
      {game.status === 'playing' && onSubmit && (
        <div className="ts-submit">
          <button className="btn btn-accent" disabled={busy} onClick={() => void submit()}>
            {t('timeline.submit')}
          </button>
        </div>
      )}
    </section>
  );
}
