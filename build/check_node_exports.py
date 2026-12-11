#!/usr/bin/env python3
"""Verifies the Node.js native-addon ABI exported by the Electron binary.

Native addons resolve Node.js, Node-API and libuv symbols from the Electron
executable (Linux) or Electron Framework (macOS) at load time, so a symbol
that silently stops being exported only shows up as an addon load failure in
the field. This check turns that into a build failure by comparing the
binary's exported symbols against the headers that Electron ships in its
node headers tarball:

1. Required exports: every NODE_EXTERN, NAPI_EXTERN and UV_EXTERN declaration
   in the shipped headers must be exported, as must every nodedbg_* symbol
   that postmortem debuggers such as llnode read.
2. No leaked internals: every exported node:: symbol must come from a
   declaration annotated NODE_EXTERN somewhere in Node's sources. libnode is
   compiled with hidden visibility, so anything else means internals are
   leaking into the addon ABI again, as they did when the GN build forced
   default visibility on POSIX.

The requirements are derived from the headers rather than handwritten, so new
upstream APIs are covered automatically. C++ functions are matched by
qualified name, not by signature, and templates and inline definitions are
not required because the headers alone cannot say whether they are emitted.
"""

import argparse
import glob
import os
import re
import subprocess
import sys

_EXTERN_MACROS = ('NODE_EXTERN', 'NAPI_EXTERN', 'UV_EXTERN')
_EXTERN_RE = re.compile(r'\b(?:%s)\b' % '|'.join(_EXTERN_MACROS))
_EXTERN_C = '__EXTERN_C__'

_PLATFORM_MACROS = {
    'linux': {'_WIN32': False, '__APPLE__': False, '__linux__': True},
    'mac': {'_WIN32': False, '__APPLE__': True, '__linux__': False},
}
_UV_OS_HEADERS = {
    'aix.h', 'bsd.h', 'darwin.h', 'linux.h', 'os390.h', 'sunos.h', 'win.h',
}
_UV_PLATFORM_HEADER = {'linux': 'linux.h', 'mac': 'darwin.h'}
_CONDITION_RE = re.compile(
    r'#\s*(?:ifdef\s+(\w+)|ifndef\s+(\w+)|(?:if|elif)\s+(!)?\s*defined\s*\(?'
    r'\s*(\w+)\s*\)?\s*$)')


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
  """Drops #if branches for other platforms; keeps all other branches."""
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


_STRIP_TOKEN_RE = re.compile(
    r'/\*.*?\*/|//[^\n]*|\bextern\s+"C"|"(?:\\.|[^"\\\n])*"|'
    r"'(?:\\.|[^'\\\n])*'",
    re.S)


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
  text = text.replace('EXTERN_C_START', '%s {' % _EXTERN_C)
  text = text.replace('EXTERN_C_END', '}')
  return text


_CLASS_HEAD_RE = re.compile(
    r'^(?:template\s*<.*>\s*)?(?:class|struct|union)\s+'
    r'(?:[A-Z_][A-Z0-9_]*\s+)*(\w+)\s*(?:final\s*)?(?::[^(]*)?$', re.S)
_NAMESPACE_HEAD_RE = re.compile(r'^(?:inline\s+)?namespace\s*([\w:]*)$')
_FUNC_NAME_RE = re.compile(r'(operator\s*(?:\(\s*\)|[^\s(\w]+)|~?\w+)\s*\(')


class Declarations:
  """Exported declarations found in a set of headers."""

  def __init__(self):
    self.c_symbols = set()
    # Out-of-line C++ functions, by qualified name, that must be exported.
    self.cxx_functions = set()
    # Any C++ entity annotated with an export macro, by qualified name.
    self.cxx_exported = set()
    self.cxx_classes = set()


def _scope_name(scopes):
  return '::'.join(s['name'] for s in scopes if s['name'])


def _function_name(head):
  m = _FUNC_NAME_RE.search(head)
  if not m:
    return None
  return re.sub(r'\s+', '', m.group(1))


