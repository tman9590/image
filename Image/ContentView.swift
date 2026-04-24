//
//  ContentView.swift
//  Image
//
//  Created by Trey on 4/23/26.
//

import SwiftUI
import CoreML
import Vision
import PhotosUI
import UniformTypeIdentifiers

#if canImport(UIKit)
import UIKit
typealias PlatformImage = UIImage
#elseif canImport(AppKit)
import AppKit
typealias PlatformImage = NSImage
#endif

enum AnalysisMode: String, CaseIterable {
    case classify = "Classify"
    case detect = "Detect"
}

struct ContentView: View {
    @State private var selectedItem: PhotosPickerItem? = nil
    @State private var selectedImage: PlatformImage? = nil
    @State private var isClassifying = false
    @State private var classification: String = ""
    @State private var errorMessage: String? = nil
    @State private var isDropTargeted = false
    @State private var analysisMode: AnalysisMode = .classify

    private let classifier = ImageClassificationService()
    private let detector = ObjectDetectionService()

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Group {
                    if let image = selectedImage {
                        #if canImport(UIKit)
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFit()
                            .frame(maxHeight: 300)
                            .cornerRadius(12)
                            .overlay(
                                RoundedRectangle(cornerRadius: 12)
                                    .stroke(.secondary, lineWidth: 1)
                            )
                            .accessibilityLabel("Selected image to classify")
                        #else
                        Image(nsImage: image)
                            .resizable()
                            .scaledToFit()
                            .frame(maxHeight: 300)
                            .cornerRadius(12)
                            .overlay(
                                RoundedRectangle(cornerRadius: 12)
                                    .stroke(.secondary, lineWidth: 1)
                            )
                            .accessibilityLabel("Selected image to classify")
                        #endif
                    } else {
                        ZStack {
                            RoundedRectangle(cornerRadius: 12)
                                .fill(isDropTargeted ? Color.accentColor.opacity(0.1) : Color.secondary.opacity(0.1))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12)
                                        .strokeBorder(
                                            isDropTargeted ? Color.accentColor : Color.secondary.opacity(0.4),
                                            style: StrokeStyle(lineWidth: 2, dash: [8])
                                        )
                                )
                            VStack(spacing: 8) {
                                Image(systemName: isDropTargeted ? "arrow.down.doc.fill" : "photo.on.rectangle.angled")
                                    .font(.system(size: 40))
                                    .foregroundStyle(isDropTargeted ? Color.accentColor : Color.secondary)
                                Text("Drop an image here or pick one below")
                                    .foregroundStyle(isDropTargeted ? Color.accentColor : Color.secondary)
                            }
                            .padding(24)
                        }
                        .frame(height: 220)
                        .accessibilityLabel("Drop zone for images")
                    }
                }
                .onDrop(of: [.image], isTargeted: $isDropTargeted) { providers in
                    handleDrop(providers: providers)
                }
                .padding(.horizontal)

                Picker("Mode", selection: $analysisMode) {
                    ForEach(AnalysisMode.allCases, id: \.self) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .onChange(of: analysisMode) {
                    classification = ""
                    errorMessage = nil
                }

                PhotosPicker(selection: $selectedItem, matching: .images, photoLibrary: .shared()) {
                    Label("Choose Photo", systemImage: "photo.on.rectangle")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .padding(.horizontal)
                .onChange(of: selectedItem) {
                    Task { await loadImage(from: selectedItem) }
                }

                Button {
                    Task { await analyzeImage() }
                } label: {
                    if isClassifying {
                        ProgressView()
                            .progressViewStyle(.circular)
                            .tint(.white)
                            .frame(maxWidth: .infinity)
                    } else {
                        Label(
                            analysisMode == .classify ? "Classify Image" : "Detect Objects",
                            systemImage: analysisMode == .classify ? "wand.and.stars" : "viewfinder"
                        )
                        .frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(selectedImage == nil || isClassifying)
                .padding(.horizontal)

                if let errorMessage {
                    Text(errorMessage)
                        .foregroundStyle(.red)
                        .font(.footnote)
                        .padding(.horizontal)
                        .multilineTextAlignment(.center)
                }

                if !classification.isEmpty {
                    VStack(spacing: 6) {
                        Text(analysisMode == .classify ? "Classification" : "Detected Objects")
                            .font(.headline)
                        Text(classification)
                            .font(.body)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal)
                    }
                    .padding(.top, 8)
                }

                Spacer()
            }
            .navigationTitle("Image Analyzer")
        }
    }

    private func handleDrop(providers: [NSItemProvider]) -> Bool {
        guard let provider = providers.first else { return false }
        #if canImport(UIKit)
        provider.loadObject(ofClass: UIImage.self) { image, _ in
            if let image = image as? UIImage {
                DispatchQueue.main.async {
                    selectedImage = image
                    classification = ""
                    errorMessage = nil
                }
            }
        }
        #else
        provider.loadObject(ofClass: NSImage.self) { image, _ in
            if let image = image as? NSImage {
                DispatchQueue.main.async {
                    selectedImage = image
                    classification = ""
                    errorMessage = nil
                }
            }
        }
        #endif
        return true
    }

    private func loadImage(from item: PhotosPickerItem?) async {
        classification = ""
        errorMessage = nil
        guard let item else { return }
        do {
            if let data = try await item.loadTransferable(type: Data.self) {
                #if canImport(UIKit)
                if let img = UIImage(data: data) {
                    await MainActor.run { self.selectedImage = img }
                } else {
                    await MainActor.run { self.errorMessage = "Couldn't load the selected image." }
                }
                #else
                if let img = NSImage(data: data) {
                    await MainActor.run { self.selectedImage = img }
                } else {
                    await MainActor.run { self.errorMessage = "Couldn't load the selected image." }
                }
                #endif
            } else {
                await MainActor.run { self.errorMessage = "Couldn't load the selected image." }
            }
        } catch {
            await MainActor.run { self.errorMessage = error.localizedDescription }
        }
    }

    private func analyzeImage() async {
        guard let image = selectedImage else { return }
        isClassifying = true
        errorMessage = nil
        classification = ""
        do {
            let result: String
            switch analysisMode {
            case .classify:
                result = try await classifier.classify(image: image)
            case .detect:
                result = try await detector.detect(image: image)
            }
            await MainActor.run { self.classification = result }
        } catch {
            await MainActor.run { self.errorMessage = error.localizedDescription }
        }
        isClassifying = false
    }
}

