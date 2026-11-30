//
//  LocalPodcastEpisode.swift
//  App
//
//  Created by Ron Heft on 8/16/22.
//

import Foundation

class LocalPodcastEpisode: Object, Codable {
    var id: String = UUID().uuidString
    var index: Int = 0
    var episode: String?
    var episodeType: String?
    var title: String = "Unknown"
    var subtitle: String?
    var desc: String?
    var audioFile: AudioFile?
    var audioTrack: AudioTrack?
    var chapters = List<Chapter>()
    var duration: Double = 0
    var size: Int = 0
    var serverEpisodeId: String?
    
    private enum CodingKeys : String, CodingKey {
        case id
    }
    
    override init() {
        super.init()
    }
    
    required init(from decoder: Decoder) throws {
        super.init()
        
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
    }
}


