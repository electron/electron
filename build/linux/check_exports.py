#!/usr/bin/env python3
"""Verifies the Linux Electron executable's dynamic exports and version script.

Turns the silent failure modes of maintaining build/linux/electron.map into
build failures:

1. Upstream chrome.map parity: every symbol exported by //build/linux/chrome.map
   (except ChromeMain) must be matched by build/linux/electron.map. If a
   Chromium roll adds a new allocator or sandbox interposer to chrome.map,
   this fails the build instead of silently localizing the symbol.
2. Required exports: every process-wide libc interposer (close, setenv family,
   localtime*, getaddrinfo), the PartitionAlloc shim (when enabled), and core
   native-addon ABI anchors must actually appear as defined dynamic symbols in
   the linked binary.
3. Exported-symbol classification: every defined dynamic symbol must belong to
   an explicitly classified category, so an unexpected interposer cannot
   silently enter the export surface.
"""

import argparse
import fnmatch
import mmap
import os
import struct
import sys

# Symbols in //build/linux/chrome.map that Electron intentionally omits.
_CHROME_MAP_IGNORED = frozenset({
    'ChromeMain',
})

# Process-wide libc interposers that must always be exported on Linux.
_REQUIRED_LIBC_INTERPOSERS = frozenset({
    'close',
    'setenv',
    'unsetenv',
    'putenv',
    'clearenv',
    'localtime',
    'localtime_r',
    'getaddrinfo',
})

# Core PartitionAlloc symbols that must be exported when use_allocator_shim=true.
_REQUIRED_ALLOCATOR_SYMBOLS = frozenset({
    'aligned_alloc',
    'calloc',
    'free',
    'mallinfo',
    'malloc',
    'malloc_usable_size',
    'memalign',
    'posix_memalign',
    'realloc',
    '__libc_calloc',
    '__libc_free',
    '__libc_malloc',
    '__libc_realloc',
})

# Anchor symbols proving the native-addon ABI wasn't stripped or localized.
_REQUIRED_ADDON_ANCHORS = frozenset({
    'node_module_register',
    'napi_module_register',
    'uv_default_loop',
})
_REQUIRED_ADDON_PREFIXES = ('_ZN2v8', '_ZN5cppgc', '_ZN4node')

# Explicit allowlist of non-ABI exported symbol categories. Keeping this
# separate from electron.map forces a deliberate review whenever a new
# interposer or global symbol is added.
_ALLOWED_NON_ABI_PATTERNS = (
    # CRT / linker-defined boundary symbols.
    '__bss_start',
    '__data_start',
    'data_start',
    '_edata',
    '_end',
    '_IO_stdin_used',
    '_fini',
    '_init',
    '__libc_csu_fini',
    '__libc_csu_init',
    '_start',
    # Allocator shim and C++ allocation operators.
    'aligned_alloc',
    'calloc',
    'cfree',
    'free',
    '__free_hook',
    '__libc_calloc',
    '__libc_cfree',
    '__libc_free',
    '__libc_malloc',
    '__libc_memalign',
    '__libc_pvalloc',
    '__libc_realloc',
    '__libc_valloc',
    'mallinfo',
    'malloc',
    '__malloc_hook',
    'malloc_size',
    'malloc_stats',
    'malloc_usable_size',
    'mallopt',
    'memalign',
    '__memalign_hook',
    '__posix_memalign',
    'posix_memalign',
    'pvalloc',
    'realloc',
    '__realloc_hook',
    'valloc',
    '__alloc_token_*',
    '_Zda*',
    '_Zdl*',
    '_Zna*',
    '_Znw*',
    # Sandbox interceptors (//sandbox/linux/services/libc_interceptor.cc).
    'localtime',
    'localtime64',
    'localtime64_r',
    'localtime_r',
    'getaddrinfo',
    # //base FD-ownership-checking close().
    'close',
    # Thread-safe environment functions (//electron/shell/app/environ_linux.cc).
    'setenv',
    'unsetenv',
    'putenv',
    'clearenv',
    # Postmortem debugging metadata (llnode).
    'v8dbg_*',
    'nodedbg_*',
)

_ALLOWED_ABI_PATTERNS = (
    'napi_*',
    'node_api_*',
    'node_module_register',
    'uv_*',
    '_ZN2v8*',
    '_ZNK2v8*',
    '_ZTVN2v8*',
    '_ZTIN2v8*',
    '_ZTSN2v8*',
    '_ZThn*N2v8*',
    '_ZN5cppgc*',
    '_ZNK5cppgc*',
    '_ZTVN5cppgc*',
    '_ZTIN5cppgc*',
    '_ZTSN5cppgc*',
    '_ZThn*N5cppgc*',
    '_ZN4node*',
    '_ZNK4node*',
    '_ZTVN4node*',
    '_ZTIN4node*',
    '_ZTSN4node*',
    '_ZThn*N4node*',
)

_SHT_DYNSYM = 11
_STB_GLOBAL = 1
_STB_WEAK = 2


def parse_version_script_globals(path):
  """Returns the list of global symbol patterns from an anonymous version script."""
  entries = []
  in_global = False
  with open(path, encoding='utf-8') as f:
    for raw_line in f:
      line = raw_line.split('#', 1)[0].strip()
      if not line or line in ('{', '};'):
        continue
      if line == 'global:':
        in_global = True
        continue
      if line == 'local:':
        in_global = False
        continue
      if not in_global:
        continue
      for token in line.split(';'):
        token = token.strip()
        if token:
          entries.append(token)
  return entries


