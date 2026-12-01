import { App, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, moment, normalizePath, requestUrl } from "obsidian";
import { AuthError, Credentials, GoogleTasksClient, Http } from "./google";
import { GTask, MARKER_RE, SyncState, mergeNote } from "./merge";
import { TodayView, VIEW_TYPE } from "./view";

interface Settings {
	writeDailyNote: boolean;
	pushCompletion: boolean;
	lists: string; // 쉼표 구분, 비우면 전체
	showListName: boolean;
	intervalMin: number;
	onRemoved: "delete" | "strike";
	includeOverdue: boolean;
	dryRun: boolean;
	plannerHeading: string;
	/** 데스크톱 로그인 정보를 이 플러그인 data.json에 복사(Obsidian Sync로 모바일 공유) */
	shareLogin: boolean;
	sharedRefreshToken: string;
	sharedClientId: string;
	sharedClientSecret: string;
	state: { date: string; items: SyncState };
}

const DEFAULTS: Settings = {
	writeDailyNote: false,
	pushCompletion: true,
	lists: "",
	showListName: true,
	intervalMin: 5,
	onRemoved: "delete",
	includeOverdue: false,
	dryRun: false,
	plannerHeading: "Day planner",
	shareLogin: false,
	sharedRefreshToken: "",
	sharedClientId: "",
	sharedClientSecret: "",
	state: { date: "", items: {} },
};

const GT_PLUGIN = "obsidian-google-tasks";
const EDIT_QUIET_MS = 8_000;

const obsidianHttp: Http = async (req) => {
	const r = await requestUrl({
		url: req.url,
		method: req.method,
		headers: req.headers,
		body: req.body,
		contentType: req.contentType,
		throw: false,
	});
	let json: any = null;
	try {
		json = r.json;
	} catch {
		json = null;
	}
	return { status: r.status, json };
};

export default class GTasksDayPlannerPlugin extends Plugin {
	settings!: Settings;
	client!: GoogleTasksClient;
	tasks: GTask[] = [];
	lastError = "";
	lastSyncAt: number | null = null;
	syncing = false;
	private pending = false;
	private lastEditAt = 0;
	private selfWriteUntil = 0;
	private intervalId: number | null = null;
	private retryTimer: number | null = null;
	private modifyTimer: number | null = null;
	private statusEl!: HTMLElement;

	async onload() {
		await this.loadSettings();
		this.client = new GoogleTasksClient(obsidianHttp, () => this.credentials());

		this.registerView(VIEW_TYPE, (leaf) => new TodayView(leaf, this));
		this.addRibbonIcon("list-checks", "오늘 할 일 (Google Tasks)", () => this.openView());
		this.statusEl = this.addStatusBarItem();
		this.addSettingTab(new GTasksSettingTab(this.app, this));

		this.addCommand({ id: "open-today-view", name: "오늘 할 일 패널 열기", callback: () => this.openView() });
		this.addCommand({ id: "sync-now", name: "지금 동기화", callback: () => this.sync("manual") });

		this.registerEvent(this.app.workspace.on("editor-change", () => (this.lastEditAt = Date.now())));
		this.registerEvent(
			this.app.workspace.on("file-open", (f) => {
				if (f && f.path === this.dailyPath()) this.sync("file-open");
			}),
		);
		this.registerEvent(
			this.app.vault.on("modify", (f) => {
				if (!(f instanceof TFile) || f.path !== this.dailyPath()) return;
				if (Date.now() < this.selfWriteUntil) return;
				if (!this.settings.writeDailyNote || !this.settings.pushCompletion) return;
				if (this.modifyTimer) window.clearTimeout(this.modifyTimer);
				this.modifyTimer = window.setTimeout(() => this.checkNoteChanges(f), 1500);
			}),
		);

		this.resetInterval();
		this.app.workspace.onLayoutReady(() => this.sync("startup"));
		this.render();
	}

	onunload() {
		if (this.retryTimer) window.clearTimeout(this.retryTimer);
		if (this.modifyTimer) window.clearTimeout(this.modifyTimer);
	}

