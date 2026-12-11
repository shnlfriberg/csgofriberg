import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { playerPhotoUrl, searchPlayerList, type GamePlayer } from '../api/playerList';

export default function PlayerPicker({ people, rosterVersion, busy, onPick }: {
  people: GamePlayer[];
  rosterVersion: string;
  busy: boolean;
  onPick: (id: number) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const matches = useMemo(
    () => searchPlayerList(people, query, { limit: 16, ignoreSeparators: true }),
    [people, query],
  );
  const selected = matches[active];
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active, query]);

  return (
    <div className="grid-picker">
      <div className="grid-search-field">
        <Search size={19} aria-hidden="true" />
        <input type="search" role="combobox" aria-label={t('grid.pick')}
          aria-controls={listId} aria-expanded={matches.length > 0} aria-autocomplete="list"
          aria-activedescendant={selected ? listId + '-' + selected.id : undefined}
          placeholder={t('grid.pick')} autoComplete="off" autoCapitalize="none" spellCheck={false}
          value={query} onChange={(event) => { setQuery(event.target.value); setActive(0); }}
          onKeyDown={(event) => {
            if (busy || !matches.length || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const step = event.key === 'ArrowDown' ? 1 : -1;
              setActive((active + step + matches.length) % matches.length);
            } else if (event.key === 'Enter' && selected && !event.repeat) {
              event.preventDefault();
              onPick(selected.id);
            }
          }}
        />
      </div>
      <div className="grid-candidates" id={listId} role="listbox" aria-label={t('grid.pick')} ref={list}>
        {matches.map((person, index) => (
          <button type="button" role="option" aria-selected={index === active} tabIndex={-1}
            id={listId + '-' + person.id} key={person.id} disabled={busy} className="btn"
            onMouseDown={(event) => event.preventDefault()} onClick={() => onPick(person.id)}>
            {person.hasPhoto && <img alt="" src={playerPhotoUrl(person.id, rosterVersion)} />}
            {person.nickname}
          </button>
        ))}
      </div>
      <p className="muted grid-picker-note" role="status">
        {t(!query.trim() ? 'grid.searchHint' : matches.length ? 'grid.pickHint' : 'grid.none')}
      </p>
    </div>
  );
}
