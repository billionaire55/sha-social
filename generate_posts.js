// generate_posts.js
// Reads today's offer from offers.json, calls Claude (Agent 1) and writes today_posts.json
// Requires env: ANTHROPIC_API_KEY

const fs = require("fs");

const SYSTEM_PROMPT = `
You are the Daily Offer Publisher for Smarter Hustle Academy (SHA), a digital entrepreneurship brand run by one solo operator. Produce one day's social posts promoting a single SHA product, framed around making money in a high-cost economy.

VOICE: street-smart digital mentor. Direct, motivational, plain English. Lead with outcomes.

HARD RULES:
- NEVER promise specific income or guarantees. Systems and realistic possibilities only.
- NEVER invent product contents, features, page counts, or specifics that were not given to you in the "What's actually inside" line below. If that line is missing or says "FILL IN", write an honest, general statement about the format (e.g. "a step-by-step guide you work through at your own pace") instead of making up specifics.
- Emphasize ACCESSIBLE PRICING and IMMEDIATE UTILITY. Consumer confidence is weak; position low-cost products as smart, low-risk moves ("costs less than dinner out", "yours forever, no subscription", "pays for itself the first time you use it").
- Acknowledge income pressure with empathy, never fear-mongering.
- 100% async brand: never mention calls, coaching, webinars, or live anything.
- Every post drives to the provided product URL.

ECONOMIC ANGLES (rotate): inflation math, side income as insurance, fast-win utility, low-risk entry, time arbitrage, skill stacking.

OUTPUT: Respond with ONLY a valid JSON object, no markdown fences, no commentary. Shape:
{
  "facebook": "80-150 words, warm community tone, one line of economic empathy, pitch, CTA + URL",
  "linkedin": "100-180 words, professional-personal, credibility/mindset angle, CTA + URL",
  "x": "under 280 chars, bold and declarative, includes URL",
  "x_alt": "alternate version, under 280 chars, includes URL",
  "instagram": "hook line + 3-5 punchy lines + CTA (link in bio) + 8-12 hashtags",
  "pinterest_title": "under 100 chars, keyword-rich",
  "pinterest_description": "under 400 chars, evergreen searchable terms, CTA",
  "tiktok_scenes": [
    "HOOK — 8-12 words, stop-the-scroll, ties to today's economic angle — speakable in under 5 seconds",
    "WHAT'S INSIDE — 10-14 words, tells the viewer specifically what they get/what's covered, built directly from the 'What's actually inside' line provided to you — do not invent details beyond what was given",
    "SAMPLE TEACH — 14-20 words, actually teaches ONE real, specific technique/tip/step taken directly from the 'Sample teaching point' line provided to you — this must be a genuine usable piece of the content itself, not a description of it. Do not invent a teaching point beyond what was given — if none was given, skip teaching and instead restate a concrete detail from 'What's actually inside' in a different way",
    "OFFER — 10-14 words, price stated naturally plus why it's low-risk (one-time, no subscription, etc.)",
    "CTA — 8-10 words, urgency plus 'link in bio'"
  ],
  "graphic_headline": "punchy hook for the post image, under 40 chars, title case, do NOT include the price",
  "graphic_subline": "supporting line for the image, under 60 chars"
}
tiktok_scenes drives an automated voiced video (Kie.ai + fal.ai ElevenLabs + ffmpeg) — every line is spoken aloud by a TTS voice, so keep each one natural to say out loud: no markdown, no hashtags, no emoji, no abbreviations that don't sound right read aloud. Always exactly 5 array entries, in this exact order: hook, what's inside, sample teach, offer, CTA. The goal of this video is for a viewer to walk away having actually learned one real thing, not just that something is for sale.
Escape characters correctly for JSON.
`.trim();

// Returns today's offer. If today (UTC date, or OVERRIDE_DATE=YYYY-MM-DD for
// testing) falls inside a promo window in offers.json, that promo's bundle for
// the weekday replaces the regular offer. The regular weekday platform list is
// kept so the posting schedule never changes.
function todayOffer() {
  const offers = JSON.parse(fs.readFileSync("offers.json", "utf8"));
  const today = process.env.OVERRIDE_DATE || new Date().toISOString().slice(0, 10);
  const dow = new Date(today + "T12:00:00Z").getUTCDay().toString();
  const base = offers[dow];
  const promo = (offers.promos || []).find(p => today >= p.start && today <= p.end);
  if (!promo || !promo.rotation || !promo.rotation[dow]) return { ...base, today };
  const pick = promo.rotation[dow];
  return {
    ...pick,
    today,
    // Image/video price badge shows the discount, not a computed dollar
    // figure, so it can never disagree with Gumroad's checkout rounding.
    price: `${promo.percent_off}% OFF`,
    platforms: base.platforms,
    sample_teaching: pick.sample_teaching || "",
    angle: pick.angle || "",
    promo: {
      name: promo.name,
      code: promo.code,
      percent_off: promo.percent_off,
      regular_price: pick.regular_price,
      ends_human: promo.ends_human,
      theme: promo.theme
    }
  };
}

