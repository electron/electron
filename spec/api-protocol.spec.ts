import { protocol, webContents, type WebContents, session, BrowserWindow, ipcMain, net, View } from 'electron/main';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as ChildProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as originalFs from 'node:original-fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as qs from 'node:querystring';
import * as stream from 'node:stream';
import * as streamConsumers from 'node:stream/consumers';
import * as webStream from 'node:stream/web';
import { setTimeout } from 'node:timers/promises';
import * as url from 'node:url';
import * as zlib from 'node:zlib';

import { collectStreamBody, getResponse } from './lib/net-helpers.ts';
import { listen, defer, ifit, spawnAndWait } from './lib/spec-helpers.ts';
import { WebmGenerator } from './lib/video-helpers.js';
import { closeAllWindows, closeWindow } from './lib/window-helpers.ts';

const fixturesPath = path.resolve(import.meta.dirname, 'fixtures');

const registerStringProtocol = protocol.registerStringProtocol;
const registerBufferProtocol = protocol.registerBufferProtocol;
const registerFileProtocol = protocol.registerFileProtocol;
const registerStreamProtocol = protocol.registerStreamProtocol;
const interceptStringProtocol = protocol.interceptStringProtocol;
const interceptBufferProtocol = protocol.interceptBufferProtocol;
const interceptHttpProtocol = protocol.interceptHttpProtocol;
const interceptStreamProtocol = protocol.interceptStreamProtocol;
const unregisterProtocol = protocol.unregisterProtocol;
const uninterceptProtocol = protocol.uninterceptProtocol;

const text = 'valar morghulis';
const protocolName = 'cors';
const postData = {
  name: 'post test',
  type: 'string'
};

function getStream(chunkSize = text.length, data: Buffer | string = text) {
  // allowHalfOpen required, otherwise Readable.toWeb gets confused and thinks
  // the stream isn't done when the readable half ends.
  const body = new stream.PassThrough({ allowHalfOpen: false });

  async function sendChunks() {
    await setTimeout(0); // the stream protocol API breaks if you send data immediately.
    let buf = Buffer.from(data as any); // nodejs typings are wrong, Buffer.from can take a Buffer
    for (;;) {
      body.push(buf.slice(0, chunkSize));
      buf = buf.slice(chunkSize);
      if (!buf.length) {
        break;
      }
      // emulate some network delay
      await setTimeout(10);
    }
    body.push(null);
  }

  sendChunks();
  return body;
}
function getWebStream(chunkSize = text.length, data: Buffer | string = text): ReadableStream<ArrayBufferView> {
  return stream.Readable.toWeb(getStream(chunkSize, data)) as ReadableStream<ArrayBufferView>;
}

// A promise that can be resolved externally.
function deferPromise(): Promise<any> & { resolve: Function; reject: Function } {
  let promiseResolve: Function = null as unknown as Function;
  let promiseReject: Function = null as unknown as Function;
  const promise: any = new Promise((resolve, reject) => {
    promiseResolve = resolve;
    promiseReject = reject;
  });
  promise.resolve = promiseResolve;
  promise.reject = promiseReject;
  return promise;
}

