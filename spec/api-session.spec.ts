import {
  app,
  session,
  BrowserWindow,
  net,
  ipcMain,
  type Session,
  utilityProcess,
  webFrameMain,
  type WebFrameMain
} from 'electron/main';

import * as dbus from 'dbus-native';
import send from 'send';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import * as ChildProcess from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { collectGarbage } from './lib/heapsnapshot-helpers.js';
import { parseBasicAuth } from './lib/net-helpers.ts';
import {
  defer,
  deferKillUtilityProcess,
  ifdescribe,
  ifit,
  isTestingBindingAvailable,
  listen,
  spawnAndWait,
  waitUntil
} from './lib/spec-helpers.ts';
import { closeAllWindows } from './lib/window-helpers.ts';

describe('session module', { retry: 0 }, () => {
  const fixtures = path.resolve(import.meta.dirname, 'fixtures');
  const url = 'http://127.0.0.1';

  describe('session.defaultSession', () => {
    it('returns the default session', () => {
      expect(session.defaultSession).toBe(session.fromPartition(''));
    });
  });

  describe('session.fromPartition(partition, options)', () => {
    it('returns existing session with same partition', () => {
      expect(session.fromPartition('test')).toBe(session.fromPartition('test'));
    });
  });

  describe('session.fromPath(path)', () => {
    it('returns storage path of a session which was created with an absolute path', () => {
      const tmppath = app.getPath('temp');
      const ses = session.fromPath(tmppath);
      expect(ses.storagePath).toBe(tmppath);
    });
  });

  describe('ses.cookies', () => {
    const name = '0';
    const value = '0';
    afterEach(closeAllWindows);

    // Clear cookie of defaultSession after each test.
    afterEach(async () => {
      const { cookies } = session.defaultSession;
      const cs = await cookies.get({ url });
      for (const c of cs) {
        await cookies.remove(url, c.name);
      }
    });

    const collectCookieChanges = async (cookies: Electron.Cookies, action: () => Promise<void>, count: number) => {
      const changes: Array<{ cause: string; cookie: Electron.Cookie; removed: boolean }> = [];
      let listener:
        | ((event: Electron.Event, cookie: Electron.Cookie, cause: string, removed: boolean) => void)
        | undefined;

      const changesPromise = new Promise<typeof changes>((resolve) => {
        listener = (_event, cookie, cause, removed) => {
          changes.push({ cause, cookie, removed });
          if (changes.length === count) resolve(changes);
        };
        cookies.on('changed', listener);
      });

      try {
        await action();
        return await changesPromise;
      } finally {
        if (listener) cookies.removeListener('changed', listener);
      }
    };

    it('should get cookies', async () => {
      const server = http.createServer((req, res) => {
        res.setHeader('Set-Cookie', [`${name}=${value}`]);
        res.end('finished');
        server.close();
      });
      const { port } = await listen(server);
      const w = new BrowserWindow({ show: false });
      await w.loadURL(`${url}:${port}`);
      const list = await w.webContents.session.cookies.get({ url });
      const cookie = list.find((cookie) => cookie.name === name);
      expect(cookie).toEqual(expect.anything());
      expect(cookie).toHaveProperty('value', value);
    });

    it('sets cookies', async () => {
      const { cookies } = session.defaultSession;
      const name = '1';
      const value = '1';

      await cookies.set({ url, name, value, expirationDate: Date.now() / 1000 + 120 });
      const c = (await cookies.get({ url }))[0];
      expect(c.name).toBe(name);
      expect(c.value).toBe(value);
      expect(c.session).toBe(false);
    });

    it('sets session cookies', async () => {
      const { cookies } = session.defaultSession;
      const name = '2';
      const value = '1';

      await cookies.set({ url, name, value });
      const c = (await cookies.get({ url }))[0];
      expect(c.name).toBe(name);
      expect(c.value).toBe(value);
      expect(c.session).toBe(true);
    });

    it('sets cookies without name', async () => {
      const { cookies } = session.defaultSession;
      const value = '3';

      await cookies.set({ url, value });
      const c = (await cookies.get({ url }))[0];
      expect(c.name).toHaveLength(0);
      expect(c.value).toBe(value);
    });

    for (const sameSite of ['unspecified', 'no_restriction', 'lax', 'strict'] as const) {
      it(`sets cookies with samesite=${sameSite}`, async () => {
        const { cookies } = session.defaultSession;
        const value = 'hithere';
        await cookies.set({ url, value, sameSite });
        const c = (await cookies.get({ url }))[0];
        expect(c.name).toHaveLength(0);
        expect(c.value).toBe(value);
        expect(c.sameSite).toBe(sameSite);
      });
    }

    it('fails to set cookies with samesite=garbage', async () => {
      const { cookies } = session.defaultSession;
      const value = 'hithere';
      await expect(cookies.set({ url, value, sameSite: 'garbage' as any })).rejects.toThrow(
        "Failed to convert 'garbage' to an appropriate cookie same site value"
      );
    });

    it('gets cookies without url', async () => {
      const { cookies } = session.defaultSession;
      const name = '1';
      const value = '1';

      await cookies.set({ url, name, value, expirationDate: Date.now() / 1000 + 120 });
      const cs = await cookies.get({ domain: '127.0.0.1' });
      expect(cs.some((c) => c.name === name && c.value === value)).toBe(true);
    });

    it('rejects when setting a cookie with missing required fields', async () => {
      const { cookies } = session.defaultSession;
      const name = '1';
      const value = '1';

      await expect(cookies.set({ url: '', name, value })).rejects.toThrow(
        'Failed to set cookie - The cookie was set with an invalid Domain attribute.'
      );
    });

    it('rejects when setting a cookie with an invalid URL', async () => {
      const { cookies } = session.defaultSession;
      const name = '1';
      const value = '1';

      await expect(cookies.set({ url: 'asdf', name, value })).rejects.toThrow(
        'Failed to set cookie - The cookie was set with an invalid Domain attribute.'
      );
    });

    it('rejects when setting a cookie with an invalid ASCII control character', async () => {
      const { cookies } = session.defaultSession;
      const name = 'BadCookie';
      const value = 'test;test';

      await expect(cookies.set({ url, name, value })).rejects.toThrow(
        'Failed to set cookie - The cookie contains ASCII control characters'
      );
    });

    it('should overwrite previous cookies', async () => {
      const { cookies } = session.defaultSession;
      const name = 'DidOverwrite';
      for (const value of ['No', 'Yes']) {
        await cookies.set({ url, name, value, expirationDate: Date.now() / 1000 + 120 });
        const list = await cookies.get({ url });

        expect(list.some((cookie) => cookie.name === name && cookie.value === value)).toBe(true);
      }
    });

    it('should remove cookies', async () => {
      const { cookies } = session.defaultSession;
      const name = '2';
      const value = '2';

      await cookies.set({ url, name, value, expirationDate: Date.now() / 1000 + 120 });
      await cookies.remove(url, name);
      const list = await cookies.get({ url });

      expect(list.some((cookie) => cookie.name === name && cookie.value === value)).toBe(false);
    });

    // DISABLED-FIXME
    it('should set cookie for standard scheme', async () => {
      const { cookies } = session.defaultSession;
      const domain = 'fake-host';
      const url = `${standardScheme}://${domain}`;
      const name = 'custom';
      const value = '1';

      await cookies.set({ url, name, value, expirationDate: Date.now() / 1000 + 120 });
      const list = await cookies.get({ url });

      expect(list).toHaveLength(1);
      expect(list[0]).toHaveProperty('name', name);
      expect(list[0]).toHaveProperty('value', value);
      expect(list[0]).toHaveProperty('domain', domain);
    });

    it('emits a changed event when a cookie is added or removed', async () => {
      const { cookies } = session.fromPartition('cookies-changed');
      const name = 'foo';
      const value = 'bar';

      const a = once(cookies, 'changed');
      await cookies.set({ url, name, value, expirationDate: Date.now() / 1000 + 120 });
      const [, setEventCookie, setEventCause, setEventRemoved] = await a;

      const b = once(cookies, 'changed');
      await cookies.remove(url, name);
      const [, removeEventCookie, removeEventCause, removeEventRemoved] = await b;

      expect(setEventCookie.name).toBe(name);
      expect(setEventCookie.value).toBe(value);
      expect(setEventCause).toBe('inserted');
      expect(setEventRemoved).toBe(false);

      expect(removeEventCookie.name).toBe(name);
      expect(removeEventCookie.value).toBe(value);
      expect(removeEventCause).toBe('explicit');
      expect(removeEventRemoved).toBe(true);
    });

    it('emits overwrite and inserted events when a cookie is overwritten with a new value', async () => {
      const { cookies } = session.fromPartition('cookies-overwrite-changed');
      const name = 'foo';
      const oldVal = 'bar';
      const newVal = 'baz';
      const expected = [
        { cause: 'overwrite', name, removed: true, value: oldVal },
        { cause: 'inserted', name, removed: false, value: newVal }
      ];

      await cookies.set({ url, name, value: oldVal });
      const changes = await collectCookieChanges(
        cookies,
        async () => {
          await cookies.set({ url, name, value: newVal });
        },
        2
      );

      const actual = changes.map(({ cookie: { name, value }, cause, removed }) => ({ cause, name, removed, value }));
      expect(actual).toEqual(expected);
    });

    it('emits inserted-no-value-change-overwrite when a cookie is overwritten with the same value', async () => {
      const { cookies } = session.fromPartition('cookies-same-value-overwrite-changed');
      const name = 'foo';
      const value = 'bar';
      const nowSec = Date.now() / 1000;
      const expected = [
        { cause: 'overwrite', name, removed: true, value },
        { cause: 'inserted-no-value-change-overwrite', name, removed: false, value }
      ];

      await cookies.set({ url, name, value, expirationDate: nowSec + 120 });
      const changes = await collectCookieChanges(
        cookies,
        async () => {
          await cookies.set({ url, name, value, expirationDate: nowSec + 240 });
        },
        2
      );

      const actual = changes.map(({ cookie: { name, value }, cause, removed }) => ({ cause, name, removed, value }));
      expect(actual).toEqual(expected);
    });

    it('emits expired-overwrite when a cookie is overwritten by an already-expired cookie', async () => {
      const { cookies } = session.fromPartition('cookies-expired-overwrite-changed');
      const name = 'foo';
      const value = 'bar';
      const nowSec = Date.now() / 1000;
      const expected = [{ cause: 'expired-overwrite', name, removed: true, value }];

      await cookies.set({ url, name, value, expirationDate: nowSec + 120 });
      const changes = await collectCookieChanges(
        cookies,
        async () => {
          await cookies.set({ url, name, value, expirationDate: nowSec - 10 });
        },
        1
      );

      const actual = changes.map(({ cookie: { name, value }, cause, removed }) => ({ cause, name, removed, value }));
      expect(actual).toEqual(expected);
    });

    describe('ses.cookies.flushStore()', async () => {
      it('flushes the cookies to disk', async () => {
        const name = 'foo';
        const value = 'bar';
        const { cookies } = session.defaultSession;

        await cookies.set({ url, name, value });
        await cookies.flushStore();
      });
    });

    it('should survive an app restart for persistent partition', { timeout: 60000 }, async () => {
      const appPath = path.join(fixtures, 'api', 'cookie-app');

      const runAppWithPhase = async (phase: string, expected: string) => {
        const { code, signal, stdout, stderr } = await spawnAndWait(process.execPath, [appPath], {
          env: { PHASE: phase, ...process.env },
          timeout: 25_000
        });
        // Include what the app printed, so a failure shows why it exited or
        // what it saw (e.g. a sanitizer report), not only the cookie counts.
        const details = `phase ${phase}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
        expect({ code, signal }, details).toEqual({ code: 0, signal: null });
        expect(stdout.replaceAll(/(\r\n|\n|\r)/gm, ''), details).toBe(expected);
      };

      await runAppWithPhase('one', '011');
      await runAppWithPhase('two', '110');
    });
  });

  describe('domain matching', () => {
    let testSession: Electron.Session;

    beforeEach(() => {
      testSession = session.fromPartition(`cookies-domain-test-${Date.now()}`);
    });

    afterEach(async () => {
      // Clear cookies after each test
      await testSession.clearStorageData({ storages: ['cookies'] });
    });

    // Helper to set a cookie and then test if it's retrieved with a domain filter
    async function testDomainMatching(setCookieOpts: Electron.CookiesSetDetails, domain: string, expectMatch: boolean) {
      await testSession.cookies.set(setCookieOpts);
      const cookies = await testSession.cookies.get({ domain });

      if (expectMatch) {
        expect(cookies).toHaveLength(1);
        expect(cookies[0].name).toBe(setCookieOpts.name);
        expect(cookies[0].value).toBe(setCookieOpts.value);
      } else {
        expect(cookies).toHaveLength(0);
      }
    }

    it('should match exact domain', async () => {
      await testDomainMatching(
        {
          url: 'http://example.com',
          name: 'exactMatch',
          value: 'value1',
          domain: 'example.com'
        },
        'example.com',
        true
      );
    });

    it('should match subdomain when filter has leading dot', async () => {
      await testDomainMatching(
        {
          url: 'http://sub.example.com',
          name: 'subdomainMatch',
          value: 'value2',
          domain: '.example.com'
        },
        'sub.example.com',
        true
      );
    });

    it('should match subdomain when filter has no leading dot (host-only normalization)', async () => {
      await testDomainMatching(
        {
          url: 'http://sub.example.com',
          name: 'hostOnlyNormalization',
          value: 'value3',
          domain: 'example.com'
        },
        'sub.example.com',
        true
      );
    });

    it('should not match unrelated domain', async () => {
      await testDomainMatching(
        {
          url: 'http://example.com',
          name: 'noMatch',
          value: 'value4',
          domain: 'example.com'
        },
        'other.com',
        false
      );
    });

    it('should match domain with a leading dot in both cookie and filter', async () => {
      await testDomainMatching(
        {
          url: 'http://example.com',
          name: 'leadingDotBoth',
          value: 'value5',
          domain: '.example.com'
        },
        '.example.com',
        true
      );
    });

    it('should handle case insensitivity in domain', async () => {
      await testDomainMatching(
        {
          url: 'http://example.com',
          name: 'caseInsensitive',
          value: 'value7',
          domain: 'Example.com'
        },
        'example.com',
        true
      );
    });

    it('should handle IP address matching', async () => {
      await testDomainMatching(
        {
          url: 'http://127.0.0.1',
          name: 'ipExactMatch',
          value: 'value8',
          domain: '127.0.0.1'
        },
        '127.0.0.1',
        true
      );
    });

    it('should not match different IP addresses', async () => {
      await testDomainMatching(
        {
          url: 'http://127.0.0.1',
          name: 'ipMismatch',
          value: 'value9',
          domain: '127.0.0.1'
        },
        '127.0.0.2',
        false
      );
    });

    it('should handle complex subdomain matching properly', async () => {
      // Set a cookie with domain .example.com
      await testSession.cookies.set({
        url: 'http://a.b.example.com',
        name: 'complexSubdomain',
        value: 'value11',
        domain: '.example.com'
      });

      // This should match the cookie
      const cookies1 = await testSession.cookies.get({ domain: 'a.b.example.com' });
      expect(cookies1).toHaveLength(1);
      expect(cookies1[0].name).toBe('complexSubdomain');

      // This should also match
      const cookies2 = await testSession.cookies.get({ domain: 'b.example.com' });
      expect(cookies2).toHaveLength(1);

      // This should also match
      const cookies3 = await testSession.cookies.get({ domain: 'example.com' });
      expect(cookies3).toHaveLength(1);

      // This should not match
      const cookies4 = await testSession.cookies.get({ domain: 'otherexample.com' });
      expect(cookies4).toHaveLength(0);
    });

    it('should handle multiple cookies with different domains', async () => {
      // Set two cookies with different domains
      await testSession.cookies.set({
        url: 'http://example.com',
        name: 'cookie1',
        value: 'domain1',
        domain: 'example.com'
      });

      await testSession.cookies.set({
        url: 'http://other.com',
        name: 'cookie2',
        value: 'domain2',
        domain: 'other.com'
      });

      // Filter for the first domain
      const cookies1 = await testSession.cookies.get({ domain: 'example.com' });
      expect(cookies1).toHaveLength(1);
      expect(cookies1[0].name).toBe('cookie1');

      // Filter for the second domain
      const cookies2 = await testSession.cookies.get({ domain: 'other.com' });
      expect(cookies2).toHaveLength(1);
      expect(cookies2[0].name).toBe('cookie2');

      // Get all cookies
      const allCookies = await testSession.cookies.get({});
      expect(allCookies).toHaveLength(2);
    });
  });

  describe('ses.clearStorageData(options)', () => {
    afterEach(closeAllWindows);
    it('clears localstorage data', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true } });
      await w.loadFile(path.join(fixtures, 'api', 'localstorage.html'));
      await w.webContents.session.clearStorageData({
        origin: 'file://',
        storages: ['localstorage']
      });
      while ((await w.webContents.executeJavaScript('localStorage.length')) !== 0) {
        // The storage clear isn't instantly visible to the renderer, so keep
        // trying until it is.
      }
    });
  });

  describe('shared dictionary APIs', () => {
    // Shared dictionaries can only be created from real https websites, which we
    // lack the APIs to fake in CI. If you're working on this code, you can run
    // the real-internet tests below by uncommenting the `skip` below.
    // In CI, we'll run simple tests here that ensure that the code in question
    // doesn't crash. We clear the default session's shared-dictionary cache in a
    // beforeEach so the emptiness assertions start from a known-clean state.
    beforeEach(async () => {
      // A Chromium background service can register a real shared dictionary
      // (e.g. from www.google.com) on the default session during the run, which
      // would make the emptiness assertions below flaky. Start from a clean state.
      await session.defaultSession.clearSharedDictionaryCache();
    });

    it('can get shared dictionary usage info', async () => {
      expect(await session.defaultSession.getSharedDictionaryUsageInfo()).toEqual([]);
    });

    it('can get shared dictionary info', async () => {
      expect(
        await session.defaultSession.getSharedDictionaryInfo({
          frameOrigin: 'https://compression-dictionary-transport-threejs-demo.glitch.me',
          topFrameSite: 'https://compression-dictionary-transport-threejs-demo.glitch.me'
        })
      ).toEqual([]);
    });

    it('can clear shared dictionary cache', async () => {
      await session.defaultSession.clearSharedDictionaryCache();
    });

    it('can clear shared dictionary cache for isolation key', async () => {
      await session.defaultSession.clearSharedDictionaryCacheForIsolationKey({
        frameOrigin: 'https://compression-dictionary-transport-threejs-demo.glitch.me',
        topFrameSite: 'https://compression-dictionary-transport-threejs-demo.glitch.me'
      });
    });
  });

  describe.skip('shared dictionary APIs (using a real website with real dictionaries)', () => {
    const appPath = path.join(fixtures, 'api', 'shared-dictionary');
    const runApp = (
      command:
        | 'getSharedDictionaryInfo'
        | 'getSharedDictionaryUsageInfo'
        | 'clearSharedDictionaryCache'
        | 'clearSharedDictionaryCacheForIsolationKey'
    ) => {
      return new Promise((resolve, reject) => {
        let output = '';

        const appProcess = ChildProcess.spawn(process.execPath, [appPath, command]);

        appProcess.stdout.on('data', (data) => {
          output += data;
        });
        appProcess.on('close', () => {
          const trimmedOutput = output.replaceAll(/(\r\n|\n|\r)/gm, '');

          try {
            resolve(JSON.parse(trimmedOutput));
          } catch (e) {
            console.error(`Error trying to deserialize ${trimmedOutput}`);
            reject(e);
          }
        });
      });
    };

    afterEach(() => {
      fs.rmSync(path.join(fixtures, 'api', 'shared-dictionary', 'user-data-dir'), { recursive: true });
    });

    it('can get shared dictionary usage info', async () => {
      // In our fixture, this calls session.defaultSession.getSharedDictionaryUsageInfo()
      expect(await runApp('getSharedDictionaryUsageInfo')).toEqual([
        {
          frameOrigin: 'https://compression-dictionary-transport-threejs-demo.glitch.me',
          topFrameSite: 'https://compression-dictionary-transport-threejs-demo.glitch.me',
          totalSizeBytes: 1198641
        }
      ]);
    });

    it('can get shared dictionary info', async () => {
      // In our fixture, this calls session.defaultSession.getSharedDictionaryInfo({
      //   frameOrigin: 'https://compression-dictionary-transport-threejs-demo.glitch.me',
      //   topFrameSite: 'https://compression-dictionary-transport-threejs-demo.glitch.me'
      // })
      const sharedDictionaryInfo = (await runApp('getSharedDictionaryInfo')) as Electron.SharedDictionaryInfo[];

      expect(sharedDictionaryInfo).toHaveLength(1);
      expect(sharedDictionaryInfo[0].match).not.toBeUndefined();
      expect(sharedDictionaryInfo[0].hash).not.toBeUndefined();
      expect(sharedDictionaryInfo[0].lastFetchTime).not.toBeUndefined();
      expect(sharedDictionaryInfo[0].responseTime).not.toBeUndefined();
      expect(sharedDictionaryInfo[0].expirationDuration).not.toBeUndefined();
      expect(sharedDictionaryInfo[0].lastUsedTime).not.toBeUndefined();
      expect(sharedDictionaryInfo[0].size).not.toBeUndefined();
    });

    it('can clear shared dictionary cache', async () => {
      // In our fixture, this calls session.defaultSession.clearSharedDictionaryCache()
      // followed by session.defaultSession.getSharedDictionaryUsageInfo()
      expect(await runApp('clearSharedDictionaryCache')).toEqual([]);
    });

    it('can clear shared dictionary cache for isolation key', async () => {
      // In our fixture, this calls session.defaultSession.clearSharedDictionaryCacheForIsolationKey({
      //   frameOrigin: 'https://compression-dictionary-transport-threejs-demo.glitch.me',
      //   topFrameSite: 'https://compression-dictionary-transport-threejs-demo.glitch.me'
      // })
      // followed by session.defaultSession.getSharedDictionaryUsageInfo()
      expect(await runApp('clearSharedDictionaryCacheForIsolationKey')).toEqual([]);
    });
  });

  describe('will-download event', () => {
    afterEach(closeAllWindows);
    it('identifies the frame and origin that started the download', async () => {
      const mockFile = Buffer.alloc(16);
      const downloadServer = http.createServer((req, res) => {
        if (req.url === '/file') {
          res.writeHead(200, {
            'Content-Length': mockFile.length,
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="f.bin"'
          });
          res.end(mockFile);
          return;
        }
        res.setHeader('Content-Type', 'text/html');
        res.end('<a id="dl" href="/file" download>dl</a>');
      });
      const pageServer = http.createServer((_req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('<p>top</p>');
      });
      const downloadOrigin = (await listen(downloadServer)).url;
      const topUrl = (await listen(pageServer)).url;
      defer(() => {
        downloadServer.close();
        pageServer.close();
      });
      const w = new BrowserWindow({ show: false });
      await w.loadURL(topUrl);
      await w.webContents.executeJavaScript(`new Promise((resolve) => {
        const f = document.createElement('iframe');
        f.src = ${JSON.stringify(downloadOrigin)};
        f.onload = resolve;
        document.body.appendChild(f);
      })`);
      const iframe = w.webContents.mainFrame.frames[0];
      // preventDefault() cancels the download, which destroys the item, possibly
      // before the code awaiting the event runs. Read the item in the listener.
      const willDownload = new Promise<{ initiatorOrigin: string; wc: Electron.WebContents; frame: any }>((resolve) => {
        w.webContents.session.once('will-download', (e, item, wc, frame) => {
          e.preventDefault();
          resolve({ initiatorOrigin: item.getInitiatorOrigin(), wc, frame });
        });
      });
      await iframe.executeJavaScript("document.getElementById('dl').click()", true);
      const { initiatorOrigin, wc, frame } = await willDownload;
      expect(wc).toBe(w.webContents);
      expect(frame).toBe(iframe);
      expect(initiatorOrigin).toBe(downloadOrigin);

      // A download the app starts itself has no initiating origin or frame.
      const own = new Promise<{ initiatorOrigin: string; frame: any }>((resolve) => {
        w.webContents.session.once('will-download', (e, item, _wc, frame) => {
          e.preventDefault();
          resolve({ initiatorOrigin: item.getInitiatorOrigin(), frame });
        });
      });
      w.webContents.session.downloadURL(`${downloadOrigin}/file`);
      const ownResult = await own;
      expect(ownResult.initiatorOrigin).toBe('');
      expect(ownResult.frame).toBe(null);
    });

    it('can cancel default download behavior', async () => {
      const w = new BrowserWindow({ show: false });
      const mockFile = Buffer.alloc(1024);
      const contentDisposition = 'inline; filename="mockFile.txt"';
      const downloadServer = http.createServer((req, res) => {
        res.writeHead(200, {
          'Content-Length': mockFile.length,
          'Content-Type': 'application/plain',
          'Content-Disposition': contentDisposition
        });
        res.end(mockFile);
        downloadServer.close();
      });
      const url = (await listen(downloadServer)).url;

      const downloadPrevented: Promise<{ itemUrl: string; itemFilename: string; item: Electron.DownloadItem }> =
        new Promise((resolve) => {
          w.webContents.session.once('will-download', function (e, item) {
            e.preventDefault();
            resolve({ itemUrl: item.getURL(), itemFilename: item.getFilename(), item });
          });
        });
      w.loadURL(url);
      const { item, itemUrl, itemFilename } = await downloadPrevented;
      expect(itemUrl).toBe(url + '/');
      expect(itemFilename).toBe('mockFile.txt');
      // Delay till the next tick.
      await new Promise(setImmediate);
      expect(() => item.getURL()).toThrow('DownloadItem used after being destroyed');
    });
  });

  describe('ses.protocol', () => {
    const partitionName = 'temp';
    const protocolName = 'sp';
    let customSession: Session;
    const protocol = session.defaultSession.protocol;
    const handler = (ignoredError: any, callback: Function) => {
      callback({ data: "<script>require('electron').ipcRenderer.send('hello')</script>", mimeType: 'text/html' });
    };

    beforeEach(async () => {
      customSession = session.fromPartition(partitionName);
      await customSession.protocol.registerStringProtocol(protocolName, handler);
    });

    afterEach(async () => {
      await customSession.protocol.unregisterProtocol(protocolName);
      customSession = null as any;
    });
    afterEach(closeAllWindows);

    it('does not affect defaultSession', () => {
      const result1 = protocol.isProtocolRegistered(protocolName);
      expect(result1).toBe(false);

      const result2 = customSession.protocol.isProtocolRegistered(protocolName);
      expect(result2).toBe(true);
    });

    it('handles requests from partition', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          partition: partitionName,
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      customSession = session.fromPartition(partitionName);
      await customSession.protocol.registerStringProtocol(protocolName, handler);
      w.loadURL(`${protocolName}://fake-host`);
      await once(ipcMain, 'hello');
    });
  });

  describe('ses.setProxy(options)', () => {
    let server: http.Server;
    let customSession: Electron.Session;
    let created = false;

    beforeEach(async () => {
      customSession = session.fromPartition('proxyconfig');
      if (!created) {
        // Work around for https://github.com/electron/electron/issues/26166 to
        // reduce flake
        await setTimeout(100);
        created = true;
      }
    });

    afterEach(() => {
      if (server) {
        server.close();
      }
      customSession = null as any;
    });

    it('allows configuring proxy settings', async () => {
      const config = { proxyRules: 'http=myproxy:80' };
      await customSession.setProxy(config);
      const proxy = await customSession.resolveProxy('http://example.com/');
      expect(proxy).toBe('PROXY myproxy:80');
    });

    it('allows removing the implicit bypass rules for localhost', async () => {
      const config = {
        proxyRules: 'http=myproxy:80',
        proxyBypassRules: '<-loopback>'
      };

      await customSession.setProxy(config);
      const proxy = await customSession.resolveProxy('http://localhost');
      expect(proxy).toBe('PROXY myproxy:80');
    });

    it('allows configuring proxy settings with pacScript', async () => {
      server = http.createServer((req, res) => {
        const pac = `
          function FindProxyForURL(url, host) {
            return "PROXY myproxy:8132";
          }
        `;
        res.writeHead(200, {
          'Content-Type': 'application/x-ns-proxy-autoconfig'
        });
        res.end(pac);
      });
      const { url } = await listen(server);
      {
        const config = { pacScript: url };
        await customSession.setProxy(config);
        const proxy = await customSession.resolveProxy('https://google.com');
        expect(proxy).toBe('PROXY myproxy:8132');
      }
      {
        const config = { mode: 'pac_script' as any, pacScript: url };
        await customSession.setProxy(config);
        const proxy = await customSession.resolveProxy('https://google.com');
        expect(proxy).toBe('PROXY myproxy:8132');
      }
    });

    it('allows bypassing proxy settings', async () => {
      const config = {
        proxyRules: 'http=myproxy:80',
        proxyBypassRules: '<local>'
      };
      await customSession.setProxy(config);
      const proxy = await customSession.resolveProxy('http://example/');
      expect(proxy).toBe('DIRECT');
    });

    it('allows configuring proxy settings with mode `direct`', async () => {
      const config = { mode: 'direct' as const, proxyRules: 'http=myproxy:80' };
      await customSession.setProxy(config);
      const proxy = await customSession.resolveProxy('http://example.com/');
      expect(proxy).toBe('DIRECT');
    });

    it('allows configuring proxy settings with mode `auto_detect`', async () => {
      const config = { mode: 'auto_detect' as const };
      await customSession.setProxy(config);
    });

    it('allows configuring proxy settings with mode `pac_script`', async () => {
      const config = { mode: 'pac_script' as const };
      await customSession.setProxy(config);
      const proxy = await customSession.resolveProxy('http://example.com/');
      expect(proxy).toBe('DIRECT');
    });

    it('allows configuring proxy settings with mode `fixed_servers`', async () => {
      const config = { mode: 'fixed_servers' as const, proxyRules: 'http=myproxy:80' };
      await customSession.setProxy(config);
      const proxy = await customSession.resolveProxy('http://example.com/');
      expect(proxy).toBe('PROXY myproxy:80');
    });

    it('allows configuring proxy settings with mode `system`', async () => {
      const config = { mode: 'system' as const };
      await customSession.setProxy(config);
    });

    it('disallows configuring proxy settings with mode `invalid`', async () => {
      const config = { mode: 'invalid' as any };
      await expect(customSession.setProxy(config)).rejects.toThrow(/Invalid mode/);
    });

    it('reload proxy configuration', async () => {
      let proxyPort = 8132;
      server = http.createServer((req, res) => {
        const pac = `
          function FindProxyForURL(url, host) {
            return "PROXY myproxy:${proxyPort}";
          }
        `;
        res.writeHead(200, {
          'Content-Type': 'application/x-ns-proxy-autoconfig'
        });
        res.end(pac);
      });
      const { url } = await listen(server);
      const config = { mode: 'pac_script' as const, pacScript: url };
      await customSession.setProxy(config);
      {
        const proxy = await customSession.resolveProxy('https://google.com');
        expect(proxy).toBe(`PROXY myproxy:${proxyPort}`);
      }
      {
        proxyPort = 8133;
        await customSession.forceReloadProxyConfig();
        const proxy = await customSession.resolveProxy('https://google.com');
        expect(proxy).toBe(`PROXY myproxy:${proxyPort}`);
      }
    });

    ifit(isTestingBindingAvailable())(
      'survives a network service restart when a proxy switch is set',
      { timeout: 60000 },
      async () => {
        const appPath = path.join(fixtures, 'api', 'set-proxy-network-service-restart');
        const { code, signal, stdout, stderr } = await spawnAndWait(process.execPath, [appPath], { timeout: 30_000 });
        const details = `stdout:\n${stdout}\nstderr:\n${stderr}`;
        expect({ code, signal }, details).toEqual({ code: 0, signal: null });
        const proxies = {
          own: 'PROXY session-proxy.invalid:2222',
          inherited: 'PROXY switch-proxy.invalid:1111'
        };
        expect(JSON.parse(stdout), details).toEqual({ before: proxies, after: proxies });
      }
    );
  });

  describe('ses.resolveHost(host)', () => {
    let customSession: Electron.Session;

    beforeEach(async () => {
      customSession = session.fromPartition('resolvehost');
    });

    afterEach(() => {
      customSession = null as any;
    });

    it('resolves ipv4.localhost2', async () => {
      const { endpoints } = await customSession.resolveHost('ipv4.localhost2');
      expect(endpoints).toBeInstanceOf(Array);
      expect(endpoints).toHaveLength(1);
      expect(endpoints[0].family).toBe('ipv4');
      expect(endpoints[0].address).toBe('10.0.0.1');
    });

    it('fails to resolve AAAA record for ipv4.localhost2', async () => {
      await expect(
        customSession.resolveHost('ipv4.localhost2', {
          queryType: 'AAAA'
        })
      ).rejects.toThrow(/net::ERR_NAME_NOT_RESOLVED/);
    });

    it('resolves ipv6.localhost2', async () => {
      const { endpoints } = await customSession.resolveHost('ipv6.localhost2');
      expect(endpoints).toBeInstanceOf(Array);
      expect(endpoints).toHaveLength(1);
      expect(endpoints[0].family).toBe('ipv6');
      expect(endpoints[0].address).toBe('::1');
    });

    it('fails to resolve A record for ipv6.localhost2', async () => {
      await expect(
        customSession.resolveHost('notfound.localhost2', {
          queryType: 'A'
        })
      ).rejects.toThrow(/net::ERR_NAME_NOT_RESOLVED/);
    });

    it('fails to resolve notfound.localhost2', async () => {
      await expect(customSession.resolveHost('notfound.localhost2')).rejects.toThrow(/net::ERR_NAME_NOT_RESOLVED/);
    });
  });

  describe('ses.getBlobData()', () => {
    const scheme = 'cors-blob';
    const protocol = session.defaultSession.protocol;
    const url = `${scheme}://host`;
    afterAll(async () => {
      await protocol.unregisterProtocol(scheme);
    });
    afterEach(closeAllWindows);

    it('returns blob data for uuid', () =>
      new Promise<void>((resolve, reject) => {
        const done = (error?: unknown) => (error ? reject(error) : resolve());
        const postData = JSON.stringify({
          type: 'blob',
          value: 'hello'
        });
        const content = `<html>
                       <script>
                       let fd = new FormData();
                       fd.append('file', new Blob(['${postData}'], {type:'application/json'}));
                       fetch('${url}', {method:'POST', body: fd });
                       </script>
                       </html>`;

        protocol.registerStringProtocol(scheme, (request, callback) => {
          try {
            if (request.method === 'GET') {
              callback({ data: content, mimeType: 'text/html' });
            } else if (request.method === 'POST') {
              const uuid = request.uploadData![1].blobUUID;
              expect(uuid).toBeTypeOf('string');
              session.defaultSession.getBlobData(uuid!).then((result) => {
                try {
                  expect(result.toString()).toBe(postData);
                  done();
                } catch (e) {
                  done(e);
                }
              });
            }
          } catch (e) {
            done(e);
          }
        });
        const w = new BrowserWindow({ show: false });
        w.loadURL(url);
      }));
  });

  describe('ses.getBlobData() (gc)', () => {
    const scheme = 'cors-blob';
    const protocol = session.defaultSession.protocol;

    const waitForBlobDataRejection = (uuid: string) =>
      waitUntil(async () => {
        const attempt = session.defaultSession
          .getBlobData(uuid)
          .then(() => false)
          .catch((error) => String(error).includes('Could not get blob data handle'));
        const deadline = setTimeout(1000).then(() => false);
        const rejected = await Promise.race([attempt, deadline]);
        return rejected;
      });

    const makeContent = (url: string, postData: string) => `<html>
                       <script>
                       let fd = new FormData();
                       fd.append('file', new Blob(['${postData}'], {type:'application/json'}));
                       fetch('${url}', {method:'POST', body: fd });
                       </script>
                       </html>`;

    const registerPostHandler = (scheme: string, content: string, onDataPipe: (dataPipe: unknown) => void) =>
      new Promise<{ uuid: string }>((resolve, reject) => {
        protocol.registerStringProtocol(scheme, (request, callback) => {
          try {
            if (request.method === 'GET') {
              callback({ data: content, mimeType: 'text/html' });
            } else if (request.method === 'POST') {
              const uploadData = request.uploadData as any;
              const uuid: string = uploadData[1].blobUUID;
              const dataPipe = uploadData[1].dataPipe;
              expect(dataPipe).toBeTruthy();
              onDataPipe(dataPipe);
              resolve({ uuid });
              callback('');
            }
          } catch (error) {
            reject(error);
          }
        });
      });

    afterEach(closeAllWindows);

    it('keeps blob data alive while wrapper is referenced', async () => {
      const url = `${scheme}://gc-alive-${Date.now()}`;
      const postData = 'payload';
      const content = makeContent(url, postData);

      let heldDataPipe: unknown = null;
      const postInfo = registerPostHandler(scheme, content, (dataPipe) => {
        heldDataPipe = dataPipe;
      });
      try {
        const w = new BrowserWindow({ show: false });
        await w.loadURL(url);

        const { uuid } = await postInfo;
        await collectGarbage();

        const result = await session.defaultSession.getBlobData(uuid);
        expect(result.toString()).toBe(postData);
        expect(heldDataPipe).toBeTruthy();
      } finally {
        await protocol.unregisterProtocol(scheme);
      }
    });

    it('rejects after wrapper is collected', async () => {
      const url = `${scheme}://gc-released-${Date.now()}`;
      const postData = 'payload';
      const content = makeContent(url, postData);

      let heldDataPipe: unknown = null;
      const postInfo = registerPostHandler(scheme, content, (dataPipe) => {
        heldDataPipe = dataPipe;
      });
      try {
        const w = new BrowserWindow({ show: false });
        await w.loadURL(url);

        const { uuid } = await postInfo;
        expect(heldDataPipe).toBeTruthy();
        const weak = new WeakRef(heldDataPipe as object);
        heldDataPipe = null;

        const collected = await collectGarbage(() => weak.deref() === undefined);
        expect(collected, 'data pipe should be garbage collected').toBe(true);
        await waitForBlobDataRejection(uuid);
      } finally {
        await protocol.unregisterProtocol(scheme);
      }
    });
  });

  describe('ses.getBlobData2()', () => {
    const scheme = 'cors-blob';
    const protocol = session.defaultSession.protocol;
    const url = `${scheme}://host`;
    afterAll(async () => {
      await protocol.unregisterProtocol(scheme);
    });
    afterEach(closeAllWindows);

    it('returns blob data for uuid', () =>
      new Promise<void>((resolve, reject) => {
        const done = (error?: unknown) => (error ? reject(error) : resolve());
        const content = `<html>
                       <script>
                       let fd = new FormData();
                       fd.append("data", new Blob(new Array(65_537).fill('a')));
                       fetch('${url}', {method:'POST', body: fd });
                       </script>
                       </html>`;

        protocol.registerStringProtocol(scheme, (request, callback) => {
          try {
            if (request.method === 'GET') {
              callback({ data: content, mimeType: 'text/html' });
            } else if (request.method === 'POST') {
              const uuid = request.uploadData![1].blobUUID;
              expect(uuid).toBeTypeOf('string');
              session.defaultSession.getBlobData(uuid!).then((result) => {
                try {
                  const data = new Array(65_537).fill('a');
                  expect(result.toString()).toBe(data.join(''));
                  done();
                } catch (e) {
                  done(e);
                }
              });
            }
          } catch (e) {
            done(e);
          }
        });
        const w = new BrowserWindow({ show: false });
        w.loadURL(url);
      }));
  });

  describe('ses.setCertificateVerifyProc(callback)', () => {
    let server: http.Server;
    let serverUrl: string;

    beforeEach(async () => {
      const certPath = path.join(fixtures, 'certificates');
      const options = {
        key: fs.readFileSync(path.join(certPath, 'server.key')),
        cert: fs.readFileSync(path.join(certPath, 'server.pem')),
        ca: [
          fs.readFileSync(path.join(certPath, 'rootCA.pem')),
          fs.readFileSync(path.join(certPath, 'intermediateCA.pem'))
        ],
        rejectUnauthorized: false
      };

      server = https.createServer(options, (req, res) => {
        res.writeHead(200);
        res.end('<title>hello</title>');
      });
      serverUrl = (await listen(server)).url;
    });

    afterEach(
      () =>
        new Promise<void>((resolve, reject) => {
          const done = (error?: unknown) => (error ? reject(error) : resolve());
          server.close(done);
        })
    );
    afterEach(closeAllWindows);

    it('accepts the request when the callback is called with 0', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      let validate: () => void;
      ses.setCertificateVerifyProc(({ hostname, verificationResult, errorCode }, callback) => {
        if (hostname !== '127.0.0.1') return callback(-3);
        validate = () => {
          expect(['net::ERR_CERT_AUTHORITY_INVALID', 'net::ERR_CERT_COMMON_NAME_INVALID']).toContain(
            verificationResult
          );
          expect([-202, -200]).toContain(errorCode);
        };
        callback(0);
      });

      const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
      await w.loadURL(serverUrl);
      expect(w.webContents.getTitle()).toBe('hello');
      expect(validate!).not.toBeUndefined();
      validate!();
    });

    it('rejects the request when the callback is called with -2', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      let validate: () => void;
      ses.setCertificateVerifyProc(({ hostname, certificate, verificationResult, isIssuedByKnownRoot }, callback) => {
        if (hostname !== '127.0.0.1') return callback(-3);
        validate = () => {
          expect(certificate.issuerName).toBe('Intermediate CA');
          expect(certificate.subjectName).toBe('localhost');
          expect(certificate.issuer.commonName).toBe('Intermediate CA');
          expect(certificate.subject.commonName).toBe('localhost');
          expect(certificate.issuerCert.issuer.commonName).toBe('Root CA');
          expect(certificate.issuerCert.subject.commonName).toBe('Intermediate CA');
          expect(certificate.issuerCert.issuerCert.issuer.commonName).toBe('Root CA');
          expect(certificate.issuerCert.issuerCert.subject.commonName).toBe('Root CA');
          expect(certificate.issuerCert.issuerCert.issuerCert).toBe(undefined);
          expect(['net::ERR_CERT_AUTHORITY_INVALID', 'net::ERR_CERT_COMMON_NAME_INVALID']).toContain(
            verificationResult
          );
          expect(isIssuedByKnownRoot).toBe(false);
        };
        callback(-2);
      });

      const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
      await expect(w.loadURL(serverUrl)).rejects.toThrow(/ERR_FAILED/);
      expect(validate!).not.toBeUndefined();
      validate!();
    });

    it('saves cached results', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      let numVerificationRequests = 0;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        numVerificationRequests++;
        callback(-2);
      });

      const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
      await expect(w.loadURL(serverUrl), 'first load').rejects.toThrow(/ERR_FAILED/);
      await once(w.webContents, 'did-stop-loading');
      await expect(w.loadURL(serverUrl + '/test'), 'second load').rejects.toThrow(/ERR_FAILED/);
      expect(numVerificationRequests).toBe(1);
    });

    it('applies the callback result to a connection that starts while an earlier verification of the same certificate is waiting on the callback', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());
      let numVerificationRequests = 0;
      let second: Promise<string> | undefined;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        numVerificationRequests++;
        if (numVerificationRequests === 1) {
          // A new connection opened while this callback is still pending
          // coalesces onto the in-flight verification in CoalescingCertVerifier
          // and receives this callback's decision rather than bypassing it.
          second = ses.fetch(`${serverUrl}/second`).then((r) => r.text());
          setTimeout(500).then(() => callback(0));
        } else {
          callback(0);
        }
      });

      await expect(ses.fetch(`${serverUrl}/first`).then((r) => r.text())).resolves.toBe('<title>hello</title>');
      await expect(second!).resolves.toBe('<title>hello</title>');
      expect(numVerificationRequests).toBe(1);
    });

    it('uses Chromium verification result when the callback is called with -3', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      let sawError = false;
      ses.setCertificateVerifyProc(({ hostname, errorCode }, callback) => {
        if (hostname === '127.0.0.1') {
          sawError = errorCode < 0;
        }
        callback(-3);
      });

      await expect(ses.fetch(serverUrl)).rejects.toThrow(/ERR_CERT_/);
      expect(sawError).toBe(true);
    });

    it('maps invalid callback error codes to ERR_FAILED without crashing or hanging', async () => {
      for (const invalidCode of [-1, 1, -110, -183, -209, -809, -999, -5000]) {
        const ses = session.fromPartition(`${Math.random()}`);
        defer(() => ses.closeAllConnections());
        ses.setCertificateVerifyProc((e, callback) => {
          if (e.hostname !== '127.0.0.1') return callback(-3);
          callback(invalidCode);
        });

        await expect(ses.fetch(serverUrl)).rejects.toThrow(/ERR_FAILED/);
      }
    });

    it('propagates specific certificate error codes returned by the callback', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        // -206 is net::ERR_CERT_REVOKED.
        callback(-206);
      });

      await expect(ses.fetch(serverUrl)).rejects.toThrow(/ERR_CERT_REVOKED/);
    });

    it('invalidates cached results when the verify proc is replaced', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());
      let firstCalls = 0;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        firstCalls++;
        callback(0);
      });

      await expect(ses.fetch(`${serverUrl}/first`).then((r) => r.text())).resolves.toBe('<title>hello</title>');
      expect(firstCalls).toBe(1);

      let secondCalls = 0;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        secondCalls++;
        callback(-2);
      });

      await expect(ses.fetch(`${serverUrl}/second`)).rejects.toThrow(/ERR_FAILED/);
      expect(secondCalls).toBe(1);
      expect(firstCalls).toBe(1);
    });

    it('reverts to default verification and invalidates cache when cleared with null', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        callback(0);
      });

      await expect(ses.fetch(`${serverUrl}/first`).then((r) => r.text())).resolves.toBe('<title>hello</title>');

      ses.setCertificateVerifyProc(null);

      await expect(ses.fetch(`${serverUrl}/second`)).rejects.toThrow(/ERR_CERT_/);
    });

    it('invalidates cached default verification failure when a verify proc is installed', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());

      await expect(ses.fetch(`${serverUrl}/first`)).rejects.toThrow(/ERR_CERT_/);

      let procCalls = 0;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        procCalls++;
        callback(0);
      });

      await expect(ses.fetch(`${serverUrl}/second`).then((r) => r.text())).resolves.toBe('<title>hello</title>');
      expect(procCalls).toBe(1);
    });

    it('re-verifies an in-flight handshake when the verify proc is replaced', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());
      let releaseFirst!: () => void;
      let firstCalled!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        firstCalled = resolve;
      });

      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        firstCalled();
        releaseFirst = () => callback(0);
      });

      const firstFetch = ses.fetch(`${serverUrl}/first`);
      await firstStarted;

      let secondCalls = 0;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        secondCalls++;
        callback(-2);
      });

      // OnCertVerifierChanged aborts the unbound connecting socket job and
      // re-verifies the handshake with the new verify proc.
      await expect(firstFetch).rejects.toThrow(/ERR_FAILED/);
      expect(secondCalls).toBe(1);

      // Invoking the stale callback from the cancelled first verification must
      // be a no-op and must not poison the cache for subsequent requests.
      releaseFirst();
      await expect(ses.fetch(`${serverUrl}/second`)).rejects.toThrow(/ERR_FAILED/);
      expect(secondCalls).toBe(1);
    });

    it('ignores a superseded callback invoked synchronously after replacing the verify proc', async () => {
      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());

      let secondCalls = 0;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        ses.setCertificateVerifyProc((e2, cb2) => {
          if (e2.hostname !== '127.0.0.1') return cb2(-3);
          secondCalls++;
          cb2(-2);
        });
        // Calling the superseded proc's callback synchronously must not approve
        // the connection under the replaced proc or abort before retry.
        callback(0);
      });

      await expect(ses.fetch(serverUrl)).rejects.toThrow(/ERR_FAILED/);
      await expect(ses.fetch(`${serverUrl}/after`)).rejects.toThrow(/ERR_FAILED/);
      expect(secondCalls).toBe(1);
    });

    it('re-evaluates an in-flight WebSocket handshake when the verify proc is replaced', async () => {
      const wss = new WebSocketServer({ server, perMessageDeflate: false });
      defer(() => new Promise<void>((resolve) => wss.close(() => resolve())));

      const ses = session.fromPartition(`${Math.random()}`);
      defer(() => ses.closeAllConnections());

      let firstCalled!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        firstCalled = resolve;
      });
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        // Deliberately leave this callback uncalled; replacing the proc must
        // supersede it and re-evaluate the surviving wss:// handshake.
        firstCalled();
      });

      const ws = new net.WebSocket(serverUrl.replace(/^https:/, 'wss:'), { session: ses });
      defer(() => ws.close());
      const opened = new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('WebSocket handshake failed')), { once: true });
      });

      await firstStarted;

      let secondCalls = 0;
      ses.setCertificateVerifyProc((e, callback) => {
        if (e.hostname !== '127.0.0.1') return callback(-3);
        secondCalls++;
        callback(0);
      });

      await opened;
      expect(secondCalls).toBe(1);
    });

    it('does not cancel requests in other sessions', async () => {
      const ses1 = session.fromPartition(`${Math.random()}`);
      ses1.setCertificateVerifyProc((opts, cb) => cb(0));
      const ses2 = session.fromPartition(`${Math.random()}`);

      const req = net.request({ url: serverUrl, session: ses1, credentials: 'include' });
      req.end();
      setTimeout().then(() => {
        ses2.setCertificateVerifyProc((opts, callback) => callback(0));
      });
      await new Promise<void>((resolve, reject) => {
        req.on('error', (err) => {
          reject(err);
        });
        req.on('response', () => {
          resolve();
        });
      });
    });
  });

  describe('ses.clearAuthCache()', () => {
    it('can clear http auth info from cache', async () => {
      const ses = session.fromPartition('auth-cache');
      const server = http.createServer((req, res) => {
        const credentials = parseBasicAuth(req);
        if (!credentials || credentials.name !== 'test' || credentials.pass !== 'test') {
          res.statusCode = 401;
          res.setHeader('WWW-Authenticate', 'Basic realm="Restricted"');
          res.end();
        } else {
          res.end('authenticated');
        }
      });
      defer(() => {
        server.close();
      });
      const { port } = await listen(server);
      const fetch = (url: string) =>
        new Promise((resolve, reject) => {
          const request = net.request({ url, session: ses });
          request.on('response', (response) => {
            let data: string | null = null;
            response.on('data', (chunk) => {
              if (!data) {
                data = '';
              }
              data += chunk;
            });
            response.on('end', () => {
              if (!data) {
                reject(new Error('Empty response'));
              } else {
                resolve(data);
              }
            });
            response.on('error', (error: any) => {
              reject(new Error(error));
            });
          });
          request.on('error', (error: any) => {
            reject(new Error(error));
          });
          request.end();
        });
      // the first time should throw due to unauthenticated
      await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
      // passing the password should let us in
      expect(await fetch(`http://test:test@127.0.0.1:${port}`)).toBe('authenticated');
      // subsequently, the credentials are cached
      expect(await fetch(`http://127.0.0.1:${port}`)).toBe('authenticated');
      await ses.clearAuthCache();
      // once the cache is cleared, we should get an error again
      await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
    });
  });

  describe('DownloadItem', () => {
    const mockPDF = Buffer.alloc(1024 * 1024 * 5);
    const downloadFilePath = path.join(import.meta.dirname, '..', 'fixtures', 'mock.pdf');
    const protocolName = 'custom-dl';
    const contentDisposition = 'inline; filename="mock.pdf"';
    let port: number;
    let downloadServer: http.Server;

    beforeAll(async () => {
      downloadServer = http.createServer((req, res) => {
        res.writeHead(200, {
          'Content-Length': mockPDF.length,
          'Content-Type': 'application/pdf',
          'Content-Disposition': req.url === '/?testFilename' ? 'inline' : contentDisposition
        });
        res.end(mockPDF);
      });
      port = (await listen(downloadServer)).port;
    });

    afterAll(async () => {
      await new Promise((resolve) => downloadServer.close(resolve));
    });

    afterEach(closeAllWindows);

    const isPathEqual = (path1: string, path2: string) => {
      return path.relative(path1, path2) === '';
    };
    const assertDownload = (state: string, item: Electron.DownloadItem, isCustom = false) => {
      expect(state).toBe('completed');
      expect(item.getFilename()).toBe('mock.pdf');
      expect(path.isAbsolute(item.savePath)).toBe(true);
      expect(isPathEqual(item.savePath, downloadFilePath)).toBe(true);
      if (isCustom) {
        expect(item.getURL()).toBe(`${protocolName}://item`);
      } else {
        expect(item.getURL()).toBe(`${url}:${port}/`);
      }
      expect(item.getMimeType()).toBe('application/pdf');
      expect(item.getReceivedBytes()).toBe(mockPDF.length);
      expect(item.getTotalBytes()).toBe(mockPDF.length);
      expect(item.getContentDisposition()).toBe(contentDisposition);
      expect(fs.existsSync(downloadFilePath)).toBe(true);
      fs.unlinkSync(downloadFilePath);
    };

    describe('session.downloadURL', () => {
      let server: http.Server;
      afterEach(() => {
        if (server) {
          server.close();
          server = null as unknown as http.Server;
        }
      });
      it('can perform a download', async () => {
        const willDownload = once(session.defaultSession, 'will-download');
        session.defaultSession.downloadURL(`${url}:${port}`);
        const [, item] = await willDownload;
        item.savePath = downloadFilePath;
        const [, state] = await once(item, 'done');
        assertDownload(state, item);
      });

      it('can perform a download with a valid auth header', async () => {
        server = http.createServer((req, res) => {
          const { authorization } = req.headers;
          if (!authorization || authorization !== 'Basic i-am-an-auth-header') {
            res.statusCode = 401;
            res.setHeader('WWW-Authenticate', 'Basic realm="Restricted"');
            res.end();
          } else {
            res.writeHead(200, {
              'Content-Length': mockPDF.length,
              'Content-Type': 'application/pdf',
              'Content-Disposition': req.url === '/?testFilename' ? 'inline' : contentDisposition
            });
            res.end(mockPDF);
          }
        });

        const { port } = await listen(server);

        const downloadDone: Promise<Electron.DownloadItem> = new Promise((resolve) => {
          session.defaultSession.once('will-download', (e, item) => {
            item.savePath = downloadFilePath;
            item.on('done', () => {
              try {
                resolve(item);
              } catch {}
            });
          });
        });

        session.defaultSession.downloadURL(`${url}:${port}`, {
          headers: {
            Authorization: 'Basic i-am-an-auth-header'
          }
        });

        const today = Math.floor(Date.now() / 1000);
        const item = await downloadDone;
        expect(item.getState()).toBe('completed');
        expect(item.getFilename()).toBe('mock.pdf');
        expect(item.getMimeType()).toBe('application/pdf');
        expect(item.getReceivedBytes()).toBe(mockPDF.length);
        expect(item.getTotalBytes()).toBe(mockPDF.length);
        expect(item.getPercentComplete()).toBe(100);
        expect(item.getCurrentBytesPerSecond()).toBe(0);
        expect(item.getContentDisposition()).toBe(contentDisposition);

        const start = item.getStartTime();
        const end = item.getEndTime();
        expect(start).toBeGreaterThan(today);
        expect(end).toBeGreaterThan(start);
      });

      it('throws when called with invalid headers', () => {
        expect(() => {
          session.defaultSession.downloadURL(`${url}:${port}`, {
            // @ts-ignore this line is intentionally incorrect
            headers: 'i-am-a-bad-header'
          });
        }).toThrow(/Invalid value for headers - must be an object/);
      });

      it('correctly handles a download with an invalid auth header', async () => {
        server = http.createServer((req, res) => {
          const { authorization } = req.headers;
          if (!authorization || authorization !== 'Basic i-am-an-auth-header') {
            res.statusCode = 401;
            res.setHeader('WWW-Authenticate', 'Basic realm="Restricted"');
            res.end();
          } else {
            res.writeHead(200, {
              'Content-Length': mockPDF.length,
              'Content-Type': 'application/pdf',
              'Content-Disposition': req.url === '/?testFilename' ? 'inline' : contentDisposition
            });
            res.end(mockPDF);
          }
        });

        const { port } = await listen(server);

        const downloadFailed: Promise<Electron.DownloadItem> = new Promise((resolve) => {
          session.defaultSession.once('will-download', (_, item) => {
            item.savePath = downloadFilePath;
            item.on('done', (e, state) => {
              console.log(state);
              try {
                resolve(item);
              } catch {}
            });
          });
        });

        session.defaultSession.downloadURL(`${url}:${port}`, {
          headers: {
            Authorization: 'wtf-is-this'
          }
        });

        const item = await downloadFailed;
        expect(item.getState()).toBe('interrupted');
        expect(item.getReceivedBytes()).toBe(0);
        expect(item.getTotalBytes()).toBe(0);
      });
    });

    describe('webContents.downloadURL', () => {
      let server: http.Server;
      afterEach(() => {
        if (server) {
          server.close();
          server = null as unknown as http.Server;
        }
      });
      it('can perform a download', async () => {
        const w = new BrowserWindow({ show: false });
        const willDownload = once(w.webContents.session, 'will-download');
        w.webContents.downloadURL(`${url}:${port}`);
        const [, item] = await willDownload;
        item.savePath = downloadFilePath;
        const [, state] = await once(item, 'done');
        assertDownload(state, item);
      });

      it('can perform a download with a valid auth header', async () => {
        server = http.createServer((req, res) => {
          const { authorization } = req.headers;
          if (!authorization || authorization !== 'Basic i-am-an-auth-header') {
            res.statusCode = 401;
            res.setHeader('WWW-Authenticate', 'Basic realm="Restricted"');
            res.end();
          } else {
            res.writeHead(200, {
              'Content-Length': mockPDF.length,
              'Content-Type': 'application/pdf',
              'Content-Disposition': req.url === '/?testFilename' ? 'inline' : contentDisposition
            });
            res.end(mockPDF);
          }
        });

        const { port } = await listen(server);

        const w = new BrowserWindow({ show: false });
        const downloadDone: Promise<Electron.DownloadItem> = new Promise((resolve) => {
          w.webContents.session.once('will-download', (e, item) => {
            item.savePath = downloadFilePath;
            item.on('done', () => {
              try {
                resolve(item);
              } catch {}
            });
          });
        });

        w.webContents.downloadURL(`${url}:${port}`, {
          headers: {
            Authorization: 'Basic i-am-an-auth-header'
          }
        });

        const item = await downloadDone;
        expect(item.getState()).toBe('completed');
        expect(item.getFilename()).toBe('mock.pdf');
        expect(item.getMimeType()).toBe('application/pdf');
        expect(item.getReceivedBytes()).toBe(mockPDF.length);
        expect(item.getTotalBytes()).toBe(mockPDF.length);
        expect(item.getContentDisposition()).toBe(contentDisposition);
      });

      it('can perform a download with referer header', async () => {
        const server = http.createServer((req, res) => {
          const { referer } = req.headers;
          if (!referer || !referer.startsWith('http://www.electronjs.org')) {
            res.statusCode = 403;
            res.end();
          } else {
            res.writeHead(200, {
              'Content-Length': mockPDF.length,
              'Content-Type': 'application/pdf',
              'Content-Disposition': req.url === '/?testFilename' ? 'inline' : contentDisposition
            });
            res.end(mockPDF);
          }
        });

        const { port } = await listen(server);

        const w = new BrowserWindow({ show: false });
        const downloadDone: Promise<Electron.DownloadItem> = new Promise((resolve) => {
          w.webContents.session.once('will-download', (e, item) => {
            item.savePath = downloadFilePath;
            item.on('done', () => {
              try {
                resolve(item);
              } catch {}
            });
          });
        });

        w.webContents.downloadURL(`${url}:${port}`, {
          headers: {
            // Setting a Referer header with HTTPS scheme while the download URL's
            // scheme is HTTP might lead to download failure.
            referer: 'http://www.electronjs.org'
          }
        });

        const item = await downloadDone;
        expect(item.getState()).toBe('completed');
        expect(item.getFilename()).toBe('mock.pdf');
        expect(item.getMimeType()).toBe('application/pdf');
        expect(item.getReceivedBytes()).toBe(mockPDF.length);
        expect(item.getTotalBytes()).toBe(mockPDF.length);
        expect(item.getContentDisposition()).toBe(contentDisposition);
      });

      it('throws when called with invalid headers', () => {
        const w = new BrowserWindow({ show: false });
        expect(() => {
          w.webContents.downloadURL(`${url}:${port}`, {
            // @ts-ignore this line is intentionally incorrect
            headers: 'i-am-a-bad-header'
          });
        }).toThrow(/Invalid value for headers - must be an object/);
      });

      it('correctly handles a download and an invalid auth header', async () => {
        server = http.createServer((req, res) => {
          const { authorization } = req.headers;
          if (!authorization || authorization !== 'Basic i-am-an-auth-header') {
            res.statusCode = 401;
            res.setHeader('WWW-Authenticate', 'Basic realm="Restricted"');
            res.end();
          } else {
            res.writeHead(200, {
              'Content-Length': mockPDF.length,
              'Content-Type': 'application/pdf',
              'Content-Disposition': req.url === '/?testFilename' ? 'inline' : contentDisposition
            });
            res.end(mockPDF);
          }
        });

        const { port } = await listen(server);

        const w = new BrowserWindow({ show: false });
        const downloadFailed: Promise<Electron.DownloadItem> = new Promise((resolve) => {
          w.webContents.session.once('will-download', (_, item) => {
            item.savePath = downloadFilePath;
            item.on('done', (e, state) => {
              console.log(state);
              try {
                resolve(item);
              } catch {}
            });
          });
        });

        w.webContents.downloadURL(`${url}:${port}`, {
          headers: {
            Authorization: 'wtf-is-this'
          }
        });

        const item = await downloadFailed;
        expect(item.getState()).toBe('interrupted');
        expect(item.getReceivedBytes()).toBe(0);
        expect(item.getTotalBytes()).toBe(0);
      });

      it('can download from custom protocols', async () => {
        const protocol = session.defaultSession.protocol;
        const handler = (ignoredError: any, callback: Function) => {
          callback({ url: `${url}:${port}` });
        };
        protocol.registerHttpProtocol(protocolName, handler);
        defer(() => protocol.unregisterProtocol(protocolName));
        const w = new BrowserWindow({ show: false });
        const willDownload = once(w.webContents.session, 'will-download');
        w.webContents.downloadURL(`${protocolName}://item`);
        const [, item] = await willDownload;
        item.savePath = downloadFilePath;
        const [, state] = await once(item, 'done');
        assertDownload(state, item, true);
      });

      it('can cancel download', async () => {
        const w = new BrowserWindow({ show: false });
        const willDownload = once(w.webContents.session, 'will-download');
        w.webContents.downloadURL(`${url}:${port}/`);
        const [, item] = await willDownload;
        item.savePath = downloadFilePath;
        const itemDone = once(item, 'done');
        item.cancel();
        const [, state] = await itemDone;
        expect(state).toBe('cancelled');
        expect(item.getFilename()).toBe('mock.pdf');
        expect(item.getMimeType()).toBe('application/pdf');
        expect(item.getReceivedBytes()).toBe(0);
        expect(item.getTotalBytes()).toBe(mockPDF.length);
        expect(item.getContentDisposition()).toBe(contentDisposition);
      });

      ifit(process.platform !== 'win32')('can generate a default filename', async () => {
        const w = new BrowserWindow({ show: false });
        const willDownload = once(w.webContents.session, 'will-download');
        w.webContents.downloadURL(`${url}:${port}/?testFilename`);
        const [, item] = await willDownload;
        item.savePath = downloadFilePath;
        const itemDone = once(item, 'done');
        item.cancel();
        await itemDone;
        expect(item.getFilename()).toBe('download.pdf');
      });

      it('can set options for the save dialog', async () => {
        const filePath = path.join(import.meta.dirname, 'fixtures', 'mock.pdf');
        const options = {
          window: null,
          title: 'title',
          message: 'message',
          buttonLabel: 'buttonLabel',
          nameFieldLabel: 'nameFieldLabel',
          defaultPath: '/',
          filters: [
            {
              name: '1',
              extensions: ['.1', '.2']
            },
            {
              name: '2',
              extensions: ['.3', '.4', '.5']
            }
          ],
          showsTagField: true,
          securityScopedBookmarks: true
        };

        const w = new BrowserWindow({ show: false });
        const willDownload = once(w.webContents.session, 'will-download');
        w.webContents.downloadURL(`${url}:${port}`);
        const [, item] = await willDownload;
        item.setSavePath(filePath);
        item.setSaveDialogOptions(options);
        const itemDone = once(item, 'done');
        item.cancel();
        await itemDone;
        expect(item.getSaveDialogOptions()).toEqual(options);
      });

      describe('when a save path is specified and the URL is unavailable', () => {
        it('does not display a save dialog and reports the done state as interrupted', async () => {
          const w = new BrowserWindow({ show: false });
          const willDownload = once(w.webContents.session, 'will-download');
          w.webContents.downloadURL(`file://${path.join(import.meta.dirname, 'does-not-exist.txt')}`);
          const [, item] = await willDownload;
          item.savePath = downloadFilePath;
          if (item.getState() === 'interrupted') {
            item.resume();
          }
          const [, state] = await once(item, 'done');
          expect(state).toBe('interrupted');
        });
      });
    });

    describe('WebView.downloadURL', () => {
      it('can perform a download', async () => {
        const w = new BrowserWindow({ show: false, webPreferences: { webviewTag: true } });
        await w.loadURL('about:blank');
        function webviewDownload({ fixtures, url, port }: { fixtures: string; url: string; port: string }) {
          const webview = new (window as any).WebView();
          webview.addEventListener('did-finish-load', () => {
            webview.downloadURL(`${url}:${port}/`);
          });
          webview.src = `file://${fixtures}/api/blank.html`;
          document.body.appendChild(webview);
        }
        const done: Promise<[string, Electron.DownloadItem]> = new Promise((resolve) => {
          w.webContents.session.once('will-download', function (e, item) {
            item.savePath = downloadFilePath;
            item.on('done', function (e, state) {
              resolve([state, item]);
            });
          });
        });
        await w.webContents.executeJavaScript(`(${webviewDownload})(${JSON.stringify({ fixtures, url, port })})`);
        const [state, item] = await done;
        assertDownload(state, item);
      });
    });

    // With no save path set in 'will-download', the download asks for one
    // through the mock xdg-desktop-portal FileChooser that script/dbus_mock.py
    // hosts on the fake session bus. The mock answers with the path queued
    // through QueueResponse, or cancels when nothing is queued.
    ifdescribe(
      process.platform === 'linux' &&
        process.arch !== 'ia32' &&
        !process.arch.startsWith('arm') &&
        !!process.env.DBUS_SESSION_BUS_ADDRESS
    )('save dialog (Linux portal)', { tags: ['serial'] }, () => {
      let bus: any;
      let getCalls: () => Promise<any[]>;
      let clearCalls: () => Promise<void>;
      let queueResponse: (uris: string[]) => Promise<void>;
      let clearQueuedResponses: () => Promise<void>;

      beforeAll(async () => {
        bus = dbus.sessionBus();
        const service = bus.getService('org.freedesktop.portal.Desktop');
        const getInterface = promisify(service.getInterface.bind(service));
        const mock: any = await getInterface('/org/freedesktop/portal/desktop', 'org.freedesktop.DBus.Mock');
        getCalls = promisify(mock.GetCalls.bind(mock));
        clearCalls = promisify(mock.ClearCalls.bind(mock));
        queueResponse = promisify(mock.QueueResponse.bind(mock));
        clearQueuedResponses = promisify(mock.ClearQueuedResponses.bind(mock));
      });

      afterAll(() => {
        bus?.connection.end();
      });

      beforeEach(async () => {
        await clearCalls();
      });

      // A call is [timestamp, methodName, [parent_window, title, options]];
      // args and dict values are [signature, [value]] variant pairs.
      const getSaveFileCall = async () => {
        const calls = (await getCalls()).filter((call) => call[1] === 'SaveFile');
        expect(calls).toHaveLength(1);
        const options: Record<string, any> = {};
        for (const entry of calls[0][2][2][1][0]) {
          options[entry[0]] = entry[1][1][0];
        }
        return { title: calls[0][2][1][1][0], options };
      };

      const download = async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: { session: session.fromPartition(`download-portal-${Math.random()}`) }
        });
        const willDownload = once(w.webContents.session, 'will-download');
        w.webContents.downloadURL(`${url}:${port}/`);
        const [, item] = await willDownload;
        const [, state] = await once(item, 'done');
        return { item, state };
      };

      it('saves to the path picked in the save dialog', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-portal-'));
        defer(() => fs.rmSync(dir, { recursive: true, force: true }));
        const target = path.join(dir, 'picked.pdf');
        defer(() => clearQueuedResponses());
        await queueResponse([pathToFileURL(target).href]);

        const { item, state } = await download();
        expect(state).toBe('completed');
        expect(item.savePath).toBe(target);
        expect(fs.statSync(target).size).toBe(mockPDF.length);

        const { title, options } = await getSaveFileCall();
        expect(title).toBe(`${url}:${port}/`);
        expect(options.current_name).toBe('mock.pdf');
      });

      it('is cancelled when the save dialog is cancelled', async () => {
        const { item, state } = await download();
        expect(state).toBe('cancelled');
        expect(item.savePath).toBe('');

        const { options } = await getSaveFileCall();
        expect(options.current_name).toBe('mock.pdf');
      });
    });
  });

  describe('ses.createInterruptedDownload(options)', () => {
    afterEach(closeAllWindows);
    it('can create an interrupted download item', async () => {
      const downloadFilePath = path.join(import.meta.dirname, '..', 'fixtures', 'mock.pdf');
      const options = {
        path: downloadFilePath,
        urlChain: ['http://127.0.0.1/'],
        mimeType: 'application/pdf',
        offset: 0,
        length: 5242880
      };
      const w = new BrowserWindow({ show: false });
      const p = once(w.webContents.session, 'will-download');
      w.webContents.session.createInterruptedDownload(options);
      const [, item] = await p;
      expect(item.getState()).toBe('interrupted');
      item.cancel();
      expect(item.getURLChain()).toEqual(options.urlChain);
      expect(item.getMimeType()).toBe(options.mimeType);
      expect(item.getReceivedBytes()).toBe(options.offset);
      expect(item.getTotalBytes()).toBe(options.length);
      expect(item.savePath).toBe(downloadFilePath);
    });

    it('can be resumed', async () => {
      const downloadFilePath = path.join(fixtures, 'logo.png');
      const rangeServer = http.createServer((req, res) => {
        const options = { root: fixtures };
        send(req, req.url!, options)
          .on('error', (error: any) => {
            throw error;
          })
          .pipe(res);
      });
      defer(() => {
        rangeServer.close();
      });
      try {
        const { url } = await listen(rangeServer);
        const w = new BrowserWindow({ show: false });
        const downloadCancelled: Promise<Electron.DownloadItem> = new Promise((resolve) => {
          w.webContents.session.once('will-download', function (e, item) {
            item.setSavePath(downloadFilePath);
            item.on('done', function () {
              resolve(item);
            });
            item.cancel();
          });
        });
        const downloadUrl = `${url}/assets/logo.png`;
        w.webContents.downloadURL(downloadUrl);
        const item = await downloadCancelled;
        expect(item.getState()).toBe('cancelled');

        const options = {
          path: item.savePath,
          urlChain: item.getURLChain(),
          mimeType: item.getMimeType(),
          offset: item.getReceivedBytes(),
          length: item.getTotalBytes(),
          lastModified: item.getLastModifiedTime(),
          eTag: item.getETag()
        };
        const downloadResumed: Promise<Electron.DownloadItem> = new Promise((resolve) => {
          w.webContents.session.once('will-download', function (e, item) {
            expect(item.getState()).toBe('interrupted');
            item.setSavePath(downloadFilePath);
            item.resume();
            item.on('done', function () {
              resolve(item);
            });
          });
        });
        w.webContents.session.createInterruptedDownload(options);
        const completedItem = await downloadResumed;
        expect(completedItem.getState()).toBe('completed');
        expect(completedItem.getFilename()).toBe('logo.png');
        expect(completedItem.savePath).toBe(downloadFilePath);
        expect(completedItem.getURL()).toBe(downloadUrl);
        expect(completedItem.getMimeType()).toBe('image/png');
        expect(completedItem.getReceivedBytes()).toBe(14022);
        expect(completedItem.getTotalBytes()).toBe(14022);
        expect(fs.existsSync(downloadFilePath)).toBe(true);
      } finally {
        rangeServer.close();
      }
    });

    it('resumes from the offset of a partial file at the save path', async () => {
      const sourcePath = path.join(fixtures, 'assets', 'logo.png');
      const source = fs.readFileSync(sourcePath);
      const offset = 4096;
      const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-resume-'));
      defer(() => fs.rmSync(downloadDir, { recursive: true, force: true }));
      // Electron writes partial data straight to the save path, so the
      // partial file has no .crdownload extension.
      const downloadFilePath = path.join(downloadDir, 'logo.png');
      fs.writeFileSync(downloadFilePath, source.subarray(0, offset));

      const rangeHeaders: (string | undefined)[] = [];
      const rangeServer = http.createServer((req, res) => {
        rangeHeaders.push(req.headers.range);
        send(req, req.url!, { root: fixtures, etag: false }).pipe(res);
      });
      defer(() => rangeServer.close());
      const { url } = await listen(rangeServer);

      const w = new BrowserWindow({ show: false });
      const resumed = new Promise<Electron.DownloadItem>((resolve) => {
        w.webContents.session.once('will-download', (e, item) => {
          item.on('done', () => resolve(item));
          item.resume();
        });
      });
      w.webContents.session.createInterruptedDownload({
        path: downloadFilePath,
        urlChain: [`${url}/assets/logo.png`],
        mimeType: 'image/png',
        offset,
        length: source.length,
        lastModified: fs.statSync(sourcePath).mtime.toUTCString()
      });
      const item = await resumed;
      expect(item.getState()).toBe('completed');
      expect(item.savePath).toBe(downloadFilePath);
      expect(rangeHeaders).toEqual([`bytes=${offset}-`]);
      expect(fs.readFileSync(downloadFilePath).equals(source)).toBe(true);
    });
  });

  describe('ses.setPermissionRequestHandler(handler)', () => {
    afterEach(closeAllWindows);
    // These tests are done on an http server because navigator.userAgentData
    // requires a secure context.
    let server: http.Server;
    let serverUrl: string;
    beforeAll(async () => {
      server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('');
      });
      serverUrl = (await listen(server)).url;
    });
    afterAll(() => {
      server.close();
    });

    it('cancels any pending requests when cleared', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          partition: 'very-temp-permission-handler',
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      const ses = w.webContents.session;
      ses.setPermissionRequestHandler(() => {
        ses.setPermissionRequestHandler(null);
      });

      ses.protocol.interceptStringProtocol('https', (req, cb) => {
        cb(`<html><script>(${remote})()</script></html>`);
      });

      const result = once(ipcMain, 'message');

      function remote() {
        (navigator as any).requestMIDIAccess({ sysex: true }).then(
          () => {},
          (err: any) => {
            require('electron').ipcRenderer.send('message', err.name);
          }
        );
      }

      await w.loadURL('https://myfakesite');

      const [, name] = await result;
      expect(name).toEqual('NotAllowedError');
    });

    it('successfully resolves when calling legacy getUserMedia', async () => {
      const ses = session.fromPartition('' + Math.random());
      ses.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(true);
      });

      const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
      await w.loadURL(serverUrl);
      const { ok, message } = await w.webContents.executeJavaScript(`
        new Promise((resolve, reject) => navigator.getUserMedia({
          video: true,
          audio: true,
        }, x => resolve({ok: x instanceof MediaStream}), e => reject({ok: false, message: e.message})))
      `);
      expect(ok, message).toBe(true);
    });

    it('successfully rejects when calling legacy getUserMedia', async () => {
      const ses = session.fromPartition('' + Math.random());
      ses.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(false);
      });

      const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
      await w.loadURL(serverUrl);
      await expect(
        w.webContents.executeJavaScript(`
        new Promise((resolve, reject) => navigator.getUserMedia({
          video: true,
          audio: true,
        }, x => resolve({ok: x instanceof MediaStream}), e => reject({ok: false, message: e.message})))
      `)
      ).rejects.toThrow('Permission denied');
    });
  });

  describe('ses.setPermissionCheckHandler(handler)', () => {
    afterEach(closeAllWindows);
    it('details provides requestingURL for mainFrame', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          partition: 'very-temp-permission-handler'
        }
      });
      const ses = w.webContents.session;
      const loadUrl = 'https://myfakesite/';
      let handlerDetails: Electron.PermissionCheckHandlerHandlerDetails;

      ses.protocol.interceptStringProtocol('https', (req, cb) => {
        cb("<html><script>console.log('test');</script></html>");
      });

      ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
        if (permission === 'clipboard-read') {
          handlerDetails = details;
          return true;
        }
        return false;
      });

      const readClipboardPermission: any = () => {
        return w.webContents.executeJavaScript(
          `
          navigator.permissions.query({name: 'clipboard-read'})
              .then(permission => permission.state).catch(err => err.message);
        `,
          true
        );
      };

      await w.loadURL(loadUrl);
      const state = await readClipboardPermission();
      expect(state).toBe('granted');
      expect(handlerDetails!.requestingUrl).toBe(loadUrl);
    });

    it('details provides requestingURL for cross origin subFrame', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          partition: 'very-temp-permission-handler'
        }
      });
      const ses = w.webContents.session;
      const loadUrl = 'https://myfakesite/';
      let handlerDetails: Electron.PermissionCheckHandlerHandlerDetails;

      ses.protocol.interceptStringProtocol('https', (req, cb) => {
        cb("<html><script>console.log('test');</script></html>");
      });

      ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
        if (permission === 'clipboard-read') {
          handlerDetails = details;
          return true;
        }
        return false;
      });

      const readClipboardPermission: any = (frame: WebFrameMain) => {
        return frame.executeJavaScript(
          `
          navigator.permissions.query({name: 'clipboard-read'})
              .then(permission => permission.state).catch(err => err.message);
        `,
          true
        );
      };

      await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
      const frameLoaded = once(w.webContents, 'did-frame-finish-load');
      await w.webContents.executeJavaScript(`
        var iframe = document.createElement('iframe');
        iframe.src = '${loadUrl}';
        iframe.allow = 'clipboard-read';
        document.body.appendChild(iframe);
        null;
      `);
      const [, , frameProcessId, frameRoutingId] = await frameLoaded;
      const state = await readClipboardPermission(webFrameMain.fromId(frameProcessId, frameRoutingId));
      expect(state).toBe('granted');
      expect(handlerDetails!.requestingUrl).toBe(loadUrl);
      expect(handlerDetails!.isMainFrame).toBe(false);
      expect(handlerDetails!.embeddingOrigin).toBe('file:///');
    });

    it('provides iframe origin as requestingOrigin for media check from cross-origin subFrame', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          partition: 'very-temp-permission-handler-media'
        }
      });
      const ses = w.webContents.session;
      const iframeUrl = 'https://myfakesite/';
      let capturedOrigin: string | undefined;
      let capturedIsMainFrame: boolean | undefined;
      let capturedRequestingUrl: string | undefined;
      let capturedSecurityOrigin: string | undefined;

      ses.protocol.interceptStringProtocol('https', (req, cb) => {
        cb('<html><body>iframe</body></html>');
      });

      ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
        if (permission === 'media') {
          capturedOrigin = requestingOrigin;
          capturedIsMainFrame = details.isMainFrame;
          capturedRequestingUrl = details.requestingUrl;
          capturedSecurityOrigin = (details as any).securityOrigin;
        }
        return false;
      });

      try {
        await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const frameLoaded = once(w.webContents, 'did-frame-finish-load');
        await w.webContents.executeJavaScript(`
          var iframe = document.createElement('iframe');
          iframe.src = '${iframeUrl}';
          iframe.allow = 'camera; microphone';
          document.body.appendChild(iframe);
          null;
        `);
        const [, , frameProcessId, frameRoutingId] = await frameLoaded;
        const frame = webFrameMain.fromId(frameProcessId, frameRoutingId)!;
        await frame.executeJavaScript(
          'navigator.mediaDevices.enumerateDevices().then(() => {}).catch(() => {});',
          true
        );

        expect(capturedOrigin).toBe(iframeUrl);
        expect(capturedIsMainFrame).toBe(false);
        expect(capturedRequestingUrl).toBe(iframeUrl);
        expect(capturedSecurityOrigin).toBe(iframeUrl);
      } finally {
        ses.protocol.uninterceptProtocol('https');
        ses.setPermissionCheckHandler(null);
      }
    });

    for (const [permission, api] of [
      ['hid', 'navigator.hid.requestDevice({ filters: [] })'],
      ['usb', 'navigator.usb.requestDevice({ filters: [] })']
    ] as const) {
      it(`provides iframe origin as requestingOrigin for ${permission} check from cross-origin subFrame`, async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            partition: `very-temp-permission-handler-${permission}`
          }
        });
        const ses = w.webContents.session;
        const iframeUrl = 'https://myfakesite/';
        let captured: { origin: string; webContents: Electron.WebContents | null; details: any } | undefined;

        ses.protocol.interceptStringProtocol('https', (req, cb) => {
          cb('<html><body>iframe</body></html>');
        });

        ses.setPermissionCheckHandler((wc, perm, requestingOrigin, details) => {
          if (perm === permission) {
            captured = { origin: requestingOrigin, webContents: wc, details };
          }
          return false;
        });

        try {
          await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
          const frameLoaded = once(w.webContents, 'did-frame-finish-load');
          await w.webContents.executeJavaScript(`
            var iframe = document.createElement('iframe');
            iframe.src = '${iframeUrl}';
            iframe.allow = '${permission}';
            document.body.appendChild(iframe);
            null;
          `);
          const [, , frameProcessId, frameRoutingId] = await frameLoaded;
          const frame = webFrameMain.fromId(frameProcessId, frameRoutingId)!;
          await frame.executeJavaScript(`${api}.then(() => {}).catch(() => {});`, true);

          expect(captured).not.toBeUndefined();
          expect(captured!.origin).toBe(iframeUrl);
          expect(captured!.webContents).toBe(w.webContents);
          expect(captured!.details.isMainFrame).toBe(false);
          expect(captured!.details.requestingUrl).toBe(iframeUrl);
          expect(captured!.details.securityOrigin).toBe(iframeUrl);
        } finally {
          ses.protocol.uninterceptProtocol('https');
          ses.setPermissionCheckHandler(null);
        }
      });
    }
  });

  describe('ses.isPersistent()', () => {
    afterEach(closeAllWindows);

    it('returns default session as persistent', () => {
      const w = new BrowserWindow({
        show: false
      });

      const ses = w.webContents.session;

      expect(ses.isPersistent()).toBe(true);
    });

    it('returns persist: session as persistent', () => {
      const ses = session.fromPartition(`persist:${Math.random()}`);
      expect(ses.isPersistent()).toBe(true);
    });

    it('returns temporary session as not persistent', () => {
      const ses = session.fromPartition(`${Math.random()}`);
      expect(ses.isPersistent()).toBe(false);
    });
  });

  describe('ses.setUserAgent()', () => {
    afterEach(closeAllWindows);

    it('can be retrieved with getUserAgent()', () => {
      const userAgent = 'test-agent';
      const ses = session.fromPartition('' + Math.random());
      ses.setUserAgent(userAgent);
      expect(ses.getUserAgent()).toBe(userAgent);
    });

    it('sets the User-Agent header for web requests made from renderers', async () => {
      const userAgent = 'test-agent';
      const ses = session.fromPartition('' + Math.random());
      ses.setUserAgent(userAgent, 'en-US,fr,de');
      const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
      let headers: http.IncomingHttpHeaders | null = null;
      const server = http.createServer((req, res) => {
        headers = req.headers;
        res.end();
        server.close();
      });
      const { url } = await listen(server);
      await w.loadURL(url);
      expect(headers!['user-agent']).toBe(userAgent);
      expect(headers!['accept-language']).toBe('en-US,fr;q=0.9,de;q=0.8');
    });
  });

  describe('session-created event', () => {
    it('is emitted when a session is created', async () => {
      const sessionCreated = once(app, 'session-created') as Promise<[any, Session]>;
      const session1 = session.fromPartition('' + Math.random());
      const [session2] = await sessionCreated;
      expect(session1).toBe(session2);
    });
  });

  describe('session.storagePage', () => {
    it('returns a string', () => {
      expect(session.defaultSession.storagePath).toBeTypeOf('string');
    });

    it('returns null for in memory sessions', () => {
      expect(session.fromPartition('in-memory').storagePath).toBe(null);
    });

    it('returns different paths for partitions and the default session', () => {
      expect(session.defaultSession.storagePath).not.toBe(session.fromPartition('persist:two').storagePath);
    });

    it('returns different paths for different partitions', () => {
      expect(session.fromPartition('persist:one').storagePath).not.toBe(
        session.fromPartition('persist:two').storagePath
      );
    });
  });

  describe('session.setCodeCachePath()', () => {
    it('throws when relative or empty path is provided', () => {
      expect(() => {
        session.defaultSession.setCodeCachePath('../fixtures');
      }).toThrow('Absolute path must be provided to store code cache.');
      expect(() => {
        session.defaultSession.setCodeCachePath('');
      }).toThrow('Absolute path must be provided to store code cache.');
      expect(() => {
        session.defaultSession.setCodeCachePath(path.join(app.getPath('userData'), 'electron-test-code-cache'));
      }).not.toThrow();
    });
  });

  describe('ses.setSSLConfig()', () => {
    it('can disable cipher suites', async () => {
      const ses = session.fromPartition('' + Math.random());
      const fixturesPath = path.resolve(import.meta.dirname, 'fixtures');
      const certPath = path.join(fixturesPath, 'certificates');
      const server = https.createServer(
        {
          key: fs.readFileSync(path.join(certPath, 'server.key')),
          cert: fs.readFileSync(path.join(certPath, 'server.pem')),
          ca: [
            fs.readFileSync(path.join(certPath, 'rootCA.pem')),
            fs.readFileSync(path.join(certPath, 'intermediateCA.pem'))
          ],
          minVersion: 'TLSv1.2',
          maxVersion: 'TLSv1.2',
          ciphers: 'AES128-GCM-SHA256'
        },
        (req, res) => {
          res.end('hi');
        }
      );
      const { port } = await listen(server);
      defer(() => server.close());

      function request() {
        return new Promise((resolve, reject) => {
          const r = net.request({
            url: `https://127.0.0.1:${port}`,
            session: ses
          });
          r.on('response', (res) => {
            let data = '';
            res.on('data', (chunk) => {
              data += chunk.toString('utf8');
            });
            res.on('end', () => {
              resolve(data);
            });
          });
          r.on('error', (err) => {
            reject(err);
          });
          r.end();
        });
      }

      await expect(request()).rejects.toThrow(/ERR_CERT_AUTHORITY_INVALID/);
      ses.setSSLConfig({
        disabledCipherSuites: [0x009c]
      });
      await expect(request()).rejects.toThrow(/ERR_SSL_VERSION_OR_CIPHER_MISMATCH/);
    });
  });

  describe('ses.clearData()', () => {
    afterEach(closeAllWindows);

    // NOTE: This API clears more than localStorage, but localStorage is a
    // convenient test target for this API
    //
    // The page keeps its own copy of localStorage. clearData() resolves once the
    // storage backend has deleted the data, and the backend tells the page
    // separately, so the page can still answer from its old copy for a moment.
    const waitForEmptyLocalStorage = (w: BrowserWindow) =>
      waitUntil(async () => (await w.webContents.executeJavaScript('localStorage.length')) === 0);

    it('clears all data when no options supplied', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true } });
      await w.loadFile(path.join(fixtures, 'api', 'localstorage.html'));

      expect(await w.webContents.executeJavaScript('localStorage.length')).toBeGreaterThan(0);

      await w.webContents.session.clearData();

      await waitForEmptyLocalStorage(w);
    });

    it('clears all data when no options supplied, called twice in parallel', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true } });
      await w.loadFile(path.join(fixtures, 'api', 'localstorage.html'));

      expect(await w.webContents.executeJavaScript('localStorage.length')).toBeGreaterThan(0);

      // This first call is not awaited immediately
      const clearDataPromise = w.webContents.session.clearData();
      await w.webContents.session.clearData();

      await waitForEmptyLocalStorage(w);

      // Await the first promise so it doesn't creep into another test
      await clearDataPromise;
    });

    it('only clears specified data categories', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: true, contextIsolation: false }
      });
      const fixture = path.join(fixtures, 'api', 'localstorage-and-indexeddb.html');
      await w.loadFile(fixture);

      const { webContents } = w;
      const { session } = webContents;

      await once(ipcMain, 'indexeddb-ready');

      async function queryData(channel: string): Promise<string> {
        const event = once(ipcMain, `result-${channel}`);
        webContents.send(`get-${channel}`);
        return (await event)[1];
      }

      // Data is in localStorage
      await expect(queryData('localstorage')).resolves.toBe('hello localstorage');
      // Data is in indexedDB
      await expect(queryData('indexeddb')).resolves.toBe('hello indexeddb');

      // Clear only indexedDB, not localStorage
      await session.clearData({ dataTypes: ['indexedDB'] });

      // Read the data back from a new document. Clearing IndexedDB disconnects
      // this page's IndexedDB pipe, but the page learns that separately from
      // the IPC below. If it handles the IPC first, its indexedDB.open() goes
      // down the dead pipe and fails.
      await w.loadFile(fixture, { query: { readOnly: '' } });

      // The localStorage data should still be there
      await expect(queryData('localstorage')).resolves.toBe('hello localstorage');

      // The indexedDB data should be gone
      await expect(queryData('indexeddb')).resolves.toBeUndefined();
    });

    it('only clears the specified origins', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadURL('about:blank');

      const { session } = w.webContents;
      const { cookies } = session;

      await Promise.all([
        cookies.set({
          url: 'https://example.com/',
          name: 'testdotcom',
          value: 'testdotcom'
        }),
        cookies.set({
          url: 'https://example.org/',
          name: 'testdotorg',
          value: 'testdotorg'
        })
      ]);

      await session.clearData({ origins: ['https://example.com'] });

      expect((await cookies.get({ url: 'https://example.com/', name: 'testdotcom' })).length).toBe(0);
      expect((await cookies.get({ url: 'https://example.org/', name: 'testdotorg' })).length).toBeGreaterThan(0);
    });

    it('clears all except the specified origins', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadURL('about:blank');

      const { session } = w.webContents;
      const { cookies } = session;

      await Promise.all([
        cookies.set({
          url: 'https://example.com/',
          name: 'testdotcom',
          value: 'testdotcom'
        }),
        cookies.set({
          url: 'https://example.org/',
          name: 'testdotorg',
          value: 'testdotorg'
        })
      ]);

      await session.clearData({ excludeOrigins: ['https://example.com'] });

      expect((await cookies.get({ url: 'https://example.com/', name: 'testdotcom' })).length).toBeGreaterThan(0);
      expect((await cookies.get({ url: 'https://example.org/', name: 'testdotorg' })).length).toBe(0);
    });
  });

  describe('ses.registerLocalAIHandler()', () => {
    let w: Electron.BrowserWindow;

    beforeEach(() => {
      w = new BrowserWindow({
        show: false,
        webPreferences: {
          enableBlinkFeatures: 'AIPromptAPI'
        }
      });
    });

    afterEach(async () => {
      w.webContents.session.registerLocalAIHandler(null);
      await closeAllWindows();
    });

    it('registers a utility process as the AI handler', async () => {
      await w.loadFile(path.join(fixtures, 'api', 'blank.html'));

      const aiHandler = utilityProcess.fork(
        path.join(path.resolve(import.meta.dirname, 'fixtures', 'api', 'local-ai-handler'), 'default-language-model.js')
      );
      deferKillUtilityProcess(aiHandler);
      w.webContents.session.registerLocalAIHandler(aiHandler);

      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('available');
    });

    it('clears the handler when called with null', async () => {
      await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
      const { session } = w.webContents;

      const aiHandler = utilityProcess.fork(
        path.join(path.resolve(import.meta.dirname, 'fixtures', 'api', 'local-ai-handler'), 'default-language-model.js')
      );
      deferKillUtilityProcess(aiHandler);
      session.registerLocalAIHandler(aiHandler);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('available');

      session.registerLocalAIHandler(null);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('unavailable');
    });

    it('prevents new LanguageModel.create() calls after clearing', async () => {
      await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
      const { session } = w.webContents;

      const aiHandler = utilityProcess.fork(
        path.join(path.resolve(import.meta.dirname, 'fixtures', 'api', 'local-ai-handler'), 'default-language-model.js')
      );
      deferKillUtilityProcess(aiHandler);
      session.registerLocalAIHandler(aiHandler);
      await w.webContents.executeJavaScript('LanguageModel.create()');

      session.registerLocalAIHandler(null);
      await expect(
        w.webContents.executeJavaScript('LanguageModel.create().catch(err => { throw err.message; })')
      ).rejects.toThrow(/model is not available/);
    });

    it('can re-register a new handler after clearing', async () => {
      await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
      const { session } = w.webContents;

      const aiHandler1 = utilityProcess.fork(
        path.join(path.resolve(import.meta.dirname, 'fixtures', 'api', 'local-ai-handler'), 'default-language-model.js')
      );
      deferKillUtilityProcess(aiHandler1);
      session.registerLocalAIHandler(aiHandler1);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('available');

      session.registerLocalAIHandler(null);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('unavailable');

      const aiHandler2 = utilityProcess.fork(
        path.join(path.resolve(import.meta.dirname, 'fixtures', 'api', 'local-ai-handler'), 'default-language-model.js')
      );
      deferKillUtilityProcess(aiHandler2);
      session.registerLocalAIHandler(aiHandler2);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('available');
      await w.webContents.executeJavaScript('LanguageModel.create()');
    });

    it('throws when called with a non-UtilityProcess argument', () => {
      const { session } = w.webContents;

      expect(() => session.registerLocalAIHandler('not a process' as any)).toThrow();
      expect(() => session.registerLocalAIHandler(42 as any)).toThrow();
      expect(() => session.registerLocalAIHandler({} as any)).toThrow();
    });

    it('can register an existing handler again', async () => {
      await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
      const { session } = w.webContents;

      const aiHandler = utilityProcess.fork(
        path.join(path.resolve(import.meta.dirname, 'fixtures', 'api', 'local-ai-handler'), 'default-language-model.js')
      );
      deferKillUtilityProcess(aiHandler);
      session.registerLocalAIHandler(aiHandler);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('available');

      session.registerLocalAIHandler(null);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('unavailable');

      session.registerLocalAIHandler(aiHandler);
      expect(await w.webContents.executeJavaScript('LanguageModel.availability()')).toBe('available');
    });
  });
});
