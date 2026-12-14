import { describe, expect, it } from 'vitest';

import * as fs from 'node:fs';
import * as path from 'node:path';

import { ifdescribe, ifit, isTestingBindingAvailable, startRemoteControlApp } from './lib/spec-helpers.ts';

interface CacheResult {
  matchingAccepted: boolean;
  matchingValue: number;
  foreignAccepted: boolean;
  foreignValue: number;
  rebuiltAccepted: boolean;
  rebuiltValue: number;
}

const fixture = path.resolve(import.meta.dirname, 'fixtures/api/v8-code-cache.cjs');
const buildDir =
  process.platform === 'darwin'
    ? path.resolve(path.dirname(process.execPath), '../../..')
    : path.dirname(process.execPath);
const builder = path.join(buildDir, 'gen', 'electron', 'v8-code-cache', 'wasm-module-builder.js');
// Packagers that supply their own V8 embedder string at build time set the same
// value when running specs (see docs/development/patches.md).
const embedderOverride = process.env.ELECTRON_V8_EMBEDDER_STRING ?? '';

describe('V8 patch code cache compatibility', { retry: 0 }, () => {
  ifit(embedderOverride === '')('exposes a nonempty V8 version with a 16-hex Electron patch fingerprint', () => {
    expect(process.versions.v8).toBeTypeOf('string');
    expect(process.versions.v8).not.toBe('');
    expect(process.versions.v8).toMatch(/^\d+\.\d+\.\d+(?:\.\d+)?-electron\.[0-9a-f]{16}(?: \(candidate\))?$/);
  });

  ifit(embedderOverride !== '')('exposes the packager-supplied V8 embedder string', () => {
    const version = process.versions.v8.replace(/ \(candidate\)$/, '');
    expect(version.slice(-embedderOverride.length)).toBe(embedderOverride);
    expect(version.slice(0, -embedderOverride.length)).toMatch(/^\d+\.\d+\.\d+(?:\.\d+)?$/);
  });

  ifdescribe(isTestingBindingAvailable())('serialized caches', () => {
    it('rejects JavaScript caches from a different patch fingerprint and falls back to source', async () => {
      const { remotely } = await startRemoteControlApp();
      const result: CacheResult = await remotely((file: string) => require(file).javascript(), fixture);
      expect(result).toEqual({
        matchingAccepted: true,
        matchingValue: 42,
        foreignAccepted: false,
        foreignValue: 42,
        rebuiltAccepted: true,
        rebuiltValue: 42
      });
    });

    ifit(fs.existsSync(builder))(
      'rejects serialized WebAssembly from a different patch fingerprint and falls back safely',
      async () => {
        const { remotely } = await startRemoteControlApp(['--js-flags=--no-liftoff --no-wasm-lazy-compilation']);
        const result: CacheResult = await remotely(
          (file: string, helper: string) => require(file).webassembly(helper),
          fixture,
          builder
        );
        expect(result).toEqual({
          matchingAccepted: true,
          matchingValue: 1,
          foreignAccepted: false,
          foreignValue: 1,
          rebuiltAccepted: true,
          rebuiltValue: 1
        });
      }
    );
  });
});
