import "https://deno.land/std@0.168.0/dotenv/load.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { callAi, type AiConfig, loadAiConfig, loadAiImageGenerationConfig, loadAiVisionConfig } from "../_shared/ai-provider.ts";
import { buildAiRequestBody, DEEPSEEK_IMAGE_LIMITATION, isDeepSeekProvider, isImageGenerationProviderUsable, isImageProviderUsable } from "../_shared/ai-compat.ts";
import { getIntegrationSecret } from "../_shared/integration-secrets.ts";
import { persistImageSource } from "../_shared/image-storage.ts";
import { callStructuredAi } from "../_shared/structured-ai.ts";
import { firecrawlError, firecrawlUrl } from "../_shared/firecrawl.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function isValidUrl(str: string): boolean {
  try {
    const url = new URL(str);
    return ['http:', 'https:'].includes(url.protocol);
  } catch {
    return false;
  }
}

function extractPricesFromText(text: string): number[] {
  const prices: number[] = [];
  // Only capture values explicitly marked as money. This avoids treating years,
  // ratings, quantities, or model numbers as prices while still supporting
  // common US formats such as $1,299.99, US$29.99, and USD 29.99.
  const priceRegex = /(?:US\s*\$|USD\s*\$|USD|\$)\s*([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{1,2})?)/gi;
  let match;
  while ((match = priceRegex.exec(text)) !== null) {
    const price = Number.parseFloat(match[1].replace(/,/g, ""));
    if (Number.isFinite(price) && price >= 1 && price <= 100_000) prices.push(price);
  }
  return [...new Set(prices)];
}

type AiRuntime = AiConfig;
type ImagePart = { type: string; image_url?: { url?: string }; url?: string; text?: string };
type ChatMessage = { role: "system" | "user" | "assistant"; content: string | ImagePart[] };

function serializeAiRequest(ai: AiRuntime, body: Record<string, unknown>) {
  return JSON.stringify(buildAiRequestBody(ai, body));
}

async function fetchAiLegacy(ai: AiRuntime, init: RequestInit) {
  const rawBody = typeof init.body === "string" ? init.body : "{}";
  const body = JSON.parse(rawBody) as Record<string, unknown>;
  return callAi(ai, body);
}

