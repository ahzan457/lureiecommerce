#!/usr/bin/env node
/* ==========================================================================
 * Lurei deployment verification
 *
 * Checks both the direct Apps Script /exec endpoint and the Vercel relay
 * (/api/gas) using Node's fetch + URL so query strings are encoded safely.
 *
 * Usage:
 *   node scripts/verify-lurei.js
 *   powershell -ExecutionPolicy Bypass -File scripts/verify-lurei.ps1
 *
 * Optional env vars:
 *   LUREI_EXEC_URL          override the direct Apps Script /exec URL
 *   LUREI_SITE_URL          override https://lureiaccessories.vercel.app
 *   LUREI_RELAY_URL         override the relay URL (default: <site>/api/gas)
 *   LUREI_EXPECTED_VERSION  expected backend CODE_VERSION_ string
 *   LUREI_VERIFY_TIMEOUT_MS per-request timeout in ms (default 30000)
 *   LUREI_ADMIN_EMAIL / LUREI_ADMIN_PASSWORD
 *                           run the authenticated read-only suite via signIn
 *   LUREI_ADMIN_API_KEY     alternative to email/password for the admin suite
 *
 * The script never prints tokens, passwords, or API keys.
 * ========================================================================== */

"use strict";

const EXEC_URL =
  process.env.LUREI_EXEC_URL ||
  "https://script.google.com/macros/s/AKfycbyDQJa5eiimTNEDoDsuSpLvwDVJzLorWDyYoee9yvPi8qOJ2GVm89rA3OShjFCfY5S4/exec";
const SITE_URL = process.env.LUREI_SITE_URL || "https://lureiaccessories.vercel.app";
const RELAY_URL =
  process.env.LUREI_RELAY_URL || new URL("/api/gas", SITE_URL).toString();
const EXPECTED_VERSION =
  process.env.LUREI_EXPECTED_VERSION || "lurei-backend-2026-12-30-v10";
const TIMEOUT_MS =
  Number(process.env.LUREI_VERIFY_TIMEOUT_MS) > 0
    ? Number(process.env.LUREI_VERIFY_TIMEOUT_MS)
    : 30000;

const CANONICAL_PRODUCT_HEADERS = [
  "Product ID",
  "Title",
  "Price",
  "Category",
  "Image",
  "Description",
  "Date Added",
];
const CANONICAL_TABS = [
  "Orders",
  "Products",
  "Archived Orders",
  "Product Backups",
  "Deleted Records",
];

let passed = 0;
let failed = 0;
let skipped = 0;

function logPass(name, detail) {
  passed++;
  console.log("PASS  " + name + (detail ? " - " + detail : ""));
}

function logFail(name, detail) {
  failed++;
  console.log("FAIL  " + name + (detail ? " - " + detail : ""));
}

function logSkip(name, detail) {
  skipped++;
  console.log("SKIP  " + name + (detail ? " - " + detail : ""));
}

async function check(name, fn) {
  try {
    const detail = await fn();
    logPass(name, detail);
  } catch (error) {
    logFail(name, String((error && error.message) || error));
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function safeJsonSummary(result) {
  if (result.json && typeof result.json === "object") {
    const parts = [];
    if (result.json.ok !== undefined) parts.push("ok=" + result.json.ok);
    if (result.json.error) parts.push("error=" + String(result.json.error).slice(0, 140));
    else if (result.json.reason) parts.push("reason=" + result.json.reason);
    return parts.join(" ");
  }
  return "non-JSON response";
}

async function requestJson(baseUrl, options) {
  const opts = options || {};
  const method = opts.method || "GET";
  const query = Object.assign({}, opts.params || {});
  if (opts.action) query.action = opts.action;
  /* Cache-buster so neither the browser cache nor Apps Script serves a stale
     response after a write/self-heal. */
  query._t = String(Date.now());

  const url = new URL(baseUrl);
  Object.keys(query).forEach(function (key) {
    if (query[key] !== undefined && query[key] !== null) {
      url.searchParams.set(key, String(query[key]));
    }
  });

  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, TIMEOUT_MS);

  const headers = {
    Accept: "application/json",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };
  const init = {
    method,
    redirect: "follow",
    signal: controller.signal,
    headers,
  };
  if (method === "POST") {
    const body = Object.assign({}, opts.body || {});
    if (opts.action && body.action === undefined) body.action = opts.action;
    headers["Content-Type"] = "text/plain;charset=utf-8";
    init.body = JSON.stringify(body);
  }

  try {
    const response = await fetch(url.toString(), init);
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (error) {
      json = null;
    }
    return {
      status: response.status,
      json: json,
      text: text,
      contentType: response.headers.get("content-type") || "",
    };
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error("timed out after " + TIMEOUT_MS + "ms (" + method + " " + opts.action + ")");
    }
    const cause = error && error.cause && error.cause.message ? " (" + error.cause.message + ")" : "";
    throw new Error(
      "network error for " + method + " " + (opts.action || "request") + ": " +
        String((error && error.message) || error) + cause
    );
  } finally {
    clearTimeout(timer);
  }
}

