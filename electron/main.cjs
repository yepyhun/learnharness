/**
 * LearnHarness — the Electron shell (wrapper milestone, 2026-09-17).
 *
 * What this process is and is not:
 *   IS:  a thin launcher + security guard around the app's real server —
 *        `next build`'s standalone server.js (Next 16), spawned as a child
 *        on 127.0.0.1 with the BYOK auth file and the LH_DATA_DIR seam.
 *   NOT: a host for any app logic. Everything — teacher turns, extraction,
 *        the graph — runs in the Next server, unchanged.
 *
 * Pattern (fact-checked 2026-09-17 against current Electron 44 / Next 16
 * docs — see .memory release-strategy + electron-wrapper notes):
 *   - spawn via process.execPath + ELECTRON_RUN_AS_NODE=1 (Electron's
 *     bundled Node 24; the runAsNode fuse must stay enabled);
 *   - the server dir ships UNPACKED via extraResources (asar archives are
 *     read-only and native .node/dylib can't dlopen from one);
 *   - all mutable state under userData (never inside the .app bundle —
 *     translocated apps are read-only);
 *   - keys ride the child's ENV, never argv; auth.json (BYOK) is a flat
 *     {VAR: value} JSON map, plaintext, mode 0600 — server-managed since
 *     the auth-keys wave (2026-09-19): the child reads/writes it DIRECTLY
 *     (LH_AUTH_FILE below) and reflects values into its own env. The old
 *     spawn-time env injection retired with that wave — a copy made here
 *     would shadow every settings-page key change until restart.
 */

