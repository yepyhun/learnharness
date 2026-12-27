"use client";
/**
 * The lazily-loaded Settings dialog modal and body. Kept separate from
 * settings-dialog-provider.tsx so root-layout pages do not parse or retain
 * the 8 settings section modules until the user actually opens Settings.
 */

import {
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
	type ReactElement,
	type ReactNode,
} from "react";
import { BotIcon, KeyIcon, KeyboardIcon, PaletteIcon, PlugIcon, PuzzleIcon, SettingsIcon, WaypointsIcon, type LucideIcon } from "lucide-react";
import { PluginIdentityIcon } from "@/components/plugin-icon";
import { HostDialog } from "@/components/host-dialog";
import type { CloseOutcome } from "@/components/interaction-layers";
import {
	CURRENT_SETTINGS_VERSION,
	resolveExpandByDefault,
	type AppearanceSettings,
	type CompactionSettings,
	type DisclosureKind,
	type GraphSettings,
	type ModelsSettings,
	type PluginInfo,
	type UserSettings,
} from "@/src/core";
import { useAppearance } from "./appearance.tsx";
import { SettingsSection } from "./controls.tsx";
import { UpdateSettings } from "./update-settings.tsx";
import { AgentSection, composePromptSwitch } from "./agent-section.tsx";
import { MENU_CLOSE_EVENT, MENU_OPEN_EVENT } from "@/components/menu-shell";
import { notifySettingsSaved } from "@/components/settings-signal";
import { KeysSection } from "./keys-section.tsx";
import { Hint } from "@/components/ui/hint";
import { AppearanceSection, GraphSection, StartExpandedSwitches } from "./appearance-section.tsx";
import { KeyboardSection } from "./keyboard-section.tsx";
import { PluginsSection } from "./plugins-section.tsx";
import { PluginSettingsPage } from "./plugin-settings-page.tsx";
import { usePlugins } from "@/components/plugins";
import { newWriteOrder, WriteOrderContext, type SectionId, type SettingsWriteOrder } from "./settings-dialog-provider.tsx";

const SECTIONS = [
	{ id: "keys", label: "Providers", icon: KeyIcon },
	{ id: "agent", label: "Agent", icon: BotIcon },
	{ id: "appearance", label: "Appearance", icon: PaletteIcon },
	{ id: "graph", label: "Graph", icon: WaypointsIcon },
	{ id: "keyboard", label: "Keyboard", icon: KeyboardIcon, hint: "Stored on this device" },
	{ id: "general", label: "General", icon: SettingsIcon },
] as const;

type DialogSettingsSection = "general" | "agent" | "models" | "appearance" | "graph" | "compaction" | "records";
type SectionBodyInput =
	| object
	| ((record: UserSettings | undefined, fileAccessError: string | null) => object | null);

const pendingStandaloneWrites = new Set<Promise<unknown>>();

async function waitForPendingStandaloneWrites() {
	while (pendingStandaloneWrites.size > 0) {
		await Promise.all([...pendingStandaloneWrites]);
	}
}

// Settings runs on supported browsers that predate Promise.withResolvers.
function settingsCompletion() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}
function isRecordObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function isCanonicalSettingsRecord(value: unknown): value is UserSettings {
	return isRecordObject(value) && typeof value.version === "number" &&
		Number.isInteger(value.version) && value.version >= 1;
}
function isCanonicalSectionAck(value: unknown, section: DialogSettingsSection): value is UserSettings {
	return isCanonicalSettingsRecord(value) && isRecordObject(value[section]);
}
function parseSettingsRead(body: unknown) {
	if (!isRecordObject(body) || !("settings" in body)) return null;
	const { settings, fileAccessError } = body;
	if (settings !== null && !isCanonicalSettingsRecord(settings)) return null;
	if (fileAccessError !== undefined && typeof fileAccessError !== "string") return null;
	return {
		record: settings ?? { version: CURRENT_SETTINGS_VERSION },
		fileAccessError: fileAccessError ?? null,
	};
}
function publishCanonical(
	authority: SettingsWriteOrder,
	stored: UserSettings,
	fileAccessError: string | null,
	onAppearanceChange: (next: AppearanceSettings | undefined) => void,
) {
	authority.revision++;
	authority.record = stored;
	authority.fileAccessError = fileAccessError;
	for (const apply of authority.listeners) apply(stored, fileAccessError);
	// Every accepted response is a full canonical record, including
	// appearance saved by an earlier, still-pending section request.
	onAppearanceChange(stored.appearance);
}

