// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { PublicShare } from '../src/client/PublicShare';

const fileId = '00000000-0000-4000-8000-0000000000aa';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); });

it('points images and file links at the share route, with no signed-in request', async () => {
  history.replaceState(null, '', '/s/tok');
  const view = { id: 'a', rootId: 'a', title: 'Shared', icon: null, format: 'markdown', body: `![cat](/files/${fileId})\n\n[spec.pdf](/files/${fileId})`, path: [], children: [] };
  const fetcher = vi.fn(async () => new Response(JSON.stringify(view)));
  vi.stubGlobal('fetch', fetcher);
  render(<PublicShare />);
  expect((await screen.findByRole('img', { name: 'cat' })).getAttribute('src')).toBe(`/s/tok/files/${fileId}`);
  const link = screen.getByRole('link', { name: 'spec.pdf' });
  expect(link.getAttribute('href')).toBe(`/s/tok/files/${fileId}`);
  expect(link.getAttribute('download')).toBe('spec.pdf');
  expect(fetcher.mock.calls.map((call) => (call as unknown[])[0])).toEqual(['/api/share/tok']);
});
