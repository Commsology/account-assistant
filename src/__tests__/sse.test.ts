import { describe, expect, it } from 'vitest';
import { parseSse } from '../../server/src/model/sse-parse';
import type { SSEEvent } from '../../server/src/model/sse-types';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

async function collect(s: ReadableStream<Uint8Array>): Promise<SSEEvent[]> {
  const out: SSEEvent[] = [];
  for await (const e of parseSse(s)) out.push(e);
  return out;
}

describe('parseSse', () => {
  it('yields events split across chunk boundaries', async () => {
    const full = 'event: text_delta\ndata: {"delta":"héllo"}\n\nevent: done\ndata: {"turn_count":1}\n\n';
    const bytes = new TextEncoder().encode(full);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
        c.close();
      },
    });
    expect(await collect(stream)).toEqual([
      { event: 'text_delta', data: { delta: 'héllo' } },
      { event: 'done', data: { turn_count: 1 } },
    ]);
  });

  it('ignores keepalive comments', async () => {
    const events = await collect(
      streamOf([': keepalive\n\n', 'event: done\ndata: {"turn_count":2}\n\n', ': keepalive\n\n']),
    );
    expect(events).toEqual([{ event: 'done', data: { turn_count: 2 } }]);
  });
});

describe('parseSse robustness', () => {
  it('skips an event whose data is not JSON', async () => {
    const out = await collect(streamOf(['event: progress\ndata: {oops\n\nevent: done\ndata: {"turn_count":1}\n\n']));
    expect(out.map((e) => e.event)).toEqual(['done']);
  });

  it('ends the stream quietly when a read fails', async () => {
    const enc = new TextEncoder();
    let n = 0;
    const s = new ReadableStream<Uint8Array>({
      pull(c) {
        if (n++ === 0) c.enqueue(enc.encode('event: done\ndata: {"turn_count":1}\n\n'));
        else c.error(new Error('reset'));
      },
    });
    expect((await collect(s)).map((e) => e.event)).toEqual(['done']);
  });
  it('reads a local_document event', async () => {
    const files = { html: '/api/work/c/as-is-vpc-x-v1.html', docx: '/api/work/c/as-is-vpc-x-v1.docx', drawio: '/api/work/c/as-is-vpc-x-v1.drawio' };
    const data = { kind: 'as-is', title: 'T', files };
    const out = await collect(streamOf([`event: local_document\ndata: ${JSON.stringify(data)}\n\n`]));
    expect(out).toEqual([{ event: 'local_document', data }]);
  });
});
