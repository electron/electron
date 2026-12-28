import { BaseWindow, BrowserWindow, View, WebContentsView, webContents, screen } from 'electron/main';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { once } from 'node:events';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { setTimeout as setTimeoutAsync } from 'node:timers/promises';

import { HexColors, ScreenCapture, hasCapturableScreen, nextFrameTime } from './lib/screen-helpers.ts';
import { defer, ifdescribe, waitUntil, isWayland } from './lib/spec-helpers.ts';
import { closeAllWindows } from './lib/window-helpers.ts';

const require = createRequire(import.meta.url);
const fixturesPath = path.resolve(import.meta.dirname, 'fixtures');

type MouseInput = {
  move(x: number, y: number): Promise<unknown>;
  click(button?: 'left' | 'right' | 'middle'): Promise<unknown>;
  getCursorPos(): { x?: number; y?: number; error?: number };
  isWindowAtPoint(handle: Buffer, x: number, y: number): boolean;
  describeWindowAtPoint(x: number, y: number): Record<string, unknown> | null;
  getDiagnostics(): { available?: boolean; sendInputProbeSent?: number; inputDesktop?: string } & Record<
    string,
    unknown
  >;
};

// Real OS input is needed to test mouse pass-through; Wayland cannot inject
// input, so Linux is only covered on X11.
const hasRealInput =
  process.platform === 'win32' || process.platform === 'darwin' || (process.platform === 'linux' && !isWayland);
// Only these can ask the OS which window it hit tests at a point.
const canHitTest = process.platform === 'win32' || process.platform === 'linux';

// A page on a different site from the fixture, which counts its own clicks the
// same way, so that a test can navigate a view while it ignores mouse events.
const dataClickPage = `data:text/html,${encodeURIComponent(
  '<body style="margin:0;height:100vh"><script>' +
    'let clicks = 0;' +
    "document.addEventListener('click', () => { clicks++; });" +
    'window.getClickCount = () => clicks;' +
    '</script></body>'
)}`;

