import type { ColorDna, DecodedImage, EvaluationResult } from "./types.js";

// Minimal crisp 5x7 uppercase/digits/symbols bitmap font (ASCII 32..95)
const FONT_5X7: Record<string, readonly string[]> = {
	" ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
	"!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
	"#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
	"%": ["11001", "11010", "00100", "00100", "01011", "10011", "00000"],
	"(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
	")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
	"+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
	",": ["00000", "00000", "00000", "00000", "00100", "00100", "01000"],
	"-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
	".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
	"/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
	":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
	">": ["10000", "01000", "00100", "00010", "00100", "01000", "10000"],
	"|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
	"0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
	"1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
	"2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
	"3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
	"4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
	"5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
	"6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
	"7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
	"8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
	"9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
	A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
	B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
	C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
	D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
	E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
	F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
	G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
	H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
	I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
	J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
	K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
	L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
	M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
	N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
	O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
	P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
	Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
	R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
	S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
	T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
	U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
	V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
	W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
	X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
	Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
	Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
	"*": ["00000", "00100", "10101", "01110", "10101", "00100", "00000"],
};

type Rgb = readonly [number, number, number];

class Canvas {
	readonly width: number;
	readonly height: number;
	readonly rgba: Uint8Array;

	constructor(width: number, height: number, bg: Rgb) {
		this.width = width;
		this.height = height;
		this.rgba = new Uint8Array(width * height * 4);
		this.fillRect(0, 0, width, height, bg);
	}

	setPixel(x: number, y: number, color: Rgb, alpha = 1): void {
		const ix = x | 0;
		const iy = y | 0;
		if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
		const idx = (iy * this.width + ix) * 4;
		if (alpha >= 0.999) {
			this.rgba[idx] = color[0];
			this.rgba[idx + 1] = color[1];
			this.rgba[idx + 2] = color[2];
			this.rgba[idx + 3] = 255;
		} else if (alpha > 0) {
			const inv = 1 - alpha;
			this.rgba[idx] = Math.round((this.rgba[idx] ?? 0) * inv + color[0] * alpha);
			this.rgba[idx + 1] = Math.round((this.rgba[idx + 1] ?? 0) * inv + color[1] * alpha);
			this.rgba[idx + 2] = Math.round((this.rgba[idx + 2] ?? 0) * inv + color[2] * alpha);
			this.rgba[idx + 3] = 255;
		}
	}

	fillRect(x: number, y: number, w: number, h: number, color: Rgb, alpha = 1): void {
		const x0 = Math.max(0, Math.floor(x));
		const y0 = Math.max(0, Math.floor(y));
		const x1 = Math.min(this.width, Math.floor(x + w));
		const y1 = Math.min(this.height, Math.floor(y + h));
		if (alpha >= 0.999) {
			for (let py = y0; py < y1; py++) {
				let idx = (py * this.width + x0) * 4;
				for (let px = x0; px < x1; px++) {
					this.rgba[idx] = color[0];
					this.rgba[idx + 1] = color[1];
					this.rgba[idx + 2] = color[2];
					this.rgba[idx + 3] = 255;
					idx += 4;
				}
			}
		} else {
			for (let py = y0; py < y1; py++) {
				for (let px = x0; px < x1; px++) {
					this.setPixel(px, py, color, alpha);
				}
			}
		}
	}

	strokeRect(x: number, y: number, w: number, h: number, color: Rgb, thickness = 1): void {
		this.fillRect(x, y, w, thickness, color);
		this.fillRect(x, y + h - thickness, w, thickness, color);
		this.fillRect(x, y, thickness, h, color);
		this.fillRect(x + w - thickness, y, thickness, h, color);
	}

	drawText(text: string, x: number, y: number, color: Rgb, scale = 2): void {
		const upper = text.toUpperCase();
		let cursorX = Math.floor(x);
		const startY = Math.floor(y);
		for (let i = 0; i < upper.length; i++) {
			const ch = upper[i] ?? " ";
			const glyph = FONT_5X7[ch] ?? FONT_5X7[" "]!;
			for (let gy = 0; gy < 7; gy++) {
				const row = glyph[gy] ?? "00000";
				for (let gx = 0; gx < 5; gx++) {
					if (row[gx] === "1") {
						this.fillRect(cursorX + gx * scale, startY + gy * scale, scale, scale, color);
					}
				}
			}
			cursorX += 6 * scale;
		}
	}

