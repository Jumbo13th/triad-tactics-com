// Replay files are stored gzip-compressed and served with Content-Encoding: gzip so that the browser
// unpacks them. Next.js 16.4.5 drops Content-Encoding from route responses, so they now arrive still
// compressed, while browsers that cached an earlier response keep the unpacked bytes for a year
// (the files are immutable). The first two bytes tell the two apart: neither unpacked format (a
// segment's 'LLR', a map's 'TOPO') starts with the gzip magic.
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

/** The file's unpacked bytes, whether the body arrives compressed or not. */
export async function decodedBody(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
	const reader = body.getReader();
	const head: Uint8Array[] = [];
	let headLength = 0;
	let finished = false;
	while (headLength < 2) {
		const { value, done } = await reader.read();
		if (done) {
			finished = true;
			break;
		}
		head.push(value);
		headLength += value.byteLength;
	}
	const first = join(head, headLength);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			if (first.byteLength > 0) controller.enqueue(first);
			if (finished) controller.close();
		},
		async pull(controller) {
			const { value, done } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	const gzip = first.byteLength >= 2 && first[0] === GZIP_MAGIC_0 && first[1] === GZIP_MAGIC_1;
	if (!gzip) return stream;
	// DecompressionStream takes only ArrayBuffer-backed chunks; a fetch body never yields shared ones.
	return (stream as ReadableStream<Uint8Array<ArrayBuffer>>).pipeThrough(new DecompressionStream('gzip'));
}

function join(chunks: Uint8Array[], length: number): Uint8Array {
	if (chunks.length === 1) return chunks[0];
	const joined = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return joined;
}
