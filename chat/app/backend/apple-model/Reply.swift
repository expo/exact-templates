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
            case auto, design, text, card, questions, game, chat, quiz, goal, calculator, form, checklist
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
        let selection = await Presentation.select(for: request, model: model)
        if selection?.format == "design" {
            try send(["design": true])
            return
        }
        let schema = try Presentation.schema(for: request, selection: selection)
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
        let options = request.presentation == .design
            ? GenerationOptions(temperature: 0.25, maximumResponseTokens: limit)
            : GenerationOptions(maximumResponseTokens: limit)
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

        // Keep suggestions optional. A failed decision must leave the answer intact.
        let answer = String(decoding: sent, as: UTF8.self)
        if !request.short, request.presentation != .design, !answer.contains("```"),
           let step = try? await NextStep.choose(question: request.prompt, answer: answer, model: model) {
            try send(["nextStep": step])
        }
    }

    // Each line carries one text delta, a complete card or a suggested reply.
    static func send(_ value: some Encodable) throws {
        var data = try JSONEncoder().encode(value)
        data.append(10)
        FileHandle.standardOutput.write(data)
    }

    static func text(_ string: String) -> [Transcript.Segment] {
        [.text(.init(content: string))]
    }
}

// Ask the model to identify the reader's own goal before suggesting work.
// Require evidence in the prompt so that a guessed goal cannot create a button.
@Generable
private struct NextStep {
    @Guide(description: "Copy the exact words from the reader describing their larger unfinished goal. Use an empty string if they gave no such goal.")
    var goal: String

    @Guide(description: "What task would move this goal forward? Use none if no goal was stated or this reply completed the goal.", .anyOf(["none", "practice", "decision", "draft", "plan"]))
    var opportunity: String

    @Guide(description: "One short request to Nova. Mention a specific detail from this exchange. Under twelve words. Empty if none.")
    var request: String

    static func choose(question: String, answer: String, model: SystemLanguageModel) async throws -> String? {
        let session = LanguageModelSession(model: model, instructions: """
            You pick a useful next action in a conversation. Identify an unfinished practical goal the reader clearly wants help with. \
            Use none for courtesy, facts, general explanations, or a completed request. \
            For a real unfinished goal, write a specific follow-up request from the reader to Nova that would move their goal forward. \
            Never ask for information from the reader or repeat the answer. Use the reader’s language.
            """)
        let exchange = "Reader: \(question.prefix(500))\nNova: \(answer.prefix(1800))"
        let result = try await session.respond(to: exchange, generating: Self.self, options: GenerationOptions(samplingMode: .greedy, maximumResponseTokens: 100))
        let step = result.content
        let goal = step.goal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard step.opportunity != "none", !goal.isEmpty, question.localizedCaseInsensitiveContains(goal),
              !step.request.isEmpty, !answer.localizedCaseInsensitiveContains(step.request) else { return nil }
        return step.request
    }
}

// Select a presentation from the request alone. Earlier answers in the
// transcript are plain text even when the reader saw an interactive card.
@Generable
struct Presentation {
    @Guide(.anyOf(["choices", "checklist", "form", "goal", "calculator", "quiz", "design", "text"]))
    var format: String

    @Guide(description: "Number of items to offer. Honor the requested number. Otherwise use 3 for choices, 5 for a checklist, 1 for text.", .range(1...12))
    var count: Int

    static func select(for request: Reply.Request, model: SystemLanguageModel) async -> Presentation? {
        guard [.auto, .card, .form].contains(request.presentation) else { return nil }
        let selector = LanguageModelSession(model: model, instructions: """
            Choose a useful reply format. Use design for building apps, games, visualizations, controls, prototypes and anything interactive with custom rules or layout. Use a shortcut when it does the whole job. Choose checklist for tasks or shopping, choices for alternatives, form for one quantity and three preferences, goal for tracking one target, calculator for simple arithmetic, quiz for practice. Use text for ordinary conversation, facts, explanations, prose and source code. Do not answer the message.
            """)
        let selection = try? await selector.respond(to: request.prompt, generating: Self.self, options: GenerationOptions(samplingMode: .greedy))
        return selection?.content
    }

    static func schema(for request: Reply.Request, selection: Presentation?) throws -> GenerationSchema? {
        if request.presentation == .text || request.presentation == .design { return nil }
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

        let format = selection?.format ?? (request.presentation == .auto ? "text" : request.presentation.rawValue)
        let size = selection?.count ?? 0
        switch format {
        case "text" where request.presentation == .auto: return nil
        case "quiz": return Quiz.generationSchema
        case "goal": return Goal.generationSchema
        case "calculator": return Calculator.generationSchema
        case "form", "text": return Customizer.generationSchema
        default: break
        }
        let choices = format == "choices"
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

@Generable
private struct Quiz {
    @Guide(description: "One concrete question about a stable, well-established fact on the requested topic. Avoid records, rankings and changing facts. Omit the answer.")
    var question: String
    @Guide(description: "The correct short answer")
    var correct: String
    @Guide(description: "Two plausible but incorrect alternatives, distinct from the correct answer", .count(2))
    var alternatives: [String]
    @Guide(description: "One sentence explaining the correct answer")
    var explanation: String
}

@Generable
private struct Goal {
    @Guide(description: "Name of the goal in a few words")
    var title: String
    @Guide(description: "Short unit being counted, for example books")
    var unit: String
    @Guide(description: "Amount already achieved, or zero when unknown", .range(0...100000))
    var current: Int
    @Guide(description: "Desired total amount", .range(1...100000))
    var target: Int
}

@Generable
private struct Calculator {
    @Guide(description: "What to calculate in a few words")
    var title: String
    @Guide(description: "Operation in order of inputs. Use split for a bill divided among people with optional tip. Use percent for a percentage of an amount.", .anyOf(["split", "sum", "subtract", "multiply", "divide", "percent"]))
    var operation: String
    @Guide(description: "Label for the first quantity, or Bill")
    var firstLabel: String
    @Guide(description: "First amount before tip", .range(0...100000))
    var first: Double
    @Guide(description: "Label for the second quantity, or People")
    var secondLabel: String
    @Guide(description: "Second amount, or the number of people splitting the bill", .range(0...100000))
    var second: Double
    @Guide(description: "Tip percentage when specified, otherwise zero", .range(0...100))
    var tip: Int
    @Guide(description: "Short label for the result")
    var result: String
    @Guide(description: "Currency symbol or unit of the result, or empty")
    var unit: String
}

@Generable
private struct Customizer {
    @Guide(description: "Name for the tool the user will use right now, under six words")
    var title: String
    @Guide(description: "One adjustable quantity, such as servings, days, minutes, or budget. One or two words")
    var quantity: String
    @Guide(description: "Initial value for the quantity", .range(1...10000))
    var amount: Int
    @Guide(description: "Three concrete alternatives, each useful with any value of the adjustable quantity. Never repeated quantities, software features or instructions", .count(3))
    var options: [Option]
    @Guide(description: "Action to take on the selection in chat, such as Plan my trip, Write my draft or Show recipe")
    var action: String

    @Generable
    struct Option {
        var label: String
        @Guide(description: "Brief specific detail about this option")
        var reason: String
    }
}
