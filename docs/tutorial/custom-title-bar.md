# Custom Title Bar

## Basic tutorial

Application windows have a default [chrome][] applied by the OS. Not to be confused
with the Google Chrome browser, window _chrome_ refers to the parts of the window (e.g.
title bar, toolbars, controls) that are not a part of the main web content. While the
default title bar provided by the OS chrome is sufficient for simple use cases, many
applications opt to remove it. Implementing a custom title bar can help your application
feel more modern and consistent across platforms.

You can follow along with this tutorial by opening Fiddle with the following starter code.

```fiddle docs/fiddles/features/window-customization/custom-title-bar/starter-code

```

### Remove the default title bar

Let’s start by configuring a window with native window controls and a hidden title bar.
To remove the default title bar, set the [`BaseWindowConstructorOptions`][] `titleBarStyle`
param in the `BrowserWindow` constructor to `'hidden'`.

```fiddle docs/fiddles/features/window-customization/custom-title-bar/remove-title-bar

```

### Add native window controls _Windows_ _Linux_

On macOS, setting `titleBarStyle: 'hidden'` removes the title bar while keeping the window’s
traffic light controls available in the upper left hand corner. However on Windows and Linux,
you’ll need to add window controls back into your `BrowserWindow` by setting the
[`BaseWindowConstructorOptions`][] `titleBarOverlay` param in the `BrowserWindow` constructor.

```fiddle docs/fiddles/features/window-customization/custom-title-bar/native-window-controls

```

Setting `titleBarOverlay: true` is the simplest way to expose window controls back into
your `BrowserWindow`. If you’re interested in customizing the window controls further,
check out the sections [Custom traffic lights][] and [Custom window controls][] that cover
this in more detail.

### Create a custom title bar

Now, let’s implement a simple custom title bar in the `webContents` of our `BrowserWindow`.
There’s nothing fancy here, just HTML and CSS!

```fiddle docs/fiddles/features/window-customization/custom-title-bar/custom-title-bar

```

Currently our application window can’t be moved. Since we’ve removed the default title bar,
the application needs to tell Electron which regions are draggable. We’ll do this by adding
the CSS style `app-region: drag` to the custom title bar. Now we can drag the custom title
bar to reposition our app window!

```fiddle docs/fiddles/features/window-customization/custom-title-bar/custom-drag-region

```

For more information around how to manage drag regions defined by your electron application,
see the [Custom draggable regions][] section below.

One more step: we should make sure our title bar content doesn't overlap with the native
window controls. Buttons can appear on the right or left side of the frame (or both) depending
on RTL and the user's settings. We can create a safe area using the CSS variables
`env(titlebar-area-x, 0px)` and `env(titlebar-area-width, 100%)`.

```fiddle docs/fiddles/features/window-customization/custom-title-bar/safe-area

```

Congratulations, you've just implemented a basic custom title bar!

## Advanced window customization

### Custom traffic lights _macOS_

#### Customize the look of your traffic lights _macOS_

The `customButtonsOnHover` title bar style will hide the traffic lights until you hover
over them. This is useful if you want to create custom traffic lights in your HTML but still
use the native UI to control the window.

```js
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({ titleBarStyle: 'customButtonsOnHover' })
```

#### Customize the traffic light position _macOS_

To modify the position of the traffic light window controls, there are two configuration
options available.

Applying `hiddenInset` title bar style will shift the vertical inset of the traffic lights
by a fixed amount.

```js title='main.js'
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({ titleBarStyle: 'hiddenInset' })
```

If you need more granular control over the positioning of the traffic lights, you can pass
a set of coordinates to the `trafficLightPosition` option in the `BrowserWindow`
constructor.

```js title='main.js'
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({
  titleBarStyle: 'hidden',
  trafficLightPosition: { x: 10, y: 10 }
})
```

#### Show and hide the traffic lights programmatically _macOS_

You can also show and hide the traffic lights programmatically from the main process.
The `win.setWindowButtonVisibility` forces traffic lights to be shown or hidden depending
on the value of its boolean parameter.

```js title='main.js'
const { BrowserWindow } = require('electron')

const win = new BrowserWindow()
// hides the traffic lights
win.setWindowButtonVisibility(false)
```

> [!NOTE]
> Given the number of APIs available, there are many ways of achieving this. For instance,
> combining `frame: false` with `win.setWindowButtonVisibility(true)` will yield the same
> layout outcome as setting `titleBarStyle: 'hidden'`.

#### Fullscreen custom title bars _macOS_

By default, macOS reveals its own title bar when the pointer reaches the top edge
of a fullscreen window, and the Window Controls Overlay is disabled. To make a
custom title bar follow the menu bar's reveal animation, set `fullscreen` in the
`titleBarOverlay` constructor options:

