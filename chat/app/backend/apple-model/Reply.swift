import Foundation
import FoundationModels

// One process per reply. Closing the client's stream can then stop generation without
// affecting another conversation, and no session retains the previous person's messages.
@main
struct Reply {
    struct Request: Decodable {
        struct Message: Decodable {
            let role: String
            let content: String
        }

        enum Mode: String, Decodable {
            case auto, text, card, questions, game, chat
        }

        let instructions: String
        let history: [Message]
        let prompt: String
        let short: Bool
        let presentation: Mode
    }

    static func main() async {
        let model = SystemLanguageModel.default
        guard model.isAvailable else {
            FileHandle.standardError.write(Data("The on-device model is unavailable. Check Apple Intelligence in System Settings and wait for the model to download.\n".utf8))
            exit(1)
        }
        if CommandLine.arguments.contains("--check") { return }

        do {
            let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
            try await reply(to: request, model: model)
        } catch {
            // The framework's diagnostics can contain the prompt. Keep them out of the log.
            exit(1)
        }
    }

    static func reply(to request: Request, model: SystemLanguageModel) async throws {
        let schema = try await Presentation.schema(for: request, model: model)
        let limit = request.short && schema == nil ? 320 : 1024
        let instructions = Transcript.Entry.instructions(.init(segments: text(request.instructions), toolDefinitions: []))
        let prompt = Transcript.Entry.prompt(.init(segments: text(request.prompt)))
        var budget = model.contextSize - limit - 128
        if let schema { budget -= try await model.tokenCount(for: schema) }
        var remaining = budget - (try await model.tokenCount(for: [instructions, prompt]))
        guard remaining >= 0 else {
            try send("This message is too long for the model on this Mac. Try sending it in smaller parts.")
            return
        }

        // Keep the most recent complete exchanges that fit, preserving their roles.
        var history: [Transcript.Entry] = []
        for message in request.history.reversed() {
            let entry: Transcript.Entry = message.role == "assistant"
                ? .response(.init(assetIDs: [], segments: text(message.content)))
                : .prompt(.init(segments: text(message.content)))
            remaining -= try await model.tokenCount(for: [entry])
            if remaining < 0 { break }
            history.append(entry)
        }
        let entries = [instructions] + history.reversed().drop { entry in
            if case .response = entry { return true }
            return false
        }
        let session = LanguageModelSession(model: model, transcript: Transcript(entries: entries))
        let options = GenerationOptions(maximumResponseTokens: limit)
        if let schema {
            let response = try await session.respond(to: request.prompt, schema: schema, options: options)
            try send(["card": response.content.jsonString])
            return
        }
        let stream = session.streamResponse(to: request.prompt, options: options)
        // A snapshot includes all earlier text. Compare its UTF-8 bytes because a
        // combining mark can change the last character across two snapshots.
        var sent = Data()
        for try await snapshot in stream {
            let next = Data(snapshot.content.utf8)
            guard next.starts(with: sent) else { exit(1) }
            if next.count > sent.count {
                try send(String(decoding: next.dropFirst(sent.count), as: UTF8.self))
                sent = next
            }
        }
        if sent.isEmpty { exit(1) }
    }

    // Each line carries one text delta or a complete card.
    static func send(_ value: some Encodable) throws {
        var data = try JSONEncoder().encode(value)
        data.append(10)
        FileHandle.standardOutput.write(data)
    }

    static func text(_ string: String) -> [Transcript.Segment] {
        [.text(.init(content: string))]
    }
}

// Select a presentation from the request alone. Earlier answers in the
// transcript are plain text even when the reader saw an interactive card.
@Generable
struct Presentation {
    @Guide(.anyOf(["text", "checklist", "choices"]))
    var format: String

    @Guide(description: "Number of items to offer. Honor the requested number. Otherwise use 3 for choices, 5 for a checklist, 1 for text.", .range(1...12))
    var count: Int

    static func schema(for request: Reply.Request, model: SystemLanguageModel) async throws -> GenerationSchema? {
        if request.presentation == .text { return nil }
        if request.presentation == .chat {
            let chat = DynamicGenerationSchema(name: "ChatPreview", properties: [
                .init(name: "title", description: "Short name for this chat based on the topic", schema: .init(type: String.self)),
                .init(name: "color", schema: .init(name: "Color", anyOf: ["blue", "green", "orange", "purple"])),
                .init(name: "first", description: "First person's given name", schema: .init(type: String.self)),
                .init(name: "second", description: "Other person's given name", schema: .init(type: String.self)),
                .init(name: "opening", description: "First person's message, under 12 words", schema: .init(type: String.self)),
                .init(name: "reply", description: "Second person's answer, under 12 words", schema: .init(type: String.self)),
            ])
            return try GenerationSchema(root: chat, dependencies: [])
        }
        if request.presentation == .game {
            let segment = DynamicGenerationSchema(name: "Segment", anyOf: ["left", "right", "slalom", "weave", "switchback"])
            let course = DynamicGenerationSchema(name: "Course", properties: [
                .init(name: "game", schema: .init(name: "Game", anyOf: ["flight", "maze"])),
                .init(name: "sky", schema: .init(name: "Sky", anyOf: ["sunset", "aurora", "orbit"])),
                .init(name: "difficulty", schema: .init(name: "Difficulty", anyOf: ["easy", "normal", "hard"])),
                .init(name: "title", schema: .init(type: String.self)),
                .init(name: "course", schema: .init(arrayOf: segment, minimumElements: 3, maximumElements: 5)),
            ])
            return try GenerationSchema(root: course, dependencies: [])
        }
        if request.presentation == .questions {
            let questions = DynamicGenerationSchema(name: "Conversation", properties: [
                .init(name: "questions", description: "Three different questions in the reader’s own voice, each under 12 words",
                      schema: .init(arrayOf: .init(type: String.self), minimumElements: 3, maximumElements: 3)),
            ])
            return try GenerationSchema(root: questions, dependencies: [])
        }

        let selector = LanguageModelSession(model: model, instructions: """
            Choose how to display an answer. For a plan, itinerary, shopping list, or tasks the reader can tick off, use checklist. For alternatives, comparisons, recommendations, or ideas to choose between, use choices. Otherwise use text. Use text for explanations, definitions, stories, summaries, and code. Do not answer the message.
            """)
        let selection = try? await selector.respond(to: request.prompt, generating: Self.self, options: GenerationOptions(samplingMode: .greedy))
        let layout = selection?.content
        let size = layout?.count ?? 0
        if request.presentation == .auto, layout?.format == "text" || size < 2 { return nil }

        // An explicit request for a card still gets choices when the selector
        // would otherwise default to prose.
        let choices = layout?.format != "checklist"
        let count = size < 2 ? 3 : min(size, choices ? 5 : 8)
        let item = choices ? DynamicGenerationSchema(name: "Option", properties: [
            .init(name: "label", description: "A short, distinct option", schema: .init(type: String.self)),
            .init(name: "reason", description: "One brief, specific reason to choose it", schema: .init(type: String.self)),
        ]) : DynamicGenerationSchema(type: String.self)
        let card = DynamicGenerationSchema(name: "Card", properties: [
            .init(name: "title", description: "A short, specific title", schema: .init(type: String.self)),
            .init(name: choices ? "options" : "tasks",
                  description: choices ? "Distinct alternatives tailored to the request" : "Concrete tasks in order. Use short verb phrases without numbering.",
                  schema: .init(arrayOf: item, minimumElements: count, maximumElements: count)),
        ])
        return try GenerationSchema(root: card, dependencies: [])
    }
}
