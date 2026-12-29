/* ==========================================================================
 * Lurei — same-origin Google Apps Script relay (Vercel serverless function)
 *
 * Why this exists:
 *   Google Apps Script /exec answers with a 302 redirect to
 *   script.googleusercontent.com. Some browsers block that cross-origin
 *   redirect/fetch chain from a Vercel deployment (CORS), which made admin
 *   sign-in and admin API calls fail with an unreadable "Failed to fetch".
 *   This function runs on the same origin as the site, follows the redirect
 *   server-side, and returns the Apps Script JSON response to the browser.
 *
 * Contract:
 *   GET  /api/gas?action=products
 *   POST /api/gas?action=signIn   (text/plain;charset=utf-8 JSON body)
 *   ...same query/body contract as the Apps Script Web App itself.
 *
 * Security:
 *   - Fixed upstream URL only (no user-supplied host/path => no SSRF/open proxy).
 *   - Redirects are followed only to allowlisted Google hosts over HTTPS.
 *   - Only the known Apps Script action names are relayed (query and body).
 *   - Request bodies and tokens are never logged.
 *   - Readable JSON only; never passes upstream HTML through; upstream
 *     refusals (HTTP failures, { error }, { ok: false }) map to 4xx/5xx and
 *     preserve the upstream error message.
 * ========================================================================== */

"use strict";

const https = require("https");
const http = require("http");

const UPSTREAM_URL =
  "https://script.google.com/macros/s/AKfycbyDQJa5eiimTNEDoDsuSpLvwDVJzLorWDyYoee9yvPi8qOJ2GVm89rA3OShjFCfY5S4/exec";
const CANONICAL_UPSTREAM = new URL(UPSTREAM_URL);

const UPSTREAM_ALLOWED_HOSTS = new Set(["script.google.com"]);
const REDIRECT_ALLOWED_HOSTS = new Set(["script.google.com", "googleusercontent.com"]);

const ALLOWED_ACTIONS = new Set([
  "products",
  "signIn",
  "insertOrder",
  "orders",
  "health",
  "addProduct",
  "updateProduct",
  "hostImage",
  "updateStock",
  "deleteProduct",
  "updateOrderStatus",
  "updateOrderPaymentStatus",
  "updateDeliveryDate",
  "deleteOrder",
  "archiveOrder",
  "archivedOrders",
  "listArchivedOrders",
  "restoreArchivedOrder",
  "removeArchivedOrder",
  "deleteArchivedOrder",
  "recordProductBackup",
  "listProductBackups",
  "deleteProductBackup",
  "verifyProduct",
  "restoreProductBackup",
  "restoreProduct",
  "seedProducts",
  "syncProducts",
]);

const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 5;

function sendJson(res, statusCode, body) {
  const safeStatus =
    Number.isInteger(statusCode) && statusCode >= 200 && statusCode <= 599
      ? statusCode
      : 502;
  const text = JSON.stringify(body);
  res.statusCode = safeStatus;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(text);
}

