// A song's title, artist, album and cover, read from the file itself on the
// device: ID3v2 tags (MP3) and iTunes-style atoms (M4A / MP4). Anything that
// cannot be read is simply left out (the file name stands in for the title).

export interface SongTags {
	title?: string;
	artist?: string;
	album?: string;
	/** the embedded picture, as found */
	cover?: Blob;
}

const MAX_TAG_BYTES = 8 * 1024 * 1024;

async function bytes(blob: Blob, from: number, to: number): Promise<Uint8Array> {
	return new Uint8Array(await blob.slice(from, to).arrayBuffer());
}

const clean = (s: string | undefined) => {
	// eslint-disable-next-line no-control-regex
	const t = (s ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
	return t ? t.slice(0, 200) : undefined;
};

function decodeText(enc: number, b: Uint8Array): string {
	try {
		if (enc === 1) return new TextDecoder("utf-16").decode(b);
		if (enc === 2) return new TextDecoder("utf-16be").decode(b);
		if (enc === 3) return new TextDecoder("utf-8").decode(b);
		return new TextDecoder("latin1").decode(b);
	} catch {
		return "";
	}
}

/** Where a text in `enc` ends (its terminator: one zero byte, or two for UTF-16). */
function textEnd(enc: number, b: Uint8Array, from: number): number {
	if (enc === 1 || enc === 2) {
		for (let i = from; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i;
		return b.length;
	}
	const i = b.indexOf(0, from);
	return i < 0 ? b.length : i;
}

const syncsafe = (b: Uint8Array, at: number) => ((b[at]! & 0x7f) << 21) | ((b[at + 1]! & 0x7f) << 14) | ((b[at + 2]! & 0x7f) << 7) | (b[at + 3]! & 0x7f);

async function readId3(file: Blob): Promise<SongTags | null> {
	const head = await bytes(file, 0, 10);
	if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return null; // "ID3"
	const version = head[3]!;
	if (version < 3 || version > 4) return null;
	const size = Math.min(syncsafe(head, 6), MAX_TAG_BYTES);
	const b = await bytes(file, 10, 10 + size);
	const tags: SongTags = {};
	let at = 0;
	// an extended header is skipped
	if (head[5]! & 0x40) at += version === 4 ? syncsafe(b, 0) : ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) + 4;
	while (at + 10 <= b.length) {
		const id = String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
		if (!/^[A-Z0-9]{4}$/.test(id)) break;
		const len = version === 4 ? syncsafe(b, at + 4) : ((b[at + 4]! << 24) | (b[at + 5]! << 16) | (b[at + 6]! << 8) | b[at + 7]!) >>> 0;
		const body = b.subarray(at + 10, Math.min(b.length, at + 10 + len));
		at += 10 + len;
		if (body.length === 0) continue;
		const enc = body[0]!;
		if (id === "TIT2" || id === "TPE1" || id === "TALB") {
			const value = clean(decodeText(enc, body.subarray(1)));
			if (id === "TIT2") tags.title = value;
			else if (id === "TPE1") tags.artist = value;
			else tags.album = value;
		} else if (id === "APIC" && !tags.cover) {
			// encoding, MIME type\0, picture type, description\0, picture
			const mimeEnd = body.indexOf(0, 1);
			if (mimeEnd < 0) continue;
			const mime = new TextDecoder("latin1").decode(body.subarray(1, mimeEnd)).toLowerCase();
			const descEnd = textEnd(enc, body, mimeEnd + 2);
			const pic = body.subarray(descEnd + (enc === 1 || enc === 2 ? 2 : 1));
			if (pic.length > 0) tags.cover = new Blob([pic.slice()], { type: mime.includes("png") ? "image/png" : "image/jpeg" });
		}
	}
	return tags;
}

/** The atoms of an MP4 file between `from` and `to`: [type, start of its body, end]. */
async function atoms(file: Blob, from: number, to: number): Promise<[string, number, number][]> {
	const out: [string, number, number][] = [];
	let at = from;
	while (at + 8 <= to && out.length < 500) {
		const h = await bytes(file, at, at + 16);
		let size = ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
		const type = String.fromCharCode(h[4]!, h[5]!, h[6]!, h[7]!);
		let body = at + 8;
		if (size === 1) {
			size = Number((BigInt(h[8]!) << 56n) | (BigInt(h[9]!) << 48n) | (BigInt(h[10]!) << 40n) | (BigInt(h[11]!) << 32n) | BigInt(((h[12]! << 24) | (h[13]! << 16) | (h[14]! << 8) | h[15]!) >>> 0));
			body = at + 16;
		} else if (size === 0) size = to - at;
		if (size < 8) break;
		out.push([type, body, Math.min(to, at + size)]);
		at += size;
	}
	return out;
}

async function readMp4(file: Blob): Promise<SongTags | null> {
	const top = await atoms(file, 0, file.size);
	if (!top.some(([t]) => t === "ftyp")) return null;
	const moov = top.find(([t]) => t === "moov");
	if (!moov) return null;
	const udta = (await atoms(file, moov[1], moov[2])).find(([t]) => t === "udta");
	if (!udta) return null;
	const meta = (await atoms(file, udta[1], udta[2])).find(([t]) => t === "meta");
	if (!meta) return null;
	// (meta has 4 bytes of version and flags before its atoms)
	const ilst = (await atoms(file, meta[1] + 4, meta[2])).find(([t]) => t === "ilst");
	if (!ilst) return null;
	const tags: SongTags = {};
	for (const [type, start, end] of await atoms(file, ilst[1], ilst[2])) {
		if (end - start > MAX_TAG_BYTES) continue;
		const data = (await atoms(file, start, end)).find(([t]) => t === "data");
		if (!data) continue;
		// data: 4 bytes type, 4 bytes locale, then the value
		const value = await bytes(file, data[1] + 8, data[2]);
		const kind = (await bytes(file, data[1], data[1] + 4))[3]!;
		if (type === "©nam") tags.title = clean(new TextDecoder().decode(value));
		else if (type === "©ART" || (type === "aART" && !tags.artist)) tags.artist = clean(new TextDecoder().decode(value));
		else if (type === "©alb") tags.album = clean(new TextDecoder().decode(value));
		else if (type === "covr" && !tags.cover) tags.cover = new Blob([value.slice()], { type: kind === 14 ? "image/png" : "image/jpeg" });
	}
	return tags;
}

/** A song's tags, or {} when none can be read. */
export async function readSongTags(file: Blob): Promise<SongTags> {
	try {
		return (await readId3(file)) ?? (await readMp4(file)) ?? {};
	} catch {
		return {};
	}
}
