//
//  EbookCoreBundleTests.swift
//  AudiobookshelfUnitTests
//
//  The EPUB bundle of the iOS core (public/core-ios/ebook-bundle.js, built by build:core-ios) run in JavaScriptCore, as the app runs it:
//  the sentences of the structure fixture must be the golden ones (utils/tts/golden/golden.json, "structure" "all"), compared by the
//  SHA-256 of their JSON. The same check runs in node and in the jsc shell: utils/tts/golden/run-golden-ios.mjs.
//

import CryptoKit
import JavaScriptCore
import XCTest
@testable import Audiobookshelf

final class EbookCoreBundleTests: XCTestCase {
    /// utils/tts/golden/fixtures/structure.epub, base64
    private static let structureEpub = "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"
    /// SHA-256 of JSON.stringify(golden.json "structure" "all"), 34 sentences
    private static let expectedSha256 = "00d11826416a28cd4ec5323ed924a584b5d58ddf0f4ef4d8a919c60a928c3fe0"

    func testEbookBundleGivesTheGoldenSentencesInJavaScriptCore() throws {
        let bundle = Bundle.allBundles.first { $0.url(forResource: "ebook-bundle", withExtension: "js", subdirectory: "public/core-ios") != nil }
        guard let url = bundle?.url(forResource: "ebook-bundle", withExtension: "js", subdirectory: "public/core-ios") else {
            return XCTFail("ebook-bundle.js is not in the app (run npm run build:core-ios, then npx cap copy ios)")
        }
        let source = try String(contentsOf: url, encoding: .utf8)
        let epub = try XCTUnwrap(Data(base64Encoded: Self.structureEpub))

        let context = try XCTUnwrap(JSContext())
        var exception: String?
        context.exceptionHandler = { _, value in exception = value?.toString() }
        // What CoreHost gives the core: window, console and timers. No DOM, no atob (the bundle brings its own).
        let nlog: @convention(block) (String) -> Void = { print("[ebook-test] " + $0) }
        context.setObject(nlog, forKeyedSubscript: "__nlog" as NSString)
        let setTimer: @convention(block) (JSValue, Double) -> Void = { fn, ms in
            DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) { fn.call(withArguments: []) }
        }
        context.setObject(setTimer, forKeyedSubscript: "setTimeout" as NSString)
        context.evaluateScript("""
            var window = this;
            var console = {
              log: function () { __nlog(Array.prototype.join.call(arguments, ' ')); },
              warn: function () { __nlog('WARN ' + Array.prototype.join.call(arguments, ' ')); },
              error: function () { __nlog('ERROR ' + Array.prototype.join.call(arguments, ' ')); }
            };
            """)
        context.evaluateScript(source, withSourceURL: url)
        XCTAssertNil(exception, "the ebook bundle threw while loading")

        // The book's bytes, read in pieces through a stand-in for native's book connector
        let readSlice: @convention(block) (Int, Int) -> String = { offset, length in
            epub.subdata(in: offset..<(offset + length)).base64EncodedString()
        }
        context.setObject(readSlice, forKeyedSubscript: "__readSlice" as NSString)
        var output: String?
        var failure: String?
        let done: @convention(block) (String) -> Void = { text in
            if text.hasPrefix("ERROR ") { failure = text } else { output = text }
        }
        context.setObject(done, forKeyedSubscript: "__done" as NSString)
        context.evaluateScript("var __size = \(epub.count);")
        context.evaluateScript("""
            var __bridge = {
              call: function (connector, method, args) {
                if (connector !== 'book') return Promise.reject(new Error('no connector ' + connector));
                if (method === 'open') return Promise.resolve({ size: __size, handle: 1 });
                if (method === 'read') return Promise.resolve({ base64: __readSlice(args.offset, args.length) });
                return Promise.resolve({});
              }
            };
            __ebookFactory(__bridge, { api: {} }).open({ localLibraryItemId: 'structure' })
              .then(function (handle) {
                var out = [];
                var gen = handle.sentences({});
                function step() {
                  return gen.next().then(function (r) { if (r.done) return out; out.push(r.value); return step(); });
                }
                return step();
              })
              .then(function (out) { __done(JSON.stringify(out)); },
                    function (e) { __done('ERROR ' + ((e && e.stack) || e)); });
            """)

        let deadline = Date().addingTimeInterval(20)
        while output == nil && failure == nil && Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        XCTAssertNil(failure, failure ?? "")
        let json = try XCTUnwrap(output, "no sentences within 20 s (exception: \(exception ?? "none"))")
        let hash = SHA256.hash(data: Data(json.utf8)).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(hash, Self.expectedSha256, "sentences differ from golden.json")
    }
}
