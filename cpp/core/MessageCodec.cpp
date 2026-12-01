#include "MessageCodec.h"

#include "SharedStore.h"
#include "SharedValue.h"
#include "TransferableRegistry.h"

#include <mutex>
#include <type_traits>
#include <unordered_map>

#include <cmath>
#include <cstdio>
#include <cstring>
#include <optional>
#include <utility>

namespace facebook::react::workers {

using namespace facebook::jsi;

namespace {

enum Tag : uint8_t {
  TAG_UNDEFINED = 0,
  TAG_NULL = 1,
  TAG_FALSE = 2,
  TAG_TRUE = 3,
  TAG_INT32 = 4,
  TAG_DOUBLE = 5,
  TAG_STRING = 6,
  TAG_ARRAY = 7,
  TAG_OBJECT = 8,
  TAG_REF = 9,
  TAG_DATE = 10,
  TAG_ARRAYBUFFER = 11,
  TAG_TYPEDARRAY = 12,
  // A SharedBuffer passed BY REFERENCE: only its name travels, and the receiver
  // reopens the same native allocation. Nothing is copied, at any size.
  TAG_SHAREDBUFFER = 13,
  // A TRANSFERRED ArrayBuffer: an index into Message::transfers. The bytes never
  // move; the receiver wraps the sender's backing store.
  TAG_TRANSFER = 14,
  TAG_MAP = 15,
  TAG_SET = 16,
  TAG_ERROR = 17,
  TAG_REGEXP = 18,
  TAG_BIGINT = 19,
  // A TypedArray whose BUFFER was transferred: the view is rebuilt over the
  // sender's backing store instead of over a copy of the bytes.
  TAG_TYPEDARRAY_TRANSFER = 20,
  // A native object of another library (cpp/public/rn_transferable.h): the name
  // of its type and an index into Message::transferables.
  TAG_TRANSFERABLE = 21,
};

class VecMutableBuffer : public MutableBuffer {
 public:
  explicit VecMutableBuffer(std::shared_ptr<std::vector<uint8_t>> v)
      : v_(std::move(v)) {}
  size_t size() const override { return v_->size(); }
  uint8_t* data() override { return v_->data(); }

 private:
  std::shared_ptr<std::vector<uint8_t>> v_;
};

// ---- encoder ----

// `Runtime::tryGetMutableBuffer` — the whole basis of zero-copy transfer — was
// added to JSI after our floor (RN 0.81), and Hermes ships almost no exported
// symbols, so there is nothing to probe at link time. Detect the METHOD at compile
// time instead: it is a virtual on the runtime we already hold, so where the
// header has it the call is an ordinary vtable dispatch, and where it doesn't the
// branch compiles away and transfers degrade to copies.
template <typename R, typename = void>
struct HasTryGetMutableBuffer : std::false_type {};
template <typename R>
struct HasTryGetMutableBuffer<
    R,
    std::void_t<decltype(std::declval<R&>().tryGetMutableBuffer(
        std::declval<const ArrayBuffer&>()))>> : std::true_type {};

constexpr bool kCanTransfer = HasTryGetMutableBuffer<Runtime>::value;

// Stores of buffers this library created. Weak: the ArrayBuffer owns its store, so
// an entry disappearing simply means the buffer is gone.
std::mutex& storeMutex() {
  static std::mutex m;
  return m;
}
std::unordered_map<double, std::weak_ptr<MutableBuffer>>& storeRegistry() {
  static std::unordered_map<double, std::weak_ptr<MutableBuffer>> r;
  return r;
}

// `if constexpr` only discards an UNINSTANTIATED branch inside a template — in a
// plain function both branches are type-checked, so calling tryGetMutableBuffer
// there fails to compile on a JSI that lacks it (RN 0.81 does). Templating on the
// runtime type is what actually makes the call disappear.
template <typename R>
std::shared_ptr<MutableBuffer> takeStoreViaJsi(R& rt, const ArrayBuffer& ab) {
  if constexpr (HasTryGetMutableBuffer<R>::value) {
    return rt.tryGetMutableBuffer(ab);
  } else {
    (void)rt;
    (void)ab;
    return nullptr;
  }
}

// Reaches an ArrayBuffer's backing store, or null when it cannot be shared.
//
// Our own buffers are resolved from the registry FIRST, which works on every RN
// version — `tryGetMutableBuffer` is only consulted for buffers minted elsewhere,
// and only exists on newer JSI. Keeping our path first also means the common case
// is identical across versions instead of quietly better on new ones.
std::shared_ptr<MutableBuffer> tryTakeBackingStore(
    Runtime& rt,
    const Object& obj,
    const ArrayBuffer& ab) {
  Value id = obj.getProperty(rt, kTransferableIdProp);
  if (id.isNumber()) {
    std::lock_guard<std::mutex> lock(storeMutex());
    auto& r = storeRegistry();
    auto it = r.find(id.getNumber());
    if (it != r.end()) {
      if (auto alive = it->second.lock()) return alive;
      r.erase(it);
    }
  }
  return takeStoreViaJsi(rt, ab);
}

// Simulated detachment.
//
// The spec detaches a transferred ArrayBuffer: byteLength becomes 0 and access
// throws. JSI gives us no detach (Hermes has JSArrayBuffer::detach internally, but
// nothing public exposes it — `detached()` is query-only), so we cannot make the
// engine forget the buffer.
//
// What we CAN do is mark the object, since an ArrayBuffer is an ordinary JS object
// here. That buys the spec's *error* semantics — a transferred buffer can no longer
// be cloned or transferred again, which is where misuse actually shows up — and an
// honest `detached` getter. It does NOT make reads throw: code that keeps using a
// transferred buffer still sees live memory. That limit is documented rather than
// papered over.
constexpr const char* kTransferredProp = "__rnworkersTransferred";

bool isMarkedTransferred(Runtime& rt, const Object& obj) {
  Value v = obj.getProperty(rt, kTransferredProp);
  return v.isBool() && v.getBool();
}

void markTransferred(Runtime& rt, const Object& obj) {
  // defineProperty rather than setProperty: non-enumerable so it never surfaces in
  // user iteration, and non-configurable so it cannot be cleared to "re-attach".
  Object objectCtor = rt.global().getPropertyAsObject(rt, "Object");
  Function defineProperty = objectCtor.getPropertyAsFunction(rt, "defineProperty");
  Object descriptor(rt);
  descriptor.setProperty(rt, "value", Value(true));
  descriptor.setProperty(rt, "enumerable", Value(false));
  descriptor.setProperty(rt, "writable", Value(false));
  descriptor.setProperty(rt, "configurable", Value(false));
  defineProperty.call(
      rt,
      Value(rt, obj),
      String::createFromAscii(rt, kTransferredProp),
      std::move(descriptor));
}

// The buffers a postMessage asked to transfer, paired with the index they were
// given in Message::transfers. Small and linear on purpose: a transfer list is a
// handful of entries, and jsi has no hashable object identity.
struct TransferTable {
  // Held as Values because jsi::Object is move-only; Value is the copyable handle.
  std::vector<std::pair<Value, uint32_t>> entries;
  // Every buffer the caller asked to transfer, including ones the engine would
  // not give us a store for (those still encode by copy, but ownership moves).
  std::vector<Value> accepted;
  // Objects a provider took from the transfer list, with the payload it made.
  struct Claimed {
    Value object;
    const RNTransferable* provider;
    uint32_t index; // into Message::transferables
  };
  std::vector<Claimed> claimed;