const { app, BrowserWindow, Menu, ipcMain, nativeTheme, session, shell, dialog, screen } = require("electron");
const { expandAppWindow } = require("./window-expansion.cjs");
const { pickAttachmentPath } = require("./attachment-picker.cjs");
const { attachContextMenu } = require("./context-menu.cjs");
const { createChatGPT, fileStore } = require("./chatgpt.cjs");
const { attachChatGPTChild, trustedSender, chatGPTControl } = require("./chatgpt-ipc.cjs");
const { createSubscriptions, loadSubscriptionSDK } = require("./subscriptions.cjs");
const { attachSubscriptionChild, subscriptionControl } = require("./subscription-ipc.cjs");
const { desktopAPIHeaders } = require("./desktop-api.cjs");
const { pickDesktopPort } = require("./desktop-port.cjs");
const { repointDesktopEntries } = require("./desktop-entry.cjs");
const { shutdownServer, killServerSync } = require("./server-shutdown.cjs");
const { registerUIPreferences } = require("./ui-preferences.cjs");
const { openWebSubscriptionBrowser } = require("./web-subscription-browser.cjs");
const { prepareOutboundProxy, serverProxyEnv } = require("./outbound-proxy.cjs");
const { createHmac, randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

// Mirrors SIDEBAR_AUTOCLOSE in components/sidebar.tsx — keep in sync (the
// renderer owns the number; this is the IPC widen target).
const SIDEBAR_AUTOCLOSE = 928;

const PRODUCT_NAME = "LearnHarness";

// APP NAME → userData (owner, 2026-10-10): the Application Support dir is
// exactly "LearnHarness" in dev AND packaged. Packaged Electron would
// otherwise derive it from package.json "name" (now lowercase
// "learnharness"), and productName metadata alone doesn't reach app.name.
// Must run before the LH_DEV_URL suffix below — dev becomes
// "LearnHarness-dev".
app.setName(PRODUCT_NAME);
// Resolve the saved palette before window creation; renderer reports keep
// it current after live saves. This helper needs no compiled server bundle.
const { normalizeAppearance, themeSourceFor, serverDataDir, resolveDesktopPaths, readAppearance, chromeColors } = require("./appearance-chrome.cjs");
const AUTH_FILE = () => resolveDesktopPaths(process.env, app.getPath("userData"), process.resourcesPath, __dirname).authFile;
const DATA_DIR = () => resolveDesktopPaths(process.env, app.getPath("userData"), process.resourcesPath, __dirname).dataDir;
let appearance = normalizeAppearance(null);

function applyChrome(win) {
	if (win.isDestroyed()) return;
	const colors = chromeColors(appearance);
	win.setBackgroundColor(colors.color);
	if (process.platform !== "darwin") win.setTitleBarOverlay(colors);
}

/** The packaged standalone server (extraResources → Resources/server).
 *  In dev LH_DEV_URL short-circuits everything: no spawn, no packaging —
 *  the window points at the running `next dev` server (full HMR). */
function serverEntry() {
	return resolveDesktopPaths(process.env, app.getPath("userData"), process.resourcesPath, __dirname).serverEntry;
}

// ─── Single instance: two instances would fight over the data dir ─────────
// ─── Browser-service helper (Wave E stage 3, owner 2026-10-10) ────────
// The render engines for agent jobs: PDFs and SVGs rasterize natively
// (pdfjs+Skia, resvg — no browser); DEMOS execute JS and need one. The
// app's own Chromium serves that via this helper — the server spawns
//   <this binary> --browser-service
// and connects over CDP (system Chrome stays the fallback). Handshake:
// the helper prints "BROWSER_SERVICE_CDP <port>" on stdout once the CDP
// endpoint listens. Lifetime: parent IPC disconnect/death = quit.
// MUST run before the single-instance lock — a helper is a second
// instance of this very binary, and before the LH_DEV_URL redirect — the
// helper owns no user data at all.
if (process.argv.includes("--browser-service")) {
	const { waitForBrowserService } = require("./browser-service-readiness.cjs");
	// Own the helper's entire startup lifetime, including the readiness wait.
	const lifetime = new AbortController();
	let fallbackUserDataDir = null;
	const cleanupFallbackProfile = () => {
		if (!fallbackUserDataDir) return;
		const dir = fallbackUserDataDir;
		try {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			fallbackUserDataDir = null;
		} catch {
			if (!fs.existsSync(dir)) fallbackUserDataDir = null;
			/* best effort: retry on process exit if will-quit hit a busy handle */
		}
	};
	const parentClosed = () => {
		lifetime.abort(new Error("browser-service parent IPC disconnected"));
		app.quit();
	};
	(async () => {
		try {
			// Full Windows Electron replaces stdin with synthetic EOF. Use the
			// real Node IPC channel, and refuse to start an unowned helper.
			if (!process.channel || !process.connected) throw new Error("browser-service requires connected parent IPC");
			process.once("disconnect", parentClosed);
			const hasUserDataDir = process.argv.some((arg, index) =>
				(arg.startsWith("--user-data-dir=") && arg.length > "--user-data-dir=".length) ||
				(arg === "--user-data-dir" && typeof process.argv[index + 1] === "string" && process.argv[index + 1].length > 0 && !process.argv[index + 1].startsWith("-")));
			if (!hasUserDataDir) {
				fallbackUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-bs-"));
				app.setPath?.("userData", fallbackUserDataDir);
				app.commandLine.appendSwitch("user-data-dir", fallbackUserDataDir);
				app.once?.("will-quit", cleanupFallbackProfile);
				process.once("exit", cleanupFallbackProfile);
			}
			app.dock?.hide();
			const port = await freePort();
			// Must land before app-ready for Chromium to pick it up.
			app.commandLine.appendSwitch("remote-debugging-port", String(port));
			await app.whenReady();
			// A hidden window keeps the app lifecycle ordinary on every
			// platform (no window-all-closed handler is installed here).
			const win = new BrowserWindow({ show: false });
			await win.loadURL("about:blank");
			// Window load is not a DevTools HTTP readiness barrier. Confirm the
			// endpoint before both production and smoke clients see the handshake.
			await waitForBrowserService(port, { signal: lifetime.signal });
			if (!lifetime.signal.aborted) console.log(`BROWSER_SERVICE_CDP ${port}`);
		} catch (err) {
			if (lifetime.signal.aborted) return; // Parent disconnect is normal.
			cleanupFallbackProfile();
			console.error("browser-service failed:", err);
			app.exit(1);
		}
	})();
} else {
	// Dev shell (LH_DEV_URL) runs BESIDE the packaged app, not instead of it:
	// its own userData so (a) the single-instance lock — checked below — doesn't
	// silently kill it, and (b) it never reads/writes the real app's
	// localStorage, auth.json, or logs. Must run before the lock check.
	if (process.env.LH_DEV_URL) {
		app.setPath("userData", `${app.getPath("userData")}-dev`);
	}

	// The whole normal boot — lock included — lives in this else: a helper is
	// a SECOND instance of this very binary on purpose (the running app owns
	// the lock), so it must never reach this check.
	if (!app.requestSingleInstanceLock()) {
		app.quit();
	} else {
		app.on("second-instance", () => {
			const win = BrowserWindow.getAllWindows()[0];
			if (win) {
				if (win.isMinimized()) win.restore();
				win.focus();
			}
		});
		main().catch((error) => {
			logSync(`startup failed: ${error?.stack ?? error}`);
			killServer();
			app.exit?.(1);
		});
	}
}

let serverProcess = null;
let quitting = false;
let activeStartup = null;
const serverSpawnErrors = new WeakMap();
const serverExits = new WeakMap();
const serverAddrInUse = new WeakSet();
// OS proxy URL for the child when HTTP(S)_PROXY is unset. Env proxies are
// applied inside startServer via serverProxyEnv.
let desktopProxyEnv = {};
let shutdownComplete = false;
let shutdownPromise = null;
let chatgpt = null;
let chatgptChild = null;
let subscriptions = null;
let subscriptionChild = null;
// Per-launch request capability, never OAuth tokens and never renderer state.
let desktopAPISecret = null;
let reopenWindow = null;
const trustedAppWindows = new Set();

// A GUI shell must never die to a stray exception (EPIPE dialogs, a race
// in an event handler): the window + child server are the product, and
// anything main-side is recoverable by logging it. Log-and-continue.
process.on("uncaughtException", (err) => {
	try {
		logSync(`uncaught: ${err?.stack ?? err}`);
	} catch {
		/* nothing left to write to */
	}
});

let stdoutState = "unobserved";

function stopMirroringStdout(err) {
	stdoutState = "broken";
	// The reader disappearing is normal. Keep other sink errors diagnosable
	// without routing them back through the failed sink.
	if (err?.code !== "EPIPE") log(`stdout failed: ${err?.stack ?? err}`);
}

/** A free TCP port (listen(0) → the kernel assigns one). The close→spawn
 *  race is theoretical; localhost ports are rarely contended, and a failed
 *  spawn surfaces in the health check with the child's stderr in the log. */
function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.on("connection", (s) => s.destroy());
		srv.listen(0, "127.0.0.1", () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

/** BYOK keys: auth.json in userData, flat {VAR: value} map, 0600 —
 *  SERVER-MANAGED since the auth-keys wave (2026-09-19). This shell no
 *  longer reads or injects it: the child gets LH_AUTH_FILE below and does
 *  its own read/reflect/write, so a key saved in the settings page takes
 *  effect on the next model call — no restart. Real environment variables
 *  still win over the file inside the child (its documented rule). */

let logStream = null;
let logFilePath = null;

function getLogStream() {
	try {
		const file = path.join(app.getPath("userData"), "logs", "main.log");
		if (logStream && logFilePath === file && !logStream.destroyed) return logStream;
		logStream?.end();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		logFilePath = file;
		const stream = fs.createWriteStream(file, { flags: "a" });
		stream.on("error", () => {
			if (logStream === stream) logStream = null;
		});
		logStream = stream;
		return stream;
	} catch {
		return null;
	}
}

function closeLogStream() {
	if (!logStream) return;
	const stream = logStream;
	logStream = null;
	try {
		stream.end();
	} catch {
		/* best effort */
	}
}

function mirrorStdout(stamp, line) {
	if (stdoutState === "broken") return;
	try {
		if (stdoutState === "unobserved") {
			// A failed pipe can emit an async error instead of throwing.
			// Don't let uncaughtException log back to that pipe (#1512).
			// Observe it only once we actually use the log mirror.
			process.stdout?.on("error", stopMirroringStdout);
			stdoutState = "mirroring";
		}
		console.log(`[lh ${stamp}] ${line}`);
	} catch (err) {
		stopMirroringStdout(err);
	}
}

function appendLogLine(stamp, line) {
	const dir = path.join(app.getPath("userData"), "logs");
	fs.mkdirSync(dir, { recursive: true });
	fs.appendFileSync(path.join(dir, "main.log"), `[${stamp}] ${line}\n`);
}

function log(line) {
	const stamp = new Date().toISOString();
	mirrorStdout(stamp, line);
	// Belt and braces: also append to userData/logs so a misbehaving child
	// can be diagnosed after the window is gone. Best effort only.
	try {
		const stream = getLogStream();
		if (stream) stream.write(`[${stamp}] ${line}\n`);
		else appendLogLine(stamp, line);
	} catch {
		/* best effort */
	}
}

/** Synchronous durable log for crash / fatal / pre-exit paths where the
 *  process may terminate before an async WriteStream buffer flushes. */
function logSync(line) {
	const stamp = new Date().toISOString();
	mirrorStdout(stamp, line);
	try {
		appendLogLine(stamp, line);
	} catch {
		/* best effort */
	}
}

function startServer(port, { onExitCloseManagers = true } = {}) {
	return new Promise((resolve, reject) => {
		const nodeBin = process.env.NODE_BIN || process.execPath;
		const child = spawn(
			nodeBin,
			// macOS: Next's native title setter otherwise checks this Node-mode
			// process in as a foreground app. Windows: Node trusts only its
			// bundled roots by default; also trust the Windows certificate
			// store, as Chromium does, so antivirus HTTPS scanning and
			// corporate TLS inspection keep working.
			process.platform === "darwin"
				? ["--require", path.join(process.resourcesPath, "server-title-guard.cjs"), serverEntry()]
				: process.platform === "win32"
					? ["--use-system-ca", serverEntry()]
					: [serverEntry()],
			{
				cwd: path.dirname(serverEntry()),
				env: {
					...process.env,
					// The child is a new Node 24 process. The flag is what makes
					// its fetch (Grok/Copilot/API calls) honor HTTP(S)_PROXY.
					...serverProxyEnv(process.env),
					...desktopProxyEnv,
					ELECTRON_RUN_AS_NODE: "1",
					NODE_ENV: "production",
					PORT: String(port),
					HOSTNAME: "127.0.0.1", // the server defaults to 0.0.0.0 — never
					LH_DATA_DIR: DATA_DIR(),
					// The auth/keys store — the child reads AND writes this file itself
					// (no env injection anymore: a spawn-time copy would shadow every
					// settings-page key change until restart; env wins over file).
					LH_AUTH_FILE: AUTH_FILE(),
					LH_DESKTOP_SERVER: "1",
					LH_DESKTOP_API_SECRET: desktopAPISecret,
				},
				stdio: ["ignore", "pipe", "pipe", "ipc"],
				windowsHide: true,
			},
		);
		serverProcess = child;
		shutdownComplete = false;
		shutdownPromise = null;
		const ownChatGPTChild = attachChatGPTChild(child, chatgpt);
		const ownSubscriptionChild = attachSubscriptionChild(child, subscriptions);
		chatgptChild = ownChatGPTChild;
		subscriptionChild = ownSubscriptionChild;
		const cleanupChild = () => {
			if (serverProcess === child) serverProcess = null;
			if (chatgptChild === ownChatGPTChild) {
				chatgptChild.dispose();
				chatgptChild = null;
			}
			if (subscriptionChild === ownSubscriptionChild) {
				subscriptionChild.dispose();
				subscriptionChild = null;
			}
			if (onExitCloseManagers) {
				chatgpt?.close();
				subscriptions?.close();
			}
		};
		const fwd = (buf) => buf.toString().trimEnd().split("\n").forEach((l) => l && log(`server: ${l}`));
		child.stdout?.on("data", fwd);
		child.stderr?.on("data", (buf) => {
			const text = buf.toString();
			if (/\bEADDRINUSE\b/i.test(text)) serverAddrInUse.add(child);
			fwd(text);
		});
		child.on("error", (err) => {
			serverSpawnErrors.set(child, err);
			logSync(`server spawn error: ${err?.message ?? err}`);
			cleanupChild();
		});
		child.on("exit", (code, signal) => {
			serverExits.set(child, { code, signal });
			logSync(`server exited (code=${code} signal=${signal})`);
			cleanupChild();
		});
		resolve(child);
	});
}

/** On real Node child_process pipes, "exit" can occasionally fire before the
 *  final stderr chunk is read. Give a live Readable stderr stream a brief
 *  moment to flush EADDRINUSE before deciding not to retry. */
function flushStderrForAddrInUse(child, signal) {
	const stderr = child?.stderr;
	if (!stderr || !stderr.readable || stderr.readableEnded || serverAddrInUse.has(child) || signal?.aborted) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			stderr.removeListener?.("data", onData);
			stderr.removeListener?.("end", finish);
			stderr.removeListener?.("close", finish);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const onData = () => {
			if (serverAddrInUse.has(child)) finish();
		};
		const timer = setTimeout(finish, 100);
		stderr.on?.("data", onData);
		stderr.once?.("end", finish);
		stderr.once?.("close", finish);
		signal?.addEventListener("abort", finish, { once: true });
	});
}