function assertProductsPayload(label, result) {
  assert(
    result.status === 200,
    label + " HTTP " + result.status + " (" + safeJsonSummary(result) + ")"
  );
  assert(result.json && typeof result.json === "object", label + " did not return JSON");
  const json = result.json;
  assert(
    json.ok === true,
    label + " ok !== true (" + (json.error || json.reason || "unknown") + ")"
  );
  assert(!json.error, label + " returned error: " + json.error);
  assert(
    json.reason !== "no-products-sheet",
    label + ' still reports stale reason "no-products-sheet"'
  );
  assert(
    json.sheetName === "Products",
    label + ' sheetName is "' + json.sheetName + '" (expected "Products")'
  );
  assert(Array.isArray(json.headers), label + " headers missing");
  const headerSet = new Set(
    json.headers.map(function (h) {
      return String(h).trim().toLowerCase();
    })
  );
  const missingHeaders = CANONICAL_PRODUCT_HEADERS.filter(function (h) {
    return !headerSet.has(h.toLowerCase());
  });
  assert(
    missingHeaders.length === 0,
    label + " missing canonical headers: " + missingHeaders.join(", ")
  );
  assert(Array.isArray(json.sheetNames), label + " sheetNames missing");
  const sheetSet = new Set(json.sheetNames.map(String));
  const missingTabs = CANONICAL_TABS.filter(function (name) {
    return !sheetSet.has(name);
  });
  assert(
    missingTabs.length === 0,
    label + " missing canonical tabs: " + missingTabs.join(", ") +
      " (found: " + json.sheetNames.join(", ") + ")"
  );
  assert(
    typeof json.version === "string" && json.version === EXPECTED_VERSION,
    label + ' version is "' + json.version + '" (expected "' + EXPECTED_VERSION + '")'
  );
  assert(
    typeof json.revision === "number",
    label + " revision missing/not numeric"
  );
  assert(
    typeof json.skippedDeletedCount === "number",
    label + " skippedDeletedCount missing/not numeric"
  );
  assert(Array.isArray(json.deletedIds), label + " deletedIds missing");
  assert(Array.isArray(json.tombstones), label + " tombstones missing");
  assert(Array.isArray(json.products), label + " products missing");
  if (json.products.length) {
    const first = json.products[0];
    assert(
      first && first.id !== undefined && first.title && first.price !== undefined,
      label + " product shape invalid"
    );
  }
  return (
    json.usableCount +
    " usable / " +
    json.rowCount +
    " rows, " +
    json.sheetNames.length +
    " tabs, v=" +
    json.version +
    ", rev=" +
    json.revision
  );
}

function assertSafeAuthFailure(label, result, expectedStatuses) {
  assert(
    expectedStatuses.indexOf(result.status) !== -1,
    label + " HTTP " + result.status + " (expected " + expectedStatuses.join("/") + "; " +
      safeJsonSummary(result) + ")"
  );
  assert(result.json && typeof result.json === "object", label + " did not return JSON");
  assert(result.json.ok === false, label + " ok !== false");
  assert(
    result.json.error === "Invalid Admin Email or Password",
    label + ' error is "' + result.json.error + '" (expected "Invalid Admin Email or Password")'
  );
}

