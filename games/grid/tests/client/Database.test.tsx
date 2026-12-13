import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../../../../client/src/components/ConfirmDialog';
import { emptyPlayer } from '../../../../client/src/components/admin/PlayerEditForm';
import Database from '../../client/admin/Database';
import '../../../../client/src/i18n';

it('lists, searches and edits only the seven playable roles in an older edition', () => {
  const facts = ['primary-awper', 'secondary-awper', 'igl-awper', 'anchor', 'assistant-coach', 'custom']
    .map((key) => ({
      key: 'role:' + key, value: 1, source: 'https://example.org', evidence: key, checked: '2026-12-11',
    }));
  render(
    <ConfirmProvider>
      <Database
        players={[{ ...emptyPlayer, id: 42, nickname: 'Test player', nationality: '瑞典' }]}
        profiles={[{ id: 42, facts }]}
        roleAliases={{ custom: 'Entry Fragger' }}
        revision={1} blocked={[]} reload={vi.fn()} inspect={vi.fn()}
      />
    </ConfirmProvider>,
  );
  expect(screen.getByText('步枪手 · 狙击手 · 指挥 · 突破手')).toBeInTheDocument();
  const search = screen.getByPlaceholderText(/搜索/);
  fireEvent.change(search, { target: { value: '主狙' } });
  expect(screen.queryByText('Test player')).not.toBeInTheDocument();
  fireEvent.change(search, { target: { value: '狙击手' } });
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  const group = within(screen.getByRole('group', { name: '历史职位' }));
  expect(group.getAllByRole('checkbox')).toHaveLength(7);
  for (const name of ['狙击手', '指挥', '突破手'])
    expect(group.getByRole('checkbox', { name })).toBeChecked();
  for (const name of ['步枪手', '自由人', '辅助位', '教练'])
    expect(group.getByRole('checkbox', { name })).not.toBeChecked();
  expect(group.queryByText('任职依据')).not.toBeInTheDocument();
  fireEvent.click(group.getByRole('checkbox', { name: '指挥' }));
  expect(group.getByText('任职依据')).toBeInTheDocument();
});
