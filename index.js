const express = require("express");
const cors = require("cors");
const path = require("path");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const POLLINATIONS_BASE = "https://image.pollinations.ai/prompt";
const CF_MODEL = process.env.CLOUDFLARE_IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell";
let isGenerating = false;

function hasCloudflareConfig() {
  return Boolean(
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim() &&
    process.env.CLOUDFLARE_API_TOKEN?.trim()
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateWithCloudflare(prompt) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN.trim();
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${CF_MODEL}`;

  const response = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(60000),
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt,
      ...(CF_MODEL.includes("flux-1-schnell") ? { steps: 6 } : {}),
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    let message = `Cloudflare AI error (HTTP ${response.status})`;
    try {
      const parsed = JSON.parse(errText);
      message = parsed?.errors?.[0]?.message || message;
    } catch {}
    const err = new Error(message);
    err.status = response.status;
    throw err;
  }

  const contentType = response.headers.get("content-type") || "";

  // FLUX on Cloudflare returns JSON { result: { image: "<base64>" } }
  if (contentType.includes("application/json")) {
    const data = await response.json();
    const base64 = data?.result?.image;
    if (!base64) {
      throw new Error("Cloudflare AI did not return an image.");
    }
    return {
      imageUrl: base64,
      mimeType: "image/jpeg",
      provider: "cloudflare",
      model: CF_MODEL,
    };
  }

  // SDXL on Cloudflare returns raw image bytes (image/png)
  const arrayBuffer = await response.arrayBuffer();
  return {
    imageUrl: Buffer.from(arrayBuffer).toString("base64"),
    mimeType: contentType.split(";")[0].trim() || "image/png",
    provider: "cloudflare",
    model: CF_MODEL,
  };
}

async function generateWithPollinations(prompt, width, height, seed) {
  const encodedPrompt = encodeURIComponent(prompt);
  const url = `${POLLINATIONS_BASE}/${encodedPrompt}?width=${width}&height=${height}&nologo=true&enhance=true&seed=${seed}`;

  let response;
  for (let attempt = 0; attempt <= 1; attempt++) {
    response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(60000),
      headers: {
        "User-Agent": "image-generation-app/1.0",
      },
    });

    if (response.ok) break;
    if ((response.status === 402 || response.status === 429) && attempt < 1) {
      await sleep(5000);
      continue;
    }
    break;
  }

  if (response.status === 402 || response.status === 429) {
    const bodyText = await response.text().catch(() => "");
    console.warn(`Pollinations ${response.status}:`, bodyText.slice(0, 300));
    const err = new Error(
      "Free server cooldown/queue full (Pollinations allows 1 image every 45 seconds per network). Please wait a moment and try again, or add free Cloudflare Workers AI keys to .env for sharp instant FLUX images."
    );
    err.status = 429;
    throw err;
  }

  if (!response.ok) {
    const err = new Error(`Image generation failed (upstream HTTP ${response.status}). Please try again.`);
    err.status = response.status;
    throw err;
  }

  const contentType = response.headers.get("content-type") || "image/jpeg";
  if (!contentType.startsWith("image/")) {
    throw new Error("The image service did not return an image. Please try again.");
  }

  const arrayBuffer = await response.arrayBuffer();
  return {
    imageUrl: Buffer.from(arrayBuffer).toString("base64"),
    mimeType: contentType.split(";")[0].trim(),
    provider: "pollinations",
    seed,
  };
}

// Health check route
app.get("/health", (req, res) => {
  res.json({
    ok: true,
    provider: hasCloudflareConfig() ? "cloudflare" : "pollinations",
    model: hasCloudflareConfig() ? CF_MODEL : "sana (Pollinations free)",
  });
});

// Serve frontend at root and stylesheet explicitly (ensures Vercel bundles both)
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/style.css", (req, res) => {
  res.sendFile(path.join(__dirname, "style.css"));
});

// Image Generate API
app.post("/generate", async (req, res) => {
  const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";

  if (!prompt) {
    return res.status(400).json({ error: "Please enter a prompt." });
  }

  if (isGenerating) {
    return res.status(429).json({
      error: "An image is already generating. Please wait for it to finish.",
    });
  }

  const width = Math.min(Math.max(Number(req.body?.width) || 1024, 256), 1024);
  const height = Math.min(Math.max(Number(req.body?.height) || 1024, 256), 1024);
  const seed = Number.isInteger(req.body?.seed)
    ? req.body.seed
    : Math.floor(Math.random() * 1_000_000_000);

  isGenerating = true;
  try {
    const result = hasCloudflareConfig()
      ? await generateWithCloudflare(prompt)
      : await generateWithPollinations(prompt, width, height, seed);

    res.json(result);
  } catch (error) {
    console.error("Error generating image:", error);
    const isTimeout = error?.name === "TimeoutError" || error?.name === "AbortError";
    res.status(isTimeout ? 504 : error?.status || 500).json({
      error: isTimeout
        ? "Image generation timed out. Please try again."
        : error?.message || "Image generation failed.",
    });
  } finally {
    isGenerating = false;
  }
});

// Dynamic port for local or Render; export app for Vercel serverless
if (require.main === module) {
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => {
    const active = hasCloudflareConfig()
      ? `Cloudflare Workers AI (${CF_MODEL})`
      : "Pollinations (free fallback — add Cloudflare keys to .env for sharp FLUX images)";
    console.log(`Server running on http://localhost:${PORT} (provider: ${active})`);
  });
}

module.exports = app;
