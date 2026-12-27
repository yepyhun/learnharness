import React, { act, useRef } from "react";
(globalThis as Record<string, unknown>).React = React;
import { keyboardFocus } from "./helpers/keyboard-focus.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { placedPluginActions, placedSidebarWidgets, pluginActionDisabled, fitPluginTopBarActions, PluginSidebarActions, PluginSidebarWidgets, PluginGraphActions, PluginTopBarActions } from "../components/plugin-chrome.tsx";
import { TopBar } from "../components/top-bar.tsx";
import { PluginWidgets } from "../components/plugins.tsx";
import { usePageSurfaceBoundary } from "../components/plugin-surfaces.tsx";
import { SidebarProvider, useSidebar } from "../components/sidebar.tsx";
import type { CustomPluginFrontendContext, FrontendPlugin } from "../components/plugin-manager.ts";
import type { PluginAction, PluginTopBarMountContext, PluginActionContext, PluginFrontendContext } from "../src/core/plugins.ts";
import type { PluginSurfaceTarget } from "../src/core/plugin-ui.ts";
import { createPluginSessionActionContext } from "../src/core/plugin-view-context.ts";
import { mountPluginChrome, pluginInfo } from "./helpers/plugin-chrome.tsx";
import { waitForPluginIcon } from "./helpers/plugin-icon.ts";

const sidebar = { placement: "sidebar", surface: "sidebar" } as const;
// Chrome forwards the opaque target; this fixture never mounts a surface.
const surfaceTarget = Object.freeze({}) as PluginSurfaceTarget;
const session = createPluginSessionActionContext({ placement: "top-bar", surface: "session", sessionId: "session-1", kind: "teaching", sessionKindId: "teach", surfaceTarget }, () => ({
	sessionId: "session-1", kind: "teaching", sessionKindId: "teach", title: "Session", messages: [], transcript: [], status: "ready", reconciliation: "ready", busy: false, compacting: false, phase: "probe", contextTokens: null, queuedSteers: [], composer: { text: "" }, input: { type: "text", sessionId: "session-1", sessionKind: "teaching", sessionKindId: "teach", surfaceTarget, channels: ["content"] },
}));
function plugin(id = "fixture"): FrontendPlugin {
	return { info: pluginInfo(id), phase: "active", views: [{ id: "overview", name: "Overview", mount() {} }],
		actions: [{ id: "run", name: "Run", run() {} }], placements: [], actionBusy: [], selectionActions: [], busy: false };
}

