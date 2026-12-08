// Draws the app icon: a stack of slides under a stage spotlight, on a graphite tile.
//
//     swift scripts/make-icon.swift <out.png> [size]
//
// scripts/build-app.sh turns the 1024 px PNG into AppIcon.icns.
import AppKit
import CoreGraphics

let args = CommandLine.arguments
let out = URL(fileURLWithPath: args.count > 1 ? args[1] : "icon-1024.png")
let px = args.count > 2 ? Int(args[2]) ?? 1024 : 1024

let space = CGColorSpace(name: CGColorSpace.sRGB)!
guard let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fatalError("no context") }
let k = CGFloat(px) / 1024
ctx.scaleBy(x: k, y: k)
ctx.interpolationQuality = .high

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255, alpha: a)
}
func gradient(_ stops: [(UInt32, CGFloat, CGFloat)]) -> CGGradient {
    CGGradient(colorsSpace: space, colors: stops.map { rgb($0.0, $0.1) } as CFArray, locations: stops.map { $0.2 })!
}
func rounded(_ r: CGRect, _ radius: CGFloat) -> CGPath { CGPath(roundedRect: r, cornerWidth: radius, cornerHeight: radius, transform: nil) }

// Tile on the macOS icon grid: 824 px with room for the shadow.
let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
let tilePath = rounded(tile, 186)

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 30, color: rgb(0x000000, 0.38))
ctx.addPath(tilePath); ctx.setFillColor(rgb(0x16161A)); ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(tilePath); ctx.clip()

// Graphite, lighter at the top.
ctx.drawLinearGradient(gradient([(0x34343C, 1, 0), (0x1B1B20, 1, 0.55), (0x0C0C0F, 1, 1)]),
                       start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 100), options: [])

// The spotlight: a soft beam from above, widening onto the stage.
ctx.saveGState()
let beam = CGMutablePath()
beam.move(to: CGPoint(x: 446, y: 940)); beam.addLine(to: CGPoint(x: 578, y: 940))
beam.addLine(to: CGPoint(x: 840, y: 210)); beam.addLine(to: CGPoint(x: 184, y: 210)); beam.closeSubpath()
ctx.addPath(beam); ctx.clip()
ctx.drawLinearGradient(gradient([(0xFFF4E8, 0.22, 0), (0xFFF4E8, 0.07, 0.6), (0xFFF4E8, 0, 1)]),
                       start: CGPoint(x: 512, y: 940), end: CGPoint(x: 512, y: 210), options: [])
ctx.restoreGState()
ctx.drawRadialGradient(gradient([(0xFFFFFF, 0.28, 0), (0xFFFFFF, 0, 1)]),
                       startCenter: CGPoint(x: 512, y: 930), startRadius: 0,
                       endCenter: CGPoint(x: 512, y: 930), endRadius: 150, options: [])

// Warm light pooling on the stage floor.
ctx.saveGState()
ctx.translateBy(x: 512, y: 236); ctx.scaleBy(x: 1, y: 0.16)
ctx.drawRadialGradient(gradient([(0xFF6A3D, 0.55, 0), (0xE9311A, 0.18, 0.55), (0xE9311A, 0, 1)]),
                       startCenter: .zero, startRadius: 0, endCenter: .zero, endRadius: 330, options: [])
ctx.restoreGState()

// Slides behind: glass cards stepping back.
let w: CGFloat = 540, h = w * 9 / 16, cx: CGFloat = 512, cy: CGFloat = 470
for (i, (dy, s, a)) in [(118.0, 0.78, 0.10), (62.0, 0.89, 0.17)].enumerated() {
    let cw = w * CGFloat(s), ch = h * CGFloat(s)
    let r = CGRect(x: cx - cw / 2, y: cy + CGFloat(dy) - ch / 2 + ch * 0.12, width: cw, height: ch)
    let p = rounded(r, 34 * CGFloat(s))
    ctx.addPath(p); ctx.setFillColor(rgb(0xFFFFFF, CGFloat(a))); ctx.fillPath()
    ctx.addPath(p); ctx.setStrokeColor(rgb(0xFFFFFF, i == 0 ? 0.12 : 0.2)); ctx.setLineWidth(2); ctx.strokePath()
}

