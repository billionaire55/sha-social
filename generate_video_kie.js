// generate_video_kie.js
// PRODUCTION video generator — replaces both generate_video_higgsfield.js
// (Higgsfield) and generate_tiktok.js (fal.ai/Kling) as the sole video
// engine for daily-offer.yml, per decision made after comparing samples
// (Sep 2026): Kie.ai's Kling 3.0 produced better, more reliable results
// than Higgsfield's undocumented/guessed request shape.
//
// Voice generation is UNCHANGED and still runs through fal.ai's ElevenLabs
// wrapper — Kie.ai has no standalone text-to-speech product, so fal.ai is
// kept for that one job only. Everything else (captions, watermark, music
// mixing, scene caching) is carried over unchanged from
// generate_video_higgsfield.js.
//
// Output: today_tiktok.mp4 (same filename/contract as before)
// Requires: assets/mascot.png committed to the repo
// Requires env: FAL_KEY (voice), KIE_API_KEY (video)
//
// ERROR LOGGING: on any failure this script writes video_error.json with
// structured diagnostic detail (message, HTTP status if present, the raw
// response body if present, and which stage failed — voice generation vs
// Kie.ai animation) and prints the same to the console. daily-offer.yml
// reads this to decide whether to fail loudly.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const { execSync } = require("child_process");
const { fal } = require("@fal-ai/client");

const KIE_API = "https://api.kie.ai";
const CACHE_DIR = path.join(process.cwd(), ".cache", "tiktok_kie");
const FORCE_REGEN = process.env.FORCE_REGEN === "1";
const VOICE_SPEED = 0.85;
const ERROR_LOG_PATH = path.join(process.cwd(), "video_error.json");
// Written when a scene had to use the still-image fallback. The video still
// posts, so this is a warning (uploaded as an artifact), not a failure.
const WARNING_LOG_PATH = path.join(process.cwd(), "video_warning.json");
const MASCOT_LOCAL_PATH = path.join(process.cwd(), "assets", "mascot.png");

// Time budget. The job has a 30-minute hard limit and the image + posting
// steps need room, so all Kie.ai animation must finish inside this window.
const RUN_START = Date.now();
const ANIMATION_BUDGET_MS = 17 * 60 * 1000;
const PER_ATTEMPT_TIMEOUT_MS = 7 * 60 * 1000;
const MAX_KIE_ATTEMPTS = 2;

const WATERMARK_FILTER =
  "drawtext=text='SMARTERHUSTLEACADEMY.COM':fontcolor=0xD4A017:fontsize=30:" +
  "borderw=2:bordercolor=0x16241D:x=(w-text_w)/2:y=64";

const FINAL_SCENE_HOLD_SECONDS = 1.2;
const MUSIC_PATH = path.join(process.cwd(), "assets", "bgmusic.mp3");
const MUSIC_VOLUME = 0.08;

// --- Error diagnostics ----------------------------------------------------

function extractErrorDetail(e) {
  const detail = {
    message: e?.message || String(e),
    name: e?.name || null,
    status: e?.status ?? e?.response?.status ?? e?.statusCode ?? null,
    responseBody: null
  };
  try {
    if (e?.response?.data) {
      detail.responseBody = typeof e.response.data === "string" ? e.response.data : JSON.stringify(e.response.data);
    } else if (e?.body) {
      detail.responseBody = typeof e.body === "string" ? e.body : JSON.stringify(e.body);
    } else if (e?.error) {
      detail.responseBody = typeof e.error === "string" ? e.error : JSON.stringify(e.error);
    }
  } catch (_) {}
  return detail;
}

function appendWarning(stage, sceneIndex, e) {
  const entry = { timestamp: new Date().toISOString(), stage, sceneIndex, ...extractErrorDetail(e) };
  let list = [];
  try { list = JSON.parse(fs.readFileSync(WARNING_LOG_PATH, "utf8")); } catch (_) {}
  list.push(entry);
  try { fs.writeFileSync(WARNING_LOG_PATH, JSON.stringify(list, null, 2)); } catch (_) {}
  console.warn(`::warning::Scene ${sceneIndex}: Kie.ai did not finish (${entry.message}) — using still-image fallback for this scene so the video still posts.`);
}

