import { test } from "node:test";
import assert from "node:assert/strict";
import { GTask, MergeOptions, mergeNote } from "../src/merge";

const OPTS: MergeOptions = { plannerHeading: "Day planner", showListName: true, onRemoved: "delete", pushCompletion: true };

// 실제 데일리 템플릿(평일) 렌더 결과와 같은 모양
const DAILY = `---
date_daily: 2026-12-01
---
## ☀️ 아침
#### 🎯 오늘의 핵심 1가지
- 

# Day planner
> ⏱ **시간 블록용(선택).** 안내문
> (제목 \`# Day planner\`는 바꾸지 말 것)

- [ ] 05:40 - 05:50 양치·세수·운동 준비

## 🌙 저녁 (회고)
- 메모

## 🍅 집중 기록
`;

const T = (id: string, title: string, completed = false, listTitle = "개인"): GTask => ({ id, listId: "L-" + listTitle, listTitle, title, completed });

test("새 할 일은 Day planner 마지막 목록 줄 다음에 추가된다", () => {
	const r = mergeNote(DAILY, [T("a", "택배 반품"), T("b", "보고서", true, "내 할 일 목록")], {}, OPTS);
	assert.ok(r.changed);
	const lines = r.text.split("\n");
	const i = lines.indexOf("- [ ] 05:40 - 05:50 양치·세수·운동 준비");
	assert.equal(lines[i + 1], "- [ ] [개인] 택배 반품 %%gt:a%%");
	assert.equal(lines[i + 2], "- [x] [내 할 일 목록] 보고서 %%gt:b%%");
	assert.equal(lines[i + 3], "");
	assert.equal(lines[i + 4], "## 🌙 저녁 (회고)");
	assert.deepEqual(r.state, { a: { completed: false }, b: { completed: true } });
	assert.deepEqual(r.pushes, []);
});

test("두 번 돌려도 변화 없음 (멱등)", () => {
	const r1 = mergeNote(DAILY, [T("a", "택배 반품")], {}, OPTS);
	const r2 = mergeNote(r1.text, [T("a", "택배 반품")], r1.state, OPTS);
	assert.equal(r2.changed, false);
	assert.equal(r2.text, r1.text);
});

test("Day Planner가 시간을 넣은 줄: 제목이 바뀌어도 시간은 유지", () => {
	const r1 = mergeNote(DAILY, [T("a", "택배 반품")], {}, OPTS);
	// Day Planner 드래그 결과 (_A → qG: 시간 접두어 삽입)
	const dragged = r1.text.replace("- [ ] [개인] 택배 반품 %%gt:a%%", "- [ ] 10:00 - 11:30 [개인] 택배 반품 %%gt:a%%");
	const r2 = mergeNote(dragged, [T("a", "택배 반품 (우체국)")], r1.state, OPTS);
	assert.match(r2.text, /^- \[ \] 10:00 - 11:30 \[개인\] 택배 반품 \(우체국\) %%gt:a%%$/m);
});

test("GT에서 완료 → 노트 [x]", () => {
	const r1 = mergeNote(DAILY, [T("a", "A")], {}, OPTS);
	const r2 = mergeNote(r1.text, [T("a", "A", true)], r1.state, OPTS);
	assert.match(r2.text, /^- \[x\] \[개인\] A %%gt:a%%$/m);
	assert.deepEqual(r2.pushes, []);
	assert.deepEqual(r2.state.a, { completed: true });
});

test("노트에서 체크 → GT로 push", () => {
	const r1 = mergeNote(DAILY, [T("a", "A")], {}, OPTS);
	const checked = r1.text.replace("- [ ] [개인] A", "- [x] [개인] A");
	const r2 = mergeNote(checked, [T("a", "A")], r1.state, OPTS);
	assert.deepEqual(r2.pushes, [{ id: "a", listId: "L-개인", completed: true }]);
	assert.equal(r2.changed, false);
	assert.deepEqual(r2.state.a, { completed: true });
});

test("노트에서 체크 해제 → GT 되돌림 push", () => {
	const r1 = mergeNote(DAILY, [T("a", "A", true)], {}, OPTS);
	const un = r1.text.replace("- [x] [개인] A", "- [ ] [개인] A");
	const r2 = mergeNote(un, [T("a", "A", true)], r1.state, OPTS);
	assert.deepEqual(r2.pushes, [{ id: "a", listId: "L-개인", completed: false }]);
});

test("pushCompletion 끔: 노트 체크는 GT 상태로 되돌아간다", () => {
	const r1 = mergeNote(DAILY, [T("a", "A")], {}, OPTS);
	const checked = r1.text.replace("- [ ] [개인] A", "- [x] [개인] A");
	const r2 = mergeNote(checked, [T("a", "A")], r1.state, { ...OPTS, pushCompletion: false });
	assert.deepEqual(r2.pushes, []);
	assert.match(r2.text, /^- \[ \] \[개인\] A %%gt:a%%$/m);
});

test("양쪽 다 바뀌면 GT가 이긴다", () => {
	const r1 = mergeNote(DAILY, [T("a", "A", true)], {}, OPTS);
	// 노트: [x]→[ ], GT: completed→needsAction 이 아니라 그대로… 대신 반대 시나리오
	const st = { a: { completed: false } };
	const note = r1.text; // [x]
	const r2 = mergeNote(note, [T("a", "A", true)], st, OPTS); // 노트도 GT도 true로 바뀜 → 합의
	assert.deepEqual(r2.pushes, []);
	assert.deepEqual(r2.state.a, { completed: true });
	// 진짜 충돌: 이전 합의 false, 노트 true, GT ... GT도 바뀌어야 충돌인데 boolean이라 같은 값 → 위와 동일
});

