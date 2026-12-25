/* ==========================================================================
 * LUREÍ boutique backend — Google Apps Script Web App
 *
 * DEPLOY
 *   1. Extensions > Apps Script in the bound spreadsheet, replace the
 *      project code with this file, Save.
 *   2. Deploy > Manage deployments > New version (keep the same /exec URL —
 *      clients use it verbatim, so the URL must not change).
 *
 * LOCK DOWN (recommended)
 *   Project Settings > Script Properties, add:
 *     ADMIN_API_KEY      — required for every admin write once set.
 *     ADMIN_EMAIL        — operator login for the signIn action.
 *     ADMIN_PASSWORD     — operator password for the signIn action.
 *   Until ADMIN_API_KEY is set, admin writes are accepted without a key so
 *   a fresh deploy works immediately; reads were already public by design.
 *
 * SCHEMA
 *   The Orders sheet uses its literal Title Case headers
 *   ("Order ID", "Customer Name", "Email", "Phone", "Items Purchased",
 *   "Total Amount", "Delivery Address", "Status", "Date"). Every lookup and
 *   write resolves headers dynamically and falls back across spellings
 *   (Title Case / camelCase / snake_case), so column order never matters
 *   and extra columns are ignored rather than clobbered.
 *
 * ACTIONS
 *   GET  (no action)            -> bare JSON array of order rows (storefront contract)
 *   GET  ?action=orders         -> same bare array
 *   GET  ?action=products       -> { products: [...] } ([] when no Products tab)
 *   GET  ?action=health         -> { ok, configured, orders, products }
 *   POST { action: "insertOrder", order }     -> public; flat fields also accepted
 *   POST { action: "signIn", email, password }-> { ok, session } (needs ADMIN_EMAIL/PASSWORD)
  *   POST admin actions (need apiKey once ADMIN_API_KEY is set):
  *        updateOrderStatus { orderId, status }
  *        updateDeliveryDate { orderId, date } -> { ok, orderId, date }
  *        deleteOrder       { orderId } -> { status: "success", deletedId, ok: true }
  *        archiveOrder      { order }   -> marks the row delivered
  *        addProduct / updateProduct / updateStock -> generic header-mapped writes
   *        deleteProduct     { id } -> removes the row from the "Products"
   *                            tab by Product ID (Recycle Bin permanent delete)
  *
  * SYNC CONTRACT (production hardening)
  *   Reads should be fetched with cache: 'no-store' plus a cache-buster
  *   (?_t=Date.now()) — Apps Script and proxies otherwise serve stale rows
  *   for seconds after an append/delete. Writes are idempotent by Order ID
  *   (delete/status/delivery-date resolve the row by ID, never by index), so
  *   a client-side 1-second retry after a lock/transient HTML error is safe
  *   and must not create duplicates.
  * ========================================================================== */

var ORDER_HEADERS = [
  "Order ID",
  "Customer Name",
  "Email",
  "Phone",
  "Items Purchased",
  "Total Amount",
  "Delivery Address",
  "Status",
  "Date",
];

/* Canonical header row for the "Products" tab. The tab is created on demand
   (see ensureProductsSheet_) the first time an admin publishes a product, so
   the spreadsheet needs no manual setup. Extra catalogue fields a product
   carries (Type, Badge, Stock, Images, Out Of Stock) are appended as
   additional columns only when present — the base schema stays exactly this. */
var PRODUCT_HEADERS = [
  "Product ID",
  "Title",
  "Price",
  "Category",
  "Image",
  "Description",
  "Date Added",
];

/* ============================ HTTP entry points ========================= */

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var action = params.action;
    if (action === "products") return out_({ products: readProducts_() });
    if (action === "health") {
      return out_({
        ok: true,
        configured: true,
        orders: countRows_(ordersSheet_()),
        products: countRows_(productsSheet_()),
      });
    }
    /* Default and explicit "orders": the storefront order-list contract is a
       bare JSON array of header-keyed rows. Kept byte-compatible on purpose. */
    return out_(readOrderRows_());
  } catch (err) {
    return out_({ error: String((err && err.message) || err) });
  }
}