describe('protocol module', () => {
  let contents: WebContents;
  // NB. sandbox: true is used because it makes navigations much (~8x) faster.
  beforeAll(() => {
    contents = (webContents as typeof ElectronInternal.WebContents).create({ sandbox: true });
  });
  afterAll(() => contents.destroy());

  async function ajax(url: string, options = {}) {
    // Note that we need to do navigation every time after a protocol is
    // registered or unregistered, otherwise the new protocol won't be
    // recognized by current page when NetworkService is used.
    await contents.loadFile(path.join(import.meta.dirname, 'fixtures', 'pages', 'fetch.html'));
    return contents.executeJavaScript(`ajax("${url}", ${JSON.stringify(options)})`);
  }

  afterEach(() => {
    protocol.unregisterProtocol(protocolName);
    protocol.uninterceptProtocol('http');
  });

  describe('protocol.register(Any)Protocol', () => {
    it('fails when scheme is already registered', () => {
      expect(registerStringProtocol(protocolName, (req, cb) => cb(''))).toBe(true);
      expect(registerBufferProtocol(protocolName, (req, cb) => cb(Buffer.from('')))).toBe(false);
    });

    it('does not crash when handler is called twice', async () => {
      registerStringProtocol(protocolName, (request, callback) => {
        try {
          callback(text);
          callback('');
        } catch {
          // Ignore error
        }
      });
      const r = await ajax(protocolName + '://fake-host');
      expect(r.data).toBe(text);
    });

    it('sends error when callback is called with nothing', async () => {
      registerBufferProtocol(protocolName, (req, cb: any) => cb());
      await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
    });

    it('does not crash when callback is called in next tick', async () => {
      registerStringProtocol(protocolName, (request, callback) => {
        setImmediate(() => callback(text));
      });
      const r = await ajax(protocolName + '://fake-host');
      expect(r.data).toBe(text);
    });

    it('can redirect to the same scheme', async () => {
      registerStringProtocol(protocolName, (request, callback) => {
        if (request.url === `${protocolName}://fake-host/redirect`) {
          callback({
            statusCode: 302,
            headers: {
              Location: `${protocolName}://fake-host`
            }
          });
        } else {
          expect(request.url).toBe(`${protocolName}://fake-host`);
          callback('redirected');
        }
      });
      const r = await ajax(`${protocolName}://fake-host/redirect`);
      expect(r.data).toBe('redirected');
    });
  });

  describe('protocol.unregisterProtocol', () => {
    it('returns false when scheme does not exist', () => {
      expect(unregisterProtocol('not-exist')).toBe(false);
    });
  });

  for (const [registerStringProtocol, name] of [
    [protocol.registerStringProtocol, 'protocol.registerStringProtocol'] as const,
    [(protocol as any).registerProtocol as typeof protocol.registerStringProtocol, 'protocol.registerProtocol'] as const
  ]) {
    describe(name, () => {
      it('sends string as response', async () => {
        registerStringProtocol(protocolName, (request, callback) => callback(text));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      it('sets Access-Control-Allow-Origin', async () => {
        registerStringProtocol(protocolName, (request, callback) => callback(text));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
        expect(r.headers).toHaveProperty('access-control-allow-origin', '*');
      });

      it('sends object as response', async () => {
        registerStringProtocol(protocolName, (request, callback) => {
          callback({
            data: text,
            mimeType: 'text/html'
          });
        });
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      it('fails when sending object other than string', async () => {
        const notAString = () => {};
        registerStringProtocol(protocolName, (request, callback) => callback(notAString as any));
        await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
      });
    });
  }

  for (const [registerBufferProtocol, name] of [
    [protocol.registerBufferProtocol, 'protocol.registerBufferProtocol'] as const,
    [(protocol as any).registerProtocol as typeof protocol.registerBufferProtocol, 'protocol.registerProtocol'] as const
  ]) {
    describe(name, () => {
      const buffer = Buffer.from(text);
      it('sends Buffer as response', async () => {
        registerBufferProtocol(protocolName, (request, callback) => callback(buffer));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      it('sets Access-Control-Allow-Origin', async () => {
        registerBufferProtocol(protocolName, (request, callback) => callback(buffer));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
        expect(r.headers).toHaveProperty('access-control-allow-origin', '*');
      });

      it('sends object as response', async () => {
        registerBufferProtocol(protocolName, (request, callback) => {
          callback({
            data: buffer,
            mimeType: 'text/html'
          });
        });
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      if (name !== 'protocol.registerProtocol') {
        it('fails when sending string', async () => {
          registerBufferProtocol(protocolName, (request, callback) => callback(text as any));
          await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
        });
      }
    });
  }

  for (const [registerFileProtocol, name] of [
    [protocol.registerFileProtocol, 'protocol.registerFileProtocol'] as const,
    [(protocol as any).registerProtocol as typeof protocol.registerFileProtocol, 'protocol.registerProtocol'] as const
  ]) {
    describe(name, () => {
      const filePath = path.join(fixturesPath, 'test.asar', 'a.asar', 'file1');
      const fileContent = fs.readFileSync(filePath);
      const normalPath = path.join(fixturesPath, 'pages', 'a.html');
      const normalContent = fs.readFileSync(normalPath);

      afterEach(closeAllWindows);

      if (name === 'protocol.registerFileProtocol') {
        it('sends file path as response', async () => {
          registerFileProtocol(protocolName, (request, callback) => callback(filePath));
          const r = await ajax(protocolName + '://fake-host');
          expect(r.data).toBe(String(fileContent));
        });
      }

      it('sets Access-Control-Allow-Origin', async () => {
        registerFileProtocol(protocolName, (request, callback) => callback({ path: filePath }));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(String(fileContent));
        expect(r.headers).toHaveProperty('access-control-allow-origin', '*');
      });

      it('sets custom headers', async () => {
        registerFileProtocol(protocolName, (request, callback) =>
          callback({
            path: filePath,
            headers: { 'X-Great-Header': 'sogreat' }
          })
        );
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(String(fileContent));
        expect(r.headers).toHaveProperty('x-great-header', 'sogreat');
      });

      it('can load iframes with custom protocols', async () => {
        registerFileProtocol('custom', (request, callback) => {
          const filename = request.url.substring(9);
          const p = path.join(import.meta.dirname, 'fixtures', 'pages', filename);
          callback({ path: p });
        });

        const w = new BrowserWindow({
          show: false,
          webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
          }
        });

        const loaded = once(ipcMain, 'loaded-iframe-custom-protocol');
        w.loadFile(path.join(import.meta.dirname, 'fixtures', 'pages', 'iframe-protocol.html'));
        await loaded;
      });

      it('sends object as response', async () => {
        registerFileProtocol(protocolName, (request, callback) => callback({ path: filePath }));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(String(fileContent));
      });

      it('can send normal file', async () => {
        registerFileProtocol(protocolName, (request, callback) => callback({ path: normalPath }));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(String(normalContent));
      });

      it('fails when sending unexist-file', async () => {
        const fakeFilePath = path.join(fixturesPath, 'test.asar', 'a.asar', 'not-exist');
        registerFileProtocol(protocolName, (request, callback) => callback({ path: fakeFilePath }));
        await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
      });

      it('fails when sending unsupported content', async () => {
        registerFileProtocol(protocolName, (request, callback) => callback(new Date() as any));
        await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
      });
    });
  }

  for (const [registerHttpProtocol, name] of [
    [protocol.registerHttpProtocol, 'protocol.registerHttpProtocol'] as const,
    [(protocol as any).registerProtocol as typeof protocol.registerHttpProtocol, 'protocol.registerProtocol'] as const
  ]) {
    describe(name, () => {
      it('sends url as response', async () => {
        const server = http.createServer((req, res) => {
          expect(req.headers.accept).not.toBe('');
          res.end(text);
          server.close();
        });
        const { url } = await listen(server);

        registerHttpProtocol(protocolName, (request, callback) => callback({ url }));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      it('fails when sending invalid url', async () => {
        registerHttpProtocol(protocolName, (request, callback) => callback({ url: 'url' }));
        await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
      });

      it('fails when sending unsupported content', async () => {
        registerHttpProtocol(protocolName, (request, callback) => callback(new Date() as any));
        await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
      });

      it('works when target URL redirects', async () => {
        const server = http.createServer((req, res) => {
          if (req.url === '/serverRedirect') {
            res.statusCode = 301;
            res.setHeader('Location', `http://${req.rawHeaders[1]}`);
            res.end();
          } else {
            res.end(text);
          }
        });
        afterAll(() => server.close());
        const { port } = await listen(server);
        const url = `${protocolName}://fake-host`;
        const redirectURL = `http://127.0.0.1:${port}/serverRedirect`;
        registerHttpProtocol(protocolName, (request, callback) => callback({ url: redirectURL }));

        const r = await ajax(url);
        expect(r.data).toBe(text);
      });

      it('can access request headers', () =>
        new Promise<void>((resolve, reject) => {
          const done = (error?: unknown) => (error ? reject(error) : resolve());
          protocol.registerHttpProtocol(protocolName, (request) => {
            try {
              expect(request).toHaveProperty('headers');
              done();
            } catch (e) {
              done(e);
            }
          });
          ajax(protocolName + '://fake-host').catch(() => {});
        }));
    });
  }

  describe('ProtocolResponse.url', () => {
    it('uses the handling session for the upstream request when session is not specified', async () => {
      const server = http.createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end(text);
      });
      defer(() => server.close());
      const { url } = await listen(server);

      const ses = session.fromPartition(`protocol-response-url-session-${randomUUID()}`);
      let upstreamSeenByHandlingSession = false;
      let upstreamSeenByDefaultSession = false;
      ses.webRequest.onBeforeRequest((details, callback) => {
        if (details.url.startsWith(url)) upstreamSeenByHandlingSession = true;
        callback({});
      });
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        if (details.url.startsWith(url)) upstreamSeenByDefaultSession = true;
        callback({});
      });
      defer(() => {
        ses.webRequest.onBeforeRequest(null);
        session.defaultSession.webRequest.onBeforeRequest(null);
      });

      ses.protocol.registerHttpProtocol(protocolName, (request, callback) => callback({ url }));
      defer(() => ses.protocol.unregisterProtocol(protocolName));

      const w = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true } });
      defer(() => w.destroy());
      await w.webContents.loadFile(path.join(import.meta.dirname, 'fixtures', 'pages', 'fetch.html'));
      const r = await w.webContents.executeJavaScript(`ajax("${protocolName}://fake-host", {})`);
      expect(r.data).toBe(text);

      expect(upstreamSeenByHandlingSession, 'upstream request did not go through the handling session').toBe(true);
      expect(upstreamSeenByDefaultSession, 'upstream request went through the default session').toBe(false);
    });
  });

  for (const [registerStreamProtocol, name] of [
    [protocol.registerStreamProtocol, 'protocol.registerStreamProtocol'] as const,
    [(protocol as any).registerProtocol as typeof protocol.registerStreamProtocol, 'protocol.registerProtocol'] as const
  ]) {
    describe(name, () => {
      it('sends Stream as response', async () => {
        registerStreamProtocol(protocolName, (request, callback) => callback(getStream()));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      it('sends object as response', async () => {
        registerStreamProtocol(protocolName, (request, callback) => callback({ data: getStream() }));
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
        expect(r.status).toBe(200);
      });

      it('sends custom response headers', async () => {
        registerStreamProtocol(protocolName, (request, callback) =>
          callback({
            data: getStream(3),
            headers: {
              'x-electron': ['a', 'b']
            }
          })
        );
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
        expect(r.status).toBe(200);
        expect(r.headers).toHaveProperty('x-electron', 'a, b');
      });

      it('sends custom status code', async () => {
        registerStreamProtocol(protocolName, (request, callback) =>
          callback({
            statusCode: 204,
            data: null as any
          })
        );
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data, 'data').toHaveLength(0);
        expect(r.status).toBe(204);
      });

      it('receives request headers', async () => {
        registerStreamProtocol(protocolName, (request, callback) => {
          callback({
            headers: {
              'content-type': 'application/json'
            },
            data: getStream(5, JSON.stringify(Object.assign({}, request.headers)))
          });
        });
        const r = await ajax(protocolName + '://fake-host', { headers: { 'x-return-headers': 'yes' } });
        expect(JSON.parse(r.data)['x-return-headers']).toBe('yes');
      });

      it('returns response multiple response headers with the same name', async () => {
        registerStreamProtocol(protocolName, (request, callback) => {
          callback({
            headers: {
              header1: ['value1', 'value2'],
              header2: 'value3'
            },
            data: getStream()
          });
        });
        const r = await ajax(protocolName + '://fake-host');
        // SUBTLE: when the response headers have multiple values it
        // separates values by ", ". When the response headers are incorrectly
        // converting an array to a string it separates values by ",".
        expect(r.headers).toHaveProperty('header1', 'value1, value2');
        expect(r.headers).toHaveProperty('header2', 'value3');
      });

      it('can handle large responses', async () => {
        const data = Buffer.alloc(128 * 1024);
        registerStreamProtocol(protocolName, (request, callback) => {
          callback(getStream(data.length, data));
        });
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toHaveLength(data.length);
      });

      it('can handle a stream completing while writing', async () => {
        function dumbPassthrough() {
          return new stream.Transform({
            async transform(chunk, encoding, cb) {
              cb(null, chunk);
            }
          });
        }
        registerStreamProtocol(protocolName, (request, callback) => {
          callback({
            statusCode: 200,
            headers: { 'Content-Type': 'text/plain' },
            data: getStream(1024 * 1024, Buffer.alloc(1024 * 1024 * 2)).pipe(dumbPassthrough())
          });
        });
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toHaveLength(1024 * 1024 * 2);
      });

      it('can handle next-tick scheduling during read calls', async () => {
        const events = new EventEmitter();
        function createStream() {
          const buffers = [Buffer.alloc(65536), Buffer.alloc(65537), Buffer.alloc(39156)];
          const e = new stream.Readable({ highWaterMark: 0 });
          e.push(buffers.shift());
          e._read = function () {
            process.nextTick(() => this.push(buffers.shift() || null));
          };
          e.on('end', function () {
            events.emit('end');
          });
          return e;
        }
        registerStreamProtocol(protocolName, (request, callback) => {
          callback({
            statusCode: 200,
            headers: { 'Content-Type': 'text/plain' },
            data: createStream()
          });
        });
        const hasEndedPromise = once(events, 'end');
        ajax(protocolName + '://fake-host').catch(() => {});
        await hasEndedPromise;
      });

      it('keeps reading after a read yields no data', async () => {
        registerStreamProtocol(protocolName, (request, callback) => {
          const body = new stream.Readable({
            objectMode: true,
            read() {}
          });
          // Not a Buffer, so the loader treats this read as yielding nothing
          // and goes back to waiting for the next 'readable' event. The real
          // data only shows up later, so the request stalls forever unless the
          // loader re-arms itself for that second event.
          body.push('not a buffer');
          setImmediate(() => {
            body.push(Buffer.from(text));
            body.push(null);
          });
          callback({
            statusCode: 200,
            headers: { 'Content-Type': 'text/plain' },
            data: body
          });
        });

        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      it('keeps reading when readable is emitted during the first read', async () => {
        registerStreamProtocol(protocolName, (request, callback) => {
          const chunks: (string | Buffer)[] = ['not a buffer', Buffer.from(text)];
          const body = new stream.Readable({
            objectMode: true,
            read() {
              // Queues the next chunk while the loader is still inside read(),
              // so 'readable' re-emits before that read completes. The first
              // read yields a non-Buffer, so the loader has to remember that
              // re-entrant event or the request stalls forever.
              process.nextTick(() => this.push(chunks.shift() ?? null));
            }
          });
          callback({
            statusCode: 200,
            headers: { 'Content-Type': 'text/plain' },
            data: body
          });
        });

        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe(text);
      });

      it('completes cleanly when the stream errors from within read()', async () => {
        // A stream can emit 'error' synchronously from _read(). That reaches
        // the loader while it is inside read(), so it defers completion. The
        // chunk that comes back then isn't a Buffer, so the loader treats the
        // read as empty and completes - destroying itself - while it is still
        // unwinding out of its 'readable' handler, leaving it touching freed
        // memory on the way out. Only a sanitized build reports the bad
        // access; unsanitized builds just pass.
        let pushed = false;
        const body = new stream.Readable({
          objectMode: true,
          read() {
            if (pushed) {
              this.emit('error', new Error('read failed'));
              return;
            }
            pushed = true;
            // Not a Buffer, so the loader treats this read as yielding nothing
            this.push('not a buffer');
          }
        });

        registerStreamProtocol(protocolName, (request, callback) => {
          callback({
            statusCode: 200,
            headers: { 'Content-Type': 'text/plain' },
            data: body
          });
        });

        await expect(ajax(protocolName + '://fake-host')).rejects.toThrow();
      });

      it('destroys response streams when aborted before completion', async () => {
        const events = new EventEmitter();
        registerStreamProtocol(protocolName, (request, callback) => {
          const responseStream = new stream.PassThrough();
          responseStream.push('data\r\n');
          responseStream.on('close', () => {
            events.emit('close');
          });
          callback({
            statusCode: 200,
            headers: { 'Content-Type': 'text/plain' },
            data: responseStream
          });
          events.emit('respond');
        });

        const hasRespondedPromise = once(events, 'respond');
        const hasClosedPromise = once(events, 'close');
        ajax(protocolName + '://fake-host').catch(() => {});
        await hasRespondedPromise;
        await contents.loadFile(path.join(import.meta.dirname, 'fixtures', 'pages', 'fetch.html'));
        await hasClosedPromise;
      });

      it('does not crash when the stream emits end synchronously from on()', async () => {
        registerStreamProtocol(protocolName, (request, callback) => {
          const data: any = {
            on(event: string, listener: () => void) {
              if (event === 'end') listener();
              return data;
            },
            removeListener() {
              return data;
            }
          };
          callback({ statusCode: 200, headers: { 'Content-Type': 'text/plain' }, data });
        });
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe('');
      });

      it('does not crash when removeListener re-invokes a listener during teardown', async () => {
        registerStreamProtocol(protocolName, (request, callback) => {
          const listeners: Record<string, () => void> = {};
          let calls = 0;
          const data: any = {
            on(event: string, listener: () => void) {
              listeners[event] = listener;
              if (event === 'readable') setImmediate(() => listeners.end());
              return data;
            },
            removeListener(event: string, listener: () => void) {
              if (event === 'end' && calls++ < 2) listener();
              return data;
            },
            read: () => null,
            destroy() {},
            pause() {},
            resume() {}
          };
          callback({ statusCode: 200, headers: { 'Content-Type': 'text/plain' }, data });
        });
        const r = await ajax(protocolName + '://fake-host');
        expect(r.data).toBe('');
      });
    });
  }

  describe('protocol.isProtocolRegistered', () => {
    it('returns false when scheme is not registered', () => {
      const result = protocol.isProtocolRegistered('no-exist');
      expect(result, 'no-exist: is handled').toBe(false);
    });

    it('returns true for custom protocol', () => {
      registerStringProtocol(protocolName, (request, callback) => callback(''));
      const result = protocol.isProtocolRegistered(protocolName);
      expect(result, 'custom protocol is handled').toBe(true);
    });
  });

  describe('protocol.isProtocolIntercepted', () => {
    it('returns true for intercepted protocol', () => {
      interceptStringProtocol('http', (request, callback) => callback(''));
      const result = protocol.isProtocolIntercepted('http');
      expect(result, 'intercepted protocol is handled').toBe(true);
    });
  });

  describe('protocol.intercept(Any)Protocol', () => {
    it('returns false when scheme is already intercepted', () => {
      expect(protocol.interceptStringProtocol('http', (request, callback) => callback(''))).toBe(true);
      expect(protocol.interceptBufferProtocol('http', (request, callback) => callback(Buffer.from('')))).toBe(false);
    });

    it('does not crash when handler is called twice', async () => {
      interceptStringProtocol('http', (request, callback) => {
        try {
          callback(text);
          callback('');
        } catch {
          // Ignore error
        }
      });
      const r = await ajax('http://fake-host');
      expect(r.data).toBe(text);
    });

    it('sends error when callback is called with nothing', async () => {
      interceptStringProtocol('http', (request, callback: any) => callback());
      await expect(ajax('http://fake-host')).rejects.toThrow();
    });
  });

  describe('protocol.interceptStringProtocol', () => {
    it('can intercept http protocol', async () => {
      interceptStringProtocol('http', (request, callback) => callback(text));
      const r = await ajax('http://fake-host');
      expect(r.data).toBe(text);
    });

    it('can set content-type', async () => {
      interceptStringProtocol('http', (request, callback) => {
        callback({
          mimeType: 'application/json',
          data: '{"value": 1}'
        });
      });
      const r = await ajax('http://fake-host');
      expect(JSON.parse(r.data)).toHaveProperty('value', 1);
    });

    it('can set content-type with charset', async () => {
      interceptStringProtocol('http', (request, callback) => {
        callback({
          mimeType: 'application/json; charset=UTF-8',
          data: '{"value": 1}'
        });
      });
      const r = await ajax('http://fake-host');
      expect(JSON.parse(r.data)).toHaveProperty('value', 1);
    });

    it('can receive post data', async () => {
      interceptStringProtocol('http', (request, callback) => {
        const uploadData = request.uploadData![0].bytes.toString();
        callback({ data: uploadData });
      });
      const r = await ajax('http://fake-host', { method: 'POST', body: qs.stringify(postData) });
      expect({ ...qs.parse(r.data) }).toEqual(postData);
    });
  });

  describe('protocol.interceptBufferProtocol', () => {
    it('can intercept http protocol', async () => {
      interceptBufferProtocol('http', (request, callback) => callback(Buffer.from(text)));
      const r = await ajax('http://fake-host');
      expect(r.data).toBe(text);
    });

    it('can receive post data', async () => {
      interceptBufferProtocol('http', (request, callback) => {
        const uploadData = request.uploadData![0].bytes;
        callback(uploadData);
      });
      const r = await ajax('http://fake-host', { method: 'POST', body: qs.stringify(postData) });
      expect(qs.parse(r.data)).toEqual({ name: 'post test', type: 'string' });
    });
  });

  describe('protocol.interceptHttpProtocol', () => {
    // FIXME(zcbenz): This test was passing because the test itself was wrong,
    // I don't know whether it ever passed before and we should take a look at
    // it in future.
    it.skip('can send POST request', async () => {
      const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          res.end(body);
        });
        server.close();
      });
      afterAll(() => server.close());
      const { url } = await listen(server);
      interceptHttpProtocol('http', (request, callback) => {
        const data: Electron.ProtocolResponse = {
          url,
          method: 'POST',
          uploadData: {
            contentType: 'application/x-www-form-urlencoded',
            data: request.uploadData![0].bytes
          },
          session: undefined
        };
        callback(data);
      });
      const r = await ajax('http://fake-host', { type: 'POST', data: postData });
      expect({ ...qs.parse(r.data) }).toEqual(postData);
    });

    it('can use custom session', async () => {
      const customSession = session.fromPartition('custom-ses', { cache: false });
      customSession.webRequest.onBeforeRequest((details, callback) => {
        expect(details.url).toBe('http://fake-host/');
        callback({ cancel: true });
      });
      afterAll(() => customSession.webRequest.onBeforeRequest(null));

      interceptHttpProtocol('http', (request, callback) => {
        callback({
          url: request.url,
          session: customSession
        });
      });
      await expect(ajax('http://fake-host')).rejects.toThrow(Error);
    });

    it('can access request headers', () =>
      new Promise<void>((resolve, reject) => {
        const done = (error?: unknown) => (error ? reject(error) : resolve());
        protocol.interceptHttpProtocol('http', (request) => {
          try {
            expect(request).toHaveProperty('headers');
            done();
          } catch (e) {
            done(e);
          }
        });
        ajax('http://fake-host').catch(() => {});
      }));
  });

  describe('protocol.interceptStreamProtocol', () => {
    it('can intercept http protocol', async () => {
      interceptStreamProtocol('http', (request, callback) => callback(getStream()));
      const r = await ajax('http://fake-host');
      expect(r.data).toBe(text);
    });

    it('can receive post data', async () => {
      interceptStreamProtocol('http', (request, callback) => {
        callback(getStream(3, request.uploadData![0].bytes.toString()));
      });
      const r = await ajax('http://fake-host', { method: 'POST', body: qs.stringify(postData) });
      expect({ ...qs.parse(r.data) }).toEqual(postData);
    });

    it('can execute redirects', async () => {
      interceptStreamProtocol('http', (request, callback) => {
        if (request.url.indexOf('http://fake-host') === 0) {
          setTimeout(300).then(() => {
            callback({
              data: '',
              statusCode: 302,
              headers: {
                Location: 'http://fake-redirect'
              }
            });
          });
        } else {
          expect(request.url.indexOf('http://fake-redirect')).toBe(0);
          callback(getStream(1, 'redirect'));
        }
      });
      const r = await ajax('http://fake-host');
      expect(r.data).toBe('redirect');
    });

    it('should discard post data after redirection', async () => {
      interceptStreamProtocol('http', (request, callback) => {
        if (request.url.indexOf('http://fake-host') === 0) {
          setTimeout(300).then(() => {
            callback({
              statusCode: 302,
              headers: {
                Location: 'http://fake-redirect'
              }
            });
          });
        } else {
          expect(request.url.indexOf('http://fake-redirect')).toBe(0);
          callback(getStream(3, request.method));
        }
      });
      const r = await ajax('http://fake-host', { type: 'POST', data: postData });
      expect(r.data).toBe('GET');
    });
  });

  describe('protocol.uninterceptProtocol', () => {
    it('returns false when scheme does not exist', () => {
      expect(uninterceptProtocol('not-exist')).toBe(false);
    });

    it('returns false when scheme is not intercepted', () => {
      expect(uninterceptProtocol('http')).toBe(false);
    });
  });

  describe('protocol.registerSchemeAsPrivileged', () => {
    it('does not crash on exit', async () => {
      const appPath = path.join(import.meta.dirname, 'fixtures', 'api', 'custom-protocol-shutdown.js');
      const appProcess = ChildProcess.spawn(process.execPath, ['--enable-logging', appPath]);
      let stdout = '';
      let stderr = '';
      appProcess.stdout.on('data', (data) => {
        process.stdout.write(data);
        stdout += data;
      });
      appProcess.stderr.on('data', (data) => {
        process.stderr.write(data);
        stderr += data;
      });
      const [code] = await once(appProcess, 'close');
      if (code !== 0) {
        console.log('Exit code : ', code);
        console.log('stdout : ', stdout);
        console.log('stderr : ', stderr);
      }
      expect(code).toBe(0);
      expect(stdout).not.toContain('VALIDATION_ERROR_DESERIALIZATION_FAILED');
      expect(stderr).not.toContain('VALIDATION_ERROR_DESERIALIZATION_FAILED');
    });

    it('throws for invalid scheme names', async () => {
      const appPath = path.join(fixturesPath, 'apps', 'remote-control');
      const bootEval = `
        const { protocol } = require('electron');
        const results = {};
        for (const scheme of ['foo,bar', '1foo', 'foo_bar', '', 'foo-bar.baz+qux']) {
          try {
            protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true } }]);
            results[scheme] = null;
          } catch (e) {
            results[scheme] = e.message;
          }
        }
        console.log(JSON.stringify(results));
        process.exit(0);
      `;
      const { code, stdout, stderr } = await spawnAndWait(process.execPath, [appPath, `--boot-eval=${bootEval}`], {
        timeout: 20_000
      });
      expect(code, `stdout: ${stdout}\nstderr: ${stderr}`).toBe(0);

      const line = stdout.split('\n').find((l) => l.startsWith('{'));
      expect(line, `unexpected stdout: ${stdout}`).toBeTypeOf('string');

      const invalid = (scheme: string) =>
        `Invalid scheme name '${scheme}'. Scheme names must ` +
        "start with an ASCII letter and contain only ASCII letters, digits, '+', '-', or '.'.";

      expect(JSON.parse(line!)).toEqual({
        'foo,bar': invalid('foo,bar'),
        '1foo': invalid('1foo'),
        foo_bar: invalid('foo_bar'),
        '': invalid(''),
        // A valid RFC 3986 scheme still registers.
        'foo-bar.baz+qux': null
      });
    });
  });

  describe('protocol.registerSource', () => {
    // Uses the 'http-like' scheme registered as standard in spec/index.js.
    let root: string;
    beforeAll(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-protocol-source-'));
      fs.mkdirSync(path.join(root, 'dist', 'sub'), { recursive: true });
      fs.mkdirSync(path.join(root, 'assets'));
      fs.writeFileSync(
        path.join(root, 'dist', 'index.html'),
        '<!doctype html><link rel="stylesheet" href="/assets/a.css"><script src="/app.js"></script><p id="p">dist index</p>'
      );
      fs.writeFileSync(path.join(root, 'dist', 'app.js'), 'window.loadedAt = performance.now()');
      fs.writeFileSync(path.join(root, 'dist', 'sub', 'index.html'), '<p>sub index</p>');
      fs.writeFileSync(path.join(root, 'dist', 'data.json'), '{"ok":true}');
      fs.writeFileSync(path.join(root, 'assets', 'a.css'), 'p { color: red }');
      fs.writeFileSync(path.join(root, 'secret.txt'), 'outside every root');
    });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
    afterEach(async () => {
      if (protocol.isProtocolHandled('http-like')) protocol.unhandle('http-like');
      await closeAllWindows();
    });
    const register = (extra: any = {}) =>
      protocol.registerSource('http-like', {
        routes: [
          {
            match: { host: 'bundle', path: '/assets/' },
            source: { type: 'directory', root: path.join(root, 'assets'), ...extra }
          },
          { match: { host: 'bundle' }, source: { type: 'directory', root: path.join(root, 'dist'), ...extra } }
        ]
      });
    const get = async (url: string) => {
      const r = await net.fetch(url).catch((e) => e as Error);
      return r instanceof Error
        ? r.message
        : { status: r.status, type: r.headers.get('content-type'), body: await r.text() };
    };

    it('serves files from the most specific matching route with a content type from the extension', async () => {
      register();
      expect(await get('http-like://bundle/data.json')).toEqual({
        status: 200,
        type: 'application/json',
        body: '{"ok":true}'
      });
      expect(await get('http-like://bundle/assets/a.css')).toEqual({
        status: 200,
        type: 'text/css',
        body: 'p { color: red }'
      });
      expect(await get('http-like://bundle/app.js')).toMatchObject({ status: 200, type: 'text/javascript' });
    });

    it('serves the index file for directory URLs', async () => {
      register();
      expect(await get('http-like://bundle/')).toMatchObject({ status: 200, type: 'text/html' });
      expect(await get('http-like://bundle')).toMatchObject({ status: 200, type: 'text/html' });
      expect(await get('http-like://bundle/sub/')).toEqual({
        status: 200,
        type: 'text/html',
        body: '<p>sub index</p>'
      });
      protocol.unhandle('http-like');
      register({ index: '' });
      expect(await get('http-like://bundle/')).toMatch(/ERR_FILE_NOT_FOUND/);
    });

    it('does not serve paths outside the root, unknown hosts or missing files', async () => {
      register();
      for (const url of [
        'http-like://bundle/../secret.txt',
        'http-like://bundle/%2e%2e/secret.txt',
        'http-like://bundle/sub/..%2f..%2fsecret.txt',
        'http-like://bundle/assets/../secret.txt',
        'http-like://bundle/assets/%2e%2e%2fsecret.txt',
        'http-like://elsewhere/data.json',
        'http-like://bundle/missing.js'
      ]) {
        expect(await get(url), url).toMatch(/ERR_FILE_NOT_FOUND/);
      }
    });

    it('answers GET, and HEAD without a body', async () => {
      register();
      const head = await net.fetch('http-like://bundle/data.json', { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-type')).toBe('application/json');
      expect(head.headers.get('content-length')).toBe('11');
      expect(await head.text()).toBe('');
      await expect(net.fetch('http-like://bundle/data.json', { method: 'POST', body: 'x' })).rejects.toThrow(
        /ERR_FILE_NOT_FOUND/
      );
    });

    it('serves byte ranges as 206 with Content-Range, and 416 when unsatisfiable', async () => {
      register();
      const part = await net.fetch('http-like://bundle/data.json', { headers: { Range: 'bytes=2-5' } });
      expect(part.status).toBe(206);
      expect(part.headers.get('content-range')).toBe('bytes 2-5/11');
      expect(part.headers.get('content-length')).toBe('4');
      expect(await part.text()).toBe('ok":');
      const whole = await net.fetch('http-like://bundle/data.json');
      expect(whole.status).toBe(200);
      expect(whole.headers.get('content-range')).toBe(null);
      const bad = await net.fetch('http-like://bundle/data.json', { headers: { Range: 'bytes=50-60' } });
      expect(bad.status).toBe(416);
      expect(bad.headers.get('content-range')).toBe('bytes */11');
      expect(await bad.text()).toBe('');
    });

    it('does not follow a symlink or junction out of the root', async () => {
      fs.symlinkSync(root, path.join(root, 'dist', 'up'), 'junction');
      fs.symlinkSync(path.join(fixturesPath, 'test.asar'), path.join(root, 'dist', 'ext'), 'junction');
      if (process.platform !== 'win32') {
        fs.symlinkSync(path.join(root, 'secret.txt'), path.join(root, 'dist', 'link.txt'));
      }
      try {
        register();
        expect(await get('http-like://bundle/link.txt')).toMatch(/ERR_FILE_NOT_FOUND/);
        expect(await get('http-like://bundle/up/secret.txt')).toMatch(/ERR_FILE_NOT_FOUND/);
        expect(await get('http-like://bundle/ext/a.asar/file1')).toMatch(/ERR_FILE_NOT_FOUND/);
        expect(await get('http-like://bundle/up/dist/data.json')).toMatchObject({ status: 200 });
      } finally {
        fs.rmSync(path.join(root, 'dist', 'link.txt'), { force: true });
        fs.unlinkSync(path.join(root, 'dist', 'up'));
        fs.unlinkSync(path.join(root, 'dist', 'ext'));
      }
    });

    it('serves a root that is itself reached through a link', async () => {
      fs.symlinkSync(path.join(root, 'dist'), path.join(root, 'dist-link'), 'junction');
      try {
        protocol.registerSource('http-like', {
          routes: [{ source: { type: 'directory', root: path.join(root, 'dist-link') } }]
        });
        expect(await get('http-like://x/data.json')).toMatchObject({ status: 200 });
      } finally {
        fs.unlinkSync(path.join(root, 'dist-link'));
      }
    });

    ifit(process.platform !== 'win32')(
      'does not follow a symlink out of the root through an asar archive',
      async () => {
        const asarDir = path.join(fixturesPath, 'test.asar');
        const dist = path.join(root, 'dist');
        fs.symlinkSync(path.join(asarDir, 'a.asar'), path.join(dist, 'out.asar'));
        originalFs.copyFileSync(path.join(asarDir, 'a.asar'), path.join(dist, 'in.asar'));
        originalFs.copyFileSync(path.join(asarDir, 'unpack.asar'), path.join(dist, 'unpack.asar'));
        fs.mkdirSync(path.join(dist, 'unpack.asar.unpacked'));
        fs.symlinkSync(path.join(root, 'secret.txt'), path.join(dist, 'unpack.asar.unpacked', 'a.txt'));
        fs.copyFileSync(
          path.join(asarDir, 'unpack.asar.unpacked', 'atom.png'),
          path.join(dist, 'unpack.asar.unpacked', 'atom.png')
        );
        try {
          register();
          expect(await get('http-like://bundle/out.asar/file1')).toMatch(/ERR_FILE_NOT_FOUND/);
          expect(await get('http-like://bundle/in.asar/file1')).toMatchObject({ status: 200, body: 'file1\n' });
          expect(await get('http-like://bundle/unpack.asar/a.txt')).toMatch(/ERR_FILE_NOT_FOUND/);
          expect(await get('http-like://bundle/unpack.asar/atom.png')).toMatchObject({ status: 200 });
        } finally {
          for (const name of ['out.asar', 'in.asar', 'unpack.asar']) originalFs.unlinkSync(path.join(dist, name));
          fs.rmSync(path.join(dist, 'unpack.asar.unpacked'), { recursive: true });
        }
      }
    );

    it('matches hosts case-insensitively and only as a whole', async () => {
      register();
      expect(await get('http-like://BUNDLE/data.json')).toMatchObject({ status: 200 });
      expect(await get('http-like://sub.bundle/data.json')).toMatch(/ERR_FILE_NOT_FOUND/);
    });

    ifit(process.platform !== 'win32')('serves files larger than 4 GiB', async () => {
      const big = path.join(root, 'dist', 'big.bin');
      const size = 4 * 1024 * 1024 * 1024 + 4096;
      const fd = fs.openSync(big, 'w');
      fs.ftruncateSync(fd, size);
      fs.writeSync(fd, Buffer.from('tail'), 0, 4, size - 4);
      fs.closeSync(fd);
      try {
        register();
        const head = await net.fetch('http-like://bundle/big.bin', { method: 'HEAD' });
        expect(head.headers.get('content-length')).toBe(String(size));
        const tail = await net.fetch('http-like://bundle/big.bin', {
          headers: { Range: `bytes=${size - 4}-${size - 1}` }
        });
        expect(tail.status).toBe(206);
        expect(await tail.text()).toBe('tail');
      } finally {
        fs.unlinkSync(big);
      }
    });

    it('adds the route headers to every response', async () => {
      register({ headers: { 'X-From': 'source', 'Cross-Origin-Opener-Policy': 'same-origin' } });
      const r = await net.fetch('http-like://bundle/data.json');
      expect(r.headers.get('x-from')).toBe('source');
      expect(r.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    });

    it('keeps a single Content-Type when a route sets one', async () => {
      register({ headers: { 'Content-Type': 'text/x-custom' } });
      for (const method of ['GET', 'HEAD']) {
        const r = await net.fetch('http-like://bundle/data.json', { method });
        expect(r.headers.get('content-type'), method).toBe('application/json');
      }
    });

    it('serves files inside asar archives', async () => {
      protocol.registerSource('http-like', {
        routes: [{ source: { type: 'directory', root: path.join(fixturesPath, 'test.asar', 'a.asar') } }]
      });
      expect(await get('http-like://x/file1')).toMatchObject({ status: 200, body: 'file1\n' });
      expect(await get('http-like://x/dir1/file1')).toMatchObject({ status: 200, body: 'file1\n' });
    });

    it('does not follow asar link entries out of the root', async () => {
      protocol.registerSource('http-like', {
        routes: [{ source: { type: 'directory', root: path.join(fixturesPath, 'asar', 'links.asar', 'public') } }]
      });
      expect(await get('http-like://x/evil.txt')).toMatch(/ERR_FILE_NOT_FOUND/);
      expect(await get('http-like://x/dir/secret.txt')).toMatch(/ERR_FILE_NOT_FOUND/);
      expect(await get('http-like://x/alias.html')).toMatchObject({ status: 200, body: 'public index\n' });
      expect(await get('http-like://x/subdir/file.txt')).toMatchObject({ status: 200, body: 'inside\n' });
    });

    it('serves a root that is itself an asar link entry', async () => {
      protocol.registerSource('http-like', {
        routes: [{ source: { type: 'directory', root: path.join(fixturesPath, 'asar', 'links.asar', 'www') } }]
      });
      expect(await get('http-like://x/')).toMatchObject({ status: 200, body: 'public index\n' });
      expect(await get('http-like://x/sub/file.txt')).toMatchObject({ status: 200, body: 'inside\n' });
      expect(await get('http-like://x/evil.txt')).toMatch(/ERR_FILE_NOT_FOUND/);
    });

    it('serves a page, and its fetches while the main process is busy', async () => {
      register();
      const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
      await w.loadURL('http-like://bundle/');
      expect(await w.webContents.executeJavaScript('getComputedStyle(document.getElementById("p")).color')).toBe(
        'rgb(255, 0, 0)'
      );
      await w.webContents.executeJavaScript(
        "window.timing = new Promise(r => setTimeout(() => { const s = performance.now(); fetch('/data.json').then(x => x.text()).then(t => r([t, performance.now() - s])); }, 50)); true"
      );
      const end = Date.now() + 600;
      while (Date.now() < end) {
        /* main process busy */
      }
      const [text, elapsed] = await w.webContents.executeJavaScript('window.timing');
      expect(text).toBe('{"ok":true}');
      expect(elapsed).toBeLessThan(300);
    });

    it('is reported by isProtocolHandled and getSource, removed by unhandle, and exclusive with handle', () => {
      register();
      expect(protocol.isProtocolHandled('http-like')).toBe(true);
      expect(protocol.getSource('http-like')?.routes).toHaveLength(2);
      expect(() => protocol.handle('http-like', () => new Response('x'))).toThrow();
      expect(() => register()).toThrow(/already handled/);
      expect(protocol.isProtocolRegistered('http-like')).toBe(false);
      expect(protocol.unregisterProtocol('http-like')).toBe(false);
      expect(protocol.isProtocolHandled('http-like')).toBe(true);
      protocol.unhandle('http-like');
      expect(protocol.isProtocolHandled('http-like')).toBe(false);
      expect(protocol.getSource('http-like')).toBe(null);
      protocol.handle('http-like', () => new Response('x'));
      expect(() => register()).toThrow(/already handled/);
    });

    it('validates its arguments', () => {
      const bad = (source: any, message: RegExp) =>
        expect(() => protocol.registerSource('http-like', source), JSON.stringify(source)).toThrow(message);
      bad({}, /routes/);
      bad({ routes: [] }, /routes/);
      bad({ routes: [{ match: { host: 'x' } }] }, /source/);
      bad({ routes: [{ source: { type: 'url', root } }] }, /directory/);
      bad({ routes: [{ source: { type: 'directory', root: 'relative/dir' } }] }, /absolute/);
      const dir = { type: 'directory', root };
      for (const match of ['bundle', () => true, new URL('http-like://bundle/')]) {
        bad({ routes: [{ match, source: dir }] }, /match/);
      }
      for (const host of [42, '', '*.example.com', 'a b', 'bundle:80', () => true]) {
        bad({ routes: [{ match: { host }, source: dir }] }, /match\.host/);
      }
      for (const prefix of ['nope', ['/x/'], '/a b/', '/a/../b/']) {
        bad({ routes: [{ match: { path: prefix }, source: dir }] }, /match\.path/);
      }
      for (const index of ['../x', false]) {
        bad({ routes: [{ source: { ...dir, index } }] }, /index/);
      }
      for (const headers of [{ 'Bad\nName': 'x' }, ['x'], new Headers({ a: 'b' })]) {
        bad({ routes: [{ source: { ...dir, headers } }] }, /header/);
      }
      expect(() => protocol.registerSource('https', { routes: [{ source: { type: 'directory', root } }] })).toThrow(
        /built-in/
      );
      for (const scheme of [
        'https',
        'file',
        'blob',
        'javascript',
        'wss',
        'devtools',
        'chrome-extension',
        'view-source'
      ]) {
        expect(
          () => protocol.registerSource(scheme, { routes: [{ source: { type: 'directory', root } }] }),
          scheme
        ).toThrow(/built-in/);
      }
      expect(protocol.isProtocolHandled('http-like')).toBe(false);
    });
  });

  describe('protocol.registerSchemesAsPrivileged allowServiceWorkers', () => {
    protocol.registerStringProtocol(serviceWorkerScheme, (request, cb) => {
      if (request.url.endsWith('.js')) {
        cb({
          mimeType: 'text/javascript',
          charset: 'utf-8',
          data: 'console.log("Loaded")'
        });
      } else {
        cb({
          mimeType: 'text/html',
          charset: 'utf-8',
          data: '<!DOCTYPE html>'
        });
      }
    });
    afterAll(() => protocol.unregisterProtocol(serviceWorkerScheme));

    it('should fail when registering invalid service worker', async () => {
      await contents.loadURL(`${serviceWorkerScheme}://${randomUUID()}.com`);
      await expect(
        contents.executeJavaScript(`navigator.serviceWorker.register('${randomUUID()}.notjs', {scope: './'})`)
      ).rejects.toThrow();
    });

    it('should be able to register service worker for custom scheme', async () => {
      await contents.loadURL(`${serviceWorkerScheme}://${randomUUID()}.com`);
      await contents.executeJavaScript(`navigator.serviceWorker.register('${randomUUID()}.js', {scope: './'})`);
    });
  });

  describe('protocol.registerSchemesAsPrivileged standard', () => {
    const origin = `${standardScheme}://fake-host`;
    const imageURL = `${origin}/test.png`;
    const filePath = path.join(fixturesPath, 'pages', 'b.html');
    const fileContent = '<img src="/test.png" />';
    let w: BrowserWindow;

    beforeEach(() => {
      w = new BrowserWindow({
        show: false,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false
        }
      });
    });

    afterEach(async () => {
      await closeWindow(w);
      unregisterProtocol(standardScheme);
      w = null as unknown as BrowserWindow;
    });

    it('resolves relative resources', async () => {
      registerFileProtocol(standardScheme, (request, callback) => {
        if (request.url === imageURL) {
          callback('');
        } else {
          callback(filePath);
        }
      });
      await w.loadURL(origin);
    });

    it('resolves absolute resources', async () => {
      registerStringProtocol(standardScheme, (request, callback) => {
        if (request.url === imageURL) {
          callback('');
        } else {
          callback({
            data: fileContent,
            mimeType: 'text/html'
          });
        }
      });
      await w.loadURL(origin);
    });

    it('can have fetch working in it', async () => {
      const requestReceived = deferPromise();
      const server = http.createServer((req, res) => {
        res.end();
        server.close();
        requestReceived.resolve();
      });
      const { url } = await listen(server);
      const content = `<script>fetch(${JSON.stringify(url)})</script>`;
      registerStringProtocol(standardScheme, (request, callback) => callback({ data: content, mimeType: 'text/html' }));
      await w.loadURL(origin);
      await requestReceived;
    });

    it('can access files through the FileSystem API', () =>
      new Promise<void>((resolve, reject) => {
        const done = (error?: unknown) => (error ? reject(error) : resolve());
        const filePath = path.join(fixturesPath, 'pages', 'filesystem.html');
        protocol.registerFileProtocol(standardScheme, (request, callback) => callback({ path: filePath }));
        w.loadURL(origin);
        ipcMain.once('file-system-error', (event, err) => done(err));
        ipcMain.once('file-system-write-end', () => done());
      }));

    it('registers secure, when {secure: true}', () =>
      new Promise<void>((resolve, reject) => {
        const done = (error?: unknown) => (error ? reject(error) : resolve());
        const filePath = path.join(fixturesPath, 'pages', 'cache-storage.html');
        ipcMain.once('success', () => done());
        ipcMain.once('failure', (event, err) => done(err));
        protocol.registerFileProtocol(standardScheme, (request, callback) => callback({ path: filePath }));
        w.loadURL(origin);
      }));
  });

  describe('protocol.registerSchemesAsPrivileged cors-fetch', () => {
    let w: BrowserWindow;
    beforeEach(async () => {
      w = new BrowserWindow({ show: false });
    });

    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
      for (const scheme of [standardScheme, 'cors', 'no-cors', 'no-fetch']) {
        protocol.unregisterProtocol(scheme);
      }
    });

    it('supports fetch api by default', async () => {
      const url = `file://${fixturesPath}/assets/logo.png`;
      await w.loadURL(`file://${fixturesPath}/pages/blank.html`);
      const ok = await w.webContents.executeJavaScript(`fetch(${JSON.stringify(url)}).then(r => r.ok)`);
      expect(ok, 'response ok').toBe(true);
    });

    it('allows CORS requests by default', async () => {
      await allowsCORSRequests('cors', 200, /(?:)/, () => {
        const { ipcRenderer } = require('electron');
        fetch('cors://myhost')
          .then(function (response) {
            ipcRenderer.send('response', response.status);
          })
          .catch(function () {
            ipcRenderer.send('response', 'failed');
          });
      });
    });

    // A scheme registered with only {supportFetchAPI: true} (no
    // {corsEnabled: true}) must not be readable cross-origin.
    describe('cross-origin enforcement for supportFetchAPI-only schemes', () => {
      const secret = 'secret-token-9d4f2c';
      let remoteUrl: string;
      let handlerCalls: string[];

      beforeEach(async () => {
        handlerCalls = [];
        protocol.handle('no-cors', (req) => {
          handlerCalls.push(req.url);
          return new Response(secret, { headers: { 'content-type': 'text/plain' } });
        });
        protocol.handle('no-cors-standard', (req) => {
          handlerCalls.push(req.url);
          if (new URL(req.url).pathname === '/page') {
            return new Response('<!doctype html><body>page', {
              headers: { 'content-type': 'text/html' }
            });
          }
          return new Response(secret, { headers: { 'content-type': 'text/plain' } });
        });
        const server = http.createServer((req, res) => {
          res.setHeader('content-type', 'text/html');
          res.end('<!doctype html><body>remote');
        });
        defer(() => server.close());
        ({ url: remoteUrl } = await listen(server));
      });

      afterEach(() => {
        protocol.unhandle('no-cors');
        protocol.unhandle('no-cors-standard');
      });

      it('blocks a remote http origin from reading the response body via fetch()', async () => {
        await w.loadURL(remoteUrl);
        const consoleMessages: string[] = [];
        w.webContents.on('console-message', (e) => consoleMessages.push(e.message));
        const { body, error } = await w.webContents.executeJavaScript(`
          fetch('no-cors://host/secret')
            .then(r => r.text()).then(body => ({ body, error: null }))
            .catch(e => ({ body: null, error: String(e) }))
        `);
        expect(body, 'http origin read no-cors:// body via fetch()').not.toBe(secret);
        expect(error).toBeTypeOf('string');
        expect(error).toMatch(/Failed to fetch/);
        expect(consoleMessages.join('\n')).toMatch(/has been blocked by CORS policy/);
      });

      it('blocks a remote http origin from reading the response body via XHR', async () => {
        await w.loadURL(remoteUrl);
        const { body, errored } = await w.webContents.executeJavaScript(`
          new Promise(resolve => {
            const x = new XMLHttpRequest();
            x.onload = () => resolve({ body: x.responseText, errored: false });
            x.onerror = () => resolve({ body: null, errored: true });
            x.open('GET', 'no-cors://host/secret');
            x.send();
          })
        `);
        expect(body, 'http origin read no-cors:// body via XHR').not.toBe(secret);
        expect(errored).toBe(true);
      });

      it('does not invoke the protocol handler for a blocked cross-origin CORS request', async () => {
        await w.loadURL(remoteUrl);
        await w.webContents.executeJavaScript(`
          fetch('no-cors://host/secret', {
            method: 'PUT',
            headers: { 'x-custom': '1' },
            body: 'x'
          }).catch(() => 0)
        `);
        expect(handlerCalls).toEqual([]);
      });

      it('returns an opaque response for cross-origin fetch with mode: no-cors', async () => {
        await w.loadURL(remoteUrl);
        const { type, status, body } = await w.webContents.executeJavaScript(`
          fetch('no-cors://host/secret', { mode: 'no-cors' })
            .then(async r => ({ type: r.type, status: r.status, body: await r.text() }))
        `);
        expect(type).toBe('opaque');
        expect(status).toBe(0);
        expect(body).toBe('');
      });

      it('returns an opaque response for a registerFileProtocol scheme fetched cross-origin with mode: no-cors', async () => {
        // Serve a checked-in file rather than a temporary one.
        // On Windows, Electron's fs.rmSync leaves a deleted file in its directory
        // while any other handle still has it open,
        // so removing a temporary directory here can fail with ENOTEMPTY.
        const file = path.join(fixturesPath, 'hello.txt');
        expect(fs.readFileSync(file).length).toBeGreaterThan(0);
        protocol.registerFileProtocol('no-cors-file', (_req, cb) => cb({ path: file }));
        defer(() => protocol.unregisterProtocol('no-cors-file'));

        await w.loadURL(remoteUrl);
        const { type, status, body } = await w.webContents.executeJavaScript(`
          fetch('no-cors-file://host/secret', { mode: 'no-cors' })
            .then(async r => ({ type: r.type, status: r.status, body: await r.text() }))
        `);
        expect(type).toBe('opaque');
        expect(status).toBe(0);
        expect(body).toBe('');
      });

      it('returns an opaque response for a registerHttpProtocol scheme fetched cross-origin with mode: no-cors', async () => {
        const upstream = http.createServer((req, res) => {
          res.setHeader('content-type', 'text/plain');
          res.end(secret);
        });
        defer(() => upstream.close());
        const { url: upstreamUrl } = await listen(upstream);
        protocol.registerHttpProtocol('no-cors-http', (_req, cb) => cb({ url: upstreamUrl }));
        defer(() => protocol.unregisterProtocol('no-cors-http'));

        await w.loadURL(remoteUrl);
        const { type, status, body } = await w.webContents.executeJavaScript(`
          fetch('no-cors-http://host/secret', { mode: 'no-cors' })
            .then(async r => ({ type: r.type, status: r.status, body: await r.text() }))
        `);
        expect(type).toBe('opaque');
        expect(status).toBe(0);
        expect(body).toBe('');
      });

      it('still allows cross-origin <img> loads (no-cors subresource)', async () => {
        protocol.unhandle('no-cors');
        protocol.handle(
          'no-cors',
          () =>
            new Response(fs.readFileSync(path.join(fixturesPath, 'assets', 'logo.png')), {
              headers: { 'content-type': 'image/png' }
            })
        );
        await w.loadURL(remoteUrl);
        const { ok, width } = await w.webContents.executeJavaScript(`
          new Promise(resolve => {
            const img = new Image();
            img.onload = () => resolve({ ok: true, width: img.naturalWidth });
            img.onerror = () => resolve({ ok: false, width: 0 });
            img.src = 'no-cors://host/logo.png';
          })
        `);
        expect(ok).toBe(true);
        expect(width).toBeGreaterThan(0);
      });

      it('allows same-origin fetch on a standard supportFetchAPI-only scheme', async () => {
        await w.loadURL('no-cors-standard://app/page');
        const body = await w.webContents.executeJavaScript("fetch('no-cors-standard://app/data').then(r => r.text())");
        expect(body).toBe(secret);
      });

      it('blocks cross-origin fetch on a standard supportFetchAPI-only scheme', async () => {
        await w.loadURL('no-cors-standard://app/page');
        handlerCalls = [];
        const error = await w.webContents.executeJavaScript(
          "fetch('no-cors-standard://other/data').then(() => null, e => String(e))"
        );
        expect(error).toBeTypeOf('string');
        expect(error).toMatch(/Failed to fetch/);
        expect(handlerCalls).toEqual([]);
      });

      it('does not affect cross-origin fetch to a corsEnabled scheme', async () => {
        protocol.handle('cors', () => new Response('ok'));
        defer(() => protocol.unhandle('cors'));
        await w.loadURL(remoteUrl);
        const body = await w.webContents.executeJavaScript("fetch('cors://host/').then(r => r.text())");
        expect(body).toBe('ok');
      });

      it('does not affect main-process net.fetch', async () => {
        const body = await net.fetch('no-cors://host/secret').then((r) => r.text());
        expect(body).toBe(secret);
      });

      describe('with protocol.registerSource', () => {
        let root: string;
        beforeAll(() => {
          root = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-protocol-source-cors-'));
          fs.writeFileSync(path.join(root, 'secret.txt'), secret);
          fs.writeFileSync(path.join(root, 'page.html'), '<!doctype html><body>page');
        });
        afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
        beforeEach(() => {
          if (protocol.isProtocolHandled('no-cors-standard')) protocol.unhandle('no-cors-standard');
          protocol.registerSource('no-cors-standard', {
            routes: [{ source: { type: 'directory', root } }]
          });
        });

        it('blocks a remote http origin from reading a source file via fetch() and XHR', async () => {
          await w.loadURL(remoteUrl);
          const result = await w.webContents.executeJavaScript(`
            Promise.all([
              fetch('no-cors-standard://app/secret.txt')
                .then(r => r.text()).then(body => ({ body, error: null }))
                .catch(e => ({ body: null, error: String(e) })),
              new Promise(resolve => {
                const x = new XMLHttpRequest();
                x.onload = () => resolve({ body: x.responseText, errored: false });
                x.onerror = () => resolve({ body: null, errored: true });
                x.open('GET', 'no-cors-standard://app/secret.txt');
                x.send();
              })
            ])
          `);
          expect(result[0].body).not.toBe(secret);
          expect(result[0].error).toMatch(/Failed to fetch/);
          expect(result[1]).toEqual({ body: null, errored: true });
        });

        it('returns an opaque response for a source file fetched cross-origin with mode: no-cors', async () => {
          await w.loadURL(remoteUrl);
          const { type, status, body } = await w.webContents.executeJavaScript(`
            fetch('no-cors-standard://app/secret.txt', { mode: 'no-cors' })
              .then(async r => ({ type: r.type, status: r.status, body: await r.text() }))
          `);
          expect(type).toBe('opaque');
          expect(status).toBe(0);
          expect(body).toBe('');
        });

        it('allows same-origin fetch and blocks cross-origin fetch between source hosts', async () => {
          await w.loadURL('no-cors-standard://app/page.html');
          const same = await w.webContents.executeJavaScript(
            "fetch('no-cors-standard://app/secret.txt').then(r => r.text())"
          );
          expect(same).toBe(secret);
          const cross = await w.webContents.executeJavaScript(
            "fetch('no-cors-standard://other/secret.txt').then(() => null, e => String(e))"
          );
          expect(cross).toMatch(/Failed to fetch/);
        });

        it('does not affect cross-origin fetch to a corsEnabled source', async () => {
          protocol.registerSource('http-like', { routes: [{ source: { type: 'directory', root } }] });
          defer(() => protocol.unhandle('http-like'));
          await w.loadURL(remoteUrl);
          const body = await w.webContents.executeJavaScript("fetch('http-like://app/secret.txt').then(r => r.text())");
          expect(body).toBe(secret);
        });

        it('does not affect main-process net.fetch', async () => {
          const body = await net.fetch('no-cors-standard://app/secret.txt').then((r) => r.text());
          expect(body).toBe(secret);
        });
      });
    });

    it('disallows CORS and fetch requests when only supportFetchAPI is specified', async () => {
      await allowsCORSRequests('no-cors', ['failed xhr', 'failed fetch'], /has been blocked by CORS policy/, () => {
        const { ipcRenderer } = require('electron');
        Promise.all([
          new Promise((resolve) => {
            const req = new XMLHttpRequest();
            req.onload = () => resolve('loaded xhr');
            req.onerror = () => resolve('failed xhr');
            req.open('GET', 'no-cors://myhost');
            req.send();
          }),
          fetch('no-cors://myhost')
            .then(() => 'loaded fetch')
            .catch(() => 'failed fetch')
        ]).then(([xhr, fetch]) => {
          ipcRenderer.send('response', [xhr, fetch]);
        });
      });
    });

    it('allows CORS, but disallows fetch requests, when specified', async () => {
      await allowsCORSRequests('no-fetch', ['loaded xhr', 'failed fetch'], /Fetch API cannot load/, () => {
        const { ipcRenderer } = require('electron');
        Promise.all([
          new Promise((resolve) => {
            const req = new XMLHttpRequest();
            req.onload = () => resolve('loaded xhr');
            req.onerror = () => resolve('failed xhr');
            req.open('GET', 'no-fetch://myhost');
            req.send();
          }),
          fetch('no-fetch://myhost')
            .then(() => 'loaded fetch')
            .catch(() => 'failed fetch')
        ]).then(([xhr, fetch]) => {
          ipcRenderer.send('response', [xhr, fetch]);
        });
      });
    });

    async function allowsCORSRequests(corsScheme: string, expected: any, expectedConsole: RegExp, content: Function) {
      registerStringProtocol(standardScheme, (request, callback) => {
        callback({ data: `<script>(${content})()</script>`, mimeType: 'text/html' });
      });
      registerStringProtocol(corsScheme, (request, callback) => {
        callback('');
      });

      const newContents = (webContents as typeof ElectronInternal.WebContents).create({
        nodeIntegration: true,
        contextIsolation: false
      });
      const consoleMessages: string[] = [];
      newContents.on('console-message', (e) => consoleMessages.push(e.message));
      try {
        newContents.loadURL(standardScheme + '://fake-host');
        const [, response] = await once(ipcMain, 'response');
        expect(response).toEqual(expected);
        expect(consoleMessages.join('\n')).toMatch(expectedConsole);
      } finally {
        // This is called in a timeout to avoid a crash that happens when
        // calling destroy() in a microtask.
        setTimeout().then(() => {
          newContents.destroy();
        });
      }
    }
  });

  describe('protocol.registerSchemesAsPrivileged stream', async () => {
    const pagePath = path.join(fixturesPath, 'pages', 'video.html');
    const videoSourceImagePath = path.join(fixturesPath, 'video-source-image.webp');
    const videoPath = path.join(fixturesPath, 'video.webm');
    let w: BrowserWindow;

    beforeAll(async () => {
      // generate test video
      const imageBase64 = await fs.promises.readFile(videoSourceImagePath, 'base64');
      const imageDataUrl = `data:image/webp;base64,${imageBase64}`;
      const encoder = new WebmGenerator(15);
      for (let i = 0; i < 30; i++) {
        encoder.add(imageDataUrl);
      }
      await new Promise((resolve, reject) => {
        encoder.compile((output: Uint8Array) => {
          fs.promises.writeFile(videoPath, output).then(resolve, reject);
        });
      });
    });

    afterAll(async () => {
      await fs.promises.unlink(videoPath);
    });

    beforeEach(async (ctx) => {
      w = new BrowserWindow({ show: false });
      await w.loadURL('about:blank');
      if (
        !(await w.webContents.executeJavaScript(
          "document.createElement('video').canPlayType('video/webm; codecs=\"vp8.0\"')"
        ))
      ) {
        ctx.skip();
      }
    });

    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
      await protocol.unregisterProtocol(standardScheme);
      await protocol.unregisterProtocol('stream');
    });

    it('successfully plays videos when content is buffered (stream: false)', async () => {
      await streamsResponses(standardScheme, 'play');
    });

    it('successfully plays videos when streaming content (stream: true)', async () => {
      await streamsResponses('stream', 'play');
    });

    async function streamsResponses(testingScheme: string, expected: any) {
      const protocolHandler = (request: any, callback: Function) => {
        if (request.url.includes('/video.webm')) {
          const stat = fs.statSync(videoPath);
          const fileSize = stat.size;
          const range = request.headers.Range;
          if (range) {
            const parts = range.replace(/bytes=/, '').split('-');
            const start = parseInt(parts[0], 10);
            const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
            const chunksize = end - start + 1;
            const headers = {
              'Content-Range': `bytes ${start}-${end}/${fileSize}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(chunksize),
              'Content-Type': 'video/webm'
            };
            callback({ statusCode: 206, headers, data: fs.createReadStream(videoPath, { start, end }) });
          } else {
            callback({
              statusCode: 200,
              headers: {
                'Content-Length': String(fileSize),
                'Content-Type': 'video/webm'
              },
              data: fs.createReadStream(videoPath)
            });
          }
        } else {
          callback({ data: fs.createReadStream(pagePath), headers: { 'Content-Type': 'text/html' }, statusCode: 200 });
        }
      };
      await registerStreamProtocol(standardScheme, protocolHandler);
      await registerStreamProtocol('stream', protocolHandler);

      const newContents = (webContents as typeof ElectronInternal.WebContents).create({
        nodeIntegration: true,
        contextIsolation: false
      });

      try {
        newContents.loadURL(testingScheme + '://fake-host');
        const [, response] = await once(ipcMain, 'result');
        expect(response).toEqual(expected);
      } finally {
        // This is called in a timeout to avoid a crash that happens when
        // calling destroy() in a microtask.
        setTimeout().then(() => {
          newContents.destroy();
        });
      }
    }
  });

  describe('protocol.registerSchemesAsPrivileged codeCache', () => {
    const appPath = path.join(fixturesPath, 'apps', 'refresh-page');

    let w: BrowserWindow;
    let codeCachePath: string;
    beforeEach(async () => {
      w = new BrowserWindow({ show: false });
      codeCachePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'electron-code-cache-')), 'cache');
    });

    afterEach(async () => {
      await closeWindow(w);
      w = null as unknown as BrowserWindow;
    });

    it('code cache in custom protocol is disabled by default', async () => {
      const { code, stdout, stderr } = await spawnAndWait(process.execPath, [appPath, 'false', codeCachePath], {
        timeout: 20_000
      });
      expect(code, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(0);
      expect(fs.readdirSync(path.join(codeCachePath, 'js')).length).toBe(2);
    });

    it('codeCache:true enables codeCache in custom protocol', async () => {
      const { code, stdout, stderr } = await spawnAndWait(process.execPath, [appPath, 'true', codeCachePath], {
        timeout: 20_000
      });
      expect(code, `stdout:\n${stdout}\nstderr:\n${stderr}`).toBe(0);
      expect(fs.readdirSync(path.join(codeCachePath, 'js')).length).toBeGreaterThan(2);
    });
  });

  // protocol.registerSchemesAsPrivileged allowExtensions tests are in extensions.spec.ts.

  describe('handle', () => {
    afterEach(closeAllWindows);

    it('runs ticks and microtasks queued by the handler when it returns, not inside a native call it makes', async () => {
      // The handler is entered from native code. View.setBounds() emits
      // 'bounds-changed' synchronously from C++; nothing the handler queued
      // may run inside that call, and it must all have run, ticks first,
      // by the time the handler has returned to native code.
      const view = new View();
      const order: string[] = [];
      protocol.handle('test-scheme', () => {
        view.once('bounds-changed', () => order.push('bounds-changed'));
        process.nextTick(() => order.push('nextTick'));
        Promise.resolve().then(() => order.push('microtask'));
        view.setBounds({ x: 0, y: 0, width: 10 + order.length, height: 10 });
        order.push('handler returned');
        return new Response('ok');
      });
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await net.fetch('test-scheme://order');
      expect(order).toEqual(['bounds-changed', 'handler returned', 'nextTick', 'microtask']);
    });

    it('reports the origin that issued the request', async () => {
      // http-like is registered as standard + fetch-enabled in spec/index.js.
      const initiators: Record<string, string | undefined> = {};
      protocol.handle('http-like', (req) => {
        initiators[new URL(req.url).pathname] = (req as any).initiatorOrigin;
        return new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } });
      });
      defer(() => {
        protocol.unhandle('http-like');
      });
      const w = new BrowserWindow({ show: false });
      // Browser-initiated navigation: no initiator.
      await w.loadURL('http-like://page/');
      expect(initiators).toHaveProperty('/');
      expect(initiators['/']).toBe(undefined);
      // A fetch from that document carries the document's origin, even with
      // no referrer.
      await w.webContents.executeJavaScript(
        "fetch('http-like://page/data', { referrerPolicy: 'no-referrer' }).then(r => r.text())"
      );
      expect(initiators['/data']).toBe('http-like://page');
    });

    it('receives requests to a custom scheme', async () => {
      protocol.handle('test-scheme', (req) => new Response('hello ' + req.url));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const resp = await net.fetch('test-scheme://foo/');
      expect(resp.status).toBe(200);
    });

    it('can be unhandled', async () => {
      protocol.handle('test-scheme', (req) => new Response('hello ' + req.url));
      defer(() => {
        try {
          // In case of failure, make sure we unhandle. But we should succeed
          // :)
          protocol.unhandle('test-scheme');
        } catch {
          /* ignore */
        }
      });
      const resp1 = await net.fetch('test-scheme://foo/');
      expect(resp1.status).toBe(200);
      protocol.unhandle('test-scheme');
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow(/ERR_UNKNOWN_URL_SCHEME/);
    });

    it('receives requests to the existing https scheme', async () => {
      protocol.handle('https', (req) => new Response('hello ' + req.url));
      defer(() => {
        protocol.unhandle('https');
      });
      const body = await net.fetch('https://foo').then((r) => r.text());
      expect(body).toBe('hello https://foo/');
    });

    it('receives requests to the existing file scheme', () =>
      new Promise<void>((resolve) => {
        const filePath = path.join(import.meta.dirname, 'fixtures', 'pages', 'a.html');

        protocol.handle('file', (req) => {
          let file;
          if (process.platform === 'win32') {
            file = `file:///${filePath.replaceAll('\\', '/')}`;
          } else {
            file = `file://${filePath}`;
          }

          if (req.url === file) resolve();
          return new Response(req.url);
        });

        defer(() => {
          protocol.unhandle('file');
        });

        const w = new BrowserWindow();
        w.loadFile(filePath);
      }));

    it('intercepts file:// worker main script and subresource requests', async () => {
      const ses = session.fromPartition(`protocol-handle-file-worker-${randomUUID()}`);
      const pagePath = path.join(fixturesPath, 'pages', 'a.html');
      const workerScriptUrl = url.pathToFileURL(path.join(fixturesPath, 'pages', 'worker-intercept.js')).toString();
      const workerFetchUrl = url.pathToFileURL(path.join(fixturesPath, 'pages', 'worker-data.txt')).toString();

      const seenProtocolUrls: string[] = [];
      const seenWebRequestUrls: string[] = [];

      ses.protocol.handle('file', (req) => {
        seenProtocolUrls.push(req.url);
        if (req.url === workerScriptUrl) {
          return new Response(
            `fetch(${JSON.stringify(workerFetchUrl)}).then(r => r.text()).then(t => postMessage(t));`,
            { headers: { 'content-type': 'text/javascript' } }
          );
        }
        if (req.url === workerFetchUrl) {
          return new Response('from-worker-file-fetch');
        }
        return ses.fetch(req, { bypassCustomProtocolHandlers: true });
      });
      defer(() => {
        ses.protocol.unhandle('file');
      });

      ses.webRequest.onBeforeRequest((details, callback) => {
        seenWebRequestUrls.push(details.url);
        callback({});
      });
      defer(() => {
        ses.webRequest.onBeforeRequest(null);
      });

      const w = new BrowserWindow({ show: false, webPreferences: { session: ses } });
      await w.webContents.loadFile(pagePath);
      const workerReply = await w.webContents.executeJavaScript(`
        new Promise((resolve, reject) => {
          const worker = new Worker(${JSON.stringify(workerScriptUrl)});
          worker.onmessage = (e) => {
            worker.terminate();
            resolve(e.data);
          };
          worker.onerror = (e) => {
            worker.terminate();
            reject(new Error(e.message || 'worker error'));
          };
        })
      `);

      expect(workerReply).toBe('from-worker-file-fetch');
      expect(seenProtocolUrls).toContain(workerScriptUrl);
      expect(seenProtocolUrls).toContain(workerFetchUrl);
      expect(seenWebRequestUrls).toContain(workerScriptUrl);
      expect(seenWebRequestUrls).toContain(workerFetchUrl);
    });

    it('receives requests to an existing scheme when navigating', async () => {
      protocol.handle('https', (req) => new Response('hello ' + req.url));
      defer(() => {
        protocol.unhandle('https');
      });
      const w = new BrowserWindow({ show: false });
      await w.loadURL('https://localhost');
      expect(await w.webContents.executeJavaScript('document.body.textContent')).toBe('hello https://localhost/');
    });

    it('can send buffer body', async () => {
      protocol.handle('test-scheme', (req) => new Response(Buffer.from('hello ' + req.url)));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const body = await net.fetch('test-scheme://foo/').then((r) => r.text());
      expect(body).toBe('hello test-scheme://foo/');
    });

    it('can send stream body', async () => {
      protocol.handle('test-scheme', () => new Response(getWebStream()));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const body = await net.fetch('test-scheme://foo/').then((r) => r.text());
      expect(body).toBe(text);
    });

    it('calls destroy on aborted body stream', async () => {
      const abortController = new AbortController();

      class TestStream extends stream.Readable {
        _read() {
          this.push('infinite data');

          // Abort the request that reads from this stream.
          abortController.abort();
        }
      }
      const body = new TestStream();
      protocol.handle('test-scheme', () => {
        return new Response(stream.Readable.toWeb(body) as ReadableStream<ArrayBufferView>);
      });
      defer(() => {
        protocol.unhandle('test-scheme');
      });

      const res = net.fetch('test-scheme://foo/', {
        signal: abortController.signal
      });
      await expect(res).rejects.toThrow('This operation was aborted');
      await expect(once(body, 'end')).rejects.toThrow('The operation was aborted');
    });

    it('accepts urls with no hostname in non-standard schemes', async () => {
      protocol.handle('test-scheme', (req) => new Response(req.url));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      {
        const body = await net.fetch('test-scheme://foo/').then((r) => r.text());
        expect(body).toBe('test-scheme://foo/');
      }
      {
        const body = await net.fetch('test-scheme:///foo').then((r) => r.text());
        expect(body).toBe('test-scheme:///foo');
      }
      {
        const body = await net.fetch('test-scheme://').then((r) => r.text());
        expect(body).toBe('test-scheme://');
      }
    });

    it('accepts urls with a port-like component in non-standard schemes', async () => {
      protocol.handle('test-scheme', (req) => new Response(req.url));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      {
        const body = await net.fetch('test-scheme://foo/:30').then((r) => r.text());
        expect(body).toBe('test-scheme://foo/:30');
      }
    });

    it('accepts headers with non-ASCII characters', async () => {
      let receivedHeader: string | null = null;
      protocol.handle('test-scheme', (req) => {
        receivedHeader = req.headers.get('x-non-ascii');
        return new Response('ok');
      });
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const resp = await net.fetch('test-scheme://foo/', {
        headers: {
          'x-non-ascii': Buffer.from('zażółć', 'utf-8').toString('latin1')
        }
      });
      expect(resp.status).toBe(200);
      expect(receivedHeader).toBeTypeOf('string');
      const decoded = Buffer.from(receivedHeader!, 'latin1').toString('utf-8');
      expect(decoded).toBe('zażółć');
    });

    it('normalizes urls in standard schemes', async () => {
      // NB. 'app' is registered as a standard scheme in test setup.
      protocol.handle('app', (req) => new Response(req.url));
      defer(() => {
        protocol.unhandle('app');
      });
      {
        const body = await net.fetch('app://foo').then((r) => r.text());
        expect(body).toBe('app://foo/');
      }
      {
        const body = await net.fetch('app:///foo').then((r) => r.text());
        expect(body).toBe('app://foo/');
      }
      // NB. 'app' is registered with the default scheme type of 'host'.
      {
        const body = await net.fetch('app://foo:1234').then((r) => r.text());
        expect(body).toBe('app://foo/');
      }
      await expect(net.fetch('app://')).rejects.toThrow('Invalid URL');
    });

    it('fails on URLs with a username', async () => {
      // NB. 'app' is registered as a standard scheme in test setup.
      protocol.handle('http', (req) => new Response(req.url));
      defer(() => {
        protocol.unhandle('http');
      });
      await expect(contents.loadURL('http://x@foo:1234')).rejects.toThrow(/ERR_UNEXPECTED/);
    });

    it('normalizes http urls', async () => {
      protocol.handle('http', (req) => new Response(req.url));
      defer(() => {
        protocol.unhandle('http');
      });
      {
        const body = await net.fetch('http://foo').then((r) => r.text());
        expect(body).toBe('http://foo/');
      }
    });

    it('can send errors', async () => {
      protocol.handle('test-scheme', () => Response.error());
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow('net::ERR_FAILED');
    });

    it('handles invalid protocol response status', async () => {
      protocol.handle('test-scheme', () => {
        return { status: [] } as any;
      });

      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow('net::ERR_UNEXPECTED');
    });

    it('handles invalid protocol response statusText', async () => {
      protocol.handle('test-scheme', () => {
        return { statusText: false } as any;
      });

      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow('net::ERR_UNEXPECTED');
    });

    it('handles invalid protocol response header parameters', async () => {
      protocol.handle('test-scheme', () => {
        return { headers: false } as any;
      });

      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow('net::ERR_UNEXPECTED');
    });

    it('handles invalid protocol response body parameters', async () => {
      protocol.handle('test-scheme', () => {
        return { body: false } as any;
      });

      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow('net::ERR_UNEXPECTED');
    });

    it('handles a synchronous error in the handler', async () => {
      protocol.handle('test-scheme', () => {
        throw new Error('test');
      });
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow('net::ERR_UNEXPECTED');
    });

    it('handles an asynchronous error in the handler', async () => {
      protocol.handle('test-scheme', () => Promise.reject(new Error('rejected promise')));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await expect(net.fetch('test-scheme://foo/')).rejects.toThrow('net::ERR_UNEXPECTED');
    });

    it('correctly sets statusCode', async () => {
      protocol.handle('test-scheme', () => new Response(null, { status: 201 }));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const resp = await net.fetch('test-scheme://foo/');
      expect(resp.status).toBe(201);
    });

    it('correctly sets content-type and charset', async () => {
      protocol.handle(
        'test-scheme',
        () => new Response(null, { headers: { 'content-type': 'text/html; charset=testcharset' } })
      );
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const resp = await net.fetch('test-scheme://foo/');
      expect(resp.headers.get('content-type')).toBe('text/html; charset=testcharset');
    });

    it('can forward to http', async () => {
      const server = http.createServer((req, res) => {
        res.end(text);
      });
      defer(() => {
        server.close();
      });
      const { url } = await listen(server);

      protocol.handle('test-scheme', () => net.fetch(url));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const body = await net.fetch('test-scheme://foo/').then((r) => r.text());
      expect(body).toBe(text);
    });

    it('can forward an http request with headers', async () => {
      const server = http.createServer((req, res) => {
        res.setHeader('foo', 'bar');
        res.end(text);
      });
      defer(() => {
        server.close();
      });
      const { url } = await listen(server);

      protocol.handle('test-scheme', (req) => net.fetch(url, { headers: req.headers }));
      defer(() => {
        protocol.unhandle('test-scheme');
      });

      const resp = await net.fetch('test-scheme://foo/');
      expect(resp.headers.get('foo')).toBe('bar');
    });

    it('can forward to file', async () => {
      protocol.handle('test-scheme', () =>
        net.fetch(url.pathToFileURL(path.join(import.meta.dirname, 'fixtures', 'hello.txt')).toString())
      );
      defer(() => {
        protocol.unhandle('test-scheme');
      });

      const body = await net.fetch('test-scheme://foo/').then((r) => r.text());
      expect(body.trimEnd()).toBe('hello world');
    });

    describe('relaying an untouched net.fetch response', () => {
      const big = Buffer.alloc(3 * 1024 * 1024 + 17);
      for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 12)) & 255;
      let server: http.Server;
      let base: string;
      let tmpDir: string;
      beforeAll(async () => {
        server = http.createServer((req, res) => {
          if (req.url === '/big') {
            res.writeHead(200, { 'content-length': String(big.length), 'x-upstream': 'yes' });
            res.end(big);
          } else if (req.url === '/gzip') {
            res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
            res.end(zlib.gzipSync(Buffer.from('compressed hello '.repeat(5000))));
          } else if (req.url === '/slow') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            let n = 0;
            const timer = setInterval(() => {
              res.write(`chunk ${n}\n`);
              if (++n === 5) {
                clearInterval(timer);
                res.end('end\n');
              }
            }, 30);
          } else if (req.url === '/status') {
            res.writeHead(404, { 'x-reason': 'nope' });
            res.end('missing');
          } else if (req.url === '/empty') {
            res.writeHead(204);
            res.end();
          } else {
            res.writeHead(200);
            res.end('small body');
          }
        });
        base = (await listen(server)).url;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-protocol-'));
        fs.writeFileSync(path.join(tmpDir, 'big.bin'), big);
      });
      afterAll(() => {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
      afterEach(() => {
        protocol.unhandle('test-scheme');
      });
      const proxy = (map: (u: URL) => string) =>
        protocol.handle('test-scheme', (req) =>
          net.fetch(map(new URL(req.url)), { bypassCustomProtocolHandlers: true })
        );

      it('delivers small and large upstream bodies byte for byte with status and headers', async () => {
        proxy((u) => base + u.pathname);
        const small = await net.fetch('test-scheme://host/small');
        expect(small.status).toBe(200);
        expect(await small.text()).toBe('small body');
        const large = await net.fetch('test-scheme://host/big');
        expect(large.headers.get('x-upstream')).toBe('yes');
        expect(Buffer.from(await large.arrayBuffer()).equals(big)).toBe(true);
        const status = await net.fetch('test-scheme://host/status');
        expect(status.status).toBe(404);
        expect(status.headers.get('x-reason')).toBe('nope');
        expect(await status.text()).toBe('missing');
      });

      it('completes when the fetch finished before the handler returned it', async () => {
        protocol.handle('test-scheme', async (req) => {
          const r = await net.fetch(base + new URL(req.url).pathname, { bypassCustomProtocolHandlers: true });
          await setTimeout(20);
          return r;
        });
        const small = await net.fetch('test-scheme://host/small');
        expect(await small.text()).toBe('small body');
        const empty = await net.fetch('test-scheme://host/empty');
        expect(empty.status).toBe(204);
        expect(await empty.text()).toBe('');
        const large = await net.fetch('test-scheme://host/big');
        expect(Buffer.from(await large.arrayBuffer()).equals(big)).toBe(true);
      });

      it('delivers a decoded body for an encoded upstream response', async () => {
        proxy((u) => base + u.pathname);
        const r = await net.fetch('test-scheme://host/gzip');
        expect(await r.text()).toBe('compressed hello '.repeat(5000));
      });

      it('streams a slow upstream body to the end', async () => {
        proxy((u) => base + u.pathname);
        const r = await net.fetch('test-scheme://host/slow');
        expect(await r.text()).toBe('chunk 0\nchunk 1\nchunk 2\nchunk 3\nchunk 4\nend\n');
      });

      it('relays file responses too', async () => {
        proxy(() => url.pathToFileURL(path.join(tmpDir, 'big.bin')).toString());
        const r = await net.fetch('test-scheme://host/whatever');
        expect(Buffer.from(await r.arrayBuffer()).equals(big)).toBe(true);
      });

      it('keeps working when the handler inspected the response without touching the body', async () => {
        protocol.handle('test-scheme', async (req) => {
          const r = await net.fetch(base + new URL(req.url).pathname, { bypassCustomProtocolHandlers: true });
          r.headers.set('x-seen-status', String(r.status));
          return r;
        });
        const r = await net.fetch('test-scheme://host/big');
        expect(r.headers.get('x-seen-status')).toBe('200');
        expect(Buffer.from(await r.arrayBuffer()).equals(big)).toBe(true);
      });

      it('still relays through JS when the handler read, cloned or re-wrapped the body', async () => {
        protocol.handle('test-scheme', async (req) => {
          const which = new URL(req.url).pathname;
          const r = await net.fetch(base + '/big', { bypassCustomProtocolHandlers: true });
          if (which === '/clone') {
            const c = r.clone();
            c.arrayBuffer().catch(() => {});
            return r;
          }
          if (which === '/rewrap') return new Response(r.body, { headers: r.headers });
          return new Response(await r.arrayBuffer());
        });
        for (const which of ['/clone', '/rewrap', '/read']) {
          const r = await net.fetch('test-scheme://host' + which);
          expect(Buffer.from(await r.arrayBuffer()).equals(big), which).toBe(true);
        }
      });

      it('lets the client abort mid-body', async () => {
        proxy((u) => base + u.pathname);
        const controller = new AbortController();
        const r = await net.fetch('test-scheme://host/slow', { signal: controller.signal });
        const reader = r.body!.getReader();
        await reader.read();
        controller.abort();
        await expect(reader.read()).rejects.toThrow();
        const again = await net.fetch('test-scheme://host/small');
        expect(await again.text()).toBe('small body');
      });
    });

    describe('serving an untouched net.fetch file response', () => {
      const page = '<!doctype html><title>page</title>';
      const script = 'export const a = 1;\n';
      let tmpDir: string;
      let pageUrl: string;
      let scriptUrl: string;
      // A Range header sends net.fetch() to the URL loader.
      const viaLoader = (pathname: string) =>
        pathname.startsWith('/loader') ? { headers: { Range: 'bytes=0-' } } : {};
      beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-protocol-file-'));
        fs.writeFileSync(path.join(tmpDir, 'page.html'), page);
        pageUrl = url.pathToFileURL(path.join(tmpDir, 'page.html')).toString();
        fs.writeFileSync(path.join(tmpDir, 'script.js'), script);
        scriptUrl = url.pathToFileURL(path.join(tmpDir, 'script.js')).toString();
      });
      afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
      afterEach(() => {
        protocol.unhandle('test-scheme');
      });

      it("serves the file with the handler's headers and no CORS header", async () => {
        protocol.handle('test-scheme', async () => {
          const r = await net.fetch(pageUrl);
          r.headers.set('x-handler', 'yes');
          return r;
        });
        const r = await net.fetch('test-scheme://host/page');
        expect(r.status).toBe(200);
        expect(r.headers.get('content-type')).toBe('text/html');
        expect(r.headers.get('x-handler')).toBe('yes');
        expect(r.headers.get('last-modified')).toBe(fs.statSync(path.join(tmpDir, 'page.html')).mtime.toUTCString());
        expect(r.headers.get('access-control-allow-origin')).toBeNull();
        expect(await r.text()).toBe(page);
      });

      // As for a URL loader response whose body had arrived by then, which is
      // sent as a buffer; one returned at once is relayed without the header.
      it('allows any origin when the handler returns the response later, as for a URL loader response', async () => {
        protocol.handle('test-scheme', async (req) => {
          const r = await net.fetch(pageUrl, viaLoader(new URL(req.url).pathname));
          await setTimeout(200);
          return r;
        });
        for (const pathname of ['/direct', '/loader']) {
          const r = await net.fetch(`test-scheme://host${pathname}`);
          expect(r.headers.get('access-control-allow-origin'), pathname).toBe('*');
          expect(await r.text(), pathname).toBe(page);
        }
      });

      // protocol.handle() serves a URL loader response with the loader's MIME
      // type, whether it relays the body or the body goes through JS.
      it('serves the MIME type of the file when the handler deletes Content-Type, as for a URL loader response', async () => {
        protocol.handle('test-scheme', async (req) => {
          const { pathname } = new URL(req.url);
          const r = await net.fetch(scriptUrl, viaLoader(pathname));
          r.headers.delete('content-type');
          // The body of a cloned response goes through JS.
          if (pathname.endsWith('/clone')) r.clone();
          return r;
        });
        for (const pathname of ['/direct', '/direct/clone', '/loader', '/loader/clone']) {
          const r = await net.fetch(`test-scheme://host${pathname}`);
          expect(r.headers.get('content-type'), pathname).toBe('text/javascript');
          expect(await r.text(), pathname).toBe(script);
        }
      });

      it('serves the file without reading it in JS', async () => {
        let fetched: Response | undefined;
        protocol.handle('test-scheme', async () => {
          fetched = await net.fetch(pageUrl);
          return fetched;
        });
        const r = await net.fetch('test-scheme://host/page');
        expect(await r.text()).toBe(page);
        expect(fetched!.bodyUsed).toBe(false);
        expect(fetched!.body!.locked).toBe(true);
      });

      it('serves the whole file to a Range request, as the handler answered it', async () => {
        protocol.handle('test-scheme', () => net.fetch(pageUrl));
        const r = await net.fetch('test-scheme://host/page', { headers: { Range: 'bytes=0-4' } });
        expect(r.status).toBe(200);
        expect(await r.text()).toBe(page);
      });

      ifit(process.platform !== 'win32')('serves a file whose name has a control character', async () => {
        const name = path.join(tmpDir, 'tab\there.html');
        fs.writeFileSync(name, page);
        protocol.handle('test-scheme', () => net.fetch(url.pathToFileURL(name).toString()));
        const r = await net.fetch('test-scheme://host/page');
        expect(await r.text()).toBe(page);
      });

      it('serves a file the handler deletes once net.fetch() resolves', async () => {
        const name = path.join(tmpDir, 'temp.html');
        fs.writeFileSync(name, page);
        protocol.handle('test-scheme', async () => {
          try {
            return await net.fetch(url.pathToFileURL(name).toString());
          } finally {
            fs.rmSync(name);
          }
        });
        const r = await net.fetch('test-scheme://host/page');
        expect(await r.text()).toBe(page);
      });

      it('goes through JS when the handler wraps the response', async () => {
        protocol.handle('test-scheme', async () => {
          const r = await net.fetch(pageUrl);
          return new Response(r.body, r);
        });
        const r = await net.fetch('test-scheme://host/page');
        expect(await r.text()).toBe(page);
      });
    });

    it('can receive simple request body', async () => {
      protocol.handle('test-scheme', (req) => new Response(req.body));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const body = await net
        .fetch('test-scheme://foo/', {
          method: 'POST',
          body: 'foobar'
        })
        .then((r) => r.text());
      expect(body).toBe('foobar');
    });

    it('can receive stream request body', async () => {
      protocol.handle('test-scheme', (req) => new Response(req.body));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      const body = await net
        .fetch('test-scheme://foo/', {
          method: 'POST',
          body: getWebStream(),
          duplex: 'half' // https://github.com/microsoft/TypeScript/issues/53157
        } as any)
        .then((r) => r.text());
      expect(body).toBe(text);
    });

    it('can receive stream request body asynchronously', async () => {
      let done: any;
      const requestReceived: Promise<Buffer[]> = new Promise((resolve) => {
        done = resolve;
      });
      protocol.handle('http-like', async (req) => {
        const chunks = [];
        for await (const chunk of req.body as any) {
          chunks.push(chunk);
        }
        done(chunks);
        return new Response('ok');
      });
      defer(() => {
        protocol.unhandle('http-like');
      });
      const w = new BrowserWindow({ show: false });
      w.loadURL('about:blank');
      const expectedHashChunks = await w.webContents.executeJavaScript(`
        const dataStream = () =>
          new ReadableStream({
            async start(controller) {
              for (let i = 0; i < 10; i++) { controller.enqueue(Array(1024 * 128).fill(+i).join("\\n")); }
              controller.close();
            },
          }).pipeThrough(new TextEncoderStream());
        fetch(
          new Request("http-like://host", {
            method: "POST",
            body: dataStream(),
            duplex: "half",
          })
        );
        (async () => {
          const chunks = []
          for await (const chunk of dataStream()) {
            chunks.push(chunk);
          }
          return chunks;
        })()
      `);
      const expectedHash = Buffer.from(
        await crypto.subtle.digest('SHA-256', Buffer.concat(expectedHashChunks))
      ).toString('hex');
      const body = Buffer.concat(await requestReceived);
      const actualHash = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(body))).toString('hex');
      expect(actualHash).toBe(expectedHash);
    });

    it('can receive multi-part postData from loadURL', async () => {
      protocol.handle('test-scheme', (req) => new Response(req.body));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await contents.loadURL('test-scheme://foo/', {
        postData: [
          { type: 'rawData', bytes: Buffer.from('a') },
          { type: 'rawData', bytes: Buffer.from('b') }
        ]
      });
      expect(await contents.executeJavaScript('document.documentElement.textContent')).toBe('ab');
    });

    it('can receive file postData from loadURL', async () => {
      protocol.handle('test-scheme', (req) => new Response(req.body));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await contents.loadURL('test-scheme://foo/', {
        postData: [
          {
            type: 'file',
            filePath: path.join(fixturesPath, 'hello.txt'),
            length: 'hello world\n'.length,
            offset: 0,
            modificationTime: 0
          }
        ]
      });
      expect(await contents.executeJavaScript('document.documentElement.textContent')).toBe('hello world\n');
    });

    it('can receive file postData from a form', async () => {
      protocol.handle('test-scheme', (req) => new Response(req.body));
      defer(() => {
        protocol.unhandle('test-scheme');
      });
      await contents.loadURL(
        'data:text/html,<form action="test-scheme://foo/" method=POST enctype="multipart/form-data"><input name=foo type=file>'
      );
      const { debugger: dbg } = contents;
      dbg.attach();
      const { root } = await dbg.sendCommand('DOM.getDocument');
      const { nodeId: fileInputNodeId } = await dbg.sendCommand('DOM.querySelector', {
        nodeId: root.nodeId,
        selector: 'input'
      });
      await dbg.sendCommand('DOM.setFileInputFiles', {
        nodeId: fileInputNodeId,
        files: [path.join(fixturesPath, 'hello.txt')]
      });
      const navigated = once(contents, 'did-finish-load');
      await contents.executeJavaScript('document.querySelector("form").submit()');
      await navigated;
      expect(await contents.executeJavaScript('document.documentElement.textContent')).toMatch(
        /------WebKitFormBoundary.*\nContent-Disposition: form-data; name="foo"; filename="hello.txt"\nContent-Type: text\/plain\n\nhello world\n\n------WebKitFormBoundary.*--\n/
      );
    });

    it('can receive streaming fetch upload', async () => {
      protocol.handle('cors', (req) => new Response(req.body));
      defer(() => {
        protocol.unhandle('cors');
      });
      await contents.loadURL('cors://foo/');
      const fetchBodyResult = await contents.executeJavaScript(`
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue('hello world');
            controller.close();
          },
        }).pipeThrough(new TextEncoderStream());
        fetch(location.href, {method: 'POST', body: stream, duplex: 'half'}).then(x => x.text())
      `);
      expect(fetchBodyResult).toBe('hello world');
    });

    it('can receive streaming fetch upload when a webRequest handler is present', async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
        console.log('webRequest', details.url, details.method);
        cb({});
      });
      defer(() => {
        session.defaultSession.webRequest.onBeforeRequest(null);
      });

      protocol.handle('cors', (req) => {
        console.log('handle', req.url, req.method);
        return new Response(req.body);
      });
      defer(() => {
        protocol.unhandle('cors');
      });
      await contents.loadURL('cors://foo/');
      const fetchBodyResult = await contents.executeJavaScript(`
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue('hello world');
            controller.close();
          },
        }).pipeThrough(new TextEncoderStream());
        fetch(location.href, {method: 'POST', body: stream, duplex: 'half'}).then(x => x.text())
      `);
      expect(fetchBodyResult).toBe('hello world');
    });

    it('can receive an error from streaming fetch upload', async () => {
      protocol.handle('cors', (req) => new Response(req.body));
      defer(() => {
        protocol.unhandle('cors');
      });
      await contents.loadURL('cors://foo/');
      const fetchBodyResult = await contents.executeJavaScript(`
        const stream = new ReadableStream({
          async start(controller) {
            controller.error('test')
          },
        });
        fetch(location.href, {method: 'POST', body: stream, duplex: 'half'}).then(x => x.text()).catch(err => err)
      `);
      expect(fetchBodyResult).toBeInstanceOf(Error);
    });

    it('gets an error from streaming fetch upload when the renderer dies', async () => {
      let gotRequest: Function;
      const receivedRequest = new Promise<Request>((resolve) => {
        gotRequest = resolve;
      });
      protocol.handle('cors', (req) => {
        if (/fetch/.test(req.url)) gotRequest(req);
        return new Response();
      });
      defer(() => {
        protocol.unhandle('cors');
      });
      await contents.loadURL('cors://foo/');
      contents
        .executeJavaScript(
          `
        const stream = new ReadableStream({
          async start(controller) {
            window.controller = controller // no GC
          },
        });
        fetch(location.href + '/fetch', {method: 'POST', body: stream, duplex: 'half'}).then(x => x.text()).catch(err => err)
      `
        )
        .catch(() => {});
      const req = await receivedRequest;
      contents.destroy();
      // Undo .destroy() for the next test
      contents = (webContents as typeof ElectronInternal.WebContents).create({ sandbox: true });
      await expect(req.body!.getReader().read()).rejects.toThrow('net::ERR_FAILED');
    });

    it('can bypass intercepeted protocol handlers', async () => {
      protocol.handle('http', () => new Response('custom'));
      defer(() => {
        protocol.unhandle('http');
      });
      const server = http.createServer((req, res) => {
        res.end('default');
      });
      defer(() => server.close());
      const { url } = await listen(server);
      expect(await net.fetch(url, { bypassCustomProtocolHandlers: true }).then((r) => r.text())).toBe('default');
    });

    it('can bypass intercepted protocol handlers with net.request', async () => {
      protocol.handle('http', () => new Response('custom'));
      defer(() => {
        protocol.unhandle('http');
      });
      const server = http.createServer((req, res) => {
        res.end('default');
      });
      defer(() => server.close());
      const { url } = await listen(server);
      // Make a request using net.request with bypassCustomProtocolHandlers: true
      const request = net.request({ method: 'GET', url, bypassCustomProtocolHandlers: true });
      const response = await getResponse(request);
      const body = await collectStreamBody(response);
      expect(response.statusCode).toBe(200);
      expect(body).toBe('default');
    });

    it('bypassing custom protocol handlers also bypasses new protocols', async () => {
      protocol.handle('app', () => new Response('custom'));
      defer(() => {
        protocol.unhandle('app');
      });
      await expect(net.fetch('app://foo/', { bypassCustomProtocolHandlers: true })).rejects.toThrow(
        'net::ERR_UNKNOWN_URL_SCHEME'
      );
    });

    it('can forward to the original handler', async () => {
      protocol.handle('http', (req) => net.fetch(req, { bypassCustomProtocolHandlers: true }));
      defer(() => {
        protocol.unhandle('http');
      });
      const server = http.createServer((req, res) => {
        res.end('hello');
        server.close();
      });
      const { url } = await listen(server);
      await contents.loadURL(url);
      expect(await contents.executeJavaScript('document.documentElement.textContent')).toBe('hello');
    });

    it('supports sniffing mime type', async () => {
      protocol.handle('http', async (req) => {
        return net.fetch(req, { bypassCustomProtocolHandlers: true });
      });
      defer(() => {
        protocol.unhandle('http');
      });

      const server = http.createServer((req, res) => {
        if (/html/.test(req.url ?? '')) {
          res.end('<!doctype html><body>hi');
        } else {
          res.end('hi');
        }
      });
      const { url } = await listen(server);
      defer(() => server.close());

      {
        await contents.loadURL(url);
        const doc = await contents.executeJavaScript('document.documentElement.outerHTML');
        expect(doc).toMatch(/white-space: pre-wrap/);
      }
      {
        await contents.loadURL(url + '?html');
        const doc = await contents.executeJavaScript('document.documentElement.outerHTML');
        expect(doc).toBe('<html><head></head><body>hi</body></html>');
      }
    });

    it('does not emit undefined chunks into the request body stream when uploading a stream', async () => {
      protocol.handle('cors', async (request) => {
        expect(request.body).toBeInstanceOf(webStream.ReadableStream);
        for await (const value of request.body as webStream.ReadableStream<Uint8Array>) {
          expect(value).not.toBeUndefined();
        }
        return new Response(undefined, { status: 200 });
      });
      defer(() => {
        protocol.unhandle('cors');
      });

      await contents.loadFile(path.resolve(fixturesPath, 'pages', 'base-page.html'));
      contents.on('console-message', (e) => console.log(e.message));
      const ok = await contents.executeJavaScript(`(async () => {
        function wait(milliseconds) {
          return new Promise((resolve) => setTimeout(resolve, milliseconds));
        }

        const stream = new ReadableStream({
          async start(controller) {
            await wait(4);
            controller.enqueue('This ');
            await wait(4);
            controller.enqueue('is ');
            await wait(4);
            controller.enqueue('a ');
            await wait(4);
            controller.enqueue('slow ');
            await wait(4);
            controller.enqueue('request.');
            controller.close();
          }
        }).pipeThrough(new TextEncoderStream());
        return (await fetch('cors://url.invalid', { method: 'POST', body: stream, duplex: 'half' })).ok;
      })()`);
      expect(ok).toBe(true);
    });

    it('does not emit undefined chunks into the request body stream when uploading a file', async () => {
      protocol.handle('cors', async (request) => {
        expect(request.body).toBeInstanceOf(webStream.ReadableStream);
        for await (const value of request.body as webStream.ReadableStream<Uint8Array>) {
          expect(value).not.toBeUndefined();
        }
        return new Response(undefined, { status: 200 });
      });
      defer(() => {
        protocol.unhandle('cors');
      });

      await contents.loadFile(path.resolve(fixturesPath, 'pages', 'file-input.html'));
      const { debugger: debug } = contents;
      debug.attach();
      try {
        const {
          root: { nodeId }
        } = await debug.sendCommand('DOM.getDocument');
        const { nodeId: inputNodeId } = await debug.sendCommand('DOM.querySelector', { nodeId, selector: 'input' });
        await debug.sendCommand('DOM.setFileInputFiles', {
          files: [path.join(fixturesPath, 'cat-spin.mp4')],
          nodeId: inputNodeId
        });
        const ok = await contents.executeJavaScript(`(async () => {
          const formData = new FormData();
          formData.append("data", document.getElementById("file").files[0]);
          return (await fetch('cors://url.invalid', { method: 'POST', body: formData })).ok;
        })()`);
        expect(ok).toBe(true);
      } finally {
        debug.detach();
      }
    });

    it('filters an illegal "origin: null" header', async () => {
      protocol.handle('http', (req) => {
        expect(new Headers(req.headers).get('origin')).not.toBe('null');
        return new Response();
      });
      defer(() => {
        protocol.unhandle('http');
      });

      const filePath = path.join(fixturesPath, 'pages', 'form-with-data.html');
      await contents.loadFile(filePath);

      const loadPromise = new Promise<void>((resolve, reject) => {
        contents.once('did-finish-load', resolve);
        contents.once('did-fail-load', (_, errorCode, errorDescription) =>
          reject(new Error(`did-fail-load: ${errorCode} ${errorDescription}. See AssertionError for details.`))
        );
      });
      await contents.executeJavaScript(`
        const form = document.querySelector('form');
        form.action = 'http://cors.invalid';
        form.method = 'POST';
        form.submit();
      `);
      await loadPromise;
    });

    it('does forward Blob chunks', async () => {
      // we register the protocol on a separate session to validate the assumption
      // that `getBlobData()` indeed returns the blob data from a global variable
      const s = session.fromPartition('protocol-handle-forwards-blob-chunks');

      s.protocol.handle('cors', async (request) => {
        expect(request.body).toBeInstanceOf(webStream.ReadableStream);
        return new Response(
          `hello to ${await streamConsumers.text(request.body as webStream.ReadableStream<Uint8Array>)}`,
          { status: 200 }
        );
      });
      defer(() => {
        s.protocol.unhandle('cors');
      });

      const w = new BrowserWindow({ show: false, webPreferences: { session: s } });
      await w.webContents.loadFile(path.resolve(fixturesPath, 'pages', 'base-page.html'));
      const response = await w.webContents.executeJavaScript(`(async () => {
        const body = new Blob(["it's-a ", 'me! ', 'Mario!'], { type: 'text/plain' });
        return await (await fetch('cors://url.invalid', { method: 'POST', body })).text();
      })()`);
      expect(response).toContain("hello to it's-a me! Mario!");
    });

    // A throughput comparison:
    // run it serially so that other spec files' Electron processes don't skew one side of the ratio.
    it('is fast', { tags: ['serial'] }, async () => {
      // 128 MB payload.
      const chunk = new Uint8Array(128 * 1024 * 1024);
      await contents.loadURL('about:blank');

      const server = http.createServer((req, res) => {
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('cache-control', 'no-store');
        res.setHeader('content-type', 'application/octet-stream');
        res.end(chunk);
      });
      defer(() => server.close());
      const { url } = await listen(server);

      let handlerCalls = 0;
      const fetchPayload = async (intercepted = false) => {
        const callsBefore = handlerCalls;
        const { elapsed, length } = await contents.executeJavaScript(`
          (async () => {
            const begin = performance.now();
            const response = await fetch(${JSON.stringify(url)});
            const reader = response.body.getReader();
            let length = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) return { elapsed: performance.now() - begin, length };
              length += value.byteLength;
            }
          })()
        `);
        expect(length).toBe(chunk.byteLength);
        expect(handlerCalls - callsBefore, intercepted ? 'intercepted fetch' : 'direct fetch').toBe(
          intercepted ? 1 : 0
        );
        return elapsed;
      };

      // `relayed` returns net.fetch's Response untouched, which protocol.handle
      // relays natively; `piped` re-wraps the body so every chunk is pumped
      // through JS, the path relaying replaced.
      type Path = 'direct' | 'relayed' | 'piped';
      const measure = async (path: Path) => {
        if (path === 'direct') return fetchPayload();
        protocol.handle('http', async (req) => {
          handlerCalls++;
          const response = await net.fetch(req, { bypassCustomProtocolHandlers: true });
          return path === 'relayed' ? response : new Response(response.body, response);
        });
        try {
          return await fetchPayload(true);
        } finally {
          protocol.unhandle('http');
        }
      };

      // Warm every path.
      for (const path of ['direct', 'relayed', 'piped'] as const) await measure(path);

      // Run every order of the three paths once so drift and per-position
      // effects hit each path equally, then compare medians of per-round ratios.
      const orders: Path[][] = [
        ['direct', 'relayed', 'piped'],
        ['relayed', 'piped', 'direct'],
        ['piped', 'direct', 'relayed'],
        ['direct', 'piped', 'relayed'],
        ['piped', 'relayed', 'direct'],
        ['relayed', 'direct', 'piped']
      ];
      const samples: Record<Path, number>[] = [];
      for (const order of orders) {
        const sample = {} as Record<Path, number>;
        for (const path of order) sample[path] = await measure(path);
        samples.push(sample);
      }
      const median = (values: number[]) => {
        const sorted = [...values].sort((a, b) => a - b);
        return (sorted[2] + sorted[3]) / 2;
      };
      const relayedVsDirect = median(samples.map((s) => s.relayed / s.direct));
      const relayedVsPiped = median(samples.map((s) => s.relayed / s.piped));
      const details = `timings: ${JSON.stringify({ relayedVsDirect, relayedVsPiped, samples })}`;
      // Interception adds another response body pipeline. Its cost relative to
      // a direct fetch depends on the machine: about 1.4-1.8x on Linux, but
      // 3.0-3.9x on Windows CI runners, so this only catches gross regressions.
      expect(relayedVsDirect, details).toBeLessThan(5);
      // Relaying should beat pumping the body through JS on the same machine
      // (about 0.5x on Linux). Only Linux has been measured so far.
      if (process.platform === 'linux') {
        expect(relayedVsPiped, details).toBeLessThan(0.8);
      }
    });
  });
});
