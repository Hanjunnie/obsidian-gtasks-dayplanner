// 데일리 노트의 Day planner 섹션과 Google Tasks를 병합하는 순수 로직.
// Obsidian API에 의존하지 않는다 → node 테스트 가능.

export interface GTask {
	id: string;
	listId: string;
	listTitle: string;
	title: string;
	completed: boolean;
	/** 오늘보다 이전 날짜의 미완료 할 일 (옵션) */
	overdue?: boolean;
}

/** 마지막 동기화 시점에 노트와 Google Tasks가 합의했던 상태 */
export interface ItemState {
	completed: boolean;
	/** 사용자가 노트에서 줄을 지웠다 → 다시 넣지 않는다 */
	dismissed?: boolean;
}
export type SyncState = Record<string, ItemState>;

export interface MergeOptions {
	plannerHeading: string; // "Day planner"
	showListName: boolean;
	onRemoved: "delete" | "strike";
	/** 노트 체크 변경을 Google Tasks로 보낼지 */
	pushCompletion: boolean;
}

export interface Push {
	id: string;
	listId: string;
	completed: boolean;
}

export interface MergeResult {
	text: string;
	changed: boolean;
	pushes: Push[];
	state: SyncState;
	log: string[];
	/** Day planner 헤딩을 못 찾음 */
	noHeading: boolean;
}

export const MARKER_RE = /%%gt:([A-Za-z0-9_-]+)%%/;
// - [ ] 10:00 - 11:30 [업무] 제목 %%gt:ID%%
const LINE_RE = /^(\s*)([-*+]) \[(.)\]\s+(.*?)\s*%%gt:([A-Za-z0-9_-]+)%%\s*$/;
// Day Planner가 줄 맨 앞에 넣는 시간 (HH:mm, HH:mm - HH:mm, H:mm–H:mm 등)
const TIME_RE = /^(\d{1,2}:\d{2}(?:\s*[-–]\s*\d{1,2}:\d{2})?)\s+/;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST_ITEM_RE = /^\s*[-*+] /;

export function labelFor(t: GTask, opts: Pick<MergeOptions, "showListName">): string {
	const title = t.title.replace(/\s*\n\s*/g, " ").replace(/%%/g, "%").trim();
	return `${opts.showListName ? `[${t.listTitle}] ` : ""}${t.overdue ? "⏭ " : ""}${title}`;
}

function splitTime(body: string): { time: string; rest: string } {
	const m = body.match(TIME_RE);
	if (!m) return { time: "", rest: body };
	return { time: m[1], rest: body.slice(m[0].length) };
}

function isChecked(ch: string): boolean {
	return ch !== " ";
}

/** Day planner 섹션 [start, end) — start는 헤딩 다음 줄, end는 다음 헤딩(레벨 무관) */
export function findSection(lines: string[], heading: string): { headingIdx: number; start: number; end: number } | null {
	const want = heading.trim().toLowerCase();
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		if (/^\s*(```|~~~)/.test(lines[i])) inFence = !inFence;
		if (inFence) continue;
		const m = lines[i].match(HEADING_RE);
		if (m && m[2].trim().toLowerCase() === want) {
			let end = lines.length;
			let fence = false;
			for (let j = i + 1; j < lines.length; j++) {
				if (/^\s*(```|~~~)/.test(lines[j])) fence = !fence;
				if (!fence && HEADING_RE.test(lines[j])) {
					end = j;
					break;
				}
			}
			return { headingIdx: i, start: i + 1, end };
		}
	}
	return null;
}

/** 새 줄을 넣을 위치: 섹션 안 마지막 목록 줄 다음. 없으면 헤딩 바로 뒤 인용(>)·Templater 블록 다음. */
function insertionIndex(lines: string[], sec: { start: number; end: number }): number {
	let lastItem = -1;
	for (let i = sec.start; i < sec.end; i++) {
		if (LIST_ITEM_RE.test(lines[i])) lastItem = i;
		// 목록 줄 아래의 들여쓴 줄(하위 항목·이어지는 줄)도 그 항목에 포함
		else if (lastItem === i - 1 && /^\s+\S/.test(lines[i])) lastItem = i;
	}
	if (lastItem >= 0) return lastItem + 1;
	// 목록이 없으면: 헤딩 바로 뒤의 인용(>) 블록을 건너뛰고, 빈 줄 하나 다음에 넣는다
	let i = sec.start;
	while (i < sec.end && lines[i].startsWith(">")) i++;
	if (i < sec.end && lines[i].trim() === "") i++;
	return Math.min(i, sec.end);
}