function redactUrl(value) {
  const raw = String(value || "");
  if (!raw) return "";
  try {
    const url = new URL(raw);
    ["apiKey", "key", "token", "password", "email", "user_content_key"].forEach((name) => {
      if (url.searchParams.has(name)) url.searchParams.set(name, "[redacted]");
    });
    return url.toString();
  } catch {
    return raw.replace(
      /([?&](?:apiKey|key|token|password|email|user_content_key)=)[^&#]*/gi,
      "$1[redacted]"
    );
  }
}

function isAllowedUpstreamUrl(parsedUrl, isInitial) {
  if (!parsedUrl || parsedUrl.protocol !== "https:") return false;
  if (parsedUrl.username || parsedUrl.password || parsedUrl.port) return false;

  const host = String(parsedUrl.hostname || "").toLowerCase();
  if (isInitial) {
    return (
      UPSTREAM_ALLOWED_HOSTS.has(host) &&
      parsedUrl.origin === CANONICAL_UPSTREAM.origin &&
      parsedUrl.pathname === CANONICAL_UPSTREAM.pathname
    );
  }

  if (REDIRECT_ALLOWED_HOSTS.has(host)) return true;
  return host.endsWith(".googleusercontent.com");
}

function isAuthMessage(message) {
  return /unauthorized|invalid admin (?:email or password|credentials)|invalid credentials|admin sign-in required|authentication required/i.test(
    String(message || "")
  );
}

function isNotFoundMessage(message) {
  return /not found|does not exist|no (?:order|product) with id/i.test(String(message || ""));
}

function isTransientMessage(message) {
  return /lock|timeout|timed out|quota|temporar|service unavailable|internal error|exception|spreadsheet|permission/i.test(
    String(message || "")
  );
}

/* Apps Script itself usually answers HTTP 200 even for refusals, so the JSON
   envelope is what determines the proper relay status code. */
function resolveStatus(upstreamStatus, parsedValue) {
  const hasObject = !!parsedValue && typeof parsedValue === "object" && !Array.isArray(parsedValue);
  const errorMessage =
    hasObject && typeof parsedValue.error === "string" ? parsedValue.error.trim() : "";
  const failure =
    hasObject &&
    (parsedValue.ok === false ||
      parsedValue.success === false ||
      parsedValue.status === "error" ||
      parsedValue.status === "fail");

  let baseStatus = Number(upstreamStatus);
  if (!Number.isInteger(baseStatus) || baseStatus < 200 || baseStatus > 599) baseStatus = 502;

  if (baseStatus >= 400) {
    if (baseStatus === 403 && isAuthMessage(errorMessage)) return 401;
    return baseStatus;
  }

  if (errorMessage || failure) {
    const message =
      errorMessage ||
      (hasObject && typeof parsedValue.message === "string" ? parsedValue.message.trim() : "");
    if (isAuthMessage(message)) return 401;
    if (isNotFoundMessage(message)) return 404;
    if (isTransientMessage(message)) return 503;
    return 400;
  }

  if (baseStatus < 200 || baseStatus >= 300) return 502;
  return baseStatus;
}

function readRequestBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body.toString("utf8"));
    if (typeof req.body === "string") return Promise.resolve(req.body);
    if (typeof req.body === "object") {
      /* Some runtimes pre-parse the body to {} for empty/non-JSON posts.
         Only trust it if there is actually no readable stream left. */
      if (Object.keys(req.body).length === 0 && req.readableEnded) {
        return Promise.resolve("");
      }
      return Promise.resolve(JSON.stringify(req.body));
    }
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_REQUEST_BYTES) {
        reject(new Error("Request body too large"));
        try {
          req.destroy();
        } catch {}
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (error) => reject(error));
  });
}

