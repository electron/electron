# MenuItem

## Class: MenuItem

> Add items to native application menus and context menus.

Process: [Main](../glossary.md#main-process)

See [`Menu`](menu.md) for examples.

> [!WARNING]
> Electron's built-in classes cannot be subclassed in user code.
> For more information, see [the FAQ](../faq.md#class-inheritance-does-not-work-with-electron-built-in-modules).

### `new MenuItem(options)`

* `options` Object
  * `click` Function (optional) - Will be called with
    `click(menuItem, window, event)` when the menu item is clicked.
    * `menuItem` [MenuItem](menu-item.md)
    * `window` [BaseWindow](base-window.md) | undefined - This will not be defined if no window is open.
    * `event` [KeyboardEvent](structures/keyboard-event.md)
  * `role` string (optional) - Can be `undo`, `redo`, `cut`, `copy`, `paste`, `pasteAndMatchStyle`, `delete`, `selectAll`, `reload`, `forceReload`, `toggleDevTools`, `resetZoom`, `zoomIn`, `zoomOut`, `toggleSpellChecker`, `togglefullscreen`, `window`, `minimize`, `close`, `help`, `about`, `services`, `hide`, `hideOthers`, `unhide`, `quit`, `showSubstitutions`, `toggleSmartQuotes`, `toggleSmartDashes`, `toggleTextReplacement`, `startSpeaking`, `stopSpeaking`, `zoom`, `front`, `appMenu`, `fileMenu`, `editMenu`, `viewMenu`, `shareMenu`, `recentDocuments`, `toggleTabBar`, `selectNextTab`, `selectPreviousTab`, `showAllTabs`, `mergeAllWindows`, `clearRecentDocuments`, `moveTabToNewWindow` or `windowMenu` - Define the action of the menu item, when specified the
    `click` property will be ignored. See [roles](../tutorial/menus.md#roles).
  * `type` string (optional)
    * `normal`
    * `separator`
    * `submenu`
    * `checkbox`
    * `radio`
    * `header` - Only available on macOS 14 and up.
    * `palette` - Only available on macOS 14 and up.
  * `label` string (optional)
  * `accessibilityLabel` string (optional) _macOS_
  * `sublabel` string (optional) _macOS_ - Available in macOS >= 14.4
  * `toolTip` string (optional) _macOS_ - Hover text for this menu item.
  * `accelerator` string (optional) - An [Accelerator](../tutorial/keyboard-shortcuts.md#accelerators) string.
  * `icon` ([NativeImage](native-image.md) | string) (optional) - Can be a
    [NativeImage](native-image.md) or the file path of an icon.
  * `enabled` boolean (optional) - If false, the menu item will be greyed out and
    unclickable.
  * `acceleratorWorksWhenHidden` boolean (optional) _macOS_ - default is `true`, and when `false` will prevent the accelerator from triggering the item if the item is not visible.
  * `visible` boolean (optional) - If false, the menu item will be entirely hidden.
  * `checked` boolean (optional) - Should only be specified for `checkbox` or `radio` type
    menu items.
  * `registerAccelerator` boolean (optional) _Linux_ _Windows_ - If false, the accelerator won't be registered
    with the system, but it will still be displayed. Defaults to true.
  * `closeMenuOnClick` boolean (optional) _Linux_ _Windows_ - If false, clicking or tapping the item, or
    pressing <kbd>Enter</kbd> on it, runs it without closing the menu, so users can pick several `checkbox`
    or `radio` items in a row. Defaults to true.
  * `sharingItem` [SharingItem](structures/sharing-item.md) (optional) _macOS_ - The item to share when the `role` is `shareMenu`.
  * `submenu` ([MenuItemConstructorOptions](#new-menuitemoptions)[] | [Menu](menu.md)) (optional) - Should be specified
    for `submenu` type menu items. If `submenu` is specified, the `type: 'submenu'` can be omitted.
    If the value is not a [`Menu`](menu.md) then it will be automatically converted to one using
    `Menu.buildFromTemplate`.
  * `id` string (optional) - Unique within a single menu. If defined then it can be used
    as a reference to this item by the position attribute.
  * `before` string[] (optional) - Inserts this item before the item with the specified id. If
    the referenced item doesn't exist the item will be inserted at the end of  the menu. Also implies
    that the menu item in question should be placed in the same “group” as the item.
  * `after` string[] (optional) - Inserts this item after the item with the specified id. If the
    referenced item doesn't exist the item will be inserted at the end of
    the menu.
  * `beforeGroupContaining` string[] (optional) - Provides a means for a single context menu to declare
    the placement of their containing group before the containing group of the item
    with the specified id.
  * `afterGroupContaining` string[] (optional) - Provides a means for a single context menu to declare
    the placement of their containing group after the containing group of the item
    with the specified id.
  * `badge` [MenuItemBadge](structures/menu-item-badge.md) (optional) _macOS_ - A badge shown alongside
    the label, either a system-styled count (`alerts`, `updates`, `new-items`) or a custom string.
    Only available on macOS 14 and up. Not displayed in [Dock menus](dock.md#docksetmenumenu-macos).

> [!NOTE]
> `acceleratorWorksWhenHidden` is specified as being macOS-only because accelerators always work when items are hidden on Windows and Linux. The option is exposed to users to give them the option to turn it off, as this is possible in native macOS development.

### Instance Properties

The following properties are available on instances of `MenuItem`:

#### `menuItem.id`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/7498
```
-->

A `string` indicating the item's unique id.

This property can be dynamically changed.

#### `menuItem.label`

A `string` indicating the item's visible label.

This property can be dynamically changed.

#### `menuItem.accessibilityLabel` _macOS_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/50240
```
-->

A `string` indicating the item's accessibility label (used by assistive technology), if set.

This property can be dynamically changed.

#### `menuItem.click`

A `Function` that is fired when the MenuItem receives a click event.
It can be called with `menuItem.click(event, focusedWindow, focusedWebContents)`.

* `event` [KeyboardEvent](structures/keyboard-event.md)
* `focusedWindow` [BaseWindow](base-window.md)
* `focusedWebContents` [WebContents](web-contents.md)

#### `menuItem.submenu`

A [`Menu`](menu.md) (optional) containing the menu
item's submenu, if present.

#### `menuItem.type`

A `string` indicating the type of the item. Can be `normal`, `separator`, `submenu`, `checkbox`, `radio`, `header` or `palette`.

> [!NOTE]
> `header` and `palette` are only available on macOS 14 and up.

#### `menuItem.role`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/2682
```
-->

A `string` (optional) indicating the item's role, if set. Can be `undo`, `redo`, `cut`, `copy`, `paste`, `pasteAndMatchStyle`, `delete`, `selectAll`, `reload`, `forceReload`, `toggleDevTools`, `resetZoom`, `zoomIn`, `zoomOut`, `toggleSpellChecker`, `togglefullscreen`, `window`, `minimize`, `close`, `help`, `about`, `services`, `hide`, `hideOthers`, `unhide`, `quit`, `startSpeaking`, `stopSpeaking`, `zoom`, `front`, `appMenu`, `fileMenu`, `editMenu`, `viewMenu`, `shareMenu`, `recentDocuments`, `toggleTabBar`, `selectNextTab`, `selectPreviousTab`, `showAllTabs`, `mergeAllWindows`, `clearRecentDocuments`, `moveTabToNewWindow` or `windowMenu`

#### `menuItem.accelerator`

An [`Accelerator | null`](../tutorial/keyboard-shortcuts.md#accelerators) indicating the item's accelerator, if set.

#### `menuItem.userAccelerator` _Readonly_ _macOS_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/26682
```
-->

An [`Accelerator | null`](../tutorial/keyboard-shortcuts.md#accelerators) indicating the item's [user-assigned accelerator](https://developer.apple.com/documentation/appkit/nsmenuitem/1514850-userkeyequivalent?language=objc) for the menu item.

> [!NOTE]
> This property is only initialized after the `MenuItem` has been added to a `Menu`. Either via `Menu.buildFromTemplate` or via `Menu.append()/insert()`.  Accessing before initialization will just return `null`.

#### `menuItem.icon`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/1134
```
-->

A `NativeImage | string` (optional) indicating the item's icon, if set.

This property can be dynamically changed.

#### `menuItem.sublabel`

A `string` indicating the item's sublabel.

This property can be dynamically changed.

#### `menuItem.toolTip` _macOS_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/19099
```
-->

A `string` indicating the item's hover text.

#### `menuItem.enabled`

A `boolean` indicating whether the item is enabled.

This property can be dynamically changed.

#### `menuItem.visible`

A `boolean` indicating whether the item is visible.

This property can be dynamically changed.

#### `menuItem.checked`

A `boolean` indicating whether the item is checked.

This property can be dynamically changed.

A `checkbox` menu item will toggle the `checked` property on and off when
selected.

A `radio` menu item will turn on its `checked` property when clicked, and
will turn off that property for all adjacent items in the same menu.

You can add a `click` function for additional behavior.

#### `menuItem.registerAccelerator` _Linux_ _Windows_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/15723
```
-->

A `boolean` indicating if the accelerator should be registered with the
system or just displayed.

This property can be dynamically changed.

#### `menuItem.closeMenuOnClick` _Linux_ _Windows_

A `boolean` indicating whether activating the item closes the menu. When
`false`, clicking or tapping the item, or pressing <kbd>Enter</kbd> on it, runs
its `click` handler and leaves the menu open. Choosing the item by typing its
mnemonic still closes the menu.

While the menu stays open, only the check marks of the items in the same menu
as the activated item are updated. Other changes the `click` handler makes,
such as to an item's `label`, `enabled` or `visible`, or to the items of
another menu, appear the next time the menu is opened.

The option applies to the window menu bar and to menus shown with
`menu.popup()`. It has no effect on macOS, in the Linux global menu bar, or in
[`Tray`](tray.md) context menus.

This property can be dynamically changed.

#### `menuItem.sharingItem` _macOS_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/25629
```
-->

A [`SharingItem`](structures/sharing-item.md) indicating the item to share when the `role` is `shareMenu`.

This property can be dynamically changed.

#### `menuItem.commandId`

A `number` indicating an item's sequential unique id.

#### `menuItem.menu`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/354
```
-->

A [`Menu`](menu.md) that the item is a part of.

#### `menuItem.badge` _macOS_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/50805
```
-->

A [`MenuItemBadge`](structures/menu-item-badge.md) (optional) indicating the badge for the menu item.

This property can be dynamically changed; setting it to `undefined` removes the badge. Only available on
macOS 14 and up.

Badges are not displayed in [Dock menus](dock.md#docksetmenumenu-macos), though the same item
shows its badge in an application menu.
