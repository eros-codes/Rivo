// The sticker picker: pack tabs along the bottom, the chosen pack's stickers
// in a grid. The first tab, "Mine", is the user's own stickers (made from
// their pictures) with a button to add one. The catalog is small and loaded
// once; each sticker's image is a shared or private asset the browser caches.
import { useEffect, useRef, useState } from "react";
import type { StickerCatalog, StickerRef } from "../../../shared/api/types";
import { Icons } from "../../../shared/ui/icons";
import { stickersApi } from "../../../shared/api/endpoints";
import { showToast } from "../../services/feedback";
import { errorText } from "../../../shared/api/http";
import { loadStickers, myStickerUrl, stickerUrl } from "../../services/stickers";

export function StickerPicker({ onPick, onPickCustom }: { onPick: (ref: StickerRef) => void; onPickCustom: (id: number) => void }) {
	const [catalog, setCatalog] = useState<StickerCatalog | null>(null);
	const [failed, setFailed] = useState(false);
	const [mine, setMine] = useState<number[] | null>(null);
	const [active, setActive] = useState(0); // 0 = Mine, then shipped packs
	const [adding, setAdding] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);

	useEffect(() => {
		let alive = true;
		loadStickers()
			.then((c) => alive && setCatalog(c))
			.catch(() => alive && setFailed(true));
		stickersApi
			.mine()
			.then((r) => alive && setMine(r.stickers.map((s) => s.id)))
			.catch(() => alive && setMine([]));
		return () => {
			alive = false;
		};
	}, []);

	const addSticker = async (file: File) => {
		setAdding(true);
		try {
			const form = new FormData();
			form.append("sticker", file);
			const { id } = await stickersApi.addMine(form);
			setMine((list) => [id, ...(list ?? [])]);
		} catch (e) {
			showToast(errorText(e, "Couldn't add that sticker."), { icon: "error" });
		} finally {
			setAdding(false);
		}
	};

	const removeSticker = async (id: number) => {
		const before = mine;
		setMine((list) => (list ?? []).filter((x) => x !== id));
		try {
			await stickersApi.removeMine(id);
		} catch (e) {
			setMine(before);
			showToast(errorText(e, "Couldn't remove that sticker."), { icon: "error" });
		}
	};

	if (failed) return <div className="sticker-picker sticker-picker-failed">Couldn&apos;t load stickers.</div>;
	if (!catalog) return <div className="sticker-picker sticker-picker-loading" aria-busy="true" />;

	const packs = catalog.packs;
	const onMine = active === 0;
	const pack = onMine ? null : packs[Math.min(active - 1, packs.length - 1)];

	return (
		<div className="sticker-picker" role="dialog" aria-label="Stickers">
			<input
				ref={fileInput}
				type="file"
				accept="image/png,image/webp,image/jpeg,.png,.webp,.jpg,.jpeg"
				hidden
				onChange={(e) => {
					const f = e.currentTarget.files?.[0];
					e.currentTarget.value = "";
					if (f) void addSticker(f);
				}}
			/>
			{onMine ? (
				<div className="sticker-grid" role="list">
					<button type="button" className="sticker-cell sticker-add" aria-label="Add a sticker" disabled={adding} onClick={() => fileInput.current?.click()}>
						{adding ? <Icons.Spinner className="sticker-adding" /> : <Icons.Plus />}
					</button>
					{(mine ?? []).map((id) => (
						<div key={id} className="sticker-cell sticker-own" role="listitem">
							<button type="button" className="sticker-own-send" aria-label="Send sticker" onClick={() => onPickCustom(id)}>
								<img className="sticker-thumb" src={myStickerUrl(id)} alt="" loading="lazy" draggable={false} />
							</button>
							<button type="button" className="sticker-remove" aria-label="Remove sticker" onClick={() => void removeSticker(id)}>
								<Icons.Close />
							</button>
						</div>
					))}
					{mine !== null && mine.length === 0 && !adding && <p className="sticker-empty">Add a picture to make your first sticker.</p>}
				</div>
			) : (
				<div className="sticker-grid" role="list">
					{pack!.stickers.map((s) => {
						const ref = { pack: pack!.id, id: s.id };
						return (
							<button key={s.id} type="button" role="listitem" className="sticker-cell" aria-label={`Send ${s.emoji} sticker`} onClick={() => onPick(ref)}>
								<img className="sticker-thumb" src={stickerUrl(ref)} alt={s.emoji} loading="lazy" draggable={false} />
							</button>
						);
					})}
				</div>
			)}
			<div className="sticker-tabs" role="tablist" aria-label="Sticker packs">
				<button type="button" role="tab" aria-selected={onMine} className={`sticker-tab${onMine ? " active" : ""}`} title="My stickers" onClick={() => setActive(0)}>
					<Icons.Sticker />
				</button>
				{packs.map((p, i) => (
					<button
						key={p.id}
						type="button"
						role="tab"
						aria-selected={active === i + 1}
						className={`sticker-tab${active === i + 1 ? " active" : ""}`}
						title={p.title}
						onClick={() => setActive(i + 1)}
					>
						<img className="sticker-tab-icon" src={stickerUrl({ pack: p.id, id: p.cover })} alt={p.title} draggable={false} />
					</button>
				))}
			</div>
		</div>
	);
}
