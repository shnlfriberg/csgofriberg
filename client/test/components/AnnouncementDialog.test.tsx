import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../../src/api/client';
import { fetchAnnouncements, invalidateAnnouncements } from '../../src/api/announcements';
import { renderAtRoute, renderWithProviders } from '../render';
import AnnouncementDialog from '../../src/components/AnnouncementDialog';
import Announcements from '../../src/pages/Announcements';

vi.mock('../../src/api/client', () => ({
  api: { get: vi.fn() },
}));

const get = vi.mocked(api.get);

describe('AnnouncementDialog', () => {
  beforeEach(() => {
    get.mockReset();
    invalidateAnnouncements();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shares one request between the popup and list in StrictMode', async () => {
    get.mockResolvedValue({ data: [
      { id: 1, title: '弹窗', content: '弹窗内容', is_popup: true, created_at: '2026-01-01' },
      { id: 2, title: '普通公告', content: '列表内容', is_popup: false, created_at: '2026-01-01' },
    ] } as never);

    renderAtRoute(<StrictMode><AnnouncementDialog /><Announcements /></StrictMode>);
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('弹窗内容');
    expect(screen.getByText('列表内容')).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('retries errors and reuses successful responses until expiry or a write', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    get.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ data: [] } as never);
    await expect(fetchAnnouncements()).rejects.toThrow('offline');
    await fetchAnnouncements();
    await fetchAnnouncements();
    expect(get).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(115_000);
    await fetchAnnouncements();
    expect(get).toHaveBeenCalledTimes(3);
    invalidateAnnouncements();
    await fetchAnnouncements();
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('requires acknowledgement, persists it, and shows the next popup', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue({
      data: [
        { id: 2, title: '第二条', content: '第二条内容', is_popup: true },
        { id: 1, title: '第一条', content: '第一条内容', is_popup: 1 },
        { id: 3, title: '普通公告', content: '不弹窗', is_popup: false },
      ],
    } as never);

    renderWithProviders(<AnnouncementDialog />);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('第二条');

    // Escape acknowledges and advances to the next popup announcement
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await screen.findByText('第一条内容')).toBeInTheDocument();
    expect(localStorage.getItem('csgofriberg.acknowledged-popup-announcements')).toContain('2');

    await user.click(screen.getByRole('button', { name: '我已知晓' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(localStorage.getItem('csgofriberg.acknowledged-popup-announcements')).toContain('1');
  });

  it('does not show an announcement that was already acknowledged', async () => {
    localStorage.setItem('csgofriberg.acknowledged-popup-announcements', '[7]');
    get.mockResolvedValue({
      data: [{ id: 7, title: '已确认', content: '不会再弹', is_popup: true }],
    } as never);

    renderWithProviders(<AnnouncementDialog />);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/announcements'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});