function writeErrorLog(stage, sceneIndex, e) {
  const detail = extractErrorDetail(e);
  const payload = {
    timestamp: new Date().toISOString(),
    stage, // "voice_generation" | "kie_animation" | "unknown"
    sceneIndex: sceneIndex ?? null,
    ...detail
  };
  try {
    fs.writeFileSync(ERROR_LOG_PATH, JSON.stringify(payload, null, 2));
  } catch (writeErr) {
    console.error("Additionally failed to write video_error.json:", writeErr.message);
  }
  console.error("=== Kie.ai pipeline failure detail ===");
  console.error(JSON.stringify(payload, null, 2));
  console.error("========================================");
  return payload;
}

function downloadFile(url, outPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(outPath);
    https.get(url, res => {
      if (res.statusCode !== 200) return reject(new Error(`Download failed: ${res.statusCode} for ${url}`));
      res.pipe(file);
      file.on("finish", () => file.close(resolve));
    }).on("error", reject);
  });
}

function mascotImageUrl() {
  const repo = process.env.GITHUB_REPOSITORY || "billionaire55/sha-social";
  return `https://raw.githubusercontent.com/${repo}/main/assets/mascot.png`;
}

function buildScript(posts) {
  if (Array.isArray(posts.tiktok_scenes) && posts.tiktok_scenes.length > 0) {
    return posts.tiktok_scenes.map(s => String(s).trim()).filter(Boolean);
  }
  const meta = posts._meta;
  const price = meta.price === "$0" ? "free" : meta.price;
  const scene1 = posts.graphic_headline
    ? `${posts.graphic_headline}. ${posts.graphic_subline || ""}`.trim()
    : "Here's something most people overlook.";
  const scene2 =
    `Check out ${meta.product}, just ${price}. ` +
    `One-time payment, yours forever. Link in bio to get started.`;
  return [scene1, scene2];
}

// --- Caption helpers (unchanged from generate_video_higgsfield.js) --------

const FRAME_W = 1080;
const FRAME_H = 1920;
const FONT_SIZE = 42;
const LINE_HEIGHT = FONT_SIZE + 14;
const CAPTION_BOTTOM_MARGIN = 360;
const WORDS_PER_CAPTION = 3;

function wrapLines(text, maxChars) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    const candidate = (line + " " + w).trim();
    if (candidate.length > maxChars && line) { lines.push(line); line = w; }
    else line = candidate;
  }
  if (line) lines.push(line);
  return lines;
}

function escForDrawtext(s) {
  return String(s)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\u2019")
    .replace(/:/g, "\\:")
    .replace(/%/g, "\\%")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function drawtextForLines(lines, start, end) {
  const totalHeight = lines.length * LINE_HEIGHT;
  const firstLineY = FRAME_H - CAPTION_BOTTOM_MARGIN - totalHeight;
  return lines.map((line, i) => {
    const safe = escForDrawtext(line);
    const y = firstLineY + i * LINE_HEIGHT;
    return (
      `drawtext=text='${safe}':fontcolor=white:fontsize=${FONT_SIZE}:box=1:boxcolor=black@0.55:` +
      `boxborderw=14:x=(w-text_w)/2:y=${y}:` +
      `enable='between(t,${start},${end})'`
    );
  });
}

function captionsFromTimestamps(rawTimestamps) {
  if (!Array.isArray(rawTimestamps) || rawTimestamps.length === 0) return null;
  const words = rawTimestamps.map(t => ({
    word: t.word ?? t.text ?? t.char ?? "",
    start: t.start ?? t.start_time ?? t.timestamp_start ?? null,
    end: t.end ?? t.end_time ?? t.timestamp_end ?? null
  }));
  if (words.some(w => !w.word || w.start === null || w.end === null)) return null;
  const groups = [];
  for (let i = 0; i < words.length; i += WORDS_PER_CAPTION) {
    const slice = words.slice(i, i + WORDS_PER_CAPTION);
    groups.push({
      text: slice.map(w => w.word).join(" ").trim(),
      start: slice[0].start,
      end: slice[slice.length - 1].end
    });
  }
  return groups;
}

function captionsFromProportionalSplit(text, totalDuration) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const groups = [];
  for (let i = 0; i < words.length; i += WORDS_PER_CAPTION) {
    groups.push(words.slice(i, i + WORDS_PER_CAPTION).join(" "));
  }
  const each = totalDuration / groups.length;
  return groups.map((text, i) => ({ text, start: i * each, end: (i + 1) * each }));
}

