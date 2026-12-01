# iOS README previews

The eleven gallery previews were refreshed on December 1, 2026 from Whip
2.7.1 (`c091d79df`) on `mini`'s iPhone 17 Pro simulator running iOS 26.5.
The arm64 GitHub-channel release app was installed in place, preserving saved
hosts, credentials, the waterfall background, glass mode, and Rancher appearance.
The simulator's original full-screen preferences were restored after capture.

These are app screenshots inside iPhone mockups, encoded as transparent
706×1466 WebP images. The frame comes from `@sneas/telephone`; its opening is
fitted to the capture's aspect ratio so the app remains proportional. The
raw screen is preserved, and the frame's synthetic status UI is removed.
Attribution and the MIT license are in [the parent notes](../README.md).

Terminal, Native Chat View, and the composer use full-screen terminal mode.
The composer contains an unsent follow-up, cleared after capture. The Phone Use
preview shows the Agent actions menu without changing the agent's access.
The file browser, Git diff, Markdown preview, and in-app browser show this
repository and its documentation.

The voice preview uses the production global call UI with a capture-only mock
conversation and speaking orb. Its JavaScript entry point supplies presentation
state without starting audio, submitting agent work, or saving mock call
history. The production app is restored after this capture.

## Source captures

All eleven images use direct, unframed 1206×2622 PNG screenshots from
`xcrun simctl io … screenshot`. Originals are retained outside version control
in `build/readme-2.7.1/screenshots/` under the persistent
`/Users/kosumi/repos/whip-ios-device` worktree on `mini`, and mirrored locally
in `.codex-readme-raw/2.7.1/`. Each PNG has the same base name as its WebP.

The voice fixture is `.codex-readme-voice-2.7.js` in that worktree. Its bundle is
in `build/readme-2.7.1/mock-call/`; the production simulator build is in
`build/readme-simulator/Build/Products/Release-iphonesimulator/HerdR.app`.
The browser preview uses a local README server at `http://127.0.0.1:8795`.

Regenerate the gallery from the saved PNGs:

```sh
mkdir -p build/readme-tmp
nix develop -c env TMPDIR="$PWD/build/readme-tmp" \
  npm run generate:readme-phone-mockups -- --ios .codex-readme-raw/2.7.1
```

Append a base name, such as `herd`, to regenerate one image. Always use unframed
captures so each screenshot receives only one device frame. The generator
preserves iOS source PNGs outside version control. Keeping temporary output on
the checkout's filesystem allows the generator to rename the finished images.

The unused `chat-details.webp` and `settings.webp` remain earlier 1.9.0 captures.
The [launch recordings](../../../launch-videos/source-assets/ios/current/README.md)
are separate footage and are not the source for this gallery.

## Capture new screens

Reuse the persistent worktree and preserve unrelated source changes. Build only
arm64 with `WHIP_DISTRIBUTION_CHANNEL=github`, an embedded production JavaScript
bundle, and Metro's `--max-workers 1` setting. Retain Rust targets, CocoaPods,
JavaScript dependencies, and Xcode build output between captures.

Keep the simulator's existing Keychain access group,
`52863FPC7A.io.github.kaminarios.whip`, in the entitlements passed to Xcode via
`CODE_SIGN_ENTITLEMENTS`. Use `CODE_SIGNING_ALLOWED=YES`,
`CODE_SIGN_IDENTITY=-`, and `DEVELOPMENT_TEAM=52863FPC7A` so Xcode embeds those
entitlements during linking.

Update the simulator app in place to retain its data:

```sh
xcrun simctl install 35AF86B7-DC94-48B9-8215-82C9DE8E08F7 /path/to/HerdR.app
```

Keep full-screen terminal mode enabled for Terminal, Chat View, and composer
captures. Disable full-screen app mode for the other screens, retaining the
native layout of file-preview sheets. Let each screen finish loading before
capturing it on `mini`:

```sh
mkdir -p build/readme-2.7.1/screenshots
xcrun simctl io 35AF86B7-DC94-48B9-8215-82C9DE8E08F7 \
  screenshot build/readme-2.7.1/screenshots/hosts.png
```

Copy the PNGs to `.codex-readme-raw/2.7.1/` locally and run the generator above.
Restore full-screen preferences, clear any status-bar override, and reinstall
the production app if a capture fixture was used. Update gallery captions and
build information to match the new screens.
