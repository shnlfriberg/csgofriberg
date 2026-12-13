import { useTranslation } from 'react-i18next';
import PlayerCombobox from '../../../client/src/components/PlayerCombobox';
import type { GamePlayer } from '../../../client/src/api/playerList';

export default function PlayerPicker({ people, rosterVersion, busy, onPick }: {
  people: GamePlayer[];
  rosterVersion: string;
  busy: boolean;
  onPick: (id: number) => void;
}) {
  const { t } = useTranslation();

  return (
    <PlayerCombobox
      className="grid-picker"
      inputType="search"
      ariaLabel={t('grid.pick')}
      listAriaLabel={t('grid.pick')}
      placeholder={t('grid.pick')}
      players={people}
      maxResults={16}
      ignoreSeparators
      showPhoto
      photoRosterVersion={rosterVersion}
      busy={busy}
      loop
      onSelect={(person) => onPick(person.id)}
      inputSuffix={({ activeOption, selectActive }) => (
        <button
          type="button"
          className="btn"
          disabled={busy || !activeOption}
          onMouseDown={(event) => event.preventDefault()}
          onClick={selectActive}
        >
          {t('guess.submit')}
        </button>
      )}
      renderFooter={({ query, matches }) => (
        <p className="muted grid-picker-note" role="status">
          {t(!query.trim() ? 'grid.searchHint' : matches.length ? 'grid.pickHint' : 'grid.none')}
        </p>
      )}
    />
  );
}
