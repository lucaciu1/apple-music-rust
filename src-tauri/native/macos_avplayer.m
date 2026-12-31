#import <AVFoundation/AVFoundation.h>
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>
#include <math.h>
#include <stdint.h>
#include <string.h>

typedef int (*am_license_cb_t)(
    uint64_t play_seq,
    const char *key_uri,
    const uint8_t *spc_data,
    size_t spc_len,
    uint8_t **out_ckc_data,
    size_t *out_ckc_len,
    char *out_err,
    size_t out_err_cap
);

typedef void (*am_free_cb_t)(uint8_t *ptr, size_t len);

typedef struct {
    uint64_t play_seq;
    int32_t state;      // 0=none, 1=loading, 2=playing, 3=paused, 4=stopped, 5=ended, 6=seeking
    int32_t is_playing; // 0 or 1
    double time;
    double dur;
    char err[256];
} AmMacPlayerState;

@interface AMMacFairPlayPlayer : NSObject <AVContentKeySessionDelegate>
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) AVPlayerItem *currentItem;
@property (nonatomic, strong) AVURLAsset *currentAsset;
@property (nonatomic, strong) AVContentKeySession *keySession;
@property (nonatomic, strong) NSData *certData;
@property (nonatomic, strong) id endObserver;
@property (nonatomic, strong) id failObserver;
@property (nonatomic, strong) dispatch_queue_t playerQueue;
@property (nonatomic, strong) dispatch_queue_t keyQueue;
@property (nonatomic, assign) uint64_t activeSeq;
@property (nonatomic, assign) double durationHint;
@property (nonatomic, assign) BOOL ended;
@property (nonatomic, assign) BOOL pausedByUser;
@property (nonatomic, assign) BOOL stopped;
@property (nonatomic, assign) BOOL seeking;
@property (nonatomic, copy) NSString *lastError;
@property (nonatomic, assign) am_license_cb_t licenseCb;
@property (nonatomic, assign) am_free_cb_t freeCb;
@end

static AMMacFairPlayPlayer *g_macPlayer = nil;

@implementation AMMacFairPlayPlayer

- (instancetype)init {
    self = [super init];
    if (self) {
        _playerQueue = dispatch_queue_create("com.lucaciu.applemusic.avplayer.state", DISPATCH_QUEUE_SERIAL);
        _keyQueue = dispatch_queue_create("com.lucaciu.applemusic.avplayer.fps", DISPATCH_QUEUE_SERIAL);
        _stopped = YES;
    }
    return self;
}

- (void)detachObserversLocked {
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    if (self.endObserver) {
        [nc removeObserver:self.endObserver];
        self.endObserver = nil;
    }
    if (self.failObserver) {
        [nc removeObserver:self.failObserver];
        self.failObserver = nil;
    }
}

- (void)setErrorIfCurrent:(uint64_t)seq message:(NSString *)msg {
    dispatch_async(self.playerQueue, ^{
        if (self.activeSeq == seq && msg.length > 0 && self.lastError == nil) {
            self.lastError = msg;
        }
    });
}

