// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "expo-whip-terminal-input",
  platforms: [.iOS("16.4")],
  products: [.library(name: "ExpoWhipTerminalInput", targets: ["ExpoWhipTerminalInput"])],
  // Expo's autolinker places this package beside its compile-time headers.
  dependencies: [.package(path: "../ExpoModulesCoreHeaders")],
  targets: [
    .target(
      name: "WhipTerminalInputObjC",
      path: "ios",
      sources: ["WhipTerminalInputView.m", "WhipTerminalKeyEncoder.m"],
      publicHeadersPath: "."
    ),
    .target(
      name: "ExpoWhipTerminalInput",
      dependencies: [
        "WhipTerminalInputObjC",
        .product(name: "ExpoModulesCoreHeaders", package: "ExpoModulesCoreHeaders"),
      ],
      path: "ios",
      sources: ["ExpoWhipTerminalInputModule.swift", "ExpoWhipTerminalInputView.swift"]
    ),
  ],
  swiftLanguageModes: [.v5]
)