function buildCaptionFilters(scene) {
  const groups =
    captionsFromTimestamps(scene.wordTimestamps) ||
    captionsFromProportionalSplit(scene.text, scene.audioDuration);
  return groups
    .flatMap(g => drawtextForLines(wrapLines(g.text, 22), g.start, g.end))
    .join(",");
}

function ffprobeDuration(p) {
  const out = execSync(
    `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${p}"`
  ).toString().trim();
  return parseFloat(out);
}

// --- Scene cache (unchanged pattern from generate_video_higgsfield.js) ----

function sceneCacheKey(line) {
  return crypto.createHash("sha256").update(line).digest("hex").slice(0, 16);
}

function loadFromCache(key) {
  const dir = path.join(CACHE_DIR, key);
  const videoPath = path.join(dir, "video.mp4");
  const audioPath = path.join(dir, "audio.mp3");
  const metaPath = path.join(dir, "meta.json");
  if (!fs.existsSync(videoPath) || !fs.existsSync(audioPath) || !fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return { videoPath, audioPath, audioDuration: meta.audioDuration, text: meta.text, wordTimestamps: meta.wordTimestamps || null };
  } catch (_) {
    return null;
  }
}

function saveToCache(key, scene) {
  const dir = path.join(CACHE_DIR, key);
  const videoPath = path.join(dir, "video.mp4");
  const audioPath = path.join(dir, "audio.mp3");
  const metaPath = path.join(dir, "meta.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(scene.videoPath, videoPath);
  fs.copyFileSync(scene.audioPath, audioPath);
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ text: scene.text, audioDuration: scene.audioDuration, wordTimestamps: scene.wordTimestamps || null }, null, 2)
  );
}

// --- Kie.ai video calls -----------------------------------------------

function kieRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request(
      `${KIE_API}${urlPath}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${process.env.KIE_API_KEY}`,
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {})
        }
      },
      res => {
        let data = "";
        res.on("data", c => (data += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data) });
          } catch (e) {
            reject(new Error(`Kie.ai returned non-JSON (HTTP ${res.statusCode}): ${data.slice(0, 500)}`));
          }
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createKieVideoTask(imageUrl, prompt, durationStr) {
  const { status, json } = await kieRequest("POST", "/api/v1/jobs/createTask", {
    model: "kling-3.0/video",
    input: {
      prompt,
      image_urls: [imageUrl],
      duration: durationStr,
      aspect_ratio: "9:16",
      mode: "std",
      sound: false, // we supply our own voice track via ffmpeg mux below
      multi_shots: false
    }
  });
  if (json?.code !== 200) {
    throw new Error(`Kie.ai createTask failed (HTTP ${status}): ${json?.msg || JSON.stringify(json)}`);
  }
  return json.data.taskId;
}