	blitFit(img: DecodedImage, boxX: number, boxY: number, boxW: number, boxH: number, bg: Rgb): void {
		this.fillRect(boxX, boxY, boxW, boxH, bg);
		if (img.width <= 0 || img.height <= 0) return;
		const scale = Math.min(boxW / img.width, boxH / img.height);
		const drawW = Math.max(1, Math.round(img.width * scale));
		const drawH = Math.max(1, Math.round(img.height * scale));
		const offX = boxX + Math.floor((boxW - drawW) / 2);
		const offY = boxY + Math.floor((boxH - drawH) / 2);

		for (let dy = 0; dy < drawH; dy++) {
			const syF = ((dy + 0.5) * img.height) / drawH - 0.5;
			const sy0 = Math.max(0, Math.min(img.height - 1, Math.floor(syF)));
			const sy1 = Math.max(0, Math.min(img.height - 1, sy0 + 1));
			const ty = Math.max(0, Math.min(1, syF - sy0));

			for (let dx = 0; dx < drawW; dx++) {
				const sxF = ((dx + 0.5) * img.width) / drawW - 0.5;
				const sx0 = Math.max(0, Math.min(img.width - 1, Math.floor(sxF)));
				const sx1 = Math.max(0, Math.min(img.width - 1, sx0 + 1));
				const tx = Math.max(0, Math.min(1, sxF - sx0));

				const i00 = (sy0 * img.width + sx0) * 4;
				const i10 = (sy0 * img.width + sx1) * 4;
				const i01 = (sy1 * img.width + sx0) * 4;
				const i11 = (sy1 * img.width + sx1) * 4;

				const w00 = (1 - tx) * (1 - ty);
				const w10 = tx * (1 - ty);
				const w01 = (1 - tx) * ty;
				const w11 = tx * ty;

				const r = Math.round(
					(img.rgba[i00] ?? 0) * w00 +
						(img.rgba[i10] ?? 0) * w10 +
						(img.rgba[i01] ?? 0) * w01 +
						(img.rgba[i11] ?? 0) * w11,
				);
				const g = Math.round(
					(img.rgba[i00 + 1] ?? 0) * w00 +
						(img.rgba[i10 + 1] ?? 0) * w10 +
						(img.rgba[i01 + 1] ?? 0) * w01 +
						(img.rgba[i11 + 1] ?? 0) * w11,
				);
				const b = Math.round(
					(img.rgba[i00 + 2] ?? 0) * w00 +
						(img.rgba[i10 + 2] ?? 0) * w10 +
						(img.rgba[i01 + 2] ?? 0) * w01 +
						(img.rgba[i11 + 2] ?? 0) * w11,
				);
				const a =
					((img.rgba[i00 + 3] ?? 255) * w00 +
						(img.rgba[i10 + 3] ?? 255) * w10 +
						(img.rgba[i01 + 3] ?? 255) * w01 +
						(img.rgba[i11 + 3] ?? 255) * w11) /
					255;

				this.setPixel(offX + dx, offY + dy, [r, g, b], a);
			}
		}
	}
}

