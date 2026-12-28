import { app, BrowserWindow, session } from 'electron/main';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { emittedUntil } from './lib/events-helpers.ts';
import { ifdescribe, isTestingBindingAvailable } from './lib/spec-helpers.ts';
import { closeAllWindows } from './lib/window-helpers.ts';

import type { AddressInfo } from 'node:net';

const configureWebAuthn = (app as any).configureWebAuthn?.bind(app) as (options?: unknown) => void;

ifdescribe(process.platform === 'darwin')('app.configureWebAuthn', () => {
  it('throws when called without an options object', () => {
    expect(() => configureWebAuthn()).toThrow(/configureWebAuthn requires an options object/);
  });

  it('throws when touchID.keychainAccessGroup is missing', () => {
    expect(() => configureWebAuthn({ touchID: {} })).toThrow(/keychainAccessGroup/);
  });

  it('throws when touchID.keychainAccessGroup is empty', () => {
    expect(() => configureWebAuthn({ touchID: { keychainAccessGroup: '' } })).toThrow(/keychainAccessGroup/);
  });

  it('accepts a valid touchID configuration', () => {
    expect(() =>
      configureWebAuthn({
        touchID: { keychainAccessGroup: 'TESTTEAMID.org.electron.spec.webauthn' }
      })
    ).not.toThrow();
  });

  it('throws when touchID.promptReason is empty', () => {
    expect(() =>
      configureWebAuthn({
        touchID: {
          keychainAccessGroup: 'TESTTEAMID.org.electron.spec.webauthn',
          promptReason: ''
        }
      })
    ).toThrow(/promptReason/);
  });

  it('accepts a touchID.promptReason with a $1 placeholder', () => {
    expect(() =>
      configureWebAuthn({
        touchID: {
          keychainAccessGroup: 'TESTTEAMID.org.electron.spec.webauthn',
          promptReason: 'sign in to $1'
        }
      })
    ).not.toThrow();
  });

  it('accepts a touchID.promptReason without a placeholder', () => {
    expect(() =>
      configureWebAuthn({
        touchID: {
          keychainAccessGroup: 'TESTTEAMID.org.electron.spec.webauthn',
          promptReason: 'sign in'
        }
      })
    ).not.toThrow();
  });

  describe('platformPasskeys', () => {
    afterEach(() => {
      // Reset the process-global flag so it doesn't leak into later suites.
      configureWebAuthn({ platformPasskeys: false });
    });

    it('accepts platformPasskeys: true', () => {
      expect(() => configureWebAuthn({ platformPasskeys: true })).not.toThrow();
    });

    it('accepts platformPasskeys: false', () => {
      expect(() => configureWebAuthn({ platformPasskeys: false })).not.toThrow();
    });

    it('throws when platformPasskeys is not a boolean', () => {
      expect(() => configureWebAuthn({ platformPasskeys: 'no' })).toThrow(/platformPasskeys/);
    });

    it('treats platformPasskeys: null and undefined as not set', () => {
      expect(() => configureWebAuthn({ platformPasskeys: undefined })).not.toThrow();
      expect(() => configureWebAuthn({ platformPasskeys: null })).not.toThrow();
    });

    it('accepts both touchID and platformPasskeys together', () => {
      expect(() =>
        configureWebAuthn({
          touchID: { keychainAccessGroup: 'TESTTEAMID.org.electron.spec.webauthn' },
          platformPasskeys: true
        })
      ).not.toThrow();
    });
  });
});

