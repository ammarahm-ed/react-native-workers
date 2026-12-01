#import <Foundation/Foundation.h>

extern "C" void rn_fake_transferables_init();

@interface FakeTransferablesLoader : NSObject
@end

@implementation FakeTransferablesLoader

+ (void)load {
  // Registers the module in React Native's global C++ module map, so every
  // runtime, the app's and any worker created later, can resolve it by name.
  rn_fake_transferables_init();
}

@end
