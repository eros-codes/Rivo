// Recording a voice message: the microphone through MediaRecorder, in a
// format this browser records and (as far as possible) every phone plays,
// with its loudness sampled as it goes (the waveform the message shows).
import { VOICE_MAX_MS, WAVEFORM_MAX_BARS } from "../../../shared/media.ts";
import { openDevices } from "./devices";

/** Preferred first: AAC in MP4 plays everywhere (Safari included); Opus where that is all there is. */
const FORMATS = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];

/** Bars in a voice message's waveform. */
export const WAVEFORM_BARS = 48;

export interface Recorded {
	blob: Blob;
	/** without its codecs (what the server stores) */
	mime: string;
	durationMs: number;
	/** WAVEFORM_BARS values, 0–255 */
	waveform: number[];
}

export interface Recording {
	/** loudness so far, 0–1, one value per ~60 ms */
	levels: () => number[];
	/** how long it has been recording */
	elapsedMs: () => number;
	/** stops and gives the recording (null when it is too short to be a message) */
	stop: () => Promise<Recorded | null>;
	/** stops and drops it */
	cancel: () => void;
}

export class MicrophoneError extends Error {}

export function canRecord(): boolean {
	return typeof window !== "undefined" && typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
}

function pickFormat(): string {
	for (const f of FORMATS) if (MediaRecorder.isTypeSupported?.(f)) return f;
	return "";
}

/** `levels` squeezed into `bars` values 0–255 (the loudest one at the top). */
export function toWaveform(levels: number[], bars = WAVEFORM_BARS): number[] {
	if (levels.length === 0) return new Array(bars).fill(0);
	const out: number[] = [];
	for (let i = 0; i < bars; i++) {
		const from = Math.floor((i * levels.length) / bars);
		const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / bars));
		let peak = 0;
		for (let j = from; j < to && j < levels.length; j++) peak = Math.max(peak, levels[j]!);
		out.push(peak);
	}
	const max = Math.max(...out, 0.01);
	return out.map((v) => Math.round(Math.min(1, v / max) * 255)).slice(0, WAVEFORM_MAX_BARS);
}

/** How loud a stream is, 0–1, one value per ~60 ms, until stopped. */
export function sampleLoudness(stream: MediaStream): { levels: number[]; stop: () => void } {
	const levels: number[] = [];
	const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (!AudioCtx) return { levels, stop: () => undefined };
	const audio = new AudioCtx();
	const analyser = audio.createAnalyser();
	analyser.fftSize = 512;
	audio.createMediaStreamSource(stream).connect(analyser);
	const buf = new Uint8Array(analyser.fftSize);
	const sampler = window.setInterval(() => {
		analyser.getByteTimeDomainData(buf);
		let sum = 0;
		for (const v of buf) sum += ((v - 128) / 128) ** 2;
		levels.push(Math.min(1, Math.sqrt(sum / buf.length) * 3));
	}, 60);
	return {
		levels,
		stop: () => {
			window.clearInterval(sampler);
			void audio.close().catch(() => undefined);
		},
	};
}

/**
 * Starts recording (asks for the microphone the first time). `onLimit` is
 * called when the longest voice message is reached: the caller stops it.
 */
export async function startRecording(onLimit: () => void): Promise<Recording> {
	if (!canRecord()) throw new MicrophoneError("This browser cannot record sound.");
	let stream: MediaStream;
	try {
		stream = await openDevices({ audio: { echoCancellation: true, noiseSuppression: true } });
	} catch (e) {
		const name = (e as Error)?.name;
		throw new MicrophoneError(
			name === "NotAllowedError" || name === "SecurityError"
				? "Microphone access is blocked. Allow it in the browser's settings."
				: name === "NotReadableError"
					? "The microphone is busy. Try again in a moment."
					: "No microphone was found.",
		);
	}
	const format = pickFormat();
	const recorder = format ? new MediaRecorder(stream, { mimeType: format, audioBitsPerSecond: 48_000 }) : new MediaRecorder(stream);
	const chunks: Blob[] = [];
	recorder.ondataavailable = (e) => {
		if (e.data.size > 0) chunks.push(e.data);
	};

	const loudness = sampleLoudness(stream);

	const startedAt = Date.now();
	const limit = window.setTimeout(onLimit, VOICE_MAX_MS);
	recorder.start(1000);

	const release = () => {
		window.clearTimeout(limit);
		loudness.stop();
		for (const t of stream.getTracks()) t.stop();
	};

	return {
		levels: () => loudness.levels,
		elapsedMs: () => Date.now() - startedAt,
		stop: () =>
			new Promise((resolve) => {
				const durationMs = Math.min(VOICE_MAX_MS, Date.now() - startedAt);
				recorder.onstop = () => {
					release();
					const type = (recorder.mimeType || format || "audio/webm").split(";")[0]!.trim().toLowerCase();
					const blob = new Blob(chunks, { type });
					// a tap, not a message
					if (durationMs < 700 || blob.size === 0) return resolve(null);
					resolve({ blob, mime: type, durationMs, waveform: toWaveform(loudness.levels) });
				};
				if (recorder.state === "inactive") recorder.onstop(new Event("stop"));
				else recorder.stop();
			}),
		cancel: () => {
			recorder.onstop = () => release();
			if (recorder.state === "inactive") release();
			else recorder.stop();
		},
	};
}
