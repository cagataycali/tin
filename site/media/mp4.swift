// mp4.swift <frames dir> <count> <fps> <out.mp4>: PNG frames f0.png … f{count-1}.png → an H.264 MP4 (AVFoundation, macOS).
// site/media-run.mjs makes the clip of site/media/arm-clip.tin with it.
import AVFoundation
import AppKit

let a = CommandLine.arguments
let dir = a[1], n = Int(a[2])!, fps = Int32(a[3])!, out = URL(fileURLWithPath: a[4])
try? FileManager.default.removeItem(at: out)
let rep0 = NSImage(contentsOfFile: "\(dir)/f0.png")!.representations[0]
let w = rep0.pixelsWide, h = rep0.pixelsHigh
let writer = try! AVAssetWriter(outputURL: out, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: w, AVVideoHeightKey: h,
  AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 300_000],
])
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB, kCVPixelBufferWidthKey as String: w, kCVPixelBufferHeightKey as String: h,
])
writer.add(input)
writer.startWriting()
writer.startSession(atSourceTime: .zero)
for i in 0..<n {
  let image = NSImage(contentsOfFile: "\(dir)/f\(i).png")!
  var buffer: CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
  CVPixelBufferLockBaseAddress(buffer!, [])
  let ctx = CGContext(data: CVPixelBufferGetBaseAddress(buffer!), width: w, height: h, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer!), space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue)!
  var rect = CGRect(x: 0, y: 0, width: w, height: h)
  ctx.draw(image.cgImage(forProposedRect: &rect, context: nil, hints: nil)!, in: rect)
  CVPixelBufferUnlockBaseAddress(buffer!, [])
  while !input.isReadyForMoreMediaData { usleep(1000) }
  adaptor.append(buffer!, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: fps))
}
input.markAsFinished()
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
if writer.status != .completed { fputs("mp4.swift: \(String(describing: writer.error))\n", stderr); exit(1) }
