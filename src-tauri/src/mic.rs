//! The microphone's permission (macOS), for the sidecar's `systemPreferences.getMediaAccessStatus('microphone')`. The
//! recorder itself (meetingd) asks for the mic under its own identity; this reports and asks for the app's.

use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};

pub fn status() -> &'static str {
    let Some(media) = (unsafe { AVMediaTypeAudio }) else { return "unknown" };
    match unsafe { AVCaptureDevice::authorizationStatusForMediaType(media) } {
        AVAuthorizationStatus::NotDetermined => "not-determined",
        AVAuthorizationStatus::Restricted => "restricted",
        AVAuthorizationStatus::Denied => "denied",
        AVAuthorizationStatus::Authorized => "granted",
        _ => "unknown",
    }
}

/// Shows the system's question once; true when the answer is yes.
pub async fn request() -> bool {
    let Some(media) = (unsafe { AVMediaTypeAudio }) else { return false };
    let rx = {
        // the block is gone before the await: it is not Send, the receiver is
        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let tx = std::sync::Mutex::new(Some(tx));
        let block = RcBlock::new(move |granted: Bool| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(granted.as_bool());
            }
        });
        unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(media, &block) };
        rx
    };
    rx.await.unwrap_or(false)
}