  // Detach (as far as JSI allows) — only after the whole message has encoded, so
  // a throwing postMessage leaves the caller's buffers untouched.
  void markAllTransferred(Runtime& rt) const {
    for (const auto& obj : accepted) {
      markTransferred(rt, obj.getObject(rt));
    }
    for (const auto& c : claimed) {
      if (auto commit = transferableCommit(c.provider)) {
        // A hook that cannot detach has nothing to roll back to by now.
        try {
          commit(rt, c.object.getObject(rt));
        } catch (...) {
        }
      }
    }
  }

  // The payload index of a transfer-list object a provider took.
  std::optional<uint32_t> findClaimed(Runtime& rt, const Object& obj) const {
    for (const auto& c : claimed) {
      if (Object::strictEquals(rt, c.object.getObject(rt), obj)) return c.index;
    }
    return std::nullopt;
  }

  // Index for `ab` if it was transferred, else nullopt.
  std::optional<uint32_t> find(Runtime& rt, const Object& ab) const {
    for (const auto& [held, index] : entries) {
      if (held.isObject() && Object::strictEquals(rt, held.getObject(rt), ab)) {
        return index;
      }
    }
    return std::nullopt;
  }
};

struct Encoder {
  Runtime& rt;
  const TransferTable* transfers = nullptr;
  Message msg;
  // Cycle/dedup detection via a JS Map (object -> id): identity-hashed O(1)
  // lookup per object instead of a linear jsi strictEquals scan (O(N^2) over the
  // whole graph). All helpers are created lazily on the first object encountered
  // so primitive-only messages — the postMessage hot path — pay for none of it.
  std::optional<Object> seenMap;
  std::optional<Function> seenGet;
  std::optional<Function> seenSet;
  uint32_t seenCount = 0;
  std::optional<Function> dateCtor;
  std::optional<Function> isViewFn;
  std::optional<Function> mapCtor;
  std::optional<Function> setCtor;
  std::optional<Function> errorCtor;
  std::optional<Function> regexpCtor;
  // Array.from turns a Map/Set into a plain array in one call, which is far less
  // JSI traffic than driving the iterator protocol by hand.
  std::optional<Function> arrayFrom;

  // Providers with a `clone` hook: asked about every object that reaches the
  // generic path, so empty for nearly every message.
  std::vector<const RNTransferable*> cloners;

  explicit Encoder(Runtime& r) : rt(r) {
    msg.data.reserve(128);
    for (const RNTransferable* p : transferableProviders()) {
      if (transferableClone(p)) cloners.push_back(p);
    }
  }

  void ensureHelpers() {
    if (seenMap) return;
    seenMap.emplace(rt.global()
                        .getPropertyAsFunction(rt, "Map")
                        .callAsConstructor(rt)
                        .getObject(rt));
    seenGet.emplace(seenMap->getPropertyAsFunction(rt, "get"));
    seenSet.emplace(seenMap->getPropertyAsFunction(rt, "set"));
    dateCtor.emplace(rt.global().getPropertyAsFunction(rt, "Date"));
    isViewFn.emplace(rt.global()
                         .getPropertyAsObject(rt, "ArrayBuffer")
                         .getPropertyAsFunction(rt, "isView"));
    mapCtor.emplace(rt.global().getPropertyAsFunction(rt, "Map"));
    setCtor.emplace(rt.global().getPropertyAsFunction(rt, "Set"));
    errorCtor.emplace(rt.global().getPropertyAsFunction(rt, "Error"));
    regexpCtor.emplace(rt.global().getPropertyAsFunction(rt, "RegExp"));
    arrayFrom.emplace(
        rt.global().getPropertyAsObject(rt, "Array").getPropertyAsFunction(
            rt, "from"));
  }

  // Register a container in the identity map. Ids are assigned in encounter
  // order, matching the decoder's `decoded` vector.
  void remember(const Value& v) {
    seenSet->callWithThis(
        rt, *seenMap, v, Value(static_cast<double>(seenCount++)));
  }