function parseHex(hex: string): Rgb {
	const cleaned = hex.replace(/^#/, "");
	if (cleaned.length !== 6) return [128, 128, 128];
	const r = Number.parseInt(cleaned.slice(0, 2), 16);
	const g = Number.parseInt(cleaned.slice(2, 4), 16);
	const b = Number.parseInt(cleaned.slice(4, 6), 16);
	if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return [128, 128, 128];
	return [r, g, b];
}

function toneChipRgb(lMean: number, a: number, b: number): Rgb {
	// Approximate visual swatch of tone tint around neutral luminance
	const base = Math.max(35, Math.min(220, Math.round((lMean / 100) * 230)));
	const r = Math.max(0, Math.min(255, Math.round(base + a * 2.2 + b * 0.6)));
	const g = Math.max(0, Math.min(255, Math.round(base - a * 1.1 + b * 0.2)));
	const bl = Math.max(0, Math.min(255, Math.round(base - b * 2.2)));
	return [r, g, bl];
}

// Studio dark theme palette (avoiding generic AI slop: warm charcoal ink + subtle brass/slate accents)
const BG_PAGE: Rgb = [17, 19, 23];
const BG_CARD: Rgb = [25, 28, 34];
const BG_WELL: Rgb = [14, 16, 20];
const BORDER_SUBTLE: Rgb = [48, 54, 66];
const TEXT_PRIMARY: Rgb = [238, 240, 244];
const TEXT_MUTED: Rgb = [148, 157, 173];
const ACCENT_REF: Rgb = [214, 164, 92];
const ACCENT_ORIG: Rgb = [130, 145, 168];
const ACCENT_RES: Rgb = [94, 196, 168];

function drawHistogramSection(
	canvas: Canvas,
	dna: ColorDna,
	x: number,
	y: number,
	w: number,
	h: number,
): void {
	canvas.fillRect(x, y, w, h, BG_WELL);
	canvas.strokeRect(x, y, w, h, BORDER_SUBTLE, 1);

	const pad = 10;
	const innerW = w - pad * 2;
	const halfW = Math.floor((innerW - 14) / 2);

	// Left chart: L* luminance histogram
	canvas.drawText("L* DISTRIBUTION", x + pad, y + 8, TEXT_MUTED, 1);
	const lBins = dna.histogram_l;
	const lMax = Math.max(0.001, ...lBins);
	const chartY = y + 22;
	const chartH = h - 32;
	const barCount = Math.max(1, lBins.length);
	const barStep = halfW / barCount;
	const barW = Math.max(2, Math.floor(barStep) - 2);
	for (let i = 0; i < lBins.length; i++) {
		const v = lBins[i] ?? 0;
		const bh = Math.max(1, Math.round((v / lMax) * chartH));
		const bx = x + pad + Math.floor(i * barStep);
		const lum = Math.round(55 + (i / Math.max(1, barCount - 1)) * 185);
		canvas.fillRect(bx, chartY + chartH - bh, barW, bh, [lum, lum, Math.min(255, lum + 6)]);
	}

	// Right chart: a* (green-red) & b* (blue-yellow) balance + tone chips
	const rx = x + pad + halfW + 14;
	canvas.drawText("A* / B* TONES", rx, y + 8, TEXT_MUTED, 1);

	const drawAxisBar = (label: string, val: number, by: number, negCol: Rgb, posCol: Rgb) => {
		canvas.drawText(label, rx, by + 2, TEXT_MUTED, 1);
		const barX = rx + 20;
		const barWidth = halfW - 22;
		const barH = 10;
		canvas.fillRect(barX, by, barWidth, barH, [34, 38, 46]);
		const mid = barX + Math.floor(barWidth / 2);
		canvas.fillRect(mid, by - 1, 1, barH + 2, TEXT_MUTED);
		const norm = Math.max(-1, Math.min(1, val / 45));
		const fillLen = Math.round(Math.abs(norm) * (barWidth / 2));
		if (norm >= 0) {
			canvas.fillRect(mid, by + 1, fillLen, barH - 2, posCol);
		} else {
			canvas.fillRect(mid - fillLen, by + 1, fillLen, barH - 2, negCol);
		}
	};

	drawAxisBar("A*", dna.lab.mean[1], y + 24, [72, 178, 132], [218, 96, 96]);
	drawAxisBar("B*", dna.lab.mean[2], y + 40, [82, 146, 224], [228, 188, 76]);

	// Shadows / Midtones / Highlights tone chips
	const chipY = y + 58;
	const chipW = Math.floor((halfW - 8) / 3);
	const zones: readonly { label: string; l: number; a: number; b: number }[] = [
		{ label: "SHD", l: 24, a: dna.tones.shadows.a, b: dna.tones.shadows.b },
		{ label: "MID", l: 52, a: dna.tones.midtones.a, b: dna.tones.midtones.b },
		{ label: "HLT", l: 80, a: dna.tones.highlights.a, b: dna.tones.highlights.b },
	];
	for (let i = 0; i < zones.length; i++) {
		const z = zones[i]!;
		const cx = rx + i * (chipW + 4);
		canvas.fillRect(cx, chipY, chipW, 14, toneChipRgb(z.l, z.a, z.b));
		canvas.strokeRect(cx, chipY, chipW, 14, BORDER_SUBTLE, 1);
		canvas.drawText(z.label, cx + 4, chipY + 18, TEXT_MUTED, 1);
	}
}

export function renderComparisonImage(params: {
	referenceImage: DecodedImage;
	referenceDna: ColorDna;
	originalImage: DecodedImage;
	originalDna: ColorDna;
	resultImage: DecodedImage;
	resultDna: ColorDna;
	evaluation?: EvaluationResult;
}): DecodedImage {
	const width = 1380;
	const height = 740;
	const canvas = new Canvas(width, height, BG_PAGE);

	// Top editorial header
	canvas.fillRect(0, 0, width, 64, [22, 25, 31]);
	canvas.fillRect(0, 63, width, 1, BORDER_SUBTLE);
	canvas.drawText("COLORDNA  |  COLOR TRANSFER COMPARISON", 28, 22, TEXT_PRIMARY, 2);

	if (params.evaluation) {
		const ev = params.evaluation;
		const pct = (ev.improvement_ratio * 100).toFixed(1);
		const clipPct = (ev.clipped_ratio * 100).toFixed(1);
		const summary = `DIST ${ev.distance_before.toFixed(1)} > ${ev.distance_after.toFixed(1)} (${pct}%)  |  CLIP ${clipPct}%`;
		canvas.drawText(summary, width - summary.length * 12 - 28, 24, ACCENT_RES, 2);
	}

	const columns: readonly {
		title: string;
		accent: Rgb;
		img: DecodedImage;
		dna: ColorDna;
	}[] = [
		{
			title: "REFERENCE",
			accent: ACCENT_REF,
			img: params.referenceImage,
			dna: params.referenceDna,
		},
		{
			title: "ORIGINAL",
			accent: ACCENT_ORIG,
			img: params.originalImage,
			dna: params.originalDna,
		},
		{
			title: "RESULT",
			accent: ACCENT_RES,
			img: params.resultImage,
			dna: params.resultDna,
		},
	];

	const marginX = 24;
	const gap = 18;
	const colW = Math.floor((width - marginX * 2 - gap * 2) / 3);
	const colY = 82;
	const colH = height - colY - 24;

	for (let i = 0; i < columns.length; i++) {
		const col = columns[i]!;
		const cx = marginX + i * (colW + gap);

		// Card container
		canvas.fillRect(cx, colY, colW, colH, BG_CARD);
		canvas.strokeRect(cx, colY, colW, colH, BORDER_SUBTLE, 1);
		canvas.fillRect(cx, colY, colW, 4, col.accent);

		// Column header + stats
		canvas.drawText(col.title, cx + 16, colY + 18, col.accent, 2);
		const statLine = `B:${col.dna.brightness.toFixed(2)} S:${col.dna.saturation.toFixed(2)} C:${col.dna.contrast.toFixed(2)}`;
		canvas.drawText(statLine, cx + colW - statLine.length * 6 - 16, colY + 22, TEXT_MUTED, 1);

		// Image preview box
		const imgX = cx + 14;
		const imgY = colY + 46;
		const imgW = colW - 28;
		const imgH = 340;
		canvas.blitFit(col.img, imgX, imgY, imgW, imgH, BG_WELL);
		canvas.strokeRect(imgX, imgY, imgW, imgH, BORDER_SUBTLE, 1);

		// 5-color palette swatches + HEX labels
		const palY = imgY + imgH + 14;
		canvas.drawText("PALETTE", imgX, palY, TEXT_MUTED, 1);
		const swY = palY + 14;
		const swCount = Math.max(1, col.dna.palette.length);
		const swGap = 6;
		const swW = Math.floor((imgW - swGap * (swCount - 1)) / swCount);
		const swH = 44;
		for (let p = 0; p < col.dna.palette.length; p++) {
			const hex = col.dna.palette[p] ?? "#808080";
			const sx = imgX + p * (swW + swGap);
			canvas.fillRect(sx, swY, swW, swH, parseHex(hex));
			canvas.strokeRect(sx, swY, swW, swH, BORDER_SUBTLE, 1);
			canvas.drawText(hex, sx + 4, swY + swH + 6, TEXT_PRIMARY, 1);
		}

		// Color distribution histograms & tone chips
		const histY = swY + swH + 24;
		const histH = colY + colH - histY - 14;
		drawHistogramSection(canvas, col.dna, imgX, histY, imgW, histH);
	}

	return {
		width,
		height,
		rgba: canvas.rgba,
		hasAlpha: false,
		format: "png",
	};
}

export function renderPaletteCard(img: DecodedImage, dna: ColorDna): DecodedImage {
	const width = 960;
	const height = 560;
	const canvas = new Canvas(width, height, BG_PAGE);

	canvas.fillRect(0, 0, width, 56, [22, 25, 31]);
	canvas.fillRect(0, 55, width, 1, BORDER_SUBTLE);
	canvas.drawText("COLORDNA  |  COLOR PROFILE CARD", 24, 20, TEXT_PRIMARY, 2);
	const dimText = `${dna.width}X${dna.height}`;
	canvas.drawText(dimText, width - dimText.length * 12 - 24, 20, ACCENT_REF, 2);

	// Left: source photo preview
	const leftX = 24;
	const leftY = 76;
	const leftW = 440;
	const leftH = 330;
	canvas.fillRect(leftX, leftY, leftW, leftH, BG_CARD);
	canvas.blitFit(img, leftX + 8, leftY + 8, leftW - 16, leftH - 16, BG_WELL);
	canvas.strokeRect(leftX, leftY, leftW, leftH, BORDER_SUBTLE, 1);

	// Left bottom: histogram
	drawHistogramSection(canvas, dna, leftX, leftY + leftH + 14, leftW, height - (leftY + leftH + 14) - 22);

	// Right: palette swatches with ratios + metrics
	const rightX = leftX + leftW + 20;
	const rightW = width - rightX - 24;
	canvas.fillRect(rightX, leftY, rightW, height - leftY - 22, BG_CARD);
	canvas.strokeRect(rightX, leftY, rightW, height - leftY - 22, BORDER_SUBTLE, 1);

	canvas.drawText("DOMINANT PALETTE (K-MEANS LAB)", rightX + 18, leftY + 18, ACCENT_REF, 2);

	const entries = dna.palette_details.length > 0
		? dna.palette_details
		: dna.palette.map((hex) => ({ hex, ratio: 1 / Math.max(1, dna.palette.length), lab: [50, 0, 0] as [number, number, number] }));

	for (let i = 0; i < Math.min(5, entries.length); i++) {
		const entry = entries[i]!;
		const ry = leftY + 54 + i * 52;
		canvas.fillRect(rightX + 18, ry, 72, 38, parseHex(entry.hex));
		canvas.strokeRect(rightX + 18, ry, 72, 38, BORDER_SUBTLE, 1);
		canvas.drawText(entry.hex, rightX + 104, ry + 6, TEXT_PRIMARY, 2);
		const pct = `${(entry.ratio * 100).toFixed(1)}%`;
		canvas.drawText(pct, rightX + rightW - pct.length * 12 - 18, ry + 6, TEXT_MUTED, 2);
		// Ratio bar
		const barX = rightX + 104;
		const barW = rightW - 122;
		canvas.fillRect(barX, ry + 26, barW, 8, BG_WELL);
		canvas.fillRect(barX, ry + 26, Math.max(4, Math.round(barW * entry.ratio)), 8, parseHex(entry.hex));
	}

	// Metrics bars
	const metY = leftY + 328;
	canvas.drawText("COLOR METRICS", rightX + 18, metY, TEXT_MUTED, 2);
	const metrics: readonly { label: string; value: number; col: Rgb }[] = [
		{ label: "BRIGHTNESS", value: dna.brightness, col: [230, 210, 140] },
		{ label: "SATURATION", value: dna.saturation, col: [216, 122, 114] },
		{ label: "CONTRAST", value: dna.contrast, col: [110, 186, 214] },
	];
	for (let i = 0; i < metrics.length; i++) {
		const m = metrics[i]!;
		const my = metY + 30 + i * 32;
		canvas.drawText(m.label, rightX + 18, my + 2, TEXT_PRIMARY, 1);
		const valText = m.value.toFixed(2);
		canvas.drawText(valText, rightX + rightW - valText.length * 6 - 18, my + 2, TEXT_MUTED, 1);
		const bx = rightX + 100;
		const bw = rightW - 150;
		canvas.fillRect(bx, my, bw, 10, BG_WELL);
		canvas.fillRect(bx, my, Math.max(2, Math.round(bw * Math.max(0, Math.min(1, m.value)))), 10, m.col);
	}

	return {
		width,
		height,
		rgba: canvas.rgba,
		hasAlpha: false,
		format: "png",
	};
}