function assertUnauthorized(label, result, expectedStatus) {
  assert(
    result.status === expectedStatus,
    label + " HTTP " + result.status + " (expected " + expectedStatus + "; " +
      safeJsonSummary(result) + ")"
  );
  assert(result.json && typeof result.json === "object", label + " did not return JSON");
  assert(result.json.ok === false, label + " ok !== false");
  assert(
    typeof result.json.error === "string" && /unauthorized/i.test(result.json.error),
    label + ' error is "' + result.json.error + '" (expected Unauthorized)'
  );
}

function assertHealthPayload(label, result) {
  assert(result.status === 200, label + " HTTP " + result.status + " (" + safeJsonSummary(result) + ")");
  assert(result.json && typeof result.json === "object", label + " did not return JSON");
  const json = result.json;
  assert(json.ok === true, label + " ok !== true (" + (json.error || "unknown") + ")");
  assert(
    json.version === EXPECTED_VERSION,
    label + ' version is "' + json.version + '" (expected "' + EXPECTED_VERSION + '")'
  );
  assert(json.sheetName === "Products", label + ' sheetName is "' + json.sheetName + '"');
  assert(Array.isArray(json.headers), label + " headers missing");
  assert(Array.isArray(json.sheetNames), label + " sheetNames missing");
  const missingTabs = CANONICAL_TABS.filter(function (name) {
    return json.sheetNames.indexOf(name) === -1;
  });
  assert(missingTabs.length === 0, label + " missing tabs: " + missingTabs.join(", "));
  assert(typeof json.orders === "number", label + " orders count missing");
  assert(typeof json.products === "number", label + " products count missing");
  assert(typeof json.revision === "number", label + " revision missing");
  return (
    json.orders +
    " orders, " +
    json.products +
    " products, rev=" +
    json.revision
  );
}

