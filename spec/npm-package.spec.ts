import { describe, expect, it } from 'vitest';

import * as childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';

import { defer, getSpecTimeout, listen } from './lib/spec-helpers.ts';

// npm/index.js is the entry point of the published `electron` package. It exports the path of the Electron
// executable, which is what `require('electron')` returns and what the `electron` command runs.
const repoRoot = path.resolve(import.meta.dirname, '..');
const npmDir = path.join(repoRoot, 'npm');
const execFile = promisify(childProcess.execFile);

// Where the executable lives inside an Electron distribution (a build's output directory or an extracted
// release zip) on the platform running the spec.
const getExecutableInDist = () => {
  if (process.platform === 'darwin') return 'Electron.app/Contents/MacOS/Electron';
  if (process.platform === 'win32') return 'electron.exe';
  return 'electron';
};

// Creates a directory to stand in for node_modules/electron.
const makePackageDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'electron-npm-package-spec-')));
  defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(npmDir, 'index.js'), path.join(dir, 'index.js'));
  fs.copyFileSync(path.join(npmDir, 'package.json'), path.join(dir, 'package.json'));
  return dir;
};

// Resolve the test package in a fresh process so each require reads the current install state.
const requireElectronArgs = (packageDir: string) => ['-p', 'require(process.argv[1])', packageDir];

const requireElectron = (packageDir: string, env: NodeJS.ProcessEnv = {}) => {
  const { status, stdout, stderr } = childProcess.spawnSync(process.execPath, requireElectronArgs(packageDir), {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_OVERRIDE_DIST_PATH: '', ...env }
  });
  expect(status, stderr).toBe(0);
  return stdout.trim();
};

// Make a ZIP with stored entries so the real extractor can run on every platform without a release download.
const makeZip = (files: Record<string, string>) => {
  const localEntries: Buffer[] = [];
  const directoryEntries: Buffer[] = [];
  let offset = 0;

  for (const [name, contents] of Object.entries(files)) {
    const filename = Buffer.from(name);
    const data = Buffer.from(contents);
    const checksum = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(data.length, 18); // Compressed size
    localHeader.writeUInt32LE(data.length, 22); // Uncompressed size
    localHeader.writeUInt16LE(filename.length, 26);
    localEntries.push(localHeader, filename, data);

    const directoryHeader = Buffer.alloc(46);
    directoryHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    directoryHeader.writeUInt16LE(20, 4); // Version made by (2.0)
    directoryHeader.writeUInt16LE(20, 6); // Version needed to extract (2.0)
    directoryHeader.writeUInt32LE(checksum, 16);
    directoryHeader.writeUInt32LE(data.length, 20);
    directoryHeader.writeUInt32LE(data.length, 24);
    directoryHeader.writeUInt16LE(filename.length, 28);
    directoryHeader.writeUInt32LE(offset, 42);
    directoryEntries.push(directoryHeader, filename);
    offset += localHeader.length + filename.length + data.length;
  }

  const entryCount = Object.keys(files).length;
  const directory = Buffer.concat(directoryEntries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  end.writeUInt16LE(entryCount, 8);
  end.writeUInt16LE(entryCount, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localEntries, directory, end]);
};

const installVersion = '42.0.0';
const binaryContents = 'fixture executable';
const typeDefinitions = 'export {};\n';

const makeInstallFixture = async ({ badChecksum = false } = {}) => {
  const packageDir = makePackageDir();
  const distDir = path.join(packageDir, 'dist');
  const executable = getExecutableInDist();
  const executablePath = path.join(distDir, executable);
  const pathFile = path.join(packageDir, 'path.txt');
  const cacheDir = path.join(packageDir, 'cache');
  const installJs = path.join(packageDir, 'install.js');
  const artifact = `electron-v${installVersion}-${process.platform}-${process.arch}.zip`;
  const artifactUrl = `/v${installVersion}/${artifact}`;
  const zip = makeZip({
    [executable]: binaryContents,
    version: `v${installVersion}`,
    'electron.d.ts': typeDefinitions
  });

  const packageJsonPath = path.join(packageDir, 'package.json');
  const npmPackageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
    dependencies: Record<string, string>;
  };
  fs.copyFileSync(path.join(npmDir, 'install.js'), installJs);
  fs.writeFileSync(packageJsonPath, JSON.stringify({ ...npmPackageJson, version: installVersion }));
  for (const dep of Object.keys(npmPackageJson.dependencies)) {
    const link = path.join(packageDir, 'node_modules', dep);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(repoRoot, 'node_modules', dep), link, 'junction');
  }
  const checksum = badChecksum ? '0'.repeat(64) : createHash('sha256').update(zip).digest('hex');
  fs.writeFileSync(path.join(packageDir, 'checksums.json'), JSON.stringify({ [artifact]: checksum }));

  const requests: (string | undefined)[] = [];
  let responseStatus = 200;
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url !== artifactUrl) {
      res.writeHead(404).end();
    } else {
      res.writeHead(responseStatus).end(responseStatus === 200 ? zip : undefined);
    }
  });
  defer(() => server.close());
  const { url } = await listen(server);

  // Keep the mirror, architecture selection and cache independent of the caller's npm configuration.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(electron_|npm_(config|package_config)_electron_|npm_config_(arch|platform)$|force_no_cache$|node_(options|path|use_env_proxy)$)/i.test(
          name
        )
    )
  );
  const run = (args: string[]) => {
    const specTimeout = getSpecTimeout();
    const result = execFile(process.execPath, args, {
      timeout: specTimeout > 5_000 ? specTimeout - 5_000 : specTimeout,
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_MIRROR: `${url}/`,
        electron_config_cache: cacheDir,
        // Keep the fixture's architecture stable even on macOS under Rosetta.
        npm_config_arch: process.arch
      }
    });
    defer(async () => {
      const { child } = result;
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit');
        child.kill();
        await exit;
      }
    });
    return result;
  };

  return {
    artifactUrl,
    cacheDir,
    distDir,
    executable,
    executablePath,
    packageDir,
    pathFile,
    requests,
    setResponseStatus: (status: number) => {
      responseStatus = status;
    },
    install: () => run([installJs]),
    requireElectron: async () => {
      const { stdout } = await run(requireElectronArgs(packageDir));
      return stdout.trim().split(/\r?\n/).at(-1);
    }
  };
};

