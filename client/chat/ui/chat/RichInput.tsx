// The message box's text: shown as it will look (bold, italic, struck
// through, monospace, a spoiler) — never with marks in it. Its value is the
// message's text as shared/format.ts writes it (invisible marks around the
// styled parts); typing, deleting and selecting are the browser's own
// (contentEditable), and after each change the box is read back into that
// value. Offsets the composer works with (the caret, a selection, an "@…"
// being typed) are offsets in the plain text.
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, type KeyboardEvent, type ClipboardEvent } from "react";
import { formatRuns, plainLength, stripMarks, toFormatted, toggleFormatted, type FormatRun, type FormatStyle } from "../../../../shared/format.ts";

export interface RichInputHandle {
	el: HTMLDivElement | null;
	focus(): void;
	/** The selection, as offsets in the plain text (null: not in the box). */
	getRange(): { start: number; end: number } | null;
	setRange(start: number, end?: number): void;
	/** Puts the caret after the last character. */
	toEnd(): void;
	/** Makes the selection bold, italic… (or not any more, when it already is). */
	toggle(style: FormatStyle): void;
}

interface Props {
	value: string;
	onChange: (value: string) => void;
	/** the selection moved (or the box lost the focus: null) */
	onSelect?: (range: { start: number; end: number } | null) => void;
	onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
	/** pictures pasted into the box */
	onPasteFiles?: (files: File[]) => void;
	onFocus?: () => void;
	onBlur?: () => void;
	placeholder: string;
	className: string;
	dir: "rtl" | "ltr";
	maxLength: number;
	label: string;
	enterKeyHint?: "send" | "enter";
}

const EMPTY: FormatRun = { text: "", bold: false, italic: false, strike: false, spoiler: false, code: false };
type Styles = Omit<FormatRun, "text">;

/** The element each style is drawn with. */
const TAG: Record<FormatStyle, { tag: string; className?: string }> = {
	bold: { tag: "strong" },
	italic: { tag: "em" },
	strike: { tag: "s" },
	code: { tag: "code", className: "rich-code" },
	spoiler: { tag: "span", className: "rich-spoiler" },
};

/** The styles an element adds (by its tag, a class, or the inline style a browser may write). */
function stylesOf(el: HTMLElement, s: Styles): Styles {
	const out = { ...s };
	const tag = el.tagName;
	if (tag === "B" || tag === "STRONG") out.bold = true;
	if (tag === "I" || tag === "EM") out.italic = true;
	if (tag === "S" || tag === "STRIKE" || tag === "DEL") out.strike = true;
	if (tag === "CODE") out.code = true;
	if (el.classList.contains("rich-spoiler")) out.spoiler = true;
	const st = el.style;
	if (st) {
		if (st.fontWeight === "bold" || Number(st.fontWeight) >= 600) out.bold = true;
		if (st.fontStyle === "italic") out.italic = true;
		if (st.textDecoration.includes("line-through") || st.textDecorationLine?.includes("line-through")) out.strike = true;
	}
	return out;
}

const BLOCK = new Set(["DIV", "P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE"]);

/** What a part of the box holds, as runs (a line break inside a block is "\n"; a block starts a line). */
function readRuns(root: Node, { dropTrailingBreak }: { dropTrailingBreak: boolean }): FormatRun[] {
	const runs: FormatRun[] = [];
	let text = "";
	const push = (t: string, s: Styles) => {
		if (!t) return;
		text += t;
		const last = runs[runs.length - 1];
		if (last && (Object.keys(s) as (keyof Styles)[]).every((k) => last[k] === s[k])) last.text += t;
		else runs.push({ ...s, text: t });
	};
	const walk = (node: Node, s: Styles) => {
		if (node.nodeType === Node.TEXT_NODE) {
			push(stripMarks((node.nodeValue ?? "").replace(/ /g, " ")), s);
			return;
		}
		if (!(node instanceof HTMLElement) && !(node instanceof DocumentFragment)) return;
		if (node instanceof HTMLElement && node.tagName === "BR") {
			push("\n", s);
			return;
		}
		const block = node instanceof HTMLElement && BLOCK.has(node.tagName);
		if (block && text && !text.endsWith("\n")) push("\n", s);
		const inner = node instanceof HTMLElement ? stylesOf(node, s) : s;
		node.childNodes.forEach((c) => walk(c, inner));
	};
	walk(root, { ...EMPTY });
	// (the break a browser keeps at the very end so the caret can sit on an empty last line)
	if (dropTrailingBreak) {
		const last = runs[runs.length - 1];
		if (last && last.text.endsWith("\n")) {
			last.text = last.text.slice(0, -1);
			if (!last.text) runs.pop();
		}
	}
	return runs;
}