/** No "ready" event exists — poll until the server answers (docs-confirmed).
 *  An overall deadline also bounds accepted sockets that never write headers.
 *  When `options.secret` is given, probes `/api/health` and requires a matching
 *  HMAC instance proof so a foreign listener on the port is never mistaken for
 *  our child server. */
function waitUntilUp(url, tries = 150, options = {}) {
	const { signal, child, secret } = options ?? {};
	const probeUrl = secret ? `${url.replace(/\/+$/, "")}/api/health` : url;
	const expectedProof = secret ? createHmac("sha256", secret).update("lh-health").digest("hex") : null;
	const requestOptions = secret
		? { agent: false, headers: { "x-learnharness-desktop": secret } }
		: { agent: false };
	const deadlineMs = Math.max(0, tries) * 200;
	const deadline = Date.now() + deadlineMs;
	let delay = 25;
	return new Promise((resolve, reject) => {
		let settled = false;
		let timer = null;
		let deadlineTimer = null;
		let activeReq = null;

		const cleanup = () => {
			if (deadlineTimer) {
				clearTimeout(deadlineTimer);
				deadlineTimer = null;
			}
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			if (activeReq) {
				const req = activeReq;
				activeReq = null;
				req.destroy?.();
			}
			signal?.removeEventListener("abort", onAbort);
			child?.removeListener?.("exit", onChildExit);
			child?.removeListener?.("error", onChildError);
		};

		const succeed = (value) => {
			if (settled) return;
			settled = true;
			activeReq = null;
			cleanup();
			resolve(value);
		};

		const fail = (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};

		const onAbort = () => fail(signal.reason ?? new Error("Server startup aborted"));
		const onChildExit = (code, sig) => fail(new Error(`server exited before ready (code=${code} signal=${sig})`));
		const onChildError = (err) => fail(err);

		if (signal?.aborted) {
			onAbort();
			return;
		}
		if (child) {
			const spawnError = serverSpawnErrors.get(child);
			if (spawnError) {
				fail(spawnError);
				return;
			}
			const exitInfo = serverExits.get(child);
			if (exitInfo) {
				onChildExit(exitInfo.code, exitInfo.signal);
				return;
			}
			if (child.exitCode != null || child.signalCode != null) {
				onChildExit(child.exitCode, child.signalCode);
				return;
			}
		}

		signal?.addEventListener("abort", onAbort, { once: true });
		child?.once?.("exit", onChildExit);
		child?.once?.("error", onChildError);
		deadlineTimer = setTimeout(() => fail(new Error(`server never answered on ${url}`)), deadlineMs);

		const scheduleRetry = () => {
			if (settled) return;
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				fail(new Error(`server never answered on ${url}`));
				return;
			}
			const wait = Math.min(delay, remaining);
			delay = Math.min(delay * 2, 100);
			timer = setTimeout(() => {
				timer = null;
				attempt();
			}, wait);
		};

		const attempt = () => {
			if (settled) return;
			let attemptHandled = false;
			let req;
			try {
				req = http.get(probeUrl, requestOptions, (res) => {
					if (attemptHandled) return;
					attemptHandled = true;
					if (activeReq === req) activeReq = null;
					if (settled) {
						res.destroy?.();
						return;
					}
					res.on?.("error", () => {});
					if (expectedProof) {
						if (res.statusCode === 200 && res.headers?.["x-learnharness-instance"] === expectedProof) {
							res.resume?.();
							succeed(true);
							return;
						}
						if (typeof res.destroy === "function") res.destroy();
						else res.resume?.();
						scheduleRetry();
						return;
					}
					res.resume?.();
					succeed(res.statusCode !== undefined);
				});
			} catch (err) {
				fail(err);
				return;
			}
			if (!settled && !attemptHandled) activeReq = req;
			req.on("error", () => {
				if (attemptHandled) return;
				attemptHandled = true;
				if (activeReq === req) activeReq = null;
				if (settled) return;
				req.destroy?.();
				scheduleRetry();
			});
		};
		attempt();
	});
}

