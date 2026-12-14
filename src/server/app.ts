import { Hono } from 'hono';
import { registerActivityRoutes } from './routes/activity.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerSearchRoutes } from './routes/search.js';
import type { AppEnv } from './auth.js';
import type { DeliveryPlanProvider, SuggestionProvider } from './openai.js';
import { registerCaptureRoutes } from './routes/captures.js';
import { registerHealthRoute } from './routes/health.js';
import { registerSuggestionRoutes } from './routes/suggestions.js';
import { registerWorkRoutes } from './routes/work.js';
import { registerPatRoutes } from './routes/pats.js';
import { registerDocumentRoutes } from './routes/documents.js';
import { registerEvidenceRoutes } from './routes/evidence.js';
import { registerPlanningRoutes } from './routes/planning.js';
import { registerBoardRoutes } from './routes/board.js';
import { registerTodoRoutes } from './routes/todos.js';
import { registerDeliveryPlanRoutes } from './routes/delivery-plans.js';
import { registerPlanAcceptanceRoutes } from './routes/plan-acceptance.js';
import { registerGitHubRoutes } from './routes/github.js';
import { registerBriefingRoutes } from './routes/briefing.js';
import { registerReviewRoutes } from './routes/review.js';
import { registerShareRoutes } from './routes/share.js';

export function createApp(provider?: SuggestionProvider, deliveryPlanProvider?: DeliveryPlanProvider) {
  const app = new Hono<AppEnv>();
  registerHealthRoute(app);
  registerSearchRoutes(app);
  registerMcpRoutes(app, deliveryPlanProvider);
  registerCaptureRoutes(app);
  registerSuggestionRoutes(app, provider);
  registerDeliveryPlanRoutes(app, deliveryPlanProvider);
  registerPlanAcceptanceRoutes(app);
  registerWorkRoutes(app);
  registerEvidenceRoutes(app);
  registerPatRoutes(app);
  registerDocumentRoutes(app);
  registerPlanningRoutes(app);
  registerBoardRoutes(app);
  registerTodoRoutes(app);
  registerActivityRoutes(app);
  registerGitHubRoutes(app);
  registerBriefingRoutes(app);
  registerReviewRoutes(app);
  registerShareRoutes(app);
  return app;
}

export const app = createApp();
