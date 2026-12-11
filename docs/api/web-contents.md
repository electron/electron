# webContents

> Render and control web pages.

Process: [Main](../glossary.md#main-process)

`webContents` is an [EventEmitter][event-emitter].
It is responsible for rendering and controlling a web page and is a property of
the [`BrowserWindow`](browser-window.md) object. An example of accessing the
`webContents` object:

```js
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({ width: 800, height: 1500 })
win.loadURL('https://github.com')

const contents = win.webContents
console.log(contents)
```

## Navigation Events

Several events can be used to monitor navigations as they occur within a `webContents`.

### Document Navigations

When a `webContents` navigates to another page (as opposed to an [in-page navigation](web-contents.md#in-page-navigation)), the following events will be fired.

* [`did-start-navigation`](web-contents.md#event-did-start-navigation)
* [`will-frame-navigate`](web-contents.md#event-will-frame-navigate)
* [`will-navigate`](web-contents.md#event-will-navigate) (only fired when main frame navigates)
* [`will-redirect`](web-contents.md#event-will-redirect) (only fired when a redirect happens during navigation)
* [`did-redirect-navigation`](web-contents.md#event-did-redirect-navigation) (only fired when a redirect happens during navigation)
* [`did-frame-navigate`](web-contents.md#event-did-frame-navigate)
* [`did-navigate`](web-contents.md#event-did-navigate) (only fired when main frame navigates)

Subsequent events will not fire if `event.preventDefault()` is called on any of the cancellable events.

### In-page Navigation

In-page navigations don't cause the page to reload, but instead navigate to a location within the current page. These events are not cancellable. For an in-page navigations, the following events will fire in this order:

* [`did-start-navigation`](web-contents.md#event-did-start-navigation)
* [`did-navigate-in-page`](web-contents.md#event-did-navigate-in-page)

### Frame Navigation

The [`will-navigate`](web-contents.md#event-will-navigate) and [`did-navigate`](web-contents.md#event-did-navigate) events only fire when the [mainFrame](web-contents.md#contentsmainframe-readonly) navigates.
If you want to also observe navigations in `<iframe>`s, use [`will-frame-navigate`](web-contents.md#event-will-frame-navigate) and [`did-frame-navigate`](web-contents.md#event-did-frame-navigate) events.

## Methods

These methods can be accessed from the `webContents` module:

```js
const { webContents } = require('electron')

console.log(webContents)
```

### `webContents.getAllWebContents()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6489
```
-->

Returns `WebContents[]` - An array of all `WebContents` instances. This will contain web contents
for all windows, webviews, opened DevTools, and DevTools extension background pages.

### `webContents.getFocusedWebContents()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6489
```
-->

Returns `WebContents | null` - The web contents that is focused in this application, otherwise
returns `null`.

### `webContents.fromId(id)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5711
```
-->

* `id` Integer

Returns `WebContents | undefined` - A WebContents instance with the given ID, or
`undefined` if there is no WebContents associated with the given ID.

### `webContents.fromFrame(frame)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/35140
```
-->

* `frame` WebFrameMain

Returns `WebContents | undefined` - A WebContents instance with the given WebFrameMain, or
`undefined` if there is no WebContents associated with the given WebFrameMain.

### `webContents.fromDevToolsTargetId(targetId)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/29399
```
-->

* `targetId` string - The Chrome DevTools Protocol [TargetID](https://chromedevtools.github.io/devtools-protocol/tot/Target/#type-TargetID) associated with the WebContents instance.

Returns `WebContents | undefined` - A WebContents instance with the given TargetID, or
`undefined` if there is no WebContents associated with the given TargetID.

When communicating with the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/),
it can be useful to lookup a WebContents instance based on its assigned TargetID.

```js
async function lookupTargetId(browserWindow) {
  const wc = browserWindow.webContents
  await wc.debugger.attach('1.3')
  const { targetInfo } = await wc.debugger.sendCommand('Target.getTargetInfo')
  const { targetId } = targetInfo
  const targetWebContents = await wc.fromDevToolsTargetId(targetId)
}
```

## Class: WebContents

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

> Render and control the contents of a BrowserWindow instance.

Process: [Main](../glossary.md#main-process)<br />
_This class is not exported from the `'electron'` module. It is only available as a return value of other methods in the Electron API._

### Instance Events

#### Event: 'did-finish-load'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Emitted when the navigation is done, i.e. the spinner of the tab has stopped
spinning, and the `onload` event was dispatched.

#### Event: 'did-fail-load'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/740
changes:
  - pr-url: https://github.com/electron/electron/pull/55388
    description: "Added `frame` and the other load details to the event object; deprecated the arguments."
    breaking-changes-header: deprecated-arguments-in-did-fail-load-did-fail-provisional-load-did-frame-finish-load-did-frame-navigate-and-did-navigate-in-page-events-on-webcontents
```
-->

Returns:

* `details` Event\<\>
  * `errorCode` Integer - The [network error code](https://source.chromium.org/chromium/chromium/src/+/main:net/base/net_error_list.h).
  * `errorDescription` string - The name of the error, e.g. `ERR_NAME_NOT_RESOLVED`. May be empty.
  * `url` string - The URL that failed to load.
  * `isMainFrame` boolean - True if the load failed in a main frame.
  * `frame` WebFrameMain | null - The frame that failed to load.
    May be `null` if accessed after the frame has either navigated or been destroyed,
    or if the load failed without reaching a frame (e.g. `webContents.loadURL()` was
    passed an invalid URL).
* `errorCode` Integer _Deprecated_
* `errorDescription` string _Deprecated_
* `validatedURL` string _Deprecated_
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

This event is like `did-finish-load` but emitted when the load failed.
The full list of error codes and their meaning is available [here](https://source.chromium.org/chromium/chromium/src/+/main:net/base/net_error_list.h).

#### Event: 'did-fail-provisional-load'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3643
changes:
  - pr-url: https://github.com/electron/electron/pull/55388
    description: "Added `frame` and the other load details to the event object; deprecated the arguments."
    breaking-changes-header: deprecated-arguments-in-did-fail-load-did-fail-provisional-load-did-frame-finish-load-did-frame-navigate-and-did-navigate-in-page-events-on-webcontents
```
-->

Returns:

* `details` Event\<\>
  * `errorCode` Integer - The [network error code](https://source.chromium.org/chromium/chromium/src/+/main:net/base/net_error_list.h).
  * `errorDescription` string - The name of the error, e.g. `ERR_ABORTED`.
  * `url` string - The URL that failed to load.
  * `isMainFrame` boolean - True if the load failed in a main frame.
  * `frame` WebFrameMain | null - The frame that failed to load.
    May be `null` if accessed after the frame has either navigated or been destroyed.
* `errorCode` Integer _Deprecated_
* `errorDescription` string _Deprecated_
* `validatedURL` string _Deprecated_
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

This event is like `did-fail-load` but emitted when the load was cancelled
(e.g. `window.stop()` was invoked).

#### Event: 'did-frame-finish-load'

<!--
```YAML history
changes:
  - pr-url: https://github.com/electron/electron/pull/55388
    description: "Added `frame` and `isMainFrame` to the event object; deprecated the arguments."
    breaking-changes-header: deprecated-arguments-in-did-fail-load-did-fail-provisional-load-did-frame-finish-load-did-frame-navigate-and-did-navigate-in-page-events-on-webcontents
```
-->

Returns:

* `details` Event\<\>
  * `isMainFrame` boolean - True if the frame is a main frame.
  * `frame` WebFrameMain | null - The frame that finished loading.
    May be `null` if accessed after the frame has either navigated or been destroyed.
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

Emitted when a frame has done navigation.

#### Event: 'did-start-loading'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Corresponds to the points in time when the spinner of the tab started spinning.

#### Event: 'did-stop-loading'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Corresponds to the points in time when the spinner of the tab stopped spinning.

#### Event: 'dom-ready'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1525
```
-->

Emitted when the document in the top-level frame is loaded.

#### Event: 'page-title-updated'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3645
```
-->

Returns:

* `event` Event
* `title` string
* `explicitSet` boolean

Fired when page title is set during navigation. `explicitSet` is false when
title is synthesized from file url.

#### Event: 'page-favicon-updated'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1438
```
-->

Returns:

* `event` Event
* `favicons` string[] - Array of URLs.

Emitted when page receives favicon urls.

#### Event: 'content-bounds-updated'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/35533
```
-->

Returns:

* `event` Event
* `bounds` [Rectangle](structures/rectangle.md) - requested new content bounds

Emitted when the page calls `window.moveTo`, `window.resizeTo` or related APIs.

By default, this will move the window. To prevent that behavior, call
`event.preventDefault()`.

#### Event: 'did-create-window'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/24517
```
-->

Returns:

* `window` BrowserWindow
* `details` Object
  * `url` string - URL for the created window.
  * `frameName` string - Name given to the created window in the
     `window.open()` call.
  * `options` [BrowserWindowConstructorOptions](structures/browser-window-options.md) - The options used to create the
    BrowserWindow. They are merged in increasing precedence: parsed options
    from the `features` string from `window.open()`, security-related
    webPreferences inherited from the parent, and options given by
    [`webContents.setWindowOpenHandler`](web-contents.md#contentssetwindowopenhandlerhandler).
    Unrecognized options are not filtered out.
  * `referrer` [Referrer](structures/referrer.md) - The referrer that will be
    passed to the new window. May or may not result in the `Referer` header
    being sent, depending on the referrer policy.
  * `postBody` [PostBody](structures/post-body.md) (optional) - The post data
    that will be sent to the new window, along with the appropriate headers
    that will be set. If no post data is to be sent, the value will be `null`.
    Only defined when the window is being created by a form that set
    `target=_blank`.
  * `disposition` string - Can be `default`, `foreground-tab`,
    `background-tab`, `new-window` or `other`. Corresponds to the manner
    an associated link was clicked. See Chromium's
    [WindowOpenDisposition](https://source.chromium.org/chromium/chromium/src/+/main:ui/base/window_open_disposition.h).
    * `default` - Indicates Chromium deems in-window navigation valid
      for a window open call.
    * `foreground-tab` - Corresponds to a left click or shift + middle click.
    * `background-tab` - Corresponds to a middle click or ctrl/cmd + click.
    * `new-window` - Corresponds to a shift + left click.
    * `other` - A catch-all for the remaining Chromium dispositions not
      handled by Electron.

Emitted _after_ successful creation of a window via `window.open` in the renderer.
Not emitted if the creation of the window is canceled from
[`webContents.setWindowOpenHandler`](web-contents.md#contentssetwindowopenhandlerhandler).

See [`window.open()`](window-open.md) for more details and how to use this in conjunction with `webContents.setWindowOpenHandler`.

#### Event: 'will-navigate'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/931
```
-->

Returns:

* `details` Event\<\>
  * `url` string - The URL the frame is navigating to.
  * `isSameDocument` boolean - This event does not fire for same document navigations using window.history api and reference fragment navigations.
    This property is always set to `false` for this event.
  * `isMainFrame` boolean - True if the navigation is taking place in a main frame.
  * `frame` WebFrameMain | null - The frame to be navigated.
    May be `null` if accessed after the frame has either navigated or been destroyed.
  * `initiator` WebFrameMain | null (optional) - The frame which initiated the
    navigation. This can be a parent frame (e.g. via `window.open` with a
    frame's name), a child frame (e.g. an unsandboxed iframe navigating its
    parent via `<a target="_top">`), or null if the navigation was not initiated
    by a frame. This can also be null if the initiating frame was deleted before
    the event was emitted.
* `url` string _Deprecated_
* `isInPlace` boolean _Deprecated_
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

Emitted when a user or the page wants to start navigation on the main frame. It can happen when
the `window.location` object is changed or a user clicks a link in the page.

This event will not emit when the navigation is started programmatically with
APIs like `webContents.loadURL` and `webContents.back`.

It is also not emitted for in-page navigations, such as clicking anchor links
or updating the `window.location.hash`. Use `did-navigate-in-page` event for
this purpose.

Calling `event.preventDefault()` will prevent the navigation.

#### Event: 'will-frame-navigate'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/34418
```
-->

Returns:

* `details` Event\<\>
  * `url` string - The URL the frame is navigating to.
  * `isSameDocument` boolean - This event does not fire for same document navigations using window.history api and reference fragment navigations.
    This property is always set to `false` for this event.
  * `isMainFrame` boolean - True if the navigation is taking place in a main frame.
  * `frame` WebFrameMain | null - The frame to be navigated.
    May be `null` if accessed after the frame has either navigated or been destroyed.
  * `initiator` WebFrameMain | null (optional) - The frame which initiated the
    navigation. This can be a parent frame (e.g. via `window.open` with a
    frame's name), a child frame (e.g. an unsandboxed iframe navigating its
    parent via `<a target="_top">`), or null if the navigation was not initiated
    by a frame. This can also be null if the initiating frame was deleted before
    the event was emitted.

Emitted when a user or the page wants to start navigation in any frame. It can happen when
the `window.location` object is changed or a user clicks a link in the page.

Unlike `will-navigate`, `will-frame-navigate` is fired when the main frame or any of its subframes attempts to navigate. When the navigation event comes from the main frame, `isMainFrame` will be `true`.

This event will not emit when the navigation is started programmatically with
APIs like `webContents.loadURL` and `webContents.back`.

It is also not emitted for in-page navigations, such as clicking anchor links
or updating the `window.location.hash`. Use `did-navigate-in-page` event for
this purpose.

Calling `event.preventDefault()` will prevent the navigation.

#### Event: 'did-start-navigation'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/12614
```
-->

Returns:

* `details` Event\<\>
  * `url` string - The URL the frame is navigating to.
  * `isSameDocument` boolean - Whether the navigation happened without changing
    document. Examples of same document navigations are reference fragment
    navigations, pushState/replaceState, and same page history navigation.
  * `isMainFrame` boolean - True if the navigation is taking place in a main frame.
  * `frame` WebFrameMain | null - The frame to be navigated.
    May be `null` if accessed after the frame has either navigated or been destroyed.
  * `initiator` WebFrameMain | null (optional) - The frame which initiated the
    navigation. This can be a parent frame (e.g. via `window.open` with a
    frame's name), a child frame (e.g. an unsandboxed iframe navigating its
    parent via `<a target="_top">`), or null if the navigation was not initiated
    by a frame. This can also be null if the initiating frame was deleted before
    the event was emitted.
* `url` string _Deprecated_
* `isInPlace` boolean _Deprecated_
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

Emitted when any frame (including main) starts navigating.

#### Event: 'will-redirect'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/13866
```
-->

Returns:

* `details` Event\<\>
  * `url` string - The URL the frame is navigating to.
  * `isSameDocument` boolean - Whether the navigation happened without changing
    document. Examples of same document navigations are reference fragment
    navigations, pushState/replaceState, and same page history navigation.
  * `isMainFrame` boolean - True if the navigation is taking place in a main frame.
  * `frame` WebFrameMain | null - The frame to be navigated.
    May be `null` if accessed after the frame has either navigated or been destroyed.
  * `initiator` WebFrameMain | null (optional) - The frame which initiated the
    navigation. This can be a parent frame (e.g. via `window.open` with a
    frame's name), a child frame (e.g. an unsandboxed iframe navigating its
    parent via `<a target="_top">`), or null if the navigation was not initiated
    by a frame. This can also be null if the initiating frame was deleted before
    the event was emitted.
* `url` string _Deprecated_
* `isInPlace` boolean _Deprecated_
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

Emitted when a server side redirect occurs during navigation.  For example a 302
redirect.

This event will be emitted after `did-start-navigation` and always before the
`did-redirect-navigation` event for the same navigation.

Calling `event.preventDefault()` will prevent the navigation (not just the
redirect).

#### Event: 'did-redirect-navigation'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/13866
```
-->

Returns:

* `details` Event\<\>
  * `url` string - The URL the frame is navigating to.
  * `isSameDocument` boolean - Whether the navigation happened without changing
    document. Examples of same document navigations are reference fragment
    navigations, pushState/replaceState, and same page history navigation.
  * `isMainFrame` boolean - True if the navigation is taking place in a main frame.
  * `frame` WebFrameMain | null - The frame to be navigated.
    May be `null` if accessed after the frame has either navigated or been destroyed.
  * `initiator` WebFrameMain | null (optional) - The frame which initiated the
    navigation. This can be a parent frame (e.g. via `window.open` with a
    frame's name), a child frame (e.g. an unsandboxed iframe navigating its
    parent via `<a target="_top">`), or null if the navigation was not initiated
    by a frame. This can also be null if the initiating frame was deleted before
    the event was emitted.
* `url` string _Deprecated_
* `isInPlace` boolean _Deprecated_
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

Emitted after a server side redirect occurs during navigation.  For example a 302
redirect.

This event cannot be prevented, if you want to prevent redirects you should
check out the `will-redirect` event above.

#### Event: 'did-navigate'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3981
```
-->

Returns:

* `event` Event
* `url` string
* `httpResponseCode` Integer - -1 for non HTTP navigations
* `httpStatusText` string - empty for non HTTP navigations

Emitted when a main frame navigation is done.

This event is not emitted for in-page navigations, such as clicking anchor links
or updating the `window.location.hash`. Use `did-navigate-in-page` event for
this purpose.

#### Event: 'did-frame-navigate'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/12723
changes:
  - pr-url: https://github.com/electron/electron/pull/55388
    description: "Added `frame` and the other navigation details to the event object; deprecated the arguments."
    breaking-changes-header: deprecated-arguments-in-did-fail-load-did-fail-provisional-load-did-frame-finish-load-did-frame-navigate-and-did-navigate-in-page-events-on-webcontents
```
-->

Returns:

* `details` Event\<\>
  * `url` string - The URL the frame navigated to.
  * `httpResponseCode` Integer - The HTTP response status code, or `-1` for non HTTP navigations.
  * `httpStatusText` string - The HTTP response status text. Empty for non HTTP navigations.
  * `isMainFrame` boolean - True if the navigation took place in a main frame.
  * `frame` WebFrameMain | null - The frame that navigated.
    May be `null` if accessed after the frame has either navigated or been destroyed.
* `url` string _Deprecated_
* `httpResponseCode` Integer _Deprecated_ - -1 for non HTTP navigations
* `httpStatusText` string _Deprecated_ - empty for non HTTP navigations
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

Emitted when any frame navigation is done.

This event is not emitted for in-page navigations, such as clicking anchor links
or updating the `window.location.hash`. Use `did-navigate-in-page` event for
this purpose.

#### Event: 'did-navigate-in-page'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3975
changes:
  - pr-url: https://github.com/electron/electron/pull/55388
    description: "Added `frame` and the other navigation details to the event object; deprecated the arguments."
    breaking-changes-header: deprecated-arguments-in-did-fail-load-did-fail-provisional-load-did-frame-finish-load-did-frame-navigate-and-did-navigate-in-page-events-on-webcontents
```
-->

Returns:

* `details` Event\<\>
  * `url` string - The URL the frame navigated to.
  * `isMainFrame` boolean - True if the navigation took place in a main frame.
  * `frame` WebFrameMain | null - The frame that navigated.
    May be `null` if accessed after the frame has either navigated or been destroyed.
* `url` string _Deprecated_
* `isMainFrame` boolean _Deprecated_
* `frameProcessId` Integer _Deprecated_
* `frameRoutingId` Integer _Deprecated_

Emitted when an in-page navigation happened in any frame.

When in-page navigation happens, the page URL changes but does not cause
navigation outside of the page. Examples of this occurring are when anchor links
are clicked or when the DOM `hashchange` event is triggered.

#### Event: 'will-prevent-unload'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/9331
```
-->

Returns:

* `event` Event

Emitted when a `beforeunload` event handler is attempting to cancel a page unload.

Calling `event.preventDefault()` will ignore the `beforeunload` event handler
and allow the page to be unloaded.

```js
const { BrowserWindow, dialog } = require('electron')

const win = new BrowserWindow({ width: 800, height: 600 })
win.webContents.on('will-prevent-unload', (event) => {
  const choice = dialog.showMessageBoxSync(win, {
    type: 'question',
    buttons: ['Leave', 'Stay'],
    title: 'Do you want to leave this site?',
    message: 'Changes you made may not be saved.',
    defaultId: 0,
    cancelId: 1
  })
  const leave = choice === 0
  if (leave) {
    event.preventDefault()
  }
})
```

> [!NOTE]
> This will be emitted for `BrowserViews` but will _not_ be respected - this is because we have chosen not to tie the `BrowserView` lifecycle to its owning BrowserWindow should one exist per the [specification](https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event).

#### Event: 'render-process-gone'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/23096
```
-->

Returns:

* `event` Event
* `details` [RenderProcessGoneDetails](structures/render-process-gone-details.md)

Emitted when the renderer process unexpectedly disappears.  This is normally
because it was crashed or killed.

#### Event: 'unresponsive'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2051
```
-->

Emitted when the web page becomes unresponsive.

#### Event: 'responsive'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2051
```
-->

Emitted when the unresponsive web page becomes responsive again.

#### Event: 'destroyed'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Emitted when `webContents` is destroyed.

#### Event: 'input-event'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/35531
```
-->

Returns:

* `event` Event
* `inputEvent` [InputEvent](structures/input-event.md)

Emitted when an input event is sent to the WebContents. See
[InputEvent](structures/input-event.md) for details.

#### Event: 'before-input-event'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8143
```
-->

Returns:

* `event` Event
* `input` Object - Input properties.
  * `type` string - Either `keyUp` or `keyDown`.
  * `key` string - Equivalent to [KeyboardEvent.key][keyboardevent].
  * `code` string - Equivalent to [KeyboardEvent.code][keyboardevent].
  * `isAutoRepeat` boolean - Equivalent to [KeyboardEvent.repeat][keyboardevent].
  * `isComposing` boolean - Equivalent to [KeyboardEvent.isComposing][keyboardevent].
  * `shift` boolean - Equivalent to [KeyboardEvent.shiftKey][keyboardevent].
  * `control` boolean - Equivalent to [KeyboardEvent.controlKey][keyboardevent].
  * `alt` boolean - Equivalent to [KeyboardEvent.altKey][keyboardevent].
  * `meta` boolean - Equivalent to [KeyboardEvent.metaKey][keyboardevent].
  * `location` number - Equivalent to [KeyboardEvent.location][keyboardevent].
  * `modifiers` string[] - See [InputEvent.modifiers](structures/input-event.md).

Emitted before dispatching the `keydown` and `keyup` events in the page.
Calling `event.preventDefault` will prevent the page `keydown`/`keyup` events
and the menu shortcuts.

To only prevent the menu shortcuts, use
[`setIgnoreMenuShortcuts`](#contentssetignoremenushortcutsignore):

```js
const { app, BrowserWindow } = require('electron')

app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 800, height: 600 })

  win.webContents.on('before-input-event', (event, input) => {
    // Enable application menu keyboard shortcuts when Ctrl/Cmd are down.
    win.webContents.setIgnoreMenuShortcuts(!input.control && !input.meta)
  })
})
```

#### Event: 'before-mouse-event'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/47280
```
-->

Returns:

* `event` Event
* `mouse` [MouseInputEvent](structures/mouse-input-event.md)

Emitted before dispatching mouse events in the page.

Calling `event.preventDefault` will prevent the page mouse events.

```js
const { app, BrowserWindow } = require('electron')

app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 800, height: 600 })

  win.webContents.on('before-mouse-event', (event, mouse) => {
    // Prevent mouseDown events.
    if (mouse.type === 'mouseDown') {
      console.log(mouse)
      /*
      {
        type: 'mouseDown',
        clickCount: 1,
        movementX: 0,
        movementY: 0,
        button: 'left',
        x: 632.359375,
        y: 480.6875,
        globalX: 168.359375,
        globalY: 193.6875
      }
      */
      event.preventDefault()
    }
  })
})
```

#### Event: 'enter-html-full-screen'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1616
```
-->

Emitted when the window enters a full-screen state triggered by HTML API.

#### Event: 'leave-html-full-screen'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1616
```
-->

Emitted when the window leaves a full-screen state triggered by HTML API.

#### Event: 'zoom-changed'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/17747
```
-->

Returns:

* `event` Event
* `zoomDirection` string - Can be `in` or `out`.

Emitted when the user is requesting to change the zoom level using the mouse wheel.

#### Event: 'blur'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25873
```
-->

Emitted when the `WebContents` loses focus.

The `blur` event is also emitted when switching between windows or apps for the
`WebContents` that has focus within its window.

#### Event: 'focus'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25873
```
-->

Emitted when the `WebContents` gains focus.

The `focus` event is also emitted when switching between windows or apps for the
`WebContents` that has focus within its window.

#### Event: 'devtools-open-url'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/36774
```
-->

Returns:

* `event` Event
* `url` string - URL of the link that was clicked or selected.

Emitted when a link is clicked in DevTools or 'Open in new tab' is selected for a link in its context menu.

#### Event: 'devtools-search-query'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/41412
```
-->

Returns:

* `event` Event
* `query` string - text to query for.

Emitted when 'Search' is selected for text in its context menu.

#### Event: 'devtools-opened'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Emitted when DevTools is opened.

#### Event: 'devtools-closed'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Emitted when DevTools is closed.

#### Event: 'devtools-focused'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Emitted when DevTools is focused / opened.

#### Event: 'certificate-error'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3487
```
-->

Returns:

* `event` Event
* `url` string
* `error` string - The error code.
* `certificate` [Certificate](structures/certificate.md)
* `callback` Function
  * `isTrusted` boolean - Indicates whether the certificate can be considered trusted.
* `isMainFrame` boolean

Emitted when failed to verify the `certificate` for `url`.

The usage is the same with [the `certificate-error` event of `app`](app.md#event-certificate-error).

#### Event: 'select-client-certificate'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3487
```
-->

Returns:

* `event` Event
* `url` URL
* `certificateList` [Certificate[]](structures/certificate.md)
* `callback` Function
  * `certificate` [Certificate](structures/certificate.md) - Must be a certificate from the given list.

Emitted when a client certificate is requested.

The usage is the same with [the `select-client-certificate` event of `app`](app.md#event-select-client-certificate).

#### Event: 'login'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3250
```
-->

Returns:

* `event` Event
* `authenticationResponseDetails` Object
  * `url` URL
  * `pid` number
  * `isRequestForNavigation` boolean - Indicates whether the request is for a navigation.
  * `firstAuthAttempt` boolean - Indicates whether this is the first authentication attempt.
  * `responseHeaders` Record\<string, string | string[]\> (optional) - The headers returned in the response.
* `authInfo` Object
  * `isProxy` boolean
  * `scheme` string
  * `host` string
  * `port` Integer
  * `realm` string
* `callback` Function
  * `username` string (optional)
  * `password` string (optional)

Emitted when `webContents` wants to do basic auth.

The usage is the same with [the `login` event of `app`](app.md#event-login).

#### Event: 'found-in-page'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3855
```
-->

Returns:

* `event` Event
* `result` Object
  * `requestId` Integer
  * `activeMatchOrdinal` Integer - Position of the active match.
  * `matches` Integer - Number of Matches.
  * `selectionArea` Rectangle - Coordinates of first match region.
  * `finalUpdate` boolean

Emitted when a result is available for
[`webContents.findInPage`](#contentsfindinpagetext-options) request.

#### Event: 'media-started-playing'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3877
```
-->

Emitted when media starts playing.

#### Event: 'media-paused'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3877
```
-->

Emitted when media is paused or done playing.

#### Event: 'audio-state-changed'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/37366
```
-->

Returns:

* `event` Event\<\>
  * `audible` boolean - True if one or more frames or child `webContents` are emitting audio.

Emitted when media becomes audible or inaudible.

#### Event: 'did-change-theme-color'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3900
```
-->

Returns:

* `event` Event
* `color` (string | null) - Theme color is in format of '#rrggbb'. It is `null` when no theme color is set.

Emitted when a page's theme color changes. This is usually due to encountering
a meta tag:

```html
<meta name='theme-color' content='#ff0000'>
```

#### Event: 'update-target-url'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5903
```
-->

Returns:

* `event` Event
* `url` string

Emitted when mouse moves over a link or the keyboard moves the focus to a link.

#### Event: 'cursor-changed'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/4288
```
-->

Returns:

* `event` Event
* `type` string
* `image` [NativeImage](native-image.md) (optional)
* `scale` Float (optional) - scaling factor for the custom cursor.
* `size` [Size](structures/size.md) (optional) - the size of the `image`.
* `hotspot` [Point](structures/point.md) (optional) - coordinates of the custom cursor's hotspot.

Emitted when the cursor's type changes. The `type` parameter can be `pointer`,
`crosshair`, `hand`, `text`, `wait`, `help`, `e-resize`, `n-resize`, `ne-resize`,
`nw-resize`, `s-resize`, `se-resize`, `sw-resize`, `w-resize`, `ns-resize`, `ew-resize`,
`nesw-resize`, `nwse-resize`, `col-resize`, `row-resize`, `m-panning`, `m-panning-vertical`,
`m-panning-horizontal`, `e-panning`, `n-panning`, `ne-panning`, `nw-panning`, `s-panning`,
`se-panning`, `sw-panning`, `w-panning`, `move`, `vertical-text`, `cell`, `context-menu`,
`alias`, `progress`, `nodrop`, `copy`, `none`, `not-allowed`, `zoom-in`, `zoom-out`, `grab`,
`grabbing`, `custom`, `null`, `drag-drop-none`, `drag-drop-move`, `drag-drop-copy`,
`drag-drop-link`, `ns-no-resize`, `ew-no-resize`, `nesw-no-resize`, `nwse-no-resize`,
or `default`.

If the `type` parameter is `custom`, the `image` parameter will hold the custom
cursor image in a [`NativeImage`](native-image.md), and `scale`, `size` and `hotspot` will hold
additional information about the custom cursor.

#### Event: 'context-menu'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5379
```
-->

Returns:

* `event` Event
* `params` Object
  * `x` Integer - x coordinate.
  * `y` Integer - y coordinate.
  * `frame` WebFrameMain | null - Frame from which the context menu was invoked.
    May be `null` if accessed after the frame has either navigated or been destroyed.
  * `linkURL` string - URL of the link that encloses the node the context menu
    was invoked on.
  * `linkText` string - Text associated with the link. May be an empty
    string if the contents of the link are an image.
  * `pageURL` string - URL of the top level page that the context menu was
    invoked on.
  * `frameURL` string - URL of the subframe that the context menu was invoked
    on.
  * `srcURL` string - Source URL for the element that the context menu
    was invoked on. Elements with source URLs are images, audio and video.
  * `mediaType` string - Type of the node the context menu was invoked on. Can
    be `none`, `image`, `audio`, `video`, `canvas`, `file` or `plugin`.
  * `hasImageContents` boolean - Whether the context menu was invoked on an image
    which has non-empty contents.
  * `isEditable` boolean - Whether the context is editable.
  * `selectionText` string - Text of the selection that the context menu was
    invoked on.
  * `titleText` string - Title text of the selection that the context menu was
    invoked on.
  * `altText` string - Alt text of the selection that the context menu was
    invoked on.
  * `suggestedFilename` string - Suggested filename to be used when saving file through 'Save
    Link As' option of context menu.
  * `selectionRect` [Rectangle](structures/rectangle.md) - Rect representing the coordinates in the document space of the selection.
  * `selectionStartOffset` number - Start position of the selection text.
  * `referrerPolicy` [Referrer](structures/referrer.md) - The referrer policy of the frame on which the menu is invoked.
  * `misspelledWord` string - The misspelled word under the cursor, if any.
  * `dictionarySuggestions` string[] - An array of suggested words to show the
    user to replace the `misspelledWord`.  Only available if there is a misspelled
    word and spellchecker is enabled.
  * `frameCharset` string - The character encoding of the frame on which the
    menu was invoked.
  * `formControlType` string - The source that the context menu was invoked on.
    Possible values include `none`, `button-button`, `field-set`,
    `input-button`, `input-checkbox`, `input-color`, `input-date`,
    `input-datetime-local`, `input-email`, `input-file`, `input-hidden`,
    `input-image`, `input-month`, `input-number`, `input-password`, `input-radio`,
    `input-range`, `input-reset`, `input-search`, `input-submit`, `input-telephone`,
    `input-text`, `input-time`, `input-url`, `input-week`, `output`, `range-group`,
    `reset-button`, `select-list`, `select-multiple`, `select-one`,
    `submit-button`, and `text-area`.
  * `spellcheckEnabled` boolean - If the context is editable, whether or not spellchecking is enabled.
  * `menuSourceType` string - Input source that invoked the context menu.
    Can be `none`, `mouse`, `keyboard`, `touch`, `touchMenu`, `longPress`, `longTap`, `touchHandle`, `stylus`, `adjustSelection`, or `adjustSelectionReset`.
  * `mediaFlags` Object - The flags for the media element the context menu was
    invoked on.
    * `inError` boolean - Whether the media element has crashed.
    * `isPaused` boolean - Whether the media element is paused.
    * `isMuted` boolean - Whether the media element is muted.
    * `hasAudio` boolean - Whether the media element has audio.
    * `isLooping` boolean - Whether the media element is looping.
    * `isControlsVisible` boolean - Whether the media element's controls are
      visible.
    * `canToggleControls` boolean - Whether the media element's controls are
      toggleable.
    * `canPrint` boolean - Whether the media element can be printed.
    * `canSave` boolean - Whether or not the media element can be downloaded.
    * `canShowPictureInPicture` boolean - Whether the media element can show picture-in-picture.
    * `isShowingPictureInPicture` boolean - Whether the media element is currently showing picture-in-picture.
    * `canRotate` boolean - Whether the media element can be rotated.
    * `canLoop` boolean - Whether the media element can be looped.
  * `editFlags` Object - These flags indicate whether the renderer believes it
    is able to perform the corresponding action.
    * `canUndo` boolean - Whether the renderer believes it can undo.
    * `canRedo` boolean - Whether the renderer believes it can redo.
    * `canCut` boolean - Whether the renderer believes it can cut.
    * `canCopy` boolean - Whether the renderer believes it can copy.
    * `canPaste` boolean - Whether the renderer believes it can paste.
    * `canDelete` boolean - Whether the renderer believes it can delete.
    * `canSelectAll` boolean - Whether the renderer believes it can select all.
    * `canEditRichly` boolean - Whether the renderer believes it can edit text richly.

Emitted when there is a new context menu that needs to be handled.

#### Event: 'select-bluetooth-device'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5781
```
-->

Returns:

* `event` Event
* `devices` [BluetoothDevice[]](structures/bluetooth-device.md)
* `callback` Function
  * `deviceId` string

Emitted when a bluetooth device needs to be selected when a call to
`navigator.bluetooth.requestDevice` is made. `callback` should be called with
the `deviceId` of the device to be selected.  Passing an empty string to
`callback` will cancel the request.

If no event listener is added for this event, all bluetooth requests will be cancelled.

If `event.preventDefault` is not called when handling this event, the first available
device will be automatically selected.

Due to the nature of bluetooth, scanning for devices when
`navigator.bluetooth.requestDevice` is called may take time and will cause
`select-bluetooth-device` to fire multiple times until `callback` is called
with either a device id or an empty string to cancel the request.

```js title='main.js'
const { app, BrowserWindow } = require('electron')

let win = null

app.whenReady().then(() => {
  win = new BrowserWindow({ width: 800, height: 600 })
  win.webContents.on('select-bluetooth-device', (event, deviceList, callback) => {
    event.preventDefault()
    const result = deviceList.find((device) => {
      return device.deviceName === 'test'
    })
    if (!result) {
      // The device wasn't found so we need to either wait longer (eg until the
      // device is turned on) or cancel the request by calling the callback
      // with an empty string.
      callback('')
    } else {
      callback(result.deviceId)
    }
  })
})
```

#### Event: 'paint'

<!--
```YAML history
changes:
  - pr-url: https://github.com/electron/electron/pull/53813
    description: "`image` now has the view's device scale factor, so `image.getSize()` is in DIPs."
    breaking-changes-header: behavior-changed-captured-page-images-have-the-pages-scale-factor
```
-->

Returns:

* `details` Event\<\>
  * `texture` [OffscreenSharedTexture](structures/offscreen-shared-texture.md) (optional) _Experimental_ - The GPU shared texture of the frame, when `webPreferences.offscreen.useSharedTexture` is `true`.
* `dirtyRect` [Rectangle](structures/rectangle.md)
* `image` [NativeImage](native-image.md) - The image data of the whole frame.

Emitted when a new frame is generated. Only the dirty area is passed in the buffer.
`image` has the view's device scale factor, so `image.getSize()` is in DIPs, while
`dirtyRect` is in the pixels of `image.toBitmap()`.

```js
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({ webPreferences: { offscreen: true } })
win.webContents.on('paint', (event, dirty, image) => {
  // updateBitmap(dirty, image.toBitmap())
})
win.loadURL('https://github.com')
```

When using shared texture (set `webPreferences.offscreen.useSharedTexture` to `true`) feature, you can pass the texture handle to external rendering pipeline without the overhead of
copying data between CPU and GPU memory, with Chromium's hardware acceleration support. This feature is helpful for high-performance rendering scenarios.

Only a limited number of textures can exist at the same time, so it's important that you call `texture.release()` as soon as you're done with the texture.
By managing the texture lifecycle by yourself, you can safely pass the `texture.textureInfo` to other processes through IPC.

More details can be found in the [offscreen rendering tutorial](../tutorial/offscreen-rendering.md). To learn about how to handle the texture in native code, refer to [offscreen rendering's code documentation](../../shell/browser/osr/README.md).

```js
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({ webPreferences: { offscreen: { useSharedTexture: true } } })
win.webContents.on('paint', async (e, dirty, image) => {
  if (e.texture) {
    // By managing lifecycle yourself, you can handle the event in async handler or pass the `e.texture.textureInfo`
    // to other processes (not `e.texture`, the `e.texture.release` function is not passable through IPC).
    await new Promise((resolve) => setTimeout(resolve, 50))

    // You can send the native texture handle to native code for importing into your rendering pipeline.
    // Read more at https://github.com/electron/electron/blob/main/shell/browser/osr/README.md
    // importTextureHandle(dirty, e.texture.textureInfo)

    // You must call `e.texture.release()` as soon as possible, before the underlying frame pool is drained.
    e.texture.release()
  }
})
win.loadURL('https://github.com')
```

#### Event: 'devtools-reload-page'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5119
```
-->

Emitted when the DevTools window instructs the webContents to reload

#### Event: 'will-attach-webview'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8584
```
-->

Returns:

* `event` Event
* `webPreferences` [WebPreferences](structures/web-preferences.md) - The web preferences that will be used by the guest
  page. This object can be modified to adjust the preferences for the guest
  page.
* `params` Record\<string, string\> - The other `<webview>` parameters such as the `src` URL.
  This object can be modified to adjust the parameters of the guest page.

Emitted when a `<webview>`'s web contents is being attached to this web
contents. Calling `event.preventDefault()` will destroy the guest page.

This event can be used to configure `webPreferences` for the `webContents`
of a `<webview>` before it's loaded, and provides the ability to set settings
that can't be set via `<webview>` attributes.

#### Event: 'did-attach-webview'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/10711
```
-->

Returns:

* `event` Event
* `webContents` WebContents - The guest web contents that is used by the
  `<webview>`.

Emitted when a `<webview>` has been attached to this web contents.

#### Event: 'console-message'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/11056
```
-->

Returns:

* `details` Event\<\>
  * `message` string - Message text
  * `level` string - Message severity.
    Possible values include `info`, `warning`, `error`, and `debug`.
  * `lineNumber` Integer - Line number in the log source
  * `sourceId` string - URL of the log source
  * `frame` WebFrameMain - Frame that logged the message

Emitted when the associated window logs a console message.

#### Event: 'preload-error'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16411
```
-->

Returns:

* `event` Event
* `preloadPath` string
* `error` Error

Emitted when the preload script `preloadPath` throws an unhandled exception `error`.

#### Event: 'ipc-message'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16468
```
-->

Returns:

* `event` [IpcMainEvent](structures/ipc-main-event.md)
* `channel` string
* `...args` any[]

Emitted when the renderer process sends an asynchronous message via `ipcRenderer.send()`.

See also [`webContents.ipc`](#contentsipc-readonly), which provides an [`IpcMain`](ipc-main.md)-like interface for responding to IPC messages specifically from this WebContents.

#### Event: 'ipc-message-sync'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16468
```
-->

Returns:

* `event` [IpcMainEvent](structures/ipc-main-event.md)
* `channel` string
* `...args` any[]

Emitted when the renderer process sends a synchronous message via `ipcRenderer.sendSync()`.

See also [`webContents.ipc`](#contentsipc-readonly), which provides an [`IpcMain`](ipc-main.md)-like interface for responding to IPC messages specifically from this WebContents.

#### Event: 'preferred-size-changed'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25874
```
-->

Returns:

* `event` Event
* `preferredSize` [Size](structures/size.md) - The minimum size needed to
  contain the layout of the document—without requiring scrolling.

Emitted when the `WebContents` preferred size has changed.

This event will only be emitted when `enablePreferredSizeMode` is set to `true`
in `webPreferences`.

#### Event: 'frame-created'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/29290
```
-->

Returns:

* `event` Event
* `details` Object
  * `frame` WebFrameMain | null - The created frame.
    May be `null` if accessed after the frame has either navigated or been destroyed.

Emitted when the [mainFrame](web-contents.md#contentsmainframe-readonly), an `<iframe>`, or a nested `<iframe>` is loaded within the page.

### Instance Methods

#### `contents.loadURL(url[, options])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3424
changes:
  - pr-url: https://github.com/electron/electron/pull/15855
    description: "This method now returns a Promise instead of using a callback function."
    breaking-changes-header: api-changed-callback-based-versions-of-promisified-apis
```
-->

* `url` string
* `options` Object (optional)
  * `httpReferrer` (string | [Referrer](structures/referrer.md)) (optional) - An HTTP Referrer url.
  * `userAgent` string (optional) - A user agent originating the request.
  * `extraHeaders` string (optional) - Extra headers separated by "\n".
  * `postData` ([UploadRawData](structures/upload-raw-data.md) | [UploadFile](structures/upload-file.md))[] (optional)
  * `baseURLForDataURL` string (optional) - Base url (with trailing path separator) for files to be loaded by the data url. This is needed only if the specified `url` is a data url and needs to load other files.

Returns `Promise<void>` - the promise will resolve when the page has finished loading
(see [`did-finish-load`](web-contents.md#event-did-finish-load)), and rejects
if the page fails to load (see
[`did-fail-load`](web-contents.md#event-did-fail-load)). A noop rejection handler is already attached, which avoids unhandled rejection errors. If the existing page has a beforeUnload handler, [`did-fail-load`](web-contents.md#event-did-fail-load) will be called unless [`will-prevent-unload`](web-contents.md#event-will-prevent-unload) is handled.

Loads the `url` in the window. The `url` must contain the protocol prefix,
e.g. the `http://` or `file://`. If the load should bypass http cache then
use the `pragma` header to achieve it.

```js
const win = new BrowserWindow()
const options = { extraHeaders: 'pragma: no-cache\n' }
win.webContents.loadURL('https://github.com', options)
```

#### `contents.loadFile(filePath[, options])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/11565
changes:
  - pr-url: https://github.com/electron/electron/pull/15855
    description: "This method now returns a Promise instead of using a callback function."
    breaking-changes-header: api-changed-callback-based-versions-of-promisified-apis
```
-->

* `filePath` string
* `options` Object (optional)
  * `query` Record\<string, string\> (optional) - Passed to `url.format()`.
  * `search` string (optional) - Passed to `url.format()`.
  * `hash` string (optional) - Passed to `url.format()`.

Returns `Promise<void>` - the promise will resolve when the page has finished loading
(see [`did-finish-load`](web-contents.md#event-did-finish-load)), and rejects
if the page fails to load (see [`did-fail-load`](web-contents.md#event-did-fail-load)).

Loads the given file in the window, `filePath` should be a path to
an HTML file relative to the root of your application.  For instance
an app structure like this:

```sh
| root
| - package.json
| - src
|   - main.js
|   - index.html
```

Would require code like this

```js
const win = new BrowserWindow()
win.loadFile('src/index.html')
```

#### `contents.downloadURL(url[, options])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3672
```
-->

* `url` string
* `options` Object (optional)
  * `headers` Record\<string, string\> (optional) - HTTP request headers.

Initiates a download of the resource at `url` without navigating. The
`will-download` event of `session` will be triggered.

#### `contents.getURL()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3424
```
-->

Returns `string` - The URL of the current web page.

```js
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({ width: 800, height: 600 })
win.loadURL('https://github.com').then(() => {
  const currentURL = win.webContents.getURL()
  console.log(currentURL)
})
```

#### `contents.getTitle()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Returns `string` - The title of the current web page.

#### `contents.isDestroyed()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3510
```
-->

Returns `boolean` - Whether the web page is destroyed.

#### `contents.close([opts])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/35509
```
-->

* `opts` Object (optional)
  * `waitForBeforeUnload` boolean - if true, fire the `beforeunload` event
    before closing the page. If the page prevents the unload, the WebContents
    will not be closed. The [`will-prevent-unload`](#event-will-prevent-unload)
    will be fired if the page requests prevention of unload.

Closes the page, as if the web content had called `window.close()`.

If the page is successfully closed (i.e. the unload is not prevented by the
page, or `waitForBeforeUnload` is false or unspecified), the WebContents will
be destroyed and no longer usable. The [`destroyed`](#event-destroyed) event
will be emitted.

#### `contents.focus()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2321
```
-->

Focuses the web page.

#### `contents.isFocused()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6480
```
-->

Returns `boolean` - Whether the web page is focused.

#### `contents.isLoading()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Returns `boolean` - Whether web page is still loading resources.

#### `contents.isLoadingMainFrame()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5199
```
-->

Returns `boolean` - Whether the main frame (and not just iframes or frames within it) is
still loading.

#### `contents.isWaitingForResponse()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Returns `boolean` - Whether the web page is waiting for a first-response from the main
resource of the page.

#### `contents.stop()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Stops any pending navigation.

#### `contents.reload()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Reloads the current web page.

#### `contents.reloadIgnoringCache()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Reloads current page and ignores cache.

#### `contents.canGoBack()` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

Returns `boolean` - Whether the browser can go back to previous web page.

**Deprecated:** Should use the new [`contents.navigationHistory.canGoBack`](navigation-history.md#navigationhistorycangoback) API.

#### `contents.canGoForward()` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

Returns `boolean` - Whether the browser can go forward to next web page.

**Deprecated:** Should use the new [`contents.navigationHistory.canGoForward`](navigation-history.md#navigationhistorycangoforward) API.

#### `contents.canGoToOffset(offset)` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

* `offset` Integer

Returns `boolean` - Whether the web page can go to `offset`.

**Deprecated:** Should use the new [`contents.navigationHistory.canGoToOffset`](navigation-history.md#navigationhistorycangotooffsetoffset) API.

#### `contents.clearHistory()` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

Clears the navigation history.

**Deprecated:** Should use the new [`contents.navigationHistory.clear`](navigation-history.md#navigationhistoryclear) API.

#### `contents.goBack()` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

Makes the browser go back a web page.

**Deprecated:** Should use the new [`contents.navigationHistory.goBack`](navigation-history.md#navigationhistorygoback) API.

#### `contents.goForward()` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

Makes the browser go forward a web page.

**Deprecated:** Should use the new [`contents.navigationHistory.goForward`](navigation-history.md#navigationhistorygoforward) API.

#### `contents.goToIndex(index)` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

* `index` Integer

Navigates browser to the specified absolute web page index.

**Deprecated:** Should use the new [`contents.navigationHistory.goToIndex`](navigation-history.md#navigationhistorygotoindexindex) API.

#### `contents.goToOffset(offset)` _Deprecated_

<!--
```YAML history
deprecated:
  - pr-url: https://github.com/electron/electron/pull/41752
    breaking-changes-header: deprecated-clearhistory-cangoback-goback-cangoforward-goforward-gotoindex-cangotooffset-gotooffset-on-webcontents
```
-->

* `offset` Integer

Navigates to the specified offset from the "current entry".

**Deprecated:** Should use the new [`contents.navigationHistory.goToOffset`](navigation-history.md#navigationhistorygotooffsetoffset) API.

#### `contents.isCrashed()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Returns `boolean` - Whether the renderer process has crashed.

#### `contents.forcefullyCrashRenderer()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25580
```
-->

Forcefully terminates the renderer process that is currently hosting this
`webContents`. This will cause the `render-process-gone` event to be emitted
with the `reason=killed || reason=crashed`. Please note that some webContents share renderer
processes and therefore calling this method may also crash the host process
for other webContents as well.

Calling `reload()` immediately after calling this
method will force the reload to occur in a new process. This should be used
when this process is unstable or unusable, for instance in order to recover
from the `unresponsive` event.

```js
const win = new BrowserWindow()

win.webContents.on('unresponsive', async () => {
  const { response } = await dialog.showMessageBox({
    message: 'App X has become unresponsive',
    title: 'Do you want to try forcefully reloading the app?',
    buttons: ['OK', 'Cancel'],
    cancelId: 1
  })
  if (response === 0) {
    win.webContents.forcefullyCrashRenderer()
    win.webContents.reload()
  }
})
```

#### `contents.setUserAgent(userAgent)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/740
```
-->

* `userAgent` string

Overrides the user agent for this web page.

#### `contents.getUserAgent()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2297
```
-->

Returns `string` - The user agent for this web page.

#### `contents.insertCSS(css[, options])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/740
```
-->

* `css` string
* `options` Object (optional)
  * `cssOrigin` string (optional) - Can be 'user' or 'author'. Sets the [cascade origin](https://www.w3.org/TR/css3-cascade/#cascade-origin) of the inserted stylesheet. Default is 'author'.

Returns `Promise<string>` - A promise that resolves with a key for the inserted CSS that can later be used to remove the CSS via `contents.removeInsertedCSS(key)`.

Injects CSS into the current web page and returns a unique key for the inserted
stylesheet.

```js
const win = new BrowserWindow()
win.webContents.on('did-finish-load', () => {
  win.webContents.insertCSS('html, body { background-color: #f00; }')
})
```

#### `contents.removeInsertedCSS(key)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16579
```
-->

* `key` string

Returns `Promise<void>` - Resolves if the removal was successful.

Removes the inserted CSS from the current web page. The stylesheet is identified
by its key, which is returned from `contents.insertCSS(css)`.

```js
const win = new BrowserWindow()

win.webContents.on('did-finish-load', async () => {
  const key = await win.webContents.insertCSS('html, body { background-color: #f00; }')
  win.webContents.removeInsertedCSS(key)
})
```

#### `contents.executeJavaScript(code[, userGesture])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
changes:
  - pr-url: https://github.com/electron/electron/pull/17312
    description: "This method now returns a Promise instead of using a callback function."
    breaking-changes-header: api-changed-callback-based-versions-of-promisified-apis
```
-->

* `code` string
* `userGesture` boolean (optional) - Default is `false`.

Returns `Promise<any>` - A promise that resolves with the result of the executed code
or is rejected if the result of the code is a rejected promise.

Evaluates `code` in page.

In the browser window some HTML APIs like `requestFullScreen` can only be
invoked by a gesture from the user. Setting `userGesture` to `true` will remove
this limitation.

Code execution will be suspended until web page stop loading.

```js
const win = new BrowserWindow()

win.webContents
  .executeJavaScript('fetch("https://jsonplaceholder.typicode.com/users/1").then(resp => resp.json())', true)
  .then((result) => {
    console.log(result) // Will be the JSON object from the fetch call
  })
```

#### `contents.executeJavaScriptInIsolatedWorld(worldId, scripts[, userGesture])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/21190
```
-->

* `worldId` Integer - The ID of the world to run the javascript in, `0` is the default world, `999` is the world used by Electron's `contextIsolation` feature.  You can provide any integer here.
* `scripts` [WebSource[]](structures/web-source.md)
* `userGesture` boolean (optional) - Default is `false`.

Returns `Promise<any>` - A promise that resolves with the result of the executed code
or is rejected if the result of the code is a rejected promise.

Works like `executeJavaScript` but evaluates `scripts` in an isolated context.

#### `contents.setIgnoreMenuShortcuts(ignore)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/9852
```
-->

* `ignore` boolean

Ignore application menu shortcuts while this web contents is focused.

#### `contents.setWindowOpenHandler(handler)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/24517
```
-->

* `handler` Function\<[WindowOpenHandlerResponse](structures/window-open-handler-response.md)\>
  * `details` Object
    * `url` string - The _resolved_ version of the URL passed to `window.open()`. e.g. opening a window with `window.open('foo')` will yield something like `https://the-origin/the/current/path/foo`.
    * `frameName` string - Name of the window provided in `window.open()`
    * `features` string - Comma separated list of window features provided to `window.open()`.
    * `disposition` string - Can be `default`, `foreground-tab`,
      `background-tab`, `new-window` or `other`. Corresponds to the manner
      an associated link was clicked. See Chromium's
      [WindowOpenDisposition](https://source.chromium.org/chromium/chromium/src/+/main:ui/base/window_open_disposition.h).
      * `default` - Indicates Chromium deems in-window navigation valid
        for a window open call.
      * `foreground-tab` - Corresponds to a left click or shift + middle click.
      * `background-tab` - Corresponds to a middle click or ctrl/cmd + click.
      * `new-window` - Corresponds to a shift + left click.
      * `other` - A catch-all for the remaining Chromium dispositions not
        handled by Electron.
    * `referrer` [Referrer](structures/referrer.md) - The referrer that will be
      passed to the new window. May or may not result in the `Referer` header being
      sent, depending on the referrer policy.
    * `postBody` [PostBody](structures/post-body.md) (optional) - The post data that
      will be sent to the new window, along with the appropriate headers that will
      be set. If no post data is to be sent, the value will be `null`. Only defined
      when the window is being created by a form that set `target=_blank`.

  Returns `WindowOpenHandlerResponse` - When set to `{ action: 'deny' }` cancels the creation of the new
  window. `{ action: 'allow' }` will allow the new window to be created.
  Returning an unrecognized value such as a null, undefined, or an object
  without a recognized 'action' value will result in a console error and have
  the same effect as returning `{action: 'deny'}`.

Called before creating a window when a new window is requested by the renderer, e.g.
by `window.open()`, a link with `target="_blank"`, shift+clicking on a link, or
submitting a form with `<form target="_blank">`. See
[`window.open()`](window-open.md) for more details and how to use this in
conjunction with `did-create-window`.

An example showing how to customize the process of new `BrowserWindow` creation to be `BrowserView` attached to main window instead:

```js
const { BrowserView, BrowserWindow } = require('electron')

const mainWindow = new BrowserWindow()

mainWindow.webContents.setWindowOpenHandler((details) => {
  return {
    action: 'allow',
    createWindow: (options) => {
      const browserView = new BrowserView(options)
      mainWindow.addBrowserView(browserView)
      browserView.setBounds({ x: 0, y: 0, width: 640, height: 480 })
      return browserView.webContents
    }
  }
})
```

#### `contents.setAudioMuted(muted)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1980
```
-->

* `muted` boolean

Mute the audio on the current web page.

#### `contents.isAudioMuted()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1980
```
-->

Returns `boolean` - Whether this page has been muted.

#### `contents.isCurrentlyAudible()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/13614
```
-->

Returns `boolean` - Whether audio is currently playing.

#### `contents.setCaretBrowsingEnabled(enabled)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/52696
```
-->

* `enabled` boolean

Sets whether [caret browsing](#contentscaretbrowsingenabled) is enabled on the current web page.

#### `contents.isCaretBrowsingEnabled()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/52696
```
-->

Returns `boolean` - Whether [caret browsing](#contentscaretbrowsingenabled) is enabled for this page.

#### `contents.setZoomFactor(factor)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/4080
```
-->

* `factor` Double - Zoom factor; default is 1.0.

Changes the zoom factor to the specified factor. Zoom factor is
zoom percent divided by 100, so 300% = 3.0.

The factor must be greater than 0.0. Values outside the range Chromium can
display (0.25 to 5.0) are clamped to it.

#### `contents.getZoomFactor()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6685
```
-->

Returns `number` - the current zoom factor.

#### `contents.setZoomLevel(level)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/4080
```
-->

* `level` number - Zoom level.

Changes the zoom level to the specified level. The original size is 0 and each
increment above or below represents zooming 20% larger or smaller. The formula
for this is `scale := 1.2 ^ level`, and the level is clamped to the range
Chromium can display (25% to 500%, about -7.6 to 8.8).

> [!NOTE]
> The zoom policy at the Chromium level is same-origin by default, meaning that
> the zoom level for a specific domain propagates across all instances of windows
> with the same domain. To use per-webContents zoom instead, set the zoom mode to
> `'isolated'` via [`contents.setZoomMode('isolated')`](#contentssetzoommodemode).

#### `contents.getZoomLevel()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6685
```
-->

Returns `number` - the current zoom level.

#### `contents.setZoomMode(mode)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49962
```
-->

* `mode` string - Can be `default`, `isolated`, `manual`, or `disabled`.

Sets the zoom mode for this web contents.

* `default` - Zoom changes are handled automatically on a per-origin basis.
  Other webContents navigated to the same origin will share the same zoom level.
* `isolated` - Zoom changes are handled automatically but on a per-webContents basis.
  This webContents will not be affected by zoom changes in other webContents, and vice versa.
* `manual` - Automatic zoom handling is disabled. The `zoom-changed` event
  will still be dispatched, but the page will not actually be zoomed.
  The zoom level can be managed manually by the application.
* `disabled` - All zooming in this webContents is disabled. The webContents will revert
  to the default zoom level and all zoom changes will be ignored.

The `isolated` and `manual` zoom modes persist across navigations.

#### `contents.getZoomMode()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49962
```
-->

Returns `string` - The current zoom mode. Can be `default`, `isolated`,
`manual`, or `disabled`.

#### `contents.setVisualZoomLevelLimits(minimumLevel, maximumLevel)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8041
```
-->

* `minimumLevel` number
* `maximumLevel` number

Returns `Promise<void>`

Sets the maximum and minimum pinch-to-zoom level. The page keeps its normal
scale until the user pinches; a `minimumLevel` below 1 only allows zooming out.

> [!NOTE]
> Visual zoom is disabled by default in Electron. To re-enable it, call:
>
> ```js
> const win = new BrowserWindow()
> win.webContents.setVisualZoomLevelLimits(1, 3)
> ```

#### `contents.undo()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `undo` in web page.

#### `contents.redo()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `redo` in web page.

#### `contents.cut()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `cut` in web page.

#### `contents.copy()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `copy` in web page.

#### `contents.centerSelection()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/37978
```
-->

Centers the current text selection in web page.

#### `contents.copyImageAt(x, y)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6619
```
-->

* `x` Integer
* `y` Integer

Copy the image at the given position to the clipboard.

#### `contents.copyVideoFrameAt(x, y)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/48149
```
-->

* `x` Integer
* `y` Integer

When executed on a video media element, copies the frame at (x, y) to the clipboard.

#### `contents.saveVideoFrameAs(x, y)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/48149
```
-->

* `x` Integer
* `y` Integer

When executed on a video media element, shows a save dialog and saves the frame at (x, y) to disk.

#### `contents.paste()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `paste` in web page.

#### `contents.pasteAndMatchStyle()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1701
```
-->

Executes the editing command `pasteAndMatchStyle` in web page.

#### `contents.delete()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `delete` in web page.

#### `contents.selectAll()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `selectAll` in web page.

#### `contents.unselect()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

Executes the editing command `unselect` in web page.

#### `contents.scrollToTop()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/37978
```
-->

Scrolls to the top of the current `webContents`.

#### `contents.scrollToBottom()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/37978
```
-->

Scrolls to the bottom of the current `webContents`.

#### `contents.adjustSelection(options)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/37978
```
-->

* `options` Object
  * `start` Number (optional) - Amount to shift the start index of the current selection.
  * `end` Number (optional) - Amount to shift the end index of the current selection.

Adjusts the current text selection starting and ending points in the focused frame by the given amounts. A negative amount moves the selection towards the beginning of the document, and a positive amount moves the selection towards the end of the document.

Example:

```js
const win = new BrowserWindow()

// Adjusts the beginning of the selection 1 letter forward,
// and the end of the selection 5 letters forward.
win.webContents.adjustSelection({ start: 1, end: 5 })

// Adjusts the beginning of the selection 2 letters forward,
// and the end of the selection 3 letters backward.
win.webContents.adjustSelection({ start: 2, end: -3 })
```

For a call of `win.webContents.adjustSelection({ start: 1, end: 5 })`

Before:

<img width="487" alt="Image Before Text Selection Adjustment" src="../images/web-contents-text-selection-before.png"/>

After:

<img width="487" alt="Image After Text Selection Adjustment" src="../images/web-contents-text-selection-after.png"/>

#### `contents.replace(text)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

* `text` string

Executes the editing command `replace` in web page.

#### `contents.replaceMisspelling(text)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1029
```
-->

* `text` string

Executes the editing command `replaceMisspelling` in web page.

#### `contents.insertText(text)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/4080
```
-->

* `text` string

Returns `Promise<void>`

Inserts `text` to the focused element.

#### `contents.findInPage(text[, options])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3855
```
-->

* `text` string - Content to be searched, must not be empty.
* `options` Object (optional)
  * `forward` boolean (optional) - Whether to search forward or backward, defaults to `true`.
  * `findNext` boolean (optional) - Whether to begin a new text finding session with this request. Should be `true` for initial requests, and `false` for follow-up requests. Defaults to `false`.
  * `matchCase` boolean (optional) - Whether search should be case-sensitive,
    defaults to `false`.

Returns `Integer` - The request id used for the request.

Starts a request to find all matches for the `text` in the web page. The result of the request
can be obtained by subscribing to [`found-in-page`](web-contents.md#event-found-in-page) event.

#### `contents.stopFindInPage(action)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3855
```
-->

* `action` string - Specifies the action to take place when ending
  [`webContents.findInPage`](#contentsfindinpagetext-options) request.
  * `clearSelection` - Clear the selection.
  * `keepSelection` - Translate the selection into a normal selection.
  * `activateSelection` - Focus and click the selection node.

Stops any `findInPage` request for the `webContents` with the provided `action`.

```js
const win = new BrowserWindow()
win.webContents.on('found-in-page', (event, result) => {
  if (result.finalUpdate) win.webContents.stopFindInPage('clearSelection')
})

const requestId = win.webContents.findInPage('api')
console.log(requestId)
```

#### `contents.capturePage([rect, opts])`

<!--
```YAML history
changes:
  - pr-url: https://github.com/electron/electron/pull/53813
    description: "The image now has the page's device scale factor, so `image.getSize()` is in DIPs."
    breaking-changes-header: behavior-changed-captured-page-images-have-the-pages-scale-factor
```
-->

* `rect` [Rectangle](structures/rectangle.md) (optional) - The area of the page to be captured.
* `opts` Object (optional)
  * `stayHidden` boolean (optional) -  Keep the page hidden instead of visible. Default is `false`.
  * `stayAwake` boolean (optional) -  Keep the system awake instead of allowing it to sleep. Default is `false`.

Returns `Promise<NativeImage>` - Resolves with a [NativeImage](native-image.md)

Captures a snapshot of the page within `rect`. Omitting `rect` will capture the whole visible page.
The page is considered visible when its browser window is hidden and the capturer count is non-zero.
If you would like the page to stay hidden, you should ensure that `stayHidden` is set to true.
The image has the page's device scale factor (for offscreen rendering, `webPreferences.offscreen.deviceScaleFactor`), so `image.getSize()` is in DIPs and `image.toBitmap()` holds the full-resolution pixels.

#### `contents.isBeingCaptured()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/21679
```
-->

Returns `boolean` - Whether this page is being captured. It returns true when the capturer count
is greater than 0.

#### `contents.getPrintersAsync()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/31023
```
-->

Get the system printer list.

Returns `Promise<PrinterInfo[]>` - Resolves with a [`PrinterInfo[]`](structures/printer-info.md)

#### `contents.print([options], [callback])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1835
```
-->

* `options` Object (optional)
  * `silent` boolean (optional) - Don't ask user for print settings. Default is `false`.
  * `printBackground` boolean (optional) - Prints the background color and image of
    the web page. Default is `false`.
  * `deviceName` string (optional) - Set the printer device name to use. Must be the system-defined name and not the 'friendly' name, e.g 'Brother_QL_820NWB' and not 'Brother QL-820NWB'.
  * `color` boolean (optional) - Set whether the printed web page will be in color or grayscale. Default is `true`.
  * `margins` Object (optional)
    * `marginType` string (optional) - Can be `default`, `none`, `printableArea`, or `custom`. If `custom` is chosen, you will also need to specify `top`, `bottom`, `left`, and `right`.
    * `top` number (optional) - The top margin of the printed web page, in pixels.
    * `bottom` number (optional) - The bottom margin of the printed web page, in pixels.
    * `left` number (optional) - The left margin of the printed web page, in pixels.
    * `right` number (optional) - The right margin of the printed web page, in pixels.
  * `landscape` boolean (optional) - Whether the web page should be printed in landscape mode. Default is `false`.
  * `scaleFactor` number (optional) - The scale factor of the web page.
  * `pagesPerSheet` number (optional) - The number of pages to print per page sheet.
  * `collate` boolean (optional) - Whether the web page should be collated.
  * `copies` number (optional) - The number of copies of the web page to print.
  * `pageRanges` Object[]  (optional) - The page range to print. On macOS, only one range is honored.
    * `from` number - Index of the first page to print (0-based).
    * `to` number - Index of the last page to print (inclusive) (0-based).
  * `duplexMode` string (optional) - Set the duplex mode of the printed web page. Can be `simplex`, `shortEdge`, or `longEdge`.
  * `dpi` Record\<string, number\> (optional)
    * `horizontal` number (optional) - The horizontal dpi.
    * `vertical` number (optional) - The vertical dpi.
  * `header` string (optional) - string to be printed as page header.
  * `footer` string (optional) - string to be printed as page footer.
  * `pageSize` string | Size (optional) - Specify page size of the printed document. Can be `A0`, `A1`, `A2`, `A3`,
  `A4`, `A5`, `A6`, `Legal`, `Letter`, `Tabloid` or an Object containing `height` and `width`.
  * `usePrinterDefaultPageSize` boolean (optional) - Whether to use a given printer's default page size. Default is `false`. Cannot be combined with `pageSize`. When `deviceName` is provided, uses the default page size of that specific printer. When `deviceName` is not provided, uses the default page size of the system's default printer. If the printer's default page size cannot be retrieved, falls back to A4 (210mm x 297mm).
* `callback` Function (optional)
  * `success` boolean - Indicates success of the print call.
  * `failureReason` string - Error description called back if the print fails.

When a custom `pageSize` is passed, Chromium attempts to validate platform specific minimum values for `width_microns` and `height_microns`. Width and height must both be minimum 353 microns but may be higher on some operating systems. If a valid `pageSize` is not passed and `usePrinterDefaultPageSize` is `false`, an error will be thrown.

Prints window's web page. When `silent` is set to `true`, Electron will pick
the system's default printer if `deviceName` is empty and the default settings for printing.

Some possible `failureReason`s for print failure include:

* "Invalid printer settings"
* "Print job canceled"
* "Print job failed"

Use `page-break-before: always;` CSS style to force to print to a new page.

Example usage:

```js
const win = new BrowserWindow()
const options = {
  silent: true,
  deviceName: 'My-Printer',
  pageRanges: [
    {
      from: 0,
      to: 1
    }
  ]
}
win.webContents.print(options, (success, errorType) => {
  if (!success) console.log(errorType)
})
```

#### `contents.printToPDF(options)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1835
changes:
  - pr-url: https://github.com/electron/electron/pull/16795
    description: "This method now returns a Promise instead of using a callback function."
    breaking-changes-header: api-changed-callback-based-versions-of-promisified-apis
```
-->

* `options` [PrintToPDFOptions](structures/print-to-pdf-options.md?inline)

Returns `Promise<Buffer>` - Resolves with the generated PDF data.

Prints the window's web page as PDF.

The `landscape` will be ignored if `@page` CSS at-rule is used in the web page.

An example of `webContents.printToPDF`:

```js
const { app, BrowserWindow } = require('electron')

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

app.whenReady().then(() => {
  const win = new BrowserWindow()
  win.loadURL('https://github.com')

  win.webContents.on('did-finish-load', () => {
    // Use default printing options
    const pdfPath = path.join(os.homedir(), 'Desktop', 'temp.pdf')
    win.webContents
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

#### `contents.addWorkSpace(path)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2327
```
-->

* `path` string

Adds the specified path to DevTools workspace. Must be used after DevTools
creation:

```js
const { BrowserWindow } = require('electron')

const win = new BrowserWindow()
win.webContents.on('devtools-opened', () => {
  win.webContents.addWorkSpace(__dirname)
})
```

#### `contents.removeWorkSpace(path)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2327
```
-->

* `path` string

Removes the specified path from DevTools workspace.

#### `contents.setDevToolsWebContents(devToolsWebContents)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/11300
```
-->

* `devToolsWebContents` WebContents

Uses the `devToolsWebContents` as the target `WebContents` to show DevTools.

The `devToolsWebContents` must not have done any navigation, and it should not
be used for other purposes after the call.

By default, Electron manages the DevTools by creating an internal `WebContents`
with native view, which developers have very limited control of. With the
`setDevToolsWebContents` method, developers can use any `WebContents` to show
the DevTools in it, such as [`BrowserWindow`](./browser-window.md) or [`WebContentsView`](./web-contents-view.md).

Note that closing the DevTools does not destroy the `devToolsWebContents`, it
is the caller's responsibility to destroy `devToolsWebContents` manually.

An example of showing DevTools in a `BrowserWindow`:

```js title='main.js'
const { app, BrowserWindow } = require('electron')

let win = null
let devtools = null

app.whenReady().then(() => {
  win = new BrowserWindow()
  devtools = new BrowserWindow()
  win.loadURL('https://github.com')
  win.webContents.setDevToolsWebContents(devtools.webContents)
  win.webContents.openDevTools({ mode: 'detach' })
})
```

#### `contents.openDevTools([options])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

* `options` Object (optional)
  * `mode` string - Opens the DevTools with specified dock state, can be
    `left`, `right`, `bottom`, `undocked`, `detach`. Defaults to last used dock state.
    In `undocked` mode it's possible to dock back. In `detach` mode it's not.
  * `activate` boolean (optional) - Whether to bring the opened DevTools window
    to the foreground. The default is `true`.
  * `title` string (optional) - A title for the DevTools window (only in `undocked` or `detach` mode).

Opens the DevTools.

When `contents` is a `<webview>` tag, the `mode` would be `detach` by default,
explicitly passing an empty `mode` can force using last used dock state.

On Windows and Linux, if Window Controls Overlay is enabled and the DevTools would dock over the window controls (`right`, or `left` in RTL layouts), it will be opened with `mode: 'undocked'` to avoid overlapping the controls.

#### `contents.closeDevTools()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Closes the DevTools view.

#### `contents.isDevToolsOpened()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Returns `boolean` - Whether the DevTools view is opened.

#### `contents.isDevToolsFocused()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Returns `boolean` - Whether the DevTools view is focused .

#### `contents.getDevToolsTitle()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/39047
```
-->

Returns `string` - the current title of the DevTools window. This will only be visible
if DevTools is opened in `undocked` or `detach` mode.

#### `contents.setDevToolsTitle(title)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/39047
```
-->

* `title` string

Changes the title of the DevTools window to `title`. This will only be visible if DevTools is
opened in `undocked` or `detach` mode.

#### `contents.toggleDevTools()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Toggles the developer tools.

#### `contents.inspectElement(x, y)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

* `x` Integer
* `y` Integer

Starts inspecting element at position (`x`, `y`).

#### `contents.inspectSharedWorker()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16615
```
-->

Opens the developer tools for the shared worker context.

#### `contents.inspectSharedWorkerById(workerId)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/20389
```
-->

* `workerId` string

Inspects the shared worker based on its ID.

#### `contents.getAllSharedWorkers()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/20389
```
-->

Returns [`SharedWorkerInfo[]`](structures/shared-worker-info.md) - Information about all Shared Workers.

#### `contents.inspectServiceWorker()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

Opens the developer tools for the service worker context.

#### `contents.send(channel, ...args)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

* `channel` string
* `...args` any[]

Send an asynchronous message to the renderer process via `channel`, along with
arguments. Arguments will be serialized with the [Structured Clone Algorithm][SCA],
just like [`postMessage`][], so prototype chains will not be
included. Sending Functions, Promises, Symbols, WeakMaps, or WeakSets will
throw an exception.

> [!WARNING]
> Sending non-standard JavaScript types such as DOM objects or
> special Electron objects will throw an exception.

For additional reading, refer to [Electron's IPC guide](../tutorial/ipc.md).

#### `contents.sendToFrame(frameId, channel, ...args)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16425
```
-->

* `frameId` Integer | \[number, number] - the ID of the frame to send to, or a
  pair of `[processId, frameId]` if the frame is in a different process to the
  main frame.
* `channel` string
* `...args` any[]

Send an asynchronous message to a specific frame in a renderer process via
`channel`, along with arguments. Arguments will be serialized with the
[Structured Clone Algorithm][SCA], just like [`postMessage`][], so prototype
chains will not be included. Sending Functions, Promises, Symbols, WeakMaps, or
WeakSets will throw an exception.

> **NOTE:** Sending non-standard JavaScript types such as DOM objects or
> special Electron objects will throw an exception.

The renderer process can handle the message by listening to `channel` with the
[`ipcRenderer`](ipc-renderer.md) module.

If you want to get the `frameId` of a given renderer context you should use
the `webFrame.routingId` value.  E.g.

```js
// In a renderer process
console.log('My frameId is:', require('electron').webFrame.routingId)
```

You can also read `frameId` from all incoming IPC messages in the main process.

```js
// In the main process
ipcMain.on('ping', (event) => {
  console.info('Message came from frameId:', event.frameId)
})
```

#### `contents.postMessage(channel, message, [transfer])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/22404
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
win.webContents.postMessage('port', { message: 'hello' }, [port1])

// Renderer process
ipcRenderer.on('port', (e, msg) => {
  const [port] = e.ports
  // ...
})
```

#### `contents.enableDeviceEmulation(parameters)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2802
```
-->

* `parameters` Object
  * `screenPosition` string - Specify the screen type to emulate
      (default: `desktop`):
    * `desktop` - Desktop screen type.
    * `mobile` - Mobile screen type.
  * `screenSize` [Size](structures/size.md) - Set the emulated screen size (screenPosition == mobile).
  * `viewPosition` [Point](structures/point.md) - Position the view on the screen
      (screenPosition == mobile) (default: `{ x: 0, y: 0 }`).
  * `deviceScaleFactor` Integer - Set the device scale factor (if zero defaults to
      original device scale factor) (default: `0`).
  * `viewSize` [Size](structures/size.md) - Set the emulated view size (empty means no override)
  * `scale` Float - Scale of emulated view inside available space (not in fit to
      view mode) (default: `1`).

Enable device emulation with the given parameters.

#### `contents.disableDeviceEmulation()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2802
```
-->

Disable device emulation enabled by `webContents.enableDeviceEmulation`.

#### `contents.sendInputEvent(inputEvent)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2827
```
-->

* `inputEvent` [MouseInputEvent](structures/mouse-input-event.md) | [MouseWheelInputEvent](structures/mouse-wheel-input-event.md) | [KeyboardInputEvent](structures/keyboard-input-event.md)

Sends an input `event` to the page.

#### `contents.beginFrameSubscription([onlyDirty ,]callback)`

<!--
```YAML history
changes:
  - pr-url: https://github.com/electron/electron/pull/53813
    description: "The image now has the page's device scale factor, so `image.getSize()` is in DIPs."
    breaking-changes-header: behavior-changed-captured-page-images-have-the-pages-scale-factor
```
-->

* `onlyDirty` boolean (optional) - Defaults to `false`.
* `callback` Function
  * `image` [NativeImage](native-image.md)
  * `dirtyRect` [Rectangle](structures/rectangle.md)

Begin subscribing for presentation events and captured frames, the `callback`
will be called with `callback(image, dirtyRect)` when there is a presentation
event.

The `image` is an instance of [NativeImage](native-image.md) that stores the
captured frame. It has the page's device scale factor, so `image.getSize()` is
in DIPs, while `dirtyRect` is in the pixels of `image.toBitmap()`.

The `dirtyRect` is an object with `x, y, width, height` properties that
describes which part of the page was repainted. If `onlyDirty` is set to
`true`, `image` will only contain the repainted area. `onlyDirty` defaults to
`false`.

#### `contents.endFrameSubscription()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2827
```
-->

End subscribing for frame presentation events.

#### `contents.startDrag(item)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6333
```
-->

* `item` Object
  * `file` string - The path to the file being dragged.
  * `files` string[] (optional) - The paths to the files being dragged. (`files` will override `file` field)
  * `icon` [NativeImage](native-image.md) | string - The image must be
    non-empty on macOS.

Sets the `item` as dragging item for current drag-drop operation, `file` is the
absolute path of the file to be dragged, and `icon` is the image showing under
the cursor when dragging.

#### `contents.savePage(fullPath, saveType)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3080
changes:
  - pr-url: https://github.com/electron/electron/pull/16742
    description: "This method now returns a Promise instead of using a callback function."
    breaking-changes-header: api-changed-callback-based-versions-of-promisified-apis
```
-->

* `fullPath` string - The absolute file path.
* `saveType` string - Specify the save type.
  * `HTMLOnly` - Save only the HTML of the page.
  * `HTMLComplete` - Save complete-html page.
  * `MHTML` - Save complete-html page as MHTML.

Returns `Promise<void>` - resolves if the page is saved.

```js
const { BrowserWindow } = require('electron')

const win = new BrowserWindow()

win.loadURL('https://github.com')

win.webContents.on('did-finish-load', async () => {
  win.webContents
    .savePage('/tmp/test.html', 'HTMLComplete')
    .then(() => {
      console.log('Page was saved successfully.')
    })
    .catch((err) => {
      console.log(err)
    })
})
```

#### `contents.showDefinitionForSelection()` _macOS_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5921
```
-->

Shows pop-up dictionary that searches the selected word on the page.

#### `contents.isOffscreen()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6703
```
-->

Returns `boolean` - Indicates whether _offscreen rendering_ is enabled.

#### `contents.startPainting()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6703
```
-->

If _offscreen rendering_ is enabled and not painting, start painting.

#### `contents.stopPainting()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6703
```
-->

If _offscreen rendering_ is enabled and painting, stop painting.

#### `contents.isPainting()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6703
```
-->

Returns `boolean` - If _offscreen rendering_ is enabled returns whether it is currently painting.

#### `contents.setFrameRate(fps)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6703
```
-->

* `fps` Integer

If _offscreen rendering_ is enabled sets the frame rate to the specified number.
When `webPreferences.offscreen.useSharedTexture` is `false` only values between 1 and 240 are accepted.

#### `contents.getFrameRate()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/6703
```
-->

Returns `Integer` - If _offscreen rendering_ is enabled returns the current frame rate.

#### `contents.invalidate()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/7062
```
-->

Schedules a full repaint of the window this web contents is in.

If _offscreen rendering_ is enabled invalidates the frame and generates a new
one through the `'paint'` event.

#### `contents.getWebRTCIPHandlingPolicy()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8866
```
-->

Returns `string` - Returns the WebRTC IP Handling Policy.

#### `contents.setWebRTCIPHandlingPolicy(policy)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8866
```
-->

* `policy` string - Specify the WebRTC IP Handling Policy.
  * `default` - Exposes user's public and local IPs. This is the default
  behavior. When this policy is used, WebRTC has the right to enumerate all
  interfaces and bind them to discover public interfaces.
  * `default_public_interface_only` - Exposes user's public IP, but does not
  expose user's local IP. When this policy is used, WebRTC should only use the
  default route used by http. This doesn't expose any local addresses.
  * `default_public_and_private_interfaces` - Exposes user's public and local
  IPs. When this policy is used, WebRTC should only use the default route used
  by http. This also exposes the associated default private address. Default
  route is the route chosen by the OS on a multi-homed endpoint.
  * `disable_non_proxied_udp` - Does not expose public or local IPs. When this
  policy is used, WebRTC should only use TCP to contact peers or servers unless
  the proxy server supports UDP.

Setting the WebRTC IP handling policy allows you to control which IPs are
exposed via WebRTC. See [BrowserLeaks](https://browserleaks.com/webrtc) for
more details.

#### `contents.getWebRTCUDPPortRange()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/39046
```
-->

Returns `Object`:

* `min` Integer - The minimum UDP port number that WebRTC should use.
* `max` Integer - The maximum UDP port number that WebRTC should use.

By default this value is `{ min: 0, max: 0 }` , which would apply no restriction on the udp port range.

#### `contents.setWebRTCUDPPortRange(udpPortRange)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/39046
```
-->

* `udpPortRange` Object
  * `min` Integer - The minimum UDP port number that WebRTC should use.
  * `max` Integer - The maximum UDP port number that WebRTC should use.

Setting the WebRTC UDP Port Range allows you to restrict the udp port range used by WebRTC. By default the port range is unrestricted.

> [!NOTE]
> To reset to an unrestricted port range this value should be set to `{ min: 0, max: 0 }`.

#### `contents.getMediaSourceId(requestWebContents)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/31204
```
-->

* `requestWebContents` WebContents - Web contents that the id will be registered to.

Returns `string` - The identifier of a WebContents stream. This identifier can be used
with `navigator.mediaDevices.getUserMedia` using a `chromeMediaSource` of `tab`.
The identifier is restricted to the web contents that it is registered to and is only valid for 10 seconds.
The `desktop` source only accepts screen and window identifiers from
[`desktopCapturer.getSources`](desktop-capturer.md#desktopcapturergetsourcesoptions);
to capture a WebContents use this identifier with the `tab` source, or
[`ses.setDisplayMediaRequestHandler`](session.md#sessetdisplaymediarequesthandlerhandler-opts).

#### `contents.getOrCreateDevToolsTargetId()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49733
```
-->

Returns `string` - The Chrome DevTools Protocol
[TargetID](https://chromedevtools.github.io/devtools-protocol/tot/Target/#type-TargetID)
associated with this WebContents. This is the reverse of
[`webContents.fromDevToolsTargetId()`](#webcontentsfromdevtoolstargetidtargetid).

> [!NOTE]
> This method creates a new DevTools agent for this WebContents if one does not already exist.

#### `contents.getOSProcessId()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/9222
```
-->

Returns `Integer` - The operating system `pid` of the associated renderer
process.

#### `contents.getProcessId()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/234
```
-->

Returns `Integer` - The Chromium internal `pid` of the associated renderer. Can
be compared to the `frameProcessId` passed by frame specific navigation events
(e.g. `did-frame-navigate`)

#### `contents.clone()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49959
```
-->

Returns `WebContents` - A cloned WebContents instance. This method creates a copy
of the WebContents with the following attributes:

* **WebPreferences** - All preferences from the original WebContents are copied
* **SiteInstance** - Uses the same SiteInstance as the original. This means the cloned WebContents will reuse the same render process as the original when loading same-origin pages, and only spawn a new render process for cross-origin navigations. This process allocation behavior is consistent with window.open and tab duplication in Chromium. For more details, see [Chromium's Site Isolation](https://www.chromium.org/developers/design-documents/site-isolation/) design document.
* **Opener relationship** - Inherits the opener (window.opener) relationship
* **Navigation state** - Copies the navigation history and controller state

The cloned WebContents is an independent instance with its own lifecycle that can be destroyed separately and will not contain any open web pages.

This API is useful for use cases where you want to create a new WebContents that shares the same render process with the original for same-origin content, while maintaining full lifecycle independence. Additionally, reusing the existing render process can help optimize memory usage and page load speed to a certain extent, as it eliminates the overhead of spawning and initializing a new render process from scratch.

#### `contents.takeHeapSnapshot(filePath)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/14456
```
-->

* `filePath` string - Path to the output file.

Returns `Promise<void>` - Indicates whether the snapshot has been created successfully.

Takes a V8 heap snapshot and saves it to `filePath`.

#### `contents.getBackgroundThrottling()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/21036
```
-->

Returns `boolean` - whether or not this WebContents will throttle animations and timers
when the page becomes backgrounded. This also affects the Page Visibility API.

#### `contents.setBackgroundThrottling(allowed)`

<!--
```YAML history
changes:
  - pr-url: https://github.com/electron/electron/pull/38924
    description: "`WebContents.backgroundThrottling` set to false affects all `WebContents` in the host `BrowserWindow`"
    breaking-changes-header: behavior-changed-webcontentsbackgroundthrottling-set-to-false-affects-all-webcontents-in-the-host-browserwindow
```
-->

* `allowed` boolean

Controls whether or not this WebContents will throttle animations and timers
when the page becomes backgrounded. This also affects the Page Visibility API.

#### `contents.getColorScheme()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/52438
```
-->

Returns `string` - The preferred color scheme override. Can be `inherit`, `light`
or `dark`. Defaults to `inherit` meaning that this `WebContents` will follow the
value set by [`nativeTheme.themeSource`](native-theme.md#nativethemethemesource).

#### `contents.setColorScheme([colorScheme])`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/52438
```
-->

* `colorScheme` string (optional) - Can be `inherit`, `light` or `dark`. Defaults
  to `inherit` meaning that this `WebContents` will follow the value set by
  [`nativeTheme.themeSource`](native-theme.md#nativethemethemesource).

Overrides the preferred color scheme for this WebContents. Calling this method
without `colorScheme`, or setting it to `inherit`, removes the override.

The override affects CSS media queries such as `prefers-color-scheme` without
changing the preferred color scheme of other WebContents instances. It persists
across navigations.

#### `contents.getType()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5913
```
-->

Returns `string` - the type of the webContent. Can be `backgroundPage`, `window`, `browserView`, `remote`, `webview` or `offscreen`.

#### `contents.setImageAnimationPolicy(policy)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/29095
```
-->

* `policy` string - Can be `animate`, `animateOnce` or `noAnimation`.

Sets the image animation policy for this webContents.  The policy only affects
_new_ images, existing images that are currently being animated are unaffected.
This is a known limitation in Chromium, you can force image animation to be
recalculated with `img.src = img.src` which will result in no network traffic
but will update the animation policy.

This corresponds to the [animationPolicy][] accessibility feature in Chromium.

[animationPolicy]: https://developer.chrome.com/docs/extensions/reference/accessibilityFeatures/#property-animationPolicy

### Instance Properties

#### `contents.ipc` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/34959
```
-->

An [`IpcMain`](ipc-main.md) scoped to just IPC messages sent from this
WebContents.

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

A handler or event listener registered on the WebContents will receive IPC
messages sent from any frame, including child frames. In most cases, only the
main frame can send IPC messages. However, if the `nodeIntegrationInSubFrames`
option is enabled, it is possible for child frames to send IPC messages also.
In that case, handlers should check the `senderFrame` property of the IPC event
to ensure that the message is coming from the expected frame. Alternatively,
register handlers on the appropriate frame directly using the
[`WebFrameMain.ipc`](web-frame-main.md#frameipc-readonly) interface.

#### `contents.audioMuted`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/18998
```
-->

A `boolean` property that determines whether this page is muted.

#### `contents.caretBrowsingEnabled`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/52696
```
-->

A `boolean` property that determines whether caret browsing is enabled for this page.

When enabled, a movable cursor is placed in the page's text, allowing the user to navigate and select content with the keyboard. Changes apply to the live page without reloading it.

A `<webview>` guest inherits this value from its embedder when it is created and
then tracks it independently, so disabling caret browsing on the embedder leaves
an existing guest enabled.

While any `WebContents` in the process has caret browsing enabled, assistive
technology is notified process-wide that caret browsing is active, so that screen
readers report the caret's position as it moves. That notification is only
withdrawn once every `WebContents` that enabled caret browsing has either
disabled it or been destroyed.

#### `contents.userAgent`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/18998
```
-->

A `string` property that determines the user agent for this web page.

#### `contents.zoomLevel`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/18998
```
-->

A `number` property that determines the zoom level for this web contents.

The original size is 0 and each increment above or below represents zooming 20% larger or smaller to default limits of 300% and 50% of original size, respectively. The formula for this is `scale := 1.2 ^ level`.

#### `contents.zoomFactor`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/18998
```
-->

A `number` property that determines the zoom factor for this web contents.

The zoom factor is the zoom percent divided by 100, so 300% = 3.0.

#### `contents.zoomMode`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49962
```
-->

A `string` property that determines the zoom mode for this web contents.

See [`contents.setZoomMode`](#contentssetzoommodemode) for a description of the
available modes.

#### `contents.frameRate`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/18998
```
-->

An `Integer` property that sets the frame rate of the web contents to the specified number.
Only values between 1 and 240 are accepted.

Only applicable if _offscreen rendering_ is enabled.

#### `contents.id` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5580
```
-->

A `Integer` representing the unique ID of this WebContents. Each ID is unique among all `WebContents` instances of the entire Electron application.

#### `contents.session` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1981
```
-->

A [`Session`](session.md) used by this webContents.

#### `contents.navigationHistory` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/41577
```
-->

A [`NavigationHistory`](navigation-history.md) used by this webContents.

#### `contents.hostWebContents` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/4518
```
-->

A `WebContents | null` property that represents a [`WebContents`](web-contents.md)
instance that might own this `WebContents`.

#### `contents.devToolsWebContents` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2948
```
-->

A `WebContents | null` property that represents the DevTools `WebContents` associated with a given `WebContents`.

> [!NOTE]
> Users should never store this object because it may become `null`
> when the DevTools has been closed.

#### `contents.debugger` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/4182
```
-->

A [`Debugger`](debugger.md) instance for this webContents.

#### `contents.backgroundThrottling`

<!--
```YAML history
changes:
  - pr-url: https://github.com/electron/electron/pull/38924
    description: "`WebContents.backgroundThrottling` set to false affects all `WebContents` in the host `BrowserWindow`"
    breaking-changes-header: behavior-changed-webcontentsbackgroundthrottling-set-to-false-affects-all-webcontents-in-the-host-browserwindow
```
-->

A `boolean` property that determines whether or not this WebContents will throttle animations and timers
when the page becomes backgrounded. This also affects the Page Visibility API.

#### `contents.mainFrame` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25464
```
-->

A [`WebFrameMain`](web-frame-main.md) property that represents the top frame of the page's frame hierarchy.

#### `contents.opener` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/35140
```
-->

A [`WebFrameMain | null`](web-frame-main.md) property that represents the frame that opened this WebContents, either
with open(), or by navigating a link with a target attribute.

#### `contents.focusedFrame` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/45667
```
-->

A [`WebFrameMain | null`](web-frame-main.md) property that represents the currently focused frame in this WebContents.
Can be the top frame, an inner `<iframe>`, or `null` if nothing is focused.

[keyboardevent]: https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent
[event-emitter]: https://nodejs.org/api/events.html#events_class_eventemitter
[SCA]: https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm
[`postMessage`]: https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage
[`MessagePortMain`]: message-port-main.md