function killServer() {
	chatgpt?.close();
	subscriptions?.close();
	closeLogStream();
	if (!serverProcess) return;
	const child = serverProcess;
	serverProcess = null;
	killServerSync(child, { platform: process.platform });
}

function handleBeforeQuit(event) {
	quitting = true;
	activeStartup?.abort(new Error("Startup cancelled by application quit"));
	chatgpt?.close();
	subscriptions?.close();
	if (shutdownComplete || (!serverProcess && !shutdownPromise)) return;
	event?.preventDefault?.();
	if (!shutdownPromise) {
		const child = serverProcess;
		shutdownPromise = shutdownServer(child, { platform: process.platform })
			.catch(() => {})
			.finally(() => {
				if (serverProcess === child) serverProcess = null;
				shutdownComplete = true;
				closeLogStream();
				app.quit();
			});
	}
}

/** Links leaving the app window may open only in a browser or mail client:
 *  the same schemes chat markdown makes clickable. Other schemes (smb:,
 *  file:, search-ms:, any app's custom handler) are dropped, and only the
 *  scheme is logged. */
const EXTERNAL_LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);
function openExternalLink(target) {
	let scheme = "unparseable";
	try {
		scheme = new URL(target).protocol;
	} catch { /* logged below */ }
	if (EXTERNAL_LINK_SCHEMES.has(scheme)) {
		void shell.openExternal(target);
		return;
	}
	log(`external link blocked (scheme ${scheme.slice(0, 40)})`);
}

/** Security posture (all defaults asserted explicitly; the guards are the
 *  checklist's own recommendations for localhost-app shells):
 *  - deny-by-default permission handler allowing only our loopback origin
 *    (groundwork for the mic/STT milestone — Electron auto-approves by
 *    default, we do not);
 *  - will-navigate pinned to the app origin; window.open always denied —
 *    external links go to the real browser via shell.openExternal, for
 *    http, https and mailto only (openExternalLink). */
function createWindow(url, beforeLoad) {
	const win = new BrowserWindow({
		width: 1440,
		height: 900,
		title: PRODUCT_NAME,
		// Merged chrome (owner, 2026-09-17): the system title bar is gone;
		// the app's own 60px header bands ARE the title bar. The traffic
		// lights float over the sidebar's LH wordmark band, vertically
		// Aligned to the PHASE PILL's drawn box, not the band's geometric
		// center (owner ask, 2026-09-17): macOS centers each 12px circle at
		// y+6.75, and the pill box center measures 29.25 in the running app
		// (band 0–59.5, pill box 19–39.5) — y 22.5 lands the circles at
		// 29.25, exactly on the pill. Wordmark gutter: components/sidebar.tsx.
		// Dragging comes from the renderer's .lh-drag bands (app/globals.css).
		...(process.platform === "darwin"
			? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 22.5 } }
			: {
				titleBarStyle: "hidden",
				// Native min/max/close on the right, at the OS's compact default
				// height. Do not force the zoom-invariant native overlay to match
				// the renderer's 60 CSS px bar: zooming out would cover its border.
				// The renderer reserves the actual width via env(titlebar-area-*).
				titleBarOverlay: chromeColors(appearance),
				// Keep the custom bar alone; Alt reveals the native menu.
				autoHideMenuBar: true,
			}),
		webPreferences: {
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			...(process.env.LH_DEV_URL ? { additionalArguments: ["--lh-web-subscriptions"] } : {}),
			preload: path.join(__dirname, "preload.cjs"),
		},
		// Live-resize + first-paint flash (owner, 2026-09-17): during a resize
		// the native window surface changes size before Chromium's compositor
		// has a frame at the new size, and the gap shows the window's NATIVE
		// background — Electron's default is white, glaring on a dark app.
		// The app's background for the rendered mode fills the lag instead
		// (chromeColors). `show: false` + ready-to-show is the same treatment
		// for first paint: the window appears only once the page has
		// actually rendered.
		backgroundColor: chromeColors(appearance).color,
		show: false,
		// Narrow-window behavior (owner, 2026-09-17): 640px is the floor —
		// below it even a wrapped chrome row gets cramped and the chat header
		// (lights gutter 92 + toggle + title) runs out of room. The sidebar
		// auto-closes below 928 = 640 + 288 (sidebar) in the renderer
		// (components/sidebar.tsx, SIDEBAR_AUTOCLOSE); its "lh:expand-window"
		// IPC widens the window back to that threshold.
		minWidth: 640,
		minHeight: 600,
	});

	trustedAppWindows.add(win);
	win.once("closed", () => trustedAppWindows.delete(win));
	const allowedOrigin = () => new URL(url).origin;
	// Deny-by-default; the ONLY grants are media (mic/STT groundwork) and
	// clipboard-sanitized-write — the copy affordances in the transcript
	// (md-blocks copy corners) call navigator.clipboard.writeText(), which
	// Chromium only honors with that permission (chrome-melt tweaks wave,
	// 2026-09-19; before this grant every copy silently rejected). Still
	// loopback-origin only — Electron's default is auto-approve-everything,
	// and we do not ship that.
	// "local-fonts": the appearance section's reading-font picker (2026-09-26).
	const allowedPermissions = new Set(["media", "clipboard-sanitized-write", "local-fonts"]);
	const fromOwnOrigin = (origin, permission) =>
		origin === allowedOrigin() && allowedPermissions.has(permission);
	session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
		const requestOrigin = details.requestingUrl ? new URL(details.requestingUrl).origin : null;
		callback(fromOwnOrigin(requestOrigin, permission));
	});
	session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => {
		return fromOwnOrigin(origin, permission);
	});

	win.webContents.on("will-navigate", (event, target) => {
		if (new URL(target).origin !== allowedOrigin()) {
			event.preventDefault();
			openExternalLink(target);
		}
	});
	win.webContents.setWindowOpenHandler(({ url: target }) => {
		openExternalLink(target);
		return { action: "deny" };
	});
	attachContextMenu(win, { Menu });

	beforeLoad?.(win);
	void win.loadURL(url);
	// Zoom truth reaches the renderer for EVERY load (reload, nav): the
	// renderer's --lh-zoom must never go stale. The fallback catcher below
	// covers ⌘= / layout variants the menu's ⌘Plus may not claim — menu-
	// claimed keys never reach before-input-event, so exactly one of the
	// two applies any given zoom keypress.
	win.webContents.on("did-finish-load", () => {
		win.webContents.send("lh:zoom", win.webContents.getZoomFactor());
	});
	win.webContents.on("before-input-event", (event, input) => {
		if (input.type !== "keyDown" || !(input.meta || input.control)) return;
		if (input.key === "=" || input.key === "+") zoomStep(win, +1);
		else if (input.key === "-") zoomStep(win, -1);
		else if (input.key === "0") applyZoom(win, 1);
		else return;
		event.preventDefault();
	});

	win.once("ready-to-show", () => win.show());
	return win;
}