def parse_header(path, decls, macros):
  with open(path, encoding='utf-8', errors='replace') as f:
    text = _strip_source(f.read(), macros)

  # Each scope is {'name': str or None, 'kind': str, 'exported': bool}.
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
        raise ValueError('%s: unbalanced braces' % path)
      scopes.pop()
      continue

    stmt = re.sub(r'^(?:(?:public|private|protected)\s*:\s*)+', '', stmt)
    in_c_block = any(s['kind'] == 'extern_c' for s in scopes)
    in_exported_class = any(s['kind'] == 'class' and s['exported']
                            for s in scopes)
    is_extern = bool(_EXTERN_RE.search(stmt))
    bare = _EXTERN_RE.sub(' ', stmt).replace(_EXTERN_C, ' ').strip()

    if ch == '{':
      ns = _NAMESPACE_HEAD_RE.match(stmt)
      cls = None if 'enum' in stmt.split() else _CLASS_HEAD_RE.match(bare)
      if stmt == _EXTERN_C:
        scopes.append({'name': None, 'kind': 'extern_c', 'exported': False})
      elif ns:
        name = ns.group(1) or '(anonymous namespace)'
        scopes.append({'name': name, 'kind': 'namespace', 'exported': False})
      elif cls:
        qname = '::'.join(filter(None, [_scope_name(scopes), cls.group(1)]))
        exported = is_extern and 'NODE_EXTERN_PRIVATE' not in stmt
        if exported:
          decls.cxx_classes.add(qname)
        scopes.append({'name': cls.group(1), 'kind': 'class',
                       'exported': exported})
      else:
        # Function body, initializer or enum: inline definitions are allowed
        # but not required to be exported.
        if is_extern and 'NODE_EXTERN_PRIVATE' not in stmt:
          name = _function_name(_EXTERN_RE.split(stmt, 1)[1])
          if name:
            decls.cxx_exported.add(
                '::'.join(filter(None, [_scope_name(scopes), name])))
        scopes.append({'name': None, 'kind': 'block', 'exported': False})
      continue

    # A declaration terminated by ';'. Friend declarations name a function
    # that is declared, and checked, at namespace scope. Templates are only
    # exported if instantiated, which the headers cannot tell us.
    if ('NODE_EXTERN_PRIVATE' in stmt
        or re.match(r'(?:friend|template)\b', bare)):
      continue
    if is_extern:
      after = _EXTERN_RE.split(stmt, 1)[1]
      name = _function_name(after)
      if name is None:
        # Exported variable.
        name = re.findall(r'\w+', after.split('=')[0])[-1]
      if in_c_block or _EXTERN_C in stmt:
        decls.c_symbols.add(name)
      else:
        qname = '::'.join(filter(None, [_scope_name(scopes), name]))
        decls.cxx_exported.add(qname)
        if '(' in after:
          decls.cxx_functions.add(qname)
    elif in_exported_class and scopes[-1]['kind'] == 'class':
      # Out-of-line member functions of an exported class must be exported.
      if ('(' not in bare or re.search(r'=\s*(?:0|default|delete)\s*$', bare)
          or re.match(r'(?:friend|using|typedef|static_assert)\b', bare)):
        continue
      name = _function_name(bare)
      if name:
        decls.cxx_functions.add('%s::%s' % (_scope_name(scopes), name))

  if scopes:
    raise ValueError('%s: unbalanced braces' % path)


def read_postmortem_symbols(path):
  """Returns the nodedbg_* symbols defined by node_postmortem_metadata.cc."""
  with open(path, encoding='utf-8') as f:
    text = f.read()
  symbols = set(re.findall(r'\b(nodedbg_\w+)\s*(?:;|=)', text))
  block = re.search(
      r'#define NODE_OFFSET_POSTMORTEM_METADATA\(V\)(.*?)\n\s*\n', text, re.S)
  if not block:
    raise ValueError('%s: NODE_OFFSET_POSTMORTEM_METADATA not found' % path)
  for cls, member, typ in re.findall(
      r'V\(\s*(\w+)\s*,\s*(\w+)\s*,\s*([\w:<>* ]+?)\s*,', block.group(1)):
    symbols.add('nodedbg_offset_%s__%s__%s' % (cls, member, typ))
  if not symbols:
    raise ValueError('%s: no nodedbg_* symbols found' % path)
  return symbols


def read_exports(nm, cxxfilt, binary, platform):
  """Returns {mangled: demangled} for the binary's exported symbols."""
  if platform == 'linux':
    flags = ['--dynamic', '--defined-only', '--format=just-symbols']
  else:
    flags = ['--extern-only', '--defined-only', '--format=just-symbols']
  out = subprocess.run([nm] + flags + [binary], check=True,
                       capture_output=True, text=True).stdout
  mangled = [line.strip() for line in out.splitlines() if line.strip()]
  if platform == 'mac':
    mangled = [s[1:] if s.startswith('_') else s for s in mangled]
  # Pass --no-strip-underscore explicitly: on macOS hosts llvm-cxxfilt strips a
  # leading underscore by default, which would strip a second '_' after the
  # Mach-O prefix was already removed above and prevent demangling _Z... names.
  demangled = subprocess.run([cxxfilt, '--no-strip-underscore'],
                             input='\n'.join(mangled), check=True,
                             capture_output=True, text=True).stdout
  return dict(zip(mangled, demangled.splitlines()))


def _write_depfile(depfile, output, inputs):
  def _escape(path):
    return path.replace(' ', '\\ ')

  with open(depfile, 'w', encoding='utf-8') as f:
    f.write('%s: %s\n' % (_escape(output),
                          ' '.join(_escape(p) for p in sorted(set(inputs)))))


