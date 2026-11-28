import request from 'supertest';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { env } from '@config/env';
import { app } from '../app';

// The first global middlewares of app.ts: request id and access log, then the body parser
describe('App request id and logs', () => {
  let info: MockInstance<typeof console.info>;
  let warn: MockInstance<typeof console.warn>;

  const logged = (spy: MockInstance<typeof console.info>) => spy.mock.calls.map(([line]) => JSON.parse(line as string));

  beforeEach(() => {
    info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('should return the x-request-id header on every kind of response', async () => {
    const unauthorized = await request(app).get('/v1/api/anything');
    const malformed = await request(app)
      .post('/v1/api/anything')
      .set('x-api-key', env.apiKey)
      .set('Content-Type', 'application/json')
      .send('{bad json');

    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers['x-request-id']).toBeTruthy();
    expect(malformed.status).toBe(400);
    expect(malformed.headers['x-request-id']).toBeTruthy();
  });

  it('should put the same request id on the access log line and on the error log line', async () => {
    const response = await request(app).get('/v1/api/anything');
    const requestId = response.headers['x-request-id'];

    expect(logged(warn)).toEqual([
      expect.objectContaining({ event: 'app_error', requestId, status: 401, code: 'UNAUTHORIZED', method: 'GET', path: '/v1/api/anything' }),
    ]);
    expect(logged(info)).toEqual([
      expect.objectContaining({ event: 'http_request', requestId, method: 'GET', path: '/v1/api/anything', status: 401 }),
    ]);
  });

  it('should keep the request id on the log line of a body the parser rejected', async () => {
    const response = await request(app)
      .post('/v1/api/anything')
      .set('x-api-key', env.apiKey)
      .set('Content-Type', 'application/json')
      .send('{bad json');

    expect(logged(warn)[0]).toMatchObject({ event: 'app_error', code: 'BAD_REQUEST', requestId: response.headers['x-request-id'] });
  });

  it('should never write the API key, a header value or the query string in the logs', async () => {
    await request(app)
      .get('/v1/api/ledgers?search=private-text')
      .set('x-api-key', `${env.apiKey}-wrong`)
      .set('authorization', 'Bearer secret-token');

    const everything = JSON.stringify([...logged(info), ...logged(warn)]);
    expect(everything).not.toContain(env.apiKey);
    expect(everything).not.toContain('secret-token');
    expect(everything).not.toContain('private-text');
  });
});