function requestUpstream(targetUrl, method, body, redirectsLeft, isInitial) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      reject(new Error("Invalid upstream URL"));
      return;
    }
    if (!isAllowedUpstreamUrl(parsedUrl, isInitial)) {
      reject(new Error("Upstream URL is not allowlisted"));
      return;
    }
    const lib = parsedUrl.protocol === "http:" ? http : https;
    const headers = {
      Accept: "application/json",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "User-Agent": "Lurei-GAS-Relay/1.0",
    };
    if (method === "POST" && body) {
      const byteLength = Buffer.byteLength(body, "utf8");
      headers["Content-Type"] = "text/plain;charset=utf-8";
      headers["Content-Length"] = String(byteLength);
    }

    const upstreamReq = lib.request(
      parsedUrl,
      { method, headers, timeout: UPSTREAM_TIMEOUT_MS },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 0;
        const location = upstreamRes.headers && upstreamRes.headers.location;
        if (
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
          location
        ) {
          upstreamRes.resume();
          if (redirectsLeft <= 0) {
            reject(new Error("Too many upstream redirects"));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, targetUrl).toString();
          } catch {
            reject(new Error("Invalid upstream redirect"));
            return;
          }
          let nextMethod = method;
          let nextBody = body;
          /* Apps Script's 302 redirect is followed as GET, matching browser
             and Node fetch semantics; 307/308 preserve the POST body. */
          if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
            nextMethod = "GET";
            nextBody = "";
          }
          requestUpstream(
            nextUrl,
            nextMethod,
            nextBody,
            redirectsLeft - 1,
            false
          ).then(resolve, reject);
          return;
        }

        const chunks = [];
        let total = 0;
        upstreamRes.on("data", (chunk) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.length;
          if (total > MAX_RESPONSE_BYTES) {
            upstreamReq.destroy(new Error("Upstream response too large"));
            return;
          }
          chunks.push(buffer);
        });
        upstreamRes.on("end", () => {
          resolve({
            status,
            headers: upstreamRes.headers || {},
            body: Buffer.concat(chunks),
            finalUrl: targetUrl,
          });
        });
        upstreamRes.on("error", reject);
      }
    );

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream request timed out"));
    });
    upstreamReq.on("error", reject);
    if (method === "POST" && body) upstreamReq.write(body);
    upstreamReq.end();
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    sendJson(res, 405, { ok: false, error: "Method not allowed" });
    return;
  }

  let incoming;
  try {
    incoming = new URL(req.url || "/api/gas", "https://lurei.local");
  } catch {
    sendJson(res, 400, { ok: false, error: "Malformed request URL" });
    return;
  }

  let rawBody = "";
  if (req.method === "POST") {
    try {
      rawBody = await readRequestBody(req);
    } catch (error) {
      sendJson(res, 413, {
        ok: false,
        error: String((error && error.message) || "Bad request body"),
      });
      return;
    }
  }

  let bodyAction = "";
  if (rawBody && rawBody.trim()) {
    try {
      const parsedBody = JSON.parse(rawBody);
      if (
        parsedBody &&
        typeof parsedBody === "object" &&
        !Array.isArray(parsedBody) &&
        parsedBody.action !== undefined &&
        parsedBody.action !== null
      ) {
        bodyAction = String(parsedBody.action).trim();
      }
    } catch {
      /* Leave malformed JSON for Apps Script to report as a JSON error;
         the query action (if valid) gates whether it is forwarded at all. */
    }
  }

  const queryAction = String(incoming.searchParams.get("action") || "").trim();
  if (bodyAction && !ALLOWED_ACTIONS.has(bodyAction)) {
    sendJson(res, 400, { ok: false, error: "Unknown or disallowed action" });
    return;
  }
  if (queryAction && bodyAction && queryAction !== bodyAction) {
    sendJson(res, 400, { ok: false, error: "Action mismatch between query and body" });
    return;
  }
  const action = queryAction || bodyAction;
  if (!action || !ALLOWED_ACTIONS.has(action)) {
    sendJson(res, 400, { ok: false, error: "Unknown or disallowed action" });
    return;
  }

  let upstream;
  try {
    upstream = new URL(UPSTREAM_URL);
  } catch {
    sendJson(res, 500, { ok: false, error: "Relay upstream URL is misconfigured" });
    return;
  }
  incoming.searchParams.forEach((value, key) => {
    upstream.searchParams.append(key, value);
  });
  if (!upstream.searchParams.has("action")) upstream.searchParams.set("action", action);
  /* Always bypass intermediate caches server-side too, not just in browsers. */
  if (!upstream.searchParams.has("_t")) upstream.searchParams.set("_t", String(Date.now()));

  const startedAt = Date.now();
  try {
    const result = await requestUpstream(
      upstream.toString(),
      req.method,
      req.method === "POST" ? rawBody : "",
      MAX_REDIRECTS,
      true
    );
    const contentType = String((result.headers && result.headers["content-type"]) || "");
    const bodyText = result.body.toString("utf8");
    const trimmed = bodyText.trim();
    const status = Number(result.status) || 0;
    const httpFailed = status < 200 || status >= 300;

    /* Parse JSON regardless of content type: Apps Script may label JSON as
       text/plain, and a relay must never pass opaque/HTML bytes through. */
    let parsed = null;
    let isJson = false;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
        isJson = true;
      } catch {
        isJson = false;
      }
    }

    if (!trimmed) {
      console.warn("[Lurei GAS relay] upstream returned an empty response", {
        action,
        method: req.method,
        status,
        finalUrl: redactUrl(result.finalUrl),
        contentType,
        durationMs: Date.now() - startedAt,
      });
      sendJson(res, httpFailed && status >= 400 && status <= 599 ? status : 502, {
        ok: false,
        error: "Apps Script returned an empty response through the relay.",
      });
      return;
    }

    if (!isJson) {
      const looksLikeHtml = /^\s*</.test(bodyText);
      console.warn("[Lurei GAS relay] upstream returned non-JSON", {
        action,
        method: req.method,
        status,
        finalUrl: redactUrl(result.finalUrl),
        contentType,
        looksLikeHtml,
        durationMs: Date.now() - startedAt,
      });
      sendJson(res, httpFailed && status >= 400 && status <= 599 ? status : 502, {
        ok: false,
        error: looksLikeHtml
          ? "Apps Script returned an unexpected HTML page. Confirm the Web App is deployed with access set to 'Anyone'."
          : "Apps Script returned an unexpected non-JSON response through the relay.",
      });
      return;
    }

    const outStatus = resolveStatus(status, parsed);

    console.info("[Lurei GAS relay]", {
      action,
      method: req.method,
      status,
      outStatus,
      finalUrl: redactUrl(result.finalUrl),
      contentType: contentType || "application/json",
      durationMs: Date.now() - startedAt,
    });

    sendJson(res, outStatus, parsed);
  } catch (error) {
    const message = String((error && error.message) || error || "Upstream request failed");
    const isTimeout = /timed out|timeout/i.test(message);
    const isAllowlist = /not allowlisted|Invalid upstream URL|Unsupported upstream protocol|Invalid upstream redirect/i.test(
      message
    );
    console.warn("[Lurei GAS relay] upstream failed", {
      action,
      method: req.method,
      error: message,
      durationMs: Date.now() - startedAt,
    });
    sendJson(res, isTimeout ? 504 : isAllowlist ? 502 : 502, {
      ok: false,
      error: isTimeout
        ? "Apps Script request timed out through the relay."
        : isAllowlist
          ? "Apps Script relay blocked a non-allowlisted upstream address."
          : "Could not reach Google Apps Script through the relay.",
    });
  }
};