/** Draws a value into the box (text, line breaks, the elements of its styles). */
function draw(root: HTMLElement, value: string): void {
	root.replaceChildren();
	const runs = formatRuns(value);
	for (const r of runs) {
		let parent: HTMLElement | DocumentFragment = document.createDocumentFragment();
		const top = parent;
		for (const st of ["spoiler", "bold", "italic", "strike", "code"] as FormatStyle[]) {
			if (!r[st]) continue;
			const el = document.createElement(TAG[st].tag);
			if (TAG[st].className) el.className = TAG[st].className!;
			parent.appendChild(el);
			parent = el;
		}
		r.text.split("\n").forEach((line, i) => {
			if (i > 0) parent.appendChild(document.createElement("br"));
			if (line) parent.appendChild(document.createTextNode(line));
		});
		root.appendChild(top);
	}
	// an empty last line needs something for the caret to sit on
	if (value.endsWith("\n")) root.appendChild(document.createElement("br"));
}

/** The plain-text offset of a point in the box. */
function offsetOf(root: HTMLElement, node: Node, offset: number): number {
	const r = document.createRange();
	r.setStart(root, 0);
	try {
		r.setEnd(node, offset);
	} catch {
		return 0;
	}
	const runs = readRuns(r.cloneContents(), { dropTrailingBreak: false });
	return runs.reduce((n, x) => n + x.text.length, 0);
}

/** The point in the box at a plain-text offset (the box holds only text, line breaks and inline elements: draw). */
function pointAt(root: HTMLElement, at: number): { node: Node; offset: number } {
	let left = at;
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
	let n: Node | null = walker.nextNode();
	while (n) {
		if (n.nodeType === Node.TEXT_NODE) {
			const len = (n.nodeValue ?? "").length;
			if (left <= len) return { node: n, offset: left };
			left -= len;
		} else if ((n as HTMLElement).tagName === "BR") {
			if (left === 0) {
				const parent = n.parentNode!;
				return { node: parent, offset: Array.prototype.indexOf.call(parent.childNodes, n) };
			}
			left -= 1;
		}
		n = walker.nextNode();
	}
	return { node: root, offset: root.childNodes.length };
}

