//! Notifications through UNUserNotificationCenter (macOS). The older NSUserNotification API that mac-notification-sys
//! uses is ignored by current macOS: the sound played, the banner never showed. This one needs the app bundle (a bare
//! dev binary crashes in it), asks for permission once, shows banners while the app is in front too, and reports clicks.

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_foundation::{NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions,
    UNNotificationRequest, UNNotificationResponse, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use serde_json::json;
use tauri::{AppHandle, Manager};

/// Running from Those guys.app, where UNUserNotificationCenter works (not `bun run dev`'s target/debug binary).
pub fn bundled() -> bool {
    std::env::current_exe().is_ok_and(|p| p.to_string_lossy().contains(".app/Contents/MacOS/"))
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "TGNotificationDelegate"]
    #[ivars = AppHandle]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        /// The app is in front (Send a test): show it anyway, as Electron's did.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(&self, _center: &UNUserNotificationCenter, _n: &UNNotification, done: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List | UNNotificationPresentationOptions::Sound,));
        }

        /// A click: the request's identifier is the sidecar's id, told back so it brings the right thing up.
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(&self, _center: &UNUserNotificationCenter, response: &UNNotificationResponse, done: &block2::DynBlock<dyn Fn()>) {
            let id = response.notification().request().identifier().to_string().parse::<u64>().unwrap_or(0);
            let app = self.ivars().clone();
            tauri::async_runtime::spawn(async move {
                if let Some(state) = app.try_state::<crate::Shared>() {
                    state.sidecar.notify("notify.click", json!({ "id": id })).await;
                }
            });
            done.call(());
        }
    }
);

/// At launch: the delegate (kept for the app's life, the center holds it weakly) and the permission question, asked once.
pub fn init(app: &AppHandle) {
    let delegate: Retained<Delegate> = {
        let this = Delegate::alloc().set_ivars(app.clone());
        unsafe { msg_send![super(this), init] }
    };
    let center = UNUserNotificationCenter::currentNotificationCenter();
    center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    std::mem::forget(delegate);
    let answer = RcBlock::new(|granted: Bool, error: *mut NSError| {
        if !granted.as_bool() {
            let why = unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string()).unwrap_or_else(|| "turned off in System Settings".into());
            eprintln!("those-guys: notifications not allowed: {why}");
        }
    });
    center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound | UNAuthorizationOptions::Badge, &answer);
}

pub fn show(id: u64, title: &str, body: &str, silent: bool) {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(title));
    content.setBody(&NSString::from_str(body));
    if !silent {
        content.setSound(Some(&UNNotificationSound::defaultSound()));
    }
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&id.to_string()), &content, None);
    let done = RcBlock::new(|error: *mut NSError| {
        if let Some(e) = unsafe { error.as_ref() } {
            eprintln!("those-guys: notification not shown: {}", e.localizedDescription());
        }
    });
    UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(&request, Some(&done));
}