def read_defined_dynsyms(elf, path):
  """Reads defined global/weak dynamic symbols from a little-endian ELF32/64 file.

  Returns a dict mapping symbol name -> (st_type, st_value, st_size).
  """
  if elf[:4] != b'\x7fELF' or elf[5] != 1:
    raise ValueError(f'{path}: not a little-endian ELF file')
  elf_class = elf[4]
  if elf_class == 2:
    # ELF64
    _, e_shoff = struct.unpack_from('<QQ', elf, 0x20)
    _, _, e_shentsize, e_shnum = struct.unpack_from('<HHHH', elf, 0x36)
    shdr_fmt = '<IIQQQQIIQQ'
    sym_fmt = '<IBBHQQ'
  elif elf_class == 1:
    # ELF32 (e.g. armv7l)
    _, e_shoff = struct.unpack_from('<II', elf, 0x1C)
    _, _, e_shentsize, e_shnum = struct.unpack_from('<HHHH', elf, 0x2A)
    shdr_fmt = '<IIIIIIIIII'
    sym_fmt = '<IIIBBH'
  else:
    raise ValueError(f'{path}: unsupported ELF class {elf_class}')

  shdrs = [
      struct.unpack_from(shdr_fmt, elf, e_shoff + i * e_shentsize)
      for i in range(e_shnum)
  ]
  dynsym_shdrs = [s for s in shdrs if s[1] == _SHT_DYNSYM]
  if not dynsym_shdrs:
    raise ValueError(f'{path}: missing SHT_DYNSYM section')
  dynsym = dynsym_shdrs[0]
  sh_offset, sh_size, sh_link = dynsym[4], dynsym[5], dynsym[6]
  dynstr_off = shdrs[sh_link][4]

  symbols = {}
  for entry in struct.iter_unpack(sym_fmt, elf[sh_offset:sh_offset + sh_size]):
    if elf_class == 2:
      st_name, st_info, _, st_shndx, st_value, st_size = entry
    else:
      st_name, st_value, st_size, st_info, _, st_shndx = entry
    if st_shndx == 0:
      continue
    st_bind = st_info >> 4
    if st_bind not in (_STB_GLOBAL, _STB_WEAK):
      continue
    start = dynstr_off + st_name
    name = elf[start:elf.find(b'\0', start)].decode('utf-8', errors='replace')
    if name:
      symbols[name] = (st_info & 0xF, st_value, st_size)
  return symbols


def matches_any(name, patterns):
  return any(fnmatch.fnmatchcase(name, pat) for pat in patterns)


def main():
  parser = argparse.ArgumentParser(description=__doc__)
  parser.add_argument('--binary', required=True, help='Path to electron binary')
  parser.add_argument('--electron-map', required=True,
                      help='Path to //electron/build/linux/electron.map')
  parser.add_argument('--chrome-map', required=True,
                      help='Path to //build/linux/chrome.map')
  parser.add_argument('--check-allocator-shim', action='store_true',
                      help='Require PartitionAlloc symbols to be exported')
  parser.add_argument('--stamp', required=True, help='Stamp file to touch')
  args = parser.parse_args()

  errors = []

  # 1. Verify //build/linux/chrome.map parity.
  chrome_entries = parse_version_script_globals(args.chrome_map)
  electron_entries = parse_version_script_globals(args.electron_map)
  missing_from_map = [
      sym for sym in chrome_entries
      if sym not in _CHROME_MAP_IGNORED and
      not matches_any(sym, electron_entries)
  ]
  if missing_from_map:
    errors.append(
        'Symbols in //build/linux/chrome.map missing from '
        'build/linux/electron.map:\n  ' + '\n  '.join(missing_from_map) +
        '\nAdd them to build/linux/electron.map (and classify them in '
        'build/linux/check_exports.py).'
    )

  # 2. Verify the linked binary's actual .dynsym exports.
  with open(args.binary, 'rb') as f, mmap.mmap(
      f.fileno(), 0, access=mmap.ACCESS_READ
  ) as elf:
    dynsyms = read_defined_dynsyms(elf, args.binary)

  required = set(_REQUIRED_LIBC_INTERPOSERS) | set(_REQUIRED_ADDON_ANCHORS)
  if args.check_allocator_shim:
    required |= _REQUIRED_ALLOCATOR_SYMBOLS
  missing_exports = sorted(required - dynsyms.keys())
  if missing_exports:
    errors.append(
        f'{args.binary} is missing expected dynamic exports:\n  ' +
        '\n  '.join(missing_exports)
    )

  for prefix in _REQUIRED_ADDON_PREFIXES:
    if not any(name.startswith(prefix) for name in dynsyms):
      errors.append(
          f'{args.binary} exports no symbols matching {prefix}* '
          '(native addon C++ ABI missing)'
      )

  all_allowed = _ALLOWED_NON_ABI_PATTERNS + _ALLOWED_ABI_PATTERNS
  unexpected = sorted(
      name for name in dynsyms if not matches_any(name, all_allowed)
  )
  if unexpected:
    sample = unexpected[:25]
    extra = (
        f'\n  ... and {len(unexpected) - len(sample)} more'
        if len(unexpected) > len(sample) else ''
    )
    errors.append(
        f'{args.binary} exports unclassified dynamic symbol(s):\n  ' +
        '\n  '.join(sample) + extra +
        '\nClassify intentional new exports in build/linux/check_exports.py.'
    )

  if errors:
    sys.stderr.write('\n\n'.join(errors) + '\n')
    return 1

  os.makedirs(os.path.dirname(args.stamp), exist_ok=True)
  with open(args.stamp, 'w', encoding='utf-8') as f:
    f.write('')
  return 0


if __name__ == '__main__':
  sys.exit(main())
