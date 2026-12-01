// Anyone's profile, by their username (a /@username link, an @username in a
// message, a person found by search): their picture, name, bio, last seen,
// username — and Message (no contact needed), Add to contacts, Block.
import { useEffect, useRef, useState } from "react";
import type { Profile } from "../../../shared/api/types";
import { useNow } from "../../../shared/lib/hooks";
import { timeAgo } from "../../../shared/lib/time";
import { Avatar } from "../../../shared/ui/Avatar";
import { Icons } from "../../../shared/ui/icons";
import { pressable } from "../../../shared/ui/pressable";
import { closePanel } from "../../services/navigation";
import { openJoin } from "../../services/groups";
import { groupsApi } from "../../../shared/api/endpoints";
import { loadProfile, messagePerson, savePerson, setPersonBlocked } from "../../services/people";
import { useMeId, useUi } from "../selectors";
import { ResponsivePanel } from "./ResponsivePanel";

type State = { kind: "loading" } | { kind: "missing" } | { kind: "error" } | { kind: "shown"; profile: Profile };

function Person({ profile, onChanged, self }: { profile: Profile; onChanged: () => void; self: boolean }) {
	const now = useNow(30_000);
	const [busy, setBusy] = useState(false);
	const p = profile.person;
	const name = profile.nickname || p.name;
	const status = p.isOnline ? "Online" : p.lastSeen ? `Last seen ${timeAgo(p.lastSeen, now)}` : "Last seen recently";
	const run = (work: () => Promise<unknown>) => async () => {
		if (busy) return;
		setBusy(true);
		try {
			await work();
		} finally {
			setBusy(false);
			onChanged();
		}
	};
	// (a chat that already exists opens even when a new one could not be started: its history)
	const canOpen = profile.canMessage || profile.chat !== null;
	return (
		<>
			<div className="contact-detail-pic">
				<div className="detail-picture">
					<Avatar name={name} picture={p.profilePics[0]} className="contact-profile" online={p.isOnline} />
				</div>
				<button type="button" aria-label="Close profile" onClick={closePanel}>
					<Icons.Back />
				</button>
			</div>
			<div className="contact-profile-actions">
				<div className="contact-detail-name">
					<div>
						<h3 dir="auto">{name}</h3>
					</div>
					{p.bio ? <h6 dir="auto">{p.bio}</h6> : null}
					{!self && <p className={p.isOnline ? "online" : undefined}>{status}</p>}
				</div>
				<div className="contact-info">
					<div id="person-username">
						<p>Username</p>
						<h3>@{p.username}</h3>
					</div>
					{p.email && (
						<div id="person-email">
							<p>Email</p>
							<h3>{p.email}</h3>
						</div>
					)}
				</div>
				<div className="contact-actions">
					{self ? (
						<div {...pressable(() => void messagePerson(profile))} id="person-message-btn">
							Saved Messages
						</div>
					) : (
						<>
							{canOpen ? (
								<div {...pressable(() => void messagePerson(profile))} id="person-message-btn" aria-disabled={busy}>
									Message
								</div>
							) : (
								<p className="person-note" id="person-cannot-message">
									{profile.isBlocked ? "You blocked this person." : `${p.name} only accepts messages from their contacts.`}
								</p>
							)}
							{!profile.isContact && (
								<div {...pressable(run(() => savePerson(profile)))} id="person-add-btn" aria-disabled={busy}>
									Add to Contacts
								</div>
							)}
							<div {...pressable(run(() => setPersonBlocked(profile, !profile.isBlocked)))} id="person-block-btn" className={profile.isBlocked ? undefined : "danger"} aria-disabled={busy}>
								{profile.isBlocked ? "Unblock" : "Block"}
							</div>
						</>
					)}
				</div>
			</div>
		</>
	);
}

export function PersonPanel({ phone }: { phone: boolean }) {
	const open = useUi((s) => s.panel === "person" && s.person !== null);
	const username = useUi((s) => s.person);
	const meId = useMeId();
	const [state, setState] = useState<State>({ kind: "loading" });
	const [version, setVersion] = useState(0);
	// the profile being closed keeps what it showed while it slides away
	const last = useRef<State>(state);
	if (open) last.current = state;

	useEffect(() => {
		if (!open || !username) return undefined;
		const ctrl = new AbortController();
		if (version === 0) setState({ kind: "loading" });
		loadProfile(username, ctrl.signal)
			.then(async (profile) => {
				if (profile) return setState({ kind: "shown", profile });
				// nobody by that name: perhaps a public channel (/@name leads to both)
				const channel = await groupsApi.byUsername(username, ctrl.signal).catch(() => null);
				if (channel && !ctrl.signal.aborted) {
					closePanel();
					openJoin(`@${channel.username ?? username}`);
					return;
				}
				setState({ kind: "missing" });
			})
			.catch((e: unknown) => {
				if ((e as Error)?.name !== "AbortError") setState({ kind: "error" });
			});
		return () => ctrl.abort();
	}, [open, username, version]);
	// (another person: from the start)
	useEffect(() => setVersion(0), [username]);

	const shown = open ? state : last.current;
	return (
		<ResponsivePanel open={open} phone={phone} panelClass="contact-profile-details person-profile" dialogClass="profile-dialog" onClose={closePanel} label="Profile">
			{shown.kind === "shown" ? (
				<Person profile={shown.profile} self={shown.profile.person.id === meId} onChanged={() => setVersion((v) => v + 1)} />
			) : (
				<div className="person-placeholder">
					<button type="button" className="person-close" aria-label="Close profile" onClick={closePanel}>
						<Icons.Back />
					</button>
					<p>{shown.kind === "loading" ? "Loading…" : shown.kind === "missing" ? `There is no one called @${username ?? ""}.` : "Couldn't load this profile."}</p>
				</div>
			)}
		</ResponsivePanel>
	);
}
