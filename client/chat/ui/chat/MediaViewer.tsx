// A picture or a video on the whole screen. A one-time one can only be
// looked at: no saving, and once it is closed it is gone from this device.
// A video streams from the server (it plays while it arrives).
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { WireAttachment } from "../../../shared/api/types";
import { useEscape } from "../../../shared/lib/hooks";
import { createStore, useStore } from "../../../shared/lib/store";
import { Icons } from "../../../shared/ui/icons";
import { popLayer, pushLayer } from "../../services/backStack";
import { FileGone, loadPicture, saveFileWithToast, videoAddress } from "../../services/media";
import { showToast } from "../../services/feedback";
import { errorText } from "../../../shared/api/http";
import { claimSound, releaseSound } from "../../services/sound";

interface Shown {
	url: string;
	/** "video": played (streamed); anything else: a picture */
	video?: boolean;
	attachment: WireAttachment;
	/** someone else's one-time picture or video */
	oneTime: boolean;
	/** the URL is this view's own (a one-time picture): dropped on closing */
	revokeOnClose?: boolean;
	/** an album: all of it, and where this one is in it */
	gallery?: WireAttachment[];
	index?: number;
}

const viewer = createStore<Shown | null>(null);
/**
 * Which ask to show a photo is the last one: an album's photo still loading
 * when the next was asked for (or the viewer was closed) is not shown when it
 * arrives.
 */
let asked = 0;

function close(): void {
	asked++;
	const v = viewer.get();
	if (!v) return;
	viewer.set(null);
	if (v.revokeOnClose) window.setTimeout(() => URL.revokeObjectURL(v.url), 500);
}

export function openViewer(v: Shown): void {
	close();
	viewer.set(v);
	pushLayer("viewer", close);
}

/** An album's photo / video `index` on the whole screen (the others a swipe or an arrow away). */
export async function openGallery(items: WireAttachment[], index: number): Promise<void> {
	const a = items[index];
	if (!a) return;
	const ask = ++asked;
	// (a step through an open album: closed meanwhile, it stays closed)
	const stepping = viewer.get() !== null;
	let url: string;
	if (a.kind === "video") url = videoAddress(a);
	else {
		try {
			url = await loadPicture(a);
		} catch (e) {
			if (ask === asked) showToast(e instanceof FileGone ? "This photo is no longer available." : errorText(e, "Could not open the photo."), { icon: "error" });
			return;
		}
	}
	if (ask !== asked || (stepping && !viewer.get())) return;
	const shown: Shown = { url, video: a.kind === "video", attachment: a, oneTime: false, gallery: items, index };
	if (viewer.get()) viewer.set(shown);
	else openViewer(shown);
}

function step(by: 1 | -1): void {
	const v = viewer.get();
	if (!v?.gallery || v.index === undefined) return;
	const next = v.index + by;
	if (next < 0 || next >= v.gallery.length) return;
	void openGallery(v.gallery, next);
}

function closeFromUi(): void {
	close();
	popLayer("viewer");
}

export function MediaViewer() {
	const v = useStore(viewer, (s) => s);
	const what = v?.video ? "video" : "photo";
	const touch = useRef<{ x: number; y: number } | null>(null);
	const video = useRef<HTMLVideoElement>(null);
	/** pauses the video (when a song or a voice message starts) */
	const pauseVideo = useRef(() => video.current?.pause());
	// (a video closed: it no longer holds the speaker)
	useEffect(() => () => releaseSound(pauseVideo.current), [v?.url]);
	useEffect(() => {
		if (!v?.gallery) return undefined;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "ArrowRight") step(document.dir === "rtl" ? -1 : 1);
			else if (e.key === "ArrowLeft") step(document.dir === "rtl" ? 1 : -1);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [v?.gallery]);
	useEscape(closeFromUi, !!v);
	// (leaving the chat or the app closes it too)
	useEffect(() => () => close(), []);
	if (!v) return null;
	// (on the page itself: above the lists and their header, whatever the chat's own layers)
	return createPortal(
		<div className={`media-viewer${v.oneTime ? " onetime" : ""}`} role="dialog" aria-modal="true" aria-label={v.video ? "Video" : "Photo"}
			onClick={closeFromUi}
			onPointerDown={(e) => {
				touch.current = { x: e.clientX, y: e.clientY };
			}}
			onPointerUp={(e) => {
				// a sideways swipe: the next / previous of an album
				const t = touch.current;
				touch.current = null;
				if (!t || !v.gallery || e.pointerType === "mouse") return;
				const dx = e.clientX - t.x;
				if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(e.clientY - t.y)) step(dx < 0 ? 1 : -1);
			}} onContextMenu={(e) => v.oneTime && e.preventDefault()}>
			{v.video ? (
				<video
					ref={video}
					key={v.url}
					onPlay={() => claimSound(pauseVideo.current)}
					src={v.url}
					controls
					autoPlay
					playsInline
					// (a one-time video: no download, no picture-in-picture, nothing to keep)
					controlsList={v.oneTime ? "nodownload noremoteplayback" : undefined}
					disablePictureInPicture={v.oneTime}
					onClick={(e) => e.stopPropagation()}
				/>
			) : (
				<img key={v.url} src={v.url} alt={v.attachment.meta.name || "Photo"} draggable={false} onClick={(e) => e.stopPropagation()} />
			)}
			{v.gallery && v.index !== undefined && (
				<>
					<span className="media-viewer-count">
						{v.index + 1} / {v.gallery.length}
					</span>
					{v.index > 0 && (
						<button
							type="button"
							className="media-viewer-btn media-viewer-prev"
							aria-label="Previous"
							onClick={(e) => {
								e.stopPropagation();
								step(-1);
							}}
						>
							<Icons.Back />
						</button>
					)}
					{v.index < v.gallery.length - 1 && (
						<button
							type="button"
							className="media-viewer-btn media-viewer-next"
							aria-label="Next"
							onClick={(e) => {
								e.stopPropagation();
								step(1);
							}}
						>
							<Icons.Back />
						</button>
					)}
				</>
			)}
			<div className="media-viewer-bar" onClick={(e) => e.stopPropagation()}>
				{v.oneTime ? (
					<span className="media-viewer-note">
						<Icons.OneTime size={14} /> One-time {what}: gone once you leave the chat
					</span>
				) : (
					<button type="button" className="media-viewer-btn" aria-label="Save" onClick={() => void saveFileWithToast(v.attachment)}>
						<Icons.Download />
					</button>
				)}
				<button type="button" className="media-viewer-btn" aria-label="Close" onClick={closeFromUi}>
					<Icons.CloseThin />
				</button>
			</div>
		</div>,
		document.body,
	);
}