/* ── Zoom (owner round 7, 2026-10-05): ⌘±/⌘0 as an OWNED ladder ──────────
 * The stock zoomIn/zoomOut roles change zoomLevel silently — the renderer
 * never learns the factor, and the native traffic lights (physical-fixed,
 * hiddenInset) drift out of relation to the scaled chrome: the graph
 * button rides away from them zoomed in, content slides under them
 * zoomed out. Here zoom is explicit: a factor ladder, applied through
 * setZoomFactor, and broadcast to the renderer ("lh:zoom" — it publishes
 * --lh-zoom so gutter lengths can divide by it and stay PHYSICAL-
 * constant). The traffic lights themselves stay at their construction
 * position ({x:16, y:22.5} — Electron 44 has NO runtime setter, only
 * the BrowserWindow option), which is HIG-correct anyway: native lights
 * hug the window corner while the web chrome compensates around them.
 * Vertical note: at large factors the taller bands' content centers
 * drift below the fixed lights — accepted (the alternative, moving the
 * lights, is impossible without rebuilding the window). */
const ZOOM_LADDER = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/* ── Auto-update (Wave C, owner 2026-10-10: silent download + restart ─────
 * banner; checks at startup + every 24h) ─────────────────────────────────
 *
 * Feed: GitHub Releases (electron-builder.yml publish → app-update.yml,
 * baked + signed into the bundle). macOS needs the app signed (it is —
 * Developer ID) and updates ride the zip target (Squirrel.Mac); blockmaps
 * give differential downloads for free. Windows uses NSIS; Linux uses
 * AppImage or DebUpdater (6.8.9 supports deb; installation can request
 * administrator permission via the package manager — owner 2026-10-11).
 *
 * Hard rules:
 *  - DEV NEVER UPDATES: !app.isPackaged skips the updater entirely — the
 *    dev world runs `next dev` and has no signed bundle.
 *  - THE UPDATER CAN NEVER TAKE THE APP DOWN: every event and check is
 *    caught and logged (feed down, disk full, bad signature — all just
 *    log lines; the app keeps working, update or no update).
 *  - LH_UPDATE_FEED (env): overrides the baked GitHub feed with a generic
 *    local server — the pre-release verification drill (serve
 *    latest-mac.yml + zip + blockmap from any localhost HTTP dir and
 *    watch a real installed copy find/download/restart). Test-only seam.
 *    Accepted only as https:// or loopback http:// (updateFeedAllowed):
 *    Windows/Linux updates are not signature-checked, so a plain-HTTP feed
 *    on another host could be swapped in transit. Anything else is ignored
 *    with a log line and the baked feed stays in effect.
 *
 * Install path: the downloaded update applies on quit (autoInstallOnAppQuit
 * — Squirrel.Mac stages natively and swaps on relaunch). The renderer
 * banner asks for an immediate restart via "lh:update-install"; we kill
 * the child server FIRST — deterministic ordering: the server lives
 * inside the .app bundle Squirrel is about to replace (extraResources),
 * and before-quit alone would race the swap. */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let autoUpdater = null; // electron-updater's, packaged builds only
// Observational only: this snapshot NEVER gates a check, download or install.
// The revision lets late subscribers reject an older in-flight IPC snapshot.
let updateState = { status: "idle", version: null, revision: 0 };

function reportUpdateStatus(status, version = null) {
	try {
		// A later check/error must not hide an update already staged for quit.
		if (updateState.status === "downloaded" && status !== "downloaded") return;
		updateState = { status, version: typeof version === "string" ? version : null, revision: updateState.revision + 1 };
		for (const win of BrowserWindow.getAllWindows()) {
			try {
				win.webContents.send("lh:update-status", updateState);
			} catch {
				/* window mid-teardown — snapshot retrieval covers a later load */
			}
		}
	} catch {
		/* Status reporting must never interrupt the updater. */
	}
}

/** Read the SAME data directory passed to the packaged server. Only an
 * explicit false opts out; absent/corrupt/unreadable settings keep updates ON.
 * Re-read for each automatic check so saving the toggle needs no restart. */
function automaticUpdatesEnabled() {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(DATA_DIR(), "settings.json"), "utf8"));
		return settings?.general?.autoUpdate !== false;
	} catch {
		return true;
	}
}

