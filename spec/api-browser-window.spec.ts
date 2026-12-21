import { nativeImage } from 'electron/common';
import {
  app,
  BrowserWindow,
  BaseWindow,
  type BrowserWindowConstructorOptions,
  dialog,
  ipcMain,
  type OnBeforeSendHeadersListenerDetails,
  net,
  protocol,
  screen,
  webContents,
  webFrameMain,
  session,
  systemPreferences,
  type WebContents,
  WebContentsView,
  type WebFrameMain
} from 'electron/main';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import * as qs from 'node:querystring';
import { setTimeout as syncSetTimeout } from 'node:timers';
import { setTimeout } from 'node:timers/promises';
import * as nodeUrl from 'node:url';

import { emittedUntil, emittedNTimes } from './lib/events-helpers.ts';
import { collectGarbage } from './lib/heapsnapshot-helpers.js';
import { randomString } from './lib/net-helpers.ts';
import {
  type DisplayPixels,
  HexColors,
  ScreenCapture,
  expectDisplayPixelsEventually,
  hasCapturableScreen
} from './lib/screen-helpers.ts';
import {
  ifit,
  ifdescribe,
  defer,
  focusWebContents,
  getSpecTimeout,
  listen,
  waitUntil,
  isWayland,
  isTestingBindingAvailable,
  spawnAndWait
} from './lib/spec-helpers.ts';
import { closeWindow, closeAllWindows } from './lib/window-helpers.ts';

import type { AddressInfo } from 'node:net';

const require = createRequire(import.meta.url);

const fixtures = path.resolve(import.meta.dirname, 'fixtures');
const mainFixtures = path.resolve(import.meta.dirname, 'fixtures');

// Is the display's scale factor possibly causing rounding of pixel coordinate
// values?
const isScaleFactorRounding = () => {
  const { scaleFactor } = screen.getPrimaryDisplay();
  // Return true if scale factor is non-integer value
  if (Math.round(scaleFactor) !== scaleFactor) return true;
  // Return true if scale factor is odd number above 2
  return scaleFactor > 2 && scaleFactor % 2 === 1;
};

const expectBoundsEqual = (actual: any, expected: any) => {
  if (!isScaleFactorRounding()) {
    expect(actual).toEqual(expected);
  } else if (Array.isArray(actual)) {
    expect(Math.abs(actual[0] - expected[0])).toBeLessThanOrEqual(1);
    expect(Math.abs(actual[1] - expected[1])).toBeLessThanOrEqual(1);
  } else {
    expect(Math.abs(actual.x - expected.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual.y - expected.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual.width - expected.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(actual.height - expected.height)).toBeLessThanOrEqual(1);
  }
};

// Is the window centered at the given size?
const expectCenteredBounds = (win: BrowserWindow, width: number, height: number) => {
  const { workArea } = screen.getDisplayMatching(win.getBounds());
  expectBoundsEqual(win.getBounds(), {
    x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + Math.floor((workArea.height - height) / 2),
    width,
    height
  });
};

const isBeforeUnload = ({ message }: { message: string }) => {
  return message === 'beforeunload';
};

const getViewportSize = (w: BrowserWindow) =>
  w.webContents.executeJavaScript('[window.innerWidth, window.innerHeight]');

describe('BrowserWindow module', { retry: 0 }, () => {
  it('sets the correct class name on the prototype', () => {
    expect(BrowserWindow.prototype.constructor.name).toBe('BrowserWindow');
  });

  describe('BrowserWindow constructor', () => {
    afterEach(closeAllWindows);

    it('allows passing void 0 as the webContents', async () => {
      expect(() => {
        const w = new BrowserWindow({
          show: false,
          // apparently void 0 had different behaviour from undefined in the
          // issue that this test is supposed to catch.
          webContents: void 0 // oxlint-disable-line no-void
        } as any);
        w.destroy();
      }).not.toThrow();
    });

    ifit(process.platform === 'linux')('does not crash when setting large window icons', async () => {
      const appPath = path.join(fixtures, 'apps', 'xwindow-icon');
      const appProcess = childProcess.spawn(process.execPath, [appPath]);
      await once(appProcess, 'exit');
    });

    it('does not crash or throw when passed an invalid icon', async () => {
      expect(() => {
        const w = new BrowserWindow({
          icon: undefined
        } as any);
        w.destroy();
      }).not.toThrow();
    });

    it('throws error when creating windows with duplicate names', () => {
      const w1 = new BrowserWindow({ show: false, name: 'duplicate-name' });

      expect(() => {
        // oxlint-disable-next-line no-new
        new BrowserWindow({ show: false, name: 'duplicate-name' });
      }).toThrow("Window name 'duplicate-name' is already in use. Window names must be unique.");

      w1.destroy();
    });

    it('prevents BaseWindow and BrowserWindow from using same name', () => {
      const base = new BaseWindow({ show: false, name: 'shared-name' });

      expect(() => {
        // oxlint-disable-next-line no-new
        new BrowserWindow({ show: false, name: 'shared-name' });
      }).toThrow("Window name 'shared-name' is already in use. Window names must be unique.");

      base.destroy();
    });

    it('allows reusing name after window is destroyed', () => {
      const w1 = new BrowserWindow({ show: false, name: 'reusable-name' });
      w1.destroy();

      expect(() => {
        const w2 = new BrowserWindow({ show: false, name: 'reusable-name' });
        w2.destroy();
      }).not.toThrow();
    });

    for (const frame of [true, false]) {
      ifit(process.platform !== 'darwin')(`creates a window centered at the requested size (frame: ${frame})`, () => {
        const w = new BrowserWindow({ show: false, frame, width: 600, height: 400 });
        expectCenteredBounds(w, 600, 400);
        w.destroy();
      });
    }
  });

  describe('garbage collection', () => {
    afterEach(closeAllWindows);

    it('window does not get garbage collected when opened', async () => {
      // Hold the window only weakly. A local in this async function would stay
      // alive in its suspended frame across the await below.
      const wr = (() => new WeakRef(new BrowserWindow({ show: false })))();
      await collectGarbage();

      expect(wr.deref()).not.toBeUndefined();
    });
  });

  describe('BrowserWindow.close()', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    it('should work if called when a messageBox is showing', async () => {
      const closed = once(w, 'closed');
      dialog.showMessageBox(w, { message: 'Hello Error' });
      w.close();
      await closed;
    });

    it('should work if called when multiple messageBoxes are showing', async () => {
      const closed = once(w, 'closed');
      dialog.showMessageBox(w, { message: 'Hello Error' });
      dialog.showMessageBox(w, { message: 'Hello Error' });
      w.close();
      await closed;
    });

    it('closes window without rounded corners', async () => {
      await closeWindow(w);
      w = new BrowserWindow({ show: false, frame: false, roundedCorners: false });
      const closed = once(w, 'closed');
      w.close();
      await closed;
    });

    it('should not crash if called after webContents is destroyed', () => {
      w.webContents.destroy();
      w.webContents.on('destroyed', () => w.close());
    });

    it('should allow access to id after destruction', async () => {
      const closed = once(w, 'closed');
      w.destroy();
      await closed;
      expect(w.id).toBeTypeOf('number');
    });

    it('should emit unload handler', async () => {
      await w.loadFile(path.join(fixtures, 'api', 'unload.html'));
      const closed = once(w, 'closed');
      w.close();
      await closed;
      const test = path.join(fixtures, 'api', 'unload');
      const content = fs.readFileSync(test);
      fs.unlinkSync(test);
      expect(String(content)).toBe('unload');
    });

    it('should emit beforeunload handler', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-false.html'));
      w.close();
      await once(w.webContents, '-before-unload-fired');
    });

    it('should not crash when keyboard event is sent before closing', async () => {
      await w.loadURL('data:text/html,pls no crash');
      const closed = once(w, 'closed');
      w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      w.close();
      await closed;
    });

    describe('when invoked synchronously inside navigation observer', () => {
      let server: http.Server;
      let url: string;

      beforeAll(async () => {
        server = http.createServer((request, response) => {
          switch (request.url) {
            case '/net-error':
              response.destroy();
              break;
            case '/301':
              response.statusCode = 301;
              response.setHeader('Location', '/200');
              response.end();
              break;
            case '/200':
              response.statusCode = 200;
              response.end('hello');
              break;
            case '/title':
              response.statusCode = 200;
              response.end('<title>Hello</title>');
              break;
            default:
              throw new Error(`unsupported endpoint: ${request.url}`);
          }
        });

        url = (await listen(server)).url;
      });

      afterAll(() => {
        server.close();
      });

      const events = [
        { name: 'did-start-loading', path: '/200' },
        { name: 'dom-ready', path: '/200' },
        { name: 'page-title-updated', path: '/title' },
        { name: 'did-stop-loading', path: '/200' },
        { name: 'did-finish-load', path: '/200' },
        { name: 'did-frame-finish-load', path: '/200' },
        { name: 'did-fail-load', path: '/net-error' }
      ];

      for (const { name, path } of events) {
        it(`should not crash when closed during ${name}`, async () => {
          const w = new BrowserWindow({ show: false });
          w.webContents.once(name as any, () => {
            w.close();
          });
          const destroyed = once(w.webContents, 'destroyed');
          w.webContents.loadURL(url + path);
          await destroyed;
        });
      }
    });
  });

  describe('window.accessibleTitle', () => {
    const title = 'Window Title';
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false, title, webPreferences: { nodeIntegration: true, contextIsolation: false } });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    it('should default to the window title', async () => {
      expect(w.accessibleTitle).toBe(title);
    });

    it('should be mutable', async () => {
      const accessibleTitle = randomString(20);
      w.accessibleTitle = accessibleTitle;
      expect(w.accessibleTitle).toBe(accessibleTitle);
    });

    it('should be clearable', async () => {
      const accessibleTitle = randomString(20);
      w.accessibleTitle = accessibleTitle;
      expect(w.accessibleTitle).toBe(accessibleTitle);
      w.accessibleTitle = '';
      expect(w.accessibleTitle).toBe(title);
    });
  });

  describe('window.close()', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    it('should emit unload event', async () => {
      w.loadFile(path.join(fixtures, 'api', 'close.html'));
      await once(w, 'closed');
      const test = path.join(fixtures, 'api', 'close');
      const content = fs.readFileSync(test).toString();
      fs.unlinkSync(test);
      expect(content).toBe('close');
    });

    it('should emit beforeunload event', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-false.html'));
      const beforeUnload = once(w.webContents, '-before-unload-fired');
      w.webContents.executeJavaScript('window.close()', true).catch(() => {});
      await beforeUnload;
    });

    it('is ignored when called from an iframe', async () => {
      const server = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end('<!doctype html><body>frame</body>');
      });
      defer(() => server.close());
      const crossOriginUrl = (await listen(server)).url;
      const win = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: false, nodeIntegrationInSubFrames: true, contextIsolation: true }
      });
      defer(() => win.isDestroyed() || win.destroy());
      await win.loadFile(path.join(fixtures, 'pages', 'blank.html'));
      await win.webContents.executeJavaScript(`new Promise((resolve) => {
        const f = document.createElement('iframe');
        f.src = ${JSON.stringify(crossOriginUrl)};
        f.onload = resolve;
        document.body.appendChild(f);
      })`);
      const iframe = win.webContents.mainFrame.frames[0];
      let closed = false;
      win.on('closed', () => {
        closed = true;
      });
      await iframe.executeJavaScript('window.close(); true', true);
      await setTimeout(500);
      expect(closed).toBe(false);
      expect(win.isDestroyed()).toBe(false);
    });
  });

  describe('BrowserWindow.destroy()', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true } });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    it('prevents users to access methods of webContents', async () => {
      const contents = w.webContents;
      w.destroy();
      await new Promise(setImmediate);
      expect(() => {
        contents.getProcessId();
      }).toThrow('Object has been destroyed');
    });
    it('should not crash when destroying windows with pending events', () => {
      const focusListener = () => {};
      app.on('browser-window-focus', focusListener);
      const windowCount = 3;
      const windowOptions = {
        show: false,
        width: 400,
        height: 400,
        webPreferences: {
          backgroundThrottling: false
        }
      };
      const windows = Array.from(Array(windowCount)).map(() => new BrowserWindow(windowOptions));
      for (const win of windows) win.show();
      for (const win of windows) win.focus();
      for (const win of windows) win.destroy();
      app.removeListener('browser-window-focus', focusListener);
    });
  });

  ifdescribe(process.platform !== 'linux')('BrowserWindow.getContentProtection', () => {
    afterEach(closeAllWindows);
    it('can set content protection', async () => {
      const w = new BrowserWindow({ show: false });
      expect(w.isContentProtected()).toBe(false);

      const shown = once(w, 'show');

      w.show();
      await shown;

      w.setContentProtection(true);
      expect(w.isContentProtected()).toBe(true);
    });

    it('does not remove content protection after the window is hidden and shown', async () => {
      const w = new BrowserWindow({ show: false });

      const hidden = once(w, 'hide');
      const shown = once(w, 'show');

      w.show();
      await shown;

      w.setContentProtection(true);

      w.hide();
      await hidden;
      w.show();
      await shown;

      expect(w.isContentProtected()).toBe(true);
    });
  });

  describe('BrowserWindow.loadURL(url)', () => {
    let w: BrowserWindow;
    const scheme = 'other';
    const srcPath = path.join(fixtures, 'api');
    beforeAll(() => {
      protocol.handle(scheme, (req) => {
        const reqURL = new URL(req.url);
        return net.fetch(nodeUrl.pathToFileURL(path.join(srcPath, reqURL.pathname)).toString());
      });
    });

    afterAll(() => {
      protocol.unhandle(scheme);
    });

    beforeEach(() => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true } });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });
    let server: http.Server;
    let url: string;
    let postData = null as any;
    beforeAll(async () => {
      const filePath = path.join(fixtures, 'pages', 'a.html');
      const fileStats = fs.statSync(filePath);
      postData = [
        {
          type: 'rawData',
          bytes: Buffer.from('username=test&file=')
        },
        {
          type: 'file',
          filePath,
          offset: 0,
          length: fileStats.size,
          modificationTime: fileStats.mtime.getTime() / 1000
        }
      ];
      server = http.createServer((req, res) => {
        function respond() {
          if (req.method === 'POST') {
            let body = '';
            req.on('data', (data) => {
              if (data) body += data;
            });
            req.on('end', () => {
              const parsedData = qs.parse(body);
              fs.readFile(filePath, (err, data) => {
                if (err) return;
                if (parsedData.username === 'test' && parsedData.file === data.toString()) {
                  res.end();
                }
              });
            });
          } else if (req.url === '/302') {
            res.setHeader('Location', '/200');
            res.statusCode = 302;
            res.end();
          } else {
            res.end();
          }
        }
        setTimeout(req.url && req.url.includes('slow') ? 200 : 0).then(respond);
      });

      url = (await listen(server)).url;
    });

    afterAll(() => {
      server.close();
    });

    it('should emit did-start-loading event', async () => {
      const didStartLoading = once(w.webContents, 'did-start-loading');
      w.loadURL('about:blank');
      await didStartLoading;
    });
    it('should emit ready-to-show event', async () => {
      const readyToShow = once(w, 'ready-to-show');
      w.loadURL('about:blank');
      await readyToShow;
    });
    it('should emit did-fail-load event for files that do not exist', async () => {
      const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'electron-'));
      const url = nodeUrl.pathToFileURL(path.join(tempDir, 'missing.txt')).toString();

      try {
        const didFailLoad = once(w.webContents, 'did-fail-load');
        const loadURL = w.loadURL(url);
        const didFailLoadEvent = didFailLoad.then(([, code, desc, eventURL, isMainFrame]) => {
          expect(eventURL).toBe(url);
          expect(code).toBe(-6);
          expect(desc).toBe('ERR_FILE_NOT_FOUND');
          expect(isMainFrame).toBe(true);
        });

        await Promise.all([expect(loadURL).rejects.toThrow(), didFailLoadEvent]);
      } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      }
    });
    it('should emit did-fail-load event for invalid URL', async () => {
      const didFailLoad = once(w.webContents, 'did-fail-load');
      w.loadURL('http://example:port');
      const [, code, desc, , isMainFrame] = await didFailLoad;
      expect(desc).toBe('ERR_INVALID_URL');
      expect(code).toBe(-300);
      expect(isMainFrame).toBe(true);
    });
    it('should not emit did-fail-load for a successfully loaded media file', async () => {
      w.webContents.on('did-fail-load', () => {
        expect.fail('did-fail-load should not emit on media file loads');
      });

      const mediaStarted = once(w.webContents, 'media-started-playing');
      w.loadFile(path.join(fixtures, 'cat-spin.mp4'));
      await mediaStarted;
    });
    it('should set `mainFrame = false` on did-fail-load events in iframes', async () => {
      const didFailLoad = once(w.webContents, 'did-fail-load');
      w.loadFile(path.join(fixtures, 'api', 'did-fail-load-iframe.html'));
      const [, , , , isMainFrame] = await didFailLoad;
      expect(isMainFrame).toBe(false);
    });
    it('does not crash in did-fail-provisional-load handler', () =>
      new Promise<void>((resolve) => {
        w.webContents.once('did-fail-provisional-load', () => {
          w.loadURL('http://127.0.0.1:11111');
          resolve();
        });
        w.loadURL('http://127.0.0.1:11111');
      }));
    it('should emit did-fail-load event for URL exceeding character limit', async () => {
      const data = Buffer.alloc(2 * 1024 * 1024).toString('base64');
      const didFailLoad = once(w.webContents, 'did-fail-load');
      w.loadURL(`data:image/png;base64,${data}`);
      const [, code, desc, , isMainFrame] = await didFailLoad;
      expect(desc).toBe('ERR_INVALID_URL');
      expect(code).toBe(-300);
      expect(isMainFrame).toBe(true);
    });

    it('should return a promise', () => {
      const p = w.loadURL('about:blank');
      expect(p).toHaveProperty('then');
    });

    it('should return a promise that resolves', async () => {
      await w.loadURL('about:blank');
    });

    it('should return a promise that rejects on a load failure', async () => {
      const data = Buffer.alloc(2 * 1024 * 1024).toString('base64');
      const p = w.loadURL(`data:image/png;base64,${data}`);
      await expect(p).rejects.toThrow();
    });

    it('should return a promise that resolves even if pushState occurs during navigation', async () => {
      const p = w.loadURL('data:text/html,<script>window.history.pushState({}, "/foo")</script>');
      await p;
    });

    describe('POST navigations', () => {
      afterEach(() => {
        w.webContents.session.webRequest.onBeforeSendHeaders(null);
      });

      it('supports specifying POST data', async () => {
        await w.loadURL(url, { postData });
      });
      it('sets the content type header on URL encoded forms', async () => {
        await w.loadURL(url);
        const requestDetails: Promise<OnBeforeSendHeadersListenerDetails> = new Promise((resolve) => {
          w.webContents.session.webRequest.onBeforeSendHeaders((details) => {
            resolve(details);
          });
        });
        w.webContents
          .executeJavaScript(`
          form = document.createElement('form')
          document.body.appendChild(form)
          form.method = 'POST'
          form.submit()
        `)
          .catch(() => {});
        const details = await requestDetails;
        expect(details.requestHeaders['Content-Type']).toBe('application/x-www-form-urlencoded');
      });
      it('sets the content type header on multi part forms', async () => {
        await w.loadURL(url);
        const requestDetails: Promise<OnBeforeSendHeadersListenerDetails> = new Promise((resolve) => {
          w.webContents.session.webRequest.onBeforeSendHeaders((details) => {
            resolve(details);
          });
        });
        w.webContents
          .executeJavaScript(`
          form = document.createElement('form')
          document.body.appendChild(form)
          form.method = 'POST'
          form.enctype = 'multipart/form-data'
          file = document.createElement('input')
          file.type = 'file'
          file.name = 'file'
          form.appendChild(file)
          form.submit()
        `)
          .catch(() => {});
        const details = await requestDetails;
        expect(
          details.requestHeaders['Content-Type'].startsWith('multipart/form-data; boundary=----WebKitFormBoundary')
        ).toBe(true);
      });
    });

    it('should support base url for data urls', async () => {
      await w.loadURL('data:text/html,<script src="loaded-from-dataurl.js"></script>', {
        baseURLForDataURL: 'other://'
      });
      expect(await w.webContents.executeJavaScript('window.ping')).toBe('pong');
    });

    describe('webRequest', () => {
      afterEach(() => {
        session.defaultSession.webRequest.onBeforeRequest(null);
      });

      it('triggers webRequest handlers for https', async () => {
        session.defaultSession.webRequest.onBeforeRequest((_, cb) => {
          cb({ cancel: true });
        });

        await expect(w.loadURL('https://foo')).rejects.toThrow(/^ERR_BLOCKED_BY_CLIENT/);
      });

      it('triggers webRequest handlers for intercepted https', async () => {
        session.defaultSession.webRequest.onBeforeRequest((_, cb) => {
          cb({ cancel: true });
        });

        session.defaultSession.protocol.handle('https', () => new Response());
        defer(() => {
          session.defaultSession.protocol.unhandle('https');
        });

        await expect(w.loadURL('https://foo')).rejects.toThrow(/^ERR_BLOCKED_BY_CLIENT/);
      });

      it('triggers webRequest handlers for file urls', async () => {
        session.defaultSession.webRequest.onBeforeRequest((_, cb) => {
          cb({ cancel: true });
        });

        await expect(w.loadURL('file://foo')).rejects.toThrow(/^ERR_BLOCKED_BY_CLIENT/);
      });

      it('triggers webRequest handlers for intercepted file urls', async () => {
        session.defaultSession.webRequest.onBeforeRequest((_, cb) => {
          cb({ cancel: true });
        });

        session.defaultSession.protocol.handle('file', () => new Response());
        defer(() => {
          session.defaultSession.protocol.unhandle('file');
        });

        await expect(w.loadURL('file://foo')).rejects.toThrow(/^ERR_BLOCKED_BY_CLIENT/);
      });

      it('triggers webRequest handlers for registered protocols', async () => {
        session.defaultSession.webRequest.onBeforeRequest((_, cb) => {
          cb({ cancel: true });
        });

        session.defaultSession.protocol.handle('custom-protocol', () => new Response());
        defer(() => {
          session.defaultSession.protocol.unhandle('custom-protocol');
        });

        await expect(w.loadURL('custom-protocol://foo')).rejects.toThrow(/^ERR_BLOCKED_BY_CLIENT/);
      });
    });
  });

  for (const sandbox of [false, true]) {
    describe(`navigation events${sandbox ? ' with sandbox' : ''}`, () => {
      let w: BrowserWindow;
      beforeEach(() => {
        w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, sandbox } });
      });
      afterEach(async () => {
        await closeWindow(w);
        w = null as unknown as BrowserWindow;
      });

      describe('will-navigate event', () => {
        let server: http.Server;
        let url: string;
        beforeAll(async () => {
          server = http.createServer((req, res) => {
            if (req.url === '/navigate-top') {
              res.end('<a target=_top href="/">navigate _top</a>');
            } else {
              res.end('');
            }
          });
          url = (await listen(server)).url;
        });

        afterAll(() => {
          server.close();
        });

        it('allows the window to be closed from the event listener', async () => {
          const event = once(w.webContents, 'will-navigate');
          w.loadFile(path.join(fixtures, 'pages', 'will-navigate.html'));
          await event;
          w.close();
        });

        it('can be prevented', () =>
          new Promise<void>((resolve, reject) => {
            const done = (error?: unknown) => (error ? reject(error) : resolve());
            let willNavigate = false;
            w.webContents.once('will-navigate', (e) => {
              willNavigate = true;
              e.preventDefault();
            });
            w.webContents.on('did-stop-loading', () => {
              if (willNavigate) {
                // i.e. it shouldn't have had '?navigated' appended to it.
                try {
                  expect(w.webContents.getURL().endsWith('will-navigate.html')).toBe(true);
                  done();
                } catch (e) {
                  done(e);
                }
              }
            });
            w.loadFile(path.join(fixtures, 'pages', 'will-navigate.html'));
          }));

        it('is triggered when navigating from file: to http:', async () => {
          await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
          const navigatedTo = new Promise((resolve) => {
            w.webContents.once('will-navigate', (e, url) => {
              e.preventDefault();
              resolve(url);
            });
          });
          await w.webContents.executeJavaScript(`location.href = ${JSON.stringify(url)}`);
          expect(await navigatedTo).toBe(url + '/');
          expect(w.webContents.getURL()).toMatch(/^file:/);
        });

        it('is triggered when navigating from about:blank to http:', async () => {
          await w.loadURL('about:blank');
          const navigatedTo = new Promise((resolve) => {
            w.webContents.once('will-navigate', (e, url) => {
              e.preventDefault();
              resolve(url);
            });
          });
          await w.webContents.executeJavaScript(`location.href = ${JSON.stringify(url)}`);
          expect(await navigatedTo).toBe(url + '/');
          expect(w.webContents.getURL()).toBe('about:blank');
        });

        it('is triggered when a cross-origin iframe navigates _top', async () => {
          await w.loadURL(
            `data:text/html,<iframe src="http://127.0.0.1:${(server.address() as AddressInfo).port}/navigate-top"></iframe>`
          );
          let initiator: WebFrameMain | null | undefined;
          w.webContents.on('will-navigate', (e) => {
            initiator = e.initiator;
          });
          const subframe = w.webContents.mainFrame.frames[0];
          const didNavigate = once(w.webContents, 'did-navigate');
          subframe.executeJavaScript('document.getElementsByTagName("a")[0].click()', true).catch(() => {});
          await didNavigate;
          expect(initiator).not.toBeUndefined();
          expect(initiator).toBe(subframe);
        });

        it('is triggered when navigating from chrome: to http:', async () => {
          let hasEmittedWillNavigate = false;
          const willNavigatePromise = new Promise((resolve) => {
            w.webContents.once('will-navigate', (e) => {
              e.preventDefault();
              hasEmittedWillNavigate = true;
              resolve(e.url);
            });
          });
          await w.loadURL('chrome://gpu');

          // shouldn't emit for browser-initiated request via loadURL
          expect(hasEmittedWillNavigate).toBe(false);

          await w.webContents.executeJavaScript(`location.href = ${JSON.stringify(url)}`);
          const navigatedTo = await willNavigatePromise;
          expect(navigatedTo).toBe(url + '/');
          expect(w.webContents.getURL()).toBe('chrome://gpu/');
        });
      });

      describe('will-frame-navigate event', () => {
        let server = null as unknown as http.Server;
        let url = null as unknown as string;
        beforeAll(async () => {
          server = http.createServer((req, res) => {
            if (req.url === '/navigate-top') {
              res.end('<a target=_top href="/">navigate _top</a>');
            } else if (req.url === '/navigate-iframe') {
              res.end('<a href="/test">navigate iframe</a>');
            } else if (req.url === '/navigate-iframe?navigated') {
              res.end('Successfully navigated');
            } else if (req.url === '/navigate-iframe-immediately') {
              res.end(`
                <script type="text/javascript" charset="utf-8">
                  location.href += '?navigated'
                </script>
              `);
            } else if (req.url === '/navigate-iframe-immediately?navigated') {
              res.end('Successfully navigated');
            } else {
              res.end('');
            }
          });
          url = (await listen(server)).url;
        });

        afterAll(() => {
          server.close();
        });

        it('allows the window to be closed from the event listener', () =>
          new Promise<void>((resolve) => {
            w.webContents.once('will-frame-navigate', () => {
              w.close();
              resolve();
            });
            w.loadFile(path.join(fixtures, 'pages', 'will-navigate.html'));
          }));

        it('can be prevented', () =>
          new Promise<void>((resolve, reject) => {
            const done = (error?: unknown) => (error ? reject(error) : resolve());
            let willNavigate = false;
            w.webContents.once('will-frame-navigate', (e) => {
              willNavigate = true;
              e.preventDefault();
            });
            w.webContents.on('did-stop-loading', () => {
              if (willNavigate) {
                // i.e. it shouldn't have had '?navigated' appended to it.
                try {
                  expect(w.webContents.getURL().endsWith('will-navigate.html')).toBe(true);
                  done();
                } catch (e) {
                  done(e);
                }
              }
            });
            w.loadFile(path.join(fixtures, 'pages', 'will-navigate.html'));
          }));

        it('can be prevented when navigating subframe', () =>
          new Promise<void>((resolve, reject) => {
            const done = (error?: unknown) => (error ? reject(error) : resolve());
            let willNavigate = false;
            w.webContents.on(
              'did-frame-navigate',
              (_event, _url, _httpResponseCode, _httpStatusText, isMainFrame, frameProcessId, frameRoutingId) => {
                if (isMainFrame) return;

                w.webContents.once('will-frame-navigate', (e) => {
                  willNavigate = true;
                  e.preventDefault();
                });

                w.webContents.on('did-stop-loading', () => {
                  const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
                  expect(frame).not.toBeUndefined();
                  if (willNavigate) {
                    // i.e. it shouldn't have had '?navigated' appended to it.
                    try {
                      expect(frame!.url.endsWith('/navigate-iframe-immediately')).toBe(true);
                      done();
                    } catch (e) {
                      done(e);
                    }
                  }
                });
              }
            );
            w.loadURL(
              `data:text/html,<iframe src="http://127.0.0.1:${(server.address() as AddressInfo).port}/navigate-iframe-immediately"></iframe>`
            );
          }));

        it('is triggered when navigating from file: to http:', async () => {
          await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
          const navigatedTo = new Promise((resolve) => {
            w.webContents.once('will-frame-navigate', (e) => {
              e.preventDefault();
              resolve(e.url);
            });
          });
          await w.webContents.executeJavaScript(`location.href = ${JSON.stringify(url)}`);
          expect(await navigatedTo).toBe(url + '/');
          expect(w.webContents.getURL()).toMatch(/^file:/);
        });

        it('is triggered when navigating from about:blank to http:', async () => {
          await w.loadURL('about:blank');
          const navigatedTo = new Promise((resolve) => {
            w.webContents.once('will-frame-navigate', (e) => {
              e.preventDefault();
              resolve(e.url);
            });
          });
          await w.webContents.executeJavaScript(`location.href = ${JSON.stringify(url)}`);
          expect(await navigatedTo).toBe(url + '/');
          expect(w.webContents.getURL()).toBe('about:blank');
        });

        it('is triggered when a cross-origin iframe navigates _top', async () => {
          await w.loadURL(
            `data:text/html,<iframe src="http://127.0.0.1:${(server.address() as AddressInfo).port}/navigate-top"></iframe>`
          );
          await setTimeout(1000);

          let willFrameNavigateEmitted = false;
          let isMainFrameValue;
          w.webContents.on('will-frame-navigate', (event) => {
            willFrameNavigateEmitted = true;
            isMainFrameValue = event.isMainFrame;
          });
          const didNavigatePromise = once(w.webContents, 'did-navigate');

          w.webContents.debugger.attach('1.1');
          const targets = await w.webContents.debugger.sendCommand('Target.getTargets');
          const iframeTarget = targets.targetInfos.find((t: any) => t.type === 'iframe');
          const { sessionId } = await w.webContents.debugger.sendCommand('Target.attachToTarget', {
            targetId: iframeTarget.targetId,
            flatten: true
          });
          await w.webContents.debugger.sendCommand(
            'Input.dispatchMouseEvent',
            {
              type: 'mousePressed',
              x: 10,
              y: 10,
              clickCount: 1,
              button: 'left'
            },
            sessionId
          );
          await w.webContents.debugger.sendCommand(
            'Input.dispatchMouseEvent',
            {
              type: 'mouseReleased',
              x: 10,
              y: 10,
              clickCount: 1,
              button: 'left'
            },
            sessionId
          );

          await didNavigatePromise;

          expect(willFrameNavigateEmitted).toBe(true);
          expect(isMainFrameValue).toBe(true);
        });

        it('is triggered when a cross-origin iframe navigates itself', async () => {
          await w.loadURL(
            `data:text/html,<iframe src="http://127.0.0.1:${(server.address() as AddressInfo).port}/navigate-iframe"></iframe>`
          );
          await setTimeout(1000);

          let willNavigateEmitted = false;
          let isMainFrameValue;
          w.webContents.on('will-frame-navigate', (event) => {
            willNavigateEmitted = true;
            isMainFrameValue = event.isMainFrame;
          });
          const didNavigatePromise = once(w.webContents, 'did-frame-navigate');

          w.webContents.debugger.attach('1.1');
          const targets = await w.webContents.debugger.sendCommand('Target.getTargets');
          const iframeTarget = targets.targetInfos.find((t: any) => t.type === 'iframe');
          const { sessionId } = await w.webContents.debugger.sendCommand('Target.attachToTarget', {
            targetId: iframeTarget.targetId,
            flatten: true
          });
          await w.webContents.debugger.sendCommand(
            'Input.dispatchMouseEvent',
            {
              type: 'mousePressed',
              x: 10,
              y: 10,
              clickCount: 1,
              button: 'left'
            },
            sessionId
          );
          await w.webContents.debugger.sendCommand(
            'Input.dispatchMouseEvent',
            {
              type: 'mouseReleased',
              x: 10,
              y: 10,
              clickCount: 1,
              button: 'left'
            },
            sessionId
          );

          await didNavigatePromise;

          expect(willNavigateEmitted).toBe(true);
          expect(isMainFrameValue).toBe(false);
        });

        it('can cancel when a cross-origin iframe navigates itself', async () => {});
      });

      describe('will-redirect event', () => {
        let server: http.Server;
        let url: string;
        beforeAll(async () => {
          server = http.createServer((req, res) => {
            if (req.url === '/302') {
              res.setHeader('Location', '/200');
              res.statusCode = 302;
              res.end();
            } else if (req.url === '/navigate-302') {
              res.end(`<html><body><script>window.location='${url}/302'</script></body></html>`);
            } else {
              res.end();
            }
          });
          url = (await listen(server)).url;
        });

        afterAll(() => {
          server.close();
        });
        it('is emitted on redirects', async () => {
          const willRedirect = once(w.webContents, 'will-redirect');
          w.loadURL(`${url}/302`);
          await willRedirect;
        });

        it('is emitted after will-navigate on redirects', async () => {
          let navigateCalled = false;
          w.webContents.on('will-navigate', () => {
            navigateCalled = true;
          });
          const willRedirect = once(w.webContents, 'will-redirect');
          w.loadURL(`${url}/navigate-302`);
          await willRedirect;
          expect(navigateCalled, 'should have called will-navigate first').toBe(true);
        });

        it('is emitted before did-stop-loading on redirects', async () => {
          let stopCalled = false;
          w.webContents.on('did-stop-loading', () => {
            stopCalled = true;
          });
          const willRedirect = once(w.webContents, 'will-redirect');
          w.loadURL(`${url}/302`);
          await willRedirect;
          expect(stopCalled, 'should not have called did-stop-loading first').toBe(false);
        });

        it('allows the window to be closed from the event listener', async () => {
          const event = once(w.webContents, 'will-redirect');
          w.loadURL(`${url}/302`);
          await event;
          w.close();
        });

        it('can be prevented', () =>
          new Promise<void>((resolve, reject) => {
            const done = (error?: unknown) => (error ? reject(error) : resolve());
            w.webContents.once('will-redirect', (event) => {
              event.preventDefault();
            });
            w.webContents.on('will-navigate', (e, u) => {
              expect(u).toBe(`${url}/302`);
            });
            w.webContents.on('did-stop-loading', () => {
              try {
                expect(w.webContents.getURL(), 'url should not have changed after navigation event').toBe(
                  `${url}/navigate-302`
                );
                done();
              } catch (e) {
                done(e);
              }
            });
            w.webContents.on('will-redirect', (e, u) => {
              try {
                expect(u).toBe(`${url}/200`);
              } catch (e) {
                done(e);
              }
            });
            w.loadURL(`${url}/navigate-302`);
          }));
      });

      describe('ordering', () => {
        let server = null as unknown as http.Server;
        let url = null as unknown as string;
        const navigationEvents = [
          'did-start-navigation',
          'did-navigate-in-page',
          'will-frame-navigate',
          'will-navigate',
          'will-redirect',
          'did-redirect-navigation',
          'did-frame-navigate',
          'did-navigate'
        ];
        beforeAll(async () => {
          server = http.createServer((req, res) => {
            if (req.url === '/navigate') {
              res.end('<a href="/">navigate</a>');
            } else if (req.url === '/redirect') {
              res.end('<a href="/redirect2">redirect</a>');
            } else if (req.url === '/redirect2') {
              res.statusCode = 302;
              res.setHeader('location', url);
              res.end();
            } else if (req.url === '/in-page') {
              res.end('<a href="#in-page">redirect</a><div id="in-page"></div>');
            } else {
              res.end('');
            }
          });
          url = (await listen(server)).url;
        });
        afterAll(() => {
          server.close();
        });
        // Follow the page's link from the renderer rather than by clicking it.
        // Input sent to a window that was never shown can be dropped before it
        // reaches the page (on Wayland the hidden window presents no frames),
        // and then the navigation never starts.
        const followLink = () => w.webContents.executeJavaScript("document.querySelector('a').click()");
        it('exposes a cross-origin iframe during navigation', async () => {
          const port = (server.address() as AddressInfo).port;
          const fixture = path.join(os.tmpdir(), `web-frame-main-navigation-${crypto.randomUUID()}.html`);
          fs.writeFileSync(fixture, `<iframe src="${url}/iframe"></iframe>`);
          defer(() => fs.unlinkSync(fixture));

          const view = new WebContentsView({
            webPreferences: { partition: `wfm-navigation-${crypto.randomUUID()}`, sandbox }
          });
          defer(() => view.webContents.destroy());
          w.contentView.addChildView(view);
          defer(() => w.contentView.removeChildView(view));

          const { webContents } = view;
          const didStartNavigation = new Promise<number>((resolve) => {
            webContents.on('did-start-navigation', (details) => {
              if (!details.isMainFrame) resolve(details.frame!.frameTreeNodeId);
            });
          });
          const headersReceived = new Promise<number>((resolve) => {
            webContents.session.webRequest.onHeadersReceived((details, callback) => {
              const frameTreeNodeId = details.frame?.frameTreeNodeId;
              callback({ responseHeaders: details.responseHeaders });
              if (details.resourceType === 'subFrame' && frameTreeNodeId) resolve(frameTreeNodeId);
            });
          });
          defer(() => webContents.session.webRequest.onHeadersReceived(null));

          await webContents.loadFile(fixture);
          const frameTreeNodeId = await didStartNavigation;
          expect(await headersReceived).toBe(frameTreeNodeId);

          const iframe = webContents.mainFrame.frames[0];
          expect(iframe.frameTreeNodeId).toBe(frameTreeNodeId);
          const navigated = emittedUntil(
            webContents,
            'did-frame-navigate',
            (_event: Electron.Event, _url: string, _code: number, _status: string, isMainFrame: boolean) => !isMainFrame
          );
          iframe.executeJavaScript(`location.href = 'http://localhost:${port}/navigated'`).catch(() => {});
          const [, , , , , processId, routingId] = await navigated;
          const navigatedIframe = webFrameMain.fromId(processId, routingId);
          expect(navigatedIframe).toBe(iframe);
          expect(navigatedIframe!.frameTreeNodeId).toBe(frameTreeNodeId);
        });

        it('recovers a frame when its renderer crashes during navigation', async () => {
          const crossOriginUrl = url.replace('127.0.0.1', 'localhost');
          const view = new WebContentsView({
            webPreferences: { partition: `wfm-crash-navigation-${crypto.randomUUID()}`, sandbox }
          });
          defer(() => view.webContents.destroy());
          w.contentView.addChildView(view);
          defer(() => w.contentView.removeChildView(view));

          const { webContents } = view;
          await webContents.loadURL(`${url}/initial`);

          let resumeNavigation: (() => void) | undefined;
          const frameReceived = new Promise<WebFrameMain>((resolve) => {
            webContents.session.webRequest.onHeadersReceived((details, callback) => {
              if (details.resourceType === 'mainFrame' && details.frame) {
                resumeNavigation = () => callback({ responseHeaders: details.responseHeaders });
                resolve(details.frame);
              } else {
                callback({ responseHeaders: details.responseHeaders });
              }
            });
          });
          defer(() => {
            resumeNavigation?.();
            webContents.session.webRequest.onHeadersReceived(null);
          });

          const navigation = webContents.loadURL(`${crossOriginUrl}/navigated`);
          const frame = await frameReceived;
          const renderProcessGone = once(webContents, 'render-process-gone');
          webContents.forcefullyCrashRenderer();
          await renderProcessGone;
          expect(frame.detached).toBe(true);

          resumeNavigation!();
          resumeNavigation = undefined;
          await navigation;

          expect(webContents.mainFrame).toBe(frame);
          expect(frame.detached).toBe(false);
        });
        it('for initial navigation, event order is consistent', async () => {
          const firedEvents: string[] = [];
          const expectedEventOrder = ['did-start-navigation', 'did-frame-navigate', 'did-navigate'];
          const allEvents = Promise.all(
            expectedEventOrder.map((event) => once(w.webContents, event).then(() => firedEvents.push(event)))
          );
          w.loadURL(url);
          await allEvents;
          expect(firedEvents).toEqual(expectedEventOrder);
        });

        it('for second navigation, event order is consistent', async () => {
          const firedEvents: string[] = [];
          const expectedEventOrder = [
            'did-start-navigation',
            'will-frame-navigate',
            'will-navigate',
            'did-frame-navigate',
            'did-navigate'
          ];
          await w.loadURL(url + '/navigate');
          Promise.all(navigationEvents.map((event) => once(w.webContents, event).then(() => firedEvents.push(event))));
          const navigationFinished = once(w.webContents, 'did-navigate');
          await followLink();
          await navigationFinished;
          expect(firedEvents).toEqual(expectedEventOrder);
        });

        it('when navigating with redirection, event order is consistent', async () => {
          const firedEvents: string[] = [];
          const expectedEventOrder = [
            'did-start-navigation',
            'will-frame-navigate',
            'will-navigate',
            'will-redirect',
            'did-redirect-navigation',
            'did-frame-navigate',
            'did-navigate'
          ];
          await w.loadURL(url + '/redirect');
          Promise.all(navigationEvents.map((event) => once(w.webContents, event).then(() => firedEvents.push(event))));
          const navigationFinished = once(w.webContents, 'did-navigate');
          await followLink();
          await navigationFinished;
          expect(firedEvents).toEqual(expectedEventOrder);
        });

        it('when navigating in-page, event order is consistent', async () => {
          const firedEvents: string[] = [];
          const expectedEventOrder = ['did-start-navigation', 'did-navigate-in-page'];
          await w.loadURL(url + '/in-page');
          Promise.all(navigationEvents.map((event) => once(w.webContents, event).then(() => firedEvents.push(event))));
          const navigationFinished = once(w.webContents, 'did-navigate-in-page');
          await followLink();
          await navigationFinished;
          expect(firedEvents).toEqual(expectedEventOrder);
        });
      });
    });
  }

  describe('visibility', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    describe('BrowserWindow.show()', () => {
      it('should make the window visible', async () => {
        const show = once(w, 'show');
        w.show();
        await show;
        expect(w.isVisible()).toBe(true);
      });
    });

    describe('BrowserWindow.hide()', () => {
      it('should make the window not visible', () => {
        w.show();
        w.hide();
        expect(w.isVisible()).toBe(false);
      });
      it('emits when window is hidden', async () => {
        const shown = once(w, 'show');
        w.show();
        await shown;
        const hidden = once(w, 'hide');
        w.hide();
        await hidden;
        expect(w.isVisible()).toBe(false);
      });
    });
  });

  // Wayland does not allow focus and z-order to be controlled without user input
  ifdescribe(!isWayland)('focus, blur, and z-order', { tags: ['serial'] }, () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    describe('BrowserWindow.show()', () => {
      it('should focus on window', async () => {
        const p = once(w, 'focus');
        w.show();
        await p;
        expect(w.isFocused()).toBe(true);
      });
      it('emits focus event and makes the window visible', async () => {
        const p = once(w, 'focus');
        w.show();
        await p;
        expect(w.isVisible()).toBe(true);
      });
    });

    describe('BrowserWindow.hide()', () => {
      it('should defocus on window', () => {
        w.hide();
        expect(w.isFocused()).toBe(false);
      });
    });

    describe('BrowserWindow.minimize()', () => {
      // TODO(codebytere): Enable for Linux once maximize/minimize events work in CI.
      ifit(process.platform !== 'linux')('should not be visible when the window is minimized', async () => {
        const minimize = once(w, 'minimize');
        w.minimize();
        await minimize;

        expect(w.isMinimized()).toBe(true);
        expect(w.isVisible()).toBe(false);
      });
    });

    describe('BrowserWindow.showInactive()', () => {
      it('should not focus on window', () => {
        w.showInactive();
        expect(w.isFocused()).toBe(false);
      });

      // TODO(dsanders11): Enable for Linux once CI plays nice with these kinds of tests
      ifit(process.platform !== 'linux')('should not restore maximized windows', async () => {
        const maximize = once(w, 'maximize');
        const shown = once(w, 'show');
        w.maximize();
        // TODO(dsanders11): The maximize event isn't firing on macOS for a window initially hidden
        if (process.platform !== 'darwin') {
          await maximize;
        } else {
          await setTimeout(1000);
        }
        w.showInactive();
        await shown;
        expect(w.isMaximized()).toBe(true);
      });

      ifit(process.platform === 'darwin')('should attach child window to parent', async () => {
        const wShow = once(w, 'show');
        w.show();
        await wShow;

        const c = new BrowserWindow({ show: false, parent: w });
        const cShow = once(c, 'show');
        c.showInactive();
        await cShow;

        // verifying by checking that the child tracks the parent's visibility
        const minimized = once(w, 'minimize');
        w.minimize();
        await minimized;

        expect(w.isVisible(), 'parent is visible').toBe(false);
        expect(c.isVisible(), 'child is visible').toBe(false);

        const restored = once(w, 'restore');
        w.restore();
        await restored;

        expect(w.isVisible(), 'parent is visible').toBe(true);
        expect(c.isVisible(), 'child is visible').toBe(true);

        await closeWindow(c, { assertNotWindows: false });
      });
    });

    describe('BrowserWindow.focus()', () => {
      it('does not make the window become visible', () => {
        expect(w.isVisible()).toBe(false);
        w.focus();
        expect(w.isVisible()).toBe(false);
      });

      ifit(process.platform !== 'win32')('focuses a blurred window', async () => {
        {
          const isFocused = once(w, 'focus');
          const isShown = once(w, 'show');
          w.show();
          await isShown;
          // blur() does nothing until the window has actually taken focus.
          await isFocused;
          const isBlurred = once(w, 'blur');
          w.blur();
          await isBlurred;
        }
        expect(w.isFocused()).toBe(false);
        w.focus();
        expect(w.isFocused()).toBe(true);
      });

      ifit(process.platform !== 'darwin')(
        'keeps focus in a child WebContentsView when the window regains focus',
        async () => {
          const shown = once(w, 'focus');
          w.show();
          await shown;
          await w.loadURL('about:blank');
          const child = new WebContentsView();
          w.contentView.addChildView(child);
          child.setBounds({ x: 0, y: 0, width: 200, height: 200 });
          await child.webContents.loadURL('about:blank');
          child.webContents.focus();
          expect(child.webContents.isFocused()).toBe(true);

          const other = new BrowserWindow({ show: false });
          const blurred = once(w, 'blur');
          other.show();
          await blurred;
          expect(child.webContents.isFocused()).toBe(false);

          const refocused = once(w, 'focus');
          w.focus();
          await refocused;
          // The window can report 'focus' before focus inside it has settled:
          // on X11 the activation Electron reports and the views focus
          // restore can land in separate tasks. Wait for the child to get
          // focus back, then check where focus ended up, so a real failure
          // still shows which webContents holds it.
          const focusState = () => ({
            child: child.webContents.isFocused(),
            primary: w.webContents.isFocused()
          });
          await waitUntil(() => child.webContents.isFocused(), { timeout: 5000 }).catch(() => {});
          expect(focusState()).toEqual({ child: true, primary: false });
          other.destroy();
        }
      );

      ifit(process.platform !== 'linux')('acquires focus status from the other windows', async () => {
        const w1 = new BrowserWindow({ show: false });
        const w2 = new BrowserWindow({ show: false });
        const w3 = new BrowserWindow({ show: false });
        {
          const isFocused3 = once(w3, 'focus');
          const isShown1 = once(w1, 'show');
          const isShown2 = once(w2, 'show');
          const isShown3 = once(w3, 'show');
          w1.show();
          w2.show();
          w3.show();
          await isShown1;
          await isShown2;
          await isShown3;
          await isFocused3;
        }
        // TODO(RaisinTen): Investigate why this assertion fails only on Linux.
        expect(w1.isFocused()).toBe(false);
        expect(w2.isFocused()).toBe(false);
        expect(w3.isFocused()).toBe(true);

        w1.focus();
        expect(w1.isFocused()).toBe(true);
        expect(w2.isFocused()).toBe(false);
        expect(w3.isFocused()).toBe(false);

        w2.focus();
        expect(w1.isFocused()).toBe(false);
        expect(w2.isFocused()).toBe(true);
        expect(w3.isFocused()).toBe(false);

        w3.focus();
        expect(w1.isFocused()).toBe(false);
        expect(w2.isFocused()).toBe(false);
        expect(w3.isFocused()).toBe(true);

        {
          const isClosed1 = once(w1, 'closed');
          const isClosed2 = once(w2, 'closed');
          const isClosed3 = once(w3, 'closed');
          w1.destroy();
          w2.destroy();
          w3.destroy();
          await isClosed1;
          await isClosed2;
          await isClosed3;
        }
      });

      ifit(process.platform === 'darwin')('it does not activate the app if focusing an inactive panel', async () => {
        // Show to focus app, then remove existing window
        w.show();
        w.destroy();

        // The test needs the app inactive and Finder frontmost. The app may
        // already be inactive, in which case there is no activation to resign.
        const getActiveAppOsa =
          'tell application "System Events" to get the name of the first process whose frontmost is true';
        const activeApp = () => childProcess.execSync(`osascript -e '${getActiveAppOsa}'`).toString().trim();
        const isInactive: Promise<unknown> = app.isActive() ? once(app, 'did-resign-active') : Promise.resolve();
        childProcess.execSync('osascript -e \'tell application "Finder" to activate\'');
        defer(() => childProcess.execSync('osascript -e \'tell application "Finder" to quit\''));
        await isInactive;
        await waitUntil(() => activeApp() === 'Finder');

        // Create new window
        w = new BrowserWindow({
          type: 'panel',
          height: 200,
          width: 200,
          center: true,
          show: false
        });

        // Wait for 'focus', not 'show': on macOS 'show' is emitted when the
        // window reports itself unoccluded, and a panel shown behind another
        // app's windows may never do so. Becoming key is what matters here.
        const isFocus = once(w, 'focus');

        w.show();
        w.focus();

        await isFocus;

        expect(activeApp()).toBe('Finder');
      });
    });

    // TODO(RaisinTen): Make this work on Windows too.
    // Refs: https://github.com/electron/electron/issues/20464.
    ifdescribe(process.platform !== 'win32')('BrowserWindow.blur()', () => {
      it('removes focus from window', async () => {
        {
          const isFocused = once(w, 'focus');
          const isShown = once(w, 'show');
          w.show();
          await isShown;
          await isFocused;
        }
        expect(w.isFocused()).toBe(true);
        w.blur();
        expect(w.isFocused()).toBe(false);
      });

      ifit(process.platform !== 'linux')('transfers focus status to the next window', async () => {
        const w1 = new BrowserWindow({ show: false });
        const w2 = new BrowserWindow({ show: false });
        const w3 = new BrowserWindow({ show: false });
        {
          const isFocused3 = once(w3, 'focus');
          const isShown1 = once(w1, 'show');
          const isShown2 = once(w2, 'show');
          const isShown3 = once(w3, 'show');
          w1.show();
          w2.show();
          w3.show();
          await isShown1;
          await isShown2;
          await isShown3;
          await isFocused3;
        }
        // TODO(RaisinTen): Investigate why this assertion fails only on Linux.
        expect(w1.isFocused()).toBe(false);
        expect(w2.isFocused()).toBe(false);
        expect(w3.isFocused()).toBe(true);

        w3.blur();
        expect(w1.isFocused()).toBe(false);
        expect(w2.isFocused()).toBe(true);
        expect(w3.isFocused()).toBe(false);

        w2.blur();
        expect(w1.isFocused()).toBe(true);
        expect(w2.isFocused()).toBe(false);
        expect(w3.isFocused()).toBe(false);

        w1.blur();
        expect(w1.isFocused()).toBe(false);
        expect(w2.isFocused()).toBe(false);
        expect(w3.isFocused()).toBe(true);

        {
          const isClosed1 = once(w1, 'closed');
          const isClosed2 = once(w2, 'closed');
          const isClosed3 = once(w3, 'closed');
          w1.destroy();
          w2.destroy();
          w3.destroy();
          await isClosed1;
          await isClosed2;
          await isClosed3;
        }
      });
    });

    describe('BrowserWindow.getFocusedWindow()', () => {
      it('returns the opener window when dev tools window is focused', async () => {
        const p = once(w, 'focus');
        w.show();
        await p;
        w.webContents.openDevTools({ mode: 'undocked' });
        await once(w.webContents, 'devtools-focused');
        expect(BrowserWindow.getFocusedWindow()).toBe(w);
      });
    });

    describe('BrowserWindow.moveTop()', () => {
      afterEach(closeAllWindows);

      it('should not steal focus', async () => {
        const posDelta = 50;
        const wShownInactive = once(w, 'show');
        w.showInactive();
        await wShownInactive;
        expect(w.isFocused()).toBe(false);

        const otherWindow = new BrowserWindow({ show: false, title: 'otherWindow' });
        const otherWindowShown = once(otherWindow, 'show');
        const otherWindowFocused = once(otherWindow, 'focus');
        otherWindow.show();
        await otherWindowShown;
        await otherWindowFocused;
        expect(otherWindow.isFocused()).toBe(true);

        w.moveTop();
        const wPos = w.getPosition();
        const wMoving = once(w, 'move');
        w.setPosition(wPos[0] + posDelta, wPos[1] + posDelta);
        await wMoving;
        expect(w.isFocused()).toBe(false);
        expect(otherWindow.isFocused()).toBe(true);

        const wFocused = once(w, 'focus');
        const otherWindowBlurred = once(otherWindow, 'blur');
        w.focus();
        await wFocused;
        await otherWindowBlurred;
        expect(w.isFocused()).toBe(true);

        otherWindow.moveTop();
        const otherWindowPos = otherWindow.getPosition();
        const otherWindowMoving = once(otherWindow, 'move');
        otherWindow.setPosition(otherWindowPos[0] + posDelta, otherWindowPos[1] + posDelta);
        await otherWindowMoving;
        expect(otherWindow.isFocused()).toBe(false);
        expect(w.isFocused()).toBe(true);

        await closeWindow(otherWindow, { assertNotWindows: false });
        expect(BrowserWindow.getAllWindows()).toHaveLength(1);
      });

      it('should not crash when called on a modal child window', async () => {
        const shown = once(w, 'show');
        w.show();
        await shown;

        const child = new BrowserWindow({ modal: true, parent: w });
        expect(() => {
          child.moveTop();
        }).not.toThrow();
      });
    });

    describe('BrowserWindow.moveAbove(mediaSourceId)', () => {
      it('should throw an exception if wrong formatting', async () => {
        const fakeSourceIds = ['none', 'screen:0', 'window:fake', 'window:1234', 'foobar:1:2'];
        for (const sourceId of fakeSourceIds) {
          expect(() => {
            w.moveAbove(sourceId);
          }).toThrow(/Invalid media source id/);
        }
      });

      it('should throw an exception if wrong type', async () => {
        const fakeSourceIds = [null as any, 123 as any];
        for (const sourceId of fakeSourceIds) {
          expect(() => {
            w.moveAbove(sourceId);
          }).toThrow(/Error processing argument at index 0 */);
        }
      });

      it('should throw an exception if invalid window', async () => {
        // It is very unlikely that these window id exist.
        const fakeSourceIds = ['window:99999999:0', 'window:123456:1', 'window:123456:9'];
        for (const sourceId of fakeSourceIds) {
          expect(() => {
            w.moveAbove(sourceId);
          }).toThrow(/Invalid media source id/);
        }
      });

      it('should not throw an exception', async () => {
        const w2 = new BrowserWindow({ show: false, title: 'window2' });
        const w2Shown = once(w2, 'show');
        w2.show();
        await w2Shown;

        expect(() => {
          w.moveAbove(w2.getMediaSourceId());
        }).not.toThrow();

        await closeWindow(w2, { assertNotWindows: false });
      });
    });

    describe('BrowserWindow.setFocusable()', () => {
      it('can set unfocusable window to focusable', async () => {
        const w2 = new BrowserWindow({ focusable: false });
        const w2Focused = once(w2, 'focus');
        w2.setFocusable(true);
        w2.focus();
        await w2Focused;
        await closeWindow(w2, { assertNotWindows: false });
      });
    });

    describe('BrowserWindow.isFocusable()', () => {
      it('correctly returns whether a window is focusable', async () => {
        const w2 = new BrowserWindow({ focusable: false });
        expect(w2.isFocusable()).toBe(false);

        w2.setFocusable(true);
        expect(w2.isFocusable()).toBe(true);
        await closeWindow(w2, { assertNotWindows: false });
      });
    });

    describe('window.webContents.focus()', () => {
      afterEach(closeAllWindows);
      it('focuses window', async () => {
        const w1 = new BrowserWindow({ x: 100, y: 300, width: 300, height: 200 });
        w1.loadURL('about:blank');
        const w2 = new BrowserWindow({ x: 300, y: 300, width: 300, height: 200 });
        w2.loadURL('about:blank');
        const w1Focused = once(w1, 'focus');
        w1.webContents.focus();
        await w1Focused;
        expect(w1.webContents.isFocused(), 'focuses window').toBe(true);
      });
    });
  });

  describe('sizing', () => {
    let w: BrowserWindow;

    beforeEach(() => {
      w = new BrowserWindow({ show: false, width: 400, height: 400 });
    });

    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    describe('BrowserWindow.setBounds(bounds[, animate])', () => {
      it('sets the window bounds with full bounds', () => {
        const fullBounds = { x: 440, y: 225, width: 500, height: 400 };
        w.setBounds(fullBounds);

        expectBoundsEqual(w.getBounds(), fullBounds);
      });

      it('rounds non-integer bounds', () => {
        w.setBounds({ x: 440.5, y: 225.1, width: 500.4, height: 400.9 });

        const bounds = w.getBounds();
        expect(bounds).toEqual({ x: 441, y: 225, width: 500, height: 401 });
      });

      it('sets the window bounds with partial bounds', () => {
        const fullBounds = { x: 440, y: 225, width: 500, height: 400 };
        w.setBounds(fullBounds);

        const boundsUpdate = { width: 200 };
        w.setBounds(boundsUpdate as any);

        const expectedBounds = { ...fullBounds, ...boundsUpdate };
        expectBoundsEqual(w.getBounds(), expectedBounds);
      });

      ifdescribe(process.platform === 'darwin')('on macOS', () => {
        // FIXME: this was nested inside an it() and so never ran; on the CI
        // macOS hosts no 'resized' arrives after an animated setBounds()
        // (windowDidEndLiveResize is not called, as with reduce motion).
        it.skip("emits 'resized' event after animating", async () => {
          const fullBounds = { x: 440, y: 225, width: 500, height: 400 };
          w.setBounds(fullBounds, true);

          await once(w, 'resized');
        });
      });

      it('does not emits the resize event for move-only changes', async () => {
        const [x, y] = w.getPosition();

        w.once('resize', () => {
          expect.fail('resize event should not be emitted');
        });

        w.setBounds({ x: x + 10, y: y + 10 });
      });
    });

    describe('BrowserWindow.setSize(width, height)', () => {
      it('sets the window size', async () => {
        const size = [300, 400];

        const resized = once(w, 'resize');
        w.setSize(size[0], size[1]);
        await resized;

        expectBoundsEqual(w.getSize(), size);
      });

      it('emits the resize event for single-pixel size changes', async () => {
        const [width, height] = w.getSize();
        const size = [width + 1, height - 1];

        const resized = once(w, 'resize');
        w.setSize(size[0], size[1]);
        await resized;

        expectBoundsEqual(w.getSize(), size);
      });

      ifdescribe(process.platform === 'darwin')('on macOS', () => {
        // FIXME: see the setBounds() variant above.
        it.skip("emits 'resized' event after animating", async () => {
          const size = [300, 400];
          w.setSize(size[0], size[1], true);

          await once(w, 'resized');
        });
      });
    });

    describe('BrowserWindow.setMinimum/MaximumSize(width, height)', () => {
      it('sets the maximum and minimum size of the window', () => {
        expect(w.getMinimumSize()).toEqual([0, 0]);
        expect(w.getMaximumSize()).toEqual([0, 0]);

        w.setMinimumSize(100, 100);
        expectBoundsEqual(w.getMinimumSize(), [100, 100]);
        expectBoundsEqual(w.getMaximumSize(), [0, 0]);

        w.setMaximumSize(900, 600);
        expectBoundsEqual(w.getMinimumSize(), [100, 100]);
        expectBoundsEqual(w.getMaximumSize(), [900, 600]);
      });

      it('creates window at min size when a smaller size is requested', () => {
        const w1 = new BrowserWindow({
          show: false,
          width: 200,
          height: 200,
          minWidth: 300,
          minHeight: 300
        });
        defer(() => closeWindow(w1, { assertNotWindows: false }));
        const size = w1.getSize();
        expect(size[0]).toBe(300);
        expect(size[1]).toBe(300);
      });

      it('creates window at max size when a larger size is requested', () => {
        const w1 = new BrowserWindow({
          show: false,
          width: 300,
          height: 300,
          maxWidth: 200,
          maxHeight: 200
        });
        defer(() => closeWindow(w1, { assertNotWindows: false }));
        const size = w1.getSize();
        expect(size[0]).toBe(200);
        expect(size[1]).toBe(200);
      });

      it('enforces minimum size', async () => {
        w.setMinimumSize(300, 300);
        const resize = once(w, 'resize');
        w.setSize(100, 100);
        await resize;
        const size = w.getSize();
        expect(size[0]).toBeGreaterThanOrEqual(300);
        expect(size[1]).toBeGreaterThanOrEqual(300);
      });

      it('enforces maximum size', async () => {
        w.setMaximumSize(200, 200);
        const resize = once(w, 'resize');
        w.setSize(500, 500);
        await resize;
        const size = w.getSize();
        expect(size[0]).toBeLessThanOrEqual(200);
        expect(size[1]).toBeLessThanOrEqual(200);
      });
    });

    describe('explicit x/y at construction', () => {
      // Regression: on Windows, the HWND was created at (0,0) with
      // primary-monitor DPI then moved, producing wrong bounds. Now that
      // the origin is threaded into params.bounds on all platforms, run
      // the test everywhere. CI is single-display so this only validates
      // the construction path, not true cross-monitor behaviour.
      afterEach(closeAllWindows);

      for (const frame of [true, false]) {
        it(`reports requested bounds when created with explicit x/y (frame: ${frame})`, () => {
          const requested = { x: 120, y: 140, width: 420, height: 320 };
          const win = new BrowserWindow({ show: false, frame, ...requested });
          expectBoundsEqual(win.getBounds(), requested);
        });
      }
    });

    describe('BrowserWindow.setAspectRatio(ratio)', () => {
      it('resets the behaviour when passing in 0', async () => {
        const size = [300, 400];
        w.setAspectRatio(1 / 2);
        w.setAspectRatio(0);
        const resize = once(w, 'resize');
        w.setSize(size[0], size[1]);
        await resize;
        expectBoundsEqual(w.getSize(), size);
      });

      it("doesn't change bounds when maximum size is set", () => {
        w.setMenu(null);
        w.setMaximumSize(400, 400);
        // Without https://github.com/electron/electron/pull/29101
        // following call would shrink the window to 384x361.
        // There would be also DCHECK in resize_utils.cc on
        // debug build.
        w.setAspectRatio(1.0);
        expectBoundsEqual(w.getSize(), [400, 400]);
      });
    });

    describe('BrowserWindow.setPosition(x, y)', () => {
      it('sets the window position', async () => {
        const pos = [10, 10];
        const move = once(w, 'move');
        w.setPosition(pos[0], pos[1]);
        await move;
        expect(w.getPosition()).toEqual(pos);
      });
    });

    ifdescribe(process.platform !== 'darwin')('BrowserWindow.center()', () => {
      for (const frame of [true, false]) {
        it(`moves a window to the center and preserves its size (frame: ${frame})`, () => {
          const w = new BrowserWindow({ show: false, frame, width: 600, height: 400 });

          const { workArea } = screen.getDisplayMatching(w.getBounds());
          w.setPosition(workArea.x, workArea.y);
          w.center();
          expectCenteredBounds(w, 600, 400);
          w.destroy();
        });
      }
    });

    describe('BrowserWindow.setContentSize(width, height)', () => {
      it('sets the content size', async () => {
        // NB. The CI server has a very small screen. Attempting to size the window
        // larger than the screen will limit the window's size to the screen and
        // cause the test to fail.
        const size = [456, 567];
        w.setContentSize(size[0], size[1]);
        await new Promise(setImmediate);
        const after = w.getContentSize();
        expect(after).toEqual(size);
      });

      it('works for a frameless window', async () => {
        w.destroy();
        w = new BrowserWindow({
          show: false,
          frame: false,
          width: 400,
          height: 400
        });
        const size = [456, 567];
        w.setContentSize(size[0], size[1]);
        await new Promise(setImmediate);
        const after = w.getContentSize();
        expect(after).toEqual(size);
      });
    });

    // Windows cannot be programmatically moved on Wayland
    ifdescribe(!isWayland)('BrowserWindow.setContentBounds(bounds)', () => {
      it('sets the content size and position', async () => {
        const bounds = { x: 10, y: 10, width: 250, height: 250 };
        const resize = once(w, 'resize');
        w.setContentBounds(bounds);
        await resize;
        await setTimeout();
        expectBoundsEqual(w.getContentBounds(), bounds);
      });
      it('works for a frameless window', async () => {
        w.destroy();
        w = new BrowserWindow({
          show: false,
          frame: false,
          width: 300,
          height: 300
        });
        const bounds = { x: 10, y: 10, width: 250, height: 250 };
        const resize = once(w, 'resize');
        w.setContentBounds(bounds);
        await resize;
        await setTimeout();
        expectBoundsEqual(w.getContentBounds(), bounds);
      });
    });

    describe('BrowserWindow.getBackgroundColor()', () => {
      it('returns default value if no backgroundColor is set', () => {
        w.destroy();
        w = new BrowserWindow({});
        expect(w.getBackgroundColor()).toBe('#FFFFFF');
      });

      it('returns correct value if backgroundColor is set', () => {
        const backgroundColor = '#BBAAFF';
        w.destroy();
        w = new BrowserWindow({
          backgroundColor
        });
        expect(w.getBackgroundColor()).toBe(backgroundColor);
      });

      it('returns correct value from setBackgroundColor()', () => {
        const backgroundColor = '#AABBFF';
        w.destroy();
        w = new BrowserWindow({});
        w.setBackgroundColor(backgroundColor);
        expect(w.getBackgroundColor()).toBe(backgroundColor);
      });

      it('returns correct color with multiple passed formats', async () => {
        w.destroy();
        w = new BrowserWindow({});

        await w.loadURL('about:blank');

        const colors = new Map([
          ['blueviolet', '#8A2BE2'],
          ['rgb(255, 0, 185)', '#FF00B9'],
          ['hsl(155, 100%, 50%)', '#00FF95'],
          ['#355E3B', '#355E3B']
        ]);

        for (const [color, hex] of colors) {
          w.setBackgroundColor(color);
          expect(w.getBackgroundColor()).toBe(hex);
        }
      });

      it('can set the background color with transparency', async () => {
        w.destroy();
        w = new BrowserWindow({});

        await w.loadURL('about:blank');

        const colors = new Map([
          ['hsl(155, 100%, 50%)', '#00FF95'],
          ['rgba(245, 40, 145, 0.8)', '#F52891'],
          ['#1D1F21d9', '#1F21D9']
        ]);

        for (const [color, hex] of colors) {
          w.setBackgroundColor(color);
          expect(w.getBackgroundColor()).toBe(hex);
        }
      });
    });

    describe('BrowserWindow.getNormalBounds()', () => {
      describe('Normal state', () => {
        it('checks normal bounds after resize', async () => {
          const size = [300, 400];
          const resize = once(w, 'resize');
          w.setSize(size[0], size[1]);
          await resize;
          expectBoundsEqual(w.getNormalBounds(), w.getBounds());
        });

        it('checks normal bounds after move', async () => {
          const pos = [10, 10];
          const move = once(w, 'move');
          w.setPosition(pos[0], pos[1]);
          await move;
          expectBoundsEqual(w.getNormalBounds(), w.getBounds());
        });
      });

      ifdescribe(process.platform !== 'linux')('Maximized state', () => {
        it('checks normal bounds when maximized', async () => {
          const bounds = w.getBounds();
          const maximize = once(w, 'maximize');
          w.show();
          w.maximize();
          await maximize;
          expectBoundsEqual(w.getNormalBounds(), bounds);
        });

        it('updates normal bounds after resize and maximize', async () => {
          const size = [300, 400];
          const resize = once(w, 'resize');
          w.setSize(size[0], size[1]);
          await resize;
          const original = w.getBounds();

          const maximize = once(w, 'maximize');
          w.maximize();
          await maximize;

          const normal = w.getNormalBounds();
          const bounds = w.getBounds();

          expect(normal).toEqual(original);
          expect(normal).not.toEqual(bounds);

          const close = once(w, 'close');
          w.close();
          await close;
        });

        it('updates normal bounds after move and maximize', async () => {
          const pos = [10, 10];
          const move = once(w, 'move');
          w.setPosition(pos[0], pos[1]);
          await move;
          const original = w.getBounds();

          const maximize = once(w, 'maximize');
          w.maximize();
          await maximize;

          const normal = w.getNormalBounds();
          const bounds = w.getBounds();

          expect(normal).toEqual(original);
          expect(normal).not.toEqual(bounds);

          const close = once(w, 'close');
          w.close();
          await close;
        });

        it('checks normal bounds when unmaximized', async () => {
          const bounds = w.getBounds();
          w.once('maximize', () => {
            w.unmaximize();
          });
          const unmaximize = once(w, 'unmaximize');
          w.show();
          w.maximize();
          await unmaximize;
          expectBoundsEqual(w.getNormalBounds(), bounds);
        });

        it('correctly reports maximized state after maximizing then minimizing', async () => {
          w.destroy();
          w = new BrowserWindow({ show: false });

          w.show();

          const maximize = once(w, 'maximize');
          w.maximize();
          await maximize;

          const minimize = once(w, 'minimize');
          w.minimize();
          await minimize;

          expect(w.isMaximized()).toBe(false);
          expect(w.isMinimized()).toBe(true);
        });

        it('correctly reports maximized state after maximizing then fullscreening', { tags: ['serial'] }, async () => {
          w.destroy();
          w = new BrowserWindow({ show: false });

          w.show();

          const maximize = once(w, 'maximize');
          w.maximize();
          await maximize;

          const enterFS = once(w, 'enter-full-screen');
          w.setFullScreen(true);
          await enterFS;

          expect(w.isMaximized()).toBe(false);
          expect(w.isFullScreen()).toBe(true);
        });

        it('does not crash if maximized, minimized, then restored to maximized state', () =>
          new Promise<void>((resolve) => {
            w.destroy();
            w = new BrowserWindow({ show: false });

            w.show();

            let count = 0;

            w.on('maximize', () => {
              if (count === 0) {
                syncSetTimeout(() => {
                  w.minimize();
                });
              }
              count++;
            });

            w.on('minimize', () => {
              if (count === 1) {
                syncSetTimeout(() => {
                  w.restore();
                });
              }
              count++;
            });

            w.on('restore', () => {
              try {
                throw new Error('hey!');
              } catch (e: any) {
                expect(e.message).toBe('hey!');
                resolve();
              }
            });

            w.maximize();
          }));

        it('checks normal bounds for maximized transparent window', async () => {
          w.destroy();
          w = new BrowserWindow({
            transparent: true,
            show: false
          });
          w.show();

          const bounds = w.getNormalBounds();

          const maximize = once(w, 'maximize');
          w.maximize();
          await maximize;

          expectBoundsEqual(w.getNormalBounds(), bounds);
        });

        it('does not change size for a frameless window with min size', async () => {
          w.destroy();
          w = new BrowserWindow({
            show: false,
            frame: false,
            width: 300,
            height: 300,
            minWidth: 300,
            minHeight: 300
          });
          const bounds = w.getBounds();
          w.once('maximize', () => {
            w.unmaximize();
          });
          const unmaximize = once(w, 'unmaximize');
          w.show();
          w.maximize();
          await unmaximize;
          expectBoundsEqual(w.getNormalBounds(), bounds);
        });

        it('correctly checks transparent window maximization state', async () => {
          w.destroy();
          w = new BrowserWindow({
            show: false,
            width: 300,
            height: 300,
            transparent: true
          });

          const maximize = once(w, 'maximize');
          w.show();
          w.maximize();
          await maximize;
          expect(w.isMaximized()).toBe(true);
          const unmaximize = once(w, 'unmaximize');
          w.unmaximize();
          await unmaximize;
          expect(w.isMaximized()).toBe(false);
        });

        it('returns the correct value for windows with an aspect ratio', async () => {
          w.destroy();
          w = new BrowserWindow({
            show: false,
            fullscreenable: false
          });

          w.setAspectRatio(16 / 11);

          const maximize = once(w, 'maximize');
          w.show();
          w.maximize();
          await maximize;

          expect(w.isMaximized()).toBe(true);
          w.resizable = false;
          expect(w.isMaximized()).toBe(true);
        });
      });

      ifdescribe(process.platform !== 'linux')('Minimized state', () => {
        it('checks normal bounds when minimized', async () => {
          const bounds = w.getBounds();
          const minimize = once(w, 'minimize');
          w.show();
          w.minimize();
          await minimize;
          expectBoundsEqual(w.getNormalBounds(), bounds);
        });

        it('updates normal bounds after move and minimize', async () => {
          const pos = [10, 10];
          const move = once(w, 'move');
          w.setPosition(pos[0], pos[1]);
          await move;
          const original = w.getBounds();

          const minimize = once(w, 'minimize');
          w.minimize();
          await minimize;

          const normal = w.getNormalBounds();

          expect(original).toEqual(normal);
          expectBoundsEqual(normal, w.getBounds());
        });

        it('updates normal bounds after resize and minimize', async () => {
          const size = [300, 400];
          const resize = once(w, 'resize');
          w.setSize(size[0], size[1]);
          await resize;
          const original = w.getBounds();

          const minimize = once(w, 'minimize');
          w.minimize();
          await minimize;

          const normal = w.getNormalBounds();

          expect(original).toEqual(normal);
          expectBoundsEqual(normal, w.getBounds());
        });

        it('checks normal bounds when restored', async () => {
          const bounds = w.getBounds();
          w.once('minimize', () => {
            w.restore();
          });
          const restore = once(w, 'restore');
          w.show();
          w.minimize();
          await restore;
          expectBoundsEqual(w.getNormalBounds(), bounds);
        });

        it('does not change size for a frameless window with min size', async () => {
          w.destroy();
          w = new BrowserWindow({
            show: false,
            frame: false,
            width: 300,
            height: 300,
            minWidth: 300,
            minHeight: 300
          });
          const bounds = w.getBounds();
          w.once('minimize', () => {
            w.restore();
          });
          const restore = once(w, 'restore');
          w.show();
          w.minimize();
          await restore;
          expectBoundsEqual(w.getNormalBounds(), bounds);
        });
      });

      ifdescribe(process.platform === 'win32')('Fullscreen state', { tags: ['serial'] }, () => {
        describe('with properties', () => {
          it('can be set with the fullscreen constructor option', async () => {
            await closeWindow(w);
            w = new BrowserWindow({ fullscreen: true });
            expect(w.fullScreen).toBe(true);
          });

          it('can be changed', () => {
            w.fullScreen = false;
            expect(w.fullScreen).toBe(false);
            w.fullScreen = true;
            expect(w.fullScreen).toBe(true);
          });

          it('is in the new state when enter-full-screen and leave-full-screen are emitted', () => {
            const states: boolean[] = [];
            w.once('enter-full-screen', () => states.push(w.fullScreen));
            w.once('leave-full-screen', () => states.push(w.fullScreen));
            w.fullScreen = true;
            w.fullScreen = false;
            expect(states).toEqual([true, false]);
          });

          it("checks normal bounds when fullscreen'ed", async () => {
            const bounds = w.getBounds();
            const enterFullScreen = once(w, 'enter-full-screen');
            w.show();
            w.fullScreen = true;
            await enterFullScreen;
            expectBoundsEqual(w.getNormalBounds(), bounds);
          });

          it('updates normal bounds after resize and fullscreen', async () => {
            const size = [300, 400];
            const resize = once(w, 'resize');
            w.setSize(size[0], size[1]);
            await resize;
            const original = w.getBounds();

            const fsc = once(w, 'enter-full-screen');
            w.fullScreen = true;
            await fsc;

            const normal = w.getNormalBounds();
            const bounds = w.getBounds();

            expect(normal).toEqual(original);
            expect(normal).not.toEqual(bounds);

            const close = once(w, 'close');
            w.close();
            await close;
          });

          it('updates normal bounds after move and fullscreen', async () => {
            const pos = [10, 10];
            const move = once(w, 'move');
            w.setPosition(pos[0], pos[1]);
            await move;
            const original = w.getBounds();

            const fsc = once(w, 'enter-full-screen');
            w.fullScreen = true;
            await fsc;

            const normal = w.getNormalBounds();
            const bounds = w.getBounds();

            expect(normal).toEqual(original);
            expect(normal).not.toEqual(bounds);

            const close = once(w, 'close');
            w.close();
            await close;
          });

          it("checks normal bounds when unfullscreen'ed", async () => {
            const bounds = w.getBounds();
            w.once('enter-full-screen', () => {
              w.fullScreen = false;
            });
            const leaveFullScreen = once(w, 'leave-full-screen');
            w.show();
            w.fullScreen = true;
            await leaveFullScreen;
            expectBoundsEqual(w.getNormalBounds(), bounds);
          });
        });

        describe('with functions', () => {
          it('can be set with the fullscreen constructor option', async () => {
            await closeWindow(w);
            w = new BrowserWindow({ fullscreen: true });
            expect(w.isFullScreen()).toBe(true);
          });

          it('can be changed', () => {
            w.setFullScreen(false);
            expect(w.isFullScreen()).toBe(false);
            w.setFullScreen(true);
            expect(w.isFullScreen()).toBe(true);
          });

          it("checks normal bounds when fullscreen'ed", async () => {
            const bounds = w.getBounds();
            w.show();

            const enterFullScreen = once(w, 'enter-full-screen');
            w.setFullScreen(true);
            await enterFullScreen;

            expectBoundsEqual(w.getNormalBounds(), bounds);
          });

          it('updates normal bounds after resize and fullscreen', async () => {
            const size = [300, 400];
            const resize = once(w, 'resize');
            w.setSize(size[0], size[1]);
            await resize;
            const original = w.getBounds();

            const fsc = once(w, 'enter-full-screen');
            w.setFullScreen(true);
            await fsc;

            const normal = w.getNormalBounds();
            const bounds = w.getBounds();

            expect(normal).toEqual(original);
            expect(normal).not.toEqual(bounds);

            const close = once(w, 'close');
            w.close();
            await close;
          });

          it('updates normal bounds after move and fullscreen', async () => {
            const pos = [10, 10];
            const move = once(w, 'move');
            w.setPosition(pos[0], pos[1]);
            await move;
            const original = w.getBounds();

            const fsc = once(w, 'enter-full-screen');
            w.setFullScreen(true);
            await fsc;

            const normal = w.getNormalBounds();
            const bounds = w.getBounds();

            expect(normal).toEqual(original);
            expect(normal).not.toEqual(bounds);

            const close = once(w, 'close');
            w.close();
            await close;
          });

          it("checks normal bounds when unfullscreen'ed", async () => {
            const bounds = w.getBounds();
            w.show();

            const enterFullScreen = once(w, 'enter-full-screen');
            w.setFullScreen(true);
            await enterFullScreen;

            const leaveFullScreen = once(w, 'leave-full-screen');
            w.setFullScreen(false);
            await leaveFullScreen;

            expectBoundsEqual(w.getNormalBounds(), bounds);
          });
        });
      });
    });
  });

  ifdescribe(process.platform === 'darwin')('tabbed windows', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false });
    });
    afterEach(closeAllWindows);

    describe('BrowserWindow.selectPreviousTab()', () => {
      it('does not throw', () => {
        expect(() => {
          w.selectPreviousTab();
        }).not.toThrow();
      });
    });

    describe('BrowserWindow.selectNextTab()', () => {
      it('does not throw', () => {
        expect(() => {
          w.selectNextTab();
        }).not.toThrow();
      });
    });

    describe('BrowserWindow.showAllTabs()', () => {
      it('does not throw', () => {
        expect(() => {
          w.showAllTabs();
        }).not.toThrow();
      });
    });

    describe('BrowserWindow.mergeAllWindows()', () => {
      it('does not throw', () => {
        expect(() => {
          w.mergeAllWindows();
        }).not.toThrow();
      });
    });

    describe('BrowserWindow.moveTabToNewWindow()', () => {
      it('does not throw', () => {
        expect(() => {
          w.moveTabToNewWindow();
        }).not.toThrow();
      });
    });

    describe('BrowserWindow.toggleTabBar()', () => {
      it('does not throw', () => {
        expect(() => {
          w.toggleTabBar();
        }).not.toThrow();
      });
    });

    describe('BrowserWindow.addTabbedWindow()', () => {
      it('does not throw', async () => {
        const tabbedWindow = new BrowserWindow({});
        expect(() => {
          w.addTabbedWindow(tabbedWindow);
        }).not.toThrow();

        expect(BrowserWindow.getAllWindows()).toHaveLength(2); // w + tabbedWindow

        await closeWindow(tabbedWindow, { assertNotWindows: false });
        expect(BrowserWindow.getAllWindows()).toHaveLength(1); // w
      });

      it('throws when called on itself', () => {
        expect(() => {
          w.addTabbedWindow(w);
        }).toThrow('AddTabbedWindow cannot be called by a window on itself.');
      });
    });

    describe('BrowserWindow.tabbingIdentifier', () => {
      it('is undefined if no tabbingIdentifier was set', () => {
        const w = new BrowserWindow({ show: false });
        expect(w.tabbingIdentifier, 'tabbingIdentifier').toBeUndefined();
      });

      it('returns the window tabbingIdentifier', () => {
        const w = new BrowserWindow({ show: false, tabbingIdentifier: 'group1' });
        expect(w.tabbingIdentifier).toBe('group1');
      });
    });
  });

  ifdescribe(process.platform !== 'darwin')('autoHideMenuBar state', () => {
    afterEach(closeAllWindows);

    describe('for properties', () => {
      it('can be set with autoHideMenuBar constructor option', () => {
        const w = new BrowserWindow({ show: false, autoHideMenuBar: true });
        expect(w.autoHideMenuBar, 'autoHideMenuBar').toBe(true);
      });

      it('can be changed', () => {
        const w = new BrowserWindow({ show: false });
        expect(w.autoHideMenuBar, 'autoHideMenuBar').toBe(false);
        w.autoHideMenuBar = true;
        expect(w.autoHideMenuBar, 'autoHideMenuBar').toBe(true);
        w.autoHideMenuBar = false;
        expect(w.autoHideMenuBar, 'autoHideMenuBar').toBe(false);
      });
    });

    describe('for functions', () => {
      it('can be set with autoHideMenuBar constructor option', () => {
        const w = new BrowserWindow({ show: false, autoHideMenuBar: true });
        expect(w.isMenuBarAutoHide(), 'autoHideMenuBar').toBe(true);
      });

      it('can be changed', () => {
        const w = new BrowserWindow({ show: false });
        expect(w.isMenuBarAutoHide(), 'autoHideMenuBar').toBe(false);
        w.setAutoHideMenuBar(true);
        expect(w.isMenuBarAutoHide(), 'autoHideMenuBar').toBe(true);
        w.setAutoHideMenuBar(false);
        expect(w.isMenuBarAutoHide(), 'autoHideMenuBar').toBe(false);
      });
    });
  });

  describe('BrowserWindow.capturePage(rect)', () => {
    afterEach(closeAllWindows);

    it('returns a Promise with a Buffer', async () => {
      const w = new BrowserWindow({ show: false });
      const image = await w.capturePage({
        x: 0,
        y: 0,
        width: 100,
        height: 100
      });

      expect(image.isEmpty()).toBe(true);
    });

    ifit(process.platform === 'darwin')('honors the stayHidden argument', async () => {
      const w = new BrowserWindow({
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      w.loadFile(path.join(fixtures, 'pages', 'visibilitychange.html'));

      {
        const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');
        expect(visibilityState).toBe('visible');
        expect(hidden, 'hidden').toBe(false);
      }

      w.hide();

      {
        const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');
        expect(visibilityState).toBe('hidden');
        expect(hidden, 'hidden').toBe(true);
      }

      await w.capturePage({ x: 0, y: 0, width: 0, height: 0 }, { stayHidden: true });

      const visible = await w.webContents.executeJavaScript('document.visibilityState');
      expect(visible).toBe('hidden');
    });

    it('resolves when the window is occluded', async () => {
      const w1 = new BrowserWindow({ show: false });
      w1.loadFile(path.join(fixtures, 'pages', 'a.html'));
      await once(w1, 'ready-to-show');
      w1.show();

      const w2 = new BrowserWindow({ show: false });
      w2.loadFile(path.join(fixtures, 'pages', 'a.html'));
      await once(w2, 'ready-to-show');
      w2.show();

      const visibleImage = await w1.capturePage();
      expect(visibleImage.isEmpty()).toBe(false);
    });

    it('resolves when the window is not visible', async () => {
      const w = new BrowserWindow({ show: false });
      w.loadFile(path.join(fixtures, 'pages', 'a.html'));
      await once(w, 'ready-to-show');
      w.show();

      const visibleImage = await w.capturePage();
      expect(visibleImage.isEmpty()).toBe(false);

      w.minimize();

      const hiddenImage = await w.capturePage();
      expect(hiddenImage.isEmpty()).toBe(false);
    });

    it('preserves transparency', async () => {
      const w = new BrowserWindow({ show: false, transparent: true });
      w.loadFile(path.join(fixtures, 'pages', 'theme-color.html'));
      await once(w, 'ready-to-show');
      w.show();

      const image = await w.capturePage();
      const imgBuffer = image.toPNG();

      // Check the 25th byte in the PNG.
      // Values can be 0,2,3,4, or 6. We want 6, which is RGB + Alpha
      expect(imgBuffer[25]).toBe(6);
    });
  });

  describe('BrowserWindow.setProgressBar(progress)', () => {
    let w: BrowserWindow;
    beforeAll(() => {
      w = new BrowserWindow({ show: false });
    });
    afterAll(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });
    it('sets the progress', () => {
      expect(() => {
        if (process.platform === 'darwin') {
          app.dock?.setIcon(path.join(fixtures, 'assets', 'logo.png'));
        }
        w.setProgressBar(0.5);

        if (process.platform === 'darwin') {
          app.dock?.setIcon(null as any);
        }
        w.setProgressBar(-1);
      }).not.toThrow();
    });
    it('sets the progress using "paused" mode', () => {
      expect(() => {
        w.setProgressBar(0.5, { mode: 'paused' });
      }).not.toThrow();
    });
    it('sets the progress using "error" mode', () => {
      expect(() => {
        w.setProgressBar(0.5, { mode: 'error' });
      }).not.toThrow();
    });
    it('sets the progress using "normal" mode', () => {
      expect(() => {
        w.setProgressBar(0.5, { mode: 'normal' });
      }).not.toThrow();
    });
  });

  ifdescribe(process.platform === 'win32')('BrowserWindow.{get|set}AccentColor', () => {
    afterEach(closeAllWindows);

    it('throws if called with an invalid parameter', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        // @ts-ignore this is wrong on purpose.
        w.setAccentColor([1, 2, 3]);
      }).toThrow('Invalid accent color value - must be null, hex string, or boolean');
    });

    it('throws if called with an invalid parameter', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        // @ts-ignore this is wrong on purpose.
        w.setAccentColor(new Date());
      }).toThrow('Invalid accent color value - must be null, hex string, or boolean');
    });

    it('can be reset with null', () => {
      const w = new BrowserWindow({ show: false });
      w.setAccentColor('#FF0000');
      expect(w.getAccentColor()).toBe('#FF0000');
      w.setAccentColor(null);
      expect(w.getAccentColor()).not.toBe('#FF0000');
    });

    it('returns the accent color after setting it to a string', () => {
      const w = new BrowserWindow({ show: false });
      const testColor = '#FF0000';
      w.setAccentColor(testColor);
      const accentColor = w.getAccentColor();
      expect(accentColor).toBeTypeOf('string');
      expect(accentColor).toBe(testColor);
    });

    it('returns the accent color after setting it to false', () => {
      const w = new BrowserWindow({ show: false });
      w.setAccentColor(false);
      const accentColor = w.getAccentColor();
      expect(accentColor).toBeTypeOf('boolean');
      expect(accentColor).toBe(false);
    });

    it('returns a system color when set to true', () => {
      const w = new BrowserWindow({ show: false });
      w.setAccentColor(true);
      const accentColor = w.getAccentColor();
      expect(accentColor).toBeTypeOf('string');
      expect(accentColor).toMatch(/^#[0-9A-F]{6}$/i);
    });

    it('matches the systemPreferences system color when true', () => {
      const w = new BrowserWindow({ show: false });
      w.setAccentColor(true);
      const accentColor = w.getAccentColor() as string;
      const systemColor = systemPreferences.getAccentColor().slice(0, 6);
      expect(accentColor).toBe(`#${systemColor}`);
    });

    it('returns the correct accent color after multiple changes', () => {
      const w = new BrowserWindow({ show: false });

      const testColor1 = '#00FF00';
      w.setAccentColor(testColor1);
      expect(w.getAccentColor()).toBe(testColor1);

      w.setAccentColor(false);
      expect(w.getAccentColor()).toBe(false);

      const testColor2 = '#0000FF';
      w.setAccentColor(testColor2);
      expect(w.getAccentColor()).toBe(testColor2);

      w.setAccentColor(true);
      const systemColor = w.getAccentColor();
      expect(systemColor).toBeTypeOf('string');
      expect(systemColor).toMatch(/^#[0-9A-F]{6}$/i);
    });

    it('handles CSS color names correctly', () => {
      const w = new BrowserWindow({ show: false });
      const testColor = 'red';
      w.setAccentColor(testColor);
      const accentColor = w.getAccentColor();
      expect(accentColor).toBeTypeOf('string');
      expect(accentColor).toBe('#FF0000');
    });

    it('handles RGB color values correctly', () => {
      const w = new BrowserWindow({ show: false });
      const testColor = 'rgb(255, 128, 0)';
      w.setAccentColor(testColor);
      const accentColor = w.getAccentColor();
      expect(accentColor).toBeTypeOf('string');
      expect(accentColor).toBe('#FF8000');
    });

    it('persists accent color across window operations', () => {
      const w = new BrowserWindow({ show: false });
      const testColor = '#ABCDEF';
      w.setAccentColor(testColor);

      w.show();
      w.hide();

      expect(w.getAccentColor()).toBe(testColor);
    });
  });

  describe('BrowserWindow.setAlwaysOnTop(flag, level)', () => {
    let w: BrowserWindow;
    const alwaysOnTopSettleTimeout = 5000;

    const waitForAlwaysOnTop = async (alwaysOnTop: boolean, label: string) => {
      try {
        await waitUntil(() => w.isAlwaysOnTop() === alwaysOnTop, {
          rate: 50,
          timeout: alwaysOnTopSettleTimeout
        });
      } catch (error) {
        throw new Error(`${label}: ${(error as Error).message}`);
      }
    };

    const setAlwaysOnTopAndWaitForState = async (alwaysOnTop: boolean, label: string) => {
      const alwaysOnTopChanged = once(w, 'always-on-top-changed') as Promise<[any, boolean]>;
      w.setAlwaysOnTop(alwaysOnTop);
      const [, emittedAlwaysOnTop] = await alwaysOnTopChanged;
      expect(emittedAlwaysOnTop, `${label}: unexpected event payload`).toBe(alwaysOnTop);
      await waitForAlwaysOnTop(alwaysOnTop, label);
    };

    afterEach(closeAllWindows);

    beforeEach(() => {
      w = new BrowserWindow({ show: true });
    });

    it('sets the window as always on top', () => {
      expect(w.isAlwaysOnTop(), 'is alwaysOnTop').toBe(false);
      w.setAlwaysOnTop(true, 'screen-saver');
      expect(w.isAlwaysOnTop(), 'is not alwaysOnTop').toBe(true);
      w.setAlwaysOnTop(false);
      expect(w.isAlwaysOnTop(), 'is alwaysOnTop').toBe(false);
      w.setAlwaysOnTop(true);
      expect(w.isAlwaysOnTop(), 'is not alwaysOnTop').toBe(true);
    });

    ifit(process.platform === 'darwin')('resets the windows level on minimize', async () => {
      expect(w.isAlwaysOnTop(), 'is alwaysOnTop').toBe(false);
      w.setAlwaysOnTop(true, 'screen-saver');
      expect(w.isAlwaysOnTop(), 'is not alwaysOnTop').toBe(true);
      const minimized = once(w, 'minimize');
      w.minimize();
      await minimized;
      expect(w.isAlwaysOnTop(), 'is alwaysOnTop').toBe(false);
      const restored = once(w, 'restore');
      w.restore();
      await restored;
      expect(w.isAlwaysOnTop(), 'is not alwaysOnTop').toBe(true);
    });

    it('causes the right value to be emitted on `always-on-top-changed`', async () => {
      expect(w.isAlwaysOnTop(), 'is alwaysOnTop').toBe(false);
      await setAlwaysOnTopAndWaitForState(true, 'single transition');
    });

    ifit(process.platform === 'win32')(
      'eventually becomes consistent with the emitted value after enable and disable transitions',
      async () => {
        expect(w.isAlwaysOnTop(), 'is alwaysOnTop').toBe(false);

        await setAlwaysOnTopAndWaitForState(true, 'enable');
        await setAlwaysOnTopAndWaitForState(false, 'disable');
      }
    );

    ifit(process.platform === 'darwin')('honors the alwaysOnTop level of a child window', () => {
      w = new BrowserWindow({ show: false });
      const c = new BrowserWindow({ parent: w });
      c.setAlwaysOnTop(true, 'screen-saver');

      expect(w.isAlwaysOnTop()).toBe(false);
      expect(c.isAlwaysOnTop(), 'child is not always on top').toBe(true);
      expect(c._getAlwaysOnTopLevel()).toBe('screen-saver');
    });

    it('works when called prior to show', async () => {
      w = new BrowserWindow({ show: false });
      w.setAlwaysOnTop(true, 'screen-saver');
      w.show();
      await setTimeout(1000);
      expect(w.isAlwaysOnTop(), 'is not alwaysOnTop').toBe(true);
    });

    it('works when called prior to showInactive', async () => {
      w = new BrowserWindow({ show: false });
      w.setAlwaysOnTop(true, 'screen-saver');
      w.showInactive();
      await setTimeout(1000);
      expect(w.isAlwaysOnTop(), 'is not alwaysOnTop').toBe(true);
    });
  });

  describe('preconnect feature', () => {
    let w: BrowserWindow;

    let server: http.Server;
    let url: string;
    let connections = 0;

    beforeEach(async () => {
      connections = 0;
      server = http.createServer((req, res) => {
        if (req.url === '/link') {
          res.setHeader('Content-type', 'text/html');
          res.end('<head><link rel="preconnect" href="//example.com" /></head><body>foo</body>');
          return;
        }
        res.end();
      });
      server.on('connection', () => {
        connections++;
      });
      url = (await listen(server)).url;
    });
    afterEach(async () => {
      server.close();
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
      server = null as unknown as http.Server;
    });

    it('calling preconnect() connects to the server', async () => {
      w = new BrowserWindow({ show: false });
      w.webContents.on('did-start-navigation', (event, url) => {
        w.webContents.session.preconnect({ url, numSockets: 4 });
      });
      await w.loadURL(url);
      expect(connections).toBe(4);
    });

    it('does not preconnect unless requested', async () => {
      w = new BrowserWindow({ show: false });
      await w.loadURL(url);
      expect(connections).toBe(1);
    });

    it('parses <link rel=preconnect>', async () => {
      w = new BrowserWindow({ show: true });
      const p = once(w.webContents.mainFrame, 'preconnect');
      w.loadURL(url + '/link');
      const [, preconnectUrl, allowCredentials] = await p;
      expect(preconnectUrl).toBe('http://example.com/');
      expect(allowCredentials, 'allowCredentials').toBe(true);
    });

    it('forwards preconnect hints to the deprecated session event', async () => {
      w = new BrowserWindow({ show: true });
      const p = once(w.webContents.session, 'preconnect');
      const framePreconnect = once(w.webContents.mainFrame, 'preconnect');
      w.loadURL(url + '/link');
      const [[, preconnectUrl, allowCredentials, frame], frameArgs] = await Promise.all([p, framePreconnect]);
      expect(preconnectUrl).toBe('http://example.com/');
      expect(allowCredentials, 'allowCredentials').toBe(true);
      expect(frame).toBe(w.webContents.mainFrame);
      expect(frameArgs.slice(1)).toEqual([preconnectUrl, allowCredentials]);
    });

    it('keeps the deprecated session event independent of frame listeners', async () => {
      w = new BrowserWindow({ show: false });
      w.webContents.mainFrame.removeAllListeners('preconnect');
      const preconnect = once(w.webContents.session, 'preconnect');
      await w.loadURL(url + '/link');
      const [, preconnectUrl, allowCredentials, frame] = await preconnect;
      expect(preconnectUrl).toBe('http://example.com/');
      expect(allowCredentials).toBe(true);
      expect(frame).toBe(w.webContents.mainFrame);
    });

    for (const crossOrigin of [false, true]) {
      it(`emits preconnect on the requesting ${crossOrigin ? 'cross-origin' : 'same-origin'} subframe only`, async () => {
        w = new BrowserWindow({ show: false });
        await w.loadURL(url);
        let mainFramePreconnects = 0;
        w.webContents.mainFrame.on('preconnect', () => mainFramePreconnects++);
        const preconnect = new Promise<[string, boolean, WebFrameMain]>((resolve) => {
          w.webContents.on('frame-created', (_event, { frame }) => {
            if (!frame?.parent) return;
            frame.once('preconnect', (_event, preconnectUrl, allowCredentials) => {
              resolve([preconnectUrl, allowCredentials, frame]);
            });
          });
        });
        const frameUrl = `${crossOrigin ? url.replace('127.0.0.1', 'localhost') : url}/link`;
        await w.webContents.executeJavaScript(`
          const frame = document.createElement('iframe');
          frame.src = ${JSON.stringify(frameUrl)};
          document.body.appendChild(frame);
          null; // don't return the iframe
        `);
        const [preconnectUrl, allowCredentials, frame] = await preconnect;
        expect(preconnectUrl).toBe('http://example.com/');
        expect(allowCredentials).toBe(true);
        expect(frame.parent).toBe(w.webContents.mainFrame);
        expect(mainFramePreconnects).toBe(0);
      });
    }

    it('forwards preconnect when a frame listener requests window destruction', async () => {
      w = new BrowserWindow({ show: false });
      const frame = w.webContents.mainFrame;
      const ses = w.webContents.session;
      let sessionPreconnects = 0;
      let frameDestroyedWhenForwarded: boolean | undefined;
      const onSessionPreconnect = (
        _event: Electron.Event,
        _preconnectUrl: string,
        _allowCredentials: boolean,
        requestingFrame: WebFrameMain | null
      ) => {
        if (requestingFrame !== frame) return;
        sessionPreconnects++;
        frameDestroyedWhenForwarded = requestingFrame.isDestroyed();
      };
      ses.on('preconnect', onSessionPreconnect);
      defer(() => ses.removeListener('preconnect', onSessionPreconnect));
      const preconnect = new Promise<void>((resolve) => {
        frame.prependOnceListener('preconnect', () => {
          w.destroy();
          resolve();
        });
      });
      const load = w.loadURL(url + '/link').catch((error: Error) => {
        expect(error.message).toMatch(/ERR_(ABORTED|FAILED)/);
      });
      await preconnect;
      await load;
      await waitUntil(() => frame.isDestroyed());
      expect(sessionPreconnects).toBe(1);
      expect(frameDestroyedWhenForwarded).toBe(false);
    });

    it('does not forward preconnect if the frame is destroyed by its listener', async () => {
      const fixture = path.join(fixtures, 'api', 'quit-after-preconnect');
      const { code, signal, stdout, stderr } = await spawnAndWait(
        process.execPath,
        [fixture, '--destroy-frame-on-preconnect'],
        { timeout: 20_000 }
      );
      const message = `code=${code} signal=${signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
      expect(stdout, message).toContain('frame destroyed inside listener: true');
      expect(stdout, message).toContain('session preconnects: 0, listeners: 1');
      expect(signal, message).toBeNull();
      expect(code, message).toBe(0);
    });
  });

  describe('BrowserWindow.setAutoHideCursor(autoHide)', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false });
    });
    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    ifdescribe(process.platform === 'darwin')('on macOS', () => {
      it('allows changing cursor auto-hiding', () => {
        expect(() => {
          w.setAutoHideCursor(false);
          w.setAutoHideCursor(true);
        }).not.toThrow();
      });
    });

    ifdescribe(process.platform !== 'darwin')('on non-macOS platforms', () => {
      it('is not available', () => {
        expect(w.setAutoHideCursor, 'setAutoHideCursor function').toBeUndefined();
      });
    });
  });

  ifdescribe(process.platform === 'darwin')('BrowserWindow.setWindowButtonVisibility()', () => {
    afterEach(closeAllWindows);

    it('does not throw', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        w.setWindowButtonVisibility(true);
        w.setWindowButtonVisibility(false);
      }).not.toThrow();
    });

    it('changes window button visibility for normal window', () => {
      const w = new BrowserWindow({ show: false });
      expect(w._getWindowButtonVisibility()).toBe(true);
      w.setWindowButtonVisibility(false);
      expect(w._getWindowButtonVisibility()).toBe(false);
      w.setWindowButtonVisibility(true);
      expect(w._getWindowButtonVisibility()).toBe(true);
    });

    it('changes window button visibility for frameless window', () => {
      const w = new BrowserWindow({ show: false, frame: false });
      expect(w._getWindowButtonVisibility()).toBe(false);
      w.setWindowButtonVisibility(true);
      expect(w._getWindowButtonVisibility()).toBe(true);
      w.setWindowButtonVisibility(false);
      expect(w._getWindowButtonVisibility()).toBe(false);
    });

    it('changes window button visibility for hiddenInset window', () => {
      const w = new BrowserWindow({ show: false, frame: false, titleBarStyle: 'hiddenInset' });
      expect(w._getWindowButtonVisibility()).toBe(true);
      w.setWindowButtonVisibility(false);
      expect(w._getWindowButtonVisibility()).toBe(false);
      w.setWindowButtonVisibility(true);
      expect(w._getWindowButtonVisibility()).toBe(true);
    });

    // Buttons of customButtonsOnHover are always hidden unless hovered.
    it('does not change window button visibility for customButtonsOnHover window', () => {
      const w = new BrowserWindow({ show: false, frame: false, titleBarStyle: 'customButtonsOnHover' });
      expect(w._getWindowButtonVisibility()).toBe(false);
      w.setWindowButtonVisibility(true);
      expect(w._getWindowButtonVisibility()).toBe(false);
      w.setWindowButtonVisibility(false);
      expect(w._getWindowButtonVisibility()).toBe(false);
    });

    it('correctly updates when entering/exiting fullscreen for hidden style', { tags: ['serial'] }, async () => {
      const w = new BrowserWindow({ show: false, frame: false, titleBarStyle: 'hidden' });
      expect(w._getWindowButtonVisibility()).toBe(true);
      w.setWindowButtonVisibility(false);
      expect(w._getWindowButtonVisibility()).toBe(false);

      const enterFS = once(w, 'enter-full-screen');
      w.setFullScreen(true);
      await enterFS;

      const leaveFS = once(w, 'leave-full-screen');
      w.setFullScreen(false);
      await leaveFS;

      w.setWindowButtonVisibility(true);
      expect(w._getWindowButtonVisibility()).toBe(true);
    });

    it('correctly updates when entering/exiting fullscreen for hiddenInset style', { tags: ['serial'] }, async () => {
      const w = new BrowserWindow({ show: false, frame: false, titleBarStyle: 'hiddenInset' });
      expect(w._getWindowButtonVisibility()).toBe(true);
      w.setWindowButtonVisibility(false);
      expect(w._getWindowButtonVisibility()).toBe(false);

      const enterFS = once(w, 'enter-full-screen');
      w.setFullScreen(true);
      await enterFS;

      const leaveFS = once(w, 'leave-full-screen');
      w.setFullScreen(false);
      await leaveFS;

      w.setWindowButtonVisibility(true);
      expect(w._getWindowButtonVisibility()).toBe(true);
    });
  });

  ifdescribe(process.platform === 'darwin')('BrowserWindow.setVibrancy(type)', () => {
    afterEach(closeAllWindows);

    it('allows setting, changing, and removing the vibrancy', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        w.setVibrancy('titlebar');
        w.setVibrancy('selection');
        w.setVibrancy(null);
        w.setVibrancy('menu');
        w.setVibrancy('' as any);
      }).not.toThrow();
    });

    it('does not crash if vibrancy is set to an invalid value', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        w.setVibrancy('i-am-not-a-valid-vibrancy-type' as any);
      }).not.toThrow();
    });

    it('preserves the web content viewport after setting vibrancy', async () => {
      const w = new BrowserWindow({ show: true, width: 800, height: 600 });

      await w.loadURL('about:blank');
      const contentSize = w.getContentSize();
      expect(await getViewportSize(w)).toEqual(contentSize);

      w.setVibrancy('titlebar');
      expect(await getViewportSize(w)).toEqual(contentSize);
    });
  });

  ifdescribe(process.platform === 'darwin')('trafficLightPosition', () => {
    const pos = { x: 10, y: 10 };
    afterEach(closeAllWindows);

    describe('BrowserWindow.getWindowButtonPosition(pos)', () => {
      it('returns null when there is no custom position', () => {
        const w = new BrowserWindow({ show: false });
        expect(w.getWindowButtonPosition(), 'getWindowButtonPosition').toBeNull();
      });

      it('gets position property for "hidden" titleBarStyle', () => {
        const w = new BrowserWindow({ show: false, titleBarStyle: 'hidden', trafficLightPosition: pos });
        expect(w.getWindowButtonPosition()).toEqual(pos);
      });

      it('gets position property for "customButtonsOnHover" titleBarStyle', () => {
        const w = new BrowserWindow({ show: false, titleBarStyle: 'customButtonsOnHover', trafficLightPosition: pos });
        expect(w.getWindowButtonPosition()).toEqual(pos);
      });
    });

    describe('BrowserWindow.setWindowButtonPosition(pos)', () => {
      it('resets the position when null is passed', () => {
        const w = new BrowserWindow({ show: false, titleBarStyle: 'hidden', trafficLightPosition: pos });
        w.setWindowButtonPosition(null);
        expect(w.getWindowButtonPosition(), 'setWindowButtonPosition').toBeNull();
      });

      it('sets position property for "hidden" titleBarStyle', () => {
        const w = new BrowserWindow({ show: false, titleBarStyle: 'hidden', trafficLightPosition: pos });
        const newPos = { x: 20, y: 20 };
        w.setWindowButtonPosition(newPos);
        expect(w.getWindowButtonPosition()).toEqual(newPos);
      });

      it('sets position property for "customButtonsOnHover" titleBarStyle', () => {
        const w = new BrowserWindow({ show: false, titleBarStyle: 'customButtonsOnHover', trafficLightPosition: pos });
        const newPos = { x: 20, y: 20 };
        w.setWindowButtonPosition(newPos);
        expect(w.getWindowButtonPosition()).toEqual(newPos);
      });
    });
  });

  ifdescribe(process.platform === 'win32')('BrowserWindow.setAppDetails(options)', () => {
    afterEach(closeAllWindows);

    it('supports setting the app details', () => {
      const w = new BrowserWindow({ show: false });
      const iconPath = path.join(fixtures, 'assets', 'icon.ico');

      expect(() => {
        w.setAppDetails({ appId: 'my.app.id' });
        w.setAppDetails({ appIconPath: iconPath, appIconIndex: 0 });
        w.setAppDetails({ appIconPath: iconPath });
        w.setAppDetails({ relaunchCommand: 'my-app.exe arg1 arg2', relaunchDisplayName: 'My app name' });
        w.setAppDetails({ relaunchCommand: 'my-app.exe arg1 arg2' });
        w.setAppDetails({ relaunchDisplayName: 'My app name' });
        w.setAppDetails({
          appId: 'my.app.id',
          appIconPath: iconPath,
          appIconIndex: 0,
          relaunchCommand: 'my-app.exe arg1 arg2',
          relaunchDisplayName: 'My app name'
        });
        w.setAppDetails({});
      }).not.toThrow();

      expect(() => {
        (w.setAppDetails as any)();
      }).toThrow('Insufficient number of arguments.');
    });
  });

  describe('BrowserWindow.fromId(id)', () => {
    afterEach(closeAllWindows);
    it('returns the window with id', () => {
      const w = new BrowserWindow({ show: false });
      expect(BrowserWindow.fromId(w.id)!.id).toBe(w.id);
    });
  });

  describe('Opening a BrowserWindow from a link', () => {
    let appProcess: childProcess.ChildProcessWithoutNullStreams | undefined;

    afterEach(() => {
      if (appProcess && !appProcess.killed) {
        appProcess.kill();
        appProcess = undefined;
      }
    });

    it('can properly open and load a new window from a link', async () => {
      const appPath = path.join(import.meta.dirname, 'fixtures', 'apps', 'open-new-window-from-link');

      appProcess = childProcess.spawn(process.execPath, [appPath]);

      const [code] = await once(appProcess, 'exit');
      expect(code).toBe(0);
    });
  });

  describe('BrowserWindow.fromWebContents(webContents)', () => {
    afterEach(closeAllWindows);

    it('returns the window with the webContents', () => {
      const w = new BrowserWindow({ show: false });
      const found = BrowserWindow.fromWebContents(w.webContents);
      expect(found!.id).toBe(w.id);
    });

    it('returns null for webContents without a BrowserWindow', () => {
      const contents = (webContents as typeof ElectronInternal.WebContents).create();
      try {
        expect(BrowserWindow.fromWebContents(contents), 'BrowserWindow.fromWebContents(contents)').toBeNull();
      } finally {
        contents.destroy();
      }
    });

    it('returns the correct window for a WebContentsView webcontents', async () => {
      const w = new BrowserWindow({ show: false });
      const view = new WebContentsView();
      w.contentView.addChildView(view);
      defer(() => {
        view.webContents.destroy();
      });
      await view.webContents.loadURL('about:blank');
      expect(BrowserWindow.fromWebContents(view.webContents)!.id).toBe(w.id);
    });

    it('returns the correct window for a WebView webcontents', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { webviewTag: true } });
      w.loadURL('data:text/html,<webview src="data:text/html,hi"></webview>');
      // NOTE(nornagon): Waiting for 'did-attach-webview' is a workaround for
      // https://github.com/electron/electron/issues/25413, and is not integral
      // to the test.
      const p = once(w.webContents, 'did-attach-webview');
      const [, webviewContents] = (await once(app, 'web-contents-created')) as [any, WebContents];
      expect(BrowserWindow.fromWebContents(webviewContents)!.id).toBe(w.id);
      await p;
    });

    it('is usable immediately on browser-window-created', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadURL('about:blank');
      const created = new Promise<any>((resolve) => {
        app.once('browser-window-created', (e, win) => {
          resolve([win, BrowserWindow.fromWebContents(win.webContents)]);
        });
      });
      await w.webContents.executeJavaScript('window.open(""); null');
      const [win, winFromWebContents] = await created;
      expect(winFromWebContents).toBe(win);
    });
  });

  describe('BrowserWindow.openDevTools()', () => {
    afterEach(closeAllWindows);
    it('does not crash for frameless window', () => {
      const w = new BrowserWindow({ show: false, frame: false });
      w.webContents.openDevTools();
    });
  });

  describe('BrowserWindow.setOpacity(opacity)', () => {
    afterEach(closeAllWindows);

    it('make window with initial opacity', () => {
      const w = new BrowserWindow({ show: false, opacity: 0.5 });
      expect(w.getOpacity()).toBe(0.5);
    });
    it('allows setting the opacity', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        w.setOpacity(0.0);
        expect(w.getOpacity()).toBe(0.0);
        w.setOpacity(0.5);
        expect(w.getOpacity()).toBe(0.5);
        w.setOpacity(1.0);
        expect(w.getOpacity()).toBe(1.0);
      }).not.toThrow();
    });

    it('clamps opacity to [0.0...1.0]', () => {
      const w = new BrowserWindow({ show: false, opacity: 0.5 });
      w.setOpacity(100);
      expect(w.getOpacity()).toBe(1.0);
      w.setOpacity(-100);
      expect(w.getOpacity()).toBe(0.0);
    });

    it('treats NaN opacity as fully opaque', () => {
      const w = new BrowserWindow({ show: false, opacity: 0.5 });
      w.setOpacity(Number.NaN);
      expect(w.getOpacity()).toBe(1.0);
    });
  });

  describe('BrowserWindow.setShape(rects)', () => {
    afterEach(closeAllWindows);
    it('allows setting shape', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        w.setShape([]);
        w.setShape([{ x: 0, y: 0, width: 100, height: 100 }]);
        w.setShape([
          { x: 0, y: 0, width: 100, height: 100 },
          { x: 0, y: 200, width: 1000, height: 100 }
        ]);
        w.setShape([]);
      }).not.toThrow();
    });
  });

  describe('"useContentSize" option', () => {
    afterEach(closeAllWindows);
    it('make window created with content size when used', () => {
      const w = new BrowserWindow({
        show: false,
        width: 400,
        height: 400,
        useContentSize: true
      });
      const contentSize = w.getContentSize();
      expect(contentSize).toEqual([400, 400]);
    });
    it('make window created with window size when not used', () => {
      const w = new BrowserWindow({
        show: false,
        width: 400,
        height: 400
      });
      const size = w.getSize();
      expect(size).toEqual([400, 400]);
    });
    it('works for a frameless window', () => {
      const w = new BrowserWindow({
        show: false,
        frame: false,
        width: 400,
        height: 400,
        useContentSize: true
      });
      const contentSize = w.getContentSize();
      expect(contentSize).toEqual([400, 400]);
      const size = w.getSize();
      expect(size).toEqual([400, 400]);
    });
  });

  describe('post-construction web content viewport', () => {
    afterEach(closeAllWindows);
    it('matches content size', async () => {
      const w = new BrowserWindow({ show: true, width: 800, height: 600 });

      await w.loadURL('about:blank');
      expect(await getViewportSize(w)).toEqual(w.getContentSize());
    });
  });

  // On Wayland, hidden windows may not have mapped surfaces or finalized geometry
  // until shown. Tests that depend on real geometry or frame events may need
  // to show the window first.
  const showWindowForWayland = async (w: BrowserWindow) => {
    if (!isWayland || w.isVisible()) {
      return;
    }

    const shown = once(w, 'show');
    w.show();
    await shown;
  };

  // The overlay geometry may already be in place when the page's scripts run,
  // in which case no initial geometrychange event is dispatched, so poll for
  // it rather than waiting for that event.
  const waitForOverlay = (w: BrowserWindow) =>
    waitUntil(() => w.webContents.executeJavaScript('navigator.windowControlsOverlay.visible'));

  describe('"titleBarStyle" option', () => {
    const testWindowsOverlay = async (style: any) => {
      const w = new BrowserWindow({
        show: false,
        width: 400,
        height: 400,
        titleBarStyle: style,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        },
        titleBarOverlay: true
      });
      const overlayHTML = path.join(import.meta.dirname, 'fixtures', 'pages', 'overlay.html');
      await w.loadFile(overlayHTML);
      await showWindowForWayland(w);
      await waitForOverlay(w);
      const overlayRect = await w.webContents.executeJavaScript('getJSOverlayProperties()');
      expect(overlayRect.y).toBe(0);
      if (process.platform === 'darwin') {
        expect(overlayRect.x).toBeGreaterThan(0);
      } else {
        expect(overlayRect.x).toBe(0);
      }
      expect(overlayRect.width).toBeGreaterThan(0);
      expect(overlayRect.height).toBeGreaterThan(0);
      const cssOverlayRect = await w.webContents.executeJavaScript('getCssOverlayProperties();');
      expect(cssOverlayRect).toEqual(overlayRect);
      const geometryChange = once(ipcMain, 'geometrychange');
      w.setBounds({ width: 800 });
      const [, newOverlayRect] = await geometryChange;
      expect(newOverlayRect.width).toBe(overlayRect.width + 400);
    };

    afterEach(async () => {
      await closeAllWindows();
      ipcMain.removeAllListeners('geometrychange');
    });

    it('creates browser window with hidden title bar', () => {
      const w = new BrowserWindow({
        show: false,
        width: 400,
        height: 400,
        titleBarStyle: 'hidden'
      });
      const contentSize = w.getContentSize();
      expect(contentSize).toEqual([400, 400]);
    });

    ifit(process.platform === 'darwin')('creates browser window with hidden inset title bar', () => {
      const w = new BrowserWindow({
        show: false,
        width: 400,
        height: 400,
        titleBarStyle: 'hiddenInset'
      });
      const contentSize = w.getContentSize();
      expect(contentSize).toEqual([400, 400]);
    });

    it('sets Window Control Overlay with hidden title bar', async () => {
      await testWindowsOverlay('hidden');
    });

    ifit(process.platform === 'darwin')('sets Window Control Overlay with hidden inset title bar', async () => {
      await testWindowsOverlay('hiddenInset');
    });

    ifdescribe(process.platform !== 'darwin')('when an invalid titleBarStyle is initially set', () => {
      let w: BrowserWindow;

      beforeEach(() => {
        w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
          },
          titleBarOverlay: {
            color: '#0000f0',
            symbolColor: '#ffffff'
          },
          titleBarStyle: 'hiddenInset'
        });
      });

      afterEach(async () => {
        await closeAllWindows();
      });

      it('does not crash changing minimizability ', () => {
        expect(() => {
          w.setMinimizable(false);
        }).not.toThrow();
      });

      it('does not crash changing maximizability', () => {
        expect(() => {
          w.setMaximizable(false);
        }).not.toThrow();
      });
    });
  });

  describe('"titleBarOverlay" option', () => {
    // These read the overlay back off the X screen. Wayland has no screen
    // capture without a portal, and other platforms draw native caption buttons
    // whose pixels are not ours to predict.
    ifdescribe(process.platform === 'linux' && !isWayland)('rendering', { tags: ['serial'] }, () => {
      const overlayHeight = 30;
      // A red page with a white marker square near the bottom left, so a capture
      // can tell a painted page from a blank or stale window surface.
      const pageURL =
        'data:text/html,<body style="background: %23ff0000"><div style="position: absolute; ' +
        'left: 20px; bottom: 20px; width: 40px; height: 40px; background: %23ffffff"></div></body>';
      const showOverlayWindow = async (titleBarOverlay: Electron.TitleBarOverlay) => {
        const { workArea } = screen.getPrimaryDisplay();
        const w = new BrowserWindow({
          x: workArea.x + 100,
          y: workArea.y + 100,
          width: 400,
          height: 200,
          backgroundColor: '#ff0000',
          titleBarStyle: 'hidden',
          titleBarOverlay: { height: overlayHeight, ...titleBarOverlay }
        });
        await w.loadURL(pageURL);
        w.focus();
        return w;
      };
      // Returns the page background colour as captured, after making sure the
      // capture shows the painted page rather than whatever was there before.
      const capturedPageColor = (pixels: DisplayPixels, w: BrowserWindow) => {
        const { x, y, width, height } = w.getBounds();
        const page = pixels.colorAt(x + width / 2, y + height - 40);
        const marker = pixels.colorAt(x + 40, y + height - 40);
        const outside = pixels.colorAt(x - 10, y - 10);
        expect(page, 'page is not on screen yet').not.toBe(outside);
        expect(marker, 'page is not on screen yet').not.toBe(outside);
        expect(marker, 'page has not painted yet').not.toBe(page);
        return page;
      };
      // Hovered caption buttons get a translucent highlight, so colours within a
      // short distance of the page colour still count as the page showing.
      const showsPage = (color: string, pageColor: string) => {
        const [r1, g1, b1] = color.split(',').map(Number);
        const [r2, g2, b2] = pageColor.split(',').map(Number);
        return Math.hypot(r1 - r2, g1 - g2, b1 - b2) < 60;
      };
      // Pixels across the overlay strip that are not showing the page, by colour.
      const overlayPixels = (pixels: DisplayPixels, w: BrowserWindow, pageColor: string) => {
        const { x, y, width } = w.getBounds();
        const strip = { x: x + 4, y: y + 2, width: width - 8, height: overlayHeight - 4 };
        const histogram = pixels.histogram(strip).filter(([color]) => !showsPage(color, pageColor));
        const count = histogram.reduce((total, [, n]) => total + n, 0);
        return { histogram, count, fraction: count / (strip.width * strip.height) };
      };

      // Regression test for https://github.com/electron/electron/pull/51017: a
      // fully transparent colour was treated as unset and replaced by the
      // default opaque one.
      it('lets the page show through a fully transparent overlay color', async (ctx) => {
        const w = await showOverlayWindow({ color: 'rgba(0, 0, 0, 0)', symbolColor: '#0000ff' });
        const captured = await expectDisplayPixelsEventually((pixels) => {
          const overlay = overlayPixels(pixels, w, capturedPageColor(pixels, w));
          // Only the caption button glyphs should differ from the page.
          expect(overlay.fraction, 'overlay background is not transparent').toBeLessThan(0.1);
        });
        if (!captured) ctx.skip();
      });

      // Regression test for https://github.com/electron/electron/pull/52577:
      // the caption button container was not shown at all on Linux.
      it('draws the overlay background and caption buttons', async (ctx) => {
        const w = await showOverlayWindow({ color: '#0000ff', symbolColor: '#ffffff' });
        const captured = await expectDisplayPixelsEventually((pixels) => {
          const overlay = overlayPixels(pixels, w, capturedPageColor(pixels, w));
          expect(overlay.fraction, 'overlay background was not drawn').toBeGreaterThan(0.1);
          const [[overlayBackground]] = overlay.histogram;
          const glyphPixels = overlay.histogram
            .filter(([color]) => color !== overlayBackground)
            .reduce((total, [, n]) => total + n, 0);
          expect(glyphPixels, 'caption button symbols were not drawn').toBeGreaterThan(20);
        });
        if (!captured) ctx.skip();
      });
    });

    const testWindowsOverlayHeight = async (size: any) => {
      const w = new BrowserWindow({
        show: false,
        width: 400,
        height: 400,
        titleBarStyle: 'hidden',
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        },
        titleBarOverlay: {
          height: size
        }
      });

      const overlayHTML = path.join(import.meta.dirname, 'fixtures', 'pages', 'overlay.html');
      await w.loadFile(overlayHTML);
      await showWindowForWayland(w);
      await waitForOverlay(w);
      const overlayRectPreMax = await w.webContents.executeJavaScript('getJSOverlayProperties()');

      expect(overlayRectPreMax.y).toBe(0);
      if (process.platform === 'darwin') {
        expect(overlayRectPreMax.x).toBeGreaterThan(0);
      } else {
        expect(overlayRectPreMax.x).toBe(0);
      }

      expect(overlayRectPreMax.width).toBeGreaterThan(0);
      expect(overlayRectPreMax.height).toBe(size);

      // 'maximize' event is not emitted on Linux in CI.
      if (process.platform !== 'linux' && !w.isMaximized()) {
        const maximize = once(w, 'maximize');
        w.show();
        w.maximize();

        await maximize;
        expect(w.isMaximized(), 'not maximized').toBe(true);

        const overlayRectPostMax = await w.webContents.executeJavaScript('getJSOverlayProperties()');
        expect(overlayRectPostMax.height).toBe(size);
      }
    };

    afterEach(async () => {
      await closeAllWindows();
      ipcMain.removeAllListeners('geometrychange');
    });

    it('sets Window Control Overlay with title bar height of 40', async () => {
      await testWindowsOverlayHeight(40);
    });

    // https://github.com/electron/electron/issues/54025: pushing the overlay
    // rect to a hidden (but painting) window after a navigation sent the
    // renderer visual properties without a surface id, which stopped it from
    // producing frames until the window was shown. On Wayland hidden windows
    // aren't laid out at all, so there's nothing to test there.
    ifdescribe(!isWayland)('on a window that is never shown', () => {
      const rendersFrames = (w: BrowserWindow) =>
        w.webContents.executeJavaScript(
          'new Promise(r => { const t = setTimeout(() => r(false), 2000); requestAnimationFrame(() => { clearTimeout(t); r(true); }); })'
        );
      const createWindow = () =>
        new BrowserWindow({
          show: false,
          width: 400,
          height: 400,
          titleBarStyle: 'hidden',
          titleBarOverlay: { height: 40 }
        });

      // The first window of a cold process is where the renderer used to
      // commit its navigation before the frame was laid out, so run a small
      // app a few times rather than opening windows in this (warm) process.
      // Each cold process includes startup, the fixture's 10s deadline, and
      // shutdown. Give all six runs their own budget and time to be reaped.
      const runs = 6;
      const timeout = 20_000;
      const killTimeout = 5000;
      it('emits ready-to-show', { timeout: runs * (timeout + killTimeout) + 5000 }, async () => {
        const appPath = path.join(fixtures, 'apps', 'hidden-window-overlay');
        for (let i = 0; i < runs; i++) {
          const { code, stdout, stderr } = await spawnAndWait(process.execPath, [appPath], { timeout, killTimeout });
          expect(code, `run ${i + 1}:\n${stdout}\n${stderr}`).toBe(0);
        }
      });

      ifit(process.platform !== 'darwin')('keeps rendering when the overlay changes as it navigates', async () => {
        const w = createWindow();
        const readyToShow = once(w, 'ready-to-show', { signal: AbortSignal.timeout(10000) });
        await w.loadFile(path.join(fixtures, 'pages', 'a.html'));
        await readyToShow;
        expect(await rendersFrames(w), 'not rendering before navigating').toBe(true);
        // Push new overlay geometry from each navigation; this used to reach
        // the renderer without a surface id and stall it until show().
        for (const [page, height] of [
          ['b.html', 60],
          ['a.html', 30],
          ['b.html', 50]
        ] as const) {
          w.webContents.once('did-navigate', () => w.setTitleBarOverlay({ height }));
          await w.loadFile(path.join(fixtures, 'pages', page));
          await waitUntil(async () => {
            const current = await w.webContents.executeJavaScript(
              'navigator.windowControlsOverlay.getTitlebarAreaRect().height'
            );
            return current === height;
          });
          expect(await rendersFrames(w), `renderer stopped producing frames after ${page} @ ${height}`).toBe(true);
        }
      });
    });

    it('propagates the overlay to WebContentsViews in a BaseWindow', async () => {
      const w = new BaseWindow({
        show: false,
        width: 400,
        height: 400,
        titleBarStyle: 'hidden',
        titleBarOverlay: { height: 40 }
      });
      const webPreferences = { nodeIntegration: true, contextIsolation: false };
      const topView = new WebContentsView({ webPreferences });
      const bottomView = new WebContentsView({ webPreferences });
      topView.setBounds({ x: 0, y: 0, width: 400, height: 100 });
      bottomView.setBounds({ x: 0, y: 200, width: 400, height: 200 });
      w.contentView.addChildView(topView);
      w.contentView.addChildView(bottomView);

      // The overlay geometry reaches the renderer through visual properties,
      // which aren't synchronised for an unsized (never shown) child view, and
      // on Linux the frame isn't laid out until the window is shown either.
      const shown = once(w, 'show');
      w.show();
      await shown;
      const overlayHTML = path.join(import.meta.dirname, 'fixtures', 'pages', 'overlay.html');
      await topView.webContents.loadFile(overlayHTML);
      await bottomView.webContents.loadFile(overlayHTML);

      await waitUntil(() => topView.webContents.executeJavaScript('navigator.windowControlsOverlay.visible'));
      const overlayRect = await topView.webContents.executeJavaScript('getJSOverlayProperties()');
      expect(overlayRect.y).toBe(0);
      expect(overlayRect.width).toBeGreaterThan(0);
      expect(overlayRect.height).toBe(40);

      // A view that doesn't intersect the titlebar area shouldn't see an overlay.
      expect(
        await bottomView.webContents.executeJavaScript('navigator.windowControlsOverlay.visible'),
        'bottom view overlay visible'
      ).toBe(false);

      // The rect is clipped to the view and follows it when its bounds change.
      // (Its x depends on which side the window controls are on, so check the
      // right edge.)
      topView.setBounds({ x: 0, y: 0, width: 150, height: 100 });
      await waitUntil(async () => {
        const r = await topView.webContents.executeJavaScript('getJSOverlayProperties()');
        return r.x + r.width === 150;
      });
      bottomView.setBounds({ x: 0, y: 20, width: 400, height: 200 });
      await waitUntil(() => bottomView.webContents.executeJavaScript('navigator.windowControlsOverlay.visible'));
      const bottomRect = await bottomView.webContents.executeJavaScript('getJSOverlayProperties()');
      expect(bottomRect.y).toBe(0);
      expect(bottomRect.height).toBe(20);
    });
  });

  ifdescribe(process.platform !== 'darwin')('BrowserWindow.setTitlebarOverlay', () => {
    afterEach(async () => {
      await closeAllWindows();
      ipcMain.removeAllListeners('geometrychange');
    });

    it('throws when an invalid titleBarStyle is initially set', () => {
      const win = new BrowserWindow({
        show: false,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        },
        titleBarOverlay: {
          color: '#0000f0',
          symbolColor: '#ffffff'
        },
        titleBarStyle: 'hiddenInset'
      });

      expect(() => {
        win.setTitleBarOverlay({
          color: '#000000'
        });
      }).toThrow('Titlebar overlay is not enabled');
    });

    it('correctly updates the height of the overlay', async () => {
      const testOverlay = async (w: BrowserWindow, size: number) => {
        const overlayHTML = path.join(import.meta.dirname, 'fixtures', 'pages', 'overlay.html');
        await w.loadFile(overlayHTML);
        await showWindowForWayland(w);
        await waitForOverlay(w);

        const { height: preMaxHeight } = await w.webContents.executeJavaScript('getJSOverlayProperties()');
        expect(preMaxHeight).toBe(size);

        // 'maximize' event is not emitted on Linux in CI.
        if (process.platform !== 'linux' && !w.isMaximized()) {
          const maximize = once(w, 'maximize');
          w.show();
          w.maximize();

          await maximize;
          expect(w.isMaximized(), 'not maximized').toBe(true);

          const { x, y, width, height } = await w.webContents.executeJavaScript('getJSOverlayProperties()');
          expect(x).toBe(0);
          expect(y).toBe(0);
          expect(width).toBeGreaterThan(0);
          expect(height).toBe(size);
        }
      };

      const INITIAL_SIZE = 40;
      const w = new BrowserWindow({
        show: false,
        width: 400,
        height: 400,
        titleBarStyle: 'hidden',
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        },
        titleBarOverlay: {
          height: INITIAL_SIZE
        }
      });

      await testOverlay(w, INITIAL_SIZE);

      w.setTitleBarOverlay({
        height: INITIAL_SIZE + 10
      });

      await testOverlay(w, INITIAL_SIZE + 10);
    });
  });

  describe('maximum window size', () => {
    afterEach(closeAllWindows);

    // Mirrors NativeWindow::GetMaxWindowDimension(), minus per-window scaling
    // (e.g. Wayland's UI scale) that JS cannot see; that only lowers the cap.
    const getMaxWindowDimension = (extraScaleFactor = 1) => {
      const maxScaleFactor = Math.max(1, extraScaleFactor, ...screen.getAllDisplays().map((d) => d.scaleFactor));
      return Math.floor(16384 / maxScaleFactor) - 128;
    };

    const nextFrame = (w: BrowserWindow) =>
      w.webContents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => resolve()))');

    const expectSizeClampedWithoutCrash = async (
      w: BrowserWindow,
      resize: () => void,
      getSize: () => number[] = () => w.getSize()
    ) => {
      const max = getMaxWindowDimension();
      let gpuGone = false;
      const onGone = (_event: unknown, details: { type: string }) => {
        if (details.type === 'GPU') gpuGone = true;
      };
      app.on('child-process-gone', onGone);
      const warned = emittedUntil(
        process,
        'warning',
        (warning: Error) => warning.name === 'WindowSizeClamped'
      ) as Promise<[Error]>;
      try {
        await w.loadURL('about:blank');
        resize();
        const [warning] = await warned;
        expect(warning.name).toBe('WindowSizeClamped');
        await nextFrame(w);
        // The window manager may clamp further, so only check the upper bound.
        const [width, height] = getSize();
        expect(width).toBeLessThanOrEqual(max);
        expect(height).toBeLessThanOrEqual(max);
        expect(gpuGone).toBe(false);
      } finally {
        app.off('child-process-gone', onGone);
      }
    };

    it('clamps setSize() to the maximum window size', async () => {
      const w = new BrowserWindow({ show: true });
      await expectSizeClampedWithoutCrash(w, () => w.setSize(46369, 46369));
    });

    it('clamps setSize() to the maximum window size with enableLargerThanScreen', async () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true });
      await expectSizeClampedWithoutCrash(w, () => w.setSize(46369, 46369));
    });

    it('clamps setContentSize() to the maximum window size', async () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true });
      // The outer window, frame included, is what gets clamped.
      await expectSizeClampedWithoutCrash(w, () => w.setContentSize(46369, 46369));
    });

    it('clamps setContentSize() on a frameless window', async () => {
      // A frameless window adds no frame, so the content size itself is clamped.
      const w = new BrowserWindow({ show: true, frame: false, enableLargerThanScreen: true });
      await expectSizeClampedWithoutCrash(w, () => w.setContentSize(46369, 600));
    });

    it('clamps setBounds() to the maximum window size', async () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true });
      await expectSizeClampedWithoutCrash(w, () => w.setBounds({ width: 46369, height: 46369 }));
    });

    it('clamps setMaximumSize() to the maximum window size', () => {
      const w = new BrowserWindow({ show: false });
      const max = getMaxWindowDimension();
      w.setMaximumSize(46369, 46369);
      const [width, height] = w.getMaximumSize();
      expect(width).toBeLessThanOrEqual(max);
      expect(height).toBeLessThanOrEqual(max);
    });

    it('clamps the width and height constructor options to the maximum window size', async () => {
      const max = getMaxWindowDimension();
      const warned = emittedUntil(
        process,
        'warning',
        (warning: Error) => warning.name === 'WindowSizeClamped'
      ) as Promise<[Error]>;
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true, width: 46369, height: 46369 });
      const [warning] = await warned;
      expect(warning.name).toBe('WindowSizeClamped');
      await w.loadURL('about:blank');
      await nextFrame(w);
      const [width, height] = w.getSize();
      expect(width).toBeLessThanOrEqual(max);
      expect(height).toBeLessThanOrEqual(max);
    });

    it('clamps the maxWidth and maxHeight constructor options to the maximum window size', async () => {
      const max = getMaxWindowDimension();
      const warned = emittedUntil(
        process,
        'warning',
        (warning: Error) => warning.name === 'WindowSizeClamped'
      ) as Promise<[Error]>;
      const w = new BrowserWindow({ show: false, maxWidth: 46369, maxHeight: 46369 });
      const [warning] = await warned;
      expect(warning.name).toBe('WindowSizeClamped');
      const [width, height] = w.getMaximumSize();
      expect(width).toBeLessThanOrEqual(max);
      expect(height).toBeLessThanOrEqual(max);
    });

    it('clamps the minWidth and minHeight constructor options to the maximum window size', async () => {
      const max = getMaxWindowDimension();
      const warned = emittedUntil(process, 'warning', (warning: Error) => warning.name === 'WindowSizeClamped');
      const w = new BrowserWindow({ show: false, enableLargerThanScreen: true, minWidth: 50000, minHeight: 50000 });
      await warned;
      for (const [width, height] of [w.getMinimumSize(), w.getMaximumSize(), w.getSize()]) {
        expect(width).toBeLessThanOrEqual(max);
        expect(height).toBeLessThanOrEqual(max);
      }
    });

    it('caps the outer size of useContentSize constraints at the maximum window size', async () => {
      const max = getMaxWindowDimension();
      const warned = emittedUntil(process, 'warning', (warning: Error) => warning.name === 'WindowSizeClamped');
      const w = new BrowserWindow({
        show: false,
        useContentSize: true,
        enableLargerThanScreen: true,
        minWidth: 50000,
        minHeight: 50000,
        maxWidth: 50000,
        maxHeight: 50000
      });
      await warned;
      // The frame is added on top of content constraints, so check the outer size.
      for (const [width, height] of [w.getMinimumSize(), w.getMaximumSize(), w.getSize()]) {
        expect(width).toBeLessThanOrEqual(max);
        expect(height).toBeLessThanOrEqual(max);
      }
    });

    it('clamps setMinimumSize() to the maximum window size', () => {
      const w = new BrowserWindow({ show: false });
      const max = getMaxWindowDimension();
      w.setMinimumSize(50000, 50000);
      const [width, height] = w.getMinimumSize();
      expect(width).toBeLessThanOrEqual(max);
      expect(height).toBeLessThanOrEqual(max);
    });

    it('caps the unset axis when only maxWidth is passed', () => {
      const w = new BrowserWindow({ show: false, maxWidth: 900 });
      const [width, height] = w.getMaximumSize();
      expect(width).toBe(900);
      expect(height).toBeLessThanOrEqual(getMaxWindowDimension());
    });

    it("uses an offscreen window's own scale factor", async () => {
      const max = getMaxWindowDimension(2);
      const w = new BrowserWindow({
        show: false,
        enableLargerThanScreen: true,
        webPreferences: { offscreen: { deviceScaleFactor: 2 } }
      });
      // Resize after construction: on Linux the initial bounds are fitted to
      // the screen's work area, which would leave nothing to clamp.
      const warned = emittedUntil(process, 'warning', (warning: Error) => warning.name === 'WindowSizeClamped');
      w.setSize(10000, 10000);
      await warned;
      const [width, height] = w.getSize();
      expect(width).toBeLessThanOrEqual(max);
      expect(height).toBeLessThanOrEqual(max);
    });

    it('leaves sizes below the maximum alone', () => {
      const w = new BrowserWindow({ show: false });
      w.setMaximumSize(900, 600);
      expectBoundsEqual(w.getMaximumSize(), [900, 600]);
    });
  });

  ifdescribe(process.platform === 'darwin')('"enableLargerThanScreen" option', () => {
    afterEach(closeAllWindows);
    it('can move the window out of screen', () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true });
      w.setPosition(-10, 50);
      const after = w.getPosition();
      expect(after).toEqual([-10, 50]);
    });
    it('cannot move the window behind menu bar', () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true });
      w.setPosition(-10, -10);
      const after = w.getPosition();
      expect(after[1]).toBeGreaterThanOrEqual(0);
    });
    it('can move the window behind menu bar if it has no frame', () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true, frame: false });
      w.setPosition(-10, -10);
      const after = w.getPosition();
      expect(after[0]).toBe(-10);
      expect(after[1]).toBe(-10);
    });
    it('without it, cannot move the window out of screen', () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: false });
      w.setPosition(-10, -10);
      const after = w.getPosition();
      expect(after[1]).toBeGreaterThanOrEqual(0);
    });
    it('can set the window larger than screen', () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: true });
      const size = screen.getPrimaryDisplay().size;
      size.width += 100;
      size.height += 100;
      w.setSize(size.width, size.height);
      expectBoundsEqual(w.getSize(), [size.width, size.height]);
    });
    it('without it, cannot set the window larger than screen', () => {
      const w = new BrowserWindow({ show: true, enableLargerThanScreen: false });
      const size = screen.getPrimaryDisplay().size;
      size.width += 100;
      size.height += 100;
      w.setSize(size.width, size.height);
      expect(w.getSize()[1]).toBeLessThanOrEqual(screen.getPrimaryDisplay().size.height);
    });
  });

  ifdescribe(process.platform === 'darwin')('"zoomToPageWidth" option', () => {
    afterEach(closeAllWindows);
    it('sets the window width to the page width when used', () => {
      const w = new BrowserWindow({
        show: false,
        width: 500,
        height: 400,
        zoomToPageWidth: true
      });
      w.maximize();
      expect(w.getSize()[0]).toBe(500);
    });
  });

  describe('"tabbingIdentifier" option', () => {
    afterEach(closeAllWindows);
    it('can be set on a window', () => {
      expect(() => {
        /* oxlint-disable-next-line no-new */
        new BrowserWindow({
          tabbingIdentifier: 'group1'
        });
        /* oxlint-disable-next-line no-new */
        new BrowserWindow({
          tabbingIdentifier: 'group2',
          frame: false
        });
      }).not.toThrow();
    });
  });

  describe('"webPreferences" option', () => {
    afterEach(() => {
      ipcMain.removeAllListeners('answer');
    });
    afterEach(closeAllWindows);

    describe('"preload" option', () => {
      const doesNotLeakSpec = (
        name: string,
        webPrefs: { nodeIntegration: boolean; sandbox: boolean; contextIsolation: boolean }
      ) => {
        it(name, async () => {
          const w = new BrowserWindow({
            webPreferences: {
              ...webPrefs,
              preload: path.resolve(fixtures, 'module', 'empty.js')
            },
            show: false
          });
          w.loadFile(path.join(fixtures, 'api', 'no-leak.html'));
          const [, result] = await once(ipcMain, 'leak-result');
          expect(result).toHaveProperty('require', 'undefined');
          expect(result).toHaveProperty('exports', 'undefined');
          expect(result).toHaveProperty('windowExports', 'undefined');
          expect(result).toHaveProperty('windowPreload', 'undefined');
          expect(result).toHaveProperty('windowRequire', 'undefined');
        });
      };
      doesNotLeakSpec('does not leak require', {
        nodeIntegration: false,
        sandbox: false,
        contextIsolation: false
      });
      doesNotLeakSpec('does not leak require when sandbox is enabled', {
        nodeIntegration: false,
        sandbox: true,
        contextIsolation: false
      });
      doesNotLeakSpec('does not leak require when context isolation is enabled', {
        nodeIntegration: false,
        sandbox: false,
        contextIsolation: true
      });
      doesNotLeakSpec('does not leak require when context isolation and sandbox are enabled', {
        nodeIntegration: false,
        sandbox: true,
        contextIsolation: true
      });
      describe('delivery of the preload list', () => {
        for (const sandbox of [false, true]) {
          it(`runs session and window preloads in order for every navigation (sandbox: ${sandbox})`, async () => {
            const tag = (name: string) => path.join(fixtures, 'module', `preload-order-${name}.js`);
            for (const name of ['a', 'b']) {
              fs.writeFileSync(tag(name), `require('electron').ipcRenderer.send('preload-order', '${name}');`);
              defer(() => fs.rmSync(tag(name), { force: true }));
            }
            const ses = session.fromPartition(`preload-order-${sandbox}`);
            ses.registerPreloadScript({ type: 'frame', id: 'order-a', filePath: tag('a') });
            ses.registerPreloadScript({ type: 'frame', id: 'order-b', filePath: tag('b') });
            defer(() => {
              ses.unregisterPreloadScript('order-a');
              ses.unregisterPreloadScript('order-b');
            });
            const order: string[] = [];
            ipcMain.on('preload-order', (_e, name: string) => order.push(name));
            ipcMain.on('preload-location', () => order.push('window'));
            defer(() => {
              ipcMain.removeAllListeners('preload-order');
              ipcMain.removeAllListeners('preload-location');
            });
            const w = new BrowserWindow({
              show: false,
              webPreferences: { sandbox, session: ses, preload: path.join(fixtures, 'module', 'preload-location.js') }
            });
            await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
            await w.loadURL('about:blank');
            expect(order).toEqual(['a', 'b', 'window', 'a', 'b', 'window']);
          });

          it(`runs preloads in a context created on the initial empty document (sandbox: ${sandbox})`, async (ctx) => {
            // Only the Node.js renderer receives its preload list at frame
            // creation so far; the sandboxed one still needs a committed
            // navigation.
            if (sandbox) return ctx.skip();
            const server = http.createServer((request, response) => {
              response.writeHead(302, { Location: '/elsewhere' });
              response.end();
            });
            defer(() => server.close());
            const { url } = await listen(server);
            const locations: string[] = [];
            ipcMain.on('preload-location', (_e, href: string) => locations.push(href));
            defer(() => ipcMain.removeAllListeners('preload-location'));
            const w = new BrowserWindow({
              show: false,
              webPreferences: { sandbox, preload: path.join(fixtures, 'module', 'preload-location.js') }
            });
            // Strand the frame on its initial empty document...
            w.webContents.once('will-redirect', (event) => event.preventDefault());
            await expect(w.loadURL(`${url}/redirect`)).rejects.toThrow();
            expect(locations).toHaveLength(0);
            // ...then force a script context onto it.
            await w.webContents.mainFrame.executeJavaScript('void 0');
            await waitUntil(() => locations.length > 0);
            expect(locations).toEqual(['about:blank']);
          });

          it(`only runs session preloads whose URL filters match the document (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((_request, response) => {
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            const ses = session.fromPartition(`preload-url-filters-${sandbox}`);
            const preload = path.join(fixtures, 'module', 'preload-location.js');
            const ids = [
              ses.registerPreloadScript({ type: 'frame', filePath: preload, matches: [`${url}/allowed/*`] }),
              ses.registerPreloadScript({
                type: 'frame',
                filePath: preload,
                matches: [`${url}/*`],
                excludeMatches: [`${url}/allowed/*`],
                includeGlobs: ['*included=1']
              }),
              ses.registerPreloadScript({
                type: 'frame',
                filePath: preload,
                excludeGlobs: ['*/allowed/*', '*included=1']
              })
            ];
            defer(() => ids.forEach((id) => ses.unregisterPreloadScript(id)));
            const locations: string[] = [];
            ipcMain.on('preload-location', (_e, href: string) => locations.push(href));
            defer(() => ipcMain.removeAllListeners('preload-location'));
            const w = new BrowserWindow({ show: false, webPreferences: { sandbox, session: ses } });
            await w.loadURL(`${url}/allowed/page`);
            await w.loadURL(`${url}/other?included=1`);
            await w.loadURL(`${url}/other`);
            expect(locations).toEqual([`${url}/allowed/page`, `${url}/other?included=1`, `${url}/other`]);
          });

          it(`treats ? in a glob as zero or one character (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((_request, response) => {
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            const ses = session.fromPartition(`preload-glob-optional-char-${sandbox}`);
            const preload = path.join(fixtures, 'module', 'preload-location.js');
            // Each page below matches at most one of these scripts.
            const ids = [
              ses.registerPreloadScript({ type: 'frame', filePath: preload, includeGlobs: [`${url}/item?`] }),
              ses.registerPreloadScript({
                type: 'frame',
                filePath: preload,
                matches: [`${url}/skip*`],
                excludeGlobs: [`${url}/skip?`]
              }),
              // A backslash makes the `?` literal.
              ses.registerPreloadScript({ type: 'frame', filePath: preload, includeGlobs: [`${url}/query\\?id=*`] })
            ];
            defer(() => ids.forEach((id) => ses.unregisterPreloadScript(id)));
            const locations: string[] = [];
            ipcMain.on('preload-location', (_e, href: string) => locations.push(href));
            defer(() => ipcMain.removeAllListeners('preload-location'));
            const w = new BrowserWindow({ show: false, webPreferences: { sandbox, session: ses } });
            for (const page of ['item', 'item1', 'item12', 'skip', 'skip1', 'skip12', 'query?id=1', 'queryXid=1']) {
              await w.loadURL(`${url}/${page}`);
            }
            expect(locations).toEqual([`${url}/item`, `${url}/item1`, `${url}/skip12`, `${url}/query?id=1`]);
          });

          it(`runs a session preload matching <all_urls> on any document (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((_request, response) => {
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            const ses = session.fromPartition(`preload-all-urls-${sandbox}`);
            const id = ses.registerPreloadScript({
              type: 'frame',
              filePath: path.join(fixtures, 'module', 'preload-location.js'),
              matches: ['<all_urls>']
            });
            defer(() => ses.unregisterPreloadScript(id));
            const locations: string[] = [];
            ipcMain.on('preload-location', (_e, href: string) => locations.push(href));
            defer(() => ipcMain.removeAllListeners('preload-location'));
            const w = new BrowserWindow({ show: false, webPreferences: { sandbox, session: ses } });
            await w.loadURL(`${url}/page`);
            await w.loadURL('about:blank');
            expect(locations).toEqual([`${url}/page`, 'about:blank']);
          });

          it(`filters session preloads by chrome-extension:// URL (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((_request, response) => {
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            // Extensions can only be loaded into a persistent session.
            const ses = session.fromPartition(`persist:preload-extension-filters-${crypto.randomUUID()}`);
            const extension = await ses.extensions.loadExtension(path.join(fixtures, 'extensions', 'ui-page'));
            defer(() => ses.extensions.removeExtension(extension.id));
            const preload = path.join(fixtures, 'module', 'preload-location.js');
            const ids = [
              ses.registerPreloadScript({ type: 'frame', filePath: preload, matches: ['chrome-extension://*/*'] }),
              ses.registerPreloadScript({
                type: 'frame',
                filePath: preload,
                excludeMatches: ['chrome-extension://*/*']
              })
            ];
            defer(() => ids.forEach((id) => ses.unregisterPreloadScript(id)));
            const locations: string[] = [];
            ipcMain.on('preload-location', (_e, href: string) => locations.push(href));
            defer(() => ipcMain.removeAllListeners('preload-location'));
            const w = new BrowserWindow({ show: false, webPreferences: { sandbox, session: ses } });
            const extensionPage = `${extension.url}bare-page.html`;
            await w.loadURL(extensionPage);
            await w.loadURL(`${url}/page`);
            // Each page runs exactly one of the two preloads.
            expect(locations).toEqual([extensionPage, `${url}/page`]);
          });

          it(`matches a popup's initial empty document by its opener's origin with matchOriginAsFallback (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((_request, response) => {
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            // Preload A carries the filters under test. Preload B is unfiltered
            // and registered after it, so once B reports from a document, A has
            // already reported from that document if it ran there.
            const preloadA = path.join(fixtures, 'module', 'preload-window-open-a.js');
            const preloadB = path.join(fixtures, 'module', 'preload-window-open-b.js');
            // Partitions are in-memory sessions that outlive the test, so each
            // attempt (including a retry) gets fresh ones.
            const attempt = crypto.randomUUID();
            let partitions = 0;
            const collectFilteredPreloads = async (filters: Partial<Electron.PreloadScriptRegistration>) => {
              const ses = session.fromPartition(`preload-origin-fallback-${sandbox}-${attempt}-${partitions++}`);
              const ids = [
                ses.registerPreloadScript({ type: 'frame', filePath: preloadA, ...filters }),
                ses.registerPreloadScript({ type: 'frame', filePath: preloadB })
              ];
              const reports: Array<{ which: string; href: string }> = [];
              const handler = (_e: any, which: string, href: string) => reports.push({ which, href });
              ipcMain.on('preload-ran', handler);
              try {
                const w = new BrowserWindow({ show: false, webPreferences: { sandbox, session: ses } });
                await w.loadURL(`${url}/page`);
                await w.webContents.executeJavaScript('void window.open()');
                await waitUntil(() => reports.some((r) => r.which === 'b' && r.href === 'about:blank'));
              } finally {
                ipcMain.removeListener('preload-ran', handler);
                ids.forEach((id) => ses.unregisterPreloadScript(id));
              }
              return reports.filter((r) => r.which === 'a').map((r) => r.href);
            };
            // By default the popup is matched as about:blank, whatever opened it...
            expect(await collectFilteredPreloads({ excludeMatches: [`${url}/*`] })).toEqual(['about:blank']);
            expect(await collectFilteredPreloads({ matches: [`${url}/*`] })).toEqual([`${url}/page`]);
            // ...and with matchOriginAsFallback as the origin it inherited.
            expect(
              await collectFilteredPreloads({ excludeMatches: [`${url}/*`], matchOriginAsFallback: true })
            ).toEqual([]);
            expect(await collectFilteredPreloads({ matches: [`${url}/*`], matchOriginAsFallback: true })).toEqual([
              `${url}/page`,
              'about:blank'
            ]);
          });

          it(`matches a data: URL loaded with baseURLForDataURL by its base URL (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((_request, response) => {
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            const ses = session.fromPartition(`preload-base-url-filters-${sandbox}`);
            const ids = [
              ses.registerPreloadScript({
                type: 'frame',
                filePath: path.join(fixtures, 'module', 'preload-window-open-a.js'),
                matches: [`${url}/*`]
              }),
              ses.registerPreloadScript({
                type: 'frame',
                filePath: path.join(fixtures, 'module', 'preload-window-open-b.js'),
                matches: ['data:*']
              })
            ];
            defer(() => ids.forEach((id) => ses.unregisterPreloadScript(id)));
            const reports: Array<{ which: string; href: string }> = [];
            ipcMain.on('preload-ran', (_e, which: string, href: string) => reports.push({ which, href }));
            defer(() => ipcMain.removeAllListeners('preload-ran'));
            const w = new BrowserWindow({ show: false, webPreferences: { sandbox, session: ses } });
            // The document commits at the base URL, so only preload A matches.
            await w.loadURL('data:text/html,<html></html>', { baseURLForDataURL: `${url}/app/` });
            expect(reports).toEqual([{ which: 'a', href: `${url}/app/` }]);
          });

          it(`matches each frame by its own URL (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((request, response) => {
              const child = new URL(request.url!, `http://${request.headers.host}`).searchParams.get('child');
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end(child ? `<iframe src="${child}"></iframe>` : '<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            const ses = session.fromPartition(`preload-subframe-filters-${sandbox}`);
            const id = ses.registerPreloadScript({
              type: 'frame',
              filePath: path.join(fixtures, 'module', 'preload-location.js'),
              matches: [`${url}/allowed/*`]
            });
            defer(() => ses.unregisterPreloadScript(id));
            const locations: string[] = [];
            ipcMain.on('preload-location', (_e, href: string) => locations.push(href));
            defer(() => ipcMain.removeAllListeners('preload-location'));
            const w = new BrowserWindow({
              show: false,
              webPreferences: { sandbox, session: ses, nodeIntegrationInSubFrames: true }
            });
            // A matching frame in a non-matching page, then the reverse.
            await w.loadURL(`${url}/other/page?child=/allowed/frame`);
            await w.loadURL(`${url}/allowed/page?child=/other/frame`);
            expect(locations).toEqual([`${url}/allowed/frame`, `${url}/allowed/page?child=/other/frame`]);
          });

          it(`matches the final URL of a redirected navigation (sandbox: ${sandbox})`, async () => {
            const server = http.createServer((request, response) => {
              const to = new URL(request.url!, `http://${request.headers.host}`).searchParams.get('to');
              if (to) {
                response.writeHead(302, { Location: to });
                response.end();
                return;
              }
              response.writeHead(200, { 'Content-Type': 'text/html' });
              response.end('<html></html>');
            });
            defer(() => server.close());
            const { url } = await listen(server);
            const ses = session.fromPartition(`preload-redirect-filters-${sandbox}`);
            const id = ses.registerPreloadScript({
              type: 'frame',
              filePath: path.join(fixtures, 'module', 'preload-location.js'),
              matches: [`${url}/allowed/*`]
            });
            defer(() => ses.unregisterPreloadScript(id));
            const locations: string[] = [];
            ipcMain.on('preload-location', (_e, href: string) => locations.push(href));
            defer(() => ipcMain.removeAllListeners('preload-location'));
            const w = new BrowserWindow({ show: false, webPreferences: { sandbox, session: ses } });
            await w.loadURL(`${url}/allowed/redirect?to=/other/landing`);
            await w.loadURL(`${url}/other/redirect?to=/allowed/landing`);
            expect(locations).toEqual([`${url}/allowed/landing`]);
          });
        }

        it('rejects invalid preload URL filters', () => {
          const ses = session.fromPartition('preload-url-filters-invalid');
          const filePath = path.join(fixtures, 'module', 'empty.js');
          expect(() => ses.registerPreloadScript({ type: 'frame', filePath, matches: ['not a pattern'] })).toThrow(
            /Invalid URL pattern 'not a pattern'/
          );
          expect(() => ses.registerPreloadScript({ type: 'frame', filePath, excludeMatches: ['https://'] })).toThrow(
            /Invalid URL pattern/
          );
          // 'cors' is registered as a non-standard scheme in spec/index.js.
          expect(() => ses.registerPreloadScript({ type: 'frame', filePath, matches: ['cors://host/*'] })).toThrow(
            /must be registered as standard/
          );
          expect(() => ses.registerPreloadScript({ type: 'frame', filePath, matches: ['https:*'] })).toThrow(
            /a standard scheme must use 'scheme:\/\/host\/path'/
          );
          expect(() => ses.registerPreloadScript({ type: 'frame', filePath, matches: [] })).toThrow(
            /'matches' must not be empty/
          );
          expect(() => ses.registerPreloadScript({ type: 'frame', filePath, includeGlobs: [] })).toThrow(
            /'includeGlobs' must not be empty/
          );
          expect(() =>
            ses.registerPreloadScript({
              type: 'frame',
              filePath,
              matches: ['https://example.com/path/*'],
              matchOriginAsFallback: true
            })
          ).toThrow(/the path must be '\/\*' when matchOriginAsFallback is set/);
          expect(ses.getPreloadScripts()).toHaveLength(0);
        });

        it('returns URL filters from getPreloadScripts', () => {
          const ses = session.fromPartition('preload-url-filters-get');
          const filters = {
            matches: ['https://example.com/*'],
            excludeMatches: ['https://example.com/private/*'],
            includeGlobs: ['*foo*'],
            excludeGlobs: ['*bar*'],
            matchOriginAsFallback: true
          };
          const id = ses.registerPreloadScript({
            type: 'frame',
            filePath: path.join(fixtures, 'module', 'empty.js'),
            ...filters
          });
          defer(() => ses.unregisterPreloadScript(id));
          expect(ses.getPreloadScripts().find((script) => script.id === id)).toMatchObject(filters);
        });
      });

      it('does not leak any node globals on the window object with nodeIntegration is disabled', async () => {
        let w = new BrowserWindow({
          webPreferences: {
            contextIsolation: false,
            nodeIntegration: false,
            preload: path.resolve(fixtures, 'module', 'empty.js')
          },
          show: false
        });
        w.loadFile(path.join(fixtures, 'api', 'globals.html'));
        const [, notIsolated] = await once(ipcMain, 'leak-result');
        expect(notIsolated).toHaveProperty('globals');

        w.destroy();
        w = new BrowserWindow({
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            preload: path.resolve(fixtures, 'module', 'empty.js')
          },
          show: false
        });
        w.loadFile(path.join(fixtures, 'api', 'globals.html'));
        const [, isolated] = await once(ipcMain, 'leak-result');
        expect(isolated).toHaveProperty('globals');
        const notIsolatedGlobals = new Set(notIsolated.globals);
        for (const isolatedGlobal of isolated.globals) {
          notIsolatedGlobals.delete(isolatedGlobal);
        }
        expect([...notIsolatedGlobals], 'non-isolated renderer should have no additional globals').toEqual([]);
      });

      it('loads the script before other scripts in window', async () => {
        const preload = path.join(fixtures, 'module', 'set-global.js');
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            preload
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'preload.html'));
        const [, test] = await once(ipcMain, 'answer');
        expect(test).toEqual('preload');
      });
      it('has synchronous access to all eventual window APIs', async () => {
        const preload = path.join(fixtures, 'module', 'access-blink-apis.js');
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            preload
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'preload.html'));
        const [, test] = await once(ipcMain, 'answer');
        expect(test).toBeTypeOf('object');
        expect(test.atPreload).toBeInstanceOf(Array);
        expect(test.atLoad).toBeInstanceOf(Array);
        expect(test.atPreload, 'should have access to the same window APIs').toEqual(test.atLoad);
      });
    });

    describe('session preload scripts', () => {
      const preloads = [
        path.join(fixtures, 'module', 'set-global-preload-1.js'),
        path.join(fixtures, 'module', 'set-global-preload-2.js'),
        path.relative(process.cwd(), path.join(fixtures, 'module', 'set-global-preload-3.js'))
      ];
      const defaultSession = session.defaultSession;

      beforeEach(() => {
        expect(defaultSession.getPreloads()).toEqual([]);
        defaultSession.setPreloads(preloads);
      });
      afterEach(() => {
        defaultSession.setPreloads([]);
      });

      it('can set multiple session preload script', () => {
        expect(defaultSession.getPreloads()).toEqual(preloads);
      });

      const generateSpecs = (description: string, sandbox: boolean) => {
        describe(description, () => {
          it('loads the script before other scripts in window including normal preloads', async () => {
            const w = new BrowserWindow({
              show: false,
              webPreferences: {
                sandbox,
                preload: path.join(fixtures, 'module', 'get-global-preload.js'),
                contextIsolation: false
              }
            });
            w.loadURL('about:blank');
            const [, preload1, preload2, preload3] = await once(ipcMain, 'vars');
            expect(preload1).toBe('preload-1');
            expect(preload2).toBe('preload-1-2');
            expect(preload3, 'preload 3').toBeUndefined();
          });
        });
      };

      generateSpecs('without sandbox', false);
      generateSpecs('with sandbox', true);
    });

    describe('"additionalArguments" option', () => {
      it('adds extra args to process.argv in the renderer process', async () => {
        const preload = path.join(fixtures, 'module', 'check-arguments.js');
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegration: true,
            preload,
            additionalArguments: ['--my-magic-arg']
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const [, argv] = await once(ipcMain, 'answer');
        expect(argv).toContain('--my-magic-arg');
      });

      it('adds extra value args to process.argv in the renderer process', async () => {
        const preload = path.join(fixtures, 'module', 'check-arguments.js');
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegration: true,
            preload,
            additionalArguments: ['--my-magic-arg=foo']
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const [, argv] = await once(ipcMain, 'answer');
        expect(argv).toContain('--my-magic-arg=foo');
      });
    });

    // Longer than cacheWriteTimeout below,
    // so that a write that never lands fails the wait with its own message.
    describe('preload code cache', { timeout: 60_000 }, () => {
      // Sandboxed preload scripts are compiled with a persistent V8 code cache
      // stored as `${sha256(scriptId)}-${sha256(processLock)}.cache` under the
      // session's `Code Cache/electron-preload/` dir, where `processLock` is
      // the consuming frame's renderer process lock — entries are only served
      // back to documents of the same principal. The id for a
      // webPreferences.preload is `preload-${absolutePath}`.
      //
      // The cache has an in-memory tier that lives for the browser process's
      // lifetime and shadows the disk tier, so each test gets a fresh preload
      // *path* (a unique temp copy of the fixture) → fresh cache key → no
      // cross-test in-memory contamination.
      const fixture = path.join(fixtures, 'module', 'preload-code-cache.js');
      const cacheDir = path.join(app.getPath('sessionData'), 'Code Cache', 'electron-preload');

      let preload: string;
      let cacheFile: string;
      beforeEach(() => {
        preload = path.join(os.tmpdir(), `preload-code-cache-${crypto.randomUUID()}.js`);
        fs.copyFileSync(fixture, preload);
        const cacheKey = crypto.createHash('sha256').update(`preload-${preload}`).digest('hex').toUpperCase();
        cacheFile = path.join(cacheDir, `${cacheKey}-${fileLockHash}.cache`);
      });
      // Cache writes are best-effort thread pool tasks,
      // which a busy machine can hold back for well over the default 5s.
      // Every wait on one, in the tests and in the beforeAll probe, uses this.
      const cacheWriteTimeout = 30_000;
      const waitFor = async (predicate: () => boolean, what: string, timeoutMs = 5000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (predicate()) return;
          await setTimeout(50);
        }
        throw new Error(`timed out waiting for ${what}`);
      };

      const removeFile = async (filePath: string) => {
        await waitFor(() => {
          try {
            fs.rmSync(filePath, { force: true });
            return true;
          } catch (error: any) {
            if (error.code === 'ENOENT') return true;
            if (error.code === 'EPERM' || error.code === 'EBUSY') return false;
            throw error;
          }
        }, `remove ${filePath}`);
      };

      afterEach(async () => {
        await closeAllWindows();
        await removeFile(preload);
        await removeFile(cacheFile);
      });

      const makeWindow = () =>
        new BrowserWindow({
          show: false,
          webPreferences: { sandbox: true, contextIsolation: true, preload }
        });

      const cacheFilesFor = (cacheKey: string) =>
        fs.existsSync(cacheDir)
          ? fs.readdirSync(cacheDir).filter((f) => f.startsWith(`${cacheKey}-`) && f.endsWith('.cache'))
          : [];

      // The `${sha256(processLock)}` half of the filename is an implementation
      // detail of the browser process. Most tests here load file:// documents,
      // so learn that suffix once by producing a probe entry and reading the
      // name of the file it creates.
      let fileLockHash: string;
      beforeAll(async () => {
        const probePreload = path.join(os.tmpdir(), `preload-code-cache-probe-${crypto.randomUUID()}.js`);
        fs.copyFileSync(fixture, probePreload);
        const probeKey = crypto.createHash('sha256').update(`preload-${probePreload}`).digest('hex').toUpperCase();
        const w = new BrowserWindow({
          show: false,
          webPreferences: { sandbox: true, contextIsolation: true, preload: probePreload }
        });
        const ran = once(ipcMain, 'preload-code-cache-ran');
        await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        await ran;
        try {
          let probeFile: string | undefined;
          await waitFor(
            () => {
              probeFile = cacheFilesFor(probeKey)[0];
              return !!probeFile && fs.statSync(path.join(cacheDir, probeFile)).size > 0;
            },
            'probe cache file to be written',
            cacheWriteTimeout
          );
          fileLockHash = probeFile!.slice(probeKey.length + 1, -'.cache'.length);
        } finally {
          w.destroy();
          await removeFile(probePreload);
          for (const f of cacheFilesFor(probeKey)) {
            await removeFile(path.join(cacheDir, f));
          }
        }
      }, 60_000);

      it('produces and persists a code cache after the first compile', async () => {
        const w = makeWindow();
        const ran = once(ipcMain, 'preload-code-cache-ran');
        await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const [, result] = await ran;
        expect(result.hasEnv, 'preload should have process.env').toBe(true);
        expect(result.electronVersion).toBe(process.versions.electron);
        // The cache write is async (thread pool, fire-and-forget); wait for it.
        await waitFor(() => fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0, cacheFile, cacheWriteTimeout);
        expect(fs.statSync(cacheFile).size).toBeGreaterThan(0);
      });

      it('runs the preload identically when consuming the cache', async () => {
        // First navigation: produces the cache.
        const w1 = makeWindow();
        const ran1 = once(ipcMain, 'preload-code-cache-ran');
        await w1.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const [, result1] = await ran1;
        await waitFor(() => fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0, cacheFile, cacheWriteTimeout);
        w1.destroy();

        // Second navigation: same preload, fresh renderer, should consume the
        // (now in-memory + on-disk) cache. The preload must produce identical
        // observable state — V8's CachedData validation guarantees the cached
        // bytecode is for this exact source + V8 version + flag set.
        const w2 = makeWindow();
        const ran2 = once(ipcMain, 'preload-code-cache-ran');
        await w2.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const [, result2] = await ran2;
        expect(result2.electronVersion).toBe(result1.electronVersion);
        expect(result2.chromeVersion).toBe(result1.chromeVersion);
        expect(result2.nodeVersion).toBe(result1.nodeVersion);
        expect(result2.arch).toBe(result1.arch);
        expect(result2.platform).toBe(result1.platform);
        expect(result2.hasEnv, 'preload should have process.env').toBe(true);
        expect(result2.hasExecPath, 'preload should have process.execPath').toBe(true);
      });

      it('rejects and re-produces a corrupt disk cache without breaking the preload', async () => {
        // Plant a garbage blob; the renderer's V8 CachedData validation
        // should reject it (magic number / hash check), the preload should
        // compile from source, and a fresh blob should overwrite the corrupt
        // one. (This is also what happens after an Electron upgrade — the V8
        // version hash mismatch triggers the same self-heal.)
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(cacheFile, Buffer.from('not a v8 code cache'));
        const w = makeWindow();
        const ran = once(ipcMain, 'preload-code-cache-ran');
        await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const [, result] = await ran;
        expect(result.electronVersion).toBe(process.versions.electron);
        // Wait for the corrupt blob to be overwritten by a real one — V8 cache
        // blobs are several hundred bytes minimum.
        await waitFor(() => fs.statSync(cacheFile).size > 100, 'cache file to be overwritten', cacheWriteTimeout);
        expect(fs.statSync(cacheFile).size).toBeGreaterThan(100);
      });

      it('keeps a separate entry for each principal that consumes the preload', async () => {
        // The same preload on two different-site documents is two principals,
        // so it must produce two entries rather than one site's blob being
        // served to (or clobbered by) the other's.
        const server = http.createServer((_req, res) => {
          res.setHeader('Content-Type', 'text/html');
          res.end('<title>blank</title>');
        });
        const { port } = await listen(server);
        try {
          for (const host of ['127.0.0.1', 'localhost']) {
            const w = makeWindow();
            const ran = once(ipcMain, 'preload-code-cache-ran');
            await w.loadURL(`http://${host}:${port}/`);
            await ran;
            w.destroy();
          }
          const cacheKey = crypto.createHash('sha256').update(`preload-${preload}`).digest('hex').toUpperCase();
          await waitFor(
            () => cacheFilesFor(cacheKey).filter((f) => fs.statSync(path.join(cacheDir, f)).size > 0).length === 2,
            'a cache file per site',
            cacheWriteTimeout
          );
          for (const f of cacheFilesFor(cacheKey)) {
            await removeFile(path.join(cacheDir, f));
          }
        } finally {
          server.close();
        }
      });

      it('does not consume a cache produced from different source of the same length', async () => {
        // V8's CachedData source check hashes only the source length, so the
        // browser must invalidate by content.
        const preloadSource = (marker: string) =>
          `require('electron').ipcRenderer.send('preload-code-cache-marker', '${marker}');\n`;

        fs.writeFileSync(preload, preloadSource('first-'));
        const w1 = makeWindow();
        const marker1 = once(ipcMain, 'preload-code-cache-marker');
        await w1.loadFile(path.join(fixtures, 'api', 'blank.html'));
        expect((await marker1)[1]).toBe('first-');
        await waitFor(() => fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0, cacheFile, cacheWriteTimeout);
        w1.destroy();

        const second = preloadSource('second');
        expect(second.length).toBe(preloadSource('first-').length);
        fs.writeFileSync(preload, second);

        const w2 = makeWindow();
        const marker2 = once(ipcMain, 'preload-code-cache-marker');
        await w2.loadFile(path.join(fixtures, 'api', 'blank.html'));
        expect((await marker2)[1]).toBe('second');
      });
    });

    describe('window.open() popup preload', () => {
      // A window.open() popup's synchronous about:blank document is created —
      // and DidCreateScriptContext fires for it — entirely renderer-side,
      // before the browser can push ElectronFrameStartup.SetStartupData(). The
      // popup's preload set is delivered through CreateNewWindowReply instead
      // (see GetExtraCreateNewWindowReplyData), which the browser builds after
      // setWindowOpenHandler runs and sees any overrideBrowserWindowOptions.
      const preloadA = path.join(fixtures, 'module', 'preload-window-open-a.js');
      const preloadB = path.join(fixtures, 'module', 'preload-window-open-b.js');

      afterEach(closeAllWindows);

      const openPopupAndCollectPreloads = async (override?: Electron.BrowserWindowConstructorOptions) => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: { sandbox: true, contextIsolation: true, preload: preloadA }
        });
        if (override) {
          w.webContents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: override }));
        }
        const reports: Array<{ which: string; href: string }> = [];
        const handler = (_e: any, which: string, href: string) => reports.push({ which, href });
        ipcMain.on('preload-ran', handler);
        try {
          // Load a file:// URL so the parent's report (href === file://...) is
          // distinguishable from the popup's about:blank.
          await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
          await w.webContents.executeJavaScript('void window.open()');
          // Wait for the popup's about:blank preload to report in.
          const start = Date.now();
          while (Date.now() - start < 2000) {
            if (reports.some((r) => r.href === 'about:blank')) break;
            await setTimeout(50);
          }
        } finally {
          ipcMain.removeListener('preload-ran', handler);
        }
        return reports;
      };

      it('runs the overridden preload on the popup about:blank document', async () => {
        const reports = await openPopupAndCollectPreloads({
          webPreferences: { sandbox: true, contextIsolation: true, preload: preloadB }
        });
        const popupReport = reports.find((r) => r.href === 'about:blank');
        expect(popupReport, 'popup about:blank preload should have run').not.toBeUndefined();
        // The about:blank document must run preload B (the override), NOT
        // preload A (the opener's). This is what setWindowOpenHandler is for.
        expect(popupReport!.which).toBe('b');
      });

      it('runs no preload on the popup about:blank when only security prefs are inherited', async () => {
        // Without a setWindowOpenHandler that sets webPreferences.preload, the
        // popup inherits the opener's *security* prefs (sandbox,
        // contextIsolation, ...) but not its preload. The about:blank document
        // therefore runs no preload — matching legacy Electron behavior.
        const reports = await openPopupAndCollectPreloads();
        const popupReport = reports.find((r) => r.href === 'about:blank');
        expect(popupReport).toBeUndefined();
      });

      it('runs the opener preload when explicitly carried through the override', async () => {
        // Apps that want the popup to use the opener's preload pass it
        // explicitly through overrideBrowserWindowOptions.
        const reports = await openPopupAndCollectPreloads({
          webPreferences: { sandbox: true, contextIsolation: true, preload: preloadA }
        });
        const popupReport = reports.find((r) => r.href === 'about:blank');
        expect(popupReport, 'popup about:blank preload should have run').not.toBeUndefined();
        expect(popupReport!.which).toBe('a');
      });
    });

    describe('window.open() child that does not inherit contextIsolation: false', () => {
      // The child gets contextIsolation: true unless the handler overrides it,
      // but its synchronous about:blank document starts with the opener's
      // WebPreferences, so its Node.js environment is created in the main
      // world. The Electron API has to stay in that context.
      const preload = path.join(fixtures, 'module', 'preload-window-open-ping.js');

      afterEach(closeAllWindows);

      const waitForPreload = (href: string) =>
        new Promise<void>((resolve) => {
          const handler = (_e: Electron.IpcMainEvent, ranIn: string) => {
            if (ranIn !== href) return;
            ipcMain.removeListener('window-open-ping-preload-ran', handler);
            resolve();
          };
          ipcMain.on('window-open-ping-preload-ran', handler);
        });

      const openChild = async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: { sandbox: false, contextIsolation: false }
        });
        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: { show: false, webPreferences: { sandbox: false, preload } }
        }));
        await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const preloadRan = waitForPreload('about:blank');
        const created = once(w.webContents, 'did-create-window') as Promise<[BrowserWindow]>;
        await w.webContents.executeJavaScript("void window.open('', 'child')");
        const [child] = await created;
        await preloadRan;
        return { w, child };
      };

      // Rejects as soon as the renderer goes away, instead of timing out.
      const unlessGone = <T>(w: BrowserWindow, promise: Promise<T>) =>
        Promise.race([
          promise,
          once(w.webContents, 'render-process-gone').then(([, details]): never => {
            throw new Error(`renderer went away: ${details.reason}`);
          })
        ]);

      // Resolves with the URL of the document whose preload answered.
      const ping = async (w: BrowserWindow, child: BrowserWindow) => {
        const pong = once(ipcMain, 'window-open-pong');
        child.webContents.send('window-open-ping');
        const [, href] = await unlessGone(w, pong);
        return href;
      };

      it('receives IPC from the main process in its preload', async () => {
        const { w, child } = await openChild();
        expect(await ping(w, child)).toBe('about:blank');
      });

      it('receives IPC from the main process after it navigates', async () => {
        const { w, child } = await openChild();
        const preloadRan = waitForPreload('about:blank?next');
        await w.webContents.executeJavaScript("window.open('', 'child').location.href = 'about:blank?next'");
        await unlessGone(w, preloadRan);
        expect(await ping(w, child)).toBe('about:blank?next');
      });
    });

    describe('preload script stack traces', () => {
      afterEach(closeAllWindows);
      // Preloads are compiled via ScriptCompiler::CompileFunction(), which
      // takes the bare body as the function body — there is no string-templated
      // wrapper offsetting line numbers. An error thrown on line N of the
      // preload file should report line N in the stack trace.
      for (const sandbox of [true, false]) {
        it(`reports correct line numbers in preload errors (sandbox: ${sandbox})`, async () => {
          const preload = path.join(fixtures, 'module', 'preload-stack-trace.js');
          const w = new BrowserWindow({ show: false, webPreferences: { sandbox, preload } });
          const ran = once(ipcMain, 'preload-stack-trace');
          await w.loadFile(path.join(fixtures, 'api', 'blank.html'));
          const [, { message, stack }] = await ran;
          expect(message).toBe('preload-stack-trace-marker');
          // The throw is on line 9 of preload-stack-trace.js (see the marker
          // comment in that fixture).
          expect(stack, `stack should reference line 8, got:\n${stack}`).toMatch(/preload-stack-trace\.js:8:\d+/);
        });
      }
    });

    describe('"node-integration" option', () => {
      it('disables node integration by default', async () => {
        const preload = path.join(fixtures, 'module', 'send-later.js');
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            preload,
            contextIsolation: false
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'blank.html'));
        const [, typeofProcess, typeofBuffer] = await once(ipcMain, 'answer');
        expect(typeofProcess).toBe('undefined');
        expect(typeofBuffer).toBe('undefined');
      });
    });

    describe('"sandbox" option', () => {
      const preload = path.join(path.resolve(import.meta.dirname, 'fixtures'), 'module', 'preload-sandbox.js');

      let server: http.Server;
      let serverUrl: string;

      beforeAll(async () => {
        server = http.createServer((request, response) => {
          switch (request.url) {
            case '/cross-site':
              response.end(`<html><body><h1>${request.url}</h1></body></html>`);
              break;
            default:
              throw new Error(`unsupported endpoint: ${request.url}`);
          }
        });
        serverUrl = (await listen(server)).url;
      });

      afterAll(() => {
        server.close();
      });

      it('exposes ipcRenderer to preload script', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload,
            contextIsolation: false
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'preload.html'));
        const [, test] = await once(ipcMain, 'answer');
        expect(test).toBe('preload');
      });

      it('exposes ipcRenderer to preload script (path has special chars)', async () => {
        const preloadSpecialChars = path.join(fixtures, 'module', 'preload-sandboxæø åü.js');
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload: preloadSpecialChars,
            contextIsolation: false
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'preload.html'));
        const [, test] = await once(ipcMain, 'answer');
        expect(test).toBe('preload');
      });

      it('exposes "loaded" event to preload script', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload
          }
        });
        w.loadURL('about:blank');
        await once(ipcMain, 'process-loaded');
      });

      it('exposes "exit" event to preload script', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload,
            contextIsolation: false
          }
        });
        const htmlPath = path.join(import.meta.dirname, 'fixtures', 'api', 'sandbox.html?exit-event');
        const pageUrl = 'file://' + htmlPath;
        w.loadURL(pageUrl);
        const [, url] = await once(ipcMain, 'answer');
        const expectedUrl = process.platform === 'win32' ? 'file:///' + htmlPath.replaceAll('\\', '/') : pageUrl;
        expect(url).toBe(expectedUrl);
      });

      it('exposes ipcRenderer with the full EventEmitter API to preload script', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload: path.join(fixtures, 'module', 'preload-eventemitter.js')
          }
        });
        w.loadURL('about:blank');
        const [, rendererEventEmitterProperties] = await once(ipcMain, 'answer');
        const browserEventEmitterProperties = Object.getOwnPropertyNames(EventEmitter.prototype).sort();
        expect(rendererEventEmitterProperties).toEqual(browserEventEmitterProperties);
      });

      it('should open windows in same domain with cross-scripting enabled', async () => {
        const w = new BrowserWindow({
          show: true,
          webPreferences: {
            sandbox: true,
            preload,
            contextIsolation: false
          }
        });

        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: {
            webPreferences: {
              preload
            }
          }
        }));

        const htmlPath = path.join(import.meta.dirname, 'fixtures', 'api', 'sandbox.html?window-open');
        const pageUrl = 'file://' + htmlPath;
        const answer = once(ipcMain, 'answer');
        w.loadURL(pageUrl);
        const [, { url, frameName, options }] = (await once(w.webContents, 'did-create-window')) as [
          BrowserWindow,
          Electron.DidCreateWindowDetails
        ];
        const expectedUrl = process.platform === 'win32' ? 'file:///' + htmlPath.replaceAll('\\', '/') : pageUrl;
        expect(url).toBe(expectedUrl);
        expect(frameName).toBe('popup!');
        expect(options.width).toBe(500);
        expect(options.height).toBe(600);
        const [, html] = await answer;
        expect(html).toBe('<h1>scripting from opener</h1>');
      });

      it('should open windows in another domain with cross-scripting disabled', async () => {
        const w = new BrowserWindow({
          show: true,
          webPreferences: {
            sandbox: true,
            preload,
            contextIsolation: false
          }
        });

        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: {
            webPreferences: {
              preload
            }
          }
        }));

        w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'sandbox.html'), {
          search: 'window-open-external'
        });

        // Wait for a message from the main window saying that it's ready.
        await once(ipcMain, 'opener-loaded');

        // Ask the opener to open a popup with window.opener.
        const expectedPopupUrl = `${serverUrl}/cross-site`; // Set in "sandbox.html".

        w.webContents.send('open-the-popup', expectedPopupUrl);

        // The page is going to open a popup that it won't be able to close.
        // We have to close it from here later.
        const [, popupWindow] = (await once(app, 'browser-window-created')) as [any, BrowserWindow];

        // Ask the popup window for details.
        const detailsAnswer = once(ipcMain, 'child-loaded');
        popupWindow.webContents.send('provide-details');
        const [, openerIsNull, , locationHref] = await detailsAnswer;
        expect(openerIsNull, 'window.opener is null').toBe(false);
        expect(locationHref).toBe(expectedPopupUrl);

        // Ask the page to access the popup.
        const touchPopupResult = once(ipcMain, 'answer');
        w.webContents.send('touch-the-popup');
        const [, popupAccessMessage] = await touchPopupResult;

        // Ask the popup to access the opener.
        const touchOpenerResult = once(ipcMain, 'answer');
        popupWindow.webContents.send('touch-the-opener');
        const [, openerAccessMessage] = await touchOpenerResult;

        // We don't need the popup anymore, and its parent page can't close it,
        // so let's close it from here before we run any checks.
        await closeWindow(popupWindow, { assertNotWindows: false });

        const errorPattern =
          /Failed to read a named property 'document' from 'Window': Blocked a frame with origin "(.*?)" from accessing a cross-origin frame./;
        expect(popupAccessMessage, "child's .document is accessible from its parent window").toBeTypeOf('string');
        expect(popupAccessMessage).toMatch(errorPattern);
        expect(openerAccessMessage, 'opener .document is accessible from a popup window').toBeTypeOf('string');
        expect(openerAccessMessage).toMatch(errorPattern);
      });

      it('should inherit the sandbox setting in opened windows', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true
          }
        });

        const preloadPath = path.join(mainFixtures, 'api', 'new-window-preload.js');
        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: { preload: preloadPath } }
        }));
        w.loadFile(path.join(fixtures, 'api', 'new-window.html'));
        const [, { argv }] = await once(ipcMain, 'answer');
        expect(argv).toContain('--enable-sandbox');
      });

      it('should open windows with the options configured via setWindowOpenHandler handlers', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true
          }
        });

        const preloadPath = path.join(mainFixtures, 'api', 'new-window-preload.js');
        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: { preload: preloadPath, contextIsolation: false } }
        }));
        w.loadFile(path.join(fixtures, 'api', 'new-window.html'));
        const [[, childWebContents]] = await Promise.all([
          once(app, 'web-contents-created') as Promise<[any, WebContents]>,
          once(ipcMain, 'answer')
        ]);
        const webPreferences = childWebContents.getLastWebPreferences();
        expect(webPreferences!.contextIsolation).toBe(false);
      });

      it('should apply zoomFactor from setWindowOpenHandler overrideBrowserWindowOptions', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            // The child opens http://localhost at zoomFactor 2.0, which records a
            // per-host zoom level for `localhost` that is persisted to the session's
            // prefs. Use a throwaway partition so it can't leak into other specs
            // that load localhost in the default session.
            partition: 'window-open-zoom-factor'
          }
        });

        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: {
            webPreferences: {
              zoomFactor: 2.0
            }
          }
        }));
        w.loadFile(path.join(fixtures, 'api', 'new-window.html'));
        const [childWindow] = (await once(w.webContents, 'did-create-window')) as [BrowserWindow, any];
        await once(childWindow.webContents, 'did-finish-load');
        expect(Math.abs(childWindow.webContents.getZoomFactor() - 2.0)).toBeLessThanOrEqual(0.1);
      });

      it('should set ipc event sender correctly', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload,
            contextIsolation: false
          }
        });
        let childWc: WebContents | null = null;
        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: { preload, contextIsolation: false } }
        }));

        w.webContents.on('did-create-window', (win) => {
          childWc = win.webContents;
          expect(w.webContents).not.toBe(childWc);
        });

        ipcMain.once('parent-ready', function (event) {
          expect(event.sender, 'sender should be the parent').toBe(w.webContents);
          event.sender.send('verified');
        });
        ipcMain.once('child-ready', function (event) {
          expect(childWc, 'child webcontents should be available').not.toBeNull();
          expect(event.sender, 'sender should be the child').toBe(childWc);
          event.sender.send('verified');
        });

        const done = Promise.all(['parent-answer', 'child-answer'].map((name) => once(ipcMain, name)));
        w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'sandbox.html'), { search: 'verify-ipc-sender' });
        await done;
      });

      describe('event handling', () => {
        let w: BrowserWindow;
        beforeEach(() => {
          w = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
        });
        it('works for window events', async () => {
          const pageTitleUpdated = once(w, 'page-title-updated');
          const newTitle = 'changed';
          w.loadURL(`data:text/html,<script>document.title = '${newTitle}'</script>`);
          await pageTitleUpdated;

          // w.title should update after 'page-title-updated'.
          // It happens right *after* the event fires though,
          // so we have to waitUntil it changes
          await waitUntil(() => w.title === newTitle);
        });

        it('works for stop events', async () => {
          const done = Promise.all(
            ['did-navigate', 'did-fail-load', 'did-stop-loading'].map((name) => once(w.webContents, name))
          );
          w.loadURL('data:text/html,<script>stop()</script>');
          await done;
        });

        it('works for web contents events', async () => {
          const done = Promise.all(
            [
              'did-finish-load',
              'did-frame-finish-load',
              'did-navigate-in-page',
              'will-navigate',
              'did-start-loading',
              'did-stop-loading',
              'did-frame-finish-load',
              'dom-ready'
            ].map((name) => once(w.webContents, name))
          );
          w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'sandbox.html'), {
            search: 'webcontents-events'
          });
          await done;
        });
      });

      it('validates process APIs access in sandboxed renderer', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload,
            contextIsolation: false
          }
        });
        w.webContents.once('preload-error', (event, preloadPath, error) => {
          throw error;
        });
        process.env.sandboxmain = 'foo';
        defer(() => {
          delete process.env.sandboxmain;
        });
        w.loadFile(path.join(fixtures, 'api', 'preload.html'));
        const [, test] = await once(ipcMain, 'answer');
        expect(test.hasCrash, 'has crash').toBe(true);
        expect(test.hasHang, 'has hang').toBe(true);
        expect(test.heapStatistics).toBeTypeOf('object');
        expect(test.blinkMemoryInfo).toBeTypeOf('object');
        expect(test.processMemoryInfo).toBeTypeOf('object');
        expect(test.systemVersion).toBeTypeOf('string');
        expect(test.cpuUsage).toBeTypeOf('object');
        expect(test.uptime).toBeTypeOf('number');
        expect(test.arch).toBe(process.arch);
        expect(test.platform).toBe(process.platform);
        expect(test.env).toEqual(process.env);
        expect(test.execPath).toBe(process.helperExecPath);
        expect(test.sandboxed, 'sandboxed').toBe(true);
        expect(test.contextIsolated, 'contextIsolated').toBe(false);
        expect(test.type).toBe('renderer');
        expect(test.version).toBe(process.version);
        expect(test.versions).toEqual(process.versions);
        expect(test.contextId).toBeTypeOf('string');
        expect(test.requirableNodeModules).toEqual([]);
        expect(test.typeofBuffer).toBe('undefined');
        expect(test.typeofSetImmediate).toBe('undefined');
        expect(test.typeofClearImmediate).toBe('undefined');
        expect(test.typeofGlobal).toBe('object');

        if (process.platform === 'linux' && test.osSandbox) {
          expect(test.creationTime, 'creation time').toBeNull();
          expect(test.systemMemoryInfo, 'system memory info').toBeNull();
        } else {
          expect(test.creationTime).toBeTypeOf('number');
          expect(test.systemMemoryInfo).toBeTypeOf('object');
        }
      });

      it('webview in sandbox renderer', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            preload,
            webviewTag: true,
            contextIsolation: false
          }
        });
        const didAttachWebview = once(w.webContents, 'did-attach-webview') as Promise<[any, WebContents]>;
        const webviewDomReady = once(ipcMain, 'webview-dom-ready');
        w.loadFile(path.join(fixtures, 'pages', 'webview-did-attach-event.html'));

        const [, webContents] = await didAttachWebview;
        const [, id] = await webviewDomReady;
        expect(webContents.id).toBe(id);
      });
    });

    describe('child windows', () => {
      let w: BrowserWindow;

      beforeEach(() => {
        w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegration: true,
            // tests relies on preloads in opened windows
            nodeIntegrationInSubFrames: true,
            contextIsolation: false
          }
        });
        // Cross-scripting the popup requires it to share the (unsandboxed)
        // opener's process, so opt the child out of the default sandbox.
        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: { sandbox: false } }
        }));
      });

      it('opens window of about:blank with cross-scripting enabled', async () => {
        const answer = once(ipcMain, 'answer');
        w.loadFile(path.join(fixtures, 'api', 'native-window-open-blank.html'));
        const [, content] = await answer;
        expect(content).toBe('Hello');
      });
      it('opens window of same domain with cross-scripting enabled', async () => {
        const answer = once(ipcMain, 'answer');
        w.loadFile(path.join(fixtures, 'api', 'native-window-open-file.html'));
        const [, content] = await answer;
        expect(content).toBe('Hello');
      });
      it('blocks accessing cross-origin frames', async () => {
        const answer = once(ipcMain, 'answer');
        w.loadFile(path.join(fixtures, 'api', 'native-window-open-cross-origin.html'));
        const [, content] = await answer;
        expect(content).toBe(
          "Failed to read a named property 'toString' from 'Location': Blocked a frame with origin \"file://\" from accessing a cross-origin frame."
        );
      });
      it('opens window from <iframe> tags', async () => {
        const answer = once(ipcMain, 'answer');
        w.loadFile(path.join(fixtures, 'api', 'native-window-open-iframe.html'));
        const [, content] = await answer;
        expect(content).toBe('Hello');
      });
      it('opens window with cross-scripting enabled from isolated context', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            preload: path.join(fixtures, 'api', 'native-window-open-isolated-preload.js')
          }
        });
        w.loadFile(path.join(fixtures, 'api', 'native-window-open-isolated.html'));
        const [, content] = await once(ipcMain, 'answer');
        expect(content).toBe('Hello');
      });
      ifit(!process.env.ELECTRON_SKIP_NATIVE_MODULE_TESTS)('loads native addons correctly after reload', async () => {
        w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'native-window-open-native-addon.html'));
        {
          const [, content] = await once(ipcMain, 'answer');
          expect(content).toBe('function');
        }
        w.reload();
        {
          const [, content] = await once(ipcMain, 'answer');
          expect(content).toBe('function');
        }
      });
      it('<webview> works in a scriptable popup', async () => {
        const preload = path.join(fixtures, 'api', 'new-window-webview-preload.js');

        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegrationInSubFrames: true,
            webviewTag: true,
            contextIsolation: false,
            preload
          }
        });
        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: {
            show: false,
            webPreferences: {
              contextIsolation: false,
              webviewTag: true,
              nodeIntegrationInSubFrames: true,
              preload
            }
          }
        }));

        const webviewLoaded = once(ipcMain, 'webview-loaded');
        w.loadFile(path.join(fixtures, 'api', 'new-window-webview.html'));
        await webviewLoaded;
      });
      it('should open windows with the options configured via setWindowOpenHandler handlers', async () => {
        const preloadPath = path.join(mainFixtures, 'api', 'new-window-preload.js');
        w.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: {
            webPreferences: {
              preload: preloadPath,
              contextIsolation: false
            }
          }
        }));
        w.loadFile(path.join(fixtures, 'api', 'new-window.html'));
        const [[, childWebContents]] = await Promise.all([
          once(app, 'web-contents-created') as Promise<[any, WebContents]>,
          once(ipcMain, 'answer')
        ]);
        const webPreferences = childWebContents.getLastWebPreferences();
        expect(webPreferences!.contextIsolation).toBe(false);
      });

      describe('window.location', () => {
        const protocols = [
          ['foo', path.join(fixtures, 'api', 'window-open-location-change.html')],
          ['bar', path.join(fixtures, 'api', 'window-open-location-final.html')]
        ];
        beforeEach(() => {
          for (const [scheme, path] of protocols) {
            protocol.registerBufferProtocol(scheme, (request, callback) => {
              callback({
                mimeType: 'text/html',
                data: fs.readFileSync(path)
              });
            });
          }
        });
        afterEach(() => {
          for (const [scheme] of protocols) {
            protocol.unregisterProtocol(scheme);
          }
        });
        it('retains the original web preferences when window.location is changed to a new origin', async () => {
          const w = new BrowserWindow({
            show: false,
            webPreferences: {
              // test relies on preloads in opened window
              nodeIntegrationInSubFrames: true,
              contextIsolation: false
            }
          });

          w.webContents.setWindowOpenHandler(() => ({
            action: 'allow',
            overrideBrowserWindowOptions: {
              webPreferences: {
                preload: path.join(mainFixtures, 'api', 'window-open-preload.js'),
                contextIsolation: false,
                nodeIntegrationInSubFrames: true
              }
            }
          }));

          w.loadFile(path.join(fixtures, 'api', 'window-open-location-open.html'));
          const [, { nodeIntegration, typeofProcess }] = await once(ipcMain, 'answer');
          expect(nodeIntegration).toBe(false);
          expect(typeofProcess).toEqual('undefined');
        });

        it('window.opener is not null when window.location is changed to a new origin', async () => {
          const w = new BrowserWindow({
            show: false,
            webPreferences: {
              // test relies on preloads in opened window
              nodeIntegrationInSubFrames: true
            }
          });

          w.webContents.setWindowOpenHandler(() => ({
            action: 'allow',
            overrideBrowserWindowOptions: {
              webPreferences: {
                preload: path.join(mainFixtures, 'api', 'window-open-preload.js')
              }
            }
          }));
          w.loadFile(path.join(fixtures, 'api', 'window-open-location-open.html'));
          const [, { windowOpenerIsNull }] = await once(ipcMain, 'answer');
          expect(windowOpenerIsNull, 'window.opener is null').toBe(false);
        });
      });
    });

    describe('"disableHtmlFullscreenWindowResize" option', () => {
      it('prevents window from resizing when set', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            disableHtmlFullscreenWindowResize: true
          }
        });
        await w.loadURL('about:blank');
        const size = w.getSize();
        const enterHtmlFullScreen = once(w.webContents, 'enter-html-full-screen');
        await w.webContents.executeJavaScript('document.body.webkitRequestFullscreen()', true);
        await enterHtmlFullScreen;
        expect(w.getSize()).toEqual(size);
      });
    });

    describe('"defaultFontFamily" option', () => {
      it('can change the standard font family', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            defaultFontFamily: {
              standard: 'Impact'
            }
          }
        });
        await w.loadFile(path.join(fixtures, 'pages', 'content.html'));
        const fontFamily = await w.webContents.executeJavaScript(
          "window.getComputedStyle(document.getElementsByTagName('p')[0])['font-family']",
          true
        );
        expect(fontFamily).toBe('Impact');
      });
    });
  });

  describe('beforeunload handler', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true } });
    });
    afterEach(closeAllWindows);

    it('returning undefined would not prevent close', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-undefined.html'));
      const wait = once(w, 'closed');
      w.close();
      await wait;
    });

    it('returning false would prevent close', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-false.html'));
      w.close();
      const [, proceed] = await once(w.webContents, '-before-unload-fired');
      expect(proceed).toBe(false);
    });

    it('returning empty string would prevent close', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-empty-string.html'));
      w.close();
      const [, proceed] = await once(w.webContents, '-before-unload-fired');
      expect(proceed).toBe(false);
    });

    it('emits for each close attempt', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-false-prevent3.html'));

      const destroyListener = () => {
        expect.fail('Close was not prevented');
      };
      w.webContents.once('destroyed', destroyListener);

      const installed = once(w.webContents, 'console-message');
      await w.webContents.executeJavaScript('installBeforeUnload(2)', true);
      // The renderer needs to report the status of beforeunload handler
      // back to main process, so wait for next console message, which means
      // the SuddenTerminationStatus message have been flushed.
      await installed;
      w.close();
      await once(w.webContents, '-before-unload-fired');
      w.close();
      await once(w.webContents, '-before-unload-fired');

      w.webContents.removeListener('destroyed', destroyListener);
      const wait = once(w, 'closed');
      w.close();
      await wait;
    });

    it('emits for each reload attempt', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-false-prevent3.html'));

      const navigationListener = () => {
        expect.fail('Reload was not prevented');
      };
      w.webContents.once('did-start-navigation', navigationListener);

      const installed = once(w.webContents, 'console-message');
      await w.webContents.executeJavaScript('installBeforeUnload(2)', true);
      // The renderer needs to report the status of beforeunload handler
      // back to main process, so wait for next console message, which means
      // the SuddenTerminationStatus message have been flushed.
      await installed;
      w.reload();
      // Chromium does not emit '-before-unload-fired' on WebContents for
      // navigations, so we have to use other ways to know if beforeunload
      // is fired.
      await emittedUntil(w.webContents, 'console-message', isBeforeUnload);
      w.reload();
      await emittedUntil(w.webContents, 'console-message', isBeforeUnload);

      w.webContents.removeListener('did-start-navigation', navigationListener);
      w.reload();
      await once(w.webContents, 'did-finish-load');
    });

    it('emits for each navigation attempt', async () => {
      await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'api', 'beforeunload-false-prevent3.html'));

      const navigationListener = () => {
        expect.fail('Reload was not prevented');
      };
      w.webContents.once('did-start-navigation', navigationListener);

      const installed = once(w.webContents, 'console-message');
      await w.webContents.executeJavaScript('installBeforeUnload(2)', true);
      // The renderer needs to report the status of beforeunload handler
      // back to main process, so wait for next console message, which means
      // the SuddenTerminationStatus message have been flushed.
      await installed;
      w.loadURL('about:blank').catch(() => {});
      // Chromium does not emit '-before-unload-fired' on WebContents for
      // navigations, so we have to use other ways to know if beforeunload
      // is fired.
      await emittedUntil(w.webContents, 'console-message', isBeforeUnload);
      w.loadURL('about:blank').catch(() => {});
      await emittedUntil(w.webContents, 'console-message', isBeforeUnload);

      w.webContents.removeListener('did-start-navigation', navigationListener);
      await w.loadURL('about:blank');
    });
  });

  // TODO(codebytere): figure out how to make these pass in CI on Windows.
  // Serial because on macOS a window that another spec file's window covers is occluded,
  // and Chromium then reports the page as hidden.
  ifdescribe(process.platform !== 'win32')('document.visibilityState/hidden', { tags: ['serial'] }, () => {
    afterEach(closeAllWindows);

    it('visibilityState is initially visible despite window being hidden', async () => {
      const w = new BrowserWindow({
        show: false,
        width: 100,
        height: 100,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      let readyToShow = false;
      w.once('ready-to-show', () => {
        readyToShow = true;
      });

      w.loadFile(path.join(fixtures, 'pages', 'visibilitychange.html'));

      const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');

      expect(readyToShow, 'ready to show').toBe(false);
      expect(visibilityState).toBe('visible');
      expect(hidden, 'hidden').toBe(false);
    });

    it('visibilityState changes when window is hidden', async () => {
      const w = new BrowserWindow({
        width: 100,
        height: 100,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      w.loadFile(path.join(fixtures, 'pages', 'visibilitychange.html'));

      {
        const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');
        expect(visibilityState).toBe('visible');
        expect(hidden, 'hidden').toBe(false);
      }

      w.hide();

      {
        const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');
        expect(visibilityState).toBe('hidden');
        expect(hidden, 'hidden').toBe(true);
      }
    });

    it('visibilityState changes when window is shown', async () => {
      const w = new BrowserWindow({
        width: 100,
        height: 100,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      w.loadFile(path.join(fixtures, 'pages', 'visibilitychange.html'));
      if (process.platform === 'darwin') {
        // See https://github.com/electron/electron/issues/8664
        await once(w, 'show');
      }
      w.hide();
      w.show();
      const [, visibilityState] = await once(w.webContents.ipc, 'pong');
      expect(visibilityState).toBe('visible');
    });

    it('visibilityState changes when window is shown inactive', async () => {
      const w = new BrowserWindow({
        width: 100,
        height: 100,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'visibilitychange.html'));
      if (process.platform === 'darwin') {
        // See https://github.com/electron/electron/issues/8664
        await once(w, 'show');
      }
      w.hide();
      w.showInactive();
      const [, visibilityState] = await once(w.webContents.ipc, 'pong');
      expect(visibilityState).toBe('visible');
    });

    ifit(process.platform === 'darwin')('visibilityState changes when window is minimized', async () => {
      const w = new BrowserWindow({
        width: 100,
        height: 100,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'visibilitychange.html'));

      {
        const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');
        expect(visibilityState).toBe('visible');
        expect(hidden, 'hidden').toBe(false);
      }

      w.minimize();

      {
        const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');
        expect(visibilityState).toBe('hidden');
        expect(hidden, 'hidden').toBe(true);
      }
    });

    it('visibilityState remains visible if backgroundThrottling is disabled', async () => {
      const w = new BrowserWindow({
        show: false,
        width: 100,
        height: 100,
        webPreferences: {
          backgroundThrottling: false,
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      w.loadFile(path.join(fixtures, 'pages', 'visibilitychange.html'));

      {
        const [, visibilityState, hidden] = await once(w.webContents.ipc, 'pong');
        expect(visibilityState).toBe('visible');
        expect(hidden, 'hidden').toBe(false);
      }

      w.webContents.ipc.once('pong', (event, visibilityState, hidden) => {
        throw new Error(`Unexpected visibility change event. visibilityState: ${visibilityState} hidden: ${hidden}`);
      });
      try {
        const shown1 = once(w, 'show');
        w.show();
        await shown1;
        const hidden = once(w, 'hide');
        w.hide();
        await hidden;
        const shown2 = once(w, 'show');
        w.show();
        await shown2;
      } finally {
        w.webContents.ipc.removeAllListeners('pong');
      }
    });
  });

  ifdescribe(process.platform !== 'linux')('max/minimize events', () => {
    afterEach(closeAllWindows);
    it('emits an event when window is maximized', async () => {
      const w = new BrowserWindow({ show: false });
      const maximize = once(w, 'maximize');
      w.show();
      w.maximize();
      await maximize;
    });

    it('emits an event when a transparent window is maximized', async () => {
      const w = new BrowserWindow({
        show: false,
        frame: false,
        transparent: true
      });

      const maximize = once(w, 'maximize');
      w.show();
      w.maximize();
      await maximize;
    });

    it('emits only one event when frameless window is maximized', () => {
      const w = new BrowserWindow({ show: false, frame: false });
      let emitted = 0;
      w.on('maximize', () => emitted++);
      w.show();
      w.maximize();
      expect(emitted).toBe(1);
    });

    it('emits an event when window is unmaximized', async () => {
      const w = new BrowserWindow({ show: false });
      const unmaximize = once(w, 'unmaximize');
      w.show();
      w.maximize();
      w.unmaximize();
      await unmaximize;
    });

    it('emits an event when a transparent window is unmaximized', async () => {
      const w = new BrowserWindow({
        show: false,
        frame: false,
        transparent: true
      });

      const maximize = once(w, 'maximize');
      const unmaximize = once(w, 'unmaximize');
      w.show();
      w.maximize();
      await maximize;
      w.unmaximize();
      await unmaximize;
    });

    it('emits an event when window is minimized', async () => {
      const w = new BrowserWindow({ show: false });
      const minimize = once(w, 'minimize');
      w.show();
      w.minimize();
      await minimize;
    });
  });

  describe('beginFrameSubscription method', () => {
    it('does not crash when callback returns nothing', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadFile(path.join(fixtures, 'api', 'frame-subscriber.html'));
      await showWindowForWayland(w);

      await new Promise<void>((resolve) => {
        let called = false;
        w.webContents.beginFrameSubscription(function () {
          // This callback might be called twice.
          if (called) return;
          called = true;

          // Pending endFrameSubscription to next tick can reliably reproduce
          // a crash which happens when nothing is returned in the callback.
          setTimeout().then(() => {
            w.webContents.endFrameSubscription();
            resolve();
          });
        });
      });
    });

    it('subscribes to frame updates', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadFile(path.join(fixtures, 'api', 'frame-subscriber.html'));
      await showWindowForWayland(w);

      const data = await new Promise<Electron.NativeImage>((resolve) => {
        let called = false;
        w.webContents.beginFrameSubscription(function (frame) {
          // This callback might be called twice.
          if (called) return;
          called = true;
          w.webContents.endFrameSubscription();
          resolve(frame);
        });
      });
      expect(data.constructor.name).toBe('NativeImage');
      expect(data.isEmpty(), 'data is empty').toBe(false);
    });

    it('subscribes to frame updates (only dirty rectangle)', async () => {
      const w = new BrowserWindow({ show: false });
      const [contentWidth, contentHeight] = w.getContentSize();
      await w.loadFile(path.join(fixtures, 'api', 'frame-subscriber.html'));
      await showWindowForWayland(w);

      const { image, rect } = await new Promise<{ image: Electron.NativeImage; rect: Electron.Rectangle }>(
        (resolve) => {
          let called = false;
          let gotInitialFullSizeFrame = false;
          w.webContents.beginFrameSubscription(true, (image, rect) => {
            if (image.isEmpty()) {
              // Chromium sometimes sends a 0x0 frame at the beginning of the
              // page load.
              return;
            }
            if (rect.height === contentHeight && rect.width === contentWidth && !gotInitialFullSizeFrame) {
              // The initial frame is full-size, but we're looking for a call
              // with just the dirty-rect. The next frame should be a smaller
              // rect.
              gotInitialFullSizeFrame = true;
              return;
            }
            // This callback might be called twice.
            if (called) return;
            // We asked for just the dirty rectangle, so we expect to receive a
            // rect smaller than the full size.
            // TODO(jeremy): this is failing on windows currently; investigate.
            // assert(rect.width < contentWidth || rect.height < contentHeight)
            called = true;
            w.webContents.endFrameSubscription();
            resolve({ image, rect });
          });
        }
      );

      const expectedSize = rect.width * rect.height * 4;
      expect(image.toBitmap()).toBeInstanceOf(Buffer);
      expect(image.toBitmap()).toHaveLength(expectedSize);
    });

    it('throws error when subscriber is not well defined', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        w.webContents.beginFrameSubscription(true, true as any);
        // TODO(zcbenz): gin is weak at guessing parameter types, we should
        // upstream native_mate's implementation to gin.
      }).toThrow('Error processing argument at index 1, conversion failure from ');
    });
  });

  describe('savePage method', () => {
    const savePageDir = path.join(fixtures, 'save_page');
    const savePageHtmlPath = path.join(savePageDir, 'save_page.html');
    const savePageJsPath = path.join(savePageDir, 'save_page_files', 'test.js');
    const savePageCssPath = path.join(savePageDir, 'save_page_files', 'test.css');

    afterEach(async () => {
      await closeAllWindows();

      try {
        fs.unlinkSync(savePageCssPath);
        fs.unlinkSync(savePageJsPath);
        fs.unlinkSync(savePageHtmlPath);
        fs.rmdirSync(path.join(savePageDir, 'save_page_files'));
        fs.rmdirSync(savePageDir);
      } catch {}
    });

    it('should throw when passing relative paths', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadFile(path.join(fixtures, 'pages', 'save_page', 'index.html'));

      await expect(w.webContents.savePage('save_page.html', 'HTMLComplete')).rejects.toThrow('Path must be absolute');

      await expect(w.webContents.savePage('save_page.html', 'HTMLOnly')).rejects.toThrow('Path must be absolute');

      await expect(w.webContents.savePage('save_page.html', 'MHTML')).rejects.toThrow('Path must be absolute');
    });

    it('should save page to disk with HTMLOnly', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadFile(path.join(fixtures, 'pages', 'save_page', 'index.html'));
      await w.webContents.savePage(savePageHtmlPath, 'HTMLOnly');

      expect(fs.existsSync(savePageHtmlPath), 'html path').toBe(true);
      expect(fs.existsSync(savePageJsPath), 'js path').toBe(false);
      expect(fs.existsSync(savePageCssPath), 'css path').toBe(false);
    });

    it('should save page to disk with MHTML', async () => {
      /* Use temp directory for saving MHTML file since the write handle
       * gets passed to untrusted process and chromium will deny exec access to
       * the path. To perform this task, chromium requires that the path is one
       * of the browser controlled paths, refs https://chromium-review.googlesource.com/c/chromium/src/+/3774416
       */
      const tmpDir = await fs.promises.mkdtemp(path.resolve(os.tmpdir(), 'electron-mhtml-save-'));
      const savePageMHTMLPath = path.join(tmpDir, 'save_page.mhtml');
      const w = new BrowserWindow({ show: false });
      await w.loadFile(path.join(fixtures, 'pages', 'save_page', 'index.html'));
      await w.webContents.savePage(savePageMHTMLPath, 'MHTML');

      expect(fs.existsSync(savePageMHTMLPath), 'mhtml path').toBe(true);
      expect(fs.existsSync(savePageJsPath), 'js path').toBe(false);
      expect(fs.existsSync(savePageCssPath), 'css path').toBe(false);
      try {
        await fs.promises.unlink(savePageMHTMLPath);
        await fs.promises.rmdir(tmpDir);
      } catch {}
    });

    it('should save page to disk with HTMLComplete', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadFile(path.join(fixtures, 'pages', 'save_page', 'index.html'));
      await w.webContents.savePage(savePageHtmlPath, 'HTMLComplete');

      expect(fs.existsSync(savePageHtmlPath), 'html path').toBe(true);
      expect(fs.existsSync(savePageJsPath), 'js path').toBe(true);
      expect(fs.existsSync(savePageCssPath), 'css path').toBe(true);
    });
  });

  describe('BrowserWindow options argument is optional', () => {
    afterEach(closeAllWindows);
    it('should create a window with default size (800x600)', () => {
      const w = new BrowserWindow();
      expect(w.getSize()).toEqual([800, 600]);
    });
  });

  describe('BrowserWindow.restore()', () => {
    afterEach(closeAllWindows);
    it('should restore the previous window size', () => {
      const w = new BrowserWindow({
        minWidth: 800,
        width: 800
      });

      const initialSize = w.getSize();
      w.minimize();
      w.restore();
      expectBoundsEqual(w.getSize(), initialSize);
    });

    it('does not crash when restoring hidden minimized window', () => {
      const w = new BrowserWindow({});
      w.minimize();
      w.hide();
      w.show();
    });

    // TODO(zcbenz):
    // This test does not run on Linux CI. See:
    // https://github.com/electron/electron/issues/28699
    ifit(process.platform === 'linux' && !process.env.CI)(
      'should bring a minimized maximized window back to maximized state',
      async () => {
        const w = new BrowserWindow({});
        const maximize = once(w, 'maximize');
        w.maximize();
        await maximize;
        const minimize = once(w, 'minimize');
        w.minimize();
        await minimize;
        expect(w.isMaximized()).toBe(false);
        const restore = once(w, 'restore');
        w.restore();
        await restore;
        expect(w.isMaximized()).toBe(true);
      }
    );

    ifit(process.platform !== 'linux')('should not break fullscreen state', { tags: ['serial'] }, async () => {
      const w = new BrowserWindow({ show: false });
      w.show();

      const enterFS = once(w, 'enter-full-screen');
      w.setFullScreen(true);
      await enterFS;
      expect(w.isFullScreen(), 'not fullscreen').toBe(true);

      w.restore();
      await setTimeout(1000);

      expect(w.isFullScreen(), 'not fullscreen after restore').toBe(true);
      expect(w.isMinimized(), 'should not be minimized').toBe(false);

      // Clean up fullscreen state.
      const leaveFS = once(w, 'leave-full-screen');
      w.setFullScreen(false);
      await leaveFS;
    });
  });

  // TODO(dsanders11): Enable once maximize event works on Linux again on CI
  ifdescribe(process.platform !== 'linux')('BrowserWindow.maximize()', () => {
    afterEach(closeAllWindows);
    it('should show the window if it is not currently shown', async () => {
      const w = new BrowserWindow({ show: false });
      const hidden = once(w, 'hide');
      let shown = once(w, 'show');
      const maximize = once(w, 'maximize');
      expect(w.isVisible(), 'visible').toBe(false);
      w.maximize();
      await maximize;
      await shown;
      expect(w.isMaximized(), 'maximized').toBe(true);
      expect(w.isVisible(), 'visible').toBe(true);
      // Even if the window is already maximized
      w.hide();
      await hidden;
      expect(w.isVisible(), 'visible').toBe(false);
      shown = once(w, 'show');
      w.maximize();
      await shown;
      expect(w.isVisible(), 'visible').toBe(true);
    });
  });

  describe('BrowserWindow.unmaximize()', () => {
    afterEach(closeAllWindows);
    it('should restore the previous window position', () => {
      const w = new BrowserWindow();

      const initialPosition = w.getPosition();
      w.maximize();
      w.unmaximize();
      expectBoundsEqual(w.getPosition(), initialPosition);
    });

    // TODO(dsanders11): Enable once minimize event works on Linux again.
    //                   See https://github.com/electron/electron/issues/28699
    ifit(process.platform !== 'linux')('should not restore a minimized window', async () => {
      const w = new BrowserWindow();
      const minimize = once(w, 'minimize');
      w.minimize();
      await minimize;
      w.unmaximize();
      await setTimeout(1000);
      expect(w.isMinimized()).toBe(true);
    });

    it('should not change the size or position of a normal window', async () => {
      const w = new BrowserWindow();

      const initialSize = w.getSize();
      const initialPosition = w.getPosition();
      w.unmaximize();
      await setTimeout(1000);
      expectBoundsEqual(w.getSize(), initialSize);
      expectBoundsEqual(w.getPosition(), initialPosition);
    });

    ifit(process.platform === 'darwin')(
      'should not change size or position of a window which is functionally maximized',
      async () => {
        const { workArea } = screen.getPrimaryDisplay();

        const bounds = {
          x: workArea.x,
          y: workArea.y,
          width: workArea.width,
          height: workArea.height
        };

        const w = new BrowserWindow(bounds);
        w.unmaximize();
        await setTimeout(1000);
        expectBoundsEqual(w.getBounds(), bounds);
      }
    );
  });

  describe('setFullScreen(false)', () => {
    afterEach(closeAllWindows);

    // only applicable to windows: https://github.com/electron/electron/issues/6036
    ifdescribe(process.platform === 'win32')('on windows', { tags: ['serial'] }, () => {
      it('should restore a normal visible window from a fullscreen startup state', async () => {
        const w = new BrowserWindow({ show: false });
        await w.loadURL('about:blank');
        const shown = once(w, 'show');
        // start fullscreen and hidden
        w.setFullScreen(true);
        w.show();
        await shown;
        const leftFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leftFullScreen;
        expect(w.isVisible(), 'visible').toBe(true);
        expect(w.isFullScreen(), 'fullscreen').toBe(false);
      });
      it('should keep window hidden if already in hidden state', async () => {
        const w = new BrowserWindow({ show: false });
        await w.loadURL('about:blank');
        const leftFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leftFullScreen;
        expect(w.isVisible(), 'visible').toBe(false);
        expect(w.isFullScreen(), 'fullscreen').toBe(false);
      });
    });

    ifdescribe(process.platform === 'darwin')(
      'BrowserWindow.setFullScreen(false) when HTML fullscreen',
      { tags: ['serial'] },
      () => {
        it('exits HTML fullscreen when window leaves fullscreen', async () => {
          const w = new BrowserWindow();
          await w.loadURL('about:blank');
          await w.webContents.executeJavaScript('document.body.webkitRequestFullscreen()', true);
          await once(w, 'enter-full-screen');
          // Wait a tick for the full-screen state to 'stick'
          await setTimeout();
          w.setFullScreen(false);
          await once(w, 'leave-html-full-screen');
        });
      }
    );
  });

  describe('parent window', () => {
    afterEach(closeAllWindows);

    ifit(process.platform === 'darwin')('sheet-begin event emits when window opens a sheet', async () => {
      const w = new BrowserWindow();
      const sheetBegin = once(w, 'sheet-begin');
      // oxlint-disable-next-line no-new
      new BrowserWindow({
        modal: true,
        parent: w
      });
      await sheetBegin;
    });

    ifit(process.platform === 'darwin')('sheet-end event emits when window has closed a sheet', async () => {
      const w = new BrowserWindow();
      const sheet = new BrowserWindow({
        modal: true,
        parent: w
      });
      const sheetEnd = once(w, 'sheet-end');
      sheet.close();
      await sheetEnd;
    });

    describe('parent option', () => {
      it('sets parent window', () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false, parent: w });
        expect(c.getParentWindow()).toBe(w);
      });

      it('adds window to child windows of parent', () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false, parent: w });
        expect(w.getChildWindows()).toEqual([c]);
      });

      it('removes from child windows of parent when window is closed', async () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false, parent: w });
        const closed = once(c, 'closed');
        c.close();
        await closed;
        // The child window list is not immediately cleared, so wait a tick until it's ready.
        await setTimeout();
        expect(w.getChildWindows().length).toBe(0);
      });

      it('can handle child window close and reparent multiple times', async () => {
        const w = new BrowserWindow({ show: false });
        let c: BrowserWindow | null;

        for (let i = 0; i < 5; i++) {
          c = new BrowserWindow({ show: false, parent: w });
          const closed = once(c, 'closed');
          c.close();
          await closed;
        }

        await setTimeout();
        expect(w.getChildWindows().length).toBe(0);
      });

      it('can handle parent window close with focus or blur events', () =>
        new Promise<void>((resolve) => {
          const w = new BrowserWindow({ show: false });
          const c = new BrowserWindow({ show: false, parent: w });

          c.on('closed', () => {
            w.focus();
            resolve();
          });

          w.close();
        }));

      ifit(process.platform === 'darwin')(
        'only shows the intended window when a child with siblings is shown',
        async () => {
          const w = new BrowserWindow({ show: false });
          const childOne = new BrowserWindow({ show: false, parent: w });
          const childTwo = new BrowserWindow({ show: false, parent: w });

          const parentShown = once(w, 'show');
          w.show();
          await parentShown;

          expect(childOne.isVisible(), 'childOne is visible').toBe(false);
          expect(childTwo.isVisible(), 'childTwo is visible').toBe(false);

          const childOneShown = once(childOne, 'show');
          childOne.show();
          await childOneShown;

          expect(childOne.isVisible(), 'childOne is not visible').toBe(true);
          expect(childTwo.isVisible(), 'childTwo is visible').toBe(false);
        }
      );

      ifit(process.platform === 'darwin')(
        'child matches parent visibility when parent visibility changes',
        async () => {
          const w = new BrowserWindow({ show: false });
          const c = new BrowserWindow({ show: false, parent: w });

          const wShow = once(w, 'show');
          const cShow = once(c, 'show');

          w.show();
          c.show();

          await Promise.all([wShow, cShow]);

          const minimized = once(w, 'minimize');
          w.minimize();
          await minimized;

          expect(w.isVisible(), 'parent is visible').toBe(false);
          expect(c.isVisible(), 'child is visible').toBe(false);

          const restored = once(w, 'restore');
          w.restore();
          await restored;

          expect(w.isVisible(), 'parent is visible').toBe(true);
          expect(c.isVisible(), 'child is visible').toBe(true);
        }
      );

      ifit(process.platform === 'darwin')('parent matches child visibility when child visibility changes', async () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false, parent: w });

        const wShow = once(w, 'show');
        const cShow = once(c, 'show');

        w.show();
        c.show();

        await Promise.all([wShow, cShow]);

        const minimized = once(c, 'minimize');
        c.minimize();
        await minimized;

        expect(c.isVisible(), 'child is visible').toBe(false);

        const restored = once(c, 'restore');
        c.restore();
        await restored;

        expect(w.isVisible(), 'parent is visible').toBe(true);
        expect(c.isVisible(), 'child is visible').toBe(true);
      });

      it('closes a grandchild window when a middle child window is destroyed', async () => {
        const w = new BrowserWindow();

        await w.loadFile(path.join(fixtures, 'pages', 'base-page.html'));
        const created = once(w.webContents, 'did-create-window') as Promise<[BrowserWindow]>;
        await w.webContents.executeJavaScript('window.open(""); null');

        const [window] = await created;
        const childWindow = new BrowserWindow({ parent: window });

        await setTimeout();

        const closed = once(childWindow, 'closed');
        window.close();
        await closed;

        expect(() => {
          BrowserWindow.getFocusedWindow();
        }).not.toThrow();
      });

      it('should not affect the show option', () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false, parent: w });
        expect(c.isVisible(), 'child is visible').toBe(false);
        expect(c.getParentWindow()!.isVisible(), 'parent is visible').toBe(false);
      });
    });

    describe('win.setParentWindow(parent)', () => {
      it('sets parent window', () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false });
        expect(w.getParentWindow(), 'w.parent').toBeNull();
        expect(c.getParentWindow(), 'c.parent').toBeNull();
        c.setParentWindow(w);
        expect(c.getParentWindow()).toBe(w);
        c.setParentWindow(null);
        expect(c.getParentWindow(), 'c.parent').toBeNull();
      });

      it('adds window to child windows of parent', () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false });
        expect(w.getChildWindows()).toEqual([]);
        c.setParentWindow(w);
        expect(w.getChildWindows()).toEqual([c]);
        c.setParentWindow(null);
        expect(w.getChildWindows()).toEqual([]);
      });

      it('removes from child windows of parent when window is closed', async () => {
        const w = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false });
        const closed = once(c, 'closed');
        c.setParentWindow(w);
        c.close();
        await closed;
        // The child window list is not immediately cleared, so wait a tick until it's ready.
        await setTimeout();
        expect(w.getChildWindows().length).toBe(0);
      });

      ifit(process.platform === 'darwin')('can reparent when the first parent is destroyed', async () => {
        const w1 = new BrowserWindow({ show: false });
        const w2 = new BrowserWindow({ show: false });
        const c = new BrowserWindow({ show: false });

        c.setParentWindow(w1);
        expect(w1.getChildWindows().length).toBe(1);

        const closed = once(w1, 'closed');
        w1.destroy();
        await closed;

        c.setParentWindow(w2);
        await setTimeout();

        const children = w2.getChildWindows();
        expect(children[0]).toBe(c);
      });
    });

    describe('modal option', () => {
      it('does not freeze or crash', async () => {
        const parentWindow = new BrowserWindow();

        const createTwo = async () => {
          const two = new BrowserWindow({
            width: 300,
            height: 200,
            parent: parentWindow,
            modal: true,
            show: false
          });

          const twoShown = once(two, 'show');
          two.show();
          await twoShown;
          setTimeout(500).then(() => two.close());

          await once(two, 'closed');
        };

        const one = new BrowserWindow({
          width: 600,
          height: 400,
          parent: parentWindow,
          modal: true,
          show: false
        });

        const oneShown = once(one, 'show');
        one.show();
        await oneShown;
        setTimeout(500).then(() => one.destroy());

        await once(one, 'closed');
        await createTwo();
      });

      it('does not crash when the parent is destroyed before the modal child', async () => {
        const parent = new BrowserWindow({ show: false });
        const child = new BrowserWindow({ parent, modal: true, show: false });
        parent.destroy();
        await setTimeout(300);
        // On Windows the child is owned by the parent HWND and is destroyed
        // with it; elsewhere it survives and must not touch the freed parent.
        if (!child.isDestroyed()) {
          child.hide();
          child.show();
          child.hide();
          child.destroy();
        }
      });

      ifdescribe(process.platform !== 'darwin')('disabling parent windows', () => {
        it('can disable and enable a window', () => {
          const w = new BrowserWindow({ show: false });
          w.setEnabled(false);
          expect(w.isEnabled(), 'w.isEnabled()').toBe(false);
          w.setEnabled(true);
          expect(w.isEnabled(), '!w.isEnabled()').toBe(true);
        });

        it('disables parent window', () => {
          const w = new BrowserWindow({ show: false });
          const c = new BrowserWindow({ show: false, parent: w, modal: true });
          expect(w.isEnabled(), 'w.isEnabled').toBe(true);
          c.show();
          expect(w.isEnabled(), 'w.isEnabled').toBe(false);
        });

        it('re-enables an enabled parent window when closed', async () => {
          const w = new BrowserWindow({ show: false });
          const c = new BrowserWindow({ show: false, parent: w, modal: true });
          const closed = once(c, 'closed');
          c.show();
          c.close();
          await closed;
          expect(w.isEnabled(), 'w.isEnabled').toBe(true);
        });

        it('does not re-enable a disabled parent window when closed', async () => {
          const w = new BrowserWindow({ show: false });
          const c = new BrowserWindow({ show: false, parent: w, modal: true });
          const closed = once(c, 'closed');
          w.setEnabled(false);
          c.show();
          c.close();
          await closed;
          expect(w.isEnabled(), 'w.isEnabled').toBe(false);
        });

        it('disables parent window recursively', () => {
          const w = new BrowserWindow({ show: false });
          const c = new BrowserWindow({ show: false, parent: w, modal: true });
          const c2 = new BrowserWindow({ show: false, parent: w, modal: true });
          c.show();
          expect(w.isEnabled(), 'w.isEnabled').toBe(false);
          c2.show();
          expect(w.isEnabled(), 'w.isEnabled').toBe(false);
          c.destroy();
          expect(w.isEnabled(), 'w.isEnabled').toBe(false);
          c2.destroy();
          expect(w.isEnabled(), 'w.isEnabled').toBe(true);
        });
      });
    });
  });

  describe('window states', () => {
    afterEach(closeAllWindows);
    it('does not resize frameless windows when states change', () => {
      const w = new BrowserWindow({
        frame: false,
        width: 300,
        height: 200,
        show: false
      });

      w.minimizable = false;
      w.minimizable = true;
      expect(w.getSize()).toEqual([300, 200]);

      w.resizable = false;
      w.resizable = true;
      expect(w.getSize()).toEqual([300, 200]);

      w.maximizable = false;
      w.maximizable = true;
      expect(w.getSize()).toEqual([300, 200]);

      w.fullScreenable = false;
      w.fullScreenable = true;
      expect(w.getSize()).toEqual([300, 200]);

      w.closable = false;
      w.closable = true;
      expect(w.getSize()).toEqual([300, 200]);
    });

    describe('resizable state', () => {
      describe('with properties', () => {
        it('can be set with resizable constructor option', () => {
          const w = new BrowserWindow({ show: false, resizable: false });
          expect(w.resizable, 'resizable').toBe(false);

          if (process.platform === 'darwin') {
            // A window that cannot be resized cannot be zoomed either, see
            // NativeWindowMac::SetResizable.
            expect(w.maximizable, 'maximizable').toBe(false);
          }
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.resizable, 'resizable').toBe(true);
          w.resizable = false;
          expect(w.resizable, 'resizable').toBe(false);
          w.resizable = true;
          expect(w.resizable, 'resizable').toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be set with resizable constructor option', () => {
          const w = new BrowserWindow({ show: false, resizable: false });
          expect(w.isResizable(), 'resizable').toBe(false);

          if (process.platform === 'darwin') {
            expect(w.isMaximizable(), 'maximizable').toBe(false);
          }
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isResizable(), 'resizable').toBe(true);
          w.setResizable(false);
          expect(w.isResizable(), 'resizable').toBe(false);
          w.setResizable(true);
          expect(w.isResizable(), 'resizable').toBe(true);
        });
      });

      it('works for a frameless window', () => {
        const w = new BrowserWindow({ show: false, frame: false });
        expect(w.resizable, 'resizable').toBe(true);

        if (process.platform === 'win32') {
          const w = new BrowserWindow({ show: false, thickFrame: false });
          expect(w.resizable, 'resizable').toBe(false);
        }
      });

      // On Linux there is no "resizable" property of a window.
      ifit(process.platform !== 'linux')('does affect maximizability when disabled and enabled', () => {
        const w = new BrowserWindow({ show: false });
        expect(w.resizable, 'resizable').toBe(true);

        expect(w.maximizable, 'maximizable').toBe(true);
        w.resizable = false;
        expect(w.maximizable, 'not maximizable').toBe(false);
        w.resizable = true;
        expect(w.maximizable, 'maximizable').toBe(true);
      });

      for (const frame of [true, false]) {
        describe(`bounds stability for resizable state changes (frame: ${frame})`, () => {
          it('does not change window size when disabled and enabled', () => {
            const w = new BrowserWindow({
              show: false,
              width: 400,
              height: 300,
              frame
            });

            w.setResizable(false);
            expectBoundsEqual(w.getSize(), [400, 300]);
            w.setResizable(true);
            expectBoundsEqual(w.getSize(), [400, 300]);
          });

          it('does not shrink window after setResizable(false) when bounds are reapplied', () => {
            const w = new BrowserWindow({
              show: false,
              frame,
              width: 400,
              height: 300
            });

            w.setResizable(false);
            const bounds = w.getBounds();
            w.setBounds(bounds);
            expectBoundsEqual(w.getSize(), [400, 300]);
          });

          ifit(process.platform === 'win32')('does not change window bounds when maximized', () => {
            const w = new BrowserWindow({
              show: true,
              frame,
              thickFrame: true
            });
            expect(w.isResizable(), 'resizable').toBe(true);
            w.maximize();
            expect(w.isMaximized(), 'maximized').toBe(true);
            const bounds = w.getBounds();
            w.setResizable(false);
            expectBoundsEqual(w.getBounds(), bounds);
            w.setResizable(true);
            expectBoundsEqual(w.getBounds(), bounds);
          });
        });
      }

      ifit(process.platform === 'win32')('do not change window transparent without frame bounds when maximized', () => {
        const w = new BrowserWindow({
          show: true,
          frame: false,
          thickFrame: true,
          transparent: true
        });
        expect(w.isResizable(), 'resizable').toBe(true);
        w.maximize();
        expect(w.isMaximized(), 'maximized').toBe(true);
        const bounds = w.getBounds();
        w.setResizable(false);
        expectBoundsEqual(w.getBounds(), bounds);
        w.setResizable(true);
        expectBoundsEqual(w.getBounds(), bounds);
      });
    });

    describe('loading main frame state', () => {
      let server: http.Server;
      let serverUrl: string;

      beforeAll(async () => {
        server = http.createServer((request, response) => {
          response.end();
        });
        serverUrl = (await listen(server)).url;
      });

      afterAll(() => {
        server.close();
      });

      it('is true when the main frame is loading', async () => {
        const w = new BrowserWindow({ show: false });

        const didStartLoading = once(w.webContents, 'did-start-loading');
        const loaded = w.webContents.loadURL(serverUrl);
        await didStartLoading;

        expect(w.webContents.isLoadingMainFrame(), 'isLoadingMainFrame').toBe(true);
        await loaded;
      });

      it('is false when only a subframe is loading', async () => {
        const w = new BrowserWindow({ show: false });

        const didStopLoading = once(w.webContents, 'did-stop-loading');
        await Promise.all([w.webContents.loadURL(serverUrl), didStopLoading]);

        expect(w.webContents.isLoadingMainFrame(), 'isLoadingMainFrame').toBe(false);

        const didStartLoading = once(w.webContents, 'did-start-loading');
        const appended = w.webContents.executeJavaScript(`
          var iframe = document.createElement('iframe')
          iframe.src = '${serverUrl}/page2'
          document.body.appendChild(iframe)
          null
        `);
        await didStartLoading;

        expect(w.webContents.isLoadingMainFrame(), 'isLoadingMainFrame').toBe(false);
        await appended;
      });

      it('is true when navigating to pages from the same origin', async () => {
        const w = new BrowserWindow({ show: false });

        const didStopLoading = once(w.webContents, 'did-stop-loading');
        await Promise.all([w.webContents.loadURL(serverUrl), didStopLoading]);

        expect(w.webContents.isLoadingMainFrame(), 'isLoadingMainFrame').toBe(false);

        const didStartLoading = once(w.webContents, 'did-start-loading');
        const loaded = w.webContents.loadURL(`${serverUrl}/page2`);
        await didStartLoading;

        expect(w.webContents.isLoadingMainFrame(), 'isLoadingMainFrame').toBe(true);
        await loaded;
      });
    });

    ifdescribe(process.platform !== 'win32' && !isWayland)('visibleOnAllWorkspaces state', () => {
      describe('with properties', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.visibleOnAllWorkspaces).toBe(false);
          w.visibleOnAllWorkspaces = true;
          expect(w.visibleOnAllWorkspaces).toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isVisibleOnAllWorkspaces()).toBe(false);
          w.setVisibleOnAllWorkspaces(true);
          expect(w.isVisibleOnAllWorkspaces()).toBe(true);
        });
      });
    });

    describe('native window title', () => {
      describe('with properties', () => {
        it('can be set with title constructor option', () => {
          const w = new BrowserWindow({ show: false, title: 'mYtItLe' });
          expect(w.title).toEqual('mYtItLe');
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.title).toEqual('Electron Test Main');
          w.title = 'NEW TITLE';
          expect(w.title).toEqual('NEW TITLE');
        });
      });

      describe('with functions', () => {
        it('can be set with minimizable constructor option', () => {
          const w = new BrowserWindow({ show: false, title: 'mYtItLe' });
          expect(w.getTitle()).toEqual('mYtItLe');
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.getTitle()).toEqual('Electron Test Main');
          w.setTitle('NEW TITLE');
          expect(w.getTitle()).toEqual('NEW TITLE');
        });
      });
    });

    describe('hasShadow state', () => {
      describe('with properties', () => {
        it('returns a boolean on all platforms', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.shadow).toBeTypeOf('boolean');
        });

        // On Windows there's no shadow by default & it can't be changed dynamically.
        it('can be changed with hasShadow option', () => {
          const hasShadow = process.platform !== 'darwin';
          const w = new BrowserWindow({ show: false, hasShadow });
          expect(w.shadow).toBe(hasShadow);
        });

        it('can be changed with setHasShadow method', () => {
          const w = new BrowserWindow({ show: false });
          w.shadow = false;
          expect(w.shadow, 'hasShadow').toBe(false);
          w.shadow = true;
          expect(w.shadow, 'hasShadow').toBe(true);
          w.shadow = false;
          expect(w.shadow, 'hasShadow').toBe(false);
        });
      });

      describe('with functions', () => {
        it('returns a boolean on all platforms', () => {
          const w = new BrowserWindow({ show: false });
          const hasShadow = w.hasShadow();
          expect(hasShadow).toBeTypeOf('boolean');
        });

        // On Windows there's no shadow by default & it can't be changed dynamically.
        it('can be changed with hasShadow option', () => {
          const hasShadow = process.platform !== 'darwin';
          const w = new BrowserWindow({ show: false, hasShadow });
          expect(w.hasShadow()).toBe(hasShadow);
        });

        it('can be changed with setHasShadow method', () => {
          const w = new BrowserWindow({ show: false });
          w.setHasShadow(false);
          expect(w.hasShadow(), 'hasShadow').toBe(false);
          w.setHasShadow(true);
          expect(w.hasShadow(), 'hasShadow').toBe(true);
          w.setHasShadow(false);
          expect(w.hasShadow(), 'hasShadow').toBe(false);
        });
      });
    });
  });

  ifdescribe(process.platform !== 'linux')('window states (excluding Linux)', () => {
    // Not implemented on Linux.
    afterEach(closeAllWindows);

    describe('movable state', () => {
      describe('with properties', () => {
        it('can be set with movable constructor option', () => {
          const w = new BrowserWindow({ show: false, movable: false });
          expect(w.movable, 'movable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.movable, 'movable').toBe(true);
          w.movable = false;
          expect(w.movable, 'movable').toBe(false);
          w.movable = true;
          expect(w.movable, 'movable').toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be set with movable constructor option', () => {
          const w = new BrowserWindow({ show: false, movable: false });
          expect(w.isMovable(), 'movable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isMovable(), 'movable').toBe(true);
          w.setMovable(false);
          expect(w.isMovable(), 'movable').toBe(false);
          w.setMovable(true);
          expect(w.isMovable(), 'movable').toBe(true);
        });
      });
    });

    ifdescribe(process.platform === 'darwin')('documentEdited state', () => {
      describe('with properties', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.documentEdited).toBe(false);
          w.documentEdited = true;
          expect(w.documentEdited).toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isDocumentEdited()).toBe(false);
          w.setDocumentEdited(true);
          expect(w.isDocumentEdited()).toBe(true);
        });
      });
    });

    ifdescribe(process.platform === 'darwin')('representedFilename', () => {
      // AppKit standardizes whatever it is given into an absolute path.
      const filename = path.join(fixtures, 'pages', 'a.html');

      describe('with properties', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.representedFilename).toEqual('');
          w.representedFilename = filename;
          expect(w.representedFilename).toEqual(filename);
        });
      });

      describe('with functions', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.getRepresentedFilename()).toEqual('');
          w.setRepresentedFilename(filename);
          expect(w.getRepresentedFilename()).toEqual(filename);
        });
      });
    });

    describe('minimizable state', () => {
      describe('with properties', () => {
        it('can be set with minimizable constructor option', () => {
          const w = new BrowserWindow({ show: false, minimizable: false });
          expect(w.minimizable, 'minimizable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.minimizable, 'minimizable').toBe(true);
          w.minimizable = false;
          expect(w.minimizable, 'minimizable').toBe(false);
          w.minimizable = true;
          expect(w.minimizable, 'minimizable').toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be set with minimizable constructor option', () => {
          const w = new BrowserWindow({ show: false, minimizable: false });
          expect(w.isMinimizable(), 'movable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isMinimizable(), 'isMinimizable').toBe(true);
          w.setMinimizable(false);
          expect(w.isMinimizable(), 'isMinimizable').toBe(false);
          w.setMinimizable(true);
          expect(w.isMinimizable(), 'isMinimizable').toBe(true);
        });
      });
    });

    // On macOS the zoom button doubles as the full screen button, so
    // isMaximizable() also follows fullScreenable there.
    ifdescribe(process.platform === 'win32')('maximizable state (property)', () => {
      describe('with properties', () => {
        it('can be set with maximizable constructor option', () => {
          const w = new BrowserWindow({ show: false, maximizable: false });
          expect(w.maximizable, 'maximizable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.maximizable, 'maximizable').toBe(true);
          w.maximizable = false;
          expect(w.maximizable, 'maximizable').toBe(false);
          w.maximizable = true;
          expect(w.maximizable, 'maximizable').toBe(true);
        });

        it('is not affected when changing other states', () => {
          const w = new BrowserWindow({ show: false });
          w.maximizable = false;
          expect(w.maximizable, 'maximizable').toBe(false);
          w.minimizable = false;
          expect(w.maximizable, 'maximizable').toBe(false);
          w.closable = false;
          expect(w.maximizable, 'maximizable').toBe(false);

          w.maximizable = true;
          expect(w.maximizable, 'maximizable').toBe(true);
          w.closable = true;
          expect(w.maximizable, 'maximizable').toBe(true);
          w.fullScreenable = false;
          expect(w.maximizable, 'maximizable').toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be set with maximizable constructor option', () => {
          const w = new BrowserWindow({ show: false, maximizable: false });
          expect(w.isMaximizable(), 'isMaximizable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isMaximizable(), 'isMaximizable').toBe(true);
          w.setMaximizable(false);
          expect(w.isMaximizable(), 'isMaximizable').toBe(false);
          w.setMaximizable(true);
          expect(w.isMaximizable(), 'isMaximizable').toBe(true);
        });

        it('is not affected when changing other states', () => {
          const w = new BrowserWindow({ show: false });
          w.setMaximizable(false);
          expect(w.isMaximizable(), 'isMaximizable').toBe(false);
          w.setMinimizable(false);
          expect(w.isMaximizable(), 'isMaximizable').toBe(false);
          w.setClosable(false);
          expect(w.isMaximizable(), 'isMaximizable').toBe(false);

          w.setMaximizable(true);
          expect(w.isMaximizable(), 'isMaximizable').toBe(true);
          w.setClosable(true);
          expect(w.isMaximizable(), 'isMaximizable').toBe(true);
          w.setFullScreenable(false);
          expect(w.isMaximizable(), 'isMaximizable').toBe(true);
        });
      });
    });

    ifdescribe(process.platform === 'win32')('maximizable state', () => {
      describe('with properties', () => {
        it('is reset to its former state', () => {
          const w = new BrowserWindow({ show: false });
          w.maximizable = false;
          w.resizable = false;
          w.resizable = true;
          expect(w.maximizable, 'maximizable').toBe(false);
          w.maximizable = true;
          w.resizable = false;
          w.resizable = true;
          expect(w.maximizable, 'maximizable').toBe(true);
        });
      });

      describe('with functions', () => {
        it('is reset to its former state', () => {
          const w = new BrowserWindow({ show: false });
          w.setMaximizable(false);
          w.setResizable(false);
          w.setResizable(true);
          expect(w.isMaximizable(), 'isMaximizable').toBe(false);
          w.setMaximizable(true);
          w.setResizable(false);
          w.setResizable(true);
          expect(w.isMaximizable(), 'isMaximizable').toBe(true);
        });
      });
    });

    ifdescribe(process.platform !== 'darwin')('menuBarVisible state', () => {
      describe('with properties', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.menuBarVisible).toBe(true);
          w.menuBarVisible = false;
          expect(w.menuBarVisible).toBe(false);
          w.menuBarVisible = true;
          expect(w.menuBarVisible).toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(true);
          w.setMenuBarVisibility(false);
          expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(false);
          w.setMenuBarVisibility(true);
          expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(true);
        });
      });
    });

    ifdescribe(process.platform !== 'darwin')('when fullscreen state is changed', { tags: ['serial'] }, () => {
      it('correctly remembers state prior to fullscreen change', async () => {
        const w = new BrowserWindow({ show: false });

        // This should do nothing.
        w.setFullScreen(false);

        expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(true);
        w.setMenuBarVisibility(false);
        expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(false);

        const enterFS = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        w.setFullScreen(true); // This should do nothing.
        await enterFS;
        expect(w.fullScreen, 'not fullscreen').toBe(true);

        const exitFS = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        w.setFullScreen(false); // This should do nothing.
        await exitFS;
        expect(w.fullScreen, 'not fullscreen').toBe(false);

        expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(false);
      });

      it('correctly remembers state prior to fullscreen change with autoHide', async () => {
        const w = new BrowserWindow({ show: false });
        expect(w.autoHideMenuBar, 'autoHideMenuBar').toBe(false);
        w.autoHideMenuBar = true;
        expect(w.autoHideMenuBar, 'autoHideMenuBar').toBe(true);
        w.setMenuBarVisibility(false);
        expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(false);

        const enterFS = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        w.setFullScreen(true); // This should do nothing.
        await enterFS;
        expect(w.fullScreen, 'not fullscreen').toBe(true);

        const exitFS = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        w.setFullScreen(false); // This should do nothing.
        await exitFS;
        expect(w.fullScreen, 'not fullscreen').toBe(false);

        expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(false);
      });
    });

    ifdescribe(process.platform !== 'darwin')('fullscreen state', { tags: ['serial'] }, () => {
      it('correctly remembers state prior to HTML fullscreen transition', async () => {
        const w = new BrowserWindow();
        await w.loadFile(path.join(fixtures, 'pages', 'a.html'));
        // On the Windows CI hosts a foreign window can cover this one, and
        // Chromium's native occlusion tracker then hides the page. A hidden
        // page doesn't draw, and requestFullscreen() and exitFullscreen() only
        // settle once the page has drawn at the window's new size. Keep it
        // drawing while covered; unlike the constructor option, this also
        // un-hides a hidden page.
        w.webContents.setBackgroundThrottling(false);

        // This should do nothing.
        w.setFullScreen(false);

        expect(w.isMenuBarVisible(), 'isMenuBarVisible').toBe(true);
        expect(w.isFullScreen(), 'is fullscreen').toBe(false);

        for (const menuBarVisible of [true, false]) {
          w.setMenuBarVisibility(menuBarVisible);
          expect(w.isMenuBarVisible(), `isMenuBarVisible before fullscreen (menuBarVisible=${menuBarVisible})`).toBe(
            menuBarVisible
          );

          // Shortly after leaving fullscreen, Chromium refuses requestFullscreen()
          // from an unfocused page, and a foreign window can take focus.
          await focusWebContents(w.webContents);
          const enterFullScreen = once(w, 'enter-full-screen');
          await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
          await enterFullScreen;

          const leaveFullScreen = once(w, 'leave-full-screen');
          await w.webContents.executeJavaScript('document.exitFullscreen()', true);
          await leaveFullScreen;

          expect(w.isFullScreen(), `isFullScreen after exit (menuBarVisible=${menuBarVisible})`).toBe(false);
          expect(
            w.isMenuBarVisible(),
            `isMenuBarVisible after fullscreen exit (menuBarVisible=${menuBarVisible})`
          ).toBe(menuBarVisible);
        }
      });

      for (const frame of [true, false]) {
        it(`fills the display completely with content (frame: ${frame})`, () => {
          const display = screen.getPrimaryDisplay();
          const w = new BrowserWindow({
            show: true,
            frame,
            // TODO(mitchchn): The menubar does not go away immediately
            // on enter-full-screen/show so hide to avoid arbitary timeout.
            autoHideMenuBar: true,
            fullscreen: true
          });
          expectBoundsEqual(w.getBounds(), display.bounds);
          expectBoundsEqual(w.getContentBounds(), display.bounds);
        });
      }
    });

    ifdescribe(process.platform === 'darwin')('fullscreenable state', () => {
      describe('with functions', () => {
        it('can be set with fullscreenable constructor option', () => {
          const w = new BrowserWindow({ show: false, fullscreenable: false });
          expect(w.isFullScreenable(), 'isFullScreenable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isFullScreenable(), 'isFullScreenable').toBe(true);
          w.setFullScreenable(false);
          expect(w.isFullScreenable(), 'isFullScreenable').toBe(false);
          w.setFullScreenable(true);
          expect(w.isFullScreenable(), 'isFullScreenable').toBe(true);
        });
      });

      it(
        'does not open non-fullscreenable child windows in fullscreen if parent is fullscreen',
        { tags: ['serial'] },
        async () => {
          const w = new BrowserWindow();

          const enterFS = once(w, 'enter-full-screen');
          w.setFullScreen(true);
          await enterFS;

          const child = new BrowserWindow({ parent: w, resizable: false, fullscreenable: false });
          const shown = once(child, 'show');
          await shown;

          expect(child.resizable, 'resizable').toBe(false);
          expect(child.fullScreen, 'fullscreen').toBe(false);
          expect(child.fullScreenable, 'fullscreenable').toBe(false);
        }
      );

      it('is set correctly with different resizable values', async () => {
        const w1 = new BrowserWindow({
          resizable: false,
          fullscreenable: false
        });

        const w2 = new BrowserWindow({
          resizable: true,
          fullscreenable: false
        });

        const w3 = new BrowserWindow({
          fullscreenable: false
        });

        expect(w1.isFullScreenable(), 'isFullScreenable').toBe(false);
        expect(w2.isFullScreenable(), 'isFullScreenable').toBe(false);
        expect(w3.isFullScreenable(), 'isFullScreenable').toBe(false);
      });

      it('does not disable maximize button if window is resizable', () => {
        const w = new BrowserWindow({
          resizable: true,
          fullscreenable: false
        });

        expect(w.isMaximizable(), 'isMaximizable').toBe(true);

        w.setResizable(false);

        expect(w.isMaximizable(), 'isMaximizable').toBe(false);
      });
    });

    ifdescribe(process.platform === 'darwin')('isHiddenInMissionControl state', () => {
      describe('with functions', () => {
        it('can be set with ignoreMissionControl constructor option', () => {
          const w = new BrowserWindow({ show: false, hiddenInMissionControl: true });
          expect(w.isHiddenInMissionControl(), 'isHiddenInMissionControl').toBe(true);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isHiddenInMissionControl(), 'isHiddenInMissionControl').toBe(false);
          w.setHiddenInMissionControl(true);
          expect(w.isHiddenInMissionControl(), 'isHiddenInMissionControl').toBe(true);
          w.setHiddenInMissionControl(false);
          expect(w.isHiddenInMissionControl(), 'isHiddenInMissionControl').toBe(false);
        });
      });
    });

    // fullscreen events are dispatched eagerly and twiddling things too fast can confuse poor Electron

    ifdescribe(process.platform === 'darwin')('kiosk state', { tags: ['serial'] }, () => {
      describe('with properties', () => {
        it('can be set with a constructor property', async () => {
          const w = new BrowserWindow({ kiosk: true });
          expect(w.kiosk).toBe(true);
          // Let the fullscreen transition finish; see leaveFullScreen().
          await once(w, 'enter-full-screen');
        });

        it('can be changed ', async () => {
          const w = new BrowserWindow();
          const enterFullScreen = once(w, 'enter-full-screen');
          w.kiosk = true;
          expect(w.isKiosk(), 'isKiosk').toBe(true);
          await enterFullScreen;

          await setTimeout();
          const leaveFullScreen = once(w, 'leave-full-screen');
          w.kiosk = false;
          expect(w.isKiosk(), 'isKiosk').toBe(false);
          await leaveFullScreen;
        });
      });

      describe('with functions', () => {
        it('can be set with a constructor property', async () => {
          const w = new BrowserWindow({ kiosk: true });
          expect(w.isKiosk()).toBe(true);
          // Let the fullscreen transition finish; see leaveFullScreen().
          await once(w, 'enter-full-screen');
        });

        it('can be changed ', async () => {
          const w = new BrowserWindow();
          const enterFullScreen = once(w, 'enter-full-screen');
          w.setKiosk(true);
          expect(w.isKiosk(), 'isKiosk').toBe(true);
          await enterFullScreen;

          await setTimeout();
          const leaveFullScreen = once(w, 'leave-full-screen');
          w.setKiosk(false);
          expect(w.isKiosk(), 'isKiosk').toBe(false);
          await leaveFullScreen;
        });
      });
    });

    ifdescribe(process.platform === 'darwin')('fullscreen state with resizable set', { tags: ['serial'] }, () => {
      it('resizable flag should be set to false and restored', async () => {
        const w = new BrowserWindow({ resizable: false });

        const enterFullScreen = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        await enterFullScreen;
        expect(w.resizable, 'resizable').toBe(false);

        await setTimeout();
        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leaveFullScreen;
        expect(w.resizable, 'resizable').toBe(false);
      });

      it('default resizable flag should be restored after entering/exiting fullscreen', async () => {
        const w = new BrowserWindow();

        const enterFullScreen = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        await enterFullScreen;
        expect(w.resizable, 'resizable').toBe(false);

        await setTimeout();
        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leaveFullScreen;
        expect(w.resizable, 'resizable').toBe(true);
      });
    });

    ifdescribe(process.platform === 'darwin')('fullscreen state', { tags: ['serial'] }, () => {
      it('should not cause a crash if called when exiting fullscreen', async () => {
        const w = new BrowserWindow();

        const enterFullScreen = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        await enterFullScreen;

        await setTimeout();

        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leaveFullScreen;
      });

      it('should not crash if rounded corners are disabled', async () => {
        const w = new BrowserWindow({
          frame: false,
          roundedCorners: false
        });

        const enterFullScreen = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        await enterFullScreen;

        await setTimeout();

        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leaveFullScreen;
      });

      it('should not crash if opening a borderless child window from fullscreen parent', async () => {
        const parent = new BrowserWindow();

        const parentFS = once(parent, 'enter-full-screen');
        parent.setFullScreen(true);
        await parentFS;

        await setTimeout();

        const child = new BrowserWindow({
          width: 400,
          height: 300,
          show: false,
          parent,
          frame: false,
          roundedCorners: false
        });

        await setTimeout();

        const childFS = once(child, 'enter-full-screen');
        child.show();
        await childFS;

        await setTimeout();

        const leaveFullScreen = once(child, 'leave-full-screen');
        child.setFullScreen(false);
        await leaveFullScreen;

        // Leave the parent's fullscreen Space too. Otherwise closing it after
        // the test runs the exit animation while the next test asks a new
        // window to enter fullscreen, and AppKit can refuse that request.
        await setTimeout();
        const parentLeaveFS = once(parent, 'leave-full-screen');
        parent.setFullScreen(false);
        await parentLeaveFS;
      });

      it('should be able to load a URL while transitioning to fullscreen', async () => {
        // The window asks AppKit for fullscreen from its constructor. If
        // AppKit drops that request (no will-enter or did-fail callback),
        // 'enter-full-screen' never comes, so fail with what did arrive
        // instead of a bare timeout. Budget the wait from this test's
        // timeout, which sanitizer builds raise, keeping some of it for
        // leaving fullscreen at the end.
        const deadline = Date.now() + getSpecTimeout() - 5000;

        // On CI the borderless child test above finishes in about 900ms,
        // while one window entering and leaving fullscreen takes about
        // 1300ms, so its fullscreen Space can still be going away after its
        // windows have left fullscreen and closed. Our best guess is that
        // AppKit then drops this window's fullscreen request, so let the
        // Space settle first. 1500ms is a guess: Space teardown isn't
        // observable from the API.
        await setTimeout(1500);

        const w = new BrowserWindow({ fullscreen: true });
        const fired: string[] = [];
        const load = once(w.webContents, 'did-finish-load').then(() => fired.push('did-finish-load'));
        const enterFS = once(w, 'enter-full-screen').then(() => fired.push('enter-full-screen'));
        w.loadFile(path.join(fixtures, 'pages', 'c.html'));

        const settled = await Promise.race([
          Promise.all([enterFS, load]).then(() => true),
          setTimeout(Math.max(0, deadline - Date.now()), false)
        ]);
        expect({ settled, fired, isFullScreen: w.isFullScreen(), appActive: app.isActive() }).toMatchObject({
          settled: true
        });
        expect(w.fullScreen).toBe(true);

        await setTimeout();

        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leaveFullScreen;
      });

      it('can be changed with setFullScreen method', async () => {
        const w = new BrowserWindow();
        const enterFullScreen = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        await enterFullScreen;
        expect(w.isFullScreen(), 'isFullScreen').toBe(true);

        await setTimeout();
        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leaveFullScreen;
        expect(w.isFullScreen(), 'isFullScreen').toBe(false);
      });

      it('handles several transitions starting with fullscreen', async () => {
        const w = new BrowserWindow({ fullscreen: true, show: true });

        expect(w.isFullScreen(), 'not fullscreen').toBe(true);

        w.setFullScreen(false);
        w.setFullScreen(true);

        const enterFullScreen = emittedNTimes(w, 'enter-full-screen', 2);
        await enterFullScreen;

        expect(w.isFullScreen(), 'not fullscreen').toBe(true);

        await setTimeout();
        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setFullScreen(false);
        await leaveFullScreen;

        expect(w.isFullScreen(), 'is fullscreen').toBe(false);
      });

      it('handles several HTML fullscreen transitions', async () => {
        const w = new BrowserWindow();
        await w.loadFile(path.join(fixtures, 'pages', 'a.html'));

        expect(w.isFullScreen(), 'is fullscreen').toBe(false);

        const enterFullScreen = once(w, 'enter-full-screen');
        const leaveFullScreen = once(w, 'leave-full-screen');

        await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
        await enterFullScreen;
        await w.webContents.executeJavaScript('document.exitFullscreen()', true);
        await leaveFullScreen;

        expect(w.isFullScreen(), 'is fullscreen').toBe(false);

        await setTimeout();

        await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
        await enterFullScreen;
        await w.webContents.executeJavaScript('document.exitFullscreen()', true);
        await leaveFullScreen;

        expect(w.isFullScreen(), 'is fullscreen').toBe(false);
      });

      it('handles several transitions in close proximity', async () => {
        const w = new BrowserWindow();

        expect(w.isFullScreen(), 'is fullscreen').toBe(false);

        const enterFS = emittedNTimes(w, 'enter-full-screen', 2);
        const leaveFS = emittedNTimes(w, 'leave-full-screen', 2);

        w.setFullScreen(true);
        w.setFullScreen(false);
        w.setFullScreen(true);
        w.setFullScreen(false);

        await Promise.all([enterFS, leaveFS]);

        expect(w.isFullScreen(), 'not fullscreen').toBe(false);
      });

      it('handles several chromium-initiated transitions in close proximity', async () => {
        const w = new BrowserWindow();
        await w.loadFile(path.join(fixtures, 'pages', 'a.html'));

        expect(w.isFullScreen(), 'is fullscreen').toBe(false);

        let enterCount = 0;
        let exitCount = 0;

        const done = new Promise<void>((resolve) => {
          const checkDone = () => {
            if (enterCount === 2 && exitCount === 2) resolve();
          };

          w.webContents.on('enter-html-full-screen', () => {
            enterCount++;
            checkDone();
          });

          w.webContents.on('leave-html-full-screen', () => {
            exitCount++;
            checkDone();
          });
        });

        await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
        await w.webContents.executeJavaScript('document.exitFullscreen()');
        await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
        await w.webContents.executeJavaScript('document.exitFullscreen()');
        await done;
      });

      it('handles HTML fullscreen transitions when fullscreenable is false', async () => {
        const w = new BrowserWindow({ fullscreenable: false });
        await w.loadFile(path.join(fixtures, 'pages', 'a.html'));

        expect(w.isFullScreen(), 'is fullscreen').toBe(false);

        let enterCount = 0;
        let exitCount = 0;

        const done = new Promise<void>((resolve, reject) => {
          const checkDone = () => {
            if (enterCount === 2 && exitCount === 2) resolve();
          };

          w.webContents.on('enter-html-full-screen', () => {
            enterCount++;
            if (w.isFullScreen()) {
              reject(new Error('w.isFullScreen should be false'));
              return;
            }
            waitUntil(async () => {
              const isFS = await w.webContents.executeJavaScript('!!document.fullscreenElement');
              return isFS === true;
            }).then(checkDone, reject);
          });

          w.webContents.on('leave-html-full-screen', () => {
            exitCount++;
            if (w.isFullScreen()) reject(new Error('w.isFullScreen should be false'));
            checkDone();
          });
        });

        await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
        await w.webContents.executeJavaScript('document.exitFullscreen()');
        await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
        await w.webContents.executeJavaScript('document.exitFullscreen()');
        await done;
      });

      it('does not crash when exiting simpleFullScreen (properties)', async () => {
        const w = new BrowserWindow();
        w.setSimpleFullScreen(true);

        await setTimeout(1000);

        w.setFullScreen(!w.isFullScreen());
      });

      it('does not crash when exiting simpleFullScreen (functions)', async () => {
        const w = new BrowserWindow();
        w.simpleFullScreen = true;

        await setTimeout(1000);

        w.setFullScreen(!w.isFullScreen());
      });

      ifit(process.platform === 'darwin')(
        'does not exit simpleFullScreen when requestFullscreen is called',
        async () => {
          const w = new BrowserWindow();
          await w.loadFile(path.join(fixtures, 'pages', 'a.html'));

          w.setSimpleFullScreen(true);
          expect(w.isSimpleFullScreen(), 'isSimpleFullScreen').toBe(true);

          // Chromium refuses requestFullscreen() from a page that doesn't have
          // focus, even with a user gesture, so make sure the window is key and
          // the page is focused after entering simple fullscreen.
          // webContents.focus() only activates the app when no other app is
          // active, and the earlier fullscreen specs can leave another app
          // frontmost, so take activation explicitly. One request is not
          // always enough: on macOS arm64 CI the first attempt sometimes
          // spent the whole wait without the page getting focus, while the
          // retry, which requested activation again, passed at once. So ask
          // again on every poll until the page has focus.
          await waitUntil(
            async () => {
              if (await w.webContents.executeJavaScript('document.hasFocus()')) return true;
              app.focus({ steal: true });
              w.webContents.focus();
              return false;
            },
            { rate: 100 }
          );

          const enterHtmlFS = once(w.webContents, 'enter-html-full-screen');
          await w.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
          await enterHtmlFS;

          expect(w.isSimpleFullScreen(), 'isSimpleFullScreen after requestFullscreen').toBe(true);

          const leaveHtmlFS = once(w.webContents, 'leave-html-full-screen');
          await w.webContents.executeJavaScript('document.exitFullscreen()');
          await leaveHtmlFS;

          expect(w.isSimpleFullScreen(), 'isSimpleFullScreen after exitFullscreen').toBe(true);
        }
      );

      it('should not be changed by setKiosk method', async () => {
        const w = new BrowserWindow();

        const enterFullScreen = once(w, 'enter-full-screen');
        w.setKiosk(true);
        await enterFullScreen;
        expect(w.isFullScreen(), 'isFullScreen').toBe(true);

        const leaveFullScreen = once(w, 'leave-full-screen');
        w.setKiosk(false);
        await leaveFullScreen;
        expect(w.isFullScreen(), 'isFullScreen').toBe(false);
      });

      it('should stay fullscreen if fullscreen before kiosk', async () => {
        const w = new BrowserWindow();

        const enterFullScreen = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        await enterFullScreen;
        expect(w.isFullScreen(), 'isFullScreen').toBe(true);

        w.setKiosk(true);

        w.setKiosk(false);
        // Wait enough time for a fullscreen change to take effect.
        await setTimeout(2000);
        expect(w.isFullScreen(), 'isFullScreen').toBe(true);
      });

      it('multiple windows inherit correct fullscreen state', async () => {
        const w = new BrowserWindow();
        const enterFullScreen = once(w, 'enter-full-screen');
        w.setFullScreen(true);
        await enterFullScreen;
        expect(w.isFullScreen(), 'isFullScreen').toBe(true);
        await setTimeout(1000);
        const w2 = new BrowserWindow({ show: false });
        const enterFullScreen2 = once(w2, 'enter-full-screen');
        w2.show();
        await enterFullScreen2;
        expect(w2.isFullScreen(), 'isFullScreen').toBe(true);
      });
    });

    describe('closable state', () => {
      describe('with properties', () => {
        it('can be set with closable constructor option', () => {
          const w = new BrowserWindow({ show: false, closable: false });
          expect(w.closable, 'closable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.closable, 'closable').toBe(true);
          w.closable = false;
          expect(w.closable, 'closable').toBe(false);
          w.closable = true;
          expect(w.closable, 'closable').toBe(true);
        });
      });

      describe('with functions', () => {
        it('can be set with closable constructor option', () => {
          const w = new BrowserWindow({ show: false, closable: false });
          expect(w.isClosable(), 'isClosable').toBe(false);
        });

        it('can be changed', () => {
          const w = new BrowserWindow({ show: false });
          expect(w.isClosable(), 'isClosable').toBe(true);
          w.setClosable(false);
          expect(w.isClosable(), 'isClosable').toBe(false);
          w.setClosable(true);
          expect(w.isClosable(), 'isClosable').toBe(true);
        });
      });
    });
  });

  describe('window.getMediaSourceId()', () => {
    afterEach(closeAllWindows);
    it('returns valid source id', async () => {
      const w = new BrowserWindow({ show: false });
      const shown = once(w, 'show');
      w.show();
      await shown;

      // Check format 'window:1234:0'.
      const sourceId = w.getMediaSourceId();
      expect(sourceId).toMatch(/^window:\d+:\d+$/);
    });
  });

  ifdescribe(!process.env.ELECTRON_SKIP_NATIVE_MODULE_TESTS)('window.getNativeWindowHandle()', () => {
    afterEach(closeAllWindows);
    it('returns valid handle', () => {
      const w = new BrowserWindow({ show: false });
      const isValidWindow = require('@electron-ci/is-valid-window');
      expect(isValidWindow(w.getNativeWindowHandle()), 'is valid window').toBe(true);
    });
  });

  ifdescribe(process.platform === 'darwin')('previewFile', () => {
    afterEach(closeAllWindows);
    it('opens the path in Quick Look on macOS', () => {
      const w = new BrowserWindow({ show: false });
      expect(() => {
        w.previewFile(import.meta.filename);
        w.closeFilePreview();
      }).not.toThrow();
    });

    it('should not call BrowserWindow show event', async () => {
      const w = new BrowserWindow({ show: false });
      const shown = once(w, 'show');
      w.show();
      await shown;

      let showCalled = false;
      w.on('show', () => {
        showCalled = true;
      });

      w.previewFile(import.meta.filename);
      await setTimeout(500);
      expect(showCalled, 'should not have called show twice').toBe(false);
      w.closeFilePreview();
    });
  });

  // TODO (jkleinsc) renable these tests on mas arm64
  ifdescribe(!process.mas || process.arch !== 'arm64')(
    'contextIsolation option with and without sandbox option',
    () => {
      const expectedContextData = {
        preloadContext: {
          preloadProperty: 'number',
          pageProperty: 'undefined',
          typeofRequire: 'function',
          typeofProcess: 'object',
          typeofArrayPush: 'function',
          typeofFunctionApply: 'function',
          typeofPreloadExecuteJavaScriptProperty: 'undefined'
        },
        pageContext: {
          preloadProperty: 'undefined',
          pageProperty: 'string',
          typeofRequire: 'undefined',
          typeofProcess: 'undefined',
          typeofArrayPush: 'number',
          typeofFunctionApply: 'boolean',
          typeofPreloadExecuteJavaScriptProperty: 'number',
          typeofOpenedWindow: 'object'
        }
      };

      afterEach(closeAllWindows);

      it('separates the page context from the Electron/preload context', async () => {
        const iw = new BrowserWindow({
          show: false,
          webPreferences: {
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-preload.js')
          }
        });
        const p = once(ipcMain, 'isolated-world');
        iw.loadFile(path.join(fixtures, 'api', 'isolated.html'));
        const [, data] = await p;
        expect(data).toEqual(expectedContextData);
      });
      it('recreates the contexts on reload', async () => {
        const iw = new BrowserWindow({
          show: false,
          webPreferences: {
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-preload.js')
          }
        });
        await iw.loadFile(path.join(fixtures, 'api', 'isolated.html'));
        const isolatedWorld = once(ipcMain, 'isolated-world');
        iw.webContents.reload();
        const [, data] = await isolatedWorld;
        expect(data).toEqual(expectedContextData);
      });
      it('enables context isolation on child windows', async () => {
        const iw = new BrowserWindow({
          show: false,
          webPreferences: {
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-preload.js')
          }
        });
        const browserWindowCreated = once(app, 'browser-window-created') as Promise<[any, BrowserWindow]>;
        iw.loadFile(path.join(fixtures, 'pages', 'window-open.html'));
        const [, window] = await browserWindowCreated;
        expect(window.webContents.getLastWebPreferences()!.contextIsolation, 'contextIsolation').toBe(true);
      });
      it('separates the page context from the Electron/preload context with sandbox on', async () => {
        const ws = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-preload.js')
          }
        });
        const p = once(ipcMain, 'isolated-world');
        ws.loadFile(path.join(fixtures, 'api', 'isolated.html'));
        const [, data] = await p;
        expect(data).toEqual(expectedContextData);
      });
      it('recreates the contexts on reload with sandbox on', async () => {
        const ws = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-preload.js')
          }
        });
        await ws.loadFile(path.join(fixtures, 'api', 'isolated.html'));
        const isolatedWorld = once(ipcMain, 'isolated-world');
        ws.webContents.reload();
        const [, data] = await isolatedWorld;
        expect(data).toEqual(expectedContextData);
      });
      it('supports fetch api', async () => {
        const fetchWindow = new BrowserWindow({
          show: false,
          webPreferences: {
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-fetch-preload.js')
          }
        });
        const p = once(ipcMain, 'isolated-fetch-error');
        fetchWindow.loadURL('about:blank');
        const [, error] = await p;
        expect(error).toBe('Failed to fetch');
      });
      it("doesn't break ipc serialization", async () => {
        const iw = new BrowserWindow({
          show: false,
          webPreferences: {
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-preload.js')
          }
        });
        const p = once(ipcMain, 'isolated-world');
        await iw.loadURL('about:blank');
        await iw.webContents.executeJavaScript(`
        const opened = window.open()
        openedLocation = opened.location.href
        opened.close()
        window.postMessage({openedLocation}, '*')
      `);
        const [, data] = await p;
        expect(data.pageContext.openedLocation).toBe('about:blank');
      });
      it('reports process.contextIsolated', async () => {
        const iw = new BrowserWindow({
          show: false,
          webPreferences: {
            contextIsolation: true,
            preload: path.join(fixtures, 'api', 'isolated-process.js')
          }
        });
        const p = once(ipcMain, 'context-isolation');
        iw.loadURL('about:blank');
        const [, contextIsolation] = await p;
        expect(contextIsolation, 'contextIsolation').toBe(true);
      });
    }
  );

  it('reloading does not cause Node.js module API hangs after reload', () =>
    new Promise<void>((resolve) => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      let count = 0;
      ipcMain.on('async-node-api-done', () => {
        if (count === 3) {
          ipcMain.removeAllListeners('async-node-api-done');
          resolve();
        } else {
          count++;
          w.reload();
        }
      });

      w.loadFile(path.join(fixtures, 'pages', 'send-after-node.html'));
    }));

  // TODO(codebytere): fix on Windows and Linux too
  ifdescribe(process.platform === 'darwin')('window.webContents initial paint', () => {
    afterEach(closeAllWindows);
    it('paints when a window is initially hidden', async () => {
      const w = new BrowserWindow({ show: false });
      await w.loadFile(path.join(fixtures, 'pages', 'a.html'));

      const entries = await w.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const observer = new PerformanceObserver((performance) => {
            observer.disconnect();
            resolve(performance.getEntries());
          });
          observer.observe({ entryTypes: ['paint'] });
        });

        const header = document.createElement('h1');
        header.innerText = 'Paint me!!';
        document.getElementById('div').appendChild(header);
      `);

      expect(JSON.stringify(entries)).toBe('{}');
    });
  });

  describe('offscreen rendering', () => {
    let w: BrowserWindow;
    beforeEach(() => {
      w = new BrowserWindow({
        width: 100,
        height: 100,
        show: false,
        webPreferences: {
          backgroundThrottling: false,
          offscreen: true
        }
      });
    });
    afterEach(closeAllWindows);

    it('creates offscreen window with correct size', async () => {
      const paint = once(w.webContents, 'paint') as Promise<[any, Electron.Rectangle, Electron.NativeImage]>;
      w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
      const [, , data] = await paint;
      expect(data.constructor.name).toBe('NativeImage');
      expect(data.isEmpty(), 'data is empty').toBe(false);
      const size = data.getSize();
      const scaleFactor = 1;
      expect(Math.abs(size.width - 100 * scaleFactor)).toBeLessThanOrEqual(2);
      expect(Math.abs(size.height - 100 * scaleFactor)).toBeLessThanOrEqual(2);
    });

    it('does not crash after navigation', () => {
      w.webContents.loadURL('about:blank');
      w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
    });

    describe('window.webContents.isOffscreen()', () => {
      it('is true for offscreen type', () => {
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        expect(w.webContents.isOffscreen(), 'isOffscreen').toBe(true);
      });

      it('is false for regular window', () => {
        const c = new BrowserWindow({ show: false });
        expect(c.webContents.isOffscreen(), 'isOffscreen').toBe(false);
        c.destroy();
      });
    });

    describe('window.webContents.isPainting()', () => {
      it('returns whether is currently painting', async () => {
        const paint = once(w.webContents, 'paint') as Promise<[any, Electron.Rectangle, Electron.NativeImage]>;
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        await paint;
        expect(w.webContents.isPainting(), 'isPainting').toBe(true);
      });
    });

    describe('window.webContents.stopPainting()', () => {
      it('stops painting', async () => {
        const domReady = once(w.webContents, 'dom-ready');
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        await domReady;

        w.webContents.stopPainting();
        expect(w.webContents.isPainting(), 'isPainting').toBe(false);
      });
    });

    describe('window.webContents.startPainting()', () => {
      it('starts painting', async () => {
        const domReady = once(w.webContents, 'dom-ready');
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        await domReady;

        w.webContents.stopPainting();
        w.webContents.startPainting();

        (await once(w.webContents, 'paint')) as [any, Electron.Rectangle, Electron.NativeImage];
        expect(w.webContents.isPainting(), 'isPainting').toBe(true);
      });
    });

    describe('frameRate APIs', () => {
      it('has default frame rate (function)', async () => {
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        (await once(w.webContents, 'paint')) as [any, Electron.Rectangle, Electron.NativeImage];
        expect(w.webContents.getFrameRate()).toBe(60);
      });

      it('has default frame rate (property)', async () => {
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        (await once(w.webContents, 'paint')) as [any, Electron.Rectangle, Electron.NativeImage];
        expect(w.webContents.frameRate).toBe(60);
      });

      it('sets custom frame rate (function)', async () => {
        const domReady = once(w.webContents, 'dom-ready');
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        await domReady;

        w.webContents.setFrameRate(30);

        (await once(w.webContents, 'paint')) as [any, Electron.Rectangle, Electron.NativeImage];
        expect(w.webContents.getFrameRate()).toBe(30);
      });

      it('sets custom frame rate (property)', async () => {
        const domReady = once(w.webContents, 'dom-ready');
        w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        await domReady;

        w.webContents.frameRate = 30;

        (await once(w.webContents, 'paint')) as [any, Electron.Rectangle, Electron.NativeImage];
        expect(w.webContents.frameRate).toBe(30);
      });
    });

    describe('shared texture', () => {
      it('does not crash when release() is called after the texture is garbage collected', async () => {
        const sw = new BrowserWindow({
          width: 100,
          height: 100,
          show: false,
          webPreferences: {
            backgroundThrottling: false,
            offscreen: {
              useSharedTexture: true
            }
          }
        });

        const paint = once(sw.webContents, 'paint') as Promise<[any, Electron.Rectangle, Electron.NativeImage]>;
        sw.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
        const [event] = await paint;
        sw.webContents.stopPainting();

        if (!event.texture) {
          // GPU shared texture not available on this host; skip.
          sw.destroy();
          return;
        }

        // Keep only the release closure and drop the owning texture object.
        const staleRelease = event.texture.release;
        const weakTexture = new WeakRef(event.texture);
        event.texture = undefined;

        expect(
          await collectGarbage(() => weakTexture.deref() === undefined),
          'texture should be garbage collected'
        ).toBe(true);

        // This should return safely and not crash the main process.
        expect(() => staleRelease()).not.toThrow();

        sw.destroy();
      });
    });

    it('paints <select> popups into the frame', async () => {
      const ow = new BrowserWindow({
        width: 300,
        height: 300,
        show: false,
        webPreferences: { backgroundThrottling: false, offscreen: true }
      });
      await ow.loadURL(
        'data:text/html,<select id="s" style="position:absolute;left:10px;top:10px;width:120px;height:24px">' +
          '<option>one</option><option>two</option><option>three</option><option>four</option></select>'
      );
      ow.webContents.focus();
      const paintedBelowSelect = new Promise<void>((resolve) => {
        ow.webContents.on('paint', (_e, dirty) => {
          if (dirty.y + dirty.height > 40) resolve();
        });
      });
      await ow.webContents.executeJavaScript('document.getElementById("s").showPicker()', true);
      await Promise.race([
        paintedBelowSelect,
        setTimeout(5000).then(() => Promise.reject(new Error('popup was not painted')))
      ]);
    });

    describe('drag and drop', () => {
      let ow: BrowserWindow;
      // Blink measures the drag threshold in screen coordinates, so the
      // synthetic events need a screen position that moves with the cursor.
      const at = (x: number, y: number) => ({ x, y, globalX: x, globalY: y });
      const sourcePoint = at(50, 50);
      const targetPoint = at(150, 50);
      const held = { button: 'left' as const, modifiers: ['leftbuttondown' as const] };

      beforeEach(async () => {
        ow = new BrowserWindow({
          width: 240,
          height: 120,
          show: false,
          webPreferences: { backgroundThrottling: false, offscreen: true }
        });
        const painted = once(ow.webContents, 'paint');
        await ow.loadFile(path.join(fixtures, 'api', 'offscreen-drag-drop.html'));
        await painted;
      });

      const withTimeout = <T>(p: Promise<T>, what: string) =>
        Promise.race([p, setTimeout(5000).then(() => Promise.reject(new Error(`timed out waiting for ${what}`)))]);

      // Press on the source and move until Blink starts the drag.
      const beginDrag = async () => {
        const started = once(ow.webContents, 'offscreen-drag-start') as Promise<
          [any, Electron.OffscreenDragStartDetails]
        >;
        ow.webContents.sendInputEvent({ type: 'mouseMove', ...sourcePoint });
        ow.webContents.sendInputEvent({ type: 'mouseDown', ...sourcePoint, button: 'left', clickCount: 1 });
        let details: Electron.OffscreenDragStartDetails | null = null;
        for (let x = sourcePoint.x; !details && x < targetPoint.x; x += 5) {
          ow.webContents.sendInputEvent({ type: 'mouseMove', ...at(x, sourcePoint.y), ...held });
          details = await Promise.race([started.then(([, d]) => d), setTimeout(20).then(() => null)]);
        }
        if (!details) throw new Error('renderer never started the drag');
        return details;
      };

      // Move over the drop target until it accepts the drag.
      const dragOntoTarget = async () => {
        const accepted = new Promise<string>((resolve) => {
          ow.webContents.on('offscreen-drag-update', (_e, d) => {
            if (d.operation !== 'none') resolve(d.operation);
          });
        });
        let operation: string | null = null;
        for (let i = 0; !operation && i < 100; i++) {
          ow.webContents.sendInputEvent({ type: 'mouseMove', ...at(targetPoint.x + (i % 2), targetPoint.y), ...held });
          operation = await Promise.race([accepted, setTimeout(20).then(() => null)]);
        }
        if (!operation) throw new Error('drop target never accepted the drag');
        return operation;
      };

      const pageDragResult = () =>
        ow.webContents.executeJavaScript('window.waitForDragEnd()') as Promise<{
          result: string | null;
          events: string[];
        }>;

      it('delivers a drop driven by sendInputEvent', async () => {
        const start = await beginDrag();
        expect(start.operations).toContain('copy');
        expect(Object.keys(start.imageOffset).sort()).toEqual(['x', 'y']);
        if (start.image) expect(start.image.isEmpty(), 'drag image is empty').toBe(false);

        expect(await dragOntoTarget()).toBe('copy');

        const ended = once(ow.webContents, 'offscreen-drag-end');
        ow.webContents.sendInputEvent({ type: 'mouseUp', ...targetPoint, button: 'left', clickCount: 1 });
        const [, end] = await withTimeout(ended, 'offscreen-drag-end');
        expect(end).toEqual({ operation: 'copy', cancelled: false });

        const page = await withTimeout(pageDragResult(), 'dragend in page');
        expect(page.result).toBe('hello');
        expect(page.events).toContain('drop');
        expect(page.events.at(-1)).toBe('dragend:copy');

        // The swallowed mouseUp must not leave Blink thinking the button is
        // held: a plain hover afterwards has no :active element.
        ow.webContents.sendInputEvent({ type: 'mouseMove', ...sourcePoint });
        expect(await ow.webContents.executeJavaScript("document.querySelector(':active')?.id ?? null")).toBe(null);

        // The renderer is not left mid-drag: another drag can start.
        await beginDrag();
        const endedAgain = once(ow.webContents, 'offscreen-drag-end');
        ow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        await withTimeout(endedAgain, 'second offscreen-drag-end');
      });

      it('ends without a drop when released outside a drop target', async () => {
        await beginDrag();
        const ended = once(ow.webContents, 'offscreen-drag-end');
        ow.webContents.sendInputEvent({ type: 'mouseMove', ...at(50, 100), ...held });
        ow.webContents.sendInputEvent({ type: 'mouseUp', ...at(50, 100), button: 'left', clickCount: 1 });
        const [, end] = await withTimeout(ended, 'offscreen-drag-end');
        expect(end).toEqual({ operation: 'none', cancelled: false });

        const page = await withTimeout(pageDragResult(), 'dragend in page');
        expect(page.result).toBe(null);
        expect(page.events).not.toContain('drop');
        expect(page.events.at(-1)).toBe('dragend:none');
      });

      it('ignores releases of other buttons', async () => {
        await beginDrag();
        await dragOntoTarget();
        let ended = false;
        ow.webContents.once('offscreen-drag-end', () => {
          ended = true;
        });
        ow.webContents.sendInputEvent({ type: 'mouseUp', ...targetPoint, button: 'right', clickCount: 1 });
        await setTimeout(100);
        expect(ended, 'right button release ended the drag').toBe(false);
        const done = once(ow.webContents, 'offscreen-drag-end');
        ow.webContents.sendInputEvent({ type: 'mouseUp', ...targetPoint, button: 'left', clickCount: 1 });
        const [, end] = await withTimeout(done, 'offscreen-drag-end');
        expect(end).toEqual({ operation: 'copy', cancelled: false });
      });

      it('does not start when the button was released before the renderer began the drag', async () => {
        let started = false;
        ow.webContents.once('offscreen-drag-start', () => {
          started = true;
        });
        // Press, flick past the drag threshold and release in one tick, so the
        // mouseUp reaches the renderer before its StartDragging reaches us.
        ow.webContents.sendInputEvent({ type: 'mouseMove', ...sourcePoint });
        ow.webContents.sendInputEvent({ type: 'mouseDown', ...sourcePoint, button: 'left', clickCount: 1 });
        for (let x = sourcePoint.x; x <= sourcePoint.x + 30; x += 5) {
          ow.webContents.sendInputEvent({ type: 'mouseMove', ...at(x, sourcePoint.y), ...held });
        }
        ow.webContents.sendInputEvent({ type: 'mouseUp', ...at(sourcePoint.x + 30, sourcePoint.y), button: 'left' });
        const page = await withTimeout(pageDragResult(), 'dragend in page');
        expect(page.events).toContain('dragstart');
        expect(page.events.at(-1)).toBe('dragend:none');
        expect(started, 'offscreen-drag-start was emitted').toBe(false);
        // Input flows normally and a real drag still works afterwards.
        ow.webContents.sendInputEvent({ type: 'mouseMove', ...sourcePoint });
        expect(await ow.webContents.executeJavaScript("document.querySelector(':active')?.id ?? null")).toBe(null);
        await ow.webContents.executeJavaScript('window.events = []; void 0');
        await beginDrag();
        const ended = once(ow.webContents, 'offscreen-drag-end');
        ow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        await withTimeout(ended, 'offscreen-drag-end');
      });

      it('can be cancelled with Escape', async () => {
        await beginDrag();
        await dragOntoTarget();

        const ended = once(ow.webContents, 'offscreen-drag-end');
        ow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        const [, end] = await withTimeout(ended, 'offscreen-drag-end');
        expect(end).toEqual({ operation: 'none', cancelled: true });

        const page = await withTimeout(pageDragResult(), 'dragend in page');
        expect(page.result).toBe(null);
        expect(page.events).toContain('dragleave');
        expect(page.events).not.toContain('drop');
        expect(page.events.at(-1)).toBe('dragend:none');

        // Input is no longer captured by the drag.
        ow.webContents.sendInputEvent({ type: 'mouseUp', ...targetPoint, button: 'left', clickCount: 1 });
        expect(await ow.webContents.executeJavaScript('window.result')).toBe(null);
      });

      it('is cancelled when the renderer crashes mid-drag', async () => {
        await beginDrag();
        await dragOntoTarget();
        const ended = once(ow.webContents, 'offscreen-drag-end');
        ow.webContents.forcefullyCrashRenderer();
        const [, end] = await withTimeout(ended, 'offscreen-drag-end');
        expect(end).toEqual({ operation: 'none', cancelled: true });
      });

      it('ends silently when the contents is destroyed mid-drag', async () => {
        await beginDrag();
        await dragOntoTarget();
        let ended = false;
        ow.webContents.once('offscreen-drag-end' as any, () => {
          ended = true;
        });
        const destroyed = once(ow.webContents, 'destroyed');
        ow.destroy();
        await destroyed;
        expect(ended, 'offscreen-drag-end emitted during destroy').toBe(false);
      });
    });

    it('can clone and destroy an offscreen webContents', async () => {
      await w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
      const cloned = w.webContents.clone();
      expect(cloned.isOffscreen(), 'clone is offscreen').toBe(true);
      const destroyed = once(cloned, 'destroyed');
      cloned.destroy();
      await destroyed;
    });

    it('paints offscreen children opened with window.open()', async () => {
      w.webContents.setWindowOpenHandler(() => ({
        action: 'allow',
        overrideBrowserWindowOptions: {
          show: false,
          width: 100,
          height: 100,
          webPreferences: { offscreen: true, backgroundThrottling: false }
        }
      }));
      await w.loadFile(path.join(fixtures, 'pages', 'blank.html'));
      const created = once(app, 'browser-window-created') as Promise<[any, BrowserWindow]>;
      // Renderer-initiated top-frame navigations to data: URLs are blocked, so
      // open a same-origin file instead.
      w.webContents.executeJavaScript("window.open('a.html'); void 0", true);
      const [, child] = await created;
      expect(child.webContents.isOffscreen(), 'child is offscreen').toBe(true);
      await once(child.webContents, 'paint');
    });
  });

  describe('offscreen rendering with device scale factor', () => {
    let w: BrowserWindow;
    const scaleFactor = 1.5;

    beforeEach(() => {
      w = new BrowserWindow({
        width: 100,
        height: 100,
        show: false,
        webPreferences: {
          backgroundThrottling: false,
          offscreen: {
            deviceScaleFactor: scaleFactor
          }
        }
      });
    });
    afterEach(closeAllWindows);

    it('creates offscreen window with correct size considering device scale factor', async () => {
      const paint = once(w.webContents, 'paint') as Promise<[any, Electron.Rectangle, Electron.NativeImage]>;
      w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
      const [, , data] = await paint;
      expect(data.constructor.name).toBe('NativeImage');
      expect(data.isEmpty(), 'data is empty').toBe(false);
      expect(data.getScaleFactors()).toEqual([scaleFactor]);
      const size = data.getSize();
      expect(Math.abs(size.width - 100)).toBeLessThanOrEqual(2);
      expect(Math.abs(size.height - 100)).toBeLessThanOrEqual(2);
      const pixels = nativeImage.createFromBuffer(data.toPNG()).getSize();
      expect(Math.abs(pixels.width - 100 * scaleFactor)).toBeLessThanOrEqual(2);
      expect(Math.abs(pixels.height - 100 * scaleFactor)).toBeLessThanOrEqual(2);
    });

    it('captures the page at the device scale factor', async () => {
      // Capture a frame painted after the navigation has committed; the first
      // paint can precede the surface swap and fail to copy.
      await w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
      await once(w.webContents, 'paint');

      const full = await w.webContents.capturePage();
      expect(full.getScaleFactors()).toEqual([scaleFactor]);
      expect(Math.abs(full.getSize().width - 100)).toBeLessThanOrEqual(2);
      expect(Math.abs(full.getSize().height - 100)).toBeLessThanOrEqual(2);
      const fullPixels = nativeImage.createFromBuffer(full.toPNG()).getSize();
      expect(Math.abs(fullPixels.width - 100 * scaleFactor)).toBeLessThanOrEqual(2);
      expect(Math.abs(fullPixels.height - 100 * scaleFactor)).toBeLessThanOrEqual(2);
      expect(full.toJPEG(90)).not.toHaveLength(0);

      const rect = await w.webContents.capturePage({ x: 0, y: 0, width: 50, height: 50 });
      expect(Math.abs(rect.getSize().width - 50)).toBeLessThanOrEqual(2);
      expect(Math.abs(rect.getSize().height - 50)).toBeLessThanOrEqual(2);
      const rectPixels = nativeImage.createFromBuffer(rect.toPNG()).getSize();
      expect(Math.abs(rectPixels.width - 50 * scaleFactor)).toBeLessThanOrEqual(2);
      expect(Math.abs(rectPixels.height - 50 * scaleFactor)).toBeLessThanOrEqual(2);
    });

    it('captures the page at a device scale factor below 1', async () => {
      const small = new BrowserWindow({
        width: 100,
        height: 100,
        show: false,
        webPreferences: {
          backgroundThrottling: false,
          offscreen: {
            deviceScaleFactor: 0.5
          }
        }
      });
      await small.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
      await once(small.webContents, 'paint');

      const full = await small.webContents.capturePage();
      expect(full.getScaleFactors()).toEqual([0.5]);
      expect(Math.abs(full.getSize().width - 100)).toBeLessThanOrEqual(2);
      expect(Math.abs(full.getSize().height - 100)).toBeLessThanOrEqual(2);
      const pixels = nativeImage.createFromBuffer(full.toPNG()).getSize();
      expect(Math.abs(pixels.width - 50)).toBeLessThanOrEqual(2);
      expect(Math.abs(pixels.height - 50)).toBeLessThanOrEqual(2);
    });

    it('has correct screen and window sizes', async () => {
      w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
      await once(w.webContents, 'dom-ready');
      const sizes = await w.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const screenSize = [screen.width, screen.height];
          const outerSize = [window.outerWidth, window.outerHeight];
          const dpr = window.devicePixelRatio;
          resolve({ screenSize, outerSize, dpr });
        });
      `);
      expect(sizes.screenSize).toEqual([100, 100]);
      expect(sizes.outerSize).toEqual([100, 100]);
      expect(sizes.dpr).toBe(scaleFactor);
    });

    it('has correct device screen size media query result', async () => {
      w.loadFile(path.join(fixtures, 'api', 'offscreen-rendering.html'));
      await once(w.webContents, 'dom-ready');
      const query = `(device-width: ${100}px)`;
      const matches = await w.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const mediaQuery = window.matchMedia('${query}');
          resolve(mediaQuery.matches);
        });
      `);
      expect(matches).toBe(true);
    });
  });

  describe('"transparent" option', { tags: ['serial'] }, () => {
    afterEach(closeAllWindows);

    // Regression test for https://github.com/electron/electron/pull/50541: the
    // frame painted an opaque border around transparent frameless windows on
    // Linux. Reads the window back off the X screen, which Wayland does not
    // allow without a portal.
    ifit(process.platform === 'linux' && !isWayland)(
      'draws nothing but the page for a transparent frameless window',
      async (ctx) => {
        const { workArea } = screen.getPrimaryDisplay();
        const backdrop = new BrowserWindow({ ...workArea, frame: false, backgroundColor: '#0000ff' });
        await backdrop.loadURL('about:blank');
        const w = new BrowserWindow({
          x: workArea.x + 100,
          y: workArea.y + 100,
          width: 300,
          height: 200,
          frame: false,
          transparent: true
        });
        // Two marker squares of different colours, so a capture can tell the
        // painted page from a blank or stale window surface.
        await w.loadURL(
          'data:text/html,<body style="background: transparent; margin: 0">' +
            '<div style="position: absolute; left: 60px; top: 60px; width: 60px; height: 60px; background: %23ffffff"></div>' +
            '<div style="position: absolute; left: 180px; top: 60px; width: 60px; height: 60px; background: %23ff0000"></div>' +
            '</body>'
        );
        w.focus();
        const captured = await expectDisplayPixelsEventually((pixels) => {
          const { x, y, width, height } = w.getBounds();
          const backdropColor = pixels.colorAt(x - 20, y - 20);
          const whiteMarker = pixels.colorAt(x + 90, y + 90);
          const redMarker = pixels.colorAt(x + 210, y + 90);
          // Without a compositing manager the see-through parts read back as
          // the window's own cleared pixels rather than the backdrop.
          const seeThrough = pixels.colorAt(x + 20, y + 20);
          expect(whiteMarker, 'page has not painted yet').not.toBe(seeThrough);
          expect(redMarker, 'page has not painted yet').not.toBe(seeThrough);
          expect(whiteMarker, 'page has not painted yet').not.toBe(redMarker);
          // Everything in and just around the window is a marker, the backdrop
          // or see-through: no frame, border or shadow.
          const around = { x: x - 5, y: y - 5, width: width + 10, height: height + 10 };
          const colors = pixels.histogram(around).map(([color]) => color);
          expect(colors).toHaveLength([...new Set([backdropColor, seeThrough, whiteMarker, redMarker])].length);
          expect(colors).toEqual(
            expect.arrayContaining([...new Set([backdropColor, seeThrough, whiteMarker, redMarker])])
          );
        });
        if (!captured) ctx.skip();
      }
    );

    ifit(process.platform !== 'linux')(
      'correctly returns isMaximized() when the window is maximized then minimized',
      async () => {
        const w = new BrowserWindow({
          frame: false,
          transparent: true
        });

        const maximize = once(w, 'maximize');
        w.maximize();
        await maximize;

        // On macOS a minimize() can be dropped: when an earlier test left
        // several windows fullscreen, macOS is still switching Spaces back to
        // the desktop for a while after they all report 'leave-full-screen',
        // and ignores window requests until it is done. Nothing reports the
        // end of that, so ask again until the window is minimized.
        const minimize = once(w, 'minimize');
        await waitUntil(
          () => {
            if (w.isMinimized()) return true;
            w.minimize();
            return false;
          },
          { rate: 250 }
        );
        await minimize;

        expect(w.isMaximized()).toBe(false);
        expect(w.isMinimized()).toBe(true);
      }
    );

    // Only applicable on Windows where transparent windows can't be maximized.
    ifit(process.platform === 'win32')('can show maximized frameless window', () => {
      const display = screen.getPrimaryDisplay();

      const w = new BrowserWindow({
        ...display.bounds,
        frame: false,
        transparent: true,
        show: true
      });

      expect(w.isMaximized()).toBe(true);

      // Fails when the transparent HWND is in an invalid maximized state.
      expect(w.getBounds()).toEqual(display.workArea);

      const newBounds = { width: 256, height: 256, x: 0, y: 0 };
      w.setBounds(newBounds);
      expect(w.getBounds()).toEqual(newBounds);
    });

    // FIXME(codebytere): figure out why these are failing on MAS arm64.
    ifit(hasCapturableScreen() && !(process.mas && process.arch === 'arm64'))(
      'should not display a visible background',
      async () => {
        const display = screen.getPrimaryDisplay();

        const backgroundWindow = new BrowserWindow({
          ...display.bounds,
          frame: false,
          backgroundColor: HexColors.GREEN,
          hasShadow: false
        });

        await backgroundWindow.loadURL('data:text/html,<html></html>');

        const foregroundWindow = new BrowserWindow({
          ...display.bounds,
          show: true,
          transparent: true,
          frame: false,
          hasShadow: false
        });

        const colorFile = path.join(import.meta.dirname, 'fixtures', 'pages', 'half-background-color.html');
        await foregroundWindow.loadFile(colorFile);

        // This verifies how the transparent window composites over the window
        // behind it, so it has to capture the display rather than one window.
        const screenCapture = new ScreenCapture(display);
        await screenCapture.expectColorAtPointMatches(HexColors.GREEN, (size) => ({
          x: size.width / 4,
          y: size.height / 2
        }));
        await screenCapture.expectColorAtPointMatches(HexColors.RED, (size) => ({
          x: (size.width * 3) / 4,
          y: size.height / 2
        }));
      }
    );

    // FIXME(codebytere): figure out why these are failing on MAS arm64.
    ifit(hasCapturableScreen() && !(process.mas && process.arch === 'arm64'))(
      'Allows setting a transparent window via CSS',
      async () => {
        const display = screen.getPrimaryDisplay();

        const backgroundWindow = new BrowserWindow({
          ...display.bounds,
          frame: false,
          backgroundColor: HexColors.PURPLE,
          hasShadow: false
        });

        await backgroundWindow.loadURL('data:text/html,<html></html>');

        const foregroundWindow = new BrowserWindow({
          ...display.bounds,
          frame: false,
          transparent: true,
          hasShadow: false,
          webPreferences: {
            contextIsolation: false,
            nodeIntegration: true
          }
        });

        foregroundWindow.loadFile(path.join(import.meta.dirname, 'fixtures', 'pages', 'css-transparent.html'));
        await once(ipcMain, 'set-transparent');

        // This verifies how the transparent window composites over the window
        // behind it, so it has to capture the display rather than one window.
        const screenCapture = new ScreenCapture(display);
        await screenCapture.expectColorAtCenterMatches(HexColors.PURPLE);
      }
    );

    ifit(hasCapturableScreen())('should not make background transparent if falsy', async () => {
      const display = screen.getPrimaryDisplay();

      for (const transparent of [false, undefined]) {
        const window = new BrowserWindow({
          ...display.bounds,
          transparent
        });

        await once(window, 'show');
        await window.webContents.loadURL('data:text/html,<head><meta name="color-scheme" content="dark"></head>');

        const capture = ScreenCapture.forWindow(window);
        // color-scheme is set to dark so background should not be white
        await capture.expectColorAtCenterDoesNotMatch(HexColors.WHITE);

        window.close();
      }
    });
  });

  describe('"backgroundColor" option', { tags: ['serial'] }, () => {
    afterEach(closeAllWindows);

    ifit(hasCapturableScreen())('should display the set color', async () => {
      const display = screen.getPrimaryDisplay();

      const w = new BrowserWindow({
        ...display.bounds,
        show: true,
        backgroundColor: HexColors.BLUE
      });

      w.loadURL('data:text/html,<html></html>');
      await once(w, 'ready-to-show');

      const capture = ScreenCapture.forWindow(w);
      await capture.expectColorAtCenterMatches(HexColors.BLUE);
    });
  });

  ifdescribe(hasCapturableScreen())('windowStatePersistence', { tags: ['serial'] }, () => {
    const getWindowStateFromDisk = (windowName: string, preferencesPath: string) => {
      if (!fs.existsSync(preferencesPath)) {
        throw new Error(
          `Preferences file does not exist at path: ${preferencesPath}. Window state was not saved to disk.`
        );
      }
      const prefsContent = fs.readFileSync(preferencesPath, 'utf8');
      const prefs = JSON.parse(prefsContent);
      return prefs?.windowStates?.[windowName] || null;
    };

    // Helper to get preferences file modification time
    const getPrefsModTime = (preferencesPath: string): Date => {
      try {
        return fs.statSync(preferencesPath).mtime;
      } catch {
        throw new Error(`Test requires preferences file to exist at path: ${preferencesPath}.`);
      }
    };

    // Window state reaches the prefs file in two hops: NativeWindow debounces
    // the save by 200ms before it reaches PrefService, which then batches
    // writes on a 10s timer. Testing builds can force both; otherwise poll.
    const flushPrefs = isTestingBindingAvailable()
      ? async () => {
          const testing = process._linkedBinding('electron_common_testing');
          testing.flushPendingWindowStateSaves();
          await testing.commitPendingLocalStateWrites();
        }
      : null;

    const waitForPrefsUpdate = async (
      initialModTime: Date,
      preferencesPath: string,
      isExpectedState: () => boolean = () => true
    ): Promise<void> => {
      const startTime = Date.now();
      const timeoutMs = 20000;
      while (true) {
        if (flushPrefs) await flushPrefs();
        const currentModTime = getPrefsModTime(preferencesPath);

        if (currentModTime > initialModTime && isExpectedState()) {
          return;
        }

        if (Date.now() - startTime > timeoutMs) {
          throw new Error(`Window state was not flushed to disk within ${timeoutMs}ms`);
        }
        await setTimeout(flushPrefs ? 50 : 1000);
      }
    };

    const waitForPrefsFileCreation = async (preferencesPath: string) => {
      while (!fs.existsSync(preferencesPath)) {
        if (flushPrefs) await flushPrefs();
        await setTimeout(flushPrefs ? 50 : 1000);
      }
    };

    const createAndSaveWindowState = async (
      preferencesPath: string,
      windowName: string,
      options?: BrowserWindowConstructorOptions
    ) => {
      const w = new BrowserWindow({
        name: windowName,
        windowStatePersistence: {
          displayMode: false
        },
        show: false,
        ...options
      });
      // A fullscreen or kiosk window saves again once its transition ends.
      // Forcing the write can land the pre-transition save first, so wait
      // for the state the caller asked for, not just for a change.
      const saved = (): boolean => {
        if (!options?.fullscreen && !options?.kiosk) return true;
        const state = getWindowStateFromDisk(windowName, preferencesPath);
        return (
          !!state &&
          (options.fullscreen ? state.fullscreen === true : true) &&
          (options.kiosk ? state.kiosk === true : true)
        );
      };
      if (!fs.existsSync(preferencesPath)) {
        // File doesn't exist, wait for creation
        await waitForPrefsFileCreation(preferencesPath);
      } else {
        // File exists, wait for update
        const initialModTime = getPrefsModTime(preferencesPath);
        await waitForPrefsUpdate(initialModTime, preferencesPath, saved);
      }
      // Ensure window is destroyed because we can't create another window with the same name otherwise
      w.destroy();
    };

    describe('save window state', () => {
      const fixturesPath = path.resolve(import.meta.dirname, 'fixtures', 'api', 'window-state-save');
      const sharedUserDataPath = path.join(os.tmpdir(), 'electron-window-state-test');
      const sharedPreferencesPath = path.join(sharedUserDataPath, 'Local State');

      // Clean up before each test
      beforeEach(() => {
        if (fs.existsSync(sharedUserDataPath)) {
          fs.rmSync(sharedUserDataPath, { recursive: true, force: true });
        }
      });

      describe('state saving after window operations', () => {
        it('should save window state with required properties', async () => {
          const appPath = path.join(fixturesPath, 'schema-check');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-window-state-schema', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-window-state-schema" does not exist').not.toBeNull();
          expect(savedState).toHaveProperty('left');
          expect(savedState).toHaveProperty('top');
          expect(savedState).toHaveProperty('right');
          expect(savedState).toHaveProperty('bottom');
          expect(savedState).toHaveProperty('maximized');
          expect(savedState).toHaveProperty('fullscreen');
          expect(savedState).toHaveProperty('kiosk');
          expect(savedState).toHaveProperty('workAreaLeft');
          expect(savedState).toHaveProperty('workAreaTop');
          expect(savedState).toHaveProperty('workAreaRight');
          expect(savedState).toHaveProperty('workAreaBottom');
        });

        it('should save window state after window is closed and app exit', async () => {
          const appPath = path.join(fixturesPath, 'close-save');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-close-save', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-close-save" does not exist').not.toBeNull();
          expect(savedState.right - savedState.left).toBe(400);
          expect(savedState.bottom - savedState.top).toBe(300);
          expect(savedState.maximized).toBe(false);
          expect(savedState.fullscreen).toBe(false);
          expect(savedState.kiosk).toBe(false);
        });

        it('should save window state after window is resized and app exit', async () => {
          const appPath = path.join(fixturesPath, 'resize-save');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-resize-save', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-resize-save" does not exist').not.toBeNull();
          expect(savedState.right - savedState.left).toBe(500);
          expect(savedState.bottom - savedState.top).toBe(400);
          expect(savedState.maximized).toBe(false);
          expect(savedState.fullscreen).toBe(false);
          expect(savedState.kiosk).toBe(false);
        });

        it('should save window state after window is moved and app exit', async () => {
          const appPath = path.join(fixturesPath, 'move-save');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-move-save', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-move-save" does not exist').not.toBeNull();
          expect(savedState.left).toBe(100);
          expect(savedState.top).toBe(150);
          expect(savedState.maximized).toBe(false);
          expect(savedState.fullscreen).toBe(false);
          expect(savedState.kiosk).toBe(false);
        });

        it('should save window state after window is fullscreened and app exit', async () => {
          const appPath = path.join(fixturesPath, 'fullscreen-save');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-fullscreen-save', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-fullscreen-save" does not exist').not.toBeNull();
          expect(savedState.fullscreen).toBe(true);
          expect(savedState.maximized).toBe(false);
          expect(savedState.kiosk).toBe(false);
        });

        it('should save window state after window is maximized and app exit', async () => {
          const appPath = path.join(fixturesPath, 'maximize-save');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-maximize-save', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-maximize-save" does not exist').not.toBeNull();
          expect(savedState.maximized).toBe(true);
          expect(savedState.fullscreen).toBe(false);
          expect(savedState.kiosk).toBe(false);
        });

        it('should save window state if in a minimized state and app exit', async () => {
          const appPath = path.join(fixturesPath, 'minimize-save');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-minimize-save', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-minimize-save" does not exist').not.toBeNull();
          // Should save the bounds from before minimizing
          expect(savedState.right - savedState.left).toBe(400);
          expect(savedState.bottom - savedState.top).toBe(300);
          expect(savedState.maximized).toBe(false);
          expect(savedState.fullscreen).toBe(false);
          expect(savedState.kiosk).toBe(false);
        });

        it('should save window state after window is kiosked and app exit', async () => {
          const appPath = path.join(fixturesPath, 'kiosk-save');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-kiosk-save', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-kiosk-save" does not exist').not.toBeNull();
          expect(savedState.kiosk).toBe(true);
          expect(savedState.fullscreen).toBe(true);
          expect(savedState.maximized).toBe(false);
        });
      });

      describe('work area tests', () => {
        it('should save valid work area bounds', async () => {
          const appPath = path.join(fixturesPath, 'schema-check');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-window-state-schema', sharedPreferencesPath);

          expect(savedState, 'window state with window name "test-window-state-schema" does not exist').not.toBeNull();
          expect(savedState.workAreaLeft).toBeTypeOf('number');
          expect(savedState.workAreaTop).toBeTypeOf('number');
          expect(savedState.workAreaRight).toBeTypeOf('number');
          expect(savedState.workAreaBottom).toBeTypeOf('number');

          expect(savedState.workAreaLeft).toBeLessThan(savedState.workAreaRight);
          expect(savedState.workAreaTop).toBeLessThan(savedState.workAreaBottom);
        });

        it('should save work area bounds that contain the window bounds on primary display', async () => {
          // Fixture will center the window on the primary display
          const appPath = path.join(fixturesPath, 'work-area-primary');
          const appProcess = childProcess.spawn(process.execPath, [appPath]);
          const [code] = await once(appProcess, 'exit');
          expect(code).toBe(0);

          const savedState = getWindowStateFromDisk('test-work-area-primary', sharedPreferencesPath);
          expect(savedState, 'window state with window name "test-work-area-primary" does not exist').not.toBeNull();

          expect(savedState.left).toBeGreaterThanOrEqual(savedState.workAreaLeft);
          expect(savedState.top).toBeGreaterThanOrEqual(savedState.workAreaTop);
          expect(savedState.right).toBeLessThanOrEqual(savedState.workAreaRight);
          expect(savedState.bottom).toBeLessThanOrEqual(savedState.workAreaBottom);
        });
      });

      describe('asynchronous batching behavior', () => {
        let w: BrowserWindow;
        const windowName = 'test-batching-behavior';
        const preferencesPath = path.join(app.getPath('userData'), 'Local State');

        beforeEach(async () => {
          // Start with nothing pending in PrefService: the previous test's
          // window saved on close, and that write must not land while this
          // test is watching the prefs file's modification time.
          if (flushPrefs) {
            await flushPrefs();
          } else {
            await setTimeout(2000);
          }
          BrowserWindow.clearPersistedState(windowName);
          w = new BrowserWindow({
            show: false,
            width: 400,
            height: 300,
            name: windowName,
            windowStatePersistence: true
          });
        });

        afterEach(closeAllWindows);

        it('should not immediately save window state to disk when window is moved/resized', async () => {
          // Wait for preferences file to be created if its the first time we're running the test
          await waitForPrefsFileCreation(preferencesPath);

          const initialModTime = getPrefsModTime(preferencesPath);

          const moved = once(w, 'move');
          w.setPosition(150, 200);
          await moved;
          // Wait for any potential save to occur from the move operation
          await setTimeout(1000);

          const resized = once(w, 'resize');
          w.setSize(500, 400);
          await resized;
          // Wait for any potential save to occur from the resize operation
          await setTimeout(1000);

          const afterMoveModTime = getPrefsModTime(preferencesPath);

          expect(afterMoveModTime.getTime()).toBe(initialModTime.getTime());
        });

        it('should eventually flush window state to disk after batching period', async () => {
          // Wait for preferences file to be created if its the first time we're running the test
          await waitForPrefsFileCreation(preferencesPath);

          const initialModTime = getPrefsModTime(preferencesPath);

          const resized = once(w, 'resize');
          w.setSize(500, 400);
          await resized;

          await waitForPrefsUpdate(initialModTime, preferencesPath);

          const savedState = getWindowStateFromDisk(windowName, preferencesPath);
          expect(savedState, 'window state with window name "test-batching-behavior" does not exist').not.toBeNull();
          expect(savedState.right - savedState.left).toBe(500);
          expect(savedState.bottom - savedState.top).toBe(400);
        });

        it('should batch multiple window operations and save final state', async () => {
          // Wait for preferences file to be created if its the first time we're running the test
          await waitForPrefsFileCreation(preferencesPath);

          const initialModTime = getPrefsModTime(preferencesPath);

          // Resize back to back so the debounced saves overlap and only the
          // final bounds reach disk.
          const resize1 = once(w, 'resize');
          w.setSize(500, 400);
          await resize1;

          const afterFirstResize = getPrefsModTime(preferencesPath);

          const resize2 = once(w, 'resize');
          w.setSize(600, 500);
          await resize2;

          const afterSecondResize = getPrefsModTime(preferencesPath);

          const resize3 = once(w, 'resize');
          w.setSize(700, 600);
          await resize3;

          const afterThirdResize = getPrefsModTime(preferencesPath);

          await waitForPrefsUpdate(initialModTime, preferencesPath);

          const savedState = getWindowStateFromDisk(windowName, preferencesPath);
          expect(savedState, 'window state with window name "test-batching-behavior" does not exist').not.toBeNull();

          // No resize wrote to disk on its own; only the flushed final state did.
          [afterFirstResize, afterSecondResize, afterThirdResize].forEach((time) => {
            expect(time.getTime()).toBe(initialModTime.getTime());
          });

          expect(savedState.right - savedState.left).toBe(700);
          expect(savedState.bottom - savedState.top).toBe(600);
        });
      });

      // The main-process busy-loop variant runs in a spawned fixture so the
      // spec runner main thread isn't blocked for 25 seconds.
      it('should not save window bounds when main thread is busy', { timeout: 60000 }, async () => {
        // Fixture sleeps for 25s plus Electron startup overhead, so allow
        // headroom past mocha's 30s default.
        const appPath = path.join(fixturesPath, 'main-thread-busy');
        const appProcess = childProcess.spawn(process.execPath, [appPath]);
        const [code] = await once(appProcess, 'exit');
        expect(code).toBe(0);
      });
    });

    describe('clear window state', () => {
      const windowName = 'test-window-clear';
      const preferencesPath = path.join(app.getPath('userData'), 'Local State');

      beforeEach(async () => {
        // Timeout here plays nice with CI
        await setTimeout(2000);
        // Let's start with a clean slate everytime
        BrowserWindow.clearPersistedState(windowName);
      });

      afterEach(closeAllWindows);

      it('should clear existing window state', async () => {
        const initialModTime = getPrefsModTime(preferencesPath);

        const w = new BrowserWindow({
          name: windowName,
          windowStatePersistence: true,
          show: false
        });
        w.destroy();

        await waitForPrefsUpdate(initialModTime, preferencesPath);

        const stateBefore = getWindowStateFromDisk(windowName, preferencesPath);
        expect(
          stateBefore,
          'window state with window name "test-window-clear" should exist but does not'
        ).not.toBeNull();

        BrowserWindow.clearPersistedState(windowName);

        await waitForPrefsUpdate(getPrefsModTime(preferencesPath), preferencesPath);

        const stateAfter = getWindowStateFromDisk(windowName, preferencesPath);
        expect(stateAfter, 'window state with window name "test-window-clear" should be cleared').toBeNull();
      });

      it('should clear existing window state from memory immediately', async () => {
        const w = new BrowserWindow({
          height: 100,
          width: 100,
          name: windowName,
          windowStatePersistence: true,
          show: false
        });

        w.destroy();

        const w1 = new BrowserWindow({
          height: 200,
          width: 200,
          name: windowName,
          windowStatePersistence: true,
          show: false
        });

        // This proves that the window state exists in memory
        expect(w1.getBounds().width).toBe(100);
        expect(w1.getBounds().height).toBe(100);

        w1.destroy();

        BrowserWindow.clearPersistedState(windowName);

        const w2 = new BrowserWindow({
          height: 200,
          width: 200,
          name: windowName,
          windowStatePersistence: true,
          show: false
        });
        // windowStatePersistence: true should override the constructor bounds if not cleared
        // If the window has dimensions 200x200, it indicates that the state was indeed cleared
        expect(w2.getBounds().width).toBe(200);
        expect(w2.getBounds().height).toBe(200);

        w2.destroy();
      });

      it('should not throw when clearing non-existent window state', () => {
        expect(() => {
          BrowserWindow.clearPersistedState('non-existent-window');
        }).not.toThrow();
      });

      it('should not affect other window states when clearing specific window', async () => {
        const windowName1 = 'test-window-1';
        const windowName2 = 'test-window-2';
        const initialModTime = getPrefsModTime(preferencesPath);

        const w1 = new BrowserWindow({
          name: windowName1,
          windowStatePersistence: true,
          show: false
        });
        w1.destroy();

        const w2 = new BrowserWindow({
          name: windowName2,
          windowStatePersistence: true,
          show: false
        });
        w2.destroy();

        await waitForPrefsUpdate(initialModTime, preferencesPath);

        expect(
          getWindowStateFromDisk(windowName1, preferencesPath),
          'window state with window name "test-window-1" should exist but does not'
        ).not.toBeNull();
        expect(
          getWindowStateFromDisk(windowName2, preferencesPath),
          'window state with window name "test-window-2" should exist but does not'
        ).not.toBeNull();

        BrowserWindow.clearPersistedState(windowName1);

        await waitForPrefsUpdate(getPrefsModTime(preferencesPath), preferencesPath);

        // Verify if only window1 was cleared
        expect(
          getWindowStateFromDisk(windowName1, preferencesPath),
          'window state with window name "test-window-1" should be cleared'
        ).toBeNull();
        expect(
          getWindowStateFromDisk(windowName2, preferencesPath),
          'window state with window name "test-window-2" should not be cleared'
        ).not.toBeNull();
      });
    });

    describe('restore window state', () => {
      const preferencesPath = path.join(app.getPath('userData'), 'Local State');
      const windowName = 'test-restore-window';

      beforeEach(async () => {
        // Timeout here plays nice with CI
        await setTimeout(2000);
        // Let's start with a clean slate everytime
        BrowserWindow.clearPersistedState(windowName);
      });

      afterEach(closeAllWindows);

      describe('single monitor tests', () => {
        // Window state restoration takes into account current work area bounds to readjust height/width
        // height and width will be readjusted to kMinimumVisibleWidth*kMinimumVisibleHeight (100x100)
        // if there is no capturable screen
        it('should restore bounds when windowStatePersistence is true', async () => {
          const workArea = screen.getPrimaryDisplay().workArea;
          const bounds = { width: 100, height: 100, x: workArea.x, y: workArea.y };
          await createAndSaveWindowState(preferencesPath, windowName, bounds);
          // Should override default constructor bounds
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            width: 500,
            height: 400,
            x: 200,
            y: 250,
            show: false
          });

          expectBoundsEqual(w.getBounds(), bounds);

          w.destroy();
        });

        it('should use default window options when no saved state exists', async () => {
          const defaultBounds = { width: 500, height: 400, x: 200, y: 250 };
          // BrowserWindow.clearPersistedState(windowName) is called in beforeEach
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            ...defaultBounds,
            show: false
          });
          // Should take the default bounds from the constructor as there is no saved state
          expectBoundsEqual(w.getBounds(), defaultBounds);
          expect(w.isFullScreen()).toBe(false);
          expect(w.isMaximized()).toBe(false);

          w.destroy();
        });

        it('should restore fullscreen state when windowStatePersistence is true', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { fullscreen: true });
          await setTimeout(2000);
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true
          });

          const enterFullScreen = once(w, 'enter-full-screen');
          if (!w.isFullScreen()) await enterFullScreen;

          expect(w.isFullScreen()).toBe(true);

          w.destroy();
        });

        it('should restore kiosk state when windowStatePersistence is true', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { kiosk: true });
          await setTimeout(2000);
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true
          });

          const enterFullScreen = once(w, 'enter-full-screen');
          if (!w.isFullScreen()) await enterFullScreen;

          expect(w.isFullScreen()).toBe(true);
          expect(w.isKiosk()).toBe(true);

          w.destroy();
        });

        it('should restore maximized state when windowStatePersistence is true', async () => {
          const width = screen.getPrimaryDisplay().workArea.width;
          const height = screen.getPrimaryDisplay().workArea.height;
          await createAndSaveWindowState(preferencesPath, windowName, { width, height });

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const maximized = once(w, 'maximize');
          if (!w.isMaximized()) await maximized;

          expect(w.isMaximized()).toBe(true);

          w.destroy();
        });

        it('should not restore state when windowStatePersistence is false', async () => {
          const bounds = { width: 400, height: 300, x: 100, y: 150 };
          await createAndSaveWindowState(preferencesPath, windowName, bounds);

          const defaultBounds = { width: 500, height: 400, x: 200, y: 250 };
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: false,
            ...defaultBounds,
            show: false
          });

          expectBoundsEqual(w.getBounds(), defaultBounds);

          w.destroy();
        });

        it('should restore bounds only when displayMode is disabled', async () => {
          // We don't use the utility createAndSaveWindowState here because the default bounds
          // passed through the constructor get affected by setting fullscreen: true alongside it.
          // It particularly affects this test because we want to ensure initial bounds stay the same
          // on restore.
          const workArea = screen.getPrimaryDisplay().workArea;
          const defaultBounds = { width: 100, height: 100, x: workArea.x, y: workArea.y };
          const initialWindow = new BrowserWindow({
            ...defaultBounds,
            show: false,
            name: windowName,
            windowStatePersistence: true
          });
          const enterFullScreen = once(initialWindow, 'enter-full-screen');
          initialWindow.setFullScreen(true);
          if (!initialWindow.isFullScreen()) await enterFullScreen;

          initialWindow.destroy();

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: {
              displayMode: false
            },
            show: false
          });
          // We expect the bounds to restore to the values same as before the fullscreen state was set
          expectBoundsEqual(w.getBounds(), defaultBounds);
          expect(w.isFullScreen()).toBe(false);

          w.destroy();
        });

        it('should restore display modes when bounds is disabled', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { fullscreen: true });
          await setTimeout(2000);
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: {
              bounds: false
            }
          });

          const enterFullScreen = once(w, 'enter-full-screen');
          if (!w.isFullScreen()) await enterFullScreen;
          expect(w.isFullScreen()).toBe(true);

          w.destroy();
        });

        it('should respect fullscreenable property', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { fullscreen: true });

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            fullscreenable: false,
            show: false
          });
          // Wait for the window to potentially enter fullscreen
          await setTimeout(2000);

          expect(w.isFullScreen()).toBe(false);
          expect(w.isFullScreenable()).toBe(false);

          w.destroy();
        });

        it('should respect minWidth and minHeight properly', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { width: 200, height: 200 });

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            minWidth: 400,
            minHeight: 400,
            show: false
          });

          const bounds = w.getBounds();
          expect(bounds.width).toBeGreaterThanOrEqual(400);
          expect(bounds.height).toBeGreaterThanOrEqual(400);
        });

        it('should respect maxWidth and maxHeight properly', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { width: 800, height: 800 });

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            maxWidth: 400,
            maxHeight: 400,
            show: false
          });

          const bounds = w.getBounds();
          expect(bounds.width).toBeLessThanOrEqual(400);
          expect(bounds.height).toBeLessThanOrEqual(400);
        });

        it('should restore correct state for each named window independently - multi window check', async () => {
          const window1Name = 'test-window-1';
          const window2Name = 'test-window-2';

          // Clear any existing state
          BrowserWindow.clearPersistedState(window1Name);
          BrowserWindow.clearPersistedState(window2Name);

          const workArea = screen.getPrimaryDisplay().workArea;

          const bounds1 = { width: 100, height: 100, x: workArea.x, y: workArea.y };
          const w1 = new BrowserWindow({
            name: window1Name,
            windowStatePersistence: true,
            ...bounds1,
            show: false
          });

          w1.destroy();

          const bounds2 = { width: 120, height: 100, x: workArea.x, y: workArea.y };
          const w2 = new BrowserWindow({
            name: window2Name,
            windowStatePersistence: true,
            ...bounds2,
            show: false
          });

          w2.destroy();

          if (!fs.existsSync(preferencesPath)) {
            // File doesn't exist, wait for creation
            await waitForPrefsFileCreation(preferencesPath);
          } else {
            // File exists, wait for update
            const initialModTime = getPrefsModTime(preferencesPath);
            await waitForPrefsUpdate(initialModTime, preferencesPath);
          }

          const restored1 = new BrowserWindow({
            name: window1Name,
            windowStatePersistence: true,
            show: false
          });

          const restored2 = new BrowserWindow({
            name: window2Name,
            windowStatePersistence: true,
            show: false
          });

          expectBoundsEqual(restored1.getBounds(), bounds1);
          expectBoundsEqual(restored2.getBounds(), bounds2);

          restored1.destroy();
          restored2.destroy();
        });

        it('should adjust restored bounds if they overflow current work area entirely', async () => {
          const workArea = screen.getPrimaryDisplay().workArea;
          // Completely off-screen to the right
          const offscreenBounds = {
            width: 100,
            height: 100,
            x: workArea.x + workArea.width + 10,
            y: workArea.y + workArea.height + 10
          };

          await createAndSaveWindowState(preferencesPath, windowName, offscreenBounds);

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const bounds = w.getBounds();

          // Window should be moved to be entirely visible
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(workArea.x + workArea.width);
          expect(bounds.y + bounds.height).toBeLessThanOrEqual(workArea.y + workArea.height);
          expect(bounds.x).toBeGreaterThanOrEqual(workArea.x);
          expect(bounds.y).toBeGreaterThanOrEqual(workArea.y);
          expect(bounds.width).toBe(100);
          expect(bounds.height).toBe(100);

          w.destroy();
        });

        ifit(process.platform === 'darwin')(
          'should adjust bounds if window overflows work area such that the window is entirely visible',
          async () => {
            const workArea = screen.getPrimaryDisplay().workArea;
            const overflowBounds = {
              width: 100,
              height: 100,
              x: workArea.x + workArea.width - 20,
              y: workArea.y + workArea.height - 20
            };

            await createAndSaveWindowState(preferencesPath, windowName, overflowBounds);

            const w = new BrowserWindow({
              name: windowName,
              windowStatePersistence: true,
              show: false
            });

            const bounds = w.getBounds();

            // On macOS, window should be adjusted to be entirely visible
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(workArea.x + workArea.width);
            expect(bounds.y + bounds.height).toBeLessThanOrEqual(workArea.y + workArea.height);
            expect(bounds.width).toBe(100);
            expect(bounds.height).toBe(100);

            w.destroy();
          }
        );

        ifit(process.platform !== 'darwin')(
          'should adjust bounds if window overflows work area such that the window has minimum visible height/width 100x100',
          async () => {
            const workArea = screen.getPrimaryDisplay().workArea;
            // Initialize with 50x50 of the window visible
            const overflowBounds = {
              width: 120,
              height: 120,
              x: workArea.x + workArea.width - 50,
              y: workArea.y + workArea.height - 50
            };

            await createAndSaveWindowState(preferencesPath, windowName, overflowBounds);

            const w = new BrowserWindow({
              name: windowName,
              windowStatePersistence: true,
              show: false
            });

            const bounds = w.getBounds();
            // Calculate the boundaries of the visible intersection rectangle
            const leftMost = Math.max(bounds.x, workArea.x);
            const rightMost = Math.min(bounds.x + bounds.width, workArea.x + workArea.width);
            const topMost = Math.max(bounds.y, workArea.y);
            const bottomMost = Math.min(bounds.y + bounds.height, workArea.y + workArea.height);
            // On non-macOS platforms, at least 100x100 should be visible
            const visibleWidth = rightMost - leftMost;
            const visibleHeight = bottomMost - topMost;

            expect(visibleWidth).toBeGreaterThanOrEqual(100);
            expect(visibleHeight).toBeGreaterThanOrEqual(100);
            expect(bounds.width).toBe(120);
            expect(bounds.height).toBe(120);

            w.destroy();
          }
        );

        it('should respect show:false when restoring display modes', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { fullscreen: true });

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const shown = once(w, 'show');
          const enterFullScreen = once(w, 'enter-full-screen');

          await setTimeout(2000);
          expect(w.isVisible()).toBe(false);

          w.show();
          await shown;
          expect(w.isVisible()).toBe(true);

          // Fullscreen state should still be restored correctly
          if (!w.isFullScreen()) await enterFullScreen;
          expect(w.isFullScreen()).toBe(true);

          w.destroy();
        });

        it('should restore display modes when shown via showInactive()', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { fullscreen: true });

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const enterFullScreen = once(w, 'enter-full-screen');

          await setTimeout(2000);
          expect(w.isVisible()).toBe(false);

          // showInactive() should flush the deferred display-mode restore just
          // like show() does.
          w.showInactive();

          if (!w.isFullScreen()) await enterFullScreen;
          expect(w.isFullScreen()).toBe(true);

          w.destroy();
        });

        it('should save state when destroyed before being shown', async () => {
          await createAndSaveWindowState(preferencesPath, windowName, { width: 400, height: 300 });

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          // Mutate bounds while the window is still hidden and never shown.
          const newBounds = { x: 100, y: 150, width: 500, height: 450 };
          w.setBounds(newBounds);

          const initialModTime = getPrefsModTime(preferencesPath);

          // Destroying without ever calling show()/showInactive() must still
          // flush the latest state to disk (the restore guard must not suppress
          // the close-time save).
          w.destroy();

          await waitForPrefsUpdate(initialModTime, preferencesPath);

          const savedState = getWindowStateFromDisk(windowName, preferencesPath);
          expect(savedState).not.toBeNull();
          expect(savedState.right - savedState.left).toBe(newBounds.width);
          expect(savedState.bottom - savedState.top).toBe(newBounds.height);
        });
      });

      // FIXME(nilayarya): Figure out why these tests fail on macOS-x64
      // virtualDisplay.create() is creating double displays on macOS-x64.
      // Skip on CI: the GitHub Actions macOS runners lack the
      // permissions/entitlements needed for CGVirtualDisplay to register
      // and position a virtual display, so these tests can only run on a
      // developer machine.
      const testMultiMonitor =
        process.platform === 'darwin' &&
        process.arch === 'arm64' &&
        screen.getAllDisplays().length === 1 &&
        !process.env.CI;

      ifdescribe(testMultiMonitor)('multi-monitor tests', () => {
        const virtualDisplay = require('@electron-ci/virtual-display');
        const primaryDisplay = screen.getPrimaryDisplay();

        function createDisplay(opts: { width: number; height: number; x: number; y: number }): number {
          let lastError: Error = new Error('Failed to create virtual display');
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              return virtualDisplay.create(opts);
            } catch (e) {
              lastError = e as Error;
            }
          }
          throw lastError;
        }

        async function waitForDisplayPositioned(expectedX: number, expectedY: number, expectedCount?: number) {
          const count = expectedCount ?? screen.getAllDisplays().length;
          for (let i = 0; i < 30; i++) {
            if (screen.getAllDisplays().length >= count) {
              const display = screen.getDisplayNearestPoint({ x: expectedX, y: expectedY });
              if (display.bounds.x === expectedX && display.bounds.y === expectedY) {
                return display;
              }
            }
            await setTimeout(500);
          }
          const display = screen.getDisplayNearestPoint({ x: expectedX, y: expectedY });
          expect(display.bounds.x, 'Virtual display did not reach expected x position').toBe(expectedX);
          return display;
        }

        beforeEach(async () => {
          virtualDisplay.forceCleanup();
          let attempts = 0;
          while (screen.getAllDisplays().length > 1 && attempts++ < 20) await setTimeout(1000);
          const displayCount = screen.getAllDisplays().length;
          // We expect only the primary display to be present
          expect(displayCount, `Display cleanup failed: ${displayCount} displays remain`).toBe(1);
        });

        it('should restore window bounds correctly on a secondary display', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create a new virtual target display to the right of the primary display
          const targetDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });
          const targetDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 2);
          expect(targetDisplay.bounds.width).toBe(1920);
          expect(targetDisplay.bounds.height).toBe(1080);

          // Bounds for the test window on the virtual target display
          const boundsOnTargetDisplay = {
            width: 400,
            height: 300,
            x: targetDisplay.workArea.x + 100,
            y: targetDisplay.workArea.y + 100
          };

          await createAndSaveWindowState(preferencesPath, windowName, boundsOnTargetDisplay);

          // Restore the window state by creating a new window with the same name
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const restoredBounds = w.getBounds();
          expectBoundsEqual(restoredBounds, boundsOnTargetDisplay);

          w.destroy();
          virtualDisplay.destroy(targetDisplayId);
        });

        it('should restore window to a visible location when saved display no longer exists', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create a new virtual target display to the right of the primary display
          const targetDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });

          const targetDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 2);

          // Bounds for the test window on the virtual target display
          const boundsOnTargetDisplay = {
            width: 400,
            height: 300,
            x: targetDisplay.workArea.x + 100,
            y: targetDisplay.workArea.y + 100
          };

          // Save window state on the virtual display
          await createAndSaveWindowState(preferencesPath, windowName, boundsOnTargetDisplay);

          virtualDisplay.destroy(targetDisplayId);
          // Wait for the target virtual display to be destroyed
          while (screen.getAllDisplays().length > 1) await setTimeout(1000);

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const restoredBounds = w.getBounds();
          const primaryWorkArea = primaryDisplay.workArea;

          // Window should be fully visible on the primary display
          expect(restoredBounds.x).toBeGreaterThanOrEqual(primaryWorkArea.x);
          expect(restoredBounds.y).toBeGreaterThanOrEqual(primaryWorkArea.y);
          expect(restoredBounds.x + restoredBounds.width).toBeLessThanOrEqual(
            primaryWorkArea.x + primaryWorkArea.width
          );
          expect(restoredBounds.y + restoredBounds.height).toBeLessThanOrEqual(
            primaryWorkArea.y + primaryWorkArea.height
          );

          // Window should maintain its original size
          expect(restoredBounds.width).toBe(boundsOnTargetDisplay.width);
          expect(restoredBounds.height).toBe(boundsOnTargetDisplay.height);

          w.destroy();
        });

        it('should fallback to nearest display when saved display no longer exists', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create first virtual display to the right of primary
          const middleDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });

          // Create second virtual display to the right of the first (rightmost)
          const rightmostDisplayX = targetDisplayX + 1920;
          const rightmostDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: rightmostDisplayX,
            y: targetDisplayY
          });

          const middleDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 3);
          const rightmostDisplay = await waitForDisplayPositioned(rightmostDisplayX, targetDisplayY, 3);

          // Bounds for the test window on the rightmost display
          const boundsOnRightmostDisplay = {
            width: 400,
            height: 300,
            x: rightmostDisplay.workArea.x + 100,
            y: rightmostDisplay.workArea.y + 100
          };

          // Save window state on the rightmost display
          await createAndSaveWindowState(preferencesPath, windowName, boundsOnRightmostDisplay);

          // Destroy the rightmost display (where window was saved)
          virtualDisplay.destroy(rightmostDisplayId);
          // Wait for the rightmost display to be destroyed
          while (screen.getAllDisplays().length > 2) await setTimeout(1000);

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const restoredBounds = w.getBounds();

          // Window should be restored on the middle display (nearest remaining display)
          expect(restoredBounds.x).toBeGreaterThanOrEqual(middleDisplay.workArea.x);
          expect(restoredBounds.y).toBeGreaterThanOrEqual(middleDisplay.workArea.y);
          expect(restoredBounds.x + restoredBounds.width).toBeLessThanOrEqual(
            middleDisplay.workArea.x + middleDisplay.workArea.width
          );
          expect(restoredBounds.y + restoredBounds.height).toBeLessThanOrEqual(
            middleDisplay.workArea.y + middleDisplay.workArea.height
          );

          // Window should maintain its original size
          expect(restoredBounds.width).toBe(boundsOnRightmostDisplay.width);
          expect(restoredBounds.height).toBe(boundsOnRightmostDisplay.height);

          w.destroy();
          virtualDisplay.destroy(middleDisplayId);
        });

        it('should restore multiple named windows independently across displays', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create a first virtual display to the right of the primary display
          const targetDisplayId1 = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });
          // Create a second virtual display to the right of the first
          const targetDisplayId2 = createDisplay({
            width: 1600,
            height: 900,
            x: targetDisplayX + 1920,
            y: targetDisplayY
          });

          const targetDisplay1 = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 3);
          const targetDisplay2 = await waitForDisplayPositioned(targetDisplayX + 1920, targetDisplayY, 3);

          // Window 1 on primary display
          const window1Name = 'test-multi-window-1';
          const bounds1 = {
            width: 300,
            height: 200,
            x: primaryDisplay.workArea.x + 50,
            y: primaryDisplay.workArea.y + 50
          };

          // Window 2 on second display (first virtual)
          const window2Name = 'test-multi-window-2';
          const bounds2 = {
            width: 400,
            height: 300,
            x: targetDisplay1.workArea.x + 100,
            y: targetDisplay1.workArea.y + 100
          };

          // Window 3 on third display (second virtual)
          const window3Name = 'test-multi-window-3';
          const bounds3 = {
            width: 350,
            height: 250,
            x: targetDisplay2.workArea.x + 150,
            y: targetDisplay2.workArea.y + 150
          };

          // Clear window state for all three windows from previous tests
          BrowserWindow.clearPersistedState(window1Name);
          BrowserWindow.clearPersistedState(window2Name);
          BrowserWindow.clearPersistedState(window3Name);

          // Create and save state for all three windows
          const w1 = new BrowserWindow({
            name: window1Name,
            windowStatePersistence: true,
            show: false,
            ...bounds1
          });
          const w2 = new BrowserWindow({
            name: window2Name,
            windowStatePersistence: true,
            show: false,
            ...bounds2
          });
          const w3 = new BrowserWindow({
            name: window3Name,
            windowStatePersistence: true,
            show: false,
            ...bounds3
          });

          w1.destroy();
          w2.destroy();
          w3.destroy();

          await setTimeout(2000);

          // Restore all three windows
          const restoredW1 = new BrowserWindow({
            name: window1Name,
            windowStatePersistence: true,
            show: false
          });
          const restoredW2 = new BrowserWindow({
            name: window2Name,
            windowStatePersistence: true,
            show: false
          });
          const restoredW3 = new BrowserWindow({
            name: window3Name,
            windowStatePersistence: true,
            show: false
          });

          // Check that each window restored to its correct display and position
          expectBoundsEqual(restoredW1.getBounds(), bounds1);
          expectBoundsEqual(restoredW2.getBounds(), bounds2);
          expectBoundsEqual(restoredW3.getBounds(), bounds3);

          restoredW1.destroy();
          restoredW2.destroy();
          restoredW3.destroy();
          virtualDisplay.destroy(targetDisplayId1);
          virtualDisplay.destroy(targetDisplayId2);
        });

        it('should restore fullscreen state on correct display', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create a new virtual target display to the right of the primary display
          const targetDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });

          const targetDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 2);

          // Create window on target display and set fullscreen
          const initialBounds = {
            width: 400,
            height: 300,
            x: targetDisplay.workArea.x + 100,
            y: targetDisplay.workArea.y + 100,
            fullscreen: true
          };

          await createAndSaveWindowState(preferencesPath, windowName, initialBounds);

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true
          });

          const enterFullScreen = once(w, 'enter-full-screen');
          if (!w.isFullScreen()) await enterFullScreen;

          expect(w.isFullScreen()).toBe(true);

          // Check that fullscreen window is on the correct display
          const fsBounds = w.getBounds();
          expect(fsBounds.x).toBeGreaterThanOrEqual(targetDisplay.bounds.x);
          expect(fsBounds.y).toBeGreaterThanOrEqual(targetDisplay.bounds.y);
          expect(fsBounds.x + fsBounds.width).toBeLessThanOrEqual(targetDisplay.bounds.x + targetDisplay.bounds.width);
          expect(fsBounds.y + fsBounds.height).toBeLessThanOrEqual(
            targetDisplay.bounds.y + targetDisplay.bounds.height
          );

          w.destroy();
          virtualDisplay.destroy(targetDisplayId);
        });

        it('should restore maximized state on correct display', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create a new virtual target display to the right of the primary display
          const targetDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });

          const targetDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 2);

          // Create window on target display and maximize it
          const w1 = new BrowserWindow({
            name: windowName,
            windowStatePersistence: {
              displayMode: false
            },
            x: targetDisplay.workArea.x,
            y: targetDisplay.workArea.y
          });

          const maximized = once(w1, 'maximize');
          w1.maximize();
          if (!w1.isMaximized()) await maximized;

          w1.destroy();
          await setTimeout(2000);

          const w2 = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: true
          });

          const maximized_ = once(w2, 'maximize');
          if (!w2.isMaximized()) await maximized_;

          expect(w2.isMaximized()).toBe(true);
          // Check that maximized window is on the correct display
          const maximizedBounds = w2.getBounds();
          expect(maximizedBounds.x).toBeGreaterThanOrEqual(targetDisplay.bounds.x);
          expect(maximizedBounds.y).toBeGreaterThanOrEqual(targetDisplay.bounds.y);
          expect(maximizedBounds.x + maximizedBounds.width).toBeLessThanOrEqual(
            targetDisplay.bounds.x + targetDisplay.bounds.width
          );
          expect(maximizedBounds.y + maximizedBounds.height).toBeLessThanOrEqual(
            targetDisplay.bounds.y + targetDisplay.bounds.height
          );

          w2.destroy();
          virtualDisplay.destroy(targetDisplayId);
        });

        it('should restore kiosk state on correct display', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create a new virtual target display to the right of the primary display
          const targetDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });

          const targetDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 2);

          // Create window on target display and set kiosk: true
          const initialBounds = {
            width: 400,
            height: 300,
            x: targetDisplay.workArea.x + 100,
            y: targetDisplay.workArea.y + 100,
            kiosk: true
          };

          await createAndSaveWindowState(preferencesPath, windowName, initialBounds);

          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true
          });

          const enterFullScreen = once(w, 'enter-full-screen');
          if (!w.isFullScreen()) await enterFullScreen;

          expect(w.isFullScreen()).toBe(true);
          expect(w.isKiosk()).toBe(true);

          // Check that kiosk window is on the correct display
          const kioskBounds = w.getBounds();
          expect(kioskBounds.x).toBeGreaterThanOrEqual(targetDisplay.bounds.x);
          expect(kioskBounds.y).toBeGreaterThanOrEqual(targetDisplay.bounds.y);
          expect(kioskBounds.x + kioskBounds.width).toBeLessThanOrEqual(
            targetDisplay.bounds.x + targetDisplay.bounds.width
          );
          expect(kioskBounds.y + kioskBounds.height).toBeLessThanOrEqual(
            targetDisplay.bounds.y + targetDisplay.bounds.height
          );

          w.destroy();
          virtualDisplay.destroy(targetDisplayId);
        });

        it('should maintain same bounds when target display resolution increases', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;

          // Create initial virtual display
          const targetDisplayId = createDisplay({
            width: 1920,
            height: 1080,
            x: targetDisplayX,
            y: targetDisplayY
          });

          const targetDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 2);

          // Create a new virtual display with double the resolution of the target display
          const higherResDisplayId = createDisplay({
            width: targetDisplay.bounds.width * 2,
            height: targetDisplay.bounds.height * 2,
            x: targetDisplayX + targetDisplay.bounds.width,
            y: targetDisplayY
          });

          await waitForDisplayPositioned(targetDisplayX + targetDisplay.bounds.width, targetDisplayY, 3);

          // Bounds for the test window on the virtual target display
          const initialBounds = {
            width: 400,
            height: 300,
            x: targetDisplay.workArea.x + 100,
            y: targetDisplay.workArea.y + 100
          };

          await createAndSaveWindowState(preferencesPath, windowName, initialBounds);

          // Destroy the target display and wait for the higher resolution display to take its place
          virtualDisplay.destroy(targetDisplayId);
          while (screen.getAllDisplays().length > 2) await setTimeout(1000);

          // Restore window
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const restoredBounds = w.getBounds();

          // Window should maintain same x, y, width, height as the display got bigger
          expectBoundsEqual(restoredBounds, initialBounds);

          w.destroy();
          virtualDisplay.destroy(higherResDisplayId);
        });

        it('should reposition and resize window when target display resolution decreases', async () => {
          const targetDisplayX = primaryDisplay.bounds.x + primaryDisplay.bounds.width;
          const targetDisplayY = primaryDisplay.bounds.y;
          // Create initial virtual display with high resolution
          const targetDisplayId = createDisplay({
            width: 2560,
            height: 1440,
            x: targetDisplayX,
            y: targetDisplayY
          });

          const targetDisplay = await waitForDisplayPositioned(targetDisplayX, targetDisplayY, 2);

          // Create a new virtual display with half the resolution of the target display shifted down
          const lowerResDisplayId = createDisplay({
            width: targetDisplay.bounds.width / 2,
            height: targetDisplay.bounds.height / 2,
            x: targetDisplayX + targetDisplay.bounds.width,
            y: targetDisplay.bounds.height / 2
          });

          await waitForDisplayPositioned(
            targetDisplayX + targetDisplay.bounds.width,
            targetDisplay.bounds.height / 2,
            3
          );

          // Bounds that would overflow on a smaller display
          const initialBounds = {
            x: targetDisplay.workArea.x,
            y: targetDisplay.workArea.y,
            width: targetDisplay.bounds.width,
            height: targetDisplay.bounds.height
          };

          await createAndSaveWindowState(preferencesPath, windowName, initialBounds);

          // Destroy and and wait for the lower resolution display to take its place
          virtualDisplay.destroy(targetDisplayId);
          while (screen.getAllDisplays().length > 2) await setTimeout(1000);

          // We expect the display to be shifted down as we set y: targetDisplay.bounds.height / 2 earlier
          const smallerDisplay = screen.getDisplayNearestPoint({
            x: targetDisplayX,
            y: targetDisplay.bounds.height / 2
          });

          // Restore window
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          const restoredBounds = w.getBounds();

          // Window should be repositioned to be entirely visible on smaller display
          expect(restoredBounds.x).toBeGreaterThanOrEqual(smallerDisplay.workArea.x);
          expect(restoredBounds.y).toBeGreaterThanOrEqual(smallerDisplay.workArea.y);
          expect(restoredBounds.x + restoredBounds.width).toBeLessThanOrEqual(
            smallerDisplay.workArea.x + smallerDisplay.workArea.width
          );
          expect(restoredBounds.y + restoredBounds.height).toBeLessThanOrEqual(
            smallerDisplay.workArea.y + smallerDisplay.workArea.height
          );

          w.destroy();
          virtualDisplay.destroy(lowerResDisplayId);
        });
      });
    });
    describe('event emitters', () => {
      const preferencesPath = path.join(app.getPath('userData'), 'Local State');
      const windowName = 'test-restore-window';

      it('should emit persisted-state-restored when windowStatePersistence is enabled and state exists', async () => {
        await createAndSaveWindowState(preferencesPath, windowName, { width: 300, height: 200 });

        const restoredPromise = new Promise<void>((resolve) => {
          const w = new BrowserWindow({
            name: windowName,
            windowStatePersistence: true,
            show: false
          });

          w.once('persisted-state-restored', () => {
            resolve();
            w.destroy();
          });
        });

        await restoredPromise;
      });

      it('should not emit persisted-state-restored when windowStatePersistence is disabled', async () => {
        await createAndSaveWindowState(preferencesPath, windowName, { width: 300, height: 200 });

        let eventEmitted = false;

        const w = new BrowserWindow({
          name: windowName,
          windowStatePersistence: false,
          show: false
        });

        w.on('persisted-state-restored', () => {
          eventEmitted = true;
        });

        // Wait for the event to be emitted for 5 seconds
        await setTimeout(5000);

        expect(eventEmitted).toBe(false);
        w.destroy();
      });

      it('should not emit persisted-state-restored when no window state exists on disk', async () => {
        // Clear any existing state to ensure no state exists
        BrowserWindow.clearPersistedState(windowName);

        let eventEmitted = false;

        const w = new BrowserWindow({
          name: windowName,
          windowStatePersistence: true,
          show: false
        });

        w.on('persisted-state-restored', () => {
          eventEmitted = true;
        });

        // Wait for the event to be emitted for 5 seconds
        await setTimeout(5000);

        expect(eventEmitted).toBe(false);
        w.destroy();
      });
    });
  });
});
