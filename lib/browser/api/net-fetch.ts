import { allowAnyProtocol, toByteString } from '@electron/internal/common/api/net-client-request';

import { ClientRequestConstructorOptions, ClientRequest, IncomingMessage, Session as SessionT } from 'electron/main';

import { Readable, Writable, isReadable } from 'stream';

function toResponseHeaders(values: Record<string, string | string[]>) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(values)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, toByteString(item));
      }
    } else if (typeof value === 'string') {
      headers.set(name, toByteString(value));
    }
  }
  return headers;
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

  if (req.redirect === 'manual') {
    r.once('redirect', (status, _method, _url, headers) => {
      if (locallyAborted) return;
      // Stop the loader synchronously before ClientRequest treats the
      // unfollowed redirect as an error. The redirect event has no body.
      r.abort();
      try {
        p.resolve(new Response(null, { status, headers: toResponseHeaders(headers) }));
      } catch (err: any) {
        p.reject(err);
      }
    });
  }

  r.on('response', (resp: IncomingMessage) => {
    if (locallyAborted) return;
    try {
      const headers = toResponseHeaders(resp.headers);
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
