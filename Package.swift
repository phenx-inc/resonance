// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Resonance",
    platforms: [.macOS("14.2")],
    targets: [
        .target(name: "ResonanceDSP"),
        .executableTarget(
            name: "ResonanceAudio",
            dependencies: ["ResonanceDSP"],
            linkerSettings: [.linkedFramework("CoreAudio")]
        )
    ]
)
