// A group's info: its photo, name and description, how many people, its
// invite link, its people and their roles, and what this user may do there
// (by their role: shared/groups.ts) — change it, add and remove people, make
// admins, clear the history for themselves, leave it, delete it.
import { useEffect, useRef, useState } from "react";
import type { AdminRight, ContactRow, GroupInfo, GroupMember } from "../../../shared/api/types";
import { Avatar } from "../../../shared/ui/Avatar";
import { Icons } from "../../../shared/ui/icons";
import { pressable } from "../../../shared/ui/pressable";
import { useStore } from "../../../shared/lib/store";
import { deleteChat } from "../../services/actions";
import { showToast } from "../../services/feedback";
import {
	inviteUrl,
	leaveGroup,
	loadGroup,
	removeFromGroup,
	resetInvite,
	setGroupPhoto,
	setRole,
	updateGroup,
} from "../../services/groups";
import { closePanel, openDialog, openPerson } from "../../services/navigation";
import { displayName, isChannel, isGroup } from "../../state/contactModel";
import { groups, nameIn } from "../../state/groupModel";
import { useMeId, useRow, useUi } from "../selectors";
import { ResponsivePanel } from "./ResponsivePanel";
import { AvatarCropper } from "./AvatarCropper";
import { can, mayInvite, mayPromote, mayRemove } from "../../../../shared/groups.ts";
import { ADMIN_RIGHTS, GROUP_ABOUT_MAX, GROUP_TITLE_MAX, USERNAME_PATTERN } from "../../../../shared/limits.ts";

const RIGHT_LABEL: Record<AdminRight, string> = {
	info: "Change group info",
	messages: "Delete messages",
	members: "Add and remove people",
	pin: "Pin messages",
	admins: "Add admins",
	post: "Post",
};

/** The rights that mean something here ("post" is a channel's). */
const rightsFor = (channel: boolean): readonly AdminRight[] => (channel ? ADMIN_RIGHTS : ADMIN_RIGHTS.filter((r) => r !== "post"));

/** A button that asks once more before it acts ("Leave Group" → "Tap again to leave"). */
function Confirmed({ id, label, again, onConfirm, danger = true }: { id: string; label: string; again: string; onConfirm: () => void; danger?: boolean }) {
	const [armed, setArmed] = useState(false);
	useEffect(() => {
		if (!armed) return undefined;
		const t = window.setTimeout(() => setArmed(false), 4000);
		return () => window.clearTimeout(t);
	}, [armed]);
	return (
		<div
			{...pressable(() => {
				if (armed) onConfirm();
				else setArmed(true);
			})}
			id={id}
			className={danger ? "danger" : undefined}
		>
			{armed ? again : label}
		</div>
	);
}

function Toggle({ id, label, on, onChange }: { id: string; label: string; on: boolean; onChange: (on: boolean) => void }) {
	return (
		<button type="button" role="switch" aria-checked={on} id={id} className={`group-toggle${on ? " on" : ""}`} onClick={() => onChange(!on)}>
			<span>{label}</span>
			<span className="group-toggle-knob" aria-hidden="true" />
		</button>
	);
}

/** Editing the name and description (someone with the "info" right); a channel's public @name too. */
function EditInfo({ info, onDone }: { info: GroupInfo; onDone: () => void }) {
	const channel = info.type === "channel";
	const [title, setTitle] = useState(info.title);
	const [about, setAbout] = useState(info.about ?? "");
	const [name, setName] = useState(info.username ?? "");
	const [busy, setBusy] = useState(false);
	const cleanName = name.trim().replace(/^@/, "");
	const nameOk = !cleanName || USERNAME_PATTERN.test(cleanName);
	const save = async () => {
		if (busy || !title.trim() || !nameOk) return;
		setBusy(true);
		const ok = await updateGroup(info.conversationId, { title: title.trim(), about: about.trim(), ...(channel ? { username: cleanName || null } : {}) });
		setBusy(false);
		if (ok) onDone();
	};
	return (
		<form
			className="group-edit"
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			<label htmlFor="group-edit-title">Name</label>
			<input id="group-edit-title" type="text" maxLength={GROUP_TITLE_MAX} dir="auto" value={title} autoFocus onChange={(e) => setTitle(e.target.value)} />
			<label htmlFor="group-edit-about">Description</label>
			<textarea id="group-edit-about" maxLength={GROUP_ABOUT_MAX} rows={3} dir="auto" value={about} onChange={(e) => setAbout(e.target.value)} />
			{channel && (
				<>
					<label htmlFor="group-edit-username">Public name (empty: private, by invite link only)</label>
					<input id="group-edit-username" type="text" maxLength={31} placeholder="@name" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-invalid={!nameOk} value={name} onChange={(e) => setName(e.target.value)} />
				</>
			)}
			<div className="group-edit-actions">
				<button type="button" onClick={onDone}>
					Cancel
				</button>
				<button type="submit" id="group-edit-save" disabled={busy || !title.trim() || !nameOk}>
					{busy ? "Saving…" : "Save"}
				</button>
			</div>
		</form>
	);
}

