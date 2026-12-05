// The message box: text (growing up to seven lines), emoji, reply / edit /
// forward in progress, pictures and files to send (the text is then the
// caption), and the send button. Holding the send button offers the other
// ways to send: a one-time message or a time capsule. Selected text can be
// made bold, italic, struck through, monospace or a spoiler (the bar above
// the box, or Ctrl/⌘ + B, I, Shift+X, E, Shift+P); in a group, typing "@"
// suggests its people.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useClickSuppressor } from "../../../shared/lib/hooks";
import type { ContactRow } from "../../../shared/api/types";
import { useStore } from "../../../shared/lib/store";
import { oneLine, textDirection } from "../../../shared/lib/text";
import { Icons } from "../../../shared/ui/icons";
import { editMessage } from "../../services/actions";
import { forwardTo, MAX_LENGTH, sendFiles, sendText } from "../../services/outbox";
import { formatSize, prepareFile, prepareSong, type LocalFile } from "../../services/media";
import { canRecord, MicrophoneError, startRecording, type Recording } from "../../services/recorder";
import { clockDuration } from "./VoicePlayer";
import { showToast } from "../../services/feedback";
import { stopTyping, userTyped } from "../../services/typing";
import { getComposer, patchComposer } from "../../state/composerModel";
import { displayName, withKind } from "../../state/contactModel";
import { composers, EMPTY_COMPOSER, session } from "../../state/stores";
import type { SendMode } from "../../state/types";
import { CapsulePicker } from "./CapsulePicker";
import { Avatar } from "../../../shared/ui/Avatar";
import { groups, nameIn } from "../../state/groupModel";
import { plainLength, plainText, spliceFormatted, stripMarks, type FormatStyle } from "../../../../shared/format.ts";
import { RichInput, type RichInputHandle } from "./RichInput";
import type { GroupMember } from "../../../shared/api/types";
import { EmojiPicker } from "./EmojiPicker";

const MAX_LINES = 7;
/** Files picked at once (each goes as its own message). */
const MAX_FILES = 10;
const LONG_PRESS_MS = 500;

const MODE_LABEL: Record<SendMode, string> = {
	normal: "Send normally",
	"one-time": "One-time message",
	"time-capsule": "Time Capsule",
};

function ModeIcon({ mode }: { mode: SendMode }): ReactNode {
	if (mode === "one-time") return <Icons.OneTime size={18} />;
	if (mode === "time-capsule") return <Icons.CapsuleLock size={20} />;
	return <Icons.Send />;
}

/** The formatting buttons above the box when text is selected. */
const FORMAT_BUTTONS: { style: FormatStyle; label: string; text: ReactNode; keys: string }[] = [
	{ style: "bold", label: "Bold", text: <b>B</b>, keys: "Ctrl+B" },
	{ style: "italic", label: "Italic", text: <i>I</i>, keys: "Ctrl+I" },
	{ style: "strike", label: "Strikethrough", text: <s>S</s>, keys: "Ctrl+Shift+X" },
	{ style: "code", label: "Monospace", text: <code>{"</>"}</code>, keys: "Ctrl+E" },
	{ style: "spoiler", label: "Spoiler", text: <span className="format-spoiler-icon">▒</span>, keys: "Ctrl+Shift+P" },
];

/** The "@name" being typed right before the caret (null when there is none). */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
	const m = /(^|[\s(])@([A-Za-z0-9_]{0,30})$/.exec(text.slice(0, caret));
	return m ? { start: caret - m[2]!.length - 1, query: m[2]!.toLowerCase() } : null;
}

/** People of a group whose username or name starts with what was typed (not oneself), the best few. */
function suggestions(members: GroupMember[], query: string, meId: number | null): GroupMember[] {
	return members
		.filter((m) => !m.left && !m.person.isDeleted && m.person.id !== meId)
		.filter((m) => !query || m.person.username.toLowerCase().startsWith(query) || nameIn(m).toLowerCase().split(/\s+/).some((w) => w.startsWith(query)))
		.slice(0, 6);
}

/** Enter sends on computers; on touch screens it is a new line. */
const enterSends = () => window.matchMedia("(pointer: fine)").matches;