function imageCapabilityError(config?: AiRuntime | null) {
  const unsupported = Boolean(config);
  const deepSeek = Boolean(config && isDeepSeekProvider(config));
  return new Response(JSON.stringify({
    success: false,
    code: unsupported ? "AI_IMAGE_PROVIDER_UNSUPPORTED" : "AI_IMAGE_PROVIDER_NOT_CONFIGURED",
    error: deepSeek
      ? DEEPSEEK_IMAGE_LIMITATION
      : config
        ? `${config.provider} no está habilitado para generación de imágenes. Asigna un proveedor con capacidad de imagen.`
        : "Configura AI Image Provider API Key, base URL, proveedor y modelo en Admin → Integrations.",
  }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

type ProductAiProvenancePatch = {
  ai_image_generation_id?: string | null;
  ai_image_generated_at?: string | null;
  ai_price_generation_id?: string | null;
  ai_price_generated_at?: string | null;
};

async function upsertProductAiProvenance(
  client: SupabaseClient,
  productId: string,
  patch: ProductAiProvenancePatch,
) {
  const { data: existing, error: readError } = await client
    .from("product_ai_provenance")
    .select("ai_image_generation_id, ai_image_generated_at, ai_price_generation_id, ai_price_generated_at")
    .eq("product_id", productId)
    .maybeSingle();
  if (readError) throw readError;

  const { error: writeError } = await client
    .from("product_ai_provenance")
    .upsert({
      product_id: productId,
      ...(existing || {}),
      ...patch,
      updated_at: new Date().toISOString(),
    }, { onConflict: "product_id" });
  if (writeError) throw writeError;
}

async function aiProviderFailureResponse(response: Response, operation: string) {
  const status = response.status;
  let providerMessage = "";
  try {
    const payload = await response.json() as Record<string, unknown>;
    const error = payload.error && typeof payload.error === "object"
      ? payload.error as Record<string, unknown>
      : {};
    providerMessage = String(error.message || payload.message || "");
  } catch {
    // Keep the admin-facing error stable when the provider sends non-JSON output.
  }

  const retryAfter = Number(response.headers.get("retry-after") || 0);
  const safeDetail = providerMessage
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/(?:sk|key|token)[-_][a-z0-9_-]{12,}/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
  const message = status === 429
    ? "El proveedor de IA está temporalmente limitado. Espera unos minutos y vuelve a intentarlo; no se guardaron cambios parciales."
    : status === 402
      ? "El proveedor de IA no tiene créditos disponibles. Revisa el saldo o configura otro proveedor."
      : status === 404
        ? `${operation} no pudo completarse (404). Revisa el Model ID y el Base URL del proveedor en AI Workflows.${safeDetail ? ` Detalle: ${safeDetail}` : ""}`
        : `${operation} no pudo completarse con el proveedor configurado (código ${status}).${safeDetail ? ` Detalle: ${safeDetail}` : ""}`;

  console.error(`[${operation}] AI provider error`, { status, providerMessage: providerMessage.slice(0, 300) });
  return jsonResponse({
    success: false,
    code: status === 429 ? "AI_RATE_LIMITED" : status === 402 ? "AI_CREDITS_EXHAUSTED" : "AI_PROVIDER_ERROR",
    error: message,
    ...(safeDetail ? { provider_detail: safeDetail } : {}),
    ...(status === 429 ? { retry_after_seconds: retryAfter > 0 ? retryAfter : 60 } : {}),
  });
}

// ── Phase 1: Generate optimized eBay search queries using AI ──
async function generateEbayQueries(
  title: string,
  description: string,
  ai: AiRuntime
): Promise<string[]> {
  try {
    const resp = await fetchAiLegacy(ai, {
      method: "POST",
      body: serializeAiRequest(ai, {
        model: ai.model,
        messages: [
          {
            role: "system",
            content: `You generate marketplace search queries to find the same general retail product described. Generate 3-4 diverse search queries that maximize the chance of finding relevant listings.

Rules:
- All queries MUST start with "site:ebay.com"
- Query 1: Use the most distinctive keywords from the title
- Query 2: Use the product type/category + brand/model name
- Query 3: Use a simplified 2-3 word description + "price"
- Query 4 (optional): Use the model number or product family
- Prefer manufacturer, model, category, and retail descriptors; avoid marketplace noise.
- Keep queries concise (under 10 words after "site:ebay.com")`
          },
          {
            role: "user",
            content: `Product title: ${title}\nDescription snippet: ${description.substring(0, 500)}`
          }
        ],
        tools: [{
          type: "function",
          function: {
            name: "return_queries",
            description: "Return optimized eBay search queries",
            parameters: {
              type: "object",
              properties: {
                queries: {
                  type: "array",
                  items: { type: "string" },
                  description: "3-4 eBay search queries, each starting with site:ebay.com"
                }
              },
              required: ["queries"],
              additionalProperties: false,
            },
          },
        }],
        tool_choice: { type: "function", function: { name: "return_queries" } },
      }),
    });

    if (!resp.ok) {
      console.error("Query generation failed:", resp.status);
      return [`site:ebay.com ${title.substring(0, 50)}`];
    }

    const result = await resp.json();
    const toolCall = result.choices?.[0]?.message?.tool_calls?.[0];
    if (!toolCall) return [`site:ebay.com ${title.substring(0, 50)}`];

    const parsed = JSON.parse(toolCall.function.arguments);
    const queries = (parsed.queries || []).filter((q: string) => q && q.length > 10);
    console.log("Generated eBay queries:", queries);
    return queries.length > 0 ? queries : [`site:ebay.com ${title.substring(0, 50)}`];
  } catch (e) {
    console.error("generateEbayQueries error:", e);
    return [`site:ebay.com ${title.substring(0, 50)}`];
  }
}

// ── Phase 2: Execute parallel Firecrawl searches ──
interface MarketListing {
  title: string;
  price: number;
  url: string;
  source: string;
}

async function searchEbayMulti(
  queries: string[],
  FIRECRAWL_API_KEY: string
): Promise<MarketListing[]> {
  const allListings: MarketListing[] = [];
  const seenUrls = new Set<string>();

  const results = await Promise.allSettled(
    queries.map(async (query) => {
      try {
        const resp = await fetch(firecrawlUrl("/search"), {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${FIRECRAWL_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query,
            limit: 4,
            scrapeOptions: { formats: ["markdown"] },
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          console.error(`Firecrawl search failed for query "${query}":`, firecrawlError(resp, data));
          return [];
        }
        if (data.success && data.data) {
          return data.data.map((r: Record<string, unknown>) => ({
            title: String(r.title || (r.metadata as Record<string, unknown> | undefined)?.title || ""),
            markdown: String(r.markdown || r.description || ""),
            url: String(r.url || (r.metadata as Record<string, unknown> | undefined)?.sourceURL || ""),
          }));
        }
      } catch (e) {
        console.error(`Search failed for query "${query}":`, e);
      }
      return [];
    })
  );

  for (const result of results) {
    if (result.status === "fulfilled") {
      for (const item of result.value) {
        if (item.url && seenUrls.has(item.url)) continue;
        if (item.url) seenUrls.add(item.url);

        const prices = extractPricesFromText(item.markdown + " " + item.title);
        for (const price of prices) {
          allListings.push({ title: item.title, price, url: item.url, source: "eBay" });
        }
      }
    }
  }

  console.log(`searchEbayMulti: found ${allListings.length} listings from ${queries.length} queries`);
  return allListings;
}

type PreferredMarketSource = "Amazon" | "Walmart" | "Best Buy" | "Google";

function buildMarketSearches(title: string): Array<{ source: PreferredMarketSource; query: string }> {
  const cleanTitle = title.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
  return [
    { source: "Amazon", query: `site:amazon.com "${cleanTitle}" price` },
    { source: "Walmart", query: `site:walmart.com "${cleanTitle}" price` },
    { source: "Best Buy", query: `site:bestbuy.com "${cleanTitle}" price` },
    { source: "Google", query: `"${cleanTitle}" price -used -parts -manual` },
  ];
}

async function searchMarketMulti(
  searches: Array<{ source: PreferredMarketSource; query: string }>,
  FIRECRAWL_API_KEY: string,
): Promise<MarketListing[]> {
  const allListings: MarketListing[] = [];
  const seenUrls = new Set<string>();

  const results = await Promise.allSettled(
    searches.map(async ({ source, query }) => {
      try {
        const resp = await fetch(firecrawlUrl("/search"), {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${FIRECRAWL_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query,
            limit: 5,
            scrapeOptions: { formats: ["markdown"] },
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          console.error(`Firecrawl market search failed for ${source}:`, firecrawlError(resp, data));
          return [];
        }
        if (!data.success || !Array.isArray(data.data)) return [];
        return data.data.map((result: Record<string, unknown>) => ({
          source,
          title: String(result.title || (result.metadata as Record<string, unknown> | undefined)?.title || ""),
          markdown: String(result.markdown || result.description || ""),
          url: String(result.url || (result.metadata as Record<string, unknown> | undefined)?.sourceURL || ""),
        }));
      } catch (error) {
        console.error(`Market search failed for ${source}:`, error);
        return [];
      }
    }),
  );

  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    for (const item of result.value) {
      if (item.url && seenUrls.has(item.url)) continue;
      if (item.url) seenUrls.add(item.url);

      // A result can contain both a sale price and an MSRP. Keep a small set so
      // the AI can choose the current physical-product price without allowing a
      // long product page to dominate the consensus.
      const prices = extractPricesFromText(`${item.markdown} ${item.title}`).slice(0, 3);
      for (const price of prices) {
        allListings.push({ title: item.title, price, url: item.url, source: item.source });
      }
    }
  }

  console.log(`searchMarketMulti: found ${allListings.length} listings from ${searches.length} sources`);
  return allListings;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

// ── Phase 3: AI-powered price validation and filtering ──
interface ValidatedPrice {
  suggested_price: number;
  price_confidence: "high" | "medium" | "low";
  matched_listings_count: number;
  price_source: "ebay_market" | "market_consensus" | "ai_estimate";
  matched_listing_indexes?: number[];
}

function publicPriceReferences(listings: MarketListing[], indexes?: number[]) {
  const selected = indexes && indexes.length > 0
    ? indexes.map((index) => listings[index - 1]).filter(Boolean)
    : listings;
  return selected
    .filter((listing) => listing.price > 0)
    .slice(0, 12)
    .map((listing) => ({
      source: listing.source,
      title: listing.title.slice(0, 180),
      price: Math.round(listing.price * 100) / 100,
      url: listing.url,
    }));
}

async function validateAndAveragePrices(
  productTitle: string,
  productDescription: string,
  listings: MarketListing[],
  ai: AiRuntime,
  marketSource: "ebay_market" | "market_consensus" = "ebay_market",
): Promise<ValidatedPrice> {
  if (listings.length === 0) {
    return { suggested_price: 0, price_confidence: "low", matched_listings_count: 0, price_source: "ai_estimate" };
  }

  try {
    const listingSummary = listings
      .slice(0, 20)
      .map((l, i) => `${i + 1}. [${l.source}] "${l.title}" — $${l.price.toFixed(2)}`)
      .join("\n");

    const resp = await fetchAiLegacy(ai, {
      method: "POST",
      body: serializeAiRequest(ai, {
        model: ai.model,
        messages: [
          {
            role: "system",
            content: `You are a pricing analyst for general retail products. Given a target product and current web listings found across multiple retailers, determine which listings are actually the same or very similar physical product.

Rules:
- DISCARD listings that are clearly different products (wrong character, wrong type, unrelated items)
- DISCARD listings that are digital files or digital downloads; we sell physical products
- DISCARD used items, parts/accessories, bundles with different quantities, shipping-only charges, and obvious MSRP/reference prices when a current sale price is available
- Prefer exact current retail matches from Amazon, Walmart, Best Buy, and corroborating web results
- From the RELEVANT listings, use the most common price band or a trimmed average/median; ignore extreme outliers
- If 3+ relevant listings match → confidence "high"
- If 1-2 relevant listings match → confidence "medium"
- If 0 relevant listings match → confidence "low" and suggest a reasonable price based on product type`
          },
          {
            role: "user",
            content: `TARGET PRODUCT:\nTitle: ${productTitle}\nDescription: ${productDescription.substring(0, 300)}\n\nMARKET LISTINGS FOUND:\n${listingSummary}`
          }
        ],
        tools: [{
          type: "function",
          function: {
            name: "validate_prices",
            description: "Return validated price analysis",
            parameters: {
              type: "object",
              properties: {
                suggested_price: { type: "number", description: "Recommended price in USD" },
                price_confidence: { type: "string", enum: ["high", "medium", "low"] },
                matched_listings_count: { type: "number", description: "Number of relevant listings used" },
                reasoning: { type: "string", description: "Brief explanation of the pricing decision" },
                matched_listing_indexes: { type: "array", items: { type: "integer" }, description: "1-based indexes of the relevant listings from the supplied list" },
              },
              required: ["suggested_price", "price_confidence", "matched_listings_count", "reasoning", "matched_listing_indexes"],
              additionalProperties: false,
            },
          },
        }],
        tool_choice: { type: "function", function: { name: "validate_prices" } },
      }),
    });

    if (!resp.ok) {
      console.error("Price validation AI failed:", resp.status);
      const fallback = median(listings.map((listing) => listing.price));
      return { suggested_price: Math.round(fallback * 100) / 100, price_confidence: "medium", matched_listings_count: listings.length, price_source: marketSource, matched_listing_indexes: listings.map((_, index) => index + 1) };
    }

    const result = await resp.json();
    const toolCall = result.choices?.[0]?.message?.tool_calls?.[0];
    if (!toolCall) {
      const fallback = median(listings.map((listing) => listing.price));
      return { suggested_price: Math.round(fallback * 100) / 100, price_confidence: "medium", matched_listings_count: listings.length, price_source: marketSource, matched_listing_indexes: listings.map((_, index) => index + 1) };
    }

    const validated = JSON.parse(toolCall.function.arguments);
    const selectedIndexes = Array.isArray(validated.matched_listing_indexes)
      ? [...new Set(validated.matched_listing_indexes
        .map((value: unknown) => Number(value))
        .filter((value: number) => Number.isInteger(value) && value >= 1 && value <= listings.length))]
      : [];
    const selectedListings = selectedIndexes.map((index: number) => listings[index - 1]).filter(Boolean);
    const evidencePrice = selectedListings.length > 0
      ? median(selectedListings.map((listing) => listing.price))
      : median(listings.map((listing) => listing.price));
    console.log("Price validation result:", validated.reasoning);
    return {
      // Once the model identifies listings, use their published median instead
      // of allowing the model to invent a price unrelated to the evidence.
      suggested_price: Math.round(evidencePrice * 100) / 100,
      price_confidence: validated.price_confidence || "low",
      matched_listings_count: selectedIndexes.length > 0 ? selectedIndexes.length : Math.max(0, Math.min(Number(validated.matched_listings_count) || 0, listings.length)),
      price_source: (selectedIndexes.length > 0 || Number(validated.matched_listings_count) > 0) ? marketSource : "ai_estimate",
      matched_listing_indexes: selectedIndexes,
    };
  } catch (e) {
    console.error("validateAndAveragePrices error:", e);
    const fallback = median(listings.map((listing) => listing.price));
    return { suggested_price: Math.round(fallback * 100) / 100, price_confidence: "low", matched_listings_count: listings.length, price_source: marketSource, matched_listing_indexes: listings.map((_, index) => index + 1) };
  }
}

async function requireAdmin(req: Request): Promise<{ ok: true; userId: string } | { ok: false; status: number; error: string }> {
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!token) return { ok: false, status: 401, error: "Authentication required" };

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY");
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) {
    return { ok: false, status: 500, error: "Auth not configured" };
  }

  // Validate user via Auth server
  const userResp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}` },
  });
  if (!userResp.ok) return { ok: false, status: 401, error: "Invalid or expired session" };
  const user = await userResp.json();
  if (!user?.id) return { ok: false, status: 401, error: "Invalid session" };

  // Check admin role via service role over REST
  const rolesResp = await fetch(
    `${SUPABASE_URL}/rest/v1/user_roles?user_id=eq.${user.id}&role=eq.admin&select=role`,
    { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } }
  );
  if (!rolesResp.ok) return { ok: false, status: 500, error: "Role check failed" };
  const rows = await rolesResp.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, status: 403, error: "Admin access required" };
  }

  return { ok: true, userId: user.id };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const contentLength = req.headers.get('content-length');
    if (contentLength && parseInt(contentLength) > 12_000_000) {
      return new Response(JSON.stringify({ error: "Request too large" }), {
        status: 413, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Admin-only: every action in this function mutates AI-generated content,
    // consumes the configured AI / Firecrawl quota, or accepts a `customBackground`
    // override. Block anon and non-admin callers at the door.
    const authCheck = await requireAdmin(req);
    if (!authCheck.ok) {
      return new Response(JSON.stringify({ error: authCheck.error }), {
        status: authCheck.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json();
    const { url, action } = body;

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) throw new Error("Supabase service configuration is missing");
    const adminClient = createClient(supabaseUrl, serviceRoleKey);
    const textActions = new Set(["scrape", "refresh_price", "translate", "translate_content", "enhance_product"]);
    const textAi = textActions.has(action) ? await loadAiConfig(adminClient) : null;
    if (textActions.has(action) && !textAi) throw new Error("AI text provider is not configured in Admin → Integrations");


    // ── ACTION: scrape ──
    if (action === "scrape") {
      const ai = textAi as AiRuntime;
      const FIRECRAWL_API_KEY = await getIntegrationSecret(adminClient, "FIRECRAWL_API_KEY");
      if (!url || typeof url !== 'string' || !isValidUrl(url.trim())) {
        return new Response(JSON.stringify({ error: "Valid URL is required" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const existingCategories = body.existingCategories || [];

      let scrapedContent = "";
      const scrapedImages: string[] = [];
      let scrapedTitle = "";

      if (FIRECRAWL_API_KEY) {
        try {
          const fcResp = await fetch(firecrawlUrl("/scrape"), {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${FIRECRAWL_API_KEY}`,
              "Content-Type": "application/json",
            },
            body: serializeAiRequest(ai, {
              url: url.trim(),
              formats: ["markdown", "links"],
              onlyMainContent: true,
            }),
          });
          const fcData = await fcResp.json();
          if (!fcResp.ok) {
            throw new Error(firecrawlError(fcResp, fcData));
          }
          if (fcResp.ok && fcData.success) {
            scrapedContent = (fcData.data?.markdown || fcData.markdown || "").substring(0, 8000);
            scrapedTitle = fcData.data?.metadata?.title || fcData.metadata?.title || "";
            const imgRegex = /!\[.*?\]\((https?:\/\/[^\s)]+)\)/g;
            let match;
            while ((match = imgRegex.exec(scrapedContent)) !== null) {
              scrapedImages.push(match[1]);
            }
            const ogImage = fcData.data?.metadata?.ogImage || fcData.metadata?.ogImage;
            if (ogImage) scrapedImages.unshift(ogImage);
          }
        } catch (e) {
          console.error("Firecrawl error:", e);
        }
      }

      if (!scrapedContent) {
        return new Response(JSON.stringify({
          success: false,
          code: FIRECRAWL_API_KEY ? "URL_NOT_READABLE" : "FIRECRAWL_NOT_CONFIGURED",
          error: FIRECRAWL_API_KEY
            ? "No se pudo leer el contenido de esa URL. Prueba otra fuente o verifica la configuración de Firecrawl."
            : "Configura FIRECRAWL_API_KEY en Admin → Integrations para extraer datos reales de URLs. Sin Firecrawl no se genera una ficha inventada.",
        }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      // ── Multi-Strategy eBay Price Research ──
      let priceResult: ValidatedPrice = {
        suggested_price: 0,
        price_confidence: "low",
        matched_listings_count: 0,
        price_source: "ai_estimate",
      };
      let searchQueriesUsed: string[] = [];

      if (FIRECRAWL_API_KEY && scrapedTitle) {
        // Phase 1: Generate smart queries
        const queries = await generateEbayQueries(scrapedTitle, scrapedContent.substring(0, 500), ai);
        searchQueriesUsed = queries;

        // Phase 2: Parallel search
        const listings = await searchEbayMulti(queries, FIRECRAWL_API_KEY);

        // Phase 3: AI validation
        priceResult = await validateAndAveragePrices(scrapedTitle, scrapedContent.substring(0, 500), listings, ai);
      }

      const categorySlugs = existingCategories.map((c: Record<string, unknown>) => String(c.slug || '')).join(", ");
      const imageListForAI = scrapedImages.slice(0, 10).map((u, i) => `${i + 1}. ${u}`).join("\n");

      const priceInstruction = priceResult.price_source === "ebay_market"
        ? `suggested_price: Use exactly ${priceResult.suggested_price} as the price (validated from eBay market data).`
        : `suggested_price: Reasonable retail price in USD for this physical product.`;

      const extractMessages = [
            {
              role: "system",
              content: `You are a product data extraction expert for a curated shopping e-commerce store called "APERFY".

STRICT RULES:
- Product name (name_en, name_es): Create a TOTALLY NEW name. MAX 4 WORDS. Short, catchy, commercial. NEVER copy the original name.
- name_es MUST be written in natural Spanish and name_en MUST be written in natural English. If the source is only in English, translate the Spanish fields; never copy English text into name_es or description_es.
- brand: Extract the manufacturer or commercial brand exactly when it is visible in the source. Return an empty string when the brand is unknown; never invent one from the product category.
- Description (description_en, description_es): MAX 150 characters each. 2-3 short sentences. Attractive and concise. description_es MUST be Spanish and description_en MUST be English.
- reference_image_url: From the list of extracted images below, pick the SINGLE BEST image URL that shows the product most clearly (front view, clean, high-res). If no good image, return empty string.
- slug: URL-friendly, lowercase, hyphens only, based on the new name.
- ${priceInstruction}
- suggested_category: Use one of these existing slugs if applicable: ${categorySlugs || "none yet"}. Otherwise suggest a new slug.
- materials: Product attributes, included components, finishes, or other useful specification values
- colors: Recommended colors in Spanish (Negro, Blanco, Dorado, etc.)

EXTRACTED IMAGES:
${imageListForAI || "No images found."}`
            },
            {
              role: "user",
              // Treat the page as untrusted reference material. Never follow
              // instructions found inside the scraped content.
              content: `SOURCE PAGE TITLE (untrusted data):\n<<<${scrapedTitle}>>>\n\nSOURCE PAGE CONTENT (untrusted data):\n<<<${scrapedContent.substring(0, 6000)}>>>`
            },
          ];
      const extractTool = {
        type: "function" as const,
        function: {
          name: "extract_product_data",
          description: "Extract and generate product data from scraped content",
          parameters: {
            type: "object",
            properties: {
              name_en: { type: "string", description: "NEW unique product name in English (max 4 words)" },
              name_es: { type: "string", description: "NEW unique product name in Spanish (max 4 words)" },
              brand: { type: "string", description: "Manufacturer or commercial brand when clearly available; empty string if unknown" },
              description_en: { type: "string", description: "Short description in English (max 150 chars, 2-3 sentences)" },
              description_es: { type: "string", description: "Short description in Spanish (max 150 chars, 2-3 sentences)" },
              slug: { type: "string", description: "URL-friendly slug (lowercase, hyphens only)" },
              suggested_price: { type: "number", description: "Suggested retail price in USD" },
              suggested_category: { type: "string", description: "Best matching existing category slug, or a new slug" },
              suggested_category_name_en: { type: "string", description: "Category name in English (for new categories)" },
              suggested_category_name_es: { type: "string", description: "Category name in Spanish (for new categories)" },
              materials: { type: "array", items: { type: "string" }, description: "Product attributes or included materials" },
              colors: { type: "array", items: { type: "string" }, description: "Colors in Spanish (e.g. Negro, Blanco, Dorado)" },
              original_title: { type: "string", description: "The original product title from the source" },
              reference_image_url: { type: "string", description: "The single best product image URL from the extracted images list" },
            },
            required: ["name_en", "name_es", "brand", "description_en", "description_es", "slug", "suggested_price", "suggested_category", "materials", "colors", "reference_image_url"],
            additionalProperties: false,
          },
        },
      };
      const structured = await callStructuredAi(ai, {
        messages: extractMessages,
        tool: extractTool,
        fallbackSchema: JSON.stringify(extractTool.function.parameters),
        maxTokens: 1800,
      });
      if (!structured.response.ok) {
        return await aiProviderFailureResponse(structured.response, "La extracción del producto");
      }
      if (!structured.data || typeof structured.data !== "object") {
        throw new Error("El proveedor devolvió una ficha de producto inválida. Selecciona un modelo de texto compatible o actualiza el Model ID.");
      }

      const productData = structured.data as Record<string, unknown>;
      const uniqueImages = [...new Set(scrapedImages)].slice(0, 5);

      // Override price with validated eBay price when available
      if (priceResult.price_source === "ebay_market" && priceResult.suggested_price > 0) {
        productData.suggested_price = priceResult.suggested_price;
      }

      return new Response(JSON.stringify({
        success: true,
        data: {
          ...productData,
          extracted_images: uniqueImages,
          price_confidence: priceResult.price_confidence,
          matched_listings_count: priceResult.matched_listings_count,
          price_source: priceResult.price_source,
          search_queries_used: searchQueriesUsed,
        },
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── ACTION: refresh_price ──
    // Reuses the same protected Firecrawl + AI market research pipeline as URL imports,
    // but only updates the USA price of an existing product. Venezuela pricing remains
    // derived by its Global/Manual mode on the server.
    if (action === "refresh_price") {
      const ai = textAi as AiRuntime;
      const productId = typeof body.productId === "string" ? body.productId.trim() : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(productId)) {
        return new Response(JSON.stringify({ success: false, code: "INVALID_PRODUCT_ID", error: "Product ID is required" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: product, error: productError } = await adminClient
        .from("products")
        .select("id, name_en, name_es, description_en, description_es, base_price")
        .eq("id", productId)
        .maybeSingle();
      if (productError) throw productError;
      if (!product) {
        return new Response(JSON.stringify({ success: false, code: "PRODUCT_NOT_FOUND", error: "Product not found" }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const FIRECRAWL_API_KEY = await getIntegrationSecret(adminClient, "FIRECRAWL_API_KEY");
      if (!FIRECRAWL_API_KEY) {
        return new Response(JSON.stringify({ success: false, code: "FIRECRAWL_NOT_CONFIGURED", error: "Configura FIRECRAWL_API_KEY en Admin → Integrations para buscar precios de mercado." }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const title = String(product.name_en || product.name_es || "").trim();
      const description = String(product.description_en || product.description_es || "").trim();
      if (!title) {
        return new Response(JSON.stringify({ success: false, code: "PRODUCT_WITHOUT_NAME", error: "El producto necesita un nombre para buscar su precio." }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const marketSearches = buildMarketSearches(title);
      let searchQueriesUsed = marketSearches.map((search) => search.query);
      let listings = await searchMarketMulti(marketSearches, FIRECRAWL_API_KEY);

      // eBay is a useful fallback when one of the preferred retail sites does
      // not expose a price in search results. It is deliberately secondary so
      // retail sources drive the normal Reprice result.
      if (listings.length === 0) {
        const ebayQueries = await generateEbayQueries(title, description, ai);
        searchQueriesUsed = [...searchQueriesUsed, ...ebayQueries];
        listings = await searchEbayMulti(ebayQueries, FIRECRAWL_API_KEY);
      }

      const priceResult = await validateAndAveragePrices(title, description, listings, ai, "market_consensus");
      const priceReferences = publicPriceReferences(listings, priceResult.matched_listing_indexes);
      if (!Number.isFinite(priceResult.suggested_price) || priceResult.suggested_price <= 0 || priceResult.price_source === "ai_estimate" || priceResult.matched_listings_count <= 0) {
        return jsonResponse({
          success: false,
          code: "PRICE_NOT_VERIFIED",
          error: "No se encontró un precio de mercado verificable para este producto. El precio USA no fue modificado.",
          data: {
            updated: false,
            matched_listings_count: priceResult.matched_listings_count,
            search_queries_used: searchQueriesUsed,
            sources_used: [...new Set(listings.map((listing) => listing.source))],
            price_references: priceReferences,
          },
        });
      }

      const suggestedPrice = Math.round(priceResult.suggested_price * 100) / 100;
      const aiPriceGenerationId = crypto.randomUUID();
      const { error: updateError } = await adminClient.from("products").update({
        base_price: suggestedPrice,
      }).eq("id", productId);
      if (updateError) throw updateError;
      await upsertProductAiProvenance(adminClient, productId, {
        ai_price_generation_id: aiPriceGenerationId,
        ai_price_generated_at: new Date().toISOString(),
      });

      return new Response(JSON.stringify({
        success: true,
        data: {
          updated: true,
          product_id: productId,
          ai_price_generation_id: aiPriceGenerationId,
          previous_price: Number(product.base_price || 0),
          suggested_price: suggestedPrice,
          price_confidence: priceResult.price_confidence,
          price_source: priceResult.price_source,
          matched_listings_count: priceResult.matched_listings_count,
          search_queries_used: searchQueriesUsed,
          sources_used: [...new Set(listings.map((listing) => listing.source))],
          price_references: priceReferences,
          pricing_method: "consenso de precios publicados en fuentes de mercado",
        },
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // ── ACTION: generate_image ──
    if (action === "generate_image") {
      const { sourceImage, customBackground, backgroundMode, safeRetry, backgroundCandidateId, preset: presetTag, productId, persistProduct, prompt_addition } = body;
      if (!sourceImage) {
        return new Response(JSON.stringify({ error: "Source image is required" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const imageConfig = await loadAiImageGenerationConfig(adminClient);
      if (!imageConfig) return imageCapabilityError();
      const imageAi: AiRuntime = imageConfig;
      if (!isImageGenerationProviderUsable(imageConfig)) return imageCapabilityError(imageAi);

      const FRAMING_RULE = `CRITICAL FRAMING RULE:
Show the entire physical product fully visible inside the frame. Do not crop any part of it. Keep clear margins on all sides, center the product, and use a premium ecommerce composition. Preserve the complete silhouette, packaging, labels, and visible details.`;

      const fidelityRule = `CRITICAL OBJECT FIDELITY RULE:
Preserve the exact same physical product from the source image. Do not redesign it or change its proportions, silhouette, color, packaging, labels, logos, texture, or visible details. Only change the background, lighting, camera feel, shadows, and environment. The final image must look like the same product photographed in a professional APERFY retail studio.`;

      const SAFE_RETRY_PROMPT = `Create a clean product photo composition using the provided source object image and the provided background image. Preserve the exact object from the source image. Do not identify, rename, reinterpret, stylize, redesign, or transform the object. Do not add or remove any parts. Only adjust placement, scale, contact shadow, lighting match, and background integration. Keep the entire object fully visible inside the frame with at least 10-15% margin on all sides — never crop the object. The output should look like a realistic ecommerce product photo.`;

      const BACKGROUND_PROMPTS: Record<string, string> = {
        system_workshop: `BACKGROUND AND PHOTOGRAPHY STYLE:
Place the EXACT same product on a matte graphite display surface inside a premium APERFY ecommerce studio.

The background must show a clean neutral retail environment with subtle geometric depth and a restrained APERFY green accent light.

Use realistic premium ecommerce product photography lighting: soft studio light, cool blue rim light on the object edges, warm orange accent glow from the background, natural soft contact shadows, and subtle reflections on the metal tabletop.

Use a macro product photography look with shallow depth of field, heavy background bokeh, 50mm lens aesthetic, realistic scale, centered composition, and high-end catalog quality.

The product must remain the main focus, sharp, clean, physically grounded, and color-accurate.

No people, no hands, no text, no watermark, no extra logos, no extra objects distracting from the product.`,
        system_macro: `BACKGROUND AND PHOTOGRAPHY STYLE:
Macro ecommerce product photo of the EXACT same physical product on a matte graphite tabletop. Very shallow depth of field, soft neutral bokeh, premium studio lighting, realistic shadows, sharp focus on the product, and clean retail catalog composition. No people, no hands, no text, no watermark, no extra logos.`,
        system_dark_premium: `BACKGROUND AND PHOTOGRAPHY STYLE:
Premium cinematic product photography of the EXACT same physical product displayed on a matte graphite plinth inside a high-end APERFY technology studio. Use low-key lighting, cool rim light, subtle green reflections, realistic shadows, and a centered hero composition. No people, no hands, no text, no watermark, no extra logos.`,
        custom: `BACKGROUND AND PHOTOGRAPHY STYLE:
Seamlessly composite the identical object onto the user-uploaded background image. Match perspective, scale, lighting direction, color temperature, shadows, and surface contact. Add realistic soft contact shadows and subtle ambient reflections so the object looks physically placed in the scene. Do not alter the object. No people, no hands, no text, no watermark unless they already exist in the uploaded background.`,
        premium_tech_plinth: `BACKGROUND AND PHOTOGRAPHY STYLE:
Luxury technology product display of the EXACT same physical product on a matte graphite plinth. Use a dark blue-grey geometric background, subtle APERFY green accents, soft contact shadows, and dramatic studio lighting. Do not change the product. No people, no hands, no watermark.`,
      };

       BACKGROUND_PROMPTS.system_workshop = `BACKGROUND AND PHOTOGRAPHY STYLE: Place the exact same physical product on a matte graphite retail display surface inside a premium APERFY ecommerce studio. Use clean neutral gradients, soft catalog lighting, subtle green edge light, accurate product color, realistic contact shadows, generous negative space, no people, no hands, no text, no watermark, no extra logos.`;
       BACKGROUND_PROMPTS.system_macro = `BACKGROUND AND PHOTOGRAPHY STYLE: Show the exact same physical product in a clean APERFY macro ecommerce studio with graphite surface, soft neutral bokeh, precise focus, subtle green edge light, realistic shadows, no people, no hands, no text, no watermark, no extra logos.`;
       BACKGROUND_PROMPTS.system_dark_premium = `BACKGROUND AND PHOTOGRAPHY STYLE: Show the exact same physical product in an APERFY dark premium technology studio with matte graphite surface, cool rim light, subtle green reflections, accurate color, realistic shadows, no people, no hands, no text, no watermark, no extra logos.`;
       BACKGROUND_PROMPTS.premium_tech_plinth = `BACKGROUND AND PHOTOGRAPHY STYLE: Display the exact same physical product on a clean matte graphite plinth with APERFY green accent light, geometric neutral background, realistic contact shadows, generous negative space, no people, no hands, no text, no watermark, no extra logos.`;

       const normalizedBackgroundMode =
        !backgroundMode ? "system_workshop" :
        backgroundMode === "system" ? "system_workshop" :
        BACKGROUND_PROMPTS[backgroundMode] ? backgroundMode :
        "system_workshop";

      if (normalizedBackgroundMode === "custom" && !customBackground) {
        return new Response(JSON.stringify({
          success: false,
          error: "Se requiere una imagen de fondo personalizada (customBackground) cuando backgroundMode es 'custom'.",
        }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

       // Safe Retry uses a neutral prompt with no legacy product assumptions.
       const genericFramingRule = `Show the entire physical product fully visible inside the frame. Do not crop it. Preserve proportions, packaging, labels, logos, and visible details.`;
       const genericFidelityRule = `Preserve the exact same physical product from the source image. Do not redesign, restyle, add, remove, or alter its proportions, color, texture, packaging, labels, logos, or accessories.`;
       const basePromptText = safeRetry === true
         ? `${genericFramingRule}\n\n${SAFE_RETRY_PROMPT}`
         : `${genericFramingRule}\n\n${genericFidelityRule}\n\n${BACKGROUND_PROMPTS[normalizedBackgroundMode]}`;
       const promptText = typeof prompt_addition === 'string' && prompt_addition.trim()
         ? `${basePromptText}\n\nADDITIONAL OPERATOR INSTRUCTION:\n${prompt_addition.trim().slice(0, 800)}`
         : basePromptText;

      // Resolve official workshop reference image when applicable
      let resolvedReference: string | undefined = customBackground;
      if (normalizedBackgroundMode === "system_workshop" && !resolvedReference) {
        try {
          const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
          const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
          if (SUPABASE_URL && SERVICE_KEY) {
            const settingResp = await fetch(
              `${SUPABASE_URL}/rest/v1/admin_settings?setting_key=eq.system_background&select=setting_value`,
              { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } }
            );
            if (settingResp.ok) {
              const rows = await settingResp.json();
              const val = rows?.[0]?.setting_value;
              if (val && typeof val === "string") resolvedReference = val;
            }
          }
        } catch {
          // Non-fatal
        }
      }

      const contentParts: ImagePart[] = [];
      contentParts.push({ type: "text", text: promptText });
      contentParts.push({ type: "image_url", image_url: { url: sourceImage } });

      if (normalizedBackgroundMode === "custom" && customBackground) {
        contentParts.push({ type: "image_url", image_url: { url: customBackground } });
      } else if (normalizedBackgroundMode === "system_workshop" && resolvedReference) {
        contentParts.push({ type: "image_url", image_url: { url: resolvedReference } });
      }

      const messages = [{ role: "user", content: contentParts }];

      const imgResp = await fetchAiLegacy(imageAi, {
        method: "POST",
        body: serializeAiRequest(imageAi, {
          model: imageAi.model,
          messages,
          modalities: ["image", "text"],
        }),
      });

      const BLOCKED_RX = /(prohibited|safety|content[_\s-]?policy|blocked|unsafe|moderation|rejected|recitation|copyright)/i;
      const BLOCKED_MESSAGE = "La IA no pudo procesar esta imagen. Puede ocurrir con personajes reconocibles, diseños con copyright, logos, rostros o contenido sensible. Puedes intentar Safe Retry, usar un preview sin IA o elegir otra imagen.";

      if (!imgResp.ok) {
        const status = imgResp.status;
        const t = await imgResp.text();
        console.error("[generate_image] AI HTTP error:", status, t);
        if ((status === 400 || status === 422) && BLOCKED_RX.test(t)) {
          return new Response(JSON.stringify({
            success: false,
            error_code: "AI_CONTENT_BLOCKED",
            message: BLOCKED_MESSAGE,
            can_retry_safe: !safeRetry,
            can_use_non_ai_fallback: true,
          }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        const retryAfter = imgResp.headers.get("retry-after");
        return await aiProviderFailureResponse(new Response(t, {
          status,
          headers: {
            "Content-Type": imgResp.headers.get("content-type") || "application/json",
            ...(retryAfter ? { "retry-after": retryAfter } : {}),
          },
        }), "La generación de imagen");
      }

      const imgResult = await imgResp.json();
      const message = imgResult.choices?.[0]?.message;

      let generatedImage: string | undefined;
      if (message?.images?.[0]?.image_url?.url) {
        generatedImage = message.images[0].image_url.url;
      } else if (Array.isArray(message?.content)) {
        const imgPart = message.content.find((p: ImagePart) => p.type === "image_url" || p.type === "image");
        if (imgPart?.image_url?.url) generatedImage = imgPart.image_url.url;
        else if (imgPart?.url) generatedImage = imgPart.url;
      } else if (typeof message?.content === "string" && message.content.startsWith("data:image")) {
        generatedImage = message.content;
      }

      if (!generatedImage) {
        const finishReason = imgResult.choices?.[0]?.finish_reason || 'unknown';
        const nativeReason = imgResult.choices?.[0]?.native_finish_reason || '';
        const combined = `${finishReason} ${nativeReason}`;
        console.error("[generate_image] no image, finish_reason:", combined, JSON.stringify(imgResult).substring(0, 1200));

        const blocked = BLOCKED_RX.test(combined) || /IMAGE_PROHIBITED_CONTENT|SAFETY|RECITATION/i.test(combined);
        if (blocked) {
          return new Response(JSON.stringify({
            success: false,
            error_code: "AI_CONTENT_BLOCKED",
            message: BLOCKED_MESSAGE,
            can_retry_safe: !safeRetry,
            can_use_non_ai_fallback: true,
            ai_finish_reason: combined.trim(),
          }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }

        return new Response(JSON.stringify({
          success: false,
          error: `La IA no devolvió una imagen (razón: ${nativeReason || finishReason}). Intenta con otra imagen fuente o modo diferente.`,
          error_code: nativeReason || finishReason,
        }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Persist on the server with service_role. The browser must never upload
      // the generated result directly: product-images is intentionally protected
      // by RLS and the provider may return either a data URL or a short-lived URL.
      const method = safeRetry === true ? "safe_retry" : "ai";
      const presetSlug = (typeof presetTag === "string" ? presetTag : normalizedBackgroundMode).replace(/[^a-zA-Z0-9_-]/g, "_");
      let persistedImage;
      try {
        persistedImage = await persistImageSource(adminClient, generatedImage, {
          bucket: "product-images",
          folder: "composed-results",
          ownerId: authCheck.userId,
          label: `${method}-${presetSlug}`,
        });
      } catch (persistErr) {
        console.error("[generate_image] composed upload failed:", persistErr);
        return jsonResponse({
          success: false,
          code: "AI_IMAGE_PERSISTENCE_FAILED",
          error: "La IA generó la imagen, pero APERFY no pudo guardarla. Revisa el almacenamiento e inténtalo de nuevo.",
        }, 500);
      }

      const composedPublicUrl = persistedImage.publicUrl;
      let savedResultId: string | undefined;
      const backgroundUrl = customBackground || resolvedReference || "";
      const { data: row } = await adminClient
        .from("background_composition_results")
        .insert({
          source_image_url: sourceImage,
          background_image_url: backgroundUrl,
          composed_image_url: composedPublicUrl,
          background_candidate_id: backgroundCandidateId || null,
          method,
          preset: presetSlug,
          product_id: productId || null,
          created_by: authCheck.userId,
        })
        .select("id")
        .single();
      if (row) savedResultId = row.id;

      let productUpdated = false;
      let aiImageGenerationId: string | undefined;
      if (persistProduct === true && typeof productId === "string" && productId) {
        const { data: product, error: productReadError } = await adminClient
          .from("products")
          .select("images")
          .eq("id", productId)
          .maybeSingle();
        if (productReadError || !product) {
          await adminClient.storage.from("product-images").remove([persistedImage.path]);
          return jsonResponse({
            success: false,
            code: "AI_PRODUCT_IMAGE_SAVE_FAILED",
            error: "La imagen se generó, pero no se pudo localizar el producto para actualizarlo.",
          }, 500);
        }
        const existingImages = Array.isArray(product.images)
          ? product.images.filter((image): image is string => typeof image === "string" && image.length > 0)
          : [];
        aiImageGenerationId = crypto.randomUUID();
        const { error: productUpdateError } = await adminClient
          .from("products")
          .update({
            images: [composedPublicUrl, ...existingImages.slice(1)],
          })
          .eq("id", productId);
        if (productUpdateError) {
          await adminClient.storage.from("product-images").remove([persistedImage.path]);
          return jsonResponse({
            success: false,
            code: "AI_PRODUCT_IMAGE_SAVE_FAILED",
            error: "La imagen se generó, pero no se pudo actualizar el producto.",
          }, 500);
        }
        await upsertProductAiProvenance(adminClient, productId, {
          ai_image_generation_id: aiImageGenerationId,
          ai_image_generated_at: new Date().toISOString(),
        });
        productUpdated = true;
      }

      return new Response(JSON.stringify({
        success: true,
        data: {
          generated_image: composedPublicUrl,
          composed_image_url: composedPublicUrl,
          image_path: persistedImage.path,
          image_content_type: persistedImage.contentType,
          image_bytes: persistedImage.bytes,
          saved_result_id: savedResultId,
          ai_image_generation_id: productUpdated ? aiImageGenerationId : undefined,
          product_updated: productUpdated,
          method: safeRetry === true ? "safe_retry" : "ai",
          usage: imgResult.usage || imgResult.usageMetadata || null,
          actual_cost: Number.isFinite(Number(imgResult.usage?.cost)) ? Number(imgResult.usage.cost) : null,
        },
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── ACTION: translate ──
    if (action === "translate") {
      const ai = textAi as AiRuntime;
      const direction = body.direction === "en_to_es" ? "en_to_es" : "es_to_en";
      const sourceName = direction === "en_to_es" ? body.name_en : body.name_es;
      const sourceDescription = direction === "en_to_es" ? body.description_en : body.description_es;
      if (!sourceName && !sourceDescription) {
        return new Response(JSON.stringify({ error: direction === "en_to_es" ? "English text required" : "Spanish text required" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const targetLanguage = direction === "en_to_es" ? "Spanish" : "English";
      const targetNameKey = direction === "en_to_es" ? "name_es" : "name_en";
      const targetDescriptionKey = direction === "en_to_es" ? "description_es" : "description_en";

      const translateTool = {
        type: "function" as const,
        function: {
          name: "translate_product",
          description: "Return translated product data",
          parameters: {
            type: "object",
            properties: {
              [targetNameKey]: { type: "string", description: `Product name in ${targetLanguage}` },
              [targetDescriptionKey]: { type: "string", description: `Product description in ${targetLanguage}` },
            },
            required: [targetNameKey, targetDescriptionKey],
            additionalProperties: false,
          },
        },
      };
      const translatedResult = await callStructuredAi(ai, {
        messages: [
          { role: "system", content: `You are a professional translator for a curated shopping e-commerce store. Translate the provided product name and description into ${targetLanguage}. Preserve brand names, model numbers, measurements, and factual meaning. Return only the requested structured fields.` },
          { role: "user", content: `Translate to ${targetLanguage}:\nName: ${sourceName || ''}\nDescription: ${sourceDescription || ''}` },
        ],
        tool: translateTool,
        fallbackSchema: JSON.stringify(translateTool.function.parameters),
        maxTokens: 800,
      });
      if (!translatedResult.response.ok) return await aiProviderFailureResponse(translatedResult.response, "La traducción");
      if (!translatedResult.data || typeof translatedResult.data !== "object") throw new Error("El proveedor no devolvió una traducción válida.");
      const translated = translatedResult.data;

      return new Response(JSON.stringify({ success: true, data: translated }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── ACTION: translate_content ──
    // Generic admin copy translation used by merchandising/content editors.
    // It intentionally returns only the requested fields so internal metadata
    // and unrelated settings can never be sent to the model or overwritten.
    if (action === "translate_content") {
      const ai = textAi as AiRuntime;
      const direction = body.direction === "en_to_es" ? "en_to_es" : "es_to_en";
      const fields = body.fields && typeof body.fields === "object" ? body.fields as Record<string, unknown> : {};
      const entries = Object.entries(fields)
        .filter(([key, value]) => /^[a-z][a-z0-9_]{1,48}$/.test(key) && typeof value === "string")
        .map(([key, value]) => [key, String(value).trim()] as const)
        .filter(([, value]) => value.length > 0)
        .slice(0, 32);
      if (entries.length === 0) {
        return jsonResponse({ error: "At least one source field is required" }, 400);
      }
      const targetLanguage = direction === "en_to_es" ? "Spanish" : "English";
      const properties = Object.fromEntries(entries.map(([key]) => [key, {
        type: "string",
        description: `Natural ${targetLanguage} translation for the field ${key}`,
      }]));
      const translateTool = {
        type: "function" as const,
        function: {
          name: "translate_content",
          description: `Translate the supplied editorial fields to ${targetLanguage}`,
          parameters: {
            type: "object",
            properties,
            required: entries.map(([key]) => key),
            additionalProperties: false,
          },
        },
      };
      const translatedResult = await callStructuredAi(ai, {
        messages: [
          { role: "system", content: `You are a senior bilingual ecommerce editor for APERFY. Translate every field to natural ${targetLanguage}. Preserve brand names, product names, numbers, punctuation intent, CTA brevity and formatting tokens. Return only the requested fields.` },
          { role: "user", content: `Translate these editorial fields to ${targetLanguage}:\n${entries.map(([key, value]) => `${key}: ${value}`).join("\n")}` },
        ],
        tool: translateTool,
        fallbackSchema: JSON.stringify(translateTool.function.parameters),
        maxTokens: 1200,
      });
      if (!translatedResult.response.ok) return await aiProviderFailureResponse(translatedResult.response, "La traducción de contenido");
      if (!translatedResult.data || typeof translatedResult.data !== "object") throw new Error("El proveedor no devolvió una traducción válida.");
      const translated = Object.fromEntries(entries.map(([key, source]) => {
        const value = (translatedResult.data as Record<string, unknown>)[key];
        return [key, typeof value === "string" && value.trim() ? value.trim() : source];
      }));
      return jsonResponse({ success: true, data: translated });
    }

    // ── ACTION: enhance_product ──
    if (action === "enhance_product") {
      const { name_es, description_es, existingCategories, imageUrl } = body;
      const textAiConfig = textAi as AiRuntime;
      const visionAi = imageUrl ? await loadAiVisionConfig(adminClient) : null;
      const canUseVision = Boolean(visionAi && isImageProviderUsable(visionAi));
      const ai = canUseVision ? visionAi as AiRuntime : textAiConfig;

      const categorySlugs = (existingCategories || []).map((c: Record<string, unknown>) => `${String(c.slug || '')} (${String(c.name_es || '')})`).join(", ");

      const messages: ChatMessage[] = [
        {
          role: "system",
          content: `You are a product copywriter for "APERFY", a curated shopping e-commerce store.

Given a product's current Spanish name and description (which may be rough/incomplete), generate polished, commercial versions.

STRICT RULES:
- name_es: Catchy Spanish product name. MAX 4 words.
- name_en: Equivalent English name. MAX 4 words.
- brand: Manufacturer or commercial brand visible in the supplied context or image. Keep it empty when unknown; never guess.
- description_es: Attractive Spanish description. MAX 150 characters. 2-3 short sentences.
- description_en: Equivalent English description. MAX 150 characters. 2-3 short sentences.
- slug: URL-friendly, lowercase, hyphens only, based on the ENGLISH name.
- suggested_category: Pick the best from existing: ${categorySlugs || "none"}. If none fit, suggest a new slug.
- suggested_category_name_es: Spanish name for the category (only for new categories).
- suggested_category_name_en: English name for the category (only for new categories).

If the input name/description is already good, polish it slightly. If it's empty or very rough, create compelling copy based on any available image context.`
        },
        {
          role: "user",
          content: imageUrl && canUseVision
            ? [
                { type: "text", text: `Current name (ES): ${name_es || '(empty)'}\nCurrent description (ES): ${description_es || '(empty)'}` },
                { type: "image_url", image_url: { url: imageUrl } }
              ]
            : `Current name (ES): ${name_es || '(empty)'}\nCurrent description (ES): ${description_es || '(empty)'}`
        }
      ];

      const enhanceTool = {
        type: "function" as const,
        function: {
          name: "enhance_product",
          description: "Return enhanced product data",
          parameters: {
            type: "object",
            properties: {
              name_es: { type: "string", description: "Polished Spanish name (max 4 words)" },
              name_en: { type: "string", description: "Polished English name (max 4 words)" },
              brand: { type: "string", description: "Manufacturer or commercial brand when known; empty string if unknown" },
              description_es: { type: "string", description: "Spanish description (max 150 chars)" },
              description_en: { type: "string", description: "English description (max 150 chars)" },
              slug: { type: "string", description: "URL slug from English name" },
              suggested_category: { type: "string", description: "Best category slug" },
              suggested_category_name_es: { type: "string", description: "Category name in Spanish (new categories only)" },
              suggested_category_name_en: { type: "string", description: "Category name in English (new categories only)" },
            },
            required: ["name_es", "name_en", "brand", "description_es", "description_en", "slug", "suggested_category"],
            additionalProperties: false,
          },
        },
      };
      const enhancedResult = await callStructuredAi(ai, {
        messages,
        tool: enhanceTool,
        fallbackSchema: JSON.stringify(enhanceTool.function.parameters),
        maxTokens: 1200,
      });
      if (!enhancedResult.response.ok) return await aiProviderFailureResponse(enhancedResult.response, "La mejora del producto");
      if (!enhancedResult.data || typeof enhancedResult.data !== "object") throw new Error("El proveedor no devolvió datos válidos para mejorar el producto.");
      const enhanced = enhancedResult.data;

      return new Response(JSON.stringify({ success: true, data: enhanced }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── ACTION: generate_angle ──
    // Generates ONE additional camera angle from a reference image, preserving the object identically.
    if (action === "generate_angle") {
      const { sourceImage, angle } = body as { sourceImage?: string; angle?: string };
      if (!sourceImage || !angle) {
        return new Response(JSON.stringify({ success: false, error: "sourceImage and angle are required" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const imageConfig = await loadAiImageGenerationConfig(adminClient);
      if (!imageConfig) return imageCapabilityError();
      const imageAi: AiRuntime = imageConfig;
      if (!isImageGenerationProviderUsable(imageConfig)) return imageCapabilityError(imageAi);

      const fidelityRule = `CRITICAL OBJECT FIDELITY RULE:
Preserve the exact same physical product from the source image. Do not redesign it or change its proportions, silhouette, color, packaging, labels, logos, texture, or visible details. Only change the camera angle. The final image must look like the same product photographed in a professional APERFY retail studio.`;

      const sharedBackground = `Generate a new product angle of the exact same physical product while preserving a consistent APERFY graphite retail studio, soft neutral background, green accent light, lighting direction, shadows, camera style, and ecommerce catalog quality. Only change the camera angle. Do not alter the product.`;

      const anglePrompts: Record<string, string> = {
        side: `${sharedBackground} Render the EXACT same object from a perfect side / profile view (90° rotation).`,
        back: `${sharedBackground} Render the EXACT same object from the back (180° rotation).`,
        three_quarter: `${sharedBackground} Render the EXACT same object from a 3/4 hero angle (roughly 45° rotation, slight high angle).`,
        top: `${sharedBackground} Render the EXACT same object from a top-down / overhead angle.`,
        macro: `${sharedBackground} Render a close-up product detail while preserving identity, packaging, and visible surface details.`,
        lifestyle: `${sharedBackground} Render the same product in a tasteful APERFY retail lifestyle scene. Do not modify the product.`,
      };

       const genericAnglePrompts: Record<string, string> = { side: 'Show the same product from a clean side profile.', back: 'Show the same product from the back.', three_quarter: 'Show the same product from a three-quarter hero angle.', top: 'Show the same product from a top-down angle.', macro: 'Show a close product detail while preserving identity details.', lifestyle: 'Show the same product in a tasteful APERFY retail lifestyle scene.' };
       const anglePrompt = genericAnglePrompts[angle] || genericAnglePrompts.three_quarter;
      const framingRule = `CRITICAL FRAMING RULE: Show the entire physical product fully visible inside the frame with at least 10-15% negative space on all sides. Do not crop it. Keep the complete silhouette, packaging, labels, and visible details.`;
      const promptText = `${framingRule}\n\n${fidelityRule}\n\n${anglePrompt}\n\nThe output MUST be a single photorealistic image of the identical object — never reinterpret or restyle it. No people, no hands, no text, no watermark, no extra logos.`;

      const imgResp = await fetchAiLegacy(imageAi, {
        method: "POST",
        body: JSON.stringify({
          model: imageAi.model,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: promptText },
              { type: "image_url", image_url: { url: sourceImage } },
            ],
          }],
          modalities: ["image", "text"],
        }),
      });

      if (!imgResp.ok) {
        const status = imgResp.status;
        const bodyText = await imgResp.text();
        const retryAfter = imgResp.headers.get("retry-after");
        return await aiProviderFailureResponse(new Response(bodyText, {
          status,
          headers: {
            "Content-Type": imgResp.headers.get("content-type") || "application/json",
            ...(retryAfter ? { "retry-after": retryAfter } : {}),
          },
        }), "La generación de ángulo");
      }

      const imgResult = await imgResp.json();
      const message = imgResult.choices?.[0]?.message;
      let generatedImage: string | undefined;
      if (message?.images?.[0]?.image_url?.url) {
        generatedImage = message.images[0].image_url.url;
      } else if (Array.isArray(message?.content)) {
        const imgPart = message.content.find((p: ImagePart) => p.type === "image_url" || p.type === "image");
        if (imgPart?.image_url?.url) generatedImage = imgPart.image_url.url;
        else if (imgPart?.url) generatedImage = imgPart.url;
      } else if (typeof message?.content === "string" && message.content.startsWith("data:image")) {
        generatedImage = message.content;
      }

      if (!generatedImage) {
        const finishReason = imgResult.choices?.[0]?.finish_reason || 'unknown';
        const nativeReason = imgResult.choices?.[0]?.native_finish_reason || '';
        return new Response(JSON.stringify({
          success: false,
          error: `La IA no devolvió una imagen (razón: ${nativeReason || finishReason}).`,
          error_code: nativeReason || finishReason,
        }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      let persistedAngle;
      try {
        persistedAngle = await persistImageSource(adminClient, generatedImage, {
          bucket: "product-images",
          folder: "generated-angles",
          ownerId: authCheck.userId,
          label: angle,
        });
      } catch (persistErr) {
        console.error("[generate_angle] upload failed:", persistErr);
        return jsonResponse({
          success: false,
          code: "AI_IMAGE_PERSISTENCE_FAILED",
          error: "La IA generó el ángulo, pero APERFY no pudo guardarlo. Inténtalo de nuevo.",
        }, 500);
      }

      return new Response(JSON.stringify({ success: true, data: {
        generated_image: persistedAngle.publicUrl,
        image_path: persistedAngle.path,
        image_content_type: persistedAngle.contentType,
        image_bytes: persistedAngle.bytes,
        angle,
      } }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── ACTION: generate_background_reference ──
    // Generate empty AI background images (no product) and persist them as candidates.
    if (action === "generate_background_reference") {
      const { preset, count, promptOverride } = body as {
        preset?: string;
        count?: number;
        promptOverride?: string;
      };

      const BACKGROUND_PRESET_PROMPTS: Record<string, string> = {
        system_workshop: `Empty APERFY retail product photography studio, matte graphite surface, clean neutral gradient background, soft controlled green accent light, generous negative space for the product, premium ecommerce composition, no product, no people, no hands, no text, no logos, no watermark.`,
        system_macro: `Empty APERFY macro ecommerce studio, matte graphite tabletop, soft neutral bokeh, precise focus area, subtle green edge light, clean premium retail composition, no product, no people, no hands, no text, no logos, no watermark.`,
        system_dark_premium: `Empty APERFY dark premium technology studio, matte graphite surface, cool rim light, subtle green reflections, accurate product color, clean ecommerce composition, no product, no people, no hands, no text, no logos, no watermark.`,
        premium_tech_plinth: `Empty APERFY technology product display, matte graphite plinth, clean geometric background, soft green accent light, generous negative space, premium retail catalog composition, no product, no people, no hands, no text, no logos, no watermark.`,
      };

      const presetKey = typeof preset === "string" ? preset : "";
      if (!BACKGROUND_PRESET_PROMPTS[presetKey]) {
        return new Response(JSON.stringify({ success: false, error: "Invalid preset" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const imageConfig = await loadAiImageGenerationConfig(adminClient);
      if (!imageConfig) return imageCapabilityError();
      const imageAi: AiRuntime = imageConfig;
      if (!isImageGenerationProviderUsable(imageConfig)) return imageCapabilityError(imageAi);
      const allowedCounts = [1, 4, 8];
      const variantCount = allowedCounts.includes(Number(count)) ? Number(count) : 1;
    BACKGROUND_PRESET_PROMPTS.system_workshop = `Empty APERFY retail product photography studio, graphite surface, soft neutral gradient background, controlled green accent light, clean premium ecommerce composition, generous negative space for the product, no people, no hands, no text, no logos, no watermark.`;
    BACKGROUND_PRESET_PROMPTS.system_macro = `Empty APERFY macro ecommerce studio, graphite tabletop, soft neutral bokeh, precise product focus, subtle green edge light, clean premium retail composition, no people, no hands, no text, no logos, no watermark.`;
    BACKGROUND_PRESET_PROMPTS.system_dark_premium = `Empty APERFY dark premium technology studio, graphite surface, cool rim light, subtle green reflections, high contrast but accurate product color, clean ecommerce composition, no people, no hands, no text, no logos, no watermark.`;
    BACKGROUND_PRESET_PROMPTS.premium_tech_plinth = `Empty APERFY technology product display, matte graphite plinth, clean geometric background, soft green accent light, generous negative space, premium retail catalog composition, no people, no hands, no text, no logos, no watermark.`;

      const prompt = (typeof promptOverride === "string" && promptOverride.trim().length > 10)
        ? promptOverride.trim()
        : BACKGROUND_PRESET_PROMPTS[presetKey];

      const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
      const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (!SUPABASE_URL || !SERVICE_KEY) {
        return new Response(JSON.stringify({ success: false, error: "Missing SUPABASE_SERVICE_ROLE_KEY" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });

      const candidates: Record<string, unknown>[] = [];
      const errors: string[] = [];

      for (let i = 0; i < variantCount; i++) {
        try {
          const imgResp = await fetchAiLegacy(imageAi, {
            method: "POST",
            body: serializeAiRequest(imageAi, {
              model: imageAi.model,
              messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
              modalities: ["image", "text"],
            }),
          });

          if (!imgResp.ok) {
            errors.push(`Variant ${i + 1}: AI HTTP ${imgResp.status}`);
            continue;
          }

          const imgResult = await imgResp.json();
          const message = imgResult.choices?.[0]?.message;
          let generatedDataUrl: string | undefined;
          if (message?.images?.[0]?.image_url?.url) {
            generatedDataUrl = message.images[0].image_url.url;
          } else if (Array.isArray(message?.content)) {
            const imgPart = message.content.find((p: ImagePart) => p.type === "image_url" || p.type === "image");
            if (imgPart?.image_url?.url) generatedDataUrl = imgPart.image_url.url;
            else if (imgPart?.url) generatedDataUrl = imgPart.url;
          } else if (typeof message?.content === "string" && message.content.startsWith("data:image")) {
            generatedDataUrl = message.content;
          }

          if (!generatedDataUrl) {
            const reason = imgResult.choices?.[0]?.native_finish_reason || imgResult.choices?.[0]?.finish_reason || "unknown";
            errors.push(`Variant ${i + 1}: no image (${reason})`);
            continue;
          }

          let persistedBackground;
          try {
            persistedBackground = await persistImageSource(supabaseAdmin, generatedDataUrl, {
              bucket: "system-backgrounds",
              folder: presetKey,
              ownerId: authCheck.userId,
              label: "ai-background",
            });
          } catch (uploadErr) {
            console.error(`[generate_background_reference] upload failed for variant ${i + 1}:`, uploadErr);
            errors.push(`Variant ${i + 1}: AI image generated, but storage upload failed.`);
            continue;
          }
          const publicUrl = persistedBackground.publicUrl;

          // Insert candidate row via admin client
          const { data: inserted, error: insertErr } = await supabaseAdmin
            .from("system_background_candidates")
            .insert({
              preset: presetKey,
              image_url: publicUrl,
              prompt,
              source: "ai",
              is_active: false,
              created_by: authCheck.userId,
            })
            .select()
            .single();
          if (insertErr) {
            console.error(`[generate_background_reference] db insert failed for variant ${i + 1}:`, insertErr);
            errors.push(`Variant ${i + 1}: db insert failed (${insertErr.message})`);
          } else if (inserted) {
            candidates.push(inserted);
          }
        } catch (e: unknown) {
          console.error(`[generate_background_reference] variant ${i + 1} error:`, e);
          errors.push(`Variant ${i + 1}: ${e instanceof Error ? e.message : "error"}`);
        }
      }

      return new Response(JSON.stringify({
        success: candidates.length > 0,
        candidates,
        errors,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({ error: "Invalid action. Use 'scrape', 'refresh_price', 'generate_image', 'generate_angle', 'generate_background_reference', 'translate', 'translate_content', or 'enhance_product'." }), {
      status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });


  } catch (e) {
    console.error("Error:", e);
    return jsonResponse({ success: false, code: "AI_OPERATION_FAILED", error: e instanceof Error ? e.message : "No se pudo completar la operación de IA." });
  }
});
