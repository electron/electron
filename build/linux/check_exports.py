#!/usr/bin/env python3
"""Verifies the Linux Electron executable's dynamic exports and version script.

Turns the silent failure modes of maintaining build/linux/electron.map into
build failures:

1. Upstream chrome.map parity: every symbol exported by //build/linux/chrome.map
   (except ChromeMain) must be matched by build/linux/electron.map. If a
   Chromium roll adds a new allocator or sandbox interposer to chrome.map,
   this fails the build instead of silently localizing the symbol.
2. Shipped node_headers parity: every C++ namespace and extern "C" symbol
   exported by the headers in gen/node_headers (from node_headers.json) must be
   covered by build/linux/electron.map and present in the linked binary's
   .dynsym, so a newly shipped namespace or C API cannot be silently localized.
3. Required interposers & symbol classification: every process-wide libc
   interposer (setenv family, localtime*, getaddrinfo) and the
   PartitionAlloc shim (when enabled) must be exported, and every defined
   dynamic symbol must belong to an explicitly classified category.
"""

import argparse
import bisect
import fnmatch
import glob
import json
import mmap
import os
import re
import struct
import sys

SRC_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), '..', '..', '..')
)
sys.path.append(os.path.join(SRC_DIR, 'build'))

# pylint: disable=wrong-import-position
import action_helpers

# Symbols in //build/linux/chrome.map that Electron intentionally omits.
_CHROME_MAP_IGNORED = frozenset({
    'ChromeMain',
})

