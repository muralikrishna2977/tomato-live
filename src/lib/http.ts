import type { FastifyInstance, FastifyTypeProvider, RawServerDefault } from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Type, type Static, type TSchema } from '@sinclair/typebox';

interface TypeBoxProvider extends FastifyTypeProvider {
  validator: this['schema'] extends TSchema ? Static<this['schema']> : unknown;
  serializer: unknown;
}
export type App = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, FastifyBaseLogger, TypeBoxProvider>;

export const Uuid = Type.String({ format: 'uuid' });
export const IdParams = Type.Object({ id: Uuid });
/** Redis GEO only covers latitudes up to about 85 degrees. */
export const LatLng = Type.Object({
  lat: Type.Number({ minimum: -85, maximum: 85 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});
export const ErrorBody = Type.Object({
  error: Type.Object({
    code: Type.String(), message: Type.String(), details: Type.Any(), request_id: Type.String(),
  }),
}, { description: 'Error' });
const AnyObject = Type.Object({}, { additionalProperties: true, description: 'Success' });

/** Documents a success response plus the error statuses a route can return. */
export const responses = (ok: number, errors: number[], body: TSchema = AnyObject) => ({
  [ok]: body,
  ...Object.fromEntries(errors.map((e) => [e, ErrorBody])),
});
export const bearer = [{ bearerAuth: [] }];