export function SettingsDialog({
	onClose,
	initialSection,
	initialRow,
	navigationRequest,
	layerId,
}: {
	onClose: () => CloseOutcome;
	initialSection: SectionId;
	navigationRequest: number;
	layerId: string;
	/** The keys-section row to unfold (see DialogContext above). */
	initialRow: string | null;
}) {
	// Keep the original visual frame and plain dim backdrop. The shared
	// untransformed boundary also contains this modal's portaled menus.
	return <SettingsDialogBody onClose={onClose} initialSection={initialSection}
		initialRow={initialRow} navigationRequest={navigationRequest}
		renderFrame={frame => <HostDialog open layerId={layerId} ownerId={null}
			onClose={onClose} frame={frame} aria-label="Settings"
			backdropProps={{
				className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80",
				"data-testid": "settings-backdrop",
			}}>{frame.props.children}</HostDialog>} />;
}

/** The dialog without the portal/backdrop — the SSR-testable frame
 *  (portals render nothing under renderToStaticMarkup). */
export function SettingsDialogBody({
	onClose,
	initialSection = "keys",
	initialRow = null,
	navigationRequest = 0,
	renderFrame,
}: {
	onClose: () => void;
	/** The runtime supplies the shared modal shell; standalone SSR retains the frame. */
	renderFrame?: (frame: ReactElement<{ children: ReactNode }>) => ReactNode;
	initialSection?: SectionId;
	/** Repeated opens must retarget even when the requested section is unchanged. */
	navigationRequest?: number;
	/** The keys row to unfold on arrival (null = none). While-open
	 *  retargets follow it exactly like initialSection below. */
	initialRow?: string | null;
}) {
	const { onAppearanceChange } = useAppearance();
	const appearanceChangeRef = useRef(onAppearanceChange);
	appearanceChangeRef.current = onAppearanceChange;
	const inheritedWriteOrder = useContext(WriteOrderContext);
	const standaloneWriteOrder = useRef(newWriteOrder());
	const writeOrder = inheritedWriteOrder ?? standaloneWriteOrder;
	const { snapshot } = usePlugins();
	const [record, setRecord] = useState<UserSettings | null | undefined>(
		undefined,
	);
	const [error, setError] = useState<{ key: string; message: string } | null>(null);
	const [fileAccessError, setFileAccessError] = useState<string | null>(null);
	// MenuShell open-count — drives the content column's scroll lock.
	const [openMenus, setOpenMenus] = useState(0);
	const contentRef = useRef<HTMLDivElement | null>(null);
	// Scroll-lock (fix wave, owner ruling: the scrollbar MAY stay,
	// scrolling must NOT happen, nothing may move): the content column
	// keeps overflow-y-auto — the scrollbar and every width stay exactly
	// as they are — and while any MenuShell is open, non-passive wheel +
	// touchmove listeners on the column preventDefault. React attaches
	// synthetic wheel/touch passively at the root, so this needs the
	// native-listener ref seam.
	useEffect(() => {
		const el = contentRef.current;
		if (!el || openMenus === 0) return;
		const block = (e: Event) => e.preventDefault();
		el.addEventListener("wheel", block, { passive: false });
		el.addEventListener("touchmove", block, { passive: false });
		return () => {
			el.removeEventListener("wheel", block);
			el.removeEventListener("touchmove", block);
		};
	}, [openMenus]);

	useEffect(() => {
		const onOpen = () => setOpenMenus((n) => n + 1);
		const onClose = () => setOpenMenus((n) => Math.max(0, n - 1));
		window.addEventListener(MENU_OPEN_EVENT, onOpen);
		window.addEventListener(MENU_CLOSE_EVENT, onClose);
		return () => {
			window.removeEventListener(MENU_OPEN_EVENT, onOpen);
			window.removeEventListener(MENU_CLOSE_EVENT, onClose);
		};
	}, []);
	const [active, setActive] = useState<SectionId>(initialSection);
	// A deep-link fired while the dialog is ALREADY open (first exercised by
	// the wave-6 embedding picker's "Add a provider key first…" link — the
	// picker itself died with wave 7, the mechanism is general) changes
	// initialSection under our feet — follow it, or the link silently does
	// nothing.
	useEffect(() => {
		setActive(initialSection);
	}, [initialSection, navigationRequest]);

	const enabledPlugins = snapshot.plugins.filter(plugin => plugin.info.enabled && (plugin.info.origin === "core" || snapshot.communityEnabled));
	const activePluginId = active.startsWith("plugin:") ? active.slice("plugin:".length) : null;
	const installedPlugin = snapshot.plugins.find(plugin => plugin.info.id === activePluginId);
	const restrictedPlugin = installedPlugin?.info.origin === "community" && !snapshot.communityEnabled;
	const activePlugin = restrictedPlugin ? undefined : installedPlugin;
	// Keep a deep link pending while discovery loads. Restricted and uninstalled
	// destinations return to management without retaining the previous page.
	const missingPlugin = activePluginId !== null && (restrictedPlugin || (!activePlugin && !snapshot.loading));
	const management = installedPlugin?.info.origin === "core" ? "core-plugins" : "plugins";
	useEffect(() => {
		if (missingPlugin) setActive(management);
	}, [missingPlugin, management]);
	const selected = missingPlugin ? management : active;
	const navSections: ({ id: SectionId; label: string } & ({ icon: LucideIcon } | { plugin: PluginInfo }))[] = [
		...SECTIONS,
		{ id: "core-plugins", label: "Core plugins", icon: PlugIcon },
		{ id: "plugins", label: "Community plugins", icon: PuzzleIcon },
		...enabledPlugins.map(({ info }) => ({ id: `plugin:${info.id}` as const, label: info.manifest?.name ?? info.id, plugin: info })),
	];

	// A save may finish after its original dialog closes. Publish its
	// acknowledged snapshot to whichever Settings instance is mounted now.
	useEffect(() => {
		const authority = writeOrder.current;
		const apply = (record: UserSettings, fileAccessError: string | null) => {
			setRecord(record);
			setFileAccessError(fileAccessError);
		};
		authority.listeners.add(apply);
		return () => { authority.listeners.delete(apply); };
	}, [writeOrder]);

	// Fetch once per dialog mount. 200 {settings: null} is FIRST BOOT.
	// A GET started before a newer acknowledged save cannot roll it back.
	useEffect(() => {
		const authority = writeOrder.current;
		const revisionAtRead = authority.revision;
		const issuedAtRead = authority.issued;
		const idleAtRead = authority.pendingWrites === 0 && !authority.promptDeletion;
		let alive = true;
		const applyLoaded = (loaded: UserSettings | null, fileAccessError: string | null = null) => {
			if (!alive) return;
			const unchanged = authority.revision === revisionAtRead;
			const canAdopt = unchanged && loaded !== null && (
				!authority.needsRefresh ||
				(idleAtRead && authority.issued === issuedAtRead && authority.pendingWrites === 0 && !authority.promptDeletion)
			);
			if (canAdopt) {
				const hadNeedsRefresh = authority.needsRefresh;
				authority.needsRefresh = false;
				authority.record = loaded;
				authority.fileAccessError = fileAccessError;
				if (hadNeedsRefresh) appearanceChangeRef.current(loaded.appearance);
			}
			setRecord(canAdopt ? loaded : (authority.record ?? loaded));
			setFileAccessError(canAdopt ? fileAccessError : (authority.fileAccessError ?? null));
		};
		const load = async () => {
			if (!inheritedWriteOrder) await waitForPendingStandaloneWrites();
			if (!alive) return;
			try {
				const r = await fetch("/api/settings");
				if (!r.ok) throw new Error(`status ${r.status}`);
				const body: unknown = await r.json();
				const loaded = parseSettingsRead(body);
				applyLoaded(loaded?.record ?? null, loaded?.fileAccessError);
			} catch {
				applyLoaded(null);
			}
		};
		void load();
		return () => { alive = false; };
	}, [inheritedWriteOrder, writeOrder]);

	const refreshCanonical = useCallback(async (authority: SettingsWriteOrder): Promise<boolean> => {
		try {
			const res = await fetch("/api/settings", { cache: "no-store" });
			if (!res.ok) return false;
			const loaded = parseSettingsRead(await res.json());
			if (!loaded) return false;
			publishCanonical(authority, loaded.record, loaded.fileAccessError, appearanceChangeRef.current);
			authority.needsRefresh = false;
			return true;
		} catch {
			return false;
		}
	}, []);

	/** ONE writer for the whole dialog: serialize section PUTs FIFO in
	 *  click order, compose deferred section updates from the latest
	 *  confirmed record, and surface route errors inline (a 400 is a
	 *  schema mistake caught by the validation surface). */
	const write = useCallback(
		(
			section: DialogSettingsSection,
			bodyOrCompose: SectionBodyInput,
			confirms?: (stored: UserSettings) => boolean,
			field?: string,
		): Promise<boolean> => {
			const authority = writeOrder.current;
			const key = field === undefined ? section : `${section}:${field}`;
			const fail = (message: string | number) => {
				setError({ key, message: `${section}: ${message}` });
				return false;
			};
			const clearError = () => setError(current => current?.key === key ? null : current);
			const unconfirmed = "Could not confirm saved settings.";
			authority.issued++;
			authority.pendingWrites++;
			const result = authority.queue.then(async () => {
				let awaitingAck = false;
				try {
					while (authority.promptDeletion) await authority.promptDeletion;
					if (authority.needsRefresh && !await refreshCanonical(authority)) {
						return fail(unconfirmed);
					}

					const body = typeof bodyOrCompose === "function"
						? bodyOrCompose(authority.record, authority.fileAccessError ?? null)
						: bodyOrCompose;
					if (body === null) {
						clearError();
						return true;
					}

					const payload = JSON.stringify(body);
					// Until the route rejects the write or returns its canonical
					// record, transport and response failures leave its outcome unknown.
					awaitingAck = true;
					const res = await fetch(`/api/settings/${section}`, {
						method: "PUT",
						headers: { "content-type": "application/json" },
						body: payload,
					});
					if (!res.ok) {
						authority.needsRefresh = res.status !== 400 && res.status !== 404;
						awaitingAck = false;
						const detail: unknown = await res.json().catch(() => null);
						return fail(isRecordObject(detail) && typeof detail.error === "string" ? detail.error : res.status);
					}

					const reply: unknown = await res.json().catch(() => null);
					const stored = isRecordObject(reply) ? reply.settings : undefined;
					const fileAccessError = isRecordObject(reply) ? reply.fileAccessError : undefined;
					if (!isCanonicalSectionAck(stored, section) ||
						(fileAccessError !== undefined && typeof fileAccessError !== "string")) {
						authority.needsRefresh = true;
						return fail(`${unconfirmed} Your input has been kept.`);
					}

					awaitingAck = false;
					publishCanonical(authority, stored, fileAccessError ?? null, appearanceChangeRef.current);
					authority.needsRefresh = false;
					notifySettingsSaved(section);
					const confirmed = confirms?.(stored) ?? true;
					if (confirmed) clearError();
					return confirmed;
				} catch (error) {
					if (awaitingAck) authority.needsRefresh = true;
					return fail(error instanceof Error ? error.message : String(error));
				} finally {
					authority.pendingWrites--;
				}
			});
			authority.queue = result.then(() => {});
			if (!inheritedWriteOrder && (section === "agent" || section === "compaction")) {
				pendingStandaloneWrites.add(result);
				void result.finally(() => pendingStandaloneWrites.delete(result));
			}
			return result;
		},
		[inheritedWriteOrder, refreshCanonical, writeOrder],
	);

	async function deletePromptOverride(path: string, remove: () => Promise<boolean>) {
		const authority = writeOrder.current;
		// DELETE only acknowledges a key removal. Don't patch a mirror that
		// hasn't seen preceding full-record ACKs, and never queue a delete.
		if (authority.promptDeletion || authority.pendingWrites) return "settings-busy" as const;
		const settled = settingsCompletion();
		authority.promptDeletion = settled.promise;
		try {
			if (!await remove()) return "delete-failed" as const;
			const stored = authority.record;
			if (stored?.agent?.prompts?.[path] !== undefined) {
				const patched = { ...stored, agent: composePromptSwitch(stored.agent, path, false) };
				authority.revision++;
				authority.record = patched;
				for (const apply of authority.listeners) apply(patched, authority.fileAccessError ?? null);
			}
			return "deleted" as const;
		} finally {
			authority.promptDeletion = undefined;
			settled.resolve();
		}
	}

	// Each click flips the last acknowledged value via the host's serialized queue.
	function toggleDisclosure(kind: DisclosureKind) {
		void write("appearance", (current) => {
			const appearance = current?.appearance;
			const open = resolveExpandByDefault(appearance?.expandByDefault)[kind];
			return { ...appearance, expandByDefault: { ...appearance?.expandByDefault, [kind]: !open } };
		});
	}

	const frame = (
		<div
			tabIndex={-1}
			role="dialog"
			aria-modal="true"
			aria-label="Settings"
			data-testid="settings-dialog"
			className="settings-dialog-pop flex h-[620px] max-h-[85vh] w-[920px] max-w-[90vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl"
			onClick={(e) => e.stopPropagation()}
		>
			{/* Header — the app's quiet CMU title language. */}
			<header className="flex h-15 shrink-0 items-center gap-3 border-b border-border px-5">
				<h2 className="font-title text-2xl tracking-tight">Settings</h2>
				<Hint
						// Esc closes through the shared interaction owner.
						label="Close"
						binding="escape"
						side="left"
					>
						<button
					type="button"
					aria-label="Close settings"
					data-testid="settings-close"
					className="ml-auto size-7 rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					onClick={onClose}
				>
					<svg
						viewBox="0 0 16 16"
						className="mx-auto size-3.5"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.5"
					>
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
					</Hint>
			</header>

			<div className="flex min-h-0 flex-1">
				{/* Left nav — mono labels and theme-inherited decorative icons,
					    active = bg-accent. */}
				<nav
					aria-label="Settings sections"
					data-testid="settings-nav"
					className="flex min-h-0 w-48 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-2"
				>
					{navSections.map((s, index) => (
						<div key={s.id} className="shrink-0">
							{index === SECTIONS.length && <hr className="my-2 border-border" />}
							<button
								type="button"
								data-testid={`settings-nav-${s.id}`}
								aria-current={selected === s.id}
								className={`flex w-full items-center gap-2 break-words rounded-sm px-3 py-1.5 text-left font-ui text-sm transition-colors ${
									selected === s.id
										? "bg-accent text-foreground"
										: "text-muted-foreground hover:bg-accent hover:text-foreground"
								}`}
								onClick={() => setActive(s.id)}
							>
								{"icon" in s ? <s.icon aria-hidden="true" focusable="false" className="size-3.5 shrink-0" />
									: <PluginIdentityIcon info={s.plugin} className="size-3.5 shrink-0" />}
								<span className="min-w-0">{s.label}</span>
							</button>
							{s.id === "plugins" && <hr className="my-2 border-border" />}
						</div>
					))}
				</nav>

				{/* Content column — one section at a time, this scrolls — and
				    LOCKS while any MenuShell is open (owner ruling: no
				    scrolling with a dropdown down; MenuShell announces
				    open/close, the count keeps overlap honest). The lock
				    intercepts wheel/touch instead of hiding the scrollbar —
				    nothing may shift when the lock engages. */}
				<div
					ref={contentRef}
					className="min-w-0 flex-1 overflow-y-auto"
					data-testid="settings-content"
				>
					{error && !activePluginId && selected !== "plugins" && selected !== "core-plugins" && (
						<p
							role="alert"
							className="m-4 rounded-sm border border-error/40 px-3 py-2 text-xs text-error"
							data-testid="settings-error"
						>
							{error.message}
						</p>
					)}
					{selected === "plugins" || selected === "core-plugins" ? <PluginsSection origin={selected === "core-plugins" ? "core" : "community"} onOpenSettings={pluginId => setActive(`plugin:${pluginId}`)} />
						: activePlugin ? <PluginSettingsPage key={`${activePlugin.info.id}/${activePlugin.info.revision}`} plugin={activePlugin}
							records={record ? record.records ?? {} : undefined} onRecordsChange={(next) => write("records", next)} />
							: activePluginId !== null ? <p role="status" className="px-6 py-5 text-xs text-muted-foreground">Loading plugins…</p>
								: record === undefined ? (
						<p className="px-6 py-5 text-xs text-muted-foreground/70">
							Loading settings…
						</p>
					) : record === null ? (
						<p className="px-6 py-5 text-xs text-muted-foreground/70">
							Settings could not be loaded — refresh to retry.
						</p>
					) : (
						<div>
							{active === "general" && (
								<SettingsSection
									title="General"
									testid="section-general"
								>
									<UpdateSettings
										autoUpdate={record.general?.autoUpdate ?? true}
										onAutoUpdateChange={(on) =>
											void write("general", { ...record.general, autoUpdate: on })
										}
									/>
								</SettingsSection>
							)}
							{active === "keys" && (
								<SettingsSection title="Providers" testid="section-keys">
									<KeysSection initialRow={initialRow ?? undefined} />
								</SettingsSection>
							)}
							{active === "agent" && (
								<SettingsSection
									title="Agent"
									testid="section-agent"
								>
									<AgentSection
										agent={record.agent}
										fileAccessError={fileAccessError}
										models={record.models}
										graph={record.graph}
										compaction={record.compaction}
										onModelsChange={(next: ModelsSettings) =>
											void write("models", next)
										}
										onSectionChange={(next, confirms) =>
											write("agent", next, confirms && (stored => confirms(stored.agent ?? {})))
										}
										onSectionEdit={(field, compose, confirms) =>
											write(
												"agent",
												(current, currentFileAccessError) => compose(current?.agent, currentFileAccessError),
												confirms && (stored => confirms(stored.agent ?? {})),
												field,
											)
										}
										onDeletePromptOverride={deletePromptOverride}
										onCompactionEdit={(field, edit) =>
											write("compaction", (current) => edit(current?.compaction), undefined, field)
										}
										onCompactionChange={(next: CompactionSettings) =>
											write("compaction", next)
										}
									/>
								</SettingsSection>
							)}
							{active === "appearance" && (
								<SettingsSection
									title="Appearance"
									testid="section-appearance"
								>
									<AppearanceSection
										appearance={record.appearance}
										onSectionChange={(next: AppearanceSettings) =>
											write("appearance", next)
										}
										onSectionEdit={(compose) =>
											write("appearance", (current) => compose(current?.appearance))
										}
									/>
									<StartExpandedSwitches onToggle={toggleDisclosure} />
								</SettingsSection>
							)}
							{active === "graph" && (
								<SettingsSection
									title="Graph"
									testid="section-graph"
								>
									<GraphSection
										graph={record.graph}
										onSectionChange={(next: GraphSettings) =>
											write("graph", next)
										}
										onSectionEdit={(compose) =>
											write("graph", (current) => compose(current?.graph))
										}
									/>
								</SettingsSection>
							)}
							{active === "keyboard" && (
								<SettingsSection
									title="Keyboard"
									hint="Stored on this device"
									testid="section-keyboard"
								>
									<KeyboardSection />
								</SettingsSection>
							)}
						</div>
					)}
				</div>
			</div>
		</div>
	);
	return renderFrame ? renderFrame(frame) : frame;
}
