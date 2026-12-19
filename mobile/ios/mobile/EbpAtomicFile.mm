#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>
#include <errno.h>
#include <unistd.h>

@interface EbpAtomicFile : NSObject <RCTBridgeModule>
@end

@implementation EbpAtomicFile
RCT_EXPORT_MODULE();

+ (BOOL)requiresMainQueueSetup { return NO; }

RCT_REMAP_METHOD(write,
                 writePath:(NSString *)path
                 content:(NSString *)content
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject)
{
  [self commit:path content:content createNew:NO resolver:resolve rejecter:reject];
}

RCT_REMAP_METHOD(writeNew,
                 writeNewPath:(NSString *)path
                 content:(NSString *)content
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject)
{
  [self commit:path content:content createNew:YES resolver:resolve rejecter:reject];
}

- (void)commit:(NSString *)path
       content:(NSString *)content
     createNew:(BOOL)createNew
      resolver:(RCTPromiseResolveBlock)resolve
      rejecter:(RCTPromiseRejectBlock)reject
{
  NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
  NSString *target = path.stringByStandardizingPath.stringByResolvingSymlinksInPath;
  if (![target hasPrefix:[documents.stringByResolvingSymlinksInPath stringByAppendingString:@"/"]]) {
    reject(@"atomic_write_failed", @"Storage path must be inside app documents", nil);
    return;
  }
  NSError *error = nil;
  NSData *data = [content dataUsingEncoding:NSUTF8StringEncoding];
  // For creation, stage the complete data in a sibling and publish via link(2).
  NSString *destination = createNew
    ? [target stringByAppendingFormat:@".%@.tmp", NSUUID.UUID.UUIDString]
    : target;
  if (!data || ![data writeToFile:destination options:NSDataWritingAtomic error:&error]) {
    if (createNew) unlink(destination.fileSystemRepresentation);
    reject(@"atomic_write_failed", @"Could not save identity atomically", error);
    return;
  }
  if (createNew) {
    int result = link(destination.fileSystemRepresentation, target.fileSystemRepresentation);
    int linkError = errno;
    unlink(destination.fileSystemRepresentation);
    if (result != 0) {
      NSError *failure = [NSError errorWithDomain:NSPOSIXErrorDomain code:linkError userInfo:nil];
      reject(linkError == EEXIST ? @"identity_exists" : @"atomic_write_failed",
             linkError == EEXIST ? @"Identity already exists" : @"Could not save identity atomically",
             failure);
      return;
    }
  }
  resolve(nil);
}
@end
