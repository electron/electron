// Copyright (c) 2013 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_COMMON_NODE_BINDINGS_MAC_H_
#define ELECTRON_SHELL_COMMON_NODE_BINDINGS_MAC_H_

#include "shell/common/node_bindings.h"

namespace electron {

class NodeBindingsMac : public NodeBindings {
 public:
  NodeBindingsMac(BrowserEnvironment browser_env, uv_loop_t* loop);
  ~NodeBindingsMac() override;

 private:
  // NodeBindings
  void PollEvents(int timeout) override;
};

}  // namespace electron

#endif  // ELECTRON_SHELL_COMMON_NODE_BINDINGS_MAC_H_