```js title='main.js'
const { BrowserWindow } = require('electron')
const path = require('node:path')

const win = new BrowserWindow({
  titleBarStyle: 'hidden',
  titleBarOverlay: {
    height: 40,
    fullscreen: 'revealNativeTitlebar'
  },
  webPreferences: {
    preload: path.join(__dirname, 'preload.js')
  }
})

win.on('window-controls-overlay-changed', (_event, _bounds, overlaid) => {
  win.webContents.send('titlebar-overlaid', overlaid)
})
```

Choose `revealNativeTitlebar` to keep the system title bar and place the custom title bar below
it, or `revealTrafficLights` to hide the system title bar and slide the native traffic
lights horizontally into the custom title bar. Both modes are opt-in and require
`titleBarStyle: 'hidden'` or `'hiddenInset'` on a local window, without `appShim`.

Position the title bar using the existing Window Controls Overlay CSS environment
variables. Keep the file or page content in place so the revealed title bar
overlays it rather than changing its layout:

```css
#titlebar {
  position: fixed;
  top: env(titlebar-area-y, 0px);
  height: env(titlebar-area-height, 40px);
  width: 100%;
  background: rgb(173 216 230 / 70%);
  app-region: drag;
}

#titlebar-content {
  margin-left: env(titlebar-area-x, 0px);
  width: env(titlebar-area-width, 100%);
}

.titlebar-overlaid #titlebar {
  background: #add8e6;
}
```

The event's `overlaid` argument reports that native fullscreen title-bar chrome is
revealed, including during its reveal and hide animations. Forward this state to the renderer to
make a transparent custom title bar opaque during the reveal, for example.

```js title='preload.js'
const { ipcRenderer } = require('electron')

let overlaid = false
const updateTitlebar = () => {
  document.documentElement.classList.toggle('titlebar-overlaid', overlaid)
}

ipcRenderer.on('titlebar-overlaid', (_event, value) => {
  overlaid = value
  if (document.readyState !== 'loading') updateTitlebar()
})
window.addEventListener('DOMContentLoaded', updateTitlebar)
```

The overlay geometry also updates through
`navigator.windowControlsOverlay`'s `geometrychange` event. Apps that place their
title bar in a separate `WebContentsView` can use the window's
[`window-controls-overlay-changed`](../api/base-window.md#event-window-controls-overlay-changed)
event to obtain geometry relative to the window's content area.

:::warning Mac App Store
These modes use private macOS APIs and are unavailable in Mac App Store builds of
Electron (`is_mas_build = true`).
:::

#### Custom window controls

The [Window Controls Overlay API][] is a web standard that gives web apps the ability to
customize their title bar region when installed on desktop. Electron exposes this API
through the `titleBarOverlay` option in the `BrowserWindow` constructor. When `titleBarOverlay`
is enabled, the window controls become exposed in their default position, and DOM elements
cannot use the area underneath this region.

> [!NOTE]
> `titleBarOverlay` requires the `titleBarStyle` param in the `BrowserWindow` constructor
> to have a value other than `default`.

The custom title bar tutorial covers a [basic example][Add native window controls] of exposing
window controls by setting `titleBarOverlay: true`. The height, color (_Windows_ _Linux_), and
symbol colors (_Windows_) of the window controls can be customized further by setting
`titleBarOverlay` to an object.

The value passed to the `height` property must be an integer. The `color` and `symbolColor`
properties accept `rgba()`, `hsla()`, and `#RRGGBBAA` color formats and support transparency.
If a color option is not specified, the color will default to its system color for the window
control buttons. Similarly, if the height option is not specified, the window controls will
default to the standard system height:

```js title='main.js'
const { BrowserWindow } = require('electron')

const win = new BrowserWindow({
  titleBarStyle: 'hidden',
  titleBarOverlay: {
    color: '#2f3241',
    symbolColor: '#74b1be',
    height: 60
  }
})
```

> [!NOTE]
> Once your title bar overlay is enabled from the main process, you can access the overlay's
> color and dimension values from a renderer using a set of readonly
> [JavaScript APIs][overlay-javascript-apis] and [CSS Environment Variables][overlay-css-env-vars].

[Add native window controls]: #add-native-window-controls-windows-linux
[`BaseWindowConstructorOptions`]: ../api/structures/base-window-options.md
[chrome]: https://developer.mozilla.org/en-US/docs/Glossary/Chrome
[Custom draggable regions]: ./custom-window-interactions.md#custom-draggable-regions
[Custom traffic lights]: #custom-traffic-lights-macos
[Custom window controls]: #custom-window-controls
[overlay-css-env-vars]: https://github.com/WICG/window-controls-overlay/blob/main/explainer.md#css-environment-variables
[overlay-javascript-apis]: https://github.com/WICG/window-controls-overlay/blob/main/explainer.md#javascript-apis
[Window Controls Overlay API]: https://github.com/WICG/window-controls-overlay/blob/main/explainer.md