// MARK: - Image Classification Service (ResNet50 via Vision)

final class ImageClassificationService {
    enum ClassifierError: Error, LocalizedError {
        case modelUnavailable
        case requestFailed
        case noResults

        var errorDescription: String? {
            switch self {
            case .modelUnavailable: return "Failed to load the FastViT model."
            case .requestFailed: return "Failed to process the image."
            case .noResults: return "No classification results."
            }
        }
    }

    private lazy var vnModel: VNCoreMLModel? = {
        guard let model = try? FastViTMA36F16(configuration: MLModelConfiguration()) else { return nil }
        return try? VNCoreMLModel(for: model.model)
    }()

    func classify(image: PlatformImage) async throws -> String {
        guard let vnModel else { throw ClassifierError.modelUnavailable }
        guard let cgImg = cgImage(from: image) else { throw ClassifierError.requestFailed }

        let observations: [VNClassificationObservation] = try await withCheckedThrowingContinuation { continuation in
            let request = VNCoreMLRequest(model: vnModel) { request, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }
                let results = (request.results as? [VNClassificationObservation]) ?? []
                continuation.resume(returning: results)
            }
            request.imageCropAndScaleOption = .centerCrop

            do {
                let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
                try handler.perform([request])
            } catch {
                continuation.resume(throwing: error)
            }
        }

        guard !observations.isEmpty else { throw ClassifierError.noResults }

