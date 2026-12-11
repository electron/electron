import { BrowserWindow } from 'electron';
import { app } from 'electron/main';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as cp from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import { defer, getSpecTimeout, ifdescribe, spawnAndWait } from './lib/spec-helpers.ts';
import { closeAllWindows } from './lib/window-helpers.ts';

describe('process module', () => {
  function generateSpecs(
    invoke: <T extends (...args: any[]) => any>(fn: T, ...args: Parameters<T>) => Promise<ReturnType<T>>
  ) {
    describe('process.getCreationTime()', () => {
      it('returns a creation time', async () => {
        const creationTime = await invoke(() => process.getCreationTime());
        expect(creationTime).toBeTypeOf('number');
        expect(creationTime).toBeGreaterThanOrEqual(0);
      });
    });

    describe('process.getCPUUsage()', () => {
      it('returns a cpu usage object', async () => {
        const cpuUsage = await invoke(() => process.getCPUUsage());
        expect(cpuUsage.percentCPUUsage).toBeTypeOf('number');
        expect(cpuUsage.cumulativeCPUUsage).toBeTypeOf('number');
        expect(cpuUsage.idleWakeupsPerSecond).toBeTypeOf('number');
      });
    });

    describe('process.getBlinkMemoryInfo()', () => {
      it('returns blink memory information object', async () => {
        const heapStats = await invoke(() => process.getBlinkMemoryInfo());
        expect(heapStats.allocated).toBeTypeOf('number');
        expect(heapStats.total).toBeTypeOf('number');
      });
    });

    describe('process.getProcessMemoryInfo()', () => {
      it('resolves promise successfully with valid data', async () => {
        const memoryInfo = await invoke(() => process.getProcessMemoryInfo());
        expect(memoryInfo).toBeTypeOf('object');
        if (process.platform === 'linux' || process.platform === 'win32') {
          expect(memoryInfo.residentSet).toBeTypeOf('number');
          expect(memoryInfo.residentSet).toBeGreaterThan(0);
        }
        expect(memoryInfo.private).toBeTypeOf('number');
        expect(memoryInfo.private).toBeGreaterThan(0);
        // Shared bytes can be zero
        expect(memoryInfo.shared).toBeTypeOf('number');
        expect(memoryInfo.shared).toBeGreaterThan(-1);
      });
    });

    describe('process.getSystemMemoryInfo()', () => {
      it('returns system memory info object', async () => {
        const systemMemoryInfo = await invoke(() => process.getSystemMemoryInfo());
        expect(systemMemoryInfo.free).toBeTypeOf('number');
        expect(systemMemoryInfo.total).toBeTypeOf('number');
        if (process.platform === 'linux') {
          expect(systemMemoryInfo.available).toBeTypeOf('number');
          expect(systemMemoryInfo.available).toBeGreaterThan(0);
        }
      });
    });

    describe('process.getSystemVersion()', () => {
      it('returns a string', async () => {
        const systemVersion = await invoke(() => process.getSystemVersion());
        expect(systemVersion).toBeTypeOf('string');
      });
    });

    describe('process.getHeapStatistics()', () => {
      it('returns heap statistics object', async () => {
        const heapStats = await invoke(() => process.getHeapStatistics());
        expect(heapStats.totalHeapSize).toBeTypeOf('number');
        expect(heapStats.totalHeapSizeExecutable).toBeTypeOf('number');
        expect(heapStats.totalPhysicalSize).toBeTypeOf('number');
        expect(heapStats.totalAvailableSize).toBeTypeOf('number');
        expect(heapStats.usedHeapSize).toBeTypeOf('number');
        expect(heapStats.heapSizeLimit).toBeTypeOf('number');
        expect(heapStats.mallocedMemory).toBeTypeOf('number');
        expect(heapStats.peakMallocedMemory).toBeTypeOf('number');
        expect(heapStats.doesZapGarbage).toBeTypeOf('boolean');
      });
    });

    describe('process.takeHeapSnapshot()', () => {
      // DISABLED-FIXME(nornagon): this seems to take a really long time when run in the
      // main process, for unknown reasons.
      it('returns true on success', async () => {
        const filePath = path.join(app.getPath('temp'), 'test.heapsnapshot');
        defer(() => {
          try {
            fs.unlinkSync(filePath);
          } catch {
            // ignore error
          }
        });

        const success = await invoke((filePath: string) => process.takeHeapSnapshot(filePath), filePath);
        expect(success).toBe(true);
        const stats = fs.statSync(filePath);
        expect(stats.size).not.toBe(0);
      });

      it('returns false on failure', async () => {
        const success = await invoke((filePath: string) => process.takeHeapSnapshot(filePath), '');
        expect(success).toBe(false);
      });
    });
  }

  describe('renderer process', () => {
    let w: BrowserWindow;
    beforeAll(async () => {
      w = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
      await w.loadURL('about:blank');
    });
    afterAll(closeAllWindows);

    generateSpecs((fn, ...args) => {
      const jsonArgs = args.map((value) => JSON.stringify(value)).join(',');
      return w.webContents.executeJavaScript(`(${fn.toString()})(${jsonArgs})`);
    });

    describe('process.contextId', () => {
      it('is a string', async () => {
        const contextId = await w.webContents.executeJavaScript('process.contextId');
        expect(contextId).toBeTypeOf('string');
      });
    });
  });

  describe('main process', () => {
    generateSpecs((fn, ...args) => fn(...args));
  });

  ifdescribe(process.platform === 'linux')('process.env', () => {
    it('can add variables while another thread reads the environment', async () => {
      const fixture = path.join(import.meta.dirname, 'fixtures', 'api', 'environ-write-race.js');
      const child = cp.spawn(process.execPath, [fixture], { stdio: ['ignore', 'pipe', 'inherit'] });
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      const [code, signal] = await once(child, 'close');
      expect({ code, signal, stdout: stdout.trim() }).toEqual({ code: 0, signal: null, stdout: 'done' });
    });
  });

  ifdescribe(
    process.platform === 'linux' &&
      !process.env.ELECTRON_SKIP_NATIVE_MODULE_TESTS &&
      Boolean(
        (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
          ?.glibcVersionRuntime
      )
  )('pre-DT_INIT interposers', () => {
    function readExact(fd: number, buf: Buffer, fileOffset: number): boolean {
      let total = 0;
      while (total < buf.length) {
        const n = fs.readSync(fd, buf, total, buf.length - total, fileOffset + total);
        if (n <= 0) return false;
        total += n;
      }
      return true;
    }

    function hasHiddenRelr(binaryPath: string): boolean {
      const fd = fs.openSync(binaryPath, 'r');
      try {
        const ehdr = Buffer.alloc(64);
        if (!readExact(fd, ehdr, 0)) return false;
        // Little-endian ELF64 only.
        if (ehdr.subarray(0, 4).toString('binary') !== '\x7fELF' || ehdr[4] !== 2 || ehdr[5] !== 1) {
          return false;
        }
        const phoff = Number(ehdr.readBigUInt64LE(0x20));
        const phentsize = ehdr.readUInt16LE(0x36);
        const phnum = ehdr.readUInt16LE(0x38);
        const phbuf = Buffer.alloc(phentsize * phnum);
        if (!readExact(fd, phbuf, phoff)) return false;
        let dynOffset = -1;
        let dynSize = 0;
        for (let i = 0; i < phnum; i++) {
          const off = i * phentsize;
          if (phbuf.readUInt32LE(off) === 2 /* PT_DYNAMIC */) {
            dynOffset = Number(phbuf.readBigUInt64LE(off + 8));
            dynSize = Number(phbuf.readBigUInt64LE(off + 32));
            break;
          }
        }
        if (dynOffset < 0 || dynSize <= 0) return false;
        const dynbuf = Buffer.alloc(dynSize);
        if (!readExact(fd, dynbuf, dynOffset)) return false;
        const hiddenDtRelr = BigInt(36 | 0x8000000);
        for (let off = 0; off + 16 <= dynSize; off += 16) {
          const tag = dynbuf.readBigInt64LE(off);
          if (tag === 0n) break;
          if (tag === hiddenDtRelr) return true;
        }
        return false;
      } finally {
        fs.closeSync(fd);
      }
    }

    let preloadPath: string;
    let hiddenRelr = false;
    let glibcAtLeast234 = true;

    beforeAll(() => {
      ({ preloadPath } = createRequire(import.meta.url)('@electron-ci/preinit-interposers'));
      hiddenRelr = hasHiddenRelr(process.execPath);
      const glibcVer = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)
        ?.header?.glibcVersionRuntime;
      if (glibcVer) {
        const [major, minor] = glibcVer.split('.').map((part) => parseInt(part, 10));
        glibcAtLeast234 = major > 2 || (major === 2 && minor >= 34);
      }
    });

    // On hidden-RELR builds, preinit_interposers.so prints "<before>><after>"
    // indicating whether the __malloc_hook RELR canary was relocated before
    // and after the interposer call. Because close(), localtime*(), and
    // getaddrinfo() gate their non-passthrough paths on flags that stay
    // false until after main(), calling them from a -z initfirst constructor
    // covers their entire reachable pre-DT_INIT surface:
    // - A SIGSEGV here means the interposer read relocated data before
    //   DT_INIT; either keep it relocation-free or guard it with
    //   EnsureHiddenRelrApplied().
    // - "?>" means PartitionAlloc dropped __malloc_hook (e.g. after a
    //   sysroot upgrade past glibc 2.34) and preinit.c needs another
    //   exported RELR-relocated STT_OBJECT canary.
    const cases: Array<{ name: string; expectAfterWhenHidden: '0' | '1' }> = [
      { name: 'close', expectAfterWhenHidden: '0' },
      { name: 'localtime', expectAfterWhenHidden: '1' },
      { name: 'getaddrinfo', expectAfterWhenHidden: '1' },
      { name: 'setenv', expectAfterWhenHidden: '1' },
      { name: 'mallinfo', expectAfterWhenHidden: '1' },
      { name: 'malloc', expectAfterWhenHidden: '1' }
    ];

    for (const { name, expectAfterWhenHidden } of cases) {
      it(`handles ${name}() from a -z initfirst constructor before DT_INIT`, async () => {
        const ldPreload = [preloadPath, process.env.LD_PRELOAD].filter(Boolean).join(':');
        const { code, signal, stdout, stderr } = await spawnAndWait(
          process.execPath,
          ['-e', 'console.log("js-ok")'],
          {
            timeout: Math.max(10_000, getSpecTimeout() - 10_000),
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: '1',
              LD_PRELOAD: ldPreload,
              ELECTRON_PREINIT_CASE: name
            }
          }
        );
        const lines = stdout.trim().split('\n');
        const stderrNote = stderr.trim() ? `stderr:\n${stderr.trim()}` : undefined;
        expect({ code, signal, jsLine: lines[1] }, stderrNote).toEqual({
          code: 0,
          signal: null,
          jsLine: 'js-ok'
        });
        if (hiddenRelr && glibcAtLeast234) {
          expect(lines[0], stderrNote).toBe(`0>${expectAfterWhenHidden}`);
        } else if (hiddenRelr) {
          // On glibc < 2.34, libpthread.so.0 carries DF_1_INITFIRST and
          // overwrites glibc's single _dl_initfirst slot, so earlier
          // DT_NEEDED constructors (e.g. libglib) may call malloc() and
          // apply hidden RELR before preinit_interposers_ctor runs.
          expect(lines[0], stderrNote).toMatch(expectAfterWhenHidden === '1' ? /^[01]>1$/ : /^(?:0>0|1>1)$/);
        } else {
          expect(lines[0], stderrNote).toMatch(/^(?:[01]>[01]|\?>\?)$/);
        }
      });
    }
  });
});