export function mergeNote(text: string, tasks: GTask[], prevState: SyncState, opts: MergeOptions): MergeResult {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);
	const log: string[] = [];
	const pushes: Push[] = [];
	const state: SyncState = {};
	const byId = new Map(tasks.map((t) => [t.id, t]));

	const sec = findSection(lines, opts.plannerHeading);

	// 1) 노트에 이미 있는 관리 줄 처리
	const seen = new Set<string>();
	const remove = new Set<number>();
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(LINE_RE);
		if (!m) continue;
		const [, indent, bullet, ch, body, id] = m;
		if (seen.has(id)) {
			// 다른 기기와 동시에 추가돼 생긴 중복 — 시간 있는 쪽을 남긴다
			remove.add(i);
			log.push(`중복 제거: ${id}`);
			continue;
		}
		seen.add(id);
		const t = byId.get(id);
		const prev = prevState[id];
		const { time, rest } = splitTime(body);

		if (!t) {
			// Google Tasks에서 삭제됐거나 다른 날짜로 옮겨짐
			if (opts.onRemoved === "delete") {
				remove.add(i);
				log.push(`삭제: ${rest}`);
			} else if (!rest.startsWith("~~")) {
				lines[i] = `${indent}${bullet} [${ch}] ${time ? time + " " : ""}~~${rest}~~ %%gt:${id}%%`;
				log.push(`취소선: ${rest}`);
			}
			continue;
		}

		const noteChecked = isChecked(ch);
		let completed: boolean;
		if (!prev) {
			completed = t.completed; // 처음 보는 줄: Google Tasks 기준
		} else if (noteChecked !== prev.completed && t.completed === prev.completed) {
			// 노트에서만 바뀜 → 노트가 이긴다
			completed = noteChecked;
			if (opts.pushCompletion) {
				pushes.push({ id, listId: t.listId, completed: noteChecked });
				log.push(`노트→GT ${noteChecked ? "완료" : "되돌림"}: ${t.title}`);
			} else {
				completed = t.completed; // 보내지 않는 설정이면 GT로 되돌린다
			}
		} else {
			// GT에서 바뀌었거나(충돌 포함) 변화 없음 → GT가 이긴다
			completed = t.completed;
			if (completed !== noteChecked) log.push(`GT→노트 ${completed ? "완료" : "되돌림"}: ${t.title}`);
		}

		const label = labelFor(t, opts);
		const newCh = completed === noteChecked ? ch : completed ? "x" : " ";
		const newLine = `${indent}${bullet} [${newCh}] ${time ? time + " " : ""}${label} %%gt:${id}%%`;
		if (newLine !== lines[i]) {
			if (rest !== label) log.push(`제목 갱신: ${rest} → ${label}`);
			lines[i] = newLine;
		}
		state[id] = { completed };
	}

	// 2) 노트에 없는 할 일 추가
	const toAdd: string[] = [];
	for (const t of tasks) {
		if (seen.has(t.id)) continue;
		const prev = prevState[t.id];
		if (prev) {
			// 이전 동기화 때 노트에 있었는데 지금 없다 → 사용자가 지운 것. 다시 넣지 않는다.
			state[t.id] = { completed: t.completed, dismissed: true };
			continue;
		}
		toAdd.push(`- [${t.completed ? "x" : " "}] ${labelFor(t, opts)} %%gt:${t.id}%%`);
		state[t.id] = { completed: t.completed };
		log.push(`추가: ${labelFor(t, opts)}`);
	}

	let noHeading = false;
	let out = lines.filter((_, i) => !remove.has(i));
	if (toAdd.length) {
		// remove 반영 후 다시 섹션을 찾는다
		const sec2 = findSection(out, opts.plannerHeading);
		if (!sec2) {
			noHeading = true;
			for (const t of tasks) if (!seen.has(t.id) && state[t.id] && !state[t.id].dismissed) delete state[t.id];
			log.push("Day planner 헤딩이 없어 추가하지 못함");
		} else {
			const at = insertionIndex(out, sec2);
			// 바로 뒤가 헤딩이면 빈 줄을 하나 둔다(마크다운 가독성)
			const tail = at < out.length && HEADING_RE.test(out[at]) ? [""] : [];
			out = [...out.slice(0, at), ...toAdd, ...tail, ...out.slice(at)];
		}
	} else if (!sec) {
		noHeading = true;
	}

	const newText = out.join(eol);
	return { text: newText, changed: newText !== text, pushes, state, log, noHeading };
}
