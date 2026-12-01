package com.faketransferables

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.soloader.SoLoader

/**
 * Registers nothing with React Native: the module is a C++ TurboModule that puts
 * itself in the global Cxx module map. This package exists to load the library,
 * whose JNI_OnLoad does that.
 */
class FakeTransferablesPackage : BaseReactPackage() {
  init {
    SoLoader.loadLibrary("faketransferables")
  }

  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? = null

  override fun getReactModuleInfoProvider() = ReactModuleInfoProvider { emptyMap() }
}
