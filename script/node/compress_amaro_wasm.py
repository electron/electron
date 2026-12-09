#!/usr/bin/env python3
"""Compress amaro's embedded base64 Wasm module with brotli at build time.

Reads Node's pristine deps/amaro/dist/internal.js, locates the single embedded
base64 Wasm literal, compresses it deterministically with Chromium's host
brotli executable, verifies the round trip, and emits a transformed internal.js
that decompresses the Wasm once on first load via internalBinding('zlib').
"""

import argparse
import base64
import os
import re
import subprocess
import sys
import tempfile

# Quality 11 with lgwin 20 bounds the decoder ring buffer to 1 MiB (vs 4-16 MiB
# at lgwin 22-24) at a cost of < 1 KiB on amaro 1.3.0's 2.24 MB Wasm, and
# covers amaro 2.x's ~1.0 MB Wasm without wrapping.
BROTLI_QUALITY = 11
BROTLI_LGWIN = 20

# Base64 encoding of the Wasm magic bytes "\x00asm" is "AGFzbQ".
WASM_MAGIC_AND_VERSION = b'\x00asm\x01\x00\x00\x00'
WASM_LITERAL_RE = re.compile(r'(["\'])(AGFzbQ[A-Za-z0-9+/=]+)\1')
WASM_CALL_RE = re.compile(
    r'(?<![A-Za-z0-9_$.\]\)])'
    r'([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)\.from\(\s*'
    r'(["\'])(AGFzbQ[A-Za-z0-9+/=]+)\2\s*,\s*'
    r'(["\'])base64\4\s*\)'
)


def compress_and_verify(brotli_exe: str, wasm_bytes: bytes) -> bytes:
    """Compress wasm_bytes with brotli and verify exact round-trip decoding."""
    with tempfile.TemporaryDirectory() as tmp_dir:
        wasm_path = os.path.join(tmp_dir, 'amaro.wasm')
        br_path = os.path.join(tmp_dir, 'amaro.wasm.br')
        with open(wasm_path, 'wb') as f:
            f.write(wasm_bytes)

        # Passing a regular file lets brotli read its size for SIZE_HINT.
        compressed = subprocess.run(
            [
                brotli_exe,
                '-q',
                str(BROTLI_QUALITY),
                '-w',
                str(BROTLI_LGWIN),
                '-c',
                wasm_path,
            ],
            check=True,
            capture_output=True,
        ).stdout

        if not compressed or len(compressed) >= len(wasm_bytes):
            raise RuntimeError(
                f'Brotli compression did not shrink amaro Wasm: '
                f'{len(wasm_bytes)} -> {len(compressed)} bytes'
            )

        with open(br_path, 'wb') as f:
            f.write(compressed)

        roundtrip = subprocess.run(
            [brotli_exe, '-d', '-c', br_path],
            check=True,
            capture_output=True,
        ).stdout

        if roundtrip != wasm_bytes:
            raise RuntimeError(
                f'Brotli round-trip verification failed for amaro Wasm '
                f'(expected {len(wasm_bytes)} bytes, got {len(roundtrip)})'
            )

        return compressed