  void byte(uint8_t b) { msg.data.push_back(b); }
  void varuint(uint32_t v) {
    while (v >= 0x80) {
      msg.data.push_back(static_cast<uint8_t>(v) | 0x80);
      v >>= 7;
    }
    msg.data.push_back(static_cast<uint8_t>(v));
  }
  void raw(const uint8_t* p, size_t n) { msg.data.insert(msg.data.end(), p, p + n); }
  void str(const std::string& s) {
    varuint(static_cast<uint32_t>(s.size()));
    raw(reinterpret_cast<const uint8_t*>(s.data()), s.size());
  }
  uint32_t addBlob(const uint8_t* p, size_t n) {
    msg.blobs.push_back(std::make_shared<std::vector<uint8_t>>(p, p + n));
    return static_cast<uint32_t>(msg.blobs.size() - 1);
  }
};

void encodeValue(Encoder& e, const Value& v);

void encodeObject(Encoder& e, const Value& v, const Object& obj) {
  Runtime& rt = e.rt;
  if (obj.isFunction(rt)) {
    throw DataCloneError("Could not clone value: a function cannot be cloned.");
  }
  e.ensureHelpers();
  {
    // Only arrays/objects are ever registered, so a hit is always a container.
    Value found = e.seenGet->callWithThis(rt, *e.seenMap, v);
    if (found.isNumber()) {
      e.byte(TAG_REF);
      e.varuint(static_cast<uint32_t>(found.getNumber()));
      return;
    }
  }

  // An object a provider took from the transfer list, wherever it sits (a Map, a
  // Set, a class instance).
  if (e.transfers && !e.transfers->claimed.empty()) {
    if (auto index = e.transfers->findClaimed(rt, obj)) {
      e.remember(v);
      e.byte(TAG_TRANSFERABLE);
      e.str(e.msg.transferables[*index].provider->name);
      e.varuint(*index);
      return;
    }
  }

  // A SharedBuffer is already shared memory — copying its bytes into the message
  // would be pure waste, and would break the primitive's whole point by handing
  // the receiver a private copy. Send the name; the other side reopens the same
  // allocation through the process-global registry.
  {
    Value marker = obj.getProperty(rt, "__rnworkersSharedBufferName");
    if (marker.isString()) {
      e.byte(TAG_SHAREDBUFFER);
      e.str(marker.getString(rt).utf8(rt));
      double byteLength = 0;
      Value len = obj.getProperty(rt, "byteLength");
      if (len.isNumber()) byteLength = len.getNumber();
      e.varuint(static_cast<uint32_t>(byteLength));
      return;
    }
  }

  if (obj.isArrayBuffer(rt)) {
    // Structured-cloning a detached buffer is a DataCloneError per spec, and this
    // is where use-after-transfer realistically surfaces.
    if (isMarkedTransferred(rt, obj)) {
      throw DataCloneError(
          "Could not clone value: the ArrayBuffer has been transferred.");
    }
    // Listed for transfer AND reachable: hand over the backing store instead of
    // copying the bytes.
    if (e.transfers) {
      if (auto index = e.transfers->find(rt, obj)) {
        e.byte(TAG_TRANSFER);
        e.varuint(*index);
        return;
      }
    }
    ArrayBuffer ab = obj.getArrayBuffer(rt);
    e.byte(TAG_ARRAYBUFFER);
    e.varuint(e.addBlob(ab.data(rt), ab.size(rt)));
    return;
  }

  // Arrays before the isView JS call: arrays are common and never views.
  if (obj.isArray(rt)) {
    e.remember(v); // id = encounter order; registered before children
    Array arr = obj.getArray(rt);
    size_t n = arr.size(rt);
    e.byte(TAG_ARRAY);
    e.varuint(static_cast<uint32_t>(n));
    for (size_t i = 0; i < n; ++i) {
      encodeValue(e, arr.getValueAtIndex(rt, i));
    }
    return;
  }

  if (e.isViewFn->call(rt, Value(rt, v)).getBool()) {
    std::string ctorName = obj.getPropertyAsObject(rt, "constructor")
                               .getProperty(rt, "name")
                               .asString(rt)
                               .utf8(rt);
    size_t byteOffset =
        static_cast<size_t>(obj.getProperty(rt, "byteOffset").asNumber());
    size_t byteLength =
        static_cast<size_t>(obj.getProperty(rt, "byteLength").asNumber());
    Object bufferObj = obj.getPropertyAsObject(rt, "buffer");

    // `postMessage(view, [view.buffer])` is THE canonical web idiom, and the
    // transfer table was only consulted for a bare ArrayBuffer — so this copied
    // the bytes while still marking the caller's buffer detached. Look the
    // buffer up here too and rebuild the view over the transferred store.
    if (e.transfers) {
      if (auto index = e.transfers->find(rt, bufferObj)) {
        e.byte(TAG_TYPEDARRAY_TRANSFER);
        e.str(ctorName);
        e.varuint(*index);
        e.varuint(static_cast<uint32_t>(byteOffset));
        e.varuint(static_cast<uint32_t>(byteLength));
        return;
      }
    }

    ArrayBuffer ab = bufferObj.getArrayBuffer(rt);
    e.byte(TAG_TYPEDARRAY);
    e.str(ctorName);
    e.varuint(e.addBlob(ab.data(rt) + byteOffset, byteLength));
    return;
  }

  // Map / Set: registered BEFORE their contents so a collection containing
  // itself round-trips instead of recursing forever.
  if (obj.instanceOf(rt, *e.mapCtor)) {
    e.remember(v);
    Array entries =
        e.arrayFrom->call(rt, v).getObject(rt).getArray(rt); // [[k, v], ...]
    size_t n = entries.size(rt);
    e.byte(TAG_MAP);
    e.varuint(static_cast<uint32_t>(n));
    for (size_t i = 0; i < n; ++i) {
      Array pair = entries.getValueAtIndex(rt, i).getObject(rt).getArray(rt);
      encodeValue(e, pair.getValueAtIndex(rt, 0));
      encodeValue(e, pair.getValueAtIndex(rt, 1));
    }
    return;
  }

  if (obj.instanceOf(rt, *e.setCtor)) {
    e.remember(v);
    Array values = e.arrayFrom->call(rt, v).getObject(rt).getArray(rt);
    size_t n = values.size(rt);
    e.byte(TAG_SET);
    e.varuint(static_cast<uint32_t>(n));
    for (size_t i = 0; i < n; ++i) {
      encodeValue(e, values.getValueAtIndex(rt, i));
    }
    return;
  }

  // Error: the spec clones name/message/stack (and only those). Subclasses
  // arrive as their nearest built-in — a custom class cannot be reconstructed
  // in a runtime that has never seen its definition.
  if (obj.instanceOf(rt, *e.errorCtor)) {
    e.remember(v);
    auto strProp = [&](const char* key) -> std::string {
      Value pv = obj.getProperty(rt, key);
      return pv.isString() ? pv.getString(rt).utf8(rt) : std::string();
    };
    e.byte(TAG_ERROR);
    e.str(strProp("name"));
    e.str(strProp("message"));
    e.str(strProp("stack"));
    return;
  }

  if (obj.instanceOf(rt, *e.regexpCtor)) {
    e.remember(v);
    auto strProp = [&](const char* key) -> std::string {
      Value pv = obj.getProperty(rt, key);
      return pv.isString() ? pv.getString(rt).utf8(rt) : std::string();
    };
    e.byte(TAG_REGEXP);
    e.str(strProp("source"));
    e.str(strProp("flags"));
    return;
  }

  if (obj.instanceOf(rt, *e.dateCtor)) {
    double t = obj.getPropertyAsFunction(rt, "getTime")
                   .callWithThis(rt, obj)
                   .asNumber();
    e.byte(TAG_DATE);
    uint8_t buf[8];
    std::memcpy(buf, &t, 8);
    e.raw(buf, 8);
    return;
  }

  // Serializable types of other libraries are copied wherever they appear.
  // Only native objects are offered: every native type is a HostObject or carries
  // NativeState, and asking about each plain object would cost a call per object.
  const bool native =
      !e.cloners.empty() && (obj.isHostObject(rt) || obj.hasNativeState(rt));
  for (const RNTransferable* provider : native ? e.cloners : std::vector<const RNTransferable*>()) {
    RNTransferablePayload payload = transferableClone(provider)(rt, obj);
    if (!payload) continue;
    e.msg.transferables.push_back({provider, std::move(payload)});
    e.remember(v);
    e.byte(TAG_TRANSFERABLE);
    e.str(provider->name);
    e.varuint(static_cast<uint32_t>(e.msg.transferables.size() - 1));
    return;
  }

  // A native object nobody claimed cannot be cloned: its state is not in its
  // properties, so a copy of them would look right and be wrong. The one
  // exception is this library's own lazy SharedStore node, which IS plain data.
  if (obj.isHostObject(rt) && !isSharedStoreNode(rt, obj)) {
    throw DataCloneError(
        isSharedValueHandle(rt, obj)
            ? "Could not clone value: a SharedValue handle cannot be cloned; "
              "send its name and open it with new SharedValue(name)."
            : "Could not clone value: a native host object cannot be cloned; "
              "its library has to register it as a transferable.");
  }

  e.remember(v);
  Array names = obj.getPropertyNames(rt);
  size_t n = names.size(rt);
  e.byte(TAG_OBJECT);
  e.varuint(static_cast<uint32_t>(n));
  for (size_t i = 0; i < n; ++i) {
    // Keep the jsi::String: the property lookup uses it directly instead of
    // round-tripping through utf8 -> char* -> a new interned name.
    String nameStr = names.getValueAtIndex(rt, i).asString(rt);
    e.str(nameStr.utf8(rt));
    encodeValue(e, obj.getProperty(rt, nameStr));
  }
}

void encodeValue(Encoder& e, const Value& v) {
  Runtime& rt = e.rt;
  if (v.isUndefined()) {
    e.byte(TAG_UNDEFINED);
  } else if (v.isNull()) {
    e.byte(TAG_NULL);
  } else if (v.isBool()) {
    e.byte(v.getBool() ? TAG_TRUE : TAG_FALSE);
  } else if (v.isNumber()) {
    double d = v.getNumber();
    // Compact path for integers that are not -0.
    if (d >= -2147483648.0 && d <= 2147483647.0 &&
        d == static_cast<double>(static_cast<int32_t>(d)) &&
        !(d == 0.0 && std::signbit(d))) {
      e.byte(TAG_INT32);
      int32_t i = static_cast<int32_t>(d);
      uint8_t buf[4];
      std::memcpy(buf, &i, 4);
      e.raw(buf, 4);
    } else {
      e.byte(TAG_DOUBLE);
      uint8_t buf[8];
      std::memcpy(buf, &d, 8);
      e.raw(buf, 8);
    }
  } else if (v.isString()) {
    e.byte(TAG_STRING);
    e.str(v.getString(rt).utf8(rt));
  } else if (v.isSymbol()) {
    throw DataCloneError("Could not clone value: a symbol cannot be cloned.");
  } else if (v.isBigInt()) {
    // Carried as its decimal string: jsi has no portable accessor for the full
    // magnitude, and BigInt(str) round-trips exactly at any size.
    Value asString =
        rt.global().getPropertyAsFunction(rt, "String").call(rt, Value(rt, v));
    e.byte(TAG_BIGINT);
    e.str(asString.getString(rt).utf8(rt));
  } else if (v.isObject()) {
    Object obj = v.getObject(rt);
    encodeObject(e, v, obj);
  } else {
    e.byte(TAG_UNDEFINED);
  }
}

// ---- decoder ----

struct Decoder {
  Runtime& rt;
  const Message& msg;
  size_t off = 0;
  std::vector<Value> decoded; // arrays/objects in creation order (for refs)
  // Objects rebuilt from Message::transferables, so each payload is turned into
  // an object once however often the data refers to it.
  std::vector<std::optional<Value>> revived;