        return observations.prefix(3)
            .filter { $0.confidence > 0.01 }
            .map { obs in
                let percent = String(format: "%.1f%%", obs.confidence * 100)
                return "\(obs.identifier) (\(percent))"
            }
            .joined(separator: "\n")
    }

    private func cgImage(from image: PlatformImage) -> CGImage? {
        #if canImport(UIKit)
        return image.cgImage
        #else
        var rect = CGRect(origin: .zero, size: image.size)
        return image.cgImage(forProposedRect: &rect, context: nil, hints: nil)
        #endif
    }
}

// MARK: - Detection Config (loaded from config.json)

struct DetectionConfig: Decodable {
    let model: ModelConfig
    let inference: InferenceConfig
    let classes: ClassesConfig

    struct ModelConfig: Decodable {
        let name: String
        let version: String
        let output: OutputConfig

        struct OutputConfig: Decodable {
            let shape: [Int]
        }
    }

    struct InferenceConfig: Decodable {
        let confidenceThreshold: Float
        let iouThreshold: Float

        enum CodingKeys: String, CodingKey {
            case confidenceThreshold = "confidence_threshold"
            case iouThreshold = "iou_threshold"
        }
    }

    struct ClassesConfig: Decodable {
        let count: Int
        let names: [String]
    }

    static func load() -> DetectionConfig? {
        guard let url = Bundle.main.url(forResource: "config", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(DetectionConfig.self, from: data)
    }
}

// MARK: - Object Detection Service (YOLO26x via config.json)

final class ObjectDetectionService {
    enum DetectorError: Error, LocalizedError {
        case modelUnavailable
        case configUnavailable
        case requestFailed
        case noResults

        var errorDescription: String? {
            switch self {
            case .modelUnavailable: return "Failed to load the YOLO26 model."
            case .configUnavailable: return "Failed to load config.json."
            case .requestFailed: return "Failed to process the image."
            case .noResults: return "No objects detected in this image."
            }
        }
    }

    private lazy var model: yolo26x? = {
        try? yolo26x(configuration: MLModelConfiguration())
    }()

    private lazy var config: DetectionConfig? = DetectionConfig.load()

    func detect(image: PlatformImage) async throws -> String {
        guard let model else { throw DetectorError.modelUnavailable }
        guard let config else { throw DetectorError.configUnavailable }
        guard let cgImg = cgImage(from: image) else { throw DetectorError.requestFailed }

        let input = try yolo26xInput(imageWith: cgImg)
        let output = try await model.prediction(input: input)

        let results = output.var_2187
        let numDetections = results.shape[1].intValue
        let confThreshold = config.inference.confidenceThreshold

        var classCounts: [Int: Int] = [:]
        var classMaxConf: [Int: Float] = [:]

        for i in 0..<numDetections {
            let conf = results[[0, NSNumber(value: i), 4]].floatValue
            if conf < confThreshold { continue }
            let classId = Int(results[[0, NSNumber(value: i), 5]].floatValue)
            classCounts[classId, default: 0] += 1
            classMaxConf[classId] = max(classMaxConf[classId, default: 0], conf)
        }

        guard !classCounts.isEmpty else { throw DetectorError.noResults }

        let sorted = classCounts.sorted { a, b in
            if a.value != b.value { return a.value > b.value }
            return (classMaxConf[a.key] ?? 0) > (classMaxConf[b.key] ?? 0)
        }

        let labels = config.classes.names
        return sorted.prefix(10).map { classIdx, count in
            let label = classIdx < labels.count ? labels[classIdx] : "object"
            let conf = String(format: "%.0f%%", (classMaxConf[classIdx] ?? 0) * 100)
            return count > 1 ? "\(count)× \(label) (\(conf))" : "\(label) (\(conf))"
        }.joined(separator: "\n")
    }

    private func cgImage(from image: PlatformImage) -> CGImage? {
        #if canImport(UIKit)
        return image.cgImage
        #else
        var rect = CGRect(origin: .zero, size: image.size)
        return image.cgImage(forProposedRect: &rect, context: nil, hints: nil)
        #endif
    }
}

#Preview {
    ContentView()
}
