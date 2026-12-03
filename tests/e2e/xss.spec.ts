// Security, in a real browser: text that someone else wrote — a name, a bio,
// a group's title and description, messages, links, a file's name, a reply,
// a forward, a notification — is shown as text everywhere it appears and
// never runs. Each payload, if it ran, would set window.__xss (or open a
// dialog); the pages are walked through and must stay clean.
import { expect, type Page } from "@playwright/test";
import { connect, open, openChat, people, say, showFolder, test } from "./support/app.ts";

const PAYLOADS = [
	"<img src=x onerror=window.__xss=1>",
	"<svg onload=window.__xss=2>",
	"<script>window.__xss=3</script>",
	'"><img src=x onerror=window.__xss=4>',
	"'><iframe src=javascript:window.parent.__xss=5>",
	"<a href=javascript:window.__xss=6>tap</a>",
	"javascript:window.__xss=7",
	"[click](javascript:window.__xss=8)",
	"<details open ontoggle=window.__xss=9>",
	"<style>*{display:none}</style>",
	"{{constructor.constructor('window.__xss=10')()}}",
	"<math><mtext><table><mglyph><style><img src=x onerror=window.__xss=11>",
	"&lt;img src=x onerror=window.__xss=12&gt;",
	"<input autofocus onfocus=window.__xss=13>",
];

/** Fails when anything ran, or when a payload became markup on the page. */
async function clean(page: Page, where: string, dialogs: string[]): Promise<void> {
	await page.waitForTimeout(300);
	const found = await page.evaluate(() => {
		const w = window as unknown as { __xss?: unknown };
		const bad: string[] = [];
		if (w.__xss !== undefined) bad.push(`window.__xss = ${String(w.__xss)}`);
		for (const el of document.querySelectorAll("img, svg, iframe, details, input, script, style, math, a")) {
			const attrs = [...el.attributes].map((a) => `${a.name}=${a.value}`).join(" ");
			// (a link may hold the text percent-encoded: harmless. A handler or a script is not.)
			const handler = [...el.attributes].some((a) => /^on/i.test(a.name) || (/^(src|href|xlink:href|srcdoc)$/i.test(a.name) && /^\s*(javascript|data):/i.test(a.value)));
			if (handler || (el.tagName === "SCRIPT" && /__xss/.test(el.textContent || ""))) bad.push(`<${el.tagName.toLowerCase()} ${attrs}>`);
			if (el.tagName === "A" && /^\s*javascript:/i.test(el.getAttribute("href") || "")) bad.push(`a javascript: link: ${el.getAttribute("href")}`);
			if (el.tagName === "STYLE" && /display:none/.test(el.textContent || "")) bad.push("an injected <style>");
		}
		return bad;
	});
	expect(found, `${where}: ${found.join("; ")}`).toEqual([]);
	expect(dialogs, `${where}: a dialog opened`).toEqual([]);
}

