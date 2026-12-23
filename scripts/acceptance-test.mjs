import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { unzipSync, zipSync } from "fflate";

const PROJECT_DIR = path.resolve(import.meta.dirname, "..");
const VOL_DIR = path.join(PROJECT_DIR, ".test-volume");
const TMP_DIR = path.join(VOL_DIR, "tmp");
const DATA_DIR = path.join(VOL_DIR, "data");

fs.rmSync(VOL_DIR, { recursive: true, force: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c ^= buf[i];
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	}
	return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
	const typeBuf = Buffer.from(type, "ascii");
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function writeRgbaPng(filePath, width, height, pixelFn) {
	const raw = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) {
		const rowOff = y * (width * 4 + 1);
		raw[rowOff] = 0;
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = pixelFn(x, y, width, height);
			const off = rowOff + 1 + x * 4;
			raw[off] = r;
			raw[off + 1] = g;
			raw[off + 2] = b;
			raw[off + 3] = a;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const png = Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		makePngChunk("IHDR", ihdr),
		makePngChunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
		makePngChunk("IEND", Buffer.alloc(0)),
	]);
	fs.writeFileSync(filePath, png);
}

function runTool(toolName, input, expectFail = false) {
	try {
		const out = execFileSync(
			"subako",
			["function", "run", "--volume", VOL_DIR, "dist/", toolName, JSON.stringify(input)],
			{ cwd: PROJECT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
		if (expectFail) {
			throw new Error(`Expected ${toolName} to fail, but it succeeded: ${out}`);
		}
		const start = out.indexOf("{");
		const end = out.lastIndexOf("}");
		if (start === -1 || end === -1) {
			throw new Error(`No JSON in output of ${toolName}: ${out}`);
		}
		return JSON.parse(out.slice(start, end + 1));
	} catch (err) {
		if (expectFail) {
			return { failedAsExpected: true, stderr: String(err.stderr || err.message) };
		}
		console.error(`Tool ${toolName} failed:`, err.stdout, err.stderr);
		throw err;
	}
}

function assert(cond, msg) {
	if (!cond) {
		throw new Error(`ASSERTION FAILED: ${msg}`);
	}
}

// 1. Create synthetic test fixtures
// Warm cinematic reference (teal shadows, warm golden highlights) 320x200
writeRgbaPng(path.join(TMP_DIR, "ref_warm.png"), 320, 200, (x, y, w, h) => {
	const u = x / w;
	const v = y / h;
	if (v > 0.6) {
		// Deep teal shadow
		return [Math.round(18 + u * 25), Math.round(45 + u * 35), Math.round(68 + u * 40), 255];
	}
	// Warm amber highlights & midtones
	return [Math.round(170 + u * 70), Math.round(120 + (1 - v) * 80), Math.round(70 + v * 50), 255];
});

// Cool daylight target with a skin-tone center patch 400x300 (different resolution!)
writeRgbaPng(path.join(TMP_DIR, "target_cool.png"), 400, 300, (x, y, w, h) => {
	const dx = x - w * 0.5;
	const dy = y - h * 0.5;
	if (dx * dx + dy * dy < 55 * 55) {
		// Skin-tone portrait region
		return [218, 172, 144, 255];
	}
	const u = x / w;
	const v = y / h;
	return [Math.round(60 + u * 70), Math.round(115 + (1 - v) * 65), Math.round(165 + (1 - v) * 75), 255];
});

// Convert ref_warm to JPEG too to test JPEG decoding
execFileSync("sips", ["-s", "format", "jpeg", path.join(TMP_DIR, "ref_warm.png"), "--out", path.join(TMP_DIR, "ref_warm.jpg")], {
	stdio: "ignore",
});

// Solid color image 120x120
writeRgbaPng(path.join(TMP_DIR, "solid.png"), 120, 120, () => [100, 120, 140, 255]);

// Transparent PNG 160x120
writeRgbaPng(path.join(TMP_DIR, "alpha.png"), 160, 120, (x, y, w, h) => {
	const alpha = x < w / 2 ? 0 : y < h / 2 ? 128 : 255;
	return [90, 140, 190, alpha];
});

// Corrupted image
fs.writeFileSync(path.join(TMP_DIR, "corrupt.jpg"), Buffer.from("not a valid jpeg image at all"));

console.log("Running ColorDNA acceptance tests in Subako Wasm runtime...\n");

// T1: Extract ColorDNA from JPEG reference
const refDnaRes = runTool("extract_color_dna", {
	image_path: "/volume/tmp/ref_warm.jpg",
	palette_size: 5,
	preset_name: "cinematic_warm",
});
assert(refDnaRes.width === 320 && refDnaRes.height === 200, "Ref dimensions match");
assert(refDnaRes.palette.length === 5, "5 palette colors extracted");
assert(fs.existsSync(path.join(VOL_DIR, refDnaRes.dna_path.replace("/volume/", ""))), "DNA JSON created");
assert(fs.existsSync(path.join(VOL_DIR, refDnaRes.palette_path.replace("/volume/", ""))), "Palette card PNG created");
console.log("[PASS] T1 Extract ColorDNA (JPEG + 5-color palette + card):", refDnaRes.palette.join(", "));

// T2: Warm reference -> Cool target (different dimensions 320x200 -> 400x300)
const tWarm = runTool("transfer_color", {
	source_path: "/volume/tmp/target_cool.png",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/result_v1.png",
	options: {
		strength: 0.85,
		luminance_strength: 0.5,
		chroma_strength: 0.9,
		tone_strength: 0.6,
		preserve_skin: true,
		skin_protection: 0.85,
	},
});
assert(tWarm.success === true, "Transfer succeeded");
assert(tWarm.width === 400 && tWarm.height === 300, "Target dimensions preserved (400x300)");
const evWarm = runTool("evaluate_transfer", {
	original_path: "/volume/tmp/target_cool.png",
	reference_path: "/volume/tmp/ref_warm.jpg",
	result_path: tWarm.output_path,
});
assert(evWarm.dimensions_preserved === true, "Dimensions preserved verified");
assert(evWarm.distance_after < evWarm.distance_before, "Color distance reduced toward warm reference");
assert(evWarm.improvement_ratio > 0.3, `Improvement ratio > 30% (got ${(evWarm.improvement_ratio * 100).toFixed(1)}%)`);
console.log(
	`[PASS] T2 Warm->Cool transfer & eval: dist ${evWarm.distance_before.toFixed(1)} -> ${evWarm.distance_after.toFixed(1)} (${(evWarm.improvement_ratio * 100).toFixed(1)}%), clip=${(evWarm.clipped_ratio * 100).toFixed(2)}%`,
);

// T3: Self-transfer (reference onto itself)
const selfRes = runTool("transfer_color", {
	source_path: "/volume/tmp/ref_warm.jpg",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/self_transfer.png",
	options: { strength: 1.0, luminance_strength: 1.0, chroma_strength: 1.0, tone_strength: 1.0, preserve_skin: false },
});
const evSelf = runTool("evaluate_transfer", {
	original_path: "/volume/tmp/ref_warm.jpg",
	reference_path: "/volume/tmp/ref_warm.jpg",
	result_path: selfRes.output_path,
});
assert(evSelf.distance_after < 3.0, `Self transfer stays very close to original (got ${evSelf.distance_after})`);
console.log(`[PASS] T3 Self-transfer stability: dist_after=${evSelf.distance_after.toFixed(2)}`);

// T4: Strength = 0 produces identical pixels
const zeroRes = runTool("transfer_color", {
	source_path: "/volume/tmp/target_cool.png",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/strength_zero.png",
	options: { strength: 0, luminance_strength: 1, chroma_strength: 1, tone_strength: 1, saturation: 1, contrast: 1, temperature: 0 },
});
const evZero = runTool("evaluate_transfer", {
	original_path: "/volume/tmp/target_cool.png",
	reference_path: "/volume/tmp/target_cool.png",
	result_path: zeroRes.output_path,
});
assert(evZero.distance_after === 0, `Strength 0 must match original exactly (got ${evZero.distance_after})`);
console.log("[PASS] T4 Strength=0 produces identical output");

// T5: Strength = 1 applies maximum transfer and is deterministic across re-runs
const max1 = runTool("transfer_color", {
	source_path: "/volume/tmp/target_cool.png",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/det_a.png",
	options: { strength: 1.0, luminance_strength: 0.7, chroma_strength: 1.0, tone_strength: 0.7, preserve_skin: true, skin_protection: 0.8 },
});
const max2 = runTool("transfer_color", {
	source_path: "/volume/tmp/target_cool.png",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/det_b.png",
	options: { strength: 1.0, luminance_strength: 0.7, chroma_strength: 1.0, tone_strength: 0.7, preserve_skin: true, skin_protection: 0.8 },
});
const bufA = fs.readFileSync(path.join(VOL_DIR, max1.output_path.replace("/volume/", "")));
const bufB = fs.readFileSync(path.join(VOL_DIR, max2.output_path.replace("/volume/", "")));
assert(Buffer.compare(bufA, bufB) === 0, "Deterministic bit-identical output on repeated run");
console.log("[PASS] T5 Strength=1 & bit-identical determinism verified");

// T6: Solid color image (no divide-by-zero / crash)
const solidDna = runTool("extract_color_dna", { image_path: "/volume/tmp/solid.png", preset_name: "solid" });
const solidTrans = runTool("transfer_color", {
	source_path: "/volume/tmp/solid.png",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/solid_out.png",
});
assert(solidTrans.success === true && !Number.isNaN(solidDna.contrast), "Solid image handled without NaN/crash");
console.log("[PASS] T6 Solid-color image handled safely");

// T7: Transparent PNG preserves alpha channel
const alphaTrans = runTool("transfer_color", {
	source_path: "/volume/tmp/alpha.png",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/alpha_out.png",
});
assert(alphaTrans.success === true && alphaTrans.width === 160 && alphaTrans.height === 120, "Alpha PNG processed");
// Verify PNG colorType=6 (RGBA) in IHDR byte 25
const alphaBytes = fs.readFileSync(path.join(VOL_DIR, alphaTrans.output_path.replace("/volume/", "")));
assert(alphaBytes[25] === 6, `Transparent PNG output kept RGBA colorType 6 (got ${alphaBytes[25]})`);
console.log("[PASS] T7 Transparent PNG preserves alpha channel (colorType=6)");

// T8: Corrupted image returns explicit error & source overwrite protection works
const corruptErr = runTool("extract_color_dna", { image_path: "/volume/tmp/corrupt.jpg" }, true);
assert(corruptErr.failedAsExpected, "Corrupt image rejected");
const overwriteErr = runTool(
	"transfer_color",
	{
		source_path: "/volume/tmp/target_cool.png",
		reference_dna_path: refDnaRes.dna_path,
		output_path: "/volume/tmp/target_cool.png",
	},
	true,
);
assert(overwriteErr.failedAsExpected, "Overwrite of source image blocked");
console.log("[PASS] T8 Corrupt image rejected & source overwrite blocked");

// T9: Render comparison sheet + Export 3D .cube LUT
const compRes = runTool("render_comparison", {
	reference_path: "/volume/tmp/ref_warm.jpg",
	original_path: "/volume/tmp/target_cool.png",
	result_path: tWarm.output_path,
	output_path: "/volume/data/colordna/comparison.png",
});
assert(fs.existsSync(path.join(VOL_DIR, compRes.output_path.replace("/volume/", ""))), "comparison.png created");
const lutRes = runTool("export_lut", {
	settings_path: tWarm.parameters_path,
	lut_size: 33,
	output_path: "/volume/data/colordna/ColorDNA.cube",
});
assert(lutRes.entries === 35937, `33^3 = 35937 LUT entries (got ${lutRes.entries})`);
const lutText = fs.readFileSync(path.join(VOL_DIR, lutRes.output_path.replace("/volume/", "")), "utf8");
assert(lutText.includes("LUT_3D_SIZE 33"), ".cube header valid");
console.log(`[PASS] T9 Comparison sheet (${compRes.width}x${compRes.height}) & 3D LUT (${lutRes.entries} entries) generated`);

// T10: Natural-language refinement (re-process from ORIGINAL with adjusted params) + ZIP batch + list_presets
const v2 = runTool("transfer_color", {
	source_path: "/volume/tmp/target_cool.png",
	reference_dna_path: refDnaRes.dna_path,
	output_path: "/volume/data/colordna/result_v2.png",
	options: { strength: 0.55, luminance_strength: 0.35, chroma_strength: 0.7, tone_strength: 0.5, temperature: -0.15, preserve_skin: true, skin_protection: 0.9 },
});
assert(v2.success === true, "Refined v2 generated from original");
const presets = runTool("list_presets", {});
assert(presets.dna_presets.length >= 2 && presets.settings_files.length >= 2, "Presets listed");
console.log(`[PASS] T10 Refinement from original & preset listing (${presets.dna_presets.length} DNAs, ${presets.settings_files.length} settings)`);

// T11: ZIP batch processing (US-06)
const zipInputBytes = zipSync({
	"album/photo1.png": fs.readFileSync(path.join(TMP_DIR, "target_cool.png")),
	"album/photo2.jpg": fs.readFileSync(path.join(TMP_DIR, "ref_warm.jpg")),
	"__MACOSX/._photo1.png": new Uint8Array([1, 2, 3]),
	"notes.txt": new TextEncoder().encode("ignore me"),
});
fs.writeFileSync(path.join(TMP_DIR, "album.zip"), zipInputBytes);
const batchRes = runTool("batch_transfer_zip", {
	zip_path: "/volume/tmp/album.zip",
	reference_dna_path: refDnaRes.dna_path,
	output_zip_path: "/volume/data/colordna/album_graded.zip",
});
assert(batchRes.processed_count === 2, `ZIP batch processed 2 images (got ${batchRes.processed_count})`);
const outZipEntries = unzipSync(fs.readFileSync(path.join(VOL_DIR, batchRes.output_zip_path.replace("/volume/", ""))));
assert(Object.keys(outZipEntries).length === 2, "Output ZIP contains 2 graded PNGs");
console.log(`[PASS] T11 ZIP batch transfer processed ${batchRes.processed_count} images into ${batchRes.output_zip_path}`);

console.log("\nALL 11 ACCEPTANCE TESTS PASSED!");
