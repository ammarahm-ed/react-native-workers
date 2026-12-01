#include <jni.h>

extern "C" void rn_fake_transferables_init();

// Runs when FakeTransferablesPackage loads the library.
extern "C" JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM*, void*) {
  rn_fake_transferables_init();
  return JNI_VERSION_1_6;
}
