## Class: DownloadItem

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

> Control file downloads from remote sources.

Process: [Main](../glossary.md#main-process)<br />
_This class is not exported from the `'electron'` module. It is only available as a return value of other methods in the Electron API._

`DownloadItem` is an [EventEmitter][event-emitter] that represents a download item in Electron.
It is used in `will-download` event of `Session` class, and allows users to
control the download item.

```js
// In the main process.
const { BrowserWindow } = require('electron')

const win = new BrowserWindow()
win.webContents.session.on('will-download', (event, item, webContents) => {
  // Set the save path, making Electron not to prompt a save dialog.
  item.setSavePath('/tmp/save.pdf')

  item.on('updated', (event, state) => {
    if (state === 'interrupted') {
      console.log('Download is interrupted but can be resumed')
    } else if (state === 'progressing') {
      if (item.isPaused()) {
        console.log('Download is paused')
      } else {
        console.log(`Received bytes: ${item.getReceivedBytes()}`)
      }
    }
  })
  item.once('done', (event, state) => {
    if (state === 'completed') {
      console.log('Download successfully')
    } else {
      console.log(`Download failed: ${state}`)
    }
  })
})
```

### Instance Events

#### Event: 'updated'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns:

* `event` Event
* `state` string - Can be `progressing` or `interrupted`.

Emitted when the download has been updated and is not done.

The `state` can be one of following:

* `progressing` - The download is in-progress.
* `interrupted` - The download has interrupted and can be resumed.

#### Event: 'done'

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns:

* `event` Event
* `state` string - Can be `completed`, `cancelled` or `interrupted`.

Emitted when the download is in a terminal state. This includes a completed
download, a cancelled download (via `downloadItem.cancel()`), and interrupted
download that can't be resumed.

The `state` can be one of following:

* `completed` - The download completed successfully.
* `cancelled` - The download has been cancelled.
* `interrupted` - The download has interrupted and can not resume.

### Instance Methods

The `downloadItem` object has the following methods:

#### `downloadItem.setSavePath(path)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

* `path` string - Set the save file path of the download item.

The API is only available in session's `will-download` callback function.
If `path` doesn't exist, Electron will try to make the directory recursively.
If user doesn't set the save path via the API, Electron will use the original
routine to determine the save path; this usually prompts a save dialog.

#### `downloadItem.getSavePath()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/4325
```
-->

Returns `string` - The save path of the download item. This will be either the path
set via `downloadItem.setSavePath(path)` or the path selected from the shown
save dialog.

#### `downloadItem.setSaveDialogOptions(options)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/15497
```
-->

* `options` SaveDialogOptions - Set the save file dialog options. This object has the same
properties as the `options` parameter of [`dialog.showSaveDialog()`](dialog.md).

This API allows the user to set custom options for the save dialog that opens
for the download item by default.
The API is only available in session's `will-download` callback function.

#### `downloadItem.getSaveDialogOptions()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/15497
```
-->

Returns `SaveDialogOptions` - Returns the object previously set by `downloadItem.setSaveDialogOptions(options)`.

#### `downloadItem.pause()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Pauses the download.

#### `downloadItem.isPaused()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5959
```
-->

Returns `boolean` - Whether the download is paused.

#### `downloadItem.resume()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Resumes the download that has been paused.

> [!NOTE]
> To enable resumable downloads the server you are downloading from must support range requests and provide both `Last-Modified` and `ETag` header values. Otherwise `resume()` will dismiss previously received bytes and restart the download from the beginning.

#### `downloadItem.canResume()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5959
```
-->

Returns `boolean` - Whether the download can resume.

#### `downloadItem.cancel()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Cancels the download operation.

#### `downloadItem.getURL()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns `string` - The origin URL where the item is downloaded from.

#### `downloadItem.getMimeType()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns `string` - The files mime type.

#### `downloadItem.hasUserGesture()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns `boolean` - Whether the download has user gesture.

#### `downloadItem.getInitiatorOrigin()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/53685
```
-->

Returns `string` - The origin that started the download (for example
`https://example.com`, or `null` for an opaque origin), or an empty string if
the download was not started by web content (for example
`webContents.downloadURL()`). Use this rather than `getURL()` or the
`webContents` to decide whose download it is: the URL is chosen by the
initiator and the `webContents` is the whole tab.

#### `downloadItem.getFilename()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns `string` - The file name of the download item.

> [!NOTE]
> The file name is not always the same as the actual one saved in local
> disk. If user changes the file name in a prompted download saving dialog, the
> actual name of saved file will be different.

#### `downloadItem.getCurrentBytesPerSecond()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/42805
```
-->

Returns `Integer` - The current download speed in bytes per second.

#### `downloadItem.getTotalBytes()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns `Integer` - The total size in bytes of the download item.

If the size is unknown, it returns 0.

#### `downloadItem.getReceivedBytes()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns `Integer` - The received bytes of the download item.

#### `downloadItem.getPercentComplete()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/42805
```
-->

Returns `Integer` - The download completion in percent.

#### `downloadItem.getContentDisposition()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2840
```
-->

Returns `string` - The Content-Disposition field from the response
header.

#### `downloadItem.getState()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5959
```
-->

Returns `string` - The current state. Can be `progressing`, `completed`, `cancelled` or `interrupted`.

> [!NOTE]
> The following methods are useful specifically to resume a
> `cancelled` item when session is restarted.

#### `downloadItem.getURLChain()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8061
```
-->

Returns `string[]` - The complete URL chain of the item including any redirects.

#### `downloadItem.getLastModifiedTime()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8061
```
-->

Returns `string` - Last-Modified header value.

#### `downloadItem.getETag()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8061
```
-->

Returns `string` - ETag header value.

#### `downloadItem.getStartTime()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/8061
```
-->

Returns `Double` - Number of seconds since the UNIX epoch when the download was
started.

#### `downloadItem.getEndTime()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/42805
```
-->

Returns `Double` - Number of seconds since the UNIX epoch when the download ended.

### Instance Properties

#### `downloadItem.savePath`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/18677
```
-->

A `string` property that determines the save file path of the download item.

The property is only available in session's `will-download` callback function.
If user doesn't set the save path via the property, Electron will use the original
routine to determine the save path; this usually prompts a save dialog.

[event-emitter]: https://nodejs.org/api/events.html#events_class_eventemitter
