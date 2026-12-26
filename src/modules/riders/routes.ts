import { Type } from '@sinclair/typebox';
import { requireAuth, requireSelf } from '../../lib/auth.js';
import { pool } from '../../lib/db.js';
import { notFound } from '../../lib/errors.js';
import { bearer, IdParams, LatLng, responses, Uuid, type App } from '../../lib/http.js';
import { acceptOffer, rejectOffer } from '../dispatch/service.js';
import { planRoute } from '../dispatch/route.js';
import { getLocation, recordPing } from './locations.js';

const OfferParams = Type.Object({ id: Uuid, offerId: Uuid });

export function riderRoutes(app: App) {
  const auth = { onRequest: requireAuth('rider', 'admin') };

  app.post('/api/riders/:id/location', {
    ...auth,
    schema: {
      tags: ['Riders'], security: bearer, summary: 'Send a location ping (every 5 seconds)',
      description: 'The first ping puts a rider online. 60 seconds of silence takes them offline.',
      params: IdParams, body: LatLng, response: responses(200, [400, 401, 403]),
    },
  }, async (req) => {
    requireSelf(req, req.params.id);
    await recordPing(req.params.id, req.body);
    return { ok: true };
  });

  app.get('/api/riders/:id', {
    ...auth,
    schema: { tags: ['Riders'], security: bearer, summary: 'Rider load and online state', params: IdParams, response: responses(200, [401, 403, 404]) },
  }, async (req) => {
    requireSelf(req, req.params.id);
    const r = (await pool.query('SELECT r.*, u.name FROM riders r JOIN users u USING (id) WHERE id = $1', [req.params.id])).rows[0];
    if (!r) throw notFound('Rider');
    const location = await getLocation(r.id);
    return {
      id: r.id, name: r.name, capacity: r.capacity, active_orders: r.active_count, pending_offers: r.reserved_count,
      online: location?.online ?? false, location,
    };
  });

  app.get('/api/riders/:id/offers', {
    ...auth,
    schema: {
      tags: ['Riders'], security: bearer, summary: 'Live offers for a rider', params: IdParams,
      response: responses(200, [401, 403], Type.Object({
        offers: Type.Array(Type.Object({ offer_id: Uuid, order_id: Uuid })),
      }, { description: 'Offers still open for acceptance' })),
    },
  }, async (req) => {
    requireSelf(req, req.params.id);
    const { rows } = await pool.query(
      `SELECT id AS offer_id, order_id FROM offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`, [req.params.id]);
    return { offers: rows };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    ...auth,
    schema: {
      tags: ['Riders'], security: bearer, summary: 'Accept an offer within 30 seconds',
      description: 'After 30 seconds this returns 409 OFFER_EXPIRED and the order moves to the next rider. Repeating a successful accept is safe.',
      params: OfferParams, response: responses(200, [401, 403, 404, 409]),
    },
  }, async (req) => {
    requireSelf(req, req.params.id);
    return acceptOffer(req.params.id, req.params.offerId);
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    ...auth,
    schema: { tags: ['Riders'], security: bearer, summary: 'Decline an offer', params: OfferParams, response: responses(200, [401, 403, 404, 409]) },
  }, async (req) => {
    requireSelf(req, req.params.id);
    return rejectOffer(req.params.id, req.params.offerId);
  });

  app.get('/api/riders/:id/route', {
    ...auth,
    schema: { tags: ['Riders'], security: bearer, summary: 'Best stop order for the orders a rider holds', params: IdParams, response: responses(200, [401, 403]) },
  }, async (req) => {
    requireSelf(req, req.params.id);
    return planRoute(req.params.id);
  });
}
