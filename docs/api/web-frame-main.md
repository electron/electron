# webFrameMain

> Control web pages and iframes.

Process: [Main](../glossary.md#main-process)

The `webFrameMain` module can be used to lookup frames across existing
[`WebContents`](web-contents.md) instances. Navigation events are the common
use case.

```js
const { BrowserWindow, webFrameMain } = require('electron')

const win = new BrowserWindow({ width: 800, height: 1500 })
win.loadURL('https://twitter.com')

win.webContents.on(
  'did-frame-navigate',
  (event, url, httpResponseCode, httpStatusText, isMainFrame, frameProcessId, frameRoutingId) => {
    const frame = webFrameMain.fromId(frameProcessId, frameRoutingId)
    if (frame) {
      const code = 'document.body.innerHTML = document.body.innerHTML.replaceAll("heck", "h*ck")'
      frame.executeJavaScript(code)
    }
  }
)
```

You can also access frames of existing pages by using the `mainFrame` property
of [`WebContents`](web-contents.md).

```js
const { BrowserWindow } = require('electron')

async function main() {
  const win = new BrowserWindow({ width: 800, height: 600 })
  await win.loadURL('https://reddit.com')

  const youtubeEmbeds = win.webContents.mainFrame.frames.filter((frame) => {
    try {
      const url = new URL(frame.url)
      return url.host === 'www.youtube.com'
    } catch {
      return false
    }
  })

  console.log(youtubeEmbeds)
}

main()
```

## Methods

These methods can be accessed from the `webFrameMain` module:

### `webFrameMain.fromId(processId, routingId)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

* `processId` Integer - An `Integer` representing the internal ID of the process which owns the frame.
* `routingId` Integer - An `Integer` representing the unique frame ID in the
  current renderer process. Routing IDs can be retrieved from `WebFrameMain`
  instances (`frame.routingId`) and are also passed by frame
  specific `WebContents` navigation events (e.g. `did-frame-navigate`).

Returns `WebFrameMain | undefined` - A frame with the given process and routing IDs,
or `undefined` if there is no WebFrameMain associated with the given IDs.

### `webFrameMain.fromFrameToken(processId, frameToken)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/47850
```
-->

* `processId` Integer - An `Integer` representing the internal ID of the process which owns the frame.
* `frameToken` string - A `string` token identifying the unique frame. Can also
  be retrieved in the renderer process via
  [`webFrame.frameToken`](web-frame.md#webframeframetoken-readonly).

Returns `WebFrameMain | null` - A frame with the given process and frame token,
or `null` if there is no WebFrameMain associated with the given IDs.

## Class: WebFrameMain

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

Process: [Main](../glossary.md#main-process)<br />
_This class is not exported from the `'electron'` module. It is only available as a return value of other methods in the Electron API._

### Instance Events

#### Event: 'dom-ready'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/29290
```
-->

Emitted when the document is loaded.

#### Event: 'preconnect'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/55573
```
-->

Returns:

* `event` Event
* `preconnectUrl` string - The URL being requested for preconnection by the frame.
* `allowCredentials` boolean - True if the frame is requesting that the
  connection include credentials (see the
  [spec](https://w3c.github.io/resource-hints/#preconnect) for more details).

Emitted when this frame requests preconnection to a URL, generally due to
a [resource hint](https://w3c.github.io/resource-hints/).

### Instance Methods

#### `frame.executeJavaScript(code[, userGesture])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

* `code` string
* `userGesture` boolean (optional) - Default is `false`.

Returns `Promise<unknown>` - A promise that resolves with the result of the executed
code or is rejected if execution throws or results in a rejected promise.

Evaluates `code` in page.

In the browser window some HTML APIs like `requestFullScreen` can only be
invoked by a gesture from the user. Setting `userGesture` to `true` will remove
this limitation.

#### `frame.reload()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

Returns `boolean` - Whether the reload was initiated successfully. Only results in `false` when the frame has no history.

#### `frame.isDestroyed()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/43473
```
-->

Returns `boolean` - Whether the frame is destroyed.

#### `frame.send(channel, ...args)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/26807
```
-->

* `channel` string
* `...args` any[]

Send an asynchronous message to the renderer process via `channel`, along with
arguments. Arguments will be serialized with the [Structured Clone Algorithm][SCA],
just like [`postMessage`][], so prototype chains will not be included.
Sending Functions, Promises, Symbols, WeakMaps, or WeakSets will throw an exception.

The renderer process can handle the message by listening to `channel` with the
[`ipcRenderer`](ipc-renderer.md) module.

#### `frame.postMessage(channel, message, [transfer])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/26807
```
-->

* `channel` string
* `message` any
* `transfer` MessagePortMain[] (optional)

Send a message to the renderer process, optionally transferring ownership of
zero or more [`MessagePortMain`][] objects.

The transferred `MessagePortMain` objects will be available in the renderer
process by accessing the `ports` property of the emitted event. When they
arrive in the renderer, they will be native DOM `MessagePort` objects.

For example:

```js
// Main process
const win = new BrowserWindow()
const { port1, port2 } = new MessageChannelMain()
win.webContents.mainFrame.postMessage('port', { message: 'hello' }, [port1])

// Renderer process
ipcRenderer.on('port', (e, msg) => {
  const [port] = e.ports
  // ...
})
```

#### `frame.collectJavaScriptCallStack()` _Experimental_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/44204
```
-->

Returns `Promise<string> | Promise<void>` - A promise that resolves with the currently running JavaScript call
stack. If no JavaScript runs in the frame, the promise will never resolve. In cases where the call stack is
otherwise unable to be collected, it will return `undefined`.

This can be useful to determine why the frame is unresponsive in cases where there's long-running JavaScript.
For more information, see the [proposed Crash Reporting API.](https://wicg.github.io/crash-reporting/)

```js
const { app } = require('electron')

app.commandLine.appendSwitch('enable-features', 'DocumentPolicyIncludeJSCallStacksInCrashReports')

app.on('web-contents-created', (_, webContents) => {
  webContents.on('unresponsive', async () => {
    // Interrupt execution and collect call stack from unresponsive renderer
    const callStack = await webContents.mainFrame.collectJavaScriptCallStack()
    console.log('Renderer unresponsive\n', callStack)
  })
})
```

#### `frame.copyVideoFrameAt(x, y)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/48149
```
-->

* `x` Integer
* `y` Integer

When executed on a video media element, copies the frame at (x, y) to the clipboard.

#### `frame.saveVideoFrameAs(x, y)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/48149
```
-->

* `x` Integer
* `y` Integer

When executed on a video media element, shows a save dialog and saves the frame at (x, y) to disk.

#### `frame.printToPDF(options)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/52439
```
-->

* `options` [PrintToPDFOptions](structures/print-to-pdf-options.md?inline)

Returns `Promise<Buffer>` - Resolves with the generated PDF data.

Prints the frame's web page as PDF.

Unlike [`webContents.printToPDF`](web-contents.md#contentsprinttopdfoptions),
this method prints only the contents of the frame it is called on. This can be
used to print an individual `<iframe>` from the main process.

The `landscape` will be ignored if `@page` CSS at-rule is used in the web page.

An example of printing an iframe to PDF:

```js
const { app, BrowserWindow } = require('electron')

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

app.whenReady().then(() => {
  const win = new BrowserWindow()
  win.loadFile('page-with-iframe.html')

  win.webContents.on('did-finish-load', () => {
    const pdfPath = path.join(os.homedir(), 'Desktop', 'iframe.pdf')
    const iframe = win.webContents.mainFrame.frames[0]
    iframe
      .printToPDF({})
      .then((data) => {
        fs.writeFile(pdfPath, data, (error) => {
          if (error) throw error
          console.log(`Wrote PDF successfully to ${pdfPath}`)
        })
      })
      .catch((error) => {
        console.log(`Failed to write PDF to ${pdfPath}: `, error)
      })
  })
})
```

See [Page.printToPdf](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-printToPDF) for more information.

### Instance Properties

#### `frame.ipc` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/34959
```
-->

An [`IpcMain`](ipc-main.md) instance scoped to the frame.

IPC messages sent with `ipcRenderer.send`, `ipcRenderer.sendSync` or
`ipcRenderer.postMessage` will be delivered in the following order:

1. `contents.on('ipc-message')`
2. `contents.mainFrame.on(channel)`
3. `contents.ipc.on(channel)`
4. `ipcMain.on(channel)`

Handlers registered with `invoke` will be checked in the following order. The
first one that is defined will be called, the rest will be ignored.

1. `contents.mainFrame.handle(channel)`
2. `contents.handle(channel)`
3. `ipcMain.handle(channel)`

In most cases, only the main frame of a WebContents can send or receive IPC
messages. However, if the `nodeIntegrationInSubFrames` option is enabled, it is
possible for child frames to send and receive IPC messages also. The
[`WebContents.ipc`](web-contents.md#contentsipc-readonly) interface may be more
convenient when `nodeIntegrationInSubFrames` is not enabled.

#### `frame.url` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

A `string` representing the current URL of the frame.

#### `frame.origin` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/35438
```
-->

A `string` representing the current origin of the frame, serialized according
to [RFC 6454](https://www.rfc-editor.org/rfc/rfc6454). This may be different
from the URL. For instance, if the frame is a child window opened to
`about:blank`, then `frame.origin` will return the parent frame's origin, while
`frame.url` will return the empty string. Pages without a scheme/host/port
triple origin will have the serialized origin of `"null"` (that is, the string
containing the letters n, u, l, l).

#### `frame.top` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

A `WebFrameMain | null` representing top frame in the frame hierarchy to which `frame`
belongs.

#### `frame.parent` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

A `WebFrameMain | null` representing parent frame of `frame`, the property would be
`null` if `frame` is the top frame in the frame hierarchy.

#### `frame.frames` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

A `WebFrameMain[]` collection containing the direct descendents of `frame`.

#### `frame.framesInSubtree` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

A `WebFrameMain[]` collection containing every frame in the subtree of `frame`,
including itself. This can be useful when traversing through all frames.

#### `frame.frameTreeNodeId` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

An `Integer` representing the id of the frame's internal FrameTreeNode
instance. This id is browser-global and uniquely identifies a frame that hosts
content. The identifier is fixed at the creation of the frame and stays
constant for the lifetime of the frame. When the frame is removed, the id is
not used again.

#### `frame.name` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/26093
```
-->

A `string` representing the frame name.

#### `frame.frameToken` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/47616
```
-->

A `string` which uniquely identifies the frame within its associated renderer
process. This is equivalent to [`webFrame.frameToken`](web-frame.md#webframeframetoken-readonly).

#### `frame.documentId` _Readonly_

A `string` which uniquely identifies the document loaded in the frame. The
identifier changes when the frame navigates to a new document and stays the same
across same-document navigations, such as a change to the URL fragment.

This is the `documentId` that Chrome extension APIs use, for example
[`MessageSender.documentId`](https://developer.chrome.com/docs/extensions/reference/api/runtime#type-MessageSender)
in `chrome.runtime.onMessage`.

#### `frame.osProcessId` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/26093
```
-->

An `Integer` representing the operating system `pid` of the process which owns this frame.

#### `frame.processId` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

An `Integer` representing the Chromium internal `pid` of the process which owns this frame.
This is not the same as the OS process ID; to read that use `frame.osProcessId`.

#### `frame.routingId` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

An `Integer` representing the unique frame id in the current renderer process.
Distinct `WebFrameMain` instances that refer to the same underlying frame will
have the same `routingId`.

#### `frame.visibilityState` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/28706
```
-->

A `string` representing the [visibility state](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilityState) of the frame.

See also how the [Page Visibility API](browser-window.md#page-visibility) is affected by other Electron APIs.

#### `frame.detached` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/43473
```
-->

A `Boolean` representing whether the frame is detached from the frame tree. If a frame is accessed
while the corresponding page is running any [`pagehide`][pagehide] or [`unload`][unload] listeners, it may become detached as the
newly navigated page replaced it in the frame tree.

[SCA]: https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm
[`postMessage`]: https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage
[`MessagePortMain`]: message-port-main.md
[pagehide]: https://developer.mozilla.org/en-US/docs/Web/API/Window/pagehide_event
[unload]: https://developer.mozilla.org/en-US/docs/Web/API/Window/unload_event
