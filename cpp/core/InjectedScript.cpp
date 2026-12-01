#include "InjectedScript.h"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <stdexcept>
#include <string>

#include "../prelude/InjectedSources.h"

// Written into the build directory by scripts/prelude-bytecode.js. A build that
// does not run it has no such file, and runs every script from source.
#if defined(__has_include)
#if __has_include("WorkerPreludeBytecode.h")
#include "WorkerPreludeBytecode.h"
#define RNWORKERS_HAS_BYTECODE_HEADER 1
#endif
#endif

#ifdef __APPLE__
#include <os/log.h>
#endif
#ifdef __ANDROID__
#include <android/log.h>
#include <sys/system_properties.h>
#endif

namespace facebook::react::workers {

using namespace facebook::jsi;

namespace {

// A buffer over bytes that live as long as the program.
class StaticBuffer : public Buffer {
 public:
  StaticBuffer(const unsigned char* data, size_t size)
      : data_(data), size_(size) {}
  size_t size() const override {
    return size_;
  }
  const uint8_t* data() const override {
    return data_;
  }

 private:
  const unsigned char* data_;
  size_t size_;
};

} // namespace

void logNotice(const std::string& text) {
#ifdef __ANDROID__
  __android_log_print(ANDROID_LOG_WARN, "RNWorkers", "%s", text.c_str());
#else
  std::fprintf(stderr, "[RNWorkers] %s\n", text.c_str());
#ifdef __APPLE__
  os_log(OS_LOG_DEFAULT, "[RNWorkers] %{public}s", text.c_str());
#endif
#endif
}

namespace {

// "1"/"0" from the environment or, on Android, a system property; `otherwise`
// when neither is set.
bool setting(const char* env, const char* property, bool otherwise) {
  if (const char* value = std::getenv(env)) return value[0] == '1';
#ifdef __ANDROID__
  char value[PROP_VALUE_MAX];
  if (__system_property_get(property, value) > 0) return value[0] == '1';
#else
  (void)property;
#endif
  return otherwise;
}

#ifdef RNWORKERS_HAS_BYTECODE_HEADER
const InjectedBytecode* findBytecode(const char* name) {
  // RNWORKERS_BYTECODE=0 runs from source even when bytecode is built in, to
  // measure what it saves.
  static const bool allowed =
      setting("RNWORKERS_BYTECODE", "debug.rnworkers.bytecode", true);
  if (!allowed) return nullptr;
  for (int i = 0; i < kInjectedBytecodeCount; i++) {
    if (std::string(kInjectedBytecode[i].name) == name &&
        kInjectedBytecode[i].size > 0) {
      return &kInjectedBytecode[i];
    }
  }
  return nullptr;
}
#else
const InjectedBytecode* findBytecode(const char*) {
  return nullptr;
}
#endif

} // namespace

bool startupTimingEnabled() {
  static const bool enabled =
      setting("RNWORKERS_TIMING", "debug.rnworkers.timing", false);
  return enabled;
}

void logStartupTiming(const char* what, double ms) {
  if (!startupTimingEnabled()) return;
  logNotice(std::string("inject ") + what + " " + std::to_string(ms) + " ms");
}

Value evaluateInjected(Runtime& rt, const char* name) {
  const InjectedSource* source = findInjectedSource(name);
  if (!source) throw std::runtime_error(std::string("no injected script ") + name);
  auto start = std::chrono::steady_clock::now();
  auto took = [&](const char* form) {
    logStartupTiming(
        (std::string(name) + " " + form).c_str(),
        std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - start)
            .count());
  };

  // Set once a runtime has refused the bytecode: every runtime in the process is
  // the same Hermes, so the rest go straight to source.
  static std::atomic<bool> refused{false};
  const InjectedBytecode* bytecode = refused ? nullptr : findBytecode(name);
  if (bytecode) {
    try {
      // Hermes checks the bytecode (its version, its format) when it is
      // evaluated, not when it is prepared, and refuses it before running any
      // of it.
      Value result = rt.evaluatePreparedJavaScript(rt.prepareJavaScript(
          std::make_shared<StaticBuffer>(bytecode->data, bytecode->size),
          source->url));
      took("bytecode");
      return result;
    } catch (const JSError&) {
      // The script ran and threw: a bug in it, which the source would repeat.
      throw;
    } catch (const std::exception& error) {
      // Another Hermes version or bytecode format than the one that compiled
      // it. Nothing has run yet, so the source can.
      if (!refused.exchange(true)) {
        logNotice(
            std::string("the precompiled scripts were refused by this runtime, "
                        "so they run from source: ") +
            error.what());
      }
    }
  }

  Value result = rt.evaluateJavaScript(
      std::make_shared<const StringBuffer>(injectedSourceText(*source)),
      source->url);
  took("source");
  return result;
}

} // namespace facebook::react::workers
