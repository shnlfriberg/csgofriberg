import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  ExternalLink,
  CalendarDays,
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
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { modeLabel, read, write, type Card, type Game } from './types';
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
}: {
  game: Game;
  identity: string;
  busy: boolean;
  onSubmit?: (order: string[], requestId: string) => Promise<void>;
  draft?: { order: string[]; change: (order: string[]) => void };
}) {
  const { t, i18n } = useTranslation();
  const key = ['timeline:draft', identity, game.gameId, game.release, game.rule].join(':');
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
  const drag = useRef<{ id: string; y: number; frame: number; pointerId: number } | null>(null);
  const pending = useRef<{ order: string; id: string } | null>(null);
  const writable = game.status === 'playing' && !!onSubmit && !busy;
  const result = game.result;
  const shown = result ? (correct ? result.correct : result.order) : (game.submittedOrder ?? order);
  const cards = new Map(game.cards.map((c) => [c.key, c]));
  const label = (c: Card) => (i18n.language === 'zh' ? c.cn : c.en);
  const stop = () => {
    if (drag.current) cancelAnimationFrame(drag.current.frame);
    drag.current = null;
  };
  useEffect(() => stop, []);
  useEffect(() => {
    if (draft) return;
    if (game.status === 'playing') write(key, JSON.stringify(order));
    else write(key, null);
  }, [key, order, game.status, draft]);
  function move(id: string, to: number) {
    const old = currentOrder.current;
    const from = old.indexOf(id);
    if (!writable || to < 0 || to >= old.length || from === to || from < 0) return;
    const next = old.slice();
    next.splice(from, 1);
    next.splice(to, 0, id);
    currentOrder.current = next;
    if (draft) draft.change(next);
    else setOrder(next);
    announce(t('timeline.moved', { n: to + 1 }));
  }
  function frame() {
    const d = drag.current;
    if (!d || !list.current) return;
    const edge = 65;
    const viewport = list.current.closest('.page-scroll');
    const bounds = viewport?.getBoundingClientRect();
    const scroll = viewport ?? window;
    if (d.y < (bounds?.top ?? 0) + edge) scroll.scrollBy(0, -12);
    else if (d.y > (bounds?.bottom ?? window.innerHeight) - edge) scroll.scrollBy(0, 12);
    const items = Array.from(list.current.children);
    const target = items.findIndex((el) => {
      const b = el.getBoundingClientRect();
      return d.y >= b.top && d.y <= b.bottom;
    });
    if (target >= 0 && items[target].getAttribute('data-key') !== d.id) move(d.id, target);
    d.frame = requestAnimationFrame(frame);
  }
  async function submit() {
    if (!onSubmit || !writable) return;
    const signature = order.join(',');
    if (pending.current?.order !== signature)
      pending.current = { order: signature, id: crypto.randomUUID() };
    await onSubmit(order, pending.current.id);
  }
  return (
    <section className="ts-board">
      {result && (
        <header className="ts-result">
          <strong>
            {result.score} / {game.cards.length}
          </strong>
          <span>{t('timeline.positions')}</span>
          {result.autoSubmitted && <p>{t('timeline.autoSubmitted')}</p>}
          <p>
            {t('timeline.pairs')} · {result.pairs} / {result.totalPairs}
          </p>
          {result.mistake && (
            <p>
              {t('timeline.mistake', {
                a: label(cards.get(result.mistake.first)!),
                b: label(cards.get(result.mistake.second)!),
                days: result.mistake.days,
              })}
            </p>
          )}
          <button className="btn" onClick={() => setCorrect(!correct)} aria-pressed={correct}>
            {t(correct ? 'timeline.yours' : 'timeline.answer')}
          </button>
        </header>
      )}
      <p className="muted">
        {i18n.language === 'ja' && t('timeline.english') + ' · '}
        {t(modeLabel(game.mode, game.rule))} · {t('timeline.gap', { gap: game.gap, size: game.cards.length })}
      </p>
      {game.status === 'sealed' && <p role="status">{t('timeline.sealed')}</p>}
      <label>
        <input type="checkbox" checked={bilingual} onChange={(e) => setBilingual(e.target.checked)} />{' '}
        {t('timeline.language')}
      </label>
      <ol
        className="ts-cards"
        ref={list}
        onPointerMove={(e) => {
          if (drag.current && e.pointerId === drag.current.pointerId) drag.current.y = e.clientY;
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        onLostPointerCapture={stop}
      >
        {shown.map((id, i) => {
          const c = cards.get(id)!;
          const Icon = categoryIcons[c.category as keyof typeof categoryIcons] ?? CalendarDays;
          return (
            <li
              key={id}
              data-key={id}
              className={result && result.correct[i] === id ? 'ts-correct' : ''}
              onKeyDown={(e) => {
                if (writable && e.altKey && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
                  e.preventDefault();
                  move(id, i + (e.key === 'ArrowUp' ? -1 : 1));
                }
              }}
            >
              <b className="ts-number">{String(i + 1).padStart(2, '0')}</b>
              <div className="ts-copy">
                <small>
                  {c.image ? (
                    <img width={36} height={36} loading="lazy" alt="" src={c.image} />
                  ) : (
                    <Icon size={14} aria-hidden="true" />
                  )}{' '}
                  {t('timeline.' + c.category)}
                  {result && c.importance && ' · ' + t('timeline.importance_' + c.importance)}
                </small>
                <strong>{label(c)}</strong>
                {bilingual && (
                  <span lang={i18n.language === 'zh' ? 'en' : 'zh'}>
                    {i18n.language === 'zh' ? c.en : c.cn}
                  </span>
                )}
                {result && (
                  <>
                    <span>
                      <CalendarDays size={14} /> {t('timeline.date_' + c.kind)} · {c.date}
                    </span>
                    {!correct && result.correct[i] !== id && (
                      <small>{t('timeline.reviewPosition', { n: result.correct.indexOf(id) + 1 })}</small>
                    )}
                    {c.url && (
                      <a href={c.url} target="_blank" rel="noopener noreferrer">
                        {t('timeline.source')} <ExternalLink size={13} />
                      </a>
                    )}
                  </>
                )}
              </div>
              {writable && (
                <div className="ts-moves">
                  <button
                    type="button"
                    aria-label={t('timeline.up') + ' ' + label(c)}
                    aria-disabled={i === 0}
                    onClick={() => move(id, i - 1)}
                  >
                    <ArrowUp />
                  </button>
                  <button
                    type="button"
                    className="ts-handle"
                    aria-label={t('timeline.drag') + ' ' + label(c)}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      stop();
                      list.current?.setPointerCapture(e.pointerId);
                      drag.current = {
                        id,
                        pointerId: e.pointerId,
                        y: e.clientY,
                        frame: requestAnimationFrame(frame),
                      };
                    }}
                  >
                    <GripVertical />
                  </button>
                  <button
                    type="button"
                    aria-label={t('timeline.down') + ' ' + label(c)}
                    aria-disabled={i === order.length - 1}
                    onClick={() => move(id, i + 1)}
                  >
                    <ArrowDown />
                  </button>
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
          <small>{t('timeline.guide')}</small>
          <button className="btn primary" disabled={busy} onClick={() => void submit()}>
            {t('timeline.submit')}
          </button>
        </div>
      )}
    </section>
  );
}
