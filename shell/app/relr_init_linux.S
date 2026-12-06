// Copyright (c) 2026 Salesforce, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

// Applies the executable's packed relative relocations, which the link step
// hides from the dynamic loader so that the executable also loads on
// glibc < 2.36 (see --hide-relr-from-loader in
// //build/toolchain/gcc_link_wrapper.py).
//
// This adds a call to the executable's _init (DT_INIT), which the linker
// assembles from the .init sections of crti.o (the prologue), of the objects
// linked after it, and of crtn.o (the epilogue). _init is called with the load
// address already added and before DT_INIT_ARRAY, so this needs no relocation
// and runs before the executable's static initializers.
//
// The loader and shared library constructors can call into the executable
// even earlier through the functions it exports (see build/linux/electron.map).
// The allocator shim (see //base/allocator/partition_allocator/src/
// partition_alloc/shim/hidden_relr_linux.h) and environ_linux.cc apply the
// relocations on first use. The remaining exported libc interposers (close(),
// localtime*(), and getaddrinfo()) are gated on runtime flags
// (g_is_ownership_enforced, g_am_zygote_or_renderer, g_getaddrinfo_discouraged)
// that remain false until after main(), so before DT_INIT they only execute
// their relocation-free passthrough paths (unless dlsym() fails and they log
// an error). spec/fixtures/native-addon/preinit-interposers exercises all of
// those passthrough paths directly before DT_INIT.

#if !defined(__x86_64__)
#error "Hidden RELR relocations are only supported on x86-64."
#endif

  .section .init,"ax",@progbits
  call PartitionAllocApplyHiddenRelr

  .section .note.GNU-stack,"",@progbits