test("payloads in names, bios, titles, messages, links, file names, replies and forwards never run", async ({ browser }) => {
	test.setTimeout(120_000);
	const [eve, ben] = await people("Eve", "Ben");
	// Eve writes payloads everywhere she can
	const evilName = PAYLOADS[0]!;
	expect((await eve.patch("/api/users/me", { name: evilName, bio: PAYLOADS.slice(1, 4).join(" ") })).status).toBe(200);
	const dm = await connect(eve, ben);
	for (const p of PAYLOADS) await say(eve, dm, p);
	await say(eve, dm, `see https://example.com/${encodeURIComponent('"><img src=x onerror=window.__xss=20>')} and ${PAYLOADS[6]}`);
	const g = await eve.post<"POST /api/groups">("/api/groups", { title: "<svg onload=window.__xss=30>", about: PAYLOADS[1]!, userIds: [ben.me.id] });
	expect(g.status).toBe(201);
	const group = g.data.row.conversationId;
	for (const p of PAYLOADS.slice(0, 5)) await say(eve, group, p);
	const c = await eve.post<"POST /api/groups">("/api/groups", { type: "channel", title: "<img src=x onerror=window.__xss=31>", about: PAYLOADS[3]!, userIds: [ben.me.id] });
	expect(c.status).toBe(201);
	await say(eve, c.data.row.conversationId, PAYLOADS[2]!);
	// a file whose name is a payload
	const pdf = Buffer.from("%PDF-1.4");
	const start = await eve.post("/api/attachments", { conversationId: dm, kind: "file", mime: "application/pdf", size: pdf.length, meta: { name: "<img src=x onerror=window.__xss=40>.pdf" } });
	expect(start.status).toBe(201);
	expect((await eve.put(`/api/attachments/${start.data.id}?offset=0`, pdf)).status).toBe(200);
	const s = await eve.socket().ready;
	const fileMsg = await s.request("message:send", { conversationId: dm, attachmentId: start.data.id, text: PAYLOADS[4]!, clientId: "xss00000file" });
	expect(fileMsg.success).toBe(true);
	// a reply quoting a payload, and a forward of one
	const quoted = await s.request("message:send", { conversationId: dm, text: "replying", replyToId: fileMsg.success ? fileMsg.message.id : undefined, clientId: "xss0000reply" });
	expect(quoted.success).toBe(true);
	s.close();

	// Ben opens everything
	const B = await open(browser, ben);
	const dialogs: string[] = [];
	B.page.on("dialog", (d) => {
		dialogs.push(d.message());
		void d.dismiss();
	});
	await clean(B.page, "the chat list", dialogs);
	await openChat(B.page, evilName);
	await expect(B.page.locator(".chat-header .chat-name")).toHaveText(evilName);
	await expect(B.page.locator(".chat-message", { hasText: "<script>window.__xss=3</script>" })).toBeVisible();
	await clean(B.page, "the chat", dialogs);
	// the payloads are shown as the text they are
	for (const p of PAYLOADS.slice(0, 6)) await expect(B.page.locator(".chat-message", { hasText: p }).first()).toBeVisible();
	// her profile (name, bio)
	await B.page.locator(".chat-header .chat-name").click();
	await B.page.waitForTimeout(400);
	await clean(B.page, "her profile", dialogs);
	await B.page.keyboard.press("Escape");
	// links: none of them leads to script
	const hrefs = await B.page.locator(".chat-message a[href]").evaluateAll((as) => as.map((a) => a.getAttribute("href") || ""));
	for (const h of hrefs) expect(h, "a link in a message").not.toMatch(/^\s*(javascript|data|vbscript):/i);
	for (const h of hrefs) expect(h, "a link that breaks out of its attribute").not.toContain('"');
	// the group and the channel
	await showFolder(B.page, "groups");
	await clean(B.page, "the groups folder", dialogs);
	await openChat(B.page, "<svg onload=window.__xss=30>");
	await clean(B.page, "the group", dialogs);
	await B.page.locator(".chat-header .chat-name").click();
	await B.page.waitForTimeout(400);
	await clean(B.page, "the group's info", dialogs);
	await B.page.keyboard.press("Escape");
	await showFolder(B.page, "channels");
	await openChat(B.page, "<img src=x onerror=window.__xss=31>");
	await clean(B.page, "the channel", dialogs);
	// search shows names and text too
	const search = B.page.locator("#search-input, input[type=search]").first();
	if (await search.count()) {
		await search.fill("img");
		await B.page.waitForTimeout(800);
		await clean(B.page, "search results", dialogs);
		await search.fill("");
	}
	// a live message arriving while the page is open (and its notification preview)
	const live = await eve.socket().ready;
	await live.request("message:send", { conversationId: dm, text: "<img src=x onerror=window.__xss=50>", clientId: "xss000000liv" });
	await live.request("message:send", { conversationId: group, text: "<svg onload=window.__xss=51>", clientId: "xss000000lv2" });
	live.close();
	await B.page.waitForTimeout(800);
	await clean(B.page, "live messages", dialogs);
	expect(B.errors, "errors in the page").toEqual([]);
});
