// Recording a video message: the camera and the microphone, up to a minute.
// What is recorded is not the camera's own picture but a small square canvas
// it is drawn on: every phone sends the same shape and size, and the camera
// can be switched in the middle. The camera itself is shown by `view`.
import { NOTE_MAX_MS } from "../../../shared/media.ts";
import { openDevices } from "./devices";
import { canRecord, MicrophoneError, sampleLoudness, type Recording } from "./recorder";

/** The recorded square's side. */
const SIDE = 480;
const FPS = 30;
/** Shorter than this is a slip, not a message. */
const MIN_MS = 700;

/** Preferred first: H.264 and AAC in MP4 play everywhere; VP8 and Opus where that is all there is. */
const FORMATS = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];

export interface RecordedNote {
	blob: Blob;
	/** without its codecs (what the server stores) */
	mime: string;
	durationMs: number;
	/** a frame of it (a JPEG): what is shown before it plays */
	poster?: Blob;
}

export interface NoteRecording extends Omit<Recording, "stop"> {
	/** the camera, live (to be put on the page) */
	view: HTMLVideoElement;
	/** the front camera is on: shown as in a mirror (recorded as others see it) */
	front: () => boolean;
	/** there is another camera to switch to */
	canFlip: boolean;
	flip: () => Promise<void>;
	stop: () => Promise<RecordedNote | null>;
}

export function canRecordNote(): boolean {
	return canRecord() && typeof HTMLCanvasElement !== "undefined" && "captureStream" in HTMLCanvasElement.prototype;
}

function cameraError(e: unknown): MicrophoneError {
	const name = (e as Error)?.name;
	if (name === "NotAllowedError" || name === "SecurityError") return new MicrophoneError("Camera access is blocked. Allow it in the browser's settings.");
	if (name === "NotReadableError") return new MicrophoneError("The camera is busy. Close other apps that use it and try again.");
	return new MicrophoneError("No camera was found.");
}

const picture = (front: boolean): MediaTrackConstraints => ({ facingMode: front ? "user" : "environment", width: { ideal: 640 }, height: { ideal: 640 }, frameRate: { ideal: FPS } });

/**
 * Starts recording (asks for the camera and the microphone the first time).
 * `onLimit` is called when it is a minute long: the caller stops it.
 */
export async function startNote(onLimit: () => void): Promise<NoteRecording> {
	if (!canRecordNote()) throw new MicrophoneError("This browser cannot record video.");
	let camera: MediaStream;
	try {
		camera = await openDevices({ video: picture(true), audio: { echoCancellation: true, noiseSuppression: true } });
	} catch (e) {
		throw cameraError(e);
	}
	try {
		return await record(camera, onLimit);
	} catch (e) {
		// (it could not record after all: the camera is not left on)
		for (const t of camera.getTracks()) t.stop();
		throw e;
	}
}

