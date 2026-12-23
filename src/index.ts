import { answer, fs, serve, tool } from "@subako-ai/function-sdk";
import { unzipSync, zipSync } from "fflate";
import { z } from "zod";
import {
	evaluateTransfer,
	extractColorDna,
	generateCubeLut,
	transferColorPixels,
} from "./color.js";
import {
	MAX_INPUT_BYTES,
	assertNotProtectedPath,
	decodeImageBytes,
	encodePngBytes,
	ensureParentDir,
	loadImage,
	savePng,
} from "./image-io.js";
import { renderComparisonImage, renderPaletteCard } from "./render.js";
import {
	DEFAULT_TRANSFER_OPTIONS,
	type ColorDna,
	type TransferOptions,
	type TransferSettings,
} from "./types.js";

const WORK_DIR = "/volume/data/colordna";
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_UNCOMPRESSED_TOTAL = 100 * 1024 * 1024;
const MAX_ZIP_IMAGES = 30;
let outputSeq = 0;

function ensureWorkDir(): void {
	fs.mkdir(WORK_DIR);
}

function shortHash(input: string): string {
	let h = 2166136261;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h.toString(36).slice(0, 6);
}

function sanitizeSlug(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 48);
	return cleaned || `item_${shortHash(raw)}`;
}

function basenameWithoutExt(path: string): string {
	const parts = path.split("/").filter(Boolean);
	const last = parts[parts.length - 1] ?? "image";
	const stem = last.replace(/\.[^.]+$/, "");
	const cleaned = stem
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 40);
	return cleaned || `img_${shortHash(path)}`;
}

function sanitizeZipRelativePath(rawName: string): string | null {
	if (!rawName || rawName.includes("\0") || rawName.includes("\\")) return null;
	if (rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) return null;
	const segments = rawName.split("/");
	if (segments.length === 0) return null;
	for (const seg of segments) {
		if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || seg === "__MACOSX") {
			return null;
		}
	}
	return segments.join("/");
}

function nextUniqueSuffix(): string {
	outputSeq += 1;
	return `${Date.now()}_${outputSeq}`;
}

/**
 * Normalize an output path so it always lives under /volume/data or /volume/tmp.
 * Subako session volumes expose /volume/data and /volume/tmp; bare /volume/<file>
 * is mapped safely into /volume/data/colordna/<file>.
 */
function normalizeOutputPath(rawPath: string | undefined, fallbackName: string): string {
	ensureWorkDir();
	if (!rawPath || rawPath.trim() === "") {
		return `${WORK_DIR}/${fallbackName}`;
	}
	const trimmed = rawPath.trim().replace(/\/+/g, "/");
	if (trimmed.includes("..")) {
		throw new Error(`Invalid output path containing '..': ${rawPath}`);
	}
	if (trimmed.startsWith("/volume/data/") || trimmed.startsWith("/volume/tmp/")) {
		return trimmed;
	}
	if (trimmed.startsWith("/volume/")) {
		const rest = trimmed.slice("/volume/".length).replace(/^\/+/, "");
		return `${WORK_DIR}/${rest || fallbackName}`;
	}
	throw new Error(
		`Output path must be inside /volume/data/ or /volume/tmp/ (got: ${rawPath})`,
	);
}

const finiteNumber = z.number().finite();

const toneTendencySchema = z.object({
	a: finiteNumber,
	b: finiteNumber,
	l_mean: finiteNumber,
	ratio: finiteNumber,
});

const colorDnaSchema = z.object({
	version: z.literal("1.0"),
	source_image: z.string(),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	brightness: finiteNumber,
	saturation: finiteNumber,
	contrast: finiteNumber,
	lab: z.object({
		mean: z.tuple([finiteNumber, finiteNumber, finiteNumber]),
		std: z.tuple([finiteNumber, finiteNumber, finiteNumber]),
	}),
	tones: z.object({
		shadows: toneTendencySchema,
		midtones: toneTendencySchema,
		highlights: toneTendencySchema,
	}),
	palette: z.array(z.string()),
	palette_details: z.array(
		z.object({
			hex: z.string(),
			ratio: finiteNumber,
			lab: z.tuple([finiteNumber, finiteNumber, finiteNumber]),
		}),
	),
	histogram_l: z.array(finiteNumber),
	histogram_ab: z.object({
		a_bins: z.array(finiteNumber),
		b_bins: z.array(finiteNumber),
	}),
});

