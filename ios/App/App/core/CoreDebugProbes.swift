#if DEBUG
import Foundation
import WebKit

/// Simulator checks for the core on iOS (DEBUG builds only). Each probe logs `[core probe] ...` lines to the simulator log.
enum CoreDebugProbes {
    /// Launch probes: the core's ping and db call, Keychain and store values that must survive a relaunch, and a local file played
    /// through the player connector when Documents/test.m4a exists.
    static func runAtLaunch() {
        runAppPlayer()
        runRewindTest()
        runStoreBench()
        runStoreSeed()
        runStorePlay()
        CoreHost.shared.callUp("core", "db.getDeviceData", timeoutMs: 5000) { ok, json in
            NSLog("[core probe] db.getDeviceData ok=%@ %@", ok ? "true" : "false", String(json.prefix(120)))
        }
        CoreHost.shared.callUp("core", "server.ping", ["address": "http://127.0.0.1:9"], timeoutMs: 8000) { ok, json in
            NSLog("[core probe] server.ping closed port ok=%@ %@", ok ? "true" : "false", json)
        }

        // Keychain: read the value a previous launch wrote; write one if there is none
        let secure = SecureConnector()
        secure.call("get", ["key": "probe.token"]) { ok, json in
            NSLog("[core probe] secure.get before ok=%@ %@", ok ? "true" : "false", json)
            if json.contains("null") {
                secure.call("put", ["key": "probe.token", "value": "kept-\(Int(Date().timeIntervalSince1970))"]) { ok, json in
                    NSLog("[core probe] secure.put ok=%@ %@", ok ? "true" : "false", json)
                }
            }
        }

        // coreDownload: the download decisions are answered by the core (no transfer on iOS yet)
        let gb: Double = 1_073_741_824
        CoreHost.shared.callUp("downloads", "hasSpace", ["availableBytes": 50 * 1_048_576, "totalBytes": gb], timeoutMs: 5000) { ok, json in
            NSLog("[core probe] downloads.hasSpace 50 MiB ok=%@ %@", ok ? "true" : "false", json)
        }
        CoreHost.shared.callUp("downloads", "hasSpace", ["availableBytes": 200 * 1_048_576, "totalBytes": gb], timeoutMs: 5000) { ok, json in
            NSLog("[core probe] downloads.hasSpace 200 MiB ok=%@ %@", ok ? "true" : "false", json)
        }

        // Store: the same for a collection (one JSON file in Application Support)
        let store = StoreConnector.shared
        store.call("get", ["collection": "probe", "key": "n"]) { ok, json in
            NSLog("[core probe] store.get before ok=%@ %@", ok ? "true" : "false", json)
            if json.contains("null") {
                store.call("put", ["collection": "probe", "key": "n", "value": "first-\(Int(Date().timeIntervalSince1970))"]) { ok, json in
                    NSLog("[core probe] store.put ok=%@ %@", ok ? "true" : "false", json)
                }
            }
        }

        // Player: plays Documents/test.m4a (copied in by the test), reads the position, then pauses
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let file = docs.appendingPathComponent("test.m4a").path
        // Not while the server probe runs: a second load would replace its session
        let serverFlag = docs.appendingPathComponent("server-test.flag").path
        let rewindFlag = docs.appendingPathComponent("rewind-test.flag").path
        guard FileManager.default.fileExists(atPath: file), !FileManager.default.fileExists(atPath: serverFlag), !FileManager.default.fileExists(atPath: rewindFlag) else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
            PlayerConnector.shared.call("loadLocal", ["path": file, "playbackRate": 1.0]) { ok, json in
                NSLog("[core probe] player.loadLocal ok=%@ %@", ok ? "true" : "false", json)
            }
        }
        // Sleep timer (coreSleep on): a 15 s timer set through the core; the pause at zero is the core's call to player.pause
        if FileManager.default.fileExists(atPath: docs.appendingPathComponent("sleep-test.flag").path) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) {
                NSLog("[core probe] sleep.set 15 s at %.0f", Date().timeIntervalSince1970)
                CoreHost.shared.callUp("sleep", "set", ["ms": 15000, "isChapterTime": false], timeoutMs: 5000) { ok, json in
                    NSLog("[core probe] sleep.set ok=%@ %@", ok ? "true" : "false", json)
                }
            }
            // A shake injected at 12 s (no device): the core's sleep rule restarts the timer and buzzes (feedback.vibrate)
            DispatchQueue.main.asyncAfter(deadline: .now() + 12) {
                NSLog("[core probe] injected shake at %.0f", Date().timeIntervalSince1970)
                SensorConnector.shared.shake()
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
                PlayerConnector.shared.call("getState", [:]) { ok, json in
                    NSLog("[core probe] getState at 30 s (sleep) at %.0f %@", Date().timeIntervalSince1970, String(json.prefix(120)))
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 7) {
            PlayerConnector.shared.call("getPosition", [:]) { ok, json in
                NSLog("[core probe] player.getPosition at 7 s ok=%@ %@", ok ? "true" : "false", json)
            }
        }
        // The pause check; not during the sleep test (the sleep timer is what pauses there)
        let sleepFlag = docs.appendingPathComponent("sleep-test.flag").path
        DispatchQueue.main.asyncAfter(deadline: .now() + 9) {
            guard !FileManager.default.fileExists(atPath: sleepFlag) else { return }
            PlayerConnector.shared.call("pause", [:]) { _, _ in
                PlayerConnector.shared.call("getState", [:]) { ok, json in
                    NSLog("[core probe] player.getState after pause ok=%@ %@", ok ? "true" : "false", String(json.prefix(200)))
                    CoreHost.shared.callUp("core", "db.getAllLocalMediaProgress", timeoutMs: 5000) { ok, json in
                        NSLog("[core probe] db.getAllLocalMediaProgress ok=%@ %@", ok ? "true" : "false", String(json.prefix(300)))
                    }
                }
            }
        }
    }

    /// The one database (plan step f): Documents/store-seed.flag writes throwaway rows through Database (the core store): a fake
    /// connection on 127.0.0.1:8765 with a test token, settings, a local item with one playable track (the host copies a short audio file
    /// to Documents/seed-folder/seed.m4a), its progress, a download queue entry and a log line. Documents/store-check.flag logs what the
    /// core and the UI read back. Tokens are never logged: only whether one is present.
    static func runStoreSeed() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        if FileManager.default.fileExists(atPath: docs.appendingPathComponent("store-seed.flag").path) {
            let cfg = ServerConnectionConfig()
            cfg.id = "cfg-seed"; cfg.index = 0; cfg.name = "seed server"; cfg.address = "http://127.0.0.1:8765"
            cfg.version = "2.26.0"; cfg.userId = "u1"; cfg.username = "seed"; cfg.token = "SEED-TOKEN-NEVER-LOGGED"
            Database.shared.setServerConnectionConfig(config: cfg)
            SecureConnector.setValue(TokenKeys.refresh("cfg-seed"), "SEED-REFRESH-NEVER-LOGGED")
            let settings = Database.shared.getDeviceSettings()
            settings.languageCode = "fr-fr"
            Database.shared.setDeviceSettings(deviceSettings: settings)
            let item = LocalLibraryItem()
            item.id = "local_seed1"; item.basePath = "Seed Book"; item._contentUrl = "seed-folder"; item.mediaType = "book"
            item.serverConnectionConfigId = "cfg-seed"; item.serverAddress = "http://127.0.0.1:8765"; item.serverUserId = "u1"; item.libraryItemId = "li_seed1"
            let file = LocalFile()
            file.id = "f_seed1"; file.filename = "seed.m4a"; file._contentUrl = "seed-folder/seed.m4a"; file.mimeType = "audio/mp4"; file.size = 1000
            item.localFiles.append(file)
            let media = MediaType()
            let meta = Metadata(); meta.title = "Seed Book"
            media.metadata = meta
            let track = AudioTrack()
            track.index = 1; track.startOffset = 0; track.duration = 180; track.title = "seed"; track.mimeType = "audio/mp4"
            track.localFileId = "f_seed1"; track.serverIndex = 0
            media.tracks.append(track)
            media.duration = 180
            item.media = media
            try? Database.shared.saveLocalLibraryItem(localLibraryItem: item)
            let progress = LocalMediaProgress()
            progress.id = "local_seed1"; progress.localLibraryItemId = "local_seed1"; progress.duration = 180
            progress.progress = 0.05; progress.currentTime = 8; progress.lastUpdate = 1000; progress.startedAt = 900
            progress.libraryItemId = "li_seed1"; progress.serverConnectionConfigId = "cfg-seed"
            try? progress.save()
            let download = DownloadItem()
            download.id = "dl_seed1"; download.libraryItemId = "li_seed2"; download.itemTitle = "Seed Download"; download.mediaType = "book"
            let part = DownloadItemPart()
            part.id = "dlp_seed1"; part.downloadItemId = "dl_seed1"; part.filename = "seed2.m4a"; part.fileSize = 2000
            part.destinationUri = "seed2-folder/seed2.m4a"; part.progress = 40
            download.downloadItemParts.append(part)
            try? download.save()
            AbsLogger.info(message: "seed log line")
            NSLog("[store probe] seeded throwaway rows through Database")
            return
        }
        guard FileManager.default.fileExists(atPath: docs.appendingPathComponent("store-check.flag").path) else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
            let raw = StoreConnector.shared.listSync("device").values.joined()
            NSLog("[store probe] device record holds a token: %@", raw.contains("SEED-TOKEN") ? "YES (bad)" : "no")
            let all = ["localLibraryItems", "localMediaProgress", "playbackSession", "downloadItems", "log", "playerSettings"]
                .map { c in "\(c)=\(StoreConnector.shared.listSync(c).count)" }.joined(separator: " ")
            let anyToken = ["localLibraryItems", "localMediaProgress", "playbackSession", "downloadItems", "log", "playerSettings"]
                .contains { StoreConnector.shared.listSync($0).values.joined().contains("SEED-TOKEN") }
            NSLog("[store probe] store counts %@; token in any record: %@", all, anyToken ? "YES (bad)" : "no")
            let dl = Database.shared.getDownloadItem(downloadItemPartId: "dlp_seed1")
            NSLog("[store probe] download queue read back: %@ part destinationUri=%@ progress=%.0f", dl?.id ?? "none",
                  dl?.downloadItemParts.first?.destinationUri ?? "none", dl?.downloadItemParts.first?.progress ?? -1)
            CoreHost.shared.callUp("core", "db.getDeviceData", timeoutMs: 5000) { _, json in
                let data = CoreHost.parse(json)
                let configs = (data["serverConnectionConfigs"] as? [[String: Any]]) ?? []
                let tokens = configs.map { (($0["token"] as? String) ?? "").isEmpty ? "none" : "present" }
                NSLog("[store probe] core db.getDeviceData: %d connection(s), token %@, languageCode %@", configs.count, tokens.joined(separator: ","), String(describing: (data["deviceSettings"] as? [String: Any])?["languageCode"] ?? "?"))
            }
            CoreHost.shared.callUp("core", "db.getLocalLibraryItem", ["id": "local_seed1"], timeoutMs: 5000) { _, json in
                let item = CoreHost.parse(json)
                let file = ((item["localFiles"] as? [[String: Any]]) ?? []).first ?? [:]
                NSLog("[store probe] core item: contentUrl %@, file absolutePath ends %@", String(describing: item["contentUrl"] ?? "none"), String(String(describing: file["absolutePath"] ?? "none").suffix(28)))
            }
        }
    }

    /// The one database (plan step f, Documents/store-play.flag): native reads the store, plays the seeded local item through the app's
    /// own player (PlayerHandler/AudioPlayer), pauses, and logs what the store holds afterwards.
    static func runStorePlay() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        guard FileManager.default.fileExists(atPath: docs.appendingPathComponent("store-play.flag").path) else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
            let item = Database.shared.getLocalLibraryItem(localLibraryItemId: "local_seed1")
            let config = Store.serverConfig
            NSLog("[store probe] item=%@ files=%d tracks=%d fileExists=%@ languageCode=%@ server=%@ token=%@",
                  item?.id ?? "none", item?.localFiles.count ?? -1, item?.media?.tracks.count ?? -1,
                  item?.localFiles.first.map { FileManager.default.fileExists(atPath: $0.contentPath.path) ? "yes" : "no" } ?? "none",
                  Database.shared.getDeviceSettings().languageCode, config?.id ?? "none", (config?.token ?? "").isEmpty ? "none" : "present")
            guard let item = item else { return }
            let session = item.getPlaybackSession(episode: nil)
            do { try session.save() } catch { NSLog("[store probe] session save failed %@", "\(error)") }
            NSLog("[store probe] session %@ saved, startAt %.1f", session.id, session.currentTime)
            PlayerHandler.startPlayback(sessionId: session.id, playWhenReady: true, playbackRate: 1)
            DispatchQueue.main.asyncAfter(deadline: .now() + 7) {
                NSLog("[store probe] playing at %.2f", PlayerHandler.getCurrentTime() ?? -1)
                PlayerHandler.paused = true
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
                let stored = StoreConnector.shared.getSync("localMediaProgress", "local_seed1").map { CoreHost.parse($0) } ?? [:]
                let sessionRecord = StoreConnector.shared.getSync("playbackSession", session.id).map { CoreHost.parse($0) } ?? [:]
                NSLog("[store probe] after pause: store progress currentTime=%@ lastUpdate=%@; store session currentTime=%@ timeListening=%@",
                      String(describing: stored["currentTime"] ?? "none"), String(describing: stored["lastUpdate"] ?? "none"),
                      String(describing: sessionRecord["currentTime"] ?? "none"), String(describing: sessionRecord["timeListening"] ?? "none"))
                CoreHost.shared.callUp("core", "db.getAllLocalMediaProgress", timeoutMs: 5000) { ok, json in
                    let rows = (CoreHost.parse(json)["value"] as? [[String: Any]]) ?? []
                    let p = rows.first(where: { ($0["id"] as? String) == "local_seed1" })
                    NSLog("[store probe] the core reads progress currentTime=%@", String(describing: p?["currentTime"] ?? "none"))
                }
                PlayerHandler.stopPlayback(currentSessionId: nil)
            }
        }
    }

    /// The app's player reports to the core (Documents/app-player.flag; needs the seeded item, a 180 s seed-folder/seed.m4a and the
    /// stand-in server on 127.0.0.1:8765). Plays through PlayerHandler as the UI does: play 3-13 s, pause 13 s, resume (the core's
    /// rewind: one 3 s seek), play 26-50 s (one 15 s tick of the core's saver), pause, close. Expected listening time 10 + 24 = 34 s.
    /// Launch with `-core.startDelayMs 30000` to run the same while the core is not ready (events replayed at about 30 s).
    static func runAppPlayer() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        guard FileManager.default.fileExists(atPath: docs.appendingPathComponent("app-player.flag").path) else { return }
        func at(_ s: Double, _ work: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + s, execute: work) }
        func position(_ tag: String) {
            NSLog("[app probe] %@ at %.2f position %.2f", tag, Date().timeIntervalSince1970, PlayerHandler.getCurrentTime() ?? -1)
        }
        func rows(_ tag: String, _ id: String) {
            let p = StoreConnector.shared.getSync("localMediaProgress", "local_seed1").map { CoreHost.parse($0) } ?? [:]
            let row = StoreConnector.shared.getSync("playbackSession", id).map { CoreHost.parse($0) } ?? [:]
            let open = StoreConnector.shared.getSync("openSession", id).map { CoreHost.parse($0) } ?? [:]
            let openSession = open["session"] as? [String: Any] ?? [:]
            NSLog("[app probe] %@: progress currentTime=%@ progress=%@; session row %@ timeListening=%@; open record timeListening=%@ currentTime=%@ unsentSec=%@",
                  tag, String(describing: p["currentTime"] ?? "none"), String(describing: p["progress"] ?? "none"),
                  row.isEmpty ? "absent" : "present", String(describing: row["timeListening"] ?? "none"),
                  String(describing: openSession["timeListening"] ?? "none"), String(describing: openSession["currentTime"] ?? "none"),
                  String(describing: open["unsentSec"] ?? "none"))
        }
        var sessionId = ""
        at(3) {
            guard let item = Database.shared.getLocalLibraryItem(localLibraryItemId: "local_seed1") else {
                return NSLog("[app probe] no seeded item (run with store-seed.flag first)")
            }
            let session = item.getPlaybackSession(episode: nil)
            sessionId = session.id
            try? session.save()
            NSLog("[app probe] start session %@ at %.1f", session.id, session.currentTime)
            PlayerHandler.startPlayback(sessionId: session.id, playWhenReady: true, playbackRate: 1)
        }
        at(12.9) { position("before pause 1") }
        at(13) { PlayerHandler.paused = true }
        at(25.9) { position("before resume") }
        at(26) { PlayerHandler.paused = false }
        at(28) { position("resume +2 s") }
        at(32) { position("resume +6 s") }
        at(49.9) { position("before pause 2") }
        at(50) { PlayerHandler.paused = true }
        at(54) { rows("after pause 2", sessionId) }
        at(55) { PlayerHandler.stopPlayback() }
        at(59) { rows("after close", sessionId) }
    }

    /// Store write cost and kill test (the core store is one JSON file per collection, rewritten on every put). Runs when
    /// Documents/store-bench.flag exists: seeds 2000 items of about 2 KB, then times 100 small puts. With Documents/store-kill.flag it
    /// keeps putting until the app is killed (the file must still parse afterwards).
    static func runStoreBench() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        guard FileManager.default.fileExists(atPath: docs.appendingPathComponent("store-bench.flag").path) else { return }
        let killMode = FileManager.default.fileExists(atPath: docs.appendingPathComponent("store-kill.flag").path)
        let store = StoreConnector.shared
        let pad = String(repeating: "x", count: 2000)
        var items: [[String: Any]] = []
        for i in 0..<2000 { items.append(["key": "item\(i)", "value": "{\"id\":\"item\(i)\",\"pad\":\"\(pad)\"}"]) }
        let seedStart = Date()
        store.call("putMany", ["collection": "bench", "items": items]) { ok, _ in
            NSLog("[store bench] seeded 2000 items (about 2 KB each) ok=%@ in %.0f ms", ok ? "true" : "false", Date().timeIntervalSince(seedStart) * 1000)
            if killMode {
                func forever(_ n: Int) {
                    store.call("put", ["collection": "bench", "key": "progress", "value": "{\"currentTime\":\(n)}"]) { _, _ in forever(n + 1) }
                }
                forever(0)
                return
            }
            let start = Date()
            func step(_ n: Int) {
                if n == 0 {
                    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                    let p = base.appendingPathComponent("core-store/bench.json").path
                    let size = ((try? FileManager.default.attributesOfItem(atPath: p))?[.size] as? Int) ?? -1
                    NSLog("[store bench] 100 progress puts: average %.2f ms each, bench.json %d bytes", Date().timeIntervalSince(start) * 1000 / 100, size)
                    return
                }
                store.call("put", ["collection": "bench", "key": "progress", "value": "{\"currentTime\":\(n)}"]) { _, _ in step(n - 1) }
            }
            step(100)
        }
    }

    /// Resume rewind (corePlayer, plan i3). Runs when Documents/rewind-test.flag exists: plays test.m4a, pauses, waits 12 s (the 10 s to 1 m
    /// tier: 3 s back), resumes and logs the positions. One owner gives a jump of 3 s; two owners would show about 6 s.
    static func runRewindTest() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        guard FileManager.default.fileExists(atPath: docs.appendingPathComponent("rewind-test.flag").path) else { return }
        let file = docs.appendingPathComponent("test.m4a").path
        func position(_ tag: String) {
            PlayerConnector.shared.call("getPosition", [:]) { ok, json in
                NSLog("[rewind probe] %@ at %.2f ok=%@ %@", tag, Date().timeIntervalSince1970, ok ? "true" : "false", String(json.prefix(140)))
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            PlayerConnector.shared.call("loadLocal", ["path": file, "playbackRate": 1.0]) { ok, json in
                NSLog("[rewind probe] loadLocal ok=%@ %@", ok ? "true" : "false", json)
            }
        }
        // runWebView sets disableAutoRewind true at about 4 s: set it false after that, through the core's store
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) {
            CoreHost.shared.callUp("core", "db.updateDeviceSettings", ["disableAutoRewind": false], timeoutMs: 5000) { ok, json in
                NSLog("[rewind probe] disableAutoRewind=false ok=%@ %@", ok ? "true" : "false", json)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { position("playing before pause") }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10.5) {
            PlayerConnector.shared.call("pause", [:]) { _, _ in position("paused") }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 22.5) { position("before resume") }
        DispatchQueue.main.asyncAfter(deadline: .now() + 23) {
            PlayerConnector.shared.call("playService", [:]) { ok, _ in NSLog("[rewind probe] resume sent ok=%@", ok ? "true" : "false") }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 23.5) { position("after resume +0.5 s") }
        DispatchQueue.main.asyncAfter(deadline: .now() + 26) { position("after resume +3 s") }
    }

    /// Server path (fake server on 127.0.0.1:8765): authorize, playItem through the core, loadSession, a forward jump, a pause.
    /// Runs when Documents/server-test.flag exists (the flag keeps the probe off in other launches).
    static func runServer() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        guard FileManager.default.fileExists(atPath: docs.appendingPathComponent("server-test.flag").path) else { return }
        let address = "http://127.0.0.1:8765"
        let token = "fake-token-123"
        SystemConnector().call("flags", [:]) { _, json in NSLog("[core probe] system.flags %@", json) }
        // Stands in for the app's login: a server connection config in the device data (the core's record)
        StoreConnector.shared.call("get", ["collection": "device", "key": "data"]) { _, json in
            var data = CoreHost.parse(CoreHost.parse(json)["value"] as? String ?? "")
            var configs = (data["serverConnectionConfigs"] as? [[String: Any]]) ?? []
            configs.removeAll { ($0["id"] as? String) == "cfg-fake" }
            configs.append(["id": "cfg-fake", "name": "fake server", "address": address, "token": token, "username": "test", "version": "fake"])
            data["serverConnectionConfigs"] = configs
            data["lastServerConnectionConfigId"] = "cfg-fake"
            StoreConnector.shared.call("put", ["collection": "device", "key": "data", "value": CoreHost.json(data)]) { ok, _ in
                NSLog("[core probe] fake server config saved ok=%@", ok ? "true" : "false")
            }
        }
        CoreHost.shared.callUp("core", "server.authorize", ["address": address, "token": token], timeoutMs: 8000) { ok, json in
            NSLog("[core probe] server.authorize ok=%@ %@", ok ? "true" : "false", String(json.prefix(160)))
            CoreHost.shared.callUp("core", "server.playItem", ["address": address, "token": token, "libraryItemId": "fakeitem1", "payload": PlayItemPayload.build()], timeoutMs: 15000) { ok, json in
                NSLog("[core probe] server.playItem ok=%@ %@", ok ? "true" : "false", String(json.prefix(200)))
                guard ok, let session = CoreHost.parse(json) as [String: Any]?, session["audioTracks"] != nil else { return }
                PlayerConnector.shared.call("loadSession", ["session": session, "playbackRate": 1.0, "token": token]) { ok, json in
                    NSLog("[core probe] player.loadSession ok=%@ %@", ok ? "true" : "false", json)
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 12) {
                    PlayerConnector.shared.call("jump", ["forward": true]) { ok, json in
                        NSLog("[core probe] player.jump forward ok=%@ %@", ok ? "true" : "false", json)
                    }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 14) {
                    SystemConnector().call("network", [:]) { _, json in NSLog("[core probe] system.network at 14 s %@", json) }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 35) {
                    CoreHost.shared.callUp("core", "db.getAllLocalMediaProgress", timeoutMs: 5000) { ok, json in
                        NSLog("[core probe] db.getAllLocalMediaProgress ok=%@ %@", ok ? "true" : "false", String(json.prefix(300)))
                    }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
                    PlayerConnector.shared.call("pause", [:]) { _, _ in
                        PlayerConnector.shared.call("getPosition", [:]) { ok, json in
                            NSLog("[core probe] player.getPosition after pause ok=%@ %@", ok ? "true" : "false", json)
                        }
                    }
                }
            }
        }
    }

    /// The visible web view calls the core through the AbsCore plugin, subscribes to its events and asks for `hello`, which the core
    /// answers with a `ui` event. The result goes to the log.
    static func runWebView(_ webView: WKWebView?) {
        guard let webView = webView else { return }
        // A promise cannot be returned to evaluateJavaScript (iOS 15), so the page stores its result and a second call reads it
        let start = """
        window.__coreEvents = [];
        window.__probeResult = 'pending';
        (async () => {
          const core = window.Capacitor.Plugins.AbsCore;
          await core.addListener('core', (e) => window.__coreEvents.push(e));
          const device = await core.call({ method: 'db.getDeviceData', args: {} });
          await core.call({ method: 'hello', args: {} });
          const probe = await core.call({ method: 'playerProbe', args: {} });
          await new Promise((r) => setTimeout(r, 800));
          window.__probeResult = JSON.stringify({ deviceKeys: Object.keys(device.result || {}), flags: probe.result && probe.result.flags, events: window.__coreEvents });
        })().catch((e) => { window.__probeResult = 'error ' + e.message; });
        'started'
        """
        webView.evaluateJavaScript(start) { _, error in
            if let error = error { NSLog("[core probe] web AbsCore start FAILED %@", error.localizedDescription) }
        }
        // What the UI itself loaded through its AbsDatabase (routed to the core while the store owns the data): settings and connection
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
            let js = "(function(){var s=window.$nuxt&&window.$nuxt.$store&&window.$nuxt.$store.state;var d=s&&s.deviceData;return JSON.stringify({languageCode:d&&d.deviceSettings&&d.deviceSettings.languageCode,lastServer:d&&d.lastServerConnectionConfigId,connections:d&&d.serverConnectionConfigs&&d.serverConnectionConfigs.length})})()"
            webView.evaluateJavaScript(js) { result, _ in NSLog("[ui probe] UI device data %@", String(describing: result ?? "none")) }
        }
        // The UI's start as a core client (plugins/coreUiClient.js): how many hello attempts, and whether the clean-up and mirror ran.
        // At 45 s, so a launch with -core.startDelayMs 30000 shows the retries.
        DispatchQueue.main.asyncAfter(deadline: .now() + 45) {
            webView.evaluateJavaScript("JSON.stringify(window.__coreUiStart || null)") { result, _ in
                NSLog("[ui probe] core client start %@", String(describing: result ?? "none"))
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
            webView.evaluateJavaScript("window.__probeResult") { result, error in
                if let error = error {
                    NSLog("[core probe] web AbsCore read FAILED %@", error.localizedDescription)
                } else {
                    NSLog("[core probe] web AbsCore %@", String(describing: result ?? "nil").prefix(400).description)
                }
            }
        }
    }
}
#endif
