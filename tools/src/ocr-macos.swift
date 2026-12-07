// CoCode OCR — macOS backend.
//
// Uses the system Vision framework, so there is nothing to install and no model
// to download. Built into tools/bin/ocr-macos (arm64) and ocr-macos-x64 (Intel)
// at packaging time; see tools/README.md for the build commands.
//
// Why this exists: the agent has vision but no OCR. Given a screenshot with
// small text it can see the layout and fail on the words, then spend turns
// hunting for PIL or tesseract — neither ships with the app. This turns that
// into one command.
//
// Output is plain text by default (cheapest for the model). `--json` adds
// per-line confidence and boxes, which matters when the agent needs to click a
// specific label rather than read a paragraph.

import Foundation
import Vision
import AppKit

struct Options {
    var path = ""
    var json = false
    var languages = ["zh-Hans", "en-US"]
    var minConfidence: Float = 0.0
}

func fail(_ message: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(code)
}

func parseArgs() -> Options {
    var opts = Options()
    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    while i < args.count {
        let a = args[i]
        switch a {
        case "--json":
            opts.json = true
        case "--lang", "-l":
            i += 1
            guard i < args.count else { fail("--lang needs a value", code: 2) }
            opts.languages = args[i].split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
        case "--min-confidence":
            i += 1
            guard i < args.count, let v = Float(args[i]) else { fail("--min-confidence needs a number", code: 2) }
            opts.minConfidence = v
        case "-h", "--help":
            print("""
            usage: ocr <image> [--json] [--lang zh-Hans,en-US] [--min-confidence 0.5]

            Reads text out of an image using the macOS Vision framework.
            Default output is plain text, one recognised line per row.
            --json adds confidence and a normalised box per line.
            """)
            exit(0)
        default:
            if a.hasPrefix("-") { fail("unknown option \(a)", code: 2) }
            if opts.path.isEmpty { opts.path = a } else { fail("only one image at a time", code: 2) }
        }
        i += 1
    }
    if opts.path.isEmpty { fail("usage: ocr <image> [--json]", code: 2) }
    return opts
}

let opts = parseArgs()

// Expand ~ because the shell wrapper passes the argument through untouched.
let expanded = (opts.path as NSString).expandingTildeInPath
guard FileManager.default.fileExists(atPath: expanded) else {
    fail("no such file: \(opts.path)")
}
guard let image = NSImage(contentsOfFile: expanded),
      let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fail("cannot decode image: \(opts.path)")
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
// Vision silently ignores languages it does not have, so passing both is safe.
request.recognitionLanguages = opts.languages

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([request])
} catch {
    fail("recognition failed: \(error.localizedDescription)")
}

let observations = request.results ?? []
if observations.isEmpty {
    if opts.json {
        print("[]")
    } else {
        FileHandle.standardError.write("no text found\n".data(using: .utf8)!)
    }
    exit(0)
}

if opts.json {
    var rows: [[String: Any]] = []
    for obs in observations {
        guard let top = obs.topCandidates(1).first else { continue }
        if top.confidence < opts.minConfidence { continue }
        let box = obs.boundingBox // normalised, origin bottom-left
        rows.append([
            "text": top.string,
            "confidence": Double(round(Double(top.confidence) * 1000) / 1000),
            "box": [
                "x": Double(round(box.origin.x * 1000) / 1000),
                "y": Double(round(box.origin.y * 1000) / 1000),
                "w": Double(round(box.size.width * 1000) / 1000),
                "h": Double(round(box.size.height * 1000) / 1000),
            ],
        ])
    }
    let data = try! JSONSerialization.data(withJSONObject: rows, options: [.prettyPrinted, .sortedKeys])
    print(String(data: data, encoding: .utf8)!)
} else {
    for obs in observations {
        guard let top = obs.topCandidates(1).first else { continue }
        if top.confidence < opts.minConfidence { continue }
        print(top.string)
    }
}
