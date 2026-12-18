import { net, protocol, session } from 'electron/main';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as originalFs from 'node:original-fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

import { defer, ifit, waitUntil } from './lib/spec-helpers.ts';

describe('net module custom protocols', () => {
  it('can request file:// URLs', async () => {
    const resp = await net.fetch(url.pathToFileURL(path.join(import.meta.dirname, 'fixtures', 'hello.txt')).toString());
    expect(resp.ok).toBe(true);
    // trimRight instead of asserting the whole string to avoid line ending shenanigans on WOA
    expect((await resp.text()).trimRight()).toBe('hello world');
  });

  it('can make requests to custom protocols', async () => {
    protocol.registerStringProtocol('electron-test', (req, cb) => {
      cb('hello ' + req.url);
    });
    defer(() => {
      protocol.unregisterProtocol('electron-test');
    });
    const body = await net.fetch('electron-test://foo').then((r) => r.text());
    expect(body).toBe('hello electron-test://foo');
  });

  it('runs through intercept handlers', async () => {
    protocol.interceptStringProtocol('http', (req, cb) => {
      cb('hello ' + req.url);
    });
    defer(() => {
      protocol.uninterceptProtocol('http');
    });
    const body = await net.fetch('http://foo').then((r) => r.text());
    expect(body).toBe('hello http://foo/');
  });

  it('file: runs through intercept handlers', async () => {
    protocol.interceptStringProtocol('file', (req, cb) => {
      cb('hello ' + req.url);
    });
    defer(() => {
      protocol.uninterceptProtocol('file');
    });
    const body = await net.fetch('file://foo').then((r) => r.text());
    expect(body).toBe('hello file://foo/');
  });

  describe('file: after an earlier request', () => {
    const fileUrl = url.pathToFileURL(path.join(import.meta.dirname, 'fixtures', 'hello.txt')).toString();
    // Range keeps these fetches on the URL loader, the path under test, even if plain file: GETs later bypass it.
    const fetchText = async (ses: Electron.Session) =>
      (await ses.fetch(fileUrl, { headers: { Range: 'bytes=0-' } }).then((r) => r.text())).trimEnd();

    it('runs through intercept handlers added since', async () => {
      const ses = session.fromPartition(`net-file-intercept-${Math.random()}`);
      expect(await fetchText(ses)).toBe('hello world');
      ses.protocol.interceptStringProtocol('file', (req, cb) => {
        cb('intercepted ' + req.url);
      });
      defer(() => {
        ses.protocol.uninterceptProtocol('file');
      });
      expect(await fetchText(ses)).toBe('intercepted ' + fileUrl);
      ses.protocol.uninterceptProtocol('file');
      expect(await fetchText(ses)).toBe('hello world');
    });

    it('triggers webRequest listeners added since, and not once removed', async () => {
      const ses = session.fromPartition(`net-file-webrequest-${Math.random()}`);
      await fetchText(ses);
      const seen: string[] = [];
      ses.webRequest.onBeforeRequest((details, cb) => {
        seen.push(details.url);
        cb({});
      });
      defer(() => {
        ses.webRequest.onBeforeRequest(null);
      });
      await fetchText(ses);
      expect(seen).toEqual([fileUrl]);
      ses.webRequest.onBeforeRequest(null);
      await fetchText(ses);
      expect(seen).toEqual([fileUrl]);
    });
  });

  it('can be redirected', async () => {
    protocol.interceptStringProtocol('file', (req, cb) => {
      cb({ statusCode: 302, headers: { location: 'electron-test://bar' } });
    });
    defer(() => {
      protocol.uninterceptProtocol('file');
    });
    protocol.registerStringProtocol('electron-test', (req, cb) => {
      cb('hello ' + req.url);
    });
    defer(() => {
      protocol.unregisterProtocol('electron-test');
    });
    const body = await net.fetch('file://foo').then((r) => r.text());
    expect(body).toBe('hello electron-test://bar');
  });

  it('can be redirected from http to a custom scheme', async () => {
    protocol.interceptStringProtocol('http', (req, cb) => {
      cb({ statusCode: 302, headers: { location: 'electron-test://bar' } });
    });
    defer(() => {
      protocol.uninterceptProtocol('http');
    });
    protocol.registerStringProtocol('electron-test', (req, cb) => {
      cb('hello ' + req.url);
    });
    defer(() => {
      protocol.unregisterProtocol('electron-test');
    });
    const body = await net.fetch('http://foo').then((r) => r.text());
    expect(body).toBe('hello electron-test://bar');
  });

  it('can be redirected from file to file', async () => {
    protocol.interceptStringProtocol('file', (req, cb) => {
      if (/\/redirect-me$/.test(req.url)) return cb({ statusCode: 302, headers: { location: 'file:///target' } });
      cb('redirected-to ' + req.url);
    });
    defer(() => {
      protocol.uninterceptProtocol('file');
    });
    const body = await net.fetch('file:///redirect-me').then((r) => r.text());
    expect(body).toBe('redirected-to file:///target');
  });

  it('should not follow redirect when redirect: error', async () => {
    protocol.registerStringProtocol('electron-test', (req, cb) => {
      if (/redirect/.test(req.url)) return cb({ statusCode: 302, headers: { location: 'electron-test://bar' } });
      cb('hello ' + req.url);
    });
    defer(() => {
      protocol.unregisterProtocol('electron-test');
    });
    await expect(net.fetch('electron-test://redirect', { redirect: 'error' })).rejects.toThrow(
      "Attempted to redirect, but redirect policy was 'error'"
    );
  });

  it('a 307 redirected POST request preserves the body', async () => {
    const bodyData = 'Hello World!';
    let postedBodyData: any;
    protocol.registerStringProtocol('electron-test', async (req, cb) => {
      if (/redirect/.test(req.url)) return cb({ statusCode: 307, headers: { location: 'electron-test://bar' } });
      postedBodyData = req.uploadData![0].bytes.toString();
      cb('hello ' + req.url);
    });
    defer(() => {
      protocol.unregisterProtocol('electron-test');
    });
    const response = await net.fetch('electron-test://redirect', {
      method: 'POST',
      body: bodyData
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(postedBodyData).toBe(bodyData);
  });

  // net.fetch() answers these from the file, without a URL loader request,
  // and must not be distinguishable from the loader's answer.
  describe('file: URLs answered from the file', () => {
    const big = Buffer.alloc(300 * 1024, 'x');
    let dir: string;
    const fifoWriters: number[] = [];
    const fileUrl = (name: string) => url.pathToFileURL(path.join(dir, name)).toString();
    const newSession = () => session.fromPartition(`net-file-${Math.random()}`);
    // A Range header sends the fetch to the URL loader; for bytes=0- it
    // returns the whole file with the same status and headers.
    const viaLoader = (ses: Electron.Session, target: string, init: RequestInit = {}) =>
      ses.fetch(target, { ...init, headers: { ...(init.headers as Record<string, string>), Range: 'bytes=0-' } });
    const describeResponse = async (res: Response) => ({
      status: res.status,
      statusText: res.statusText,
      headers: [...res.headers],
      body: Buffer.from(await res.arrayBuffer()).toString('base64')
    });

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-net-file-'));
      fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(dir, 'b.css'), 'body {}\n');
      fs.writeFileSync(path.join(dir, 'c.unknownext'), '<html><body>x</body></html>');
      fs.writeFileSync(path.join(dir, 'big.bin'), big);
      fs.writeFileSync(path.join(dir, 'empty.txt'), '');
      fs.mkdirSync(path.join(dir, 'sub'));
    });
    afterAll(() => {
      for (const fd of fifoWriters) fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('returns what the URL loader returns', async () => {
      const ses = newSession();
      for (const name of ['a.js', 'b.css', 'c.unknownext', 'big.bin']) {
        const direct = await describeResponse(await ses.fetch(fileUrl(name)));
        expect(direct, name).toEqual(await describeResponse(await viaLoader(ses, fileUrl(name))));
      }
    });

    it('answers HEAD and empty files like the URL loader', async () => {
      const ses = newSession();
      const head = await ses.fetch(fileUrl('a.js'), { method: 'HEAD' });
      const get = await ses.fetch(fileUrl('a.js'));
      expect(head.status).toBe(200);
      expect([...head.headers]).toEqual([...get.headers]);
      expect(head.body).toBeNull();
      const empty = await ses.fetch(fileUrl('empty.txt'));
      expect(answeredByLoader(empty)).toBe(false);
      expect(empty.status).toBe(200);
      expect(empty.headers.get('content-type')).toBe('text/plain');
      expect(await empty.text()).toBe('');
    });

    it('rejects like the URL loader', async () => {
      const ses = newSession();
      await expect(ses.fetch(fileUrl('missing.js'))).rejects.toThrow('net::ERR_FILE_NOT_FOUND');
      await expect(ses.fetch(fileUrl('sub'))).rejects.toThrow('net::ERR_FILE_NOT_FOUND');
    });

    ifit(process.platform !== 'win32' && process.getuid?.() !== 0)(
      'rejects an unreadable file like the URL loader',
      async () => {
        const locked = path.join(dir, 'locked.txt');
        fs.writeFileSync(locked, 'secret');
        fs.chmodSync(locked, 0);
        defer(() => {
          fs.chmodSync(locked, 0o600);
        });
        await expect(newSession().fetch(url.pathToFileURL(locked).toString())).rejects.toThrow(
          'net::ERR_ACCESS_DENIED'
        );
      }
    );

    // Nothing a caller can see tells the two answers apart, which is the
    // point; the URL loader's Response carries its loader for
    // protocol.handle(), and that is how these tests know which one answered.
    const answeredByLoader = (res: Response) => (res as any).__fetch !== undefined;

    it('answers without a URL loader request', async () => {
      const ses = newSession();
      expect(answeredByLoader(await ses.fetch(fileUrl('a.js')))).toBe(false);
      expect(answeredByLoader(await viaLoader(ses, fileUrl('a.js')))).toBe(true);
    });

    // The loader completes the request for a larger file only as its body is
    // read, so those keep going to it.
    it("leaves a file larger than the URL loader's data pipe to it", async () => {
      const name = path.join(dir, 'huge.bin');
      fs.writeFileSync(name, Buffer.alloc(8 * 1024 * 1024, 'y'));
      const res = await newSession().fetch(url.pathToFileURL(name).toString());
      expect(answeredByLoader(res)).toBe(true);
      expect((await res.arrayBuffer()).byteLength).toBe(8 * 1024 * 1024);
    });

    // On Windows, each of these names a file on a network share, such as
    // \\127.0.0.1\C$\. The URL loader connects to it only after
    // onBeforeRequest, which can cancel.
    ifit(process.platform === 'win32')('leaves a network path to the URL loader', async (ctx) => {
      const file = path.join(dir, 'a.js');
      // The drive's administrative share, if this machine has one.
      const unc = `\\\\127.0.0.1\\${file[0]}$${file.slice(2)}`;
      if (file[1] !== ':' || !fs.existsSync(unc)) return ctx.skip();
      const share = unc.slice(2).replaceAll('\\', '/');
      const ses = newSession();
      for (const target of [`file://${share}`, `file:////${share}`, `file:///${unc}`]) {
        const res = await ses.fetch(target);
        expect(answeredByLoader(res), target).toBe(true);
        expect(await res.text(), target).toBe('export const a = 1;\n');
      }
    });

    // On Windows, file:///dir/ names a relative path, which resolves against
    // the working directory, and that can be on a network share too.
    ifit(process.platform === 'win32')('leaves a relative path to the URL loader', async (ctx) => {
      const fixture = path.join(import.meta.dirname, 'fixtures', 'pages', 'blank.html');
      const relative = path.relative(process.cwd(), fixture);
      if (path.isAbsolute(relative) || relative.startsWith('..')) return ctx.skip();
      const res = await newSession().fetch(`file:///${relative.replaceAll('\\', '/')}`);
      expect(answeredByLoader(res)).toBe(true);
      expect(await res.text()).toBe(fs.readFileSync(fixture, 'utf8'));
    });

    it('returns the bytes of an asar archive like the URL loader', async () => {
      const archive = path.join(import.meta.dirname, 'fixtures', 'test.asar', 'a.asar');
      const res = await newSession().fetch(url.pathToFileURL(archive).toString());
      expect(Buffer.from(await res.arrayBuffer())).toEqual(originalFs.readFileSync(archive));
    });

    ifit(process.platform === 'linux')('reads a file whose name is not UTF-8', async () => {
      const name = Buffer.concat([Buffer.from(path.join(dir, 'caf')), Buffer.from([0xe9]), Buffer.from('.txt')]);
      fs.writeFileSync(name, 'latin1');
      const res = await newSession().fetch(`${url.pathToFileURL(dir)}/caf%E9.txt`);
      expect(answeredByLoader(res)).toBe(false);
      expect(await res.text()).toBe('latin1');
    });

    // The loader has the file open, and one this size in its pipe, before the
    // fetch resolves.
    it('returns the bytes the file had when the fetch resolved', async () => {
      const ses = newSession();
      const deleted = path.join(dir, 'deleted.txt');
      fs.writeFileSync(deleted, 'before');
      const res = await ses.fetch(url.pathToFileURL(deleted).toString());
      expect(answeredByLoader(res)).toBe(false);
      fs.rmSync(deleted);
      expect(await res.text()).toBe('before');

      const replaced = path.join(dir, 'replaced.txt');
      fs.writeFileSync(replaced, 'before');
      const res2 = await ses.fetch(url.pathToFileURL(replaced).toString());
      fs.writeFileSync(`${replaced}.new`, 'after!');
      fs.renameSync(`${replaced}.new`, replaced);
      expect(await res2.text()).toBe('before');
    });

    it('rejects with the abort reason when aborted before the response', async () => {
      const controller = new AbortController();
      const response = newSession().fetch(fileUrl('a.js'), { signal: controller.signal });
      controller.abort(new Error('stopped'));
      await expect(response).rejects.toThrow('stopped');
    });

    // The check runs on the thread pool, where a stat or read can block, as
    // on a hung mount. An abort rejects without waiting for it: only
    // microtasks run here, and the check answers in a task.
    it('rejects at once when aborted while the file is checked', async () => {
      const controller = new AbortController();
      let settled = false;
      const outcome = newSession()
        .fetch(fileUrl('a.js'), { signal: controller.signal })
        .then(
          () => 'resolved',
          (err) => err
        )
        .finally(() => {
          settled = true;
        });
      controller.abort(new Error('stopped'));
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(settled).toBe(true);
      expect(await outcome).toMatchObject({ message: 'stopped' });
    });

    // Opening a FIFO waits for a writer, so a FIFO goes to the URL loader,
    // which runs onBeforeRequest before it opens one. An abort rejects at once
    // while that open waits.
    ifit(process.platform !== 'win32')('rejects at once when aborted while the URL loader opens a FIFO', async () => {
      const fifo = path.join(dir, 'fifo');
      execFileSync('mkfifo', [fifo]);
      defer(() => {
        // Lets the open finish, and a retry make the FIFO again. The writer
        // is closed in afterAll().
        fifoWriters.push(fs.openSync(fifo, 'r+'));
        fs.rmSync(fifo);
      });
      const ses = newSession();
      const beforeRequest = new Promise<void>((resolve) => {
        ses.webRequest.onBeforeRequest((details, callback) => {
          callback({});
          resolve();
        });
      });
      const controller = new AbortController();
      const response = ses.fetch(url.pathToFileURL(fifo).toString(), { signal: controller.signal });
      await beforeRequest;
      controller.abort(new Error('stopped'));
      await expect(response).rejects.toThrow('stopped');
    });

    it('errors the body when aborted while it is read', async () => {
      const controller = new AbortController();
      const res = await newSession().fetch(fileUrl('big.bin'), { signal: controller.signal });
      controller.abort();
      await expect(res.arrayBuffer()).rejects.toThrow();
    });

    describe('webRequest', () => {
      type Recorded = { event: string; details: Record<string, any> };
      // Collects events, dropping what differs between any two requests and
      // the Range header that sends a fetch to the URL loader.
      const collector = (events: Recorded[]) => (event: string) => (details: any) => {
        const { id, timestamp, requestHeaders, ...rest } = details;
        if (requestHeaders) {
          const { range, ...headers } = requestHeaders;
          rest.requestHeaders = headers;
        }
        events.push({ event, details: rest });
      };
      const record = (ses: Electron.Session) => {
        const events: Recorded[] = [];
        const add = collector(events);
        ses.webRequest.onBeforeRequest((details, callback) => {
          add('onBeforeRequest')(details);
          callback({});
        });
        ses.webRequest.onBeforeSendHeaders((details, callback) => {
          add('onBeforeSendHeaders')(details);
          callback({});
        });
        ses.webRequest.onSendHeaders(add('onSendHeaders'));
        ses.webRequest.onHeadersReceived((details, callback) => {
          add('onHeadersReceived')(details);
          callback({});
        });
        ses.webRequest.onBeforeRedirect(add('onBeforeRedirect'));
        ses.webRequest.onResponseStarted(add('onResponseStarted'));
        ses.webRequest.onCompleted(add('onCompleted'));
        ses.webRequest.onErrorOccurred(add('onErrorOccurred'));
        return events;
      };
      const settled = async (events: Recorded[], count: number) => {
        await waitUntil(() => events.length >= count);
        return [...events];
      };

      it('sees the events and details the URL loader request has', async () => {
        const ses = newSession();
        const events = record(ses);
        await (await ses.fetch(fileUrl('a.js'))).text();
        const direct = await settled(events, 3);
        events.length = 0;
        await (await viaLoader(ses, fileUrl('a.js'))).text();
        const loader = await settled(events, 3);
        expect(direct.map((e) => e.event)).toEqual(['onBeforeRequest', 'onResponseStarted', 'onCompleted']);
        expect(direct).toEqual(loader);
      });

      it('sees the request its headers describe, as on the URL loader request', async () => {
        const ses = newSession();
        const events = record(ses);
        const init = {
          headers: { 'Sec-Fetch-Dest': 'script', Referer: 'https://referrer.test/', Origin: 'https://origin.test' }
        };
        await (await ses.fetch(fileUrl('a.js'), init)).text();
        const direct = await settled(events, 3);
        events.length = 0;
        await (await viaLoader(ses, fileUrl('a.js'), init)).text();
        const loader = await settled(events, 3);
        expect(direct[0].details).toMatchObject({
          resourceType: 'script',
          referrer: 'https://referrer.test/',
          initiatorOrigin: 'https://origin.test'
        });
        expect(direct).toEqual(loader);
      });

      // With no blocking listener, the loader's request is only observed, and
      // observers hear about its headers.
      it('tells observers what the URL loader request tells them', async () => {
        const ses = newSession();
        const events: Recorded[] = [];
        const add = collector(events);
        ses.webRequest.onSendHeaders(add('onSendHeaders'));
        ses.webRequest.onResponseStarted(add('onResponseStarted'));
        ses.webRequest.onCompleted(add('onCompleted'));
        const init = { headers: { 'Sec-Fetch-Dest': 'style', Origin: 'https://origin.test' } };
        await (await ses.fetch(fileUrl('b.css'), init)).text();
        const direct = await settled(events, 3);
        events.length = 0;
        await (await viaLoader(ses, fileUrl('b.css'), init)).text();
        const loader = await settled(events, 3);
        expect(direct.map((e) => e.event)).toEqual(['onSendHeaders', 'onResponseStarted', 'onCompleted']);
        expect(direct[0].details.requestHeaders).toEqual({
          'Sec-Fetch-Mode': 'cors',
          origin: 'https://origin.test',
          'sec-fetch-dest': 'style'
        });
        expect(direct).toEqual(loader);
      });

      it('completes the request before the body is read, as the URL loader does', async () => {
        const ses = newSession();
        const completed = new Promise((resolve) => ses.webRequest.onCompleted(resolve));
        const res = await ses.fetch(fileUrl('big.bin'));
        await completed;
        expect((await res.arrayBuffer()).byteLength).toBe(big.length);
      });

      it('rejects when a listener cancels', async () => {
        const ses = newSession();
        const errors: string[] = [];
        ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: true }));
        ses.webRequest.onErrorOccurred((details) => errors.push(details.error));
        await expect(ses.fetch(fileUrl('a.js'))).rejects.toThrow('net::ERR_BLOCKED_BY_CLIENT');
        expect(errors).toEqual(['net::ERR_BLOCKED_BY_CLIENT']);
      });

      it("follows a listener's redirect as a new request", async () => {
        const ses = newSession();
        const events: { event: string; id: number; url: string; status?: number; error?: string }[] = [];
        ses.webRequest.onBeforeRequest((details, callback) => {
          events.push({ event: 'onBeforeRequest', id: details.id, url: details.url });
          callback(details.url === fileUrl('a.js') ? { redirectURL: fileUrl('b.css') } : {});
        });
        ses.webRequest.onBeforeRedirect((details) => {
          events.push({ event: 'onBeforeRedirect', id: details.id, url: details.url, status: details.statusCode });
        });
        ses.webRequest.onErrorOccurred((details) => {
          events.push({ event: 'onErrorOccurred', id: details.id, url: details.url, error: details.error });
        });
        expect(await (await ses.fetch(fileUrl('a.js'))).text()).toBe('body {}\n');
        expect(events.map(({ event, url, status, error }) => ({ event, url, status, error }))).toEqual([
          { event: 'onBeforeRequest', url: fileUrl('a.js'), status: undefined, error: undefined },
          { event: 'onBeforeRedirect', url: fileUrl('a.js'), status: 307, error: undefined },
          { event: 'onErrorOccurred', url: fileUrl('a.js'), status: undefined, error: 'net::ERR_ABORTED' },
          { event: 'onBeforeRequest', url: fileUrl('b.css'), status: undefined, error: undefined }
        ]);
        expect(events[3].id).not.toBe(events[0].id);
      });

      it("stops at a listener's redirect when redirect is 'error' or 'manual'", async () => {
        const ses = newSession();
        ses.webRequest.onBeforeRequest((details, callback) => {
          callback(details.url === fileUrl('a.js') ? { redirectURL: fileUrl('b.css') } : {});
        });
        await expect(ses.fetch(fileUrl('a.js'), { redirect: 'error' })).rejects.toThrow(
          "Attempted to redirect, but redirect policy was 'error'"
        );
        await expect(ses.fetch(fileUrl('a.js'), { redirect: 'manual' })).rejects.toThrow('Redirect was cancelled');
      });

      it('rejects a redirect the URL loader would not follow', async () => {
        const ses = newSession();
        const events: string[] = [];
        ses.webRequest.onBeforeRequest((details, callback) => {
          events.push('onBeforeRequest');
          callback({ redirectURL: 'data:text/plain,x' });
        });
        ses.webRequest.onBeforeRedirect((details) => events.push(`onBeforeRedirect ${details.redirectURL}`));
        ses.webRequest.onErrorOccurred((details) => events.push(`onErrorOccurred ${details.error}`));
        await expect(ses.fetch(fileUrl('a.js'))).rejects.toThrow('net::ERR_UNSAFE_REDIRECT');
        expect(events).toEqual([
          'onBeforeRequest',
          'onBeforeRedirect data:text/plain,x',
          'onErrorOccurred net::ERR_ABORTED'
        ]);
      });

      // ProxyingURLLoaderFactory takes any redirect a listener sets, and //net
      // fails one to a URL that isn't valid. The URL loader's own request
      // can't be compared: it passes that URL to GURL::spec(), which DCHECKs.
      it('rejects a redirect to an invalid URL', async () => {
        const ses = newSession();
        const events: string[] = [];
        ses.webRequest.onBeforeRequest((details, callback) => {
          events.push('onBeforeRequest');
          callback({ redirectURL: 'http://[bad' });
        });
        ses.webRequest.onBeforeRedirect(() => events.push('onBeforeRedirect'));
        ses.webRequest.onErrorOccurred((details) => events.push(`onErrorOccurred ${details.error}`));
        await expect(ses.fetch(fileUrl('a.js'))).rejects.toThrow('net::ERR_INVALID_REDIRECT');
        expect(events).toEqual(['onBeforeRequest', 'onErrorOccurred net::ERR_INVALID_REDIRECT']);
      });

      // The URL loader restarts the request with no referrer, though it keeps
      // the Referer header, and with an Origin header of null when the
      // redirect leaves the origin; the initiator stays.
      it('restarts a request a listener redirected as the URL loader does', async () => {
        const restart = async (loader: boolean) => {
          const ses = newSession();
          const seen: Record<string, unknown>[] = [];
          ses.webRequest.onBeforeRequest((details, callback) => {
            const { url, referrer, initiatorOrigin } = details;
            seen.push({ url, referrer, initiatorOrigin });
            callback(url === fileUrl('a.js') ? { redirectURL: 'cors://host/x' } : {});
          });
          ses.protocol.handle('cors', (req) => {
            const { range, ...headers } = Object.fromEntries(req.headers);
            seen.push({ url: req.url, referrer: req.referrer, headers, initiatorOrigin: (req as any).initiatorOrigin });
            return new Response('redirected');
          });
          const init = { headers: { Origin: 'https://origin.test', Referer: 'https://referrer.test/' } };
          const res = await (loader ? viaLoader(ses, fileUrl('a.js'), init) : ses.fetch(fileUrl('a.js'), init));
          expect(await res.text()).toBe('redirected');
          return seen;
        };
        const direct = await restart(false);
        // protocol.handle() drops an Origin header of null.
        expect(direct.slice(1)).toEqual([
          { url: 'cors://host/x', referrer: '', initiatorOrigin: 'https://origin.test' },
          {
            url: 'cors://host/x',
            referrer: '',
            headers: { referer: 'https://referrer.test/', 'sec-fetch-mode': 'cors' },
            initiatorOrigin: 'https://origin.test'
          }
        ]);
        expect(direct).toEqual(await restart(true));
      });

      it("follows a listener's redirect to a URL with credentials, as the URL loader does", async () => {
        const follow = async (loader: boolean) => {
          const ses = newSession();
          const urls: string[] = [];
          ses.webRequest.onBeforeRequest((details, callback) => {
            urls.push(details.url);
            callback(details.url === fileUrl('a.js') ? { redirectURL: 'cors://user:pass@host/x' } : {});
          });
          ses.protocol.registerStringProtocol('cors', (request, callback) => callback(request.url));
          const res = await (loader ? viaLoader(ses, fileUrl('a.js')) : ses.fetch(fileUrl('a.js')));
          return { urls, body: await res.text() };
        };
        const direct = await follow(false);
        expect(direct).toEqual({
          urls: [fileUrl('a.js'), 'cors://user:pass@host/x'],
          body: 'cors://user:pass@host/x'
        });
        expect(direct).toEqual(await follow(true));
      });

      it('rejects when a listener aborts the fetch', async () => {
        const ses = newSession();
        const controller = new AbortController();
        ses.webRequest.onBeforeRequest((details, callback) => callback({}));
        ses.webRequest.onResponseStarted(() => controller.abort(new Error('stopped by a listener')));
        await expect(ses.fetch(fileUrl('a.js'), { signal: controller.signal })).rejects.toThrow(
          'stopped by a listener'
        );
      });

      it('rejects when a listener aborts the fetch from a microtask', async () => {
        const ses = newSession();
        const controller = new AbortController();
        ses.webRequest.onBeforeRequest((details, callback) => callback({}));
        ses.webRequest.onResponseStarted(() => queueMicrotask(() => controller.abort(new Error('stopped later'))));
        await expect(ses.fetch(fileUrl('a.js'), { signal: controller.signal })).rejects.toThrow('stopped later');
      });

      it('skips listeners whose filter excludes the URL', async () => {
        const ses = newSession();
        const seen: string[] = [];
        ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'], excludeUrls: ['file:///*'] }, (details, callback) => {
          seen.push(details.url);
          callback({});
        });
        expect(await (await ses.fetch(fileUrl('a.js'))).text()).toBe('export const a = 1;\n');
        expect(seen).toEqual([]);
      });
      it('stops cyclic onBeforeRequest redirects with ERR_TOO_MANY_REDIRECTS', async () => {
        const ses = newSession();
        ses.webRequest.onBeforeRequest((details, callback) => {
          const target = details.url === fileUrl('a.js') ? fileUrl('b.css') : fileUrl('a.js');
          callback({ redirectURL: target });
        });
        await expect(ses.fetch(fileUrl('a.js'))).rejects.toThrow(/ERR_TOO_MANY_REDIRECTS/);
      });

      it('rejects safely when a redirectURL getter aborts the fetch', async () => {
        const ses = newSession();
        const controller = new AbortController();
        ses.webRequest.onBeforeRequest((details, callback) => {
          callback({
            get redirectURL() {
              controller.abort(new Error('aborted in getter'));
              return fileUrl('b.css');
            }
          });
        });
        await expect(ses.fetch(fileUrl('a.js'), { signal: controller.signal })).rejects.toThrow('aborted in getter');
      });

      it('preserves an empty initiator across a cross-origin redirect', async () => {
        const run = async (loader: boolean) => {
          const ses = newSession();
          const initiators: (string | undefined)[] = [];
          let secFetchMode: string | null = 'unset';
          ses.webRequest.onBeforeRequest((details, callback) => {
            initiators.push(details.initiatorOrigin);
            callback(details.url === fileUrl('a.js') ? { redirectURL: 'cors://host/x' } : {});
          });
          ses.protocol.handle('cors', (req) => {
            secFetchMode = req.headers.get('sec-fetch-mode');
            return new Response('ok');
          });
          const init = { headers: { Origin: '' } };
          const res = await (loader ? viaLoader(ses, fileUrl('a.js'), init) : ses.fetch(fileUrl('a.js'), init));
          expect(await res.text()).toBe('ok');
          return { initiators, secFetchMode };
        };
        const direct = await run(false);
        expect(direct).toEqual({ initiators: [undefined, undefined], secFetchMode: null });
        expect(direct).toEqual(await run(true));
      });

      it('follows a redirect to a URL GURL accepts but WHATWG URL rejects', async () => {
        const target = 'http://a%20b/x';
        expect(() => new URL(target)).toThrow();
        const run = async (loader: boolean) => {
          const ses = newSession();
          ses.webRequest.onBeforeRequest((details, callback) => {
            callback(details.url === fileUrl('a.js') ? { redirectURL: target } : {});
          });
          ses.protocol.interceptStringProtocol('http', (request, callback) => callback(request.url));
          const res = await (loader ? viaLoader(ses, fileUrl('a.js')) : ses.fetch(fileUrl('a.js')));
          return res.text();
        };
        const direct = await run(false);
        expect(direct).toBe(target);
        expect(direct).toBe(await run(true));
      });
    });

    it('collects an unread abortable file response while its AbortSignal stays alive', async () => {
      const v8Util = process._linkedBinding('electron_common_v8_util');
      const ses = newSession();
      const controller = new AbortController();
      const weakBody = await (async () => {
        const res = await ses.fetch(fileUrl('a.js'), { signal: controller.signal });
        return new WeakRef(res.body!);
      })();
      await waitUntil(async () => {
        await v8Util.requestGarbageCollectionForTesting({ execution: 'async' });
        return weakBody.deref() === undefined;
      });
      expect(controller.signal.aborted).toBe(false);
    });

    it('uses a handler registered for file:', async () => {
      const ses = newSession();
      ses.protocol.registerFileProtocol('file', (request, callback) => callback({ path: path.join(dir, 'b.css') }));
      defer(() => {
        ses.protocol.unregisterProtocol('file');
      });
      expect(await (await ses.fetch(fileUrl('a.js'))).text()).toBe('body {}\n');
    });
  });
});
