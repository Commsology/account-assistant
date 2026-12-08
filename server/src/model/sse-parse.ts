import type { SSEEvent } from './sse-types.js';

/** Reads a `text/event-stream` body. Comment lines (": keepalive") are skipped. */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<SSEEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        // A deliberate abort (the Stop button) is the caller's to handle.
        if ((err as { name?: string } | null)?.name === 'AbortError') throw err;
        return; // connection dropped: the caller sees a stream with no `done`
      }
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let end: number;
      while ((end = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '');
        const parsed = parseBlock(block);
        if (parsed) yield parsed;
      }
      if (chunk.done) break;
    }
    const tail = parseBlock(buffer);
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function parseBlock(block: string): SSEEvent | undefined {
  let event = '';
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (!event || data.length === 0) return undefined;
  try {
    return { event, data: JSON.parse(data.join('\n')) } as SSEEvent;
  } catch {
    return undefined;
  }
}
