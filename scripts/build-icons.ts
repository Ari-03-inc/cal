/*
 * Regenerates Cal's static app icons across Mac, iOS, and the root SVG from one
 * Option C design: an amber-to-orange calendar tile ("31") with twin binder pills,
 * a subtle bottom page edge, a thin rim, and a header bar that blends with the mode (white
 * in Light Mode, dark in Dark Mode). While the Mac app runs, its Dock icon is drawn by
 * `apps/desktop/src/renderer/src/lib/dockIcon.ts` in the same design.
 *
 * Run: `bun scripts/build-icons.ts` (requires macOS with Swift and Xcode `iconutil`).
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

const run = (command: string[], cwd = root) => {
  const result = Bun.spawnSync(command, { cwd, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed (${result.exitCode})`);
};

// Swift CoreGraphics + AppKit renderer: draws real SF Pro Display numerals and
// continuous rounded geometry at exact pixel resolutions with zero extra packages.
const SWIFT_RENDERER = String.raw`
import AppKit
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum Mode: String {
  case light
  case dark
  case tinted
}

struct Config {
  let mode: Mode
  let size: Int
  let insetRatio: CGFloat // 0 for full-bleed (iOS / Icon Composer), ~0.097 for legacy macOS .icns
  let rounded: Bool
  let outPath: String
}

let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

func color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0) -> CGColor {
  CGColor(colorSpace: srgb, components: [r / 255.0, g / 255.0, b / 255.0, a])!
}

func render(_ cfg: Config) {
  let px = cfg.size
  // Opaque RGB (no alpha channel) for full-bleed iOS / Icon Composer PNGs;
  // premultiplied RGBA for rounded legacy macOS .icns assets.
  let bitmapInfo: UInt32 = cfg.rounded
    ? CGImageAlphaInfo.premultipliedLast.rawValue
    : CGImageAlphaInfo.noneSkipLast.rawValue

  guard let ctx = CGContext(
    data: nil,
    width: px,
    height: px,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: srgb,
    bitmapInfo: bitmapInfo
  ) else {
    fputs("Failed to create sRGB CGContext\n", stderr)
    exit(1)
  }

  ctx.setAllowsAntialiasing(true)
  ctx.setShouldAntialias(true)
  ctx.interpolationQuality = .high

  // Flip to top-left origin matching SVG coordinates (0..256 viewBox).
  ctx.translateBy(x: 0, y: CGFloat(px))
  ctx.scaleBy(x: 1, y: -1)

  let canvas = CGFloat(px)
  let inset = canvas * cfg.insetRatio
  let side = canvas - inset * 2
  let scale = side / 256.0

  // Subtle drop shadow for legacy macOS .icns (inset > 0).
  if cfg.insetRatio > 0 && cfg.rounded {
    ctx.saveGState()
    ctx.setShadow(
      offset: CGSize(width: 0, height: 6 * scale),
      blur: 14 * scale,
      color: color(0, 0, 0, 0.28)
    )
    let shadowRect = CGRect(x: inset, y: inset, width: side, height: side)
    let shadowPath = CGPath(roundedRect: shadowRect, cornerWidth: 56 * scale, cornerHeight: 56 * scale, transform: nil)
    ctx.setFillColor(color(180, 83, 9, 1))
    ctx.addPath(shadowPath)
    ctx.fillPath()
    ctx.restoreGState()
  }

  ctx.saveGState()
  ctx.translateBy(x: inset, y: inset)
  ctx.scaleBy(x: scale, y: scale)

  let bounds = CGRect(x: 0, y: 0, width: 256, height: 256)
  if cfg.rounded {
    let clipPath = CGPath(roundedRect: bounds, cornerWidth: 56, cornerHeight: 56, transform: nil)
    ctx.addPath(clipPath)
    ctx.clip()
  } else {
    ctx.clip(to: bounds)
  }

  // Palette per mode (exact sRGB values matching Option C).
  let baseBottom: CGColor
  let gradTop: CGColor
  let gradBottom: CGColor
  let headerFill: CGColor
  let pillFill: CGColor
  let textColor: NSColor
  let rimColor: CGColor

  switch cfg.mode {
  case .light:
    baseBottom = color(180, 83, 9)           // #b45309
    gradTop = color(245, 158, 11)            // #f59e0b
    gradBottom = color(217, 119, 6)          // #d97706
    headerFill = color(255, 255, 255)        // #ffffff
    pillFill = color(217, 119, 6)            // #d97706
    textColor = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
    rimColor = color(255, 255, 255, 0.45)
  case .dark:
    baseBottom = color(180, 83, 9)           // #b45309
    gradTop = color(245, 158, 11)            // #f59e0b
    gradBottom = color(217, 119, 6)          // #d97706
    headerFill = color(24, 24, 27)           // #18181b
    pillFill = color(245, 158, 11)           // #f59e0b
    textColor = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
    rimColor = color(24, 24, 27, 0.36)
  case .tinted:
    // Monochrome grayscale for iOS tinted home screen.
    baseBottom = color(70, 70, 74)
    gradTop = color(132, 132, 138)
    gradBottom = color(102, 102, 108)
    headerFill = color(242, 242, 247)
    pillFill = color(92, 92, 98)
    textColor = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
    rimColor = color(255, 255, 255, 0.30)
  }

  // 1. Stacked bottom page edge.
  ctx.setFillColor(baseBottom)
  ctx.fill(bounds)

  // 2. Main amber-to-orange calendar body.
  ctx.saveGState()
  let bodyRect = CGRect(x: 0, y: 0, width: 256, height: 240)
  let bodyPath = cfg.rounded
    ? CGPath(roundedRect: bodyRect, cornerWidth: 46, cornerHeight: 46, transform: nil)
    : CGPath(roundedRect: CGRect(x: 0, y: -46, width: 256, height: 286), cornerWidth: 40, cornerHeight: 40, transform: nil)
  ctx.addPath(bodyPath)
  ctx.clip()
  let gradient = CGGradient(
    colorsSpace: srgb,
    colors: [gradTop, gradBottom] as CFArray,
    locations: [0.0, 1.0]
  )!
  ctx.drawLinearGradient(gradient, start: CGPoint(x: 0, y: 0), end: CGPoint(x: 0, y: 240), options: [])
  ctx.restoreGState()

  // 3. Calendar header bar + twin binder pills.
  ctx.setFillColor(headerFill)
  ctx.fill(CGRect(x: 0, y: 0, width: 256, height: 60))

  ctx.setFillColor(pillFill)
  for x in [72.0, 166.0] {
    let pill = CGPath(roundedRect: CGRect(x: x, y: 18, width: 18, height: 26), cornerWidth: 9, cornerHeight: 9, transform: nil)
    ctx.addPath(pill)
    ctx.fillPath()
  }

  // 4. Crisp "31" numeral in SF Pro Display Semibold.
  ctx.saveGState()
  let font = NSFont.systemFont(ofSize: 130, weight: .semibold)
  let attrs: [NSAttributedString.Key: Any] = [
    .font: font,
    .foregroundColor: textColor,
    .kern: -4.0,
  ]
  let attrStr = NSAttributedString(string: "31", attributes: attrs)
  let line = CTLineCreateWithAttributedString(attrStr)
  let typographicBounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
  let x = (256.0 - typographicBounds.width) / 2.0 - typographicBounds.origin.x
  // Center optically inside the orange area (y = 60..240, center = 150).
  let opticalCenterY: CGFloat = 151.0
  let baselineY = opticalCenterY + typographicBounds.height / 2.0 + typographicBounds.origin.y

  // CoreText draws upright in standard (unflipped) Y-up coordinates.
  ctx.translateBy(x: x, y: baselineY)
  ctx.scaleBy(x: 1, y: -1)
  ctx.textPosition = .zero
  CTLineDraw(line, ctx)
  ctx.restoreGState()

  // 5. Thin inner rim aligned with the macOS / iOS squircle silhouette.
  let rimRect = CGRect(x: 4, y: 4, width: 248, height: 248)
  let rimPath = CGPath(roundedRect: rimRect, cornerWidth: 52, cornerHeight: 52, transform: nil)
  ctx.setStrokeColor(rimColor)
  ctx.setLineWidth(8)
  ctx.addPath(rimPath)
  ctx.strokePath()

  ctx.restoreGState()

  guard let image = ctx.makeImage(),
        let dest = CGImageDestinationCreateWithURL(
          URL(fileURLWithPath: cfg.outPath) as CFURL,
          UTType.png.identifier as CFString,
          1,
          nil
        ) else {
    fputs("Failed to encode PNG\n", stderr)
    exit(1)
  }
  CGImageDestinationAddImage(dest, image, nil)
  if !CGImageDestinationFinalize(dest) {
    fputs("Failed to write PNG\n", stderr)
    exit(1)
  }
}

let args = CommandLine.arguments
guard args.count == 6,
      let mode = Mode(rawValue: args[1]),
      let size = Int(args[2]),
      let inset = Double(args[3]) else {
  fputs("Usage: render <light|dark|tinted> <size> <insetRatio> <rounded:0|1> <outPath>\n", stderr)
  exit(1)
}
render(Config(mode: mode, size: size, insetRatio: CGFloat(inset), rounded: args[4] == "1", outPath: args[5]))
`;

// Canonical SVG matching Option C, for the README, About and the update prompt: light
// (white header) by default, dark when the page shows through <img> prefers it.
const ROOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <title>Cal</title>
  <style>
    .header { fill: #ffffff; }
    .pill { fill: #d97706; }
    .rim { stroke: rgba(255, 255, 255, 0.45); }
    @media (prefers-color-scheme: dark) {
      .header { fill: #18181b; }
      .pill { fill: #f59e0b; }
      .rim { stroke: rgba(24, 24, 27, 0.36); }
    }
  </style>
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f59e0b"/>
      <stop offset="100%" stop-color="#d97706"/>
    </linearGradient>
    <clipPath id="squircle">
      <rect width="256" height="256" rx="56"/>
    </clipPath>
  </defs>
  <g clip-path="url(#squircle)">
    <rect width="256" height="256" fill="#b45309"/>
    <rect x="0" y="0" width="256" height="240" rx="46" fill="url(#bg)"/>
    <rect class="header" width="256" height="60"/>
    <rect class="pill" x="72" y="18" width="18" height="26" rx="9"/>
    <rect class="pill" x="166" y="18" width="18" height="26" rx="9"/>
    <text x="128" y="198" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif" font-size="130" font-weight="600" letter-spacing="-4" fill="#ffffff">31</text>
    <rect class="rim" x="4" y="4" width="248" height="248" rx="52" fill="none" stroke-width="8"/>
  </g>
</svg>
`;

// The light icon, full bleed: the source of the iOS icon.png.
const MOBILE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <title>Cal</title>
  <!-- Full-bleed source of icon.png (iOS applies the squircle mask). -->
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f59e0b"/>
      <stop offset="100%" stop-color="#d97706"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" fill="#b45309"/>
  <rect x="0" y="-46" width="256" height="286" rx="40" fill="url(#bg)"/>
  <rect width="256" height="60" fill="#ffffff"/>
  <rect x="72" y="18" width="18" height="26" rx="9" fill="#d97706"/>
  <rect x="166" y="18" width="18" height="26" rx="9" fill="#d97706"/>
  <text x="128" y="198" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif" font-size="130" font-weight="600" letter-spacing="-4" fill="#ffffff">31</text>
  <rect x="4" y="4" width="248" height="248" rx="52" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="8"/>
</svg>
`;

// Apple Icon Composer (.icon) manifest compiled by electron-builder 26 via Xcode actool
// into Assets.car (Light Mode white bar + Dark Mode dark bar) and fallback Icon.icns.
// Formatted to match Biome so `bun run icons` produces a clean diff.
const ICON_COMPOSER_JSON = `{
  "fill": {
    "linear-gradient": ["srgb:0.9608,0.6196,0.0431,1.0", "srgb:0.8510,0.4667,0.0235,1.0"]
  },
  "groups": [
    {
      "layers": [
        {
          "glass": false,
          "image-name": "cal-light.png",
          "name": "Cal Light",
          "hidden-specializations": [
            {
              "appearance": "dark",
              "value": true
            }
          ]
        },
        {
          "glass": false,
          "image-name": "cal-dark.png",
          "name": "Cal Dark",
          "hidden-specializations": [
            {
              "value": true
            },
            {
              "appearance": "dark",
              "value": false
            }
          ]
        }
      ],
      "name": "Cal"
    }
  ],
  "supported-platforms": {
    "circles": ["watchOS"],
    "squares": "shared"
  }
}
`;

const tmp = mkdtempSync(join(tmpdir(), "cal-icons-"));
try {
  const swiftSrc = join(tmp, "render.swift");
  const rendererBin = join(tmp, "render");
  writeFileSync(swiftSrc, SWIFT_RENDERER);
  run(["swiftc", "-O", swiftSrc, "-o", rendererBin]);

  // 1. Root & mobile SVGs.
  writeFileSync(join(root, "assets/icon.svg"), ROOT_SVG);
  writeFileSync(join(root, "apps/mobile/assets/icon.svg"), MOBILE_SVG);

  // 2. iOS opaque full-bleed 1024px icons (Light, Dark, Tinted).
  const mobileAssets = join(root, "apps/mobile/assets");
  run([rendererBin, "light", "1024", "0", "0", join(mobileAssets, "icon.png")]);
  run([rendererBin, "dark", "1024", "0", "0", join(mobileAssets, "icon-dark.png")]);
  run([rendererBin, "tinted", "1024", "0", "0", join(mobileAssets, "icon-tinted.png")]);

  // 3. macOS Icon Composer bundle (apps/desktop/build/Cal.icon) for Light + Dark Assets.car.
  const iconBundle = join(root, "apps/desktop/build/Cal.icon");
  rmSync(iconBundle, { recursive: true, force: true });
  mkdirSync(join(iconBundle, "Assets"), { recursive: true });
  cpSync(join(mobileAssets, "icon.png"), join(iconBundle, "Assets/cal-light.png"));
  cpSync(join(mobileAssets, "icon-dark.png"), join(iconBundle, "Assets/cal-dark.png"));
  writeFileSync(join(iconBundle, "icon.json"), ICON_COMPOSER_JSON);

  // 4. Legacy/fallback macOS icon.icns (proper ~10% HIG squircle inset at all 10 sizes).
  const iconset = join(tmp, "Cal.iconset");
  mkdirSync(iconset, { recursive: true });
  const sizes: Array<[string, number]> = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ];
  for (const [name, px] of sizes) {
    run([rendererBin, "light", String(px), "0.09765625", "1", join(iconset, name)]);
  }
  run(["iconutil", "-c", "icns", iconset, "-o", join(root, "apps/desktop/build/icon.icns")]);

  console.log("Generated Option C icons for root SVG, macOS (Cal.icon + icon.icns), and iOS.");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
