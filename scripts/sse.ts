// Reads a server-sent events response, for the simulator and the tests.

export type SseEvent = { event: string; id: string | undefined; data: string };

export async function* readEvents(res: Response): AsyncGenerator<SseEvent> {
  let text = '';
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    const blocks = text.split('\n\n');
    text = blocks.pop()!; // the last one may not have fully arrived yet
    for (const block of blocks) {
      const field = (name: string) =>
        block.split('\n').find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
      const data = field('data');
      if (data !== undefined) yield { event: field('event') ?? 'message', id: field('id'), data };
    }
  }
}
