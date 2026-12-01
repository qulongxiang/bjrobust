// 平台管理（仅超管）：站点（租户）增删改、域名绑定、空白模板初始化、跨站概览
import { Hono } from "hono";
import type { AppEnv, AdminVariables } from "../env";
import { isSuper, nowSql } from "../lib/auth";
import { BANNER_PAGES, isBannerPage, readBannerEntries, saveBannerFile, setBannerPic } from "../lib/banner";
import { normalizeContentImages } from "../lib/content";
import { count, exec, rows } from "../lib/d1";
import { hasContent, scaffoldSite } from "../lib/scaffold";
import { createSlide, deleteSlide, readSlides, updateSlide } from "../lib/slide";
import { normalizeHost, siteByCode } from "../lib/tenant";
import { audit } from "../lib/audit";

const app = new Hono<{ Bindings: AppEnv; Variables: AdminVariables }>();

const CODE_RE = /^[a-z0-9-]{2,32}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const CN = "cn";

function deny(c: { json: (b: unknown, s: number) => Response }) {
	return c.json({ error: "仅平台超管可操作" }, 403);
}

function pickTheme(raw: unknown): string | null {
	if (raw == null) return null;
	if (typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	const out: Record<string, string> = {};
	for (const k of ["primary", "primaryDark", "accent"]) {
		const v = o[k];
		if (v == null) continue;
		if (typeof v !== "string" || !COLOR_RE.test(v.trim())) return null;
		out[k] = v.trim();
	}
	return JSON.stringify(out);
}

async function listSites(env: AppEnv) {
	const sites = await rows(env.DB.prepare('SELECT * FROM t_sites ORDER BY "Sort", "id"'));
	const domains = await rows(env.DB.prepare('SELECT "SiteId", "Host", "IsPrimary" FROM t_site_domain ORDER BY "IsPrimary" DESC, "Host"'));
	const bySite = new Map<number, string[]>();
	for (const d of domains) {
		const id = Number(d.SiteId);
		const list = bySite.get(id) ?? [];
		list.push(String(d.Host));
		bySite.set(id, list);
	}
	return sites.map((s) => ({
		id: Number(s.id),
		code: String(s.Code ?? ""),
		name: String(s.Name ?? ""),
		companyName: String(s.CompanyName ?? ""),
		hotline: String(s.Hotline ?? ""),
		email: String(s.Email ?? ""),
		logoUrl: String(s.LogoUrl ?? ""),
		theme: (() => {
			try {
				return JSON.parse(String(s.Theme ?? "{}"));
			} catch {
				return {};
			}
		})(),
		isActive: Number(s.IsActive ?? 0),
		sort: Number(s.Sort ?? 0),
		domains: bySite.get(Number(s.id)) ?? [],
	}));
}

// ---- 站点列表 + 各站内容量 ----
app.get("/platform/sites", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	const sites = await listSites(env);
	const stats: Record<string, { news: number; products: number; feedback: number; initialized: boolean }> = {};
	await Promise.all(
		sites.map(async (s) => {
			const [news, products, feedback, init] = await Promise.all([
				count(env.DB.prepare('SELECT COUNT(*) AS n FROM t_news WHERE "SiteId" = ?').bind(s.id)),
				count(env.DB.prepare('SELECT COUNT(*) AS n FROM t_products WHERE "SiteId" = ?').bind(s.id)),
				count(env.DB.prepare('SELECT COUNT(*) AS n FROM t_feedback WHERE "SiteId" = ?').bind(s.id)),
				hasContent(env, s.id),
			]);
			stats[s.code] = { news, products, feedback, initialized: init };
		}),
	);
	return c.json({
		ok: true,
		sites,
		stats,
		defaultCode: env.SITE_DEFAULT || "bjrobust",
		currentCode: c.get("site").code,
	});
});