	// ---------- 설정 ----------
	async loadSettings() {
		this.settings = Object.assign({}, DEFAULTS, await this.loadData());
		this.settings.state ??= { date: "", items: {} };
	}
	async saveSettings() {
		await this.saveData(this.settings);
	}
	resetInterval() {
		if (this.intervalId) window.clearInterval(this.intervalId);
		const min = Math.max(1, Number(this.settings.intervalMin) || 5);
		this.intervalId = window.setInterval(() => this.sync("interval"), min * 60_000);
		this.registerInterval(this.intervalId);
	}

	// ---------- 인증 ----------
	private async gtPluginSettings(): Promise<any> {
		const p = (this.app as any).plugins?.getPlugin?.(GT_PLUGIN);
		if (p?.settings) return p.settings;
		try {
			const raw = await this.app.vault.adapter.read(normalizePath(`${this.app.vault.configDir}/plugins/${GT_PLUGIN}/data.json`));
			return JSON.parse(raw);
		} catch {
			return null;
		}
	}

	async credentials(): Promise<Credentials | null> {
		const gt = await this.gtPluginSettings();
		let refreshToken = "";
		try {
			refreshToken = window.localStorage.getItem("googleTaskRefreshToken") ?? "";
		} catch {
			/* noop */
		}
		refreshToken ||= gt?.googleRefreshToken || this.settings.sharedRefreshToken;
		const clientId = gt?.googleClientId || this.settings.sharedClientId;
		const clientSecret = gt?.googleClientSecret || this.settings.sharedClientSecret;

		if (this.settings.shareLogin && Platform.isDesktopApp && refreshToken && clientId && clientSecret) {
			if (
				this.settings.sharedRefreshToken !== refreshToken ||
				this.settings.sharedClientId !== clientId ||
				this.settings.sharedClientSecret !== clientSecret
			) {
				Object.assign(this.settings, { sharedRefreshToken: refreshToken, sharedClientId: clientId, sharedClientSecret: clientSecret });
				await this.saveSettings();
			}
		}
		if (!refreshToken) return null;
		return { clientId, clientSecret, refreshToken };
	}

	// ---------- 데일리 ----------
	today(): string {
		return moment().format("YYYY-MM-DD");
	}

	dailyPath(): string {
		const app = this.app as any;
		const pn = app.plugins?.getPlugin?.("periodic-notes")?.settings?.daily;
		const dn = app.internalPlugins?.getPluginById?.("daily-notes")?.instance?.options;
		const conf = pn?.enabled !== false && pn?.format ? pn : dn;
		const format = conf?.format || "YYYY-MM-DD";
		const folder = (conf?.folder || "").replace(/\/+$/, "");
		const name = moment().format(format);
		return normalizePath(folder ? `${folder}/${name}.md` : `${name}.md`);
	}