  Decoder(Runtime& r, const Message& m)
      : rt(r), msg(m), revived(m.transferables.size()) {}

  Value revive(uint32_t index) {
    if (index >= msg.transferables.size()) {
      throw DataCloneError("bad transferable index");
    }
    if (revived[index]) return Value(rt, *revived[index]);
    const auto& entry = msg.transferables[index];
    if (entry.provider == nullptr || entry.provider->deserialize == nullptr) {
      throw DataCloneError("transferable type cannot be received");
    }
    Value value = entry.provider->deserialize(rt, entry.payload);
    revived[index].emplace(rt, value);
    return value;
  }

  uint8_t byte() {
    if (off >= msg.data.size()) throw DataCloneError("message truncated");
    return msg.data[off++];
  }
  uint32_t varuint() {
    uint32_t result = 0;
    // Bounded: a uint32 needs at most 5 varint bytes; more is a malformed
    // message (and an unbounded shift would be UB).
    for (int shift = 0; shift <= 28; shift += 7) {
      uint8_t b = byte();
      result |= static_cast<uint32_t>(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
    }
    throw DataCloneError("message truncated");
  }
  // Bounds-checked view into the wire bytes (overflow-safe: off <= size).
  const uint8_t* bytes(size_t n) {
    if (n > msg.data.size() - off) throw DataCloneError("message truncated");
    const uint8_t* p = msg.data.data() + off;
    off += n;
    return p;
  }
  void raw(void* dst, size_t n) { std::memcpy(dst, bytes(n), n); }
  std::string str() {
    uint32_t n = varuint();
    return std::string(reinterpret_cast<const char*>(bytes(n)), n);
  }
  std::shared_ptr<std::vector<uint8_t>> blob(uint32_t idx) {
    if (idx >= msg.blobs.size()) throw DataCloneError("bad blob index");
    return msg.blobs[idx];
  }
};

Value decodeValue(Decoder& d) {
  Runtime& rt = d.rt;
  uint8_t tag = d.byte();
  switch (tag) {
    case TAG_UNDEFINED:
      return Value::undefined();
    case TAG_NULL:
      return Value::null();
    case TAG_FALSE:
      return Value(false);
    case TAG_TRUE:
      return Value(true);
    case TAG_INT32: {
      int32_t i;
      d.raw(&i, 4);
      return Value(static_cast<double>(i));
    }
    case TAG_DOUBLE: {
      double x;
      d.raw(&x, 8);
      return Value(x);
    }
    case TAG_STRING: {
      // Build the jsi string straight from the wire bytes — no std::string.
      uint32_t n = d.varuint();
      return Value(String::createFromUtf8(rt, d.bytes(n), n));
    }
    case TAG_DATE: {
      double t;
      d.raw(&t, 8);
      return rt.global()
          .getPropertyAsFunction(rt, "Date")
          .callAsConstructor(rt, Value(t));
    }
    case TAG_ARRAYBUFFER: {
      auto buf = std::make_shared<VecMutableBuffer>(d.blob(d.varuint()));
      return Value(ArrayBuffer(rt, buf));
    }
    case TAG_TYPEDARRAY: {
      std::string ctorName = d.str();
      auto buf = std::make_shared<VecMutableBuffer>(d.blob(d.varuint()));
      ArrayBuffer ab(rt, buf);
      return rt.global()
          .getPropertyAsFunction(rt, ctorName.c_str())
          .callAsConstructor(rt, std::move(ab));
    }
    case TAG_MAP: {
      uint32_t n = d.varuint();
      // Constructed empty and registered BEFORE its entries, so a self-
      // referencing Map resolves through the back-reference table.
      Value v = rt.global().getPropertyAsFunction(rt, "Map").callAsConstructor(rt);
      d.decoded.emplace_back(Value(rt, v));
      Object map = v.getObject(rt);
      Function set = map.getPropertyAsFunction(rt, "set");
      for (uint32_t i = 0; i < n; ++i) {
        Value key = decodeValue(d);
        Value val = decodeValue(d);
        set.callWithThis(rt, map, std::move(key), std::move(val));
      }
      return v;
    }
    case TAG_SET: {
      uint32_t n = d.varuint();
      Value v = rt.global().getPropertyAsFunction(rt, "Set").callAsConstructor(rt);
      d.decoded.emplace_back(Value(rt, v));
      Object set = v.getObject(rt);
      Function add = set.getPropertyAsFunction(rt, "add");
      for (uint32_t i = 0; i < n; ++i) {
        add.callWithThis(rt, set, decodeValue(d));
      }
      return v;
    }
    case TAG_ERROR: {
      std::string name = d.str();
      std::string message = d.str();
      std::string stack = d.str();
      // Rebuild as the matching built-in where one exists (TypeError, RangeError,
      // …), else a plain Error carrying the original name.
      Value ctorVal = rt.global().getProperty(rt, name.c_str());
      Function ctor =
          (ctorVal.isObject() && ctorVal.asObject(rt).isFunction(rt))
          ? ctorVal.asObject(rt).asFunction(rt)
          : rt.global().getPropertyAsFunction(rt, "Error");
      Value v = ctor.callAsConstructor(
          rt, String::createFromUtf8(rt, message));
      d.decoded.emplace_back(Value(rt, v));
      Object err = v.getObject(rt);
      err.setProperty(rt, "name", String::createFromUtf8(rt, name));
      // The sender's stack is more useful than the one just synthesized here.
      if (!stack.empty()) {
        err.setProperty(rt, "stack", String::createFromUtf8(rt, stack));
      }
      return v;
    }
    case TAG_REGEXP: {
      std::string source = d.str();
      std::string flags = d.str();
      Value v = rt.global()
                    .getPropertyAsFunction(rt, "RegExp")
                    .callAsConstructor(
                        rt,
                        String::createFromUtf8(rt, source),
                        String::createFromUtf8(rt, flags));
      d.decoded.emplace_back(Value(rt, v));
      return v;
    }
    case TAG_BIGINT: {
      std::string digits = d.str();
      return rt.global().getPropertyAsFunction(rt, "BigInt").call(
          rt, String::createFromUtf8(rt, digits));
    }
    case TAG_TYPEDARRAY_TRANSFER: {
      std::string ctorName = d.str();
      uint32_t idx = d.varuint();
      uint32_t byteOffset = d.varuint();
      uint32_t byteLength = d.varuint();
      if (idx >= d.msg.transfers.size()) throw DataCloneError("bad transfer index");
      ArrayBuffer ab(rt, d.msg.transfers[idx]);
      Function ctor = rt.global().getPropertyAsFunction(rt, ctorName.c_str());
      // Element count, not byte count: the view's constructor takes a length in
      // elements, which BYTES_PER_ELEMENT on the constructor gives us without
      // hard-coding a table of the typed-array widths.
      double bytesPerElement =
          ctor.getProperty(rt, "BYTES_PER_ELEMENT").isNumber()
          ? ctor.getProperty(rt, "BYTES_PER_ELEMENT").getNumber()
          : 1;
      if (bytesPerElement <= 0) bytesPerElement = 1;
      return ctor.callAsConstructor(
          rt,
          std::move(ab),
          Value(static_cast<double>(byteOffset)),
          Value(static_cast<double>(byteLength) / bytesPerElement));
    }
    case TAG_TRANSFER: {
      uint32_t idx = d.varuint();
      if (idx >= d.msg.transfers.size()) throw DataCloneError("bad transfer index");
      // The sender's own memory, wrapped in an ArrayBuffer belonging to THIS
      // runtime. No copy — both sides now view one allocation.
      return Value(ArrayBuffer(rt, d.msg.transfers[idx]));
    }
    case TAG_SHAREDBUFFER: {
      std::string name = d.str();
      uint32_t byteLength = d.varuint();
      // Rebuild a real SharedBuffer where the constructor exists (worker prelude
      // and, on the host, the class installed by src/SharedBuffer.native.ts), so
      // the receiver gets the same API it would have constructing it itself —
      // including withLock. Both paths open the SAME memory.
      Value ctor = rt.global().getProperty(rt, "SharedBuffer");
      if (ctor.isObject() && ctor.asObject(rt).isFunction(rt)) {
        return ctor.asObject(rt).asFunction(rt).callAsConstructor(
            rt,
            String::createFromUtf8(rt, name),
            Value(static_cast<double>(byteLength)));
      }
      // No constructor in this runtime: hand back the shared memory itself
      // rather than failing the whole message.
      Value opener = rt.global().getProperty(rt, "__rnworkersOpenSharedBuffer");
      if (opener.isObject() && opener.asObject(rt).isFunction(rt)) {
        return opener.asObject(rt).asFunction(rt).call(
            rt,
            String::createFromUtf8(rt, name),
            Value(static_cast<double>(byteLength)));
      }
      throw DataCloneError("SharedBuffer is not available in this runtime");
    }
    case TAG_TRANSFERABLE: {
      std::string name = d.str();
      uint32_t index = d.varuint();
      if (index >= d.msg.transferables.size() ||
          d.msg.transferables[index].provider == nullptr ||
          name != d.msg.transferables[index].provider->name) {
        throw DataCloneError("bad transferable");
      }
      Value v = d.revive(index);
      d.decoded.emplace_back(Value(rt, v));
      return v;
    }
    case TAG_REF: {
      uint32_t id = d.varuint();
      if (id >= d.decoded.size()) throw DataCloneError("bad ref");
      return Value(rt, d.decoded[id]);
    }
    case TAG_ARRAY: {
      uint32_t n = d.varuint();
      Value v{Array(rt, n)};
      d.decoded.emplace_back(Value(rt, v));
      Array arr = v.getObject(rt).getArray(rt);
      for (uint32_t i = 0; i < n; ++i) {
        arr.setValueAtIndex(rt, i, decodeValue(d));
      }
      return v;
    }
    case TAG_OBJECT: {
      uint32_t n = d.varuint();
      Value v{Object(rt)};
      d.decoded.emplace_back(Value(rt, v));
      Object obj = v.getObject(rt);
      for (uint32_t i = 0; i < n; ++i) {
        // Sequenced explicitly: the key bytes must be consumed before the value
        // decode advances the cursor (argument evaluation order is unspecified).
        uint32_t kn = d.varuint();
        String key = String::createFromUtf8(rt, d.bytes(kn), kn);
        Value val = decodeValue(d);
        obj.setProperty(rt, key, std::move(val));
      }
      return v;
    }
    default:
      throw DataCloneError("unknown message tag");
  }
}

// ---- JSON projection (native bridge; no runtime) ----

void jsonEscape(const std::string& s, std::string& out) {
  out.push_back('"');
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char b[8];
          std::snprintf(b, sizeof(b), "\\u%04x", c);
          out += b;
        } else {
          out.push_back(c);
        }
    }
  }
  out.push_back('"');
}

