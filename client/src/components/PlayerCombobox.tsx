import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { playerPhotoUrl, searchPlayerList, type GamePlayer } from '../api/playerList';

export interface PlayerComboboxItem extends GamePlayer {
  aliases?: readonly string[];
}

export interface PlayerComboboxProps<T extends PlayerComboboxItem = PlayerComboboxItem> {
  players: readonly T[];
  onSelect: (player: T) => void;
  /** Controlled query value; omit for uncontrolled mode. */
  query?: string;
  onQueryChange?: (query: string) => void;
  /** Optional custom predicate; defaults to nickname fuzzy search + alias substring match. */
  filter?: (player: T, query: string) => boolean;
  /** Maximum displayed results. Default: 12. */
  maxResults?: number;
  /** Ignore spaces/separators in default nickname search. Default: true. */
  ignoreSeparators?: boolean;
  /** Render `/api/players/:playerId/photo` for players with `hasPhoto`. Default: false. */
  showPhoto?: boolean;
  /** Optional gridRoster query version passed to `/api/players/:playerId/photo`. */
  photoRosterVersion?: string;
  /** Custom option body renderer. */
  renderOption?: (player: T, state: { active: boolean; index: number }) => ReactNode;
  /** Displayed when query is non-empty, not disabled, and no matches exist (ignored if `renderFooter` is given). */
  emptyLabel?: ReactNode;
  /** Custom status/footer renderer receiving current query, matches and active index. */
  renderFooter?: (state: { query: string; matches: T[]; activeIndex: number }) => ReactNode;
  /** Leading element inside the input wrapper (e.g. a search icon). */
  inputPrefix?: ReactNode;
  /** Trailing element inside the input wrapper (e.g. a submit button). */
  inputSuffix?: ReactNode | ((state: { activeOption: T | undefined; selectActive: () => void }) => ReactNode);
  placeholder?: string;
  disabled?: boolean;
  /** Prevents submitting/clicking options while keeping the input focusable. */
  busy?: boolean;
  autoFocus?: boolean;
  inputType?: 'text' | 'search';
  inputId?: string;
  listId?: string;
  optionIdPrefix?: string;
  ariaLabel?: string;
  listAriaLabel?: string;
  className?: string;
  inputWrapperClassName?: string;
  inputClassName?: string;
  listClassName?: string;
  optionClassName?: string;
  /** Wrap around on ArrowUp/ArrowDown instead of clamping. Default: true. */
  loop?: boolean;
  /** Optional ref forwarded to the underlying `<input>`. */
  inputRef?: Ref<HTMLInputElement>;
}

function normalizeAlias(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase('en-US');
}

function defaultSearch<T extends PlayerComboboxItem>(
  players: readonly T[],
  query: string,
  maxResults: number,
  ignoreSeparators: boolean,
): T[] {
  const normalized = normalizeAlias(query);
  if (!normalized) return [];
  const primary = searchPlayerList(players as T[], query, { limit: maxResults, ignoreSeparators });
  if (primary.length >= maxResults) return primary;
  const seen = new Set(primary.map((player) => player.id));
  const extra: T[] = [];
  for (const player of players) {
    if (seen.has(player.id) || !player.aliases?.length) continue;
    if (player.aliases.some((alias) => normalizeAlias(alias).includes(normalized))) {
      seen.add(player.id);
      extra.push(player);
      if (primary.length + extra.length >= maxResults) break;
    }
  }
  return extra.length ? [...primary, ...extra] : primary;
}

