import handler from '@tanstack/react-start/server-entry'
import { routeAgentRequest } from 'agents'
import { ChatAgent } from './agent'
import { DocumentIngestion } from './workflows/ingestion'

export { ChatAgent, DocumentIngestion }

// Authentication is handled by Cloudflare Access at the network layer.
// The Worker assumes all incoming requests have already been authenticated.
// See: https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-apps/

declare module '@tanstack/react-router' {
  interface Register {
    server: {
      requestContext: {
        env: Env
      }
    }
  }
}

export default {
  async fetch(request, env, _ctx) {
    const agentResponse = await routeAgentRequest(request, env)
    if (agentResponse) {
      return agentResponse
    }

    // Delegate everything else to TanStack Start
    return handler.fetch(request, {
      context: {
        env,
      },
    })
  },
} satisfies ExportedHandler<Env>