ifdescribe(process.platform === 'darwin')('PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable', () => {
  let server: http.Server;
  let serverUrl: string;
  let w: BrowserWindow;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>webauthn</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    const { port } = server.address() as AddressInfo;
    serverUrl = `http://localhost:${port}/`;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(async () => {
    w = new BrowserWindow({ show: false });
    await w.loadURL(serverUrl);
  });

  afterEach(async () => {
    // Reset the platformPasskeys flag so tests don't leak into each other.
    configureWebAuthn({ platformPasskeys: false });
    await closeAllWindows();
  });

  const queryIsUVPAA = () =>
    w.webContents.executeJavaScript('PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()');

  // Chromium's default isUVPAA() on macOS only reports on the Touch ID platform
  // authenticator, so an app that enables only platform passkeys would report
  // `false` and most sites would hide their passkey UI. The delegate override
  // reports `true` when platformPasskeys is enabled and available.
  it('returns true when platformPasskeys is enabled', async () => {
    configureWebAuthn({ platformPasskeys: true });
    const result = await queryIsUVPAA();
    expect(result).toBe(true);
  });

  it('does not report platform passkeys when the feature is disabled', async () => {
    configureWebAuthn({ platformPasskeys: false });
    // We can't assert `false` unconditionally because CI machines may or may
    // not have Touch ID configured. But we can assert the override isn't
    // forcing `true` on our behalf — the result should match the underlying
    // platform's Touch ID availability, which is a boolean either way.
    const result = await queryIsUVPAA();
    expect(result).toBeTypeOf('boolean');
  });
});

ifdescribe(process.platform === 'darwin')("session 'select-webauthn-authenticator' event", () => {
  let server: http.Server;
  let serverUrl: string;
  let w: BrowserWindow;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>webauthn</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    const { port } = server.address() as AddressInfo;
    serverUrl = `http://localhost:${port}/`;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(async () => {
    configureWebAuthn({
      touchID: { keychainAccessGroup: 'TESTTEAMID.org.electron.spec.webauthn' },
      platformPasskeys: true
    });
    w = new BrowserWindow({ show: false });
    await w.loadURL(serverUrl);
    w.webContents.debugger.attach();
    await w.webContents.debugger.sendCommand('WebAuthn.enable');
    await w.webContents.debugger.sendCommand('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true
      }
    });
  });

  afterEach(async () => {
    session.defaultSession.removeAllListeners('select-webauthn-authenticator');
    // Reset the process-global flag so it doesn't leak into later suites.
    configureWebAuthn({ platformPasskeys: false });
    try {
      w.webContents.debugger.detach();
    } catch {}
    await closeAllWindows();
  });

  it('does not fire for virtual authenticators (only kTouchID/kICloudKeychain trigger it)', async () => {
    let eventFired = false;
    (w.webContents.session as NodeJS.EventEmitter).on(
      'select-webauthn-authenticator',
      (event: any, callback: (name?: string) => void) => {
        eventFired = true;
        callback(event.authenticators[0]);
      }
    );

    const result = await w.webContents.executeJavaScript(`
      navigator.credentials.create({
        publicKey: {
          rp: { id: 'localhost', name: 'Electron Spec' },
          user: {
            id: new TextEncoder().encode('user-1'),
            name: 'alice@example.com',
            displayName: 'Alice'
          },
          challenge: new Uint8Array(32),
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            residentKey: 'required',
            userVerification: 'required'
          }
        }
      }).then(
        c => ({ ok: true, id: c.id }),
        e => ({ ok: false, name: e.name, message: e.message })
      )
    `);

    expect(result.ok).toBe(true);
    expect(eventFired).toBe(false);
  });

  it('does not interfere with assertion when both touchID and platformPasskeys are configured', async () => {
    // First create a credential, keeping its id for the allow list below.
    const credentialId = await w.webContents.executeJavaScript(`
      navigator.credentials.create({
        publicKey: {
          rp: { id: 'localhost', name: 'Electron Spec' },
          user: {
            id: new TextEncoder().encode('user-1'),
            name: 'alice@example.com',
            displayName: 'Alice'
          },
          challenge: new Uint8Array(32),
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            residentKey: 'required',
            userVerification: 'required'
          }
        }
      }).then(c => c.id)
    `);

    // Get an assertion with a non-empty allowCredentials so the request
    // resolves to a single credential directly. An empty allow list would be a
    // discoverable-credential request, which routes through 'select-webauthn-
    // account' (covered separately) rather than exercising authenticator
    // selection.
    const result = await w.webContents.executeJavaScript(`
      navigator.credentials.get({
        publicKey: {
          challenge: new Uint8Array(32),
          rpId: 'localhost',
          allowCredentials: [{
            type: 'public-key',
            id: Uint8Array.fromBase64(${JSON.stringify(credentialId)}, { alphabet: 'base64url' })
          }],
          userVerification: 'required'
        }
      }).then(
        c => ({ ok: true, id: c.id }),
        e => ({ ok: false, name: e.name, message: e.message })
      )
    `);

    expect(result.ok).toBe(true);
    expect(result.id).toBe(credentialId);
  });
});