function doPost(e) {
  try {
    var payload = {};
    try {
      payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    } catch (err) {
      return out_({ error: "Malformed JSON body" });
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) payload = {};
    /* Form-encoded posts (and the ?action= query the client always sends)
       fill in whatever the JSON body left out. Body values win. */
    var params = (e && e.parameter) || {};
    for (var k in params) {
      if (payload[k] === undefined) payload[k] = params[k];
    }
    var action = payload.action;
    try {
      /* Public: shoppers place orders. Missing action also inserts, preserving
         the original always-insert behaviour for bare payloads. */
      if (action === "insertOrder" || !action) {
        var record = insertOrder_(payload.order || payload);
        return out_({ ok: true, result: "success", order: record });
      }
      if (action === "signIn") {
        return out_({ ok: true, session: signIn_(payload.email, payload.password) });
      }
      if (!isAdmin_(payload.apiKey)) return out_({ error: "Unauthorized" });
      switch (action) {
        case "addProduct":
          return out_({ ok: true, product: addProduct_(payload.product || payload) });
        case "deleteProduct": {
          /* Recycle-bin Permanent Delete: removes the row from the "Products"
             tab by Product ID. Accepts every id spelling the clients send
             (id / productId / product_id / nested inside product) so a valid
             delete is never refused for a key-name mismatch. */
          var rawProduct = payload.product && typeof payload.product === "object" ? payload.product : null;
          var deleteProductId =
            payload.id !== undefined && payload.id !== null && payload.id !== ""
              ? payload.id
              : payload.productId !== undefined && payload.productId !== null && payload.productId !== ""
                ? payload.productId
                : payload.product_id !== undefined && payload.product_id !== null && payload.product_id !== ""
                  ? payload.product_id
                  : payload["Product ID"] !== undefined && payload["Product ID"] !== null && payload["Product ID"] !== ""
                    ? payload["Product ID"]
                    : rawProduct
                      ? rawProduct.id || rawProduct.productId || rawProduct.product_id || rawProduct["Product ID"] || ""
                      : "";
          var deletedProductId = deleteProduct_(deleteProductId);
          return out_({
            status: "success",
            deletedId: deletedProductId,
            ok: true,
            deleted: deletedProductId,
            message: "Product deleted successfully",
          });
        }
        case "updateProduct":
          return out_({ ok: true, product: updateProduct_(payload.product || payload) });
        case "updateStock": {
          var stocked = updateStock_(payload.id, payload.stock);
          return out_({ ok: true, id: stocked.id, stock: stocked.stock });
        }
        case "updateOrderStatus":
          return out_({ ok: true, order: updateOrderStatus_(payload.orderId, payload.status) });
        case "updateOrderPaymentStatus":
          /* Payment status is independent of fulfilment status, so it gets its
             own column/action. Accepts paymentStatus (canonical) or status so
             either spelling the client sends persists. */
          return out_({
            ok: true,
            order: updateOrderPaymentStatus_(
              payload.orderId,
              payload.paymentStatus !== undefined ? payload.paymentStatus : payload.status
            ),
          });
        case "updateDeliveryDate":
          return out_({
            ok: true,
            order: updateDeliveryDate_(payload.orderId, payload.date !== undefined ? payload.date : payload.deliveryDate),
          });
        case "deleteOrder": {
          /* Accepts every id spelling the clients send (orderId / order_id /
             id / "Order ID", or nested inside order) so a valid delete is
             never refused for a key-name mismatch. */
          var rawOrder = payload.order && typeof payload.order === "object" ? payload.order : null;
          var deleteId =
            payload.orderId !== undefined && payload.orderId !== null && payload.orderId !== ""
              ? payload.orderId
              : payload.order_id !== undefined && payload.order_id !== null && payload.order_id !== ""
                ? payload.order_id
                : payload.id !== undefined && payload.id !== null && payload.id !== ""
                  ? payload.id
                  : payload["Order ID"] !== undefined && payload["Order ID"] !== null && payload["Order ID"] !== ""
                    ? payload["Order ID"]
                    : rawOrder
                      ? rawOrder.orderId || rawOrder.order_id || rawOrder.id || rawOrder["Order ID"] || ""
                      : "";
          var deletedId = deleteOrder_(deleteId);
          return out_({
            status: "success",
            deletedId: deletedId,
            ok: true,
            deleted: deletedId,
            message: "Order deleted successfully",
          });
        }
        case "archiveOrder":
          return out_({ ok: true, order: archiveOrder_(payload.order || payload) });
        default:
          /* Unknown actions error instead of silently inserting — a mistyped
             action must never create a junk row. */
          return out_({ error: "Unknown action: " + action });
      }
    } catch (err) {
      return out_({ error: String((err && err.message) || err) });
    }
  } catch (err) {
    return out_({ error: String((err && err.message) || err) });
  }
}

/* ============================ infrastructure ============================ */

