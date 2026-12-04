// The device that made a change over REST names its live connection
// (X-Socket-Id), so that connection is not told about the change again: it
// shows it already. Only one of the caller's own connections counts — a
// request naming someone else's would keep the event from that person's
// device.
import type { Request } from "express";
import { getSocketById } from "../realtime/registry.ts";

export function actingSocket(req: Request): string | null {
	const v = req.get("x-socket-id");
	if (typeof v !== "string" || !/^[\w-]{1,64}$/.test(v)) return null;
	return getSocketById(v)?.data?.userId === req.userId ? v : null;
}
