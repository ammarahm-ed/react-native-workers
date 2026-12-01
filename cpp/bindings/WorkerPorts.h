#pragma once

#include <ReactCommon/CallInvoker.h>
#include <jsi/jsi.h>

#include <cstdint>
#include <memory>


namespace facebook::react::workers {

// Process-wide routing for MessagePort (src/ports.ts).
//
// Every runtime that can own a port (the app's, and each worker's) is
// registered here with the CallInvoker of its own thread. A port is a row in one
// table, owned by exactly one runtime at a time. A message posted to a port is
// queued on the row and the owner is woken through its own invoker, so two
// workers talk to each other directly: neither the app's JS thread nor any other
// runtime is involved. Ownership moves with a transfer: with the message that
// carries the port, or, for a port sent over the worker channel, to the runtime
// the channel leads to.
//
// A port in a transfer list travels as a payload of the message
// (Message::transferables) that owns it while it is in flight. A port is closed
// when its owner closes it, when its owning runtime goes away, when the JS object
// that represents it is garbage collected, or when a message carrying it is
// dropped, could not be decoded, or is left in a runtime that ended. The
// entangled port is told, once it has delivered what was already queued.

// A runtime id is never reused. 0 means "none".
uint32_t registerPortRuntime(std::shared_ptr<CallInvoker> invoker);

// Closes every port the runtime owns or was about to receive. Idempotent.
void unregisterPortRuntime(uint32_t runtime);

// The id the port bindings of `rt` were installed with; 0 if none.
uint32_t portRuntimeOf(jsi::Runtime& rt);

// Installs the `__rnwp*` host functions into `rt`, the runtime registered as
// `runtime`, and registers MessagePort as a transferable type (the way any other
// library's types are: see cpp/public/rn_transferable.h). Does nothing when they
// are already installed.
void installPortBindings(jsi::Runtime& rt, uint32_t runtime);

} // namespace facebook::react::workers