test("GT에서 삭제/날짜 이동 → 줄 삭제 (다른 줄 보존)", () => {
	const r1 = mergeNote(DAILY, [T("a", "A"), T("b", "B")], {}, OPTS);
	const r2 = mergeNote(r1.text, [T("b", "B")], r1.state, OPTS);
	assert.doesNotMatch(r2.text, /%%gt:a%%/);
	assert.match(r2.text, /%%gt:b%%/);
	assert.match(r2.text, /양치·세수·운동 준비/);
	assert.equal(r2.state.a, undefined);
});

test("onRemoved=strike → 취소선, 반복해도 한 번만", () => {
	const r1 = mergeNote(DAILY, [T("a", "A")], {}, OPTS);
	const o = { ...OPTS, onRemoved: "strike" as const };
	const r2 = mergeNote(r1.text, [], r1.state, o);
	assert.match(r2.text, /^- \[ \] ~~\[개인\] A~~ %%gt:a%%$/m);
	const r3 = mergeNote(r2.text, [], r2.state, o);
	assert.equal(r3.changed, false);
});

test("사용자가 노트에서 지운 줄은 다시 넣지 않는다", () => {
	const r1 = mergeNote(DAILY, [T("a", "A")], {}, OPTS);
	const removed = r1.text.replace("- [ ] [개인] A %%gt:a%%\n", "");
	const r2 = mergeNote(removed, [T("a", "A")], r1.state, OPTS);
	assert.equal(r2.changed, false);
	assert.deepEqual(r2.state.a, { completed: false, dismissed: true });
	const r3 = mergeNote(r2.text, [T("a", "A")], r2.state, OPTS);
	assert.equal(r3.changed, false);
});

test("중복 줄(기기 간 동시 추가) 제거 — 먼저 나온 줄 유지", () => {
	const r1 = mergeNote(DAILY, [T("a", "A")], {}, OPTS);
	const dup = r1.text.replace("- [ ] [개인] A %%gt:a%%", "- [ ] 09:00 - 09:30 [개인] A %%gt:a%%\n- [ ] [개인] A %%gt:a%%");
	const r2 = mergeNote(dup, [T("a", "A")], r1.state, OPTS);
	assert.equal((r2.text.match(/%%gt:a%%/g) ?? []).length, 1);
	assert.match(r2.text, /09:00 - 09:30 \[개인\] A/);
});

test("관리하지 않는 줄과 다른 섹션은 그대로", () => {
	const r = mergeNote(DAILY, [T("a", "A")], {}, OPTS);
	const strip = r.text.replace("- [ ] [개인] A %%gt:a%%\n", "");
	assert.equal(strip, DAILY);
});

test("Day planner 헤딩이 없으면 추가하지 않고 상태도 남기지 않는다", () => {
	const noHead = DAILY.replace("# Day planner", "# 다른 제목");
	const r = mergeNote(noHead, [T("a", "A")], {}, OPTS);
	assert.equal(r.changed, false);
	assert.equal(r.noHeading, true);
	assert.equal(r.state.a, undefined);
});

test("목록 줄이 없는 섹션: 인용문 다음에 넣는다", () => {
	const empty = DAILY.replace("- [ ] 05:40 - 05:50 양치·세수·운동 준비\n", "");
	const r = mergeNote(empty, [T("a", "A")], {}, OPTS);
	const lines = r.text.split("\n");
	const q = lines.findIndex((l) => l.startsWith("> (제목"));
	assert.equal(lines[q + 1], "");
	assert.equal(lines[q + 2], "- [ ] [개인] A %%gt:a%%");
});

test("코드 블록 안의 '# Day planner'는 헤딩으로 보지 않는다", () => {
	const fenced = "```\n# Day planner\n```\n" + DAILY;
	const r = mergeNote(fenced, [T("a", "A")], {}, OPTS);
	assert.ok(r.text.startsWith("```\n# Day planner\n```\n"));
	assert.match(r.text, /양치·세수·운동 준비\n- \[ \] \[개인\] A %%gt:a%%/);
});

test("CRLF 줄바꿈 유지", () => {
	const crlf = DAILY.replace(/\n/g, "\r\n");
	const r = mergeNote(crlf, [T("a", "A")], {}, OPTS);
	assert.ok(!/[^\r]\n/.test(r.text));
});

test("하위 항목이 있는 마지막 줄 다음에 넣는다", () => {
	const nested = DAILY.replace("- [ ] 05:40 - 05:50 양치·세수·운동 준비\n", "- [ ] 05:40 - 05:50 양치·세수·운동 준비\n    - 메모\n");
	const r = mergeNote(nested, [T("a", "A")], {}, OPTS);
	assert.match(r.text, /    - 메모\n- \[ \] \[개인\] A %%gt:a%%/);
});

test("showListName 끔, 제목의 줄바꿈·%% 정리, 지난 날짜 표시", () => {
	const r = mergeNote(DAILY, [{ ...T("a", "두 줄\n제목 %%x"), overdue: true }], {}, { ...OPTS, showListName: false });
	assert.match(r.text, /^- \[ \] ⏭ 두 줄 제목 %x %%gt:a%%$/m);
});

test("섹션이 헤딩 바로 다음에 끝나면 빈 줄을 하나 둔다", () => {
	const tight = "# Day planner\n## 🌙 저녁\n";
	const r = mergeNote(tight, [T("a", "A")], {}, OPTS);
	assert.equal(r.text, "# Day planner\n- [ ] [개인] A %%gt:a%%\n\n## 🌙 저녁\n");
});
