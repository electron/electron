# process

> Extensions to process object.

Process: [Main](../glossary.md#main-process), [Renderer](../glossary.md#renderer-process)

Electron's `process` object is extended from the
[Node.js `process` object](https://nodejs.org/api/process.html).
It adds the following events, properties, and methods:

## Sandbox

In sandboxed renderers the `process` object contains only a subset of the APIs:

* `crash()`
* `hang()`
* `getCreationTime()`
* `getHeapStatistics()`
* `getBlinkMemoryInfo()`
* `getProcessMemoryInfo()`
* `getSystemMemoryInfo()`
* `getSystemVersion()`
* `getCPUUsage()`
* `uptime()`
* `argv`
* `execPath`
* `env`
* `pid`
* `arch`
* `platform`
* `sandboxed`
* `contextIsolated`
* `type`
* `version`
* `versions`
* `mas`
* `windowsStore`
* `contextId`

## Events

### Event: 'loaded'

Emitted when Electron has loaded its internal initialization script and is
beginning to load the web page or the main script.

## Properties

### `process.defaultApp` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5421
```
-->

A `boolean`. When the app is started by being passed as parameter to the default Electron executable, this
property is `true` in the main process, otherwise it is `undefined`.
For example when running the app with `electron .`, it is `true`,
even if the app is packaged ([`isPackaged`](app.md#appispackaged-readonly)) is `true`.
This can be useful to determine how many arguments will need to be sliced off from `process.argv`.

### `process.isMainFrame` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16425
```
-->

A `boolean`, `true` when the current renderer context is the "main" renderer
frame. If you want the ID of the current frame you should use `webFrame.routingId`.

### `process.mas` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2920
```
-->

A `boolean`. For Mac App Store build, this property is `true`, for other builds it is
`undefined`.

### `process.noAsar`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3641
```
-->

A `boolean` that controls ASAR support inside your application. Setting this to `true`
will disable the support for `asar` archives in Node's built-in modules.

### `process.noDeprecation`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3372
```
-->

A `boolean` (optional) that controls whether or not deprecation warnings are printed to `stderr`.
Setting this to `true` will silence deprecation warnings. This property is used
instead of the `--no-deprecation` command line flag.

### `process.resourcesPath` _Readonly_

A `string` representing the path to the resources directory.

### `process.sandboxed` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/13505
```
-->

A `boolean`. When the renderer process is sandboxed, this property is `true`,
otherwise it is `undefined`.

### `process.contextIsolated` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/28259
```
-->

A `boolean` that indicates whether the current renderer context has `contextIsolation` enabled.
It is `undefined` in the main process.

### `process.throwDeprecation`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3372
```
-->

A `boolean` that controls whether or not deprecation warnings will be thrown as
exceptions. Setting this to `true` will throw errors for deprecations. This
property is used instead of the `--throw-deprecation` command line flag.

### `process.traceDeprecation`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/3372
```
-->

A `boolean` that controls whether or not deprecations printed to `stderr` include
 their stack trace. Setting this to `true` will print stack traces for deprecations.
 This property is used instead of the `--trace-deprecation` command line flag.

### `process.traceProcessWarnings`

A `boolean` that controls whether or not process warnings printed to `stderr` include
 their stack trace. Setting this to `true` will print stack traces for process warnings
 (including deprecations). This property is used instead of the `--trace-warnings` command
 line flag.

### `process.type` _Readonly_

A `string` representing the current process's type, can be:

* `browser` - The main process
* `renderer` - A renderer process
* `service-worker` - In a service worker
* `worker` - In a web worker
* `utility` - In a node process launched as a service

### `process.versions.chrome` _Readonly_

A `string` representing Chrome's version string.

### `process.versions.electron` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1389
```
-->

A `string` representing Electron's version string.

### `process.windowsStore` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5238
```
-->

A `boolean`. If the app is running as an MSIX package (including AppX for Windows Store),
this property is `true`, otherwise it is `undefined`.

### `process.contextId` _Readonly_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/28007
```
-->

A `string` (optional) representing a globally unique ID of the current JavaScript context.
Each frame has its own JavaScript context. When contextIsolation is enabled, the isolated
world also has a separate JavaScript context.
This property is only available in the renderer process.

### `process.parentPort`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/34980
```
-->

A [`Electron.ParentPort`](parent-port.md) property if this is a [`UtilityProcess`](utility-process.md)
(or `null` otherwise) allowing communication with the parent process.

## Methods

The `process` object has the following methods:

### `process.crash()`

Causes the main thread of the current process crash.

### `process.getCreationTime()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/13542
```
-->

Returns `number | null` - The number of milliseconds since epoch, or `null` if the information is unavailable

Indicates the creation time of the application.
The time is represented as number of milliseconds since epoch. It returns null if it is unable to get the process creation time.

### `process.getCPUUsage()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/9373
```
-->

Returns [`CPUUsage`](structures/cpu-usage.md) - CPU usage of the process this is called in.

> [!NOTE]
> `percentCPUUsage` and `idleWakeupsPerSecond` are averages over the time since the
> previous call to `process.getCPUUsage()` in this process, and each call starts a new
> measurement interval. Every caller in the process shares that interval. See
> [`CPUUsage`](structures/cpu-usage.md) for details.

### `process.getHeapStatistics()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/13183
```
-->

Returns `Object`:

* `totalHeapSize` Integer
* `totalHeapSizeExecutable` Integer
* `totalPhysicalSize` Integer
* `totalAvailableSize` Integer
* `usedHeapSize` Integer
* `heapSizeLimit` Integer
* `mallocedMemory` Integer
* `peakMallocedMemory` Integer
* `doesZapGarbage` boolean

Returns an object with V8 heap statistics. Note that all statistics are reported in Kilobytes.

### `process.getBlinkMemoryInfo()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/17762
```
-->

Returns `Object`:

* `allocated` Integer - Size of all allocated objects in Kilobytes.
* `total` Integer - Total allocated space in Kilobytes.

Returns an object with Blink memory information.
It can be useful for debugging rendering / DOM related memory issues.
Note that all values are reported in Kilobytes.

### `process.getProcessMemoryInfo()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5526
```
-->

Returns `Promise<ProcessMemoryInfo>` - Resolves with a [ProcessMemoryInfo](structures/process-memory-info.md)

Returns an object giving memory usage statistics about the current process. Note
that all statistics are reported in Kilobytes.
This api should be called after app ready.

Chromium does not provide `residentSet` value for macOS. This is because macOS
performs in-memory compression of pages that haven't been recently used. As a
result the resident set size value is not what one would expect. `private` memory
is more representative of the actual pre-compression memory usage of the process
on macOS.

### `process.getSystemMemoryInfo()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/5526
```
-->

Returns `Object`:

* `total` Integer - The total amount of physical memory in Kilobytes available to the
  system.
* `free` Integer - The total amount of memory not being used by applications or disk
  cache.
* `available` Integer _Linux_ - The kernel's estimate of the amount of memory
  available for allocation without swapping, from `/proc/meminfo`
  `MemAvailable`. Use this as the memory pressure signal on Linux; `free` there
  is `MemFree`, which excludes page cache and other reclaimable memory.
* `fileBacked` Integer _macOS_ - The amount of memory that currently has been paged out to storage.
  Includes memory for file caches, network buffers, and other system services.
* `purgeable` Integer _macOS_ - The amount of memory that is marked as "purgeable". The system can reclaim it
  if memory pressure increases.
* `swapTotal` Integer _Windows_ _Linux_ - The total amount of swap memory in Kilobytes available to the
  system.
* `swapFree` Integer _Windows_ _Linux_ - The free amount of swap memory in Kilobytes available to the
  system.

Returns an object giving memory usage statistics about the entire system. Note
that all statistics are reported in Kilobytes.

### `process.getSystemVersion()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/16599
```
-->

Returns `string` - The version of the host operating system.

Example:

```js
const version = process.getSystemVersion()
console.log(version)
// On macOS -> '10.13.6'
// On Windows -> '10.0.17763'
// On Linux -> '4.15.0-45-generic'
```

> [!NOTE]
> It returns the actual operating system version instead of kernel version on macOS unlike `os.release()`.

### `process.takeHeapSnapshot(filePath)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/14456
```
-->

* `filePath` string - Path to the output file.

Returns `boolean` - Indicates whether the snapshot has been created successfully.

Takes a V8 heap snapshot and saves it to `filePath`.

### `process.hang()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1998
```
-->

Causes the main thread of the current process hang.

### `process.setFdLimit(maxDescriptors)` _macOS_ _Linux_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2642
```
-->

* `maxDescriptors` Integer

Sets the file descriptor soft limit to `maxDescriptors` or the OS hard
limit, whichever is lower for the current process.