struct JsonReader {
  const Message& msg;
  size_t off = 0;
  uint8_t byte() { return off < msg.data.size() ? msg.data[off++] : TAG_NULL; }
  uint32_t varuint() {
    uint32_t r = 0;
    // Bounded like Decoder::varuint; this reader is tolerant, so just stop.
    for (int s = 0; s <= 28; s += 7) {
      uint8_t b = byte();
      r |= static_cast<uint32_t>(b & 0x7f) << s;
      if (!(b & 0x80)) break;
    }
    return r;
  }
  std::string str() {
    uint32_t n = varuint();
    size_t avail = msg.data.size() - off;
    size_t take = n < avail ? n : avail;
    std::string out(reinterpret_cast<const char*>(msg.data.data() + off), take);
    off += take;
    return out;
  }
  template <typename T>
  T read() {
    T v{};
    if (off + sizeof(T) <= msg.data.size()) {
      std::memcpy(&v, msg.data.data() + off, sizeof(T));
      off += sizeof(T);
    }
    return v;
  }
};

void writeJson(JsonReader& r, std::string& out) {
  uint8_t tag = r.byte();
  switch (tag) {
    case TAG_UNDEFINED:
    case TAG_NULL:
    case TAG_REF:
    case TAG_ARRAYBUFFER:
    case TAG_TYPEDARRAY:
    case TAG_TRANSFER:
    case TAG_SHAREDBUFFER:
    case TAG_TYPEDARRAY_TRANSFER:
    case TAG_TRANSFERABLE:
      // Binary has no JSON form, but every payload must still be CONSUMED here:
      // this reader walks the same byte stream as the decoder, so skipping a
      // field would mis-parse everything after it.
      if (tag == TAG_REF || tag == TAG_ARRAYBUFFER || tag == TAG_TRANSFER) {
        r.varuint();
      }
      if (tag == TAG_TYPEDARRAY) { r.str(); r.varuint(); }
      if (tag == TAG_SHAREDBUFFER) { r.str(); r.varuint(); }
      if (tag == TAG_TRANSFERABLE) { r.str(); r.varuint(); }
      if (tag == TAG_TYPEDARRAY_TRANSFER) {
        r.str();
        r.varuint();
        r.varuint();
        r.varuint();
      }
      out += "null";
      break;
    case TAG_FALSE: out += "false"; break;
    case TAG_TRUE: out += "true"; break;
    case TAG_INT32: {
      int32_t i = r.read<int32_t>();
      out += std::to_string(i);
      break;
    }
    case TAG_DOUBLE:
    case TAG_DATE: {
      double x = r.read<double>();
      if (std::isfinite(x)) {
        char b[32];
        std::snprintf(b, sizeof(b), "%.17g", x);
        out += b;
      } else {
        out += "null";
      }
      break;
    }
    case TAG_STRING:
      jsonEscape(r.str(), out);
      break;
    case TAG_BIGINT:
      // JSON has no bigint; emit the digits as a string (JSON.stringify throws
      // on a real bigint, so a string is the closest honest form).
      out.push_back('"');
      out += r.str();
      out.push_back('"');
      break;
    case TAG_REGEXP:
      r.str();
      r.str();
      out += "null";
      break;
    case TAG_ERROR: {
      std::string name = r.str();
      std::string message = r.str();
      r.str(); // stack
      // Both MUST be escaped: an Error carrying a quote or backslash (
      // `new Error('bad "input"')`) would otherwise emit JSON the native
      // consumer cannot parse.
      out += "{\"name\":\"";
      jsonEscape(name, out);
      out += "\",\"message\":\"";
      jsonEscape(message, out);
      out += "\"}";
      break;
    }
    case TAG_SET: {
      uint32_t n = r.varuint();
      out.push_back('[');
      for (uint32_t i = 0; i < n; ++i) {
        if (i) out.push_back(',');
        writeJson(r, out);
      }
      out.push_back(']');
      break;
    }
    case TAG_MAP: {
      uint32_t n = r.varuint();
      // Entry pairs, mirroring Array.from(map).
      out.push_back('[');
      for (uint32_t i = 0; i < n; ++i) {
        if (i) out.push_back(',');
        out.push_back('[');
        writeJson(r, out);
        out.push_back(',');
        writeJson(r, out);
        out.push_back(']');
      }
      out.push_back(']');
      break;
    }
    case TAG_ARRAY: {
      uint32_t n = r.varuint();
      out.push_back('[');
      for (uint32_t i = 0; i < n; ++i) {
        if (i) out.push_back(',');
        writeJson(r, out);
      }
      out.push_back(']');
      break;
    }
    case TAG_OBJECT: {
      uint32_t n = r.varuint();
      out.push_back('{');
      for (uint32_t i = 0; i < n; ++i) {
        if (i) out.push_back(',');
        jsonEscape(r.str(), out);
        out.push_back(':');
        writeJson(r, out);
      }
      out.push_back('}');
      break;
    }
    default:
      out += "null";
  }
}

} // namespace

