import { shell } from 'electron/common';
import { BrowserWindow, app } from 'electron/main';

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { createTempDir, defer, ifdescribe, ifit, listen, waitUntil } from './lib/spec-helpers.ts';
import { closeAllWindows } from './lib/window-helpers.ts';

describe('shell module', () => {
  describe('shell.openExternal()', { tags: ['serial'] }, () => {
    let envVars: Record<string, string | undefined> = {};
    let server: http.Server;

    // On Windows, opening an http URL launches the default browser (Edge on
    // CI), which then phones home. Use a throwaway per-user URL scheme whose
    // handler requests the local test server instead, so ShellExecute is
    // still exercised without starting a browser.
    const winScheme = `electron-test-${randomBytes(4).toString('hex')}`;
    const winSchemeKey = `HKCU\\Software\\Classes\\${winScheme}`;

    afterAll(() => {
      if (process.platform === 'win32') {
        try {
          execFileSync('reg', ['delete', winSchemeKey, '/f'], { stdio: 'ignore' });
        } catch {
          // The key was never created.
        }
      }
    });

    beforeEach(() => {
      envVars = {
        display: process.env.DISPLAY,
        de: process.env.DE,
        browser: process.env.BROWSER
      };
    });

    afterEach(async () => {
      // reset env vars to prevent side effects
      if (process.platform === 'linux') {
        process.env.DE = envVars.de;
        process.env.BROWSER = envVars.browser;
        process.env.DISPLAY = envVars.display;
      }
      await closeAllWindows();
      if (server) {
        server.close();
        server = null as unknown as http.Server;
      }
    });

    async function urlOpened() {
      let url = 'http://127.0.0.1';
      let requestReceived: Promise<any>;
      if (process.platform === 'linux') {
        process.env.BROWSER = '/bin/true';
        process.env.DE = 'generic';
        process.env.DISPLAY = '';
        requestReceived = Promise.resolve();
      } else if (process.platform === 'darwin') {
        // On the Mac CI machines, Safari tries to ask for a password to the
        // code signing keychain we set up to test code signing (see
        // https://github.com/electron/electron/pull/19969#issuecomment-526278890),
        // so use a blur event as a crude proxy.
        const w = new BrowserWindow({ show: true });
        requestReceived = once(w, 'blur');
      } else {
        server = http.createServer((req, res) => {
          res.end();
        });
        const { port } = await listen(server);
        // The handler ignores the opened URL (%1), so nothing from it reaches
        // the command line.
        const curl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
        const command = `${curl} -s -o NUL --noproxy 127.0.0.1 http://127.0.0.1:${port}/`;
        execFileSync('reg', ['add', winSchemeKey, '/v', 'URL Protocol', '/d', '', '/f'], { stdio: 'ignore' });
        execFileSync('reg', ['add', `${winSchemeKey}\\shell\\open\\command`, '/ve', '/d', command, '/f'], {
          stdio: 'ignore'
        });
        url = `${winScheme}://open`;
        requestReceived = new Promise<void>((resolve) => server.on('connection', () => resolve()));
      }
      return { url, requestReceived };
    }

    it('opens an external link', async () => {
      const { url, requestReceived } = await urlOpened();
      await Promise.all<void>([shell.openExternal(url), requestReceived]);
    });

    ifit(process.platform === 'linux')('does not leak CHROME_DESKTOP to xdg-open', async () => {
      const { CHROME_DESKTOP: originalChromeDesktop, PATH: originalPath } = process.env;
      defer(() => {
        process.env.PATH = originalPath;
        if (originalChromeDesktop === undefined) {
          delete process.env.CHROME_DESKTOP;
        } else {
          process.env.CHROME_DESKTOP = originalChromeDesktop;
        }
      });

      const dir = createTempDir('electron-shell-spec-');
      const xdgOpen = path.join(dir, 'xdg-open');
      const envFile = `${xdgOpen}.env`;
      fs.writeFileSync(
        xdgOpen,
        ['#!/bin/sh', `printf %s "\${CHROME_DESKTOP-<unset>}" > "$0.tmp"`, 'mv "$0.tmp" "$0.env"'].join('\n'),
        { mode: 0o755 }
      );

      process.env.PATH = `${dir}:${originalPath}`;
      process.env.CHROME_DESKTOP = 'electron-test.desktop';

      await shell.openExternal('http://127.0.0.1');
      await waitUntil(() => fs.existsSync(envFile));
      expect(fs.readFileSync(envFile, 'utf8')).toBe('<unset>');
      expect(process.env.CHROME_DESKTOP).toBe('electron-test.desktop');
    });

    ifit(process.platform === 'darwin')('throws when there is no application registered to open the URL', async () => {
      const url = `unknownscheme-${Date.now()}://test`;
      await expect(shell.openExternal(url)).rejects.toThrow(/No application found to open URL/);
    });

    it('opens an external link in the renderer', async () => {
      const { url, requestReceived } = await urlOpened();
      const w = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: false, contextIsolation: false, nodeIntegration: true }
      });
      await w.loadURL('about:blank');
      await Promise.all<void>([
        w.webContents.executeJavaScript(`require("electron").shell.openExternal(${JSON.stringify(url)})`),
        requestReceived
      ]);
    });

    ifit(process.platform === 'darwin')(
      'removes focus from the electron window after opening an external link',
      async () => {
        const url = 'http://127.0.0.1';
        const w = new BrowserWindow({ show: true });

        await once(w, 'focus');
        // The browser launched by the earlier openExternal specs can still be
        // coming to the front and take focus back from the new window, so wait
        // until the window holds focus before checking that openExternal
        // removes it.
        await waitUntil(async () => {
          if (!w.isFocused()) {
            app.focus({ steal: true });
            w.focus();
            return false;
          }
          await setTimeout(250);
          return w.isFocused();
        });
        expect(w.isFocused()).toBe(true);

        // Read the focus state when 'blur' arrives. By the time openExternal()
        // also resolves, the activation requests made above or the browser
        // finishing its launch can already have handed focus back to the
        // window, which says nothing about whether opening the link removed it.
        const focusedWhenBlurred = once(w, 'blur').then(() => w.isFocused());
        await shell.openExternal(url);

        expect(await focusedWhenBlurred).toBe(false);
      }
    );
  });

  describe('shell.trashItem()', () => {
    afterEach(closeAllWindows);

    it('moves an item to the trash', async () => {
      const dir = await fs.promises.mkdtemp(path.resolve(app.getPath('temp'), 'electron-shell-spec-'));
      const filename = path.join(dir, 'temp-to-be-deleted');
      await fs.promises.writeFile(filename, 'dummy-contents');
      await shell.trashItem(filename);
      expect(fs.existsSync(filename)).toBe(false);
    });

    it('throws when called with a nonexistent path', async () => {
      const filename = path.join(app.getPath('temp'), 'does-not-exist');
      await expect(shell.trashItem(filename)).rejects.toThrow();
    });

    it('works in the renderer process', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      w.loadURL('about:blank');
      await expect(
        w.webContents.executeJavaScript("require('electron').shell.trashItem('does-not-exist')")
      ).rejects.toThrow(/does-not-exist|Failed to move item|Failed to create FileOperation/);
    });
  });

  const shortcutOptions = {
    target: 'C:\\target',
    description: 'description',
    cwd: 'cwd',
    args: 'args',
    appUserModelId: 'appUserModelId',
    icon: 'icon',
    iconIndex: 1,
    toastActivatorClsid: '{0E3CFA27-6FEA-410B-824F-A174B6E865E5}'
  };
  ifdescribe(process.platform === 'win32')('shell.readShortcutLink(shortcutPath)', () => {
    it('throws when failed', () => {
      expect(() => {
        shell.readShortcutLink('not-exist');
      }).toThrow('Failed to read shortcut link');
    });

    const fixtures = path.resolve(import.meta.dirname, 'fixtures');
    it('reads all properties of a shortcut', () => {
      const shortcut = shell.readShortcutLink(path.join(fixtures, 'assets', 'shortcut.lnk'));
      expect(shortcut).toEqual(shortcutOptions);
    });
  });

  ifdescribe(process.platform === 'win32')('shell.writeShortcutLink(shortcutPath[, operation], options)', () => {
    const tmpShortcut = path.join(os.tmpdir(), `${Date.now()}.lnk`);

    afterEach(() => {
      fs.unlinkSync(tmpShortcut);
    });

    it('writes the shortcut', () => {
      expect(shell.writeShortcutLink(tmpShortcut, { target: 'C:\\' })).toBe(true);
      expect(fs.existsSync(tmpShortcut)).toBe(true);
    });

    it('writes the shortcut with omitted operation (defaults to create)', () => {
      expect(shell.writeShortcutLink(tmpShortcut, shortcutOptions)).toBe(true);
      expect(fs.existsSync(tmpShortcut)).toBe(true);
      expect(shell.readShortcutLink(tmpShortcut)).toEqual(shortcutOptions);

      const newOptions = { ...shortcutOptions, description: 'new description' };
      expect(shell.writeShortcutLink(tmpShortcut, newOptions)).toBe(true);
      expect(shell.readShortcutLink(tmpShortcut)).toEqual(newOptions);
    });

    it('correctly sets the fields', () => {
      expect(shell.writeShortcutLink(tmpShortcut, shortcutOptions)).toBe(true);
      expect(shell.readShortcutLink(tmpShortcut)).toEqual(shortcutOptions);
    });

    it('updates the shortcut', () => {
      expect(shell.writeShortcutLink(tmpShortcut, 'update', shortcutOptions)).toBe(false);
      expect(shell.writeShortcutLink(tmpShortcut, 'create', shortcutOptions)).toBe(true);
      expect(shell.readShortcutLink(tmpShortcut)).toEqual(shortcutOptions);
      const change = { target: 'D:\\' };
      expect(shell.writeShortcutLink(tmpShortcut, 'update', change)).toBe(true);
      expect(shell.readShortcutLink(tmpShortcut)).toEqual({ ...shortcutOptions, ...change });
    });

    it('replaces the shortcut', () => {
      expect(shell.writeShortcutLink(tmpShortcut, 'replace', shortcutOptions)).toBe(false);
      expect(shell.writeShortcutLink(tmpShortcut, 'create', shortcutOptions)).toBe(true);
      expect(shell.readShortcutLink(tmpShortcut)).toEqual(shortcutOptions);
      const change = {
        target: 'D:\\',
        description: 'description2',
        cwd: 'cwd2',
        args: 'args2',
        appUserModelId: 'appUserModelId2',
        icon: 'icon2',
        iconIndex: 2,
        toastActivatorClsid: '{C51A3996-CAD9-4934-848B-16285D4A1496}'
      };
      expect(shell.writeShortcutLink(tmpShortcut, 'replace', change)).toBe(true);
      expect(shell.readShortcutLink(tmpShortcut)).toEqual(change);
    });
  });
});