// ---- 新建站点 ----
app.post("/platform/sites", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	const b = await c.req.json().catch(() => null);
	if (!b) return c.json({ error: "请求格式错误" }, 400);
	const code = String(b.code ?? "").trim().toLowerCase();
	if (!CODE_RE.test(code)) return c.json({ error: "站点标识只能是小写字母/数字/短横线，2-32 位" }, 400);
	const name = String(b.name ?? "").trim().slice(0, 60);
	if (!name) return c.json({ error: "站点名称不能为空" }, 400);
	const exists = await siteByCode(env, code);
	if (exists) return c.json({ error: "站点标识已存在" }, 400);

	const hosts: string[] = Array.isArray(b.hosts) ? b.hosts : [];
	// 建站前先校验域名：域名被别的站占用时直接报错，不能静默跳过（更不能抢走别人的域名）
	const cleanHosts: string[] = [];
	for (const raw of hosts) {
		const host = normalizeHost(String(raw));
		if (!host) continue;
		if (!HOST_RE.test(host)) return c.json({ error: `域名格式不合法: ${host}` }, 400);
		if (cleanHosts.includes(host)) continue;
		const other = (await rows(env.DB.prepare('SELECT "SiteId","Host" FROM t_site_domain WHERE "Host" = ?').bind(host)))[0];
		if (other) return c.json({ error: `域名 ${host} 已绑定到其他站点，请先解绑` }, 400);
		cleanHosts.push(host);
	}

	const theme = pickTheme(b.theme) ?? JSON.stringify({ primary: "#14508c", primaryDark: "#0e3c6e", accent: "#ff9f00" });
	const ts = nowSql();
	const res = await exec(
		env.DB.prepare(
			'INSERT INTO t_sites ("Code","Name","CompanyName","Hotline","Email","LogoUrl","Theme","IsActive","Sort","CreatedAt","UpdatedAt") VALUES (?,?,?,?,?,?,?,1,?,?,?)',
		),
		code,
		name,
		String(b.companyName ?? "").trim().slice(0, 100) || name,
		String(b.hotline ?? "").trim().slice(0, 100),
		String(b.email ?? "").trim().slice(0, 100),
		String(b.logoUrl ?? "").trim().slice(0, 300),
		theme,
		Number(b.sort ?? 100),
		ts,
		ts,
	);
	const siteId = Number(res.meta.last_row_id);

	for (const [i, host] of cleanHosts.entries()) {
		await exec(
			env.DB.prepare('INSERT OR IGNORE INTO t_site_domain ("SiteId","Host","IsPrimary","CreatedAt") VALUES (?,?,?,?)'),
			siteId,
			host,
			i === 0 ? 1 : 0,
			ts,
		);
	}

	if (b.init !== false) {
		await scaffoldSite(env, siteId, { name, companyName: String(b.companyName ?? "") || name });
	}
	await audit(c, `新建站点 ${code}`);
	return c.json({ ok: true, id: siteId, code });
});

// ---- 修改站点信息 / 启用停用 ----
app.put("/platform/sites/:id", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	const id = Number(c.req.param("id"));
	const b = await c.req.json().catch(() => null);
	if (!b) return c.json({ error: "请求格式错误" }, 400);

	const sets: string[] = [];
	const params: (string | number)[] = [];
	const map: Record<string, string> = {
		name: "Name",
		companyName: "CompanyName",
		hotline: "Hotline",
		email: "Email",
		logoUrl: "LogoUrl",
	};
	for (const [k, col] of Object.entries(map)) {
		if (!(k in b)) continue;
		params.push(String(b[k] ?? "").trim().slice(0, 300));
		sets.push(`"${col}" = ?`);
	}
	if ("theme" in b) {
		const theme = pickTheme(b.theme);
		if (!theme) return c.json({ error: "主题色格式不合法（应为 #rrggbb）" }, 400);
		params.push(theme);
		sets.push('"Theme" = ?');
	}
	if ("isActive" in b) {
		params.push(Number(b.isActive) === 1 ? 1 : 0);
		sets.push('"IsActive" = ?');
	}
	if ("sort" in b) {
		params.push(Number(b.sort) || 0);
		sets.push('"Sort" = ?');
	}
	if (!sets.length) return c.json({ error: "没有要更新的字段" }, 400);
	params.push(nowSql());
	sets.push('"UpdatedAt" = ?');
	const res = await env.DB.prepare(`UPDATE t_sites SET ${sets.join(", ")} WHERE "id" = ?`).bind(...params, id).run();
	if (!res.meta.changes) return c.json({ error: "站点不存在" }, 404);
	await audit(c, `修改站点 #${id}`);
	return c.json({ ok: true });
});

