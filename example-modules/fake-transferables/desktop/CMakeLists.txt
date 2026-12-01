# A third-party library's desktop build. It lists its own sources and its own init
# function, and says nothing about react-native-workers: the transferables it
# provides are found at runtime through globalThis.__rnTransferables.
get_filename_component(_fake_root "${CMAKE_CURRENT_LIST_DIR}/.." ABSOLUTE)

set_property(GLOBAL APPEND PROPERTY RN_GPUI_APP_CPP_SOURCES
  "${_fake_root}/cpp/FakeTransferables.cpp")
set_property(GLOBAL APPEND PROPERTY RN_GPUI_APP_CPP_INCLUDE_DIRS
  "${_fake_root}/cpp")
set_property(GLOBAL APPEND PROPERTY RN_GPUI_APP_CPP_INIT_FUNCTIONS
  rn_fake_transferables_init)
