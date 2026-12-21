import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { GifPreviews } from './gifPreviews.js';
import { registerGifs } from './gifs.js';

const dirs: string[] = [];
const dir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gifprev-'));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

async function movingGif(w: number, h: number, frames: number): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * frames * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (Math.floor(i / (w * h * 3)) * 60 + i) % 256;
  return sharp(raw, { raw: { width: w, height: h * frames, channels: 3, pageHeight: h } }).gif({ delay: Array(frames).fill(80), loop: 0 }).toBuffer();
}

describe('gif previews', () => {
  it('shrinks a moving GIF once, keeps it, and refuses unsigned addresses', async () => {
    const gif = await movingGif(480, 360, 60);
    let asked = 0;
    const previews = new GifPreviews({
      dir: dir(), secret: 's', allowed: async () => true,
      fetch: (async () => { asked++; return new Response(new Uint8Array(gif)); }) as typeof fetch,
    });
    const app = Fastify({ trustProxy: true });
    registerGifs(app, {
      requireUser: () => ({ id: 'ann' }), key: () => '', searx: () => 'http://searxng:8080', previews,
      fetch: (async () => new Response(JSON.stringify({ results: [{ title: 'Cat', img_src: 'https://media.example/cat.gif' }] }))) as typeof fetch,
    });
    const head = { host: 'chat.example', 'x-forwarded-proto': 'https' };
    const item = (await app.inject({ url: '/api/gifs/search?q=cat', headers: head })).json().items[0];
    expect(item.full.url).toBe('https://media.example/cat.gif');
    expect(item.preview.url).toMatch(/^https:\/\/chat\.example\/api\/gifs\/preview\/[0-9a-f]{32}\.webp\?u=/);
    const at = item.preview.url.replace('https://chat.example', '');
    const [a, b] = await Promise.all([app.inject(at), app.inject(at)]);
    expect(a.headers['content-type']).toBe('image/webp');
    expect(b.statusCode).toBe(200);
    const meta = await sharp(a.rawPayload).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: 200, height: 150 });
    expect(meta.pages).toBeGreaterThan(1);
    expect(meta.pages).toBeLessThanOrEqual(40);
    await app.inject(at);
    expect(asked).toBe(1);
    expect((await app.inject(at.replace('cat.gif', 'dog.gif'))).statusCode).toBe(404);
    // over plain http the original stays, since apps only take https pictures
    expect((await app.inject({ url: '/api/gifs/search?q=cat' })).json().items[0].preview.url).toBe('https://media.example/cat.gif');
  });

  it('never fetches an inside address, also not through a redirect, and gives up on what is no picture', async () => {
    const asked: string[] = [];
    const p = new GifPreviews({
      dir: dir(),
      allowed: async (u) => u.hostname !== '10.0.0.5',
      fetch: (async (u: string) => {
        asked.push(u);
        if (u.includes('hop')) return new Response(null, { status: 302, headers: { location: 'https://10.0.0.5/x.gif' } });
        return new Response('<html>no</html>');
      }) as typeof fetch,
    });
    expect(await p.get('https://a.example/hop.gif')).toBeNull();
    expect(await p.get('https://10.0.0.5/x.gif')).toBeNull();
    expect(await p.get('https://a.example/page.gif')).toBeNull();
    expect(await p.get('https://a.example/page.gif')).toBeNull();
    expect(asked).toEqual(['https://a.example/hop.gif', 'https://a.example/page.gif']);
  });
});