- (void)handleKeyRequest:(AVContentKeyRequest *)keyRequest {
    __block uint64_t reqSeq = 0;
    __block NSData *cert = nil;
    __block am_license_cb_t licCb = NULL;
    __block am_free_cb_t freeCb = NULL;

    dispatch_sync(self.playerQueue, ^{
        reqSeq = self.activeSeq;
        cert = self.certData;
        licCb = self.licenseCb;
        freeCb = self.freeCb;
    });

    NSString *keyUri = nil;
    if ([keyRequest.identifier isKindOfClass:[NSString class]]) {
        keyUri = (NSString *)keyRequest.identifier;
    } else if ([keyRequest.identifier isKindOfClass:[NSURL class]]) {
        keyUri = [(NSURL *)keyRequest.identifier absoluteString];
    }

    if (keyUri.length == 0 || cert.length == 0 || licCb == NULL) {
        NSError *err = [NSError errorWithDomain:@"com.lucaciu.applemusic.fps"
                                           code:-1
                                       userInfo:@{NSLocalizedDescriptionKey: @"Missing FairPlay key URI or certificate"}];
        [self setErrorIfCurrent:reqSeq message:@"Missing FairPlay key URI or certificate"];
        [keyRequest processContentKeyResponseError:err];
        return;
    }

    NSData *contentIdData = [keyUri dataUsingEncoding:NSUTF8StringEncoding];
    if (contentIdData.length == 0) {
        NSError *err = [NSError errorWithDomain:@"com.lucaciu.applemusic.fps"
                                           code:-2
                                       userInfo:@{NSLocalizedDescriptionKey: @"Invalid FairPlay key URI encoding"}];
        [self setErrorIfCurrent:reqSeq message:@"Invalid FairPlay key URI encoding"];
        [keyRequest processContentKeyResponseError:err];
        return;
    }

    __weak typeof(self) weakSelf = self;
    [keyRequest makeStreamingContentKeyRequestDataForApp:cert
                                       contentIdentifier:contentIdData
                                                 options:nil
                                       completionHandler:^(NSData * _Nullable spcData, NSError * _Nullable spcErr) {
        AMMacFairPlayPlayer *strongSelf = weakSelf;
        if (!strongSelf) {
            return;
        }

        __block uint64_t currentSeq = 0;
        dispatch_sync(strongSelf.playerQueue, ^{
            currentSeq = strongSelf.activeSeq;
        });
        if (currentSeq != reqSeq) {
            NSError *cancelErr = [NSError errorWithDomain:@"com.lucaciu.applemusic.fps"
                                                     code:-999
                                                 userInfo:@{NSLocalizedDescriptionKey: @"Superseded track request"}];
            [keyRequest processContentKeyResponseError:cancelErr];
            return;
        }

        if (spcErr != nil || spcData.length == 0) {
            NSString *msg = spcErr ? spcErr.localizedDescription : @"Empty FairPlay SPC";
            [strongSelf setErrorIfCurrent:reqSeq message:msg];
            [keyRequest processContentKeyResponseError:spcErr ?: [NSError errorWithDomain:@"com.lucaciu.applemusic.fps"
                                                                                     code:-3
                                                                                 userInfo:@{NSLocalizedDescriptionKey: msg}]];
            return;
        }

        // Run Rust HTTP license acquisition off the main thread and off keyQueue.
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            uint8_t *ckcPtr = NULL;
            size_t ckcLen = 0;
            char errBuf[256];
            memset(errBuf, 0, sizeof(errBuf));

            int rc = licCb(
                reqSeq,
                [keyUri UTF8String],
                (const uint8_t *)spcData.bytes,
                (size_t)spcData.length,
                &ckcPtr,
                &ckcLen,
                errBuf,
                sizeof(errBuf)
            );

            __block uint64_t afterSeq = 0;
            dispatch_sync(strongSelf.playerQueue, ^{
                afterSeq = strongSelf.activeSeq;
            });

            if (afterSeq != reqSeq) {
                if (ckcPtr != NULL && freeCb != NULL) {
                    freeCb(ckcPtr, ckcLen);
                }
                NSError *cancelErr = [NSError errorWithDomain:@"com.lucaciu.applemusic.fps"
                                                         code:-999
                                                     userInfo:@{NSLocalizedDescriptionKey: @"Superseded track request"}];
                [keyRequest processContentKeyResponseError:cancelErr];
                return;
            }

            if (rc == 0 && ckcPtr != NULL && ckcLen > 0) {
                NSData *ckcData = [NSData dataWithBytes:ckcPtr length:ckcLen];
                if (freeCb != NULL) {
                    freeCb(ckcPtr, ckcLen);
                }
                AVContentKeyResponse *resp = [AVContentKeyResponse contentKeyResponseWithFairPlayStreamingKeyResponseData:ckcData];
                [keyRequest processContentKeyResponse:resp];
            } else {
                if (ckcPtr != NULL && freeCb != NULL) {
                    freeCb(ckcPtr, ckcLen);
                }
                NSString *parsed = errBuf[0] != '\0' ? [NSString stringWithUTF8String:errBuf] : nil;
                NSString *msg = parsed.length > 0 ? parsed : @"FairPlay license acquisition failed";
                [strongSelf setErrorIfCurrent:reqSeq message:msg];
                NSError *licErr = [NSError errorWithDomain:@"com.lucaciu.applemusic.fps"
                                                      code:-4
                                                  userInfo:@{NSLocalizedDescriptionKey: msg}];
                [keyRequest processContentKeyResponseError:licErr];
            }
        });
    }];
}

- (void)contentKeySession:(AVContentKeySession *)session didProvideContentKeyRequest:(AVContentKeyRequest *)keyRequest {
    (void)session;
    [self handleKeyRequest:keyRequest];
}

- (void)contentKeySession:(AVContentKeySession *)session didProvideRenewingContentKeyRequest:(AVContentKeyRequest *)keyRequest {
    (void)session;
    [self handleKeyRequest:keyRequest];
}

