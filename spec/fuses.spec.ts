import { describe, expect, it } from 'vitest';

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as path from 'node:path';

import { ifdescribe, isTestingBindingAvailable, startRemoteControlApp } from './lib/spec-helpers.ts';

ifdescribe(isTestingBindingAvailable())('fuses', { retry: 0 }, () => {
  it('can be enabled by command-line argument during testing', async () => {
    const child0 = spawn(process.execPath, ['-v'], { env: { NODE_OPTIONS: '-e 0' } });
    const [code0] = await once(child0, 'exit');
    // Should exit with 9 because -e is not allowed in NODE_OPTIONS
    expect(code0).toBe(9);
    const child1 = spawn(process.execPath, ['--set-fuse-node_options=0', '-v'], { env: { NODE_OPTIONS: '-e 0' } });
    const [code1] = await once(child1, 'exit');
    // Should print the version and exit with 0
    expect(code1).toBe(0);
  });

  it('disables --inspect flag when node_cli_inspect is 0', () => {
    const { status, stderr } = spawnSync(process.execPath, ['--set-fuse-node_cli_inspect=0', '--inspect', '-v'], {
      encoding: 'utf-8'
    });
    expect(stderr).not.toContain('Debugger listening on ws://');
    // Should print the version and exit with 0
    expect(status).toBe(0);
  });

  it('makes child_process.fork throw when run_as_node is 0', async () => {
    const rc = await startRemoteControlApp(['--set-fuse-run_as_node=0']);
    const message = await rc.remotely(
      (fixture: string) => {
        try {
          require('node:child_process').fork(fixture);
          return 'forked';
        } catch (error) {
          return (error as Error).message;
        }
      },
      path.join(import.meta.dirname, 'fixtures', 'module', 'noop.js')
    );
    expect(message).toContain('runAsNode fuse is disabled');
  });

  describe('wasm_trap_handlers in node processes', () => {
    // Same as the per-test timeout in spec/vitest.config.ts.
    const spawnTimeout = Number(process.env.ELECTRON_SPEC_TIMEOUT) || 30_000;

    const runAsNodeEnv = (extraEnv: Record<string, string> = {}) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv, ELECTRON_RUN_AS_NODE: '1' };
      if (!('NODE_OPTIONS' in extraEnv)) delete env.NODE_OPTIONS;
      return env;
    };

    // Read the script from stdin so that Node.js passes the fuse switch
    // through to process.argv instead of rejecting it.
    const isTrapHandlerEnabled = (nodeFlags: string[], extraArgs: string[] = []) => {
      const { error, status, signal, stdout, stderr } = spawnSync(
        process.execPath,
        ['--allow-natives-syntax', ...nodeFlags, '-', ...extraArgs],
        {
          env: runAsNodeEnv(),
          input: 'console.log(%IsWasmTrapHandlerEnabled())',
          encoding: 'utf-8',
          timeout: spawnTimeout
        }
      );
      expect(error, stderr).toBeUndefined();
      expect(signal, stderr).toBeNull();
      expect(status, stderr).toBe(0);
      expect(stdout.trim()).toMatch(/^(true|false)$/);
      return stdout.trim() === 'true';
    };

    it('disables WebAssembly trap handlers when wasm_trap_handlers is 0', () => {
      expect(isTrapHandlerEnabled([], ['--set-fuse-wasm_trap_handlers=0'])).toBe(false);
    });

    it('honours --disable-wasm-trap-handler', () => {
      expect(isTrapHandlerEnabled(['--disable-wasm-trap-handler'])).toBe(false);
    });

    // Enabling V8's trap handler a second time aborts the process.
    it('does not crash with --no-disable-wasm-trap-handler', () => {
      expect(isTrapHandlerEnabled(['--no-disable-wasm-trap-handler'])).toBe(isTrapHandlerEnabled([]));
    });

    describe('rejects --no-disable-wasm-trap-handler when wasm_trap_handlers is 0', () => {
      const expectRejected = (nodeFlags: string[], env: Record<string, string> = {}) => {
        const { error, status, signal, stdout, stderr } = spawnSync(
          process.execPath,
          [...nodeFlags, '-', '--set-fuse-wasm_trap_handlers=0'],
          {
            env: runAsNodeEnv(env),
            input: 'console.log("ran")',
            encoding: 'utf-8',
            timeout: spawnTimeout
          }
        );
        expect(error, stderr).toBeUndefined();
        expect(signal, stderr).toBeNull();
        expect(status, stderr).toBe(9);
        expect(stderr).toContain(
          '--no-disable-wasm-trap-handler is not allowed when the wasmTrapHandlers fuse is disabled'
        );
        expect(stdout).not.toContain('ran');
      };

      it('on the command line', () => {
        expectRejected(['--no-disable-wasm-trap-handler']);
      });

      it('in NODE_OPTIONS', () => {
        expectRejected([], { NODE_OPTIONS: '--no-disable-wasm-trap-handler' });
      });
    });
  });

  it('disables fetching file:// URLs when grant_file_protocol_extra_privileges is 0', async () => {
    const rc = await startRemoteControlApp(['--set-fuse-grant_file_protocol_extra_privileges=0']);
    await expect(
      rc.remotely(
        async (fixture: string) => {
          const { BrowserWindow } = require('electron');
          const bw = new BrowserWindow({ show: false });
          await bw.loadFile(fixture);
          return await bw.webContents.executeJavaScript("ajax('file:///etc/passwd')");
        },
        path.join(import.meta.dirname, 'fixtures', 'pages', 'fetch.html')
      )
    ).rejects.toThrow('Failed to fetch');
  });

  describe('cookie_encryption', () => {
    it('allows setting and retrieving cookies when enabled', async () => {
      const rc = await startRemoteControlApp(['--set-fuse-cookie_encryption=1']);
      const result = await rc.remotely(async () => {
        const { session } = require('electron');
        const ses = session.defaultSession;
        const testUrl = 'https://example.com';

        await ses.clearStorageData({ storages: ['cookies'] });

        await ses.cookies.set({
          url: testUrl,
          name: 'test_cookie',
          value: 'encrypted_value_12345',
          expirationDate: Math.floor(Date.now() / 1000) + 3600
        });

        await ses.cookies.set({
          url: testUrl,
          name: 'secure_cookie',
          value: 'secret_data_67890',
          secure: true,
          httpOnly: true,
          expirationDate: Math.floor(Date.now() / 1000) + 7200
        });

        const cookies = await ses.cookies.get({ url: testUrl });
        const testCookie = cookies.find((c: Electron.Cookie) => c.name === 'test_cookie');
        const secureCookie = cookies.find((c: Electron.Cookie) => c.name === 'secure_cookie');

        return {
          cookieCount: cookies.length,
          testCookieValue: testCookie?.value,
          secureCookieValue: secureCookie?.value,
          secureCookieIsSecure: secureCookie?.secure,
          secureCookieIsHttpOnly: secureCookie?.httpOnly
        };
      });

      expect(result.cookieCount).toBe(2);
      expect(result.testCookieValue).toBe('encrypted_value_12345');
      expect(result.secureCookieValue).toBe('secret_data_67890');
      expect(result.secureCookieIsSecure).toBe(true);
      expect(result.secureCookieIsHttpOnly).toBe(true);
    });

    it('persists cookies across sessions when enabled', async () => {
      const rc = await startRemoteControlApp(['--set-fuse-cookie_encryption=1']);

      await rc.remotely(async () => {
        const { session } = require('electron');
        await session.defaultSession.clearStorageData({ storages: ['cookies'] });
        await session.defaultSession.cookies.set({
          url: 'https://example.com',
          name: 'persistent_cookie',
          value: 'persist_me',
          expirationDate: Math.floor(Date.now() / 1000) + 86400
        });
      });

      await rc.remotely(async () => {
        const { session } = require('electron');
        await session.defaultSession.cookies.flushStore();
      });

      const result = await rc.remotely(async () => {
        const { session } = require('electron');
        const cookies = await session.defaultSession.cookies.get({ url: 'https://example.com' });
        const cookie = cookies.find((c: Electron.Cookie) => c.name === 'persistent_cookie');
        return cookie?.value;
      });

      expect(result).toBe('persist_me');
    });
  });
});