JSError makeDataCloneError(Runtime& rt, const DataCloneError& error) {
  JSError out(rt, error.what());
  try {
    out.value().getObject(rt).setProperty(rt, "name", "DataCloneError");
  } catch (...) {
  }
  return out;
}

const char* const kTransferableIdProp = "__rnworkersBufferId";

bool supportsZeroCopyTransfer() {
  return kCanTransfer;
}

double registerTransferableStore(std::shared_ptr<MutableBuffer> store) {
  static double nextId = 1;
  std::lock_guard<std::mutex> lock(storeMutex());
  auto& r = storeRegistry();
  // Opportunistic sweep: buffers are large, and a long-lived app minting many
  // would otherwise accumulate dead entries.
  if (r.size() > 64) {
    for (auto it = r.begin(); it != r.end();) {
      it = it->second.expired() ? r.erase(it) : std::next(it);
    }
  }
  double id = nextId++;
  r[id] = std::move(store);
  return id;
}

// A non-ArrayBuffer in the transfer list: the first provider that takes it makes
// its payload. Nothing here changes the object (that is `commit`, once the whole
// message has encoded).
static void claimTransferable(
    Runtime& rt,
    const Object& obj,
    TransferTable& table,
    Message& msg) {
  const auto providers = transferableProviders();
  for (const RNTransferable* p : providers) {
    auto detached = transferableIsDetached(p);
    if (detached && detached(rt, obj)) {
      throw DataCloneError(
          "Failed to execute 'postMessage': an object in the transfer list has "
          "already been transferred or closed.");
    }
  }
  for (const auto& seen : table.claimed) {
    if (Object::strictEquals(rt, seen.object.getObject(rt), obj)) {
      throw DataCloneError(
          "Failed to execute 'postMessage': an object appears twice in the "
          "transfer list.");
    }
  }
  for (const RNTransferable* p : providers) {
    auto transfer = transferableTransfer(p);
    if (!transfer) continue;
    RNTransferablePayload payload = transfer(rt, obj);
    if (!payload) continue;
    msg.transferables.push_back({p, std::move(payload)});
    auto index = static_cast<uint32_t>(msg.transferables.size() - 1);
    msg.transferred.push_back(index);
    table.claimed.push_back({Value(rt, obj), p, index});
    return;
  }
  throw DataCloneError(
      "Failed to execute 'postMessage': the transfer list contains a value "
      "that is not a transferable object.");
}

