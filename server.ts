/**
 * @fileoverview Express server entry point for Task Manager.
 *
 * Serves the Vite SPA middleware in development and the compiled static bundle
 * in production on port 3000. Also exposes the `/api/ai-helper` endpoint backed
 * by the `@google/genai` SDK (`gemini-4-hydrogen`) so the Gemini API key
 * remains exclusively on the server.
 *
 * Privacy guarantee: This server never receives, stores, or persists user task
 * records. Only explicit user inquiries submitted via the AI Helper chatbox
 * are processed.
 */

import dotenv from "dotenv";
import express from "express";
import type { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

/**
 * Maximum character length permitted for a single AI Helper chat inquiry.
 */
const MAX_MESSAGE_LENGTH = 2000;

/**
 * Maximum number of prior chat turns forwarded for conversational continuity.
 */
const MAX_HISTORY_ITEMS = 6;

interface ChatHistoryItem {
  role: "user" | "assistant";
  content: string;
}

interface AiHelperRequestBody {
  message?: unknown;
  history?: unknown;
}

/**
 * Creates a configured `@google/genai` client instance when `GEMINI_API_KEY`
 * is present in the server environment.
 *
 * @returns Configured GoogleGenAI instance, or null if the key is unset.
 */
function createGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

/**
 * Validates and normalizes optional chat history sent from the AI Chatbox.
 *
 * @param rawHistory - Unknown payload value for `history`.
 * @returns Sanitized array of prior chat messages capped to `MAX_HISTORY_ITEMS`.
 */
function sanitizeHistory(rawHistory: unknown): ChatHistoryItem[] {
  if (!Array.isArray(rawHistory)) {
    return [];
  }

  const sanitized: ChatHistoryItem[] = [];
  for (const item of rawHistory.slice(-MAX_HISTORY_ITEMS)) {
    if (
      item &&
      typeof item === "object" &&
      "role" in item &&
      "content" in item &&
      (item.role === "user" || item.role === "assistant") &&
      typeof item.content === "string" &&
      item.content.trim().length > 0
    ) {
      sanitized.push({
        role: item.role,
        content: item.content.trim().slice(0, MAX_MESSAGE_LENGTH),
      });
    }
  }
  return sanitized;
}

function getAllowedOrigins(): Set<string> {
  const raw = process.env.ALLOWED_ORIGINS || "";
  const origins = new Set<string>();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return origins;
}

/**
 * Boots the Express server, attaches API routes, and mounts either Vite's
 * development middleware or the production static build.
 */
async function startServer(): Promise<void> {
  const app = express();
  const allowedOrigins = getAllowedOrigins();

  app.use(express.json({ limit: "32kb" }));

  app.use("/api", (req: Request, res: Response, next) => {
    const requestOrigin = req.headers.origin;
    if (typeof requestOrigin === "string" && allowedOrigins.has(requestOrigin)) {
      res.setHeader("Access-Control-Allow-Origin", requestOrigin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  });

  /**
   * POST /api/ai-helper
   *
   * Processes an on-demand productivity/planning inquiry from the AI Helper
   * chatbox using `gemini-4-hydrogen` with low thinking latency.
   */
  app.post("/api/ai-helper", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as AiHelperRequestBody;
    const rawMessage = typeof body.message === "string" ? body.message.trim() : "";

    if (!rawMessage) {
      res.status(400).json({
        error: "Please enter a question before sending to the AI Helper.",
      });
      return;
    }

    if (rawMessage.length > MAX_MESSAGE_LENGTH) {
      res.status(400).json({
        error: `Question is too long. Please keep inquiries under ${MAX_MESSAGE_LENGTH} characters.`,
      });
      return;
    }

    const ai = createGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          "Gemini API key is not configured. Add GEMINI_API_KEY in Settings > Secrets to enable AI Helper responses.",
      });
      return;
    }

    const history = sanitizeHistory(body.history);
    const formattedHistory = history
      .map((entry) =>
        `${entry.role === "user" ? "User" : "Assistant"}: ${entry.content}`
      )
      .join("\n");

    const prompt = formattedHistory
      ? `Previous conversation:\n${formattedHistory}\n\nCurrent question:\n${rawMessage}`
      : rawMessage;

    try {
      const systemInstruction =
        "You are Task Manager's concise, practical productivity and task-planning assistant. Help users break down work, estimate realistic steps, organize classifications, prioritize deadlines, and overcome procrastination. Keep answers clear, structured, and concise (under 180 words unless asked for more detail). Never ask for or claim access to private user task databases; if a user asks to view their saved tasks or urgent tasks, remind them their tasks stay private in the browser and point them to the Due Date filter (Today/Overdue) or the top of their Task Workspace where urgent tasks appear first.";

      const isTransientError = (msg: string): boolean =>
        msg.includes("503") ||
        msg.includes("UNAVAILABLE") ||
        msg.includes("502") ||
        msg.includes("504") ||
        msg.includes("DEADLINE_EXCEEDED") ||
        msg.includes("timed out") ||
        msg.includes("overloaded") ||
        msg.includes("high demand");

      const sleep = (ms: number): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, ms));

      const withTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("Request timed out while waiting for Gemini."));
          }, timeoutMs);
          promise.then(
            (val) => {
              clearTimeout(timer);
              resolve(val);
            },
            (err) => {
              clearTimeout(timer);
              reject(err);
            }
          );
        });

      const attempts: Array<{
        model: string;
        useLowThinking: boolean;
        delayMs: number;
        timeoutMs: number;
      }> = [
        { model: "gemini-4-hydrogen", useLowThinking: true, delayMs: 0, timeoutMs: 10000 },
        { model: "gemini-3.1-flash-lite", useLowThinking: false, delayMs: 250, timeoutMs: 12000 },
        { model: "gemini-3.1-flash-lite", useLowThinking: false, delayMs: 1000, timeoutMs: 12000 },
      ];

      let response: Awaited<ReturnType<typeof ai.models.generateContent>> | null = null;
      let lastError: unknown = null;

      for (let i = 0; i < attempts.length; i += 1) {
        const attempt = attempts[i];
        if (attempt.delayMs > 0) {
          await sleep(attempt.delayMs);
        }

        try {
          response = await withTimeout(
            ai.models.generateContent({
              model: attempt.model,
              contents: prompt,
              config: {
                systemInstruction,
                ...(attempt.useLowThinking
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                  : {}),
              },
            }),
            attempt.timeoutMs
          );
          lastError = null;
          break;
        } catch (err: unknown) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err);
          const isRateLimit = msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED");
          const hasDifferentNextModel =
            i + 1 < attempts.length && attempts[i + 1].model !== attempt.model;

          if (isRateLimit && hasDifferentNextModel) {
            continue;
          }
          if (!isTransientError(msg)) {
            throw err;
          }
        }
      }

      if (lastError) {
        throw lastError;
      }

      const replyText = response?.text?.trim();
      if (!replyText) {
        res.status(502).json({
          error: "The AI Helper returned an empty response. Please try rephrasing your question.",
        });
        return;
      }

      res.json({ reply: replyText });
    } catch (error: unknown) {
      const errMsg =
        error instanceof Error ? error.message : "Unexpected error contacting Gemini API.";

      if (errMsg.includes("403") || errMsg.includes("PERMISSION_DENIED") || errMsg.includes("API_KEY_INVALID")) {
        res.status(403).json({
          error:
            "Your Gemini API key appears invalid or lacks permission. Please verify it in Settings > Secrets.",
        });
        return;
      }

      if (errMsg.includes("429") || errMsg.includes("RESOURCE_EXHAUSTED")) {
        res.status(429).json({
          error:
            "AI Helper rate limit reached. Please wait a moment and try again, or check your Gemini API key quota in Settings > Secrets.",
        });
        return;
      }

      if (
        errMsg.includes("503") ||
        errMsg.includes("UNAVAILABLE") ||
        errMsg.includes("high demand")
      ) {
        res.status(503).json({
          error:
            "The AI service is temporarily experiencing high demand. Please wait a few seconds and try again.",
        });
        return;
      }

      if (errMsg.includes("timed out") || errMsg.includes("DEADLINE_EXCEEDED")) {
        res.status(504).json({
          error:
            "The AI service took too long to respond. Please try again in a moment.",
        });
        return;
      }

      res.status(500).json({
        error: `AI Helper request failed: ${errMsg}`,
      });
    }
  });

  /**
   * GET /api/health
   * Simple readiness probe verifying server availability.
   */
  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  if (!IS_PRODUCTION) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("/{*path}", (_req: Request, res: Response) => {
      const indexHtml = path.join(distDir, "index.html");
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send("Production build not found. Run npm run build first.");
      }
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Task Manager server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start Task Manager server:", err);
  process.exit(1);
});