// The slide on stage.
let front = CGRect(x: cx - w / 2, y: cy - h / 2, width: w, height: h)
let frontPath = rounded(front, 38)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -22), blur: 46, color: rgb(0x000000, 0.5))
ctx.addPath(frontPath); ctx.setFillColor(rgb(0xE9311A)); ctx.fillPath()
ctx.restoreGState()
ctx.saveGState()
ctx.addPath(frontPath); ctx.clip()
ctx.drawLinearGradient(gradient([(0xFF8A4C, 1, 0), (0xF45A2C, 1, 0.45), (0xD9261A, 1, 1)]),
                       start: CGPoint(x: front.minX, y: front.maxY), end: CGPoint(x: front.maxX, y: front.minY), options: [])
// A sheen across the top edge.
ctx.drawLinearGradient(gradient([(0xFFFFFF, 0.28, 0), (0xFFFFFF, 0, 0.35)]),
                       start: CGPoint(x: cx, y: front.maxY), end: CGPoint(x: cx, y: front.minY), options: [])
ctx.restoreGState()
ctx.addPath(rounded(front.insetBy(dx: 1, dy: 1), 37)); ctx.setStrokeColor(rgb(0xFFFFFF, 0.28)); ctx.setLineWidth(2); ctx.strokePath()

// On the slide: a title, a subtitle and a rising line, with the presenter's pointer at its tip.
let pad: CGFloat = 50
func bar(_ r: CGRect, _ a: CGFloat) { ctx.addPath(rounded(r, min(r.height, r.width) / 2)); ctx.setFillColor(rgb(0xFFFFFF, a)); ctx.fillPath() }
bar(CGRect(x: front.minX + pad, y: front.maxY - pad - 30, width: 222, height: 30), 0.97)
bar(CGRect(x: front.minX + pad, y: front.maxY - pad - 30 - 26 - 20, width: 150, height: 20), 0.62)
let p0 = CGPoint(x: front.minX + pad + 6, y: front.minY + pad + 18)
let p1 = CGPoint(x: front.maxX - pad - 16, y: front.maxY - pad - 66)
let line = CGMutablePath()
line.move(to: p0)
line.addCurve(to: p1, control1: CGPoint(x: p0.x + 210, y: p0.y - 6), control2: CGPoint(x: p1.x - 170, y: p1.y - 150))
ctx.saveGState()
ctx.addPath(frontPath); ctx.clip()
let area = line.mutableCopy()!
area.addLine(to: CGPoint(x: p1.x, y: front.minY)); area.addLine(to: CGPoint(x: p0.x, y: front.minY)); area.closeSubpath()
ctx.addPath(area); ctx.clip()
ctx.drawLinearGradient(gradient([(0xFFFFFF, 0.17, 0), (0xFFFFFF, 0, 1)]),
                       start: CGPoint(x: 0, y: p1.y), end: CGPoint(x: 0, y: front.minY), options: [])
ctx.restoreGState()
ctx.addPath(line); ctx.setStrokeColor(rgb(0xFFFFFF)); ctx.setLineWidth(15); ctx.setLineCap(.round); ctx.strokePath()
ctx.drawRadialGradient(gradient([(0xFFF6D6, 1, 0), (0xFBBA16, 0.75, 0.3), (0xFBBA16, 0, 1)]),
                       startCenter: p1, startRadius: 0, endCenter: p1, endRadius: 50, options: [])
ctx.addEllipse(in: CGRect(x: p1.x - 16, y: p1.y - 16, width: 32, height: 32)); ctx.setFillColor(rgb(0xFFFFFF)); ctx.fillPath()
ctx.addEllipse(in: CGRect(x: p1.x - 16, y: p1.y - 16, width: 32, height: 32)); ctx.setStrokeColor(rgb(0xFBBA16)); ctx.setLineWidth(5); ctx.strokePath()

// A fine light edge around the tile.
ctx.restoreGState()
ctx.addPath(rounded(tile.insetBy(dx: 1.5, dy: 1.5), 184.5))
ctx.setStrokeColor(rgb(0xFFFFFF, 0.10)); ctx.setLineWidth(3); ctx.strokePath()

guard let image = ctx.makeImage(),
      let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { fatalError("no image") }
try png.write(to: out)
print("wrote \(out.path) (\(px) px)")
