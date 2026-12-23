// Opening the microphone and the camera. The browser may be slow to let go
// of one that was just closed (a recording dropped, the next begun at once):
// it then says the device is taken, or, now and then, never answers at all.
// Both get a second try, and a call that never answers ends as an error.

/** A device answers within this, once the person has allowed it. */
export const ANSWER_MS = 5000;
/** Before the second try. */
const AGAIN_MS = 400;

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** Whether all that is asked for is allowed already: no question is on the screen, so no answer is a fault. */
async function allowed(wanted: MediaStreamConstraints): Promise<boolean> {
	const names = [...(wanted.audio ? ["microphone"] : []), ...(wanted.video ? ["camera"] : [])];
	try {
		const all = await Promise.all(names.map((name) => navigator.permissions.query({ name: name as PermissionName })));
		return all.every((p) => p.state === "granted");
	} catch {
		// (a browser that does not say: it is waited for)
		return false;
	}
}

async function once(wanted: MediaStreamConstraints, limited: boolean): Promise<MediaStream> {
	const asked = navigator.mediaDevices.getUserMedia(wanted);
	if (!limited) return asked;
	let late = false;
	return Promise.race([
		asked.then((stream) => {
			// (given up on: it is not left on)
			if (late) for (const t of stream.getTracks()) t.stop();
			return stream;
		}),
		wait(ANSWER_MS).then(() => {
			late = true;
			throw new DOMException("The device did not answer.", "NotReadableError");
		}),
	]);
}

/** getUserMedia, tried again once when the device is busy or does not answer. */
export async function openDevices(wanted: MediaStreamConstraints): Promise<MediaStream> {
	const limited = await allowed(wanted);
	try {
		return await once(wanted, limited);
	} catch (e) {
		const name = (e as Error)?.name;
		if (name !== "NotReadableError" && name !== "AbortError") throw e;
		await wait(AGAIN_MS);
		return once(wanted, limited);
	}
}
