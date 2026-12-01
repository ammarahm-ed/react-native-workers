cmake_minimum_required(VERSION 3.4.1)
project(ReactNativeWorkers)

set (CMAKE_VERBOSE_MAKEFILE ON)

# We create a second Hermes runtime via hermes::makeHermesRuntime, so we need the
# hermes-engine prefab (which ships <hermes/hermes.h> + the runtime). The prefab
# module was renamed across RN versions: `libhermes` on RN <= 0.81, `hermesvm` on
# RN >= 0.82. Link whichever target this RN exposes.
find_package(hermes-engine REQUIRED CONFIG)
if(TARGET hermes-engine::hermesvm)
  set(RNWORKERS_HERMES_TARGET hermes-engine::hermesvm)
else()
  set(RNWORKERS_HERMES_TARGET hermes-engine::libhermes)
endif()
# fbjni bridges each worker runtime to the app's Java TurboModules
# (WorkerTurboModulesAndroid.cpp): building the worker-bound CallInvoker /
# RuntimeExecutor holders and calling the Kotlin WorkerTurboModules bridge.
find_package(fbjni REQUIRED CONFIG)

add_library(
    ammarahmed-react-native-workers    STATIC
    ../cpp/ReactNativeWorkersImpl.cpp
    ../cpp/core/MessageCodec.cpp
    ../cpp/core/InjectedScript.cpp
    ../cpp/core/TransferableRegistry.cpp
    ../cpp/core/SharedBuffer.cpp
    ../cpp/core/SharedStore.cpp
    ../cpp/core/SharedValue.cpp
    ../cpp/core/Worker.cpp
    ../cpp/runtime/HermesWorkerHost.cpp
    ../cpp/runtime/HostThreadWaker.cpp
    ../cpp/runtime/HostThreadWakerAndroid.cpp
    ../cpp/runtime/MainThreadScheduler.cpp
    ../cpp/runtime/MainThreadSchedulerAndroid.cpp
    ../cpp/runtime/ThreadTarget.cpp
    ../cpp/runtime/UiWorkerHost.cpp
    ../cpp/runtime/WorkerJsLock.cpp
    ../cpp/runtime/WorkerAssetReader.cpp
    ../cpp/runtime/WorkerAssetReaderAndroid.cpp
    ../cpp/runtime/WorkerInspector.cpp
    ../cpp/runtime/WorkerNativeQueueAndroid.cpp
    ../cpp/runtime/WorkerThreadScope.cpp
    ../cpp/bindings/WorkerBlobCollector.cpp
    ../cpp/bindings/WorkerExpoModules.cpp
    ../cpp/bindings/WorkerExpoModulesAndroid.cpp
    ../cpp/bindings/WorkerGlobalScope.cpp
    ../cpp/bindings/WorkerPorts.cpp
    ../cpp/bindings/WorkerThreads.cpp
    ../cpp/bindings/WorkerTurboModules.cpp
    ../cpp/bindings/WorkerTurboModulesAndroid.cpp
    ../cpp/api/NativeWorkers.cpp
)

set_target_properties(
    ammarahmed-react-native-workers PROPERTIES
    CXX_STANDARD 20
    CXX_STANDARD_REQUIRED ON
    CXX_EXTENSIONS OFF
)

# Release builds compile the injected scripts (cpp/prelude/) to Hermes bytecode
# with the app's own hermesc; the header lands in the build directory. The app's
# root is the folder whose node_modules holds this package (or the package itself,
# in this repo's workspace). Debug builds, and builds without node, run them from
# source.
get_filename_component(_rnw_package "${CMAKE_CURRENT_LIST_DIR}/.." REALPATH)
string(FIND "${_rnw_package}" "/node_modules/" _rnw_modules REVERSE)
if(_rnw_modules GREATER -1)
  string(SUBSTRING "${_rnw_package}" 0 ${_rnw_modules} _rnw_project)
else()
  set(_rnw_project "${_rnw_package}")
endif()
include(../cpp/prelude/PreludeBytecode.cmake)
rnworkers_prelude_bytecode(_rnw_prelude_dir
  PLATFORM android
  PROJECT_ROOT "${_rnw_project}"
  REACT_NATIVE_PATH "${REACT_ANDROID_DIR}/..")

target_include_directories(
    ammarahmed-react-native-workers    PUBLIC
    ../cpp
)
target_include_directories(
    ammarahmed-react-native-workers    PRIVATE
    ${_rnw_prelude_dir}
)

# Worker runtimes register as debuggable CDP targets (cpp/runtime/WorkerInspector.cpp).
# Hermes only ships hermes::cdp::* in a debugger-enabled build, so that code is
# compiled in for debug builds only — same gate React Native puts on its own CDP
# code, and the same one ReactNativeWorkers.podspec applies on iOS. In release
# the file compiles to a stub returning nullptr, which callers already treat as
# "no inspector", so a release app never references symbols that may not exist.
if(CMAKE_BUILD_TYPE STREQUAL "Debug")
  target_compile_definitions(
      ammarahmed-react-native-workers    PRIVATE
      HERMES_ENABLE_DEBUGGER=1
  )
endif()

# RN JNI hybrid headers (CallInvokerHolder / NativeMethodCallInvokerHolder /
# JRuntimeExecutor) and the header-only RuntimeExecutor live in the react-native
# source tree, not in the prefab. REACT_ANDROID_DIR / REACT_COMMON_DIR are set by
# ReactNative-application.cmake, which add_subdirectory()'s this file.
target_include_directories(
    ammarahmed-react-native-workers    PRIVATE
    ${REACT_ANDROID_DIR}/src/main/jni
    ${REACT_COMMON_DIR}/runtimeexecutor
)

target_link_libraries(
    ammarahmed-react-native-workers    jsi
    reactnative
    react_codegen_ReactNativeWorkersSpec
    ${RNWORKERS_HERMES_TARGET}
    fbjni::fbjni
    log
    # ALooper_* (android/looper.h), used by HostThreadWakerAndroid.cpp to wake the
    # host JS thread through its native looper instead of the Java MessageQueue.
    android
)
