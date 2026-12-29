/* global chrome */

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.requestHeaders) {
      details.requestHeaders.push({ name: 'foo', value: 'bar' });
    }
    return { requestHeaders: details.requestHeaders };
  },
  { urls: ['ws://127.0.0.1:*/*'] },
  ['blocking', 'requestHeaders']
);
