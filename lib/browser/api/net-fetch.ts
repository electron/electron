import { allowAnyProtocol, toByteString } from '@electron/internal/common/api/net-client-request';

import { ClientRequestConstructorOptions, ClientRequest, IncomingMessage, Session as SessionT } from 'electron/main';

import { Readable, Writable, isReadable } from 'stream';

const { getFileInfoForFetch } = process._linkedBinding('electron_common_net');

type FetchInit = (RequestInit & { bypassCustomProtocolHandlers?: boolean }) | undefined;
type RequestFn = (options: ClientRequestConstructorOptions | string) => ClientRequest;

// A Response that net.fetch() answered from a file, for protocol.handle(): the
// MIME type the URL loader would have given it and, unless it answers a HEAD,
// its body.
type FileResponse = { mimeType: string; body?: FileResponseBody };
type FileResponseBody = {
  file: NodeJS.FileFetchBody;
  stream: ReadableStream<Uint8Array>;
  signal: AbortSignal | undefined;
  take: () => void;
  // Turn counter when the Response was created; if it no longer matches
  // fileResponseTurn, the URL loader's body would have reached JS by now.
  turn: number;
};
const fileResponses = new WeakMap<Response, FileResponse>();

// Matches net::URLRequest::kMaxRedirects so cyclic onBeforeRequest file:
// redirects fail with ERR_TOO_MANY_REDIRECTS instead of looping forever.
const MAX_REDIRECTS = 20;

// Detaches abort listeners registered by unread fileBody() streams once the
// stream is collected, so a long-lived AbortSignal does not pin FileFetchBody.
const fileBodyAbortCleanup = new FinalizationRegistry<{ signal: AbortSignal; onAbort: () => void }>(
  ({ signal, onAbort }) => {
    signal.removeEventListener('abort', onAbort);
  }
);

// Constructed outside fileBody() so V8's shared FunctionContext cannot retain
// fileBody()'s strong `file` or `body` references through `onAbort`.
function makeFileBodyAbortHandler(
  signal: AbortSignal,
  weakFile: WeakRef<NodeJS.FileFetchBody>,
  weakController: WeakRef<ReadableStreamDefaultController<Uint8Array>>
): () => void {
  const onAbort = () => {
    fileBodyAbortCleanup.unregister(onAbort);
    weakFile.deref()?.discard();
    weakController.deref()?.error(abortReason(signal));
  };
  return onAbort;
}

let fileResponseTurn = 0;
let turnAdvanceScheduled = false;
function scheduleTurnAdvance() {
  if (turnAdvanceScheduled) return;
  turnAdvanceScheduled = true;
  setImmediate(() => {
    turnAdvanceScheduled = false;
    fileResponseTurn++;
  });
}

// What the URL loader's request has once it restarts after a webRequest
// listener redirected it, which a Request can't carry: a URL that can include
// credentials, and the origin that initiated the request, which stays when
// its Origin header becomes null. Its referrer is empty, though its Referer
// header stays.
type Restarted = { url: string; initiator: string | undefined };
// Where a webRequest listener redirected a request, and whether that is in
// the request's origin.
type Redirect = { url: string; sameOrigin: boolean };

