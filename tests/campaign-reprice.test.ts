import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mercadolibrePublisher } from '@/channels/mercadolibre/publish';
import { PublishError } from '@/channels/publish';

// Cambiar el precio de una publicación que ya está adentro de una campaña, sin sacarla. Con Mercado Libre simulado:
// lo que se manda queda anotado en calls. Datos inventados.

const calls: { method: string; url: string; body: unknown }[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      calls.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : null });
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.MERCADOLIBRE_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env.MERCADOLIBRE_API_URL;
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  calls.length = 0;
  reply = { status: 200, body: {} };
});

const ref = (type: string, offer: string | null = null) => JSON.stringify([type, 'P-MLA100', offer]);

describe('cambiar el precio dentro de una campaña', () => {
  it('solo la campaña tradicional deja cambiarlo sin salir', () => {
    expect(mercadolibrePublisher.canUpdateCampaignPrice!(ref('DEAL'))).toBe(true);
    for (const type of ['MARKETPLACE_CAMPAIGN', 'SMART', 'PRICE_MATCHING', 'LIGHTNING', 'DOD', 'SELLER_CAMPAIGN']) {
      expect(mercadolibrePublisher.canUpdateCampaignPrice!(ref(type, 'OFFER-1'))).toBe(false);
    }
  });

  it('en la tradicional manda un PUT al ítem con el precio, la campaña y el tipo', async () => {
    await mercadolibrePublisher.updateCampaignPrice!('llave', 'MLA1', ref('DEAL'), 123_456);
    expect(calls).toEqual([{ method: 'PUT', url: '/seller-promotions/items/MLA1?app_version=v2', body: { deal_price: 123_456, promotion_id: 'P-MLA100', promotion_type: 'DEAL' } }]);
  });

  it('en una co-fondeada no manda nada y lo dice', async () => {
    await expect(mercadolibrePublisher.updateCampaignPrice!('llave', 'MLA1', ref('MARKETPLACE_CAMPAIGN', 'OFFER-1'), 123_456)).rejects.toBeInstanceOf(PublishError);
    expect(calls).toEqual([]);
  });

  it('si Mercado Libre lo rechaza, vuelve con el motivo', async () => {
    reply = { status: 400, body: { message: 'New deal_price must be lower than current deal_price', error: 'bad_request', status: 400 } };
    await expect(mercadolibrePublisher.updateCampaignPrice!('llave', 'MLA1', ref('DEAL'), 123_456)).rejects.toThrow(/deal_price/);
  });
});