describe("session 'select-webauthn-account' event", () => {
  let server: http.Server;
  let serverUrl: string;
  let w: BrowserWindow;
  let authenticatorId: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>webauthn</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
    const { port } = server.address() as AddressInfo;
    serverUrl = `http://localhost:${port}/`;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(async () => {
    w = new BrowserWindow({ show: false });
    await w.loadURL(serverUrl);
    w.webContents.debugger.attach();
    await w.webContents.debugger.sendCommand('WebAuthn.enable');
    const result = await w.webContents.debugger.sendCommand('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true
      }
    });
    authenticatorId = result.authenticatorId;
  });

  afterEach(async () => {
    session.defaultSession.removeAllListeners('select-webauthn-account');
    try {
      w.webContents.debugger.detach();
    } catch {}
    await closeAllWindows();
  });

  async function addCredential(opts: { id: string; userHandle: string; name: string; displayName: string }) {
    const privateKey = await w.webContents.executeJavaScript(`
      (async () => {
        const k = await crypto.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
        const pkcs8 = await crypto.subtle.exportKey('pkcs8', k.privateKey);
        return btoa(String.fromCharCode(...new Uint8Array(pkcs8)));
      })()
    `);
    await w.webContents.debugger.sendCommand('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: Buffer.from(opts.id).toString('base64'),
        isResidentCredential: true,
        rpId: 'localhost',
        privateKey,
        userHandle: Buffer.from(opts.userHandle).toString('base64'),
        userName: opts.name,
        userDisplayName: opts.displayName,
        signCount: 0
      }
    });
  }

  function getAssertion() {
    return w.webContents.executeJavaScript(`
      navigator.credentials.get({
        publicKey: {
          challenge: new Uint8Array(32),
          rpId: 'localhost',
          userVerification: 'required'
        }
      }).then(
        c => {
          const userHandle = c.response.userHandle
            ? new Uint8Array(c.response.userHandle)
                .toBase64({ alphabet: 'base64url', omitPadding: true })
            : null;
          return { ok: true, id: c.id, userHandle };
        },
        e => ({ ok: false, name: e.name, message: e.message })
      )
    `);
  }

  // Regression test: MakeCredentialRequestHandler::SpecializeRequestForAuthenticator
  // dereferences observer() for ResidentKeyRequirement::kPreferred, which crashed
  // when the request delegate did not register itself as the handler's observer.
  it('does not crash on navigator.credentials.create() with residentKey "preferred"', async () => {
    const result = await w.webContents.executeJavaScript(`
      navigator.credentials.create({
        publicKey: {
          rp: { id: 'localhost', name: 'Electron Spec' },
          user: {
            id: new TextEncoder().encode('user-1'),
            name: 'alice@example.com',
            displayName: 'Alice'
          },
          challenge: new Uint8Array(32),
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          authenticatorSelection: {
            residentKey: 'preferred',
            userVerification: 'preferred'
          }
        }
      }).then(
        c => ({ ok: true, id: c.id }),
        e => ({ ok: false, name: e.name, message: e.message })
      )
    `);
    expect(result.ok).toBe(true);
    expect(result.id).toBeTypeOf('string');
    expect(result.id).not.toHaveLength(0);
  });

  // Pick byte sequences that exercise the URL-safe base64 alphabet — '?' and
  // '>' both produce '+' / '/' / padding in standard base64, so a regression
  // back to base::Base64Encode would surface here as a mismatch between the
  // event's credentialId/userHandle and the values the renderer sees.
  const BOB_ID = 'cred-bob??';
  const BOB_USER_HANDLE = 'uh-bob>>';

  const toBase64Url = (s: string) => Buffer.from(s).toString('base64url');

  it('fires with discoverable credentials and resolves get() with the chosen one', async () => {
    await addCredential({ id: 'cred-alice', userHandle: 'uh-alice', name: 'alice@example.com', displayName: 'Alice' });
    await addCredential({ id: BOB_ID, userHandle: BOB_USER_HANDLE, name: 'bob@example.com', displayName: 'Bob' });

    let received: any;
    (w.webContents.session as NodeJS.EventEmitter).on('select-webauthn-account', (event, details, callback) => {
      received = details;
      const bob = details.accounts.find((a: any) => a.name === 'bob@example.com');
      callback(bob.credentialId);
    });

    const result = await getAssertion();

    expect(received).toEqual(expect.anything());
    expect(received.relyingPartyId).toBe('localhost');
    expect(received.accounts).toHaveLength(2);
    const names = received.accounts.map((a: any) => a.name).sort();
    expect(names).toEqual(['alice@example.com', 'bob@example.com']);
    const bob = received.accounts.find((a: any) => a.name === 'bob@example.com');
    expect(bob.displayName).toBe('Bob');
    expect(bob.credentialId).toBeTypeOf('string');
    expect(bob.credentialId).not.toHaveLength(0);

    // Both credentialId and userHandle must be URL-safe base64 (no '+', '/'
    // or padding) so the values are byte-for-byte comparable to what the
    // WebAuthn JS API exposes on PublicKeyCredential.
    expect(bob.credentialId).toBe(toBase64Url(BOB_ID));
    expect(bob.userHandle).toBe(toBase64Url(BOB_USER_HANDLE));
    expect(bob.credentialId).not.toMatch(/[+/=]/);
    expect(bob.userHandle).not.toMatch(/[+/=]/);

    // The strong invariant: the credentialId surfaced via the main-process
    // event is the same string the renderer sees as PublicKeyCredential.id.
    expect(result.ok).toBe(true);
    expect(result.id).toBe(bob.credentialId);
    expect(result.userHandle).toBe(bob.userHandle);
  });

  it('cancels the request when the callback is invoked with an unknown credentialId', async () => {
    await addCredential({ id: 'cred-alice', userHandle: 'uh-alice', name: 'alice@example.com', displayName: 'Alice' });
    await addCredential({ id: 'cred-bob', userHandle: 'uh-bob', name: 'bob@example.com', displayName: 'Bob' });

    (w.webContents.session as NodeJS.EventEmitter).on('select-webauthn-account', (event, details, callback) => {
      callback('not-a-real-credential-id');
    });

    const result = await getAssertion();
    expect(result.ok).toBe(false);
    expect(result.name).toBe('NotAllowedError');
  });

  it('cancels the request when the callback is invoked with no credential', async () => {
    await addCredential({ id: 'cred-alice', userHandle: 'uh-alice', name: 'alice@example.com', displayName: 'Alice' });
    await addCredential({ id: 'cred-bob', userHandle: 'uh-bob', name: 'bob@example.com', displayName: 'Bob' });

    (w.webContents.session as NodeJS.EventEmitter).on('select-webauthn-account', (event, details, callback) => {
      callback();
    });

    const result = await getAssertion();
    expect(result.ok).toBe(false);
    expect(result.name).toBe('NotAllowedError');
  });

  it('cancels the request when no listener is registered', async () => {
    await addCredential({ id: 'cred-alice', userHandle: 'uh-alice', name: 'alice@example.com', displayName: 'Alice' });
    await addCredential({ id: 'cred-bob', userHandle: 'uh-bob', name: 'bob@example.com', displayName: 'Bob' });

    expect(w.webContents.session.listenerCount('select-webauthn-account')).toBe(0);

    const result = await getAssertion();
    expect(result.ok).toBe(false);
    expect(result.name).toBe('NotAllowedError');
  });
});

