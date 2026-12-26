import AppKit

let folder = URL(fileURLWithPath: CommandLine.arguments[1])
for sz in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let n = sz * scale
        let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: n, pixelsHigh: n, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        let ctx = NSGraphicsContext(bitmapImageRep: rep)!
        NSGraphicsContext.current = ctx
        ctx.cgContext.scaleBy(x: CGFloat(n) / 1024, y: CGFloat(n) / 1024)
        let frame = NSRect(x: 91, y: 91, width: 842, height: 842)
        let tile = NSBezierPath(roundedRect: frame, xRadius: 186, yRadius: 186)
        let shadow = NSShadow()
        shadow.shadowBlurRadius = 28
        shadow.shadowOffset = NSSize(width: 0, height: -15)
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
        NSGraphicsContext.saveGraphicsState()
        shadow.set()
        NSColor.black.setFill()
        tile.fill()
        NSGraphicsContext.restoreGraphicsState()
        NSGradient(colors: [
            NSColor(srgbRed: 0.15, green: 0.79, blue: 1, alpha: 1),
            NSColor(srgbRed: 0.1, green: 0.36, blue: 0.98, alpha: 1),
            NSColor(srgbRed: 0.21, green: 0.09, blue: 0.67, alpha: 1),
        ])!.draw(in: tile, angle: -65)
        NSColor.white.withAlphaComponent(0.35).setStroke()
        tile.lineWidth = 6
        tile.stroke()
        let nodes = [NSPoint(x: 283, y: 381), NSPoint(x: 512, y: 673), NSPoint(x: 741, y: 381)]
        let link = NSBezierPath()
        link.move(to: nodes[0])
        link.line(to: nodes[1])
        link.line(to: nodes[2])
        link.lineWidth = 68
        link.lineJoinStyle = .round
        NSColor.white.setStroke()
        link.stroke()
        let base = NSBezierPath()
        base.move(to: nodes[0])
        base.line(to: nodes[2])
        base.lineWidth = 50
        NSColor.white.withAlphaComponent(0.42).setStroke()
        base.stroke()
        for (i, p) in nodes.enumerated() {
            NSColor.white.setFill()
            NSBezierPath(ovalIn: NSRect(x: p.x - 100, y: p.y - 100, width: 200, height: 200)).fill()
            NSColor(srgbRed: 0.12, green: i == 1 ? 0.74 : 0.32, blue: 0.94, alpha: 1).setFill()
            NSBezierPath(ovalIn: NSRect(x: p.x - 45, y: p.y - 45, width: 90, height: 90)).fill()
        }
        NSGraphicsContext.restoreGraphicsState()
        let file = "icon_\(sz)x\(sz)" + (scale == 2 ? "@2x" : "") + ".png"
        try rep.representation(using: .png, properties: [:])!.write(to: folder.appending(path: file))
    }
}
