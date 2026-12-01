#include "TransferableRegistry.h"

#include <cstring>
#include <mutex>
#include <string>
#include <unordered_map>

namespace facebook::react::workers {

using namespace facebook::jsi;

namespace {

struct Registry {
  std::mutex mutex;
  std::vector<const RNTransferable*> providers;
  std::unordered_map<std::string, const RNTransferable*> byName;
};

// Never destroyed: payloads may be freed during process teardown.
Registry& registry() {
  static Registry* r = new Registry();
  return *r;
}

// Only what fits within the struct_size the library was built with is read.
bool valid(const RNTransferable* p) {
  if (p == nullptr || reinterpret_cast<uintptr_t>(p) % alignof(RNTransferable) != 0) {
    return false;
  }
  // The fixed head must be there before anything else can be trusted.
  constexpr size_t head = offsetof(RNTransferable, name) + sizeof(p->name);
  if (p->struct_size < head) return false;
  if (p->magic != RN_TRANSFERABLE_MAGIC) return false;
  if ((p->abi_version >> 16) != RN_TRANSFERABLE_ABI_MAJOR) return false;
  // Version 1 types are in-process only.
  if ((p->flags & RN_TRANSFERABLE_FLAG_IN_PROCESS) == 0) return false;
  if (p->name == nullptr || p->name[0] == '\0') return false;
  // A type that cannot be rebuilt can never be received.
  if (!RN_TRANSFERABLE_HAS(p, deserialize) || p->deserialize == nullptr) {
    return false;
  }
  return true;
}

void add(const RNTransferable* p) {
  if (!valid(p)) return;
  Registry& r = registry();
  std::lock_guard<std::mutex> lock(r.mutex);
  // The first to register a name keeps it.
  if (!r.byName.emplace(p->name, p).second) return;
  r.providers.push_back(p);
}

} // namespace

void refreshTransferables(Runtime& rt) {
  try {
    Value value = rt.global().getProperty(rt, "__rnTransferables");
    if (!value.isObject()) return;
    Object object = value.getObject(rt);
    if (!object.isArray(rt)) return;
    Array list = object.getArray(rt);
    size_t size = list.size(rt);
    // How far this array has been read; kept on the array, so a runtime that
    // registers nothing new costs three property reads per message.
    Value read = object.getProperty(rt, "__rnTransferablesRead");
    size_t from = read.isNumber() ? static_cast<size_t>(read.getNumber()) : 0;
    if (from >= size) return;
    for (size_t i = from; i < size; i++) {
      Value entry = list.getValueAtIndex(rt, i);
      if (!entry.isBigInt()) continue;
      BigInt big = entry.getBigInt(rt);
      if (!big.isUint64(rt)) continue;
      add(reinterpret_cast<const RNTransferable*>(
          static_cast<uintptr_t>(big.getUint64(rt))));
    }
    object.setProperty(rt, "__rnTransferablesRead", static_cast<double>(size));
  } catch (...) {
  }
}

std::vector<const RNTransferable*> transferableProviders() {
  Registry& r = registry();
  std::lock_guard<std::mutex> lock(r.mutex);
  return r.providers;
}

const RNTransferable* findTransferable(const std::string& name) {
  Registry& r = registry();
  std::lock_guard<std::mutex> lock(r.mutex);
  auto it = r.byName.find(name);
  return it == r.byName.end() ? nullptr : it->second;
}

TransferableHook transferableClone(const RNTransferable* p) {
  return RN_TRANSFERABLE_HAS(p, clone) ? p->clone : nullptr;
}
TransferableHook transferableTransfer(const RNTransferable* p) {
  return RN_TRANSFERABLE_HAS(p, transfer) ? p->transfer : nullptr;
}
void (*transferableCommit(const RNTransferable* p))(
    Runtime&,
    const Object&) {
  return RN_TRANSFERABLE_HAS(p, commit) ? p->commit : nullptr;
}
bool (*transferableIsDetached(const RNTransferable* p))(
    Runtime&,
    const Object&) {
  return RN_TRANSFERABLE_HAS(p, is_detached) ? p->is_detached : nullptr;
}

} // namespace facebook::react::workers