_SYMBOL_PREFIXES = ('vtable for ', 'typeinfo for ', 'typeinfo name for ',
                    'VTT for ', 'guard variable for ', 'non-virtual thunk to ',
                    'virtual thunk to ')


def cxx_entity(demangled):
  """Reduces a demangled symbol to the qualified name it defines."""
  name = demangled
  stripped = True
  while stripped:
    stripped = False
    for prefix in _SYMBOL_PREFIXES:
      if name.startswith(prefix):
        name = name[len(prefix):]
        stripped = True
  name = name.replace('(anonymous namespace)', 'ANON_NS')
  name = re.sub(r'\[abi:\w+\]', '', name)
  name = name.replace('operator()', 'operator_CALL_')
  prev = None
  while prev != name:
    prev = name
    name = re.sub(r'<[^<>]*>', '', name)
  name = name.split('(', 1)[0].strip()
  m = re.search(r'(?:^|\s)((?:[\w:~]+::)*operator\s+.+)$', name)
  name = m.group(1) if m else name.split(' ')[-1]
  name = name.replace('operator_CALL_', 'operator()').replace('ANON_NS',
                                               '(anonymous namespace)')
  return name


def main():
  parser = argparse.ArgumentParser(description=__doc__)
  parser.add_argument('--binary', required=True,
                      help='Binary that native addons link against')
  parser.add_argument('--platform', required=True, choices=('linux', 'mac'))
  parser.add_argument('--nm', required=True, help='Path to llvm-nm')
  parser.add_argument('--cxxfilt', required=True, help='Path to llvm-cxxfilt')
  parser.add_argument('--node-headers', required=True,
                      help='include/node directory of the node headers')
  parser.add_argument('--node-src', required=True,
                      help='Node.js src directory')
  parser.add_argument('--stamp', required=True, help='Stamp file to touch')
  parser.add_argument('--depfile', help='Optional Ninja depfile to write')
  args = parser.parse_args()

  macros = _PLATFORM_MACROS[args.platform]
  skip_uv_headers = _UV_OS_HEADERS - {_UV_PLATFORM_HEADER[args.platform]}
  dep_inputs = []
  shipped = Declarations()
  uv_headers = [
      h for h in glob.glob(os.path.join(args.node_headers, 'uv', '*.h'))
      if os.path.basename(h) not in skip_uv_headers
  ]
  for header in sorted(
      glob.glob(os.path.join(args.node_headers, 'node*.h')) +
      glob.glob(os.path.join(args.node_headers, 'js_native_api*.h')) +
      glob.glob(os.path.join(args.node_headers, 'uv.h')) +
      uv_headers):
    dep_inputs.append(header)
    parse_header(header, shipped, macros)

  internal = Declarations()
  for header in sorted(
      glob.glob(os.path.join(args.node_src, '**', '*.h'), recursive=True)):
    dep_inputs.append(header)
    with open(header, encoding='utf-8', errors='replace') as f:
      if 'NODE_EXTERN' in f.read():
        parse_header(header, internal, macros)

  postmortem_path = os.path.join(args.node_src, 'node_postmortem_metadata.cc')
  dep_inputs.append(postmortem_path)
  postmortem = read_postmortem_symbols(postmortem_path)

  exports = read_exports(args.nm, args.cxxfilt, args.binary, args.platform)
  entities = {}
  for mangled, demangled in exports.items():
    if mangled != demangled:
      entities.setdefault(cxx_entity(demangled), []).append(demangled)

  errors = []

  for symbol in sorted(shipped.c_symbols | postmortem):
    if symbol not in exports:
      errors.append('missing required export: %s' % symbol)

  for qname in sorted(shipped.cxx_functions):
    if qname not in entities:
      errors.append('missing required export: %s' % qname)

  allowed_classes = tuple(c + '::' for c in internal.cxx_classes)
  for entity, symbols in sorted(entities.items()):
    if not entity.startswith('node::'):
      continue
    if (entity in internal.cxx_exported or entity in internal.cxx_classes
        or entity.startswith(allowed_classes)):
      continue
    errors.append('unexpected export of a Node.js internal: %s' % symbols[0])

  if not shipped.c_symbols or not shipped.cxx_functions:
    errors.append('no exported declarations found in %s' % args.node_headers)

  if errors:
    print('error: the Node.js addon ABI exported by %s does not match its '
          'headers:' % args.binary, file=sys.stderr)
    for error in errors:
      print('  ' + error, file=sys.stderr)
    print('Native addons compiled against Electron\'s node headers resolve '
          'these symbols at load time. Missing exports break addons; extra '
          'node:: exports mean Node.js internals are leaking into the addon '
          'ABI (only declarations annotated NODE_EXTERN should be exported).',
          file=sys.stderr)
    return 1

  with open(args.stamp, 'w'):
    pass
  if args.depfile:
    _write_depfile(args.depfile, args.stamp, dep_inputs)
  return 0


if __name__ == '__main__':
  sys.exit(main())