describe('electron npm package', () => {
  describe('ELECTRON_OVERRIDE_DIST_PATH', () => {
    it('resolves to the executable of the current platform when path.txt does not exist', () => {
      const packageDir = makePackageDir();
      const distPath = path.join(packageDir, 'out', 'Testing');

      expect(requireElectron(packageDir, { ELECTRON_OVERRIDE_DIST_PATH: distPath })).toBe(
        path.join(distPath, getExecutableInDist())
      );
    });

    it('resolves to the executable listed in path.txt when it exists', () => {
      const packageDir = makePackageDir();
      const distPath = path.join(packageDir, 'out', 'Testing');
      fs.writeFileSync(path.join(packageDir, 'path.txt'), 'bin/custom-electron');

      expect(requireElectron(packageDir, { ELECTRON_OVERRIDE_DIST_PATH: distPath })).toBe(
        path.join(distPath, 'bin', 'custom-electron')
      );
    });
  });

  it('resolves to the executable in dist/ listed in path.txt', () => {
    const packageDir = makePackageDir();
    const executable = getExecutableInDist();
    const executablePath = path.join(packageDir, 'dist', executable);
    fs.mkdirSync(path.dirname(executablePath), { recursive: true });
    fs.writeFileSync(executablePath, '');
    fs.writeFileSync(path.join(packageDir, 'path.txt'), executable);

    expect(requireElectron(packageDir)).toBe(executablePath);
  });

  describe('binary installation', () => {
    it('downloads and installs the binary on first require', async () => {
      const fixture = await makeInstallFixture();

      const resolvedPath = await fixture.requireElectron();

      expect(resolvedPath).toBe(fixture.executablePath);
      expect(fixture.requests).toEqual([fixture.artifactUrl]);
      expect(fs.readFileSync(fixture.pathFile, 'utf8')).toBe(fixture.executable);
      expect(fs.readFileSync(fixture.executablePath, 'utf8')).toBe(binaryContents);
      expect(fs.readFileSync(path.join(fixture.distDir, 'version'), 'utf8')).toBe(`v${installVersion}`);
      expect(fs.readFileSync(path.join(fixture.packageDir, 'electron.d.ts'), 'utf8')).toBe(typeDefinitions);
      expect(fs.existsSync(path.join(fixture.distDir, 'electron.d.ts'))).toBe(false);
    });

    it('reuses a complete installation even when the download cache is empty', async () => {
      const fixture = await makeInstallFixture();
      await fixture.install();
      fs.rmSync(fixture.cacheDir, { recursive: true, force: true });
      fixture.setResponseStatus(404);

      await fixture.install();
      const resolvedPath = await fixture.requireElectron();

      expect(resolvedPath).toBe(fixture.executablePath);
      expect(fixture.requests).toEqual([fixture.artifactUrl]);
    });

    it('restores a missing executable from the download cache', async () => {
      const fixture = await makeInstallFixture();
      await fixture.install();
      fs.unlinkSync(fixture.executablePath);
      fixture.setResponseStatus(404);

      const resolvedPath = await fixture.requireElectron();

      expect(resolvedPath).toBe(fixture.executablePath);
      expect(fs.readFileSync(fixture.executablePath, 'utf8')).toBe(binaryContents);
      expect(fixture.requests).toEqual([fixture.artifactUrl]);
    });

    it('reports a failed download and can install on the next require', async () => {
      const fixture = await makeInstallFixture();
      fixture.setResponseStatus(404);

      await expect(fixture.requireElectron()).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('Electron failed to install correctly')
      });
      expect(fixture.requests).toEqual([fixture.artifactUrl]);
      expect(fs.existsSync(fixture.pathFile)).toBe(false);
      expect(fs.existsSync(fixture.distDir)).toBe(false);

      fixture.setResponseStatus(200);

      expect(await fixture.requireElectron()).toBe(fixture.executablePath);
      expect(fs.readFileSync(fixture.executablePath, 'utf8')).toBe(binaryContents);
      expect(fixture.requests).toEqual([fixture.artifactUrl, fixture.artifactUrl]);
    });

    it('rejects a download whose checksum does not match before extracting it', async () => {
      const fixture = await makeInstallFixture({ badChecksum: true });

      await expect(fixture.install()).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('did not match expected checksum')
      });
      expect(fixture.requests).toEqual([fixture.artifactUrl]);
      expect(fs.existsSync(fixture.pathFile)).toBe(false);
      expect(fs.existsSync(fixture.distDir)).toBe(false);
    });
  });
});
