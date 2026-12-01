import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

if (process.platform !== "darwin") throw new Error("Build the macOS app on a Mac.");

const bundle = resolve("dist/Resonance.app");
const template = resolve("node_modules/electron/dist/Electron.app");
const resources = join(bundle, "Contents", "Resources");
const content = join(resources, "app");
const helperBundle = join(resources, "Resonance Audio.app");
const helper = join(helperBundle, "Contents");
const usage = "Resonance captures system audio locally to apply the equalizer and play it through the selected output.";

mkdirSync("dist", { recursive: true });
rmSync(bundle, { recursive: true, force: true });
execFileSync("ditto", [template, bundle]);
const executables = join(bundle, "Contents", "MacOS");
renameSync(join(executables, "Electron"), join(executables, "Resonance"));
mkdirSync(join(content, "build"), { recursive: true });
mkdirSync(join(content, "desktop"), { recursive: true });
cpSync("build/desktop", join(content, "build", "desktop"), { recursive: true });
cpSync("desktop/static", join(content, "desktop", "static"), { recursive: true });
cpSync("package.json", join(content, "package.json"));
cpSync("desktop/assets/Resonance.icns", join(resources, "Resonance.icns"));

const plist = join(bundle, "Contents", "Info.plist");
for (const [key, value] of Object.entries({
  CFBundleIdentifier: "app.resonance.desktop",
  CFBundleName: "Resonance",
  CFBundleDisplayName: "Resonance",
  CFBundleExecutable: "Resonance",
  CFBundleIconFile: "Resonance.icns",
  CFBundleShortVersionString: "0.1.0",
  CFBundleVersion: "1",
  NSAudioCaptureUsageDescription: usage,
  NSAppleEventsUsageDescription: "Resonance reads the Spotify track, artist, and album for Now Playing. You can share the track and artist with connected MCP clients.",
})) {
  execFileSync("plutil", ["-replace", key, "-string", value, plist]);
}

mkdirSync(join(helper, "MacOS"), { recursive: true });
cpSync("build/ResonanceAudio", join(helper, "MacOS", "ResonanceAudio"));
writeFileSync(join(helper, "Info.plist"), [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0"><dict>',
  "<key>CFBundleIdentifier</key><string>app.resonance.audio</string>",
  "<key>CFBundleName</key><string>Resonance Audio</string>",
  "<key>CFBundleExecutable</key><string>ResonanceAudio</string>",
  "<key>CFBundlePackageType</key><string>APPL</string>",
  "<key>CFBundleVersion</key><string>1</string>",
  "<key>LSUIElement</key><true/>",
  "<key>NSAudioCaptureUsageDescription</key><string>" + usage + "</string>",
  "</dict></plist>",
].join("\n"));
execFileSync("codesign", ["--force", "--sign", "-", helperBundle], { stdio: "inherit" });
execFileSync("codesign", ["--force", "--deep", "--sign", "-", "--preserve-metadata=entitlements,flags", bundle],
  { stdio: "inherit" });

const temporary = mkdtempSync(join(tmpdir(), "resonance-sign-"));
try {
  const entitlements = join(temporary, "Resonance.entitlements");
  const existing = execFileSync("codesign", ["-d", "--entitlements", "-", bundle], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  writeFileSync(entitlements, existing || '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>');
  const appleEvents = "com.apple.security.automation.apple-events";
  const operation = existing.includes("<key>" + appleEvents + "</key>")
    ? "Set :" + appleEvents + " true" : "Add :" + appleEvents + " bool true";
  execFileSync("/usr/libexec/PlistBuddy", ["-c", operation, entitlements]);
  execFileSync("codesign", ["--force", "--sign", "-", "--preserve-metadata=flags", "--entitlements", entitlements, bundle],
    { stdio: "inherit" });
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
console.log(bundle);