async function waitForKieVideo(taskId, { timeoutMs = 8 * 60 * 1000, intervalMs = 5000 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { json } = await kieRequest("GET", `/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`);
    const data = json?.data;
    if (!data) throw new Error(`Kie.ai recordInfo returned no data: ${JSON.stringify(json)}`);
    if (data.state === "success") {
      const parsed = JSON.parse(data.resultJson || "{}");
      const urls = parsed.resultUrls || [];
      if (!urls.length) throw new Error("Kie.ai task succeeded but returned no resultUrls.");
      console.log(`Kie.ai video complete — ${data.creditsConsumed ?? "?"} credits consumed.`);
      return urls[0];
    }
    if (data.state === "fail") {
      throw new Error(`Kie.ai task failed: ${data.failMsg || "no reason given"}`);
    }
    const elapsed = Math.round((Date.now() - start) / 1000);
    console.log(`  Kie.ai: ${data.state} (progress ${data.progress ?? "?"}%, ${elapsed}s elapsed)...`);
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for Kie.ai task ${taskId} after ${timeoutMs / 1000}s`);
}

// --- Scene generation -----------------------------------------------------

async function generateSceneFresh(line, sceneIndex, tmpDir) {
  console.log(`Scene ${sceneIndex}: generating voice (fal.ai — billed)...`);
  let audioResult;
  try {
    audioResult = await fal.subscribe("fal-ai/elevenlabs/tts/turbo-v2.5", {
      input: { text: line, speed: VOICE_SPEED, timestamps: true }
    });
  } catch (e) {
    writeErrorLog("voice_generation", sceneIndex, e);
    throw new Error(`Voice generation (fal.ai) failed on scene ${sceneIndex}: ${e.message}`);
  }
  const audioUrl = audioResult.data.audio.url;
  const audioPath = `${tmpDir}/scene${sceneIndex}_audio.mp3`;
  await downloadFile(audioUrl, audioPath);
  const wordTimestamps = audioResult.data.timestamps || null;
  const audioDuration = ffprobeDuration(audioPath);

  const durationStr = audioDuration <= 5 ? "5" : "10";

  const videoPath = `${tmpDir}/scene${sceneIndex}_video.mp4`;
  const videoUrl = await animateWithRetry(sceneIndex, durationStr);
  if (videoUrl) {
    await downloadFile(videoUrl, videoPath);
    return { videoPath, audioPath, audioDuration, text: line, wordTimestamps };
  }
  // Kie.ai never finished: build a still-image clip of the mascot so the
  // day's video still posts. Marked as fallback so it is NOT cached and a
  // later run gets a fresh chance at a real animation.
  makeStillClip(videoPath, Math.ceil(audioDuration) + 1);
  return { videoPath, audioPath, audioDuration, text: line, wordTimestamps, fallback: true };
}

// Up to MAX_KIE_ATTEMPTS fresh Kie.ai tasks, each capped by the per-attempt
// timeout and by what is left of the overall animation budget. A stuck task
// (Dec 18: scene 2 sat in Kie's queue past 480s) gets replaced by a new one
// instead of failing the whole video. Returns a video URL, or null.
async function animateWithRetry(sceneIndex, durationStr) {
  const prompt =
    "Warm illustrated presenter speaking directly to camera, gentle natural gestures, " +
    "engaging educational energy, clean flat illustration style, subtle camera movement";
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_KIE_ATTEMPTS; attempt++) {
    const remaining = ANIMATION_BUDGET_MS - (Date.now() - RUN_START);
    if (remaining < 60 * 1000) break;
    const timeoutMs = Math.min(PER_ATTEMPT_TIMEOUT_MS, remaining);
    console.log(`Scene ${sceneIndex}: Kie.ai attempt ${attempt}/${MAX_KIE_ATTEMPTS} (requesting ${durationStr}s clip, waiting up to ${Math.round(timeoutMs / 1000)}s)...`);
    try {
      const taskId = await createKieVideoTask(mascotImageUrl(), prompt, durationStr);
      return await waitForKieVideo(taskId, { timeoutMs });
    } catch (e) {
      lastError = e;
      console.warn(`Scene ${sceneIndex}: attempt ${attempt} failed — ${e.message}`);
    }
  }
  appendWarning("kie_animation", sceneIndex, lastError || new Error("Animation time budget used up before Kie.ai could start this scene"));
  return null;
}

// Slow push-in on the mascot image, 1080x1920, for the given seconds.
function makeStillClip(outPath, seconds) {
  if (!fs.existsSync(MASCOT_LOCAL_PATH)) throw new Error("assets/mascot.png missing — cannot build still-image fallback.");
  const fps = 30;
  const frames = seconds * fps;
  execSync([
    "ffmpeg -y -loop 1",
    `-i "${MASCOT_LOCAL_PATH}"`,
    `-vf "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=0xFAFAF5,` +
      `zoompan=z='min(zoom+0.0008,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=${fps}"`,
    `-t ${seconds} -c:v libx264 -preset veryfast -pix_fmt yuv420p`,
    `"${outPath}"`
  ].join(" "), { stdio: "inherit" });
}

async function getScene(line, sceneIndex, tmpDir) {
  const key = sceneCacheKey(line);
  if (!FORCE_REGEN) {
    const cached = loadFromCache(key);
    if (cached) {
      console.log(`Scene ${sceneIndex}: using cached voice+video (no charge) — key ${key}`);
      return cached;
    }
  }
  const fresh = await generateSceneFresh(line, sceneIndex, tmpDir);
  if (!fresh.fallback) saveToCache(key, fresh);
  return fresh;
}

// --- Assembly (unchanged) --------------------------------------------