export const RichInput = forwardRef<RichInputHandle, Props>(function RichInput(props, ref) {
	const box = useRef<HTMLDivElement>(null);
	/** the value the box shows now (a new one from outside is drawn; one typed here is not) */
	const shown = useRef<string | null>(null);
	const latest = useRef(props);
	latest.current = props;

	const range = (): { start: number; end: number } | null => {
		const root = box.current;
		const sel = window.getSelection();
		if (!root || !sel || sel.rangeCount === 0) return null;
		const r = sel.getRangeAt(0);
		if (!root.contains(r.startContainer) || !root.contains(r.endContainer)) return null;
		const start = offsetOf(root, r.startContainer, r.startOffset);
		const end = r.collapsed ? start : offsetOf(root, r.endContainer, r.endOffset);
		return { start, end };
	};
	const place = (start: number, end = start) => {
		const root = box.current;
		const sel = window.getSelection();
		if (!root || !sel) return;
		const a = pointAt(root, start);
		const b = end === start ? a : pointAt(root, end);
		const r = document.createRange();
		r.setStart(a.node, a.offset);
		r.setEnd(b.node, b.offset);
		sel.removeAllRanges();
		sel.addRange(r);
	};

	/** Reads the box back into the value (after any change), keeping the caret where it was. */
	const commit = () => {
		const root = box.current;
		if (!root) return;
		const caret = range();
		// a browser may have put blocks in (Enter on a phone, a paste): the box is drawn again, flat
		const flat = !root.querySelector("div, p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, font, a, u, span:not(.rich-spoiler)");
		const value = toFormatted(readRuns(root, { dropTrailingBreak: true }));
		if (plainLength(value) > latest.current.maxLength) {
			// too long: back to what it was
			draw(root, shown.current ?? "");
			const len = plainLength(shown.current ?? "");
			place(Math.min(caret?.start ?? len, len));
			return;
		}
		if (!flat || !value) {
			draw(root, value);
			if (caret && document.activeElement === root) place(Math.min(caret.start, plainLength(value)), Math.min(caret.end, plainLength(value)));
		}
		shown.current = value;
		if (value !== latest.current.value) latest.current.onChange(value);
	};

	// a value from outside (a new chat's draft, an edit, a message sent, an emoji, a mention)
	useLayoutEffect(() => {
		const root = box.current;
		if (!root || props.value === shown.current) return;
		const focused = document.activeElement === root;
		const before = focused ? range() : null;
		draw(root, props.value);
		shown.current = props.value;
		if (focused) {
			const len = plainLength(props.value);
			place(Math.min(before?.start ?? len, len));
		}
	}, [props.value]);

	// the selection, as it moves
	useEffect(() => {
		const onChange = () => {
			const root = box.current;
			if (!root || document.activeElement !== root) return;
			latest.current.onSelect?.(range());
		};
		document.addEventListener("selectionchange", onChange);
		return () => document.removeEventListener("selectionchange", onChange);
	}, []);

	useImperativeHandle(
		ref,
		(): RichInputHandle => ({
			get el() {
				return box.current;
			},
			focus: () => box.current?.focus({ preventScroll: true }),
			getRange: range,
			setRange: (start, end = start) => {
				box.current?.focus({ preventScroll: true });
				place(start, end);
				latest.current.onSelect?.({ start, end });
			},
			toEnd: () => {
				const root = box.current;
				if (!root) return;
				root.focus({ preventScroll: true });
				place(plainLength(shown.current ?? ""));
			},
			toggle: (style) => {
				const root = box.current;
				const sel = window.getSelection();
				if (!root || !sel || sel.rangeCount === 0) return;
				const r = sel.getRangeAt(0);
				if (!root.contains(r.commonAncestorContainer)) return;
				if (r.collapsed) {
					// nothing selected: what is typed next is (or is not any more) bold, italic, struck through
					const command = { bold: "bold", italic: "italic", strike: "strikeThrough" }[style as "bold"];
					if (command) document.execCommand(command);
					return;
				}
				const at = range();
				if (!at) return;
				// (on the text, not the page's elements: the same style never doubled, nothing empty left)
				const before = toFormatted(readRuns(root, { dropTrailingBreak: true }));
				const value = toggleFormatted(before, at.start, at.end, style);
				if (value === before) return;
				draw(root, value);
				place(at.start, at.end);
				shown.current = value;
				latest.current.onChange(value);
				latest.current.onSelect?.(range());
			},
		}),
		[],
	);

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		props.onKeyDown?.(e);
		if (e.defaultPrevented) return;
		// a new line is a line break (not a new block)
		if (e.key === "Enter" && !e.nativeEvent.isComposing) {
			e.preventDefault();
			if (!document.execCommand("insertLineBreak")) document.execCommand("insertText", false, "\n");
		}
	};

	const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
		e.preventDefault();
		const files = [...e.clipboardData.files];
		if (files.length > 0) {
			props.onPasteFiles?.(files);
			return;
		}
		// only the text (never someone else's page's styles and elements)
		const text = stripMarks(e.clipboardData.getData("text/plain")).replace(/\r\n?/g, "\n");
		if (text) document.execCommand("insertText", false, text);
	};

	return (
		<div
			ref={box}
			className={`${props.className}${props.value ? "" : " empty"}`}
			contentEditable
			suppressContentEditableWarning
			role="textbox"
			aria-multiline="true"
			aria-label={props.label}
			aria-placeholder={props.placeholder}
			data-placeholder={props.placeholder}
			dir={props.dir}
			spellCheck
			enterKeyHint={props.enterKeyHint}
			onInput={commit}
			onKeyDown={onKeyDown}
			onPaste={onPaste}
			onDrop={(e) => {
				// a file dropped here is the chat's (its drop zone), text only as text
				if (e.dataTransfer.types.includes("Files")) return;
				e.preventDefault();
				const text = stripMarks(e.dataTransfer.getData("text/plain"));
				if (text) document.execCommand("insertText", false, text);
			}}
			onFocus={() => {
				props.onFocus?.();
				props.onSelect?.(range());
			}}
			onBlur={() => {
				props.onBlur?.();
				props.onSelect?.(null);
			}}
		/>
	);
});
