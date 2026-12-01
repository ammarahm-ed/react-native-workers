#pragma once

#include <jsi/jsi.h>

#include <string>

namespace facebook::react::workers {

// Evaluates one of the scripts the library injects into runtimes ("prelude",
// "transfer-guard", "classify": cpp/prelude/, generated into InjectedSources.h).
//
// A release build has compiled each of them to Hermes bytecode with the app's own
// hermesc (scripts/prelude-bytecode.js, run by the native build into
// WorkerPreludeBytecode.h), and that is evaluated, so the runtime does not parse
// and compile the script every time. Everything else runs from source: a debug
// build (readable code in the debugger), a build with no bytecode, and a runtime
// that refuses the bytecode (another Hermes version or bytecode format). The
// refusal happens before anything runs, so falling back never runs a script twice.
//
// It is not cached across runtimes: Hermes does not allow a script prepared by one
// runtime to be evaluated by another (evaluatePreparedJavaScript is fatal), so do
// not add a cache of prepared scripts.
//
// RNWORKERS_TIMING=1 in the environment (or, on Android, the system property
// `debug.rnworkers.timing`) logs which form ran and how long it took, and each
// stage of a worker's startup, and RNWORKERS_BYTECODE=0 (or
// `debug.rnworkers.bytecode`) runs everything from source. Both are for
// measuring.
jsi::Value evaluateInjected(jsi::Runtime& rt, const char* name);

// True when timing is on.
bool startupTimingEnabled();

// Logs `what` as having taken `ms`, when timing is on.
void logStartupTiming(const char* what, double ms);

// Logs `text` as a warning, always (logcat, os_log, stderr).
void logNotice(const std::string& text);

} // namespace facebook::react::workers
