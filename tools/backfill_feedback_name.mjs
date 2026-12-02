#!/usr/bin/env node
/**
 * 回填留言姓名（t_feedback.Name）
 *
 * 背景：老站迁移过来的留言，Name 字段被写成了提交时间（如 2026-05-28 23:12:25），
 * 真实姓名埋在 Content 的 HTML 里（形如 “姓名:Maria Dimitrov<br />公司:...”）。
 * 前端已经做了兜底解析，这里把数据本身修正，避免以后导出、搜索、第三方对接时还是错的。
 *
 * 只处理 Name 形如时间戳的行；正文里解析不出姓名的（乱码/垃圾留言）原样保留。
 *
 * 用法：
 *   node tools/backfill_feedback_name.mjs              # 预演，只打印将要更新的内容
 *   node tools/backfill_feedback_name.mjs --apply      # 真正写库（远程）
 *   node tools/backfill_feedback_name.mjs --apply --local
 */
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const LOCAL = args.includes("--local");
const DB = "bjrobust";
const PLACE = LOCAL ? "--local" : "--remote";

// 查询用内联 --command（--file 不返回结果行，只回 meta）；
// 批量更新用 --file，避免几十条 UPDATE 拼在一条命令行里被 cmd 截断。
function query(sql) {
	const out = execSync(`npx wrangler d1 execute ${DB} ${PLACE} --json --command "${sql}"`, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	const start = out.indexOf("[");
	const end = out.lastIndexOf("]");
	if (start < 0 || end < 0) throw new Error(`无法解析 wrangler 输出：${out.slice(0, 200)}`);
	return JSON.parse(out.slice(start, end + 1))[0].results ?? [];
}

function runFile(sql) {
	const dir = mkdtempSync(join(tmpdir(), "d1q-"));
	const file = join(dir, "run.sql");
	writeFileSync(file, sql, "utf8");
	return execSync(`npx wrangler d1 execute ${DB} ${PLACE} --json --file "${file}"`, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
}

const stampRe = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/;
const nameRe = /姓名\s*[:：]\s*([^<\r\n]{1,40})/;
const esc = (s) => String(s).replace(/'/g, "''");

const rows = query(
	`SELECT id, Name, Content FROM t_feedback WHERE Name GLOB '[0-9][0-9][0-9][0-9]-*' ORDER BY id`,
);

const todo = [];
let skipped = 0;
for (const r of rows) {
	const name = String(r.Name ?? "").trim();
	if (!stampRe.test(name)) continue;
	const m = String(r.Content ?? "").match(nameRe);
	const parsed = m ? m[1].trim() : "";
	if (!parsed) {
		skipped += 1;
		continue;
	}
	todo.push({ id: Number(r.id), old: name, name: parsed.slice(0, 100) });
}

console.log(`扫描到日期型 Name ${rows.length} 条，可回填 ${todo.length} 条，无法解析姓名 ${skipped} 条`);
for (const t of todo.slice(0, 10)) console.log(`  #${t.id}  ${t.old}  →  ${t.name}`);
if (todo.length > 10) console.log(`  …… 其余 ${todo.length - 10} 条同理`);

if (!todo.length) process.exit(0);

if (!APPLY) {
	console.log("\n预演结束。确认无误后加 --apply 真正写库。");
	process.exit(0);
}

const sql = todo
	.map(
		(t) =>
			`UPDATE t_feedback SET Name = '${esc(t.name)}' WHERE id = ${t.id} AND Name GLOB '[0-9][0-9][0-9][0-9]-*';`,
	)
	.join("\n");

const out = runFile(sql);
console.log(out.split("\n").filter((l) => /changes|error|Executed/i.test(l)).join("\n") || out.slice(-400));
console.log(`\n已回填 ${todo.length} 条。`);