	private dailyFile(): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(this.dailyPath());
		return f instanceof TFile ? f : null;
	}

	private userIsEditing(file: TFile): boolean {
		const active = this.app.workspace.getActiveFile();
		return active?.path === file.path && Date.now() - this.lastEditAt < EDIT_QUIET_MS;
	}

	/** 노트에서 체크가 바뀌었는지만 싸게 확인하고, 바뀌었으면 동기화 */
	private async checkNoteChanges(file: TFile) {
		const text = await this.app.vault.cachedRead(file);
		const items = this.settings.state.date === this.today() ? this.settings.state.items : {};
		for (const line of text.split(/\r?\n/)) {
			const id = line.match(MARKER_RE)?.[1];
			const ch = line.match(/^\s*[-*+] \[(.)\]/)?.[1];
			if (!id || ch === undefined || !items[id]) continue;
			if ((ch !== " ") !== items[id].completed) {
				this.sync("note-change");
				return;
			}
		}
	}

	// ---------- 동기화 ----------
	async sync(reason: string): Promise<void> {
		if (this.syncing) {
			this.pending = true;
			return;
		}
		this.syncing = true;
		try {
			const date = this.today();
			const filter = this.settings.lists.split(",").map((s) => s.trim()).filter(Boolean);
			this.tasks = await this.client.tasksFor(date, filter, this.settings.includeOverdue);
			this.lastError = "";
			if (this.settings.writeDailyNote) await this.syncNote(date);
			this.lastSyncAt = Date.now();
		} catch (e) {
			this.lastError = e instanceof AuthError ? e.message : `동기화 실패: ${(e as Error).message}`;
			console.warn("[gtasks-dayplanner]", reason, e);
		} finally {
			this.syncing = false;
			this.render();
			if (this.pending) {
				this.pending = false;
				this.sync("pending");
			}
		}
	}

	private async syncNote(date: string) {
		const file = this.dailyFile();
		if (!file) return; // 데일리를 만들지 않는다
		if (this.userIsEditing(file)) {
			if (this.retryTimer) window.clearTimeout(this.retryTimer);
			this.retryTimer = window.setTimeout(() => this.sync("retry-after-edit"), EDIT_QUIET_MS + 1000);
			return;
		}
		if (this.settings.state.date !== date) this.settings.state = { date, items: {} };

		let result: ReturnType<typeof mergeNote> | null = null;
		const opts = {
			plannerHeading: this.settings.plannerHeading,
			showListName: this.settings.showListName,
			onRemoved: this.settings.onRemoved,
			pushCompletion: this.settings.pushCompletion,
		};
		if (this.settings.dryRun) {
			result = mergeNote(await this.app.vault.read(file), this.tasks, this.settings.state.items, opts);
			if (result.log.length) {
				console.info("[gtasks-dayplanner] dry-run", result.log, result.pushes);
				new Notice(`[드라이런] ${result.log.length}건 변경 예정 — 콘솔 확인`);
			}
			return;
		}
		this.selfWriteUntil = Date.now() + 3000;
		await this.app.vault.process(file, (data) => {
			result = mergeNote(data, this.tasks, this.settings.state.items, opts);
			return result.changed ? result.text : data;
		});
		const r = result as ReturnType<typeof mergeNote> | null;
		if (!r) return;
		this.settings.state.items = r.state;
		await this.saveSettings();
		if (r.log.length) console.info("[gtasks-dayplanner]", r.log);

		const failed: string[] = [];
		for (const p of r.pushes) {
			try {
				await this.client.setCompleted(p.listId, p.id, p.completed);
				const t = this.tasks.find((x) => x.id === p.id);
				if (t) t.completed = p.completed;
			} catch (e) {
				failed.push(this.tasks.find((x) => x.id === p.id)?.title ?? p.id);
				// 다음 동기화 때 GT 상태로 노트가 되돌아가도록 합의 상태를 GT 쪽으로 둔다
				const t = this.tasks.find((x) => x.id === p.id);
				if (t) this.settings.state.items[p.id] = { completed: t.completed };
			}
		}
		if (failed.length) {
			await this.saveSettings();
			new Notice(`Google Tasks 반영 실패: ${failed.join(", ")}`);
		}
	}

	/** 사이드 패널에서 체크 */
	async toggleTask(t: GTask, completed: boolean) {
		try {
			await this.client.setCompleted(t.listId, t.id, completed);
			t.completed = completed;
		} catch (e) {
			new Notice(`Google Tasks 반영 실패: ${t.title}`);
		}
		await this.sync("view-toggle");
	}

	// ---------- UI ----------
	async openView() {
		let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
		if (!leaf) {
			const right = this.app.workspace.getRightLeaf(false);
			if (!right) return;
			await right.setViewState({ type: VIEW_TYPE, active: true });
			leaf = right;
		}
		this.app.workspace.revealLeaf(leaf);
	}

	async openDaily() {
		const f = this.dailyFile();
		if (f) await this.app.workspace.getLeaf(false).openFile(f);
		else new Notice("오늘 데일리 노트가 아직 없습니다");
	}

	render() {
		if (this.statusEl) {
			const t = this.lastSyncAt ? moment(this.lastSyncAt).format("HH:mm") : "--:--";
			this.statusEl.setText(this.lastError ? "GT ⚠" : `GT ✓ ${t}`);
			this.statusEl.setAttr("aria-label", this.lastError || "Google Tasks 동기화");
		}
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
			const v = leaf.view;
			if (v instanceof TodayView) v.render();
		}
	}
}

class GTasksSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: GTasksDayPlannerPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const save = async () => {
			await this.plugin.saveSettings();
		};
		containerEl.empty();

		new Setting(containerEl).setName("로그인").setHeading();
		const status = containerEl.createDiv({ cls: "setting-item-description" });
		this.plugin.credentials().then((c) => {
			status.setText(
				c
					? "✓ Google Tasks 플러그인의 로그인 정보를 사용합니다."
					: "✗ 로그인 정보가 없습니다. Google Tasks 플러그인에서 Login 하세요(모바일은 아래 '로그인 공유'를 PC에서 켜세요).",
			);
		});
		new Setting(containerEl)
			.setName("로그인 공유 (PC → 모바일)")
			.setDesc("PC의 로그인 정보를 이 플러그인 설정 파일에 복사해 Obsidian Sync로 폰에 전달합니다. 폰의 Google Tasks 플러그인은 로그인할 수 없어서 필요합니다. 설정 파일에 토큰이 저장됩니다.")
			.addToggle((t) =>
				t.setValue(s.shareLogin).onChange(async (v) => {
					s.shareLogin = v;
					if (!v) Object.assign(s, { sharedRefreshToken: "", sharedClientId: "", sharedClientSecret: "" });
					await save();
					await this.plugin.credentials();
				}),
			);

		new Setting(containerEl).setName("가져오기").setHeading();
		new Setting(containerEl)
			.setName("목록")
			.setDesc("가져올 Google Tasks 목록 이름(쉼표 구분). 비우면 전체.")
			.addText((t) => t.setPlaceholder("개인, 업무").setValue(s.lists).onChange(async (v) => ((s.lists = v), await save())));
		new Setting(containerEl)
			.setName("지난 날짜의 미완료 할 일도 표시")
			.setDesc("⏭ 표시를 붙여 함께 보여줍니다.")
			.addToggle((t) => t.setValue(s.includeOverdue).onChange(async (v) => ((s.includeOverdue = v), await save())));
		new Setting(containerEl)
			.setName("동기화 주기(분)")
			.addText((t) =>
				t.setValue(String(s.intervalMin)).onChange(async (v) => {
					s.intervalMin = Math.max(1, parseInt(v) || 5);
					await save();
					this.plugin.resetInterval();
				}),
			);

		new Setting(containerEl).setName("데일리 노트 (Day Planner)").setHeading();
		new Setting(containerEl)
			.setName("데일리 노트에 쓰기")
			.setDesc("오늘 데일리의 '# Day planner' 섹션에 할 일을 넣어 Day Planner 타임라인에 보이게 합니다. 끄면 노트를 전혀 건드리지 않습니다.")
			.addToggle((t) =>
				t.setValue(s.writeDailyNote).onChange(async (v) => {
					s.writeDailyNote = v;
					await save();
					if (v) this.plugin.sync("setting");
				}),
			);
		new Setting(containerEl)
			.setName("노트 체크 → Google Tasks 완료")
			.setDesc("데일리에서 체크하면 Google Tasks에도 완료로 반영합니다.")
			.addToggle((t) => t.setValue(s.pushCompletion).onChange(async (v) => ((s.pushCompletion = v), await save())));
		new Setting(containerEl)
			.setName("줄 앞에 목록 이름 붙이기")
			.setDesc("예: [개인] 택배 반품")
			.addToggle((t) => t.setValue(s.showListName).onChange(async (v) => ((s.showListName = v), await save())));
		new Setting(containerEl)
			.setName("Google Tasks에서 사라진 할 일")
			.addDropdown((d) =>
				d
					.addOption("delete", "줄 지우기")
					.addOption("strike", "취소선")
					.setValue(s.onRemoved)
					.onChange(async (v) => ((s.onRemoved = v as Settings["onRemoved"]), await save())),
			);
		new Setting(containerEl)
			.setName("Day planner 헤딩 이름")
			.addText((t) => t.setValue(s.plannerHeading).onChange(async (v) => ((s.plannerHeading = v.trim() || "Day planner"), await save())));
		new Setting(containerEl)
			.setName("드라이런")
			.setDesc("노트와 Google Tasks를 바꾸지 않고, 바뀔 내용만 개발자 콘솔에 출력합니다.")
			.addToggle((t) => t.setValue(s.dryRun).onChange(async (v) => ((s.dryRun = v), await save())));
		containerEl.createDiv({ cls: "setting-item-description", text: `오늘 데일리 경로: ${this.plugin.dailyPath()}` });
	}
}
