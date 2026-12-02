// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "whip-terminal-assets",
  platforms: [.iOS("16.4")],
  products: [.library(name: "WhipTerminalAssets", targets: ["WhipTerminalAssets"])],
  dependencies: [.package(path: "../ExpoModulesCoreHeaders")],
  targets: [
    .target(
      name: "WhipTerminalAssets",
      dependencies: [.product(name: "ExpoModulesCoreHeaders", package: "ExpoModulesCoreHeaders")],
      path: "ios",
      exclude: ["WhipTerminalAssets.podspec"],
      resources: [.process("TerminalAssets")]
    )
  ],
  swiftLanguageModes: [.v5]
)
