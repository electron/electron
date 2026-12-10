import { BrowserWindow } from 'electron';

import { afterEach, describe, expect, it } from 'vitest';

import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { closeAllWindows } from './lib/window-helpers.ts';

const fixturesPath = path.resolve(import.meta.dirname, 'fixtures');

describe('autofill', { tags: ['serial'], retry: 0 }, () => {
  afterEach(closeAllWindows);

  it('can be selected via keyboard for a <datalist> with text type', async () => {
    const w = new BrowserWindow({ show: true });
    await w.loadFile(path.join(fixturesPath, 'pages', 'datalist-text.html'));
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });

    const inputText = 'clap';
    for (const keyCode of inputText) {
      w.webContents.sendInputEvent({ type: 'char', keyCode });
      await setTimeout(100);
    }

    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });

    const value = await w.webContents.executeJavaScript("document.querySelector('input').value");
    expect(value).toBe('Eric Clapton');
  });

  it('can be selected via keyboard for a <datalist> with time type', async () => {
    const w = new BrowserWindow({ show: true });
    await w.loadFile(path.join(fixturesPath, 'pages', 'datalist-time.html'));

    const inputText = '11P'; // 1:01 PM
    for (const keyCode of inputText) {
      w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      w.webContents.sendInputEvent({ type: 'keyDown', keyCode });
      w.webContents.sendInputEvent({ type: 'char', keyCode });
      await setTimeout(100);
    }

    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });

    const value = await w.webContents.executeJavaScript("document.querySelector('input').value");
    expect(value).toBe('13:01');
  });

  it('does not crash or leak when triggering a <datalist> popup in a hidden window', async () => {
    const appPath = path.join(fixturesPath, 'apps', 'autofill-hidden-window');
    const appProcess = childProcess.spawn(process.execPath, [appPath]);
    const [code, signal] = await once(appProcess, 'exit');
    expect(code).toBe(0);
    expect(signal).toBeNull();
  });

  // An OOPIF datalist case is not asserted here because
  // webContents.sendInputEvent forwards keyboard events to the main frame's
  // RenderWidgetHost only, so a spec test cannot drive keyboard input into an
  // out-of-process subframe.
});