function checkForUpdates({ manual = false } = {}) {
	if (!autoUpdater) return;
	if (!manual && !automaticUpdatesEnabled()) {
		log("auto-update: automatic check skipped (turned off in Settings)");
		return;
	}
	// Do not gate on display state: a stale spinner/error must never disable
	// future background checks. electron-updater owns its in-flight work.
	autoUpdater
		.checkForUpdates()
		.then((result) => {
			// A declined check (e.g. an unsupported package) establishes no
			// latest-version claim. Real results arrive through updater events.
			if (!result) reportUpdateStatus("idle");
		})
		.catch((err) => {
			log(`update check failed: ${err?.message ?? err}`);
			reportUpdateStatus("error");
		});
}

function installUpdateNow() {
	// Kill the server BEFORE the quit-and-install (see block comment).
	try {
		killServer();
	} catch {
		/* already dead */
	}
	autoUpdater?.quitAndInstall();
}

/** LH_UPDATE_FEED gate: https:// anywhere, plain http:// only on loopback
 *  (the local drill server). No embedded credentials (they would be logged). */
function updateFeedAllowed(feed) {
	try {
		const target = new URL(feed);
		if (target.username || target.password) return false;
		if (target.protocol === "https:") return true;
		return target.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname);
	} catch {
		return false;
	}
}

/** Local Windows fork builds use SemVer build metadata (`+win.N`). */
function isForkBuildVersion(version) {
	return typeof version === "string" && /\+win\.\d+$/i.test(version.trim());
}

function setupAutoUpdater() {
	if (!app.isPackaged) {
		log("auto-update: dev build — updater disabled");
		reportUpdateStatus("disabled");
		return;
	}
	const feed = process.env.LH_UPDATE_FEED;
	const hasAllowedFeed = Boolean(feed && updateFeedAllowed(feed));
	const appVersion = typeof app.getVersion === "function" ? app.getVersion() : "";
	if (isForkBuildVersion(appVersion) && !hasAllowedFeed) {
		if (feed) {
			log("auto-update: LH_UPDATE_FEED ignored — only https:// or loopback http:// feeds without credentials are accepted");
		}
		log(`auto-update: fork build (${appVersion}) without valid LH_UPDATE_FEED — updater disabled`);
		reportUpdateStatus("disabled");
		return;
	}
	try {
		autoUpdater = require("electron-updater").autoUpdater;
	} catch (err) {
		log(`auto-update: electron-updater unavailable (${err?.message ?? err}) — updates disabled`);
		reportUpdateStatus("disabled");
		return;
	}
	if (hasAllowedFeed) {
		autoUpdater.setFeedURL({ provider: "generic", url: feed });
		log(`auto-update: LH_UPDATE_FEED override → ${feed}`);
	} else if (feed) {
		log("auto-update: LH_UPDATE_FEED ignored — only https:// or loopback http:// feeds without credentials are accepted");
	}
	autoUpdater.autoDownload = true;
	autoUpdater.autoInstallOnAppQuit = true;
	// Route every updater log line through the shell's own log (userData/
	// logs/main.log) — feed failures must be diagnosable after the fact.
	autoUpdater.logger = {
		info: (m) => log(`updater: ${m}`),
		warn: (m) => log(`updater warn: ${m}`),
		debug: (m) => {}, // too chatty for the persistent log
		error: (m) => log(`updater error: ${m}`),
	};
	autoUpdater.on("checking-for-update", () => reportUpdateStatus("checking"));
	autoUpdater.on("update-available", (info) => reportUpdateStatus("downloading", info?.version));
	autoUpdater.on("update-not-available", () => reportUpdateStatus("up-to-date"));
	autoUpdater.on("update-downloaded", (info) => {
		log(`update downloaded: ${info?.version} — banner shown`);
		reportUpdateStatus("downloaded", info?.version);
	});
	autoUpdater.on("error", (err) => {
		log(`updater error: ${err?.message ?? err}`);
		reportUpdateStatus("error");
	});
	// The old AppImage process receives the destination after installation,
	// before relaunch. No migration or repair is attempted during startup.
	if (process.platform === "linux") {
		autoUpdater.on("appimage-filename-updated", (newPath) => {
			try {
				const xdgDataHome = process.env.XDG_DATA_HOME;
				const dataHome = xdgDataHome && path.isAbsolute(xdgDataHome) ? xdgDataHome : path.join(app.getPath("home"), ".local", "share");
				const dir = path.join(dataHome, "applications");
				const { rewritten, failed } = repointDesktopEntries({ dir, oldPath: process.env.APPIMAGE, newPath });
				log(`auto-update: AppImage renamed to ${newPath}; menu entries repointed: ${rewritten.join(", ") || "none"}`);
				if (failed.length) log(`auto-update: menu entries skipped: ${failed.join(", ")}`);
			} catch (err) {
				log(`auto-update: menu entry repoint failed (${err?.message ?? err})`);
			}
		});
	}
}

/** One result surface for manual checks. Preload buffers the navigation
 * request until React subscribes, including when all macOS windows closed. */
function checkForUpdatesFromMenu() {
	try {
		const win = BrowserWindow.getAllWindows()[0] ?? reopenWindow?.();
		if (win) {
			if (win.isMinimized()) win.restore();
			win.focus();
			const openSettings = () => {
				try { win.webContents.send("lh:open-settings", "general"); } catch { /* window closed */ }
			};
			if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", openSettings);
			else openSettings();
		}
	} catch {
		/* Navigation failure must not prevent the manual check. */
	}
	checkForUpdates({ manual: true });
}

function zoomStep(win, dir) {
	const current = win.webContents.getZoomFactor();
	const next =
		dir > 0
			? ZOOM_LADDER.find((f) => f > current + 0.001) ?? ZOOM_LADDER[ZOOM_LADDER.length - 1]
			: [...ZOOM_LADDER].reverse().find((f) => f < current - 0.001) ?? ZOOM_LADDER[0];
	applyZoom(win, next);
}

function applyZoom(win, factor) {
	factor = Math.min(2, Math.max(0.75, factor)); // ladder clamps; ⌘0 = 1
	win.webContents.setZoomFactor(factor);
	win.webContents.send("lh:zoom", factor);
}

/** macOS needs an application menu with the Edit roles — without one,
 *  Cmd+C/V/A do nothing in the renderer. Everything else stays minimal. */
