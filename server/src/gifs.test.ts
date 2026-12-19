import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { parseKlipy, parseSearx, registerGifs } from './gifs.js';

const file = (url: string, w = 200, h = 150) => ({ url, width: w, height: h });
const klipyBody = {
  result: true,
  data: {
    current_page: 1,
    has_next: true,
    data: [
      { slug: 'cat-wave', title: 'Cat wave', file: { md: { gif: file('https://static.klipy.com/a.gif'), webp: file('https://static.klipy.com/a.webp') }, sm: { webp: file('https://static.klipy.com/a-sm.webp', 100, 75) } } },
      { slug: 'broken', title: 'No files' },
      { slug: 'http', file: { md: { gif: file('http://insecure/x.gif') }, sm: { gif: file('http://insecure/y.gif') } } },
    ],
  },
};

describe('gif search', () => {
  it('turns Klipy answers into plain results and drops unusable ones', () => {
    const gifs = parseKlipy(klipyBody, 'gif');
    expect(gifs.items).toHaveLength(1);
    expect(gifs.items[0]).toMatchObject({ id: 'cat-wave', full: { url: 'https://static.klipy.com/a.gif', mime: 'image/gif' }, preview: { width: 100 } });
    expect(gifs.hasNext).toBe(true);
    expect(parseKlipy(klipyBody, 'sticker').items[0]!.full.mime).toBe('image/webp');
    expect(parseKlipy({ nonsense: 1 }, 'gif').items).toEqual([]);
  });

  it('asks Klipy with the server key, caches, and keeps the key from the apps', async () => {
    const asked: string[] = [];
    const app = Fastify();
    let key = '';
    registerGifs(app, {
      requireUser: (req, reply) => (req.headers['x-user'] ? { id: String(req.headers['x-user']) } : (reply.code(401).send({}), null)),
      key: () => key,
      fetch: (async (url: string) => {
        asked.push(url);
        return new Response(JSON.stringify(klipyBody), { status: 200 });
      }) as typeof fetch,
    });
    const h = { 'x-user': 'bob' };
    expect((await app.inject({ url: '/api/gifs/search?q=cat', headers: h })).statusCode).toBe(503);
    key = 'SECRETKEY';
    expect((await app.inject({ url: '/api/gifs/status', headers: h })).json()).toMatchObject({ enabled: true, placeholder: 'Search KLIPY' });
    const r = await app.inject({ url: '/api/gifs/search?q=cat&kind=sticker', headers: h });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('SECRETKEY');
    expect(asked[0]).toContain('/SECRETKEY/stickers/search?');
    expect(asked[0]).toContain('q=cat');
    await app.inject({ url: '/api/gifs/search?q=CAT&kind=sticker', headers: h });
    expect(asked).toHaveLength(1);
    expect((await app.inject({ url: '/api/gifs/search?q=cat' })).statusCode).toBe(401);
  });

  it('falls back to the stack SearXNG without a key, keeping only moving https pictures', async () => {
    const body = {
      results: [
        { title: 'Cat', img_src: 'https://media.example/cat.gif', resolution: '480 x 270' },
        { title: 'Still', img_src: 'https://media.example/cat.jpg' },
        { title: 'Plain', img_src: 'http://media.example/x.gif' },
        { title: 'Webp', img_src: 'https://media.example/w?id=1', img_format: 'WEBP' },
        { title: 'Png', img_src: 'https://media.example/p.png' },
        { title: 'Again', img_src: 'https://media.example/cat.gif' },
      ],
    };
    const gifs = parseSearx(body, 'gif', 2);
    expect(gifs.items.map((i) => i.title)).toEqual(['Cat', 'Webp']);
    expect(gifs.items[0]).toMatchObject({ full: { width: 480, height: 270, mime: 'image/gif' }, preview: { url: 'https://media.example/cat.gif' } });
    expect(gifs.page).toBe(2);
    expect(parseSearx(body, 'sticker', 1).items.map((i) => i.title)).toEqual(['Cat', 'Webp', 'Png']);
    expect(parseSearx({ results: 'x' }, 'gif', 1).items).toEqual([]);

    const asked: string[] = [];
    const app = Fastify();
    registerGifs(app, {
      requireUser: () => ({ id: 'ann' }),
      key: () => '',
      searx: () => 'http://searxng:8080/',
      fetch: (async (url: string) => {
        asked.push(url);
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch,
    });
    expect((await app.inject({ url: '/api/gifs/status' })).json()).toMatchObject({ enabled: true, provider: 'web', placeholder: 'Search GIFs' });
    const r = await app.inject({ url: '/api/gifs/search?q=cat' });
    expect(r.json().items).toHaveLength(2);
    expect(asked[0]).toMatch(/^http:\/\/searxng:8080\/search\?q=cat\+gif&categories=images&format=json/);
  });
});
