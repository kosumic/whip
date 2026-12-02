# Building Whip

[Back to the main README](README.md)

Build, publish, and validate Whip from source. Run commands from the repository root unless instructed otherwise.

## Contents

- [Development](#development)
  - [EAS builds](#eas-builds)
  - [App Store publishing](#app-store-publishing)
  - [App versions and release tags](#app-versions-and-release-tags)
  - [Google Play publishing](#google-play-publishing)
  - [Generated terminal assets](#generated-terminal-assets)
  - [Validation](#validation)

## Development

Whip uses Expo SDK 58 with custom Android and iOS native builds. It cannot run in Expo Go because the shared Rust SSH transport, platform credential stores, and terminal renderer use native modules.

On NixOS, the included development shell provides Node.js 24, JDK 17, and the required Android SDK and NDK versions. Start Metro in one terminal, in offline mode with Whip's explicit development-client scheme and a LAN bind so the USB-reversed IPv4 endpoint works:

```bash
nix develop
npm ci
npm start -- --scheme whip --host lan --offline
```

Then connect an ARM64 device and build only its architecture from a second development shell:

```bash
nix develop
adb reverse tcp:8081 tcp:8081
ORG_GRADLE_PROJECT_reactNativeArchitectures=arm64-v8a npm run android -- --no-bundler
```

If the development client does not open the project automatically, launch the USB-forwarded localhost URL with Whip's scheme:

```bash
adb shell am start -W \
  -a android.intent.action.VIEW \
  -d 'whip://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081'
```

On other systems, install Node.js 24.3 or newer in the Node 24 LTS line, JDK 17, Android SDK Platform 37, Build Tools 37.0.0, NDK 27.1.12297006, and CMake 3.22.1, then use the same `npm` and `adb` commands with `ANDROID_HOME` set. Android compiles against SDK 37 and targets SDK 36.

See [DEBUG.md](DEBUG.md) for the complete emulator and physical-device loop.

Mermaid diagrams in chat, file previews, and Markdown render locally with bundled
Pele in WebViews. Existing Mermaid syntax works offline. Remote code previews and
editing use bundled CodeMirror 6 with language detection, completion, folding,
search and replace, multiple selections, undo/redo, and keyboard shortcuts.
The editor includes One Dark syntax colors, frosted controls, and pinch-to-zoom
text with independent zoom controls.

On macOS, the Nix shell supplies Node.js, CocoaPods, and the pinned Rust target while Xcode supplies the Apple build toolchain:

```bash
nix develop
npm ci
cd ios
bundle exec pod install
```

Open `ios/HerdR.xcworkspace` in Xcode for a signed device build. `scripts/install-ios-device.sh` provides a guided local build and in-place install, while CI invokes `scripts/build-ios-app.sh --unsigned` for reproducible thin-ARM64 compile validation.

The device install script reuses JavaScript dependencies, CocoaPods, and the Rust
framework when their inputs and generated files are unchanged. TypeScript UI
edits only require bundling JavaScript and an incremental Xcode build. Cargo still
checks Rust dependencies on every normal install, and native interface or
dependency changes automatically refresh the affected steps. Local installs
default to the GitHub distribution channel. `--skip-deps` bypasses these checks
entirely, so use it only when the native bridge is already current.

#### Swift Package Manager for Whip's native modules

Whip's SSH bridge, terminal input, and terminal assets can also be consumed by
a React Native SwiftPM app. On macOS, after `npm ci`, prepare their build
inputs before resolving packages in Xcode:

```bash
nix develop -c bash scripts/build-ios-uniffi.sh --swiftpm
```

This generates the terminal HTML and fonts, refreshes the UniFFI bindings, and
packages the Rust library for arm64 iOS devices and simulators. Rerun it after
changing the Rust code or terminal assets. React Native and Expo autolinking
supply the React codegen and Expo headers used by the manifests. The Whip app
workspace and release CI currently use CocoaPods.

### EAS builds

After authenticating and initializing the Expo project:

```bash
npx eas-cli build --profile development --platform android
npx eas-cli build --profile preview --platform android
npx eas-cli build --profile ios-simulator --platform ios
```

The `development` profile creates an Expo development client, `preview` creates an installable Android APK, and `ios-simulator` creates an unsigned iOS simulator build.

### App Store publishing

The manually triggered **EAS iOS Build and Submit** GitHub Actions workflow builds
the production iOS app, uploads that exact build to App Store Connect, waits for
Apple to process it, and submits it for App Review with automatic release after
approval. Failed builds, uploads, or review submissions fail CI.

Configure `EXPO_TOKEN` and `APP_STORE_CONNECT_API_KEY_JSON` as GitHub repository
or `google-play` environment secrets. Fastlane uses the JSON API key to validate
App Store access before building and submit the release after upload. EAS Submit
also needs an App Store Connect API key stored with the Expo project; configure
it with `npx eas-cli credentials --platform ios` if needed.
`submit.production.ios.ascAppId` in `eas.json` selects Whip's existing Apple app.

Before running the workflow, set the package version and increment the iOS build
number, then update `fastlane/metadata/ios/en-US/release_notes.txt` and
`promotional_text.txt`. Fastlane selects the exact version and build, uploads
that metadata, and verifies the review submission and automatic release setting.
Apple's review must finish before the app becomes publicly available.

```bash
gh workflow run eas-ios.yml
```

To upload an already completed EAS build without rebuilding:

```bash
nix develop -c npx eas-cli submit --platform ios --profile production --id BUILD_ID --wait
```

This standalone EAS Submit command uploads the build only; it does not run the
workflow's Fastlane review-submission step.

### App versions and release tags

The root `package.json` `version` is the only marketing version source. Use
`MAJOR.MINOR.PATCH` (without a `v` prefix or prerelease suffix) for both mobile
stores. Expo reads it in `app.config.js`, Android Gradle reads it for `versionName`,
and Xcode's **Prepare app Info.plist** phase reads it for
`CFBundleShortVersionString`. Xcode writes its intermediate plist under DerivedData;
no version file is generated or committed in the source tree. Do not add a version
to `app.json`, the iOS plist template, or Xcode's `MARKETING_VERSION` settings.
Keep EAS's existing local version source and manual build-number management.
Because the iOS plist is prepared during compilation, EAS CLI may report that it
cannot read versions before the build; the compiled app carries the package
version, and the macOS CI build verifies it from the finished app.

For example, to bump `2.7.1` to `2.7.2`:

```bash
nix develop -c npm version 2.7.2 --no-git-tag-version
nix develop -c npm run check:app-version
nix develop -c android/gradlew -p android :app:checkAppVersion -PreactNativeArchitectures=arm64-v8a
```

Commit `package.json` and `package-lock.json`. Android `versionCode` and iOS
`CURRENT_PROJECT_VERSION` remain separate build identifiers; increment them as
required for store uploads.

The **Build Android APK** workflow accepts `v2.7.2` or `2.7.2` only when the
package version is exactly `2.7.2`. It rejects mismatches before compiling and
checks the finished APK with `apkanalyzer` before uploading or updating a release.
The Play workflow checks the finished AAB with pinned, checksum-verified
`bundletool`, and validates the tag too when dispatched against a tag.

Normal CI checks Expo/iOS configuration, evaluates all Android variant versions,
and verifies the built Android and iOS artifacts. To inspect a local APK:

```bash
nix develop -c bash scripts/verify-android-version.sh android/app/build/outputs/apk/release/app-release.apk
```

Existing mislabeled releases remain unchanged. Choose the next intended release
version, bump the package, and rebuild; changing a GitHub tag alone cannot change
an already installed binary's version.

### Google Play publishing

The manually triggered `Publish Android app bundle` GitHub Actions workflow builds a signed ARM64 `.aab` and uploads it through EAS Submit using the `production` profile. It submits a production release for review with a full rollout and requires no profile selection.

The `production` profile sets `releaseStatus` to `completed` and `changesNotSentForReview` to `false`. Google's review still applies. After approval, the release publishes automatically unless managed publishing is enabled in Play Console, in which case you must publish the approved changes there.

Before the first run, create a Google Play service account with Play Console access and an Expo access token, then configure these GitHub repository or `google-play` environment secrets:

- `ANDROID_UPLOAD_KEYSTORE_BASE64`: the base64-encoded Play upload keystore
- `ANDROID_UPLOAD_KEYSTORE_PASSWORD`
- `ANDROID_UPLOAD_KEY_ALIAS`
- `ANDROID_UPLOAD_KEY_PASSWORD`
- `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`: the complete service-account JSON document
- `EXPO_TOKEN`
- `WHIP_REVENUECAT_ANDROID_PUBLIC_SDK_KEY`: the Google Play RevenueCat public SDK key (`goog_…`), required by the store billing check

Set `GOOGLE_SERVICES_JSON` to the Firebase Android client configuration if remote
push notifications are needed. This is separate from the Play service-account
JSON; without it, the build keeps local notification support only.

For example:

```bash
base64 -w 0 /path/to/upload-keystore.jks | gh secret set ANDROID_UPLOAD_KEYSTORE_BASE64
gh secret set ANDROID_UPLOAD_KEYSTORE_PASSWORD
gh secret set ANDROID_UPLOAD_KEY_ALIAS
gh secret set ANDROID_UPLOAD_KEY_PASSWORD
gh secret set GOOGLE_PLAY_SERVICE_ACCOUNT_JSON < /path/to/google-play-service-account.json
gh secret set EXPO_TOKEN
gh secret set WHIP_REVENUECAT_ANDROID_PUBLIC_SDK_KEY
```

Increment `versionCode` in `android/app/build.gradle` for every Play upload, commit the release, and submit to production for review and a full rollout with:

```bash
gh workflow run publish-play.yml
```

### Generated terminal assets

The contents of `android/app/src/main/assets/` and
`modules/whip-terminal-assets/ios/TerminalAssets/` are generated and ignored by
Git. Edit `scripts/sync-terminal-assets.ts`, its imported helpers, or the
canonical fonts and manifest in `assets/terminal-fonts/` instead.

`npm ci` regenerates these files through `postinstall`. Direct Gradle builds
also regenerate them from declared inputs and outputs. On iOS, `pod install`
generates files before CocoaPods discovers resources, and the resource bundle
build phase refreshes them before packaging. Run `pod install` after updating
the Podfile or adding/removing generated resource names.

To regenerate manually, including before tests after deleting generated assets:

```sh
nix develop -c node scripts/sync-terminal-assets.ts
nix develop -c node scripts/sync-terminal-assets.ts --check
```

The check verifies both rendered HTML and copied dependencies, fonts, and
licenses without changing files.

### Validation

Run the primary JavaScript and Rust validation sets before opening a pull request:

```bash
nix develop -c npm run doctor
nix develop -c npm run check:scripts
nix develop -c npm run check:terminal-callback-cleanup
nix develop -c npx tsc --noEmit
nix develop -c npm run worker:check
nix develop -c npm run lint
nix develop -c npm test -- --runInBand
nix develop -c npm run bundle:ios
nix develop -c npm run check:license-notices

nix develop -c cargo fmt --manifest-path packages/react-native-whip-ssh/rust/Cargo.toml --check
nix develop -c cargo clippy --manifest-path packages/react-native-whip-ssh/rust/Cargo.toml --locked --all-targets -- -D warnings
nix develop -c cargo test --manifest-path packages/react-native-whip-ssh/rust/Cargo.toml --locked
```

CI additionally runs the live OpenSSH integration test, RustSec audit, ARM64 Android lint/build, unsigned thin-ARM64 iOS compile, and XCFramework validation. To reproduce the native compile checks locally, use `nix develop -c android/gradlew -p android app:lintRelease app:assembleDebug -PreactNativeArchitectures=arm64-v8a --no-daemon` on Android or `nix develop -c scripts/build-ios-app.sh --unsigned` on macOS after installing pods.

The native core is maintained in
[`packages/react-native-whip-ssh`](packages/react-native-whip-ssh). Both mobile
platforms link the same Rust/Russh library and expose the same WhipSsh
TurboModule; there is no legacy or second SSH native fallback.

