import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import PlayerPicker from '../../client/PlayerPicker';
import '../../../../client/src/i18n';

it('ranks fuzzy nickname matches, navigates them from the input and respects IME confirmation', () => {
  const pick = vi.fn();
  render(<PlayerPicker rosterVersion="snapshot" people={[{ id: 1, nickname: 's1mple', hasPhoto: true }, { id: 2, nickname: 'Simplex' }, { id: 3, nickname: 'GeT-RiGhT' }]}
    onPick={pick} busy={false} />);
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: 'ｓｉｍｐｌｅ' } });
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('s1mple');
  expect(screen.getByRole('option', { selected: true }).querySelector('img')).toHaveAttribute('src', '/api/players/1/photo?gridRoster=snapshot');
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(pick).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Simplex');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(pick).toHaveBeenCalledWith(2);
  fireEvent.change(input, { target: { value: 'get right' } });
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('GeT-RiGhT');
});

it('matches a full roster nickname with either full-width or ASCII parentheses', () => {
  render(<PlayerPicker rosterVersion="snapshot" people={[{ id: 9, nickname: 'ALEX（英国）' }]} onPick={() => {}} busy={false} />);
  for (const value of ['ALEX（英国）', 'alex(英国)']) {
    fireEvent.change(screen.getByRole('combobox'), { target: { value } });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('ALEX（英国）');
  }
});
