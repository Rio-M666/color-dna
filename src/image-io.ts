import { fs } from "@subako-ai/function-sdk";
import { unzlibSync, zlibSync } from "fflate";
import { decode } from "jpeg-js";
import type { DecodedImage } from "./types.js";

export const MAX_INPUT_BYTES = 10 * 1024 * 1024;
export const MAX_PIXELS = 25_000_000;

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
	for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
	return n;
});

function crc32(data: Uint8Array, start: number, end: number): number {
	let crc = 0xffffffff;
	for (let i = start; i < end; i++) crc = CRC_TABLE[(crc ^ data[i]!) & 255]! ^ (crc >>> 8);
	return ~crc >>> 0;
}

function adler32(data: Uint8Array): number {
	let a = 1, b = 0;
	for (let i = 0; i < data.length;) {
		const end = Math.min(data.length, i + 5552);
		while (i < end) {
			a += data[i++]!;
			b += a;
		}
		a %= 65521;
		b %= 65521;
	}
	return ((b << 16) | a) >>> 0;
}

function view(data: Uint8Array): DataView {
	return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function checkDimensions(width: number, height: number): void {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
		throw new Error("Invalid image dimensions");
	if (width * height > MAX_PIXELS) throw new Error(`Image exceeds ${MAX_PIXELS} pixels`);
}

function checkSize(size: number, label: string): void {
	if (!size) throw new Error(`${label}: empty image`);
	if (size > MAX_INPUT_BYTES) throw new Error(`${label}: image exceeds 10 MB (${MAX_INPUT_BYTES} bytes)`);
}

function parsePng(bytes: Uint8Array) {
	const data = view(bytes);
	let width = 0, height = 0, depth = 0, type = 0, interlace = 0, channels = 0;
	let palette: Uint8Array | undefined, transparency: Uint8Array | undefined;
	let idatSize = 0, idatEnded = false, seenIdat = false;
	const idat = new Uint8Array(bytes.length);
	for (let offset = 8; offset + 12 <= bytes.length;) {
		const size = data.getUint32(offset);
		const start = offset + 8, end = start + size;
		if (end + 4 > bytes.length) throw new Error("Truncated PNG chunk");
		const name = String.fromCharCode(...bytes.subarray(offset + 4, start));
		if (crc32(bytes, offset + 4, end) !== data.getUint32(end))
			throw new Error(`Invalid PNG CRC in ${name}`);
		if (!width && name !== "IHDR") throw new Error("Missing PNG IHDR");
		if (seenIdat && name !== "IDAT") idatEnded = true;
		const chunk = bytes.subarray(start, end);
		switch (name) {
			case "IHDR":
				if (offset !== 8 || size !== 13) throw new Error("Invalid PNG IHDR");
				width = data.getUint32(start);
				height = data.getUint32(start + 4);
				checkDimensions(width, height);
				depth = chunk[8]!;
				type = chunk[9]!;
				interlace = chunk[12]!;
				channels = [1, 0, 3, 1, 2, 0, 4][type] ?? 0;
				if (!channels || ![1, 2, 4, 8, 16].includes(depth) ||
					(depth < 8 && type !== 0 && type !== 3) || (type === 3 && depth === 16) ||
					chunk[10] || chunk[11] || interlace > 1)
					throw new Error("Invalid PNG color type, bit depth or encoding");
				break;
			case "PLTE":
				if (palette || transparency || seenIdat || type === 0 || type === 4 ||
					!size || size % 3 || size > 768 || (type === 3 && size > 3 * (1 << depth)))
					throw new Error("Invalid PNG palette");
				palette = chunk;
				break;
			case "tRNS":
				if (transparency || seenIdat || !(
					(type === 0 && size === 2) || (type === 2 && size === 6) ||
					(type === 3 && palette && size > 0 && size <= palette.length / 3)))
					throw new Error("Invalid PNG transparency");
				transparency = chunk;
				break;
			case "IDAT":
				if (idatEnded || (type === 3 && !palette)) throw new Error("Invalid PNG IDAT order");
				seenIdat = true;
				idat.set(chunk, idatSize);
				idatSize += size;
				break;
			case "IEND":
				if (size || end + 4 !== bytes.length || idatSize < 6) throw new Error("Invalid PNG IDAT or IEND");
				return { width, height, depth, type, interlace, channels, palette, transparency,
					compressed: idat.subarray(0, idatSize) };
			default:
				if (!(bytes[offset + 4]! & 32)) throw new Error(`Unsupported critical PNG chunk: ${name}`);
		}
		offset = end + 4;
	}
	throw new Error("Missing PNG IEND");
}

function paeth(left: number, up: number, corner: number): number {
	const dl = Math.abs(up - corner), du = Math.abs(left - corner);
	const dc = Math.abs(left + up - 2 * corner);
	return dl <= du && dl <= dc ? left : du <= dc ? up : corner;
}

function unfilter(raw: Uint8Array, start: number, length: number, stride: number, first: boolean): void {
	const filter = raw[start - 1]!;
	if (!filter) return;
	if (filter > 4) throw new Error("Invalid PNG row filter");
	for (let i = start; i < start + length; i++) {
		const left = i < start + stride ? 0 : raw[i - stride]!;
		const up = first ? 0 : raw[i - length - 1]!;
		const corner = first || i < start + stride ? 0 : raw[i - length - 1 - stride]!;
		const prediction = filter === 1 ? left : filter === 2 ? up :
			filter === 3 ? (left + up) >>> 1 : paeth(left, up, corner);
		raw[i] = raw[i]! + prediction;
	}
}

// 各パスの開始座標と間隔 [x, y, dx, dy]。パスごとにフィルタの前行をリセットする。
const ADAM7 = [
	[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
	[0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const;

function decodePng(bytes: Uint8Array): DecodedImage {
	const { width, height, type, depth, channels, interlace, compressed, palette, transparency } = parsePng(bytes);
	const bits = channels * depth, stride = Math.ceil(bits / 8);
	const passes = (interlace ? ADAM7 : [[0, 0, 1, 1]] as const)
		.filter(([x, y]) => x < width && y < height)
		.map(([x, y, dx, dy]) => ({
			x, y, dx, dy, rows: Math.ceil((height - y) / dy),
			length: Math.ceil(Math.ceil((width - x) / dx) * bits / 8),
		}));
	const expected = passes.reduce((sum, pass) => sum + (pass.length + 1) * pass.rows, 0);
	// fflate は out の末尾で切り詰めるので、過剰な展開を検知するために 1 バイト余分に確保する。
	const raw = unzlibSync(compressed, { out: new Uint8Array(expected + 1) });
	if (raw.length !== expected || adler32(raw) !== view(compressed).getUint32(compressed.length - 4))
		throw new Error("Invalid PNG decompressed length or checksum");

	const rgba = new Uint8Array(width * height * 4);
	const key = transparency && type !== 3 ? view(transparency) : undefined;
	const keyR = key?.getUint16(0), keyG = type === 2 ? key?.getUint16(2) : undefined;
	const keyB = type === 2 ? key?.getUint16(4) : undefined;
	const max = (1 << depth) - 1;
	const toByte = (v: number) => depth === 8 ? v : Math.round(v * 255 / max);
	const samples = view(raw);
	const sample = (i: number) => depth === 16 ? samples.getUint16(i) : raw[i]!;
	const step = depth === 16 ? 2 : 1;
	let offset = 0;
	for (const pass of passes) {
		for (let y = pass.y; y < height; y += pass.dy) {
			const start = ++offset;
			unfilter(raw, start, pass.length, stride, y === pass.y);
			offset += pass.length;
			if (type === 6 && depth === 8 && !interlace) {
				rgba.set(raw.subarray(start, offset), y * width * 4);
				continue;
			}
			let bit = 0;
			for (let x = pass.x; x < width; x += pass.dx, bit += bits) {
				const p = (y * width + x) * 4;
				const i = start + (bit >>> 3);
				const r = depth < 8 ? (raw[i]! >>> (8 - depth - (bit & 7))) & max : sample(i);
				if (type === 3) {
					const index = r * 3;
					if (!palette || index >= palette.length) throw new Error("PNG palette index out of range");
					rgba[p] = palette[index]!;
					rgba[p + 1] = palette[index + 1]!;
					rgba[p + 2] = palette[index + 2]!;
					rgba[p + 3] = transparency?.[r] ?? 255;
				} else if (type === 0 || type === 4) {
					rgba[p] = rgba[p + 1] = rgba[p + 2] = toByte(r);
					rgba[p + 3] = type === 4 ? toByte(sample(i + step)) : r === keyR ? 0 : 255;
				} else {
					const g = sample(i + step), b = sample(i + 2 * step);
					rgba[p] = toByte(r);
					rgba[p + 1] = toByte(g);
					rgba[p + 2] = toByte(b);
					rgba[p + 3] = type === 6 ? toByte(sample(i + 3 * step)) :
						r === keyR && g === keyG && b === keyB ? 0 : 255;
				}
			}
		}
	}
	return { width, height, rgba, hasAlpha: type === 4 || type === 6 || !!transparency, format: "png" };
}

function exifOrientation(app1: Uint8Array): number | undefined {
	if (app1.length < 14 || view(app1).getUint32(0) !== 0x45786966 || app1[4] || app1[5]) return;
	const tiff = view(app1.subarray(6));
	const order = tiff.getUint16(0);
	const le = order === 0x4949;
	if ((!le && order !== 0x4d4d) || tiff.getUint16(2, le) !== 42) return;
	const ifd = tiff.getUint32(4, le);
	if (ifd < 8 || ifd + 2 > tiff.byteLength) return;
	const count = tiff.getUint16(ifd, le);
	if (ifd + 2 + count * 12 > tiff.byteLength) return;
	for (let n = 0; n < count; n++) {
		const pos = ifd + 2 + n * 12;
		if (tiff.getUint16(pos, le) === 0x0112 && tiff.getUint16(pos + 2, le) === 3 &&
			tiff.getUint32(pos + 4, le) === 1) {
			const orientation = tiff.getUint16(pos + 8, le);
			if (orientation >= 1 && orientation <= 8) return orientation;
		}
	}
}

function jpegOrientation(bytes: Uint8Array): number {
	const data = view(bytes);
	let offset = 2;
	while (offset < bytes.length && bytes[offset] === 0xff) {
		while (bytes[offset] === 0xff) offset++;
		const marker = bytes[offset++]!;
		if (marker === 0xda || marker === 0xd9) break;
		if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 2 > bytes.length) throw new Error("Truncated JPEG marker");
		const length = data.getUint16(offset);
		if (length < 2 || offset + length > bytes.length) throw new Error("Invalid JPEG segment length");
		if (marker === 0xe1) {
			const orientation = exifOrientation(bytes.subarray(offset + 2, offset + length));
			if (orientation) return orientation;
		}
		offset += length;
	}
	return 1;
}

function decodeJpeg(bytes: Uint8Array): DecodedImage {
	const orientation = jpegOrientation(bytes);
	const { width: w, height: h, data } = decode(bytes, {
		useTArray: true, formatAsRGBA: true, maxResolutionInMP: 25, maxMemoryUsageInMB: 256,
	});
	checkDimensions(w, h);
	const swap = orientation >= 5;
	const width = swap ? h : w, height = swap ? w : h;
	let rgba = data;
	if (orientation !== 1) {
		rgba = new Uint8Array(data.length);
		const src = new Uint32Array(data.buffer, data.byteOffset, w * h);
		const dst = new Uint32Array(rgba.buffer);
		const flipX = [2, 3, 7, 8].includes(orientation);
		const flipY = [3, 4, 6, 7].includes(orientation);
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const u = flipX ? w - 1 - x : x, v = flipY ? h - 1 - y : y;
				dst[swap ? u * width + v : v * width + u] = src[y * w + x]!;
			}
		}
	}
	return { width, height, rgba, hasAlpha: false, format: "jpeg" };
}

export function decodeImageBytes(bytes: Uint8Array, label = "Image"): DecodedImage {
	checkSize(bytes.length, label);
	const png = PNG.every((v, i) => bytes[i] === v);
	if (!png && !(bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255))
		throw new Error(`${label}: unsupported image format (expected PNG or JPEG)`);
	try {
		return png ? decodePng(bytes) : decodeJpeg(bytes);
	} catch (error) {
		throw new Error(`${label}: cannot decode ${png ? "PNG" : "JPEG"}: ${error instanceof Error ? error.message : error}`);
	}
}

export function loadImage(path: string): DecodedImage {
	const stat = fs.exists(path) ? fs.stat(path) : null;
	if (!stat) throw new Error(`Image not found: ${path}`);
	if (stat.isDirectory) throw new Error(`Expected an image file: ${path}`);
	checkSize(stat.size, path);
	return decodeImageBytes(fs.readBytes(path), path);
}

export function encodePngBytes(width: number, height: number, rgba: Uint8Array, hasAlpha = true): Uint8Array {
	checkDimensions(width, height);
	if (rgba.length !== width * height * 4) throw new Error("Invalid RGBA buffer length");
	const row = width * (hasAlpha ? 4 : 3) + 1;
	const raw = new Uint8Array(row * height);
	let p = 0;
	for (let y = 0; y < height; y++) {
		let i = y * row + 1; // 先頭バイトはフィルタ 0
		if (hasAlpha) {
			raw.set(rgba.subarray(p, p + width * 4), i);
			p += width * 4;
		} else {
			for (let x = 0; x < width; x++, p += 4) {
				raw[i++] = rgba[p]!;
				raw[i++] = rgba[p + 1]!;
				raw[i++] = rgba[p + 2]!;
			}
		}
	}
	const header = new Uint8Array(13);
	view(header).setUint32(0, width);
	view(header).setUint32(4, height);
	header[8] = 8;
	header[9] = hasAlpha ? 6 : 2;
	const compressed = zlibSync(raw, { level: 1 });
	const output = new Uint8Array(8 + 3 * 12 + header.length + compressed.length);
	const data = view(output);
	output.set(PNG);
	let offset = 8;
	function chunk(name: string, body: Uint8Array) {
		data.setUint32(offset, body.length);
		for (let i = 0; i < 4; i++) output[offset + 4 + i] = name.charCodeAt(i);
		output.set(body, offset + 8);
		const end = offset + 8 + body.length;
		data.setUint32(end, crc32(output, offset + 4, end));
		offset = end + 4;
	}
	chunk("IHDR", header);
	chunk("IDAT", compressed);
	chunk("IEND", new Uint8Array(0));
	return output;
}

function normalizePath(path: string): string {
	const parts = path.split("/").filter(part => part && part !== ".");
	if (parts.includes("..") || path.includes("\0")) throw new Error(`Invalid path: ${path}`);
	return (path.startsWith("/") ? "/" : "") + parts.join("/");
}

export function assertNotProtectedPath(outputPath: string, protectedPaths: readonly string[]): void {
	const output = normalizePath(outputPath);
	if (!output || output === "/") throw new Error("Missing output filename");
	if (protectedPaths.some(path => normalizePath(path) === output))
		throw new Error(`Cannot overwrite protected input image: ${outputPath}`);
}

export function ensureParentDir(filePath: string): void {
	const path = normalizePath(filePath);
	const slash = path.lastIndexOf("/");
	if (slash > 0) fs.mkdir(path.slice(0, slash));
}

export function savePng(path: string, width: number, height: number, rgba: Uint8Array, hasAlpha = true): void {
	ensureParentDir(path);
	fs.writeBytes(path, encodePngBytes(width, height, rgba, hasAlpha));
}

export function resizeBilinear(img: DecodedImage, maxDim: number): DecodedImage {
	if (!Number.isFinite(maxDim) || maxDim < 1) throw new Error("Invalid resize limit");
	const { width: w, height: h, rgba: src } = img;
	const scale = Math.floor(maxDim) / Math.max(w, h);
	if (scale >= 1) return img;
	const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
	const rgba = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		const sy = (y + 0.5) * h / height - 0.5;
		const y0 = Math.floor(sy), fy = sy - y0;
		for (let x = 0; x < width; x++) {
			const sx = (x + 0.5) * w / width - 0.5;
			const x0 = Math.floor(sx), fx = sx - x0;
			const i = (y0 * w + x0) * 4;
			const j = x0 + 1 < w ? i + 4 : i;
			const k = y0 + 1 < h ? i + 4 * w : i, m = k + j - i;
			const p = (y * width + x) * 4;
			const a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, d = fx * fy;
			const ai = a * src[i + 3]!, aj = b * src[j + 3]!, ak = c * src[k + 3]!, am = d * src[m + 3]!;
			const alpha = ai + aj + ak + am;
			rgba[p + 3] = Math.round(alpha);
			// 透明色のにじみを防ぎ、完全透明の場合は解析用に元の RGB を補間する。
			for (let ch = 0; ch < 3; ch++) {
				const u = src[i + ch]!, v = src[j + ch]!, s = src[k + ch]!, t = src[m + ch]!;
				rgba[p + ch] = Math.round(alpha ? (ai * u + aj * v + ak * s + am * t) / alpha :
					a * u + b * v + c * s + d * t);
			}
		}
	}
	return { ...img, width, height, rgba };
}