describe("explicit plugin chrome", () => {
	it("registration/view alone adds no chrome; placement order is stable and dangling actions render nothing", () => {
		const first = plugin(), second = plugin("second");
		assert.deepEqual(placedPluginActions([first], sidebar), []);
		first.placements = [{ id: "missing", actionId: "absent", location: "sidebar" }, { id: "b", actionId: "run", location: "sidebar" }, { id: "a", actionId: "run", location: "sidebar" }];
		second.placements = [{ id: "last", actionId: "run", location: "sidebar" }];
		assert.deepEqual(placedPluginActions([first, second], sidebar).map(item => item.key), ["fixture/b", "fixture/a", "second/last"]);
		second.info.enabled = false;
		assert.equal(placedPluginActions([second], sidebar).length, 0);
		first.phase = "error";
		assert.equal(placedPluginActions([first], sidebar).length, 0);
	});

	it("top-bar sessions/views opt in independently and views cannot target another plugin", () => {
		const p = plugin();
		p.placements = [{ id: "unspecified", actionId: "run", location: "top-bar" }];
		assert.equal(placedPluginActions([p], session).length, 0);
		p.placements.push({ id: "teaching", actionId: "run", location: "top-bar", sessions: ["teaching"] }, { id: "own", actionId: "run", location: "top-bar", views: ["overview"] });
		assert.deepEqual(placedPluginActions([p], session).map(item => item.key), ["fixture/teaching"]);
		assert.equal(placedPluginActions([p], { ...session, kind: "practice" }).length, 0);
		const own = { placement: "top-bar", surface: "plugin-view", pluginId: "fixture", viewId: "overview" } as const;
		assert.deepEqual(placedPluginActions([p], own).map(item => item.key), ["fixture/own"]);
		assert.equal(placedPluginActions([p], { ...own, pluginId: "other" }).length, 0);
		p.actionBusy = ["run"];
		assert.equal(placedPluginActions([p], own)[0]?.busy, true);
	});

	it("disabled callbacks get the exact context, booleans work, broken predicates fail closed", () => {
		const p = plugin().actions[0]!;
		assert.equal(pluginActionDisabled(p, sidebar), false);
		assert.equal(pluginActionDisabled({ ...p, disabled: true }, sidebar), true);
		assert.equal(pluginActionDisabled({ ...p, disabled: context => context === sidebar }, sidebar), true);
		assert.equal(pluginActionDisabled({ ...p, disabled() { throw Error("broken"); } }, sidebar), true);
	});

	it("whole buttons adapt to actual width and reserve overflow; no count threshold", () => {
		assert.equal(fitPluginTopBarActions([80, 80, 80], 248), 3);
		assert.equal(fitPluginTopBarActions([80, 80, 80], 247), 2);
		assert.equal(fitPluginTopBarActions([80, 80], 119), 0);
		assert.equal(fitPluginTopBarActions([80, 80], 120), 1);
		assert.equal(fitPluginTopBarActions([500], 0), 0);
		assert.equal(fitPluginTopBarActions([], 0), 0);
	});

	it("missing-provider shells stay safe and core doors remain first", () => {
		const html = renderToStaticMarkup(<PluginSidebarActions><button>Teaching</button><button>Practice</button></PluginSidebarActions>);
		assert.ok(html.includes("grid-cols-1"));
		assert.ok(html.indexOf("Teaching") < html.indexOf("Practice"));
		assert.equal(renderToStaticMarkup(<PluginSidebarWidgets />), "");
		assert.equal(renderToStaticMarkup(<PluginGraphActions />), "");
		assert.equal(renderToStaticMarkup(<PluginTopBarActions context={session} />), "");
	});

	it("graph actions reserve the folder filter row when shown and stay below the closed sidebar toggle", async () => {
		function GraphRail({ filter }: { filter: boolean }) {
			const { toggle } = useSidebar();
			return <><button data-testid="toggle-sidebar" onClick={toggle}>Toggle</button><PluginGraphActions folderFilterVisible={filter} /></>;
		}
		const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "1", setItem() {} } });
		let f: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
		try {
			const graph = (filter: boolean) => <SidebarProvider><GraphRail filter={filter} /></SidebarProvider>;
			f = await mountPluginChrome({ activate(ctx) {
				ctx.registerAction({ id: "run", name: "Fixture action", run() {} });
				ctx.placeAction({ id: "first", actionId: "run", location: "graph" });
				ctx.placeAction({ id: "second", actionId: "run", location: "graph" });
			} }, graph(true));
			const rail = () => f!.document.querySelector('[data-testid="plugin-graph-actions"]')!;
			assert.ok(rail().classList.contains("top-11"), "visible folder filter owns the first 44px");
			assert.ok(!rail().classList.contains("lh-plugin-graph-closed"));
			await f.render(graph(false));
			assert.ok(rail().classList.contains("top-0"), "empty graph can use the first row");
			await f.render(graph(true));
			await f.click(f.document.querySelector<HTMLButtonElement>('[data-testid="toggle-sidebar"]')!);
			assert.ok(rail().classList.contains("lh-plugin-graph-closed") && rail().classList.contains("left-0"));
			assert.deepEqual([...rail().querySelectorAll('button')].map(button => button.dataset.pluginAction), ["fixture/first", "fixture/second"]);
		} finally {
			await f?.close();
			if (saved) Object.defineProperty(globalThis, "localStorage", saved); else Reflect.deleteProperty(globalThis, "localStorage");
		}
	});

	it("custom top-bar items mount only in the winning slot, preserve local keys, and retire child popovers", async () => {
		const mounts: PluginTopBarMountContext[] = [], cleaned: AbortSignal[] = [];
		let unregister!: () => void, finish!: (cleanup: () => void) => void, externalKeys = 0, leafKeys = 0, userCloses = 0, runs = 0;
		let title = "First snapshot";
		function Page() {
			const body = useRef<HTMLDivElement>(null);
			const target = usePageSurfaceBoundary({ bodyRef: body, active: true, viewKey: "fixture" });
			const read = () => createPluginSessionActionContext({ ...session, surfaceTarget: target! }, () => ({
				...session.view, title, messages: [], transcript: [],
			}));
			return <div ref={body}><TopBar><h1 data-plugin-chrome-title>Fixture</h1><div className="min-w-4 flex-1" />
				{target && <PluginTopBarActions context={read()} captureContext={read} />}</TopBar><PluginWidgets /></div>;
		}
		const f = await mountPluginChrome({ activate(ctx) {
			ctx.registerAction({ id: "run", name: "Standard action", run() { runs++; } });
			ctx.placeAction({ id: "top", actionId: "run", location: "top-bar", sessions: ["teaching"] });
			unregister = ctx.registerTopBarItem({ id: "tool", label: "Custom tool", width: 96, sessions: ["teaching"], mount(slot, context) {
				const button = slot.ownerDocument.createElement("button");
				button.textContent = "Real control"; button.dataset.realControl = "";
				button.addEventListener("keydown", () => { leafKeys++; });
				button.addEventListener("click", () => ctx.ui.openPopover(button, { title: "Child tool", content: document.createElement("div"), onClose: () => { userCloses++; } }, { signal: ctx.signal }));
				assert.equal(slot.ownerDocument.querySelectorAll("[data-real-control]").length, 0, "no duplicate mount even during relocation");
				slot.append(button); mounts.push(context);
				return mounts.length === 1 ? new Promise<void | (() => void)>(resolve => { finish = resolve; }) : () => { cleaned.push(context.signal); };
			} });
		} }, <Page />);
		try {
			const control = () => f.document.querySelector<HTMLButtonElement>("[data-real-control]");
			const popover = () => f.document.querySelector<HTMLElement>('[data-testid="plugin-top-bar-popover"]');
			const child = () => f.document.querySelector('[aria-label="Child tool"]');
			const more = () => f.document.querySelector<HTMLButtonElement>('[aria-label="More plugin actions"]')!;
			const key = (node: EventTarget, name: string) => {
				const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: name });
				node.dispatchEvent(event); return event;
			};
			assert.ok(control()); assert.equal(mounts.length, 1);
			const [inline] = mounts, before = inline!.readContext();
			title = "New snapshot";
			assert.equal(before?.surface === "session" && before.view.title, "First snapshot");
			const after = inline!.readContext();
			assert.equal(after?.surface === "session" && after.view.title, "New snapshot");
			f.document.addEventListener("keydown", () => { externalKeys++; });
			await act(async () => {
				keyboardFocus(control()!, window);
				for (const name of ["Enter", " ", "ArrowLeft", "1"]) assert.equal(key(control()!, name).defaultPrevented, false);
			});
			assert.deepEqual([leafKeys, externalKeys], [4, 0]);
			const elsewhere = f.document.querySelector<HTMLElement>('[data-plugin-action="fixture/top"]')!;
			await act(async () => {
				control()!.addEventListener("keydown", () => elsewhere.focus(), { once: true });
				key(control()!, "Enter");
			});
			assert.equal(f.document.activeElement, elsewhere);
			assert.equal(externalKeys, 0, "a control that gives up focus on Enter still keeps the key");
			await act(async () => { key(f.document.querySelector('[data-plugin-action="fixture/top"]')!, "Enter"); });
			assert.equal(externalKeys, 1, "ordinary action keys keep their existing routing");
			await f.click(control()!); assert.ok(child());
			await f.resize(280);
			assert.equal(control(), null); assert.equal(child(), null);
			assert.equal(inline!.signal.aborted, true); assert.equal(inline!.readContext(), undefined); assert.equal(userCloses, 0);
			await act(async () => { finish(() => cleaned.push(inline!.signal)); });
			assert.deepEqual(cleaned, [inline!.signal]); assert.equal(mounts.length, 1, "closed More does not mount custom content");
			await f.click(more());
			assert.ok(popover()); assert.ok(popover()!.contains(control())); assert.equal(mounts.length, 2);
			const action = popover()!.querySelector<HTMLElement>("[data-plugin-action]")!;
			assert.equal(f.document.activeElement, action);
			await act(async () => {
				assert.equal(key(action, "Home").defaultPrevented, true, "standard actions still own row navigation");
				control()!.focus(); assert.equal(key(control()!, "ArrowDown").defaultPrevented, false);
				assert.equal(f.document.activeElement, control());
				assert.equal(key(control()!, "Tab").defaultPrevented, true);
				assert.equal(f.document.activeElement, control(), "no Tab cycling exception");
			});
			await f.click(control()!); assert.ok(child()); assert.ok(popover());
			await act(async () => { key(f.document.activeElement!, "Escape"); });
			assert.equal(child(), null); assert.ok(popover()); assert.equal(f.document.activeElement, control());
			await f.click(action); assert.equal(runs, 1); assert.equal(popover(), null); assert.equal(mounts[1]!.signal.aborted, true);
			await f.resize(900); assert.ok(control()); assert.equal(mounts.length, 3);
			await act(async () => { unregister(); unregister(); });
			assert.equal(control(), null); assert.equal(mounts[2]!.signal.aborted, true);
			assert.deepEqual(cleaned, mounts.map(mount => mount.signal));
		} finally { await f.close(); }
	});

	it("real provider renders only placements, counts core doors, shares busy state and overflows adaptively", async () => {
		let context!: PluginFrontendContext, release!: () => void;
		const runs: PluginActionContext[] = [];
		const f = await mountPluginChrome({ activate(ctx) {
			context = ctx;
			ctx.registerView({ id: "unplaced-view", name: "No automatic view link", mount() {} });
			ctx.registerAction({ id: "run", name: "Fixture action", icon: '<svg viewBox="0 0 24 24"><path data-fixture-svg="true" d="M0 0h24v24H0z" /></svg>', run(value) { runs.push(value); return new Promise<void>(resolve => { release = resolve; }); } });
			ctx.registerAction({ id: "unplaced", name: "Invisible action", run() {} });
			for (let i = 0; i < 3; i++) ctx.placeAction({ id: `sidebar-${i}`, actionId: "run", location: "sidebar" });
			ctx.placeAction({ id: "graph", actionId: "run", location: "graph" });
			ctx.placeAction({ id: "top", actionId: "run", location: "top-bar", sessions: ["teaching"], iconOnly: true });
			ctx.registerAction({ id: "fallback", name: "Uses manifest icon", run() {} });
			ctx.placeAction({ id: "fallback", actionId: "fallback", location: "top-bar", sessions: ["teaching"] });
		} }, <><PluginSidebarActions><button>Teaching</button><button>Practice</button></PluginSidebarActions><PluginGraphActions /><TopBar><h1 data-plugin-chrome-title>Session</h1><div className="min-w-4 flex-1" aria-hidden="true" /><PluginTopBarActions context={session} /></TopBar></>,
		{ catalogFetch: async () => { const info = pluginInfo(); return Response.json({ plugins: [{ ...info, manifest: { ...info.manifest!, icon: "layers" } }], directory: "/in-memory-plugins" }); } });
		try {
			const grid = () => f.document.querySelector('[data-testid="sidebar-actions"]')!;
			assert.ok(grid().className.includes("grid-cols-1"), "five total actions is one column");
			assert.equal(f.document.body.textContent?.includes("Invisible action"), false);
			assert.equal(f.document.body.textContent?.includes("No automatic view link"), false);
			await act(async () => { context.placeAction({ id: "sidebar-four", actionId: "run", location: "sidebar" }); });
			assert.ok(grid().className.includes("grid-cols-2"), "six total actions is two columns");
			assert.deepEqual([...grid().querySelectorAll("button")].slice(0, 2).map(button => button.textContent), ["Teaching", "Practice"]);
			await act(async () => { for (let i = 4; i < 10; i++) context.placeAction({ id: `sidebar-${i}`, actionId: "run", location: "sidebar" }); });
			assert.equal(grid().querySelectorAll("button").length, 12);
			assert.ok(grid().className.includes("max-h-[10.25rem]") && grid().className.includes("overflow-y-auto"));
			const rail = f.document.querySelector('[data-testid="plugin-graph-actions"]')!;
			assert.ok(rail.className.includes("top-11") && rail.className.includes("p-2") && rail.className.includes("bottom-0"), "closed sidebar reserves floating toggle and native lights row; inner padding keeps buttons at 8px edges");
			assert.ok(rail.classList.contains("pointer-events-none"), "transparent rail and gaps pass pointer/wheel input through to the canvas");
			assert.ok(rail.classList.contains("overflow-y-auto"), "bounded rail remains a scroll ancestor for wheel input over buttons");
			const graphButton = rail.querySelector<HTMLButtonElement>("button")!;
			assert.ok(graphButton.classList.contains("pointer-events-auto"), "buttons opt back into hit testing and wheel events bubble to the rail");
			assert.ok(graphButton.className.includes("size-9") && graphButton.className.includes("bg-card/85"));
			assert.equal(graphButton.getAttribute("title"), "Fixture action");
			assert.ok(await waitForPluginIcon(() => f.document.querySelector('[data-plugin-action="fixture/fallback"] .lucide-layers')));
			assert.ok(graphButton.querySelector("[data-fixture-svg]"));
			assert.equal(graphButton.querySelector(".lucide-layers"), null, "explicit action SVG wins over the manifest icon");
			const inline = f.document.querySelector<HTMLButtonElement>('[data-plugin-action="fixture/top"]')!;
			assert.ok(inline.querySelector("[data-fixture-svg]"));
			assert.equal(inline.textContent, "", "only the icon is visible in the top bar");
			assert.equal(inline.getAttribute("aria-label"), "Fixture action");
			assert.equal(inline.title, "Fixture action");
			assert.equal(f.document.querySelector('[data-plugin-action="fixture/fallback"]')?.textContent, "Uses manifest icon");
			assert.equal(f.document.querySelector('[data-testid="plugin-top-bar-actions"] > [aria-hidden="true"]')?.textContent, "Uses manifest icon",
				"overflow measures the actual inline presentation");
			assert.throws(() => context.placeAction({ id: "invalid", actionId: "run", location: "top-bar", sessions: ["teaching"], iconOnly: "true" as unknown as boolean }), /iconOnly must be a boolean/);
			await f.click(graphButton);
			assert.deepEqual(runs, [{ placement: "graph", surface: "graph" }]);
			assert.equal(graphButton.disabled, true);
			assert.equal(inline.disabled, true);
			assert.equal(inline.getAttribute("aria-busy"), "true");
			assert.equal(grid().querySelectorAll("button[disabled]").length, 10, "same action busy across every placement");
			await f.click(graphButton); assert.equal(runs.length, 1);
			await act(async () => { release(); });
			assert.equal(graphButton.disabled, false);
			await f.resize(280);
			const trigger = f.document.querySelector<HTMLButtonElement>('[aria-label="More plugin actions"]');
			assert.ok(trigger, "overflow trigger survives when the title consumes the available width");
			await f.click(trigger);
			assert.ok(f.document.querySelector('[data-testid="plugin-top-bar-menu"] [role="menu"][aria-label="More plugin actions"]'));
			const overflow = f.document.querySelector('[data-testid="plugin-top-bar-menu"] [data-plugin-action="fixture/top"]')!;
			assert.equal(overflow.getAttribute("role"), "menuitem");
			assert.equal(overflow.textContent, "Fixture action", "the More menu still shows the action name");
			assert.ok(overflow.querySelector("[data-fixture-svg]"));
			assert.ok(await waitForPluginIcon(() => f.document.querySelector('[data-testid="plugin-top-bar-menu"] [data-plugin-action="fixture/fallback"] .lucide-layers')));
			await f.click(f.document.querySelector<HTMLButtonElement>('[data-testid="plugin-top-bar-menu"] button')!);
			assert.deepEqual(runs[1], session);
			assert.equal(f.document.querySelector('[data-testid="plugin-top-bar-menu"]'), null);
			await act(async () => { release(); });
			await f.resize(900);
			assert.equal(f.document.querySelector('[aria-label="More plugin actions"]'), null, "wide header restores inline action");
		} finally { await f.close(); }
	});

	it("placedSidebarWidgets filters active enabled plugins and preserves registration order", () => {
		const first = plugin("alpha"), second = plugin("beta");
		assert.deepEqual(placedSidebarWidgets([first]), []);
		first.sidebarWidgets = [
			{ id: "first", name: "First widget", mount() {} },
			{ id: "second", name: "Second widget", mount() {} },
		];
		second.sidebarWidgets = [{ id: "third", name: "Third widget", mount() {} }];
		assert.deepEqual(
			placedSidebarWidgets([first, second]).map(item => ({ key: item.key, pluginId: item.pluginId, revision: item.revision, id: item.widget.id })),
			[
				{ key: "alpha/first", pluginId: "alpha", revision: "fixture-1", id: "first" },
				{ key: "alpha/second", pluginId: "alpha", revision: "fixture-1", id: "second" },
				{ key: "beta/third", pluginId: "beta", revision: "fixture-1", id: "third" },
			],
		);
		second.info.enabled = false;
		assert.equal(placedSidebarWidgets([second]).length, 0);
		first.phase = "loading";
		assert.equal(placedSidebarWidgets([first]).length, 0);
		first.phase = "error";
		assert.equal(placedSidebarWidgets([first]).length, 0);
	});

	it("sidebar widgets validate registration, mount once in StrictMode, ignore unrelated publishes, and clean up on unregister/revision/disable", async () => {
		let context!: CustomPluginFrontendContext;
		let unregister: (() => void) | undefined;
		let mounts = 0;
		let cleanups = 0;
		const signals: AbortSignal[] = [];
		const mountWidget = (container: HTMLElement, signal: AbortSignal) => {
			mounts++;
			signals.push(signal);
			const node = container.ownerDocument.createElement("div");
			node.dataset.widgetBody = String(mounts);
			node.textContent = `Widget #${mounts}`;
			container.appendChild(node);
			return () => { cleanups++; };
		};
		const f = await mountPluginChrome({
			activate(rawCtx) {
				const ctx = rawCtx as CustomPluginFrontendContext;
				context = ctx;
				assert.throws(() => ctx.registerSidebarWidget({ id: "", name: "Empty id", mount() {} }));
				assert.throws(() => ctx.registerSidebarWidget({ id: "../bad", name: "Unsafe id", mount() {} }));
				assert.throws(() => ctx.registerSidebarWidget({ id: "valid", name: "   ", mount() {} }));
				assert.throws(() => ctx.registerSidebarWidget({ id: "valid", name: "No mount", mount: null as unknown as () => void }));
				unregister = ctx.registerSidebarWidget({ id: "momentum", name: "Momentum", mount: mountWidget });
				assert.throws(() => ctx.registerSidebarWidget({ id: "momentum", name: "Duplicate", mount() {} }), /Duplicate plugin registration/);
			},
		}, <PluginSidebarWidgets />, { strictMode: true });
		try {
			await act(async () => { await Promise.resolve(); });
			const wrapper = f.document.querySelector('[data-testid="plugin-sidebar-widgets"]');
			assert.ok(wrapper, "renders wrapper when active widget exists");
			assert.ok(wrapper.className.includes("mx-3") && wrapper.className.includes("mb-2") && wrapper.className.includes("shrink-0"));
			const slot = wrapper.querySelector('[data-plugin-sidebar-widget="fixture/momentum"]');
			assert.ok(slot && slot.classList.contains("min-w-0"));
			const bodyNode = slot.querySelector('[data-widget-body="1"]');
			assert.ok(bodyNode, "mounts widget content once under StrictMode");
			assert.equal(mounts, 1);
			assert.equal(cleanups, 0);
			assert.equal(signals[0]?.aborted, false);

			// Unrelated snapshot publishes must not unmount or remount the widget.
			await act(async () => {
				context.refreshActions();
				context.registerAction({ id: "unrelated", name: "Unrelated", run() {} });
				await Promise.resolve();
			});
			assert.equal(mounts, 1, "unrelated publish does not remount widget");
			assert.equal(cleanups, 0);
			assert.equal(signals[0]?.aborted, false);
			assert.equal(f.document.querySelector('[data-widget-body="1"]'), bodyNode, "preserves mounted DOM node");

			// Idempotent unregister aborts signal, cleans up DOM, and hides empty wrapper.
			await act(async () => { unregister?.(); unregister?.(); await Promise.resolve(); });
			assert.equal(signals[0]?.aborted, true);
			assert.equal(cleanups, 1);
			assert.equal(f.document.querySelector('[data-testid="plugin-sidebar-widgets"]'), null);

			// Re-registering and changing revision aborts previous mount and mounts cleanly for new revision.
			await act(async () => {
				context.registerSidebarWidget({ id: "momentum", name: "Momentum", mount: mountWidget });
				await Promise.resolve();
			});
			assert.equal(mounts, 2);
			assert.equal(signals[1]?.aborted, false);
			assert.ok(f.document.querySelector('[data-widget-body="2"]'));

			await act(async () => {
				f.owner.manager.reconcile([{ ...pluginInfo(), revision: "fixture-2" }]);
				await new Promise(resolve => setTimeout(resolve, 10));
			});
			assert.equal(signals[1]?.aborted, true, "revision change aborts prior mount signal");
			assert.equal(cleanups, 2, "revision change runs prior mount cleanup");
			assert.equal(mounts, 3, "new revision mounts fresh widget");
			assert.equal(signals[2]?.aborted, false);
			assert.ok(f.document.querySelector('[data-widget-body="3"]'));

			// Disabling the plugin aborts signal, cleans up, and removes wrapper.
			await act(async () => {
				f.owner.manager.reconcile([{ ...pluginInfo(), revision: "fixture-2", enabled: false, status: "disabled" }]);
				await Promise.resolve();
			});
			assert.equal(signals[2]?.aborted, true);
			assert.equal(cleanups, 3);
			assert.equal(f.document.querySelector('[data-testid="plugin-sidebar-widgets"]'), null);
		} finally { await f.close(); }
	});

	it("returns null with zero widgets and isolates a throwing widget mount without breaking siblings", async () => {
		const emptyFixture = await mountPluginChrome({ activate() {} }, <PluginSidebarWidgets />);
		try {
			await act(async () => { await Promise.resolve(); });
			assert.equal(emptyFixture.document.querySelector('[data-testid="plugin-sidebar-widgets"]'), null);
		} finally { await emptyFixture.close(); }

		let brokenMounts = 0;
		const f = await mountPluginChrome({
			activate(rawCtx) {
				const ctx = rawCtx as CustomPluginFrontendContext;
				ctx.registerSidebarWidget({
					id: "broken",
					name: "Broken widget",
					mount() {
						brokenMounts++;
						throw new Error("widget boom");
					},
				});
				ctx.registerSidebarWidget({
					id: "healthy",
					name: "Healthy widget",
					mount(container) {
						const el = container.ownerDocument.createElement("span");
						el.dataset.healthyWidget = "true";
						el.textContent = "Still alive";
						container.appendChild(el);
					},
				});
			},
		}, <><PluginSidebarWidgets /><div data-testid="sidebar-sentinel">Background agents</div></>);
		try {
			await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
			const brokenSlot = f.document.querySelector('[data-plugin-sidebar-widget="fixture/broken"]');
			const alert = brokenSlot?.querySelector('[role="alert"]');
			assert.ok(alert, "renders inline role=alert error fallback");
			assert.ok(alert.textContent?.includes("Broken widget"));
			assert.ok(alert.textContent?.includes("widget boom"));
			assert.equal(brokenMounts, 1, "throwing mount does not loop on error report publish");
			assert.equal(f.document.querySelector('[data-plugin-sidebar-widget="fixture/healthy"] [data-healthy-widget]')?.textContent, "Still alive");
			assert.equal(f.document.querySelector('[data-testid="sidebar-sentinel"]')?.textContent, "Background agents");
		} finally { await f.close(); }
	});

	it("rejects unsafe action icons at registration and falls back to PuzzleIcon if an unsafe icon reaches chrome", async () => {
		let context!: PluginFrontendContext;
		const safeAction: PluginAction = { id: "safe", name: "Safe action", run() {} };
		const f = await mountPluginChrome({ activate(ctx) {
			context = ctx;
			ctx.registerAction(safeAction);
			ctx.placeAction({ id: "safe-sidebar", actionId: "safe", location: "sidebar" });
		} }, <PluginSidebarActions><button>Teaching</button></PluginSidebarActions>);
		try {
			for (const badIcon of [
				'<svg><img srcset="https://evil/p.png 1x"/></svg>',
				"<svg><style>body{display:none}</style></svg>",
				'<svg><rect style="fill:u\\72 l(https://evil/x)"/></svg>',
				"<svg><path href = https://evil/x/></svg>",
			]) {
				assert.throws(
					() => context.registerAction({ id: "bad", name: "Bad", icon: badIcon, run() {} }),
					/SVG/i,
					`registerAction must reject unsafe icon: ${badIcon}`,
				);
			}
			// Defense-in-depth: even if an action object is mutated post-registration, ActionIcon falls back to PuzzleIcon
			safeAction.icon = '<svg><img srcset="https://evil/p.png 1x"/><path data-unsafe-chrome="true" d="M0 0"/></svg>';
			await f.render(<PluginSidebarActions><button>Teaching</button></PluginSidebarActions>);
			const pluginBtn = f.document.querySelector('[data-plugin-action="fixture/safe-sidebar"]')!;
			assert.equal(pluginBtn.querySelector("img") === null, true, "unsafe icon markup must not be injected into chrome");
			assert.equal(pluginBtn.querySelector("[data-unsafe-chrome]") === null, true);
			assert.equal(pluginBtn.querySelector("svg") !== null, true, "chrome must render fallback PuzzleIcon");
		} finally { await f.close(); }
	});
});
