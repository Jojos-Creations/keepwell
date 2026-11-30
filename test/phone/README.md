# Real-phone test

Answers two questions before any phone-to-phone code is written: does keepwell's TypeScript run unchanged inside a
web view in a phone app, and how long does a sync pass take there.

```sh
node test/phone/build.mjs   # writes test/phone/dist/index.html, one self-contained page
```

The page models two phones, each a home host over files in memory, joined as partners. It reports, as JSON on the
page and to the embedding app (`webkit.messageHandlers.keepwellTest` on iPhone, `KeepwellTest.report` on Android):

- whether the page is a secure context and each encryption primitive keepwell calls is there (X25519, AES-GCM, HKDF,
  HMAC), plus Ed25519 and ECDSA P-256 signing, which a device signing key would use;
- the time to seal and open one file of 1 KB to 4 MB under the account key;
- the time to write 220 files (5.4 MB) through the sealed channel, to copy them to the second phone, to run a pass
  with nothing changed, and to run a pass after 20 files changed.

Nothing crosses a network: the two hosts talk through a fetch inside the page, so the numbers are the cost of
keepwell's own work on that phone, with Wi-Fi time left out.

## Running it in a phone app

Two small apps load the page in the platform's web view and save its report as `report.json` in the app's own
files, logging one line that starts `KEEPWELL-PHONE-TEST` when it is written. Build the page first.

- `ios/`: `xcodegen generate`, then build and run the `KeepwellPhoneTest` scheme. It loads the page from a file URL;
  launch with the argument `custom-scheme` to load it from the app's own `keepwell://` scheme instead.
- `android/`: with Gradle 9 and `ANDROID_HOME` set, `gradle :app:installDebug`, then start `com.jojoscreations.keepwell.phonetest/.MainActivity`. It loads
  the page from an https origin served out of the app's assets.

A simulator answers whether the encryption runs. Only a real phone gives timings worth keeping.

## What it measured

keepwell ran unchanged in the web view on both platforms, from a file URL and from the app's own scheme on iPhone and
from the assets origin on Android; every origin was a secure context.

| Where | First pass, 220 files (5.4 MB) | Pass with nothing changed | Pass after 20 changes | Seal one 4 MB file |
| --- | --- | --- | --- | --- |
| iPhone 11 (real), iOS 26.6 | 0.9 s | 12 ms | 31 ms | 16 ms |
| iPhone 17 Pro simulator, iOS 26.5 | 0.6 to 0.7 s | 6 to 9 ms | 16 to 22 ms | 6 to 21 ms |
| Android 16 emulator, WebView 133 | 2.0 s | 35 ms | 20 ms | 19 ms |

Ed25519 signing was missing in the Android web view (Chrome 133); ECDSA P-256 signing was there everywhere. No real
Android phone has run it yet.