- (void)playWithSeq:(uint64_t)seq
                url:(NSString *)urlStr
               cert:(NSData *)certData
             volume:(double)volume
       durationHint:(double)durationHint {
    dispatch_async(self.playerQueue, ^{
        [self detachObserversLocked];
        if (self.keySession && self.currentAsset) {
            [self.keySession removeContentKeyRecipient:self.currentAsset];
        }

        self.activeSeq = seq;
        self.durationHint = durationHint > 0.0 ? durationHint : 0.0;
        self.ended = NO;
        self.pausedByUser = NO;
        self.stopped = NO;
        self.seeking = NO;
        self.lastError = nil;
        self.certData = certData;

        NSURL *url = [NSURL URLWithString:urlStr];
        if (!url) {
            self.lastError = @"Invalid playback stream URL";
            self.stopped = YES;
            return;
        }

        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:nil];
        self.currentAsset = asset;

        if (certData.length > 0) {
            AVContentKeySession *session = [AVContentKeySession contentKeySessionWithKeySystem:AVContentKeySystemFairPlayStreaming];
            [session setDelegate:self queue:self.keyQueue];
            [session addContentKeyRecipient:asset];
            self.keySession = session;
        } else {
            self.keySession = nil;
        }

        AVPlayerItem *item = [AVPlayerItem playerItemWithAsset:asset];
        self.currentItem = item;

        __weak typeof(self) weakSelf = self;
        NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
        self.endObserver = [nc addObserverForName:AVPlayerItemDidPlayToEndTimeNotification
                                           object:item
                                            queue:nil
                                       usingBlock:^(NSNotification * _Nonnull note) {
            (void)note;
            AMMacFairPlayPlayer *strongSelf = weakSelf;
            if (!strongSelf) return;
            dispatch_async(strongSelf.playerQueue, ^{
                if (strongSelf.activeSeq == seq) {
                    strongSelf.ended = YES;
                    strongSelf.pausedByUser = NO;
                }
            });
        }];

        self.failObserver = [nc addObserverForName:AVPlayerItemFailedToPlayToEndTimeNotification
                                            object:item
                                             queue:nil
                                        usingBlock:^(NSNotification * _Nonnull note) {
            AMMacFairPlayPlayer *strongSelf = weakSelf;
            if (!strongSelf) return;
            NSError *err = note.userInfo[AVPlayerItemFailedToPlayToEndTimeErrorKey];
            NSString *msg = err ? err.localizedDescription : @"AVPlayerItem failed to play to end";
            dispatch_async(strongSelf.playerQueue, ^{
                if (strongSelf.activeSeq == seq && strongSelf.lastError == nil) {
                    strongSelf.lastError = msg;
                }
            });
        }];

        if (!self.player) {
            self.player = [AVPlayer playerWithPlayerItem:item];
            self.player.automaticallyWaitsToMinimizeStalling = YES;
        } else {
            [self.player replaceCurrentItemWithPlayerItem:item];
        }

        double clampedVol = volume < 0.0 ? 0.0 : (volume > 1.0 ? 1.0 : volume);
        self.player.volume = (float)clampedVol;
        [self.player play];
    });
}

- (void)controlAction:(NSString *)action value:(double)value {
    dispatch_async(self.playerQueue, ^{
        if ([action isEqualToString:@"play"]) {
            if (self.player && self.currentItem) {
                self.pausedByUser = NO;
                self.ended = NO;
                self.stopped = NO;
                [self.player play];
            }
        } else if ([action isEqualToString:@"pause"]) {
            if (self.player) {
                self.pausedByUser = YES;
                [self.player pause];
            }
        } else if ([action isEqualToString:@"stop"]) {
            self.activeSeq += 1;
            self.stopped = YES;
            self.pausedByUser = NO;
            self.ended = NO;
            self.seeking = NO;
            self.lastError = nil;
            [self detachObserversLocked];
            if (self.keySession && self.currentAsset) {
                [self.keySession removeContentKeyRecipient:self.currentAsset];
            }
            self.keySession = nil;
            self.currentAsset = nil;
            self.currentItem = nil;
            if (self.player) {
                [self.player pause];
                [self.player replaceCurrentItemWithPlayerItem:nil];
            }
        } else if ([action isEqualToString:@"seek"]) {
            if (self.player && self.currentItem) {
                double target = value < 0.0 ? 0.0 : value;
                uint64_t seekSeq = self.activeSeq;
                self.seeking = YES;
                self.ended = NO;
                CMTime cm = CMTimeMakeWithSeconds(target, 1000);
                __weak typeof(self) weakSelf = self;
                [self.player seekToTime:cm
                        toleranceBefore:kCMTimeZero
                         toleranceAfter:kCMTimeZero
                      completionHandler:^(BOOL finished) {
                    (void)finished;
                    AMMacFairPlayPlayer *strongSelf = weakSelf;
                    if (!strongSelf) return;
                    dispatch_async(strongSelf.playerQueue, ^{
                        if (strongSelf.activeSeq == seekSeq) {
                            strongSelf.seeking = NO;
                        }
                    });
                }];
            }
        } else if ([action isEqualToString:@"volume"]) {
            if (self.player) {
                double clampedVol = value < 0.0 ? 0.0 : (value > 1.0 ? 1.0 : value);
                self.player.volume = (float)clampedVol;
            }
        }
    });
}