// ---- 域名绑定（整体替换） ----
app.put("/platform/sites/:id/domains", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	const id = Number(c.req.param("id"));
	const site = (await rows(env.DB.prepare('SELECT "Code" FROM t_sites WHERE "id" = ?').bind(id)))[0];
	if (!site) return c.json({ error: "站点不存在" }, 404);
	const b = await c.req.json().catch(() => null);
	const hosts: unknown[] = Array.isArray(b?.hosts) ? b.hosts : [];
	const clean: string[] = [];
	for (const raw of hosts) {
		const host = normalizeHost(String(raw ?? ""));
		if (!host) continue;
		if (!HOST_RE.test(host)) return c.json({ error: `域名格式不合法: ${host}` }, 400);
		if (!clean.includes(host)) clean.push(host);
	}
	// 先校验冲突，避免删完才发现冲突
	for (const host of clean) {
		const other = (await rows(env.DB.prepare('SELECT "SiteId", "Host" FROM t_site_domain WHERE "Host" = ?').bind(host)))[0];
		if (other && Number(other.SiteId) !== id) {
			return c.json({ error: `域名 ${host} 已绑定到站点 ${Number(other.SiteId)}，请先从原站点解绑` }, 400);
		}
	}
	await exec(env.DB.prepare('DELETE FROM t_site_domain WHERE "SiteId" = ?'), id);
	const ts = nowSql();
	for (const [i, host] of clean.entries()) {
		await exec(
			env.DB.prepare('INSERT INTO t_site_domain ("SiteId","Host","IsPrimary","CreatedAt") VALUES (?,?,?,?)'),
			id,
			host,
			i === 0 ? 1 : 0,
			ts,
		);
	}
	await audit(c, `更新站点 #${id} 域名：${clean.join(",") || "（清空）"}`);
	return c.json({ ok: true, hosts: clean });
});

// ---- 生成/补齐空白模板 ----
app.post("/platform/sites/:id/scaffold", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	const id = Number(c.req.param("id"));
	const s = (await rows(env.DB.prepare('SELECT "Name", "CompanyName" FROM t_sites WHERE "id" = ?').bind(id)))[0];
	if (!s) return c.json({ error: "站点不存在" }, 404);
	const created = await scaffoldSite(env, id, {
		name: String(s.Name ?? ""),
		companyName: String(s.CompanyName ?? ""),
	});
	return c.json({ ok: true, created, message: created ? "已生成空白模板" : "该站点已有内容，未重复生成" });
});

// ---- 删除站点（有内容需 ?force=1 二次确认） ----
app.delete("/platform/sites/:id", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	const id = Number(c.req.param("id"));
	const s = (await rows(env.DB.prepare('SELECT "Code" FROM t_sites WHERE "id" = ?').bind(id)))[0];
	if (!s) return c.json({ error: "站点不存在" }, 404);
	const code = String(s.Code ?? "");
	const defaultCode = env.SITE_DEFAULT || "bjrobust";
	if (code === defaultCode) return c.json({ error: "默认站点不能删除（可改为停用）" }, 400);

	const has = await hasContent(env, id);
	if (has && c.req.query("force") !== "1") {
		return c.json({ error: "该站点已有内容，确认删除请带 force=1" }, 400);
	}
	for (const t of ["t_news", "t_products", "t_protype", "t_img", "t_content", "t_global", "t_feedback", "t_log", "t_banner", "t_slide"]) {
		await exec(env.DB.prepare(`DELETE FROM ${t} WHERE "SiteId" = ?`), id);
	}
	await exec(env.DB.prepare('DELETE FROM t_site_domain WHERE "SiteId" = ?'), id);
	await exec(env.DB.prepare('DELETE FROM t_sites WHERE "id" = ?'), id);
	// 顺手清掉该站点目录下的对象，否则 40 个站点删删建建会留一堆谁都读不到的孤儿图
	if (env.IMAGES) {
		const bucket = env.IMAGES;
		let cursor: string | undefined;
		for (let i = 0; i < 50; i++) {
			const page = await bucket.list({ prefix: `${code}/`, limit: 1000, cursor });
			if (page.objects.length) await Promise.all(page.objects.map((o) => bucket.delete(o.key)));
			if (!page.truncated) break;
			cursor = page.cursor;
		}
	}
	await audit(c, `删除站点 ${code}`);
	return c.json({ ok: true });
});