export default function PlayerCombobox<T extends PlayerComboboxItem = PlayerComboboxItem>({
  players,
  onSelect,
  query: controlledQuery,
  onQueryChange,
  filter,
  maxResults = 12,
  ignoreSeparators = true,
  showPhoto = false,
  photoRosterVersion,
  renderOption,
  emptyLabel,
  renderFooter,
  inputPrefix,
  inputSuffix,
  placeholder,
  disabled = false,
  busy = false,
  autoFocus = false,
  inputType = 'text',
  inputId,
  listId: providedListId,
  optionIdPrefix,
  ariaLabel,
  listAriaLabel,
  className,
  inputWrapperClassName,
  inputClassName,
  listClassName,
  optionClassName,
  loop = true,
  inputRef,
}: PlayerComboboxProps<T>) {
  const generatedListId = useId();
  const listId = providedListId ?? generatedListId;
  const optionPrefix = optionIdPrefix ?? `${listId}-`;

  const [uncontrolledQuery, setUncontrolledQuery] = useState('');
  const isControlled = controlledQuery !== undefined;
  const query = isControlled ? controlledQuery : uncontrolledQuery;

  const [activeIndex, setActiveIndex] = useState(0);
  const composingRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);

  const setQuery = (next: string) => {
    if (!isControlled) setUncontrolledQuery(next);
    onQueryChange?.(next);
    setActiveIndex(0);
  };

  const matches = useMemo(() => {
    if (!query.trim()) return [] as T[];
    if (filter) {
      return players.filter((player) => filter(player, query)).slice(0, maxResults);
    }
    return defaultSearch(players, query, maxResults, ignoreSeparators);
  }, [players, query, filter, maxResults, ignoreSeparators]);

  const safeIndex = matches.length ? Math.min(activeIndex, matches.length - 1) : 0;
  const activeOption = !disabled ? matches[safeIndex] : undefined;

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (disabled || !matches.length) return;
    listRef.current?.children[safeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [safeIndex, query, disabled, matches.length]);

  const selectPlayer = (player: T | undefined) => {
    if (!player || disabled || busy) return;
    onSelect(player);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      return;
    }
    if (event.key === 'Escape') {
      if (query) {
        event.preventDefault();
        setQuery('');
      }
      return;
    }
    if (disabled || !matches.length) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((current) => {
        const base = Math.min(current, matches.length - 1);
        return loop
          ? (base + step + matches.length) % matches.length
          : Math.max(0, Math.min(matches.length - 1, base + step));
      });
    } else if (event.key === 'Tab' && matches.length > 1) {
      event.preventDefault();
      const step = event.shiftKey ? -1 : 1;
      setActiveIndex((current) => {
        const base = Math.min(current, matches.length - 1);
        return (base + step + matches.length) % matches.length;
      });
    } else if (event.key === 'Enter' && !event.repeat && !busy && activeOption) {
      event.preventDefault();
      selectPlayer(activeOption);
    }
  };

  const suffixNode =
    typeof inputSuffix === 'function'
      ? inputSuffix({ activeOption, selectActive: () => selectPlayer(activeOption) })
      : inputSuffix;

  const resolvedInputClassName = inputClassName ?? 'input';
  const resolvedInputWrapperClassName = inputWrapperClassName ?? 'player-combobox-bar';
  const resolvedListClassName = listClassName ?? 'player-combobox-list';
  const resolvedOptionClassName = optionClassName ?? 'player-combobox-option';
  const resolvedRootClassName = ['player-combobox', className].filter(Boolean).join(' ');

  const inputElement = (
    <input
      id={inputId}
      ref={inputRef}
      type={inputType}
      role="combobox"
      className={resolvedInputClassName}
      aria-label={ariaLabel}
      aria-autocomplete="list"
      aria-expanded={!disabled && matches.length > 0}
      aria-controls={listId}
      aria-activedescendant={activeOption ? `${optionPrefix}${activeOption.id}` : undefined}
      disabled={disabled}
      autoFocus={autoFocus}
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      placeholder={placeholder}
      value={query}
      onChange={(event) => setQuery(event.target.value)}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={handleKeyDown}
    />
  );

  return (
    <div className={resolvedRootClassName}>
      <div className={resolvedInputWrapperClassName}>
        {inputPrefix}
        {inputElement}
        {suffixNode}
      </div>
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={listAriaLabel}
        className={resolvedListClassName}
      >
        {!disabled &&
          matches.map((player, index) => {
            const active = index === safeIndex;
            return (
              <button
                key={player.id}
                type="button"
                role="option"
                aria-selected={active}
                tabIndex={-1}
                id={`${optionPrefix}${player.id}`}
                disabled={busy}
                className={resolvedOptionClassName}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectPlayer(player)}
              >
                {renderOption ? (
                  renderOption(player, { active, index })
                ) : (
                  <>
                    {showPhoto && player.hasPhoto && (
                      <img
                        className="player-combobox-photo"
                        alt=""
                        width={32}
                        height={28}
                        loading="lazy"
                        decoding="async"
                        src={playerPhotoUrl(player.id, photoRosterVersion)}
                      />
                    )}
                    <span>{player.nickname}</span>
                  </>
                )}
              </button>
            );
          })}
      </div>
      {renderFooter
        ? renderFooter({ query, matches, activeIndex: safeIndex })
        : emptyLabel && !disabled && query.trim() && !matches.length ? (
            <div role="status">{emptyLabel}</div>
          ) : null}
    </div>
  );
}