export function Composer({ row, refCallback, dark }: { row: ContactRow; refCallback: (el: HTMLDivElement | null) => void; dark: boolean }) {
	const convId = row.conversationId;
	const state = useStore(composers, (s) => s[convId] ?? EMPTY_COMPOSER);
	const { draft, action, mode } = state;
	const input = useRef<RichInputHandle>(null);
	const selection = useRef({ start: 0, end: 0 });
	const [emojiOpen, setEmojiOpen] = useState(false);
	const [popup, setPopup] = useState(false);
	const [picker, setPicker] = useState<{ slot: 1 | 2 } | null>(null);
	// [main, top, bottom]: holding send shows the other two
	const [slots, setSlots] = useState<[SendMode, SendMode, SendMode]>(["normal", "time-capsule", "one-time"]);
	const pressTimer = useRef<number | null>(null);
	const suppressClick = useClickSuppressor();
	const longPressed = useRef(false);
	const emojiArea = useRef<HTMLDivElement>(null);
	const [files, setFiles] = useState<LocalFile[]>([]);
	const [preparing, setPreparing] = useState(0);
	const [attachOpen, setAttachOpen] = useState(false);
	const photoInput = useRef<HTMLInputElement>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const songInput = useRef<HTMLInputElement>(null);
	const attachArea = useRef<HTMLDivElement>(null);
	const attachMenu = useRef<HTMLDivElement>(null);
	const [recording, setRecording] = useState<Recording | null>(null);
	const recordingRef = useRef<Recording | null>(null);
	recordingRef.current = recording;
	const [, setTick] = useState(0);
	const [starting, setStarting] = useState(false);
	/** A press on Send is over: its timer stops and nothing of it is kept. */
	const endPress = () => {
		if (pressTimer.current !== null) window.clearTimeout(pressTimer.current);
		pressTimer.current = null;
		longPressed.current = false;
	};

	// the main slot always matches the chosen mode
	useEffect(() => {
		if (slots[0] === mode) return;
		const at = slots.indexOf(mode);
		if (at > 0) {
			const next = [...slots] as typeof slots;
			[next[0], next[at]] = [next[at]!, next[0]];
			setSlots(next);
		} else setSlots(["normal", "time-capsule", "one-time"]);
	}, [mode, slots]);

	// an edit or reply puts the cursor in the box
	useEffect(() => {
		if (!action || action.kind === "forward") return;
		input.current?.toEnd();
	}, [action]);

	// the box grows with its text, up to seven lines (then it scrolls)
	useLayoutEffect(() => {
		const el = input.current?.el;
		if (!el) return;
		const cs = getComputedStyle(el);
		const line = parseFloat(cs.lineHeight) || 22.4;
		const chrome = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
		el.style.maxHeight = `${line * MAX_LINES + chrome}px`;
	}, [draft]);

	// a tap outside closes the emoji panel and the send options
	useEffect(() => {
		if (!emojiOpen && !popup && !attachOpen) return undefined;
		const onDown = (e: PointerEvent) => {
			const t = e.target as Node;
			if (emojiOpen && !emojiArea.current?.contains(t)) setEmojiOpen(false);
			if (attachOpen && !attachArea.current?.contains(t) && !attachMenu.current?.contains(t)) setAttachOpen(false);
		};
		document.addEventListener("pointerdown", onDown, true);
		return () => document.removeEventListener("pointerdown", onDown, true);
	}, [emojiOpen, popup, attachOpen]);

	// files picked but not sent: their pictures' copies are let go when the chat closes
	const filesRef = useRef(files);
	filesRef.current = files;
	useEffect(
		() => () => {
			for (const f of filesRef.current) {
				if (f.url) URL.revokeObjectURL(f.url);
				if (f.posterUrl) URL.revokeObjectURL(f.posterUrl);
			}
		},
		[],
	);

	// while recording: the timer and the bars move
	useEffect(() => {
		if (!recording) return undefined;
		const t = window.setInterval(() => setTick((n) => n + 1), 120);
		return () => window.clearInterval(t);
	}, [recording]);
	// the chat closes (or the page goes): a recording in progress is dropped
	useEffect(() => () => recordingRef.current?.cancel(), []);

	const startVoice = async () => {
		if (starting || recordingRef.current) return;
		setStarting(true);
		setEmojiOpen(false);
		setAttachOpen(false);
		try {
			const rec = await startRecording(() => void finishVoice(true));
			setRecording(rec);
		} catch (e) {
			showToast(e instanceof MicrophoneError ? e.message : "Could not start recording.", { icon: "error" });
		} finally {
			setStarting(false);
		}
	};

	const cancelVoice = () => {
		recordingRef.current?.cancel();
		setRecording(null);
	};

	/** Stops and sends (`limit`: the longest a voice message may be was reached). */
	const finishVoice = async (limit = false) => {
		const rec = recordingRef.current;
		if (!rec) return;
		setRecording(null);
		const done = await rec.stop();
		if (!done) return;
		if (limit) showToast("Voice messages can be at most 10 minutes: sent.", { icon: "check" });
		const ext = done.mime.includes("mp4") ? "m4a" : done.mime.includes("ogg") ? "ogg" : "webm";
		const c = getComposer(convId);
		const ok = sendFiles(
			convId,
			[{ kind: "voice", blob: done.blob, name: `voice.${ext}`, mime: done.mime, url: URL.createObjectURL(done.blob), meta: { durationMs: done.durationMs, waveform: done.waveform } }],
			"",
			{
				replyTo: c.action?.kind === "reply" ? c.action.message : null,
				isOneTime: c.mode === "one-time",
				scheduledFor: c.mode === "time-capsule" ? c.scheduledFor : null,
			},
		);
		// (a reply is used by it; a special way of sending once)
		if (ok) patchComposer(convId, { action: null, mode: "normal", scheduledFor: null });
	};

	/** Gets picked files ready (pictures are scaled down and re-drawn here) and adds them. */
	/** `as`: picked as photos / videos, as files, or as songs */
	const addFiles = async (list: File[], as: "photo" | "file" | "song") => {
		setAttachOpen(false);
		const room = MAX_FILES - filesRef.current.length;
		if (list.length > room) showToast(`At most ${MAX_FILES} files at once.`, { icon: "error" });
		if (list.length === 0) return;
		const picked = list.slice(0, Math.max(0, room));
		if (picked.length === 0) return;
		setPreparing((n) => n + picked.length);
		for (const file of picked) {
			const ready = as === "song" ? await prepareSong(file) : await prepareFile(file, as === "photo");
			setPreparing((n) => n - 1);
			if ("error" in ready) showToast(ready.error, { icon: "error" });
			else setFiles((cur) => [...cur, ready]);
		}
	};

	const canAttach = !action || action.kind === "reply";
	// files dragged onto the chat (a computer): photos / videos, songs and files, each as what it is
	const [dropping, setDropping] = useState(false);
	const addRef = useRef(addFiles);
	addRef.current = addFiles;
	useEffect(() => {
		if (!canAttach) return undefined;
		let depth = 0;
		const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
		const onEnter = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			depth++;
			setDropping(true);
		};
		const onOver = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			e.preventDefault();
			if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
		};
		const onLeave = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			depth = Math.max(0, depth - 1);
			if (depth === 0) setDropping(false);
		};
		const onDrop = (e: DragEvent) => {
			if (!hasFiles(e)) return;
			e.preventDefault();
			depth = 0;
			setDropping(false);
			// (only onto the chat: a file dropped on the lists is not sent anywhere)
			const section = document.querySelector(".chat-section");
			if (!section || !(e.target instanceof Node) || !section.contains(e.target)) return;
			const dropped = [...(e.dataTransfer?.files ?? [])];
			const isSong = (f: File) => f.type.startsWith("audio/");
			const isMedia = (f: File) => /^(image\/(jpeg|png|webp|heic|heif)|video\/(mp4|webm|quicktime))$/i.test(f.type);
			void (async () => {
				await addRef.current(dropped.filter(isMedia), "photo");
				await addRef.current(dropped.filter(isSong), "song");
				await addRef.current(dropped.filter((f) => !isMedia(f) && !isSong(f)), "file");
			})();
		};
		window.addEventListener("dragenter", onEnter);
		window.addEventListener("dragover", onOver);
		window.addEventListener("dragleave", onLeave);
		window.addEventListener("drop", onDrop);
		return () => {
			window.removeEventListener("dragenter", onEnter);
			window.removeEventListener("dragover", onOver);
			window.removeEventListener("dragleave", onLeave);
			window.removeEventListener("drop", onDrop);
		};
	}, [canAttach]);

	const removeFile = (i: number) => {
		setFiles((cur) => {
			const gone = cur[i];
			if (gone?.url) URL.revokeObjectURL(gone.url);
			if (gone?.posterUrl) URL.revokeObjectURL(gone.posterUrl);
			return cur.filter((_, j) => j !== i);
		});
	};

	const setDraft = (value: string) => {
		patchComposer(convId, { draft: value });
		if (value.trim()) userTyped(convId);
		else stopTyping();
	};

	// ─── Formatting and @-suggestions ──────────────────────────────────
	const [range, setRange] = useState<{ start: number; end: number; focused: boolean }>({ start: 0, end: 0, focused: false });
	const [pick, setPick] = useState(0);
	const [mentionClosed, setMentionClosed] = useState<number | null>(null);
	const meIdNow = session.get().me?.id ?? null;
	const groupInfo = useStore(groups, (s) => (row.type === "group" ? (s[convId] ?? null) : null));
	const mention = range.focused && range.start === range.end ? mentionAt(stripMarks(draft), range.start) : null;
	const people = mention && groupInfo && mention.start !== mentionClosed ? suggestions(groupInfo.members, mention.query, meIdNow) : [];
	const showFormat = range.focused && range.end > range.start;
	useEffect(() => setPick(0), [mention?.query, mention?.start]);

	/**
	 * Puts the caret (or a selection) at a place in the box, once the text
	 * there changed: right after it is drawn, before the next key (a key typed
	 * fast would otherwise land where the caret was).
	 */
	const caretAfter = useRef<{ start: number; end: number } | null>(null);
	const placeCaret = (start: number, end = start) => {
		selection.current = { start, end };
		caretAfter.current = { start, end };
		setRange({ start, end, focused: true });
	};
	useLayoutEffect(() => {
		const want = caretAfter.current;
		if (!want || !input.current) return;
		caretAfter.current = null;
		input.current.setRange(want.start, want.end);
	}, [draft]);

	/** Makes the selected text bold, italic… (or not any more, when it already is). */
	const applyFormat = (style: FormatStyle) => input.current?.toggle(style);

	/** Puts someone's @username in place of the "@…" being typed. */
	const insertMention = (m: GroupMember) => {
		if (!mention) return;
		const text = `@${m.person.username} `;
		// up to where the caret is now: a letter typed just before Enter may not have
		// reached `range` yet (it would stay behind the name: "@cara_x a")
		const draftNow = getComposer(convId).draft;
		const caret = input.current?.getRange()?.start ?? range.start;
		const at = mentionAt(stripMarks(draftNow), caret);
		const start = at?.start ?? mention.start;
		const next = spliceFormatted(draftNow, start, at ? caret : range.start, text);
		if (plainLength(next) > MAX_LENGTH) return;
		setDraft(next);
		placeCaret(start + text.length);
	};

	const trackRange = (r: { start: number; end: number } | null) => {
		if (r) selection.current = r;
		setRange(r ? { ...r, focused: true } : (x) => ({ ...x, focused: false }));
	};

	const cancelAction = () => {
		if (action?.kind === "edit") patchComposer(convId, { action: null, draft: "" });
		else patchComposer(convId, { action: null });
	};

	const send = () => {
		const c = getComposer(convId);
		if (c.action?.kind === "edit") {
			const target = c.action.message;
			patchComposer(convId, { action: null, draft: "" });
			void editMessage(convId, target, c.draft);
			return;
		}
		if (c.action?.kind === "forward") {
			const items = c.action.items;
			patchComposer(convId, { action: null, draft: "" });
			forwardTo(convId, items, c.draft);
			return;
		}
		if (filesRef.current.length > 0) {
			const ok = sendFiles(convId, filesRef.current, c.draft, {
				replyTo: c.action?.kind === "reply" ? c.action.message : null,
				isOneTime: c.mode === "one-time",
				scheduledFor: c.mode === "time-capsule" ? c.scheduledFor : null,
			});
			if (!ok) return;
			// (the outbox keeps the pictures' copies now: shown while they upload)
			setFiles([]);
			patchComposer(convId, { draft: "", action: null, mode: "normal", scheduledFor: null });
			return;
		}
		if (!stripMarks(c.draft).trim()) return;
		const ok = sendText(convId, c.draft, {
			replyTo: c.action?.kind === "reply" ? c.action.message : null,
			replyAtMs: c.action?.kind === "reply" ? (c.action.atMs ?? null) : null,
			isOneTime: c.mode === "one-time",
			scheduledFor: c.mode === "time-capsule" ? c.scheduledFor : null,
		});
		if (!ok) return;
		// a special way of sending is used once
		patchComposer(convId, { draft: "", action: null, mode: "normal", scheduledFor: null });
	};

	const insertEmoji = (emoji: string) => {
		const { start, end } = selection.current;
		const value = getComposer(convId).draft;
		const len = plainLength(value);
		const next = spliceFormatted(value, Math.min(start, len), Math.min(end, len), emoji);
		if (plainLength(next) > MAX_LENGTH) return;
		const caret = Math.min(start, len) + emoji.length;
		selection.current = { start: caret, end: caret };
		// the panel stays open for the next one (a tap outside or the button closes it).
		// With a mouse the caret goes back to the text; on a phone that would raise
		// the keyboard over the panel.
		if (matchMedia("(pointer: fine)").matches) caretAfter.current = { start: caret, end: caret };
		setDraft(next);
	};

	const chooseSlot = (slot: 1 | 2) => {
		const chosen = slots[slot];
		if (chosen === "time-capsule") {
			setPopup(false);
			setPicker({ slot });
			return;
		}
		const next = [...slots] as typeof slots;
		[next[0], next[slot]] = [next[slot], next[0]];
		setSlots(next);
		setPopup(false);
		patchComposer(convId, { mode: chosen, scheduledFor: null });
	};

	const canChooseMode = !action || action.kind === "reply";
	const micShown = canAttach && files.length === 0 && !draft.trim() && canRecord();
	const showSend = !!draft.trim() || action?.kind === "forward" || (canAttach && files.length > 0);
	// Send gone (sent with Enter, the text deleted) or the chat closed in the
	// middle of a press: its timer must not open the options afterwards
	useEffect(() => {
		if (!showSend) endPress();
	}, [showSend]);
	useEffect(() => () => endPress(), []);

	let preview: { name: string; text: string } | null = null;
	// a reply to a song: the moment of it (dragged along the song; taken off with its ×)
	const replySong = action?.kind === "reply" && action.message.attachment?.kind === "audio" ? action.message.attachment : null;
	const replyAt = action?.kind === "reply" ? (action.atMs ?? null) : null;
	const setReplyAt = (ms: number | null) => {
		const a = getComposer(convId).action;
		if (a?.kind === "reply") patchComposer(convId, { action: { ...a, atMs: ms } });
	};
	if (action?.kind === "edit") preview = { name: "Edit", text: oneLine(plainText(action.message.text ?? "")) };
	else if (action?.kind === "reply") {
		const mine = action.message.senderId === session.get().me?.id || row.isSaved;
		preview = { name: `Replying to ${mine ? "You" : displayName(row)}`, text: withKind(action.message.kind, oneLine(plainText(action.message.text ?? ""))) };
	} else if (action?.kind === "forward") {
		preview =
			action.items.length === 1
				? { name: `Forwarding message from ${action.fromName}`, text: withKind(action.items[0]!.kind, oneLine(plainText(action.items[0]!.text))) }
				: { name: `Forwarding from: ${action.fromName}`, text: `${action.items.length} messages` };
	}

	const dropTarget = dropping ? document.querySelector(".chat-section") : null;

	return (
		<div ref={refCallback} className="chat-send-message" style={popup ? { zIndex: "var(--z-over-dimming)" } : undefined}>
			{popup && <div className="send-mode-overlay" onClick={() => setPopup(false)} />}
			{dropTarget &&
				createPortal(
					<div className="drop-overlay" aria-hidden="true">
						<span className="drop-card">
							<Icons.Attach />
							Drop to send
						</span>
					</div>,
					dropTarget,
				)}
			{canAttach && (files.length > 0 || preparing > 0) && (
				<div className="attach-tray" role="list" aria-label="Files to send">
					{files.map((f, i) => (
						<div key={`${f.name}-${i}`} className={`attach-item${f.kind === "image" || f.kind === "video" ? " photo" : ""}`} role="listitem">
							{f.kind === "audio" ? (
								<span className="attach-file">
									{f.posterUrl ? <img className="attach-song-cover" src={f.posterUrl} alt="" /> : <Icons.Music />}
									<span className="attach-file-name" dir="auto">
										{f.meta?.title ?? f.name}
									</span>
									<span className="attach-file-size">{f.meta?.artist ?? formatSize(f.blob.size)}</span>
								</span>
							) : f.kind === "video" ? (
								<>
									{f.posterUrl && <img src={f.posterUrl} alt={f.name} />}
									<span className="attach-video" aria-label="Video">
										<Icons.Play />
									</span>
								</>
							) : f.url && f.kind === "image" ? (
								<img src={f.url} alt={f.name} />
							) : (
								<span className="attach-file">
									<Icons.File />
									<span className="attach-file-name" dir="auto">
										{f.name}
									</span>
									<span className="attach-file-size">{formatSize(f.blob.size)}</span>
								</span>
							)}
							<button type="button" className="attach-remove" aria-label={`Remove ${f.name}`} onClick={() => removeFile(i)}>
								<Icons.CloseThin />
							</button>
						</div>
					))}
					{preparing > 0 && (
						<div className="attach-item preparing" role="listitem" aria-label="Getting a file ready">
							<Icons.Spinner className="msg-pending-spinner" />
						</div>
					)}
					{files.length + preparing < MAX_FILES && (
						<div ref={attachArea} className="attach-item attach-more" role="listitem">
							<button type="button" className="attach-more-btn" aria-label="Add more" aria-expanded={attachOpen} onClick={() => setAttachOpen((v) => !v)}>
								<Icons.Attach />
							</button>
						</div>
					)}
				</div>
			)}
			{attachOpen && showSend && (
				<div ref={attachMenu} className="attach-menu" role="menu">
					<button type="button" role="menuitem" onClick={() => photoInput.current?.click()}>
						<Icons.Image size={20} /> Photo or video
					</button>
					<button type="button" role="menuitem" onClick={() => songInput.current?.click()}>
						<Icons.Music size={20} /> Music
					</button>
					<button type="button" role="menuitem" onClick={() => fileInput.current?.click()}>
						<Icons.File size={20} /> File
					</button>
				</div>
			)}
			{preview && (
				<div className="message-action-preview">
					<span className="action-preview">
						<span className="action-name">{preview.name}</span>
						<span className="action-message-preview" dir="auto">
							{preview.text}
						</span>
					</span>
					<button type="button" className="cancel-edit-btn" aria-label="Cancel" onClick={cancelAction}>
						<Icons.CloseThin />
					</button>
					{replySong && (
						<span className="reply-moment">
							{replyAt !== null ? (
								<>
									<span className="reply-moment-label">at {clockDuration(replyAt)}</span>
									<input
										type="range"
										className="reply-moment-scrub"
										aria-label="The moment of the song"
										min={0}
										max={Math.max(1000, replySong.meta.durationMs ?? 0)}
										step={250}
										value={replyAt}
										onChange={(e) => setReplyAt(Number(e.currentTarget.value))}
									/>
									<button type="button" className="reply-moment-off" aria-label="Not at a moment" onClick={() => setReplyAt(null)}>
										<Icons.CloseThin />
									</button>
								</>
							) : (
								<button type="button" className="reply-moment-on" onClick={() => setReplyAt(0)}>
									At a moment…
								</button>
							)}
						</span>
					)}
				</div>
			)}
			{people.length > 0 && (
				<div className="mention-suggestions" role="listbox" aria-label="People in this group">
					{people.map((m, i) => (
						<button
							key={m.person.id}
							type="button"
							role="option"
							aria-selected={i === pick}
							className={`mention-suggestion${i === pick ? " active" : ""}`}
							// (the box keeps the focus and the caret)
							onPointerDown={(e) => e.preventDefault()}
							onClick={() => insertMention(m)}
						>
							<Avatar name={nameIn(m)} picture={m.person.profilePics[0]} className="mention-avatar" />
							<span className="mention-name" dir="auto">
								{nameIn(m)}
							</span>
							<span className="mention-username">@{m.person.username}</span>
						</button>
					))}
				</div>
			)}
			{showFormat && people.length === 0 && (
				<div className="format-bar" role="toolbar" aria-label="Format the selected text">
					{FORMAT_BUTTONS.map((b) => (
						<button
							key={b.style}
							type="button"
							className={`format-btn format-${b.style}`}
							aria-label={b.label}
							title={`${b.label} (${b.keys})`}
							onPointerDown={(e) => e.preventDefault()}
							onClick={() => applyFormat(b.style)}
						>
							{b.text}
						</button>
					))}
				</div>
			)}
			<div ref={emojiArea} className="emoji-area">
				<button type="button" className="emoji-btn" aria-label="Emoji" aria-expanded={emojiOpen} onClick={() => setEmojiOpen((v) => !v)}>
					<Icons.Emoji />
				</button>
				{emojiOpen && <EmojiPicker onPick={insertEmoji} dark={dark} />}
			</div>
			<RichInput
				ref={input}
				placeholder={canAttach && files.length > 0 ? "Add a caption..." : "Message..."}
				className={`message-input${preview ? " input-rounded-bottom" : ""}${micShown ? " with-mic" : ""}`}
				label="Message"
				dir={textDirection(stripMarks(draft))}
				maxLength={MAX_LENGTH}
				value={draft}
				enterKeyHint={enterSends() ? "send" : "enter"}
				onChange={setDraft}
				onSelect={trackRange}
				onPasteFiles={(pasted) => {
					// a picture pasted into the box is added to send
					if (canAttach) void addFiles(pasted, "photo");
				}}
				onKeyDown={(e) => {
					// the people suggested for an "@…"
					if (people.length > 0 && !e.nativeEvent.isComposing) {
						if (e.key === "ArrowDown" || e.key === "ArrowUp") {
							e.preventDefault();
							setPick((i) => (i + (e.key === "ArrowDown" ? 1 : people.length - 1)) % people.length);
							return;
						}
						if (e.key === "Enter" || e.key === "Tab") {
							e.preventDefault();
							insertMention(people[Math.min(pick, people.length - 1)]!);
							return;
						}
						if (e.key === "Escape") {
							e.preventDefault();
							setMentionClosed(mention?.start ?? null);
							return;
						}
					}
					// formatting from the keyboard
					if ((e.ctrlKey || e.metaKey) && !e.altKey) {
						const k = e.key.toLowerCase();
						const style: FormatStyle | null = k === "b" && !e.shiftKey ? "bold" : k === "i" && !e.shiftKey ? "italic" : k === "x" && e.shiftKey ? "strike" : k === "e" && !e.shiftKey ? "code" : k === "p" && e.shiftKey ? "spoiler" : null;
						if (style) {
							e.preventDefault();
							applyFormat(style);
							return;
						}
					}
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && enterSends()) {
						e.preventDefault();
						send();
					} else if (e.key === "Escape" && recordingRef.current) {
						e.preventDefault();
						cancelVoice();
					} else if (e.key === "Escape" && action) {
						e.preventDefault();
						cancelAction();
					}
				}}
			/>
			{micShown && !recording && (
				<button type="button" className="mic-btn" aria-label="Record a voice message" disabled={starting} onClick={() => void startVoice()}>
					<Icons.Mic />
				</button>
			)}
			{recording && (
				<div className="voice-recording" role="group" aria-label="Recording a voice message">
					<button type="button" className="voice-cancel" aria-label="Cancel recording" onClick={cancelVoice}>
						<Icons.Delete />
					</button>
					<span className="voice-rec-dot" aria-hidden="true" />
					<span className="voice-rec-time" aria-live="off">
						{clockDuration(Date.now() - recording.startedAt)}
					</span>
					<span className="voice-rec-bars" aria-hidden="true">
						{recording
							.levels()
							.slice(-36)
							.map((v, i) => (
								<span key={i} style={{ height: `${Math.max(12, Math.round(v * 100))}%` }} />
							))}
					</span>
					<button type="button" className="voice-send" aria-label="Send voice message" onClick={() => void finishVoice()}>
						<Icons.Send />
					</button>
				</div>
			)}
			{!showSend && canAttach && (
				<div ref={attachArea} className={`attach-area${micShown ? " beside-mic" : ""}`}>
					<button type="button" className="attach-btn" aria-label="Attach" aria-expanded={attachOpen} onClick={() => setAttachOpen((v) => !v)}>
						<Icons.Attach />
					</button>
					{attachOpen && (
						<div ref={attachMenu} className="attach-menu" role="menu">
							<button type="button" role="menuitem" onClick={() => photoInput.current?.click()}>
								<Icons.Image size={20} /> Photo or video
							</button>
							<button type="button" role="menuitem" onClick={() => songInput.current?.click()}>
								<Icons.Music size={20} /> Music
							</button>
							<button type="button" role="menuitem" onClick={() => fileInput.current?.click()}>
								<Icons.File size={20} /> File
							</button>
						</div>
					)}
				</div>
			)}
			<input
				ref={photoInput}
				type="file"
				accept="image/jpeg,image/png,image/webp,image/heic,image/heif,video/mp4,video/webm,video/quicktime"
				multiple
				hidden
				onChange={(e) => {
					const list = [...(e.currentTarget.files ?? [])];
					e.currentTarget.value = "";
					void addFiles(list, "photo");
				}}
			/>
			<input
				ref={fileInput}
				type="file"
				multiple
				hidden
				onChange={(e) => {
					const list = [...(e.currentTarget.files ?? [])];
					e.currentTarget.value = "";
					void addFiles(list, "file");
				}}
			/>
			<input
				ref={songInput}
				type="file"
				accept="audio/mpeg,audio/mp4,audio/x-m4a,audio/aac,audio/ogg,audio/flac,audio/wav,audio/x-wav,audio/webm,.mp3,.m4a,.aac,.ogg,.oga,.opus,.flac,.wav"
				multiple
				hidden
				onChange={(e) => {
					const list = [...(e.currentTarget.files ?? [])];
					e.currentTarget.value = "";
					void addFiles(list, "song");
				}}
			/>
			{showSend && (
				<button
					type="button"
					className="send-btn"
					aria-label={mode === "normal" ? "Send" : `Send as ${MODE_LABEL[mode]}`}
					// keeps the keyboard open on phones
					onMouseDown={(e) => e.preventDefault()}
					onPointerDown={(e) => {
						if (e.pointerType === "mouse" && e.button !== 0) return;
						// a new press starts clean (a second finger must not leave the first one's timer running)
						endPress();
						if (!canChooseMode || popup) return;
						pressTimer.current = window.setTimeout(() => {
							pressTimer.current = null;
							longPressed.current = true;
							setPopup(true);
						}, LONG_PRESS_MS);
					}}
					onPointerUp={() => {
						// releasing a long press is not a tap on Send
						if (longPressed.current) suppressClick.arm();
						endPress();
					}}
					// the press ends without a release here: the browser took the touch
					// over (a pan, iOS's own long press) or the pointer went off the
					// button. No click follows it, so nothing is left armed for the next tap.
					onPointerCancel={endPress}
					onPointerLeave={endPress}
					onContextMenu={(e) => {
						e.preventDefault();
						if (canChooseMode) setPopup(true);
					}}
					onClick={() => {
						if (suppressClick.consume()) return;
						if (popup) setPopup(false);
						send();
					}}
				>
					<ModeIcon mode={action && action.kind !== "reply" ? "normal" : mode} />
				</button>
			)}
			{popup && (
				<div className="send-trigger-popup" role="menu">
					{/* (no one-time messages in a group: who would have opened it, and when?) */}
					{([1, 2] as const).filter((slot) => !((row.type === "group" || row.type === "channel") && slots[slot] === "one-time")).map((slot) => (
						<div key={slot} className={`onetime-trigger${slots[slot] === "time-capsule" ? " capsule-trigger" : ""}`} onClick={() => chooseSlot(slot)}>
							<span className="onetime-trigger-label">{MODE_LABEL[slots[slot]]}</span>
							<button
								type="button"
								role="menuitem"
								className={`onetime-trigger-btn${slots[slot] === "time-capsule" ? " capsule-trigger-btn" : ""}`}
								aria-label={MODE_LABEL[slots[slot]]}
								onClick={(e) => {
									e.stopPropagation();
									chooseSlot(slot);
								}}
							>
								<ModeIcon mode={slots[slot]} />
							</button>
						</div>
					))}
				</div>
			)}
			{picker && (
				<CapsulePicker
					onCancel={() => setPicker(null)}
					onConfirm={(iso) => {
						const next = [...slots] as typeof slots;
						const prevMain = next[0];
						next[0] = "time-capsule";
						next[picker.slot] = prevMain;
						setSlots(next);
						setPicker(null);
						patchComposer(convId, { mode: "time-capsule", scheduledFor: iso });
					}}
				/>
			)}
		</div>
	);
}