// ---- 跨站素材概览：一次返回所有站点的头图/轮播覆盖情况（40+ 站点也只发一个请求） ----
app.get("/platform/banners", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	const sites = await rows(env.DB.prepare('SELECT "id", "Code", "Name", "IsActive" FROM t_sites ORDER BY "Sort", "id"'));
	const bannerCounts = await rows(
		env.DB.prepare('SELECT "SiteId", COUNT(*) AS n FROM t_banner WHERE "Pic" <> \'\' GROUP BY "SiteId"'),
	);
	const slideCounts = await rows(
		env.DB.prepare('SELECT "SiteId", COUNT(*) AS n FROM t_slide WHERE "IsShow" = 1 AND "Pic" <> \'\' GROUP BY "SiteId"'),
	);
	const bc = new Map(bannerCounts.map((r) => [Number(r.SiteId), Number(r.n)]));
	const sc = new Map(slideCounts.map((r) => [Number(r.SiteId), Number(r.n)]));
	return c.json({
		ok: true,
		pages: BANNER_PAGES,
		sites: sites.map((s) => {
			const id = Number(s.id);
			return {
				id,
				code: String(s.Code ?? ""),
				name: String(s.Name ?? ""),
				isActive: Number(s.IsActive ?? 0),
				bannerCount: bc.get(id) ?? 0,
				bannerTotal: BANNER_PAGES.length,
				slideCount: sc.get(id) ?? 0,
			};
		}),
	});
});

// 单站头图明细（平台素材维护面板用）
app.get("/platform/banners/:code", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const site = await siteByCode(c.env, c.req.param("code").toLowerCase());
	if (!site) return c.json({ error: "站点不存在" }, 404);
	return c.json({ ok: true, code: site.code, pages: BANNER_PAGES, items: await readBannerEntries(c.env, site.id) });
});

app.put("/platform/banners/:code/:page", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const code = c.req.param("code").toLowerCase();
	const page = c.req.param("page");
	if (!isBannerPage(page)) return c.json({ error: "未知头图页面" }, 400);
	const site = await siteByCode(c.env, code);
	if (!site) return c.json({ error: "站点不存在" }, 404);
	const form = await c.req.formData().catch(() => null);
	if (!form) return c.json({ error: "请求格式错误" }, 400);
	const file = form.get("file");
	if (!(file instanceof File)) return c.json({ error: "缺少 file 字段" }, 400);
	const res = await saveBannerFile(c.env, site, page, file);
	if (!res.ok) return c.json({ error: res.error }, res.status as 400 | 503);
	return c.json({ ok: true, code, page, pic: res.pic });
});

app.delete("/platform/banners/:code/:page", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const code = c.req.param("code").toLowerCase();
	const page = c.req.param("page");
	if (!isBannerPage(page)) return c.json({ error: "未知头图页面" }, 400);
	const site = await siteByCode(c.env, code);
	if (!site) return c.json({ error: "站点不存在" }, 404);
	await setBannerPic(c.env, site.id, page, "");
	return c.json({ ok: true, code, page });
});

// ---- 跨站首页轮播（t_slide）：/platform/slides/:code ----
app.get("/platform/slides/:code", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const site = await siteByCode(c.env, c.req.param("code").toLowerCase());
	if (!site) return c.json({ error: "站点不存在" }, 404);
	return c.json({ ok: true, items: await readSlides(c.env, site.id) });
});

