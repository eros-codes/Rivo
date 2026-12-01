// Groups: making one (a name and the people in it), adding people to one,
// and what an invite link leads to before joining.
import { useEffect, useMemo, useState } from "react";
import { groupsApi, messagesApi } from "../../../shared/api/endpoints";
import { errorText } from "../../../shared/api/http";
import type { ContactRow, InvitePreview, SeenBy } from "../../../shared/api/types";
import { dateAtTime } from "../../../shared/lib/time";
import { useStore } from "../../../shared/lib/store";
import { Avatar } from "../../../shared/ui/Avatar";
import { Dialog } from "../../../shared/ui/Dialog";
import { Icons } from "../../../shared/ui/icons";
import { addToGroup, closeJoin, createGroup, joinGroup } from "../../services/groups";
import { closeDialog, openChat } from "../../services/navigation";
import { displayName, isDeletedAccount, rowPicture } from "../../state/contactModel";
import { groups, memberOf, nameIn } from "../../state/groupModel";
import { contacts, ui } from "../../state/stores";
import { useUi } from "../selectors";
import { GROUP_MEMBERS_MAX, GROUP_TITLE_MAX, USERNAME_PATTERN } from "../../../../shared/limits.ts";

/** The people one has a direct chat with, by name (a group is made from them). */
function usePeople(exclude: ReadonlySet<number>): ContactRow[] {
	const byConv = useStore(contacts, (s) => s.byConv);
	return useMemo(
		() =>
			Object.values(byConv)
				.filter((r) => r.type === "direct" && r.contact && !isDeletedAccount(r) && !exclude.has(r.contactId))
				.sort((a, b) => displayName(a).localeCompare(displayName(b))),
		[byConv, exclude],
	);
}