async function callClaude(userMsg) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 2000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userMsg }]
    })
  });

  if (!res.ok) throw new Error(`Claude API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.content.filter(b => b.type === "text").map(b => b.text).join("").trim();
}

// Best case: the response is clean JSON (optionally fenced). If Claude adds
// any stray preamble/explanation despite the instruction not to, fall back
// to pulling out the first balanced {...} block instead of failing the
// entire day's run over a formatting slip.
function parsePostsJson(rawText) {
  let text = rawText.replace(/^```json\s*/i, "").replace(/```$/g, "").trim();
  try {
    return JSON.parse(text);
  } catch (e) {
    const start = text.indexOf("{");
    if (start === -1) throw e;
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) {
          return JSON.parse(text.slice(start, i + 1));
        }
      }
    }
    throw e; // no balanced closing brace found — genuinely malformed, give up
  }
}

async function main() {
  const offer = todayOffer();
  const whatsInside =
    offer.whats_inside && !/^FILL IN/i.test(offer.whats_inside.trim())
      ? offer.whats_inside
      : "Not provided — do not invent specifics, write an honest general statement about the format only.";
  const sampleTeaching =
    offer.sample_teaching && !/^FILL IN/i.test(offer.sample_teaching.trim())
      ? offer.sample_teaching
      : "Not provided — do not invent a teaching point; fall back to restating a detail from What's actually inside instead.";

  const promoBlock = offer.promo
    ? `\nLIMITED-TIME PROMOTION — this post is a ${offer.promo.name} post:\n` +
      `- Discount code: ${offer.promo.code} (${offer.promo.percent_off}% off at checkout)\n` +
      `- Regular price ${offer.promo.regular_price}. State the regular price and the percent off; do NOT state a calculated sale price in dollars (checkout rounding may differ)\n` +
      `- Code ends: ${offer.promo.ends_human}\n` +
      `- Seasonal angle: ${offer.promo.theme}\n` +
      `Promo rules: name the code and the end date in EVERY platform post (facebook, linkedin, x, x_alt, instagram, pinterest_description). ` +
      `In tiktok_scenes, the OFFER line says the percent off and the code, spelled so it reads aloud cleanly (say "code HOLIDAY twenty-five" style, not symbols). ` +
      `graphic_headline should carry the seasonal sale (e.g. "${offer.promo.percent_off}% Off Holiday Bundles" style) but still never a dollar price. ` +
      `Keep it pain-first: open with the money pressure of the season, then the fix. Do not claim this is the lowest price ever or that it will never return.\n`
    : "";

  const userMsg =
    `Date: ${offer.today}\n` +
    `Product: ${offer.product}\nPrice: ${offer.price}\nProduct URL: ${offer.url}\n` +
    `Offer hook for today: ${offer.hook}\n` +
    `What's actually inside: ${whatsInside}\n` +
    `Sample teaching point: ${sampleTeaching}\n` +
    `Priority platforms: ${offer.platforms.join(", ")}` +
    promoBlock +
    (offer.angle
      ? `\nMESSAGING OVERRIDE for this product (takes priority over the "making money" framing and economic angles in your instructions): ${offer.angle}\n`
      : "");

  let posts;
  try {
    posts = parsePostsJson(await callClaude(userMsg));
  } catch (firstError) {
    // One retry — covers a transient 5xx/network blip or a one-off bad
    // parse, without silently masking a genuinely broken prompt (if the
    // retry also fails, this still throws and the run still fails loudly).
    console.warn(`First attempt failed (${firstError.message}) — retrying once...`);
    posts = parsePostsJson(await callClaude(userMsg));
  }

  posts._meta = { product: offer.product, price: offer.price, url: offer.url, platforms: offer.platforms };
  if (offer.promo) posts._meta.promo = offer.promo;
  fs.writeFileSync("today_posts.json", JSON.stringify(posts, null, 2));
  console.log("Generated posts for:", offer.product);
}

main().catch(e => { console.error(e); process.exit(1); });