def make_decompress_expression(
    buf_ident: str, compressed_b64: str, uncompressed_len: int
) -> str:
    """Build the JS expression that decompresses the Wasm on first load."""
    # Decompress directly via internalBinding('zlib').BrotliDecoder into a
    # single Buffer of the exact known Wasm length instead of calling
    # require('zlib').brotliDecompressSync(). This avoids loading lib/zlib.js
    # (and internal/zip) plus 16 KiB chunked Buffer.concat allocations.
    return (
        '(() => {\n'
        '      const { BrotliDecoder } = internalBinding("zlib");\n'
        '      const { BROTLI_DECODE, BROTLI_OPERATION_FINISH } ='
        ' internalBinding("constants").zlib;\n'
        f'      const compressed = {buf_ident}.from("{compressed_b64}",'
        ' "base64");\n'
        f'      const output = {buf_ident}.allocUnsafe({uncompressed_len});\n'
        '      const state = new primordials.Uint32Array(2);\n'
        '      const handle = new BrotliDecoder(BROTLI_DECODE);\n'
        '      let error;\n'
        '      handle.onerror = (message, _errno, code) => {\n'
        '        error = new primordials.Error(`${code}: ${message}`);\n'
        '      };\n'
        '      handle.init(new primordials.Uint32Array(0), state, () => {});\n'
        '      try {\n'
        '        let inOff = 0;\n'
        '        let outOff = 0;\n'
        '        while (inOff < compressed.length ||'
        ' outOff < output.length) {\n'
        '          handle.writeSync(\n'
        '            BROTLI_OPERATION_FINISH,\n'
        '            compressed,\n'
        '            inOff,\n'
        '            compressed.length - inOff,\n'
        '            output,\n'
        '            outOff,\n'
        '            output.length - outOff,\n'
        '          );\n'
        '          if (error) throw error;\n'
        '          const outWritten = (output.length - outOff) - state[0];\n'
        '          const inConsumed ='
        ' (compressed.length - inOff) - state[1];\n'
        '          outOff += outWritten;\n'
        '          inOff += inConsumed;\n'
        '          if (outWritten === 0 && inConsumed === 0) break;\n'
        '        }\n'
        '        if (outOff !== output.length ||'
        ' inOff !== compressed.length) {\n'
        '          throw new primordials.Error(\n'
        '            `Failed to decompress amaro Wasm: got'
        ' ${outOff}/${output.length} bytes'
        ' (${compressed.length - inOff} input bytes remaining)`,\n'
        '          );\n'
        '        }\n'
        '      } finally {\n'
        '        handle.close();\n'
        '      }\n'
        '      return output;\n'
        '    })()'
    )


def transform_amaro_source(contents: str, brotli_exe: str) -> str:
    """Replace the single embedded base64 Wasm literal with brotli data."""
    literal_matches = list(WASM_LITERAL_RE.finditer(contents))
    if len(literal_matches) != 1:
        raise RuntimeError(
            f'Expected exactly 1 embedded base64 Wasm literal in amaro '
            f'internal.js, found {len(literal_matches)}'
        )

    call_matches = list(WASM_CALL_RE.finditer(contents))
    if len(call_matches) != 1:
        raise RuntimeError(
            f'Expected exactly 1 Buffer.from("<wasm>", "base64") call in '
            f'amaro internal.js, found {len(call_matches)}'
        )

    call_match = call_matches[0]
    buf_ident = call_match.group(1)
    b64_data = call_match.group(3)
    if b64_data != literal_matches[0].group(2):
        raise RuntimeError(
            'Matched Buffer.from() literal does not match the embedded '
            'Wasm literal in amaro internal.js'
        )

    wasm_bytes = base64.b64decode(b64_data, validate=True)
    if not wasm_bytes.startswith(WASM_MAGIC_AND_VERSION):
        raise RuntimeError(
            f'Decoded amaro Wasm has unexpected header: {wasm_bytes[:8]!r}'
        )
    if base64.b64encode(wasm_bytes).decode('ascii') != b64_data:
        raise RuntimeError(
            'Amaro Wasm base64 literal is not in canonical form'
        )

    compressed = compress_and_verify(brotli_exe, wasm_bytes)
    compressed_b64 = base64.b64encode(compressed).decode('ascii')
    replacement = make_decompress_expression(
        buf_ident, compressed_b64, len(wasm_bytes)
    )
    return (
        contents[: call_match.start()]
        + replacement
        + contents[call_match.end() :]
    )


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description='Brotli-compress amaro Wasm in deps/amaro/dist/internal.js'
    )
    parser.add_argument(
        '--brotli', required=True, help='Path to host brotli executable'
    )
    parser.add_argument(
        '--input', required=True, help='Path to pristine internal.js'
    )
    parser.add_argument(
        '--output', required=True, help='Path to write compressed internal.js'
    )
    args = parser.parse_args(argv)

    with open(args.input, 'r', encoding='utf-8') as f:
        contents = f.read()

    transformed = transform_amaro_source(contents, os.path.abspath(args.brotli))

    out_dir = os.path.dirname(os.path.abspath(args.output))
    os.makedirs(out_dir, exist_ok=True)
    # Write to a new inode and atomically replace args.output so incremental
    # non-Siso Ninja builds transitioning from copy("node_js2c_inputs")'s
    # `ln -f` hardlinks never overwrite the tracked source file in place.
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w',
            encoding='utf-8',
            newline='\n',
            dir=out_dir,
            delete=False,
        ) as f:
            tmp_path = f.name
            f.write(transformed)
        os.replace(tmp_path, args.output)
        tmp_path = None
    finally:
        if tmp_path is not None and os.path.exists(tmp_path):
            os.unlink(tmp_path)

    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
