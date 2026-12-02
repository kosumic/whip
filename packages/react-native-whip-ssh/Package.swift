// swift-tools-version: 6.0
import PackageDescription

// React Native resolves library packages from ios/build/generated/autolinking/libs.
let package = Package(
  name: "WhipSsh",
  platforms: [.iOS("16.4")],
  products: [.library(name: "WhipSsh", targets: ["WhipSsh"])],
  dependencies: [
    .package(name: "ReactNative", path: "../../../../xcframeworks"),
    .package(name: "React-GeneratedCode", path: "../../../ios"),
    .package(path: "../UniffiRuntimeHeaders"),
  ],
  targets: [
    .binaryTarget(name: "WhipRust", path: "build/swiftpm/WhipRust.xcframework"),
    .target(
      name: "WhipSsh",
      dependencies: [
        "WhipRust",
        .product(name: "ReactHeaders", package: "ReactNative"),
        .product(name: "ReactNativeHeaders", package: "ReactNative"),
        .product(name: "ReactNativeDependenciesHeaders", package: "ReactNative"),
        .product(name: "ReactAppHeaders", package: "React-GeneratedCode"),
        .product(name: "UniffiRuntimeHeaders", package: "UniffiRuntimeHeaders"),
      ],
      path: ".",
      exclude: ["ios/WhipSsh.modulemap"],
      sources: ["cpp", "ios"],
      publicHeadersPath: "include",
      cxxSettings: [
        .headerSearchPath("cpp"),
        .define("RCT_NEW_ARCH_ENABLED", to: "1"),
        .define("NDEBUG", .when(configuration: .release)),
      ],
      linkerSettings: [
        .linkedFramework("AVFoundation"), .linkedFramework("CoreFoundation"),
        .linkedFramework("LocalAuthentication"), .linkedFramework("Network"),
        .linkedFramework("Security"), .linkedFramework("UIKit"), .linkedFramework("WebKit"),
        .linkedLibrary("resolv"),
        .unsafeFlags(["-Wl,-hidden-lwhip_ssh"], .when(configuration: .release)),
      ]
    ),
  ],
  cxxLanguageStandard: .cxx20
)