// Builds the transfer table: for each ArrayBuffer in the list, take its backing
// store. Entries we cannot take are simply left out, so they encode as ordinary
// (copied) buffers — a transfer list must never make a message fail.
static TransferTable buildTransferTable(
    Runtime& rt,
    const Value& transferList,
    Message& msg) {
  TransferTable table;
  if (transferList.isUndefined() || transferList.isNull()) return table;
  if (!transferList.isObject()) return table;
  Object listObj = transferList.getObject(rt);
  if (!listObj.isArray(rt)) return table;
  Array list = listObj.getArray(rt);
  size_t n = list.size(rt);

  for (size_t i = 0; i < n; ++i) {
    Value item = list.getValueAtIndex(rt, i);
    // Spec: a non-transferable entry is a DataCloneError. Besides ArrayBuffer,
    // only what a provider (cpp/public/rn_transferable.h) takes can be moved.
    if (!item.isObject()) {
      throw DataCloneError(
          "Failed to execute 'postMessage': the transfer list contains a value "
          "that is not a transferable object.");
    }
    if (!item.getObject(rt).isArrayBuffer(rt)) {
      claimTransferable(rt, item.getObject(rt), table, msg);
      continue;
    }
    Object obj = item.getObject(rt);
    if (isMarkedTransferred(rt, obj)) {
      throw DataCloneError(
          "Failed to execute 'postMessage': an ArrayBuffer in the transfer list "
          "has already been transferred.");
    }
    // Spec: the same object twice in one transfer list is a DataCloneError.
    for (const auto& seen : table.accepted) {
      if (Object::strictEquals(rt, seen.getObject(rt), obj)) {
        throw DataCloneError(
            "Failed to execute 'postMessage': an ArrayBuffer appears twice in "
            "the transfer list.");
      }
    }

    auto store = tryTakeBackingStore(rt, obj, obj.getArrayBuffer(rt));
    if (store) {
      // Zero-copy: the receiver wraps this very allocation.
      msg.transfers.push_back(std::move(store));
      table.entries.emplace_back(
          Value(rt, obj), static_cast<uint32_t>(msg.transfers.size() - 1));
    }
    // No store (an engine-internal ArrayBuffer — Hermes only shares `external()`
    // ones): it still encodes, by copy. The caller asked to transfer, so it is
    // still marked below; ownership semantics stay the same either way.
    table.accepted.emplace_back(rt, obj);
  }
  return table;
}

