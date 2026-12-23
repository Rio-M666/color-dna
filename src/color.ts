import { resizeBilinear } from "./image-io.js";
import type {
	ColorDna, DecodedImage, EvaluationResult, PaletteEntry, ToneTendency,
	TransferOptions, TransferResultData, TransferSettings,
} from "./types.js";

type Lab = [number, number, number];
type Rgb = { r: number; g: number; b: number; clipped: boolean };
const TONES = ["shadows", "midtones", "highlights"] as const;

function clamp(x: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, x));
}

function linearize(byte: number): number {
	const v = byte / 255;
	return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

const LINEAR = Float64Array.from({ length: 256 }, (_, i) => linearize(i));
// 線形値を区間の下端で引き、丸め境界を 1 回比較して 8 bit に戻す。
const HALF_STEPS = Float64Array.from({ length: 256 }, (_, i) => linearize(i + 0.5));
const SRGB = new Uint8Array(4097);
for (let i = 0, byte = 0; i < SRGB.length; i++) {
	while (i / 4096 >= HALF_STEPS[byte]!) byte++;
	SRGB[i] = byte;
}

function srgb(v: number): number {
	if (v <= 0) return 0;
	if (v >= 1) return 255;
	const byte = SRGB[(v * 4096) | 0]!;
	return v >= HALF_STEPS[byte]! ? byte + 1 : byte;
}

function labF(t: number): number {
	return t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29;
}

function inverseF(t: number): number {
	return t > 6 / 29 ? t * t * t : (t - 4 / 29) * (108 / 841);
}

export function rgbToLab(r: number, g: number, b: number): Lab {
	// 通常画像は整数、LUT の格子点は小数のまま扱う。
	const R = LINEAR[r] ?? linearize(r), G = LINEAR[g] ?? linearize(g), B = LINEAR[b] ?? linearize(b);
	const x = labF((0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047);
	const y = labF(0.2126729 * R + 0.7151521 * G + 0.072175 * B);
	const z = labF((0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883);
	return [clamp(116 * y - 16, 0, 100), 500 * (x - y), 200 * (y - z)];
}

export function labToRgb(L: number, a: number, b: number): Rgb {
	const fy = (L + 16) / 116;
	const x = inverseF(fy + a / 500), y = inverseF(fy), z = inverseF(fy - b / 200);
	// D65 白色点の係数を含む逆行列。境界の浮動小数点誤差だけを許容する。
	const R = 3.079955249603537 * x - 1.5371391384715574 * y - 0.5428161111319798 * z;
	const G = -0.92125879841427 * x + 1.8760112807842577 * y + 0.045247517630012286 * z;
	const B = 0.052887419827278306 * x - 0.2040258925431786 * y + 1.1511384727159004 * z;
	const clipped = Math.min(R, G, B) < -1e-12 || Math.max(R, G, B) > 1 + 1e-12;
	return { r: srgb(R), g: srgb(G), b: srgb(B), clipped };
}

function hexColor(lab: Lab): string {
	const { r, g, b } = labToRgb(...lab);
	return "#" + ((r << 16) | (g << 8) | b).toString(16).padStart(6, "0").toUpperCase();
}

function squaredDistance(samples: Float64Array, i: number, center: Lab): number {
	const l = samples[i]! - center[0], a = samples[i + 1]! - center[1], b = samples[i + 2]! - center[2];
	return l * l + a * a + b * b;
}

function paletteFrom(samples: Float64Array, k: number): PaletteEntry[] {
	const n = samples.length / 3;
	let seed = 0x43444e41;
	function random() {
		seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
		return seed / 4294967296;
	}

	// k-means++。全サンプルの最近傍距離が 0 なら、異なる色はすべて選択済み。
	const centers: Lab[] = [];
	const distances = new Float64Array(n).fill(Infinity);
	let index = Math.floor(random() * n);
	while (centers.length < k) {
		const i = index * 3;
		const center: Lab = [samples[i]!, samples[i + 1]!, samples[i + 2]!];
		centers.push(center);
		if (centers.length === k) break;
		let total = 0;
		for (let p = 0; p < n; p++) {
			const d = Math.min(distances[p]!, squaredDistance(samples, p * 3, center));
			distances[p] = d;
			total += d;
		}
		if (!total) break;
		let target = random() * total;
		for (let p = 0; p < n; p++) {
			target -= distances[p]!;
			if (target < 0) {
				index = p;
				break;
			}
		}
	}

	const assignments = new Uint8Array(n).fill(255);
	const counts = new Uint32Array(centers.length);
	for (let iter = 0; iter < 15; iter++) {
		let changed = false;
		const sums = centers.map((): Lab => [0, 0, 0]);
		counts.fill(0);
		for (let p = 0; p < n; p++) {
			const i = p * 3;
			let closest = 0, best = Infinity;
			for (let j = 0; j < centers.length; j++) {
				const d = squaredDistance(samples, i, centers[j]!);
				if (d < best) {
					best = d;
					closest = j;
				}
			}
			if (assignments[p] !== closest) changed = true;
			assignments[p] = closest;
			counts[closest]!++;
			const sum = sums[closest]!;
			sum[0] += samples[i]!;
			sum[1] += samples[i + 1]!;
			sum[2] += samples[i + 2]!;
		}
		if (!changed) break;
		for (let j = 0; j < centers.length; j++) {
			const count = counts[j]!;
			const sum = sums[j]!;
			if (count) centers[j] = [sum[0] / count, sum[1] / count, sum[2] / count];
		}
	}
	counts.fill(0);
	for (let p = 0; p < n; p++) {
		const i = p * 3;
		let closest = 0, best = Infinity;
		for (let j = 0; j < centers.length; j++) {
			const d = squaredDistance(samples, i, centers[j]!);
			if (d < best) {
				best = d;
				closest = j;
			}
		}
		counts[closest]!++;
	}
	return centers.map((lab, i) => ({ hex: hexColor(lab), ratio: counts[i]! / n, lab }))
		.filter(entry => entry.ratio > 0)
		.sort((a, b) => b.ratio - a.ratio);
}

function normalized(value: number): number {
	return Math.round(clamp(value, 0, 1) * 10000) / 10000;
}

export function extractColorDna(
	img: DecodedImage, sourceImagePath: string, paletteSize = 5, analysisMaxSize = 256,
): ColorDna {
	const { rgba } = resizeBilinear(img, analysisMaxSize);
	if (!rgba.length) throw new Error("Cannot analyze an empty image");
	let useAll = true;
	for (let i = 3; i < rgba.length; i += 4) {
		if (rgba[i]! >= 128) {
			useAll = false;
			break;
		}
	}
	const samples = new Float64Array(rgba.length / 4 * 3);
	const mean: Lab = [0, 0, 0], m2: Lab = [0, 0, 0];
	const tones = TONES.map(() => ({ a: 0, b: 0, l: 0, count: 0 }));
	const [histL, histA, histB] = [new Array<number>(16).fill(0),
		new Array<number>(16).fill(0), new Array<number>(16).fill(0)] as const;
	let count = 0, chroma = 0;
	for (let i = 0; i < rgba.length; i += 4) {
		if (!useAll && rgba[i + 3]! < 128) continue;
		const lab = rgbToLab(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!);
		const [L, a, b] = lab;
		count++;
		// Welford 法で単色の分散を正確に 0 に保つ。
		for (let c = 0; c < 3; c++) {
			const value = lab[c]!;
			samples[(count - 1) * 3 + c] = value;
			const delta = value - mean[c]!;
			mean[c]! += delta / count;
			m2[c]! += delta * (value - mean[c]!);
		}
		chroma += Math.sqrt(a * a + b * b);
		const tone = tones[L < 33 ? 0 : L < 66 ? 1 : 2]!;
		tone.count++;
		tone.l += L;
		tone.a += a;
		tone.b += b;
		histL[Math.min(15, Math.floor(L * 16 / 100))]!++;
		histA[clamp(Math.floor((a + 80) / 10), 0, 15)]!++;
		histB[clamp(Math.floor((b + 80) / 10), 0, 15)]!++;
	}
	const std: Lab = [Math.sqrt(m2[0] / count), Math.sqrt(m2[1] / count), Math.sqrt(m2[2] / count)];
	function toneAt(index: number): ToneTendency {
		const t = tones[index]!;
		return t.count ? { a: t.a / t.count, b: t.b / t.count, l_mean: t.l / t.count, ratio: t.count / count }
			: { a: mean[1], b: mean[2], l_mean: mean[0], ratio: 0 };
	}
	const palette = paletteFrom(samples.subarray(0, count * 3), clamp(Math.trunc(paletteSize), 1, 10));
	const ratio = (v: number) => v / count;
	return {
		version: "1.0", source_image: sourceImagePath, width: img.width, height: img.height,
		brightness: normalized(mean[0] / 100), saturation: normalized(chroma / count / 100),
		contrast: normalized(std[0] / 50), lab: { mean, std },
		tones: { shadows: toneAt(0), midtones: toneAt(1), highlights: toneAt(2) },
		palette: palette.map(entry => entry.hex), palette_details: palette,
		histogram_l: histL.map(ratio), histogram_ab: { a_bins: histA.map(ratio), b_bins: histB.map(ratio) },
	};
}

function safeScale(sigmaR: number, sigmaT: number): number {
	if (sigmaT < 1e-4) return 1;
	const damp = Math.min(1, sigmaT / 4);
	return clamp(1 + (sigmaR / sigmaT - 1) * damp, 0.25, 2.5);
}

function isIdentity(o: TransferOptions): boolean {
	return o.strength === 0 && o.saturation === 1 && o.contrast === 1 && o.temperature === 0;
}

// 画像・LUT 共通の定数はピクセルループの外で計算する。
function prepareTransform(source: ColorDna, ref: ColorDna, options: TransferOptions) {
	const { mean, std } = source.lab;
	const alphaL = options.strength * options.luminance_strength;
	const alphaC = options.strength * options.chroma_strength;
	const toneStrength = options.strength * options.tone_strength;
	const scales = std.map((sigma, i) =>
		1 + (i === 0 ? alphaL : alphaC) * (safeScale(ref.lab.std[i]!, sigma) - 1));
	const outputMean = mean.map((v, i) =>
		v + (i === 0 ? alphaL : alphaC) * (ref.lab.mean[i]! - v));
	const shifts = TONES.map(name => {
		const s = source.tones[name], r = ref.tones[name];
		return {
			a: ((r.a - ref.lab.mean[1]) - (s.a - mean[1])) * toneStrength,
			b: ((r.b - ref.lab.mean[2]) - (s.b - mean[2])) * toneStrength,
		};
	});
	return { mean, outputMean, scales, shifts, options, identity: isIdentity(options) };
}

function smoothstep(t: number): number {
	t = clamp(t, 0, 1);
	return t * t * (3 - 2 * t);
}

function transformRgbPixel(r: number, g: number, blue: number, transform: ReturnType<typeof prepareTransform>): Rgb {
	if (transform.identity) return { r, g, b: blue, clipped: false };
	const { mean, outputMean, scales, shifts, options } = transform;
	const [L0, a0, b0] = rgbToLab(r, g, blue);
	let L = outputMean[0]! + (L0 - mean[0]) * scales[0]!;
	let a = outputMean[1]! + (a0 - mean[1]) * scales[1]!;
	let b = outputMean[2]! + (b0 - mean[2]) * scales[2]!;

	// 隣接する階調の中心間で重みを滑らかに補間する。
	const shadows = 1 - smoothstep((L - 16.5) / 33);
	const highlights = smoothstep((L - 49.5) / 33.5);
	const midtones = 1 - shadows - highlights;
	a += shifts[0]!.a * shadows + shifts[1]!.a * midtones + shifts[2]!.a * highlights;
	b += shifts[0]!.b * shadows + shifts[1]!.b * midtones + shifts[2]!.b * highlights;
	L = outputMean[0]! + (L - outputMean[0]!) * options.contrast;
	a = a * options.saturation + options.temperature * 4;
	b = b * options.saturation + options.temperature * 18;

	if (options.preserve_skin && options.skin_protection > 0 && a0 > 2 && b0 > 3) {
		const dl = (L0 - 60) / 24, da = (a0 - 14) / 9, db = (b0 - 18) / 12;
		const protect = Math.exp(-0.5 * (dl * dl + da * da + db * db)) * options.skin_protection;
		L += (L0 - L) * protect;
		a += (a0 - a) * protect;
		b += (b0 - b) * protect;
	}
	return labToRgb(L, a, b);
}

export function transferColorPixels(
	sourceImg: DecodedImage, refDna: ColorDna, options: TransferOptions, sourcePath = "",
): TransferResultData {
	const source_dna = extractColorDna(sourceImg, sourcePath, 5, 256);
	const rgba = sourceImg.rgba.slice();
	const image = { ...sourceImg, rgba };
	if (isIdentity(options)) return { image, clipped_ratio: 0, source_dna };
	const transform = prepareTransform(source_dna, refDna, options);
	let clipped = 0;
	for (let i = 0; i < rgba.length; i += 4) {
		const rgb = transformRgbPixel(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!, transform);
		rgba[i] = rgb.r;
		rgba[i + 1] = rgb.g;
		rgba[i + 2] = rgb.b;
		if (rgb.clipped) clipped++;
	}
	return { image, clipped_ratio: clipped / (rgba.length / 4), source_dna };
}

function distance(x: ColorDna, y: ColorDna): number {
	// 平均の重みは 1、標準偏差は 1/2、階調別の色差は各 1/3。
	let sum = 0;
	for (let i = 0; i < 3; i++) {
		const dm = x.lab.mean[i]! - y.lab.mean[i]!;
		const ds = x.lab.std[i]! - y.lab.std[i]!;
		sum += dm * dm + 0.5 * ds * ds;
	}
	for (const name of TONES) {
		const a = x.tones[name].a - y.tones[name].a;
		const b = x.tones[name].b - y.tones[name].b;
		sum += (a * a + b * b) / 3;
	}
	return Math.sqrt(sum);
}

function clippedRatio({ rgba }: DecodedImage): number {
	let count = 0;
	for (let i = 0; i < rgba.length; i += 4) {
		const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
		if (r === 0 || r === 255 || g === 0 || g === 255 || b === 0 || b === 255) count++;
	}
	return count / (rgba.length / 4);
}

export function evaluateTransfer(
	originalImg: DecodedImage, referenceImgOrDna: DecodedImage | ColorDna, resultImg: DecodedImage,
): EvaluationResult {
	const original = extractColorDna(originalImg, "");
	const reference = "rgba" in referenceImgOrDna ? extractColorDna(referenceImgOrDna, "") : referenceImgOrDna;
	const result = extractColorDna(resultImg, "");
	const distance_before = distance(original, reference), distance_after = distance(result, reference);
	const improvement_ratio = distance_before > 1e-6 ? (distance_before - distance_after) / distance_before : 0;
	const dimensions_preserved = originalImg.width === resultImg.width && originalImg.height === resultImg.height;
	const clipped_ratio = clippedRatio(resultImg);
	const clipped_increase = Math.max(0, clipped_ratio - clippedRatio(originalImg));
	const warnings: string[] = [], recommended_adjustments: string[] = [];
	if (!dimensions_preserved) {
		warnings.push("出力画像の寸法が元画像と異なります。");
		recommended_adjustments.push("元画像の幅と高さを維持して再出力してください。");
	}
	if (clipped_increase > 0.02) {
		warnings.push("RGB のいずれかが 0 または 255 の画素が 2 ポイントを超えて増えました。");
		recommended_adjustments.push("contrast または saturation を下げてください。");
	}
	if (distance_before >= 5 && improvement_ratio < 0.4) {
		warnings.push("参照画像との色の距離が 40% 以上縮まりませんでした。");
		recommended_adjustments.push("strength を上げ、明度差には luminance_strength、色味の差には chroma_strength を調整してください。");
	}
	return {
		distance_before, distance_after, improvement_ratio, clipped_ratio, clipped_increase,
		dimensions_preserved, passed: warnings.length === 0, warnings, recommended_adjustments,
	};
}

export function generateCubeLut(settings: TransferSettings, lutSize = 33, title = "ColorDNA"): string {
	if (!Number.isInteger(lutSize) || lutSize < 2) throw new Error("LUT size must be an integer >= 2");
	const transform = prepareTransform(settings.source_dna, settings.reference_dna, settings.options);
	const lines = [
		`TITLE "${title.replace(/["\r\n]/g, " ")}"`,
		"# ColorDNA CIELAB color transfer",
		`LUT_3D_SIZE ${lutSize}`,
		"DOMAIN_MIN 0.0 0.0 0.0",
		"DOMAIN_MAX 1.0 1.0 1.0",
	];
	const grid = Array.from({ length: lutSize }, (_, i) => i * 255 / (lutSize - 1));
	for (const b of grid) {
		for (const g of grid) {
			for (const r of grid) {
				const rgb = transformRgbPixel(r, g, b, transform);
				lines.push(`${(rgb.r / 255).toFixed(6)} ${(rgb.g / 255).toFixed(6)} ${(rgb.b / 255).toFixed(6)}`);
			}
		}
	}
	return lines.join("\n") + "\n";
}