function installMenu() {
	const template = [
		{
			label: app.name,
			submenu: [
				{ role: "about" },
				// Manual checks report their result in Settings → General.
				{ label: "Check for Updates…", click: () => checkForUpdatesFromMenu() },
				{ type: "separator" },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ type: "separator" },
				{ role: "quit" },
			],
		},
		{ label: "Edit", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
		{
			label: "View",
			submenu: [
				{ role: "reload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				// OWNED zoom (see applyZoom): the roles change zoomLevel
				// silently; these broadcast the factor and re-seat the
				// traffic lights. The renderer's --lh-zoom depends on
				// hearing every change.
				{
					label: "Actual Size",
					accelerator: "CommandOrControl+0",
					click: () => applyZoom(BrowserWindow.getAllWindows()[0], 1),
				},
				{
					label: "Zoom In",
					accelerator: "CommandOrControl+Plus",
					click: () => zoomStep(BrowserWindow.getAllWindows()[0], +1),
				},
				{
					label: "Zoom Out",
					accelerator: "CommandOrControl+-",
					click: () => zoomStep(BrowserWindow.getAllWindows()[0], -1),
				},
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{ role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function main() {
	const { createDraftStore } = require("./drafts.cjs");
	const drafts = createDraftStore(path.join(app.getPath("userData"), "drafts"), error => log(`draft storage: ${error.code ?? "write failed"}`));
	app.on("before-quit", drafts.flush);
	app.on("will-quit", drafts.flush);
	app.on("window-all-closed", () => {
		drafts.flush();
		chatgpt?.pause();
		subscriptions?.pause();
		// macOS convention: the app stays resident, reactivated from the Dock.
		if (process.platform !== "darwin") app.quit();
	});

	// The child must not outlive us — cover every quit path.
	app.on("before-quit", handleBeforeQuit);
	process.on("exit", killServer);
	process.on("SIGHUP", killServer);

	await app.whenReady();
	if (quitting) return;

	// Read the same record/custom theme the server uses before constructing
	// any native window, including the external development shell.
	const dataDir = serverDataDir({
		devUrl: process.env.LH_DEV_URL, env: process.env,
		packagedDataDir: DATA_DIR(), repoRoot: path.join(__dirname, ".."),
	});
	appearance = readAppearance(dataDir);
	nativeTheme.themeSource = themeSourceFor(appearance.mode);

	// Dev mode: point at a running `next dev` server (LH_DEV_URL) — no
	// spawn, no packaging, full HMR. The rest of this shell still applies
	// (guards, menu, single instance).
	const devUrl = process.env.LH_DEV_URL;
	let serverPort = devUrl ? null : await pickDesktopPort({ env: process.env });
	if (quitting) return;
	let url = devUrl ?? `http://127.0.0.1:${serverPort}`;
	let startupOrigin = null;
	if (!devUrl) {
		desktopAPISecret = randomBytes(32).toString("hex");
		// Before provider login. Main-process fetch cannot see NODE_USE_ENV_PROXY
		// set this late; session.fetch follows the OS proxy instead.
		desktopProxyEnv = await prepareOutboundProxy(session.defaultSession);
		if (quitting) return;
		let ownedOrigin = new URL(url).origin;
		// All URLs, not only /api: remove the header again on external redirects.
		session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] }, (details, callback) => {
			callback({ requestHeaders: desktopAPIHeaders(details, ownedOrigin, desktopAPISecret, [...trustedAppWindows]) });
		});
		chatgpt = createChatGPT({
			store: fileStore(path.join(app.getPath("userData"), "chatgpt-credentials.json")),
			openExternal: (target) => shell.openExternal(target),
			onChange: (value) => {
				chatgptChild?.send(value);
				for (const win of BrowserWindow.getAllWindows()) win.webContents.send("lh:chatgpt:changed", value.notifyCatalogReaders);
			},
		});
		subscriptions = createSubscriptions({
			directory: app.getPath("userData"),
			loadSDK: () => loadSubscriptionSDK(path.dirname(serverEntry())),
			openExternal: (target) => shell.openExternal(target),
			onChange: (snapshot) => {
				subscriptionChild?.send(snapshot);
				for (const win of BrowserWindow.getAllWindows()) win.webContents.send("lh:subscriptions:changed");
			},
		});
		log(`starting server: ${serverEntry()}`);
		log(`data dir: ${DATA_DIR()}${fs.existsSync(AUTH_FILE()) ? " · auth.json: present" : " · auth.json: ABSENT (no BYOK keys yet)"}`);
		startupOrigin = Date.now();
		const startup = new AbortController();
		activeStartup = startup;
		if (quitting) startup.abort(new Error("Packaged startup cancelled by application quit"));
		try {
			const subscriptionsReady = subscriptions.ready.then((v) => {
				if (!startup.signal.aborted) log(`startup: subscriptions ready (+${Date.now() - startupOrigin}ms)`);
				return v;
			});
			// Prevent unhandled rejections if the server loop fails before subscriptionsReady settles.
			subscriptionsReady.catch(() => {});
			const maxAttempts = 3;
			for (let attempt = 0; attempt < maxAttempts; attempt++) {
				if (quitting || startup.signal.aborted) return;
				if (attempt > 0) {
					serverPort = await freePort();
					if (quitting || startup.signal.aborted) return;
					url = `http://127.0.0.1:${serverPort}`;
					ownedOrigin = new URL(url).origin;
				}
				const child = await startServer(serverPort, { onExitCloseManagers: false });
				if (quitting || startup.signal.aborted) {
					if (!shutdownPromise) killServer();
					return;
				}
				log(`startup: server spawned (+${Date.now() - startupOrigin}ms)`);
				let httpFailed = false;
				try {
					await Promise.all([
						waitUntilUp(url, 150, { signal: startup.signal, child, secret: desktopAPISecret })
							.then((v) => {
								if (!startup.signal.aborted) log(`startup: first HTTP ready (+${Date.now() - startupOrigin}ms)`);
								return v;
							})
							.catch((err) => {
								httpFailed = true;
								throw err;
							}),
						subscriptionsReady,
					]);
					break;
				} catch (error) {
					if (quitting || startup.signal.aborted) return;
					if (httpFailed && attempt + 1 < maxAttempts && !serverAddrInUse.has(child) && (serverExits.has(child) || child.exitCode != null || child.signalCode != null)) {
						await flushStderrForAddrInUse(child, startup.signal);
					}
					if (httpFailed && attempt + 1 < maxAttempts && serverAddrInUse.has(child) && !quitting && !startup.signal.aborted) {
						if (serverProcess === child) {
							serverProcess = null;
							killServerSync(child, { platform: process.platform });
						}
						log(`port ${serverPort} hit EADDRINUSE — retrying on ephemeral port`);
						continue;
					}
					throw error;
				}
			}
			if (quitting || startup.signal.aborted) {
				if (!shutdownPromise) killServer();
				return;
			}
			log(`startup: server ready (+${Date.now() - startupOrigin}ms)`);
			log(`server up: ${url}`);
		} catch (error) {
			if (!quitting && !startup.signal.aborted) {
				logSync(`packaged server startup failed: ${error?.message ?? error}`);
				killServer();
				app.exit(1);
			}
			return;
		} finally {
			if (activeStartup === startup) activeStartup = null;
		}
	} else {
		log(`dev mode: ${devUrl} — waiting for server`);
		const { waitForDevServer } = require("./dev-server-readiness.cjs");
		const startup = new AbortController();
		activeStartup = startup;
		if (quitting) startup.abort(new Error("Development startup cancelled by application quit"));
		try {
			await waitForDevServer(devUrl, { signal: startup.signal });
			if (quitting || startup.signal.aborted) return;
			log(`dev server ready: ${devUrl}`);
		} catch (error) {
			if (!quitting && !startup.signal.aborted) {
				logSync(`dev server startup failed: ${error?.message ?? error}`);
				closeLogStream();
				app.exit(1);
			}
			return;
		} finally {
			if (activeStartup === startup) activeStartup = null;
		}
	}

	registerUIPreferences({ ipcMain, BrowserWindow, trustedAppWindows, origin: new URL(url).origin, profile: app.getPath("userData") });

	// Renderer controls contain no token/URL/code operation. The separate server
	// child is the only recipient of credential leases over inherited IPC.
	ipcMain.handle("lh:chatgpt:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return { error: "Untrusted desktop request." };
		if (!chatgpt || !serverProcess?.connected) return { available: false, pending: false, activeId: null, accounts: [], error: "ChatGPT sign-in requires the desktop app's private server connection. Browser-only and externally launched development servers keep API-key connections." };
		return chatGPTControl(command, chatgpt);
	});

	ipcMain.handle("lh:subscriptions:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		if (!subscriptions || !serverProcess?.connected) {
			if (command?.op === "status") return [];
			throw new Error("Subscription sign-in requires the desktop app's private server connection.");
		}
		return subscriptionControl(command, subscriptions);
	});

	// The dev shell has no browser tabs. Only a one-use action on its own
	// Next server may be resolved here; never accept an arbitrary external URL.
	ipcMain.handle("lh:subscriptions:web-browser", async (event, action) => {
		if (!devUrl || !trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted development request.");
		await openWebSubscriptionBrowser(action, new URL(url).origin, { openExternal: (target) => shell.openExternal(target) });
	});

	ipcMain.handle("lh:attachment:pick", (event, mode) => pickAttachmentPath(event, mode, {
		BrowserWindow, dialog, trustedAppWindows, origin: new URL(url).origin,
	}));
	ipcMain.handle("lh:drafts:read", (event, key) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return "";
		return drafts.read(key);
	});
	ipcMain.on("lh:drafts:write", (event, key, text) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return;
		drafts.write(key, text);
	});

	// Only the trusted app window can open this fixed directory. The
	// renderer supplies no path (and this channel cannot open a file).
	ipcMain.handle("lh:plugins:open-folder", async (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		const folder = path.join(dataDir, "plugins");
		if (!(await fs.promises.lstat(folder)).isDirectory() || await shell.openPath(folder)) throw new Error("Could not open the plugins folder.");
	});

	installMenu();

	// Auto-update (Wave C): wire the updater before the window so the
	// banner channel is live from first paint; the first check and the 24h
	// interval fire after it below. setupAutoUpdater's contract: failures
	// are log lines — this can never block boot.
	setupAutoUpdater();
	// Same sender rule as lh:update:get/check. ipcMain.on has no reply channel,
	// so an untrusted request is dropped and logged.
	ipcMain.on("lh:update-install", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) {
			log("auto-update: ignored install request from an untrusted sender");
			return;
		}
		installUpdateNow();
	});
	ipcMain.handle("lh:update:get", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		return updateState;
	});
	ipcMain.handle("lh:update:check", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		checkForUpdates({ manual: true });
	});

	// Sidebar-at-narrow-window (owner, 2026-09-17): the renderer auto-closes
	// the sidebar below SIDEBAR_AUTOCLOSE (928px); opening it again at that
	// width asks the window to widen instead — the layout never has to
	// accommodate a narrow window + open sidebar. Top-left stays fixed, the
	// window grows right. No-op when already wide.
	// The renderer's first paint can race did-finish-load — it asks for
	// the current factor itself (mirrors "lh:zoom" pushes).
	ipcMain.handle("lh:zoom:get", (event) => BrowserWindow.fromWebContents(event.sender)?.webContents.getZoomFactor() ?? 1);
	ipcMain.on("lh:expand-window", (event, minimumCssWidth) => expandAppWindow(event, minimumCssWidth, {
		BrowserWindow, screen, trustedAppWindows, origin: new URL(url).origin, sidebarThreshold: SIDEBAR_AUTOCLOSE,
	}));
	// The renderer reports every appearance write (and the record on load):
	// the chrome follows without a restart.
	ipcMain.on("lh:appearance", (event, next) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return;
		appearance = normalizeAppearance(next);
		nativeTheme.themeSource = themeSourceFor(appearance.mode);
		for (const win of BrowserWindow.getAllWindows()) applyChrome(win);
	});
	reopenWindow = () => { chatgpt?.resume(); subscriptions?.resume(); return createWindow(url); };
	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) reopenWindow();
	});
	createWindow(url, firstWindow => {
		if (startupOrigin !== null) {
			const origin = startupOrigin;
			firstWindow.webContents.once("did-finish-load", () => log(`startup: renderer loaded (+${Date.now() - origin}ms)`));
		}
		const fromFirstWindow = event => !firstWindow.isDestroyed() && event.sender === firstWindow.webContents &&
			trustedSender(event, new URL(url).origin, BrowserWindow);
		let messages;
		if (app.isPackaged && !devUrl) {
			const { dismissalStore, startMessages } = require("./startup-messages.cjs");
			messages = startMessages(firstWindow, dismissalStore(app.getPath("userData")), app.getVersion());
		}
		ipcMain.handle("lh:startup-message:take", event => messages && fromFirstWindow(event) ? messages.take() : null);
		ipcMain.handle("lh:startup-message:dismiss", (event, id) => !!messages && fromFirstWindow(event) && messages.dismiss(id));
	});
	log(`window open: ${url}`);
	// Startup + 24h checks stay main-owned and read the current preference.
	// No renderer subscription is required; late loads retrieve the snapshot.
	if (autoUpdater) {
		checkForUpdates();
		setInterval(() => checkForUpdates(), UPDATE_CHECK_INTERVAL_MS);
	}
}
