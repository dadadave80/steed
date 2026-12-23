// SPDX-License-Identifier: GPL-3.0-only
import Foundation
import FoundationModels

struct View: Decodable {
    let confirmedCount: Int
    let remainingStroops: String
    let toolLimitStroops: String
    let actions: [String]
}
@Generable
struct Decision {
    @Guide(description: "One exact action name from the permitted list.")
    var action: String
}
@main
struct Planner {
    static func main() async {
        guard SystemLanguageModel.default.isAvailable else { exit(2) }
        do {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            guard input.count <= 1024 else { exit(2) }
            let view = try JSONDecoder().decode(View.self, from: input)
            guard (0...4).contains(view.confirmedCount), (1...2).contains(view.actions.count) else { exit(2) }
            let session = LanguageModelSession(model: SystemLanguageModel.default,
                instructions: "Select one allowed step for a stipend payment workflow. Inspect invoice rows before proposing a repair. Copy one exact action name from the supplied list. Select the only option if the list contains one item.")
            let choices = view.actions.joined(separator: ", ")
            let prompt = "Confirmed transfers: \(view.confirmedCount). Remaining principal: \(view.remainingStroops) stroops. Report cap: \(view.toolLimitStroops) stroops. Allowed actions: \(choices)."
            let reply = try await session.respond(to: prompt, generating: Decision.self)
            guard view.actions.contains(reply.content.action) else { exit(3) }
            print(reply.content.action)
        } catch {
            exit(4)
        }
    }
}
