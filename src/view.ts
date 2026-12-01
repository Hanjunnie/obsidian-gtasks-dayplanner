import { ItemView, WorkspaceLeaf, moment, setIcon } from "obsidian";
import type GTasksDayPlannerPlugin from "./main";

export const VIEW_TYPE = "gtasks-dayplanner-today";

export class TodayView extends ItemView {
	constructor(leaf: WorkspaceLeaf, private plugin: GTasksDayPlannerPlugin) {
		super(leaf);
	}
	getViewType() {
		return VIEW_TYPE;
	}
	getDisplayText() {
		return "오늘 할 일";
	}
	getIcon() {
		return "list-checks";
	}
	async onOpen() {
		this.render();
		this.plugin.sync("view-open");
	}

	render() {
		const root = this.contentEl;
		root.empty();
		root.addClass("gtdp-view");

		const head = root.createDiv({ cls: "gtdp-head" });
		head.createEl("h4", { text: `오늘 할 일 · ${moment().format("M/D (ddd)")}` });
		const btns = head.createDiv({ cls: "gtdp-btns" });
		const sync = btns.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "지금 동기화" } });
		setIcon(sync, this.plugin.syncing ? "loader" : "refresh-cw");
		sync.onclick = () => this.plugin.sync("view-button");
		const daily = btns.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "오늘 데일리 열기" } });
		setIcon(daily, "calendar-days");
		daily.onclick = () => this.plugin.openDaily();

		if (this.plugin.lastError) {
			root.createDiv({ cls: "gtdp-error", text: this.plugin.lastError });
		}

		const tasks = this.plugin.tasks;
		if (!tasks.length && !this.plugin.lastError) {
			root.createDiv({ cls: "gtdp-empty", text: this.plugin.lastSyncAt ? "오늘 날짜로 잡힌 할 일이 없습니다." : "불러오는 중…" });
		}

		const groups = new Map<string, typeof tasks>();
		for (const t of tasks) {
			if (!groups.has(t.listTitle)) groups.set(t.listTitle, []);
			groups.get(t.listTitle)!.push(t);
		}
		for (const [list, items] of groups) {
			const g = root.createDiv({ cls: "gtdp-group" });
			const done = items.filter((t) => t.completed).length;
			g.createDiv({ cls: "gtdp-list", text: `${list}  ${done}/${items.length}` });
			const ul = g.createEl("ul", { cls: "contains-task-list" });
			const sorted = [...items].sort((a, b) => Number(a.completed) - Number(b.completed));
			for (const t of sorted) {
				const li = ul.createEl("li", { cls: "task-list-item" + (t.completed ? " is-checked" : "") });
				const cb = li.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox" });
				cb.checked = t.completed;
				cb.onchange = () => {
					cb.disabled = true;
					this.plugin.toggleTask(t, cb.checked);
				};
				li.createSpan({ text: (t.overdue ? "⏭ " : "") + t.title, cls: t.completed ? "gtdp-done" : "" });
			}
		}

		if (this.plugin.lastSyncAt) {
			root.createDiv({
				cls: "gtdp-foot",
				text: `마지막 동기화 ${moment(this.plugin.lastSyncAt).format("HH:mm")}${this.plugin.settings.writeDailyNote ? " · 데일리 쓰기 켜짐" : ""}`,
			});
		}
	}
}