app.post("/platform/slides/:code", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const site = await siteByCode(c.env, c.req.param("code").toLowerCase());
	if (!site) return c.json({ error: "站点不存在" }, 404);
	const b = await c.req.json().catch(() => null);
	if (!b) return c.json({ error: "请求格式错误" }, 400);
	if (!String(b.pic ?? "").trim()) return c.json({ error: "请先上传轮播图片" }, 400);
	const id = await createSlide(c.env, site.id, {
		pic: String(b.pic).trim(),
		title: String(b.title ?? ""),
		link: String(b.link ?? ""),
		order: Number(b.order ?? 0) || 0,
	});
	return c.json({ ok: true, id });
});

app.put("/platform/slides/:code/:id", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const site = await siteByCode(c.env, c.req.param("code").toLowerCase());
	if (!site) return c.json({ error: "站点不存在" }, 404);
	const b = await c.req.json().catch(() => null);
	if (!b) return c.json({ error: "请求格式错误" }, 400);
	const ok = await updateSlide(c.env, site.id, Number(c.req.param("id")), b);
	if (!ok) return c.json({ error: "记录不存在" }, 404);
	return c.json({ ok: true });
});

app.delete("/platform/slides/:code/:id", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const site = await siteByCode(c.env, c.req.param("code").toLowerCase());
	if (!site) return c.json({ error: "站点不存在" }, 404);
	const ok = await deleteSlide(c.env, site.id, Number(c.req.param("id")));
	if (!ok) return c.json({ error: "记录不存在" }, 404);
	return c.json({ ok: true });
});

// ---- 跨站静态页内容（t_content，按 Called 页面键维护） ----
// 与站点设置里的 /admin/content 同一张表、同一套写入规则，只是把目标站点从"当前生效站点"换成路径里的 :code，
// 让超管在平台管理里一次维护多站，不必逐个切换站点。
app.get("/platform/content/:code", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const site = await siteByCode(c.env, c.req.param("code").toLowerCase());
	if (!site) return c.json({ error: "站点不存在" }, 404);
	const list = await rows(
		c.env.DB.prepare('SELECT id, Called, Content, NoteTime FROM t_content WHERE "SiteId" = ? AND Language = ? ORDER BY id').bind(
			site.id,
			CN,
		),
	);
	return c.json({
		ok: true,
		code: site.code,
		items: list.map((r) => ({
			id: Number(r.id),
			called: String(r.Called ?? ""),
			content: String(r.Content ?? ""),
			noteTime: String(r.NoteTime ?? ""),
		})),
	});
});

app.put("/platform/content/:code/:called", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const site = await siteByCode(c.env, c.req.param("code").toLowerCase());
	if (!site) return c.json({ error: "站点不存在" }, 404);
	const called = c.req.param("called").trim();
	if (!called || called.length > 64) return c.json({ error: "页面键不合法" }, 400);
	const b = await c.req.json().catch(() => null);
	if (!b) return c.json({ error: "请求格式错误" }, 400);
	// 与站点设置一致：写入前把本地图片引用规范化成 /assets/<R2 key>，站点目录用目标站点
	const content = await normalizeContentImages(c.env, site.code, String(b.content ?? ""));
	if (content === "") return c.json({ error: "内容不能为空" }, 400);
	const db = c.env.DB;
	const row = await db.prepare('SELECT id FROM t_content WHERE "SiteId" = ? AND Language = ? AND Called = ?').bind(site.id, CN, called).first();
	if (row) {
		await exec(
			db.prepare('UPDATE t_content SET Content = ?, NoteTime = ? WHERE id = ? AND "SiteId" = ?'),
			content,
			nowSql(),
			Number(row.id),
			site.id,
		);
	} else {
		await exec(
			db.prepare('INSERT INTO t_content ("SiteId", Called, NoteTime, Content, Language) VALUES (?,?,?,?,?)'),
			site.id,
			called,
			nowSql(),
			content,
			CN,
		);
	}
	await audit(c, `保存站点 ${site.code} 静态页「${called}」`);
	return c.json({ ok: true });
});