/** Someone in the group, and what this user may do about them. */
function Member({ info, m, meId }: { info: GroupInfo; m: GroupMember; meId: number | null }) {
	const [open, setOpen] = useState(false);
	const [rights, setRights] = useState<AdminRight[]>(m.rights);
	const [busy, setBusy] = useState(false);
	const me = { role: info.myRole, rights: info.myRights };
	const self = m.person.id === meId;
	const promote = !self && mayPromote(me, m, []);
	const remove = !self && mayRemove(me, m);
	useEffect(() => setRights(m.rights), [m.rights]);
	const name = self ? "You" : nameIn(m);
	const channel = info.type === "channel";
	const run = (work: () => Promise<unknown>) => async () => {
		if (busy) return;
		setBusy(true);
		await work();
		setBusy(false);
		setOpen(false);
	};
	return (
		<li className={`group-member${open ? " open" : ""}`} data-user={m.person.username}>
			<div className="group-member-row">
				<button type="button" className="group-member-main" onClick={() => !self && !m.person.isDeleted && openPerson(m.person.username)}>
					<Avatar name={nameIn(m)} picture={m.person.profilePics[0]} className="group-member-avatar" deleted={m.person.isDeleted} />
					<span className="group-member-names">
						<span className="group-member-name" dir="auto">
							{name}
						</span>
						<span className="group-member-username">@{m.person.username}</span>
					</span>
					{(m.role === "owner" || m.role === "admin") && <span className={`group-role ${m.role}`}>{m.role === "owner" ? "Owner" : "Admin"}</span>}
				</button>
				{(promote || remove) && (
					<button type="button" className="group-member-more" aria-label={`Options for ${name}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
						<Icons.Dots />
					</button>
				)}
			</div>
			{open && (
				<div className="group-member-actions">
					{promote && (
						<fieldset className="group-rights">
							<legend>{m.role === "admin" ? "Admin rights" : "Make admin with these rights"}</legend>
							{rightsFor(channel).filter((r) => can(me, r)).map((r) => (
								<label key={r}>
									<input type="checkbox" checked={rights.includes(r)} onChange={(e) => setRights((x) => (e.target.checked ? [...x, r] : x.filter((y) => y !== r)))} />
									<span>{RIGHT_LABEL[r]}</span>
								</label>
							))}
							<div className="group-rights-actions">
								<button type="button" className="group-make-admin" disabled={busy} onClick={run(() => setRole(info.conversationId, m.person.id, "admin", rights))}>
									{m.role === "admin" ? "Save rights" : "Make admin"}
								</button>
								{m.role === "admin" && (
									<button type="button" disabled={busy} onClick={run(() => setRole(info.conversationId, m.person.id, "member", []))}>
										Dismiss admin
									</button>
								)}
							</div>
						</fieldset>
					)}
					{remove && (
						<button type="button" className="group-remove danger" disabled={busy} onClick={run(() => removeFromGroup(info.conversationId, m.person.id))}>
							{channel ? "Remove from channel" : "Remove from group"}
						</button>
					)}
				</div>
			)}
		</li>
	);
}

function Group({ row, info }: { row: ContactRow; info: GroupInfo | null }) {
	const meId = useMeId();
	const [editing, setEditing] = useState(false);
	const [cropping, setCropping] = useState<File | null>(null);
	const [photoBusy, setPhotoBusy] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);
	const convId = row.conversationId;
	const me = { role: info?.myRole ?? row.group?.role ?? "member", rights: info?.myRights ?? row.group?.rights ?? [] };
	const title = info?.title ?? displayName(row);
	const count = info?.memberCount ?? row.group?.memberCount ?? 0;
	const photo = info?.photo ?? row.group?.photo ?? undefined;
	const people = (info?.members ?? []).filter((m) => !m.left);
	const channel = isChannel(row);
	const kind = channel ? "Channel" : "Group";
	const what = channel ? "subscriber" : "member";
	useEffect(() => setEditing(false), [convId]);

	const copyLink = (link: string) => {
		navigator.clipboard?.writeText(inviteUrl(link)).then(
			() => showToast("Invite link copied", { icon: "copy" }),
			() => showToast("Couldn't copy the link", { icon: "error" }),
		);
	};

	return (
		<>
			<div className="contact-detail-pic">
				<div className="detail-picture">
					<Avatar name={title} picture={photo ?? undefined} className="contact-profile" />
					{can(me, "info") && (
						<>
							<button type="button" className="group-photo-btn" aria-label="Change the group photo" onClick={() => fileInput.current?.click()}>
								<Icons.Image />
							</button>
							<input
								ref={fileInput}
								type="file"
								accept="image/*"
								hidden
								onChange={(e) => {
									const f = e.target.files?.[0];
									e.target.value = "";
									if (f) setCropping(f);
								}}
							/>
						</>
					)}
				</div>
				<button type="button" aria-label="Close group info" onClick={closePanel}>
					<Icons.Back />
				</button>
			</div>
			<div className="contact-profile-actions">
				{editing && info ? (
					<EditInfo info={info} onDone={() => setEditing(false)} />
				) : (
					<div className="contact-detail-name">
						<div>
							<h3 dir="auto" id="group-title">
								{title}
							</h3>
						</div>
						{info?.about ? <h6 dir="auto">{info.about}</h6> : null}
						<p id="group-count">{count === 1 ? `1 ${what}` : `${count} ${what}s`}</p>
					</div>
				)}
				{(info?.inviteLink || info?.username) && (
					<div className="contact-info">
						{info.username && (
							<div id="group-public-name">
								<p>Public link</p>
								<h3 className="copyable" {...pressable(() => copyLink(`/@${info.username}`))} aria-label="Public link: tap to copy">
									{inviteUrl(`/@${info.username}`).replace(/^https?:\/\//, "")}
								</h3>
							</div>
						)}
						{info.inviteLink && (
							<div id="group-invite">
								<p>Invite link</p>
								<h3 className="copyable" {...pressable(() => copyLink(info.inviteLink!))} aria-label="Invite link: tap to copy">
									{inviteUrl(info.inviteLink).replace(/^https?:\/\//, "")}
								</h3>
							</div>
						)}
					</div>
				)}
				<div className="contact-actions">
					{can(me, "info") && !editing && info && (
						<div {...pressable(() => setEditing(true))} id="group-edit-btn">
							Edit {kind}
						</div>
					)}
					{info && mayInvite(me, info.membersCanAdd) && (
						<div {...pressable(() => openDialog("addMembers"))} id="group-add-btn">
							{channel ? "Add Subscribers" : "Add People"}
						</div>
					)}
					{can(me, "members") && info && (
						<div {...pressable(() => void resetInvite(convId))} id="group-new-link-btn">
							New Invite Link
						</div>
					)}
				</div>
				{can(me, "info") && info && (
					<div className="group-settings">
						{channel ? (
							<Toggle id="group-sign" label="Sign posts with the admin's name" on={info.signMessages} onChange={(on) => void updateGroup(convId, { signMessages: on })} />
						) : (
							<>
								<Toggle id="group-history" label="New people see earlier messages" on={info.historyVisible} onChange={(on) => void updateGroup(convId, { historyVisible: on })} />
								<Toggle id="group-members-add" label="Members can add people" on={info.membersCanAdd} onChange={(on) => void updateGroup(convId, { membersCanAdd: on })} />
							</>
						)}
					</div>
				)}
				<div className="group-members">
					<h4 className="group-members-title">
						{!info ? "Loading…" : channel && !can(me, "members") ? "Admins" : `${people.length} ${people.length === 1 ? "person" : "people"}`}
					</h4>
					<ul>
						{info && people.map((m) => <Member key={m.person.id} info={info} m={m} meId={meId} />)}
					</ul>
				</div>
				<div className="contact-actions">
					<div
						{...pressable(() => {
							closePanel();
							deleteChat(row);
						})}
						id="group-clear-btn"
					>
						Clear History
					</div>
					<Confirmed id="group-leave-btn" label={`Leave ${kind}`} again="Tap again to leave" onConfirm={() => void leaveGroup(convId)} />
					{me.role === "owner" && <Confirmed id="group-delete-btn" label={`Delete ${kind}`} again="Tap again: it goes for everyone" onConfirm={() => void leaveGroup(convId, { deleteIt: true })} />}
				</div>
			</div>
			{cropping && (
				<AvatarCropper
					file={cropping}
					busy={photoBusy}
					onCancel={() => setCropping(null)}
					onDone={(jpeg) => {
						setPhotoBusy(true);
						void setGroupPhoto(convId, jpeg).then((ok) => {
							setPhotoBusy(false);
							if (ok) setCropping(null);
						});
					}}
				/>
			)}
		</>
	);
}

export function GroupPanel({ phone }: { phone: boolean }) {
	const open = useUi((s) => s.panel === "group" && s.openConvId !== null);
	const convId = useUi((s) => s.openConvId);
	const row = useRow(convId);
	const info = useStore(groups, (s) => (convId !== null ? (s[convId] ?? null) : null));
	// always fresh when it opens (its people and roles change)
	useEffect(() => {
		if (open && convId !== null) void loadGroup(convId);
	}, [open, convId]);
	// the panel being closed keeps what it showed while it slides away
	const last = useRef<ContactRow | null>(null);
	if (row && open) last.current = row;
	const shown = open ? row : last.current;

	return (
		<ResponsivePanel open={open && isGroup(row)} phone={phone} panelClass="contact-profile-details group-profile" dialogClass="profile-dialog" onClose={closePanel} label={isChannel(row) ? "Channel info" : "Group info"}>
			{shown && isGroup(shown) && <Group row={shown} info={info} />}
		</ResponsivePanel>
	);
}