async function main() {
  console.log("Lurei verification");
  console.log("  direct : " + EXEC_URL);
  console.log("  relay  : " + RELAY_URL);
  console.log("  version: " + EXPECTED_VERSION);
  console.log("  timeout: " + TIMEOUT_MS + "ms");
  console.log("");

  await check("direct /exec products (self-heal + canonical schema)", async function () {
    const result = await requestJson(EXEC_URL, { action: "products" });
    return assertProductsPayload("direct products", result);
  });

  await check("relay /api/gas products (self-heal + canonical schema)", async function () {
    const result = await requestJson(RELAY_URL, { action: "products" });
    return assertProductsPayload("relay products", result);
  });

  await check("direct /exec bad signIn -> safe error envelope", async function () {
    const result = await requestJson(EXEC_URL, {
      method: "POST",
      action: "signIn",
      body: {
        email: "verify-invalid@example.invalid",
        password: "not-a-real-password",
      },
    });
    assertSafeAuthFailure("direct signIn", result, [200, 400, 401]);
    return "HTTP " + result.status + ", rejected cleanly";
  });

  await check("relay /api/gas bad signIn -> HTTP 401 safe error", async function () {
    const result = await requestJson(RELAY_URL, {
      method: "POST",
      action: "signIn",
      body: {
        email: "verify-invalid@example.invalid",
        password: "not-a-real-password",
      },
    });
    assertSafeAuthFailure("relay signIn", result, [401]);
    return "HTTP 401, rejected cleanly";
  });

  await check("direct /exec health without key -> Unauthorized", async function () {
    const result = await requestJson(EXEC_URL, {
      method: "POST",
      action: "health",
      body: {},
    });
    assertUnauthorized("direct health", result, 200);
    return "HTTP 200, ok=false, Unauthorized";
  });

  await check("relay /api/gas health without key -> HTTP 401 Unauthorized", async function () {
    const result = await requestJson(RELAY_URL, {
      method: "POST",
      action: "health",
      body: {},
    });
    assertUnauthorized("relay health", result, 401);
    return "HTTP 401, ok=false, Unauthorized";
  });

  let adminApiKey = String(process.env.LUREI_ADMIN_API_KEY || "");
  const adminEmail = String(process.env.LUREI_ADMIN_EMAIL || "");
  const adminPassword = String(process.env.LUREI_ADMIN_PASSWORD || "");

  if (!adminApiKey && adminEmail && adminPassword) {
    await check("relay signIn with provided admin credentials", async function () {
      const result = await requestJson(RELAY_URL, {
        method: "POST",
        action: "signIn",
        body: { email: adminEmail, password: adminPassword },
      });
      assert(result.status === 200, "HTTP " + result.status + " (" + safeJsonSummary(result) + ")");
      assert(result.json && result.json.ok === true, safeJsonSummary(result));
      const session = result.json.session;
      assert(session && typeof session.token === "string" && session.token, "session token missing");
      assert(typeof session.expiresAt === "string" && session.expiresAt, "session expiresAt missing");
      adminApiKey = session.token;
      return "session issued for " + (session.email || adminEmail) + ", expires " + session.expiresAt;
    });
  }

  if (!adminApiKey) {
    logSkip(
      "authenticated admin suite (health/orders/archive/vault)",
      "set LUREI_ADMIN_EMAIL + LUREI_ADMIN_PASSWORD (or LUREI_ADMIN_API_KEY) to enable"
    );
  } else {
    await check("direct /exec health with admin key", async function () {
      const result = await requestJson(EXEC_URL, {
        method: "POST",
        action: "health",
        body: { apiKey: adminApiKey },
      });
      return assertHealthPayload("direct health", result);
    });

    await check("relay /api/gas health with admin key", async function () {
      const result = await requestJson(RELAY_URL, {
        method: "POST",
        action: "health",
        body: { apiKey: adminApiKey },
      });
      return assertHealthPayload("relay health", result);
    });

    await check("relay /api/gas orders read", async function () {
      const result = await requestJson(RELAY_URL, {
        method: "POST",
        action: "orders",
        body: { apiKey: adminApiKey },
      });
      assert(result.status === 200, "HTTP " + result.status + " (" + safeJsonSummary(result) + ")");
      assert(result.json && result.json.ok === true, safeJsonSummary(result));
      assert(Array.isArray(result.json.orders), "orders is not an array");
      assert(Array.isArray(result.json.deletedIds), "deletedIds missing");
      assert(Array.isArray(result.json.tombstones), "tombstones missing");
      assert(typeof result.json.revision === "number", "revision missing");
      return result.json.orders.length + " live order(s), rev=" + result.json.revision;
    });

    await check("relay /api/gas archived orders read", async function () {
      const result = await requestJson(RELAY_URL, {
        method: "POST",
        action: "listArchivedOrders",
        body: { apiKey: adminApiKey },
      });
      assert(result.status === 200, "HTTP " + result.status + " (" + safeJsonSummary(result) + ")");
      assert(result.json && result.json.ok === true, safeJsonSummary(result));
      assert(Array.isArray(result.json.archivedOrders), "archivedOrders is not an array");
      assert(Array.isArray(result.json.deletedIds), "deletedIds missing");
      assert(typeof result.json.revision === "number", "revision missing");
      return result.json.archivedOrders.length + " archived order(s), rev=" + result.json.revision;
    });

    await check("relay /api/gas product backups read (Vault)", async function () {
      const result = await requestJson(RELAY_URL, {
        method: "POST",
        action: "listProductBackups",
        body: { apiKey: adminApiKey },
      });
      assert(result.status === 200, "HTTP " + result.status + " (" + safeJsonSummary(result) + ")");
      assert(result.json && result.json.ok === true, safeJsonSummary(result));
      assert(Array.isArray(result.json.snapshots), "snapshots is not an array");
      assert(typeof result.json.revision === "number", "revision missing");
      return result.json.snapshots.length + " backup snapshot(s), rev=" + result.json.revision;
    });
  }

  console.log("");
  console.log(
    "Summary: " + passed + " passed, " + failed + " failed, " + skipped + " skipped"
  );
  process.exit(failed ? 1 : 0);
}

main().catch(function (error) {
  console.error("Verification crashed: " + String((error && error.message) || error));
  process.exit(1);
});