# Process-wide libc interposers that must always be exported on Linux.
_REQUIRED_LIBC_INTERPOSERS = frozenset({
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

# Pre-existing Node-API v9/v10 omissions in Node's GN build (missing
# NAPI_EXPERIMENTAL=1 in unofficial.gni, tracked separately in #56246).
# Still verified against build/linux/electron.map so the version script
# exports them as soon as libnode emits them with C linkage.
_KNOWN_MISSING_C_EXPORTS = frozenset({
    'node_api_create_buffer_from_arraybuffer',
    'node_api_get_module_file_name',
})

_LINUX_MACROS = {
    '_WIN32': False,
    'V8_OS_WIN': False,
    '__APPLE__': False,
    'V8_OS_DARWIN': False,
    'V8_OS_MACOS': False,
    '__linux__': True,
    'V8_OS_LINUX': True,
    '__cplusplus': True,
    'BUILDING_NODE_EXTENSION': False,
    'NODE_SHARED_MODE': False,
}
_UV_OTHER_OS_HEADERS = frozenset({
    'aix.h',
    'bsd.h',
    'darwin.h',
    'os390.h',
    'sunos.h',
    'win.h',
})
_EXPORT_MACROS = (
    'V8_EXPORT',
    'V8_PLATFORM_EXPORT',
    'NODE_EXTERN',
    'NAPI_EXTERN',
    'UV_EXTERN',
)
_EXPORT_RE = re.compile(r'\b(?:' + '|'.join(_EXPORT_MACROS) + r')\b')
_EXTERN_C = '__EXTERN_C__'
_CONDITION_RE = re.compile(
    r'#\s*(?:ifdef\s+(\w+)|ifndef\s+(\w+)|(?:if|elif)\s+(!)?\s*defined\s*\(?'
    r'\s*(\w+)\s*\)?\s*$)'
)
_STRIP_TOKEN_RE = re.compile(
    r'/\*.*?\*/|//[^\n]*|\bextern\s+"C"|"(?:\\.|[^"\\\n])*"|'
    r"'(?:\\.|[^'\\\n])*'",
    re.S,
)
_NAMESPACE_HEAD_RE = re.compile(r'^(?:inline\s+)?namespace\s*([\w:]*)$')
_FUNC_NAME_RE = re.compile(r'(operator\s*(?:\(\s*\)|[^\s(\w]+)|~?\w+)\s*\(')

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
    # Thread-safe environment functions (//electron/shell/app/environ_linux.cc).
    'setenv',
    'unsetenv',
    'putenv',
    'clearenv',
    # Postmortem debugging metadata (llnode).
    'v8dbg_*',
    'nodedbg_*',
)

_ALLOWED_ABI_C_PATTERNS = (
    'napi_*',
    'node_api_*',
    'node_module_register',
    'uv_*',
)
_ALLOWED_ABI_NAMESPACES = (
    'v8',
    'cppgc',
    'node',
)

_SHT_DYNSYM = 11
_SHT_RELR = 19
_STB_GLOBAL = 1
_STB_WEAK = 2
_STT_NOTYPE = 0
_STT_OBJECT = 1
_STT_TLS = 6
_PT_LOAD = 1
_PT_DYNAMIC = 2
_PT_TLS = 7
_DT_NULL = 0
_DT_STRTAB = 5
_DT_RELRSZ = 35
_DT_RELR = 36
_DT_RELRENT = 37
_DT_VERNEED = 0x6FFFFFFE
_DT_VERNEEDNUM = 0x6FFFFFFF
_HIDDEN_TAG_BIT = 0x8000000

# Exported data symbols that legitimately contain RELR-relocated pointers:
# - glibc < 2.34 malloc hooks (only consulted by glibc's malloc, which the
#   allocator shim replaces);
# - C++ addon ABI vtables/typeinfo/VTTs/construction vtables/objects in
#   v8/cppgc/node (only referenced by native addons loaded after Node
#   initializes, well past DT_INIT). These namespace prefixes intentionally
#   exempt all exported data objects in those ABI namespaces, so this check
#   catches non-ABI (e.g. libc/Chromium) data exports that could be read before
#   DT_INIT.
_ALLOWED_RELR_OBJECT_PATTERNS = (
    '__malloc_hook',
    '__free_hook',
    '__realloc_hook',
    '__memalign_hook',
) + tuple(
    f'{prefix}{len(ns)}{ns}*'
    for ns in _ALLOWED_ABI_NAMESPACES
    for prefix in ('_ZTVN', '_ZTIN', '_ZTTN', '_ZTCN', '_ZN')
)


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

  Returns (symbols, shdrs) where symbols maps name -> (st_type, st_value,
  st_size) and shdrs is the unpacked section header list.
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

  if e_shnum == 0 and e_shoff != 0:
    # ELF extended section numbering stores the real count in shdr[0].sh_size.
    e_shnum = struct.unpack_from(shdr_fmt, elf, e_shoff)[5]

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
  return symbols, shdrs


def matches_any(name, patterns):
  return any(fnmatch.fnmatchcase(name, pat) for pat in patterns)


def covers_version_script_entry(entry, patterns, pattern_set):
  """Returns whether `patterns` covers a global entry from chrome.map.

  Glob entries require an identical pattern so a narrower glob (e.g.
  `v8dbg_?` or `v8dbg_[*]`) cannot match the literal characters of a
  broader upstream glob (e.g. `v8dbg_*`).
  """
  if glob.has_magic(entry):
    return entry in pattern_set
  return matches_any(entry, patterns)


def itanium_namespace_patterns(namespace):
  """Returns the Itanium C++ ABI patterns for top-level `namespace`."""
  tok = f'{len(namespace)}{namespace}'
  return (
      f'_ZN{tok}*',
      f'_ZN[KRO]{tok}*',
      f'_ZNK[RO]{tok}*',
      f'_ZTVN{tok}*',
      f'_ZTIN{tok}*',
      f'_ZTSN{tok}*',
      f'_ZTTN{tok}*',
      f'_ZTCN{tok}*',
      f'_ZT[hvc]*_N{tok}*',
      f'_ZT[hvc]*_N[KRO]{tok}*',
      f'_ZT[hvc]*_NK[RO]{tok}*',
  )


_ALLOWED_ABI_PATTERNS = _ALLOWED_ABI_C_PATTERNS + tuple(
    pat
    for ns in _ALLOWED_ABI_NAMESPACES
    for pat in itanium_namespace_patterns(ns)
)
def _eval_condition(directive, macros):
  m = _CONDITION_RE.match(directive)
  if not m:
    return None
  ifdef, ifndef, negate, defined = m.groups()
  name = ifdef or ifndef or defined
  if name not in macros:
    return None
  return macros[name] != bool(ifndef or negate)


def _drop_platform_branches(text, macros):
  """Drops #if branches known false for Linux; keeps all other branches."""
  out = []
  # Each entry is (active, taken): True (yes), False (no) or None (unknown).
  stack = []
  for line in text.split('\n'):
    directive = line.strip()
    if directive.startswith('#'):
      directive = re.sub(r'\s+', ' ', directive)
      if re.match(r'# ?if', directive):
        val = _eval_condition(directive, macros)
        stack.append((val, val))
      elif re.match(r'# ?elif', directive) and stack:
        _, prev_taken = stack[-1]
        if prev_taken is True:
          stack[-1] = (False, True)
        else:
          val = _eval_condition(directive, macros)
          if val is False:
            stack[-1] = (False, prev_taken)
          elif val is True:
            stack[-1] = (True if prev_taken is False else None, True)
          else:
            stack[-1] = (None, None)
      elif re.match(r'# ?else', directive) and stack:
        _, prev_taken = stack[-1]
        if prev_taken is True:
          stack[-1] = (False, True)
        elif prev_taken is False:
          stack[-1] = (True, True)
        else:
          stack[-1] = (None, True)
      elif re.match(r'# ?endif', directive) and stack:
        stack.pop()
      out.append('')
      continue
    out.append('' if any(active is False for active, _ in stack) else line)
  return '\n'.join(out)


def _unwrap_node_deprecated(text):
  """Replaces NODE_DEPRECATED("...", declarator) with declarator."""
  out = []
  pos = 0
  for m in re.finditer(r'\bNODE_DEPRECATED\s*\((?:\s*"")+\s*,', text):
    if m.start() < pos:
      continue
    out.append(text[pos:m.start()])
    depth = 1
    i = m.end()
    while i < len(text) and depth > 0:
      if text[i] == '(':
        depth += 1
      elif text[i] == ')':
        depth -= 1
      i += 1
    if depth != 0:
      raise ValueError('unbalanced NODE_DEPRECATED(')
    out.append(text[m.end():i - 1])
    pos = i
  out.append(text[pos:])
  return ''.join(out)


def _strip_source(text, macros):
  """Removes comments, preprocessor directives and literals from C/C++."""
  text = re.sub(r'\\\r?\n', ' ', text)

  def _replace_token(m):
    tok = m.group(0)
    if tok.startswith('/*'):
      return '\n' * tok.count('\n') if '\n' in tok else ' '
    if tok.startswith('//'):
      return ''
    if tok.startswith('"'):
      return '""'
    if tok.startswith("'"):
      return "''"
    return _EXTERN_C

  text = _STRIP_TOKEN_RE.sub(_replace_token, text)
  text = _drop_platform_branches(text, macros)
  text = _unwrap_node_deprecated(text)
  text = text.replace('EXTERN_C_START', f'{_EXTERN_C} {{')
  text = text.replace('EXTERN_C_END', '}')
  return text


def _parse_header_exports(path, namespaces, c_symbols, unscoped_cxx):
  """Extracts exported top-level C++ namespaces and C symbols from a header."""
  with open(path, encoding='utf-8', errors='replace') as f:
    raw = f.read()
  if not _EXPORT_RE.search(raw):
    return

  text = _strip_source(raw, _LINUX_MACROS)
  scopes = []
  head = []
  paren_depth = 0
  for ch in text:
    if ch == '(':
      paren_depth += 1
      head.append(ch)
      continue
    if ch == ')':
      paren_depth = max(0, paren_depth - 1)
      head.append(ch)
      continue
    if paren_depth > 0 or ch not in '{};':
      head.append(ch)
      continue
    stmt = ' '.join(''.join(head).split())
    head = []
    if ch == '}':
      if not scopes:
        raise ValueError(f'{path}: unbalanced braces')
      scopes.pop()
      continue

    stmt = re.sub(r'^(?:(?:public|private|protected)\s*:\s*)+', '', stmt)
    in_c = any(kind == 'extern_c' for kind, _ in scopes)
    top_ns = next((name for kind, name in scopes if kind == 'ns'), None)
    is_ext = bool(_EXPORT_RE.search(stmt)) and 'NODE_EXTERN_PRIVATE' not in stmt

    if ch == '{':
      ns_match = _NAMESPACE_HEAD_RE.match(stmt)
      if stmt == _EXTERN_C:
        scopes.append(('extern_c', None))
      elif ns_match:
        ns_name = (
            ns_match.group(1).split('::')[0] if ns_match.group(1) else None
        )
        scopes.append(('ns', ns_name))
      else:
        if is_ext and not (in_c or _EXTERN_C in stmt):
          if top_ns:
            namespaces.add(top_ns)
          else:
            unscoped_cxx.append(f'{path}: {stmt[:80]}')
        scopes.append(('other', None))
      continue

    if not is_ext:
      continue
    bare = _EXPORT_RE.sub(' ', stmt).replace(_EXTERN_C, ' ').strip()
    if re.match(r'^friend\b', bare):
      continue
    if in_c or _EXTERN_C in stmt:
      after = _EXPORT_RE.split(stmt, 1)[1]
      func_match = _FUNC_NAME_RE.search(after)
      if func_match:
        name = re.sub(r'\s+', '', func_match.group(1))
      else:
        name = re.findall(r'\w+', after.split('=')[0])[-1]
      c_symbols.add(name)
    elif top_ns:
      namespaces.add(top_ns)
    else:
      unscoped_cxx.append(f'{path}: {stmt[:80]}')

  if scopes:
    raise ValueError(f'{path}: unbalanced braces')


def collect_node_header_exports(node_headers_json, node_headers_dir):
  """Scans shipped Linux headers listed in node_headers.json."""
  with open(node_headers_json, encoding='utf-8') as f:
    manifest = json.load(f)

  namespaces = set()
  c_symbols = set()
  unscoped_cxx = []
  scanned_files = []

  for group in manifest.get('headers', []):
    dest_dir = os.path.normpath(group['dest_dir'])
    is_uv_dir = os.path.basename(dest_dir) == 'uv'
    for src_path in group['files']:
      base = os.path.basename(src_path)
      if is_uv_dir and base in _UV_OTHER_OS_HEADERS:
        continue
      header_path = os.path.normpath(
          os.path.join(node_headers_dir, dest_dir, base)
      )
      scanned_files.append(header_path)
      _parse_header_exports(header_path, namespaces, c_symbols, unscoped_cxx)

  return namespaces, c_symbols, unscoped_cxx, scanned_files


def verify_hidden_relr(elf, path, dynsyms, shdrs):
  """Verifies hidden DT_RELR invariants on an x86-64 ELF64 executable."""
  errors = []
  if elf[4] != 2:
    return [f'{path}: --expect-hidden-relr requires an ELF64 binary']

  (e_phoff,) = struct.unpack_from('<Q', elf, 0x20)
  e_phentsize, e_phnum = struct.unpack_from('<HH', elf, 0x36)
  phdrs = [
      struct.unpack_from('<IIQQQQQQ', elf, e_phoff + i * e_phentsize)
      for i in range(e_phnum)
  ]

  def file_offset(vaddr):
    for p_type, _, p_offset, p_vaddr, _, p_filesz, _, _ in phdrs:
      if p_type == _PT_LOAD and p_vaddr <= vaddr < p_vaddr + p_filesz:
        return vaddr - p_vaddr + p_offset
    raise ValueError(f'{path}: address {vaddr:#x} is not in any PT_LOAD')

  dynamic = {}
  (dyn_off,) = [p[2] for p in phdrs if p[0] == _PT_DYNAMIC]
  while True:
    tag, val = struct.unpack_from('<qQ', elf, dyn_off)
    if tag == _DT_NULL:
      break
    dynamic[tag] = val
    dyn_off += 16

  for tag, name in (
      (_DT_RELR, 'DT_RELR'),
      (_DT_RELRSZ, 'DT_RELRSZ'),
      (_DT_RELRENT, 'DT_RELRENT'),
  ):
    if tag in dynamic:
      errors.append(
          f'{path}: visible {name} tag found; --hide-relr-from-loader did not '
          'run'
      )

  hidden_relr = dynamic.get(_DT_RELR | _HIDDEN_TAG_BIT, 0)
  hidden_relrsz = dynamic.get(_DT_RELRSZ | _HIDDEN_TAG_BIT, 0)
  if not hidden_relr or not hidden_relrsz:
    errors.append(f'{path}: missing hidden DT_RELR / DT_RELRSZ tags')

  if any(s[1] == _SHT_RELR for s in shdrs):
    errors.append(
        f'{path}: SHT_RELR section type was not rewritten to SHT_PROGBITS'
    )

  if _DT_VERNEED in dynamic and _DT_STRTAB in dynamic:
    if _DT_VERNEEDNUM not in dynamic:
      errors.append(f'{path}: DT_VERNEED is present without DT_VERNEEDNUM')
    else:
      strtab = file_offset(dynamic[_DT_STRTAB])
      verneed = file_offset(dynamic[_DT_VERNEED])
      for _ in range(dynamic[_DT_VERNEEDNUM]):
        _, vn_cnt, _, vn_aux, vn_next = struct.unpack_from(
            '<HHIII', elf, verneed
        )
        vernaux = verneed + vn_aux
        for _ in range(vn_cnt):
          _, _, _, vna_name, vna_next = struct.unpack_from(
              '<IHHII', elf, vernaux
          )
          start = strtab + vna_name
          end = elf.find(b'\0', start)
          if end == -1:
            errors.append(
                f'{path}: unterminated .dynstr entry at offset {vna_name:#x}'
            )
            break
          name = elf[start:end].decode('utf-8', 'replace')
          if name == 'GLIBC_ABI_DT_RELR':
            errors.append(
                f'{path}: GLIBC_ABI_DT_RELR version requirement still present'
            )
          vernaux += vna_next
        verneed += vn_next

  if not (hidden_relr and hidden_relrsz):
    return errors

  tls_phdrs = [p for p in phdrs if p[0] == _PT_TLS]
  tls_vaddr = tls_phdrs[0][3] if tls_phdrs else 0
  tls_filesz = tls_phdrs[0][5] if tls_phdrs else 0

  candidates = []
  for name, (st_type, st_value, st_size) in dynsyms.items():
    if matches_any(name, _ALLOWED_RELR_OBJECT_PATTERNS):
      continue
    if st_type in (_STT_OBJECT, _STT_NOTYPE):
      lo = st_value
      hi = lo + (st_size or 8)
    elif st_type == _STT_TLS and tls_filesz and st_value < tls_filesz:
      lo = tls_vaddr + st_value
      hi = min(lo + (st_size or 8), tls_vaddr + tls_filesz)
    else:
      continue
    candidates.append((lo, hi, name))
  candidates.sort()

  relr_off = file_offset(hidden_relr)
  if relr_off + hidden_relrsz > len(elf) or hidden_relrsz % 8 != 0:
    errors.append(
        f'{path}: hidden DT_RELR range [{hidden_relr:#x}, '
        f'+{hidden_relrsz:#x}) is malformed or extends past EOF'
    )
    return errors

  first_entry = struct.unpack_from('<Q', elf, relr_off)[0]
  if (first_entry & 1) != 0:
    errors.append(
        f'{path}: hidden DT_RELR begins with bitmap entry {first_entry:#x}'
    )
    return errors

  if not candidates:
    return errors

  starts = [c[0] for c in candidates]
  prefix_max_end = []
  max_end = 0
  for _, c_hi, _ in candidates:
    if c_hi > max_end:
      max_end = c_hi
    prefix_max_end.append(max_end)

  unexpected_relr_objs = set()

  def record_overlaps(word):
    idx = bisect.bisect_left(starts, word + 8)
    j = idx - 1
    while j >= 0 and prefix_max_end[j] > word:
      c_lo, c_hi, name = candidates[j]
      if c_hi > word:
        unexpected_relr_objs.add(f'{name} ({c_lo:#x})')
      j -= 1

  nxt = 0
  with memoryview(elf) as mv:
    for (entry,) in struct.iter_unpack(
        '<Q', mv[relr_off:relr_off + hidden_relrsz]
    ):
      if (entry & 1) == 0:
        record_overlaps(entry)
        nxt = entry + 8
      else:
        span_end = nxt + 63 * 8
        idx = bisect.bisect_left(starts, span_end)
        if idx > 0 and prefix_max_end[idx - 1] > nxt:
          bits = entry >> 1
          while bits:
            lsb = bits & -bits
            record_overlaps(nxt + (lsb.bit_length() - 1) * 8)
            bits ^= lsb
        nxt = span_end

  if unexpected_relr_objs:
    errors.append(
        f'{path}: exported data symbol(s) contain hidden RELR '
        'relocations and could be read before DT_INIT:\n  ' +
        '\n  '.join(sorted(unexpected_relr_objs)) +
        '\nEither remove the symbol from build/linux/electron.map, or add '
        'it to _ALLOWED_RELR_OBJECT_PATTERNS in build/linux/check_exports.py '
        'only after verifying nothing reads it before DT_INIT.'
    )

  return errors


def main():
  parser = argparse.ArgumentParser(description=__doc__)
  parser.add_argument('--binary', required=True, help='Path to electron binary')
  parser.add_argument('--electron-map', required=True,
                      help='Path to //electron/build/linux/electron.map')
  parser.add_argument('--chrome-map', required=True,
                      help='Path to //build/linux/chrome.map')
  parser.add_argument('--node-headers-json', required=True,
                      help='Path to generated node_headers.json manifest')
  parser.add_argument('--node-headers-dir', required=True,
                      help='Path to generated node_headers root directory')
  parser.add_argument('--check-allocator-shim', action='store_true',
                      help='Require PartitionAlloc symbols to be exported')
  parser.add_argument('--check-libuv', action='store_true',
                      help='Require libuv C exports in binary .dynsym')
  parser.add_argument('--expect-hidden-relr', action='store_true',
                      help='Verify hidden DT_RELR tags and exported objects')
  parser.add_argument('--depfile', help='Optional Ninja depfile to write')
  parser.add_argument('--stamp', required=True, help='Stamp file to touch')
  args = parser.parse_args()

  errors = []

  # 1. Verify //build/linux/chrome.map parity.
  chrome_entries = parse_version_script_globals(args.chrome_map)
  electron_entries = parse_version_script_globals(args.electron_map)
  electron_entry_set = set(electron_entries)
  missing_from_map = [
      sym for sym in chrome_entries
      if sym not in _CHROME_MAP_IGNORED and
      not covers_version_script_entry(sym, electron_entries, electron_entry_set)
  ]
  if missing_from_map:
    relr_hint = (
        '\nBecause hidden RELR is enabled, also verify whether each new '
        'exported function can be called before DT_INIT: if it does not go '
        'through GetChainHead(), either call EnsureHiddenRelrApplied() or '
        'audit it and add a case to spec/fixtures/native-addon/'
        'preinit-interposers.'
        if args.expect_hidden_relr else ''
    )
    errors.append(
        'Symbols in //build/linux/chrome.map missing from '
        'build/linux/electron.map:\n  ' + '\n  '.join(missing_from_map) +
        '\nAdd them to build/linux/electron.map (and classify them in '
        'build/linux/check_exports.py).' + relr_hint
    )

  # 2. Derive required addon ABI exports from the shipped node headers and
  #    verify build/linux/electron.map covers all of them.
  header_namespaces, header_c_symbols, unscoped_cxx, scanned_headers = (
      collect_node_header_exports(args.node_headers_json, args.node_headers_dir)
  )
  if not header_namespaces or not header_c_symbols:
    errors.append(
        f'Failed to derive addon ABI exports from {args.node_headers_json} '
        f'(found {len(header_namespaces)} namespace(s), '
        f'{len(header_c_symbols)} C symbol(s)).'
    )
  if unscoped_cxx:
    errors.append(
        'Exported C++ declaration(s) outside any namespace in shipped node '
        'headers (not covered by namespace patterns in '
        'build/linux/electron.map):\n  ' + '\n  '.join(unscoped_cxx)
    )

  missing_ns_patterns = []
  for ns in sorted(header_namespaces):
    missing_pats = [
        pat for pat in itanium_namespace_patterns(ns)
        if pat not in electron_entry_set
    ]
    if missing_pats:
      missing_ns_patterns.append(f'{ns} (missing: {", ".join(missing_pats)})')
  if missing_ns_patterns:
    errors.append(
        'C++ namespace(s) exported by shipped node headers missing from '
        'build/linux/electron.map:\n  ' + '\n  '.join(missing_ns_patterns) +
        '\nAdd them to build/linux/electron.map (and classify them in '
        'build/linux/check_exports.py).'
    )

  missing_c_from_map = sorted(
      sym for sym in header_c_symbols
      if not matches_any(sym, electron_entries)
  )
  if missing_c_from_map:
    errors.append(
        'C symbol(s) exported by shipped node headers missing from '
        'build/linux/electron.map:\n  ' + '\n  '.join(missing_c_from_map) +
        '\nAdd them to build/linux/electron.map (and classify them in '
        'build/linux/check_exports.py).'
    )

  # 3. Verify the linked binary's actual .dynsym exports (and hidden RELR).
  with open(args.binary, 'rb') as f, mmap.mmap(
      f.fileno(), 0, access=mmap.ACCESS_READ
  ) as elf:
    dynsyms, shdrs = read_defined_dynsyms(elf, args.binary)
    if args.expect_hidden_relr:
      errors.extend(verify_hidden_relr(elf, args.binary, dynsyms, shdrs))

  required_c = set(header_c_symbols) - _KNOWN_MISSING_C_EXPORTS
  if not args.check_libuv:
    required_c = {sym for sym in required_c if not sym.startswith('uv_')}

  required = set(_REQUIRED_LIBC_INTERPOSERS) | required_c
  if args.check_allocator_shim:
    required |= _REQUIRED_ALLOCATOR_SYMBOLS
  missing_exports = sorted(required - dynsyms.keys())
  if missing_exports:
    sample = missing_exports[:25]
    extra = (
        f'\n  ... and {len(missing_exports) - len(sample)} more'
        if len(missing_exports) > len(sample) else ''
    )
    errors.append(
        f'{args.binary} is missing expected dynamic exports:\n  ' +
        '\n  '.join(sample) + extra
    )

  for ns in sorted(header_namespaces):
    prefix = f'_ZN{len(ns)}{ns}'
    if not any(name.startswith(prefix) for name in dynsyms):
      errors.append(
          f'{args.binary} exports no symbols matching {prefix}* '
          f'(native addon C++ ABI for namespace `{ns}` missing)'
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

  stamp_dir = os.path.dirname(args.stamp)
  if stamp_dir:
    os.makedirs(stamp_dir, exist_ok=True)
  with open(args.stamp, 'w', encoding='utf-8') as f:
    f.write('')
  if args.depfile:
    action_helpers.write_depfile(args.depfile, args.stamp, scanned_headers)
  return 0


if __name__ == '__main__':
  sys.exit(main())
