import { test } from "node:test";
import assert from "node:assert/strict";
import { GoogleTasksClient, Http, HttpRequest, addDays, AuthError } from "../src/google";

function fake(routes: (r: HttpRequest) => { status: number; json: any }) {
	const calls: HttpRequest[] = [];
	const http: Http = async (r) => {
		calls.push(r);
		return routes(r);
	};
	return { http, calls };
}
const creds = async () => ({ clientId: "cid", clientSecret: "sec", refreshToken: "rt" });

test("addDays: 월·연 경계", () => {
	assert.equal(addDays("2026-12-31", 1), "2027-01-01");
	assert.equal(addDays("2026-03-01", -1), "2026-02-28");
});

test("토큰 갱신 → 목록·할 일 조회, 페이지 넘김, 날짜 필터", async () => {
	const { http, calls } = fake((r) => {
		if (r.url.startsWith("https://oauth2")) return { status: 200, json: { access_token: "AT", expires_in: 3600 } };
		if (r.url.includes("users/@me/lists")) return { status: 200, json: { items: [{ id: "L1", title: "개인" }, { id: "L2", title: "업무" }] } };
		if (r.url.includes("lists/L1/tasks") && !r.url.includes("pageToken"))
			return { status: 200, json: { items: [{ id: "a", title: "A", status: "needsAction", due: "2026-12-01T00:00:00.000Z" }], nextPageToken: "P2" } };
		if (r.url.includes("lists/L1/tasks"))
			return { status: 200, json: { items: [{ id: "b", title: "B", status: "completed", due: "2026-12-01T00:00:00.000Z" }, { id: "c", title: "", due: "2026-12-01T00:00:00.000Z" }, { id: "d", title: "D", due: "2026-12-02T00:00:00.000Z" }] } };
		return { status: 200, json: {} };
	});
	const c = new GoogleTasksClient(http, creds);
	const tasks = await c.tasksFor("2026-12-01", ["개인"], false);
	assert.deepEqual(tasks.map((t) => [t.id, t.completed, t.listTitle]), [["a", false, "개인"], ["b", true, "개인"]]);
	const tokenCalls = calls.filter((r) => r.url.startsWith("https://oauth2"));
	assert.equal(tokenCalls.length, 1, "access token은 캐시된다");
	assert.equal(tokenCalls[0].contentType, "application/x-www-form-urlencoded");
	assert.match(tokenCalls[0].body!, /grant_type=refresh_token/);
	const q = calls.find((r) => r.url.includes("lists/L1/tasks"))!.url;
	assert.match(q, /dueMin=2026-12-01T00%3A00%3A00.000Z/);
	assert.match(q, /dueMax=2026-12-02T00%3A00%3A00.000Z/);
	assert.match(q, /showCompleted=true/);
	assert.ok(!calls.some((r) => r.url.includes("lists/L2/tasks")), "필터 밖 목록은 조회하지 않음");
});

test("401이면 토큰을 한 번 갱신하고 재시도", async () => {
	let n = 0;
	const { http, calls } = fake((r) => {
		if (r.url.startsWith("https://oauth2")) return { status: 200, json: { access_token: "AT" + ++n, expires_in: 3600 } };
		if (r.headers?.Authorization === "Bearer AT1") return { status: 401, json: {} };
		return { status: 200, json: { items: [] } };
	});
	const c = new GoogleTasksClient(http, creds);
	assert.deepEqual(await c.lists(), []);
	assert.equal(calls.filter((r) => r.url.startsWith("https://oauth2")).length, 2);
});

test("토큰 갱신 실패 → AuthError", async () => {
	const { http } = fake(() => ({ status: 400, json: { error: "invalid_grant" } }));
	const c = new GoogleTasksClient(http, creds);
	await assert.rejects(c.lists(), (e: unknown) => e instanceof AuthError && /invalid_grant/.test((e as Error).message));
});

test("로그인 정보 없음 → AuthError", async () => {
	const { http } = fake(() => ({ status: 200, json: {} }));
	const c = new GoogleTasksClient(http, async () => null);
	await assert.rejects(c.lists(), AuthError);
});

test("setCompleted: PATCH 본문 (완료 / 되돌림 시 completed:null)", async () => {
	const { http, calls } = fake((r) => (r.url.startsWith("https://oauth2") ? { status: 200, json: { access_token: "AT" } } : { status: 200, json: {} }));
	const c = new GoogleTasksClient(http, creds);
	await c.setCompleted("L1", "a", true);
	await c.setCompleted("L1", "a", false);
	const p = calls.filter((r) => r.method === "PATCH");
	assert.match(p[0].url, /lists\/L1\/tasks\/a$/);
	assert.deepEqual(JSON.parse(p[0].body!), { status: "completed" });
	assert.deepEqual(JSON.parse(p[1].body!), { status: "needsAction", completed: null });
	assert.equal(p[0].contentType, "application/json");
});

test("지난 날짜 미완료 포함 옵션", async () => {
	const { http } = fake((r) => {
		if (r.url.startsWith("https://oauth2")) return { status: 200, json: { access_token: "AT" } };
		if (r.url.includes("users/@me/lists")) return { status: 200, json: { items: [{ id: "L1", title: "개인" }] } };
		if (r.url.includes("showCompleted=false")) return { status: 200, json: { items: [{ id: "o", title: "O", due: "2026-11-28T00:00:00.000Z" }] } };
		return { status: 200, json: { items: [] } };
	});
	const t = await new GoogleTasksClient(http, creds).tasksFor("2026-12-01", [], true);
	assert.deepEqual(t.map((x) => [x.id, x.overdue]), [["o", true]]);
});
