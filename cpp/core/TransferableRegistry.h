#pragma once

#include <jsi/jsi.h>

#include <vector>

#include "../public/rn_transferable.h"

namespace facebook::react::workers {

// The process-wide registry of transferable types (cpp/public/rn_transferable.h),
// keyed by name.
//
// Libraries do not link against this one: each appends BigInt(&its vtable) to
// `globalThis.__rnTransferables` of every runtime it installs into, and the codec
// reads that array lazily, whenever it is about to encode a message. The
// registry itself is shared by all runtimes, so a type registered in one can be
// received in another that never saw the library.

// Adds what `rt` has appended to its `__rnTransferables` since the last call.
// Entries that are not valid version-1 providers are ignored.
void refreshTransferables(jsi::Runtime& rt);

// The registered providers, in registration order.
std::vector<const RNTransferable*> transferableProviders();

// The provider named `name`, or null.
const RNTransferable* findTransferable(const std::string& name);

// The hooks a provider has (null when absent or beyond its struct_size).
using TransferableHook = RNTransferablePayload (*)(
    jsi::Runtime&,
    const jsi::Object&);
TransferableHook transferableClone(const RNTransferable* p);
TransferableHook transferableTransfer(const RNTransferable* p);
void (*transferableCommit(const RNTransferable* p))(
    jsi::Runtime&,
    const jsi::Object&);
bool (*transferableIsDetached(const RNTransferable* p))(
    jsi::Runtime&,
    const jsi::Object&);

} // namespace facebook::react::workers