const strictTransferOptionsSchema = z.object({
	strength: finiteNumber.min(0).max(1),
	luminance_strength: finiteNumber.min(0).max(1),
	chroma_strength: finiteNumber.min(0).max(1),
	tone_strength: finiteNumber.min(0).max(1),
	saturation: finiteNumber.min(0).max(2),
	contrast: finiteNumber.min(0).max(2),
	temperature: finiteNumber.min(-1).max(1),
	preserve_skin: z.boolean(),
	skin_protection: finiteNumber.min(0).max(1),
});

const transferSettingsSchema = z.object({
	version: z.literal("1.0"),
	source_path: z.string(),
	reference_dna_path: z.string(),
	output_path: z.string(),
	options: strictTransferOptionsSchema,
	source_dna: colorDnaSchema,
	reference_dna: colorDnaSchema,
});

function readValidatedJson<T>(path: string, label: string, schema: z.ZodType<T>): T {
	if (!fs.exists(path)) {
		throw new Error(`${label} not found: ${path}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readText(path));
	} catch (err) {
		throw new Error(
			`Failed to parse ${label} (${path}): ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const result = schema.safeParse(parsed);
	if (!result.success) {
		throw new Error(
			`Invalid ${label} schema (${path}): ${result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
		);
	}
	return result.data;
}

const transferOptionsSchema = z
	.object({
		strength: z.number().min(0).max(1).default(DEFAULT_TRANSFER_OPTIONS.strength),
		luminance_strength: z
			.number()
			.min(0)
			.max(1)
			.default(DEFAULT_TRANSFER_OPTIONS.luminance_strength),
		chroma_strength: z
			.number()
			.min(0)
			.max(1)
			.default(DEFAULT_TRANSFER_OPTIONS.chroma_strength),
		tone_strength: z
			.number()
			.min(0)
			.max(1)
			.default(DEFAULT_TRANSFER_OPTIONS.tone_strength),
		saturation: z.number().min(0).max(2).default(DEFAULT_TRANSFER_OPTIONS.saturation),
		contrast: z.number().min(0).max(2).default(DEFAULT_TRANSFER_OPTIONS.contrast),
		temperature: z.number().min(-1).max(1).default(DEFAULT_TRANSFER_OPTIONS.temperature),
		preserve_skin: z.boolean().default(DEFAULT_TRANSFER_OPTIONS.preserve_skin),
		skin_protection: z
			.number()
			.min(0)
			.max(1)
			.default(DEFAULT_TRANSFER_OPTIONS.skin_protection),
	})
	.default(DEFAULT_TRANSFER_OPTIONS);

const extractColorDnaTool = tool({
	name: "extract_color_dna",
	description:
		"Extract ColorDNA from a PNG or JPEG photo on the session volume: CIELAB mean/std, brightness/saturation/contrast, shadow/midtone/highlight color tendencies, 5 dominant K-means palette colors, JSON preset file, and a visual palette profile card PNG.",
	input: z.object({
		image_path: z
			.string()
			.describe("Absolute volume path to the input PNG or JPEG image (e.g. /volume/tmp/reference.jpg)"),
		palette_size: z
			.number()
			.int()
			.min(1)
			.max(10)
			.default(5)
			.describe("Number of dominant palette colors to extract via K-means in CIELAB (default 5)"),
		analysis_max_size: z
			.number()
			.int()
			.min(64)
			.max(512)
			.default(256)
			.describe("Max long-edge resolution used for analysis (default 256)"),
		preset_name: z
			.string()
			.optional()
			.describe("Optional preset slug for naming output DNA and palette files"),
		dna_path: z
			.string()
			.optional()
			.describe("Optional output path for ColorDNA JSON (defaults to /volume/data/colordna/<name>_dna.json)"),
		palette_path: z
			.string()
			.optional()
			.describe("Optional output path for the palette profile card PNG"),
	}),
	output: z.object({
		width: z.number(),
		height: z.number(),
		brightness: z.number(),
		saturation: z.number(),
		contrast: z.number(),
		lab: z.object({
			mean: z.tuple([z.number(), z.number(), z.number()]),
			std: z.tuple([z.number(), z.number(), z.number()]),
		}),
		tones: z.object({
			shadows: z.object({ a: z.number(), b: z.number(), l_mean: z.number(), ratio: z.number() }),
			midtones: z.object({ a: z.number(), b: z.number(), l_mean: z.number(), ratio: z.number() }),
			highlights: z.object({ a: z.number(), b: z.number(), l_mean: z.number(), ratio: z.number() }),
		}),
		palette: z.array(z.string()),
		palette_details: z.array(
			z.object({
				hex: z.string(),
				ratio: z.number(),
			}),
		),
		dna_path: z.string(),
		palette_path: z.string(),
	}),
	run: ({ image_path, palette_size, analysis_max_size, preset_name, dna_path, palette_path }) => {
		const img = loadImage(image_path);
		const dna = extractColorDna(img, image_path, palette_size, analysis_max_size);

		const slug = sanitizeSlug(preset_name ?? basenameWithoutExt(image_path));
		const outDnaPath = normalizeOutputPath(dna_path, `${slug}_dna.json`);
		const outPalettePath = normalizeOutputPath(palette_path, `${slug}_palette.png`);
		assertNotProtectedPath(outDnaPath, [image_path]);
		assertNotProtectedPath(outPalettePath, [image_path, outDnaPath]);

		ensureParentDir(outDnaPath);
		fs.writeText(outDnaPath, JSON.stringify(dna, null, 2));

		const card = renderPaletteCard(img, dna);
		savePng(outPalettePath, card.width, card.height, card.rgba, false);

		return answer({
			width: dna.width,
			height: dna.height,
			brightness: dna.brightness,
			saturation: dna.saturation,
			contrast: dna.contrast,
			lab: dna.lab,
			tones: dna.tones,
			palette: dna.palette,
			palette_details: dna.palette_details.map((p) => ({
				hex: p.hex,
				ratio: p.ratio,
			})),
			dna_path: outDnaPath,
			palette_path: outPalettePath,
		}).withImageFile(outPalettePath);
	},
});

const transferColorTool = tool({
	name: "transfer_color",
	description:
		"Apply a saved ColorDNA JSON profile onto a target image via deterministic CIELAB Reinhard + tonal color grading + optional skin protection. Never overwrites the source image. Always pass the original unedited source_path when refining adjustments.",
	input: z.object({
		source_path: z
			.string()
			.describe("Absolute volume path to the original target image (PNG or JPEG). Always use the original unedited image when re-adjusting."),
		reference_dna_path: z
			.string()
			.describe("Absolute volume path to the reference ColorDNA JSON generated by extract_color_dna"),
		output_path: z
			.string()
			.optional()
			.describe("Output PNG path under /volume/data/colordna/ (must differ from source_path)"),
		parameters_path: z
			.string()
			.optional()
			.describe("Optional path for saving the transfer settings JSON (used for refinements and LUT export)"),
		options: transferOptionsSchema.optional(),
	}),
	output: z.object({
		success: z.boolean(),
		output_path: z.string(),
		width: z.number(),
		height: z.number(),
		clipped_ratio: z.number(),
		parameters_path: z.string(),
		applied_options: z.object({
			strength: z.number(),
			luminance_strength: z.number(),
			chroma_strength: z.number(),
			tone_strength: z.number(),
			saturation: z.number(),
			contrast: z.number(),
			temperature: z.number(),
			preserve_skin: z.boolean(),
			skin_protection: z.number(),
		}),
	}),
	run: ({ source_path, reference_dna_path, output_path, parameters_path, options }) => {
		const opts: TransferOptions = {
			...DEFAULT_TRANSFER_OPTIONS,
			...(options ?? {}),
		};
		const refDna: ColorDna = readValidatedJson(
			reference_dna_path,
			"Reference ColorDNA",
			colorDnaSchema,
		);

		const srcSlug = basenameWithoutExt(source_path);
		const suffix = nextUniqueSuffix();
		const outPath = normalizeOutputPath(output_path, `${srcSlug}_graded_${suffix}.png`);
		const outBaseName = outPath.split("/").pop() ?? `${srcSlug}_${suffix}.png`;
		const defaultSettingsName = `${outBaseName.replace(/\.[^./]+$/, "")}_settings.json`;
		const settingsPath = normalizeOutputPath(parameters_path, defaultSettingsName);

		assertNotProtectedPath(outPath, [source_path, reference_dna_path]);
		assertNotProtectedPath(settingsPath, [source_path, reference_dna_path, outPath]);

		const sourceImg = loadImage(source_path);
		const transferred = transferColorPixels(sourceImg, refDna, opts, source_path);

		savePng(
			outPath,
			transferred.image.width,
			transferred.image.height,
			transferred.image.rgba,
			transferred.image.hasAlpha,
		);

		const settings: TransferSettings = {
			version: "1.0",
			source_path,
			reference_dna_path,
			output_path: outPath,
			options: opts,
			source_dna: transferred.source_dna,
			reference_dna: refDna,
		};
		ensureParentDir(settingsPath);
		fs.writeText(settingsPath, JSON.stringify(settings, null, 2));

		return answer({
			success: true,
			output_path: outPath,
			width: transferred.image.width,
			height: transferred.image.height,
			clipped_ratio: transferred.clipped_ratio,
			parameters_path: settingsPath,
			applied_options: opts,
		}).withImageFile(outPath);
	},
});

const evaluateTransferTool = tool({
	name: "evaluate_transfer",
	description:
		"Quantitatively evaluate a color transfer result by reloading the output image and comparing CIELAB distribution distance before vs. after transfer, clipping ratio, and dimension preservation. Use this in an autonomous refinement loop (up to 3 iterations).",
	input: z.object({
		original_path: z.string().describe("Absolute volume path to the original unedited target image"),
		reference_path: z
			.string()
			.optional()
			.describe("Absolute volume path to the reference image (optional if reference_dna_path is given)"),
		reference_dna_path: z
			.string()
			.optional()
			.describe("Absolute volume path to the reference ColorDNA JSON (faster when already extracted)"),
		result_path: z.string().describe("Absolute volume path to the graded result PNG"),
	}),
	output: z.object({
		distance_before: z.number(),
		distance_after: z.number(),
		improvement_ratio: z.number(),
		clipped_ratio: z.number(),
		clipped_increase: z.number(),
		dimensions_preserved: z.boolean(),
		passed: z.boolean(),
		warnings: z.array(z.string()),
		recommended_adjustments: z.array(z.string()),
	}),
	run: ({ original_path, reference_path, reference_dna_path, result_path }) => {
		if (!reference_path && !reference_dna_path) {
			throw new Error("Either reference_path or reference_dna_path must be provided.");
		}
		const origImg = loadImage(original_path);
		const resImg = loadImage(result_path);
		const refOrDna = reference_dna_path
			? readValidatedJson(reference_dna_path, "Reference ColorDNA", colorDnaSchema)
			: loadImage(reference_path!);
		return evaluateTransfer(origImg, refOrDna, resImg);
	},
});

const renderComparisonTool = tool({
	name: "render_comparison",
	description:
		"Render a side-by-side studio comparison sheet PNG showing REFERENCE | ORIGINAL | RESULT with each image's 5-color palette, L* histogram, a*/b* tone balance, and quantitative color-distribution distance reduction.",
	input: z.object({
		reference_path: z.string().describe("Absolute volume path to the reference image"),
		original_path: z.string().describe("Absolute volume path to the original target image"),
		result_path: z.string().describe("Absolute volume path to the graded result image"),
		output_path: z
			.string()
			.optional()
			.describe("Output path for comparison.png (defaults to /volume/data/colordna/comparison_<ts>.png)"),
	}),
	output: z.object({
		output_path: z.string(),
		width: z.number(),
		height: z.number(),
		distance_before: z.number(),
		distance_after: z.number(),
		improvement_ratio: z.number(),
		clipped_ratio: z.number(),
	}),
	run: ({ reference_path, original_path, result_path, output_path }) => {
		const outPath = normalizeOutputPath(output_path, `comparison_${nextUniqueSuffix()}.png`);
		assertNotProtectedPath(outPath, [reference_path, original_path, result_path]);

		const refImg = loadImage(reference_path);
		const origImg = loadImage(original_path);
		const resImg = loadImage(result_path);

		const refDna = extractColorDna(refImg, reference_path, 5, 256);
		const origDna = extractColorDna(origImg, original_path, 5, 256);
		const resDna = extractColorDna(resImg, result_path, 5, 256);
		const evaluation = evaluateTransfer(origImg, refDna, resImg);

		const sheet = renderComparisonImage({
			referenceImage: refImg,
			referenceDna: refDna,
			originalImage: origImg,
			originalDna: origDna,
			resultImage: resImg,
			resultDna: resDna,
			evaluation,
		});
		savePng(outPath, sheet.width, sheet.height, sheet.rgba, false);

		return answer({
			output_path: outPath,
			width: sheet.width,
			height: sheet.height,
			distance_before: evaluation.distance_before,
			distance_after: evaluation.distance_after,
			improvement_ratio: evaluation.improvement_ratio,
			clipped_ratio: evaluation.clipped_ratio,
		}).withImageFile(outPath);
	},
});

const exportLutTool = tool({
	name: "export_lut",
	description:
		"Generate a standard Adobe 3D .cube LUT (default 33x33x33 = 35,937 entries) from a saved ColorDNA transfer settings JSON for reuse in DaVinci Resolve, Premiere Pro, Lightroom, or video workflows.",
	input: z.object({
		settings_path: z
			.string()
			.describe("Absolute volume path to the settings JSON saved by transfer_color"),
		lut_size: z
			.number()
			.int()
			.min(9)
			.max(65)
			.default(33)
			.describe("3D LUT grid size per channel (default 33 -> 35,937 entries)"),
		output_path: z
			.string()
			.optional()
			.describe("Output path for the .cube LUT file (defaults to /volume/data/colordna/ColorDNA.cube)"),
		title: z.string().optional().describe("Optional TITLE embedded in the .cube header"),
	}),
	output: z.object({
		output_path: z.string(),
		lut_size: z.number(),
		entries: z.number(),
		bytes: z.number(),
		note: z.string(),
	}),
	run: ({ settings_path, lut_size, output_path, title }) => {
		const settings: TransferSettings = readValidatedJson(
			settings_path,
			"TransferSettings",
			transferSettingsSchema,
		);
		const outPath = normalizeOutputPath(output_path, `ColorDNA_${lut_size}.cube`);
		assertNotProtectedPath(outPath, [
			settings_path,
			settings.source_path,
			settings.reference_dna_path,
			settings.output_path,
		]);

		const cube = generateCubeLut(settings, lut_size, title ?? "ColorDNA");
		ensureParentDir(outPath);
		fs.writeText(outPath, cube);

		return {
			output_path: outPath,
			lut_size,
			entries: lut_size * lut_size * lut_size,
			bytes: cube.length,
			note: "This 3D LUT reproduces the fixed color transform from the selected transfer settings (including color-based skin protection). Per-image auto statistics or spatial masks cannot be stored inside a static LUT.",
		};
	},
});

const batchTransferZipTool = tool({
	name: "batch_transfer_zip",
	description:
		"Batch-apply a ColorDNA preset to all PNG/JPEG images inside a ZIP archive on the session volume, verify each output, and pack all graded PNGs into a new output ZIP archive.",
	input: z.object({
		zip_path: z.string().describe("Absolute volume path to the input ZIP archive"),
		reference_dna_path: z
			.string()
			.describe("Absolute volume path to the reference ColorDNA JSON"),
		output_zip_path: z
			.string()
			.optional()
			.describe("Output path for the graded ZIP archive"),
		options: transferOptionsSchema.optional(),
	}),
	output: z.object({
		output_zip_path: z.string(),
		processed_count: z.number(),
		skipped_count: z.number(),
		items: z.array(
			z.object({
				input_name: z.string(),
				output_name: z.string(),
				width: z.number(),
				height: z.number(),
				improvement_ratio: z.number(),
				clipped_ratio: z.number(),
			}),
		),
		errors: z.array(z.string()),
	}),
	run: ({ zip_path, reference_dna_path, output_zip_path, options }) => {
		const zipStat = fs.stat(zip_path);
		if (!zipStat || zipStat.isDirectory) {
			throw new Error(`ZIP archive not found: ${zip_path}`);
		}
		if (zipStat.size === 0 || zipStat.size > MAX_ZIP_BYTES) {
			throw new Error(
				`ZIP archive size must be between 1 byte and ${MAX_ZIP_BYTES} bytes (got ${zipStat.size})`,
			);
		}
		const refDna: ColorDna = readValidatedJson(
			reference_dna_path,
			"Reference ColorDNA",
			colorDnaSchema,
		);
		const opts: TransferOptions = {
			...DEFAULT_TRANSFER_OPTIONS,
			...(options ?? {}),
		};
		const outZipPath = normalizeOutputPath(
			output_zip_path,
			`${basenameWithoutExt(zip_path)}_graded_${nextUniqueSuffix()}.zip`,
		);
		assertNotProtectedPath(outZipPath, [zip_path, reference_dna_path]);

		const rawZip = fs.readBytes(zip_path);
		let totalUncompressed = 0;
		let acceptedImages = 0;
		let skipped = 0;
		let entries: Record<string, Uint8Array>;
		try {
			entries = unzipSync(rawZip, {
				filter(file) {
					const safeName = sanitizeZipRelativePath(file.name);
					if (!safeName || !/\.(png|jpe?g)$/i.test(safeName)) {
						skipped += 1;
						return false;
					}
					if (file.originalSize === 0 || file.originalSize > MAX_INPUT_BYTES) {
						skipped += 1;
						return false;
					}
					if (
						acceptedImages >= MAX_ZIP_IMAGES ||
						totalUncompressed + file.originalSize > MAX_ZIP_UNCOMPRESSED_TOTAL
					) {
						skipped += 1;
						return false;
					}
					acceptedImages += 1;
					totalUncompressed += file.originalSize;
					return true;
				},
			});
		} catch (err) {
			throw new Error(
				`Failed to decompress ZIP archive (${zip_path}): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		const outFiles: Record<string, Uint8Array> = {};
		const usedOutNames = new Set<string>();
		const items: {
			input_name: string;
			output_name: string;
			width: number;
			height: number;
			improvement_ratio: number;
			clipped_ratio: number;
		}[] = [];
		const errors: string[] = [];

		const names = Object.keys(entries).sort();
		for (const name of names) {
			const safeName = sanitizeZipRelativePath(name);
			if (!safeName) {
				skipped += 1;
				continue;
			}
			const fileBytes = entries[name];
			if (!fileBytes || fileBytes.length === 0 || fileBytes.length > MAX_INPUT_BYTES) {
				skipped += 1;
				continue;
			}
			try {
				const img = decodeImageBytes(fileBytes, safeName);
				const transferred = transferColorPixels(img, refDna, opts, safeName);
				const ev = evaluateTransfer(img, refDna, transferred.image);
				const pngBytes = encodePngBytes(
					transferred.image.width,
					transferred.image.height,
					transferred.image.rgba,
					transferred.image.hasAlpha,
				);
				const baseOut = safeName.replace(/\.(png|jpe?g)$/i, "_colordna.png");
				let outName = baseOut;
				let dup = 2;
				while (usedOutNames.has(outName)) {
					outName = baseOut.replace(/\.png$/i, `_${dup}.png`);
					dup += 1;
				}
				usedOutNames.add(outName);
				outFiles[outName] = pngBytes;
				items.push({
					input_name: safeName,
					output_name: outName,
					width: transferred.image.width,
					height: transferred.image.height,
					improvement_ratio: ev.improvement_ratio,
					clipped_ratio: transferred.clipped_ratio,
				});
			} catch (err) {
				errors.push(`${safeName}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (items.length === 0) {
			throw new Error(
				`No valid PNG/JPEG images were processed from ZIP (${zip_path}). Errors: ${errors.join("; ") || "none"}`,
			);
		}

		const packed = zipSync(outFiles, { level: 1 });
		ensureParentDir(outZipPath);
		fs.writeBytes(outZipPath, packed);

		return {
			output_zip_path: outZipPath,
			processed_count: items.length,
			skipped_count: skipped,
			items,
			errors,
		};
	},
});

const listPresetsTool = tool({
	name: "list_presets",
	description:
		"List saved ColorDNA JSON presets and transfer settings JSON files stored in /volume/data/colordna for preset reuse or refinement.",
	input: z.object({}),
	output: z.object({
		directory: z.string(),
		dna_presets: z.array(z.string()),
		settings_files: z.array(z.string()),
	}),
	run: () => {
		ensureWorkDir();
		const entries = fs.list(WORK_DIR);
		const dna_presets: string[] = [];
		const settings_files: string[] = [];
		for (const entry of entries) {
			if (entry.isDirectory) continue;
			const full = `${WORK_DIR}/${entry.name}`;
			if (entry.name.endsWith("_dna.json") || entry.name === "color_dna.json") {
				dna_presets.push(full);
			} else if (entry.name.endsWith("_settings.json") || entry.name === "settings.json") {
				settings_files.push(full);
			}
		}
		dna_presets.sort();
		settings_files.sort();
		return { directory: WORK_DIR, dna_presets, settings_files };
	},
});

serve([
	extractColorDnaTool,
	transferColorTool,
	evaluateTransferTool,
	renderComparisonTool,
	exportLutTool,
	batchTransferZipTool,
	listPresetsTool,
]);