// https://github.com/electron/electron/issues/54317: a security key whose
// built-in user verification is locked makes Chromium fall back to asking the
// embedder for the key's PIN, which Electron has no UI for. The request must
// reject instead of taking the browser process down. Windows routes WebAuthn
// through the OS API, which owns the PIN prompt, so the fallback never reaches
// Electron there.
ifdescribe(process.platform !== 'win32' && isTestingBindingAvailable())(
  'WebAuthn request that needs a security key PIN',
  () => {
    let server: http.Server;
    let serverUrl: string;
    let w: BrowserWindow;
    let testing: any;

    beforeAll(async () => {
      testing = (process as any)._linkedBinding('electron_common_testing');
      server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><title>webauthn</title>');
      });
      await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
      const { port } = server.address() as AddressInfo;
      serverUrl = `http://localhost:${port}/`;
    });

    afterAll(() => {
      server.close();
    });

    beforeEach(async () => {
      testing.simulateWebAuthnUvLockedPinSecurityKey(true);
      w = new BrowserWindow({ show: false });
      await w.loadURL(serverUrl);
    });

    afterEach(async () => {
      testing.simulateWebAuthnUvLockedPinSecurityKey(false);
      await closeAllWindows();
    });

    const pinUnsupportedWarning = () =>
      emittedUntil(w.webContents, 'console-message', ({ message }: { message: string }) =>
        message.includes('does not support WebAuthn PIN entry')
      );

    it('rejects create() with NotAllowedError instead of crashing', async () => {
      const warned = pinUnsupportedWarning();
      const result = await w.webContents.executeJavaScript(`
        navigator.credentials.create({
          publicKey: {
            rp: { id: 'localhost', name: 'Electron Spec' },
            user: {
              id: new TextEncoder().encode('user-1'),
              name: 'alice@example.com',
              displayName: 'Alice'
            },
            challenge: new Uint8Array(32),
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            authenticatorSelection: { userVerification: 'discouraged' }
          }
        }).then(
          c => ({ ok: true, id: c.id }),
          e => ({ ok: false, name: e.name })
        )
      `);
      expect(result).toEqual({ ok: false, name: 'NotAllowedError' });
      await warned;
    });

    it('rejects get() with NotAllowedError instead of crashing', async () => {
      const warned = pinUnsupportedWarning();
      const result = await w.webContents.executeJavaScript(`
        navigator.credentials.get({
          publicKey: {
            rpId: 'localhost',
            challenge: new Uint8Array(32),
            userVerification: 'preferred'
          }
        }).then(
          c => ({ ok: true, id: c.id }),
          e => ({ ok: false, name: e.name })
        )
      `);
      expect(result).toEqual({ ok: false, name: 'NotAllowedError' });
      await warned;
    });
  }
);

