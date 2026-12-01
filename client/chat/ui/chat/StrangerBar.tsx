// At the top of a chat with someone who is not in this user's address book
// (they wrote first, or this user opened the chat from their profile): Add to
// contacts, or Block — as in Telegram, until one of them is chosen.
import { useState } from "react";
import type { ContactRow } from "../../../shared/api/types";
import { errorText } from "../../../shared/api/http";
import { addContact, toggleBlock } from "../../services/actions";
import { showToast } from "../../services/feedback";
import { isDeletedAccount } from "../../state/contactModel";

export function StrangerBar({ row }: { row: ContactRow }) {
	const [busy, setBusy] = useState(false);
	if (row.isSaved || row.isContact || isDeletedAccount(row) || !row.contact) return null;
	const username = row.contact.username;
	const add = async () => {
		if (busy) return;
		setBusy(true);
		try {
			// (the answer replaces the row: it says "contact" now, and this bar goes)
			await addContact(username, "");
			showToast("Added to contacts", { icon: "check" });
		} catch (e) {
			showToast(errorText(e, "Couldn't add the contact. Please try again."), { icon: "error" });
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="stranger-bar" role="region" aria-label="Not in your contacts">
			<button type="button" className="stranger-add" disabled={busy} onClick={() => void add()}>
				Add to Contacts
			</button>
			<button type="button" className="stranger-block" onClick={() => void toggleBlock(row)}>
				{row.isBlocked ? "Unblock" : "Block"}
			</button>
		</div>
	);
}
