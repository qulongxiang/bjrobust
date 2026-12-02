// 留言管理（t_feedback）：列表 + 详情 + 删除
// 数据现状：老站迁移过来的记录 Name 被写成了时间戳，真实姓名埋在 Content 的“姓名:xxx”里，
// 因此列表做一次兜底解析，避免“姓名”列显示成日期。
import { useCallback, useEffect, useState } from "react";
import { adminApi, type AdminFeedback } from "../api";
import { safeHtml } from "../../lib/html";

/** 老数据把时间写进了 Name（形如 2026-05-28 23:12:25） */
function looksLikeTimestamp(value: string): boolean {
	return /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(value.trim());
}

/** 从留言正文里找“姓名:xxx”（老站表单把字段拼进了 HTML） */
function nameFromContent(content: string): string {
	const m = content.match(/姓名\s*[:：]\s*([^<\r\n]{1,40})/);
	return m ? m[1].trim() : "";
}

function displayName(f: AdminFeedback): string {
	const raw = (f.name ?? "").trim();
	if (raw && !looksLikeTimestamp(raw)) return raw;
	return nameFromContent(f.content) || "匿名访客";
}

/** 列表里只显示纯文本摘要，标签和实体都去掉 */
function toPlain(html: string): string {
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
}

export default function FeedbackAdmin() {
	const [page, setPage] = useState(1);
	const [total, setTotal] = useState(0);
	const [items, setItems] = useState<AdminFeedback[]>([]);
	const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const [detail, setDetail] = useState<AdminFeedback | null>(null);

	const load = useCallback(async () => {
		try {
			const d = await adminApi.feedback(page);
			// 删掉最后一页唯一一条后会停在空页，自动退回上一页
			if (!d.items.length && page > 1 && d.total > 0) {
				setPage((p) => Math.max(p - 1, 1));
				return;
			}
			setTotal(d.total);
			setItems(d.items);
		} catch (e) {
			setMsg({ ok: false, text: e instanceof Error ? e.message : "加载失败" });
		}
	}, [page]);

	useEffect(() => {
		// 首次加载即取第一页数据：异步请求后写 state，属于预期的副作用
		// eslint-disable-next-line react-hooks/set-state-in-effect
		load();
	}, [load]);

	const remove = async (id: number) => {
		if (!confirm("确定删除这条留言？")) return;
		try {
			await adminApi.delFeedback(id);
			await load();
		} catch (e) {
			setMsg({ ok: false, text: e instanceof Error ? e.message : "删除失败" });
		}
	};

	const pages = Math.max(Math.ceil(total / 20), 1);

	return (
		<div>
			<div className="admin-page-head">
				<h2>留言管理</h2>
			</div>
			{msg ? <div className={`admin-msg ${msg.ok ? "ok" : "err"}`}>{msg.text}</div> : null}
			{items.length ? (
				<table className="admin-table">
					<thead>
						<tr>
							<th>ID</th>
							<th>姓名</th>
							<th>内容</th>
							<th>时间</th>
							<th>IP</th>
							<th>操作</th>
						</tr>
					</thead>
					<tbody>
						{items.map((f) => (
							<tr key={f.id}>
								<td className="muted">{f.id}</td>
								<td>{displayName(f)}</td>
								<td className="cell-title" title={toPlain(f.content).slice(0, 200)}>
									{toPlain(f.content).slice(0, 80) || "（空）"}
								</td>
								<td className="muted">{f.noteTime}</td>
								<td className="muted">{f.ip}</td>
								<td>
									<button className="btn small" onClick={() => setDetail(f)}>
										查看
									</button>{" "}
									<button className="btn small danger" onClick={() => remove(f.id)}>
										删除
									</button>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			) : (
				<div className="empty-tip">暂无留言</div>
			)}
			{pages > 1 ? (
				<div className="pager" style={{ marginTop: 18 }}>
					<button disabled={page <= 1} onClick={() => setPage(page - 1)}>
						上一页
					</button>
					<span className="muted">
						{page} / {pages}
					</span>
					<button disabled={page >= pages} onClick={() => setPage(page + 1)}>
						下一页
					</button>
				</div>
			) : null}

			{detail ? (
				<div className="modal-mask" onClick={() => setDetail(null)}>
					<div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 720 }}>
						<h3>留言详情 #{detail.id}</h3>
						<div className="admin-row" style={{ marginBottom: 12 }}>
							<div className="admin-field">
								<label>姓名</label>
								<div>{displayName(detail)}</div>
							</div>
							<div className="admin-field">
								<label>提交时间</label>
								<div className="muted">{detail.noteTime}</div>
							</div>
							<div className="admin-field">
								<label>IP</label>
								<div className="muted">{detail.ip || "-"}</div>
							</div>
						</div>
						<div className="admin-field">
							<label>内容</label>
							<div
								style={{
									border: "1px solid #e3e8ef",
									borderRadius: 8,
									padding: "12px 14px",
									maxHeight: 380,
									overflow: "auto",
									whiteSpace: "pre-wrap",
									wordBreak: "break-word",
									lineHeight: 1.7,
								}}
								dangerouslySetInnerHTML={{ __html: safeHtml(detail.content) }}
							/>
						</div>
						<div className="modal-foot">
							<button className="btn" onClick={() => setDetail(null)}>
								关闭
							</button>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}