describe('WebContentsView', () => {
  afterEach(async () => {
    await closeAllWindows();
    const existingWCS = webContents.getAllWebContents();
    existingWCS.forEach((contents) => contents.close());
  });

  it('can be instantiated with no arguments', () => {
    // oxlint-disable-next-line no-new
    new WebContentsView();
  });

  it('can be instantiated with no webPreferences', () => {
    // oxlint-disable-next-line no-new
    new WebContentsView({});
  });

  it('accepts existing webContents object', async () => {
    // Compare against the set rather than a count: webContents left to the
    // garbage collector by earlier tests may go away while this one runs.
    const existingWebContents = new Set(webContents.getAllWebContents());

    const wc = (webContents as typeof ElectronInternal.WebContents).create({ sandbox: true });
    defer(() => wc.destroy());
    await wc.loadURL('about:blank');

    const webContentsView = new WebContentsView({
      webContents: wc
    });

    expect(webContentsView.webContents).toBe(wc);
    expect(
      webContents.getAllWebContents().filter((contents) => !existingWebContents.has(contents)),
      'expected only single webcontents to be created'
    ).toEqual([wc]);
  });

  it('ignores native updates after an externally owned webContents is destroyed', async () => {
    const internalWebContents = webContents as typeof ElectronInternal.WebContents;
    const embedder = internalWebContents.create();
    defer(() => embedder.destroy());
    await embedder.loadURL('data:text/html,<iframe src="about:blank"></iframe>');

    const guest = internalWebContents.create({
      type: 'webview',
      embedder
    });
    const webContentsView = new WebContentsView({ webContents: guest });
    await guest.loadURL('about:blank');
    guest.attachToIframe(embedder, embedder.mainFrame.frames[0].frameToken);

    const destroyed = once(guest, 'destroyed');
    guest.destroy();
    await destroyed;

    expect(webContentsView.webContents).toBe(guest);
    expect(() => webContentsView.setBackgroundColor('#123456')).not.toThrow();
    expect(() => webContentsView.setBorderRadius(4)).not.toThrow();
  });

  it('should throw error when created with already attached webContents to BrowserWindow', () => {
    const browserWindow = new BrowserWindow();
    defer(() => browserWindow.webContents.destroy());

    const webContentsView = new WebContentsView();
    defer(() => webContentsView.webContents.destroy());

    browserWindow.contentView.addChildView(webContentsView);
    defer(() => browserWindow.contentView.removeChildView(webContentsView));

    expect(
      () =>
        new WebContentsView({
          webContents: webContentsView.webContents
        })
    ).toThrow('options.webContents is already attached to a window');
  });

  it('should throw an error when adding a destroyed child view to the parent view', async () => {
    const browserWindow = new BrowserWindow();

    const webContentsView = new WebContentsView();
    const wc = webContentsView.webContents;
    wc.loadURL('about:blank');
    wc.destroy();

    const destroyed = once(wc, 'destroyed');
    await destroyed;
    expect(() => browserWindow.contentView.addChildView(webContentsView)).toThrow(
      "Can't add a destroyed child view to a parent view"
    );
  });

  it('should throw error when created with already attached webContents to other WebContentsView', () => {
    const browserWindow = new BrowserWindow();

    const webContentsView = new WebContentsView();
    defer(() => webContentsView.webContents.destroy());
    webContentsView.webContents.loadURL('about:blank');

    expect(
      () =>
        new WebContentsView({
          webContents: browserWindow.webContents
        })
    ).toThrow('options.webContents is already attached to a window');
  });

  it('can be used as content view', () => {
    const w = new BaseWindow({ show: false });
    w.setContentView(new WebContentsView());
  });

  it('can be removed after a close', async () => {
    const w = new BaseWindow({ show: false });
    const v = new View();
    const wcv = new WebContentsView();
    const wc = wcv.webContents;
    w.setContentView(v);
    v.addChildView(wcv);
    await wc.loadURL('about:blank');
    const destroyed = once(wc, 'destroyed');
    wc.executeJavaScript('window.close()').catch(() => {});
    await destroyed;
    expect(wc.isDestroyed()).toBe(true);
    v.removeChildView(wcv);
  });

  it('leaves its parent and stops responding once its webContents is destroyed', async () => {
    const w = new BaseWindow({ show: false });
    const v = new View();
    const wcv = new WebContentsView();
    const child = new View();
    const wc = wcv.webContents;
    w.setContentView(v);
    v.addChildView(wcv);
    wcv.addChildView(child);
    wcv.setBounds({ x: 1, y: 2, width: 30, height: 40 });
    expect(wcv.children).toEqual([child]);
    expect(wcv.getVisible()).toBe(true);

    const destroyed = once(wc, 'destroyed');
    wc.destroy();
    await destroyed;

    expect(v.children).toEqual([]);
    expect(wcv.getBounds()).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(wcv.getVisible()).toBe(false);
    wcv.setBounds({ x: 5, y: 5, width: 5, height: 5 });
    expect(wcv.getBounds()).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    wcv.addChildView(new View());
    expect(() => v.addChildView(wcv)).toThrow("Can't add a destroyed child view to a parent view");
  });

  it('correctly reorders children', () => {
    const w = new BaseWindow({ show: false });
    const cv = new View();
    w.setContentView(cv);

    const wcv1 = new WebContentsView();
    const wcv2 = new WebContentsView();
    const wcv3 = new WebContentsView();
    w.contentView.addChildView(wcv1);
    w.contentView.addChildView(wcv2);
    w.contentView.addChildView(wcv3);

    expect(w.contentView.children).toEqual([wcv1, wcv2, wcv3]);

    w.contentView.addChildView(wcv1);
    w.contentView.addChildView(wcv2);
    expect(w.contentView.children).toEqual([wcv3, wcv1, wcv2]);
  });

  it('handle removal and re-addition of children', () => {
    const w = new BaseWindow({ show: false });
    const cv = new View();
    w.setContentView(cv);

    const wcv1 = new WebContentsView();
    const wcv2 = new WebContentsView();

    expect(w.contentView.children).toEqual([]);

    w.contentView.addChildView(wcv1);
    w.contentView.addChildView(wcv2);

    expect(w.contentView.children).toEqual([wcv1, wcv2]);

    w.contentView.removeChildView(wcv1);

    expect(w.contentView.children).toEqual([wcv2]);

    w.contentView.addChildView(wcv1);

    expect(w.contentView.children).toEqual([wcv2, wcv1]);
  });

  function triggerGCByAllocation() {
    const arr = [];
    for (let i = 0; i < 1000000; i++) {
      arr.push([]);
    }
    return arr;
  }

  it("doesn't crash when GCed during allocation", () =>
    new Promise<void>((resolve) => {
      // oxlint-disable-next-line no-new
      new WebContentsView();
      setTimeout(() => {
        // NB. the crash we're testing for is the lack of a current `v8::Context`
        // when emitting an event in WebContents's destructor. V8 is inconsistent
        // about whether or not there's a current context during garbage
        // collection, and it seems that `v8Util.requestGarbageCollectionForTesting`
        // causes a GC in which there _is_ a current context, so the crash isn't
        // triggered. Thus, we force a GC by other means: namely, by allocating a
        // bunch of stuff.
        triggerGCByAllocation();
        resolve();
      });
    }));

  // Waits for 'blur', which needs the view to have had focus; a window that
  // isn't active doesn't give its new contents initial focus.
  it('does not crash when closed via window.close()', { tags: ['serial'] }, async () => {
    const bw = new BrowserWindow();
    const wcv = new WebContentsView();
    const wc = wcv.webContents;

    await bw.loadURL('data:text/html,<h1>Main Window</h1>');
    bw.contentView.addChildView(wcv);

    const dto = new Promise<boolean>((resolve) => {
      wc.on('blur', () => {
        const devToolsOpen = !wc.isDestroyed() && wc.isDevToolsOpened();
        resolve(devToolsOpen);
      });
    });

    wc.loadURL('data:text/html,<script>window.close()</script>');

    const open = await dto;
    expect(open).toBe(false);
  });

  it('can be fullscreened', { tags: ['serial'] }, async () => {
    const w = new BaseWindow();
    const v = new WebContentsView();
    w.setContentView(v);
    await v.webContents.loadURL('data:text/html,<div id="div">This is a simple div.</div>');

    const enterFullScreen = once(w, 'enter-full-screen');
    await v.webContents.executeJavaScript('document.getElementById("div").requestFullscreen()', true);
    await enterFullScreen;
    expect(w.isFullScreen(), 'isFullScreen').toBe(true);
  });

  it('can be added as a child of another View', async () => {
    const w = new BaseWindow();
    const v = new View();
    const wcv = new WebContentsView();

    await wcv.webContents.loadURL('data:text/html,<div id="div">This is a simple div.</div>');

    v.addChildView(wcv);
    w.contentView.addChildView(v);

    expect(w.contentView.children).toEqual([v]);
    expect(v.children).toEqual([wcv]);
  });

  describe('when moved to another window', () => {
    const moveAndAttachWebview = async (destroyFirstWindow: boolean) => {
      const wA = new BrowserWindow({ show: false });
      const wB = new BrowserWindow({ show: false });
      const view = new WebContentsView({ webPreferences: { webviewTag: true } });
      wA.contentView.addChildView(view);
      wB.contentView.addChildView(view);
      if (destroyFirstWindow) {
        const closed = once(wA, 'closed');
        wA.destroy();
        await closed;
      }
      const attached = once(view.webContents, 'did-attach-webview') as Promise<[any, Electron.WebContents]>;
      await view.webContents.loadURL('data:text/html,<webview src="about:blank"></webview>');
      const [, guest] = await attached;
      return { wB, guest };
    };

    it('gives a <webview> guest the new window as its owner', async () => {
      const { wB, guest } = await moveAndAttachWebview(false);
      expect(BrowserWindow.fromWebContents(guest)).toBe(wB);
    });

    it('gives a <webview> guest the new window as its owner after the old one is destroyed', async () => {
      const { wB, guest } = await moveAndAttachWebview(true);
      expect(BrowserWindow.fromWebContents(guest)).toBe(wB);
    });

    const attachWebviewAndMove = async (destroyFirstWindow: boolean) => {
      const wA = new BrowserWindow({ show: false });
      const wB = new BrowserWindow({ show: false });
      const view = new WebContentsView({ webPreferences: { webviewTag: true } });
      wA.contentView.addChildView(view);
      const attached = once(view.webContents, 'did-attach-webview') as Promise<[any, Electron.WebContents]>;
      await view.webContents.loadURL('data:text/html,<webview src="about:blank"></webview>');
      const [, guest] = await attached;
      expect(BrowserWindow.fromWebContents(guest)).toBe(wA);
      wB.contentView.addChildView(view);
      if (destroyFirstWindow) {
        const closed = once(wA, 'closed');
        wA.destroy();
        await closed;
      }
      return { wB, guest };
    };

    it('moves an attached <webview> guest to the new window', async () => {
      const { wB, guest } = await attachWebviewAndMove(false);
      expect(BrowserWindow.fromWebContents(guest)).toBe(wB);
    });

    it('moves an attached <webview> guest to the new window after the old one is destroyed', async () => {
      const { wB, guest } = await attachWebviewAndMove(true);
      expect(guest.isDestroyed()).toBe(false);
      expect(BrowserWindow.fromWebContents(guest)).toBe(wB);
    });

    for (const mode of ['bottom', 'detach'] as const) {
      it(`moves open DevTools (mode: ${mode}) to the new window`, async () => {
        const wA = new BrowserWindow({ show: false });
        const wB = new BrowserWindow({ show: false });
        const view = new WebContentsView();
        wA.contentView.addChildView(view);
        await view.webContents.loadURL('about:blank');
        const opened = once(view.webContents, 'devtools-opened');
        view.webContents.openDevTools({ mode, activate: false });
        await opened;
        const devtools = view.webContents.devToolsWebContents!;
        expect(BrowserWindow.fromWebContents(devtools)).toBe(wA);
        wB.contentView.addChildView(view);
        expect(BrowserWindow.fromWebContents(devtools)).toBe(wB);
      });
    }
  });

  describe('visibilityState', { tags: ['serial'] }, () => {
    // These pages are only 'visible' while nothing covers their window. On the
    // Windows CI hosts another process's console window can sit above a newly
    // shown window, and Chromium's native occlusion tracker then keeps the page
    // 'hidden'. A BrowserWindow's own webContents is force-shown, but BaseWindow
    // content is not, so keep these windows above everything there (as
    // visibility-state.spec.ts does).
    const alwaysOnTop = process.platform === 'win32';

    async function haveVisibilityState(view: WebContentsView, state: string) {
      const docVisState = await view.webContents.executeJavaScript('document.visibilityState');
      return docVisState === state;
    }

    it('is initially hidden', async () => {
      const v = new WebContentsView();
      await v.webContents.loadURL('data:text/html,<script>initialVisibility = document.visibilityState</script>');
      expect(await v.webContents.executeJavaScript('initialVisibility')).toBe('hidden');
    });

    it('becomes visible when attached', async () => {
      const v = new WebContentsView();
      await v.webContents.loadURL('about:blank');
      expect(await v.webContents.executeJavaScript('document.visibilityState')).toBe('hidden');
      const p = v.webContents.executeJavaScript(
        'new Promise(resolve => document.addEventListener("visibilitychange", resolve))'
      );
      // Ensure that the above listener has been registered before we add the
      // view to the window, or else the visibilitychange event might be
      // dispatched before the listener is registered.
      // executeJavaScript calls are sequential so if this one's finished then
      // the previous one must also have been finished :)
      await v.webContents.executeJavaScript('undefined');
      const w = new BaseWindow({ alwaysOnTop, width: 400, height: 300 });
      w.setContentView(v);
      await p;
      expect(await v.webContents.executeJavaScript('document.visibilityState')).toBe('visible');

      // These two new `expect` calls added in 2026-04-20 @ 2e17a57 are causing
      // CI flakes. https://github.com/electron/electron/issues/51228
      // TODO(ckerr) fix the flakes and re-enable
      //
      // const viewportSize = await v.webContents.executeJavaScript(
      //   '({ width: window.innerWidth, height: window.innerHeight })'
      // );
      // const contentBounds = w.getContentBounds();
      // expect(viewportSize.width).to.equal(contentBounds.width);
      // expect(viewportSize.height).to.equal(contentBounds.height);
    });

    it('is initially visible if load happens after attach', async () => {
      const w = new BaseWindow({ alwaysOnTop });
      const v = new WebContentsView();
      w.contentView = v;
      await v.webContents.loadURL('data:text/html,<script>initialVisibility = document.visibilityState</script>');
      expect(await v.webContents.executeJavaScript('initialVisibility')).toBe('visible');
    });

    it('becomes hidden when parent window is hidden', async () => {
      const w = new BaseWindow({ alwaysOnTop });
      const v = new WebContentsView();
      w.setContentView(v);
      await v.webContents.loadURL('about:blank');
      await waitUntil(async () => await haveVisibilityState(v, 'visible'));
      const p = v.webContents.executeJavaScript(
        'new Promise(resolve => document.addEventListener("visibilitychange", resolve))'
      );
      // We have to wait until the listener above is fully registered before hiding the window.
      // On Windows, the executeJavaScript and the visibilitychange can happen out of order
      // without this.
      await v.webContents.executeJavaScript('0');
      w.hide();
      await p;
      expect(await v.webContents.executeJavaScript('document.visibilityState')).toBe('hidden');
    });

    it('becomes visible when parent window is shown', async () => {
      const w = new BaseWindow({ alwaysOnTop, show: false });
      const v = new WebContentsView();
      w.setContentView(v);
      await v.webContents.loadURL('about:blank');
      expect(await v.webContents.executeJavaScript('document.visibilityState')).toBe('hidden');
      const p = v.webContents.executeJavaScript(
        'new Promise(resolve => document.addEventListener("visibilitychange", resolve))'
      );
      // We have to wait until the listener above is fully registered before hiding the window.
      // On Windows, the executeJavaScript and the visibilitychange can happen out of order
      // without this.
      await v.webContents.executeJavaScript('0');
      w.show();
      await p;
      expect(await v.webContents.executeJavaScript('document.visibilityState')).toBe('visible');
    });

    it('does not change when view is moved between two visible windows', async () => {
      const w = new BaseWindow({ alwaysOnTop });
      const v = new WebContentsView();
      w.setContentView(v);
      await v.webContents.loadURL('about:blank');
      await waitUntil(async () => await haveVisibilityState(v, 'visible'));

      const p = v.webContents.executeJavaScript(
        'new Promise(resolve => document.addEventListener("visibilitychange", () => resolve(document.visibilityState)))'
      );
      // Ensure the listener has been registered.
      await v.webContents.executeJavaScript('undefined');
      const w2 = new BaseWindow({ alwaysOnTop });
      w2.setContentView(v);
      // Wait for the visibility state to settle as "visible".
      // On macOS one visibilitychange event is fired but visibilityState
      // remains "visible". On Win/Linux, two visibilitychange events are
      // fired, a "hidden" and a "visible" one. Reconcile these two models
      // by waiting until at least one event has been fired, and then waiting
      // until the visibility state settles as "visible".
      let visibilityState = await p;
      for (let attempts = 0; visibilityState !== 'visible' && attempts < 10; attempts++) {
        visibilityState = await v.webContents.executeJavaScript(
          'new Promise(resolve => document.visibilityState === "visible" ? resolve("visible") : document.addEventListener("visibilitychange", () => resolve(document.visibilityState)))'
        );
      }
      expect(visibilityState).toBe('visible');
    });

    it('tracks visibility for multiple child WebContentsViews', async () => {
      const w = new BaseWindow({ alwaysOnTop, show: false });
      const cv = new View();
      w.setContentView(cv);

      const v1 = new WebContentsView();
      const v2 = new WebContentsView();
      cv.addChildView(v1);
      cv.addChildView(v2);
      v1.setBounds({ x: 0, y: 0, width: 400, height: 300 });
      v2.setBounds({ x: 0, y: 300, width: 400, height: 300 });

      await v1.webContents.loadURL('about:blank');
      await v2.webContents.loadURL('about:blank');

      await waitUntil(async () => await haveVisibilityState(v1, 'hidden'));
      await waitUntil(async () => await haveVisibilityState(v2, 'hidden'));

      w.show();

      await waitUntil(async () => await haveVisibilityState(v1, 'visible'));
      await waitUntil(async () => await haveVisibilityState(v2, 'visible'));

      w.hide();

      await waitUntil(async () => await haveVisibilityState(v1, 'hidden'));
      await waitUntil(async () => await haveVisibilityState(v2, 'hidden'));
    });

    it('tracks visibility independently when a child WebContentsView is hidden via setVisible', async () => {
      const w = new BaseWindow({ alwaysOnTop });
      const cv = new View();
      w.setContentView(cv);

      const v1 = new WebContentsView();
      const v2 = new WebContentsView();
      cv.addChildView(v1);
      cv.addChildView(v2);
      v1.setBounds({ x: 0, y: 0, width: 400, height: 300 });
      v2.setBounds({ x: 0, y: 300, width: 400, height: 300 });

      await v1.webContents.loadURL('about:blank');
      await v2.webContents.loadURL('about:blank');

      await waitUntil(async () => await haveVisibilityState(v1, 'visible'));
      await waitUntil(async () => await haveVisibilityState(v2, 'visible'));

      v1.setVisible(false);

      await waitUntil(async () => await haveVisibilityState(v1, 'hidden'));
      // v2 should remain visible while v1 is hidden
      expect(await v2.webContents.executeJavaScript('document.visibilityState')).toBe('visible');

      v1.setVisible(true);

      await waitUntil(async () => await haveVisibilityState(v1, 'visible'));
    });

    it('fires a single visibilitychange event per show/hide transition', async () => {
      const w = new BaseWindow({ alwaysOnTop, show: false });
      const v = new WebContentsView();
      w.setContentView(v);
      await v.webContents.loadURL('about:blank');

      await v.webContents.executeJavaScript(`
        window.__visChanges = [];
        document.addEventListener('visibilitychange', () => {
          window.__visChanges.push(document.visibilityState);
        });
      `);

      w.show();
      await waitUntil(async () => await haveVisibilityState(v, 'visible'));

      // Give any delayed/queued occlusion updates time to fire.
      await setTimeoutAsync(1500);

      w.hide();
      await waitUntil(async () => await haveVisibilityState(v, 'hidden'));

      await setTimeoutAsync(1500);

      const changes = await v.webContents.executeJavaScript('window.__visChanges');
      // Expect exactly one 'visible' followed by one 'hidden'. Extra events
      // would indicate the occlusion checker is causing spurious transitions.
      expect(changes).toEqual(['visible', 'hidden']);
    });
  });

  describe('setBounds', () => {
    it('sizes the page when the view is not attached to a window', async () => {
      const v = new WebContentsView();
      v.setBounds({ x: 0, y: 0, width: 400, height: 300 });
      await v.webContents.loadURL('data:text/html,<script>initialSize = [innerWidth, innerHeight]</script>');
      expect(await v.webContents.executeJavaScript('initialSize')).toEqual([400, 300]);
      expect(await v.webContents.executeJavaScript('[innerWidth, innerHeight]')).toEqual([400, 300]);
    });

    it('resizes the page when bounds are set after loading', async () => {
      const v = new WebContentsView();
      v.setBounds({ x: 0, y: 0, width: 400, height: 300 });
      await v.webContents.loadURL('about:blank');
      v.setBounds({ x: 0, y: 0, width: 500, height: 400 });
      await waitUntil(async () => {
        const size = await v.webContents.executeJavaScript('[innerWidth, innerHeight]');
        return size[0] === 500 && size[1] === 400;
      });
    });

    it('resizes the page after the view is removed from a window', async () => {
      const w = new BaseWindow({ width: 400, height: 300 });
      const v = new WebContentsView();
      w.contentView.addChildView(v);
      v.setBounds({ x: 0, y: 0, width: 400, height: 300 });
      await v.webContents.loadURL('about:blank');
      w.contentView.removeChildView(v);
      v.setBounds({ x: 0, y: 0, width: 500, height: 400 });
      await waitUntil(async () => {
        const size = await v.webContents.executeJavaScript('[innerWidth, innerHeight]');
        return size[0] === 500 && size[1] === 400;
      });
    });
  });

  describe('setBorderRadius', () => {
    ifdescribe(hasCapturableScreen())('capture', { tags: ['serial'] }, () => {
      let w: Electron.BaseWindow;
      let v: Electron.WebContentsView;

      const backgroundUrl = `data:text/html,<style>html{background:${encodeURIComponent(HexColors.GREEN)}}</style>`;

      // Points just inside each corner of the captured window, which lie
      // within the cutout while a border radius is applied.
      const inset = 10;
      const corners: Array<(size: Electron.Size) => Electron.Point> = [
        () => ({ x: inset, y: inset }), // top-left
        ({ width }) => ({ x: width - inset, y: inset }), // top-right
        ({ width, height }) => ({ x: width - inset, y: height - inset }), // bottom-right
        ({ height }) => ({ x: inset, y: height - inset }) // bottom-left
      ];

      beforeEach(async () => {
        w = new BaseWindow({
          ...screen.getPrimaryDisplay().workArea,
          show: true,
          frame: false,
          hasShadow: false,
          backgroundColor: HexColors.BLUE,
          roundedCorners: false
        });

        v = new WebContentsView();
        w.setContentView(v);
        v.setBorderRadius(100);

        const readyForCapture = once(v.webContents, 'ready-to-show');
        v.webContents.loadURL(backgroundUrl);
        await readyForCapture;
      });

      afterEach(() => {
        w.destroy();
        w = v = null!;
      });

      it('should render with cutout corners', async () => {
        const capture = ScreenCapture.forWindow(w);

        for (const corner of corners) {
          await capture.expectColorAtPointMatches(HexColors.BLUE, corner);
        }

        // Center should be WebContents page background color
        await capture.expectColorAtCenterMatches(HexColors.GREEN);
      });

      it('should allow resetting corners', async () => {
        v.setBorderRadius(0);

        await nextFrameTime();
        const capture = ScreenCapture.forWindow(w);
        await capture.expectColorAtPointMatches(HexColors.GREEN, corners[0]);
        await capture.expectColorAtCenterMatches(HexColors.GREEN);
      });

      it('should render when set before attached', async () => {
        v = new WebContentsView();
        v.setBorderRadius(100); // must set before

        w.setContentView(v);

        const readyForCapture = once(v.webContents, 'ready-to-show');
        v.webContents.loadURL(backgroundUrl);
        await readyForCapture;

        const capture = ScreenCapture.forWindow(w);
        await capture.expectColorAtPointMatches(HexColors.BLUE, corners[0]);
        await capture.expectColorAtCenterMatches(HexColors.GREEN);
      });
    });

    it('should allow setting when not attached', async () => {
      const v = new WebContentsView();
      v.setBorderRadius(100);
    });
  });

  describe('focusOnNavigation webPreference', { tags: ['serial'] }, () => {
    it('focuses the webContents on navigation by default', async () => {
      const w = new BrowserWindow();
      await once(w, 'focus');
      const v = new WebContentsView();
      w.setContentView(v);
      await v.webContents.loadURL('about:blank');
      const devToolsFocused = once(v.webContents, 'devtools-focused');
      v.webContents.openDevTools({ mode: 'right' });
      await devToolsFocused;
      expect(v.webContents.isFocused()).toBe(false);
      const focused = once(v.webContents, 'focus');
      await v.webContents.loadURL('data:text/html,<body>test</body>');
      await focused;
      expect(v.webContents.isFocused()).toBe(true);
    });

    it('does not focus the webContents on navigation when focusOnNavigation is false', async () => {
      const w = new BrowserWindow();
      await once(w, 'focus');
      const v = new WebContentsView({
        webPreferences: {
          focusOnNavigation: false
        }
      });
      w.setContentView(v);
      await v.webContents.loadURL('about:blank');
      const devToolsFocused = once(v.webContents, 'devtools-focused');
      v.webContents.openDevTools({ mode: 'right' });
      await devToolsFocused;
      expect(v.webContents.isFocused()).toBe(false);
      await v.webContents.loadURL('data:text/html,<body>test</body>');
      expect(v.webContents.isFocused()).toBe(false);
    });
  });

  describe('setIgnoreMouseEvents', () => {
    afterEach(closeAllWindows);

    it('does not throw when toggled', () => {
      const v = new WebContentsView();
      expect(() => v.setIgnoreMouseEvents(false)).not.toThrow();
      expect(() => v.setIgnoreMouseEvents(true)).not.toThrow();
    });

    it('correctly records state when toggled', () => {
      const v = new WebContentsView();
      expect(v.getIgnoreMouseEvents()).toBe(false);
      v.setIgnoreMouseEvents(true);
      expect(v.getIgnoreMouseEvents()).toBe(true);
      v.setIgnoreMouseEvents(false);
      expect(v.getIgnoreMouseEvents()).toBe(false);
    });

    it("does not change a child view's own setting when the parent ignores", () => {
      const parent = new View();
      const child = new WebContentsView();
      parent.addChildView(child);
      expect(child.getIgnoreMouseEvents()).toBe(false);

      // The child ignores with its parent but still reports its own setting.
      parent.setIgnoreMouseEvents(true);
      expect(parent.getIgnoreMouseEvents()).toBe(true);
      expect(child.getIgnoreMouseEvents()).toBe(false);

      parent.setIgnoreMouseEvents(false);
      expect(child.getIgnoreMouseEvents()).toBe(false);

      // A child's own setting survives its parent toggling.
      child.setIgnoreMouseEvents(true);
      parent.setIgnoreMouseEvents(true);
      parent.setIgnoreMouseEvents(false);
      expect(child.getIgnoreMouseEvents()).toBe(true);
    });

    it('does not throw for a WebContentsView, before and after attach', async () => {
      const w = new BaseWindow({ show: false });
      const view = new WebContentsView();
      expect(() => view.setIgnoreMouseEvents(false)).not.toThrow(); // before attach
      w.contentView.addChildView(view);
      expect(() => view.setIgnoreMouseEvents(true)).not.toThrow(); // after attach
    });

    it('survives destroy/toggle churn', () => {
      const view = new WebContentsView();
      view.setIgnoreMouseEvents(false);
      view.setIgnoreMouseEvents(true);
      view.setIgnoreMouseEvents(false);
      view.webContents.destroy();
      expect(() => view.setIgnoreMouseEvents(true)).not.toThrow();
    });

    it('does not let a view change a page another view adopted', () => {
      // Adoption is only possible while the page is not in a window.
      const original = new WebContentsView();
      const adopted = new WebContentsView({ webContents: original.webContents });
      expect(adopted.getIgnoreMouseEvents()).toBe(false);

      // The old owner's calls must not reach the page or throw.
      expect(() => original.setIgnoreMouseEvents(true)).not.toThrow();
      expect(() => original.setIgnoreMouseEvents(false)).not.toThrow();
      expect(original.getIgnoreMouseEvents()).toBe(false);
      expect(adopted.getIgnoreMouseEvents()).toBe(false);
    });

    ifdescribe(hasRealInput && !process.env.ELECTRON_SKIP_NATIVE_MODULE_TESTS)(
      'with real mouse input',
      { tags: ['serial'] },
      () => {
        let mouse: MouseInput;
        let initialCursor: { x?: number; y?: number } | undefined;
        let skipReason: string | undefined;

        // Window placement in DIPs. OUTSIDE is well clear of the window.
        const BOUNDS = { x: 100, y: 100, width: 400, height: 400 };
        const OUTSIDE = { x: 30, y: 30 };

        // Converts DIPs to the coordinates the addon takes: physical pixels on
        // Windows and X11, points (which are DIPs) on macOS.
        const toScreen = (dip: Electron.Point) => (process.platform === 'darwin' ? dip : screen.dipToScreenPoint(dip));

        // Moves the real cursor to a point in DIPs and waits until the OS
        // reports it there, so a click cannot land before the move arrives.
        const moveTo = async (dip: Electron.Point, timeout?: number) => {
          const p = toScreen(dip);
          await mouse.move(p.x, p.y);
          await waitUntil(
            () => {
              const { x, y } = mouse.getCursorPos();
              return x === p.x && y === p.y;
            },
            { timeout }
          );
        };

        // Why input injection does not work on this machine, or undefined if
        // it does.
        const cannotInject = async () => {
          const diagnostics = mouse.getDiagnostics();
          if (process.platform === 'win32') {
            if (diagnostics.sendInputProbeSent !== 1 || diagnostics.inputDesktop !== 'Default') {
              return `SendInput cannot inject mouse input on this machine: ${JSON.stringify(diagnostics)}`;
            }
            return undefined;
          }
          if (!diagnostics.available) {
            return `mouse input is unavailable: ${JSON.stringify(diagnostics)}`;
          }
          // macOS drops posted events silently without the Accessibility
          // permission, so check that a move lands.
          try {
            await moveTo(OUTSIDE, 2000);
          } catch {
            return `injected moves do not move the cursor: ${JSON.stringify({
              ...diagnostics,
              cursor: mouse.getCursorPos()
            })}`;
          }
          return undefined;
        };

        beforeAll(async () => {
          mouse = require('@electron-ci/mouse-input');
          initialCursor = mouse.getCursorPos();
          skipReason = await cannotInject();
          if (skipReason) {
            // On CI this must not turn into a silent skip, or a runner image
            // change would quietly disable the test.
            if (process.env.CI) throw new Error(skipReason);
            console.warn(`Skipping real mouse input specs. ${skipReason}`);
          }
        });

        beforeEach(async (ctx) => {
          if (skipReason) {
            ctx.skip();
            return;
          }
          await moveTo(OUTSIDE);
        });

        afterAll(async () => {
          if (mouse && initialCursor?.x !== undefined && initialCursor?.y !== undefined) {
            await mouse.move(initialCursor.x, initialCursor.y);
          }
        });

        const clickCount = (view: Electron.WebContentsView) =>
          view.webContents.executeJavaScript('window.getClickCount()') as Promise<number>;

        // Clicks at a point in the window's content area, in DIPs, after
        // checking that the OS hit tests this window there.
        const clickAt = async (w: Electron.BaseWindow, point: Electron.Point) => {
          if (canHitTest) {
            const screenPoint = toScreen(point);
            expect(
              mouse.isWindowAtPoint(w.getNativeWindowHandle(), screenPoint.x, screenPoint.y),
              'the window must be the one the OS hit tests at the click point'
            ).toBe(true);
          }
          await moveTo(point);
          await mouse.click();
        };

        // The centre of a window's content area.
        const centerOf = (w: Electron.BaseWindow) => {
          const { x, y, width, height } = w.getContentBounds();
          return { x: x + Math.floor(width / 2), y: y + Math.floor(height / 2) };
        };

        // frame: false, explicit bounds and always-on-top keep other windows
        // off the click point. Above NSNormalWindowLevel macOS also accepts
        // the first click into an inactive app, which -acceptsFirstMouse:
        // otherwise drops for input posted from this process.
        const showClickWindow = () => {
          const w = new BaseWindow({ ...BOUNDS, show: true, frame: false, useContentSize: true });
          w.setAlwaysOnTop(true);
          return w;
        };

        // The page that counts clicks.
        const clickPage = path.join(fixturesPath, 'pages', 'click.html');
        const addClickView = async (parent: Electron.View, bounds: Electron.Rectangle) => {
          const view = new WebContentsView();
          parent.addChildView(view);
          view.setBounds(bounds);
          await view.webContents.loadFile(clickPage);
          return view;
        };

        it('lets a click through the ignoring view and takes it back', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);
          const top = await addClickView(w.contentView, fill);

          top.setIgnoreMouseEvents(true);

          // Let both views paint before input arrives.
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);
          expect(await clickCount(top)).toBe(0);

          top.setIgnoreMouseEvents(false);

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(top)) === 1);
          expect(await clickCount(bottom)).toBe(1);
        });

        it('lets a click through the children of an ignoring view', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);

          // The ignoring parent's child page must not take the click either.
          const parent = new View();
          w.contentView.addChildView(parent);
          parent.setBounds(fill);
          const child = await addClickView(parent, fill);

          parent.setIgnoreMouseEvents(true);

          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);
          expect(await clickCount(child)).toBe(0);

          parent.setIgnoreMouseEvents(false);

          // Without the parent ignoring, the click reaches the child again.
          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(child)) === 1);
          expect(await clickCount(bottom)).toBe(1);
        });

        it('lets a click through grandchildren of an ignoring view', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);

          const outer = new View();
          w.contentView.addChildView(outer);
          outer.setBounds(fill);
          const middle = new View();
          outer.addChildView(middle);
          middle.setBounds(fill);
          const leaf = await addClickView(middle, fill);

          outer.setIgnoreMouseEvents(true);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);
          expect(await clickCount(leaf)).toBe(0);

          outer.setIgnoreMouseEvents(false);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(leaf)) === 1);
          expect(await clickCount(bottom)).toBe(1);
        });

        it('starts a child ignoring when added to a view that already ignores', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);

          const parent = new View();
          w.contentView.addChildView(parent);
          parent.setBounds(fill);
          parent.setIgnoreMouseEvents(true);

          const child = await addClickView(parent, fill);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);
          expect(await clickCount(child)).toBe(0);

          parent.setIgnoreMouseEvents(false);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(child)) === 1);
          expect(await clickCount(bottom)).toBe(1);
        });

        it('lets a click through an ignoring plain view', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);

          const overlay = new View();
          overlay.setBackgroundColor('#ff0000');
          overlay.setBounds(fill);
          w.contentView.addChildView(overlay);
          overlay.setIgnoreMouseEvents(true);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);

          overlay.setIgnoreMouseEvents(false);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await nextFrameTime();
          expect(await clickCount(bottom)).toBe(1);
        });

        it.each([
          { removal: 'explicit', detachFirst: true },
          { removal: 'implicit', detachFirst: false }
        ])('restores input after $removal removal from an ignoring view', async ({ detachFirst }) => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);
          const parent = new View();
          w.contentView.addChildView(parent);
          parent.setBounds(fill);
          parent.setIgnoreMouseEvents(true);
          const child = await addClickView(parent, fill);

          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);
          expect(await clickCount(child)).toBe(0);

          // Without explicit removal, setContentView reparents the child.
          if (detachFirst) parent.removeChildView(child);
          w.setContentView(child);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(child)) === 1);
          expect(await clickCount(bottom)).toBe(1);
        });

        it('does not let a view change a page another view adopted', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);

          // The page comes from a view that was never added to a window, which
          // is the only way another view can adopt it.
          const original = new WebContentsView();
          await original.webContents.loadFile(clickPage);
          const adopted = new WebContentsView({ webContents: original.webContents });
          w.contentView.addChildView(adopted);
          adopted.setBounds(fill);
          expect(adopted.getIgnoreMouseEvents()).toBe(false);

          // The view that gave the page away must not be able to change it.
          original.setIgnoreMouseEvents(true);

          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(adopted)) === 1);
          expect(await clickCount(bottom)).toBe(0);
        });

        it('applies an ignore set before attaching', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);

          const original = new WebContentsView();
          await original.webContents.loadFile(clickPage);
          const adopted = new WebContentsView({ webContents: original.webContents });
          adopted.setIgnoreMouseEvents(true);
          w.contentView.addChildView(adopted);
          adopted.setBounds(fill);

          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);
          expect(await clickCount(adopted)).toBe(0);
        });

        it('applies the adopting view setting when attached', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);

          const original = new WebContentsView();
          await original.webContents.loadFile(clickPage);
          // The page's native view is marked ignoring by the old owner.
          original.setIgnoreMouseEvents(true);
          const adopted = new WebContentsView({ webContents: original.webContents });
          expect(adopted.getIgnoreMouseEvents()).toBe(false);
          // Attaching must re-apply the adopted view's own (false) state.
          w.contentView.addChildView(adopted);
          adopted.setBounds(fill);

          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(adopted)) === 1);
          expect(await clickCount(bottom)).toBe(0);
        });

        it('keeps ignoring across a cross-site navigation', async () => {
          const w = showClickWindow();
          const fill = { x: 0, y: 0, width: 400, height: 400 };

          const bottom = await addClickView(w.contentView, fill);
          const top = await addClickView(w.contentView, fill);

          top.setIgnoreMouseEvents(true);

          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 1);
          expect(await clickCount(top)).toBe(0);

          // A data: URL is a different site from the file: page, so navigating
          // to it swaps the page's RenderViewHost.
          await top.webContents.loadURL(dataClickPage);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(bottom)) === 2);
          expect(await clickCount(top)).toBe(0);

          top.setIgnoreMouseEvents(false);
          await nextFrameTime();

          await clickAt(w, centerOf(w));
          await waitUntil(async () => (await clickCount(top)) === 1);
          expect(await clickCount(bottom)).toBe(2);
        });
      }
    );
  });
});
