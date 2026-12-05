// Working out a song's DNA on this device (docs/MUSIC-BRAIN.md, phase 2), when
// nobody has yet: the song is fetched whole, decoded by the browser, brought
// down to one channel at 11025 Hz (and a K-weighted copy, for its loudness)
// by an offline audio graph, and read (shared/dna.ts) a little at a time so
// the app never stalls. The result goes to the server, for everyone who has
// that song. Never on a slow or metered connection, never for a huge file,
// one song at a time, and only while the app is on screen.
import type { LiveMessage } from "../../shared/api/types";
import { musicApi } from "../../shared/api/endpoints";
import { analyze, DNA_VERSION } from "../../../shared/dna.ts";
import { videoAddress } from "./media";
import { knownOf, learnDna } from "./listening";

/** what this device worked out (or tried) in this visit: never twice */
const tried = new Set<number>();
let busy = false;
/** a file bigger than this, or longer: not decoded here (a phone's memory: shorter there) */
const MAX_BYTES = 20 * 1024 * 1024;
const maxMs = () => (matchMedia("(pointer: coarse)").matches ? 8 : 15) * 60 * 1000;
/** decoded at this rate (half a CD's: half the memory, and plenty to read it) */
const DECODE_RATE = 22050;
const RATE = 11025;

type Connection = { saveData?: boolean; effectiveType?: string; type?: string };
const connection = () => (navigator as Navigator & { connection?: Connection }).connection;

/** A connection that costs (the listener asked to save data) or is slow: nothing loaded ahead before it is needed. */
export function savingData(): boolean {
	const c = connection();
	return !!c && (c.saveData === true || ["slow-2g", "2g", "3g"].includes(c.effectiveType ?? ""));
}
/** Mobile data (where the browser says so): no song is fetched a second time just to read it. */
const onMobileData = () => connection()?.type === "cellular";

/** Lets the page breathe: the analysis goes on after whatever is waiting to happen. */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));

/** Works out a song's DNA if nobody has, or only an older version of it (its key known, the connection and the file fit); quietly does nothing otherwise. */
export async function ensureDna(m: LiveMessage): Promise<void> {
	const a = m.attachment;
	const known = knownOf(m);
	// (one worked out by an older version is worked out again: the new one knows more)
	if (!a || busy || tried.has(a.id) || !known.songKey || (known.dna && known.dna.version >= DNA_VERSION) || savingData() || onMobileData()) return;
	if (a.size > MAX_BYTES || (a.meta.durationMs ?? 0) > maxMs() || document.visibilityState !== "visible") return;
	const OfflineCtx = window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
	if (!OfflineCtx) return;
	tried.add(a.id);
	busy = true;
	try {
		const res = await fetch(videoAddress(a), { credentials: "same-origin" });
		if (!res.ok) return;
		const bytes = await res.arrayBuffer();
		const decoded = await new OfflineCtx(1, 1, DECODE_RATE).decodeAudioData(bytes);
		// the loudest sample, as it is
		let peak = 0;
		for (let c = 0; c < decoded.numberOfChannels; c++) {
			const ch = decoded.getChannelData(c);
			for (let i = 0; i < ch.length; i++) {
				const v = Math.abs(ch[i]!);
				if (v > peak) peak = v;
			}
			await breathe();
		}
		// one channel at 11025 Hz, and the same through K-weighting (a shelf up top, the deep bass off)
		const out = new OfflineCtx(2, Math.ceil(decoded.duration * RATE), RATE);
		const src = out.createBufferSource();
		src.buffer = decoded;
		const mono = out.createGain();
		mono.channelCount = 1;
		mono.channelCountMode = "explicit";
		mono.channelInterpretation = "speakers";
		const shelf = out.createBiquadFilter();
		shelf.type = "highshelf";
		shelf.frequency.value = 1500;
		shelf.gain.value = 4;
		const highpass = out.createBiquadFilter();
		highpass.type = "highpass";
		highpass.frequency.value = 38;
		highpass.Q.value = 0.5;
		const merge = out.createChannelMerger(2);
		src.connect(mono);
		mono.connect(merge, 0, 0);
		mono.connect(shelf);
		shelf.connect(highpass);
		highpass.connect(merge, 0, 1);
		merge.connect(out.destination);
		src.start();
		const rendered = await out.startRendering();
		const dna = await analyze(rendered.getChannelData(0), rendered.getChannelData(1), RATE, peak, breathe);
		const saved = await musicApi.dna(a.id, dna);
		// (kept, or someone else's is: either way it is known now; theirs comes with the next load)
		if (saved.stored) learnDna(known.songKey, dna);
	} catch {
		/* a file this browser cannot decode, or offline: no DNA for now */
	} finally {
		busy = false;
	}
}