function out_(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function prop_(name, fallback) {
  try {
    var value = PropertiesService.getScriptProperties().getProperty(name);
    return value === null || value === undefined ? fallback : value;
  } catch (err) {
    return fallback;
  }
}

/* Open until the owner sets ADMIN_API_KEY (see header), then enforced.
   Reads stay public either way — that is the storefront's design.
   The comparison walks the expected key's full length regardless of the
   input, so a crafted key cannot probe the secret byte-by-byte through
   response timing. */
function isAdmin_(key) {
  var expected = prop_("ADMIN_API_KEY", "");
  if (!expected) return true;
  var given = String(key || "");
  var diff = expected.length ^ given.length;
  var length = Math.max(expected.length, given.length);
  for (var i = 0; i < length; i++) {
    diff |= (given.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function ss_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function ordersSheet_() {
  return ss_().getSheetByName("Orders") || ss_().getSheets()[0];
}

/* Null (not throw) when there is no Products tab — reads degrade to []. */
function productsSheet_() {
  var sheets = ss_().getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() === "Products") return sheets[i];
  }
  return null;
}

/* Get-or-create the "Products" tab, positioned directly after "Orders".
   A brand-new tab gets the canonical PRODUCT_HEADERS header row (bolded).
   An existing tab is left untouched — its own header order always wins, so
   legacy spreadsheets keep working. Returns the ready-to-write sheet. */
function ensureProductsSheet_() {
  var sheet = productsSheet_();
  if (sheet) {
    ensureProductHeaders_(sheet);
    return sheet;
  }
  var spreadsheet = ss_();
  var sheets = spreadsheet.getSheets();
  var insertAt = -1;
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() === "Orders") {
      insertAt = i + 1; /* right next to Orders */
      break;
    }
  }
  try {
    sheet =
      insertAt > -1 && insertAt <= sheets.length
        ? spreadsheet.insertSheet("Products", insertAt)
        : spreadsheet.insertSheet("Products");
  } catch (err) {
    sheet = spreadsheet.insertSheet("Products");
  }
  ensureProductHeaders_(sheet);
  return sheet;
}

/* Bootstrap the canonical header row on an empty Products tab only; an
   existing header row is never rewritten. */
function ensureProductHeaders_(sheet) {
  if (sheet.getLastRow() >= 1 && sheet.getLastColumn() >= 1) {
    var first = String(sheet.getRange(1, 1).getValue());
    if (first !== "") return; /* sheet already has its own header row */
  }
  sheet
    .getRange(1, 1, 1, PRODUCT_HEADERS.length)
    .setValues([PRODUCT_HEADERS]);
  sheet.getRange(1, 1, 1, PRODUCT_HEADERS.length).setFontWeight("bold");
}

function requireProducts_() {
  /* Was a hard throw when the tab was missing, which made the very first
     admin publish fail with 'No "Products" sheet in this spreadsheet.' The
     tab is now created on demand, so a fresh spreadsheet works immediately. */
  return ensureProductsSheet_();
}

function headers_(sheet) {
  if (!sheet || sheet.getLastRow() < 1 || sheet.getLastColumn() < 1) return [];
  return sheet
    .getRange(1, 1, 1, sheet.getLastColumn())
    .getValues()[0]
    .map(function (h) {
      return String(h);
    });
}

function columnIndex_(sheet, name) {
  var i = headers_(sheet).indexOf(name);
  return i === -1 ? -1 : i + 1;
}

/* First 1-based column matching any of the names, or -1. */
function columnByNames_(sheet, names) {
  for (var i = 0; i < names.length; i++) {
    var col = columnIndex_(sheet, names[i]);
    if (col !== -1) return col;
  }
  return -1;
}

function countRows_(sheet) {
  try {
    if (!sheet || sheet.getLastRow() < 2) return 0;
    return sheet.getLastRow() - 1;
  } catch (err) {
    return 0;
  }
}

/* First non-blank value across the spellings; 0/false survive (only
   undefined, null and "" fall through). Mirrors the dashboard reader. */