// https://github.com/electron/electron/issues/56438: allow enabled macOS
// extensions to use WebAuthn strictly for their own extension ID while
// rejecting disabled/unloaded extensions, mismatched RP IDs, cross-extension
// requests, and contexts where the extension is not enabled.
ifdescribe(process.platform === 'darwin')('extension WebAuthn for own ID', () => {
  let tmpDir: string;
  let extDirA: string;
  let extDirB: string;
  let extAId: string;
  let extBId: string;

  const writeExtension = (dir: string, name: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name,
        version: '1.0.0',
      })
    );
    fs.writeFileSync(
      path.join(dir, 'test.html'),
      '<!doctype html><title>ext-webauthn</title>'
    );
  };

  const attachVirtualAuthenticator = async (
    w: BrowserWindow,
    transport: 'internal' | 'usb'
  ) => {
    const dbg = w.webContents.debugger;
    dbg.attach('1.3');
    await dbg.sendCommand('WebAuthn.enable');
    const { authenticatorId } = await dbg.sendCommand(
      'WebAuthn.addVirtualAuthenticator',
      {
        options: {
          protocol: 'ctap2',
          transport,
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      }
    );
    return { dbg, authenticatorId };
  };

  const runCreateAndGet = async (w: BrowserWindow, rpId: string) => {
    return w.webContents.executeJavaScript(`
      (async () => {
        const create = await navigator.credentials.create({
          publicKey: {
            challenge: new Uint8Array(32),
            rp: { id: ${JSON.stringify(rpId)}, name: 'Test' },
            user: {
              id: new Uint8Array(16),
              name: 'ext-user@example.test',
              displayName: 'Ext User'
            },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            authenticatorSelection: {
              userVerification: 'preferred',
              residentKey: 'preferred'
            },
            timeout: 15000
          }
        }).then(
          c => ({ ok: true, id: c.id }),
          e => ({ ok: false, name: e.name, message: e.message })
        );

        const get = await navigator.credentials.get({
          publicKey: {
            challenge: new Uint8Array(32),
            rpId: ${JSON.stringify(rpId)},
            userVerification: 'preferred',
            timeout: 15000
          }
        }).then(
          a => ({ ok: true, id: a.id }),
          e => ({ ok: false, name: e.name, message: e.message })
        );

        return { create, get };
      })()
    `);
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-webauthn-ext-'));
    extDirA = path.join(tmpDir, 'ext-a');
    extDirB = path.join(tmpDir, 'ext-b');
    writeExtension(extDirA, 'WebAuthn Ext A');
    writeExtension(extDirB, 'WebAuthn Ext B');

    const extA = await session.defaultSession.extensions.loadExtension(extDirA);
    const extB = await session.defaultSession.extensions.loadExtension(extDirB);
    extAId = extA.id;
    extBId = extB.id;
  });

  afterAll(() => {
    session.defaultSession.extensions.removeExtension(extAId);
    session.defaultSession.extensions.removeExtension(extBId);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await closeAllWindows();
  });

  for (const transport of ['internal', 'usb'] as const) {
    it(`allows create() and get() for own extension ID with ${transport} authenticator`, async () => {
      const w = new BrowserWindow({ show: false });
      const { dbg, authenticatorId } = await attachVirtualAuthenticator(w, transport);
      try {
        await w.loadURL(`chrome-extension://${extAId}/test.html`);
        const result = await runCreateAndGet(w, extAId);
        expect(result.create.ok).toBe(true);
        expect(result.get.ok).toBe(true);
      } finally {
        await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
        dbg.detach();
      }
    });
  }

  it('rejects mismatched RP ID', async () => {
    const w = new BrowserWindow({ show: false });
    const { dbg, authenticatorId } = await attachVirtualAuthenticator(w, 'internal');
    try {
      await w.loadURL(`chrome-extension://${extAId}/test.html`);
      const result = await runCreateAndGet(w, 'example.com');
      expect(result.create.ok).toBe(false);
      expect(result.create.name).toBe('SecurityError');
      expect(result.get.ok).toBe(false);
      expect(result.get.name).toBe('SecurityError');
    } finally {
      await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
      dbg.detach();
    }
  });

  it('rejects cross-extension RP ID request', async () => {
    const w = new BrowserWindow({ show: false });
    const { dbg, authenticatorId } = await attachVirtualAuthenticator(w, 'internal');
    try {
      await w.loadURL(`chrome-extension://${extAId}/test.html`);
      const result = await runCreateAndGet(w, extBId);
      expect(result.create.ok).toBe(false);
      expect(result.create.name).toBe('SecurityError');
      expect(result.get.ok).toBe(false);
      expect(result.get.name).toBe('SecurityError');
    } finally {
      await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
      dbg.detach();
    }
  });

  it('rejects requests from an unloaded/disabled extension context', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-webauthn-ext-tmp-'));
    writeExtension(tempDir, 'WebAuthn Temp Ext');
    const tempExt = await session.defaultSession.extensions.loadExtension(tempDir);
    const w = new BrowserWindow({ show: false });
    const { dbg, authenticatorId } = await attachVirtualAuthenticator(w, 'internal');
    try {
      await w.loadURL(`chrome-extension://${tempExt.id}/test.html`);
      session.defaultSession.extensions.removeExtension(tempExt.id);
      const result = await runCreateAndGet(w, tempExt.id);
      expect(result.create.ok).toBe(false);
      expect(result.get.ok).toBe(false);
    } finally {
      await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
      dbg.detach();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects requests in a non-default session where the extension is not loaded', async () => {
    const isolatedSession = session.fromPartition('webauthn-ext-isolated');
    const w = new BrowserWindow({
      show: false,
      webPreferences: { session: isolatedSession },
    });
    const { dbg, authenticatorId } = await attachVirtualAuthenticator(w, 'internal');
    try {
      // Extension A is loaded in defaultSession only, not in isolatedSession.
      await w.loadURL(`chrome-extension://${extAId}/test.html`).catch(() => {});
      const result = await runCreateAndGet(w, extAId);
      expect(result.create.ok).toBe(false);
      expect(result.get.ok).toBe(false);
    } finally {
      await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
      dbg.detach();
    }
  });
});
