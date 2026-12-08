// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "DeckPresenter",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "DeckPresenter",
            path: "macos/Sources/DeckPresenter",
            linkerSettings: [.linkedFramework("AppKit"), .linkedFramework("WebKit")]
        )
    ]
)
