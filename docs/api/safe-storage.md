# safeStorage

> Allows access to simple encryption and decryption of strings for storage on the local machine.

Process: [Main](../glossary.md#main-process)

This module adds extra protection to data being stored on disk by using OS-provided cryptography systems. Current
security semantics for each platform are outlined below.

> [!NOTE]
> The synchronous API (`isEncryptionAvailable`/`encryptString`/`decryptString`) was removed in Electron 46.
> Use `isAsyncEncryptionAvailable`/`encryptStringAsync`/`decryptStringAsync`; data encrypted with the
> synchronous API decrypts with `decryptStringAsync`.

## Platform-Specific Key Providers

* **macOS**: Encryption keys are stored for your app in [Keychain Access](https://support.apple.com/en-ca/guide/keychain-access/kyca1083/mac) in a way that prevents
other applications from loading them without user override. Therefore, content is protected from other users and other apps running in the same userspace.
* **Windows**: Encryption keys are generated via [DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata). As per the Windows documentation: "Typically, only a user with the same logon credential as the user who encrypted the data can typically decrypt the data". Therefore, content is protected from other users on the same machine, but not from other apps running in the
same userspace.
* **Linux**: Encryption keys are generated and stored in a secret store that varies depending on your window manager and system setup, so the
security semantics of content protected via the `safeStorage` API vary between window managers and secret stores. Multiple key providers may be available:
  * [`org.freedesktop.portal.Secret`](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Secret.html): Uses the Portal Secret D-Bus interface to retrieve application-specific secrets. This is the preferred provider for sandboxed environments like Flatpak.
  * [Secret Service API](https://specifications.freedesktop.org/secret-service/latest/) and KWallet: Uses the freedesktop.org Secret Service API (e.g., GNOME Keyring) or KWallet for key storage. Options currently supported are `kwallet`, `kwallet5`, `kwallet6` and `gnome-libsecret`, selected from the desktop environment or the `--password-store` command line flag.
  * Note that not all Linux setups have an available secret store. If no secret store is available, items stored in using the `safeStorage` API will be unprotected as they are encrypted via hardcoded plaintext password. You can detect when this happens when `safeStorage.getSelectedStorageBackend()` returns `basic_text`.

Note that on macOS, access to the system Keychain is required and may prompt the user.
The same is true for Linux, if a password management tool is available.

The operations are non-blocking and support key rotation (indicated by `shouldReEncrypt`) and temporary unavailability handling (indicated by `isTemporarilyUnavailable`).

> [!IMPORTANT]
> On macOS, your app should be [code signed](../tutorial/code-signing.md#macos-apis-that-require-code-signing)
> for `safeStorage` to behave consistently. Without a valid, consistent signature,
> macOS may not recognize different builds of your app as the same application,
> which can cause the Keychain to re-prompt the user for permission on every update.

## Events

The `safeStorage` module emits the following events:

## Methods

The `safeStorage` module has the following methods:

### `safeStorage.isAsyncEncryptionAvailable()`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49054
```
-->

Returns `Promise<boolean>` - Resolves with whether encryption is available for
asynchronous safeStorage operations.

The asynchronous encryptor is initialized lazily the first time this method,
`encryptStringAsync`, or `decryptStringAsync` is called after the app is ready.
The returned promise resolves once initialization completes.

### `safeStorage.encryptStringAsync(plainText)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49054
```
-->

* `plainText` string

Returns `Promise<Buffer>` -  An array of bytes representing the encrypted string.

### `safeStorage.decryptStringAsync(encrypted)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/49054
```
-->

* `encrypted` Buffer

Returns `Promise<Object>` - Resolve with an object containing the following:

* `shouldReEncrypt` boolean - whether the decrypted data should be re-encrypted because
  the key has been rotated or a new key is available that provides a different security level.
  If `true`, pass `result` to `encryptStringAsync` and replace the stored ciphertext with
  the returned `Buffer`.
* `result` string - the decrypted string.

Re-encryption uses the currently preferred key. Calling `decryptStringAsync` again does not
update the stored ciphertext. If you do not re-encrypt and save the new ciphertext, the
stored data continues to depend on the old key. If that key is permanently lost,
the old ciphertext can no longer be decrypted. `shouldReEncrypt` does not mean that the
current decryption failed or that the old key is already unavailable.

For example, this main-process function reads an encrypted file, re-encrypts its contents
when requested, and returns the plaintext. Call it after the app is ready:

```js
const { safeStorage } = require('electron')
const { readFile, writeFile } = require('node:fs/promises')

async function readEncryptedString(filePath) {
  const encrypted = await readFile(filePath)
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted)

  if (shouldReEncrypt) {
    const reEncrypted = await safeStorage.encryptStringAsync(result)
    await writeFile(filePath, reEncrypted)
  }

  return result
}
```

### `safeStorage.setUsePlainTextEncryption(usePlainText)`

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/38873
```
-->

* `usePlainText` boolean

This function on Linux will force the module to use an in memory password for creating
symmetric key that is used for encrypt/decrypt functions when a valid OS password
manager cannot be determined for the current active desktop environment. This function
is a no-op on Windows and MacOS.

### `safeStorage.getSelectedStorageBackend()` _Linux_

<!--
```YAML history
added:
  - pr-url: https://github.com/electron/electron/pull/38873
```
-->

Returns `string` - User friendly name of the password manager selected on Linux.

This function will return one of the following values:

* `basic_text` - When the desktop environment is not recognised or if the following
command line flag is provided `--password-store="basic"`.
* `gnome_libsecret` - When the desktop environment is `X-Cinnamon`, `Deepin`, `GNOME`, `Pantheon`, `XFCE`, `UKUI`, `unity` or if the following command line flag is provided `--password-store="gnome-libsecret"`.
* `kwallet` - When the desktop session is `kde4` or if the following command line flag
is provided `--password-store="kwallet"`.
* `kwallet5` - When the desktop session is `kde5` or if the following command line flag
is provided `--password-store="kwallet5"`.
* `kwallet6` - When the desktop session is `kde6` or if the following command line flag
is provided `--password-store="kwallet6"`.
* `unknown` - When the function is called before app has emitted the `ready` event.
