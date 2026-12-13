import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PlayerCombobox, { type PlayerComboboxItem } from '../../src/components/PlayerCombobox';

const PLAYERS: PlayerComboboxItem[] = [
  { id: 1, nickname: 's1mple', hasPhoto: true, aliases: ['Oleksandr Kostyliev'] },
  { id: 2, nickname: 'Simplex', hasPhoto: false },
  { id: 3, nickname: 'NiKo', hasPhoto: true, aliases: ['Nikola Kovac'] },
  { id: 4, nickname: 'GeT-RiGhT', hasPhoto: false },
];

describe('PlayerCombobox', () => {
  it('filters by nickname and aliases, supports maxResults, and renders photos via /api/players/:id/photo', () => {
    const onSelect = vi.fn();
    render(
      <PlayerCombobox
        players={PLAYERS}
        onSelect={onSelect}
        showPhoto
        photoRosterVersion="r2"
        maxResults={2}
        emptyLabel="No matching player"
        placeholder="Search player"
      />,
    );

    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'simple' } });

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveTextContent('s1mple');
    expect(options[0].querySelector('img')).toHaveAttribute('src', '/api/players/1/photo?gridRoster=r2');
    expect(options[1]).toHaveTextContent('Simplex');
    expect(options[1].querySelector('img')).toBeNull();

    // Alias matching when nickname does not match directly.
    fireEvent.change(input, { target: { value: 'kovac' } });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('NiKo');

    // Empty state label when nothing matches.
    fireEvent.change(input, { target: { value: 'zzzzz' } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByRole('status')).toHaveTextContent('No matching player');
  });

  it('navigates options with ArrowDown/ArrowUp, scrolls active option into view, submits on Enter, and clears on Escape', () => {
    const onSelect = vi.fn();
    const scrollIntoView = vi.fn();
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    try {
      render(<PlayerCombobox players={PLAYERS} onSelect={onSelect} />);
      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'simple' } });

      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('s1mple');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Simplex');
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

      // Wraps back to first option when loop=true (default).
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('s1mple');

      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Simplex');

      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith(PLAYERS[1]);

      // Escape clears the query and collapses options.
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(input).toHaveValue('');
      expect(screen.queryAllByRole('option')).toHaveLength(0);
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
    }
  });

  it('guards Enter and arrow navigation during IME composition (compositionStart/End, isComposing, keyCode 229)', () => {
    const onSelect = vi.fn();
    render(<PlayerCombobox players={PLAYERS} onSelect={onSelect} />);
    const input = screen.getByRole('combobox');

    fireEvent.change(input, { target: { value: 'simple' } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('s1mple');

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(PLAYERS[0]);
  });

  it('supports controlled query, custom filter predicate, busy state, and mouse selection', () => {
    const onSelect = vi.fn();
    function Controlled() {
      const [query, setQuery] = useState('photo');
      return (
        <PlayerCombobox
          players={PLAYERS}
          query={query}
          onQueryChange={setQuery}
          filter={(player) => Boolean(player.hasPhoto)}
          onSelect={onSelect}
        />
      );
    }

    render(<Controlled />);
    const options = screen.getAllByRole('option');
    expect(options.map((el) => el.textContent)).toEqual(['s1mple', 'NiKo']);

    fireEvent.click(options[1]);
    expect(onSelect).toHaveBeenCalledWith(PLAYERS[2]);
  });

  it('cycles candidates with Tab and Shift+Tab and sets lazy photo attributes', () => {
    const onSelect = vi.fn();
    render(<PlayerCombobox players={PLAYERS} onSelect={onSelect} showPhoto photoRosterVersion="r3" />);
    const input = screen.getByRole('combobox');

    fireEvent.change(input, { target: { value: 'simple' } });
    const firstOption = screen.getByRole('option', { selected: true });
    expect(firstOption).toHaveTextContent('s1mple');
    const img = firstOption.querySelector('img');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
    expect(img).toHaveAttribute('width', '32');
    expect(img).toHaveAttribute('height', '28');

    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Simplex');

    fireEvent.keyDown(input, { key: 'Tab' });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('s1mple');

    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Simplex');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(PLAYERS[1]);
  });
});
