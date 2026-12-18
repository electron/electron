import { ipcMain, BrowserWindow } from 'electron/main';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { once } from 'node:events';

import { ifit } from './lib/spec-helpers.ts';
import { closeWindow } from './lib/window-helpers.ts';

describe('ipcRenderer module', () => {
  let w: BrowserWindow;
  beforeAll(async () => {
    w = new BrowserWindow({
      show: false,
      webPreferences: {
        nodeIntegration: true,
        nodeIntegrationInSubFrames: true,
        contextIsolation: false
      }
    });
    await w.loadURL('about:blank');
    w.webContents.on('console-message', ({ message }) => console.error(message));
  });
  afterAll(async () => {
    await closeWindow(w);
    w = null as unknown as BrowserWindow;
  });

  describe('send()', () => {
    it('should work when sending an object containing id property', async () => {
      const obj = {
        id: 1,
        name: 'ly'
      };
      const message = once(ipcMain, 'message');
      await w.webContents.executeJavaScript(`{
        const { ipcRenderer } = require('electron')
        ipcRenderer.send('message', ${JSON.stringify(obj)})
      }`);
      const [, received] = await message;
      expect(received).toEqual(obj);
    });

    it('can send instances of Date as Dates', async () => {
      const isoDate = new Date().toISOString();
      const message = once(ipcMain, 'message');
      await w.webContents.executeJavaScript(`{
        const { ipcRenderer } = require('electron')
        ipcRenderer.send('message', new Date(${JSON.stringify(isoDate)}))
      }`);
      const [, received] = await message;
      expect(received.toISOString()).toBe(isoDate);
    });

    it('can send instances of Buffer', async () => {
      const data = 'hello';
      const message = once(ipcMain, 'message');
      await w.webContents.executeJavaScript(`{
        const { ipcRenderer } = require('electron')
        ipcRenderer.send('message', Buffer.from(${JSON.stringify(data)}))
      }`);
      const [, received] = await message;
      expect(received).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(data).equals(received)).toBe(true);
    });

    it('throws when sending objects with DOM class prototypes', async () => {
      await expect(
        w.webContents.executeJavaScript(`{
        const { ipcRenderer } = require('electron')
        ipcRenderer.send('message', document.location)
      }`)
      ).rejects.toThrow();
    });

    it('does not crash when sending external objects', async () => {
      await expect(
        w.webContents.executeJavaScript(`{
        const { ipcRenderer } = require('electron')
        const http = require('node:http')

        const request = http.request({ port: 5000, hostname: '127.0.0.1', method: 'GET', path: '/' })
        const stream = request.agent.sockets['127.0.0.1:5000:'][0]._handle._externalStream

        ipcRenderer.send('message', stream)
      }`)
      ).rejects.toThrow();
    });

    it('can send objects that both reference the same object', async () => {
      const message = once(ipcMain, 'message');
      await w.webContents.executeJavaScript(`{
        const { ipcRenderer } = require('electron')

        const child = { hello: 'world' }
        const foo = { name: 'foo', child: child }
        const bar = { name: 'bar', child: child }
        const array = [foo, bar]

        ipcRenderer.send('message', array, foo, bar, child)
      }`);

      const child = { hello: 'world' };
      const foo = { name: 'foo', child };
      const bar = { name: 'bar', child };
      const array = [foo, bar];

      const [, arrayValue, fooValue, barValue, childValue] = await message;
      expect(arrayValue).toEqual(array);
      expect(fooValue).toEqual(foo);
      expect(barValue).toEqual(bar);
      expect(childValue).toEqual(child);
    });

    it('can handle cyclic references', async () => {
      const message = once(ipcMain, 'message');
      await w.webContents.executeJavaScript(`{
        const { ipcRenderer } = require('electron')
        const array = [5]
        array.push(array)

        const child = { hello: 'world' }
        child.child = child
        ipcRenderer.send('message', array, child)
      }`);

      const [, arrayValue, childValue] = await message;
      expect(arrayValue[0]).toBe(5);
      expect(arrayValue[1]).toBe(arrayValue);

      expect(childValue.hello).toBe('world');
      expect(childValue.child).toBe(childValue);
    });
  });

  describe('sendSync()', () => {
    it('can be replied to by setting event.returnValue', async () => {
      ipcMain.once('echo', (event, msg) => {
        event.returnValue = msg;
      });
      const msg = await w.webContents.executeJavaScript(`new Promise(resolve => {
        const { ipcRenderer } = require('electron')
        resolve(ipcRenderer.sendSync('echo', 'test'))
      })`);
      expect(msg).toBe('test');
    });
  });

  describe('ipcRenderer.on', () => {
    it('is not used for internals', async () => {
      const result = await w.webContents.executeJavaScript(`
        require('electron').ipcRenderer.eventNames()
      `);
      expect(result).toEqual([]);
    });
  });

  describe('ipcRenderer.removeAllListeners', () => {
    it('removes only the given channel', async () => {
      const result = await w.webContents.executeJavaScript(`
        (() => {
          const { ipcRenderer } = require('electron');

          ipcRenderer.on('channel1', () => {});
          ipcRenderer.on('channel2', () => {});

          ipcRenderer.removeAllListeners('channel1');

          return ipcRenderer.eventNames();
        })()
      `);
      expect(result).toEqual(['channel2']);
    });

    it('removes all channels if no channel is specified', async () => {
      const result = await w.webContents.executeJavaScript(`
        (() => {
          const { ipcRenderer } = require('electron');

          ipcRenderer.on('channel1', () => {});
          ipcRenderer.on('channel2', () => {});

          ipcRenderer.removeAllListeners();

          return ipcRenderer.eventNames();
        })()
      `);
      expect(result).toEqual([]);
    });
  });

  describe('after context is released', () => {
    // With --coverage (script/spec-runner.js) every new renderer context waits
    // for the coverage collector before it runs, which the synchronous
    // window.open() below cannot.
    ifit(!process.env.ELECTRON_SPEC_COVERAGE_DIR)('throws an exception', async () => {
      const error = await w.webContents.executeJavaScript(
        `(${() => {
          const child = window.open('', 'child', 'show=no,nodeIntegration=yes')! as any;
          const childIpc = child.require('electron').ipcRenderer;
          child.close();
          return new Promise((resolve) => {
            setInterval(() => {
              try {
                childIpc.send('hello');
              } catch (e) {
                resolve(e);
              }
            }, 16);
          });
        }})()`
      );
      expect(error).toHaveProperty('message', 'IPC method called after context was released');
    });
  });
});
