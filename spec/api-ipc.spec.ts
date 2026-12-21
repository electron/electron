import { nativeImage } from 'electron/common';
import {
  app,
  BrowserWindow,
  ipcMain,
  type IpcMainInvokeEvent,
  MessageChannelMain,
  type WebContents
} from 'electron/main';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { EventEmitter, once } from 'node:events';
import * as http from 'node:http';
import * as path from 'node:path';

import { defer, ifit, listen, startRemoteControlApp } from './lib/spec-helpers.ts';
import { closeAllWindows } from './lib/window-helpers.ts';

const v8Util = process._linkedBinding('electron_common_v8_util');
const fixturesPath = path.resolve(import.meta.dirname, 'fixtures');

describe('ipc module', () => {
  describe('invoke', () => {
    let w: BrowserWindow;

    beforeAll(async () => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
    });
    afterAll(async () => {
      w.destroy();
    });

    async function rendererInvoke(...args: any[]) {
      const { ipcRenderer } = require('electron');
      try {
        const result = await ipcRenderer.invoke('test', ...args);
        ipcRenderer.send('result', { result });
      } catch (e) {
        ipcRenderer.send('result', { error: (e as Error).message });
      }
    }

    it('receives a response from a synchronous handler', async () => {
      ipcMain.handleOnce('test', (e: IpcMainInvokeEvent, arg: number) => {
        expect(arg).toBe(123);
        return 3;
      });
      const done = new Promise<void>((resolve) =>
        ipcMain.once('result', (e, arg) => {
          expect(arg).toEqual({ result: 3 });
          resolve();
        })
      );
      await w.webContents.executeJavaScript(`(${rendererInvoke})(123)`);
      await done;
    });

    it('receives a response from an asynchronous handler', async () => {
      ipcMain.handleOnce('test', async (e: IpcMainInvokeEvent, arg: number) => {
        expect(arg).toBe(123);
        await new Promise(setImmediate);
        return 3;
      });
      const done = new Promise<void>((resolve) =>
        ipcMain.once('result', (e, arg) => {
          expect(arg).toEqual({ result: 3 });
          resolve();
        })
      );
      await w.webContents.executeJavaScript(`(${rendererInvoke})(123)`);
      await done;
    });

    it('receives a NativeImage response', async () => {
      const image = nativeImage.createFromPath(path.join(fixturesPath, 'assets', 'logo.png'));
      ipcMain.handleOnce('test', () => image);
      const result = once(ipcMain, 'result');
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      const [, arg] = await result;
      expect(arg.result.toPNG()).toEqual(image.toPNG());
    });

    it('receives a response from a handler that returns a lazy thenable', async () => {
      // Promise subclasses such as this one only start their work when
      // then() is called, so the reply must go through it.
      class Lazy extends Promise<number> {
        static get [Symbol.species]() {
          return Promise;
        }

        started = false;
        then(onFulfilled?: any, onRejected?: any): any {
          this.started = true;
          return Promise.resolve(3).then(onFulfilled, onRejected);
        }
      }
      let returned: Lazy | undefined;
      ipcMain.handleOnce('test', () => {
        returned = new Lazy(() => {});
        return returned;
      });
      const result = once(ipcMain, 'result');
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      const [, arg] = await result;
      expect(arg).toEqual({ result: 3 });
      expect(returned?.started).toBe(true);
    });

    it('receives an error from a synchronous handler', async () => {
      ipcMain.handleOnce('test', () => {
        throw new Error('some error');
      });
      const done = new Promise<void>((resolve) =>
        ipcMain.once('result', (e, arg) => {
          expect(arg.error).toMatch(/some error/);
          resolve();
        })
      );
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      await done;
    });

    it('receives an error when the handler result cannot be cloned', async () => {
      ipcMain.handleOnce('test', () => ({ notCloneable() {} }));
      const result = once(ipcMain, 'result');
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      const [, arg] = await result;
      expect(arg.error).toMatch(/could not be cloned/);
    });

    it('receives an error from an asynchronous handler', async () => {
      ipcMain.handleOnce('test', async () => {
        await new Promise(setImmediate);
        throw new Error('some error');
      });
      const done = new Promise<void>((resolve) =>
        ipcMain.once('result', (e, arg) => {
          expect(arg.error).toMatch(/some error/);
          resolve();
        })
      );
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      await done;
    });

    it('does not report an unhandled rejection for a handler that rejects', async () => {
      let unhandled = false;
      const onUnhandled = () => {
        unhandled = true;
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        // Rejected before it is returned: an async function that throws
        // before its first await.
        ipcMain.handleOnce('test', async () => {
          throw new Error('some error');
        });
        const result = once(ipcMain, 'result');
        await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
        const [, arg] = await result;
        expect(arg.error).toMatch(/some error/);
        await new Promise(setImmediate);
        expect(unhandled).toBe(false);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('throws an error if no handler is registered', async () => {
      const done = new Promise<void>((resolve) =>
        ipcMain.once('result', (e, arg) => {
          expect(arg.error).toMatch(/No handler registered/);
          resolve();
        })
      );
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      await done;
    });

    it('throws an error when invoking a handler that was removed', async () => {
      ipcMain.handle('test', () => {});
      ipcMain.removeHandler('test');
      const done = new Promise<void>((resolve) =>
        ipcMain.once('result', (e, arg) => {
          expect(arg.error).toMatch(/No handler registered/);
          resolve();
        })
      );
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      await done;
    });

    it('forbids multiple handlers', async () => {
      ipcMain.handle('test', () => {});
      try {
        expect(() => {
          ipcMain.handle('test', () => {});
        }).toThrow(/second handler/);
      } finally {
        ipcMain.removeHandler('test');
      }
    });

    it('throws an error in the renderer if the reply callback is dropped', async () => {
      ipcMain.handleOnce(
        'test',
        () =>
          new Promise(() => {
            // Never resolves. Dropping the only reference to the reply callback
            // and collecting it without a native stack scan (see v8Util) is what
            // makes the renderer's invoke() reject.
            v8Util.requestGarbageCollectionForTesting({ execution: 'async' });
          })
      );
      const result = once(ipcMain, 'result');
      await w.webContents.executeJavaScript(`(${rendererInvoke})()`);
      const [, { error }] = await result;
      expect(error).toMatch(/reply was never sent/);
    });
  });

  describe('payloads across the shared-memory threshold', () => {
    let w: BrowserWindow;
    const sizes = [0, 1, 65535, 65536, 65537, 256 * 1024 + 3, 3 * 1024 * 1024 + 1];

    beforeAll(async () => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      ipcMain.handle('echo-large', (_e, arg) => arg);
      ipcMain.on('echo-large-sync', (e, arg) => {
        e.returnValue = arg;
      });
      ipcMain.on('echo-large-send', (e, arg) => {
        e.sender.send('echo-large-reply', arg);
      });
    });
    afterAll(async () => {
      w.destroy();
      ipcMain.removeHandler('echo-large');
      ipcMain.removeAllListeners('echo-large-sync');
      ipcMain.removeAllListeners('echo-large-send');
    });

    function digest(value: any): any {
      if (typeof value === 'string') return { string: value.length, ends: value.slice(0, 4) + value.slice(-4) };
      if (value instanceof Uint8Array) {
        return { u8: value.length, sum: value.reduce((a: number, b: number) => (a + b) % 65521, 0) };
      }
      return { text: digest(value.text), bytes: digest(value.bytes), meta: value.meta };
    }

    function samples(n: number) {
      const text = `<${'x'.repeat(n)}>`;
      const bytes = new Uint8Array(n).map((_, i) => (i * 7) & 255);
      return [text, bytes, { text, bytes, meta: { n, list: [1, 'two', { three: true }] } }];
    }

    it('round trips strings, typed arrays and nested objects of each size through invoke, sendSync and send', async () => {
      const result = await w.webContents.executeJavaScript(
        `(${async (sizes: number[], samples: (n: number) => any[], digest: (v: any) => any) => {
          const { ipcRenderer } = require('electron');
          const out: any[] = [];
          for (const n of sizes) {
            for (const value of samples(n)) {
              out.push(digest(await ipcRenderer.invoke('echo-large', value)));
              out.push(digest(ipcRenderer.sendSync('echo-large-sync', value)));
              out.push(
                digest(
                  await new Promise((resolve) => {
                    ipcRenderer.once('echo-large-reply', (_e: any, v: any) => resolve(v));
                    ipcRenderer.send('echo-large-send', value);
                  })
                )
              );
            }
          }
          return out;
        }})(${JSON.stringify(sizes)}, ${samples}, ${digest})`,
        true
      );
      const expected = sizes.flatMap((n) => samples(n).flatMap((value) => Array(3).fill(digest(value))));
      expect(result).toEqual(expected);
    });

    ifit(process.arch === 'x64' || process.arch === 'arm64')(
      'throws a size-limit error when sending an oversized IPC message',
      async () => {
        await expect(
          w.webContents.executeJavaScript(`(async () => {
            const { ipcRenderer } = require('electron');
            const size = 2 ** 31;
            // Resizable buffers use V8's page allocator, bypassing the regular ArrayBuffer allocation limit.
            const buffer = new ArrayBuffer(size, { maxByteLength: size });
            ipcRenderer.send('oversized-ipc', buffer);
          })()`)
        ).rejects.toThrow(/^IPC message exceeds the maximum serialized size\.$/);
      }
    );

    ifit(process.arch === 'x64' || process.arch === 'arm64')(
      'sends a maximum-length string followed by another value without crashing',
      async () => {
        defer(() => ipcMain.removeAllListeners('x'));
        const received = new Promise<number[]>((resolve) => {
          ipcMain.once('x', (_event, [text, value]: [string, number]) => {
            resolve([text.length, value]);
          });
        });
        await w.webContents.executeJavaScript(
          `(${function () {
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('x', ['x'.repeat(2 ** 29 - 24), 1]);
          }})()`
        );

        expect(await received).toEqual([2 ** 29 - 24, 1]);
        expect(
          await w.webContents.executeJavaScript(
            `require('electron').ipcRenderer.sendSync('echo-large-sync', 'still alive')`
          )
        ).toBe('still alive');
      }
    );
  });

  describe('ordering', () => {
    let w: BrowserWindow;

    beforeAll(async () => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
    });
    afterAll(async () => {
      w.destroy();
    });

    it('between send and sendSync is consistent', async () => {
      const received: number[] = [];
      ipcMain.on('test-async', (e, i) => {
        received.push(i);
      });
      ipcMain.on('test-sync', (e, i) => {
        received.push(i);
        e.returnValue = null;
      });
      const done = new Promise<void>((resolve) =>
        ipcMain.once('done', () => {
          resolve();
        })
      );
      function rendererStressTest() {
        const { ipcRenderer } = require('electron');
        for (let i = 0; i < 1000; i++) {
          switch ((Math.random() * 2) | 0) {
            case 0:
              ipcRenderer.send('test-async', i);
              break;
            case 1:
              ipcRenderer.sendSync('test-sync', i);
              break;
          }
        }
        ipcRenderer.send('done');
      }
      try {
        await Promise.all([w.webContents.executeJavaScript(`(${rendererStressTest})()`), done]);
      } finally {
        ipcMain.removeAllListeners('test-async');
        ipcMain.removeAllListeners('test-sync');
      }
      expect(received).toHaveLength(1000);
      expect(received).toEqual([...received].sort((a, b) => a - b));
    });

    it('between send, sendSync, and invoke is consistent', async () => {
      const received: number[] = [];
      ipcMain.handle('test-invoke', (e, i) => {
        received.push(i);
      });
      ipcMain.on('test-async', (e, i) => {
        received.push(i);
      });
      ipcMain.on('test-sync', (e, i) => {
        received.push(i);
        e.returnValue = null;
      });
      const done = new Promise<void>((resolve) =>
        ipcMain.once('done', () => {
          resolve();
        })
      );
      function rendererStressTest() {
        const { ipcRenderer } = require('electron');
        for (let i = 0; i < 1000; i++) {
          switch ((Math.random() * 3) | 0) {
            case 0:
              ipcRenderer.send('test-async', i);
              break;
            case 1:
              ipcRenderer.sendSync('test-sync', i);
              break;
            case 2:
              ipcRenderer.invoke('test-invoke', i);
              break;
          }
        }
        ipcRenderer.send('done');
      }
      try {
        await Promise.all([w.webContents.executeJavaScript(`(${rendererStressTest})()`), done]);
      } finally {
        ipcMain.removeHandler('test-invoke');
        ipcMain.removeAllListeners('test-async');
        ipcMain.removeAllListeners('test-sync');
      }
      expect(received).toHaveLength(1000);
      expect(received).toEqual([...received].sort((a, b) => a - b));
    });
  });

  describe('MessagePort', () => {
    afterEach(closeAllWindows);

    it('can send a port to the main process', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const p = once(ipcMain, 'port');
      await w.webContents.executeJavaScript(
        `(${function () {
          const channel = new MessageChannel();
          require('electron').ipcRenderer.postMessage('port', 'hi', [channel.port1]);
        }})()`
      );
      const [ev, msg] = await p;
      expect(msg).toBe('hi');
      expect(ev.ports).toHaveLength(1);
      expect(ev.senderFrame.parent).toBeNull();
      expect(ev.senderFrame.frameToken).toBe(w.webContents.mainFrame.frameToken);
      const [port] = ev.ports;
      expect(port).toBeInstanceOf(EventEmitter);
    });

    it('can sent a message without a transfer', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const p = once(ipcMain, 'port');
      await w.webContents.executeJavaScript(
        `(${function () {
          require('electron').ipcRenderer.postMessage('port', 'hi');
        }})()`
      );
      const [ev, msg] = await p;
      expect(msg).toBe('hi');
      expect(ev.ports).toEqual([]);
      expect(ev.senderFrame.frameToken).toBe(w.webContents.mainFrame.frameToken);
    });

    it('throws when the transferable is invalid', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const p = once(ipcMain, 'port');
      await w.webContents.executeJavaScript(
        `(${function () {
          try {
            const buffer = new ArrayBuffer(10);
            require('electron').ipcRenderer.postMessage('port', '', [buffer]);
          } catch (e) {
            require('electron').ipcRenderer.postMessage('port', { error: (e as Error).message });
          }
        }})()`
      );
      const [, msg] = await p;
      expect(msg.error).toEqual('Invalid value for transfer');
    });

    it('can communicate between main and renderer', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const p = once(ipcMain, 'port');
      await w.webContents.executeJavaScript(
        `(${function () {
          const channel = new MessageChannel();
          channel.port2.onmessage = (ev: any) => {
            channel.port2.postMessage(ev.data * 2);
          };
          require('electron').ipcRenderer.postMessage('port', '', [channel.port1]);
        }})()`
      );
      const [ev] = await p;
      expect(ev.ports).toHaveLength(1);
      expect(ev.senderFrame.frameToken).toBe(w.webContents.mainFrame.frameToken);
      const [port] = ev.ports;
      port.start();
      port.postMessage(42);
      const [ev2] = await once(port, 'message');
      expect(ev2.data).toBe(84);
    });

    it('can receive a port from a renderer over a MessagePort connection', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      function fn() {
        const channel1 = new MessageChannel();
        const channel2 = new MessageChannel();
        channel1.port2.postMessage('', [channel2.port1]);
        channel2.port2.postMessage('matryoshka');
        require('electron').ipcRenderer.postMessage('port', '', [channel1.port1]);
      }
      const receivedPort = once(ipcMain, 'port');
      await w.webContents.executeJavaScript(`(${fn})()`);
      const [
        {
          ports: [port1]
        }
      ] = await receivedPort;
      port1.start();
      const [
        {
          ports: [port2]
        }
      ] = await once(port1, 'message');
      port2.start();
      const [{ data }] = await once(port2, 'message');
      expect(data).toBe('matryoshka');
    });

    it('can forward a port from one renderer to another renderer', async () => {
      const w1 = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      const w2 = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await Promise.all([w1.loadURL('about:blank'), w2.loadURL('about:blank')]);
      const receivedPort = once(ipcMain, 'port');
      await w1.webContents.executeJavaScript(
        `(${function () {
          const channel = new MessageChannel();
          channel.port2.onmessage = (ev: any) => {
            require('electron').ipcRenderer.send('message received', ev.data);
          };
          require('electron').ipcRenderer.postMessage('port', '', [channel.port1]);
        }})()`
      );
      const [
        {
          ports: [port]
        }
      ] = await receivedPort;
      await w2.webContents.executeJavaScript(
        `(${function () {
          require('electron').ipcRenderer.on('port', ({ ports: [port] }: any) => {
            port.postMessage('a message');
          });
        }})()`
      );
      w2.webContents.postMessage('port', '', [port]);
      const [, data] = await once(ipcMain, 'message received');
      expect(data).toBe('a message');
    });

    describe('close event', () => {
      describe('in renderer', () => {
        it('is emitted when the main process closes its end of the port', async () => {
          const w = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: true, contextIsolation: false }
          });
          await w.loadURL('about:blank');
          await w.webContents.executeJavaScript(
            `(${function () {
              const { ipcRenderer } = require('electron');
              ipcRenderer.on('port', (e: any) => {
                const [port] = e.ports;
                port.start();
                port.onclose = () => {
                  ipcRenderer.send('closed');
                };
              });
            }})()`
          );
          const { port1, port2 } = new MessageChannelMain();
          w.webContents.postMessage('port', null, [port2]);
          port1.close();
          await once(ipcMain, 'closed');
        });

        it('is emitted when the other end of a port is garbage-collected', async () => {
          const w = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: true, contextIsolation: false }
          });
          await w.loadURL('about:blank');
          await w.webContents.executeJavaScript(
            `(${async function () {
              const { port2 } = new MessageChannel();
              await new Promise<void>((resolve) => {
                port2.start();
                port2.onclose = resolve;
                // @ts-ignore --expose-gc is enabled.
                gc({ type: 'major', execution: 'async' });
              });
            }})()`
          );
        });

        it('is emitted when the other end of a port is sent to nowhere', async () => {
          const w = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: true, contextIsolation: false }
          });
          await w.loadURL('about:blank');
          // The orphaned MessagePortMain must actually be reclaimed for port2 to
          // see 'close'. A synchronous GC from inside this IPC handler scans the
          // native stack conservatively, and the frames that entangled the port a
          // moment ago can leave a stale pointer there that keeps it alive, so
          // collect from a clean task instead (like gc({ execution: 'async' })).
          ipcMain.once('do-a-gc', () => {
            v8Util.requestGarbageCollectionForTesting({ execution: 'async' });
          });
          await w.webContents.executeJavaScript(
            `(${async function () {
              const { port1, port2 } = new MessageChannel();
              await new Promise<void>((resolve) => {
                port2.start();
                port2.onclose = resolve;
                require('electron').ipcRenderer.postMessage('nobody-listening', null, [port1]);
                require('electron').ipcRenderer.send('do-a-gc');
              });
            }})()`
          );
        });
      });

      describe('when context destroyed', () => {
        it('does not crash', async () => {
          let count = 0;
          const server = http.createServer((req, res) => {
            switch (req.url) {
              case '/index.html':
                res.setHeader('content-type', 'text/html');
                res.statusCode = 200;
                count = count + 1;
                res.end(`
                  <title>Hello${count}</title>
                  <script>
                  var sharedWorker = new SharedWorker('worker.js');

                  sharedWorker.port.addEventListener('close', function(event) {
                     console.log('close event', event.data);
                  });
                  </script>`);

                break;
              case '/worker.js':
                res.setHeader('content-type', 'application/javascript; charset=UTF-8');
                res.statusCode = 200;
                res.end(`
                  self.addEventListener('connect', function(event) {
                    var port = event.ports[0];

                    port.addEventListener('message', function(event) {
                      console.log('Message from main:', event.data);
                      port.postMessage('Hello from SharedWorker!');
                    });

                  });`);
                break;
              default:
                throw new Error(`unsupported endpoint: ${req.url}`);
            }
          });
          const { port } = await listen(server);
          defer(() => {
            server.close();
          });
          const w = new BrowserWindow({ show: false });
          await w.loadURL(`http://localhost:${port}/index.html`);
          expect(w.webContents.getTitle()).toBe('Hello1');
          // Before the fix, it would crash if reloaded, but now it doesn't
          await w.loadURL(`http://localhost:${port}/index.html`);
          expect(w.webContents.getTitle()).toBe('Hello2');
          // const crashEvent = emittedOnce(w.webContents, 'render-process-gone');
          // await crashEvent;
        });
      });
    });

    describe('MessageChannelMain', () => {
      it('can be created', () => {
        const { port1, port2 } = new MessageChannelMain();
        expect(port1).not.toBeNull();
        expect(port2).not.toBeNull();
      });

      it('should not throw when supported values are passed as message', () => {
        const { port1 } = new MessageChannelMain();

        expect(() => {
          // @ts-expect-error - this shouldn't crash.
          port1.postMessage();
        }).not.toThrow();

        expect(() => {
          port1.postMessage(undefined);
        }).not.toThrow();
        expect(() => {
          port1.postMessage(42);
        }).not.toThrow();
        expect(() => {
          port1.postMessage(false);
        }).not.toThrow();
        expect(() => {
          port1.postMessage([]);
        }).not.toThrow();
        expect(() => {
          port1.postMessage('hello');
        }).not.toThrow();
        expect(() => {
          port1.postMessage({ hello: 'goodbye' });
        }).not.toThrow();
      });

      it('throws an error when an invalid parameter is sent to postMessage', () => {
        const { port1 } = new MessageChannelMain();

        expect(() => {
          port1.postMessage(null, {} as any);
        }).toThrow(/transferables must be an array of MessagePorts/);

        expect(() => {
          const buffer = new ArrayBuffer(10) as any;
          port1.postMessage(null, [buffer]);
        }).toThrow(/Port at index 0 is not a valid port/);

        expect(() => {
          port1.postMessage(null, ['1' as any]);
        }).toThrow(/Port at index 0 is not a valid port/);

        expect(() => {
          port1.postMessage(null, [new Date() as any]);
        }).toThrow(/Port at index 0 is not a valid port/);
      });

      it('throws when postMessage transferables contains the source port', () => {
        const { port1 } = new MessageChannelMain();

        expect(() => {
          port1.postMessage(null, [port1]);
        }).toThrow(/Port at index 0 contains the source port./);
      });

      it('can send messages within the process', async () => {
        const { port1, port2 } = new MessageChannelMain();
        port2.postMessage('hello');
        port1.start();
        const [ev] = await once(port1, 'message');
        expect(ev.data).toBe('hello');
      });

      it('can send a NativeImage within the process', async () => {
        const image = nativeImage.createFromPath(path.join(fixturesPath, 'assets', 'logo.png'));
        const { port1, port2 } = new MessageChannelMain();
        port1.postMessage(image);
        port2.start();
        const [event] = await once(port2, 'message');
        expect(event.data.toPNG()).toEqual(image.toPNG());
      });

      it('can pass one end to a WebContents', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: { nodeIntegration: true, contextIsolation: false }
        });
        await w.loadURL('about:blank');
        await w.webContents.executeJavaScript(
          `(${function () {
            const { ipcRenderer } = require('electron');
            ipcRenderer.on('port', (e: any) => {
              const [port] = e.ports;
              port.onmessage = () => {
                ipcRenderer.send('done');
              };
            });
          }})()`
        );
        const { port1, port2 } = new MessageChannelMain();
        port1.postMessage('hello');
        w.webContents.postMessage('port', null, [port2]);
        await once(ipcMain, 'done');
      });

      it('can be passed over another channel', async () => {
        const w = new BrowserWindow({
          show: false,
          webPreferences: { nodeIntegration: true, contextIsolation: false }
        });
        await w.loadURL('about:blank');
        await w.webContents.executeJavaScript(
          `(${function () {
            const { ipcRenderer } = require('electron');
            ipcRenderer.on('port', (e1: any) => {
              e1.ports[0].onmessage = (e2: any) => {
                e2.ports[0].onmessage = (e3: any) => {
                  ipcRenderer.send('done', e3.data);
                };
              };
            });
          }})()`
        );
        const { port1, port2 } = new MessageChannelMain();
        const { port1: port3, port2: port4 } = new MessageChannelMain();
        port1.postMessage(null, [port4]);
        port3.postMessage('hello');
        w.webContents.postMessage('port', null, [port2]);
        const [, message] = await once(ipcMain, 'done');
        expect(message).toBe('hello');
      });

      it('can send messages to a closed port', () => {
        const { port1, port2 } = new MessageChannelMain();
        port2.start();
        port2.on('message', () => {
          throw new Error('unexpected message received');
        });
        port1.close();
        port1.postMessage('hello');
      });

      it('can send messages to a port whose remote end is closed', () => {
        const { port1, port2 } = new MessageChannelMain();
        port2.start();
        port2.on('message', () => {
          throw new Error('unexpected message received');
        });
        port2.close();
        port1.postMessage('hello');
      });

      it('throws when passing null ports', () => {
        const { port1 } = new MessageChannelMain();
        expect(() => {
          port1.postMessage(null, [null] as any);
        }).toThrow(/Port at index 0 is not a valid port/);
      });

      it('throws when passing duplicate ports', () => {
        const { port1 } = new MessageChannelMain();
        const { port1: port3 } = new MessageChannelMain();
        expect(() => {
          port1.postMessage(null, [port3, port3]);
        }).toThrow(/duplicate/);
      });

      it('throws when passing ports that have already been neutered', () => {
        const { port1 } = new MessageChannelMain();
        const { port1: port3 } = new MessageChannelMain();
        port1.postMessage(null, [port3]);
        expect(() => {
          port1.postMessage(null, [port3]);
        }).toThrow(/already neutered/);
      });

      it('throws when passing itself', () => {
        const { port1 } = new MessageChannelMain();
        expect(() => {
          port1.postMessage(null, [port1]);
        }).toThrow(/contains the source port/);
      });

      describe('GC behavior', () => {
        it('is not collected while it could still receive messages', async () => {
          let trigger: Function;
          const promise = new Promise((resolve) => {
            trigger = resolve;
          });
          const port1 = (() => {
            const { port1, port2 } = new MessageChannelMain();

            port2.on('message', (e) => {
              trigger(e.data);
            });
            port2.start();
            return port1;
          })();
          v8Util.requestGarbageCollectionForTesting();
          port1.postMessage('hello');
          expect(await promise).toBe('hello');
        });
      });
    });

    const generateTests = (title: string, postMessage: (contents: WebContents) => WebContents['postMessage']) => {
      describe(title, () => {
        it('sends a message', async () => {
          const w = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: true, contextIsolation: false }
          });
          await w.loadURL('about:blank');
          await w.webContents.executeJavaScript(
            `(${function () {
              const { ipcRenderer } = require('electron');
              ipcRenderer.on('foo', (_e: Event, msg: string) => {
                ipcRenderer.send('bar', msg);
              });
            }})()`
          );
          postMessage(w.webContents)('foo', { some: 'message' });
          const [, msg] = await once(ipcMain, 'bar');
          expect(msg).toEqual({ some: 'message' });
        });

        describe('error handling', () => {
          it('throws on missing channel', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            expect(() => {
              (postMessage(w.webContents) as any)();
            }).toThrow(/Insufficient number of arguments/);
          });

          it('throws on invalid channel', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            expect(() => {
              postMessage(w.webContents)(null as any, '', []);
            }).toThrow(/Error processing argument at index 0/);
          });

          it('throws on missing message', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            expect(() => {
              (postMessage(w.webContents) as any)('channel');
            }).toThrow(/Insufficient number of arguments/);
          });

          it('throws on non-serializable message', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            expect(() => {
              postMessage(w.webContents)('channel', w);
            }).toThrow(/An object could not be cloned/);
          });

          it('throws on invalid transferable list', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            expect(() => {
              postMessage(w.webContents)('', '', null as any);
            }).toThrow(/Invalid value for transfer/);
          });

          it('throws on transferring non-transferable', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            expect(() => {
              (postMessage(w.webContents) as any)('channel', '', [123]);
            }).toThrow(/Port at index 0 is not a valid port/);
          });

          it('throws when passing null ports', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            expect(() => {
              postMessage(w.webContents)('foo', null, [null] as any);
            }).toThrow(/Port at index 0 is not a valid port/);
          });

          it('throws when passing duplicate ports', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            const { port1 } = new MessageChannelMain();
            expect(() => {
              postMessage(w.webContents)('foo', null, [port1, port1]);
            }).toThrow(/duplicate/);
          });

          it('throws when passing ports that have already been neutered', async () => {
            const w = new BrowserWindow({ show: false });
            await w.loadURL('about:blank');
            const { port1 } = new MessageChannelMain();
            postMessage(w.webContents)('foo', null, [port1]);
            expect(() => {
              postMessage(w.webContents)('foo', null, [port1]);
            }).toThrow(/already neutered/);
          });
        });
      });
    };

    generateTests('WebContents.postMessage', (contents) => contents.postMessage.bind(contents));
    generateTests('WebFrameMain.postMessage', (contents) => contents.mainFrame.postMessage.bind(contents.mainFrame));
  });

  describe('WebContents.ipc', () => {
    afterEach(closeAllWindows);

    it('receives ipc messages sent from the WebContents', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const received = once(w.webContents.ipc, 'test');
      await w.webContents.executeJavaScript("require('electron').ipcRenderer.send('test', 42)");
      const [, num] = await received;
      expect(num).toBe(42);
    });

    it('receives sync-ipc messages sent from the WebContents', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.ipc.on('test', (event, arg) => {
        event.returnValue = arg * 2;
      });
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.sendSync('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('receives postMessage messages sent from the WebContents, w/ MessagePorts', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const received = once(w.webContents.ipc, 'test');
      await w.webContents.executeJavaScript(
        "require('electron').ipcRenderer.postMessage('test', null, [(new MessageChannel).port1])"
      );
      const [event] = await received;
      expect(event.ports.length).toBe(1);
    });

    it('handles invoke messages sent from the WebContents', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.ipc.handle('test', (_event, arg) => arg * 2);
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.invoke('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('cascades to ipcMain', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      let gotFromIpcMain = false;
      const ipcMainReceived = new Promise<void>((resolve) =>
        ipcMain.on('test', () => {
          gotFromIpcMain = true;
          resolve();
        })
      );
      const ipcReceived = new Promise<boolean>((resolve) =>
        w.webContents.ipc.on('test', () => {
          resolve(gotFromIpcMain);
        })
      );
      defer(() => ipcMain.removeAllListeners('test'));
      await w.webContents.executeJavaScript("require('electron').ipcRenderer.send('test', 42)");

      // assert that they are delivered in the correct order
      expect(await ipcReceived).toBe(false);
      await ipcMainReceived;
    });

    it('overrides ipcMain handlers', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.ipc.handle('test', (_event, arg) => arg * 2);
      ipcMain.handle('test', () => {
        throw new Error('should not be called');
      });
      defer(() => ipcMain.removeHandler('test'));
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.invoke('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('falls back to ipcMain handlers', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      ipcMain.handle('test', (_event, arg) => {
        return arg * 2;
      });
      defer(() => ipcMain.removeHandler('test'));
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.invoke('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('receives ipcs from child frames', async () => {
      const server = http.createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end('');
      });
      const { port } = await listen(server);
      defer(() => {
        server.close();
      });
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          nodeIntegrationInSubFrames: true,
          preload: path.resolve(fixturesPath, 'preload-expose-ipc.js')
        }
      });
      // Preloads don't run in about:blank windows, and file:// urls can't be loaded in iframes, so use a blank http page.
      await w.loadURL(`data:text/html,<iframe src="http://localhost:${port}"></iframe>`);
      const received = once(w.webContents.ipc, 'test');
      await w.webContents.mainFrame.frames[0].executeJavaScript("ipc.send('test', 42)");
      const [, arg] = await received;
      expect(arg).toBe(42);
    });
  });

  describe('WebFrameMain.ipc', () => {
    afterEach(closeAllWindows);
    it('responds to ipc messages in the main frame', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const received = once(w.webContents.mainFrame.ipc, 'test');
      await w.webContents.executeJavaScript("require('electron').ipcRenderer.send('test', 42)");
      const [, arg] = await received;
      expect(arg).toBe(42);
    });

    it('responds to sync ipc messages in the main frame', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.mainFrame.ipc.on('test', (event, arg) => {
        event.returnValue = arg * 2;
      });
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.sendSync('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('receives postMessage messages sent from the WebContents, w/ MessagePorts', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      const received = once(w.webContents.mainFrame.ipc, 'test');
      await w.webContents.executeJavaScript(
        "require('electron').ipcRenderer.postMessage('test', null, [(new MessageChannel).port1])"
      );
      const [event] = await received;
      expect(event.ports.length).toBe(1);
    });

    it('handles invoke messages sent from the WebContents', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.mainFrame.ipc.handle('test', (_event, arg) => arg * 2);
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.invoke('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('cascades to WebContents and ipcMain', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      let gotFromIpcMain = false;
      let gotFromWebContents = false;
      const ipcMainReceived = new Promise<void>((resolve) =>
        ipcMain.on('test', () => {
          gotFromIpcMain = true;
          resolve();
        })
      );
      const ipcWebContentsReceived = new Promise<boolean>((resolve) =>
        w.webContents.ipc.on('test', () => {
          gotFromWebContents = true;
          resolve(gotFromIpcMain);
        })
      );
      const ipcReceived = new Promise<boolean>((resolve) =>
        w.webContents.mainFrame.ipc.on('test', () => {
          resolve(gotFromWebContents);
        })
      );
      defer(() => ipcMain.removeAllListeners('test'));
      await w.webContents.executeJavaScript("require('electron').ipcRenderer.send('test', 42)");

      // assert that they are delivered in the correct order
      expect(await ipcReceived).toBe(false);
      expect(await ipcWebContentsReceived).toBe(false);
      await ipcMainReceived;
    });

    it('overrides ipcMain handlers', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.mainFrame.ipc.handle('test', (_event, arg) => arg * 2);
      ipcMain.handle('test', () => {
        throw new Error('should not be called');
      });
      defer(() => ipcMain.removeHandler('test'));
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.invoke('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('overrides WebContents handlers', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.ipc.handle('test', () => {
        throw new Error('should not be called');
      });
      w.webContents.mainFrame.ipc.handle('test', (_event, arg) => arg * 2);
      ipcMain.handle('test', () => {
        throw new Error('should not be called');
      });
      defer(() => ipcMain.removeHandler('test'));
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.invoke('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('falls back to WebContents handlers', async () => {
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
      w.webContents.ipc.handle('test', (_event, arg) => {
        return arg * 2;
      });
      const result = await w.webContents.executeJavaScript("require('electron').ipcRenderer.invoke('test', 42)");
      expect(result).toBe(42 * 2);
    });

    it('receives ipcs from child frames', async () => {
      const server = http.createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end('');
      });
      const { port } = await listen(server);
      defer(() => {
        server.close();
      });
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          nodeIntegrationInSubFrames: true,
          preload: path.resolve(fixturesPath, 'preload-expose-ipc.js')
        }
      });
      // Preloads don't run in about:blank windows, and file:// urls can't be loaded in iframes, so use a blank http page.
      await w.loadURL(`data:text/html,<iframe src="http://localhost:${port}"></iframe>`);
      w.webContents.mainFrame.ipc.on('test', () => {
        throw new Error('should not be called');
      });
      const received = once(w.webContents.mainFrame.frames[0].ipc, 'test');
      await w.webContents.mainFrame.frames[0].executeJavaScript("ipc.send('test', 42)");
      const [, arg] = await received;
      expect(arg).toBe(42);
    });

    it('receives ipcs from unloading frames in the main frame', async () => {
      const server = http.createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        // Chromium deprecates unload handlers on http(s) pages by default.
        res.setHeader('permissions-policy', 'unload=*');
        res.end('');
      });
      const { port } = await listen(server);
      defer(() => {
        server.close();
      });
      // Content gives the old frame's unload handlers 500 ms (kUnloadTimeout)
      // before it deletes the frame and drops its IPC, and once the new page
      // commits the old process hosts no active page, so Chromium drops it to
      // background priority (on macOS, darwinbg with CPU and timer
      // suppression). With other spec workers busy, the unload handler then
      // misses that window and the IPC never arrives. Keep renderers at
      // foreground priority for this test; the switch is read on every
      // priority update.
      if (!app.commandLine.hasSwitch('disable-renderer-backgrounding')) {
        app.commandLine.appendSwitch('disable-renderer-backgrounding');
        defer(() => app.commandLine.removeSwitch('disable-renderer-backgrounding'));
      }
      const w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL(`http://localhost:${port}`);
      await w.webContents.executeJavaScript(
        "window.onunload = () => require('electron').ipcRenderer.send('unload'); void 0"
      );
      const onUnloadIpc = once(w.webContents.mainFrame.ipc, 'unload');
      const navigated = w.loadURL(`http://127.0.0.1:${port}`); // cross-origin navigation
      const [{ senderFrame }] = await onUnloadIpc;
      expect(senderFrame.detached).toBe(true);
      await navigated;
    });
  });

  describe('event frame accessors', () => {
    it('does not create an ObjectTemplate for every message', async () => {
      const { remotely } = await startRemoteControlApp();
      const { messageCount, templatesCreated } = await remotely(
        async (snapshotHelper: string) => {
          const { BrowserWindow, ipcMain } = require('electron');
          const { countHeapSnapshotNodes, takeHeapSnapshot } = require(snapshotHelper);

          const channel = 'ipc-object-template-test';
          const messageCount = 50;

          const countObjectTemplates = () =>
            countHeapSnapshotNodes(takeHeapSnapshot(), { templates: { name: 'system / ObjectTemplateInfo' } })
              .templates;

          const retainedEvents: any[] = [];
          (globalThis as any).retainedEvents = retainedEvents;

          const w = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: true, contextIsolation: false }
          });
          const handler = (event: Electron.IpcMainEvent) => {
            retainedEvents.push(event);
            event.returnValue = undefined;
          };

          ipcMain.on(channel, handler);
          try {
            await w.loadURL('about:blank');
            const send = (count: number) =>
              w.webContents.executeJavaScript(`
                for (let i = 0; i < ${count}; ++i) require('electron').ipcRenderer.sendSync('${channel}');
              `);

            await send(1);
            const templatesBefore = countObjectTemplates();
            await send(messageCount);
            const templatesAfter = countObjectTemplates();

            return { messageCount, templatesCreated: templatesAfter - templatesBefore };
          } finally {
            ipcMain.removeListener(channel, handler);
            w.destroy();
          }
        },
        path.join(import.meta.dirname, 'lib', 'heapsnapshot-helpers.js')
      );

      expect(templatesCreated).toBeLessThan(messageCount / 2);
    });
  });
});