- (void)snapshotState:(AmMacPlayerState *)outState {
    memset(outState, 0, sizeof(AmMacPlayerState));
    dispatch_sync(self.playerQueue, ^{
        outState->play_seq = self.activeSeq;

        if (self.stopped || !self.player || !self.currentItem) {
            outState->state = 0;
            outState->is_playing = 0;
            outState->time = 0.0;
            outState->dur = 0.0;
            if (self.lastError.length > 0) {
                strlcpy(outState->err, [self.lastError UTF8String], sizeof(outState->err));
            }
            return;
        }

        double curSec = CMTimeGetSeconds([self.player currentTime]);
        if (isnan(curSec) || isinf(curSec) || curSec < 0.0) {
            curSec = 0.0;
        }

        double durSec = CMTimeGetSeconds(self.currentItem.duration);
        if (isnan(durSec) || isinf(durSec) || durSec <= 0.0) {
            durSec = self.durationHint;
        }

        outState->time = curSec;
        outState->dur = durSec;

        NSString *errStr = self.lastError;
        if (!errStr && self.currentItem.status == AVPlayerItemStatusFailed) {
            errStr = self.currentItem.error ? self.currentItem.error.localizedDescription : @"AVPlayerItem failed";
            self.lastError = errStr;
        }
        if (errStr.length > 0) {
            strlcpy(outState->err, [errStr UTF8String], sizeof(outState->err));
            outState->state = 0;
            outState->is_playing = 0;
            return;
        }

        if (self.ended) {
            outState->state = 5;
            outState->is_playing = 0;
        } else if (self.seeking) {
            outState->state = 6;
            outState->is_playing = self.pausedByUser ? 0 : 1;
        } else if (self.pausedByUser) {
            outState->state = 3;
            outState->is_playing = 0;
        } else if (self.player.timeControlStatus == AVPlayerTimeControlStatusPlaying ||
                   (self.player.rate > 0.0f && self.currentItem.status == AVPlayerItemStatusReadyToPlay)) {
            outState->state = 2;
            outState->is_playing = 1;
        } else {
            outState->state = 1;
            outState->is_playing = 1;
        }
    });
}

@end

static AMMacFairPlayPlayer *ensure_player(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        g_macPlayer = [[AMMacFairPlayPlayer alloc] init];
    });
    return g_macPlayer;
}

void am_mac_player_init(am_license_cb_t license_cb, am_free_cb_t free_cb) {
    AMMacFairPlayPlayer *p = ensure_player();
    dispatch_sync(p.playerQueue, ^{
        p.licenseCb = license_cb;
        p.freeCb = free_cb;
    });
}

void am_mac_player_play(
    uint64_t play_seq,
    const char *url_cstr,
    const uint8_t *cert_data,
    size_t cert_len,
    double volume,
    double duration_hint
) {
    AMMacFairPlayPlayer *p = ensure_player();
    NSString *urlStr = url_cstr ? [NSString stringWithUTF8String:url_cstr] : @"";
    NSData *cert = (cert_data != NULL && cert_len > 0)
        ? [NSData dataWithBytes:cert_data length:cert_len]
        : nil;
    [p playWithSeq:play_seq url:urlStr cert:cert volume:volume durationHint:duration_hint];
}

void am_mac_player_control(const char *action_cstr, double value) {
    AMMacFairPlayPlayer *p = ensure_player();
    NSString *action = action_cstr ? [NSString stringWithUTF8String:action_cstr] : @"";
    [p controlAction:action value:value];
}

void am_mac_player_get_state(AmMacPlayerState *out_state) {
    if (!out_state) return;
    AMMacFairPlayPlayer *p = ensure_player();
    [p snapshotState:out_state];
}