/** A list of people to tick, with a filter by name or username. */
function PeoplePicker({ people, picked, onToggle }: { people: ContactRow[]; picked: ReadonlySet<number>; onToggle: (userId: number) => void }) {
	const [filter, setFilter] = useState("");
	const q = filter.trim().toLowerCase().replace(/^@/, "");
	const shown = q ? people.filter((r) => displayName(r).toLowerCase().includes(q) || r.contact!.username.toLowerCase().startsWith(q)) : people;
	return (
		<div className="people-picker">
			<input
				type="text"
				className="people-picker-filter"
				placeholder="Search your chats"
				aria-label="Search your chats"
				autoComplete="off"
				dir="auto"
				value={filter}
				onChange={(e) => setFilter(e.target.value)}
			/>
			<div className="people-picker-list" role="group" aria-label="People">
				{shown.length === 0 && <p className="people-picker-empty">{people.length ? "No one found" : "No chats with people yet"}</p>}
				{shown.map((r) => {
					const on = picked.has(r.contactId);
					return (
						<button key={r.contactId} type="button" role="checkbox" aria-checked={on} className={`people-picker-item${on ? " picked" : ""}`} onClick={() => onToggle(r.contactId)}>
							<Avatar name={displayName(r)} picture={rowPicture(r)} className="people-picker-avatar" />
							<span className="people-picker-names">
								<span className="people-picker-name" dir="auto">
									{displayName(r)}
								</span>
								<span className="people-picker-username">@{r.contact!.username}</span>
							</span>
							<span className="people-picker-check" aria-hidden="true">
								{on && <Icons.Check />}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}

function usePicked(): [Set<number>, (id: number) => void] {
	const [picked, setPicked] = useState<Set<number>>(() => new Set());
	const toggle = (id: number) =>
		setPicked((s) => {
			const next = new Set(s);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	return [picked, toggle];
}

const NOBODY: ReadonlySet<number> = new Set();

function NewGroup({ channel = false }: { channel?: boolean }) {
	const people = usePeople(NOBODY);
	const [title, setTitle] = useState("");
	const [publicName, setPublicName] = useState("");
	const kind = channel ? "channel" : "group";
	const [picked, toggle] = usePicked();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const nameOf = (id: number) => displayName(people.find((r) => r.contactId === id));

	const submit = async () => {
		if (busy) return;
		const clean = title.trim();
		if (!clean) return setError(`Give the ${kind} a name`);
		const name = publicName.trim().replace(/^@/, "");
		if (name && !USERNAME_PATTERN.test(name)) return setError("A public name is 3-30 letters, numbers or underscores");
		setBusy(true);
		setError("");
		// (opens the new chat, which closes this dialog)
		const made = await createGroup(clean, [...picked], nameOf, { type: kind, username: name || null });
		if (made === null) setBusy(false);
	};

	return (
		<Dialog className="add-contact-dialog group-dialog" onClose={closeDialog} labelledBy="new-group-title">
			<form
				className="add-contact-body"
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					void submit();
				}}
			>
				<h3 className="add-contact-title" id="new-group-title">
					{channel ? "New Channel" : "New Group"}
				</h3>
				<div className="add-contact-field">
					<label htmlFor="new-group-name">Name</label>
					<input
						id="new-group-name"
						type="text"
						placeholder={channel ? "Channel name" : "Group name"}
						autoComplete="off"
						maxLength={GROUP_TITLE_MAX}
						dir="auto"
						autoFocus
						aria-invalid={error ? true : undefined}
						aria-describedby="new-group-error"
						value={title}
						onChange={(e) => {
							setTitle(e.target.value);
							if (error) setError("");
						}}
					/>
				</div>
				{channel && (
					<div className="add-contact-field">
						<label htmlFor="new-channel-username">Public name (optional)</label>
						<input
							id="new-channel-username"
							type="text"
							placeholder="@name: anyone finds and joins it; empty: invite link only"
							autoComplete="off"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							maxLength={31}
							value={publicName}
							onChange={(e) => {
								setPublicName(e.target.value);
								if (error) setError("");
							}}
						/>
					</div>
				)}
				<p className="group-dialog-hint">
					{picked.size
						? `${picked.size} ${picked.size === 1 ? "person" : "people"} picked`
						: channel
							? "Pick people to subscribe (optional: they can join by its link)"
							: "Pick the people to add (more can come later, or by its invite link)"}
				</p>
				<PeoplePicker people={people} picked={picked} onToggle={toggle} />
				<p className="add-contact-error" id="new-group-error" role="alert">
					{error}
				</p>
				<div className="add-contact-actions">
					<button type="button" className="add-contact-cancel" onClick={closeDialog}>
						Cancel
					</button>
					<button type="submit" className="add-contact-submit" id="new-group-create" disabled={busy}>
						{busy ? "Creating…" : "Create"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}

function AddMembers({ convId }: { convId: number }) {
	const info = useStore(groups, (s) => s[convId] ?? null);
	const inIt = useMemo(() => new Set((info?.members ?? []).filter((m) => !m.left).map((m) => m.person.id)), [info]);
	const people = usePeople(inIt);
	const [picked, toggle] = usePicked();
	const [busy, setBusy] = useState(false);
	const room = GROUP_MEMBERS_MAX - (info?.memberCount ?? 0);
	const nameOf = (id: number) => displayName(people.find((r) => r.contactId === id));

	const submit = async () => {
		if (busy || picked.size === 0) return;
		setBusy(true);
		if (await addToGroup(convId, [...picked], nameOf)) closeDialog();
		else setBusy(false);
	};

	return (
		<Dialog className="add-contact-dialog group-dialog" onClose={closeDialog} labelledBy="add-members-title">
			<div className="add-contact-body">
				<h3 className="add-contact-title" id="add-members-title">
					Add People
				</h3>
				<p className="group-dialog-hint">{picked.size > room ? `Only ${room} more fit in this group` : picked.size ? `${picked.size} picked` : "Pick people from your chats"}</p>
				<PeoplePicker people={people} picked={picked} onToggle={toggle} />
				<div className="add-contact-actions">
					<button type="button" className="add-contact-cancel" onClick={closeDialog}>
						Cancel
					</button>
					<button type="button" className="add-contact-submit" id="add-members-submit" disabled={busy || picked.size === 0} onClick={() => void submit()}>
						{busy ? "Adding…" : "Add"}
					</button>
				</div>
			</div>
		</Dialog>
	);
}

type Preview = { kind: "loading" } | { kind: "error"; text: string } | { kind: "shown"; group: InvitePreview };

/** `token`: an invite link's, or "@name" for a public channel. */
function Join({ token }: { token: string }) {
	const [state, setState] = useState<Preview>({ kind: "loading" });
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		const ctrl = new AbortController();
		(token.startsWith("@") ? groupsApi.byUsername(token.slice(1), ctrl.signal) : groupsApi.preview(token, ctrl.signal))
			.then((group) => setState({ kind: "shown", group }))
			.catch((e: unknown) => {
				if ((e as Error)?.name !== "AbortError") setState({ kind: "error", text: errorText(e, "Couldn't open this invite link.") });
			});
		return () => ctrl.abort();
	}, [token]);

	const g = state.kind === "shown" ? state.group : null;
	const go = async () => {
		if (!g || busy) return;
		if (g.isMember) {
			closeJoin();
			openChat(g.conversationId);
			return;
		}
		setBusy(true);
		if (!(await joinGroup(token, g.conversationId))) setBusy(false);
	};

	return (
		<Dialog className="add-contact-dialog join-dialog" onClose={closeJoin} labelledBy="join-title">
			<div className="add-contact-body join-body">
				{g ? (
					<>
						<Avatar name={g.title} picture={g.photo ?? undefined} className="join-avatar" />
						<h3 className="add-contact-title" id="join-title" dir="auto">
							{g.title}
						</h3>
						<p className="join-count">
							{g.username ? `@${g.username} · ` : ""}
							{g.memberCount === 1 ? `1 ${g.type === "channel" ? "subscriber" : "member"}` : `${g.memberCount} ${g.type === "channel" ? "subscribers" : "members"}`}
						</p>
						{g.about && (
							<p className="join-about" dir="auto">
								{g.about}
							</p>
						)}
					</>
				) : (
					<h3 className="add-contact-title" id="join-title">
						{state.kind === "error" ? state.text : "Opening the invite link…"}
					</h3>
				)}
				<div className="add-contact-actions">
					<button type="button" className="add-contact-cancel" onClick={closeJoin}>
						{g ? "Cancel" : "Close"}
					</button>
					{g && (
						<button type="button" className="add-contact-submit" id="join-submit" disabled={busy} onClick={() => void go()}>
							{g.isMember ? "Open" : busy ? "Joining…" : g.type === "channel" ? "Join Channel" : "Join Group"}
						</button>
					)}
				</div>
			</div>
		</Dialog>
	);
}

type SeenState = { kind: "loading" } | { kind: "error"; text: string } | { kind: "shown"; seen: SeenBy };

/** Who saw one's own message in a group, and when (a count only in a big group, or for an old message). */
function SeenByList({ messageId, convId }: { messageId: number; convId: number | null }) {
	const [state, setState] = useState<SeenState>({ kind: "loading" });
	useStore(groups, (s) => (convId !== null ? s[convId] : undefined));
	const close = () => ui.set((s) => ({ ...s, seenBy: null }));
	useEffect(() => {
		const ctrl = new AbortController();
		messagesApi
			.seenBy(messageId, ctrl.signal)
			.then((seen) => setState({ kind: "shown", seen }))
			.catch((e: unknown) => {
				if ((e as Error)?.name !== "AbortError") setState({ kind: "error", text: errorText(e, "Couldn't load who saw it.") });
			});
		return () => ctrl.abort();
	}, [messageId]);

	const seen = state.kind === "shown" ? state.seen : null;
	const title = !seen ? "Seen By" : seen.count === 0 ? "Not seen yet" : `Seen by ${seen.count === 1 ? "1 person" : `${seen.count} people`}`;
	return (
		<Dialog className="add-contact-dialog seen-dialog" onClose={close} labelledBy="seen-title">
			<div className="add-contact-body">
				<h3 className="add-contact-title" id="seen-title">
					{title}
				</h3>
				{state.kind === "loading" && <p className="group-dialog-hint">Loading…</p>}
				{state.kind === "error" && <p className="add-contact-error">{state.text}</p>}
				{seen && seen.people === null && seen.count > 0 && (
					<p className="group-dialog-hint">{seen.reason === "large" ? "Who exactly is shown in groups of up to 100 people." : "Who exactly is kept for a week after a message is sent."}</p>
				)}
				{seen?.people && seen.people.length > 0 && (
					<ul className="seen-list">
						{seen.people.map((p) => {
							// (the name this user saved them under, in this group)
							const name = (convId !== null ? nameIn(memberOf(convId, p.person.id)) : "") || p.person.name;
							return (
								<li key={p.person.id} className="seen-item">
									<Avatar name={name} picture={p.person.profilePics[0]} className="people-picker-avatar" deleted={p.person.isDeleted} />
									<span className="people-picker-names">
										<span className="people-picker-name" dir="auto">
											{name}
										</span>
										<span className="people-picker-username">
											{p.playedAt ? `listened ${dateAtTime(p.playedAt)}` : p.seenAt ? `seen ${dateAtTime(p.seenAt)}` : "seen"}
										</span>
									</span>
								</li>
							);
						})}
					</ul>
				)}
				<div className="add-contact-actions">
					<button type="button" className="add-contact-cancel" onClick={close}>
						Close
					</button>
				</div>
			</div>
		</Dialog>
	);
}

export function GroupDialogs() {
	const dialog = useUi((s) => s.dialog);
	const convId = useUi((s) => s.openConvId);
	const joining = useUi((s) => s.joining);
	const seenBy = useUi((s) => s.seenBy);
	return (
		<>
			{dialog === "newGroup" && <NewGroup />}
			{dialog === "newChannel" && <NewGroup channel />}
			{dialog === "addMembers" && convId !== null && <AddMembers convId={convId} />}
			{joining && <Join token={joining} />}
			{seenBy !== null && <SeenByList messageId={seenBy} convId={convId} />}
		</>
	);
}
