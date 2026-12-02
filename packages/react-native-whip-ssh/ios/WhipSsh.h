// Whip-owned adapter header, preserved by ubrn.config.yaml.
#ifdef __cplusplus
#import "react-native-whip-ssh.h"
#endif

#ifdef RCT_NEW_ARCH_ENABLED
#import <ReactCodegen/WhipSshSpec/WhipSshSpec.h>

@interface WhipSsh : NSObject <NativeWhipSshSpec>
#else
#import <React/RCTBridgeModule.h>

@interface WhipSsh : NSObject <RCTBridgeModule>
#endif

@end
