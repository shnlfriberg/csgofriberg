import { Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import PlayerCombobox from '../components/PlayerCombobox';
import type { GamePlayer } from '../api/playerList';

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
      inputWrapperClassName="grid-search-field"
      inputPrefix={<Search size={19} aria-hidden="true" />}
      listClassName="grid-candidates"
      optionClassName="btn"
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
      renderFooter={({ query, matches }) => (
        <p className="muted grid-picker-note" role="status">
          {t(!query.trim() ? 'grid.searchHint' : matches.length ? 'grid.pickHint' : 'grid.none')}
        </p>
      )}
    />
  );
}
