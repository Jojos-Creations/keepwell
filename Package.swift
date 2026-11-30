// swift-tools-version:5.9
import PackageDescription

// The Swift port of keepwell's folder format, for native iPhone apps. The TypeScript package is the reference; this
// one is held to it by the vectors in test/vectors.
let package = Package(
    name: "keepwell",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "Keepwell", targets: ["Keepwell"])],
    dependencies: [
        // CryptoKit on Apple platforms, BoringSSL elsewhere; _CryptoExtras adds AES-GCM-SIV, which CryptoKit lacks.
        .package(url: "https://github.com/apple/swift-crypto.git", "3.10.0" ..< "5.0.0"),
    ],
    targets: [
        .target(
            name: "Keepwell",
            dependencies: [
                .product(name: "Crypto", package: "swift-crypto"),
                .product(name: "_CryptoExtras", package: "swift-crypto"),
            ],
            path: "swift/Sources/Keepwell"
        ),
        .testTarget(name: "KeepwellTests", dependencies: ["Keepwell"], path: "swift/Tests/KeepwellTests"),
    ]
)