function abortReason(signal: AbortSignal) {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function createDeferredPromise<T, E extends Error = Error>(): {
  promise: Promise<T>;
  resolve: (x: T) => void;
  reject: (e: E) => void;
} {
  let res: (x: T) => void;
  let rej: (e: E) => void;
  const promise = new Promise<T>((resolve, reject) => {
    res = resolve;
    rej = reject;
  });

  return { promise, resolve: res!, reject: rej! };
}

// The Sec-Fetch-Mode fetchWithURLLoader sets from the request's mode. cors is
// the default mode, but we can't set mode=cors without an origin.
function modeHeader(req: Request, origin: string | null | undefined) {
  return req.mode && (req.mode !== 'cors' || origin) ? req.mode : '';
}

// SimpleURLLoaderWrapper::Create() throws for these without navigate mode.
const navigationDestinations = new Set(['document', 'frame', 'iframe', 'fencedframe']);

// A GET or HEAD of a local file in the main process is answered from the file
// itself, without a request through the URL loader. A body, a Range header, a
// network share, an asar archive and an intercepted file: scheme go to the
// loader, as do the files that getFileInfoForFetch() leaves to it.
function canFetchFileDirectly(
  req: Request,
  bypassCustomProtocolHandlers: boolean,
  session: SessionT | undefined
): session is SessionT {
  return (
    session !== undefined &&
    req.url.startsWith('file:///') &&
    !/\.asar(?:\/|$)/i.test(req.url) &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    req.body === null &&
    !req.headers.has('range') &&
    !(
      navigationDestinations.has(req.headers.get('sec-fetch-dest') ?? '') &&
      (req.headers.get('sec-fetch-mode') ?? modeHeader(req, req.headers.get('origin'))) !== 'navigate'
    ) &&
    (bypassCustomProtocolHandlers ||
      !(session.protocol.isProtocolHandled('file') || session.protocol.isProtocolRegistered('file')))
  );
}

// The URL loader options fetchWithURLLoader's ClientRequest would send for
// |req|: its headers, and what ClientRequest._startRequest() derives from
// them. webRequest listeners see the request they describe.
function urlLoaderOptions(req: Request, restarted: Restarted | undefined) {
  const extraHeaders = new Map<string, [string, string]>();
  const origin = restarted ? (restarted.initiator ?? '') : (req.headers.get('origin') ?? '');
  const mode = modeHeader(req, origin);
  if (mode) extraHeaders.set('sec-fetch-mode', ['Sec-Fetch-Mode', mode]);
  for (const [name, value] of req.headers) extraHeaders.set(name, [name, value]);
  const header = (name: string) => extraHeaders.get(name)?.[1] ?? '';
  return {
    method: req.method,
    url: restarted?.url ?? req.url,
    referrer: restarted ? '' : header('referer'),
    referrerPolicy: req.referrerPolicy,
    origin,
    hasUserActivation: header('sec-fetch-user') === '?1',
    mode: header('sec-fetch-mode'),
    destination: header('sec-fetch-dest'),
    extraHeaders: Object.fromEntries(extraHeaders.values())
  };
}

// The body of a file Response, read from |file| when first asked for, and a
// take() handle that hands ownership of |file| to protocol.handle() while
// locking the stream so it cannot be cloned or read again in JS.
function fileBody(file: NodeJS.FileFetchBody, signal: AbortSignal | undefined) {
  let onAbort: (() => void) | undefined;
  const release = () => {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      fileBodyAbortCleanup.unregister(onAbort);
      onAbort = undefined;
    }
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (!signal) return;
        onAbort = makeFileBodyAbortHandler(signal, new WeakRef(file), new WeakRef(controller));
        signal.addEventListener('abort', onAbort, { once: true });
      },
      pull(controller) {
        release();
        const bytes = file.read();
        if (bytes.byteLength > 0) controller.enqueue(bytes);
        controller.close();
      },
      cancel() {
        release();
        file.discard();
      }
    },
    // Nothing is read before it is asked for, so protocol.handle() can serve
    // a body that nothing has read itself.
    { highWaterMark: 0 }
  );
  if (signal && onAbort) {
    fileBodyAbortCleanup.register(body, { signal, onAbort }, onAbort);
  }
  const take = () => {
    release();
    // Locking without reading leaves res.bodyUsed false (never read in JS)
    // while preventing res.clone(), res.text(), or a second handoff from
    // invoking pull() on the already-taken FileFetchBody.
    body.getReader();
  };
  return { body, take };
}

