// A worker's TurboModules on desktop: the modules react-native-gpui makes for
// the main runtime (the app's C++ modules, Rust modules and core's), made again
// for the worker's own CallInvoker, plus the C++ modules registered in
// ReactCommon's global map (which is how a nested worker finds this library).

#include "bindings/WorkerTurboModules.h"
#include "bindings/WorkerTurboModuleCompat.h"
#include "runtime/WorkerThreadScope.h"

#include "GpuiModules.h"

#include <ReactCommon/CxxTurboModuleUtils.h>
#include <ReactCommon/TurboModule.h>

#include <memory>
#include <mutex>
#include <unordered_map>

#if defined(__APPLE__)
extern "C" void* objc_autoreleasePoolPush(void);
extern "C" void objc_autoreleasePoolPop(void*);
#endif

namespace facebook::react::workers {

namespace {
// A worker's module for `name`: the C++ modules registered with ReactCommon
// (how a nested worker finds this library), and with `nativeModules` the app's
// own and core's. Each worker gets its own instances, so a request's events
// return on the worker's thread.
std::shared_ptr<TurboModule> createWorkerModule(
    const std::string& name,
    const std::shared_ptr<CallInvoker>& workerInvoker,
    bool nativeModules) {
  auto& cxxMap = globalExportedCxxTurboModuleMap();
  auto it = cxxMap.find(name);
  if (it != cxxMap.end()) {
    return it->second(workerInvoker);
  }
  // The platform's own modules are opt-in per worker, as on iOS and Android:
  // they cost memory and are not all safe off the main runtime.
  if (!nativeModules) {
    return nullptr;
  }
  // The app's C++ and Rust modules, then core's own and React Native's
  // (Networking, WebSocket, AppState, DeviceInfo, PlatformConstants), made for
  // this worker's invoker.
  return rngpui::createTurboModule(name, workerInvoker);
}
} // namespace

#if defined(__APPLE__)
// A worker runs on a raw thread with no run loop or ambient pool, so an object
// autoreleased on it would be freed only at thread exit, after the runtime it
// might refer to is gone. The worker body owns a pool instead.
void installAppleAutoreleasePoolHooks() {
  setWorkerAutoreleasePoolHooks(
      +[]() -> void* { return objc_autoreleasePoolPush(); },
      +[](void* token) { objc_autoreleasePoolPop(token); });
}
#endif

std::function<void(jsi::Runtime&)> installWorkerTurboModules(
    jsi::Runtime& rt,
    std::shared_ptr<CallInvoker> workerInvoker,
    bool nativeModules) {
  rt.global().setProperty(rt, "RN$Bridgeless", jsi::Value(true));

  // The binding asks for a module by name every time JS reads it and leaves
  // caching to the provider, as core's own does. A module built again on each
  // lookup would drop the one before it, and Networking cancels its requests
  // when it goes.
  auto cache = std::make_shared<
      std::unordered_map<std::string, std::shared_ptr<TurboModule>>>();
  auto cacheMutex = std::make_shared<std::mutex>();

  installWorkerTurboModuleBinding(
      rt,
      [workerInvoker, nativeModules, cache, cacheMutex](
          const std::string& name) -> std::shared_ptr<TurboModule> {
        if (isWorkerModuleDenied(name)) {
          return nullptr;
        }
        {
          std::lock_guard<std::mutex> lock(*cacheMutex);
          auto cached = cache->find(name);
          if (cached != cache->end()) {
            return cached->second;
          }
        }
        auto module = createWorkerModule(name, workerInvoker, nativeModules);
        if (module) {
          std::lock_guard<std::mutex> lock(*cacheMutex);
          cache->emplace(name, module);
        }
        return module;
      });
  return {};
}

} // namespace facebook::react::workers
