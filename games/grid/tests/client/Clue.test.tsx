import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { Clue, clue } from '../../client/Clue';
import i18n from '../../../../client/src/i18n';
describe('Grid national flags', () => {
  it.each(['中国香港', '中國臺灣地區', 'Hong Kong SAR China', 'TWN', 'Chinese Taipei'])(
    'uses the China label and flag for %s',
    (value) => {
      const { container } = render(<Clue h={{ kind: 'country', value }} onClick={() => {}} />);
      expect(screen.getByRole('button')).toHaveTextContent('中国');
      expect(container.querySelector('img')).toHaveAttribute('src', '/grid-flags/cn.png');
    },
  );
});

it('labels annual placement as an inclusive best rank', () => {
  render(<Clue h={{ kind: 'top', value: '5' }} onClick={() => {}} />);
  const clue = screen.getByRole('button', { name: '曾获年度第 5 名或更高' });
  expect(clue).toHaveAttribute('title', expect.stringContaining('包含第 5 名'));
});

it.each([
  ['IGL', 'In-game leader', '指挥'],
  ['entry', 'Entry Fragger', '突破手'],
  ['lurker', 'Lurk', '自由人'],
  ['support', 'Support player', '辅助位'],
  ['anchor', 'Site Anchor', '守点位'],
  ['awper', 'AWP', '狙击手'],
  ['rifler', 'Rifle', '步枪手'],
  ['primary-awper', 'Main AWPer', '主狙'],
  ['secondary-awper', 'Secondary_AWPer', '副狙'],
  ['coach', 'Head coach', '教练'],
])('uses a Chinese label for both %s and %s', (stored, alias, label) => {
  const renderRole = (value: string) => <Clue h={{ kind: 'role', value }} onClick={() => {}} />;
  const view = render(renderRole(stored));
  const button = screen.getByRole('button', { name: '曾任 ' + label });
  expect(button).toHaveTextContent(label);
  const icon = button.querySelector('svg')?.getAttribute('class');
  view.rerender(renderRole(alias));
  expect(button).toHaveTextContent(label);
  expect(button).toHaveAttribute('title', '曾任 ' + label);
  expect(button.querySelector('svg')).toHaveAttribute('class', icon);
});

it('makes the team condition visible on the board, including teams without a logo', () => {
  render(<Clue h={{ kind: 'team', value: 'Platinium-Servers' }} onClick={() => {}} />);
  expect(screen.getByRole('button')).toHaveTextContent('曾效力 Platinium-Servers');
  expect(screen.getByText('🚩')).toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByRole('button').querySelector('img, svg')).toBeNull();
});

it('shows the team logo alone and falls back to the flag when its file is unavailable', () => {
  const team = (image: string) => <Clue h={{ kind: 'team', value: 'Falcons', image }} onClick={() => {}} />;
  const { container, rerender } = render(team('first'));
  const logo = container.querySelector('img')!;
  expect(logo).toHaveAttribute('src', '/api/grid/media/first');
  expect(screen.queryByText('🚩')).toBeNull();
  fireEvent.error(logo);
  expect(container.querySelector('img, svg')).toBeNull();
  expect(screen.getByText('🚩')).toBeInTheDocument();
  rerender(team('replacement'));
  expect(container.querySelector('img')).toHaveAttribute('src', '/api/grid/media/replacement');
  expect(screen.queryByText('🚩')).toBeNull();
});

it('uses the requested language when reviewing the same saved clue', () => {
  const header = { kind: 'role', value: 'Entry Fragger' };
  expect(clue(i18n.getFixedT('zh'), header, true)).toBe('突破手');
  expect(clue(i18n.getFixedT('en'), header, true)).toBe('Entry fragger');
  expect(clue(i18n.getFixedT('ja'), header, true)).toBe('エントリー');
});
