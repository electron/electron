import { allowAnyProtocol, type IncomingMessage, toByteString } from '@electron/internal/common/api/net-client-request';

import { ClientRequestConstructorOptions, ClientRequest, Session as SessionT } from 'electron/main';

import { Readable, Writable, isReadable } from 'stream';

// ResponseInit cannot supply the URL list. Let Undici clone the body and
// headers, then restore the URL information on the new Response as well.
function cloneResponse(this: Response) {
  // The global Response constructor may have changed since the fetch.
  const clone = Object.getPrototypeOf(this)?.clone;
  // An object inheriting from this response would recurse into this method.
  if (typeof clone !== 'function' || clone === cloneResponse) {
    throw new TypeError('Illegal invocation');
  }
  return setResponseURL(clone.call(this), this.url, this.redirected);
}

function setResponseURL(response: Response, url: string, redirected: boolean) {
  return Object.defineProperties(response, {
    url: { value: url, configurable: true },
    redirected: { value: redirected, configurable: true },
    clone: { value: cloneResponse, writable: true, configurable: true }
  });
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

export function fetchWithSession(
  input: RequestInfo,
  init: (RequestInit & { bypassCustomProtocolHandlers?: boolean }) | undefined,
  session: SessionT | undefined,
  request: (options: ClientRequestConstructorOptions | string) => ClientRequest
) {
  const p = createDeferredPromise<Response>();
  let req: Request;
  try {
    req = new Request(input, init);
  } catch (e: any) {
    p.reject(e);
    return p.promise;
  }

  if (req.signal.aborted) {
    // 1. Abort the fetch() call with p, request, null, and
    //    requestObject’s signal’s abort reason.
    const error = (req.signal as any).reason ?? new DOMException('The operation was aborted.', 'AbortError');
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

  let locallyAborted = false;
  req.signal.addEventListener(
    'abort',
    () => {
      // 1. Set locallyAborted to true.
      locallyAborted = true;

      // 2. Abort the fetch() call with p, request, responseObject,
      //    and requestObject’s signal’s abort reason.
      const error = (req.signal as any).reason ?? new DOMException('The operation was aborted.', 'AbortError');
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

  const origin = req.headers.get('origin') ?? undefined;
  // We can't set credentials to same-origin unless there's an origin set.
  const credentials = req.credentials === 'same-origin' && !origin ? 'include' : req.credentials;

  const r = request(
    allowAnyProtocol({
      session,
      method: req.method,
      url: req.url,
      origin,
      credentials,
      cache: req.cache,
      referrerPolicy: req.referrerPolicy,
      redirect: req.redirect
    })
  );

  (r as any)._urlLoaderOptions.bypassCustomProtocolHandlers = !!init?.bypassCustomProtocolHandlers;

  // cors is the default mode, but we can't set mode=cors without an origin.
  if (req.mode && (req.mode !== 'cors' || origin)) {
    r.setHeader('Sec-Fetch-Mode', req.mode);
  }

  for (const [k, v] of req.headers) {
    r.setHeader(k, v);
  }

  let redirected = false;
  r.once('redirect', () => {
    redirected = true;
  });

  r.on('response', (message) => {
    if (locallyAborted) return;
    try {
      const resp = message as IncomingMessage;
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
          : (Readable.toWeb(resp) as ReadableStream);
      const rResp = new Response(body, {
        headers,
        status: resp.statusCode,
        statusText: resp.statusMessage
      });
      setResponseURL(rResp, resp._finalUrl.split('#', 1)[0], redirected);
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
