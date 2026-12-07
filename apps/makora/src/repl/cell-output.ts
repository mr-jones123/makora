// A cell's output: streamed while the cell holds its tool call, and kept as a bounded tail with its images.
import type { ImageContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { describeImage, type ImageModel, MAX_IMAGES, prepareImage } from "../images.ts";
import type { PythonDetails } from "./details.ts";
import type { SecretMasker } from "./secrets.ts";

const STREAM_TAIL = 16_000;

/**
 * A cell's output, secrets masked: streamed live through `api.output`, and kept as a bounded tail for the model with
 * its images.
 */
export class CellOutput {
	readonly #api: ToolExecutionApi<PythonDetails>;
	readonly #masker: SecretMasker;
	// Once the cell detaches its tool call has returned, so its output is kept for <cell_done> and streamed nowhere.
	#streaming = true;
	readonly #images: ImageContent[] = [];
	#notice: string | undefined;
	#text = "";
	#omitted = 0;

	constructor(api: ToolExecutionApi<PythonDetails>, masker: SecretMasker) {
		this.#api = api;
		this.#masker = masker;
	}

	/** Stop streaming: the cell detached, and its tool call no longer takes output. */
	detach(): void {
		this.#streaming = false;
	}

	/** The output so far, as the model would see it now, without ending the cell's output. */
	sofar(): string {
		return this.#masker.mask(this.#text.length > STREAM_TAIL ? this.#text.slice(-STREAM_TAIL) : this.#text).trimEnd();
	}

	notice(text: string): void {
		this.#notice = this.#masker.mask(text);
		if (this.#streaming) this.#api.output(`${this.#notice}\n`);
	}

	add(text: string): void {
		this.#emit(this.#masker.stream(text));
	}

	#emit(text: string): void {
		if (text === "") return;
		if (this.#streaming) this.#api.output(text);
		this.#text += text;
		if (this.#text.length > STREAM_TAIL * 2) {
			this.#omitted += this.#text.length - STREAM_TAIL;
			this.#text = this.#text.slice(-STREAM_TAIL);
		}
	}

	/**
	 * Attach image `data` (base64) to the result, prepared to `model`'s limits, at most `MAX_IMAGES` per cell; the
	 * output gets a line saying what the model will see, or why it will not.
	 */
	async show(data: string, model: ImageModel, images: ImageProcessor): Promise<void> {
		const shown = !model.vision
			? { kind: "refused" as const, reason: `${model.name} cannot see images` }
			: this.#images.length >= MAX_IMAGES
				? { kind: "refused" as const, reason: `a cell shows at most ${MAX_IMAGES} images` }
				: await prepareImage(Buffer.from(data, "base64"), model.limits, images);
		if (shown.kind === "refused") {
			this.add(`image not shown: ${shown.reason}\n`);
			return;
		}
		this.#images.push(shown.image);
		const from =
			shown.resizedFrom === undefined
				? ""
				: ` (resized from ${shown.resizedFrom.width}×${shown.resizedFrom.height})`;
		this.add(`image · ${describeImage(shown.image)}${from}\n`);
	}

	/** The model's view: the notice, the output tail, `ending` and `notes`; then the images the cell showed. */
	result(ending: string, notes: readonly string[]): ToolResultMessage["content"] {
		this.#emit(this.#masker.flush());
		let stream = this.#text.length > STREAM_TAIL ? this.#text.slice(-STREAM_TAIL) : this.#text;
		const omitted = this.#omitted + (this.#text.length - stream.length);
		if (omitted > 0) stream = `[${omitted} earlier characters of output omitted]\n${stream}`;
		const text = [this.#notice, stream.trimEnd(), ...[ending, ...notes].map((part) => this.#masker.mask(part))]
			.filter((part) => part !== undefined && part !== "")
			.join("\n");
		return [{ type: "text", text: text || "(no output)" }, ...this.#images];
	}
}
