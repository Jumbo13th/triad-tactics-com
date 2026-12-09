import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodedBody } from '@/features/replays/ui/viewer/fileBody';

const SEGMENT = 'LLR 1\nH session 20261209-170059-test\nH end\nU 1796835000 0\n';

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

function split(bytes: Uint8Array, ...at: number[]): Uint8Array[] {
	const parts: Uint8Array[] = [];
	let from = 0;
	for (const cut of [...at, bytes.byteLength]) {
		parts.push(bytes.subarray(from, cut));
		from = cut;
	}
	return parts;
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
	return new Response(stream).text();
}

describe('decodedBody', () => {
	it('unpacks a body that arrives gzip-compressed', async () => {
		const packed = new Uint8Array(gzipSync(SEGMENT));
		expect(await text(await decodedBody(streamOf([packed])))).toBe(SEGMENT);
	});

	it('unpacks a compressed body whose magic is split across chunks', async () => {
		const packed = new Uint8Array(gzipSync(SEGMENT));
		expect(await text(await decodedBody(streamOf(split(packed, 1, 7))))).toBe(SEGMENT);
	});

	it('passes an already unpacked body through unchanged', async () => {
		const plain = new TextEncoder().encode(SEGMENT);
		expect(await text(await decodedBody(streamOf(split(plain, 1, 10))))).toBe(SEGMENT);
	});

	it('passes a binary map file through byte for byte', async () => {
		const topo = new Uint8Array([0x54, 0x4f, 0x50, 0x4f, 1, 0, 0, 0, 0xff, 0x1f, 0x8b]);
		const out = new Uint8Array(await new Response(await decodedBody(streamOf([topo]))).arrayBuffer());
		expect(out).toEqual(topo);
	});

	it('answers an empty or one-byte body without hanging', async () => {
		expect(await text(await decodedBody(streamOf([])))).toBe('');
		expect(await text(await decodedBody(streamOf([new Uint8Array([0x1f])])))).toBe('\u001f');
	});
});
