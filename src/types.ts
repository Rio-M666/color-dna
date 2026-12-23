export interface DecodedImage {
	width: number;
	height: number;
	rgba: Uint8Array;
	hasAlpha: boolean;
	format: "png" | "jpeg";
}

export interface ToneTendency {
	a: number;
	b: number;
	l_mean: number;
	ratio: number;
}

export interface PaletteEntry {
	hex: string;
	ratio: number;
	lab: [number, number, number];
}

export interface ColorDna {
	version: "1.0";
	source_image: string;
	width: number;
	height: number;
	brightness: number;
	saturation: number;
	contrast: number;
	lab: {
		mean: [number, number, number];
		std: [number, number, number];
	};
	tones: {
		shadows: ToneTendency;
		midtones: ToneTendency;
		highlights: ToneTendency;
	};
	palette: string[];
	palette_details: PaletteEntry[];
	histogram_l: number[];
	histogram_ab: {
		a_bins: number[];
		b_bins: number[];
	};
}

export interface TransferOptions {
	strength: number;
	luminance_strength: number;
	chroma_strength: number;
	tone_strength: number;
	saturation: number;
	contrast: number;
	temperature: number;
	preserve_skin: boolean;
	skin_protection: number;
}

export const DEFAULT_TRANSFER_OPTIONS: TransferOptions = {
	strength: 0.8,
	luminance_strength: 0.5,
	chroma_strength: 0.9,
	tone_strength: 0.5,
	saturation: 1.0,
	contrast: 1.0,
	temperature: 0.0,
	preserve_skin: true,
	skin_protection: 0.8,
};

export interface TransferSettings {
	version: "1.0";
	source_path: string;
	reference_dna_path: string;
	output_path: string;
	options: TransferOptions;
	source_dna: ColorDna;
	reference_dna: ColorDna;
}

export interface TransferResultData {
	image: DecodedImage;
	clipped_ratio: number;
	source_dna: ColorDna;
}

export interface EvaluationResult {
	distance_before: number;
	distance_after: number;
	improvement_ratio: number;
	clipped_ratio: number;
	clipped_increase: number;
	dimensions_preserved: boolean;
	passed: boolean;
	warnings: string[];
	recommended_adjustments: string[];
}
