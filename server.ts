import express from "express";
import path from "path";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { db } from "./src/db/db.ts";
import { createApiV2Router } from "./src/api/v2/router.ts";
import { isGeminiConfigured } from "./src/services/geminiConfig.ts";
import { apiAuthMiddleware } from "./src/api/v2/auth.ts";
import { legacyApiGateMiddleware } from "./src/api/legacy/access.ts";
import { resolveListenHost } from "./src/api/listenHost.ts";

// Load environment variables
dotenv.config();
dotenv.config({ path: ".env.local" });

function isResetRouteAllowed(): boolean {
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  return process.env.ALLOW_RESET_ROUTE === "true";
}

type AsyncRoute = (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<void> | void;
function asyncHandler(handler: AsyncRoute) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // API v2 (authenticated, workspace-scoped). Mounted before the app-wide JSON
  // parser: the v2 router parses its own bodies, and the saved-jobs import
  // routes accept a larger body only after authentication.
  app.use("/api/v2", createApiV2Router());

  // Enable JSON request parsing
  app.use(express.json());

  const legacyApiGate = legacyApiGateMiddleware();
  const legacyApiAuth = apiAuthMiddleware();

  // API Routes
  app.get("/api/health", (req, res) => {
    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
      hasGeminiKey: isGeminiConfigured()
    });
  });

  // Get all jobs in database
  app.get("/api/jobs", legacyApiGate, legacyApiAuth, asyncHandler(async (_req, res) => {
    const jobs = await db.queryJobs();
    res.json({ success: true, jobs });
  }));

  // Add a new job description to local database
  app.post("/api/jobs", legacyApiGate, legacyApiAuth, async (req, res) => {
    try {
      const { title, company, source, description, salaryRange, location, careers_portal_url } = req.body;
      if (!title || !company || !source || !description) {
        res.status(400).json({ success: false, error: "Missing required fields (title, company, source, description)" });
        return;
      }
      const newJob = await db.addRawJob({
        title,
        company_name: company,
        source,
        raw_description: description,
        salary_range: salaryRange,
        posted_date: new Date().toISOString().split("T")[0],
        location,
        careers_portal_url: careers_portal_url || `https://www.${company.toLowerCase().replace(/[^a-z0-9]/g, "")}.com/careers`
      });
      res.status(201).json({ success: true, job: newJob });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Delete a job description
  app.delete("/api/jobs/:id", legacyApiGate, legacyApiAuth, asyncHandler(async (req, res) => {
    const raw = req.params.id;
    const id = Array.isArray(raw) ? raw[0] : raw;
    if (!id) {
      res.status(400).json({ success: false, error: "Job id is required." });
      return;
    }
    const success = await db.deleteJob(id);
    res.json({ success });
  }));

  // The legacy prompt-driven evaluator is intentionally retired. It bypassed
  // profile-versioned matching and could not prove the context behind a result.
  // Use the authenticated /api/v2 pipeline and its current read models.
  app.post("/api/ask", legacyApiGate, legacyApiAuth, (_req, res) => {
    res.status(410).json({
      success: false,
      error: "The legacy prompt evaluator is retired. Use the authenticated /api/v2 pipeline with a current database-backed profile context.",
    });
  });

  // Get interaction logs
  app.get("/api/interactions", legacyApiGate, legacyApiAuth, asyncHandler(async (_req, res) => {
    const interactions = await db.getInteractions();
    res.json({ success: true, interactions });
  }));

  // Get workplace culture aggregates and toxic blacklists
  app.get("/api/analytics", legacyApiGate, legacyApiAuth, asyncHandler(async (_req, res) => {
    const analytics = await db.getNdCultureAnalytics();
    res.json({ success: true, analytics });
  }));

  // Reset database state to original seeded value
  app.post("/api/reset", legacyApiGate, legacyApiAuth, asyncHandler(async (_req, res) => {
    if (!isResetRouteAllowed()) {
      res.status(403).json({ success: false, error: "Reset route is disabled." });
      return;
    }
    await db.resetToDefaults();
    res.json({ success: true, message: "Database reset to original seed state successfully." });
  }));

  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("Unhandled API error:", err);
    if (res.headersSent) {
      return;
    }
    res.status(500).json({
      success: false,
      error: err?.message || "An unexpected error occurred.",
    });
  });

  // Vite Integration
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Development binds to loopback only (no token is required outside production).
  // Production keeps its all-interfaces default; API_HOST or HOST overrides either.
  const host = resolveListenHost(process.env);
  app.listen(PORT, host, () => {
    console.log(`[Job Decision Engine Backend] Server running on http://${host}:${PORT}`);
    if (!isGeminiConfigured()) {
      console.warn("⚠️  [WARNING]: Gemini is not configured (GEMINI_API_KEY, or GEMINI_BACKEND=vertex with GOOGLE_CLOUD_PROJECT). Real-time evaluation requests will fail until configured in Settings.");
    }
  });
}

startServer().catch((err) => {
  console.error("Fatal server startup error:", err);
});