function renderScene(scene, sceneIndex, tmpDir, extraHoldSeconds = 0) {
  const outPath = `${tmpDir}/scene${sceneIndex}_final.mp4`;
  const videoDuration = ffprobeDuration(scene.videoPath);
  const captionFilters = buildCaptionFilters(scene);
  const targetDuration = scene.audioDuration + extraHoldSeconds;
  const needsExtend = targetDuration > videoDuration + 0.05;
  const tpad = needsExtend
    ? `,tpad=stop_mode=clone:stop_duration=${(targetDuration - videoDuration).toFixed(2)}`
    : "";
  const cmd = [
    "ffmpeg -y",
    `-i "${scene.videoPath}"`,
    `-i "${scene.audioPath}"`,
    `-vf "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920${tpad},${WATERMARK_FILTER},${captionFilters}"`,
    "-map 0:v:0 -map 1:a:0",
    `-t ${targetDuration.toFixed(2)}`,
    "-c:v libx264 -preset fast -crf 23 -c:a aac",
    `"${outPath}"`
  ].join(" ");
  execSync(cmd, { stdio: "inherit" });
  return outPath;
}

async function main() {
  try { fs.unlinkSync(ERROR_LOG_PATH); } catch (_) {}
  try { fs.unlinkSync(WARNING_LOG_PATH); } catch (_) {}

  const posts = JSON.parse(fs.readFileSync("today_posts.json", "utf8"));

  if (!process.env.FAL_KEY) throw new Error("FAL_KEY environment variable not set.");
  if (!process.env.KIE_API_KEY) throw new Error("KIE_API_KEY environment variable not set.");

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmpDir = "/tmp/tiktok_kie_frames";
  fs.mkdirSync(tmpDir, { recursive: true });

  const lines = buildScript(posts);
  console.log(`Script: ${lines.length} scene(s) —`, lines);

  // All scenes run at the same time, so the total wait is the slowest
  // scene, not the sum of all five (Dec 18 run: ~10 minutes back to back).
  const scenes = await Promise.all(lines.map((line, i) => getScene(line, i + 1, tmpDir)));
  const fallbackCount = scenes.filter(s => s.fallback).length;
  if (fallbackCount === scenes.length) {
    throw new Error(`Kie.ai did not finish any of the ${scenes.length} scenes — not posting an all-still video. See video_warning.json.`);
  }
  if (fallbackCount) console.warn(`${fallbackCount} of ${scenes.length} scene(s) used the still-image fallback.`);

  console.log("Rendering scenes with captions + watermark (free — local ffmpeg only)...");
  const finals = scenes.map((scene, i) => {
    const isLast = i === scenes.length - 1;
    return renderScene(scene, i + 1, tmpDir, isLast ? FINAL_SCENE_HOLD_SECONDS : 0);
  });

  console.log("Concatenating scenes (re-encoding for clean sync)...");
  const concatFile = `${tmpDir}/concat.txt`;
  fs.writeFileSync(concatFile, finals.map(f => `file '${f}'`).join("\n") + "\n");
  const concatOut = `${tmpDir}/concat_out.mp4`;
  execSync(
    ["ffmpeg -y", `-f concat -safe 0 -i "${concatFile}"`, "-c:v libx264 -preset fast -crf 23 -c:a aac", "-movflags +faststart", `"${concatOut}"`].join(" "),
    { stdio: "inherit" }
  );

  if (fs.existsSync(MUSIC_PATH)) {
    console.log("Mixing background music bed under narration...");
    execSync(
      [
        "ffmpeg -y",
        `-i "${concatOut}"`,
        `-stream_loop -1 -i "${MUSIC_PATH}"`,
        `-filter_complex "[1:a]volume=${MUSIC_VOLUME}[music];[0:a][music]amix=inputs=2:duration=first:dropout_transition=2[aout]"`,
        '-map 0:v -map "[aout]"',
        "-c:v copy -c:a aac -shortest",
        "-movflags +faststart",
        "today_tiktok.mp4"
      ].join(" "),
      { stdio: "inherit" }
    );
  } else {
    fs.copyFileSync(concatOut, "today_tiktok.mp4");
    console.log("No assets/bgmusic.mp3 in the repo — skipping music bed (narration-only, as before).");
  }

  console.log("Wrote today_tiktok.mp4 (Kie.ai style)");
}

main().catch(e => {
  if (!fs.existsSync(ERROR_LOG_PATH)) {
    writeErrorLog("unknown", null, e);
  }
  console.error(e);
  process.exit(1);
});
