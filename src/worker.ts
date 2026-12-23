import { handle } from '@astrojs/cloudflare/handler';
import { TriviaRoom } from './lib/trivia/room';

export { TriviaRoom };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/trivia/ws/')) {
      const rawCode = decodeURIComponent(url.pathname.slice('/api/trivia/ws/'.length));
      const roomCode = rawCode.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
      if (!roomCode) {
        return new Response('Missing room code', { status: 400 });
      }
      const stub = env.TRIVIA_ROOMS.getByName(roomCode);
      return stub.fetch(request);
    }

    return handle(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
