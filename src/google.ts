// Google Tasks REST 클라이언트. HTTP·자격증명은 주입받는다(Obsidian requestUrl / node fetch).
import type { GTask } from "./merge";

export interface HttpRequest {
	url: string;
	method: "GET" | "POST" | "PATCH";
	headers?: Record<string, string>;
	body?: string;
	contentType?: string;
}
export interface HttpResponse {
	status: number;
	json: any;
}
export type Http = (req: HttpRequest) => Promise<HttpResponse>;

export interface Credentials {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
}

export class AuthError extends Error {}
export class ApiError extends Error {
	constructor(message: string, public status: number) {
		super(message);
	}
}

const API = "https://tasks.googleapis.com/tasks/v1/";

export class GoogleTasksClient {
	private access = "";
	private expiresAt = 0;
	private lastRefresh = "";

	constructor(private http: Http, private creds: () => Promise<Credentials | null>) {}

	private async token(): Promise<string> {
		const c = await this.creds();
		if (!c || !c.refreshToken) throw new AuthError("Google Tasks 로그인 정보가 없습니다");
		if (!c.clientId || !c.clientSecret) throw new AuthError("Google OAuth client id/secret이 없습니다");
		if (this.access && c.refreshToken === this.lastRefresh && Date.now() < this.expiresAt - 60_000) return this.access;
		const body = new URLSearchParams({
			client_id: c.clientId,
			client_secret: c.clientSecret,
			refresh_token: c.refreshToken,
			grant_type: "refresh_token",
		}).toString();
		const r = await this.http({
			url: "https://oauth2.googleapis.com/token",
			method: "POST",
			body,
			contentType: "application/x-www-form-urlencoded",
		});
		if (r.status !== 200 || !r.json?.access_token) {
			throw new AuthError(`토큰 갱신 실패 (${r.status}${r.json?.error ? " " + r.json.error : ""}) — 다시 로그인 필요`);
		}
		this.access = r.json.access_token;
		this.expiresAt = Date.now() + (r.json.expires_in ?? 3600) * 1000;
		this.lastRefresh = c.refreshToken;
		return this.access;
	}

	private async call(method: HttpRequest["method"], path: string, params?: Record<string, string>, body?: unknown): Promise<any> {
		const qs = params ? "?" + new URLSearchParams(params).toString() : "";
		for (let attempt = 0; attempt < 2; attempt++) {
			const r = await this.http({
				url: API + path + qs,
				method,
				headers: { Authorization: "Bearer " + (await this.token()) },
				body: body === undefined ? undefined : JSON.stringify(body),
				contentType: body === undefined ? undefined : "application/json",
			});
			if (r.status === 401 && attempt === 0) {
				this.access = ""; // 만료 → 한 번 갱신 후 재시도
				continue;
			}
			if (r.status < 200 || r.status >= 300) {
				throw new ApiError(`Google Tasks API ${method} ${path} → ${r.status}`, r.status);
			}
			return r.json;
		}
	}

	private async pages(path: string, params: Record<string, string>): Promise<any[]> {
		const out: any[] = [];
		let pageToken = "";
		do {
			const p = { ...params };
			if (pageToken) p.pageToken = pageToken;
			const r = await this.call("GET", path, p);
			out.push(...(r?.items ?? []));
			pageToken = r?.nextPageToken ?? "";
		} while (pageToken);
		return out;
	}

	async lists(): Promise<{ id: string; title: string }[]> {
		const items = await this.pages("users/@me/lists", { maxResults: "100" });
		return items.map((l) => ({ id: l.id, title: l.title }));
	}

	/**
	 * date(YYYY-MM-DD, 기기 현지 날짜)에 due가 잡힌 할 일.
	 * Google Tasks의 due는 날짜만 의미가 있고 UTC 00:00으로 저장된다 → 날짜 문자열로 비교한다.
	 */
	async tasksFor(date: string, listFilter: string[], includeOverdue: boolean): Promise<GTask[]> {
		const all = await this.lists();
		const wanted = listFilter.length ? all.filter((l) => listFilter.includes(l.title)) : all;
		const next = addDays(date, 1);
		const out: GTask[] = [];
		for (const l of wanted) {
			const items = await this.pages(`lists/${encodeURIComponent(l.id)}/tasks`, {
				showCompleted: "true",
				showHidden: "true",
				dueMin: `${date}T00:00:00.000Z`,
				dueMax: `${next}T00:00:00.000Z`,
				maxResults: "100",
			});
			for (const t of items) {
				if (!t.title || t.deleted || (t.due ?? "").slice(0, 10) !== date) continue;
				out.push({ id: t.id, listId: l.id, listTitle: l.title, title: t.title, completed: t.status === "completed" });
			}
			if (includeOverdue) {
				const old = await this.pages(`lists/${encodeURIComponent(l.id)}/tasks`, {
					showCompleted: "false",
					dueMax: `${date}T00:00:00.000Z`,
					maxResults: "100",
				});
				for (const t of old) {
					if (!t.title || t.deleted || !t.due || t.due.slice(0, 10) >= date) continue;
					out.push({ id: t.id, listId: l.id, listTitle: l.title, title: t.title, completed: false, overdue: true });
				}
			}
		}
		return out;
	}

	async setCompleted(listId: string, taskId: string, completed: boolean): Promise<void> {
		await this.call(
			"PATCH",
			`lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
			undefined,
			completed ? { status: "completed" } : { status: "needsAction", completed: null },
		);
	}
}

export function addDays(date: string, n: number): string {
	const d = new Date(date + "T00:00:00Z");
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
}
