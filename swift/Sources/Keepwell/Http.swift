/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// One HTTP answer: its status, headers by lowercase name, and body.
public struct HttpAnswer: Sendable {
    public let status: Int
    public let headers: [String: String]
    public let body: Data
    public var text: String { String(decoding: body, as: UTF8.self) }

    public init(status: Int, headers: [String: String], body: Data) {
        self.status = status
        self.headers = headers
        self.body = body
    }
}

/// How keepwell sends a request. Apps can plug in their own client; ``URLSessionHttp`` works on Apple platforms and Linux.
public protocol KeepwellHttp {
    func send(method: String, url: String, headers: [String: String], body: Data?) async throws -> HttpAnswer
}

/// Milliseconds since the epoch, the unit every keepwell time is in.
public enum Epoch {
    public static func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
}

/// Hands a redirect back as the answer: following it would carry the request's bearer token to whatever host it names.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// ``KeepwellHttp`` over `URLSession`, with caching off: a cached store read would hide another device's write.
/// A redirect comes back as a 3xx answer and is not followed.
public final class URLSessionHttp: KeepwellHttp {
    private let session: URLSession

    public init(timeout: TimeInterval = 30) {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        config.timeoutIntervalForRequest = timeout
        session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }

    public func send(method: String, url: String, headers: [String: String], body: Data?) async throws -> HttpAnswer {
        guard let u = URL(string: url) else { throw KeepwellError("http", "\(url) is not a URL") }
        var request = URLRequest(url: u)
        request.httpMethod = method
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        request.httpBody = body
        // The callback form, since the async one is missing from older Linux Foundation.
        return try await withCheckedThrowingContinuation { (done: CheckedContinuation<HttpAnswer, Error>) in
            session.dataTask(with: request) { data, response, error in
                if let error {
                    done.resume(throwing: KeepwellError("http", "could not reach \(u.host ?? url): \(error.localizedDescription)"))
                    return
                }
                guard let r = response as? HTTPURLResponse else {
                    done.resume(throwing: KeepwellError("http", "\(u.host ?? url) gave no HTTP answer"))
                    return
                }
                var out: [String: String] = [:]
                for (k, v) in r.allHeaderFields {
                    if let k = k as? String, let v = v as? String { out[k.lowercased()] = v }
                }
                done.resume(returning: HttpAnswer(status: r.statusCode, headers: out, body: data ?? Data()))
            }.resume()
        }
    }
}

enum Url {
    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    /// `s` with everything but RFC 3986 unreserved characters percent-encoded, for a path segment or a form value.
    static func encode(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: unreserved) ?? s }

    static func json(_ text: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
    }

    static func number(_ v: Any?) -> Int64? {
        if let n = v as? NSNumber { return n.int64Value }
        if let s = v as? String { return Int64(s) }
        return nil
    }
}
