// One sound at a time: a song, a voice message or a video. Whatever starts
// playing claims the speaker, and whatever had it is paused (as on a phone:
// a voice message pauses the music, a song pauses the voice message).

let current: (() => void) | null = null;

/** Starts holding the speaker (`pause` stops this one when another starts). */
export function claimSound(pause: () => void): void {
	const before = current;
	current = pause;
	if (before && before !== pause) before();
}

/** No longer holding it (stopped, or gone). */
export function releaseSound(pause: () => void): void {
	if (current === pause) current = null;
}
