import { BrowserWindow, session, ipcMain, app, type WebContents } from 'electron/main';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { once } from 'node:events';
import * as http from 'node:http';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import * as url from 'node:url';

import { emittedUntil } from './lib/events-helpers.ts';
import { parseBasicAuth } from './lib/net-helpers.ts';
import { HexColors, ScreenCapture, hasCapturableScreen } from './lib/screen-helpers.ts';
import {
  ifit,
  ifdescribe,
  defer,
  focusWebContents,
  itremote,
  useRemoteContext,
  listen,
  waitUntil
} from './lib/spec-helpers.ts';
import { closeAllWindows } from './lib/window-helpers.ts';

declare let WebView: any;
const features = process._linkedBinding('electron_common_features');

async function loadWebView(
  w: WebContents,
  attributes: Record<string, string>,
  opts?: { openDevTools?: boolean; waitForLoad?: boolean }
): Promise<void> {
  const { openDevTools, waitForLoad } = {
    openDevTools: false,
    waitForLoad: true,
    ...opts
  };
  await w.executeJavaScript(`
    new Promise((resolve, reject) => {
      const webview = new WebView()
      webview.id = 'webview'
      for (const [k, v] of Object.entries(${JSON.stringify(attributes)})) {
        webview.setAttribute(k, v)
      }
      document.body.appendChild(webview)
      webview.addEventListener('dom-ready', () => {
        if (${openDevTools}) {
          webview.openDevTools()
        }
      })
      if (${waitForLoad}) {
        webview.addEventListener('did-finish-load', () => {
          resolve()
        })
      } else {
        resolve()
      }
    })
  `);
}
async function loadWebViewAndWaitForEvent(
  w: WebContents,
  attributes: Record<string, string>,
  eventName: string
): Promise<any> {
  return await w.executeJavaScript(`new Promise((resolve, reject) => {
    const webview = new WebView()
    webview.id = 'webview'
    for (const [k, v] of Object.entries(${JSON.stringify(attributes)})) {
      webview.setAttribute(k, v)
    }
    webview.addEventListener(${JSON.stringify(eventName)}, (e) => resolve({...e}), {once: true})
    document.body.appendChild(webview)
  })`);
}
// Resolves with the first console message from the page, ignoring the
// "Electron Security Warning" messages the guest logs when it finishes
// loading (the fixtures have no CSP).
async function loadWebViewAndWaitForMessage(w: WebContents, attributes: Record<string, string>): Promise<string> {
  return await w.executeJavaScript(`new Promise((resolve, reject) => {
    const webview = new WebView()
    webview.id = 'webview'
    for (const [k, v] of Object.entries(${JSON.stringify(attributes)})) {
      webview.setAttribute(k, v)
    }
    const onMessage = (e) => {
      if (e.message.startsWith('Electron Security Warning')) return
      webview.removeEventListener('console-message', onMessage)
      resolve(e.message)
    }
    webview.addEventListener('console-message', onMessage)
    document.body.appendChild(webview)
  })`);
}

