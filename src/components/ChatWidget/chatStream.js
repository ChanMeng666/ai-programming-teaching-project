// Workers AI sends one JSON object per SSE data line. Network chunks can
// split a line or even a UTF-8 character. Both consumers must keep the tail.
export function createChatDecoder() {
  const decoder = new TextDecoder();
  let pending = '';

  /** @param {Uint8Array} [chunk] Omit to finish the stream. */
  return function read(chunk) {
    const final = chunk === undefined;
    const lines = (pending + decoder.decode(chunk, { stream: !final })).split('\n');
    pending = final ? '' : lines.pop() || '';
    let text = '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]' || !data) continue;
      try {
        const token = JSON.parse(data)?.response;
        if (typeof token === 'string' || typeof token === 'number') text += token;
      } catch {
        // Ignore a malformed event without losing the following ones.
      }
    }
    return text;
  };
}
