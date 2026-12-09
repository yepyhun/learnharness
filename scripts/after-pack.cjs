// electron-builder afterPack hook — macOS icon fallback + Windows fork updater strip.
//
// WHY (owner ruling 2026-10-13): mac.icon is the Icon Composer document
// (build/icon.icon); actool compiles it into Assets.car (the macOS 26
// Liquid Glass render) PLUS a backwards-compat icns — but actool's
// fallback icns caps at 256px (known actool behavior), which looks soft
// at Finder/Launchpad sizes on pre-Tahoe macOS. This hook swaps in the
// hand-packed full-res build/icon.icns (all 10 entries, 16→1024, packed
// via iconutil from the design's PNG exports) AFTER packaging and BEFORE
// signing, so:
//
//   macOS 26+  → Assets.car (CFBundleIconName) — true layered glass icon;
//   older mac  → icon.icns (CFBundleIconFile) — today's full-res flatten.
//
// On win32, local fork builds (`+win.N` in raw package.json) strip packaged
// resources/app-update.yml so the build cannot target upstream feeds. Linux
// builds return immediately (their icon is static build/icon.png).
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function afterPack(context) {
	if (context.electronPlatformName === "win32") {
		const projectDir = context.packager?.info?.projectDir;
		if (projectDir) {
			let forkVersion = null;
			try {
				const rawPkg = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8"));
				if (typeof rawPkg?.version === "string" && /\+win\.\d+$/i.test(rawPkg.version.trim())) {
					forkVersion = rawPkg.version.trim();
				}
			} catch (err) {
				console.warn(`[after-pack] could not inspect package.json for fork app-update.yml strip: ${err?.message ?? err}`);
			}
			if (forkVersion) {
				const updateYml = path.join(context.appOutDir, "resources", "app-update.yml");
				if (fs.existsSync(updateYml)) {
					fs.rmSync(updateYml, { force: true });
					console.log(`[after-pack] stripped fork app-update.yml (${forkVersion}) → ${updateYml}`);
				}
			}
		}
		return;
	}
	if (context.electronPlatformName !== "darwin") return;
	const appBundle = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
	const target = path.join(appBundle, "Contents", "Resources", "icon.icns");
	const source = path.join(context.packager.info.projectDir, "build", "icon.icns");
	fs.copyFileSync(source, target);
	console.log(`[after-pack] pre-Tahoe fallback icns (full-res) → ${target}`);
};
