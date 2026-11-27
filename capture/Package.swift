// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "replicator-capture",
    platforms: [.macOS("26.0")],  // SpeechAnalyzer
    targets: [
        .executableTarget(
            name: "replicator-capture",
            path: "Sources/replicator-capture",
            swiftSettings: [.swiftLanguageMode(.v5)],
            // Embedded Info.plist: gives the command-line tool its privacy usage strings (microphone).
            linkerSettings: [.unsafeFlags(["-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist",
                                           "-Xlinker", Context.packageDirectory + "/Info.plist"])]
        ),
    ]
)
