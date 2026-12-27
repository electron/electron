import { net } from 'electron/main';

import { describe, expect, it } from 'vitest';

import { createRequire } from 'node:module';

import { respondOnce } from './lib/net-helpers.ts';

// Exercise the URL check without installing a package or requiring a Windows identity.
const { isMsixDownload }: typeof import('../lib/browser/api/auto-updater/msix-download.ts') = createRequire(
  import.meta.url
)('../lib/browser/api/auto-updater/msix-download.ts');

describe('MSIX download redirects', () => {
  async function checkRedirect(from: string, to: string, headers: Record<string, string>, status = 200) {
    const server = await respondOnce.toRoutes({
      [from]: (req, res) => res.writeHead(302, { Location: to }).end(),
      [to]: (req, res) => res.writeHead(status, headers).end()
    });
    const url = server + from;
    const response = await net.fetch(url, { method: 'HEAD' });
    expect(response.status).toBe(status);
    return isMsixDownload(url, response);
  }

  it('recognizes a package by the final URL', async () => {
    expect(await checkRedirect('/latest', '/app.msix?rev=1', {})).toBe(true);
  });

  it.each([
    'attachment; filename=App.msixbundle',
    'attachment; filename="App; 1.0.MSIX"',
    "attachment; filename=app.bin; filename*=UTF-8''app%20v1%2Emsix"
  ])('recognizes an extensionless download with %s', async (disposition) => {
    expect(await checkRedirect('/latest', '/asset', { 'Content-Disposition': disposition })).toBe(true);
  });

  it('preserves GitHub Releases downloads through an extensionless CDN URL', async () => {
    expect(
      await checkRedirect('/app.msixbundle', '/asset', {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename=app.msixbundle'
      })
    ).toBe(true);
  });

  it('uses the original package name only for a successful unnamed binary download', async () => {
    const binary = { 'Content-Type': 'application/octet-stream' };
    expect(await checkRedirect('/app.msix', '/asset', binary)).toBe(true);
    expect(await checkRedirect('/latest', '/asset', binary)).toBe(false);
    expect(await checkRedirect('/app.msix', '/other.exe', binary)).toBe(false);
    expect(await checkRedirect('/app.msix', '/asset', binary, 204)).toBe(false);
    expect(await checkRedirect('/app.msix', '/asset', binary, 404)).toBe(false);
  });

  it.each([
    'attachment; filename=app.msix.exe',
    "attachment; filename=app.msix; filename*=UTF-8''other.txt",
    "attachment; filename*=UTF-8''%ZZ.msix"
  ])('does not fall back to the original name for %s', async (disposition) => {
    expect(
      await checkRedirect('/app.msix', '/asset', {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': disposition
      })
    ).toBe(false);
  });

  it.each(['text/html', 'application/json'])('rejects a redirect to %s', async (type) => {
    expect(await checkRedirect('/old.msix', '/landing', { 'Content-Type': type })).toBe(false);
  });
});
