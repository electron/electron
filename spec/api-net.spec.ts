import {
  app,
  net,
  protocol,
  session,
  type ClientRequest,
  type ClientRequestConstructorOptions,
  utilityProcess
} from 'electron/main';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as http2 from 'node:http2';
import * as https from 'node:https';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { emittedUntil } from './lib/events-helpers.ts';
import {
  collectStreamBody,
  collectStreamBodyBuffer,
  getResponse,
  kOneKiloByte,
  kOneMegaByte,
  randomBuffer,
  randomString,
  respondNTimes,
  respondOnce
} from './lib/net-helpers.ts';
import {
  listen,
  defer,
  deferKillUtilityProcess,
  ifdescribe,
  isTestingBindingAvailable,
  waitUntil
} from './lib/spec-helpers.ts';
import { runInUtilityProcess, waitForUtilityResult } from './lib/utility-process-helpers.ts';

const fixturesPath = path.resolve(import.meta.dirname, 'fixtures');

async function itUtility(name: string, fn?: Function, args?: { [key: string]: any }) {
  it(`${name} in utility process`, () => runInUtilityProcess(fn, args));
}

// oxlint-disable-next-line @typescript-eslint/no-unused-vars
function itIgnoringArgs(name: string, fn?: () => unknown, args?: { [key: string]: any }) {
  if (fn) it(name, fn);
  else it.todo(name);
}