// ---- 历史图片清理：桶根无站点前缀的老图（旧 PHP 站遗留、已删站点的目录） ----
// 以前只能让默认站点管理员一张张删；这里给超管一个"先扫描再删"的入口，扫描结果里只要还被引用就不会删
async function refTexts(env: AppEnv): Promise<string[]> {
	// 这里要看的是"全站所有内容"，不是某一站，必须显式标记 site:global 才能过 DB_GUARD
	const [banner, slide, product, news, gallery, big, logo, content] = await Promise.all([
		rows(env.DB.prepare('/* site:global */ SELECT "Pic" AS v FROM t_banner')),
		rows(env.DB.prepare('/* site:global */ SELECT "Pic" AS v FROM t_slide')),
		rows(env.DB.prepare('/* site:global */ SELECT "SmallPic" AS v FROM t_products')),
		rows(env.DB.prepare('/* site:global */ SELECT "SmallPic" AS v FROM t_news')),
		rows(env.DB.prepare('/* site:global */ SELECT "PicUrl" AS v FROM t_img')),
		rows(env.DB.prepare('/* site:global */ SELECT "BigUrl" AS v FROM t_img')),
		rows(env.DB.prepare('/* site:global */ SELECT "LogoUrl" AS v FROM t_sites')),
		rows(env.DB.prepare('/* site:global */ SELECT "Content" AS v FROM t_content')),
	]);
	return [...banner, ...slide, ...product, ...news, ...gallery, ...big, ...logo, ...content].map((r) => String((r as { v?: unknown }).v ?? ""));
}

async function scanOrphans(env: AppEnv) {
	if (!env.IMAGES) return null;
	const codes = (await rows(env.DB.prepare('/* site:global */ SELECT "Code" AS v FROM t_sites'))).map((r) => String((r as { v?: unknown }).v ?? "").toLowerCase());
	const texts = await refTexts(env);
	const objects: { key: string; size: number; uploaded: string }[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.IMAGES.list({ limit: 1000, cursor });
		for (const o of page.objects) objects.push({ key: o.key, size: Number(o.size ?? 0), uploaded: String(o.uploaded ?? "") });
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const isOwned = (key: string) => codes.some((code) => code && key.toLowerCase().startsWith(`${code}/`));
	const items = objects
		.filter((o) => !isOwned(o.key))
		.map((o) => ({
			...o,
			// 引用判定用纯子串：和删单图时同一套规则，避免路径写法差异漏判
			used: texts.some((t) => t.includes(o.key)),
		}));
	return { items, total: objects.length };
}

app.get("/platform/orphans", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const scan = await scanOrphans(c.env);
	if (!scan) return c.json({ error: "R2 未开通" }, 503);
	const orphans = scan.items.filter((i) => !i.used);
	const used = scan.items.length - orphans.length;
	return c.json({
		ok: true,
		total: scan.total,
		candidates: scan.items.length,
		orphans: orphans.length,
		used,
		size: orphans.reduce((n, i) => n + i.size, 0),
		items: scan.items.slice(0, 500).sort((a, b) => (a.uploaded < b.uploaded ? 1 : -1)),
		truncated: scan.items.length > 500,
	});
});

app.post("/platform/orphans/purge", async (c) => {
	if (!isSuper(c.get("admin"))) return deny(c);
	const env = c.env;
	if (!env.IMAGES) return c.json({ error: "R2 未开通" }, 503);
	const b = await c.req.json().catch(() => null);
	if (!b || String(b.confirm ?? "") !== "DELETE") return c.json({ error: "请传 confirm=DELETE 确认删除" }, 400);
	const wanted = new Set(Array.isArray(b.keys) ? b.keys.map((k: unknown) => String(k)) : []);
	const scan = await scanOrphans(env);
	if (!scan) return c.json({ error: "R2 未开通" }, 503);
	let deleted = 0;
	const skipped: string[] = [];
	for (const item of scan.items) {
		if (item.used) {
			skipped.push(item.key);
			continue;
		}
		if (wanted.size && !wanted.has(item.key)) continue;
		await env.IMAGES.delete(item.key);
		deleted += 1;
	}
	if (deleted) await audit(c, `清理历史图片 ${deleted} 张`);
	return c.json({ ok: true, deleted, skipped });
});

export default app;
