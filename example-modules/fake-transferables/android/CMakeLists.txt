cmake_minimum_required(VERSION 3.13)
project(FakeTransferables)

find_package(fbjni REQUIRED CONFIG)
find_package(ReactAndroid REQUIRED CONFIG)

# SHARED, and loaded explicitly by FakeTransferablesPackage: the module registers
# itself from JNI_OnLoad, and a static archive nothing references can be dropped.
add_library(
    faketransferables SHARED
    ../cpp/FakeTransferables.cpp
    src/main/cpp/FakeTransferablesAndroid.cpp
)

set_target_properties(
    faketransferables PROPERTIES
    CXX_STANDARD 20
    CXX_STANDARD_REQUIRED ON
    CXX_EXTENSIONS OFF
)

target_include_directories(faketransferables PRIVATE ../cpp)

target_link_libraries(
    faketransferables
    ReactAndroid::jsi
    ReactAndroid::reactnative
    fbjni::fbjni
    android
    log
)