function pick_(obj, names, fallback) {
  for (var i = 0; i < names.length; i++) {
    var value = obj[names[i]];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return fallback;
}

function normalizeKey_(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/* Header-keyed row object straight from the sheet. */
function rowObject_(head, values) {
  var obj = {};
  for (var j = 0; j < head.length; j++) obj[head[j]] = values[j];
  return obj;
}

function findRowBy_(sheet, column, value) {
  var col = columnIndex_(sheet, column);
  if (col === -1) return null;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  /* Normalized comparison: both sides become trimmed, case-folded strings,
     so "LUREI-123 ", "lurei-123" and "LUREI-123" all match the same row.
     Case-sensitive misses used to surface as "No order with id" and the
     dashboard reported them as "database refused to delete". */
  var key = normalizeId_(value);
  if (!key) return null;
  var values = sheet.getRange(2, col, lastRow - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (normalizeId_(values[i][0]) === key) return i + 2;
  }
  return null;
}

/* Canonical ID form for every comparison in this file: trimmed and
   lowercased. Order IDs are case-insensitive identifiers (LUREI-123). */
function normalizeId_(value) {
  return String(value === undefined || value === null ? "" : value).trim().toLowerCase();
}

/* Resolves whichever identifier the caller has across every known spelling
   plus a Column A / Column B full-scan fallback for legacy sheets whose
   header differs from all of them. Comparison is normalized (trimmed +
   case-insensitive) on both sides. */
function findOrderRow_(sheet, id) {
  var key = normalizeId_(id);
  if (!key) return null;
  var names = ["Order ID", "OrderID", "Order Id", "ORDER ID", "order_id", "orderId", "ID", "id"];
  for (var n = 0; n < names.length; n++) {
    var row = findRowBy_(sheet, names[n], key);
    if (row) return row;
  }
  /* Last resort: scan columns A and B directly for legacy sheets whose
     header matches none of the spellings above. Normalized on both sides. */
  try {
    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var lastCol = Math.min(Math.max(sheet.getLastColumn(), 1), 2);
      var block = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
      for (var i = 0; i < block.length; i++) {
        for (var c = 0; c < block[i].length; c++) {
          if (normalizeId_(block[i][c]) === key) return i + 2;
        }
      }
    }
  } catch (err) {}
  return null;
}

function setCellByNames_(sheet, rowNumber, names, value) {
  var col = columnByNames_(sheet, names);
  if (col === -1) return false;
  sheet.getRange(rowNumber, col).setValue(value);
  return true;
}

/* Appends following the sheet's own header order; unknown layouts get the
   canonical order positionally. A missing Orders header row is bootstrapped
   (Orders tab only — never invent columns on an unknown sheet). */
function appendByHeaders_(sheet, record) {
  var head = headers_(sheet);
  if (!head.length) {
    if (sheet.getName() === "Orders") {
      sheet.appendRow(ORDER_HEADERS.slice());
      head = ORDER_HEADERS.slice();
    } else {
      sheet.appendRow(
        ORDER_HEADERS.map(function (h) {
          return record[h] === undefined || record[h] === null ? "" : record[h];
        })
      );
      return sheet.getLastRow();
    }
  }
  sheet.appendRow(
    head.map(function (h) {
      var value = record[h];
      if (value === undefined || value === null) {
        var alt = matchRecordKey_(record, h);
        value = alt === undefined || alt === null ? "" : alt;
      }
      return value;
    })
  );
  return sheet.getLastRow();
}

/* Case/punctuation-insensitive record lookup, so { totalAED } fills a
   "Total Amount" column and vice versa. */
function matchRecordKey_(record, header) {
  if (record[header] !== undefined) return record[header];
  var norm = normalizeKey_(header);
  for (var k in record) {
    if (normalizeKey_(k) === norm) return record[k];
  }
  return undefined;
}

/* ============================ orders ==================================== */

function readOrderRows_() {
  var sheet = ordersSheet_();
  var data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];
  var head = data[0].map(function (h) {
    return String(h);
  });
  var result = [];
  for (var i = 1; i < data.length; i++) {
    result.push(rowObject_(head, data[i]));
  }
  return result;
}

function insertOrder_(order) {
  return withLock_(function () {
    order = order && typeof order === "object" ? order : {};
    var items = pick_(order, ["items", "Items Purchased", "Items"], []);
    var total = Number(pick_(order, ["total", "totalAmount", "totalAED", "Total Amount"], 0));
    var record = {
      "Order ID":
        pick_(order, ["orderId", "order_id", "Order ID"], "") ||
        "LUREI-" + Math.floor(10000 + Math.random() * 90000),
      "Customer Name": pick_(order, ["customerName", "Customer Name", "customer", "name"], "N/A"),
      Email: pick_(order, ["email", "Email"], "N/A"),
      Phone: pick_(order, ["phone", "Phone"], "N/A"),
      "Items Purchased":
        typeof items === "object" ? JSON.stringify(items) : items === "" ? "N/A" : items,
      "Total Amount": isFinite(total) ? total : 0,
      "Delivery Address": pick_(
        order,
        ["address", "Delivery Address", "deliveryAddress", "Address"],
        "N/A"
      ),
      Status: pick_(order, ["status", "Status"], "Pending"),
      Date: pick_(order, ["date", "createdAt", "created_at", "Date"], new Date().toISOString()),
    };
    var sheet = ordersSheet_();
    var rowNumber = appendByHeaders_(sheet, record);
    record._row = rowNumber;
    return record;
  });
}

function updateOrderStatus_(orderId, status) {
  return withLock_(function () {
    var sheet = ordersSheet_();
    var row = findOrderRow_(sheet, orderId);
    if (!row) throw new Error("No order with id " + orderId);
    var next = status || "pending";
    if (!setCellByNames_(sheet, row, ["Status", "status"], next)) {
      throw new Error("No Status column on the Orders sheet.");
    }
    return { orderId: orderId, status: next };
  });
}