describe('net module', () => {
  beforeEach(() => {
    respondNTimes.routeFailure = false;
  });
  afterEach((ctx) => {
    if (respondNTimes.routeFailure && ctx.task.result?.state !== 'fail') {
      throw new Error(
        'Failing this test due an unhandled error in the respondOnce route handler, check the logs above for the actual error'
      );
    }
  });

  let http2URL: string;

  const certPath = path.join(fixturesPath, 'certificates');
  const h2server = http2.createSecureServer(
    {
      key: fs.readFileSync(path.join(certPath, 'server.key')),
      cert: fs.readFileSync(path.join(certPath, 'server.pem'))
    },
    async (req, res) => {
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        res.end(Buffer.concat(chunks).toString('utf8'));
      } else if (req.method === 'GET' && req.headers[':path'] === '/get') {
        res.end(
          JSON.stringify({
            headers: req.headers
          })
        );
      } else {
        res.end('<html></html>');
      }
    }
  );

  beforeAll(async () => {
    http2URL = (await listen(h2server)).url + '/';
  });

  afterAll(() => {
    h2server.close();
  });

  describe('utility process result helper', () => {
    it('sees an exit that is emitted right after the result', async () => {
      const child = new EventEmitter();
      const result = waitForUtilityResult(child);
      child.emit('message', { ok: true });
      child.emit('exit', 0);
      expect(await result).toEqual({ data: { ok: true }, code: 0 });
    });

    it('acknowledges the result so that the child can exit', async () => {
      const child = new EventEmitter() as EventEmitter & { postMessage(message: unknown): void };
      child.postMessage = () => child.emit('exit', 0);
      const result = waitForUtilityResult(child);
      child.emit('message', { ok: true });
      expect(await result).toEqual({ data: { ok: true }, code: 0 });
    });

    it('fails without waiting for the timeout when the child exits before posting a result', async () => {
      const child = new EventEmitter();
      const result = waitForUtilityResult(child);
      child.emit('exit', 1);
      await expect(result).rejects.toThrow('utility process exited (1) before posting a result');
    });
  });

  for (const test of [itIgnoringArgs, itUtility]) {
    describe('HTTP basics', () => {
      test('should be able to issue a basic GET request', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.method).toBe('GET');
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should be able to issue a basic POST request', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.method).toBe('POST');
          response.end();
        });
        const urlRequest = net.request({
          method: 'POST',
          url: serverUrl
        });
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should fetch correct data in a GET request', async () => {
        const expectedBodyData = 'Hello World!';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.method).toBe('GET');
          response.end(expectedBodyData);
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        const body = await collectStreamBody(response);
        expect(body).toBe(expectedBodyData);
      });

      test('should post the correct data in a POST request', async () => {
        const bodyData = 'Hello World!';
        let postedBodyData: string = '';
        const serverUrl = await respondOnce.toSingleURL(async (request, response) => {
          postedBodyData = await collectStreamBody(request);
          response.end();
        });
        const urlRequest = net.request({
          method: 'POST',
          url: serverUrl
        });
        urlRequest.write(bodyData);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(postedBodyData).toBe(bodyData);
      });

      test('should preserve a buffered body after the write callback', async () => {
        const bodyData = Buffer.from('Hello World!');
        let postedBodyData: string = '';
        const serverUrl = await respondOnce.toSingleURL(async (request, response) => {
          postedBodyData = await collectStreamBody(request);
          response.end();
        });
        const urlRequest = net.request({
          method: 'POST',
          url: serverUrl
        });
        await new Promise<void>((resolve, reject) => {
          urlRequest.write(bodyData, undefined, (error?: Error | null) => (error ? reject(error) : resolve()));
        });
        bodyData.fill(0);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(postedBodyData).toBe('Hello World!');
      });

      test('a 307 redirected POST request preserves the body', async () => {
        const bodyData = 'Hello World!';
        let postedBodyData: string = '';
        let methodAfterRedirect: string | undefined;
        const serverUrl = await respondNTimes.toRoutes(
          {
            '/redirect': (req, res) => {
              res.statusCode = 307;
              res.setHeader('location', serverUrl);
              return res.end();
            },
            '/': async (req, res) => {
              methodAfterRedirect = req.method;
              postedBodyData = await collectStreamBody(req);
              res.end();
            }
          },
          2
        );
        const urlRequest = net.request({
          method: 'POST',
          url: serverUrl + '/redirect'
        });
        urlRequest.write(bodyData);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
        expect(methodAfterRedirect).toBe('POST');
        expect(postedBodyData).toBe(bodyData);
      });

      test('a 302 redirected POST request DOES NOT preserve the body', async () => {
        const bodyData = 'Hello World!';
        let postedBodyData: string = '';
        let methodAfterRedirect: string | undefined;
        const serverUrl = await respondNTimes.toRoutes(
          {
            '/redirect': (req, res) => {
              res.statusCode = 302;
              res.setHeader('location', serverUrl);
              return res.end();
            },
            '/': async (req, res) => {
              methodAfterRedirect = req.method;
              postedBodyData = await collectStreamBody(req);
              res.end();
            }
          },
          2
        );
        const urlRequest = net.request({
          method: 'POST',
          url: serverUrl + '/redirect'
        });
        urlRequest.write(bodyData);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
        expect(methodAfterRedirect).toBe('GET');
        expect(postedBodyData).toBe('');
      });

      test('should support chunked encoding', async () => {
        let receivedRequest: http.IncomingMessage = null as any;
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.chunkedEncoding = true;
          receivedRequest = request;
          request.on('data', (chunk: Buffer) => {
            response.write(chunk);
          });
          request.on('end', (chunk: Buffer) => {
            response.end(chunk);
          });
        });
        const urlRequest = net.request({
          method: 'POST',
          url: serverUrl
        });

        let chunkIndex = 0;
        const chunkCount = 100;
        let sent = Buffer.alloc(0);

        urlRequest.chunkedEncoding = true;
        while (chunkIndex < chunkCount) {
          chunkIndex += 1;
          const chunk = randomBuffer(kOneKiloByte);
          sent = Buffer.concat([sent, chunk]);
          urlRequest.write(chunk);
        }

        const response = await getResponse(urlRequest);
        expect(receivedRequest.method).toBe('POST');
        expect(receivedRequest.headers['transfer-encoding']).toBe('chunked');
        expect(receivedRequest.headers['content-length']).toBe(undefined);
        expect(response.statusCode).toBe(200);
        const received = await collectStreamBodyBuffer(response);
        expect(sent.equals(received)).toBe(true);
        expect(chunkIndex).toBe(chunkCount);
      });

      for (const extraOptions of [
        {},
        { credentials: 'include' },
        { useSessionCookies: false, credentials: 'include' }
      ] as ClientRequestConstructorOptions[]) {
        describe(`authentication when ${JSON.stringify(extraOptions)}`, () => {
          test(
            'should emit the login event when 401',
            async () => {
              const [user, pass] = ['user', 'pass'];
              const serverUrl = await respondOnce.toSingleURL((request, response) => {
                if (!request.headers.authorization) {
                  return response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Foo"' }).end();
                }
                response.writeHead(200).end('ok');
              });
              let loginAuthInfo: Electron.AuthInfo;
              const request = net.request({ method: 'GET', url: serverUrl, ...extraOptions });
              request.on('login', (authInfo, cb) => {
                loginAuthInfo = authInfo;
                cb(user, pass);
              });
              const response = await getResponse(request);
              expect(response.statusCode).toBe(200);
              expect(loginAuthInfo!.realm).toBe('Foo');
              expect(loginAuthInfo!.scheme).toBe('basic');
            },
            { extraOptions }
          );

          test(
            'should receive 401 response when cancelling authentication',
            async () => {
              const serverUrl = await respondOnce.toSingleURL((request, response) => {
                if (!request.headers.authorization) {
                  response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Foo"' });
                  response.end('unauthenticated');
                } else {
                  response.writeHead(200).end('ok');
                }
              });
              const request = net.request({ method: 'GET', url: serverUrl, ...extraOptions });
              request.on('login', (authInfo, cb) => {
                cb();
              });
              const response = await getResponse(request);
              const body = await collectStreamBody(response);
              expect(response.statusCode).toBe(401);
              expect(body).toBe('unauthenticated');
            },
            { extraOptions }
          );

          test(
            'should upload body when 401',
            async () => {
              const [user, pass] = ['user', 'pass'];
              const serverUrl = await respondOnce.toSingleURL((request, response) => {
                if (!request.headers.authorization) {
                  return response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Foo"' }).end();
                }
                response.writeHead(200);
                request.on('data', (chunk) => response.write(chunk));
                request.on('end', () => response.end());
              });
              const requestData = randomString(kOneKiloByte);
              const request = net.request({ method: 'GET', url: serverUrl, ...extraOptions });
              request.on('login', (authInfo, cb) => {
                cb(user, pass);
              });
              request.write(requestData);
              const response = await getResponse(request);
              const responseData = await collectStreamBody(response);
              expect(responseData).toBe(requestData);
            },
            { extraOptions }
          );
        });
      }

      describe('authentication when {"credentials":"omit"}', () => {
        test('should not emit the login event when 401', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            if (!request.headers.authorization) {
              return response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Foo"' }).end();
            }
            response.writeHead(200).end('ok');
          });
          const request = net.request({ method: 'GET', url: serverUrl, credentials: 'omit' });
          let loginEventEmitted = false;
          request.on('login', (authInfo, cb) => {
            loginEventEmitted = true;
            cb();
          });
          const response = await getResponse(request);
          expect(loginEventEmitted, 'unexpected login event').toBe(false);
          expect(response.statusCode).toBe(401);
          expect(response.headers['www-authenticate']).toBe('Basic realm="Foo"');
        });
      });
    });

    describe('ClientRequest API', () => {
      test('request/response objects should emit expected events', async () => {
        const bodyData = randomString(kOneKiloByte);
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.end(bodyData);
        });

        const urlRequest = net.request(serverUrl);
        // request close event
        const closePromise = once(urlRequest, 'close');
        // request finish event
        const finishPromise = once(urlRequest, 'close');
        // request "response" event
        const response = await getResponse(urlRequest);
        let responseError: Error | undefined;
        response.on('error', (error: Error) => {
          responseError = error;
        });
        const statusCode = response.statusCode;
        expect(statusCode).toBe(200);
        // response data event
        // respond end event
        const body = await collectStreamBody(response);
        expect(body).toBe(bodyData);
        let requestError: Error | undefined;
        urlRequest.on('error', (error) => {
          requestError = error;
        });
        await Promise.all([closePromise, finishPromise]);
        expect(responseError).toBeUndefined();
        expect(requestError).toBeUndefined();
      });

      test('request/response objects should emit error events when the connection is lost mid-body', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.writeHead(200, { 'Content-Length': kOneKiloByte * 2 });
          // Only send half of the promised body, then drop the connection.
          response.write(randomString(kOneKiloByte), () => request.socket.destroy());
        });

        const urlRequest = net.request(serverUrl);
        const requestErrorPromise = once(urlRequest, 'error');
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        const responseErrorPromise = once(response, 'error');
        // The body is only read (and the dropped connection noticed) while it is being consumed.
        response.on('data', () => {});
        const [responseError] = await responseErrorPromise;
        const [requestError] = await requestErrorPromise;
        expect(responseError).toBeInstanceOf(Error);
        expect(responseError.message).toMatch(/^net::ERR_/);
        expect(requestError).toBeInstanceOf(Error);
        expect(requestError.message).toBe(responseError.message);
      });

      test('should be able to set a custom HTTP request header before first write', async () => {
        const customHeaderName = 'Some-Custom-Header-Name';
        const customHeaderValue = 'Some-Customer-Header-Value';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers[customHeaderName.toLowerCase()]).toBe(customHeaderValue);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.setHeader(customHeaderName, customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName.toLowerCase())).toBe(customHeaderValue);
        urlRequest.write('');
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName.toLowerCase())).toBe(customHeaderValue);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should be able to set a non-string object as a header value', async () => {
        const customHeaderName = 'Some-Integer-Value';
        const customHeaderValue = 900;
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers[customHeaderName.toLowerCase()]).toBe(customHeaderValue.toString());
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });

        const urlRequest = net.request(serverUrl);
        urlRequest.setHeader(customHeaderName, customHeaderValue as any);
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName.toLowerCase())).toBe(customHeaderValue);
        urlRequest.write('');
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName.toLowerCase())).toBe(customHeaderValue);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should not change the case of header name', async () => {
        const customHeaderName = 'X-Header-Name';
        const customHeaderValue = 'value';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers[customHeaderName.toLowerCase()]).toBe(customHeaderValue.toString());
          expect(request.rawHeaders.includes(customHeaderName)).toBe(true);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });

        const urlRequest = net.request(serverUrl);
        urlRequest.setHeader(customHeaderName, customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        urlRequest.write('');
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should not be able to set a custom HTTP request header after first write', async () => {
        const customHeaderName = 'Some-Custom-Header-Name';
        const customHeaderValue = 'Some-Customer-Header-Value';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers[customHeaderName.toLowerCase()]).toBe(undefined);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.write('');
        expect(() => {
          urlRequest.setHeader(customHeaderName, customHeaderValue);
        }).toThrow();
        expect(urlRequest.getHeader(customHeaderName)).toBe(undefined);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should be able to remove a custom HTTP request header before first write', async () => {
        const customHeaderName = 'Some-Custom-Header-Name';
        const customHeaderValue = 'Some-Customer-Header-Value';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers[customHeaderName.toLowerCase()]).toBe(undefined);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.setHeader(customHeaderName, customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        urlRequest.removeHeader(customHeaderName);
        expect(urlRequest.getHeader(customHeaderName)).toBe(undefined);
        urlRequest.write('');
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should not be able to remove a custom HTTP request header after first write', async () => {
        const customHeaderName = 'Some-Custom-Header-Name';
        const customHeaderValue = 'Some-Customer-Header-Value';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers[customHeaderName.toLowerCase()]).toBe(customHeaderValue);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.setHeader(customHeaderName, customHeaderValue);
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        urlRequest.write('');
        expect(() => {
          urlRequest.removeHeader(customHeaderName);
        }).toThrow();
        expect(urlRequest.getHeader(customHeaderName)).toBe(customHeaderValue);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should keep the order of headers', async () => {
        const customHeaderNameA = 'X-Header-100';
        const customHeaderNameB = 'X-Header-200';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          const headerNames = Array.from(Object.keys(request.headers));
          const headerAIndex = headerNames.indexOf(customHeaderNameA.toLowerCase());
          const headerBIndex = headerNames.indexOf(customHeaderNameB.toLowerCase());
          expect(headerBIndex).toBeLessThan(headerAIndex);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });

        const urlRequest = net.request(serverUrl);
        urlRequest.setHeader(customHeaderNameB, 'b');
        urlRequest.setHeader(customHeaderNameA, 'a');
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should be able to receive cookies', async () => {
        const cookie = ['cookie1', 'cookie2'];
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader('set-cookie', cookie);
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.headers['set-cookie']).toHaveLength(cookie.length);
        expect(response.headers['set-cookie']).toEqual(expect.arrayContaining(cookie));
      });

      test('should be able to receive content-type', async () => {
        const contentType = 'mime/test; charset=test';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader('content-type', contentType);
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.headers['content-type']).toBe(contentType);
      });

      describe('when {"credentials":"omit"}', () => {
        test('should not send cookies');
        test('should not store cookies');
      });

      test('should set sec-fetch-site to same-origin for request from same origin', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers['sec-fetch-site']).toBe('same-origin');
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl,
          origin: serverUrl
        });
        await collectStreamBody(await getResponse(urlRequest));
      });

      test('should set sec-fetch-site to same-origin for request with the same origin header', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers['sec-fetch-site']).toBe('same-origin');
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl
        });
        urlRequest.setHeader('Origin', serverUrl);
        await collectStreamBody(await getResponse(urlRequest));
      });

      test('should set sec-fetch-site to cross-site for request from other origin', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers['sec-fetch-site']).toBe('cross-site');
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl,
          origin: 'https://not-exists.com'
        });
        await collectStreamBody(await getResponse(urlRequest));
      });

      test('should not send sec-fetch-user header by default', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers).not.toHaveProperty('sec-fetch-user');
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl
        });
        await collectStreamBody(await getResponse(urlRequest));
      });

      test('should set sec-fetch-user to ?1 if requested', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers['sec-fetch-user']).toBe('?1');
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl
        });
        urlRequest.setHeader('sec-fetch-user', '?1');
        await collectStreamBody(await getResponse(urlRequest));
      });

      test('should set sec-fetch-mode to no-cors by default', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers['sec-fetch-mode']).toBe('no-cors');
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl
        });
        await collectStreamBody(await getResponse(urlRequest));
      });

      for (const mode of ['navigate', 'cors', 'no-cors', 'same-origin']) {
        test(
          `should set sec-fetch-mode to ${mode} if requested`,
          async () => {
            const serverUrl = await respondOnce.toSingleURL((request, response) => {
              expect(request.headers['sec-fetch-mode']).toBe(mode);
              response.statusCode = 200;
              response.statusMessage = 'OK';
              response.end();
            });
            const urlRequest = net.request({
              url: serverUrl,
              origin: serverUrl
            });
            urlRequest.setHeader('sec-fetch-mode', mode);
            await collectStreamBody(await getResponse(urlRequest));
          },
          { mode }
        );
      }

      test('should set sec-fetch-dest to empty by default', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers['sec-fetch-dest']).toBe('empty');
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl
        });
        await collectStreamBody(await getResponse(urlRequest));
      });

      for (const dest of [
        'empty',
        'audio',
        'audioworklet',
        'document',
        'embed',
        'fencedframe',
        'font',
        'frame',
        'iframe',
        'image',
        'manifest',
        'object',
        'paintworklet',
        'report',
        'script',
        'serviceworker',
        'style',
        'track',
        'video',
        'worker',
        'xslt'
      ]) {
        test(
          `should set sec-fetch-dest to ${dest} if requested`,
          async () => {
            const serverUrl = await respondOnce.toSingleURL((request, response) => {
              expect(request.headers['sec-fetch-dest']).toBe(dest);
              response.statusCode = 200;
              response.statusMessage = 'OK';
              response.end();
            });
            const urlRequest = net.request({
              url: serverUrl,
              origin: serverUrl
            });
            urlRequest.setHeader('sec-fetch-dest', dest);
            if (['document', 'fencedframe', 'frame', 'iframe'].includes(dest)) {
              urlRequest.setHeader('sec-fetch-mode', 'navigate');
            }
            await collectStreamBody(await getResponse(urlRequest));
          },
          { dest }
        );
      }

      for (const dest of ['document', 'fencedframe', 'frame', 'iframe']) {
        test(
          `should reject sec-fetch-dest ${dest} without sec-fetch-mode navigate`,
          async () => {
            const serverUrl = await respondOnce.toSingleURL((request, response) => {
              response.statusCode = 200;
              response.statusMessage = 'OK';
              response.end();
            });
            const urlRequest = net.request({
              url: serverUrl,
              origin: serverUrl
            });
            urlRequest.setHeader('sec-fetch-dest', dest);
            await expect(getResponse(urlRequest)).rejects.toThrow(
              "sec-fetch-dest of 'document', 'frame', 'iframe' or 'fencedframe' requires sec-fetch-mode 'navigate'"
            );
          },
          { dest }
        );
      }

      test('should be able to abort an HTTP request before first write', async () => {
        let requestReceivedByServer = false;
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          requestReceivedByServer = true;
          response.end();
        });

        const urlRequest = net.request(serverUrl);
        let responseEventEmitted = false;
        urlRequest.on('response', () => {
          responseEventEmitted = true;
        });
        const aborted = once(urlRequest, 'abort');
        urlRequest.abort();
        urlRequest.write('');
        urlRequest.end();
        await aborted;
        expect(requestReceivedByServer, 'Unexpected request event').toBe(false);
        expect(responseEventEmitted, 'Unexpected response event').toBe(false);
      });

      test('it should be able to abort an HTTP request before request end', async () => {
        let requestReceivedByServer = false;
        let urlRequest: ClientRequest | null = null;
        const serverUrl = await respondOnce.toSingleURL(() => {
          requestReceivedByServer = true;
          urlRequest!.abort();
        });
        let requestAbortEventEmitted = false;

        urlRequest = net.request(serverUrl);
        let responseEventEmitted = false;
        urlRequest.on('response', () => {
          responseEventEmitted = true;
        });
        let finishEventEmitted = false;
        urlRequest.on('finish', () => {
          finishEventEmitted = true;
        });
        let unexpectedError: Error | undefined;
        urlRequest.on('error', (error) => {
          unexpectedError = error;
        });
        urlRequest.on('abort', () => {
          requestAbortEventEmitted = true;
        });

        const p = once(urlRequest, 'close');
        urlRequest.chunkedEncoding = true;
        urlRequest.write(randomString(kOneKiloByte));
        await p;
        expect(responseEventEmitted, 'Unexpected response event').toBe(false);
        expect(finishEventEmitted, 'Unexpected finish event').toBe(false);
        expect(unexpectedError, 'Unexpected error event').toBeUndefined();
        expect(requestReceivedByServer).toBe(true);
        expect(requestAbortEventEmitted).toBe(true);
      });

      it('should settle a pending upload stream read in a protocol handler when the request is aborted', async () => {
        // A protocol handler that reads the chunked upload body slowly and
        // never responds; the read it parks must not be left pending forever
        // once the request is torn down.
        let pendingRead: Promise<number> | undefined;
        const reached = new Promise<void>((resolve, reject) => {
          protocol.interceptStreamProtocol('http', (request, callback) => {
            (async () => {
              const streamElement = (request.uploadData || []).find((e: any) => e.type === 'stream');
              if (!streamElement) {
                callback({ statusCode: 400, data: null as any });
                reject(new Error('request had no stream upload element'));
                return;
              }
              const body: any = (streamElement as any).body;
              // Drain the chunk that was already written, then park a read.
              await body.read(new Uint8Array(1024));
              pendingRead = body.read(new Uint8Array(1024));
              resolve();
            })();
          });
        });
        defer(() => protocol.uninterceptProtocol('http'));

        const urlRequest = net.request({ method: 'POST', url: 'http://pending-upload-read' });
        urlRequest.on('error', () => {});
        urlRequest.chunkedEncoding = true;
        urlRequest.write('hello');
        await reached;

        const aborted = once(urlRequest, 'abort');
        urlRequest.abort();
        await aborted;
        await expect(pendingRead).rejects.toThrow('ERR_FAILED');
      });

      it('should preserve the request error when settling a pending upload stream read', async () => {
        let failRequest: (() => void) | undefined;
        let pendingRead: Promise<number> | undefined;
        const reached = new Promise<void>((resolve, reject) => {
          protocol.interceptStreamProtocol('http', (request, callback) => {
            failRequest = () => callback({ error: -2 } as any);
            (async () => {
              const streamElement = (request.uploadData || []).find((e: any) => e.type === 'stream');
              if (!streamElement) {
                callback({ statusCode: 400, data: null as any });
                reject(new Error('request had no stream upload element'));
                return;
              }
              const body: any = (streamElement as any).body;
              await body.read(new Uint8Array(1024));
              pendingRead = body.read(new Uint8Array(1024));
              resolve();
            })().catch(reject);
          });
        });
        defer(() => protocol.uninterceptProtocol('http'));

        const urlRequest = net.request({ method: 'POST', url: 'http://failed-pending-upload-read' });
        urlRequest.on('error', () => {});
        urlRequest.chunkedEncoding = true;
        urlRequest.write('hello');
        await reached;

        const readError = expect(pendingRead).rejects.toThrow('ERR_FAILED');
        failRequest!();
        await readError;
      });

      it('should settle an in-flight upload write when the response completes early', async () => {
        let completeRequest: (() => void) | undefined;
        const reached = new Promise<void>((resolve, reject) => {
          protocol.interceptStreamProtocol('http', (request, callback) => {
            completeRequest = () => callback({ statusCode: 200, data: null as any });
            const streamElement = (request.uploadData || []).find((e: any) => e.type === 'stream');
            if (!streamElement) {
              callback({ statusCode: 400, data: null as any });
              reject(new Error('request had no stream upload element'));
              return;
            }
            const body: any = (streamElement as any).body;
            body.read(new Uint8Array(1)).then(() => resolve(), reject);
          });
        });
        defer(() => protocol.uninterceptProtocol('http'));

        const urlRequest = net.request({ method: 'POST', url: 'http://early-upload-response' });
        urlRequest.on('error', () => {});
        urlRequest.chunkedEncoding = true;
        const responseReceived = once(urlRequest, 'response');
        let writeCallbackCalled = false;
        const writeCompleted = new Promise<Error | undefined>((resolve) => {
          urlRequest.write(Buffer.alloc(4 * kOneMegaByte), 'buffer', (error?: Error | null) => {
            writeCallbackCalled = true;
            resolve(error || undefined);
          });
        });
        await reached;
        expect(writeCallbackCalled).toBe(false);

        completeRequest!();
        const [response] = await responseReceived;
        await collectStreamBody(response);
        const writeError = await writeCompleted;
        expect(writeError).toBeInstanceOf(Error);
        expect(writeError!.message).toContain('ERR_ABORTED');
      });

      it('should settle an in-flight upload write when the request is aborted', async () => {
        const reached = new Promise<void>((resolve, reject) => {
          protocol.interceptStreamProtocol('http', (request, callback) => {
            const streamElement = (request.uploadData || []).find((element: any) => element.type === 'stream');
            if (!streamElement) {
              callback({ statusCode: 400, data: null as any });
              reject(new Error('request had no stream upload element'));
              return;
            }
            const body: any = (streamElement as any).body;
            body.read(new Uint8Array(1)).then(() => resolve(), reject);
          });
        });
        defer(() => protocol.uninterceptProtocol('http'));

        const urlRequest = net.request({ method: 'POST', url: 'http://aborted-upload-write' });
        let unexpectedError: Error | undefined;
        urlRequest.on('error', (error) => {
          unexpectedError = error;
        });
        urlRequest.chunkedEncoding = true;
        let writeCallbackCalled = false;
        const writeCompleted = new Promise<Error | undefined>((resolve) => {
          urlRequest.write(Buffer.alloc(4 * kOneMegaByte), 'buffer', (error?: Error | null) => {
            writeCallbackCalled = true;
            resolve(error || undefined);
          });
        });
        await reached;
        expect(writeCallbackCalled).toBe(false);

        const aborted = once(urlRequest, 'abort');
        urlRequest.abort();
        await aborted;
        // Like Node.js, which settles a write cancelled by abort() with an
        // error (ECANCELED); the request itself emits 'abort', not 'error'.
        const writeError = await writeCompleted;
        expect(writeError).toBeInstanceOf(Error);
        expect(writeError!.message).toContain('ERR_ABORTED');
        expect(unexpectedError, 'Unexpected error event').toBeUndefined();
      });

      test('it should be able to abort an HTTP request after request end and before response', async () => {
        let requestReceivedByServer = false;
        let urlRequest: ClientRequest | null = null;
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          requestReceivedByServer = true;
          urlRequest!.abort();
          process.nextTick(() => {
            response.statusCode = 200;
            response.statusMessage = 'OK';
            response.end();
          });
        });
        let requestFinishEventEmitted = false;

        urlRequest = net.request(serverUrl);
        let responseEventEmitted = false;
        urlRequest.on('response', () => {
          responseEventEmitted = true;
        });
        urlRequest.on('finish', () => {
          requestFinishEventEmitted = true;
        });
        let unexpectedError: Error | undefined;
        urlRequest.on('error', (error) => {
          unexpectedError = error;
        });
        urlRequest.end(randomString(kOneKiloByte));
        await once(urlRequest, 'abort');
        expect(responseEventEmitted, 'Unexpected response event').toBe(false);
        expect(unexpectedError, 'Unexpected error event').toBeUndefined();
        expect(requestFinishEventEmitted).toBe(true);
        expect(requestReceivedByServer).toBe(true);
      });

      test('it should be able to abort an HTTP request after response start', async () => {
        let requestReceivedByServer = false;
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          requestReceivedByServer = true;
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.write(randomString(kOneKiloByte));
        });
        let requestFinishEventEmitted = false;
        let requestResponseEventEmitted = false;
        let responseCloseEventEmitted = false;
        let unexpectedError: Error | undefined;
        let responseStatusCode: number | undefined;
        let responseEndEventEmitted = false;

        const urlRequest = net.request(serverUrl);
        urlRequest.on('response', (response) => {
          requestResponseEventEmitted = true;
          responseStatusCode = response.statusCode;
          response.on('data', () => {});
          response.on('end', () => {
            responseEndEventEmitted = true;
          });
          response.on('error', (error) => {
            unexpectedError = error;
          });
          response.on('close' as any, () => {
            responseCloseEventEmitted = true;
          });
          urlRequest.abort();
        });
        urlRequest.on('finish', () => {
          requestFinishEventEmitted = true;
        });
        urlRequest.on('error', (error) => {
          unexpectedError = error;
        });
        urlRequest.end(randomString(kOneKiloByte));
        await once(urlRequest, 'abort');
        expect(unexpectedError, 'Unexpected error event').toBeUndefined();
        expect(requestFinishEventEmitted, 'request should emit "finish" event').toBe(true);
        expect(requestReceivedByServer, 'request should be received by the server').toBe(true);
        expect(requestResponseEventEmitted, '"response" event should be emitted').toBe(true);
        expect(responseStatusCode).toBe(200);
        expect(responseEndEventEmitted, 'Unexpected end event').toBe(false);
        expect(responseCloseEventEmitted, 'response should emit "close" event').toBe(true);
      });

      test('abort event should be emitted at most once', async () => {
        let requestReceivedByServer = false;
        let urlRequest: ClientRequest | null = null;
        const serverUrl = await respondOnce.toSingleURL(() => {
          requestReceivedByServer = true;
          urlRequest!.abort();
          urlRequest!.abort();
        });
        let requestFinishEventEmitted = false;
        let abortsEmitted = 0;

        urlRequest = net.request(serverUrl);
        let responseEventEmitted = false;
        urlRequest.on('response', () => {
          responseEventEmitted = true;
        });
        urlRequest.on('finish', () => {
          requestFinishEventEmitted = true;
        });
        let unexpectedError: Error | undefined;
        urlRequest.on('error', (error) => {
          unexpectedError = error;
        });
        urlRequest.on('abort', () => {
          abortsEmitted++;
        });
        urlRequest.end(randomString(kOneKiloByte));
        await once(urlRequest, 'abort');
        expect(responseEventEmitted, 'Unexpected response event').toBe(false);
        expect(unexpectedError, 'Unexpected error event').toBeUndefined();
        expect(requestFinishEventEmitted, 'request should emit "finish" event').toBe(true);
        expect(requestReceivedByServer, 'request should be received by server').toBe(true);
        expect(abortsEmitted, 'request should emit exactly 1 "abort" event').toBe(1);
      });

      test('should allow to read response body from non-2xx response', async () => {
        const bodyData = randomString(kOneKiloByte);
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 404;
          response.end(bodyData);
        });

        const urlRequest = net.request(serverUrl);
        const bodyCheckPromise = getResponse(urlRequest)
          .then((r) => {
            expect(r.statusCode).toBe(404);
            return r;
          })
          .then(collectStreamBody)
          .then((receivedBodyData) => {
            expect(receivedBodyData.toString()).toBe(bodyData);
          });
        const eventHandlers = Promise.all([bodyCheckPromise, once(urlRequest, 'close')]);

        urlRequest.end();

        await eventHandlers;
      });

      test('should throw when calling getHeader without a name', () => {
        expect(() => {
          (net.request({ url: 'https://test' }).getHeader as any)();
        }).toThrow(/`name` is required for getHeader\(name\)/);

        expect(() => {
          net.request({ url: 'https://test' }).getHeader(null as any);
        }).toThrow(/`name` is required for getHeader\(name\)/);
      });

      test('should throw when calling removeHeader without a name', () => {
        expect(() => {
          (net.request({ url: 'https://test' }).removeHeader as any)();
        }).toThrow(/`name` is required for removeHeader\(name\)/);

        expect(() => {
          net.request({ url: 'https://test' }).removeHeader(null as any);
        }).toThrow(/`name` is required for removeHeader\(name\)/);
      });

      test('should follow redirect when no redirect handler is provided', async () => {
        const requestUrl = '/302';
        const serverUrl = await respondOnce.toRoutes({
          '/302': (request, response) => {
            response.statusCode = 302;
            response.setHeader('Location', '/200');
            response.end();
          },
          '/200': (request, response) => {
            response.statusCode = 200;
            response.end();
          }
        });
        const urlRequest = net.request({
          url: `${serverUrl}${requestUrl}`
        });
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
      });

      test('should follow redirect chain when no redirect handler is provided', async () => {
        const serverUrl = await respondOnce.toRoutes({
          '/redirectChain': (request, response) => {
            response.statusCode = 302;
            response.setHeader('Location', '/302');
            response.end();
          },
          '/302': (request, response) => {
            response.statusCode = 302;
            response.setHeader('Location', '/200');
            response.end();
          },
          '/200': (request, response) => {
            response.statusCode = 200;
            response.end();
          }
        });
        const urlRequest = net.request({
          url: `${serverUrl}/redirectChain`
        });
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
      });

      test('should not follow redirect when request is canceled in redirect handler', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 302;
          response.setHeader('Location', '/200');
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl
        });
        urlRequest.end();
        urlRequest.on('redirect', () => {
          urlRequest.abort();
        });
        urlRequest.on('error', () => {});
        let responseEventEmitted = false;
        urlRequest.on('response', () => {
          responseEventEmitted = true;
        });
        await once(urlRequest, 'abort');
        expect(responseEventEmitted, 'Unexpected response').toBe(false);
      });

      test('should not follow redirect when mode is error', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 302;
          response.setHeader('Location', '/200');
          response.end();
        });
        const urlRequest = net.request({
          url: serverUrl,
          redirect: 'error'
        });
        urlRequest.end();
        await once(urlRequest, 'error');
      });

      test('should emit an error when redirected from http to file:', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 302;
          response.setHeader('Location', 'file:///');
          response.end();
        });
        const urlRequest = net.request({ url: serverUrl });
        urlRequest.end();
        const [err] = await once(urlRequest, 'error');
        expect(String(err)).toMatch(/ERR_UNSAFE_REDIRECT/);
      });

      test('should follow redirect when handler calls callback', async () => {
        const serverUrl = await respondOnce.toRoutes({
          '/redirectChain': (request, response) => {
            response.statusCode = 302;
            response.setHeader('Location', '/302');
            response.end();
          },
          '/302': (request, response) => {
            response.statusCode = 302;
            response.setHeader('Location', '/200');
            response.end();
          },
          '/200': (request, response) => {
            response.statusCode = 200;
            response.end();
          }
        });
        const urlRequest = net.request({ url: `${serverUrl}/redirectChain`, redirect: 'manual' });
        const redirects: string[] = [];
        urlRequest.on('redirect', (status, method, url) => {
          redirects.push(url);
          urlRequest.followRedirect();
        });
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(redirects).toEqual([`${serverUrl}/302`, `${serverUrl}/200`]);
      });

      test('should be able to create a request with options', async () => {
        const customHeaderName = 'Some-Custom-Header-Name';
        const customHeaderValue = 'Some-Customer-Header-Value';
        const serverUrlUnparsed = await respondOnce.toURL('/', (request, response) => {
          expect(request.method).toBe('GET');
          expect(request.headers[customHeaderName.toLowerCase()]).toBe(customHeaderValue);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const serverUrl = new URL(serverUrlUnparsed);
        const urlRequest = net.request({
          port: serverUrl.port ? parseInt(serverUrl.port, 10) : undefined,
          hostname: '127.0.0.1',
          headers: { [customHeaderName]: customHeaderValue }
        });
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should be able to pipe a readable stream into a net request', async () => {
        const bodyData = randomString(kOneMegaByte);
        let netRequestReceived = false;
        let netRequestEnded = false;
        let receivedBodyData = '';

        const [nodeServerUrl, netServerUrl] = await Promise.all([
          respondOnce.toSingleURL((request, response) => response.end(bodyData)),
          respondOnce.toSingleURL((request, response) => {
            netRequestReceived = true;
            request.on('data', (chunk) => {
              receivedBodyData += chunk.toString();
            });
            request.on('end', (chunk: Buffer | undefined) => {
              netRequestEnded = true;
              if (chunk) {
                receivedBodyData += chunk.toString();
              }
              response.end();
            });
          })
        ]);
        const nodeRequest = http.request(nodeServerUrl);
        const nodeResponse = (await getResponse(nodeRequest as any)) as any as http.ServerResponse;
        const netRequest = net.request(netServerUrl);
        const responsePromise = once(netRequest, 'response');
        // TODO(@MarshallOfSound) - FIXME with #22730
        nodeResponse.pipe(netRequest as any);
        const [netResponse] = await responsePromise;
        expect(netResponse.statusCode).toBe(200);
        await collectStreamBody(netResponse);
        expect(netRequestReceived, 'net request received').toBe(true);
        expect(netRequestEnded, 'net request ended').toBe(true);
        expect(receivedBodyData).toBe(bodyData);
      });

      test('should report upload progress', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.end();
        });
        const netRequest = net.request({ url: serverUrl, method: 'POST' });
        expect(netRequest.getUploadProgress()).toHaveProperty('active', false);
        netRequest.end(Buffer.from('hello'));
        const [position, total] = await once(netRequest, 'upload-progress');
        expect(netRequest.getUploadProgress()).toEqual({ active: true, started: true, current: position, total });
      });

      test('should emit error event on server socket destroy', async () => {
        const serverUrl = await respondOnce.toSingleURL((request) => {
          request.socket.destroy();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.end();
        const [error] = await once(urlRequest, 'error');
        expect(error.message).toBe('net::ERR_EMPTY_RESPONSE');
      });

      test('should emit error event on server request destroy', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          request.destroy();
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.end(randomBuffer(kOneMegaByte));
        const [error] = await once(urlRequest, 'error');
        expect(['net::ERR_FAILED', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_ABORTED']).toContain(
          error.message
        );
      });

      test('should not emit any event after close', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.end();
        });

        const urlRequest = net.request(serverUrl);
        urlRequest.end();

        await once(urlRequest, 'close');
        await new Promise((resolve, reject) => {
          for (const evName of ['finish', 'abort', 'close', 'error']) {
            urlRequest.on(evName as any, () => {
              reject(new Error(`Unexpected ${evName} event`));
            });
          }
          setTimeout(50).then(resolve);
        });
      });

      test('should remove the referer header when no referrer url specified', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers.referer).toBe(undefined);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.end();

        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });

      test('should set the referer header when a referrer url specified', async () => {
        const referrerURL = 'https://www.electronjs.org/';
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          expect(request.headers.referer).toBe(referrerURL);
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.end();
        });
        // The referrerPolicy must be unsafe-url because the referrer's origin
        // doesn't match the loaded page. With the default referrer policy
        // (strict-origin-when-cross-origin), the request will be canceled by the
        // network service when the referrer header is invalid.
        // See:
        // - https://source.chromium.org/chromium/chromium/src/+/main:net/url_request/url_request.cc;l=682-683;drc=ae587fa7cd2e5cc308ce69353ee9ce86437e5d41
        // - https://source.chromium.org/chromium/chromium/src/+/main:services/network/public/mojom/network_context.mojom;l=316-318;drc=ae5c7fcf09509843c1145f544cce3a61874b9698
        // - https://w3c.github.io/webappsec-referrer-policy/#determine-requests-referrer
        const urlRequest = net.request({ url: serverUrl, referrerPolicy: 'unsafe-url' });
        urlRequest.setHeader('referer', referrerURL);
        urlRequest.end();

        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        await collectStreamBody(response);
      });
    });

    describe('IncomingMessage API', () => {
      test('response object should implement the IncomingMessage API', async () => {
        const customHeaderName = 'Some-Custom-Header-Name';
        const customHeaderValue = 'Some-Customer-Header-Value';

        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader(customHeaderName, customHeaderValue);
          response.end();
        });

        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);

        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const headers = response.headers;
        expect(headers).toBeTypeOf('object');
        const headerValue = headers[customHeaderName.toLowerCase()];
        expect(headerValue).toBe(customHeaderValue);

        const rawHeaders = response.rawHeaders;
        expect(rawHeaders).toBeInstanceOf(Array);
        expect(rawHeaders[0]).toBe(customHeaderName);
        expect(rawHeaders[1]).toBe(customHeaderValue);

        const httpVersion = response.httpVersion;
        expect(httpVersion).toBeTypeOf('string');
        expect(httpVersion.length).toBeGreaterThanOrEqual(1);

        const httpVersionMajor = response.httpVersionMajor;
        expect(httpVersionMajor).toBeTypeOf('number');
        expect(httpVersionMajor).toBeGreaterThanOrEqual(1);

        const httpVersionMinor = response.httpVersionMinor;
        expect(httpVersionMinor).toBeTypeOf('number');
        expect(httpVersionMinor).toBeGreaterThanOrEqual(0);

        await collectStreamBody(response);
      });

      test('should discard duplicate headers', async () => {
        const includedHeader = 'max-forwards';
        const discardableHeader = 'Max-Forwards';

        const includedHeaderValue = 'max-fwds-val';
        const discardableHeaderValue = 'max-fwds-val-two';

        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader(discardableHeader, discardableHeaderValue);
          response.setHeader(includedHeader, includedHeaderValue);
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const headers = response.headers;
        expect(headers).toBeTypeOf('object');

        expect(headers).toHaveProperty([includedHeader]);
        expect(headers).not.toHaveProperty([discardableHeader]);
        expect(headers[includedHeader]).toBe(includedHeaderValue);

        await collectStreamBody(response);
      });

      test('should join repeated non-discardable header values with ,', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader('referrer-policy', ['first-text', 'second-text']);
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const headers = response.headers;
        expect(headers).toBeTypeOf('object');
        expect(headers).toHaveProperty('referrer-policy');
        expect(headers['referrer-policy']).toBe('first-text, second-text');

        await collectStreamBody(response);
      });

      test('should not join repeated discardable header values with ,', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader('last-modified', ['yesterday', 'today']);
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const headers = response.headers;
        expect(headers).toBeTypeOf('object');
        expect(headers).toHaveProperty('last-modified');
        expect(headers['last-modified']).toBe('yesterday');

        await collectStreamBody(response);
      });

      test('should make set-cookie header an array even if single value', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader('set-cookie', 'chocolate-chip');
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const headers = response.headers;
        expect(headers).toBeTypeOf('object');
        expect(headers).toHaveProperty('set-cookie');
        expect(headers['set-cookie']).toBeInstanceOf(Array);
        expect(headers['set-cookie'][0]).toBe('chocolate-chip');

        await collectStreamBody(response);
      });

      test('should keep set-cookie header an array when an array', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader('set-cookie', ['chocolate-chip', 'oatmeal']);
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const headers = response.headers;
        expect(headers).toBeTypeOf('object');
        expect(headers).toHaveProperty('set-cookie');
        expect(headers['set-cookie']).toBeInstanceOf(Array);
        expect(headers['set-cookie'][0]).toBe('chocolate-chip');
        expect(headers['set-cookie'][1]).toBe('oatmeal');

        await collectStreamBody(response);
      });

      test('should lowercase header keys', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          response.setHeader('HEADER-KEY', ['header-value']);
          response.setHeader('SeT-CookiE', ['chocolate-chip', 'oatmeal']);
          response.setHeader('rEFERREr-pOLICy', ['first-text', 'second-text']);
          response.setHeader('LAST-modified', 'yesterday');

          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const headers = response.headers;
        expect(headers).toBeTypeOf('object');

        expect(headers).toHaveProperty('header-key');
        expect(headers).toHaveProperty('set-cookie');
        expect(headers).toHaveProperty('referrer-policy');
        expect(headers).toHaveProperty('last-modified');

        await collectStreamBody(response);
      });

      test('should return correct raw headers', async () => {
        const customHeaders: [string, string | string[]][] = [
          ['HEADER-KEY-ONE', 'header-value-one'],
          ['set-cookie', 'chocolate-chip'],
          ['header-key-two', 'header-value-two'],
          ['referrer-policy', ['first-text', 'second-text']],
          ['HEADER-KEY-THREE', 'header-value-three'],
          ['last-modified', ['first-text', 'second-text']],
          ['header-key-four', 'header-value-four']
        ];

        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.statusCode = 200;
          response.statusMessage = 'OK';
          for (const headerTuple of customHeaders) {
            response.setHeader(headerTuple[0], headerTuple[1]);
          }
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        expect(response.statusCode).toBe(200);
        expect(response.statusMessage).toBe('OK');

        const rawHeaders = response.rawHeaders;
        expect(rawHeaders).toBeInstanceOf(Array);

        let rawHeadersIdx = 0;
        for (const headerTuple of customHeaders) {
          const headerKey = headerTuple[0];
          const headerValues = Array.isArray(headerTuple[1]) ? headerTuple[1] : [headerTuple[1]];
          for (const headerValue of headerValues) {
            expect(rawHeaders[rawHeadersIdx]).toBe(headerKey);
            expect(rawHeaders[rawHeadersIdx + 1]).toBe(headerValue);
            rawHeadersIdx += 2;
          }
        }

        await collectStreamBody(response);
      });

      test('should be able to pipe a net response into a writable stream', async () => {
        const bodyData = randomString(kOneKiloByte);
        let nodeRequestProcessed = false;
        const [netServerUrl, nodeServerUrl] = await Promise.all([
          respondOnce.toSingleURL((request, response) => response.end(bodyData)),
          respondOnce.toSingleURL(async (request, response) => {
            const receivedBodyData = await collectStreamBody(request);
            expect(receivedBodyData).toBe(bodyData);
            nodeRequestProcessed = true;
            response.end();
          })
        ]);
        const netRequest = net.request(netServerUrl);
        const netResponse = await getResponse(netRequest);
        const serverUrl = new URL(nodeServerUrl);
        const nodeOptions = {
          method: 'POST',
          path: serverUrl.pathname,
          port: serverUrl.port
        };
        const nodeRequest = http.request(nodeOptions);
        const nodeResponsePromise = once(nodeRequest, 'response');
        // TODO(@MarshallOfSound) - FIXME with #22730
        (netResponse as any).pipe(nodeRequest);
        const [nodeResponse] = await nodeResponsePromise;
        netRequest.end();
        await collectStreamBody(nodeResponse);
        expect(nodeRequestProcessed).toBe(true);
      });

      test('should correctly throttle an incoming stream', async () => {
        let numChunksSent = 0;
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          const data = randomString(kOneMegaByte);
          const write = () => {
            let ok = true;
            do {
              numChunksSent++;
              if (numChunksSent > 30) return;
              ok = response.write(data);
            } while (ok);
            response.once('drain', write);
          };
          write();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.on('response', () => {});
        urlRequest.end();
        await setTimeout(2000);
        // TODO(nornagon): I think this ought to max out at 20, but in practice
        // it seems to exceed that sometimes. This is at 25 to avoid test flakes,
        // but we should investigate if there's actually something broken here and
        // if so fix it and reset this to max at 20, and if not then delete this
        // comment.
        expect(numChunksSent).toBeLessThanOrEqual(25);
      });
    });

    describe('net.isOnline', () => {
      test('getter returns boolean', () => {
        expect(net.isOnline()).toBeTypeOf('boolean');
      });

      test('property returns boolean', () => {
        expect(net.online).toBeTypeOf('boolean');
      });
    });

    describe('Stability and performance', () => {
      test('should free unreferenced, never-started request objects without crash', async () => {
        net.request('https://test');
        await new Promise<void>((resolve) => {
          process.nextTick(() => {
            const v8Util = process._linkedBinding('electron_common_v8_util');
            v8Util.requestGarbageCollectionForTesting();
            resolve();
          });
        });
      });

      test('should collect on-going requests without crash', async () => {
        let finishResponse: (() => void) | null = null;
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.write(randomString(kOneKiloByte));
          finishResponse = () => {
            response.write(randomString(kOneKiloByte));
            response.end();
          };
        });
        const urlRequest = net.request(serverUrl);
        const response = await getResponse(urlRequest);
        process.nextTick(() => {
          // Trigger a garbage collection.
          const v8Util = process._linkedBinding('electron_common_v8_util');
          v8Util.requestGarbageCollectionForTesting();
          finishResponse!();
        });
        await collectStreamBody(response);
      });

      test('should collect unreferenced, ended requests without crash', async () => {
        const serverUrl = await respondOnce.toSingleURL((request, response) => {
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        process.nextTick(() => {
          const v8Util = process._linkedBinding('electron_common_v8_util');
          v8Util.requestGarbageCollectionForTesting();
        });
        const response = await getResponse(urlRequest);
        await collectStreamBody(response);
      });

      test('should finish sending data when urlRequest is unreferenced', async () => {
        const serverUrl = await respondOnce.toSingleURL(async (request, response) => {
          const received = await collectStreamBodyBuffer(request);
          expect(received.length).toBe(kOneMegaByte);
          response.end();
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.on('close', () => {
          process.nextTick(() => {
            const v8Util = process._linkedBinding('electron_common_v8_util');
            v8Util.requestGarbageCollectionForTesting();
          });
        });
        urlRequest.write(randomBuffer(kOneMegaByte));
        const response = await getResponse(urlRequest);
        await collectStreamBody(response);
      });

      test('should finish sending data when urlRequest is unreferenced for chunked encoding', async () => {
        const serverUrl = await respondOnce.toSingleURL(async (request, response) => {
          const received = await collectStreamBodyBuffer(request);
          response.end();
          expect(received.length).toBe(kOneMegaByte);
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.chunkedEncoding = true;
        urlRequest.write(randomBuffer(kOneMegaByte));
        const response = await getResponse(urlRequest);
        await collectStreamBody(response);
        process.nextTick(() => {
          const v8Util = process._linkedBinding('electron_common_v8_util');
          v8Util.requestGarbageCollectionForTesting();
        });
      });

      test('should finish sending data when urlRequest is unreferenced before close event for chunked encoding', async () => {
        const serverUrl = await respondOnce.toSingleURL(async (request, response) => {
          const received = await collectStreamBodyBuffer(request);
          response.end();
          expect(received.length).toBe(kOneMegaByte);
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.chunkedEncoding = true;
        urlRequest.write(randomBuffer(kOneMegaByte));
        const v8Util = process._linkedBinding('electron_common_v8_util');
        v8Util.requestGarbageCollectionForTesting();
        await collectStreamBody(await getResponse(urlRequest));
      });

      test('should finish sending data when urlRequest is unreferenced', async () => {
        const serverUrl = await respondOnce.toSingleURL(async (request, response) => {
          const received = await collectStreamBodyBuffer(request);
          response.end();
          expect(received.length).toBe(kOneMegaByte);
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.on('close', () => {
          process.nextTick(() => {
            const v8Util = process._linkedBinding('electron_common_v8_util');
            v8Util.requestGarbageCollectionForTesting();
          });
        });
        urlRequest.write(randomBuffer(kOneMegaByte));
        await collectStreamBody(await getResponse(urlRequest));
      });

      test('should finish sending data when urlRequest is unreferenced for chunked encoding', async () => {
        const serverUrl = await respondOnce.toSingleURL(async (request, response) => {
          const received = await collectStreamBodyBuffer(request);
          response.end();
          expect(received.length).toBe(kOneMegaByte);
        });
        const urlRequest = net.request(serverUrl);
        urlRequest.on('close', () => {
          process.nextTick(() => {
            const v8Util = process._linkedBinding('electron_common_v8_util');
            v8Util.requestGarbageCollectionForTesting();
          });
        });
        urlRequest.chunkedEncoding = true;
        urlRequest.write(randomBuffer(kOneMegaByte));
        await collectStreamBody(await getResponse(urlRequest));
      });
    });

    describe('non-http schemes', () => {
      test('should be rejected by net.request', async () => {
        expect(() => {
          net.request('file://bar');
        }).toThrow('ClientRequest only supports http: and https: protocols');
      });

      test('should be rejected by net.request when passed in url:', async () => {
        expect(() => {
          net.request({ url: 'file://bar' });
        }).toThrow('ClientRequest only supports http: and https: protocols');
      });
    });

    describe('net.fetch', () => {
      // NB. there exist much more comprehensive tests for fetch() in the form of
      // the WPT: https://github.com/web-platform-tests/wpt/tree/master/fetch
      // It's possible to run these tests against net.fetch(), but the test
      // harness to do so is quite complex and hasn't been munged to smoothly run
      // inside the Electron test runner yet.
      //
      // In the meantime, here are some tests for basic functionality and
      // Electron-specific behavior.

      describe('basic', () => {
        test('can fetch http urls', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            response.end('test');
          });
          const resp = await net.fetch(serverUrl);
          expect(resp.ok).toBe(true);
          expect(await resp.text()).toBe('test');
        });

        test('can upload a string body', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            request.on('data', (chunk) => response.write(chunk));
            request.on('end', () => response.end());
          });
          const resp = await net.fetch(serverUrl, {
            method: 'POST',
            body: 'anchovies'
          });
          expect(await resp.text()).toBe('anchovies');
        });

        test('can upload a ReadableStream body', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            request.on('data', (chunk) => response.write(chunk));
            request.on('end', () => response.end());
          });
          const chunks = Array.from({ length: 64 }, (_, i) => `chunk ${i};`);
          const expected = chunks.join('');
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              const chunk = chunks.shift();
              if (chunk) controller.enqueue(new TextEncoder().encode(chunk));
              else controller.close();
            }
          });
          const resp = await net.fetch(serverUrl, { method: 'POST', body, duplex: 'half' } as RequestInit);
          expect(await resp.text()).toBe(expected);
        });

        test('rejects when a ReadableStream upload body stream fails', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            request.resume();
            request.on('end', () => response.end());
          });
          const expectedError = new Error('upload stream failure');
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial-data'));
              controller.error(expectedError);
            }
          });

          await expect(net.fetch(serverUrl, { method: 'POST', body, duplex: 'half' } as RequestInit)).rejects.toThrow(
            'upload stream failure'
          );
        });

        test('aborts and rejects when a ReadableStream upload is cancelled mid-stream', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            request.resume();
            request.on('end', () => response.end());
          });
          let streamController: ReadableStreamDefaultController<Uint8Array>;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(new TextEncoder().encode('chunk 1'));
            }
          });

          const fetchPromise = net.fetch(serverUrl, { method: 'POST', body, duplex: 'half' } as RequestInit);
          streamController!.error(new Error('stream aborted mid-upload'));

          await expect(fetchPromise).rejects.toThrow('stream aborted mid-upload');
        });

        test('can read response as an array buffer', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            request.on('data', (chunk) => response.write(chunk));
            request.on('end', () => response.end());
          });
          const resp = await net.fetch(serverUrl, {
            method: 'POST',
            body: 'anchovies'
          });
          expect(new TextDecoder().decode(new Uint8Array(await resp.arrayBuffer()))).toBe('anchovies');
        });

        test('can read response as form data', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            response.setHeader('content-type', 'application/x-www-form-urlencoded');
            response.end('foo=bar');
          });
          const resp = await net.fetch(serverUrl);
          const result = await resp.formData();
          expect(result.get('foo')).toBe('bar');
        });

        test('should reject promise on DNS failure', async () => {
          const r = net.fetch('https://notfound.localhost');
          await expect(r).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
        });

        test('should follow a redirect to another http origin', async () => {
          const targetUrl = await respondOnce.toSingleURL((req, res) => {
            res.end('redirected');
          });
          const serverUrl = await respondOnce.toSingleURL((req, res) => {
            res.statusCode = 302;
            res.setHeader('Location', targetUrl);
            res.end();
          });
          const resp = await net.fetch(serverUrl);
          expect(resp.status).toBe(200);
          expect(await resp.text()).toBe('redirected');
        });

        test('should reject a redirect from http to file:', async () => {
          const serverUrl = await respondOnce.toSingleURL((req, res) => {
            res.statusCode = 302;
            res.setHeader('Location', 'file:///');
            res.end();
          });
          await expect(net.fetch(serverUrl)).rejects.toThrow(/ERR_UNSAFE_REDIRECT/);
        });

        test('should reject a redirect from http to data:', async () => {
          const serverUrl = await respondOnce.toSingleURL((req, res) => {
            res.statusCode = 302;
            res.setHeader('Location', 'data:text/plain,hello');
            res.end();
          });
          await expect(net.fetch(serverUrl)).rejects.toThrow(/ERR_UNSAFE_REDIRECT/);
        });

        test('should reject a redirect from http to about:', async () => {
          const serverUrl = await respondOnce.toSingleURL((req, res) => {
            res.statusCode = 302;
            res.setHeader('Location', 'about:blank');
            res.end();
          });
          await expect(net.fetch(serverUrl)).rejects.toThrow(/ERR_UNSAFE_REDIRECT/);
        });

        test('should reject a redirect from http to blob:', async () => {
          const serverUrl = await respondOnce.toSingleURL((req, res) => {
            res.statusCode = 302;
            res.setHeader('Location', 'blob:https://example.com/00000000-0000-0000-0000-000000000000');
            res.end();
          });
          await expect(net.fetch(serverUrl)).rejects.toThrow(/ERR_UNSAFE_REDIRECT/);
        });

        test('should reject body promise when stream fails', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            response.write('first chunk');
            setTimeout().then(() => response.destroy());
          });
          const r = await net.fetch(serverUrl);
          expect(r.status).toBe(200);
          await expect(r.text()).rejects.toThrow(/ERR_INCOMPLETE_CHUNKED_ENCODING/);
        });

        test('can handle non-ASCII characters in response headers', async () => {
          const filename = 'zażółć.txt';
          const headerValue = `attachment; filename="${filename}"`;
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            response.setHeader('content-disposition', Buffer.from(headerValue, 'utf-8').toString('latin1'));
            response.end('ok');
          });
          const resp = await net.fetch(serverUrl);
          expect(resp.ok).toBe(true);
          const header = resp.headers.get('content-disposition');
          expect(header).toBeTypeOf('string');
          const decoded = Buffer.from(header!, 'latin1').toString('utf-8');
          expect(decoded).toBe(headerValue);
        });

        test('preserves multiple Set-Cookie headers', async () => {
          const serverUrl = await respondOnce.toSingleURL((request, response) => {
            response.setHeader('set-cookie', [
              'cookie1=val1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
              'cookie2=val2; Path=/'
            ]);
            response.end('ok');
          });
          const resp = await net.fetch(serverUrl);
          expect(resp.ok).toBe(true);
          if (typeof resp.headers.getSetCookie === 'function') {
            const cookies = resp.headers.getSetCookie();
            expect(cookies).toHaveLength(2);
            expect(cookies[0]).toBe('cookie1=val1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/');
            expect(cookies[1]).toBe('cookie2=val2; Path=/');
          }
        });
      });
    });

    describe('net.resolveHost', () => {
      test('resolves ipv4.localhost2', async () => {
        const { endpoints } = await net.resolveHost('ipv4.localhost2');
        expect(endpoints).toBeInstanceOf(Array);
        expect(endpoints).toHaveLength(1);
        expect(endpoints[0].family).toBe('ipv4');
        expect(endpoints[0].address).toBe('10.0.0.1');
      });

      test('fails to resolve AAAA record for ipv4.localhost2', async () => {
        await expect(
          net.resolveHost('ipv4.localhost2', {
            queryType: 'AAAA'
          })
        ).rejects.toThrow(/net::ERR_NAME_NOT_RESOLVED/);
      });

      test('resolves ipv6.localhost2', async () => {
        const { endpoints } = await net.resolveHost('ipv6.localhost2');
        expect(endpoints).toBeInstanceOf(Array);
        expect(endpoints).toHaveLength(1);
        expect(endpoints[0].family).toBe('ipv6');
        expect(endpoints[0].address).toBe('::1');
      });

      test('fails to resolve A record for ipv6.localhost2', async () => {
        await expect(
          net.resolveHost('notfound.localhost2', {
            queryType: 'A'
          })
        ).rejects.toThrow(/net::ERR_NAME_NOT_RESOLVED/);
      });

      test('fails to resolve notfound.localhost2', async () => {
        await expect(net.resolveHost('notfound.localhost2')).rejects.toThrow(/net::ERR_NAME_NOT_RESOLVED/);
      });
    });
  }

  for (const test of [itIgnoringArgs]) {
    describe('ClientRequest API', () => {
      for (const [priorityName, urgency] of Object.entries({
        throttled: 'u=5',
        idle: 'u=4',
        lowest: '',
        low: 'u=2',
        medium: 'u=1',
        highest: 'u=0'
      })) {
        for (const priorityIncremental of [true, false]) {
          test(
            `should set priority to ${priorityName}/${priorityIncremental} if requested`,
            async () => {
              // Priority header is available on HTTP/2, which is only
              // supported over TLS, so...
              session.defaultSession.setCertificateVerifyProc((req, cb) => cb(0));
              defer(() => {
                session.defaultSession.setCertificateVerifyProc(null);
              });

              const urlRequest = net.request({
                url: `${http2URL}get`,
                priority: priorityName as any,
                priorityIncremental
              });
              const response = await getResponse(urlRequest);
              const data = JSON.parse(await collectStreamBody(response));
              let expectedPriority = urgency;
              if (priorityIncremental) {
                expectedPriority = expectedPriority ? expectedPriority + ', i' : 'i';
              }
              if (expectedPriority === '') {
                expect(data.headers.priority).toBeUndefined();
              } else {
                expect(data.headers.priority).toBeTypeOf('string');
                expect(data.headers.priority).toBe(expectedPriority);
              }
            },
            { priorityName, urgency, priorityIncremental }
          );
        }
      }

      test('should fail a chunked upload resent after a keep-alive connection closes without crashing the network service', async () => {
        // Answers the first request on a connection, then hangs up on a POST
        // that reuses it, so Chromium resends the POST.
        let endUpload: (() => void) | undefined;
        let receivedBytes = 0;
        let destroyedReusedSocket = false;
        const requestsOnSocket = new WeakMap<object, number>();
        const server = http.createServer((request, response) => {
          const count = (requestsOnSocket.get(request.socket) ?? 0) + 1;
          requestsOnSocket.set(request.socket, count);
          if (request.method === 'POST') {
            request.on('data', (chunk: Buffer) => {
              receivedBytes += chunk.length;
              if (receivedBytes >= kOneKiloByte && endUpload) {
                const finish = endUpload;
                endUpload = undefined;
                finish();
              }
            });
          } else {
            request.resume();
          }
          request.on('end', () => {
            if (request.method === 'POST' && count > 1) {
              destroyedReusedSocket = true;
              request.socket.destroy();
            } else {
              response.end();
            }
          });
        });
        const { url } = await listen(server);
        defer(() => {
          server.close();
          server.closeAllConnections();
        });

        const crashes: Electron.Details[] = [];
        const onChildProcessGone = (_event: Electron.Event, details: Electron.Details) => {
          if (details.serviceName === 'network.mojom.NetworkService') crashes.push(details);
        };
        app.on('child-process-gone', onChildProcessGone);
        defer(() => app.off('child-process-gone', onChildProcessGone));

        await collectStreamBody(await getResponse(net.request(url)));

        const urlRequest = net.request({ method: 'POST', url });
        urlRequest.chunkedEncoding = true;
        // Wait until the server receives the chunk before ending the upload so
        // the network service has already parked its next Read() when
        // OnSizeReceived() runs and resets chunked_data_pipe_getter_.
        endUpload = () => urlRequest.end();
        const errorPromise = once(urlRequest, 'error');
        urlRequest.write(randomBuffer(kOneKiloByte));
        const [error] = await errorPromise;
        expect(destroyedReusedSocket).toBe(true);
        expect(error.message).toBe('net::ERR_FAILED');

        // If the upload took the network service down, this request fails or the
        // crash is reported before it completes.
        const followUp = await getResponse(net.request(url)).then(collectStreamBody, (error: Error) => error);
        expect(followUp).toBe('');
        expect(crashes).toEqual([]);
      });
    });
  }

  // The select-client-certificate event only fires when the platform cert
  // store yields at least one matching identity, which the test suite cannot
  // guarantee on Linux (NSS) without app.importCertificate.
  ifdescribe(process.platform !== 'linux')('client certificate authentication', () => {
    let server: https.Server;
    let secureUrl: string;
    const certPath = path.join(fixturesPath, 'certificates');
    const ses = session.fromPartition('net-client-cert');

    beforeAll(async () => {
      ses.setCertificateVerifyProc((req, cb) => cb(0));
      const options = {
        key: fs.readFileSync(path.join(certPath, 'server.key')),
        cert: fs.readFileSync(path.join(certPath, 'server.pem')),
        ca: [
          fs.readFileSync(path.join(certPath, 'rootCA.pem')),
          fs.readFileSync(path.join(certPath, 'intermediateCA.pem'))
        ],
        requestCert: true,
        rejectUnauthorized: false
      };
      server = https.createServer(options, (req, res) => {
        if ((req as any).client.authorized) {
          res.writeHead(200);
          res.end('authorized');
        } else {
          res.writeHead(401);
          res.end('denied');
        }
      });
      secureUrl = (await listen(server)).url;
    });

    afterAll(async () => {
      ses.setCertificateVerifyProc(null);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('does not abort net.fetch when the server requests an optional client certificate', async () => {
      // Regression test for https://github.com/electron/electron/issues/29984:
      // previously this rejected with ERR_SSL_CLIENT_AUTH_CERT_NEEDED.
      const response = await ses.fetch(secureUrl);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('denied');
    });

    // Note: on CI hosts with no matching client identity in the keychain,
    // ElectronBrowserClient short-circuits before emitting and this test
    // passes without exercising the handler. The first test is the regression
    // guard.
    it('emits select-client-certificate on app with a null webContents', async () => {
      let eventWebContents: unknown = 'unset';
      const handler = (
        event: Electron.Event,
        webContents: Electron.WebContents | null,
        _url: string,
        _list: Electron.Certificate[],
        callback: (cert?: Electron.Certificate) => void
      ) => {
        event.preventDefault();
        eventWebContents = webContents;
        callback();
      };
      app.once('select-client-certificate', handler);
      try {
        const response = await ses.fetch(secureUrl);
        expect(response.status).toBe(401);
        expect(await response.text()).toBe('denied');
        // The event only fires if the platform cert store has matching
        // identities; when it does, webContents must be null for net requests.
        if (eventWebContents !== 'unset') {
          expect(eventWebContents).toBeNull();
        }
      } finally {
        app.removeListener('select-client-certificate', handler);
      }
    });

    // TODO: add a test that selects a real client certificate once
    // spec/fixtures/certificates/generate_certs.sh also emits client.pem and
    // client.key alongside client.p12.
  });

  ifdescribe(isTestingBindingAvailable())('Network Service crash recovery', () => {
    // Requests fail for a while after the simulated crash,
    // until the new Network Service is up and the requester has a URLLoaderFactory for it.
    // That can take a while on a busy machine,
    // so retry |probe| until it reports success.
    // An attempt that gets no response within the probe timeout counts as a failure and is retried,
    // since the first requests after the crash can wait for the new Network Service to launch.
    // When given, the child's 'exit' is raced against each attempt,
    // so a child that dies fails the test right away, saying why,
    // instead of running into the test's timeout.
    const waitForNetworkServiceRecovery = (probe: () => Promise<boolean>, exited?: Promise<unknown[]>) =>
      waitUntil(
        async () => {
          const probeTimeout = 5000;
          const ac = new AbortController();
          try {
            return await Promise.race([
              probe(),
              setTimeout(probeTimeout, false, { signal: ac.signal }),
              ...(exited
                ? [
                    exited.then(([code]) => {
                      throw new Error(
                        `the utility process exited (${code}) while probing for Network Service recovery`
                      );
                    })
                  ]
                : [])
            ]);
          } finally {
            ac.abort();
          }
        },
        { rate: 100 }
      );

    it('should recover net.fetch after Network Service crash (main process)', async () => {
      const binding = process._linkedBinding('electron_common_testing');
      const serverUrl = await respondOnce.toSingleURL((request, response) => {
        response.end('first');
      });
      const firstResponse = await net.fetch(serverUrl);
      expect(firstResponse.ok).toBe(true);
      expect(await firstResponse.text()).toBe('first');

      await binding.simulateNetworkServiceCrash();

      // Requests fail until StoragePartitionImpl's NetworkContext disconnect handler has fired
      // and the context has been reinitialized in the new Network Service.
      // Probing right away also covers the session's cached URLLoaderFactory being rebuilt
      // after it was created from the old, dying NetworkContext.
      const probeUrl = await respondNTimes.toSingleURL((request, response) => {
        response.end('probe');
      }, 200);
      await waitForNetworkServiceRecovery(async () => {
        try {
          return (await net.fetch(probeUrl)).ok;
        } catch {
          return false;
        }
      });

      const secondServerUrl = await respondOnce.toSingleURL((request, response) => {
        response.end('second');
      });
      const secondResponse = await net.fetch(secondServerUrl);
      expect(secondResponse.ok).toBe(true);
      expect(await secondResponse.text()).toBe('second');
    });

    it('should recover net.fetch after Network Service crash (utility process)', async () => {
      const binding = process._linkedBinding('electron_common_testing');
      const child = utilityProcess.fork(path.join(fixturesPath, 'api', 'utility-process', 'network-restart-test.js'));
      deferKillUtilityProcess(child);
      const exited = once(child, 'exit');
      // once() rejects if the child emits 'error',
      // and nothing else handles |exited| until the first recovery probe.
      exited.catch(() => {});
      await once(child, 'spawn');
      await once(child, 'message');

      // Each fetch carries an id that the child echoes in its reply,
      // so a late reply to a probe that timed out isn't taken as the reply to a later fetch.
      let lastRequestId = 0;
      const fetchInChild = async (url: string) => {
        const id = ++lastRequestId;
        child.postMessage({ type: 'fetch', url, id });
        const [result] = await emittedUntil(child, 'message', (message: { id?: number }) => message.id === id);
        return result;
      };

      const firstServerUrl = await respondOnce.toSingleURL((request, response) => {
        response.end('utility-first');
      });
      const firstResult = await fetchInChild(firstServerUrl);
      expect(firstResult.ok).toBe(true);
      expect(firstResult.body).toBe('utility-first');

      await binding.simulateNetworkServiceCrash();

      // Requests from the utility process fail
      // until the UpdateURLLoaderFactory IPC for the new Network Service has reached it.
      const probeUrl = await respondNTimes.toSingleURL((request, response) => {
        response.end('probe');
      }, 200);
      await waitForNetworkServiceRecovery(async () => (await fetchInChild(probeUrl)).ok, exited);

      const secondServerUrl = await respondOnce.toSingleURL((request, response) => {
        response.end('utility-second');
      });
      const secondResult = await fetchInChild(secondServerUrl);
      expect(secondResult.ok).toBe(true);
      expect(secondResult.body).toBe('utility-second');
    });
  });
});