Message encode(Runtime& rt, const Value& value, const Value& transferList) {
  refreshTransferables(rt);
  Encoder e(rt);
  TransferTable table = buildTransferTable(rt, transferList, e.msg);
  e.transfers = &table;
  encodeValue(e, value);
  // Encoding succeeded, so the handover is real: detach the sources now. Doing it
  // earlier would make the encoder reject the very buffers being transferred (they
  // are normally part of the message body too), and would strand the caller's
  // buffers as detached if encoding threw.
  table.markAllTransferred(rt);
  return std::move(e.msg);
}

Message encode(Runtime& rt, const Value& value) {
  refreshTransferables(rt);
  Encoder e(rt);
  encodeValue(e, value);
  return std::move(e.msg);
}

jsi::Array transferredArray(Runtime& rt, const std::vector<Value>& values) {
  Array out(rt, values.size());
  for (size_t i = 0; i < values.size(); i++) {
    out.setValueAtIndex(rt, i, Value(rt, values[i]));
  }
  return out;
}

Value decode(Runtime& rt, const Message& message) {
  return decode(rt, message, nullptr);
}

Value decode(
    Runtime& rt,
    const Message& message,
    std::vector<Value>* transferred) {
  Decoder d(rt, message);
  // What came from the transfer list is rebuilt first and in its order, whether
  // or not the data refers to it. `transferred` gets what was rebuilt even when
  // the rest fails, so the caller can dispose of it.
  auto report = [&] {
    if (!transferred) return;
    for (uint32_t index : message.transferred) {
      if (d.revived[index]) transferred->push_back(Value(rt, *d.revived[index]));
    }
  };
  try {
    for (uint32_t index : message.transferred) d.revive(index);
  } catch (...) {
    report();
    throw;
  }
  report();
  return decodeValue(d);
}

std::string messageToJson(const Message& message) {
  JsonReader r{message};
  std::string out;
  writeJson(r, out);
  return out;
}

} // namespace facebook::react::workers