/* Payment-status writer for the dashboard's interactive PAYMENT pill.
   Deliberately separate from updateOrderStatus_ (the fulfilment Status column)
   so marking a payment Completed never changes delivery state, and vice versa.
   Creates the "Payment Status" header when an older sheet lacks it, so the
   write never fails with "No column" on legacy spreadsheets. */
function updateOrderPaymentStatus_(orderId, status) {
  return withLock_(function () {
    var key = String(orderId === undefined || orderId === null ? "" : orderId).trim();
    if (!key) throw new Error("updateOrderPaymentStatus needs an orderId.");
    /* Stored Title Case, matching the Status column convention and the
       dashboard's badge text. Anything not "completed" is Pending. */
    var raw = String(status === undefined || status === null ? "" : status).trim().toLowerCase();
    var next = raw === "completed" || raw === "paid" || raw === "complete" ? "Completed" : "Pending";
    var sheet = ordersSheet_();
    var row = findOrderRow_(sheet, key);
    if (!row) throw new Error("No order with id " + key);
    var col = columnByNames_(sheet, ["Payment Status", "payment_status", "PaymentState"]);
    if (col === -1) {
      var headerCol = sheet.getLastColumn() + 1;
      sheet.getRange(1, headerCol).setValue("Payment Status");
      col = headerCol;
    }
    sheet.getRange(row, col).setValue(next);
    return { orderId: key, paymentStatus: next };
  });
}

function deleteOrder_(orderId) {
  return withLock_(function () {
    /* ID-based, never index-based: row numbers shift after every delete, so
       the client always sends the Order ID and the row is re-resolved here
       at write time across all known ID columns (Order ID / OrderID / id /
       Column A/B fallback) with normalized comparison. On a match the row is
       deleted immediately and a clean success is returned — no strict
       post-delete blockers: the deleteRow call inside the script lock is
       authoritative, and a stale re-read must never convert a valid delete
       into a "refused" error for the dashboard. */
    var raw = String(orderId === undefined || orderId === null ? "" : orderId).trim();
    if (!raw) throw new Error("deleteOrder needs an orderId.");
    var sheet = ordersSheet_();
    var row = findOrderRow_(sheet, raw);
    if (!row) throw new Error("No order with id " + raw);
    sheet.deleteRow(row);
    SpreadsheetApp.flush();
    return String(raw);
  });
}

/* Requested-delivery-date writer for the dashboard's Req. Delivery chip.
   Creates the "Requested Delivery Date" header when an older sheet lacks it,
   so the write never fails with "No date column" on legacy spreadsheets. */
function updateDeliveryDate_(orderId, date) {
  return withLock_(function () {
    var key = String(orderId === undefined || orderId === null ? "" : orderId).trim();
    if (!key) throw new Error("updateDeliveryDate needs an orderId.");
    var next = String(date === undefined || date === null ? "" : date).trim();
    var sheet = ordersSheet_();
    var row = findOrderRow_(sheet, key);
    if (!row) throw new Error("No order with id " + key);
    var col = columnByNames_(sheet, ["Requested Delivery Date", "requested_delivery_date", "Delivery Date"]);
    if (col === -1) {
      var headerCol = sheet.getLastColumn() + 1;
      sheet.getRange(1, headerCol).setValue("Requested Delivery Date");
      col = headerCol;
    }
    sheet.getRange(row, col).setValue(next);
    return { orderId: key, date: next };
  });
}

/* The dashboard keeps the confirmed log itself; server-side filing just marks
   the live row delivered so a re-fetch never resurrects it as pending. */
function archiveOrder_(order) {
  return withLock_(function () {
    order = order && typeof order === "object" ? order : {};
    var orderId = pick_(order, ["orderId", "order_id", "Order ID"], "");
    if (!orderId) throw new Error("archiveOrder needs an orderId.");
    var sheet = ordersSheet_();
    var row = findOrderRow_(sheet, orderId);
    if (!row) throw new Error("No order with id " + orderId);
    setCellByNames_(sheet, row, ["Status", "status"], "delivered");
    return { orderId: orderId, status: "delivered" };
  });
}

/* ============================ products ================================== */

/* Server-side catalogue purity guard. Mirrors the client's dummy/junk rules
   so malformed, test, placeholder and legacy off-catalogue rows (apparel from
   an unrelated catalogue that leaked into a sheet/tab) are neither returned
   by product reads nor accepted by addProduct. The verified boutique carries
   jewellery only: earrings, rings, necklaces, bracelets, watches. */
var SHEETS_JUNK_LEGACY_PATTERN =
  /\b(kaftans?|co[-\s]?ord(?:\s+sets?)?|maxi\s+dress(?:es)?|thobe|abaya|saree)\b/i;
