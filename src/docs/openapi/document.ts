import './modules';
import { openApiTags } from './tags';
import { env } from '@config/env';

import {
  OpenApiGeneratorV3,
} from '@asteasolutions/zod-to-openapi';

import { apiKeyAuth, openApiRegistry, bearerAuth } from './registry';

export function createOpenApiDocument() {
  const generator = new OpenApiGeneratorV3(
    openApiRegistry.definitions
  );

  return generator.generateDocument({
    openapi: '3.0.0',

    info: {
      title       : 'Manager API',
      version     : '1.0.0',
      description : 'Manager API documentation.\n\nEvery response, success or error, carries an `x-request-id` header with the id of the request in the logs of this API. A caller may send its own `x-request-id` (letters, digits, dot, underscore and hyphen, up to 100 characters) to correlate its logs; on AWS the API Gateway request id is used instead.',
    },

    tags: openApiTags,
    
    servers: [
      {
        url         : `http://localhost:${env.app.port}/v1/api`,
        description : 'Local Development',
      },
    ],

    // A single requirement object: both the API key AND the bearer token are required
    security: [
      {
        [apiKeyAuth.name] : [],
        [bearerAuth.name] : [],
      },
    ],
  });
}