async function record(camera: MediaStream, onLimit: () => void): Promise<NoteRecording> {
	let front = true;
	const sound = camera.getAudioTracks();
	const cameras = await Promise.race([
		navigator.mediaDevices.enumerateDevices().then(
			(all) => all.filter((d) => d.kind === "videoinput").length,
			() => 1,
		),
		new Promise<number>((r) => window.setTimeout(r, 1000, 1)),
	]);

	const view = document.createElement("video");
	view.muted = true;
	view.playsInline = true;
	view.autoplay = true;
	const show = (tracks: MediaStreamTrack[]) => {
		view.srcObject = new MediaStream(tracks);
		// (not started by itself, on some phones, before it is on the page)
		void view.play().catch(() => undefined);
	};
	show(camera.getVideoTracks());

	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = SIDE;
	const ctx = canvas.getContext("2d")!;
	ctx.fillStyle = "#111";
	ctx.fillRect(0, 0, SIDE, SIDE);
	let frame = 0;
	let drawnAt = 0;
	let firstFrame = () => undefined as void;
	const begun = new Promise<void>((resolve) => (firstFrame = resolve));
	const draw = (now: number) => {
		frame = requestAnimationFrame(draw);
		// (a 120 Hz screen draws no more than the recording takes)
		if (now - drawnAt < 1000 / FPS - 4) return;
		const w = view.videoWidth;
		const h = view.videoHeight;
		if (view.readyState < 2 || !w || !h) return;
		drawnAt = now;
		const side = Math.min(w, h);
		ctx.drawImage(view, (w - side) / 2, (h - side) / 2, side, side, 0, 0, SIDE, SIDE);
		firstFrame();
	};
	frame = requestAnimationFrame(draw);

	const loudness = sampleLoudness(new MediaStream(sound));
	const format = FORMATS.find((f) => MediaRecorder.isTypeSupported?.(f)) ?? "";
	const film = new MediaStream([...canvas.captureStream(FPS).getVideoTracks(), ...sound]);
	const recorder = new MediaRecorder(film, { ...(format ? { mimeType: format } : {}), videoBitsPerSecond: 1_000_000, audioBitsPerSecond: 64_000 });
	const chunks: Blob[] = [];
	recorder.ondataavailable = (e) => {
		if (e.data.size > 0) chunks.push(e.data);
	};
	// (from the camera's first picture on: not a black start)
	await Promise.race([begun, new Promise((r) => window.setTimeout(r, 3000))]);
	recorder.start(1000);

	// how long: only while the page is in front (behind it the camera gives nothing)
	let before = 0;
	let since: number | null = Date.now();
	const elapsedMs = () => before + (since === null ? 0 : Date.now() - since);
	const ticker = window.setInterval(() => elapsedMs() >= NOTE_MAX_MS && onLimit(), 100);
	const onVisibility = () => {
		if (recorder.state === "inactive") return;
		if (document.visibilityState === "hidden") {
			before = elapsedMs();
			since = null;
			if (recorder.state === "recording") recorder.pause();
		} else if (since === null) {
			since = Date.now();
			if (recorder.state === "paused") recorder.resume();
			void view.play().catch(() => undefined);
		}
	};
	document.addEventListener("visibilitychange", onVisibility);

	let released = false;
	const release = () => {
		released = true;
		window.clearInterval(ticker);
		cancelAnimationFrame(frame);
		document.removeEventListener("visibilitychange", onVisibility);
		loudness.stop();
		for (const t of [...camera.getTracks(), ...sound, ...film.getTracks()]) t.stop();
		view.srcObject = null;
	};

	let flipping = false;
	const flip = async () => {
		if (flipping || released) return;
		flipping = true;
		// (a phone opens one camera at a time: this one closes first)
		for (const t of camera.getVideoTracks()) t.stop();
		const open = (f: boolean) => openDevices({ video: picture(f) });
		try {
			let next: MediaStream;
			try {
				next = await open(!front);
				front = !front;
			} catch {
				next = await open(front);
			}
			if (released) {
				for (const t of next.getTracks()) t.stop();
				return;
			}
			camera = next;
			show(next.getVideoTracks());
		} catch {
			// neither opened: the last picture stays, the sound goes on
		} finally {
			flipping = false;
		}
	};

	return {
		view,
		front: () => front,
		canFlip: cameras > 1,
		flip,
		levels: () => loudness.levels,
		elapsedMs,
		stop: async () => {
			const durationMs = Math.round(Math.min(NOTE_MAX_MS, elapsedMs()));
			const poster = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
			await new Promise<void>((resolve) => {
				recorder.onstop = () => resolve();
				if (recorder.state === "inactive") resolve();
				else recorder.stop();
			});
			release();
			const type = (recorder.mimeType || format || "video/webm").split(";")[0]!.trim().toLowerCase();
			const blob = new Blob(chunks, { type });
			if (durationMs < MIN_MS || blob.size === 0) return null;
			return { blob, mime: type, durationMs, ...(poster ? { poster } : {}) };
		},
		cancel: () => {
			recorder.onstop = null;
			if (recorder.state !== "inactive") recorder.stop();
			release();
		},
	};
}