// Dispatches the webRequest events the URL loader's request for |req| would
// have. Resolves with where a listener redirected the request, if it did.
async function dispatchFileFetch(
  req: Request,
  restarted: Restarted | undefined,
  webRequest: Electron.WebRequest,
  mimeType: string,
  lastModified: string
): Promise<Redirect | undefined> {
  if (req.signal.aborted) throw abortReason(req.signal);
  const id = webRequest._startFileFetch(urlLoaderOptions(req, restarted));
  if (id === null) return undefined;
  // An onSendHeaders observer can abort synchronously inside _startFileFetch().
  if (req.signal.aborted) {
    webRequest._abortFileFetch(id);
    throw abortReason(req.signal);
  }

  const verdict = await new Promise<Awaited<ReturnType<Electron.WebRequest['_fileFetchBeforeRequest']>>>(
    (resolve, reject) => {
      const onAbort = () => {
        webRequest._abortFileFetch(id);
        reject(abortReason(req.signal));
      };
      req.signal.addEventListener('abort', onAbort, { once: true });
      webRequest._fileFetchBeforeRequest(id).then(
        (v) => {
          req.signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        (err) => {
          req.signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    }
  );
  if (req.signal.aborted) {
    webRequest._abortFileFetch(id);
    throw abortReason(req.signal);
  }
  if (verdict.redirectURL) {
    // What ClientRequest does with the internal redirect a listener makes.
    if (req.redirect === 'error') throw new Error("Attempted to redirect, but redirect policy was 'error'");
    if (req.redirect === 'manual') throw new Error('Redirect was cancelled');
  }
  if (verdict.error) throw new Error(verdict.error);
  if (verdict.redirectURL) return { url: verdict.redirectURL, sameOrigin: !!verdict.sameOrigin };
  webRequest._fileFetchResponded(id, mimeType, lastModified);
  return undefined;
}

// Runs getFileInfoForFetch() for |req|. The check can block on a slow or hung
// mount, so an abort rejects at once, as it does with the URL loader, and a
// body the check reads after that is dropped.
function checkFile(req: Request, canAbort: boolean) {
  const check = getFileInfoForFetch(req.url, req.method === 'GET');
  if (!canAbort) return check;
  const { signal } = req;
  return new Promise<Awaited<typeof check>>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReason(signal));
      check.then(
        (late) => late?.body?.discard(),
        () => {}
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    check.then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

// Answers a file: fetch as the URL loader would, with the same status,
// headers, body and webRequest events, following any file-to-file redirects
// iteratively and falling back to fetchWithURLLoader() when the loader has to.
async function fetchFileLoop(
  req: Request,
  bypassCustomProtocolHandlers: boolean,
  canAbort: boolean,
  session: SessionT,
  request: RequestFn
): Promise<Response> {
  let restarted: Restarted | undefined;
  let redirects = 0;
  do {
    // For a GET, the check also reads the body, so later changes to the file
    // don't affect it.
    const info = await checkFile(req, canAbort);
    if (!info) break;

    let redirect: Redirect | undefined;
    if (session.webRequest._hasFileListener()) {
      try {
        redirect = await dispatchFileFetch(req, restarted, session.webRequest, info.mimeType, info.lastModified);
        // A listener can abort the fetch, also from a microtask it queued.
        if (req.signal.aborted) throw abortReason(req.signal);
      } catch (err) {
        info.body?.discard();
        throw err;
      }
    } else if (req.signal.aborted) {
      info.body?.discard();
      throw abortReason(req.signal);
    }

    if (!redirect) {
      const resInit = {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': info.mimeType, 'last-modified': info.lastModified }
      };
      // Only a HEAD request has no body to read.
      if (!info.body) {
        const res = new Response(null, resInit);
        fileResponses.set(res, { mimeType: info.mimeType });
        return res;
      }
      const signal = canAbort ? req.signal : undefined;
      const { body: stream, take } = fileBody(info.body, signal);
      const res = new Response(stream, resInit);
      const body: FileResponseBody = { file: info.body, stream, signal, take, turn: fileResponseTurn };
      fileResponses.set(res, { mimeType: info.mimeType, body });
      // The URL loader's body reaches JS in the tasks after its Response does.
      scheduleTurnAdvance();
      return res;
    }

    info.body?.discard();
    if (++redirects > MAX_REDIRECTS) throw new Error('net::ERR_TOO_MANY_REDIRECTS');
    // Fetch what the webRequest listener redirected |req| to, as the URL loader
    // restarts its request (SimpleURLLoaderWrapper::OnRedirect()): the same
    // request for the new URL, with no referrer, and with an Origin header of
    // null when the redirect leaves the origin (net::RedirectUtil::UpdateHttpRequest()).
    // A Request can't have a URL with credentials, but the loader's can.
    restarted = {
      url: redirect.url,
      initiator: restarted ? restarted.initiator : (req.headers.get('origin') ?? undefined)
    };
    let nextUrl: URL;
    try {
      nextUrl = new URL(redirect.url);
    } catch {
      // GURL accepts some URLs WHATWG URL rejects; leave them to the URL
      // loader with the updated Origin header.
      if (!redirect.sameOrigin && req.headers.has('origin')) {
        req = new Request(req);
        req.headers.set('origin', 'null');
      }
      break;
    }
    nextUrl.username = '';
    nextUrl.password = '';
    const next = new Request(nextUrl, req);
    if (!redirect.sameOrigin && next.headers.has('origin')) next.headers.set('origin', 'null');
    req = next;
  } while (canFetchFileDirectly(req, bypassCustomProtocolHandlers, session));

  return fetchWithURLLoader(req, restarted, bypassCustomProtocolHandlers, session, request);
}

// The MIME type the URL loader would have given a Response that net.fetch()
// answered from a file.
export function fileResponseMimeType(res: Response): string | undefined {
  return fileResponses.get(res)?.mimeType;
}

// Returns the body of a file Response from net.fetch() that nothing has read,
// for protocol.handle() to serve itself, and whether the URL loader's body
// would have reached JS by now.
export function takeUntouchedFileResponse(res: Response): { file: NodeJS.FileFetchBody; arrived: boolean } | undefined {
  const entry = fileResponses.get(res);
  const body = entry?.body;
  if (!body || res.body !== body.stream || res.bodyUsed || body.stream.locked || body.signal?.aborted) return undefined;
  entry.body = undefined;
  body.take();
  return { file: body.file, arrived: body.turn !== fileResponseTurn };
}

export function fetchWithSession(
  input: RequestInfo,
  init: FetchInit,
  session: SessionT | undefined,
  request: RequestFn
): Promise<Response> {
  let req: Request;
  try {
    req = new Request(input, init);
  } catch (e: any) {
    return Promise.reject(e);
  }

  const bypassCustomProtocolHandlers = !!init?.bypassCustomProtocolHandlers;
  if (!req.signal.aborted && canFetchFileDirectly(req, bypassCustomProtocolHandlers, session)) {
    const canAbort = init?.signal != null || input instanceof Request;
    return fetchFileLoop(req, bypassCustomProtocolHandlers, canAbort, session, request);
  }
  return fetchWithURLLoader(req, undefined, bypassCustomProtocolHandlers, session, request);
}

function fetchWithURLLoader(
  req: Request,
  restarted: Restarted | undefined,
  bypassCustomProtocolHandlers: boolean,
  session: SessionT | undefined,
  request: RequestFn
) {
  const p = createDeferredPromise<Response>();
  if (req.signal.aborted) {
    // 1. Abort the fetch() call with p, request, null, and
    //    requestObject’s signal’s abort reason.
    const error = abortReason(req.signal);
    p.reject(error);

    if (req.body != null && isReadable(req.body as unknown as NodeJS.ReadableStream)) {
      req.body.cancel(error).catch((err) => {
        if (err.code === 'ERR_INVALID_STATE') {
          // Node bug?
          return;
        }
        throw err;
      });
    }

    // 2. Return p.
    return p.promise;
  }

  const origin = restarted ? restarted.initiator : (req.headers.get('origin') ?? undefined);
  // We can't set credentials to same-origin unless there's an origin set.
  const credentials = req.credentials === 'same-origin' && !origin ? 'include' : req.credentials;

  const r = request(
    allowAnyProtocol({
      session,
      method: req.method,
      url: restarted?.url ?? req.url,
      origin,
      credentials,
      cache: req.cache,
      referrerPolicy: req.referrerPolicy,
      redirect: req.redirect
    })
  );

  let locallyAborted = false;
  req.signal.addEventListener(
    'abort',
    () => {
      // 1. Set locallyAborted to true.
      locallyAborted = true;

      // 2. Abort the fetch() call with p, request, responseObject,
      //    and requestObject’s signal’s abort reason.
      const error = abortReason(req.signal);
      p.reject(error);
      if (req.body != null && isReadable(req.body as unknown as NodeJS.ReadableStream)) {
        req.body.cancel(error).catch((err) => {
          if (err.code === 'ERR_INVALID_STATE') {
            // Node bug?
            return;
          }
          throw err;
        });
      }

      r.abort();
    },
    { once: true }
  );

  (r as any)._urlLoaderOptions.bypassCustomProtocolHandlers = bypassCustomProtocolHandlers;
  if (restarted) {
    (r as any)._urlLoaderOptions.referrer = '';
    (r as any)._urlLoaderOptions.origin = restarted.initiator ?? '';
  }

  const mode = modeHeader(req, origin);
  if (mode) r.setHeader('Sec-Fetch-Mode', mode);

  for (const [k, v] of req.headers) {
    r.setHeader(k, v);
  }

  r.on('response', (resp: IncomingMessage) => {
    if (locallyAborted) return;
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(resp.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            headers.append(k, toByteString(item));
          }
        } else if (typeof v === 'string') {
          headers.set(k, toByteString(v));
        }
      }
      const nullBodyStatus = [101, 204, 205, 304];
      const body =
        nullBodyStatus.includes(resp.statusCode) || req.method === 'HEAD'
          ? null
          : (Readable.toWeb(resp as unknown as Readable) as ReadableStream);
      const rResp = new Response(body, {
        headers,
        status: resp.statusCode,
        statusText: resp.statusMessage
      });
      (rResp as any).__original_resp = resp;
      // protocol.handle relays a Response that comes back untouched without
      // pumping its body through JS; it needs the loader and the exact stream.
      if (body) (rResp as any).__fetch = { request: r, body: rResp.body };
      p.resolve(rResp);
    } catch (err: any) {
      r.abort();
      p.reject(err);
    }
  });

  r.on('error', (err) => {
    p.reject(err);
  });

  // Writable.toWeb() has a measurable per-call cost, so only call it when there is a body.
  if (req.body) {
    req.body
      .pipeTo(Writable.toWeb(r as unknown as Writable))
      .then(() => r.end())
      .catch((err) => {
        locallyAborted = true;
        r.abort();
        p.reject(err);
      });
  } else {
    r.end();
  }

  return p.promise;
}