describe('<webview> tag', () => {
  const fixtures = path.join(import.meta.dirname, 'fixtures');
  const blankPageUrl = url.pathToFileURL(path.join(fixtures, 'pages', 'blank.html')).toString();

  function hideChildWindows(e: any, wc: WebContents) {
    wc.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: false
      }
    }));
  }

  beforeAll(() => {
    app.on('web-contents-created', hideChildWindows);
  });

  afterAll(() => {
    app.off('web-contents-created', hideChildWindows);
  });

  describe('behavior', () => {
    afterEach(closeAllWindows);

    it('works without script tag in page', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'webview-no-script.html'));
      await once(ipcMain, 'pong');
    });

    it('works with sandbox', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          sandbox: true
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'webview-isolated.html'));
      await once(ipcMain, 'pong');
    });

    it('works with contextIsolation', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          contextIsolation: true
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'webview-isolated.html'));
      await once(ipcMain, 'pong');
    });

    it('works with contextIsolation + sandbox', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          contextIsolation: true,
          sandbox: true
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'webview-isolated.html'));
      await once(ipcMain, 'pong');
    });

    // Regression test for https://github.com/electron/electron/issues/53989
    it('can be removed from the DOM and re-inserted after its guest has loaded', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          contextIsolation: true
        }
      });
      await w.loadURL('about:blank');
      const { error, firstId, secondId } = await w.webContents.executeJavaScript(`new Promise((resolve) => {
        const webview = new WebView();
        webview.setAttribute('src', 'data:text/html,<h1>guest</h1>');
        webview.addEventListener('did-finish-load', () => {
          const firstId = webview.getWebContentsId();
          // disconnectedCallback runs as a custom element reaction inside
          // remove(); anything it throws is reported to window 'error'.
          let error = null;
          const onError = (e) => { error = e.message; };
          window.addEventListener('error', onError);
          webview.remove();
          window.removeEventListener('error', onError);
          if (error) {
            resolve({ error });
            return;
          }
          // Putting the element back creates a fresh guest.
          webview.addEventListener('did-finish-load', () => {
            resolve({ error, firstId, secondId: webview.getWebContentsId() });
          }, { once: true });
          document.body.appendChild(webview);
        }, { once: true });
        document.body.appendChild(webview);
      })`);
      expect(error).toBeNull();
      expect(secondId).toBeTypeOf('number');
      expect(secondId).not.toBe(firstId);
    });

    it('works with Trusted Types', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'webview-trusted-types.html'));
      await once(ipcMain, 'pong');
    });

    it('is disabled by default', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          preload: path.join(fixtures, 'module', 'preload-webview.js'),
          nodeIntegration: true
        }
      });

      const webview = once(ipcMain, 'webview');
      w.loadFile(path.join(fixtures, 'pages', 'webview-no-script.html'));
      const [, type] = await webview;

      expect(type, 'WebView still exists').toBe('undefined');
    });
  });

  // The guest's visibility follows whether the embedder window is actually on
  // screen, so this needs the screen to itself (see the BrowserWindow
  // visibilityState specs): on macOS a window from another spec worker can
  // occlude this one and hide the guest.
  ifdescribe(process.platform !== 'win32')('document.visibilityState/hidden', { tags: ['serial'] }, () => {
    afterEach(() => {
      ipcMain.removeAllListeners('pong');
    });

    afterEach(closeAllWindows);

    // The guest reports its state when its script runs and on every
    // visibilitychange. Wait for the expected state rather than taking the
    // next report: the guest can run its script while it is still being
    // attached, before the embedder has shown it, and report 'hidden' first.
    const guestVisibility = (state: 'visible' | 'hidden') =>
      emittedUntil(ipcMain, 'pong', (_event: unknown, visibilityState: string) => visibilityState === state);

    it('follows the embedder window when it is hidden and shown again', async () => {
      const w = new BrowserWindow({
        width: 100,
        height: 100,
        webPreferences: { webviewTag: true, nodeIntegration: true, contextIsolation: false }
      });
      const initiallyVisible = guestVisibility('visible');
      w.loadFile(path.join(fixtures, 'pages', 'webview-visibilitychange.html'));
      {
        const [, , hidden] = await initiallyVisible;
        expect(hidden).toBe(false);
      }

      const hiddenState = guestVisibility('hidden');
      w.hide();
      {
        const [, , hidden] = await hiddenState;
        expect(hidden).toBe(true);
      }

      const visibleState = guestVisibility('visible');
      w.show();
      {
        const [, , hidden] = await visibleState;
        expect(hidden).toBe(false);
      }
    });
  });

  describe('did-attach-webview event', () => {
    afterEach(closeAllWindows);
    it('is emitted when a webview has been attached', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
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

  describe('did-attach event', () => {
    afterEach(closeAllWindows);
    it('is emitted when a webview has been attached', async () => {
      const w = new BrowserWindow({
        webPreferences: {
          webviewTag: true
        }
      });
      await w.loadURL('about:blank');
      const message = await w.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const webview = new WebView()
        webview.setAttribute('src', 'about:blank')
        webview.addEventListener('did-attach', (e) => {
          resolve('ok')
        })
        document.body.appendChild(webview)
      })`);
      expect(message).toBe('ok');
    });
  });

  describe('did-change-theme-color event', () => {
    afterEach(closeAllWindows);
    it('emits when theme color changes', async () => {
      const w = new BrowserWindow({
        webPreferences: {
          webviewTag: true
        }
      });
      await w.loadURL('about:blank');
      const src = url.format({
        pathname: `${fixtures.replaceAll('\\', '/')}/pages/theme-color.html`,
        protocol: 'file',
        slashes: true
      });
      const message = await w.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const webview = new WebView()
        webview.setAttribute('src', '${src}')
        webview.addEventListener('did-change-theme-color', (e) => {
          resolve('ok')
        })
        document.body.appendChild(webview)
      })`);
      expect(message).toBe('ok');
    });
  });

  describe('devtools', () => {
    afterEach(closeAllWindows);
    // FIXME: This test is flaky on WOA, so skip it there.
    ifit(process.platform !== 'win32' || process.arch !== 'arm64')(
      'loads devtools extensions registered on the parent window',
      async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            webviewTag: true,
            nodeIntegration: true,
            contextIsolation: false
          }
        });
        w.webContents.session.removeExtension('foo');

        const extensionPath = path.join(import.meta.dirname, 'fixtures', 'devtools-extensions', 'foo');
        await w.webContents.session.loadExtension(extensionPath, {
          allowFileAccess: true
        });

        await w.loadFile(path.join(import.meta.dirname, 'fixtures', 'pages', 'webview-devtools.html'));
        let childWebContentsId = 0;
        const ac = new AbortController();
        const answerPromise = once(ipcMain, 'answer');
        const pollDevTools = (async () => {
          let webContents: WebContents;
          try {
            [, webContents] = (await once(app, 'web-contents-created', { signal: ac.signal })) as [any, WebContents];
            childWebContentsId = webContents.id;
            await once(webContents, 'devtools-opened', { signal: ac.signal });
          } catch {
            return;
          }
          const showLastPanel = `(async () => {
            const { InspectorView } = await import('./ui/legacy/legacy.js');
            const instance = InspectorView.InspectorView.instance();
            const tabs = instance.tabbedPane.tabs;
            instance.showPanel(tabs[tabs.length - 1].id);
          })()`;
          while (!ac.signal.aborted && !webContents.isDestroyed()) {
            try {
              await setTimeout(100, undefined, { signal: ac.signal });
            } catch {
              return;
            }
            if (
              webContents.isDestroyed() ||
              !webContents.devToolsWebContents ||
              webContents.devToolsWebContents.isDestroyed()
            ) {
              return;
            }
            try {
              await webContents.devToolsWebContents.executeJavaScript(showLastPanel);
            } catch {
              // DevTools may still be initializing or closing.
            }
          }
        })();
        try {
          await loadWebView(
            w.webContents,
            {
              nodeintegration: 'on',
              webpreferences: 'contextIsolation=no',
              src: `file://${path.join(import.meta.dirname, 'fixtures', 'blank.html')}`
            },
            { openDevTools: true, waitForLoad: false }
          );

          const [, { runtimeId, tabId }] = await answerPromise;
          expect(runtimeId).toMatch(/^[a-z]{32}$/);
          expect(tabId).toBe(childWebContentsId);
          await w.webContents.executeJavaScript('webview.closeDevTools()');
        } finally {
          ac.abort();
          await pollDevTools;
        }
      }
    );
  });

  describe('zoom behavior', () => {
    const zoomScheme = standardScheme;
    const webviewSession = session.fromPartition('webview-temp');

    afterEach(closeAllWindows);

    beforeAll(() => {
      const protocol = webviewSession.protocol;
      protocol.registerStringProtocol(zoomScheme, (request, respond) => {
        respond('hello');
      });
    });

    afterAll(() => {
      const protocol = webviewSession.protocol;
      protocol.unregisterProtocol(zoomScheme);
    });

    it('inherits the zoomFactor of the parent window', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          zoomFactor: 1.2,
          contextIsolation: false
        }
      });
      const zoomEventPromise = once(ipcMain, 'webview-parent-zoom-level');
      w.loadFile(path.join(fixtures, 'pages', 'webview-zoom-factor.html'));

      const [, zoomFactor, zoomLevel] = await zoomEventPromise;
      expect(zoomFactor).toBe(1.2);
      expect(zoomLevel).toBe(1);
    });

    it('maintains the zoom level for a given host in the same session after navigation', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      const zoomPromise = new Promise<void>((resolve) => {
        ipcMain.on('webview-zoom-persist-level', (_event, values) => {
          resolve(values);
        });
      });

      w.loadFile(path.join(fixtures, 'pages', 'webview-zoom-change-persist-host.html'));

      await expect(zoomPromise).resolves.toEqual({
        initialZoomLevel: 2,
        switchZoomLevel: 3,
        finalZoomLevel: 2
      });
    });

    it('maintains zoom level on navigation', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          zoomFactor: 1.2,
          contextIsolation: false
        }
      });
      const promise = new Promise<void>((resolve) => {
        ipcMain.on('webview-zoom-level', (event, zoomLevel, zoomFactor, newHost, final) => {
          if (!newHost) {
            expect(zoomFactor).toBe(1.44);
            expect(zoomLevel).toBe(2.0);
          } else {
            expect(zoomFactor).toBe(1.2);
            expect(zoomLevel).toBe(1);
          }

          if (final) {
            resolve();
          }
        });
      });

      w.loadFile(path.join(fixtures, 'pages', 'webview-custom-zoom-level.html'));

      await promise;
    });

    it('maintains zoom level when navigating within same page', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          zoomFactor: 1.2,
          contextIsolation: false
        }
      });
      const promise = new Promise<void>((resolve) => {
        ipcMain.on('webview-zoom-in-page', (event, zoomLevel, zoomFactor, final) => {
          expect(zoomFactor).toBe(1.44);
          expect(zoomLevel).toBe(2.0);

          if (final) {
            resolve();
          }
        });
      });

      w.loadFile(path.join(fixtures, 'pages', 'webview-in-page-navigate.html'));

      await promise;
    });

    it('inherits zoom level for the origin when available', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          zoomFactor: 1.2,
          contextIsolation: false
        }
      });
      w.loadFile(path.join(fixtures, 'pages', 'webview-origin-zoom-level.html'));

      const [, zoomLevel] = await once(ipcMain, 'webview-origin-zoom-level');
      expect(zoomLevel).toBe(2.0);
    });

    it('does not crash when navigating with zoom level inherited from parent', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          zoomFactor: 1.2,
          session: webviewSession,
          contextIsolation: false
        }
      });
      const attachPromise = once(w.webContents, 'did-attach-webview') as Promise<[any, WebContents]>;
      const readyPromise = once(ipcMain, 'dom-ready');
      w.loadFile(path.join(fixtures, 'pages', 'webview-zoom-inherited.html'));
      const [, webview] = await attachPromise;
      await readyPromise;
      expect(webview.getZoomFactor()).toBe(1.2);
      await w.loadURL(`${zoomScheme}://host1`);
    });

    it('does not crash when changing zoom level after webview is destroyed', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          session: webviewSession,
          contextIsolation: false
        }
      });
      const attachPromise = once(w.webContents, 'did-attach-webview') as Promise<[any, WebContents]>;
      await w.loadFile(path.join(fixtures, 'pages', 'webview-zoom-inherited.html'));
      await attachPromise;
      await w.webContents.executeJavaScript('view.remove()');
      w.webContents.setZoomLevel(0.5);
    });

    describe('zoom mode', () => {
      let partitionCount = 0;

      // Loads a window with an attached <webview>. Both get their own
      // in-memory session so zoom levels stored per host by other tests
      // cannot leak in, leaving embedder -> guest zoom inheritance as the only
      // way the guest's zoom level can change.
      const loadEmbedderAndGuest = async (): Promise<{ embedder: WebContents; guest: WebContents }> => {
        const id = ++partitionCount;
        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            webviewTag: true,
            session: session.fromPartition(`webview-zoom-mode-embedder-${id}`)
          }
        });
        await w.loadURL(blankPageUrl);
        const attachPromise = once(w.webContents, 'did-attach-webview') as Promise<[any, WebContents]>;
        await loadWebView(w.webContents, {
          src: url.pathToFileURL(path.join(fixtures, 'pages', 'a.html')).toString(),
          partition: `webview-zoom-mode-guest-${id}`
        });
        const [, guest] = await attachPromise;
        expect(w.webContents.getZoomLevel()).toBe(0);
        expect(guest.getZoomLevel()).toBe(0);
        return { embedder: w.webContents, guest };
      };

      // Page zoom scales window.devicePixelRatio, so reading it back from the
      // renderer (relative to its value at zoom level 0) shows the zoom the
      // page actually rendered at, not just the level the zoom controller
      // tracks. This matters for manual mode, where the two differ.
      const getDevicePixelRatio = (wc: WebContents): Promise<number> => wc.executeJavaScript('window.devicePixelRatio');
      const waitForRenderedZoomFactor = (wc: WebContents, baseDpr: number, factor: number) =>
        waitUntil(async () => Math.abs((await getDevicePixelRatio(wc)) / baseDpr - factor) < 0.01);

      // Serves a page on a site other than the guest's initial file: page, and
      // stores per-host zoom level 2 for it in |ses| via a throwaway
      // default-mode window. Navigating the guest there is cross-site, so the
      // primary main frame's RenderFrameHost is replaced.
      const serveZoomedOrigin = async (ses: Electron.Session) => {
        const server = http.createServer((req, res) => {
          res.end('hello');
        });
        const { url: serverUrl } = await listen(server);
        defer(() => server.close());
        const origin = serverUrl.replace('127.0.0.1', 'localhost');

        const seed = new BrowserWindow({ show: false, webPreferences: { session: ses } });
        await seed.loadURL(origin);
        seed.webContents.setZoomLevel(2);
        expect(seed.webContents.getZoomLevel()).toBe(2);
        seed.close();

        // Control: a fresh default-mode window in the same session picks the
        // stored level up, so a guest that does not has really ignored it.
        const control = new BrowserWindow({ show: false, webPreferences: { session: ses } });
        await control.loadURL(origin);
        expect(control.webContents.getZoomLevel()).toBe(2);
        control.close();

        return origin;
      };

      for (const embedderMode of ['default', 'isolated'] as const) {
        // An embedder in isolated mode uses temporary (per-webContents) zoom
        // levels, which reach the guest through a different code path than
        // the per-host zoom levels of a default-mode embedder.
        describe(`when the embedder is in ${embedderMode} zoom mode`, () => {
          // Zooms the embedder and waits until its own page has rendered at
          // the new level, by which point any zoom the guest inherits has
          // been dispatched too.
          const zoomEmbedder = async (embedder: WebContents, embedderBaseDpr: number) => {
            embedder.setZoomLevel(2);
            expect(embedder.getZoomLevel()).toBe(2);
            await waitForRenderedZoomFactor(embedder, embedderBaseDpr, 1.44);
          };

          it('a webview in default zoom mode follows the embedder zoom level', async () => {
            const { embedder, guest } = await loadEmbedderAndGuest();
            embedder.setZoomMode(embedderMode);
            const embedderBaseDpr = await getDevicePixelRatio(embedder);
            const guestBaseDpr = await getDevicePixelRatio(guest);
            expect(guest.getZoomMode()).toBe('default');

            await zoomEmbedder(embedder, embedderBaseDpr);
            expect(guest.getZoomLevel()).toBe(2);
            await waitForRenderedZoomFactor(guest, guestBaseDpr, 1.44);
          });

          it('a webview in isolated zoom mode keeps its own zoom level', async () => {
            const { embedder, guest } = await loadEmbedderAndGuest();
            embedder.setZoomMode(embedderMode);
            const embedderBaseDpr = await getDevicePixelRatio(embedder);
            const guestBaseDpr = await getDevicePixelRatio(guest);

            guest.setZoomMode('isolated');
            guest.setZoomLevel(1);
            expect(guest.getZoomLevel()).toBe(1);
            await waitForRenderedZoomFactor(guest, guestBaseDpr, 1.2);

            await zoomEmbedder(embedder, embedderBaseDpr);
            expect(guest.getZoomLevel()).toBe(1);
            expect(Math.abs((await getDevicePixelRatio(guest)) / guestBaseDpr - 1.2)).toBeLessThanOrEqual(0.01);
          });

          it('a webview in manual zoom mode is not zoomed by the embedder', async () => {
            const { embedder, guest } = await loadEmbedderAndGuest();
            embedder.setZoomMode(embedderMode);
            const embedderBaseDpr = await getDevicePixelRatio(embedder);
            const guestBaseDpr = await getDevicePixelRatio(guest);

            guest.setZoomMode('manual');
            guest.setZoomLevel(1);
            // Manual mode tracks the level but leaves the page unzoomed.
            expect(guest.getZoomLevel()).toBe(1);
            expect(Math.abs((await getDevicePixelRatio(guest)) / guestBaseDpr - 1)).toBeLessThanOrEqual(0.01);

            await zoomEmbedder(embedder, embedderBaseDpr);
            expect(guest.getZoomLevel()).toBe(1);
            expect(Math.abs((await getDevicePixelRatio(guest)) / guestBaseDpr - 1)).toBeLessThanOrEqual(0.01);
          });

          it('a webview in disabled zoom mode stays at the default zoom level', async () => {
            const { embedder, guest } = await loadEmbedderAndGuest();
            embedder.setZoomMode(embedderMode);
            const embedderBaseDpr = await getDevicePixelRatio(embedder);
            const guestBaseDpr = await getDevicePixelRatio(guest);

            guest.setZoomMode('disabled');
            guest.setZoomLevel(1);
            expect(guest.getZoomLevel()).toBe(0);

            await zoomEmbedder(embedder, embedderBaseDpr);
            expect(guest.getZoomLevel()).toBe(0);
            expect(Math.abs((await getDevicePixelRatio(guest)) / guestBaseDpr - 1)).toBeLessThanOrEqual(0.01);
          });

          it('a webview in disabled zoom mode stays at the default zoom level after navigating to an origin with a stored zoom level', async () => {
            const { embedder, guest } = await loadEmbedderAndGuest();
            embedder.setZoomMode(embedderMode);
            const zoomedOrigin = await serveZoomedOrigin(guest.session);

            guest.setZoomMode('disabled');
            expect(guest.getZoomLevel()).toBe(0);
            const guestBaseDpr = await getDevicePixelRatio(guest);

            // Temporary zoom levels are per RenderFrameHost, so the level
            // pinned by disabled mode must be re-applied to the frame created
            // for the cross-site navigation, or the stored per-host level for
            // the new origin takes effect.
            await guest.loadURL(zoomedOrigin);
            expect(guest.getZoomMode()).toBe('disabled');
            expect(guest.getZoomLevel()).toBe(0);
            expect(Math.abs((await getDevicePixelRatio(guest)) / guestBaseDpr - 1)).toBeLessThanOrEqual(0.01);
          });
        });
      }
    });
  });

  describe('requestFullscreen from webview', { tags: ['serial'] }, () => {
    afterEach(closeAllWindows);
    async function loadWebViewWindow(): Promise<[BrowserWindow, WebContents]> {
      const w = new BrowserWindow({
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      const attachPromise = once(w.webContents, 'did-attach-webview') as Promise<[any, WebContents]>;
      const loadPromise = once(w.webContents, 'did-finish-load');
      const readyPromise = once(ipcMain, 'webview-ready');

      w.loadFile(path.join(import.meta.dirname, 'fixtures', 'webview', 'fullscreen', 'main.html'));

      const [, webview] = await attachPromise;
      await Promise.all([readyPromise, loadPromise]);

      return [w, webview];
    }

    afterEach(async () => {
      // The leaving animation is un-observable but can interfere with future tests
      // Specifically this is async on macOS but can be on other platforms too
      await setTimeout(1000);

      await closeAllWindows();
    });

    ifit(process.platform !== 'darwin')('should make parent frame element fullscreen too (non-macOS)', async () => {
      const [w, webview] = await loadWebViewWindow();
      expect(await w.webContents.executeJavaScript('isIframeFullscreen()')).toBe(false);

      const parentFullscreen = once(ipcMain, 'fullscreenchange');
      await webview.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
      await parentFullscreen;

      expect(await w.webContents.executeJavaScript('isIframeFullscreen()')).toBe(true);

      const close = once(w, 'closed');
      w.close();
      await close;
    });

    ifit(process.platform === 'darwin')('should make parent frame element fullscreen too (macOS)', async () => {
      const [w, webview] = await loadWebViewWindow();
      expect(await w.webContents.executeJavaScript('isIframeFullscreen()')).toBe(false);

      const parentFullscreen = once(ipcMain, 'fullscreenchange');
      const enterHTMLFS = once(w.webContents, 'enter-html-full-screen');
      const leaveHTMLFS = once(w.webContents, 'leave-html-full-screen');

      await webview.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
      expect(await w.webContents.executeJavaScript('isIframeFullscreen()')).toBe(true);

      await webview.executeJavaScript('document.exitFullscreen()');
      await Promise.all([enterHTMLFS, leaveHTMLFS, parentFullscreen]);

      const close = once(w, 'closed');
      w.close();
      await close;
    });

    // FIXME(zcbenz): Fullscreen events do not work on Linux.
    ifit(process.platform !== 'linux')('exiting fullscreen should unfullscreen window', async () => {
      const [w, webview] = await loadWebViewWindow();
      const enterFullScreen = once(w, 'enter-full-screen');
      await webview.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
      await enterFullScreen;

      const leaveFullScreen = once(w, 'leave-full-screen');
      await webview.executeJavaScript('document.exitFullscreen()', true);
      await leaveFullScreen;
      await setTimeout();
      expect(w.isFullScreen()).toBe(false);

      const close = once(w, 'closed');
      w.close();
      await close;
    });

    it('pressing ESC should unfullscreen window', async () => {
      const [w, webview] = await loadWebViewWindow();
      const enterFullScreen = once(w, 'enter-full-screen');
      await webview.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
      await enterFullScreen;

      const leaveFullScreen = once(w, 'leave-full-screen');
      webview.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      await leaveFullScreen;
      await setTimeout(1000);
      expect(w.isFullScreen()).toBe(false);

      const close = once(w, 'closed');
      w.close();
      await close;
    });

    it('pressing ESC should emit the leave-html-full-screen event', async () => {
      // Shown, so that the webview can be focused below.
      const w = new BrowserWindow({
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });

      const didAttachWebview = once(w.webContents, 'did-attach-webview') as Promise<[any, WebContents]>;
      w.loadFile(path.join(fixtures, 'pages', 'webview-did-attach-event.html'));

      const [, webContents] = await didAttachWebview;

      // Chromium refuses requestFullscreen() from a page that doesn't have focus,
      // even with a user gesture.
      // So focus the window and then the <webview> element until the guest page reports focus,
      // focusing the window again on each poll in case it has lost OS focus since.
      // On macOS, webContents.focus() only activates the app when no other app is active,
      // and earlier fullscreen specs can leave another app frontmost,
      // so take activation first.
      if (process.platform === 'darwin') app.focus({ steal: true });
      await focusWebContents(w.webContents);
      await waitUntil(
        async () => {
          w.webContents.focus();
          await w.webContents.executeJavaScript("document.querySelector('webview').focus()");
          return await webContents.executeJavaScript('document.hasFocus()');
        },
        { rate: 100 }
      );

      const enterFSWindow = once(w, 'enter-html-full-screen');
      const enterFSWebview = once(webContents, 'enter-html-full-screen');
      await webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
      await enterFSWindow;
      await enterFSWebview;

      const leaveFSWindow = once(w, 'leave-html-full-screen');
      const leaveFSWebview = once(webContents, 'leave-html-full-screen');
      webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      await leaveFSWebview;
      await leaveFSWindow;

      const close = once(w, 'closed');
      w.close();
      await close;
    });

    it('should support user gesture', async () => {
      const [w, webview] = await loadWebViewWindow();

      const waitForEnterHtmlFullScreen = once(webview, 'enter-html-full-screen');

      const jsScript = "document.querySelector('video').webkitRequestFullscreen()";
      await webview.executeJavaScript(jsScript, true);

      await waitForEnterHtmlFullScreen;

      const close = once(w, 'closed');
      w.close();
      await close;
    });
  });

  describe('child windows', () => {
    let w: BrowserWindow;
    beforeEach(async () => {
      w = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: true, webviewTag: true, contextIsolation: false }
      });
      // Cross-scripting the popup requires it to share the webview's
      // unsandboxed process, so opt the child out of the default sandbox.
      w.webContents.on('did-attach-webview', (_event, webviewContents) => {
        webviewContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: { sandbox: false } }
        }));
      });
      await w.loadURL('about:blank');
    });
    afterEach(closeAllWindows);

    it('opens window of about:blank with cross-scripting enabled', async () => {
      const answer = once(ipcMain, 'answer');
      // Don't wait for loading to finish.
      await loadWebView(
        w.webContents,
        {
          allowpopups: 'on',
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${path.join(fixtures, 'api', 'native-window-open-blank.html')}`
        },
        { waitForLoad: false }
      );

      const [, content] = await answer;
      expect(content).toBe('Hello');
    });

    it('opens window of same domain with cross-scripting enabled', async () => {
      const answer = once(ipcMain, 'answer');
      // Don't wait for loading to finish.
      await loadWebView(
        w.webContents,
        {
          allowpopups: 'on',
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${path.join(fixtures, 'api', 'native-window-open-file.html')}`
        },
        { waitForLoad: false }
      );

      const [, content] = await answer;
      expect(content).toBe('Hello');
    });

    it('returns null from window.open when allowpopups is not set', async () => {
      const answer = once(ipcMain, 'answer');
      // Don't wait for loading to finish.
      await loadWebView(
        w.webContents,
        {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${path.join(fixtures, 'api', 'native-window-open-no-allowpopups.html')}`
        },
        { waitForLoad: false }
      );

      const [, { windowOpenReturnedNull }] = await answer;
      expect(windowOpenReturnedNull).toBe(true);
    });

    it('blocks accessing cross-origin frames', async () => {
      const answer = once(ipcMain, 'answer');
      // Don't wait for loading to finish.
      await loadWebView(
        w.webContents,
        {
          allowpopups: 'on',
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${path.join(fixtures, 'api', 'native-window-open-cross-origin.html')}`
        },
        { waitForLoad: false }
      );

      const [, content] = await answer;
      const expectedContent =
        /Failed to read a named property 'toString' from 'Location': Blocked a frame with origin "(.*?)" from accessing a cross-origin frame./;

      expect(content).toMatch(expectedContent);
    });

    it('emits a browser-window-created event', async () => {
      const created = once(app, 'browser-window-created');
      // Don't wait for loading to finish.
      await loadWebView(
        w.webContents,
        {
          allowpopups: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/window-open.html`
        },
        { waitForLoad: false }
      );

      await created;
    });

    it('emits a web-contents-created event', async () => {
      const webContentsCreated = emittedUntil(
        app,
        'web-contents-created',
        (event: Electron.Event, contents: Electron.WebContents) => contents.getType() === 'window'
      );

      await loadWebView(
        w.webContents,
        {
          allowpopups: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/window-open.html`
        },
        { waitForLoad: false }
      );

      await webContentsCreated;
    });

    it('does not crash when creating window with noopener', async () => {
      const created = once(app, 'browser-window-created');
      await loadWebView(
        w.webContents,
        {
          allowpopups: 'on',
          src: `file://${path.join(fixtures, 'api', 'native-window-open-noopener.html')}`
        },
        { waitForLoad: false }
      );
      await created;
    });
  });

  describe('webpreferences attribute', () => {
    let w: BrowserWindow;
    beforeEach(async () => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, webviewTag: true } });
      await w.loadURL('about:blank');
    });
    afterEach(closeAllWindows);

    it('can enable context isolation', async () => {
      const isolatedWorld = once(ipcMain, 'isolated-world');
      await loadWebView(
        w.webContents,
        {
          allowpopups: 'yes',
          preload: `file://${fixtures}/api/isolated-preload.js`,
          src: `file://${fixtures}/api/isolated.html`,
          webpreferences: 'contextIsolation=yes'
        },
        { waitForLoad: false }
      );

      const [, data] = await isolatedWorld;
      expect(data).toEqual({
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
      });
    });
  });

  describe('webpreferences inheritance', () => {
    afterEach(closeAllWindows);

    // The guest page spins up a dedicated Worker and reports back, via the
    // console, whether that Worker has access to Node's `require`.
    const guestSrc =
      'data:text/html,' +
      encodeURIComponent(`<script>
      const src = 'try { postMessage(typeof require) } catch (e) { postMessage("err") }';
      const wk = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      wk.onmessage = (e) => console.log('WORKER_REQUIRE:' + e.data);
    </script>`);

    async function workerRequireTypeof(w: BrowserWindow, webpreferences: string): Promise<string> {
      await w.loadURL('about:blank');
      return w.webContents.executeJavaScript(`new Promise((resolve) => {
        const webview = new WebView()
        webview.setAttribute('src', ${JSON.stringify(guestSrc)})
        webview.setAttribute('webpreferences', ${JSON.stringify(webpreferences)})
        webview.addEventListener('console-message', (e) => {
          if (e.message.startsWith('WORKER_REQUIRE:')) {
            resolve(e.message.slice('WORKER_REQUIRE:'.length))
          }
        })
        document.body.appendChild(webview)
      })`);
    }

    it('does not let the webpreferences attribute grant a worker Node access the embedder lacks', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          sandbox: false,
          nodeIntegration: false,
          contextIsolation: true
        }
      });
      const typeofRequire = await workerRequireTypeof(w, 'nodeIntegrationInWorker=yes');
      expect(typeofRequire).toBe('undefined');
    });

    it('keeps a guest worker free of Node when the embedder is sandboxed', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true
        }
      });
      const typeofRequire = await workerRequireTypeof(w, 'nodeIntegrationInWorker=yes');
      expect(typeofRequire).toBe('undefined');
    });
  });

  describe('webpreferences attribute', () => {
    const WINDOW_BACKGROUND_COLOR = '#55ccbb';

    let w: BrowserWindow;
    beforeAll(async () => {
      w = new BrowserWindow({
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      await w.loadURL(`file://${fixtures}/pages/flex-webview.html`);
      w.setBackgroundColor(WINDOW_BACKGROUND_COLOR);
    });
    afterEach(async () => {
      await w.webContents.executeJavaScript(`{
        for (const el of document.querySelectorAll('webview')) el.remove();
      }`);
    });
    afterAll(() => w.close());

    ifit(hasCapturableScreen())('is transparent by default', { tags: ['serial'] }, async () => {
      await loadWebView(w.webContents, {
        src: 'data:text/html,foo'
      });

      const capture = ScreenCapture.forWindow(w);
      await capture.expectColorAtCenterMatches(WINDOW_BACKGROUND_COLOR);
    });

    ifit(hasCapturableScreen())('remains transparent when set', { tags: ['serial'] }, async () => {
      await loadWebView(w.webContents, {
        src: 'data:text/html,foo',
        webpreferences: 'transparent=yes'
      });

      const capture = ScreenCapture.forWindow(w);
      await capture.expectColorAtCenterMatches(WINDOW_BACKGROUND_COLOR);
    });

    ifit(hasCapturableScreen())('can disable transparency', { tags: ['serial'] }, async () => {
      await loadWebView(w.webContents, {
        src: 'data:text/html,foo',
        webpreferences: 'transparent=no'
      });

      const capture = ScreenCapture.forWindow(w);
      await capture.expectColorAtCenterMatches(HexColors.WHITE);
    });
  });

  describe('permission request handlers', () => {
    let w: BrowserWindow;
    beforeEach(async () => {
      w = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: true, webviewTag: true, contextIsolation: false }
      });
      await w.loadURL('about:blank');
    });
    afterEach(closeAllWindows);

    const partition = 'permissionTest';

    function setUpRequestHandler(webContentsId: number, requestedPermission: string) {
      return new Promise<void>((resolve, reject) => {
        session.fromPartition(partition).setPermissionRequestHandler(function (webContents, permission, allow) {
          if (webContents.id === webContentsId) {
            // All midi permission requests are blocked or allowed as midiSysex permissions
            // since https://chromium-review.googlesource.com/c/chromium/src/+/5154368
            if (permission === 'midiSysex') {
              const isMidiRequest = requestedPermission === 'midi' || requestedPermission === 'midiSysex';
              allow(!isMidiRequest);
              if (isMidiRequest) resolve();
              return;
            }

            try {
              expect(permission).toBe(requestedPermission);
            } catch (e) {
              return reject(e);
            }
            allow(false);
            resolve();
          }
        });
      });
    }

    // Install the permission handler synchronously when the guest WebContents
    // is created so it cannot race the initial loadURL() navigation.
    function expectPermissionRequest(requestedPermission: string) {
      return new Promise<void>((resolve, reject) => {
        const onCreated = (_event: Electron.Event, webViewContents: WebContents) => {
          setUpRequestHandler(webViewContents.id, requestedPermission).then(resolve, reject);
        };
        app.once('web-contents-created', onCreated);
        defer(() => app.off('web-contents-created', onCreated));
      });
    }
    afterEach(() => {
      session.fromPartition(partition).setPermissionRequestHandler(null);
    });

    it('emits when using navigator.mediaDevices.getUserMedia api', async () => {
      const webContentsCreated = once(app, 'web-contents-created') as Promise<[any, WebContents]>;
      const loaded = loadWebView(w.webContents, {
        src: url.pathToFileURL(path.join(fixtures, 'pages', 'permissions', 'media.html')).toString(),
        partition,
        nodeintegration: 'on',
        webpreferences: 'contextIsolation=no'
      });
      const [, webViewContents] = await webContentsCreated;
      // Set up the permission handler and the result listener before
      // triggering capture so neither can race the guest's request.
      const permissionRequested = setUpRequestHandler(webViewContents.id, 'media');
      const resultFromRenderer = once(ipcMain, 'media-permission-test-result');
      await loaded;
      webViewContents.send('start-capture');
      const [resultEvent, result] = await resultFromRenderer;
      // Fails if the handler was never invoked (e.g. misrouted to the wrong guest).
      await permissionRequested;
      expect(resultEvent.sender).toBe(webViewContents);
      expect(result, 'media capture should have been denied but succeeded').not.toBe('success');
      expect(result).toBe('NotAllowedError');
    });

    it('emits when using navigator.geolocation api', async () => {
      const errorFromRenderer = once(ipcMain, 'message');
      const permissionRequested = expectPermissionRequest('geolocation');
      const loaded = loadWebView(
        w.webContents,
        {
          src: `file://${fixtures}/pages/permissions/geolocation.html`,
          partition,
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no'
        },
        { waitForLoad: false }
      );
      const [, [, error]] = await Promise.all([loaded, errorFromRenderer, permissionRequested]);
      expect(error).toBe('User denied Geolocation');
    });

    it('emits when using navigator.requestMIDIAccess without sysex api', async () => {
      const errorFromRenderer = once(ipcMain, 'message');
      const permissionRequested = expectPermissionRequest('midi');
      const loaded = loadWebView(
        w.webContents,
        {
          src: `file://${fixtures}/pages/permissions/midi.html`,
          partition,
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no'
        },
        { waitForLoad: false }
      );
      const [, [, error]] = await Promise.all([loaded, errorFromRenderer, permissionRequested]);
      expect(error).toBe('NotAllowedError');
    });

    it('emits when using navigator.requestMIDIAccess with sysex api', async () => {
      const errorFromRenderer = once(ipcMain, 'message');
      const permissionRequested = expectPermissionRequest('midiSysex');
      const loaded = loadWebView(
        w.webContents,
        {
          src: `file://${fixtures}/pages/permissions/midi-sysex.html`,
          partition,
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no'
        },
        { waitForLoad: false }
      );
      const [, [, error]] = await Promise.all([loaded, errorFromRenderer, permissionRequested]);
      expect(error).toBe('NotAllowedError');
    });

    it('emits when accessing external protocol', async () => {
      const permissionRequested = expectPermissionRequest('openExternal');
      const loaded = loadWebView(
        w.webContents,
        {
          src: 'magnet:test',
          partition
        },
        { waitForLoad: false }
      );
      await Promise.all([loaded, permissionRequested]);
    });

    it('emits when using Notification.requestPermission', async () => {
      const errorFromRenderer = once(ipcMain, 'message');
      const permissionRequested = expectPermissionRequest('notifications');
      const loaded = loadWebView(
        w.webContents,
        {
          src: `file://${fixtures}/pages/permissions/notification.html`,
          partition,
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no'
        },
        { waitForLoad: false }
      );
      const [, [, error]] = await Promise.all([loaded, errorFromRenderer, permissionRequested]);
      expect(error).toBe('denied');
    });
  });

  describe('DOM events', () => {
    afterEach(closeAllWindows);
    it('receives extra properties on DOM events when contextIsolation is enabled', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          contextIsolation: true
        }
      });
      await w.loadURL('about:blank');
      const message = await w.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const webview = new WebView()
        webview.setAttribute('src', 'data:text/html,<script>console.log("hi")</script>')
        webview.addEventListener('console-message', (e) => {
          resolve(e.message)
        })
        document.body.appendChild(webview)
      })`);
      expect(message).toBe('hi');
    });

    it('emits console-message with level, message, line and sourceId', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          contextIsolation: true
        }
      });
      await w.loadURL('about:blank');
      const details = await w.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const webview = new WebView()
        webview.setAttribute('src', 'data:text/html,<script>console.warn("hi")</script>')
        webview.addEventListener('console-message', (e) => {
          resolve({ level: e.level, message: e.message, line: e.line, sourceId: e.sourceId })
        })
        document.body.appendChild(webview)
      })`);
      expect(details.level).toBe(2);
      expect(details.message).toBe('hi');
      expect(details.line).toBe(1);
      expect(typeof details.sourceId).toBe('string');
    });

    it('emits focus event when contextIsolation is enabled', async () => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          contextIsolation: true
        }
      });
      await w.loadURL('about:blank');
      await w.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const webview = new WebView()
        webview.setAttribute('src', 'about:blank')
        webview.addEventListener('dom-ready', () => {
          webview.focus()
        })
        webview.addEventListener('focus', () => {
          resolve();
        })
        document.body.appendChild(webview)
      })`);
    });
  });

  describe('attributes', () => {
    let w: WebContents;
    beforeAll(async () => {
      const window = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      await window.loadURL(`file://${fixtures}/pages/blank.html`);
      w = window.webContents;
    });
    afterEach(async () => {
      await w.executeJavaScript(`{
        for (const el of document.querySelectorAll('webview')) el.remove();
      }`);
    });
    afterAll(closeAllWindows);

    describe('src attribute', () => {
      it('specifies the page to load', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          src: `file://${fixtures}/pages/a.html`
        });
        expect(message).toBe('a');
      });

      it('navigates to new page when changed', async () => {
        await loadWebView(w, {
          src: `file://${fixtures}/pages/a.html`
        });

        const { message } = await w.executeJavaScript(`new Promise(resolve => {
          webview.addEventListener('console-message', e => resolve({message: e.message}))
          webview.src = ${JSON.stringify(`file://${fixtures}/pages/b.html`)}
        })`);

        expect(message).toBe('b');
      });

      it('resolves relative URLs', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          src: './e.html'
        });
        expect(message).toBe('Window script is loaded before preload script');
      });

      it('ignores empty values', async () => {
        await loadWebView(w, {}, { waitForLoad: false });

        for (const emptyValue of ['""', 'null', 'undefined']) {
          const src = await w.executeJavaScript(`webview.src = ${emptyValue}, webview.src`);
          expect(src).toBe('');
        }
      });

      it('does not wait until loadURL is resolved', async () => {
        await loadWebView(w, { src: 'about:blank' });

        const delay = await w.executeJavaScript(`new Promise(resolve => {
          const before = Date.now();
          webview.src = 'file://${fixtures}/pages/blank.html';
          const now = Date.now();
          resolve(now - before);
        })`);

        // Setting src is essentially sending a sync IPC message, which should
        // not exceed more than a few ms.
        //
        // This is for testing #18638.
        expect(delay).toBeLessThan(100);
      });
    });

    describe('nodeintegration attribute', () => {
      it('inserts no node symbols when not set', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          src: `file://${fixtures}/pages/c.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'undefined',
          module: 'undefined',
          process: 'undefined',
          global: 'undefined'
        });
      });

      it('inserts node symbols when set', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/d.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object'
        });
      });

      it('loads node symbols after POST navigation when set', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/post.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object'
        });
      });

      it('disables node integration on child windows when it is disabled on the webview', async () => {
        const src = url.format({
          pathname: `${fixtures}/pages/webview-opener-no-node-integration.html`,
          protocol: 'file',
          query: {
            p: `${fixtures}/pages/window-opener-node.html`
          },
          slashes: true
        });
        const message = await loadWebViewAndWaitForMessage(w, {
          allowpopups: 'on',
          webpreferences: 'contextIsolation=no',
          src
        });
        expect(JSON.parse(message).isProcessGlobalUndefined).toBe(true);
      });

      ifit(!process.env.ELECTRON_SKIP_NATIVE_MODULE_TESTS)('loads native modules when navigation happens', async () => {
        await loadWebView(w, {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/native-module.html`
        });

        const message = await w.executeJavaScript(`new Promise(resolve => {
          webview.addEventListener('console-message', e => resolve(e.message))
          webview.reload();
        })`);

        expect(message).toBe('function');
      });
    });

    describe('preload attribute', () => {
      useRemoteContext({ webPreferences: { webviewTag: true } });
      it('loads the script before other scripts in window', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          preload: `${fixtures}/module/preload.js`,
          src: `file://${fixtures}/pages/e.html`
        });

        expect(message).toBeTypeOf('string');
        expect(message).not.toBe('Window script is loaded before preload script');
      });

      it('preload script can still use "process" but not "Buffer" when sandboxed', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          preload: `${fixtures}/module/preload-node-off.js`,
          src: `file://${fixtures}/api/blank.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          process: 'object',
          setImmediate: 'undefined',
          global: 'object',
          Buffer: 'undefined'
        });
      });

      it('runs in the correct scope when sandboxed', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          preload: `${fixtures}/module/preload-context.js`,
          src: `file://${fixtures}/api/blank.html`,
          webpreferences: 'sandbox=yes'
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function', // arguments passed to it should be available
          electron: 'undefined', // objects from the scope it is called from should not be available
          window: 'object', // the window object should be available
          localVar: 'undefined' // but local variables should not be exposed to the window
        });
      });

      it('preload script can require modules that still use "process" and "Buffer" when nodeintegration is off', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          preload: `${fixtures}/module/preload-node-off-wrapper.js`,
          webpreferences: 'sandbox=no',
          src: `file://${fixtures}/api/blank.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          process: 'object',
          Buffer: 'function'
        });
      });

      it('receives ipc message in preload script', async () => {
        await loadWebView(w, {
          preload: `${fixtures}/module/preload-ipc.js`,
          src: `file://${fixtures}/pages/e.html`
        });

        const message = 'boom!';
        const { channel, args } = await w.executeJavaScript(`new Promise(resolve => {
          webview.send('ping', ${JSON.stringify(message)})
          webview.addEventListener('ipc-message', ({channel, args}) => resolve({channel, args}))
        })`);

        expect(channel).toBe('pong');
        expect(args).toEqual([message]);
      });

      itremote(
        '<webview>.sendToFrame()',
        async (fixtures: string) => {
          const w = new WebView();
          w.setAttribute('nodeintegration', 'on');
          w.setAttribute('webpreferences', 'contextIsolation=no');
          w.setAttribute('preload', `file://${fixtures}/module/preload-ipc.js`);
          w.setAttribute('src', `file://${fixtures}/pages/ipc-message.html`);
          document.body.appendChild(w);
          const { frameId } = await new Promise<any>((resolve) =>
            w.addEventListener('ipc-message', resolve, { once: true })
          );

          const message = 'boom!';

          w.sendToFrame(frameId, 'ping', message);
          const { channel, args } = await new Promise<any>((resolve) =>
            w.addEventListener('ipc-message', resolve, { once: true })
          );

          expect(channel).toBe('pong');
          expect(args).toEqual([message]);
        },
        [fixtures]
      );

      it('works without script tag in page', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          preload: `${fixtures}/module/preload.js`,
          webpreferences: 'sandbox=no',
          src: `file://${fixtures}/pages/base-page.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object',
          Buffer: 'function'
        });
      });

      it('resolves relative URLs', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          preload: '../module/preload.js',
          webpreferences: 'sandbox=no',
          src: `file://${fixtures}/pages/e.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object',
          Buffer: 'function'
        });
      });

      itremote('ignores empty values', async () => {
        const webview = new WebView();

        for (const emptyValue of ['', null, undefined]) {
          webview.preload = emptyValue;
          expect(webview.preload).toBe('');
        }
      });
    });

    describe('httpreferrer attribute', () => {
      it('sets the referrer url', async () => {
        const referrer = 'http://github.com/';
        const received = await new Promise<string | undefined>((resolve, reject) => {
          const server = http.createServer((req, res) => {
            try {
              resolve(req.headers.referer);
            } catch (e) {
              reject(e);
            } finally {
              res.end();
              server.close();
            }
          });
          listen(server).then(({ url }) => {
            loadWebView(
              w,
              {
                httpreferrer: referrer,
                src: url
              },
              { waitForLoad: false }
            ).catch(reject);
          }, reject);
        });
        expect(received).toBe(referrer);
      });
    });

    describe('useragent attribute', () => {
      it('sets the user agent', async () => {
        const referrer = 'Mozilla/5.0 (Windows NT 6.1; WOW64; Trident/7.0; AS; rv:11.0) like Gecko';
        const message = await loadWebViewAndWaitForMessage(w, {
          src: `file://${fixtures}/pages/useragent.html`,
          useragent: referrer
        });
        expect(message).toBe(referrer);
      });
    });

    describe('disablewebsecurity attribute', () => {
      it('does not disable web security when not set', async () => {
        await loadWebView(w, { src: 'about:blank' });
        const result = await w.executeJavaScript(
          `webview.executeJavaScript(\`fetch(${JSON.stringify(blankPageUrl)}).then(() => 'ok', () => 'failed')\`)`
        );
        expect(result).toBe('failed');
      });

      it('disables web security when set', async () => {
        await loadWebView(w, { src: 'about:blank', disablewebsecurity: '' });
        const result = await w.executeJavaScript(
          `webview.executeJavaScript(\`fetch(${JSON.stringify(blankPageUrl)}).then(() => 'ok', () => 'failed')\`)`
        );
        expect(result).toBe('ok');
      });

      it('does not break node integration', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          disablewebsecurity: '',
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/d.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object'
        });
      });

      it('does not break preload script', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          disablewebsecurity: '',
          preload: `${fixtures}/module/preload.js`,
          webpreferences: 'sandbox=no',
          src: `file://${fixtures}/pages/e.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object',
          Buffer: 'function'
        });
      });
    });

    describe('partition attribute', () => {
      it('inserts no node symbols when not set', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          partition: 'test1',
          src: `file://${fixtures}/pages/c.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'undefined',
          module: 'undefined',
          process: 'undefined',
          global: 'undefined'
        });
      });

      it('inserts node symbols when set', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          nodeintegration: 'on',
          partition: 'test2',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/d.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object'
        });
      });

      it('isolates storage for different id', async () => {
        await w.executeJavaScript("localStorage.setItem('test', 'one')");

        const message = await loadWebViewAndWaitForMessage(w, {
          partition: 'test3',
          src: `file://${fixtures}/pages/partition/one.html`
        });

        const parsedMessage = JSON.parse(message);
        expect(parsedMessage).toMatchObject({
          numberOfEntries: 0,
          testValue: null
        });
      });

      it('uses current session storage when no id is provided', async () => {
        await w.executeJavaScript("localStorage.setItem('test', 'two')");
        const testValue = 'two';

        const message = await loadWebViewAndWaitForMessage(w, {
          src: `file://${fixtures}/pages/partition/one.html`
        });

        const parsedMessage = JSON.parse(message);
        expect(parsedMessage).toMatchObject({
          testValue
        });
      });
    });

    describe('allowpopups attribute', () => {
      const generateSpecs = (description: string, webpreferences = '') => {
        describe(description, () => {
          it('can not open new window when not set', async () => {
            const message = await loadWebViewAndWaitForMessage(w, {
              webpreferences,
              src: `file://${fixtures}/pages/window-open-hide.html`
            });
            expect(message).toBe('null');
          });

          it('can open new window when set', async () => {
            const message = await loadWebViewAndWaitForMessage(w, {
              webpreferences,
              allowpopups: 'on',
              src: `file://${fixtures}/pages/window-open-hide.html`
            });
            expect(message).toBe('window');
          });
        });
      };

      generateSpecs('without sandbox');
      generateSpecs('with sandbox', 'sandbox=yes');

      describe('links opened into a new window', () => {
        // A modifier-clicked link is a popup like window.open() and is subject
        // to allowpopups too. The click is synthesised by the guest itself, so
        // no user gesture is involved.
        const linkPage = (href: string) =>
          'data:text/html,' +
          encodeURIComponent(`<a id="a" href="${href}" target="_blank">link</a><script>
            onload = () => {
              document.getElementById('a').dispatchEvent(new MouseEvent('click', {
                ctrlKey: true, metaKey: true, bubbles: true, cancelable: true, view: window
              }));
              console.log('clicked');
            };
          </script>`);

        const countNewWindows = async (attributes: Record<string, string>) => {
          let created = 0;
          const onCreated = (_e: unknown, bw: BrowserWindow) => {
            created++;
            // Not synchronously: this fires while the window is still being
            // constructed.
            setImmediate(() => {
              if (!bw.isDestroyed()) bw.destroy();
            });
          };
          app.on('browser-window-created', onCreated);
          try {
            await loadWebViewAndWaitForMessage(w, { ...attributes, src: linkPage('about:blank#popup') });
            await setTimeout(1000);
          } finally {
            app.removeListener('browser-window-created', onCreated);
          }
          return created;
        };

        it('does not open a new window when allowpopups is not set', async () => {
          expect(await countNewWindows({})).toBe(0);
        });

        it('opens a new window when allowpopups is set', async () => {
          expect(await countNewWindows({ allowpopups: 'on' })).toBe(1);
        });
      });
    });

    describe('webpreferences attribute', () => {
      it('can enable nodeintegration', async () => {
        const message = await loadWebViewAndWaitForMessage(w, {
          src: `file://${fixtures}/pages/d.html`,
          webpreferences: 'nodeIntegration,contextIsolation=no'
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'function',
          module: 'object',
          process: 'object'
        });
      });

      it('can disable web security and enable nodeintegration', async () => {
        await loadWebView(w, {
          src: 'about:blank',
          webpreferences: 'webSecurity=no, nodeIntegration=yes, contextIsolation=no'
        });
        const result = await w.executeJavaScript(
          `webview.executeJavaScript(\`fetch(${JSON.stringify(blankPageUrl)}).then(() => 'ok', () => 'failed')\`)`
        );
        expect(result).toBe('ok');
        const type = await w.executeJavaScript('webview.executeJavaScript("typeof require")');
        expect(type).toBe('function');
      });
    });
  });

  describe('events', () => {
    useRemoteContext({ webPreferences: { webviewTag: true } });
    let w: WebContents;
    beforeAll(async () => {
      const window = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      await window.loadURL(`file://${fixtures}/pages/blank.html`);
      w = window.webContents;
    });
    afterEach(async () => {
      await w.executeJavaScript(`{
        for (const el of document.querySelectorAll('webview')) el.remove();
      }`);
    });
    afterAll(closeAllWindows);

    describe('ipc-message event', () => {
      it('emits when guest sends an ipc message to browser', async () => {
        const { frameId, channel, args } = await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/ipc-message.html`,
            nodeintegration: 'on',
            webpreferences: 'contextIsolation=no'
          },
          'ipc-message'
        );

        expect(frameId).toBeInstanceOf(Array);
        expect(frameId).toHaveLength(2);
        expect(channel).toBe('channel');
        expect(args).toEqual(['arg1', 'arg2']);
      });
    });

    describe('guest-view IPCs', () => {
      let server: http.Server;
      let crossOriginUrl: string;
      beforeAll(async () => {
        server = http.createServer((_req, res) => {
          res.setHeader('content-type', 'text/html');
          res.end('<!doctype html><body>frame</body>');
        });
        crossOriginUrl = (await listen(server)).url;
      });
      afterAll(() => server.close());

      it('are only honoured from the frame that created the <webview>', async () => {
        const embedder = new BrowserWindow({
          show: false,
          webPreferences: {
            webviewTag: true,
            nodeIntegration: true,
            nodeIntegrationInSubFrames: true,
            contextIsolation: false,
            // A fresh partition so the cross-origin iframe below gets its own
            // renderer rather than one an earlier test started without
            // subframe node integration.
            partition: 'guest-view-ipc-spec'
          }
        });
        await embedder.loadURL(`file://${fixtures}/pages/blank.html`);
        await loadWebView(embedder.webContents, { src: `file://${fixtures}/pages/a.html` });
        const guestId = await embedder.webContents.executeJavaScript(
          "document.querySelector('webview').getWebContentsId()"
        );
        await embedder.webContents.executeJavaScript(`new Promise((resolve) => {
          const f = document.createElement('iframe');
          f.src = ${JSON.stringify(crossOriginUrl)};
          f.onload = resolve;
          document.body.appendChild(f);
        })`);
        const iframe = embedder.webContents.mainFrame.frames.find((f) => f.url.startsWith('http'))!;
        // The iframe shares the embedder WebContents but did not create the
        // <webview>; it must not be able to drive it through the internal IPC.
        const call = (frame: Electron.WebFrameMain) =>
          frame.executeJavaScript(`(async () => {
            const { ipcRendererInternal } = process._linkedBinding('electron_renderer_ipc');
            try {
              return await ipcRendererInternal.invoke('GUEST_VIEW_MANAGER_CALL', ${guestId}, 'executeJavaScript', ['6 * 7']);
            } catch (error) {
              return 'error:' + error.message;
            }
          })()`);
        expect(await call(iframe)).toMatch(/^error:.*Access denied/);
        expect(await call(embedder.webContents.mainFrame)).toBe(42);
      });
    });

    describe('page-title-updated event', () => {
      it('emits when title is set', async () => {
        const { title, explicitSet } = await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/a.html`
          },
          'page-title-updated'
        );

        expect(title).toBe('test');
        expect(explicitSet).toBe(true);
      });
    });

    describe('page-favicon-updated event', () => {
      it('emits when favicon urls are received', async () => {
        const { favicons } = await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/a.html`
          },
          'page-favicon-updated'
        );

        expect(favicons).toBeInstanceOf(Array);
        expect(favicons).toHaveLength(2);
        if (process.platform === 'win32') {
          expect(favicons[0]).toMatch(/^file:\/\/\/[A-Z]:\/favicon.png$/i);
        } else {
          expect(favicons[0]).toBe('file:///favicon.png');
        }
      });
    });

    describe('did-redirect-navigation event', () => {
      it('is emitted on redirects', async () => {
        const server = http.createServer((req, res) => {
          if (req.url === '/302') {
            res.setHeader('Location', '/200');
            res.statusCode = 302;
            res.end();
          } else {
            res.end();
          }
        });
        const { url } = await listen(server);
        defer(() => {
          server.close();
        });
        const event = await loadWebViewAndWaitForEvent(
          w,
          {
            src: `${url}/302`
          },
          'did-redirect-navigation'
        );

        expect(event.url).toBe(`${url}/200`);
        expect(event.isInPlace).toBe(false);
        expect(event.isMainFrame).toBe(true);
        expect(event.frameProcessId).toBeTypeOf('number');
        expect(event.frameRoutingId).toBeTypeOf('number');
      });
    });

    describe('will-navigate event', () => {
      it('emits when a url that leads to outside of the page is loaded', async () => {
        const { url } = await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/webview-will-navigate.html`
          },
          'will-navigate'
        );

        expect(url).toBe('http://host/');
      });
    });

    describe('will-frame-navigate event', () => {
      it('emits when a link that leads to outside of the page is loaded', async () => {
        const { url, isMainFrame } = await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/webview-will-navigate.html`
          },
          'will-frame-navigate'
        );
        expect(url).toBe('http://host/');
        expect(isMainFrame).toBe(true);
      });

      it('emits when a link within an iframe, which leads to outside of the page, is loaded', async () => {
        await loadWebView(w, {
          src: `file://${fixtures}/pages/webview-will-navigate-in-frame.html`,
          nodeIntegration: ''
        });

        const { url, frameProcessId, frameRoutingId } = await w.executeJavaScript(`
          new Promise((resolve, reject) => {
            let hasFrameNavigatedOnce = false;
            const webview = document.getElementById('webview');
            webview.addEventListener('will-frame-navigate', ({url, isMainFrame, frameProcessId, frameRoutingId}) => {
              if (isMainFrame) return;
              if (hasFrameNavigatedOnce) resolve({
                url,
                isMainFrame,
                frameProcessId,
                frameRoutingId,
              });

              // First navigation is the initial iframe load within the <webview>
              hasFrameNavigatedOnce = true;
            });
            webview.executeJavaScript('loadSubframe()');
          });
        `);

        expect(url).toBe('http://host/');
        expect(frameProcessId).toBeTypeOf('number');
        expect(frameRoutingId).toBeTypeOf('number');
      });
    });

    describe('did-navigate event', () => {
      it('emits when a url that leads to outside of the page is clicked', async () => {
        const pageUrl = url.pathToFileURL(path.join(fixtures, 'pages', 'webview-will-navigate.html')).toString();
        const event = await loadWebViewAndWaitForEvent(w, { src: pageUrl }, 'did-navigate');
        expect(event.url).toBe(pageUrl);
      });
    });

    describe('did-navigate-in-page event', () => {
      it('emits when an anchor link is clicked', async () => {
        const pageUrl = url.pathToFileURL(path.join(fixtures, 'pages', 'webview-did-navigate-in-page.html')).toString();
        const event = await loadWebViewAndWaitForEvent(w, { src: pageUrl }, 'did-navigate-in-page');
        expect(event.url).toBe(`${pageUrl}#test_content`);
      });

      it('emits when window.history.replaceState is called', async () => {
        const { url } = await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/webview-did-navigate-in-page-with-history.html`
          },
          'did-navigate-in-page'
        );
        expect(url).toBe('http://host/');
      });

      it('emits when window.location.hash is changed', async () => {
        const pageUrl = url
          .pathToFileURL(path.join(fixtures, 'pages', 'webview-did-navigate-in-page-with-hash.html'))
          .toString();
        const event = await loadWebViewAndWaitForEvent(w, { src: pageUrl }, 'did-navigate-in-page');
        expect(event.url).toBe(`${pageUrl}#test`);
      });
    });

    describe('close event', () => {
      it('should fire when interior page calls window.close', async () => {
        await loadWebViewAndWaitForEvent(w, { src: `file://${fixtures}/pages/close.html` }, 'close');
      });

      it('removes the guest frame when the guest calls window.close', async () => {
        const didAttach = once(w, 'did-attach-webview') as Promise<[any, WebContents]>;
        const guestReady = didAttach.then(([, guest]) => ({ guest, destroyed: once(guest, 'destroyed') }));
        await loadWebViewAndWaitForEvent(w, { src: `file://${fixtures}/pages/close.html` }, 'close');
        const { guest, destroyed } = await guestReady;
        await destroyed;
        // The outer frame is removed after teardown, later in the same task.
        await new Promise((resolve) => setImmediate(resolve));
        expect(guest.isDestroyed()).toBe(true);
        expect(w.mainFrame.framesInSubtree).toEqual([w.mainFrame]);
      });

      it('can detach an attached guest via detachFromOuterFrame without crashing when unattached', async () => {
        const didAttach = once(w, 'did-attach-webview') as Promise<[any, WebContents]>;
        const guestDestroyedPromise = didAttach.then(([, guest]) => ({
          guest,
          destroyed: once(guest, 'destroyed')
        }));

        await loadWebView(w, { src: blankPageUrl });
        const { guest, destroyed } = await guestDestroyedPromise;

        expect(w.mainFrame.framesInSubtree).toEqual([w.mainFrame, guest.mainFrame]);
        (guest as any).detachFromOuterFrame();
        await destroyed;
        expect(w.mainFrame.framesInSubtree).toEqual([w.mainFrame]);
        expect(guest.isDestroyed()).toBe(true);

        expect(() => (w as any).detachFromOuterFrame()).not.toThrow();
      });
    });

    describe('devtools-opened event', () => {
      it('should fire when webview.openDevTools() is called', async () => {
        await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/base-page.html`
          },
          'dom-ready'
        );

        await w.executeJavaScript(`new Promise((resolve) => {
          webview.openDevTools()
          webview.addEventListener('devtools-opened', () => resolve(), {once: true})
        })`);
        await w.executeJavaScript('webview.closeDevTools()');
      });
    });

    describe('devtools-closed event', () => {
      itremote(
        'should fire when webview.closeDevTools() is called',
        async (fixtures: string) => {
          const webview = new WebView();
          webview.src = `file://${fixtures}/pages/base-page.html`;
          document.body.appendChild(webview);
          await new Promise((resolve) => webview.addEventListener('dom-ready', resolve, { once: true }));

          webview.openDevTools();
          await new Promise((resolve) => webview.addEventListener('devtools-opened', resolve, { once: true }));

          webview.closeDevTools();
          await new Promise((resolve) => webview.addEventListener('devtools-closed', resolve, { once: true }));
        },
        [fixtures]
      );
    });

    describe('devtools-focused event', () => {
      itremote(
        'should fire when webview.openDevTools() is called',
        async (fixtures: string) => {
          const webview = new WebView();
          webview.src = `file://${fixtures}/pages/base-page.html`;
          document.body.appendChild(webview);

          const waitForDevToolsFocused = new Promise((resolve) =>
            webview.addEventListener('devtools-focused', resolve, { once: true })
          );
          await new Promise((resolve) => webview.addEventListener('dom-ready', resolve, { once: true }));
          webview.openDevTools();

          await waitForDevToolsFocused;
          webview.closeDevTools();
        },
        [fixtures]
      );
    });

    describe('dom-ready event', () => {
      it('emits when document is loaded', async () => {
        const server = http.createServer(() => {});
        const { port } = await listen(server);
        await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/dom-ready.html?port=${port}`
          },
          'dom-ready'
        );
        defer(() => {
          server.close();
        });
      });

      itremote('throws a custom error when an API method is called before the event is emitted', () => {
        const expectedErrorMessage =
          'The WebView must be attached to the DOM ' +
          'and the dom-ready event emitted before this method can be called.';
        const webview = new WebView();
        expect(() => {
          webview.stop();
        }).toThrow(expectedErrorMessage);
      });
    });

    describe('context-menu event', () => {
      it('emits when right-clicked in page', async () => {
        await loadWebView(w, { src: 'about:blank' });

        const { params, url } = await w.executeJavaScript(`new Promise(resolve => {
          webview.addEventListener('context-menu', (e) => resolve({...e, url: webview.getURL() }), {once: true})
          // Simulate right-click to create context-menu event.
          const opts = { x: 0, y: 0, button: 'right' };
          webview.sendInputEvent({ ...opts, type: 'mouseDown' });
          webview.sendInputEvent({ ...opts, type: 'mouseUp' });
        })`);

        expect(params.pageURL).toBe(url);
        expect(params.frame).toBeUndefined();
        expect(params.x).toBeTypeOf('number');
        expect(params.y).toBeTypeOf('number');
      });
    });

    describe('found-in-page event', () => {
      itremote(
        'emits when a request is made',
        async (fixtures: string) => {
          const webview = new WebView();
          const didFinishLoad = new Promise((resolve) =>
            webview.addEventListener('did-finish-load', resolve, { once: true })
          );
          webview.src = `file://${fixtures}/pages/content.html`;
          document.body.appendChild(webview);
          // TODO(deepak1556): With https://codereview.chromium.org/2836973002
          // focus of the webContents is required when triggering the api.
          // Remove this workaround after determining the cause for
          // incorrect focus.
          webview.focus();
          await didFinishLoad;

          const activeMatchOrdinal = [];

          for (;;) {
            const foundInPage = new Promise<any>((resolve) =>
              webview.addEventListener('found-in-page', resolve, { once: true })
            );
            const requestId = webview.findInPage('virtual');
            const event = await foundInPage;

            expect(event.result.requestId).toBe(requestId);
            expect(event.result.matches).toBe(3);

            activeMatchOrdinal.push(event.result.activeMatchOrdinal);

            if (event.result.activeMatchOrdinal === event.result.matches) {
              break;
            }
          }

          expect(activeMatchOrdinal).toEqual([1, 2, 3]);
          webview.stopFindInPage('clearSelection');
        },
        [fixtures]
      );

      // https://github.com/electron/electron/issues/54199
      itremote(
        'wraps past the last match when the embedder also contains an iframe',
        async (fixtures: string) => {
          const iframe = document.createElement('iframe');
          iframe.srcdoc = '<p>embedder frame</p>';
          await new Promise((resolve) => {
            iframe.addEventListener('load', resolve, { once: true });
            document.body.appendChild(iframe);
          });

          const webview = new WebView();
          const didFinishLoad = new Promise((resolve) =>
            webview.addEventListener('did-finish-load', resolve, { once: true })
          );
          webview.src = `file://${fixtures}/pages/content.html`;
          document.body.appendChild(webview);
          webview.focus();
          await didFinishLoad;

          const activeMatchOrdinal = [];
          for (let i = 0; i < 4; i++) {
            const foundInPage = new Promise<any>((resolve) =>
              webview.addEventListener('found-in-page', resolve, { once: true })
            );
            const requestId = webview.findInPage('virtual');
            const event = await foundInPage;

            expect(event.result.requestId).toBe(requestId);
            expect(event.result.matches).toBe(3);
            activeMatchOrdinal.push(event.result.activeMatchOrdinal);
          }

          expect(activeMatchOrdinal).toEqual([1, 2, 3, 1]);
          webview.stopFindInPage('clearSelection');
          webview.remove();
          iframe.remove();
        },
        [fixtures]
      );
    });

    describe('will-attach-webview event', () => {
      itremote('does not emit when src is not changed', async () => {
        const webview = new WebView();
        document.body.appendChild(webview);
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const expectedErrorMessage =
          'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.';
        expect(() => {
          webview.stop();
        }).toThrow(expectedErrorMessage);
      });

      it('supports changing the web preferences', async () => {
        w.once('will-attach-webview', (event, webPreferences, params) => {
          params.src = `file://${path.join(fixtures, 'pages', 'c.html')}`;
          webPreferences.nodeIntegration = false;
        });
        const message = await loadWebViewAndWaitForMessage(w, {
          nodeintegration: 'yes',
          src: `file://${fixtures}/pages/a.html`
        });

        const types = JSON.parse(message);
        expect(types).toMatchObject({
          require: 'undefined',
          module: 'undefined',
          process: 'undefined',
          global: 'undefined'
        });
      });

      it('handler modifying params.instanceId does not break <webview>', async () => {
        w.once('will-attach-webview', (event, webPreferences, params) => {
          params.instanceId = null as any;
        });

        await loadWebViewAndWaitForMessage(w, {
          src: `file://${fixtures}/pages/a.html`
        });
      });

      it('supports preventing a webview from being created', async () => {
        w.once('will-attach-webview', (event) => event.preventDefault());

        await loadWebViewAndWaitForEvent(
          w,
          {
            src: `file://${fixtures}/pages/c.html`
          },
          'destroyed'
        );
      });

      it('supports removing the preload script', async () => {
        w.once('will-attach-webview', (event, webPreferences, params) => {
          params.src = url.pathToFileURL(path.join(fixtures, 'pages', 'webview-stripped-preload.html')).toString();
          delete webPreferences.preload;
        });

        const message = await loadWebViewAndWaitForMessage(w, {
          nodeintegration: 'yes',
          preload: path.join(fixtures, 'module', 'preload-set-global.js'),
          src: `file://${fixtures}/pages/a.html`
        });

        expect(message).toBe('undefined');
      });
    });

    describe('media-started-playing and media-paused events', () => {
      it('emits when audio starts and stops playing', async (ctx) => {
        if (!(await w.executeJavaScript("document.createElement('audio').canPlayType('audio/wav')"))) {
          return ctx.skip();
        }

        await loadWebView(w, { src: blankPageUrl });

        // With the new autoplay policy, audio elements must be unmuted
        // see https://goo.gl/xX8pDD.
        await w.executeJavaScript(`new Promise(resolve => {
          webview.executeJavaScript(\`
            const audio = document.createElement("audio")
            audio.src = "../assets/tone.wav"
            document.body.appendChild(audio);
            audio.play()
          \`, true)
          webview.addEventListener('media-started-playing', () => resolve(), {once: true})
        })`);

        await w.executeJavaScript(`new Promise(resolve => {
          webview.executeJavaScript(\`
            document.querySelector("audio").pause()
          \`, true)
          webview.addEventListener('media-paused', () => resolve(), {once: true})
        })`);
      });
    });
  });

  describe('methods', () => {
    let w: WebContents;
    beforeAll(async () => {
      const window = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      await window.loadURL(`file://${fixtures}/pages/blank.html`);
      w = window.webContents;
    });
    afterEach(async () => {
      await w.executeJavaScript(`{
        for (const el of document.querySelectorAll('webview')) el.remove();
      }`);
    });
    afterAll(closeAllWindows);

    describe('<webview>.reload()', () => {
      it('should emit beforeunload handler', async () => {
        await loadWebView(w, {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/beforeunload-false.html`
        });

        // Event handler has to be added before reload.
        const channel = await w.executeJavaScript(`new Promise(resolve => {
          webview.addEventListener('ipc-message', e => resolve(e.channel))
          webview.reload();
        })`);

        expect(channel).toBe('onbeforeunload');
      });

      it('does not crash when renderer process crashes', { timeout: 120000 }, async () => {
        // It takes more time to wait for the rendering process to crash
        await loadWebView(w, {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: blankPageUrl
        });
        // Create a crash in the rendering process of a webview
        await w.executeJavaScript(`new Promise((resolve, reject) => {
          webview.addEventListener('render-process-gone', (e) => resolve({...e}), {once: true})
          webview.executeJavaScript('process.crash()', true)
        })`);
        // Reload the webview and the main process will not crash.
        await w.executeJavaScript(`new Promise((resolve, reject) => {
          webview.reload()
          webview.addEventListener('did-finish-load', () => {
            resolve()
          })
        })`);
      });
    });

    describe('<webview>.goForward()', () => {
      useRemoteContext({ webPreferences: { webviewTag: true } });
      itremote(
        'should work after a replaced history entry',
        async (fixtures: string) => {
          function waitForEvent(target: EventTarget, event: string) {
            return new Promise<any>((resolve) => target.addEventListener(event, resolve, { once: true }));
          }

          function waitForEvents(_target: EventTarget, ...events: string[]) {
            return Promise.all(events.map((event) => waitForEvent(webview, event)));
          }

          const webview = new WebView();

          webview.setAttribute('nodeintegration', 'on');
          webview.setAttribute('webpreferences', 'contextIsolation=no');
          webview.src = `file://${fixtures}/pages/history-replace.html`;
          document.body.appendChild(webview);

          {
            const [e] = await waitForEvents(webview, 'ipc-message', 'did-stop-loading');
            expect(e.channel).toBe('history');
            expect(e.args[0]).toBe(1);
            expect(webview.canGoBack()).toBe(false);
            expect(webview.canGoForward()).toBe(false);
          }

          webview.src = `file://${fixtures}/pages/base-page.html`;

          await new Promise<void>((resolve) => webview.addEventListener('did-stop-loading', resolve, { once: true }));

          expect(webview.canGoBack()).toBe(true);
          expect(webview.canGoForward()).toBe(false);

          webview.goBack();

          {
            const [e] = await waitForEvents(webview, 'ipc-message', 'did-stop-loading');
            expect(e.channel).toBe('history');
            expect(e.args[0]).toBe(2);
            expect(webview.canGoBack()).toBe(false);
            expect(webview.canGoForward()).toBe(true);
          }

          webview.goForward();

          await new Promise<void>((resolve) => webview.addEventListener('did-stop-loading', resolve, { once: true }));

          expect(webview.canGoBack()).toBe(true);
          expect(webview.canGoForward()).toBe(false);
        },
        [fixtures]
      );
    });

    describe('<webview>.clearHistory()', () => {
      it('should clear the navigation history', async () => {
        await loadWebView(w, {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: blankPageUrl
        });

        // Navigation must be triggered by a user gesture to make canGoBack() return true
        await w.executeJavaScript('webview.executeJavaScript(`history.pushState(null, "", "foo.html")`, true)');

        expect(await w.executeJavaScript('webview.canGoBack()')).toBe(true);

        await w.executeJavaScript('webview.clearHistory()');
        expect(await w.executeJavaScript('webview.canGoBack()')).toBe(false);
      });
    });

    describe('executeJavaScript', () => {
      it('can return the result of the executed script', async () => {
        await loadWebView(w, {
          src: 'about:blank'
        });

        const jsScript = "'4'+2";
        const expectedResult = '42';

        const result = await w.executeJavaScript(`webview.executeJavaScript(${JSON.stringify(jsScript)})`);
        expect(result).toBe(expectedResult);
      });
    });

    it('supports inserting CSS', async () => {
      await loadWebView(w, { src: `file://${fixtures}/pages/base-page.html` });
      await w.executeJavaScript("webview.insertCSS('body { background-repeat: round; }')");
      const result = await w.executeJavaScript(
        'webview.executeJavaScript(\'window.getComputedStyle(document.body).getPropertyValue("background-repeat")\')'
      );
      expect(result).toBe('round');
    });

    it('supports removing inserted CSS', async () => {
      await loadWebView(w, { src: `file://${fixtures}/pages/base-page.html` });
      const key = await w.executeJavaScript("webview.insertCSS('body { background-repeat: round; }')");
      await w.executeJavaScript(`webview.removeInsertedCSS(${JSON.stringify(key)})`);
      const result = await w.executeJavaScript(
        'webview.executeJavaScript(\'window.getComputedStyle(document.body).getPropertyValue("background-repeat")\')'
      );
      expect(result).toBe('repeat');
    });

    describe('sendInputEvent', () => {
      it('can send keyboard event', async () => {
        await loadWebViewAndWaitForEvent(
          w,
          {
            nodeintegration: 'on',
            webpreferences: 'contextIsolation=no',
            src: `file://${fixtures}/pages/onkeyup.html`
          },
          'dom-ready'
        );

        const waitForIpcMessage = w.executeJavaScript(
          'new Promise(resolve => webview.addEventListener("ipc-message", e => resolve({...e})), {once: true})'
        );
        w.executeJavaScript(`webview.sendInputEvent({
          type: 'keyup',
          keyCode: 'c',
          modifiers: ['shift']
        })`);

        const { channel, args } = await waitForIpcMessage;
        expect(channel).toBe('keyup');
        expect(args).toEqual(['C', 'KeyC', 67, true, false]);
      });

      it('can send mouse event', async () => {
        await loadWebViewAndWaitForEvent(
          w,
          {
            nodeintegration: 'on',
            webpreferences: 'contextIsolation=no',
            src: `file://${fixtures}/pages/onmouseup.html`
          },
          'dom-ready'
        );

        const waitForIpcMessage = w.executeJavaScript(
          'new Promise(resolve => webview.addEventListener("ipc-message", e => resolve({...e})), {once: true})'
        );
        w.executeJavaScript(`webview.sendInputEvent({
          type: 'mouseup',
          modifiers: ['ctrl'],
          x: 10,
          y: 20
        })`);

        const { channel, args } = await waitForIpcMessage;
        expect(channel).toBe('mouseup');
        expect(args).toEqual([10, 20, false, true]);
      });
    });

    describe('<webview>.getWebContentsId', () => {
      it('can return the WebContents ID', async () => {
        await loadWebView(w, { src: 'about:blank' });

        expect(await w.executeJavaScript('webview.getWebContentsId()')).toBeTypeOf('number');
      });
    });

    ifdescribe(features.isPrintingEnabled())('<webview>.printToPDF()', () => {
      it('rejects on incorrectly typed parameters', async () => {
        const badTypes = {
          landscape: [],
          displayHeaderFooter: '123',
          printBackground: 2,
          scale: 'not-a-number',
          pageSize: 'IAmAPageSize',
          margins: 'terrible',
          pageRanges: { oops: 'im-not-the-right-key' },
          headerTemplate: [1, 2, 3],
          footerTemplate: [4, 5, 6],
          preferCSSPageSize: 'no'
        };

        await loadWebView(w, { src: 'data:text/html,%3Ch1%3EHello%2C%20World!%3C%2Fh1%3E' });

        // These will hard crash in Chromium unless we type-check
        for (const [key, value] of Object.entries(badTypes)) {
          const param = { [key]: value };
          await expect(w.executeJavaScript(`webview.printToPDF(${JSON.stringify(param)})`)).rejects.toThrow(key);
        }
      });

      it('can print to PDF', async () => {
        const src = 'data:text/html,%3Ch1%3EHello%2C%20World!%3C%2Fh1%3E';
        await loadWebView(w, { src });

        const data = await w.executeJavaScript('webview.printToPDF({})');
        expect(data).toBeInstanceOf(Uint8Array);
        expect(data).not.toHaveLength(0);
      });
    });

    describe('DOM events', () => {
      for (const [description, sandbox] of [['without sandbox', false] as const, ['with sandbox', true] as const]) {
        describe(description, () => {
          it('emits focus event', async () => {
            await loadWebViewAndWaitForEvent(
              w,
              {
                src: `file://${fixtures}/pages/a.html`,
                webpreferences: `sandbox=${sandbox ? 'yes' : 'no'}`
              },
              'dom-ready'
            );

            // If this test fails, check if webview.focus() still works.
            await w.executeJavaScript(`new Promise(resolve => {
              webview.addEventListener('focus', () => resolve(), {once: true});
              webview.focus();
            })`);
          });
        });
      }
    });

    // FIXME: This test is flaking constantly on Linux and macOS.
    describe.skip('<webview>.capturePage()', { retry: 5 }, () => {
      it('returns a Promise with a NativeImage', async () => {
        const src = 'data:text/html,%3Ch1%3EHello%2C%20World!%3C%2Fh1%3E';
        await loadWebViewAndWaitForEvent(w, { src }, 'did-stop-loading');

        const image = await w.executeJavaScript('webview.capturePage()');
        expect(image.isEmpty()).toBe(false);

        // Check the 25th byte in the PNG.
        // Values can be 0,2,3,4, or 6. We want 6, which is RGB + Alpha
        const imgBuffer = image.toPNG();
        expect(imgBuffer[25]).toBe(6);
      });

      it('returns a Promise with a NativeImage in the renderer', async () => {
        const src = 'data:text/html,%3Ch1%3EHello%2C%20World!%3C%2Fh1%3E';
        await loadWebViewAndWaitForEvent(w, { src }, 'did-stop-loading');

        const byte = await w.executeJavaScript(`new Promise(resolve => {
          webview.capturePage().then(image => {
            resolve(image.toPNG()[25])
          });
        })`);

        expect(byte).toBe(6);
      });
    });

    // FIXME(zcbenz): Disabled because of moving to OOPIF webview.
    describe.skip('setDevToolsWebContents() API', () => {
      /*
      it('sets webContents of webview as devtools', async () => {
        const webview2 = new WebView();
        loadWebView(webview2);

        // Setup an event handler for further usage.
        const waitForDomReady = waitForEvent(webview2, 'dom-ready');

        loadWebView(webview, { src: 'about:blank' });
        await waitForEvent(webview, 'dom-ready');
        webview.getWebContents().setDevToolsWebContents(webview2.getWebContents());
        webview.getWebContents().openDevTools();

        await waitForDomReady;

        // Its WebContents should be a DevTools.
        const devtools = webview2.getWebContents();
        expect(devtools.getURL().startsWith('devtools://devtools')).to.be.true;

        const name = await devtools.executeJavaScript('InspectorFrontendHost.constructor.name');
        document.body.removeChild(webview2);

        expect(name).to.be.equal('InspectorFrontendHostImpl');
      });
      */
    });
  });

  describe('basic auth', () => {
    let w: WebContents;
    beforeAll(async () => {
      const window = new BrowserWindow({
        show: false,
        webPreferences: {
          webviewTag: true,
          nodeIntegration: true,
          contextIsolation: false
        }
      });
      await window.loadURL(`file://${fixtures}/pages/blank.html`);
      w = window.webContents;
    });
    afterEach(async () => {
      await w.executeJavaScript(`{
        for (const el of document.querySelectorAll('webview')) el.remove();
      }`);
    });
    afterAll(closeAllWindows);

    it('should authenticate with correct credentials', async () => {
      const message = 'Authenticated';
      const server = http.createServer((req, res) => {
        const credentials = parseBasicAuth(req)!;
        if (credentials.name === 'test' && credentials.pass === 'test') {
          res.end(message);
        } else {
          res.end('failed');
        }
      });
      defer(() => {
        server.close();
      });
      const { port } = await listen(server);
      const e = await loadWebViewAndWaitForEvent(
        w,
        {
          nodeintegration: 'on',
          webpreferences: 'contextIsolation=no',
          src: `file://${fixtures}/pages/basic-auth.html?port=${port}`
        },
        'ipc-message'
      );
      expect(e.channel).toBe(message);
    });
  });
});
