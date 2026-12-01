// Groups (docs/CONVERSATIONS-V2.md §10): made from the menu with people from
// one's chats, talked in (each message says who wrote it), its info page
// (people, roles, removing someone), an invite link, leaving.
import { expect } from "@playwright/test";
import { act, connect, open, openChat, people, say, send, test } from "./support/app.ts";

const SHOTS = process.env.SHOTS_DIR;

test("a group: made from the menu, everyone writes in it with their name, its info, someone removed, the invite link, leaving", async ({ browser }) => {
	const [ann, ben, cara, dan] = await people("Ann", "Ben", "Cara", "Dan");
	await connect(ann!, ben!);
	await connect(ann!, cara!);
	const A = await open(browser, ann!);
	const B = await open(browser, ben!);
	const C = await open(browser, cara!);

	// Ann: menu → New Group, a name, Ben and Cara
	await A.page.hover(".settings-list");
	if (SHOTS) {
		await A.page.waitForTimeout(400);
		await A.page.screenshot({ path: `${SHOTS}/menu.png` });
	}
	await A.page.click(".new-group-section");
	const dialog = A.page.locator("dialog.group-dialog[open]");
	await dialog.locator("#new-group-name").fill("Hikers");
	await dialog.locator(".people-picker-item", { hasText: "Ben" }).click();
	await dialog.locator(".people-picker-item", { hasText: "Cara" }).click();
	await expect(dialog.locator(".group-dialog-hint")).toHaveText("2 people picked");
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/new-group.png` });
	await dialog.locator("#new-group-create").click();

	// its chat opens: the name, how many people, the line saying it was made
	await expect(A.page.locator(".chat-header .chat-name")).toHaveText("Hikers");
	await expect(A.page.locator(".chat-header .chat-typing-status")).toHaveText("3 members");
	await expect(A.page.locator(".chat-service", { hasText: "You created the group «Hikers»" })).toBeVisible();
	await send(A.page, "who's in for Saturday?");

	// Ben: in his list with who wrote the last message; in the chat, Ann's name on it
	await expect(B.page.locator(".active-chat", { hasText: "Hikers" })).toContainText("Ann: who's in for Saturday?");
	await openChat(B.page, "Hikers");
	await expect(B.page.locator(".chat-service", { hasText: "Ann created the group «Hikers»" })).toBeVisible();
	await expect(B.page.locator(".chat-message.incoming .chat-sender", { hasText: "Ann" })).toBeVisible();
	await send(B.page, "me!");
	await expect(A.page.locator(".chat-message.incoming", { hasText: "me!" }).locator(".chat-sender")).toHaveText("Ben");
	// who saw Ann's message: Ben (he opened the chat), not Cara
	await act(A.page, "who's in for Saturday?", "Seen By");
	const seen = A.page.locator("dialog.seen-dialog[open]");
	await expect(seen.locator(".add-contact-title")).toHaveText("Seen by 1 person");
	await expect(seen.locator(".seen-item")).toHaveText(/Ben\s*seen /);
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/seen-by.png` });
	await seen.locator(".add-contact-cancel").click();

	// "@" suggests the group's people; Enter puts the username in
	await B.page.locator("textarea.message-input").click();
	await B.page.keyboard.type("@ca");
	const suggested = B.page.locator(".mention-suggestion.active");
	await expect(suggested).toContainText("Cara");
	if (SHOTS) await B.page.screenshot({ path: `${SHOTS}/mention.png` });
	await B.page.keyboard.press("Enter");
	await expect(B.page.locator("textarea.message-input")).toHaveValue(`@${cara!.username} `);
	await B.page.keyboard.type("**bring** __snacks__ and ||the cake||");
	await B.page.keyboard.press("Enter");
	const formatted = A.page.locator(".chat-message.incoming", { hasText: "bring" });
	await expect(formatted.locator("strong")).toHaveText("bring");
	await expect(formatted.locator("em")).toHaveText("snacks");
	await expect(formatted.locator(".message-mention")).toHaveText(`@${cara!.username}`);
	const spoiler = formatted.locator(".message-spoiler");
	await expect(spoiler).not.toHaveClass(/shown/);
	await spoiler.click();
	await expect(spoiler).toHaveClass(/shown/);
	await expect(A.page.locator(".active-chat", { hasText: "Hikers" })).toContainText("Ben: @");
	await expect(A.page.locator(".active-chat", { hasText: "Hikers" })).not.toContainText("**");

	// selected text: the bar above the box makes it italic (and Ctrl+B bold)
	const box = A.page.locator("textarea.message-input");
	await box.fill("see you there");
	await box.press("Shift+Home");
	await expect(A.page.locator(".format-bar")).toBeVisible();
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/format-bar.png` });
	await A.page.locator(".format-italic").click();
	await expect(box).toHaveValue("__see you there__");
	await box.press("Control+b");
	await expect(box).toHaveValue("__**see you there**__");
	await box.fill("");
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/group-chat.png` });

	// Ann's info page: three people, Ann the owner; she removes Cara
	await A.page.click(".chat-header");
	const info = A.page.locator(".group-profile");
	await expect(info.locator("#group-count")).toHaveText("3 members");
	await expect(info.locator(".group-member")).toHaveCount(3);
	await expect(info.locator(".group-member", { hasText: "You" }).locator(".group-role")).toHaveText("Owner");
	if (SHOTS) await A.page.screenshot({ path: `${SHOTS}/group-info.png` });
	if (SHOTS) {
		await info.locator(".group-members").scrollIntoViewIfNeeded();
		await A.page.screenshot({ path: `${SHOTS}/group-members.png` });
	}
	const caraRow = info.locator(`.group-member[data-user="${cara!.username}"]`);
	await caraRow.locator(".group-member-more").click();
	await caraRow.locator(".group-remove").click();
	await expect(info.locator(".group-member")).toHaveCount(2);
	// Cara: the group leaves her list, and she is told
	await expect(C.page.locator(".active-chat", { hasText: "Hikers" })).toHaveCount(0);
	await expect(C.page.locator(".toaster")).toContainText("You were removed from «Hikers»");
	await expect(A.page.locator(".chat-service", { hasText: "You removed Cara" })).toBeVisible();

	// Ben makes Dan come by the invite link
	const link = (await ann!.get<"GET /api/groups/:id">(`/api/groups/${(await ann!.get<"GET /api/contacts">("/api/contacts")).data.find((r) => r.type === "group")!.conversationId}`)).data.inviteLink!;
	const D = await open(browser, dan!);
	await D.page.goto(link);
	const join = D.page.locator("dialog.join-dialog[open]");
	await expect(join.locator(".add-contact-title")).toHaveText("Hikers", { timeout: 15_000 });
	await expect(join.locator(".join-count")).toHaveText("2 members");
	if (SHOTS) await D.page.screenshot({ path: `${SHOTS}/join.png` });
	await join.locator("#join-submit").click();
	await expect(D.page.locator(".chat-header .chat-name")).toHaveText("Hikers");
	await expect(D.page.locator(".chat-service", { hasText: "You joined the group via invite link" })).toBeVisible();
	await expect(B.page.locator(".chat-service", { hasText: "Dan joined the group via invite link" })).toBeVisible();

	// Ben leaves (asked once more)
	await B.page.click(".chat-header");
	await B.page.locator("#group-leave-btn").click();
	await expect(B.page.locator("#group-leave-btn")).toHaveText("Tap again to leave");
	await B.page.locator("#group-leave-btn").click();
	await expect(B.page.locator(".active-chat", { hasText: "Hikers" })).toHaveCount(0);
	await expect(A.page.locator(".chat-service", { hasText: "Ben left the group" })).toBeVisible();
	expect([...A.errors, ...B.errors, ...C.errors, ...D.errors]).toEqual([]);
});

test("Who can add me to groups: contacts only; the refused person is named", async ({ browser }) => {
	const [eve, fay] = await people("Eve", "Fay");
	// Fay has a chat with Eve, but has not saved her
	const r = await eve.post<"POST /api/contacts">("/api/contacts", { username: fay!.username });
	await say(eve!, r.data.conversationId, "hi Fay");
	expect((await fay!.patch<"PATCH /api/users/me">("/api/users/me", { privacyGroups: "contacts" })).data.privacyGroups).toBe("contacts");
	const E = await open(browser, eve!);
	await E.page.hover(".settings-list");
	await E.page.click(".new-group-section");
	const dialog = E.page.locator("dialog.group-dialog[open]");
	await dialog.locator("#new-group-name").fill("Book club");
	await dialog.locator(".people-picker-item", { hasText: "Fay" }).click();
	await dialog.locator("#new-group-create").click();
	await expect(E.page.locator(".chat-header .chat-name")).toHaveText("Book club");
	await expect(E.page.locator(".toaster")).toContainText("Fay only lets their contacts add them");
	await expect(E.page.locator(".chat-header .chat-typing-status")).toHaveText("1 member");
	expect(E.errors).toEqual([]);
});