var SHEETS_JUNK_TITLE_PATTERN =
  /^[\s"'([{]*(test|testing|tester|test product|demo|demo product|dummy|dummy product|sample|sample product|example|example product|placeholder|untitled|new product|product name|product title|my product|default product|product|item|article|jewellery|jewelry|aaa+|asdf+|asdfgh|qwerty|tmp|temp|temporary)[\s\-–—_:.#,0-9)]*[\s"')\]}]*$/i;
var SHEETS_JUNK_TITLE_KEYWORD_PATTERN =
  /\b(test|testing|tester|dummy|placeholder|asdf|untitled|lorem ipsum)\b/i;
var SHEETS_JUNK_FLAG_PATTERN =
  /^(isTest|isTester|isDummy|isPlaceholder|isSample|isDemo|isExample)$/;
var SHEETS_JUNK_EXACT_TITLES = { "iiehiia": true, "ring": true };
var SHEETS_JUNK_BARE_TITLES = {
  "ring": true, "rings": true, "earring": true, "earrings": true,
  "necklace": true, "necklaces": true, "bracelet": true, "bracelets": true,
  "bangle": true, "bangles": true, "pendant": true, "pendants": true,
  "chain": true, "chains": true, "hoop": true, "hoops": true,
  "stud": true, "studs": true, "watch": true, "watches": true,
  "set": true, "dress": true
};
var SHEETS_JUNK_INITIALS_TITLES = { "mf": true, "al": true, "ob": true, "lp": true };

function sheetNormalizeTitle_(value) {
  return String(value === null || value === undefined ? "" : value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function sheetRowHasImage_(row) {
  var direct = pick_(row, ["Image", "image", "img", "image_url", "Image URL"], "");
  if (String(direct === null || direct === undefined ? "" : direct).trim() !== "") {
    return true;
  }
  var gallery = pick_(row, ["Images", "images", "Gallery", "gallery"], "");
  if (Array.isArray(gallery)) {
    for (var i = 0; i < gallery.length; i++) {
      if (String(gallery[i] === null || gallery[i] === undefined ? "" : gallery[i]).trim() !== "") {
        return true;
      }
    }
    return false;
  }
  return String(gallery === null || gallery === undefined ? "" : gallery).trim() !== "";
}

function sheetProductTitle_(row) {
  return String(
    pick_(row, ["Title", "title", "Product Name", "Name", "name"], "")
  ).trim();
}

function sheetsJunkReason_(row) {
  if (!row || typeof row !== "object") return "malformed product record";
  for (var key in row) {
    if (
      Object.prototype.hasOwnProperty.call(row, key) &&
      SHEETS_JUNK_FLAG_PATTERN.test(key) &&
      row[key] === true
    ) {
      return "flagged as test data (" + key + ")";
    }
  }
  var title = sheetProductTitle_(row);
  if (!title) return "missing product title";
  var legacyContext = [
    title,
    String(pick_(row, ["Type", "type", "kind"], "")),
    String(pick_(row, ["Category", "category", "filter"], "")),
  ].join(" ");
  if (SHEETS_JUNK_LEGACY_PATTERN.test(legacyContext)) {
    return "legacy non-catalogue item: " + title;
  }
  var titleKey = sheetNormalizeTitle_(title);
  if (titleKey && SHEETS_JUNK_EXACT_TITLES[titleKey]) {
    return "known junk test entry: " + title;
  }
  var description = String(
    pick_(row, ["Description", "description", "desc"], "")
  ).trim();
  if (
    titleKey &&
    (SHEETS_JUNK_BARE_TITLES[titleKey] || SHEETS_JUNK_INITIALS_TITLES[titleKey]) &&
    !sheetRowHasImage_(row) &&
    !description
  ) {
    return "bare category/initials title with no photo or description: " + title;
  }
  if (SHEETS_JUNK_TITLE_PATTERN.test(title)) return "generic seed title: " + title;
  if (SHEETS_JUNK_TITLE_KEYWORD_PATTERN.test(title)) {
    return "test keyword in title: " + title;
  }
  return "";
}

function isUsableProductRow_(row) {
  if (!row || typeof row !== "object") return false;
  if (sheetsJunkReason_(row)) return false;
  if (!sheetProductTitle_(row)) return false;
  var rawPrice = pick_(row, ["Price", "price", "Price (AED)"], "");
  var price = Number(
    String(rawPrice === null || rawPrice === undefined ? "" : rawPrice).replace(/[^0-9.-]/g, "")
  );
  return isFinite(price) && price > 0;
}

function readProducts_() {
  var sheet = productsSheet_();
  if (!sheet || sheet.getLastRow() < 1) return [];
  var head = headers_(sheet);
  if (!head.length) return [];
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  var result = [];
  for (var i = 0; i < data.length; i++) {
    var blank = true;
    for (var j = 0; j < data[i].length; j++) {
      if (data[i][j] !== "" && data[i][j] !== null) {
        blank = false;
        break;
      }
    }
    if (blank) continue;
    var row = rowObject_(head, data[i]);
    if (isUsableProductRow_(row)) result.push(row);
  }
  return result;
}

/* Maps any client payload (flat sheet row or full storefront product object)
   onto the canonical Products-tab column names. Category carries the
   storefront's shelving type (Earrings, Necklaces, Dresses…) — the field the
   owner picks in the editor — with the price-bucket value kept only as a
   fallback, so the tab reads like the boutique's own catalogue. */
/* Google Sheets caps a single cell at 50,000 characters. A Base64 photo is
   routinely larger, so writing it verbatim produces a TRUNCATED data URL —
   poison that renders as a broken image (and then the same shared fallback
   photo on every affected product). The spreadsheet is metadata, not blob
   storage: the authoritative copy of every photo lives in the browser's
   localStorage/IndexedDB mirrors. Any value over the safe limit is therefore
   dropped from the cell entirely (never truncated mid-stream), and the
   client re-fetches the real image from the on-device store. */
var SHEETS_TEXT_LIMIT = 45000;

function safeSheetText_(value) {
  if (value === null || value === undefined) return "";
  var text = String(value);
  return text.length > SHEETS_TEXT_LIMIT ? "" : text;
}

function buildProductRow_(product) {
  var type = pick_(product, ["type", "Type"], "");
  var category = pick_(product, ["category", "Category"], "");
  var images = pick_(product, ["images", "Images"], "");
  if (images && typeof images === "object" && images.length !== undefined) {
    images = Array.prototype.join.call(images, " | ");
  }
  return {
    "Product ID": String(pick_(product, ["id", "ID", "product_id", "Product ID"], "")),
    Title: pick_(product, ["title", "name", "Title", "Product Name"], ""),
    Price: pick_(product, ["price", "Price"], ""),
    Category: type !== "" && type !== undefined && type !== null ? type : category,
    Image: safeSheetText_(pick_(product, ["image", "Image"], "")),
    Description: safeSheetText_(pick_(product, ["description", "desc", "Description"], "")),
    "Date Added": pick_(
      product,
      ["dateAdded", "date_added", "Date Added", "Added"],
      new Date().toISOString()
    ),
    /* Extras — appended as columns only when the product actually carries
       them, so the base schema above stays exactly as documented. */
    Type: type,
    Badge: pick_(product, ["badge", "Badge"], ""),
    Stock: pick_(product, ["stock", "Stock"], ""),
    "Out Of Stock":
      pick_(product, ["outOfStock", "Out Of Stock"], false) === true ? "TRUE" : "",
    Images: safeSheetText_(images),
  };
}

/* Resolves an existing Products-tab row for a Product ID, trying the
   canonical header first and then the legacy spellings. Returns the row
   number or null. Mirrors findOrderRow_'s normalized comparison. */
function findProductRow_(sheet, id) {
  var names = ["Product ID", "ID", "id", "product_id", "ProductID"];
  for (var i = 0; i < names.length; i++) {
    var row = findRowBy_(sheet, names[i], id);
    if (row) return row;
  }
  return null;
}

function addProduct_(product) {
  return withLock_(function () {
    product = product && typeof product === "object" ? product : {};
    var sheet = ensureProductsSheet_();
    var record = buildProductRow_(product);

    /* Secure payload validation (mirrors the client's isUsable rule): a
       product without a name or a real price must never reach the tab —
       a junk row would surface in every storefront re-fetch forever. */
    if (!String(record.Title || "").trim()) {
      throw new Error("addProduct needs a product title.");
    }
    var price = Number(record.Price);
    if (!isFinite(price) || price <= 0) {
      throw new Error("addProduct needs a price above 0.");
    }
    var junkReason = sheetsJunkReason_(record);
    if (junkReason) {
      throw new Error("addProduct rejected (" + junkReason + ").");
    }

    /* Extra columns for non-empty extras, so a re-fetch from Sheets restores
       the full record (badge, stock, gallery, sold-out flag) instead of a
       lossy 7-field row. Only columns that carry data are created. */
    var extras = ["Type", "Badge", "Stock", "Out Of Stock", "Images"];
    for (var i = 0; i < extras.length; i++) {
      var value = record[extras[i]];
      if (value === undefined || value === null || value === "") continue;
      if (columnByNames_(sheet, [extras[i]]) === -1) {
        sheet.getRange(1, sheet.getLastColumn() + 1).setValue(extras[i]);
      }
    }

    var head = headers_(sheet);
    if (!head.length) {
      sheet
        .getRange(1, 1, 1, PRODUCT_HEADERS.length)
        .setValues([PRODUCT_HEADERS]);
      sheet.getRange(1, 1, 1, PRODUCT_HEADERS.length).setFontWeight("bold");
      head = PRODUCT_HEADERS.slice();
    }
    var row = head.map(function (h) {
      var value = matchRecordKey_(record, h);
      return value === undefined || value === null ? "" : value;
    });

    /* Idempotent by Product ID (the SYNC CONTRACT in the file header): a
       retried request updates the one row instead of duplicating it. A blank
       Product ID always appends — there is nothing to dedupe against. */
    var existingRow = record["Product ID"]
      ? findProductRow_(sheet, record["Product ID"])
      : null;
    if (existingRow) {
      sheet.getRange(existingRow, 1, 1, head.length).setValues([row]);
      SpreadsheetApp.flush();
      return rowObject_(head, sheet.getRange(existingRow, 1, 1, head.length).getValues()[0]);
    }
    sheet.appendRow(row);
    SpreadsheetApp.flush();
    return rowObject_(head, row);
  });
}

/* Recycle-bin Permanent Delete for the "Products" tab: resolves the row by
   Product ID (normalized comparison, legacy header spellings included) and
   deletes it. ID-based, never index-based — row numbers shift after every
   delete, so the row is always re-resolved at write time inside the script
   lock. Throws "No product with id" when the row does not exist; the client
   treats that as already-gone success, so retried requests stay idempotent. */
function deleteProduct_(id) {
  return withLock_(function () {
    var raw = String(id === undefined || id === null ? "" : id).trim();
    if (!raw) throw new Error("deleteProduct needs an id.");
    var sheet = requireProducts_();
    var row = findProductRow_(sheet, raw);
    if (!row) throw new Error("No product with id " + raw);
    sheet.deleteRow(row);
    SpreadsheetApp.flush();
    return raw;
  });
}

function updateProduct_(product) {
  return withLock_(function () {
    product = product && typeof product === "object" ? product : {};
    var id = pick_(product, ["id", "ID", "product_id", "Product ID"], "");
    if (!id) throw new Error("updateProduct needs an id.");
    var sheet = requireProducts_();
    var row = findRowBy_(sheet, "ID", id) || findRowBy_(sheet, "id", id);
    if (!row) {
      var head = headers_(sheet);
      for (var i = 0; i < head.length; i++) {
        if (normalizeKey_(head[i]) === "productid") {
          row = findRowBy_(sheet, head[i], id);
          if (row) break;
        }
      }
    }
    if (!row) throw new Error("No product with id " + id);
    var writeHead = headers_(sheet);
    for (var key in product) {
      for (var c = 0; c < writeHead.length; c++) {
        if (normalizeKey_(writeHead[c]) === normalizeKey_(key)) {
          /* Cell-limit guard: an oversized value (a Base64 photo) must be
             dropped, never truncated mid-stream into broken-image poison. */
          sheet.getRange(row, c + 1).setValue(safeSheetText_(product[key]));
          break;
        }
      }
    }
    var values = sheet.getRange(row, 1, 1, writeHead.length).getValues()[0];
    return rowObject_(writeHead, values);
  });
}

function updateStock_(id, stock) {
  return withLock_(function () {
    if (id === undefined || id === null || id === "") throw new Error("updateStock needs an id.");
    var sheet = requireProducts_();
    var row =
      findRowBy_(sheet, "ID", id) ||
      findRowBy_(sheet, "id", id) ||
      (function () {
        var head = headers_(sheet);
        for (var i = 0; i < head.length; i++) {
          if (normalizeKey_(head[i]) === "productid") return findRowBy_(sheet, head[i], id);
        }
        return null;
      })();
    if (!row) throw new Error("No product with id " + id);
    var next = Number(stock);
    if (!isFinite(next)) throw new Error("Stock must be a number.");
    if (!setCellByNames_(sheet, row, ["Stock", "stock", "quantity", "Quantity", "Qty", "inventory", "Inventory"], next)) {
      throw new Error("No stock column on the Products sheet.");
    }
    return { id: id, stock: next };
  });
}

/* ============================ auth ====================================== */

function signIn_(email, password) {
  var expectedEmail = prop_("ADMIN_EMAIL", "");
  var expectedPassword = prop_("ADMIN_PASSWORD", "");
  if (!expectedEmail || !expectedPassword) {
    throw new Error("Admin sign-in is not configured (ADMIN_EMAIL / ADMIN_PASSWORD).");
  }
  var emailOk =
    String(email || "")
      .trim()
      .toLowerCase() === expectedEmail.trim().toLowerCase();
  var passwordOk = String(password || "") === expectedPassword;
  if (!emailOk || !passwordOk) throw new Error("Invalid admin credentials.");
  return { role: "admin", email: expectedEmail };
}

/* Convenience entry point for a quick manual check from the Apps Script editor. */
function testConnection() {
  return JSON.stringify({
    orders: countRows_(ordersSheet_()),
    products: countRows_(productsSheet_()),
  });
}
