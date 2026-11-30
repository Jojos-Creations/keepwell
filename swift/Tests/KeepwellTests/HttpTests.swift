import Foundation
import Keepwell
import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// URLSessionHttp against a Node server whose `/from` redirects to `/to`.
final class HttpTests: XCTestCase {
    private static let server = """
    require('http').createServer((q, s) => {
      if (q.url === '/from') { s.writeHead(302, { Location: '/to' }); s.end() }
      else { s.writeHead(200); s.end('followed ' + (q.headers.authorization || 'no token')) }
    }).listen(0, '127.0.0.1', function () { console.log('READY http://127.0.0.1:' + this.address().port) })
    """

    func testARedirectIsReturnedNotFollowed() async throws {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "-e", Self.server]
        let out = Pipe()
        p.standardOutput = out
        try p.run()
        defer { p.terminate(); p.waitUntilExit() }
        var line = Data()
        while !line.contains(UInt8(ascii: "\n")) {
            let more = out.fileHandleForReading.availableData
            if more.isEmpty { break }
            line.append(more)
        }
        let text = String(decoding: line, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix("READY ") else { throw KeepwellError("http", "the server said: \(text)") }
        let origin = String(text.dropFirst("READY ".count))

        let http = URLSessionHttp()
        let followed = try await http.send(method: "GET", url: "\(origin)/to", headers: [:], body: nil)
        XCTAssertEqual(followed.status, 200)
        let answer = try await http.send(method: "GET", url: "\(origin)/from", headers: ["Authorization": "Bearer secret"], body: nil)
        XCTAssertEqual(answer.status, 302)
        XCTAssertEqual(answer.headers["location"], "/to")
        XCTAssertFalse(answer.text.contains("followed"))
    }
}
