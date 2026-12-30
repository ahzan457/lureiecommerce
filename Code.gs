/* ==========================================================================
 * LUREÍ boutique backend — Google Apps Script Web App
 *
 * DEPLOY
 *   1. Extensions > Apps Script in the bound spreadsheet, replace the
 *      project code with this file, Save.
 *   2. Deploy > Manage deployments > New version (keep the same /exec URL —
 *      clients use it verbatim, so the URL must not change).
 *
 * LOCK DOWN (required)
 *   Project Settings > Script Properties, add:
 *     ADMIN_API_KEY      — server signing secret, required by every admin
 *                          read/write/delete/sync action. A successful signIn
 *                          issues a short-lived HMAC token signed with it.
 *     ADMIN_EMAIL        — operator login for the signIn action.
 *     ADMIN_PASSWORD     — operator password for the signIn action.
 *     ADMIN_SESSION_TTL_SECONDS — optional token lifetime (default 7200,
 *                          clamped to 300..86400).
 *     SPREADSHEET_ID     — optional; resolved safely on every run. When
 *                          present and accessible it is used; otherwise the
 *                          active bound spreadsheet is used (and
 *                          SPREADSHEET_ID is updated to its ID); otherwise a
 *                          new Drive spreadsheet named
 *                          "Lurei Backend Database" is created and its ID is
 *                          saved here automatically. The Drive OAuth scope in
 *                          appsscript.json is required for that auto-create.
 *   Fail-closed: until the key and credentials are configured, every admin
 *   endpoint and signIn refuses. Public by design: action=products and
 *   insertOrder only (accepted by both doGet and doPost).
 *
 * SCHEMA
 *   On first access the spreadsheet is initialized under the script lock:
 *   missing canonical tabs (Orders, Products, Archived Orders, Product
 *   Backups, Deleted Records) are created and missing canonical headers are
 *   appended non-destructively. No rows are ever seeded automatically; the
 *   database starts with headers only (0 rows) until real writes arrive.
 *   A blank default "Sheet1" on a fresh workbook is renamed to "Orders".
 *   The Orders sheet uses its literal Title Case headers
 *   ("Order ID", "Customer Name", "Email", "Phone", "Items Purchased",
 *   "Total Amount", "Delivery Address", "Status", "Date"). Every lookup and
 *   write resolves headers dynamically and falls back across spellings
 *   (Title Case / camelCase / snake_case), so column order never matters
 *   and extra columns are ignored rather than clobbered.
 *   The Products sheet is resolved flexibly: exact "Products" tab, then
 *   normalized catalogue/inventory/shop aliases, then a header-signature
 *   scan (id/sku + title/name + price/aed + image/img/imageUrl). Headers are
 *   alias-aware on reads and writes. Rows are validated server-side against
 *   the 50-row verified catalogue allowlist (id / canonical assets/products
 *   image) plus schema checks for title, type, category, price <= 10000 and
 *   integer stock 0..1000000. Only explicitly inactive rows (status/active
 *   flags = inactive/disabled/archived/deleted/hidden/draft/trash/0/no/
 *   false, or archived/deleted/hidden/draft flags true) are skipped; blank
 *   status and sold-out rows stay visible. Invalid/junk/apparel/extreme rows
 *   are never returned or written.
 *
 * ACTIONS (identical dispatcher for doGet and doPost)
 *   action=products       -> { ok:true, products: [...], sheetName, rowCount,
 *                            usableCount, rejectedCount,
 *                            skippedInactiveCount, rejectedSamples, reason,
 *                            message, source, sheetNames, headers }
 *                            (public, allowlisted; explicit empty sheet is a
 *                            verified 0-row response, not a transport error)
 *   action=insertOrder    -> public; POST JSON { order } or flat fields
 *   action=signIn         -> { ok:true, session:{ role, email, token,
 *                            expiresAt } } or bad credentials
 *                            { ok:false, error:"Invalid Admin Email or Password" }
 *   action=orders / health / default GET -> apiKey (runtime token) required
 *   Admin mutations (apiKey required in body/query):
 *        updateOrderStatus { orderId, status }
 *        updateOrderPaymentStatus { orderId, paymentStatus }
 *        updateDeliveryDate { orderId, date } -> { ok, orderId, date }
 *        deleteOrder       { orderId } -> archives a full snapshot into
 *                            Archived Orders, deletes the live row, and records
 *                            the order tombstone
 *        archiveOrder      { order }   -> upserts full Order Snapshot JSON into
 *                            Archived Orders and marks the live row delivered
 *        restoreArchivedOrder { orderId } -> restores an archived snapshot to
 *                            the live Orders tab and clears its live tombstone
 *        removeArchivedOrder { orderId } -> rollback-only removal of an
 *                            archived row (does not create a tombstone)
 *        deleteArchivedOrder { orderId } -> permanent delete: removes archived
 *                            and live rows and tombstones both record types
 *        deleteProductBackup { snapshotId } -> explicit permanent deletion of
 *                            one Product Backups snapshot row
 *        addProduct / updateProduct / updateStock -> verified allowlist writes
 *        deleteProduct     { id } -> removes the row from the "Products"
 *                            tab by Product ID (Recycle Bin permanent delete)
 *        seedProducts      { products? } (admin only; adds missing verified
 *                            rows, never overwrites existing rows, idempotent)
 *        syncProducts      { products? } (admin only; upserts verified rows,
 *                            updates existing rows and adds missing ones)
 *                            Both use verifiedSeedRows_() when no payload
 *                            rows are supplied and never seed fake/dummy rows.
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

/* Confirmed Monthly Report entries live in their own "Archived Orders" tab so
   deleting the live Orders row (the moment an order is filed) never loses the
   sale, and a second device sees the same confirmed log. */
var ARCHIVED_ORDER_HEADERS = [
  "Order ID",
  "Customer Name",
  "Email",
  "Phone",
  "Items Purchased",
  "Total Amount",
  "Delivery Address",
  "Status",
  "Date",
  "Payment",
  "Payment Method",
  "Requested Delivery Date",
  "Currency",
  "Payment Status",
  "Completed At",
  "Order Snapshot",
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

/* Immutable, append-only backup vault for product mutations. Snapshots are
   never overwritten or pruned by sync/cleanup; listProductBackups only reads,
   restoreProductBackup rebuilds a Products row from one snapshot, and
   deleteProductBackup is the only explicit admin path that can remove one
   snapshot row. */
var PRODUCT_BACKUPS_HEADERS = [
  "Snapshot ID",
  "Timestamp",
  "Action",
  "Product ID",
  "Product Title",
  "Product JSON",
  "Actor",
  "Schema Version",
];
var PRODUCT_BACKUP_SCHEMA_VERSION_ = "1";

/* Persistent deletion tombstones. Every delete (live order, archived order,
   product) appends/keeps one row here keyed by normalized Type + Record ID.
   Reads filter tombstoned ids out, writes fail closed for tombstoned product
   ids, and restoreProductBackup explicitly clears the product tombstone.
   Columns: Type (order | archivedOrder | product), Record ID, Deleted At,
   Revision, Row ID (sheet row that was removed, when any), Reason. */
var DELETED_RECORDS_SHEET_NAME_ = "Deleted Records";
var ARCHIVED_ORDERS_SHEET_NAME_ = "Archived Orders";
var PRODUCT_BACKUPS_SHEET_NAME_ = "Product Backups";
var PRODUCT_BACKUPS_SHEET_ALIAS_ = "Product Backups (Vault)";
var SPREADSHEET_ID_PROPERTY_ = "SPREADSHEET_ID";
var DATABASE_SPREADSHEET_TITLE_ = "Lurei Backend Database";
var DELETED_RECORDS_HEADERS = [
  "Type",
  "Record ID",
  "Deleted At",
  "Revision",
  "Row ID",
  "Reason",
];
var TOMBSTONE_TYPE_ = {
  ORDER: "order",
  ARCHIVED_ORDER: "archivedOrder",
  PRODUCT: "product",
};
var DATA_REVISION_PROPERTY_ = "LUREI_DATA_REVISION";
var CODE_VERSION_ = "lurei-backend-2026-12-30-v10";

/* Product image pipeline limits. Small data URLs stay inline; longer complete
   images are hosted in public Drive so Sheets never receives a truncated cell.
   If Drive is unavailable a complete data URL is kept only while it still fits
   comfortably below the 45,000-character Sheets cell cap. */
var IMAGE_DATA_URL_HOST_THRESHOLD_ = 16000;
var IMAGE_DATA_URL_FALLBACK_MAX_CHARS_ = 43000;
var IMAGE_DATA_URL_MAX_CHARS_ = 2 * 1024 * 1024;
var IMAGE_JOINED_CELL_LIMIT_ = 44000;
var PRODUCT_IMAGE_FOLDER_NAME_ = "Lurei Product Images";
var PRODUCT_IMAGE_FOLDER_PROPERTY_ = "LUREI_IMAGE_FOLDER_ID";

/* Per-execution caches. Apps Script isolates each web request, so these only
   avoid reopening/revalidating the same workbook repeatedly within one call. */
var cachedSpreadsheet_ = null;
var ensuredStructureSpreadsheetId_ = "";
var ensuringDatabaseStructure_ = false;
var cachedHeaders_ = {};
var cachedTombstones_ = null;

/* Cross-execution CacheService helpers. Values are bounded below the ~100KB
   CacheService entry limit; oversized responses simply skip caching. */
var READ_CACHE_TTL_SECONDS_ = 300;
var STRUCTURE_CACHE_TTL_SECONDS_ = 21600;
var CACHE_MAX_JSON_CHARS_ = 90000;

function scriptCacheGet_(key) {
  try {
    var cache = CacheService.getScriptCache();
    return cache ? cache.get(String(key)) : null;
  } catch (err) {
    return null;
  }
}

function scriptCachePut_(key, value, ttlSeconds) {
  try {
    var text = String(value);
    if (!text || text.length > CACHE_MAX_JSON_CHARS_) return false;
    var cache = CacheService.getScriptCache();
    if (!cache) return false;
    cache.put(String(key), text, Math.max(1, Number(ttlSeconds) || READ_CACHE_TTL_SECONDS_));
    return true;
  } catch (err) {
    return false;
  }
}

function cacheGetJson_(key) {
  var raw = scriptCacheGet_(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    return null;
  }
}

function cachePutJson_(key, value, ttlSeconds) {
  try {
    var raw = JSON.stringify(value);
    return scriptCachePut_(key, raw, ttlSeconds);
  } catch (err) {
    return false;
  }
}

function invalidateHeaderCache_() {
  cachedHeaders_ = {};
}

function invalidateTombstoneCache_() {
  cachedTombstones_ = null;
}

/* Explicit action allowlists. Unknown actions are refused before any sheet
   access; admin actions additionally require a valid server token. */
var PUBLIC_ACTIONS_ = {
  products: true,
  signIn: true,
  insertOrder: true,
};
var ADMIN_ACTIONS_ = {
  health: true,
  orders: true,
  archivedOrders: true,
  listArchivedOrders: true,
  addProduct: true,
  deleteProduct: true,
  updateProduct: true,
  hostImage: true,
  seedProducts: true,
  syncProducts: true,
  updateStock: true,
  recordProductBackup: true,
  listProductBackups: true,
  deleteProductBackup: true,
  verifyProduct: true,
  restoreProductBackup: true,
  restoreProduct: true,
  updateOrderStatus: true,
  updateOrderPaymentStatus: true,
  updateDeliveryDate: true,
  deleteOrder: true,
  archiveOrder: true,
  restoreArchivedOrder: true,
  removeArchivedOrder: true,
  deleteArchivedOrder: true,
};
var ADMIN_MUTATION_ACTIONS_ = {
  addProduct: true,
  deleteProduct: true,
  updateProduct: true,
  hostImage: true,
  seedProducts: true,
  syncProducts: true,
  updateStock: true,
  recordProductBackup: true,
  deleteProductBackup: true,
  restoreProductBackup: true,
  restoreProduct: true,
  updateOrderStatus: true,
  updateOrderPaymentStatus: true,
  updateDeliveryDate: true,
  deleteOrder: true,
  archiveOrder: true,
  restoreArchivedOrder: true,
  removeArchivedOrder: true,
  deleteArchivedOrder: true,
};

var VERIFIED_PRODUCTS_ = {
  "1": { id: "1", title: "Aura Golden Stud", type: "earrings", category: "under-30", image: "assets/products/aura-golden-stud.jpg" },
  "2": { id: "2", title: "Cartier Inspired Bracelet", type: "bracelets", category: "under-30", image: "assets/products/cartier-inspired-bracelet.jpg" },
  "3": { id: "3", title: "Crystal Ash Hoops", type: "earrings", category: "under-30", image: "assets/products/crystal-ash-hoops.jpg" },
  "4": { id: "4", title: "The Crystal Chain", type: "necklace", category: "under-30", image: "assets/products/crystal-chain.jpg" },
  "5": { id: "5", title: "Crystal Cherry Hoops", type: "earrings", category: "under-30", image: "assets/products/crystal-cherry-hoops.jpg" },
  "6": { id: "6", title: "Golden Nova Mini Hoops", type: "earrings", category: "under-30", image: "assets/products/golden-nova-mini-hoops.jpg" },
  "7": { id: "7", title: "Golden Bamboo Drops", type: "earrings", category: "under-30", image: "assets/products/golden-bamboo-drops.jpg" },
  "8": { id: "8", title: "Lavender Bloom", type: "ring", category: "under-30", image: "assets/products/lavender-bloom.jpg" },
  "9": { id: "9", title: "Melted Metal Prism", type: "earrings", category: "under-30", image: "assets/products/melted-metal-prism.jpg" },
  "10": { id: "10", title: "Pearl Petals Drops", type: "earrings", category: "under-50", image: "assets/products/pearl-petals-drops.jpg" },
  "11": { id: "11", title: "Petal Stud", type: "earrings", category: "under-30", image: "assets/products/Petal-stud.jpg" },
  "12": { id: "12", title: "Red Stone Hoops", type: "earrings", category: "under-30", image: "assets/products/red-stone-hoops.jpg" },
  "13": { id: "13", title: "Retro Red Hoops", type: "earrings", category: "under-50", image: "assets/products/retro-red-hoops.jpg" },
  "14": { id: "14", title: "Sapphire Retro Hoops", type: "earrings", category: "under-30", image: "assets/products/sapphire-retro-hoops.jpg" },
  "15": { id: "15", title: "Screw Oval Bracelet", type: "bracelets", category: "under-50", image: "assets/products/Screw-oval bracelet.jpg" },
  "16": { id: "16", title: "Seashell Toggle Chain", type: "necklace", category: "under-50", image: "assets/products/seashell-toggle-chain.jpg" },
  "17": { id: "17", title: "Serene Heart Pendant", type: "necklace", category: "under-50", image: "assets/products/serene-heart-pendant.jpg" },
  "18": { id: "18", title: "Silver Selen Bangles", type: "bracelets", category: "under-50", image: "assets/products/Silver-selen bangles.jpg" },
  "19": { id: "19", title: "Silver Loop Studs", type: "earrings", category: "under-30", image: "assets/products/Silver-Loop-studs.jpg" },
  "20": { id: "20", title: "The Eternal Love", type: "necklace", category: "under-50", image: "assets/products/the-eternal-love.jpg" },
  "21": { id: "21", title: "The Fourth Stone Pendant", type: "necklace", category: "under-30", image: "assets/products/the-fourth-stone-pendant.jpg" },
  "22": { id: "22", title: "The Sapphire Heart Pendant", type: "necklace", category: "under-30", image: "assets/products/the-sapphire-heart-pendant.jpg" },
  "23": { id: "23", title: "Verdant Bloom", type: "ring", category: "under-30", image: "assets/products/verdant-bloom.jpg" },
  "24": { id: "24", title: "Vintage Shine", type: "watch", category: "under-50", image: "assets/products/Vintage-shine.jpg" },
  "25": { id: "25", title: "Winter Bloom", type: "rings", category: "under-30", image: "assets/products/winter-bloom.jpg" },
  "26": { id: "26", title: "Zorei Zircon", type: "rings", category: "under-30", image: "assets/products/zorei-zircon.jpg" },
  "27": { id: "27", title: "Melted Metal Chain (in Gold)", type: "necklace", category: "under-150", image: "assets/products/melted-metal-chain-gold.jpg" },
  "28": { id: "28", title: "Melting Metal Chain (Silver)", type: "necklace", category: "under-150", image: "assets/products/melting-metal-chain-silver.jpg" },
  "29": { id: "29", title: "Pearl Layered Pendant", type: "necklace", category: "under-100", image: "assets/products/pearl-layered-pendant.jpg" },
  "30": { id: "30", title: "Golden Luna Mini Hoops", type: "earrings", category: "under-30", image: "assets/products/golden-luna-mini-hoops.jpg" },
  "31": { id: "31", title: "Golden Hexa Mini Hoops", type: "earrings", category: "under-30", image: "assets/products/golden-hexa-mini-hoops.jpg" },
  "32": { id: "32", title: "Golden Crystal Retro Hoops", type: "earrings", category: "under-30", image: "assets/products/golden-crystal-retro-hoops.jpg" },
  "33": { id: "33", title: "Wine Drop Hoops", type: "earrings", category: "under-30", image: "assets/products/wine-drop-hoops.jpg" },
  "34": { id: "34", title: "Rosé Mini Hoops", type: "earrings", category: "under-30", image: "assets/products/rose-mini-hoops.jpg" },
  "35": { id: "35", title: "Luna Layered Ear Cuffs Set", type: "earrings", category: "under-30", image: "assets/products/Luna-layered-ear cuffs-set.jpg" },
  "36": { id: "36", title: "Honey Dew Hoops", type: "earrings", category: "under-30", image: "assets/products/honey-dew-hoops.jpg" },
  "37": { id: "37", title: "Half Hoop Drops", type: "earrings", category: "under-30", image: "assets/products/half-hoop-drops.jpg" },
  "38": { id: "38", title: "Boho Chain Earring", type: "earrings", category: "under-50", image: "assets/products/boho-chain-earring.jpg" },
  "39": { id: "39", title: "Chain Loop Earrings", type: "earrings", category: "under-30", image: "assets/products/chain-loop-earrings.jpg" },
  "40": { id: "40", title: "Chunky Silver Hoops", type: "earrings", category: "under-50", image: "assets/products/chuncy-silver-hoops.jpg" },
  "42": { id: "42", title: "Dual Tone Oval Drops", type: "earrings", category: "under-50", image: "assets/products/dual-tone-oval-drops-earrings.jpg" },
  "43": { id: "43", title: "Garnet Glare Asymmetrical Drops", type: "earrings", category: "under-100", image: "assets/products/garnet-glare-asymmetrical-drops.jpg" },
  "44": { id: "44", title: "Garnet Glare Drops", type: "earrings", category: "under-100", image: "assets/products/garnet-glare-drops.jpg" },
  "45": { id: "45", title: "Garnet Glare Hollow Drops", type: "earrings", category: "under-100", image: "assets/products/garnet-glare-hollow-drops.jpg" },
  "46": { id: "46", title: "Green Crescent Earrings", type: "earrings", category: "under-50", image: "assets/products/green-crescent-earrings.jpg" },
  "48": { id: "48", title: "Rainbow Crystal Drops", type: "earrings", category: "under-100", image: "assets/products/rainbow-crystal-drops.jpg" },
  "49": { id: "49", title: "Bianca Handcuff", type: "bracelets", category: "under-50", image: "assets/products/bianca-handcuff.jpg" },
  "50": { id: "50", title: "Cleopatra Handcuff", type: "bracelets", category: "under-100", image: "assets/products/cleopatra-handcuff.jpg" },
  "51": { id: "51", title: "Kelly Gold Handcuff", type: "bracelets", category: "under-50", image: "assets/products/kelly-gold-handcuff.jpg" },
  "52": { id: "52", title: "Melted Gold Handcuff", type: "bracelets", category: "under-100", image: "assets/products/melted-gold-handcuff.jpg" },
};

var MAX_CATALOGUE_PRICE_ = 10000;
var MAX_CATALOGUE_STOCK_ = 1000000;
var VERIFIED_PRODUCT_ALIASES_ = [
  { id: "35", image: "assets/products/luna-layered-ear-cuffs-set.jpg" }
];

/* Owner-verified prices and descriptions for the 50-row allowlist. Used ONLY
   by the explicit admin seedProducts/syncProducts helpers so an empty Products
   tab can be restored with genuine catalogue data (never fake/dummy rows). */
var VERIFIED_PRODUCT_PRICES_ = {
  "1": 25, "2": 30, "3": 20, "4": 30, "5": 20, "6": 15, "7": 30, "8": 24,
  "9": 30, "10": 45, "11": 20, "12": 20, "13": 45, "14": 30, "15": 35,
  "16": 40, "17": 45, "18": 35, "19": 25, "20": 35, "21": 30, "22": 30,
  "23": 28, "24": 32, "25": 28, "26": 25, "27": 130, "28": 130, "29": 90,
  "30": 18, "31": 15, "32": 20, "33": 18, "34": 15, "35": 25, "36": 18,
  "37": 30, "38": 35, "39": 30, "40": 32, "42": 40, "43": 55, "44": 55,
  "45": 60, "46": 38, "48": 52, "49": 45, "50": 65, "51": 48, "52": 65,
};

var VERIFIED_PRODUCT_DESCRIPTIONS_ = {
  "1": "Textured gold aura stud earrings.",
  "2": "Luxury textured gold band bracelet.",
  "3": "Sparkling crystal ash luxury hoops.",
  "4": "Minimal sparkling crystal accent silver chain.",
  "5": "Vibrant cherry red crystal drop hoop earrings.",
  "6": "Mini golden starburst huggie hoops.",
  "7": "Structured bamboo textured gold drop earrings.",
  "8": "Lavender crystals in rose gold accents.",
  "9": "Melted metal prism in gold luxury finish.",
  "10": "Lustrous pearl petal cluster drop earrings.",
  "11": "Delicate flower petal stud earrings.",
  "12": "Ruby red stone retro hoop collection.",
  "13": "Ruby red accent vintage drop hoops.",
  "14": "Deep sapphire stone retro hoops.",
  "15": "Minimalist luxury screw oval gold bangles.",
  "16": "Elegant gold toggle chain with seashell charm.",
  "17": "Toggle chain with dual chains and vintage heart.",
  "18": "Sculptural wave silver selen bangle bracelet.",
  "19": "Minimalist luxury silver loop stud earrings.",
  "20": "Vintage puffy heart pendant with a classic link.",
  "21": "Minimalist single stone gold pendant chain.",
  "22": "Deep sapphire stone heart gold pendant.",
  "23": "Emerald green floral accent statement piece.",
  "24": "Celestial gold coin pendant chain.",
  "25": "Textured silver crystal statement ring.",
  "26": "Solitaire olive zircon gemstone gold ring.",
  "27": "Gold glided artistic statement collection chain.",
  "28": "Silver glided statement collection chain.",
  "29": "Classic elegant design with tear drop pearl layers.",
  "30": "Gold mini huggie hoops.",
  "31": "Hexagonal textured gold mini hoops.",
  "32": "Yellow sparkling crystal retro drop hoops.",
  "33": "Vibrant wine red drop hoop earrings.",
  "34": "Asymmetrical rose mini huggie hoops.",
  "35": "Layered luxury gold ear cuff set.",
  "36": "Crystal honeydew teardrop hoop earrings.",
  "37": "Convertible half hoop drop earrings.",
  "38": "Free-spirited boho chain earrings in a refined silver finish.",
  "39": "Sculptural linked loop earrings with a sleek modern edge.",
  "40": "Bold chunky silver hoops with a lustrous satin finish.",
  "42": "Dual-tone oval drop earrings blending warm and cool metallics.",
  "43": "Asymmetrical garnet drops with a rich ruby glare finish.",
  "44": "Classic garnet glare drop earrings with deep crimson stones.",
  "45": "Hollow garnet drop earrings in a radiant crimson tone.",
  "46": "Emerald crescent earrings with a soft vintage glow.",
  "48": "Iridescent rainbow crystal drop earrings with prismatic sparkle.",
  "49": "Sculptural bianca handcuff bracelet in a statement silhouette.",
  "50": "Regal cleopatra handcuff bracelet with bold engraved detailing.",
  "51": "Opulent gold handcuff bracelet with a flawless mirror shine.",
  "52": "Artistic melted gold handcuff bracelet in a fluid luxury form.",
};

/* Canonical verified rows for admin seedProducts/syncProducts. Every row is
   still passed through validateProductRecord_ before it can be written. */
function verifiedSeedRows_() {
  var out = [];
  for (var id in VERIFIED_PRODUCTS_) {
    if (!Object.prototype.hasOwnProperty.call(VERIFIED_PRODUCTS_, id)) continue;
    var row = VERIFIED_PRODUCTS_[id];
    if (!Object.prototype.hasOwnProperty.call(VERIFIED_PRODUCT_PRICES_, id)) continue;
    out.push({
      id: String(row.id),
      title: row.title,
      price: VERIFIED_PRODUCT_PRICES_[id],
      category: row.category,
      type: row.type,
      image: row.image,
      images: [row.image],
      description: VERIFIED_PRODUCT_DESCRIPTIONS_[id] || "",
      badge: "",
      stock: null,
      outOfStock: false,
    });
  }
  return out;
}

/* ============================ HTTP entry points ========================= */

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var payload = payloadFromParams_(params);
    var action = payload.action ? String(payload.action) : "orders";
    return handleAction_(action, payload, "GET");
  } catch (err) {
    return out_({ ok: false, error: safeError_(err) });
  }
}

function doPost(e) {
  try {
    var payload = {};
    try {
      payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    } catch (err) {
      return out_({ ok: false, error: "Malformed JSON body" });
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) payload = {};
    /* Form-encoded posts (and the ?action= query the client always sends)
       fill in whatever the JSON body left out. Body values win. */
    var params = (e && e.parameter) || {};
    for (var k in params) {
      if (payload[k] === undefined) payload[k] = params[k];
    }
    var action = payload.action ? String(payload.action) : "insertOrder";
    return handleAction_(action, payload, "POST");
  } catch (err) {
    return out_({ ok: false, error: safeError_(err) });
  }
}

/* GET query strings carry strings only. JSON-valued fields (order/product)
   may be sent either as a JSON string or as flat query keys. */
function payloadFromParams_(params) {
  var payload = {};
  for (var k in params) payload[k] = params[k];
  ["order", "product", "snapshot", "products", "rows"].forEach(function (key) {
    if (typeof payload[key] === "string") {
      var raw = String(payload[key]).trim();
      if (raw && (raw.charAt(0) === "{" || raw.charAt(0) === "[")) {
        try {
          payload[key] = JSON.parse(raw);
        } catch (err) {}
      }
    }
  });
  return payload;
}

function getProductsReportCached_(revision) {
  var rev = revision !== undefined && revision !== null ? Number(revision) : dataRevision_();
  var key = "LUREI_R_products_" + CODE_VERSION_ + "_" + String(rev);
  var cached = cacheGetJson_(key);
  if (cached && Array.isArray(cached.products)) return cached;
  var report = readProductsReport_();
  report.ok = true;
  report.revision = rev;
  cachePutJson_(key, report, READ_CACHE_TTL_SECONDS_);
  return report;
}

function readOrdersPayloadCached_() {
  var rev = dataRevision_();
  var key = "LUREI_R_orders_" + CODE_VERSION_ + "_" + String(rev);
  var cached = cacheGetJson_(key);
  if (cached && Array.isArray(cached.orders)) return cached;
  var meta = tombstoneMetadata_(TOMBSTONE_TYPE_.ORDER);
  var payload = {
    ok: true,
    orders: readOrderRows_(),
    deletedIds: meta.deletedIds,
    tombstones: meta.tombstones,
    revision: rev,
  };
  cachePutJson_(key, payload, READ_CACHE_TTL_SECONDS_);
  return payload;
}

function readArchivedOrdersPayloadCached_() {
  var rev = dataRevision_();
  var key = "LUREI_R_archivedOrders_" + CODE_VERSION_ + "_" + String(rev);
  var cached = cacheGetJson_(key);
  if (cached && Array.isArray(cached.archivedOrders)) return cached;
  var meta = tombstoneMetadata_(TOMBSTONE_TYPE_.ARCHIVED_ORDER);
  var rows = readArchivedOrderRows_();
  var payload = {
    ok: true,
    archivedOrders: rows,
    orders: rows,
    deletedIds: meta.deletedIds,
    tombstones: meta.tombstones,
    revision: rev,
  };
  cachePutJson_(key, payload, READ_CACHE_TTL_SECONDS_);
  return payload;
}

/* Shared action dispatcher for both doGet and doPost. Public by design:
   products, signIn and insertOrder. Every other action is allowlisted in
   ADMIN_ACTIONS_ and requires a valid server token. Admin mutations also
   support request-key idempotency (requestKey / idempotencyKey), so a client
   retry after a transient failure returns the original result instead of
   applying the mutation twice. */
function handleAction_(action, payload, method) {
  try {
    payload = payload && typeof payload === "object" ? payload : {};
    if (!action) action = method === "POST" ? "insertOrder" : "orders";
    action = String(action).trim();
    if (action === "lureiTempControl") {
      return out_(lureiTempControl_(payload));
    }
    if (!PUBLIC_ACTIONS_[action] && !ADMIN_ACTIONS_[action]) {
      /* Unknown actions error instead of silently inserting — a mistyped
         action must never create a junk row or touch a sheet. */
      return out_({ ok: false, error: "Unknown action: " + action });
    }
    if (action === "products") {
      return out_(getProductsReportCached_(dataRevision_()));
    }
    if (action === "signIn") {
      try {
        return out_({ ok: true, session: signIn_(payload.email, payload.password) });
      } catch (err) {
        var signInMessage = String((err && err.message) || err);
        if (/invalid admin credentials/i.test(signInMessage)) {
          return out_({ ok: false, error: "Invalid Admin Email or Password" });
        }
        return out_({ ok: false, error: safeError_(err) });
      }
    }
    if (action === "insertOrder") {
      var inserted = withIdempotentMutation_("insertOrder", payload, function () {
        return insertOrder_(payload.order || payload);
      });
      return out_({ ok: true, result: "success", order: inserted, revision: dataRevision_() });
    }
    if (!isAdmin_(payload.apiKey)) return out_({ ok: false, error: "Unauthorized" });
    if (action === "health") {
      var healthRev = dataRevision_();
      var healthKey = "LUREI_R_health_" + CODE_VERSION_ + "_" + String(healthRev);
      var cachedHealth = cacheGetJson_(healthKey);
      if (cachedHealth && cachedHealth.ok === true) return out_(cachedHealth);
      var healthReport = getProductsReportCached_(healthRev);
      var healthPayload = {
        ok: true,
        configured: true,
        version: CODE_VERSION_,
        orders: readOrderRows_().length,
        products: healthReport.usableCount,
        rowCount: healthReport.rowCount,
        usableCount: healthReport.usableCount,
        sheetName: healthReport.sheetName,
        sheetNames: healthReport.sheetNames || [],
        headers: healthReport.headers || [],
        reason: healthReport.reason,
        message: healthReport.message,
        deletedIds: healthReport.deletedIds || [],
        revision: healthRev,
      };
      cachePutJson_(healthKey, healthPayload, READ_CACHE_TTL_SECONDS_);
      return out_(healthPayload);
    }
    if (action === "orders") {
      return out_(readOrdersPayloadCached_());
    }
    if (action === "archivedOrders" || action === "listArchivedOrders") {
      return out_(readArchivedOrdersPayloadCached_());
    }
    var result;
    if (ADMIN_MUTATION_ACTIONS_[action]) {
      result = withIdempotentMutation_(action, payload, function () {
        return performAdminAction_(action, payload);
      });
    } else {
      result = performAdminAction_(action, payload);
    }
    return out_(result);
  } catch (err) {
    return out_({ ok: false, error: safeError_(err) });
  }
}

function clientSnapshotFromPayload_(payload) {
  if (!payload || typeof payload !== "object") return null;
  var snap = payload.snapshot;
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return null;
  if (snap.product && typeof snap.product === "object" && !Array.isArray(snap.product)) return snap;
  if (snap.id !== undefined || snap.title !== undefined) return snap;
  return null;
}

function backupProductIdFromPayload_(payload) {
  var sources = [];
  if (payload && payload.product && typeof payload.product === "object" && !Array.isArray(payload.product)) {
    sources.push(payload.product);
  }
  if (payload) sources.push(payload);
  var snap =
    payload && payload.snapshot && typeof payload.snapshot === "object" && !Array.isArray(payload.snapshot)
      ? payload.snapshot
      : null;
  if (snap && snap.product && typeof snap.product === "object" && !Array.isArray(snap.product)) {
    sources.push(snap.product);
  }
  if (snap) sources.push(snap);
  for (var i = 0; i < sources.length; i++) {
    var ex = extractProductId_(sources[i]);
    if (ex.hasId) return ex.rawId;
  }
  return "";
}

function captureProductForBackup_(payload) {
  var id = backupProductIdFromPayload_(payload);
  if (!id) return null;
  try {
    return verifyProduct_({ id: id });
  } catch (err) {
    return null;
  }
}

/* Auto-snapshot wrapped around product mutations. Uses the client-provided
   snapshot verbatim (same snapshotId -> idempotent row) when present, or
   synthesizes one from pre/post state. Failures are reported in backupError
   and never fail the already-committed main mutation. */
function runAutoBackupForMutation_(payload, options) {
  try {
    var clientSnapshot = clientSnapshotFromPayload_(payload);
    var snapshotInput = null;
    if (clientSnapshot) {
      snapshotInput = clientSnapshot;
    } else {
      var product = options && (options.preProduct || options.postProduct);
      if (!product && payload && payload.product && typeof payload.product === "object" && !Array.isArray(payload.product)) {
        product = payload.product;
      }
      if (!product) return { backup: null, backupError: "" };
      snapshotInput = {
        action: String((options && options.action) || "snapshot"),
        productId: product.id !== undefined && product.id !== null ? String(product.id) : "",
        productTitle: String(product.title || ""),
        product: product,
        actor: "admin",
        schemaVersion: PRODUCT_BACKUP_SCHEMA_VERSION_,
      };
    }
    var recorded = recordProductBackup_({ snapshot: snapshotInput });
    return { backup: recorded, backupError: "" };
  } catch (backupError) {
    return {
      backup: null,
      backupError: String((backupError && backupError.message) || backupError || "Backup failed."),
    };
  }
}

function withMutationBackup_(result, outcome) {
  if (result && typeof result === "object") {
    result.backup = outcome && outcome.backup ? outcome.backup : null;
    result.backupError = outcome && outcome.backupError ? String(outcome.backupError) : "";
  }
  return result;
}

/* Executes an allowlisted admin action and returns its JSON-ready result. */
function performAdminAction_(action, payload) {
  switch (action) {
    case "listArchivedOrders":
    case "archivedOrders":
      return readArchivedOrdersPayloadCached_();
    case "addProduct": {
      var addedProduct = addProduct_(payload.product || payload);
      var addBackup = runAutoBackupForMutation_(payload, {
        action: "add",
        postProduct: addedProduct,
      });
      return withMutationBackup_(
        { ok: true, product: addedProduct, revision: dataRevision_() },
        addBackup
      );
    }
    case "deleteProduct": {
      /* Recycle-bin Permanent Delete: removes the row from the "Products"
         tab by Product ID and records a persistent tombstone so stale
         cache/Sheet copies can never resurrect the piece. Accepts every id
         spelling the clients send (id / productId / product_id / nested
         inside product) so a valid delete is never refused for a key-name
         mismatch. */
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
      var preDeleteProduct = captureProductForBackup_(payload);
      var deletedProductId = deleteProduct_(deleteProductId);
      var deleteBackup = runAutoBackupForMutation_(payload, {
        action: "remove",
        preProduct: preDeleteProduct,
      });
      return withMutationBackup_(
        {
          status: "success",
          deletedId: deletedProductId,
          ok: true,
          deleted: deletedProductId,
          deletedIds: [String(deletedProductId)],
          revision: dataRevision_(),
          message: "Product deleted successfully",
        },
        deleteBackup
      );
    }
    case "updateProduct": {
      var preUpdateProduct = captureProductForBackup_(payload);
      var updatedProduct = updateProduct_(payload.product || payload);
      var updateBackup = runAutoBackupForMutation_(payload, {
        action: "update",
        preProduct: preUpdateProduct,
        postProduct: updatedProduct,
      });
      return withMutationBackup_(
        { ok: true, product: updatedProduct, revision: dataRevision_() },
        updateBackup
      );
    }
    case "hostImage": {
      var hostImageRaw =
        typeof payload.image === "string"
          ? payload.image
          : typeof payload.dataUrl === "string"
            ? payload.dataUrl
            : typeof payload.imageDataUrl === "string"
              ? payload.imageDataUrl
              : "";
      var hostImageText = hostImageRaw.trim();
      if (!/^data:image\//i.test(hostImageText)) {
        throw new Error("hostImage requires a complete image data URL.");
      }
      var hostImageParsed = parseDataImageUrl_(hostImageText);
      if (!hostImageParsed) throw new Error("Invalid or truncated product image data URL.");
      var hostedImageUrl = hostImageInDrive_(hostImageParsed);
      return { ok: true, image: hostedImageUrl, url: hostedImageUrl, hosted: true };
    }
    case "seedProducts":
      return seedOrSyncProducts_(payload, "seed");
    case "syncProducts":
      return seedOrSyncProducts_(payload, "sync");
    case "updateStock": {
      var stocked = updateStock_(payload.id, payload.stock);
      return { ok: true, id: stocked.id, stock: stocked.stock, revision: dataRevision_() };
    }
    case "recordProductBackup":
      return { ok: true, snapshot: recordProductBackup_(payload), revision: dataRevision_() };
    case "listProductBackups": {
      var backupRev = dataRevision_();
      var backupFilter = String(pick_(payload, ["productId", "product_id", "id"], "")).trim();
      var backupIncludeProducts =
        payload.includeProducts === true || payload.include_products === true;
      var backupCacheKey =
        "LUREI_R_backups_" + CODE_VERSION_ + "_" + String(backupRev) + "_" +
        (backupIncludeProducts ? "full" : "slim") + "_" +
        (backupFilter ? sha256Hex_(backupFilter).slice(0, 16) : "all");
      var cachedBackups = cacheGetJson_(backupCacheKey);
      if (cachedBackups && Array.isArray(cachedBackups.snapshots)) return cachedBackups;
      var backupMeta = tombstoneMetadata_(TOMBSTONE_TYPE_.PRODUCT);
      var backupPayload = {
        ok: true,
        snapshots: listProductBackups_(payload),
        deletedIds: backupMeta.deletedIds,
        revision: backupRev,
      };
      cachePutJson_(backupCacheKey, backupPayload, READ_CACHE_TTL_SECONDS_);
      return backupPayload;
    }
    case "deleteProductBackup": {
      var removedBackup = deleteProductBackup_(payload);
      return {
        ok: true,
        status: "success",
        deletedId: removedBackup.snapshotId,
        snapshotId: removedBackup.snapshotId,
        productId: removedBackup.productId || "",
        deleted: removedBackup.deleted,
        alreadyGone: removedBackup.alreadyGone,
        removedSnapshots: removedBackup.removedSnapshots || 0,
        removedActiveRows: removedBackup.removedActiveRows || 0,
        removedTombstones: removedBackup.removedTombstones || 0,
        revision: dataRevision_(),
        message: removedBackup.deleted || removedBackup.removedActiveRows || removedBackup.removedTombstones
          ? "Backup snapshot and product records permanently deleted"
          : "Backup snapshot was already deleted",
      };
    }
    case "verifyProduct":
      return { ok: true, product: verifyProduct_(payload), revision: dataRevision_() };
    case "restoreProductBackup": {
      var restored = restoreProductBackup_(payload);
      var restoreBackupSnap = runAutoBackupForMutation_(payload, {
        action: "restore",
        postProduct: restored && restored.product ? restored.product : null,
      });
      return withMutationBackup_(
        {
          ok: true,
          restored: restored,
          deletedIds: tombstoneMetadata_(TOMBSTONE_TYPE_.PRODUCT).deletedIds,
          restoredId: restored && restored.product ? String(restored.product.id) : "",
          revision: dataRevision_(),
        },
        restoreBackupSnap
      );
    }
    case "restoreProduct": {
      var restoredDirect = restoreProduct_(payload);
      var restoredMeta = tombstoneMetadata_(TOMBSTONE_TYPE_.PRODUCT);
      var restoreDirectBackup = runAutoBackupForMutation_(payload, {
        action: "restore",
        postProduct: restoredDirect && restoredDirect.product ? restoredDirect.product : null,
      });
      return withMutationBackup_(
        {
          ok: true,
          product: restoredDirect.product,
          restored: restoredDirect,
          restoredId: restoredDirect && restoredDirect.product ? String(restoredDirect.product.id) : "",
          deletedIds: restoredMeta.deletedIds,
          tombstones: restoredMeta.tombstones,
          revision: dataRevision_(),
        },
        restoreDirectBackup
      );
    }
    case "updateOrderStatus":
      return {
        ok: true,
        order: updateOrderStatus_(payload.orderId, payload.status),
        revision: dataRevision_(),
      };
    case "updateOrderPaymentStatus":
      /* Payment status is independent of fulfilment status, so it gets its
         own column/action. Accepts paymentStatus (canonical) or status so
         either spelling the client sends persists. */
      return {
        ok: true,
        order: updateOrderPaymentStatus_(
          payload.orderId,
          payload.paymentStatus !== undefined ? payload.paymentStatus : payload.status
        ),
        revision: dataRevision_(),
      };
    case "updateDeliveryDate":
      return {
        ok: true,
        order: updateDeliveryDate_(
          payload.orderId,
          payload.date !== undefined ? payload.date : payload.deliveryDate
        ),
        revision: dataRevision_(),
      };
    case "deleteOrder": {
      /* Accepts every id spelling the clients send (orderId / order_id /
         id / "Order ID", or nested inside order) so a valid delete is
         never refused for a key-name mismatch. Server-side deleteOrder_
         archives the live row's full snapshot first (unless permanently
         deleted) so no delete path can silently lose the order. */
      var deleteId = orderIdFromPayload_(payload);
      var deletedId = deleteOrder_(deleteId);
      return {
        status: "success",
        deletedId: deletedId,
        ok: true,
        deleted: deletedId,
        deletedIds: [String(deletedId)],
        revision: dataRevision_(),
        message: "Order archived and deleted successfully",
      };
    }
    case "archiveOrder":
      return { ok: true, order: archiveOrder_(payload.order || payload), revision: dataRevision_() };
    case "restoreArchivedOrder": {
      var restoredArchived = restoreArchivedOrder_(payload);
      return {
        status: "success",
        ok: true,
        orderId: restoredArchived.orderId,
        restoredId: restoredArchived.orderId,
        order: restoredArchived.order,
        clearedOrderTombstone: restoredArchived.clearedOrderTombstone === true,
        revision: dataRevision_(),
        message: "Archived order restored to Live Orders",
      };
    }
    case "removeArchivedOrder": {
      var removedArchive = removeArchivedOrder_(orderIdFromPayload_(payload));
      return {
        status: "success",
        ok: true,
        removedId: removedArchive.orderId,
        orderId: removedArchive.orderId,
        removed: removedArchive.removed === true,
        revision: dataRevision_(),
      };
    }
    case "deleteArchivedOrder": {
      var archivedId = orderIdFromPayload_(payload);
      var deletedArchivedId = deleteArchivedOrder_(archivedId);
      return {
        status: "success",
        deletedId: deletedArchivedId,
        ok: true,
        deleted: deletedArchivedId,
        deletedIds: [String(deletedArchivedId)],
        revision: dataRevision_(),
        message: "Archived order permanently deleted",
      };
    }
    default:
      throw new Error("Unknown action: " + action);
  }
}

/* ============================ infrastructure ============================ */

function out_(body) {
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(
    ContentService.MimeType.JSON
  );
}

/* Never leak stack traces, tokens, keys or spreadsheet URLs into a JSON error
   envelope. Preserves the human-readable message that the frontend maps to
   friendly text (e.g. "Invalid Admin Email or Password", "No order with id"). */
function safeError_(err) {
  var message = "";
  if (err && typeof err === "object") {
    message =
      err.message !== undefined && err.message !== null
        ? String(err.message)
        : String(err);
  } else if (err !== undefined && err !== null) {
    message = String(err);
  }
  message = message
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[?&](apiKey|key|token|password|email|user_content_key)=[^&\s]*/gi, "$1=[redacted]")
    .replace(/\bv1\.\d+\.[a-f0-9]+\.[a-f0-9]{64}\b/gi, "[redacted-token]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, function (url) {
      try {
        var parsed = new URL(url);
        return parsed.origin + parsed.pathname;
      } catch (e) {
        return "[redacted-url]";
      }
    })
    .replace(/\s+/g, " ")
    .trim();
  if (!message) message = "Unknown server error";
  return message.length > 500 ? message.slice(0, 500) + "..." : message;
}

function safeError(err) {
  return safeError_(err);
}

function prop_(name, fallback) {
  try {
    var value = PropertiesService.getScriptProperties().getProperty(name);
    return value === null || value === undefined ? fallback : value;
  } catch (err) {
    return fallback;
  }
}

/* Constant-time string comparison (walks the longer input's full length so a
   crafted value cannot probe a secret byte-by-byte through response timing). */
function safeEqual_(a, b) {
  var left = String(a === undefined || a === null ? "" : a);
  var right = String(b === undefined || b === null ? "" : b);
  var diff = left.length ^ right.length;
  var length = Math.max(left.length, right.length);
  for (var i = 0; i < length; i++) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/* Fail-closed: admin endpoints refuse until ADMIN_API_KEY is configured.
   Accepted credentials are either a valid, unexpired short-lived server
   token issued by signIn_ or the configured server key itself (server-side
   tooling / manual checks). Both comparisons are constant-time. */
function isAdmin_(key) {
  var expected = String(prop_("ADMIN_API_KEY", "") || "");
  if (!expected) return false;
  var given = String(key === undefined || key === null ? "" : key).trim();
  if (!given) return false;
  if (given.indexOf("v1.") === 0) return verifyAdminToken_(given, expected);
  return safeEqual_(given, expected);
}

/* Reentrant script lock: nested calls (e.g. withIdempotentMutation_ wrapping
   an insert/delete that also locks) reuse the outer lock instead of deadlocking
   or releasing it early. */
var withLockDepth_ = 0;
function withLock_(fn) {
  if (withLockDepth_ > 0) {
    withLockDepth_++;
    try {
      return fn();
    } finally {
      withLockDepth_--;
    }
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  withLockDepth_ = 1;
  try {
    return fn();
  } finally {
    withLockDepth_ = 0;
    try {
      lock.releaseLock();
    } catch (err) {}
  }
}

/* ===================== tombstones + revision + idempotency =============== */

function dataRevision_() {
  var raw = prop_(DATA_REVISION_PROPERTY_, "0");
  var num = parseInt(String(raw || "0"), 10);
  return isFinite(num) && num > 0 ? num : 0;
}

var revisionBatchDepth_ = 0;
var revisionBatchPending_ = false;

function bumpRevision_() {
  if (revisionBatchDepth_ > 0) {
    revisionBatchPending_ = true;
    return dataRevision_();
  }
  var next = dataRevision_() + 1;
  try {
    PropertiesService.getScriptProperties().setProperty(DATA_REVISION_PROPERTY_, String(next));
  } catch (err) {
    return dataRevision_();
  }
  return next;
}

/* Bulk writers (seed/sync) bump the revision once at the end instead of once
   per row, keeping Script Properties writes cheap. */
function withBatchedRevision_(fn) {
  revisionBatchDepth_++;
  try {
    return fn();
  } finally {
    revisionBatchDepth_--;
    if (revisionBatchDepth_ === 0 && revisionBatchPending_) {
      revisionBatchPending_ = false;
      bumpRevision_();
    }
  }
}

function deletedRecordsSheet_() {
  var sheets = ss_().getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() === DELETED_RECORDS_SHEET_NAME_) return sheets[i];
  }
  return null;
}

function ensureDeletedRecordsHeaders_(sheet) {
  if (!sheet) return;
  ensureCanonicalHeaders_(sheet, DELETED_RECORDS_HEADERS);
}

function ensureDeletedRecordsSheet_() {
  var sheet = deletedRecordsSheet_();
  if (sheet) {
    ensureDeletedRecordsHeaders_(sheet);
    return sheet;
  }
  var spreadsheet = ss_();
  var sheets = spreadsheet.getSheets();
  var insertAt = -1;
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() === "Products") insertAt = i + 1;
  }
  try {
    sheet =
      insertAt > -1 && insertAt <= sheets.length
        ? spreadsheet.insertSheet(DELETED_RECORDS_SHEET_NAME_, insertAt)
        : spreadsheet.insertSheet(DELETED_RECORDS_SHEET_NAME_);
  } catch (err) {
    sheet = spreadsheet.insertSheet(DELETED_RECORDS_SHEET_NAME_);
  }
  ensureDeletedRecordsHeaders_(sheet);
  return sheet;
}

function normalizeTombstoneType_(type) {
  var key = normalizeKey_(type);
  if (key === "order" || key === "orders") return TOMBSTONE_TYPE_.ORDER;
  if (key === "archivedorder" || key === "archivedorders") return TOMBSTONE_TYPE_.ARCHIVED_ORDER;
  if (key === "product" || key === "products") return TOMBSTONE_TYPE_.PRODUCT;
  return "";
}

/* Reads every persistent tombstone. Read-only: never creates the tab.
   Memoized per execution and invalidated by registerTombstone_/clearTombstone_
   so one request never scans the same tab more than once. */
function readTombstones_(force) {
  if (!force && cachedTombstones_) return cachedTombstones_;
  var sheet = deletedRecordsSheet_();
  if (!sheet || sheet.getLastRow() < 2) {
    cachedTombstones_ = [];
    return cachedTombstones_;
  }
  var head = headers_(sheet);
  if (!head.length) {
    cachedTombstones_ = [];
    return cachedTombstones_;
  }
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  var result = [];
  for (var i = 0; i < data.length; i++) {
    var row = rowObject_(head, data[i]);
    var type = normalizeTombstoneType_(pick_(row, ["Type", "type", "Record Type"], ""));
    var recordId = String(
      pick_(row, ["Record ID", "recordId", "record_id", "ID", "id"], "")
    ).trim();
    if (!type || !recordId) continue;
    var rawRev = pick_(row, ["Revision", "revision"], 0);
    var revNum = Number(rawRev);
    var deletedAt = pick_(row, ["Deleted At", "deletedAt", "deleted_at", "Timestamp"], "");
    if (deletedAt instanceof Date) deletedAt = deletedAt.toISOString();
    result.push({
      type: type,
      recordId: recordId,
      normalizedId: normalizeId_(recordId),
      deletedAt: deletedAt ? String(deletedAt) : "",
      revision: isFinite(revNum) ? revNum : 0,
      rowId: String(pick_(row, ["Row ID", "rowId", "row_id"], "")).trim(),
      reason: String(pick_(row, ["Reason", "reason"], "")).trim(),
    });
  }
  cachedTombstones_ = result;
  return result;
}

function tombstoneIdSet_(type) {
  var canonical = normalizeTombstoneType_(type);
  var set = {};
  if (!canonical) return set;
  var all = readTombstones_();
  for (var i = 0; i < all.length; i++) {
    if (all[i].type === canonical) set[all[i].normalizedId] = true;
  }
  return set;
}

/* Deletes row numbers (sheet rows, 2+) in contiguous batches, from the bottom
   up so earlier row numbers stay valid. */
function deleteRowsBatched_(sheet, rowNumbers) {
  if (!sheet || !rowNumbers || !rowNumbers.length) return 0;
  var unique = [];
  var sorted = rowNumbers.slice().sort(function (a, b) { return a - b; });
  for (var i = 0; i < sorted.length; i++) {
    var row = Number(sorted[i]);
    if (!isFinite(row) || row < 2 || Math.floor(row) !== row) continue;
    if (!unique.length || unique[unique.length - 1] !== row) unique.push(row);
  }
  if (!unique.length) return 0;
  var groups = [];
  var start = unique[0];
  var end = unique[0];
  for (var u = 1; u < unique.length; u++) {
    if (unique[u] === end + 1) {
      end = unique[u];
    } else {
      groups.push({ start: start, end: end });
      start = unique[u];
      end = unique[u];
    }
  }
  groups.push({ start: start, end: end });
  for (var g = groups.length - 1; g >= 0; g--) {
    var group = groups[g];
    sheet.deleteRows(group.start, group.end - group.start + 1);
  }
  return unique.length;
}

function findTombstoneRow_(sheet, type, id) {
  if (!sheet || sheet.getLastRow() < 2) return null;
  var canonical = normalizeTombstoneType_(type);
  var key = normalizeId_(id);
  if (!canonical || !key) return null;
  var head = headers_(sheet);
  if (!head.length) return null;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  for (var i = 0; i < values.length; i++) {
    var row = rowObject_(head, values[i]);
    var rowType = normalizeTombstoneType_(pick_(row, ["Type", "type", "Record Type"], ""));
    var rowId = normalizeId_(
      pick_(row, ["Record ID", "recordId", "record_id", "ID", "id"], "")
    );
    if (rowType === canonical && rowId === key) return i + 2;
  }
  return null;
}

function tombstoneFor_(type, id) {
  var canonical = normalizeTombstoneType_(type);
  var raw = String(id === undefined || id === null ? "" : id).trim();
  if (!canonical || !raw) return null;
  var sheet = deletedRecordsSheet_();
  if (!sheet) return null;
  var row = findTombstoneRow_(sheet, canonical, raw);
  if (!row) return null;
  return { type: canonical, recordId: raw, row: row };
}

/* Persistent, idempotent delete marker. A repeat delete finds the existing
   row and does not bump the revision. */
function registerTombstone_(type, id, reason, rowId) {
  var canonical = normalizeTombstoneType_(type);
  var raw = String(id === undefined || id === null ? "" : id).trim();
  if (!canonical || !raw) return null;
  var sheet = ensureDeletedRecordsSheet_();
  var existingRow = findTombstoneRow_(sheet, canonical, raw);
  if (existingRow) {
    var existingHead = headers_(sheet);
    var existing = rowObject_(
      existingHead,
      sheet.getRange(existingRow, 1, 1, existingHead.length).getValues()[0]
    );
    return {
      updated: false,
      type: canonical,
      recordId: String(pick_(existing, ["Record ID", "recordId", "record_id"], raw)).trim(),
      revision: Number(pick_(existing, ["Revision", "revision"], dataRevision_())) || dataRevision_(),
    };
  }
  var revision = bumpRevision_();
  var deletedAt = new Date().toISOString();
  appendByHeaders_(sheet, {
    Type: canonical,
    "Record ID": raw,
    "Deleted At": deletedAt,
    Revision: revision,
    "Row ID": rowId === undefined || rowId === null ? "" : rowId,
    Reason: reason ? String(reason) : "",
  });
  invalidateTombstoneCache_();
  SpreadsheetApp.flush();
  return { updated: true, type: canonical, recordId: raw, revision: revision, deletedAt: deletedAt };
}

/* Explicit admin un-delete (restore from Vault / re-file archived order).
   Removes every matching tombstone row and bumps the revision. Returns true
   when at least one row was removed. */
function clearTombstone_(type, id) {
  var sheet = deletedRecordsSheet_();
  var canonical = normalizeTombstoneType_(type);
  var key = normalizeId_(id);
  if (!sheet || !canonical || !key || sheet.getLastRow() < 2) return false;
  var head = headers_(sheet);
  if (!head.length) return false;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  var rowsToDelete = [];
  for (var i = 0; i < values.length; i++) {
    var row = rowObject_(head, values[i]);
    var rowType = normalizeTombstoneType_(pick_(row, ["Type", "type", "Record Type"], ""));
    var rowId = normalizeId_(
      pick_(row, ["Record ID", "recordId", "record_id", "ID", "id"], "")
    );
    if (rowType === canonical && rowId === key) rowsToDelete.push(i + 2);
  }
  if (!rowsToDelete.length) return false;
  var deletedRowsCount = deleteRowsBatched_(sheet, rowsToDelete);
  invalidateTombstoneCache_();
  SpreadsheetApp.flush();
  bumpRevision_();
  return deletedRowsCount > 0;
}

function tombstoneMetadataFrom_(all, type, revision) {
  var canonical = normalizeTombstoneType_(type);
  var tombstones = [];
  var deletedIds = [];
  if (canonical) {
    for (var i = 0; i < all.length; i++) {
      if (all[i].type !== canonical) continue;
      deletedIds.push(all[i].recordId);
      tombstones.push({
        id: all[i].recordId,
        type: all[i].type,
        deletedAt: all[i].deletedAt,
        revision: all[i].revision,
        reason: all[i].reason,
        rowId: all[i].rowId,
      });
    }
  }
  return {
    deletedIds: deletedIds,
    tombstones: tombstones,
    revision: revision !== undefined && revision !== null ? revision : dataRevision_(),
  };
}

function tombstoneMetadata_(type) {
  return tombstoneMetadataFrom_(readTombstones_(), type, dataRevision_());
}

function requestKeyFrom_(payload) {
  if (!payload || typeof payload !== "object") return "";
  var raw =
    payload.requestKey !== undefined
      ? payload.requestKey
      : payload.request_key !== undefined
        ? payload.request_key
        : payload.idempotencyKey !== undefined
          ? payload.idempotencyKey
          : payload.idempotency_key;
  var key = String(raw === undefined || raw === null ? "" : raw).trim();
  if (!key) return "";
  return key.length > 200 ? key.slice(0, 200) : key;
}

function sha256Hex_(value) {
  return hexFromBytes_(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value))
  );
}

/* Runs a mutation under the script lock with optional request-key idempotency.
   A repeated requestKey for the same action returns the cached successful
   result (CacheService, 6h) instead of applying the mutation twice. Failed
   results are never cached, so a retry after a real error still executes. */
function withIdempotentMutation_(action, payload, fn) {
  var requestKey = requestKeyFrom_(payload);
  if (!requestKey) return withLock_(fn);
  return withLock_(function () {
    var cache = null;
    var cacheKey = "";
    try {
      cache = CacheService.getScriptCache();
      cacheKey = "LUREI_IDEM_" + sha256Hex_(String(action) + ":" + requestKey);
      var cached = cache.get(cacheKey);
      if (cached) {
        var parsed = JSON.parse(cached);
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch (err) {
      cache = null;
    }
    var result = fn();
    try {
      if (cache && cacheKey && (!result || result.ok !== false)) {
        var serialized = JSON.stringify(result);
        if (serialized && serialized.length < 90000) {
          cache.put(cacheKey, serialized, 21600);
        }
      }
    } catch (err2) {}
    return result;
  });
}

function isBlankInitSheet_(sheet) {
  if (!sheet) return false;
  try {
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow === 0 || lastCol === 0) return true;
    if (lastRow <= 1 && lastCol <= 1) {
      var value = sheet.getRange(1, 1).getValue();
      return value === "" || value === null || value === undefined || String(value).trim() === "";
    }
    return false;
  } catch (err) {
    return false;
  }
}

/* Non-destructive schema migration for one tab. A tab with no header text at
   all gets the full canonical header row (bold). An existing tab keeps its
   legacy header order/columns; only missing canonical headers are appended
   at the next free column by normalized key (case/punctuation-insensitive). */
function ensureCanonicalHeaders_(sheet, canonicalHeaders) {
  if (!sheet || !canonicalHeaders || !canonicalHeaders.length) return false;
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  var head = lastRow >= 1 && lastCol >= 1 ? headers_(sheet) : [];
  var hasAnyHeader = false;
  for (var i = 0; i < head.length; i++) {
    var existing = head[i];
    if (existing !== null && existing !== undefined && String(existing).trim() !== "") {
      hasAnyHeader = true;
      break;
    }
  }
  if (!hasAnyHeader) {
    sheet
      .getRange(1, 1, 1, canonicalHeaders.length)
      .setValues([canonicalHeaders.slice()])
      .setFontWeight("bold");
    invalidateHeaderCache_();
    SpreadsheetApp.flush();
    return true;
  }
  var present = {};
  for (var h = 0; h < head.length; h++) {
    var key = normalizeKey_(head[h]);
    if (key) present[key] = true;
  }
  var nextCol = Math.max(lastCol, 1) + 1;
  var missing = [];
  for (var c = 0; c < canonicalHeaders.length; c++) {
    var canonical = canonicalHeaders[c];
    var canonicalKey = normalizeKey_(canonical);
    if (!canonicalKey || present[canonicalKey]) continue;
    present[canonicalKey] = true;
    missing.push(canonical);
  }
  if (!missing.length) return false;
  sheet.getRange(1, nextCol, 1, missing.length).setValues([missing]).setFontWeight("bold");
  invalidateHeaderCache_();
  SpreadsheetApp.flush();
  return true;
}

function findSheetByName_(spreadsheet, name) {
  if (!spreadsheet) return null;
  var sheets = spreadsheet.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (String(sheets[i].getName()) === name) return sheets[i];
  }
  return null;
}

/* Case/punctuation-insensitive tab lookup so legacy "orders"/"PRODUCTS" tabs
   are adopted instead of shadowed by a brand-new empty canonical tab. */
function findSheetByNormalizedName_(spreadsheet, name) {
  if (!spreadsheet) return null;
  var wanted = normalizeKey_(name);
  if (!wanted) return null;
  var sheets = spreadsheet.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (normalizeKey_(sheets[i].getName()) === wanted) return sheets[i];
  }
  return null;
}

function renameSheetSafely_(sheet, canonicalName) {
  if (!sheet) return null;
  if (String(sheet.getName()) === canonicalName) return sheet;
  try {
    sheet.setName(canonicalName);
    return sheet;
  } catch (err) {
    return sheet;
  }
}

function sheetLooksLikeOrders_(sheet) {
  if (!sheet) return false;
  var head = headers_(sheet);
  if (!head.length) return false;
  var keys = [];
  for (var i = 0; i < head.length; i++) keys.push(normalizeKey_(head[i]));
  if (keys.indexOf("orderid") === -1) return false;
  var markers = [
    "customername", "email", "phone", "itemspurchased",
    "totalamount", "deliveryaddress", "status", "date",
  ];
  var hits = 0;
  for (var m = 0; m < markers.length; m++) {
    if (keys.indexOf(markers[m]) !== -1) hits++;
  }
  return hits >= 2;
}

function sheetLooksLikeProducts_(sheet) {
  if (!sheet) return false;
  var sig = productSheetHeaderScore_(sheet);
  return !!(sig.hasTitle && (sig.hasPrice || sig.hasImage) && sig.score >= 4);
}

/* True when a resolvable spreadsheet carries no usable canonical database
   yet (empty workbook, or a lone default/Sheet1 tab). Used only to prefer a
   bound spreadsheet over a stale pinned SPREADSHEET_ID property. */
function spreadsheetNeedsInit_(spreadsheet) {
  if (!spreadsheet) return true;
  var sheets = spreadsheet.getSheets();
  if (!sheets.length) return true;
  var canonical = {
    orders: true,
    products: true,
    archivedorders: true,
    productbackups: true,
    productbackupsvault: true,
    deletedrecords: true,
  };
  for (var i = 0; i < sheets.length; i++) {
    if (canonical[normalizeKey_(sheets[i].getName())]) return false;
  }
  if (sheets.length === 1 && normalizeKey_(sheets[0].getName()) === "sheet1") return true;
  return false;
}

function findBackupsSheet_(spreadsheet) {
  if (!spreadsheet) return null;
  var sheets = spreadsheet.getSheets();
  var target = PRODUCT_BACKUPS_SHEET_NAME_;
  var alias = PRODUCT_BACKUPS_SHEET_ALIAS_;
  var i;
  for (i = 0; i < sheets.length; i++) {
    if (String(sheets[i].getName()) === target) return sheets[i];
  }
  for (i = 0; i < sheets.length; i++) {
    if (String(sheets[i].getName()) === alias) return sheets[i];
  }
  var aliases = [target, alias, "Vault", "Backups", "Product Vault"];
  var normalized = {};
  for (i = 0; i < aliases.length; i++) normalized[normalizeKey_(aliases[i])] = true;
  for (i = 0; i < sheets.length; i++) {
    if (normalized[normalizeKey_(sheets[i].getName())]) return sheets[i];
  }
  return null;
}

/* Creates a tab positioned directly after `afterName` when that tab exists.
   Never calls ss_(), so initialization cannot recurse into itself. */
function insertSheetAfter_(spreadsheet, name, afterName) {
  var insertAt = -1;
  if (afterName) {
    var sheets = spreadsheet.getSheets();
    for (var i = 0; i < sheets.length; i++) {
      if (sheets[i].getName() === afterName) {
        insertAt = i + 1;
        break;
      }
    }
    if (insertAt > -1) {
      try {
        if (insertAt <= sheets.length) return spreadsheet.insertSheet(name, insertAt);
      } catch (errInsertAt) {}
    }
  }
  return spreadsheet.insertSheet(name);
}

/* Creates/migrates every canonical tab directly on the supplied spreadsheet
   instance. Runs under withLock_ from ensureDatabaseStructure_. Never seeds
   data rows and never calls ss_(). */
function ensureDatabaseTabs_(spreadsheet) {
  var sheets = spreadsheet.getSheets();
  var defaultSheet = null;
  var ordersSheet = findSheetByName_(spreadsheet, "Orders");
  var productsSheet = findSheetByName_(spreadsheet, "Products");
  var i;
  for (i = 0; i < sheets.length; i++) {
    if (normalizeKey_(sheets[i].getName()) === "sheet1" && !defaultSheet) {
      defaultSheet = sheets[i];
    }
  }

  /* Adopt a legacy case-variant Orders tab instead of creating a duplicate. */
  if (!ordersSheet) {
    var ordersCandidate = findSheetByNormalizedName_(spreadsheet, "Orders");
    if (ordersCandidate) {
      ordersSheet = renameSheetSafely_(ordersCandidate, "Orders");
      if (ordersSheet && ordersSheet.getName() === "Orders") defaultSheet = null;
    }
  }
  /* Fresh workbook: reuse the blank default tab as "Orders". A non-blank
     Sheet1 that already looks like the orders table is adopted as well. */
  if (!ordersSheet && defaultSheet) {
    if (isBlankInitSheet_(defaultSheet) || sheetLooksLikeOrders_(defaultSheet)) {
      ordersSheet = renameSheetSafely_(defaultSheet, "Orders");
      if (ordersSheet && ordersSheet.getName() === "Orders") defaultSheet = null;
    }
  }
  if (!ordersSheet) ordersSheet = insertSheetAfter_(spreadsheet, "Orders", "");
  ensureCanonicalHeaders_(ordersSheet, ORDER_HEADERS);

  /* Detect an existing legacy catalogue alias/header-signature before creating
     a new empty "Products" tab, so a renamed catalogue is never shadowed.
     Canonical tabs are preferred by name; a legacy catalogue tab is renamed
     to "Products" (preserving every row) when no canonical Products exists. */
  if (!productsSheet) {
    var productsInfo = productsSheetInfo_(spreadsheet);
    if (productsInfo.sheet) {
      if (String(productsInfo.sheet.getName()) === "Products") {
        productsSheet = productsInfo.sheet;
      } else {
        productsSheet = renameSheetSafely_(productsInfo.sheet, "Products");
      }
      if (productsSheet && productsSheet.getName() === "Products" && defaultSheet === productsSheet) {
        defaultSheet = null;
      }
    }
  }
  if (!productsSheet && defaultSheet && sheetLooksLikeProducts_(defaultSheet)) {
    productsSheet = renameSheetSafely_(defaultSheet, "Products");
    if (productsSheet && productsSheet.getName() === "Products") defaultSheet = null;
  }
  if (!productsSheet) {
    productsSheet = insertSheetAfter_(spreadsheet, "Products", "Orders");
  }
  ensureCanonicalHeaders_(productsSheet, PRODUCT_HEADERS);

  var archivedSheet = findSheetByName_(spreadsheet, ARCHIVED_ORDERS_SHEET_NAME_);
  if (!archivedSheet) {
    var archivedCandidate = findSheetByNormalizedName_(
      spreadsheet,
      ARCHIVED_ORDERS_SHEET_NAME_
    );
    if (archivedCandidate) {
      archivedSheet = renameSheetSafely_(archivedCandidate, ARCHIVED_ORDERS_SHEET_NAME_);
    }
  }
  if (!archivedSheet) {
    archivedSheet = insertSheetAfter_(
      spreadsheet,
      ARCHIVED_ORDERS_SHEET_NAME_,
      "Orders"
    );
  }
  ensureCanonicalHeaders_(archivedSheet, ARCHIVED_ORDER_HEADERS);

  var backupsSheet = findBackupsSheet_(spreadsheet);
  if (backupsSheet && String(backupsSheet.getName()) !== PRODUCT_BACKUPS_SHEET_NAME_) {
    backupsSheet = renameSheetSafely_(backupsSheet, PRODUCT_BACKUPS_SHEET_NAME_);
  }
  if (!backupsSheet) {
    backupsSheet = insertSheetAfter_(
      spreadsheet,
      PRODUCT_BACKUPS_SHEET_NAME_,
      "Products"
    );
  }
  ensureCanonicalHeaders_(backupsSheet, PRODUCT_BACKUPS_HEADERS);

  var deletedSheet = findSheetByName_(spreadsheet, DELETED_RECORDS_SHEET_NAME_);
  if (!deletedSheet) {
    var deletedCandidate = findSheetByNormalizedName_(
      spreadsheet,
      DELETED_RECORDS_SHEET_NAME_
    );
    if (deletedCandidate) {
      deletedSheet = renameSheetSafely_(deletedCandidate, DELETED_RECORDS_SHEET_NAME_);
    }
  }
  if (!deletedSheet) {
    deletedSheet = insertSheetAfter_(
      spreadsheet,
      DELETED_RECORDS_SHEET_NAME_,
      "Products"
    );
  }
  ensureCanonicalHeaders_(deletedSheet, DELETED_RECORDS_HEADERS);

  /* Remove a leftover blank default tab only after every canonical tab
     exists, and only when it is safe to delete (more than one tab remains).
     Non-blank legacy sheets are never deleted. */
  var afterSheets = spreadsheet.getSheets();
  if (afterSheets.length > 1) {
    for (i = 0; i < afterSheets.length; i++) {
      if (
        normalizeKey_(afterSheets[i].getName()) === "sheet1" &&
        isBlankInitSheet_(afterSheets[i])
      ) {
        try {
          spreadsheet.deleteSheet(afterSheets[i]);
        } catch (errDeleteDefault) {}
        break;
      }
    }
  }
  SpreadsheetApp.flush();
}

function rememberSpreadsheet_(spreadsheet) {
  if (!spreadsheet) return null;
  cachedSpreadsheet_ = spreadsheet;
  try {
    var id = String(spreadsheet.getId() || "").trim();
    if (id) scriptCachePut_("LUREI_SSID_" + CODE_VERSION_, id, STRUCTURE_CACHE_TTL_SECONDS_);
  } catch (err) {}
  return spreadsheet;
}

function ensureDatabaseStructure_(spreadsheet) {
  if (!spreadsheet) throw new Error("A spreadsheet instance is required.");
  var id = "";
  try {
    id = String(spreadsheet.getId() || "");
  } catch (errId) {}
  if (id && ensuredStructureSpreadsheetId_ === id) return;
  var markerKey = id ? "LUREI_STRUCT_OK_" + CODE_VERSION_ + "_" + id : "";
  if (markerKey && scriptCacheGet_(markerKey) === "1") {
    ensuredStructureSpreadsheetId_ = id;
    return;
  }
  if (ensuringDatabaseStructure_) return;
  withLock_(function () {
    if (id && ensuredStructureSpreadsheetId_ === id) return;
    if (markerKey && scriptCacheGet_(markerKey) === "1") {
      ensuredStructureSpreadsheetId_ = id;
      return;
    }
    if (ensuringDatabaseStructure_) return;
    ensuringDatabaseStructure_ = true;
    try {
      ensureDatabaseTabs_(spreadsheet);
      if (id) {
        ensuredStructureSpreadsheetId_ = id;
        scriptCachePut_(markerKey, "1", STRUCTURE_CACHE_TTL_SECONDS_);
      }
    } finally {
      ensuringDatabaseStructure_ = false;
    }
  });
}

/* Resolves the working spreadsheet safely under the script lock:
   1. Valid, accessible SPREADSHEET_ID property.
   2. Active/bound spreadsheet (and persist its ID to SPREADSHEET_ID).
      If SPREADSHEET_ID is stale and points at an uninitialized Sheet1-only
      workbook while the script is bound to a real database, the bound
      spreadsheet wins so reads never hit the wrong empty file.
   3. Create a dedicated Drive spreadsheet "Lurei Backend Database" and
      persist its ID. A stale/inaccessible SPREADSHEET_ID never blocks
      recovery. */
function resolveSpreadsheet_() {
  if (cachedSpreadsheet_) return cachedSpreadsheet_;
  /* Fast path: reuse the cached spreadsheet id from CacheService so ordinary
     reads open the workbook directly without waiting on the script lock. */
  var cachedId = scriptCacheGet_("LUREI_SSID_" + CODE_VERSION_);
  if (cachedId) {
    try {
      var fastSpreadsheet = SpreadsheetApp.openById(String(cachedId));
      if (fastSpreadsheet) {
        cachedSpreadsheet_ = fastSpreadsheet;
        return fastSpreadsheet;
      }
    } catch (errFast) {}
  }
  return withLock_(function () {
    if (cachedSpreadsheet_) return cachedSpreadsheet_;
    var props = PropertiesService.getScriptProperties();
    var configuredId = String(prop_(SPREADSHEET_ID_PROPERTY_, "") || "").trim();
    var active = null;
    try {
      active = SpreadsheetApp.getActiveSpreadsheet();
    } catch (errActive) {
      active = null;
    }
    var activeId = "";
    if (active) {
      try {
        activeId = String(active.getId() || "").trim();
      } catch (errActiveId) {}
    }
    var configured = null;
    if (configuredId) {
      try {
        configured = SpreadsheetApp.openById(configuredId);
      } catch (errConfigured) {
        configured = null;
      }
    }
    if (
      configured &&
      active &&
      activeId &&
      activeId !== configuredId &&
      spreadsheetNeedsInit_(configured) &&
      !spreadsheetNeedsInit_(active)
    ) {
      try {
        props.setProperty(SPREADSHEET_ID_PROPERTY_, activeId);
      } catch (errSaveSwitch) {}
      return rememberSpreadsheet_(active);
    }
    if (configured) {
      return rememberSpreadsheet_(configured);
    }
    if (active) {
      if (activeId && activeId !== configuredId) {
        try {
          props.setProperty(SPREADSHEET_ID_PROPERTY_, activeId);
        } catch (errSaveActive) {}
      }
      return rememberSpreadsheet_(active);
    }
    var created = SpreadsheetApp.create(DATABASE_SPREADSHEET_TITLE_);
    if (!created) {
      throw new Error(
        'Could not create the Drive spreadsheet "' + DATABASE_SPREADSHEET_TITLE_ + '".'
      );
    }
    var createdId = "";
    try {
      createdId = String(created.getId() || "").trim();
    } catch (errCreatedId) {}
    if (!createdId) {
      throw new Error(
        'Created "' + DATABASE_SPREADSHEET_TITLE_ + '" but Drive returned no spreadsheet ID.'
      );
    }
    try {
      props.setProperty(SPREADSHEET_ID_PROPERTY_, createdId);
    } catch (errSaveCreated) {
      throw new Error(
        'Created the database spreadsheet "' +
          DATABASE_SPREADSHEET_TITLE_ +
          '" (' +
          createdId +
          ") but could not save Script Property " +
          SPREADSHEET_ID_PROPERTY_ +
          ": " +
          String((errSaveCreated && errSaveCreated.message) || errSaveCreated)
      );
    }
    return rememberSpreadsheet_(created);
  });
}

function ss_() {
  var spreadsheet = resolveSpreadsheet_();
  ensureDatabaseStructure_(spreadsheet);
  return spreadsheet;
}

function ordersSheet_() {
  var spreadsheet = ss_();
  return spreadsheet.getSheetByName("Orders") || spreadsheet.getSheets()[0];
}

/* Null (not throw) when there is no Archived Orders tab yet — reads degrade
   to [] instead of creating a tab just to answer a list request. */
function archivedOrdersSheet_() {
  var sheets = ss_().getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() === "Archived Orders") return sheets[i];
  }
  return null;
}

function ensureArchivedOrdersSheet_() {
  var sheet = archivedOrdersSheet_();
  if (sheet) {
    ensureArchivedOrderHeaders_(sheet);
    return sheet;
  }
  var spreadsheet = ss_();
  var sheets = spreadsheet.getSheets();
  var insertAt = -1;
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() === "Orders") {
      insertAt = i + 1;
      break;
    }
  }
  try {
    sheet =
      insertAt > -1 && insertAt <= sheets.length
        ? spreadsheet.insertSheet("Archived Orders", insertAt)
        : spreadsheet.insertSheet("Archived Orders");
  } catch (err) {
    sheet = spreadsheet.insertSheet("Archived Orders");
  }
  ensureArchivedOrderHeaders_(sheet);
  return sheet;
}

function ensureArchivedOrderHeaders_(sheet) {
  if (!sheet) return;
  ensureCanonicalHeaders_(sheet, ARCHIVED_ORDER_HEADERS);
}

var PRODUCT_SHEET_ALIASES_ = [
  "products", "product", "catalogue", "catalog", "inventory", "shop",
  "store", "productlist", "productslist", "productcatalogue",
  "productcatalog", "items", "stock",
];
var PRODUCT_SHEET_EXCLUDE_PATTERN_ =
  /(order|archive|backup|recycle|trash|bin|history|log(?!ue)|audit|setting|config|meta|summary|report|customer|user|admin|payment|invoice|deleted|tombstone|record)/;

function productSheetHeaderScore_(sheet) {
  if (!sheet) return { score: 0, hasTitle: false, hasPrice: false, hasImage: false, hasId: false };
  var head = headers_(sheet);
  if (!head.length) {
    return { score: 0, hasTitle: false, hasPrice: false, hasImage: false, hasId: false };
  }
  var keys = head.map(function (h) {
    return normalizeKey_(h);
  });
  var has = function (names) {
    for (var n = 0; n < names.length; n++) {
      if (keys.indexOf(normalizeKey_(names[n])) !== -1) return true;
    }
    return false;
  };
  var hasTitle = has(["title", "name", "productname", "producttitle", "itemname"]);
  var hasPrice = has(["price", "priceaed", "aed", "amount", "cost", "unitprice"]);
  var hasImage = has(["image", "img", "imageurl", "images", "gallery", "photo", "picture"]);
  var hasId = has(["productid", "id", "sku", "productsku", "itemid"]);
  var score = 0;
  if (hasTitle) score += 3;
  if (hasPrice) score += 2;
  if (hasImage) score += 1;
  if (hasId) score += 1;
  return { score: score, hasTitle: hasTitle, hasPrice: hasPrice, hasImage: hasImage, hasId: hasId };
}

/* Resolves the catalogue tab flexibly: exact "Products" first, then
   normalized aliases (catalogue/catalog/inventory/shop/store/items...),
   then a name match containing product/catalog/inventory, then a
   header-signature scan (title + price/image) for renamed tabs. Sheets that
   look like Orders/backups/archives are always excluded. Null (not throw)
   when nothing matches — reads degrade to an explicit 0-row report. */
function productsSheetInfo_(spreadsheet) {
  var ss = spreadsheet || ss_();
  var sheets = ss.getSheets();
  var i, sheet, name, norm;
  var sheetNames = sheets.map(function (s) {
    return s.getName();
  });

  for (i = 0; i < sheets.length; i++) {
    if (String(sheets[i].getName()).trim() === "Products") {
      return {
        sheet: sheets[i],
        sheetName: sheets[i].getName(),
        matchType: "exact",
        sheetNames: sheetNames,
      };
    }
  }

  for (i = 0; i < sheets.length; i++) {
    sheet = sheets[i];
    name = sheet.getName();
    norm = normalizeKey_(name);
    if (PRODUCT_SHEET_EXCLUDE_PATTERN_.test(norm)) continue;
    if (PRODUCT_SHEET_ALIASES_.indexOf(norm) !== -1) {
      return {
        sheet: sheet,
        sheetName: name,
        matchType: "alias",
        sheetNames: sheetNames,
      };
    }
  }

  for (i = 0; i < sheets.length; i++) {
    sheet = sheets[i];
    name = sheet.getName();
    norm = normalizeKey_(name);
    if (PRODUCT_SHEET_EXCLUDE_PATTERN_.test(norm)) continue;
    if (/(product|catalog|inventory)/.test(norm)) {
      return {
        sheet: sheet,
        sheetName: name,
        matchType: "name-match",
        sheetNames: sheetNames,
      };
    }
  }

  var best = null;
  for (i = 0; i < sheets.length; i++) {
    sheet = sheets[i];
    norm = normalizeKey_(sheet.getName());
    if (PRODUCT_SHEET_EXCLUDE_PATTERN_.test(norm)) continue;
    var sig = productSheetHeaderScore_(sheet);
    if (!sig.hasTitle || (!sig.hasPrice && !sig.hasImage)) continue;
    if (sig.score < 4) continue;
    if (
      !best ||
      sig.score > best.score ||
      (sig.score === best.score && sheet.getLastRow() > best.sheet.getLastRow())
    ) {
      best = { sheet: sheet, score: sig.score };
    }
  }
  if (best) {
    return {
      sheet: best.sheet,
      sheetName: best.sheet.getName(),
      matchType: "header-signature",
      sheetNames: sheetNames,
    };
  }

  return { sheet: null, sheetName: "", matchType: "", sheetNames: sheetNames };
}

/* Null (not throw) when there is no Products tab — reads degrade to an
   explicit empty report with diagnostic metadata. */
function productsSheet_() {
  return productsSheetInfo_().sheet;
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
  if (!sheet) return;
  ensureCanonicalHeaders_(sheet, PRODUCT_HEADERS);
}

function backupsSheet_() {
  return findBackupsSheet_(ss_());
}

/* Get-or-create the append-only "Product Backups" tab, placed after the
   Products tab when possible. Sync/cleanup never deletes, clears or rewrites
   old rows; only the explicit admin deleteProductBackup action removes one
   snapshot row. */
function ensureBackupsSheet_() {
  var sheet = backupsSheet_();
  if (sheet) {
    ensureBackupHeaders_(sheet);
    return sheet;
  }
  var spreadsheet = ss_();
  var sheets = spreadsheet.getSheets();
  var insertAt = -1;
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() === "Products") {
      insertAt = i + 1;
      break;
    }
  }
  try {
    sheet =
      insertAt > -1 && insertAt <= sheets.length
        ? spreadsheet.insertSheet("Product Backups", insertAt)
        : spreadsheet.insertSheet("Product Backups");
  } catch (err) {
    sheet = spreadsheet.insertSheet("Product Backups");
  }
  ensureBackupHeaders_(sheet);
  return sheet;
}

function ensureBackupHeaders_(sheet) {
  if (!sheet) return;
  ensureCanonicalHeaders_(sheet, PRODUCT_BACKUPS_HEADERS);
}

function requireProducts_() {
  /* Was a hard throw when the tab was missing, which made the very first
     admin publish fail with 'No "Products" sheet in this spreadsheet.' The
     tab is now created on demand, so a fresh spreadsheet works immediately. */
  return ensureProductsSheet_();
}

function headers_(sheet) {
  if (!sheet) return [];
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return [];
  var cacheKey = String(sheet.getName()) + "|" + String(lastCol);
  if (Object.prototype.hasOwnProperty.call(cachedHeaders_, cacheKey)) {
    return cachedHeaders_[cacheKey].slice();
  }
  var head = sheet
    .getRange(1, 1, 1, lastCol)
    .getValues()[0]
    .map(function (h) {
      return String(h);
    });
  cachedHeaders_[cacheKey] = head;
  return head.slice();
}

function columnIndex_(sheet, name) {
  var i = headers_(sheet).indexOf(name);
  return i === -1 ? -1 : i + 1;
}

/* First 1-based column matching any of the names, or -1. Falls back to a
   case/punctuation-insensitive header match. Reads the header row once. */
function columnByNames_(sheet, names) {
  if (!sheet || !names || !names.length) return -1;
  var head = headers_(sheet);
  if (!head.length) return -1;
  for (var i = 0; i < names.length; i++) {
    var exact = head.indexOf(names[i]);
    if (exact !== -1) return exact + 1;
  }
  var wanted = [];
  for (var n = 0; n < names.length; n++) wanted.push(normalizeKey_(names[n]));
  for (var c = 0; c < head.length; c++) {
    if (wanted.indexOf(normalizeKey_(head[c])) !== -1) return c + 1;
  }
  return -1;
}

/* Ensure a canonical extra column exists (case/punctuation-insensitive). */
function ensureProductColumn_(sheet, name) {
  if (!sheet) return;
  if (columnByNames_(sheet, [name]) !== -1) return;
  sheet.getRange(1, sheet.getLastColumn() + 1).setValue(name);
  invalidateHeaderCache_();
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
   undefined, null and "" fall through). Mirrors the dashboard reader.
   Falls back to a case/punctuation-insensitive key match (e.g. "Price AED"
   matches "price_aed", "Image URL" matches "imageUrl"). */
function pick_(obj, names, fallback) {
  if (!obj || typeof obj !== "object") return fallback;
  for (var i = 0; i < names.length; i++) {
    var value = obj[names[i]];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  var wanted = [];
  for (var n = 0; n < names.length; n++) {
    var key = normalizeKey_(names[n]);
    if (key && wanted.indexOf(key) === -1) wanted.push(key);
  }
  if (!wanted.length) return fallback;
  for (var k in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    if (wanted.indexOf(normalizeKey_(k)) === -1) continue;
    var alt = obj[k];
    if (alt !== undefined && alt !== null && alt !== "") return alt;
  }
  return fallback;
}

/* Every non-blank value stored under any of the alias spellings, so gallery
   fields or multiple image columns are never lost to alias variance. */
function valuesByNames_(obj, names) {
  var out = [];
  if (!obj || typeof obj !== "object") return out;
  var wanted = [];
  for (var n = 0; n < names.length; n++) {
    var key = normalizeKey_(names[n]);
    if (key && wanted.indexOf(key) === -1) wanted.push(key);
  }
  for (var k in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    if (wanted.indexOf(normalizeKey_(k)) === -1) continue;
    var value = obj[k];
    if (value === undefined || value === null || value === "") continue;
    out.push(value);
  }
  return out;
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

function findRowByNames_(sheet, names, value) {
  /* Exact canonical headers first, then normalized spelling fallback
     (e.g. "Snapshot ID" matches a legacy "snapshot_id" column). */
  var col = columnByNames_(sheet, names);
  if (col === -1) return null;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  /* Normalized comparison: both sides become trimmed, case-folded strings,
     so "LUREI-123 ", "lurei-123" and "LUREI-123" all match the same row. */
  var key = normalizeId_(value);
  if (!key) return null;
  var values = sheet.getRange(2, col, lastRow - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (normalizeId_(values[i][0]) === key) return i + 2;
  }
  return null;
}

function findRowBy_(sheet, column, value) {
  return findRowByNames_(sheet, [column], value);
}

/* Canonical ID form for every comparison in this file: trimmed and
   lowercased. Order IDs are case-insensitive identifiers (LUREI-123). */
function normalizeId_(value) {
  return String(value === undefined || value === null ? "" : value).trim().toLowerCase();
}

/* Resolves the order identifier from every spelling the clients send
   (orderId / order_id / id / "Order ID", flat or nested in order/archivedOrder). */
function orderIdFromPayload_(payload) {
  payload = payload && typeof payload === "object" ? payload : {};
  var nested = payload.order && typeof payload.order === "object" ? payload.order : null;
  var archived =
    payload.archivedOrder && typeof payload.archivedOrder === "object"
      ? payload.archivedOrder
      : null;
  var candidates = [payload.orderId, payload.order_id, payload.id, payload["Order ID"]];
  if (nested) {
    candidates = candidates.concat([
      nested.orderId,
      nested.order_id,
      nested.id,
      nested["Order ID"],
    ]);
  }
  if (archived) {
    candidates = candidates.concat([
      archived.orderId,
      archived.order_id,
      archived.id,
      archived["Order ID"],
    ]);
  }
  for (var i = 0; i < candidates.length; i++) {
    var value = candidates[i];
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return String(value).trim();
    }
  }
  return "";
}

/* Resolves whichever identifier the caller has across every known spelling
   plus a Column A / Column B full-scan fallback for legacy sheets whose
   header differs from all of them. Comparison is normalized (trimmed +
   case-insensitive) on both sides. */
function findOrderRow_(sheet, id) {
  var key = normalizeId_(id);
  if (!key) return null;
  var names = ["Order ID", "OrderID", "Order Id", "ORDER ID", "order_id", "orderId", "ID", "id"];
  var row = findRowByNames_(sheet, names, key);
  if (row) return row;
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
function canonicalHeadersForSheet_(sheet) {
  if (!sheet) return [];
  var name = normalizeKey_(sheet.getName());
  if (name === "orders") return ORDER_HEADERS.slice();
  if (name === "archivedorders") return ARCHIVED_ORDER_HEADERS.slice();
  if (name === "productbackups") return PRODUCT_BACKUPS_HEADERS.slice();
  if (name === "deletedrecords") return DELETED_RECORDS_HEADERS.slice();
  if (name === "products") return PRODUCT_HEADERS.slice();
  return [];
}

function appendByHeaders_(sheet, record) {
  var head = headers_(sheet);
  if (!head.length) {
    /* Never write a data row into row 1 as if it were the header row. */
    var canonical = canonicalHeadersForSheet_(sheet);
    if (canonical.length) {
      sheet.getRange(1, 1, 1, canonical.length).setValues([canonical]).setFontWeight("bold");
      invalidateHeaderCache_();
      head = canonical;
    } else {
      throw new Error(
        'Sheet "' + sheet.getName() + '" has no header row; refusing to append a data row.'
      );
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
  var deletedSet = tombstoneIdSet_(TOMBSTONE_TYPE_.ORDER);
  var result = [];
  for (var i = 1; i < data.length; i++) {
    var row = rowObject_(head, data[i]);
    var idKey = normalizeId_(
      pick_(row, ["Order ID", "OrderID", "Order Id", "order_id", "orderId", "ID", "id"], "")
    );
    if (idKey && deletedSet[idKey]) continue;
    result.push(row);
  }
  return result;
}

function insertOrder_(order) {
  return withLock_(function () {
    order = order && typeof order === "object" ? order : {};
    var items = pick_(order, ["items", "Items Purchased", "Items"], []);
    var total = Number(pick_(order, ["total", "totalAmount", "totalAED", "Total Amount"], 0));
    var suppliedOrderId = String(
      pick_(order, ["orderId", "order_id", "Order ID"], "") || ""
    ).trim();
    var orderId = suppliedOrderId;
    var sheet = ordersSheet_();
    if (!orderId) {
      for (var attempt = 0; attempt < 5; attempt++) {
        var candidate = "LUREI-" + Math.floor(10000 + Math.random() * 90000);
        if (!findOrderRow_(sheet, candidate) && !tombstoneFor_(TOMBSTONE_TYPE_.ORDER, candidate)) {
          orderId = candidate;
          break;
        }
      }
      if (!orderId) orderId = "LUREI-" + Date.now();
    }
    /* A deleted order ID is permanently retired: a retried/queued client
       insert must never resurrect it. The dashboard and storefront generate
       a fresh Order ID for genuinely new orders. */
    if (tombstoneFor_(TOMBSTONE_TYPE_.ORDER, orderId)) {
      throw new Error("Order id " + orderId + " was deleted and cannot be re-created.");
    }
    var record = {
      "Order ID": orderId,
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
    /* Idempotent by Order ID: a retried insert with an explicit Order ID
       returns the existing row instead of appending a duplicate. */
    var existingRow = suppliedOrderId ? findOrderRow_(sheet, orderId) : null;
    if (existingRow) {
      var head = headers_(sheet);
      var existing = rowObject_(
        head,
        sheet.getRange(existingRow, 1, 1, head.length).getValues()[0]
      );
      existing._row = existingRow;
      return existing;
    }
    var rowNumber = appendByHeaders_(sheet, record);
    SpreadsheetApp.flush();
    bumpRevision_();
    record._row = rowNumber;
    return record;
  });
}

function updateOrderStatus_(orderId, status) {
  return withLock_(function () {
    if (tombstoneFor_(TOMBSTONE_TYPE_.ORDER, orderId)) {
      throw new Error("Order id " + orderId + " was deleted and cannot be updated.");
    }
    var sheet = ordersSheet_();
    var row = findOrderRow_(sheet, orderId);
    if (!row) throw new Error("No order with id " + orderId);
    var next = status || "pending";
    if (!setCellByNames_(sheet, row, ["Status", "status"], next)) {
      throw new Error("No Status column on the Orders sheet.");
    }
    SpreadsheetApp.flush();
    bumpRevision_();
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
    if (tombstoneFor_(TOMBSTONE_TYPE_.ORDER, key)) {
      throw new Error("Order id " + key + " was deleted and cannot be updated.");
    }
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
    SpreadsheetApp.flush();
    bumpRevision_();
    return { orderId: key, paymentStatus: next };
  });
}

/* ---------------- full order snapshot helpers ---------------- */

function parseOrderSnapshotJson_(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    var parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    return null;
  }
}

function orderDateText_(value) {
  if (value === null || value === undefined) return "";
  if (Object.prototype.toString.call(value) === "[object Date]") {
    try {
      return value.toISOString();
    } catch (err) {
      return String(value);
    }
  }
  return String(value);
}

/* Builds the canonical full order object stored in "Order Snapshot".
   Priority: explicit nested orderSnapshot > supplied order fields > fallback
   live/archived row cells. Internal underscore flags are never persisted. */
function buildOrderSnapshot_(order, fallbackRow) {
  var source =
    order && typeof order === "object" && !Array.isArray(order) ? order : {};
  var nested =
    source.orderSnapshot &&
    typeof source.orderSnapshot === "object" &&
    !Array.isArray(source.orderSnapshot)
      ? source.orderSnapshot
      : null;
  var row =
    fallbackRow && typeof fallbackRow === "object" && !Array.isArray(fallbackRow)
      ? fallbackRow
      : null;
  var snapshot = {};
  var copyInto = function (input) {
    if (!input || typeof input !== "object") return;
    for (var key in input) {
      if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
      if (key.charAt(0) === "_") continue;
      var norm = normalizeKey_(key);
      if (norm === "ordersnapshot" || norm === "snapshot") continue;
      snapshot[key] = input[key];
    }
  };
  copyInto(row);
  copyInto(source);
  copyInto(nested);

  var items = pick_(snapshot, ["items", "Items Purchased", "Items"], []);
  var total = Number(
    pick_(snapshot, ["totalAED", "total", "totalAmount", "total_aed", "Total Amount"], 0)
  );
  var createdAt = orderDateText_(
    pick_(snapshot, ["createdAt", "created_at", "Date", "date", "timestamp", "orderDate", "order_date"], "")
  );
  var completedAt = orderDateText_(
    pick_(snapshot, ["completedAt", "completed_at", "Completed At"], "")
  );

  snapshot.orderId = String(
    pick_(snapshot, ["orderId", "order_id", "Order ID"], "") || ""
  ).trim();
  snapshot.customerName = pick_(
    snapshot,
    ["customerName", "Customer Name", "customer", "name"],
    "N/A"
  );
  snapshot.email = pick_(snapshot, ["email", "Email"], "N/A");
  snapshot.phone = pick_(snapshot, ["phone", "Phone"], "N/A");
  snapshot.address = pick_(
    snapshot,
    ["address", "Delivery Address", "deliveryAddress", "Address"],
    "N/A"
  );
  snapshot.items = items;
  snapshot.totalAED = isFinite(total) ? total : 0;
  snapshot.status = String(pick_(snapshot, ["status", "Status"], "Pending") || "Pending");
  snapshot.createdAt = createdAt;
  if (!snapshot.date) snapshot.date = createdAt;
  snapshot.payment = pick_(snapshot, ["payment", "Payment"], "");
  snapshot.paymentMethod = pick_(
    snapshot,
    ["paymentMethod", "payment_method", "Payment Method"],
    ""
  );
  snapshot.paymentStatus = pick_(
    snapshot,
    ["paymentStatus", "payment_status", "Payment Status"],
    ""
  );
  snapshot.requestedDeliveryDate = pick_(
    snapshot,
    ["requestedDeliveryDate", "requested_delivery_date", "Requested Delivery Date"],
    ""
  );
  snapshot.currencyAtOrder = pick_(
    snapshot,
    ["currencyAtOrder", "currency_at_order", "Currency", "currency"],
    ""
  );
  if (completedAt) snapshot.completedAt = completedAt;
  return snapshot;
}

/* Keeps the JSON well inside the 45k Google Sheets cell cap. Oversized
   values are trimmed first; the snapshot is never silently dropped. */
function serializeOrderSnapshot_(snapshot) {
  var text = "";
  try {
    text = JSON.stringify(snapshot);
  } catch (err) {
    text = "";
  }
  if (!text) text = "{}";
  if (text.length <= SHEETS_TEXT_LIMIT) return text;
  var trim = function (value) {
    if (typeof value === "string") {
      return value.length > 4000 ? value.slice(0, 4000) : value;
    }
    if (Array.isArray(value)) {
      return value.map(function (item) {
        return trim(item);
      });
    }
    if (value && typeof value === "object") {
      var copy = {};
      for (var key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key)) copy[key] = trim(value[key]);
      }
      return copy;
    }
    return value;
  };
  try {
    text = JSON.stringify(trim(snapshot));
  } catch (err2) {
    text = "";
  }
  if (text.length <= SHEETS_TEXT_LIMIT) return text;
  try {
    text = JSON.stringify({
      orderId: snapshot.orderId,
      customerName: snapshot.customerName,
      email: snapshot.email,
      phone: snapshot.phone,
      address: snapshot.address,
      items: snapshot.items,
      totalAED: snapshot.totalAED,
      status: snapshot.status,
      createdAt: snapshot.createdAt,
      completedAt: snapshot.completedAt || "",
      payment: snapshot.payment,
      paymentMethod: snapshot.paymentMethod,
      paymentStatus: snapshot.paymentStatus,
      requestedDeliveryDate: snapshot.requestedDeliveryDate,
      currencyAtOrder: snapshot.currencyAtOrder,
    });
  } catch (err3) {
    text = "{}";
  }
  return safeSheetText_(text) || "{}";
}

function buildArchivedOrderRecord_(snapshot, orderId, completedAt) {
  var items = snapshot.items;
  var total = Number(snapshot.totalAED);
  return {
    "Order ID": orderId,
    "Customer Name": snapshot.customerName || "N/A",
    Email: snapshot.email || "N/A",
    Phone: snapshot.phone || "N/A",
    "Items Purchased":
      items && typeof items === "object"
        ? JSON.stringify(items)
        : items === "" || items === undefined || items === null
          ? "N/A"
          : String(items),
    "Total Amount": isFinite(total) ? total : 0,
    "Delivery Address": snapshot.address || "N/A",
    Status: "Completed",
    Date: snapshot.createdAt || snapshot.date || new Date().toISOString(),
    Payment: snapshot.payment || "",
    "Payment Method": snapshot.paymentMethod || "",
    "Requested Delivery Date": snapshot.requestedDeliveryDate || "",
    Currency: snapshot.currencyAtOrder || "",
    "Payment Status": snapshot.paymentStatus || "",
    "Completed At": completedAt,
    "Order Snapshot": serializeOrderSnapshot_(snapshot),
  };
}

/* Builds a live Orders row from a stored snapshot, carrying every canonical
   and extended field (payment, delivery date, currency, status, items). */
function buildLiveOrderRecord_(snapshot, orderId) {
  var items = snapshot.items;
  var itemsCell =
    items && typeof items === "object"
      ? JSON.stringify(items)
      : items === "" || items === undefined || items === null
        ? "N/A"
        : String(items);
  var total = Number(snapshot.totalAED);
  total = isFinite(total) ? total : 0;
  var createdAt = orderDateText_(
    snapshot.createdAt !== undefined && snapshot.createdAt !== ""
      ? snapshot.createdAt
      : snapshot.date !== undefined
        ? snapshot.date
        : new Date().toISOString()
  ) || new Date().toISOString();
  var customerName = snapshot.customerName || "N/A";
  var email = snapshot.email || "N/A";
  var phone = snapshot.phone || "N/A";
  var address = snapshot.address || "N/A";
  var status = String(snapshot.status || "Pending");
  return {
    "Order ID": orderId,
    orderId: orderId,
    "Customer Name": customerName,
    customerName: customerName,
    "Email": email,
    email: email,
    "Phone": phone,
    phone: phone,
    "Items Purchased": itemsCell,
    Items: itemsCell,
    items: itemsCell,
    "Total Amount": total,
    Total: total,
    total: total,
    totalAmount: total,
    totalAED: total,
    "Delivery Address": address,
    Address: address,
    address: address,
    "Status": status,
    status: status,
    "Date": createdAt,
    date: createdAt,
    createdAt: createdAt,
    Payment: snapshot.payment || "",
    payment: snapshot.payment || "",
    "Payment Method": snapshot.paymentMethod || "",
    paymentMethod: snapshot.paymentMethod || "",
    "Requested Delivery Date": snapshot.requestedDeliveryDate || "",
    requestedDeliveryDate: snapshot.requestedDeliveryDate || "",
    Currency: snapshot.currencyAtOrder || "",
    currencyAtOrder: snapshot.currencyAtOrder || "",
    "Payment Status": snapshot.paymentStatus || "",
    paymentStatus: snapshot.paymentStatus || "",
  };
}

/* Upserts the restored order into the live Orders tab. Ensures extended
   headers exist before writing so payment/delivery metadata is not dropped
   on legacy sheets. */
function writeRestoredOrderRow_(sheet, snapshot, orderId) {
  var record = buildLiveOrderRecord_(snapshot, orderId);
  if (!headers_(sheet).length) {
    sheet.getRange(1, 1, 1, ORDER_HEADERS.length).setValues([ORDER_HEADERS]);
  }
  var extended = [
    "Payment",
    "Payment Method",
    "Requested Delivery Date",
    "Currency",
    "Payment Status",
  ];
  for (var e = 0; e < extended.length; e++) {
    var header = extended[e];
    if (!record[header]) continue;
    if (columnByNames_(sheet, [header]) === -1) {
      sheet.getRange(1, sheet.getLastColumn() + 1).setValue(header).setFontWeight("bold");
    }
  }
  var head = headers_(sheet);
  var existingRow = findOrderRow_(sheet, orderId);
  if (existingRow) {
    for (var c = 0; c < head.length; c++) {
      var value = matchRecordKey_(record, head[c]);
      if (value === undefined) continue;
      sheet.getRange(existingRow, c + 1).setValue(safeSheetValue_(value));
    }
  } else {
    appendByHeaders_(sheet, record);
  }
  SpreadsheetApp.flush();
}

/* Server-side safety net for deleteOrder_: if the live row is present and the
   archived record was not permanently tombstoned, capture its full snapshot
   into Archived Orders before the live row is removed. */
function archiveLiveOrderRowIfNeeded_(liveRowObj, orderId) {
  if (!liveRowObj) return false;
  if (tombstoneFor_(TOMBSTONE_TYPE_.ARCHIVED_ORDER, orderId)) return false;
  var sheet = ensureArchivedOrdersSheet_();
  var snapshot = buildOrderSnapshot_(liveRowObj);
  snapshot.orderId = orderId;
  var existing = findOrderRow_(sheet, orderId);
  if (existing) {
    var head = headers_(sheet);
    var current = rowObject_(
      head,
      sheet.getRange(existing, 1, 1, head.length).getValues()[0]
    );
    if (!parseOrderSnapshotJson_(pick_(current, ["Order Snapshot", "orderSnapshot", "order_snapshot"], ""))) {
      var existingCompletedAt = String(
        pick_(current, ["Completed At", "completed_at"], "") || snapshot.completedAt || new Date().toISOString()
      );
      snapshot.completedAt = snapshot.completedAt || existingCompletedAt;
      if (
        setCellByNames_(
          sheet,
          existing,
          ["Order Snapshot", "orderSnapshot", "order_snapshot"],
          serializeOrderSnapshot_(snapshot)
        )
      ) {
        SpreadsheetApp.flush();
        bumpRevision_();
      }
    }
    return false;
  }
  var completedAt = snapshot.completedAt || new Date().toISOString();
  snapshot.completedAt = completedAt;
  appendByHeaders_(sheet, buildArchivedOrderRecord_(snapshot, orderId, completedAt));
  SpreadsheetApp.flush();
  return true;
}

function deleteOrder_(orderId) {
  return withLock_(function () {
    /* ID-based, never index-based: row numbers shift after every delete, so
       the client always sends the Order ID and the row is re-resolved here
       at write time across all known ID columns (Order ID / OrderID / id /
       Column A/B fallback) with normalized comparison. Before the live row
       leaves, its full snapshot is archived into Archived Orders unless that
       ID was permanently deleted from the Monthly Report. A persistent order
       tombstone is always registered (even when the live row is already
       gone), so stale caches/polls can never resurrect it and retries are
       idempotent. */
    var raw = String(orderId === undefined || orderId === null ? "" : orderId).trim();
    if (!raw) throw new Error("deleteOrder needs an orderId.");
    var sheet = ordersSheet_();
    var row = findOrderRow_(sheet, raw);
    if (row) {
      var head = headers_(sheet);
      var liveRowObj = rowObject_(
        head,
        sheet.getRange(row, 1, 1, head.length).getValues()[0]
      );
      archiveLiveOrderRowIfNeeded_(liveRowObj, raw);
      sheet.deleteRow(row);
      SpreadsheetApp.flush();
      bumpRevision_();
    }
    registerTombstone_(TOMBSTONE_TYPE_.ORDER, raw, "deleteOrder", row || "");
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
    if (tombstoneFor_(TOMBSTONE_TYPE_.ORDER, key)) {
      throw new Error("Order id " + key + " was deleted and cannot be updated.");
    }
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
    SpreadsheetApp.flush();
    bumpRevision_();
    return { orderId: key, date: next };
  });
}

/* Reads the confirmed Monthly Report log from the append-safe Archived Orders
   tab. Returns [] until the first order is filed. */
function readArchivedOrderRows_() {
  var sheet = archivedOrdersSheet_();
  if (!sheet || sheet.getLastRow() < 2) return [];
  var head = headers_(sheet);
  if (!head.length) return [];
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  var deletedSet = tombstoneIdSet_(TOMBSTONE_TYPE_.ARCHIVED_ORDER);
  var result = [];
  for (var i = 0; i < data.length; i++) {
    if (String(data[i][0] === null || data[i][0] === undefined ? "" : data[i][0]).trim() === "") continue;
    var row = rowObject_(head, data[i]);
    var idKey = normalizeId_(
      pick_(row, ["Order ID", "OrderID", "Order Id", "order_id", "orderId", "ID", "id"], "")
    );
    if (idKey && deletedSet[idKey]) continue;
    result.push(row);
  }
  return result;
}

/* Files an order into the server-side Archived Orders tab (upsert keyed by
   Order ID, so retries are idempotent), persists its full Order Snapshot JSON,
   and, when the live row still exists, marks it delivered so a stale fetch
   cannot resurrect it as pending. A permanently deleted (tombstoned) archived
   order is refused so a stale retry can never resurrect it. */
function archiveOrder_(order) {
  return withLock_(function () {
    order = order && typeof order === "object" && !Array.isArray(order) ? order : {};
    var orderId = String(
      pick_(order, ["orderId", "order_id", "Order ID"], "") || ""
    ).trim();
    if (!orderId) throw new Error("archiveOrder needs an orderId.");

    if (tombstoneFor_(TOMBSTONE_TYPE_.ARCHIVED_ORDER, orderId)) {
      throw new Error(
        "Order id " + orderId + " was permanently deleted and cannot be archived."
      );
    }

    var liveSheet = ordersSheet_();
    var liveRow = findOrderRow_(liveSheet, orderId);
    var liveRowObj = null;
    if (liveRow) {
      var liveHead = headers_(liveSheet);
      liveRowObj = rowObject_(
        liveHead,
        liveSheet.getRange(liveRow, 1, 1, liveHead.length).getValues()[0]
      );
    }
    var markLiveDelivered = function () {
      /* Never touch a tombstoned live order (a deleted order must stay gone). */
      if (!liveRow || tombstoneFor_(TOMBSTONE_TYPE_.ORDER, orderId)) return false;
      try {
        var currentStatus = liveRowObj
          ? String(pick_(liveRowObj, ["Status", "status"], "")).trim().toLowerCase()
          : "";
        if (currentStatus === "delivered") return false;
        return setCellByNames_(liveSheet, liveRow, ["Status", "status"], "delivered") === true;
      } catch (err) {
        return false;
      }
    };

    var sheet = ensureArchivedOrdersSheet_();
    var head = headers_(sheet);
    var existing = findOrderRow_(sheet, orderId);
    if (existing) {
      var current = rowObject_(
        head,
        sheet.getRange(existing, 1, 1, head.length).getValues()[0]
      );
      /* Backfill legacy rows that predate the Order Snapshot column. Existing
         snapshots are never rewritten on retries. */
      var existingChanged = false;
      if (!parseOrderSnapshotJson_(pick_(current, ["Order Snapshot", "orderSnapshot", "order_snapshot"], ""))) {
        var existingCompletedAt = String(
          pick_(current, ["Completed At", "completed_at"], "") ||
            pick_(order, ["completedAt", "completed_at", "Completed At"], "") ||
            new Date().toISOString()
        );
        var backfilled = buildOrderSnapshot_(order, liveRowObj || current);
        backfilled.orderId = orderId;
        backfilled.completedAt = backfilled.completedAt || existingCompletedAt;
        if (
          setCellByNames_(
            sheet,
            existing,
            ["Order Snapshot", "orderSnapshot", "order_snapshot"],
            serializeOrderSnapshot_(backfilled)
          )
        ) {
          existingChanged = true;
        }
      }
      var deliveredChanged = markLiveDelivered();
      if (existingChanged || deliveredChanged) {
        SpreadsheetApp.flush();
        bumpRevision_();
      }
      return {
        orderId: orderId,
        status: String(pick_(current, ["Status"], "Completed")),
        completedAt: String(pick_(current, ["Completed At", "completed_at"], "")),
        alreadyArchived: true,
      };
    }

    var completedAt = String(
      pick_(order, ["completedAt", "completed_at", "Completed At"], "") ||
        new Date().toISOString()
    );
    var snapshot = buildOrderSnapshot_(order, liveRowObj);
    snapshot.orderId = orderId;
    snapshot.completedAt = snapshot.completedAt || completedAt;
    var record = buildArchivedOrderRecord_(snapshot, orderId, completedAt);
    appendByHeaders_(sheet, record);
    markLiveDelivered();
    SpreadsheetApp.flush();
    bumpRevision_();
    return { orderId: orderId, status: "Completed", completedAt: completedAt };
  });
}

/* Explicit admin Restore from Monthly Report: writes the stored snapshot back
   into the live Orders tab, clears the live order tombstone, and removes the
   archived row. Permanently deleted archived orders stay refused. */
function restoreArchivedOrder_(payload) {
  return withLock_(function () {
    if (typeof payload === "string") payload = { orderId: payload };
    payload = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    var raw = orderIdFromPayload_(payload);
    if (!raw) throw new Error("restoreArchivedOrder needs an orderId.");
    if (tombstoneFor_(TOMBSTONE_TYPE_.ARCHIVED_ORDER, raw)) {
      throw new Error(
        "Archived order " + raw + " was permanently deleted and cannot be restored."
      );
    }
    var sheet = archivedOrdersSheet_();
    var row = sheet ? findOrderRow_(sheet, raw) : null;
    var rowObj = null;
    if (row) {
      var head = headers_(sheet);
      rowObj = rowObject_(
        head,
        sheet.getRange(row, 1, 1, head.length).getValues()[0]
      );
    }
    var rowSnapshot = rowObj
      ? parseOrderSnapshotJson_(
          pick_(rowObj, ["Order Snapshot", "orderSnapshot", "order_snapshot"], "")
        )
      : null;
    var suppliedSnapshot = null;
    if (payload.orderSnapshot !== undefined && payload.orderSnapshot !== "") {
      suppliedSnapshot = parseOrderSnapshotJson_(payload.orderSnapshot);
    } else if (payload.snapshot !== undefined && payload.snapshot !== "") {
      suppliedSnapshot = parseOrderSnapshotJson_(payload.snapshot);
    } else if (payload.order && typeof payload.order === "object") {
      suppliedSnapshot =
        parseOrderSnapshotJson_(payload.order.orderSnapshot) ||
        parseOrderSnapshotJson_(payload.order);
    }
    if (!rowObj && !rowSnapshot && !suppliedSnapshot) {
      throw new Error("No archived order with id " + raw + ".");
    }
    var snapshot = buildOrderSnapshot_(rowSnapshot || suppliedSnapshot || {}, rowObj);
    snapshot.orderId = raw;
    var liveSheet = ordersSheet_();
    writeRestoredOrderRow_(liveSheet, snapshot, raw);
    if (row) {
      sheet.deleteRow(row);
      SpreadsheetApp.flush();
    }
    var clearedOrder = clearTombstone_(TOMBSTONE_TYPE_.ORDER, raw);
    SpreadsheetApp.flush();
    bumpRevision_();
    return {
      orderId: raw,
      order: snapshot,
      clearedOrderTombstone: clearedOrder === true,
    };
  });
}

/* Rollback/undo of a filing that never completed: removes the archived row
   without creating a tombstone, so the same Order ID can be archived again. */
function removeArchivedOrder_(orderId) {
  return withLock_(function () {
    if (orderId && typeof orderId === "object") orderId = orderIdFromPayload_(orderId);
    var raw = String(orderId === undefined || orderId === null ? "" : orderId).trim();
    if (!raw) throw new Error("removeArchivedOrder needs an orderId.");
    var sheet = archivedOrdersSheet_();
    var row = sheet ? findOrderRow_(sheet, raw) : null;
    if (row) {
      sheet.deleteRow(row);
      SpreadsheetApp.flush();
      bumpRevision_();
    }
    return { orderId: raw, removed: Boolean(row) };
  });
}

/* Monthly Report Permanent Delete: removes the archived row AND any live copy,
   and registers both archived and live tombstones so neither this ID nor its
   snapshot can ever be resurrected. Idempotent on retries. */
function deleteArchivedOrder_(orderId) {
  return withLock_(function () {
    var raw = String(orderId === undefined || orderId === null ? "" : orderId).trim();
    if (!raw) throw new Error("deleteArchivedOrder needs an orderId.");
    var sheet = archivedOrdersSheet_();
    var row = sheet ? findOrderRow_(sheet, raw) : null;
    var liveSheet = ordersSheet_();
    var liveRow = liveSheet ? findOrderRow_(liveSheet, raw) : null;
    /* Tombstone first so a partial failure fails closed (hidden, not lost). */
    registerTombstone_(TOMBSTONE_TYPE_.ARCHIVED_ORDER, raw, "deleteArchivedOrder", row || "");
    registerTombstone_(TOMBSTONE_TYPE_.ORDER, raw, "deleteArchivedOrder", liveRow || "");
    if (row) {
      sheet.deleteRow(row);
      SpreadsheetApp.flush();
    }
    if (liveRow) {
      liveSheet.deleteRow(liveRow);
      SpreadsheetApp.flush();
    }
    if (row || liveRow) bumpRevision_();
    return raw;
  });
}

/* ============================ products ================================== */

/* Server-side catalogue purity guard. Mirrors the client's dummy/junk rules
   so malformed, test and placeholder rows are neither returned by product
   reads nor accepted by addProduct. Real catalogue titles are never blocked by
   a legacy off-catalogue keyword list. */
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
var SHEETS_JUNK_INITIALS_TITLES = {
  "gl": true, "cs": true, "tl": true, "ei": true, "wl": true,
  "mf": true, "al": true, "ob": true, "lp": true
};

function sheetNormalizeTitle_(value) {
  var text = String(value === null || value === undefined ? "" : value);
  try {
    if (typeof text.normalize === "function") {
      text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }
  } catch (err) {}
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function sheetRowHasImage_(row) {
  var directValues = valuesByNames_(row, [
    "Image", "image", "img", "image_url", "Image URL", "imageUrl", "ImageURL",
    "photo", "photoUrl", "picture", "mainImage", "thumbnail",
  ]);
  for (var d = 0; d < directValues.length; d++) {
    if (String(directValues[d] === null || directValues[d] === undefined ? "" : directValues[d]).trim() !== "") {
      return true;
    }
  }
  var galleryValues = valuesByNames_(row, ["Images", "images", "Gallery", "gallery"]);
  for (var g = 0; g < galleryValues.length; g++) {
    var gallery = galleryValues[g];
    if (Array.isArray(gallery)) {
      for (var i = 0; i < gallery.length; i++) {
        if (String(gallery[i] === null || gallery[i] === undefined ? "" : gallery[i]).trim() !== "") {
          return true;
        }
      }
      continue;
    }
    if (String(gallery === null || gallery === undefined ? "" : gallery).trim() !== "") return true;
  }
  return false;
}

function sheetProductTitle_(row) {
  return String(
    pick_(
      row,
      ["Title", "title", "Product Name", "ProductName", "Product Title", "productTitle", "Name", "name"],
      ""
    )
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
  var titleKey = sheetNormalizeTitle_(title);
  if (titleKey && SHEETS_JUNK_EXACT_TITLES[titleKey]) {
    return "known junk test entry: " + title;
  }
  var compactTitleKey = titleKey.replace(/\s+/g, "");
  if (compactTitleKey && SHEETS_JUNK_INITIALS_TITLES[compactTitleKey]) {
    return "placeholder initials title: " + title;
  }
  var description = String(
    pick_(row, ["Description", "description", "desc"], "")
  ).trim();
  if (
    titleKey &&
    SHEETS_JUNK_BARE_TITLES[titleKey] &&
    !sheetRowHasImage_(row) &&
    !description
  ) {
    return "bare category title with no photo or description: " + title;
  }
  if (SHEETS_JUNK_TITLE_PATTERN.test(title)) return "generic seed title: " + title;
  if (SHEETS_JUNK_TITLE_KEYWORD_PATTERN.test(title)) {
    return "test keyword in title: " + title;
  }
  return "";
}

var VERIFIED_BY_ID_ = {};
var VERIFIED_BY_IMAGE_ = {};

function normalizeVerifiedLookupKey_(value) {
  if (typeof value !== "string") return "";
  var key = value.trim();
  if (!key) return "";
  key = key
    .split(/[?#]/)[0]
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "");
  return key.toLowerCase();
}

function registerVerifiedImageKey_(key, row) {
  if (!key || !row) return;
  VERIFIED_BY_IMAGE_[key] = row;
  var leaf = key.split("/").pop();
  if (leaf && !VERIFIED_BY_IMAGE_[leaf]) VERIFIED_BY_IMAGE_[leaf] = row;
}

(function initVerifiedCatalogue_() {
  for (var id in VERIFIED_PRODUCTS_) {
    if (!Object.prototype.hasOwnProperty.call(VERIFIED_PRODUCTS_, id)) continue;
    var row = VERIFIED_PRODUCTS_[id];
    VERIFIED_BY_ID_[String(row.id)] = row;
    registerVerifiedImageKey_(normalizeVerifiedLookupKey_(row.image), row);
  }
  for (var i = 0; i < VERIFIED_PRODUCT_ALIASES_.length; i++) {
    var alias = VERIFIED_PRODUCT_ALIASES_[i];
    var target = VERIFIED_BY_ID_[String(alias.id)];
    if (!target) continue;
    registerVerifiedImageKey_(normalizeVerifiedLookupKey_(alias.image), target);
  }
})();

function verifiedRowById_(id) {
  if (id === null || id === undefined) return null;
  var key = String(id).trim();
  if (!key || !/^\d+$/.test(key)) return null;
  return Object.prototype.hasOwnProperty.call(VERIFIED_BY_ID_, key)
    ? VERIFIED_BY_ID_[key]
    : null;
}

function verifiedRowByImage_(value) {
  var key = normalizeVerifiedLookupKey_(value);
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(VERIFIED_BY_IMAGE_, key)
    ? VERIFIED_BY_IMAGE_[key]
    : null;
}

function canonicalVerifiedImage_(value) {
  var row = verifiedRowByImage_(value);
  return row ? row.image : "";
}

var PRODUCT_ID_ALIASES_ = [
  "id", "ID", "product_id", "Product ID", "ProductID", "productId",
  "sku", "SKU", "product_sku", "Product SKU", "itemId", "Item ID", "code",
];
var PRODUCT_PRICE_ALIASES_ = [
  "price", "Price", "Price (AED)", "Price AED", "price_aed", "AED",
  "amount", "Amount", "Amount (AED)", "cost", "unitPrice",
];
var PRODUCT_TYPE_ALIASES_ = [
  "type", "Type", "kind", "Kind", "productType", "Product Type",
];
var PRODUCT_CATEGORY_ALIASES_ = [
  "category", "Category", "filter", "Filter", "collection", "Collection",
];
var PRODUCT_DESCRIPTION_ALIASES_ = [
  "description", "Description", "desc", "Desc", "details", "Details",
];
var PRODUCT_STOCK_ALIASES_ = [
  "stock", "Stock", "stockCount", "Stock Count", "stock_count",
  "quantity", "Quantity", "qty", "Qty", "inventory", "Inventory",
];
var PRODUCT_INACTIVE_VALUES_ = {
  inactive: true, disabled: true, deactivated: true, archived: true,
  deleted: true, removed: true, hidden: true, draft: true, trash: true,
  trashed: true, unpublished: true, private: true, "0": true, no: true,
  false: true, off: true,
};
var PRODUCT_STATUS_KEYS_ = [
  "status", "Status", "active", "Active", "enabled", "Enabled",
  "visible", "Visible", "published", "Published", "state", "State",
  "availability", "Availability",
];
var PRODUCT_INACTIVE_FLAG_KEYS_ = [
  "archived", "isArchived", "archivedAt", "deleted", "isDeleted", "deletedAt",
  "removed", "isRemoved", "hidden", "isHidden", "draft", "isDraft",
  "trash", "trashed", "isTrashed",
];

/* True only when a row is EXPLICITLY marked inactive. Blank status, "active",
   "available", sold-out/out-of-stock rows stay visible. */
function productInactiveReason_(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "";
  var statusWanted = PRODUCT_STATUS_KEYS_.map(function (k) {
    return normalizeKey_(k);
  });
  var flagWanted = PRODUCT_INACTIVE_FLAG_KEYS_.map(function (k) {
    return normalizeKey_(k);
  });
  for (var key in row) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
    var norm = normalizeKey_(key);
    var value = row[key];
    if (statusWanted.indexOf(norm) !== -1) {
      if (value === false || value === 0) return key + "=false";
      if (typeof value === "string") {
        var lower = value.trim().toLowerCase();
        if (lower && PRODUCT_INACTIVE_VALUES_[lower]) return key + "=" + lower;
      }
    }
    if (flagWanted.indexOf(norm) !== -1) {
      if (value === true || value === 1) return key + "=true";
      if (typeof value === "string") {
        var flagText = value.trim().toLowerCase();
        if (flagText === "true" || flagText === "yes" || flagText === "1" || PRODUCT_INACTIVE_VALUES_[flagText]) {
          return key + "=" + flagText;
        }
      }
    }
  }
  return "";
}

function extractProductId_(row) {
  if (!row || typeof row !== "object") return { hasId: false, rawId: "" };
  var value = pick_(row, PRODUCT_ID_ALIASES_, "");
  if (value !== undefined && value !== null && String(value).trim() !== "") {
    return { hasId: true, rawId: String(value).trim() };
  }
  return { hasId: false, rawId: "" };
}

/* Admin-created products must use an integer id above the verified range
   (1..52). Gaps inside 1..52 (41, 47) remain reserved/rejected. */
function parseAdminProductId_(value) {
  if (value === null || value === undefined) return null;
  var key = String(value).trim();
  if (!/^\d+$/.test(key) || key.length > 12) return null;
  var num = Number(key);
  if (!isFinite(num) || Math.floor(num) !== num || num <= 52) return null;
  if (String(num) !== key) return null;
  return key;
}

var ADMIN_PRODUCT_TYPES_ = {
  earrings: true, earring: true, rings: true, ring: true,
  necklaces: true, necklace: true, bracelets: true, bracelet: true,
  watches: true, watch: true,
};

function isAllowedAdminProductType_(value) {
  var text = String(value === null || value === undefined ? "" : value).trim();
  if (!text) return false;
  if (ADMIN_PRODUCT_TYPES_[text.toLowerCase()]) return true;
  /* The editor stores custom category/type tabs as UPPERCASE keys. */
  return /^[A-Z0-9][A-Z0-9 _-]{1,39}$/.test(text);
}

function isAllowedAdminProductCategory_(value, typeText) {
  var text = String(value === null || value === undefined ? "" : value).trim();
  if (!text) return true;
  var key = text.toLowerCase();
  if (["under-30", "under-50", "under-100", "under-150"].indexOf(key) !== -1) return true;
  if (typeText && key === String(typeText).trim().toLowerCase()) return true;
  return isAllowedAdminProductType_(text);
}

function imageByteAt_(bytes, index) {
  if (!bytes || index < 0 || index >= bytes.length) return -1;
  var value = bytes[index];
  if (typeof value !== "number") value = Number(value);
  value = value % 256;
  if (value < 0) value += 256;
  return value;
}

function imageAsciiAt_(bytes, offset, length) {
  var out = "";
  for (var i = 0; i < length; i++) {
    var b = imageByteAt_(bytes, offset + i);
    if (b < 0) return "";
    out += String.fromCharCode(b);
  }
  return out;
}

function imageLe32_(bytes, offset) {
  return (
    imageByteAt_(bytes, offset) +
    imageByteAt_(bytes, offset + 1) * 256 +
    imageByteAt_(bytes, offset + 2) * 65536 +
    imageByteAt_(bytes, offset + 3) * 16777216
  );
}

function imageBe32_(bytes, offset) {
  return (
    imageByteAt_(bytes, offset) * 16777216 +
    imageByteAt_(bytes, offset + 1) * 65536 +
    imageByteAt_(bytes, offset + 2) * 256 +
    imageByteAt_(bytes, offset + 3)
  );
}

function normalizeImageMimeHint_(subtype) {
  var key = String(subtype || "").trim().toLowerCase();
  if (key === "jpeg" || key === "jpg" || key === "pjpeg") return "image/jpeg";
  if (key === "png" || key === "x-png") return "image/png";
  if (key === "webp") return "image/webp";
  if (key === "gif") return "image/gif";
  if (key === "bmp" || key === "x-bmp" || key === "x-ms-bmp") return "image/bmp";
  if (key === "svg+xml" || key === "svg") return "image/svg+xml";
  return "";
}

function isValidSvgText_(text) {
  var trimmed = String(text || "").trim();
  if (!trimmed) return false;
  if (!/<svg(?:\s|>)/i.test(trimmed)) return false;
  if (!/<\/svg\s*>/i.test(trimmed) && !/<svg\b[^>]*\/\s*>/i.test(trimmed)) return false;
  if (/<script\b/i.test(trimmed)) return false;
  if (/<foreignObject\b/i.test(trimmed)) return false;
  if (/javascript:/i.test(trimmed)) return false;
  if (/\son[a-z]+\s*=/i.test(trimmed)) return false;
  return true;
}

/* Structural completeness check for decoded image bytes. A base64 string can
   remain syntactically valid while missing its end, so each supported raster
   format is checked for its signature AND terminator/chunk table. */
function validateImageBytesComplete_(bytes, subtypeHint) {
  var hintMime = normalizeImageMimeHint_(subtypeHint);
  if (!hintMime) return { ok: false, error: "unsupported image mime type" };
  if (!bytes || !bytes.length) return { ok: false, error: "empty image payload" };
  var len = bytes.length;

  if (hintMime === "image/svg+xml") {
    var svgText = "";
    try {
      svgText = Utilities.newBlob(bytes).getDataAsString("UTF-8");
    } catch (err) {
      return { ok: false, error: "invalid SVG payload" };
    }
    if (!isValidSvgText_(svgText)) return { ok: false, error: "incomplete or unsafe SVG" };
    return { ok: true, mime: "image/svg+xml", ext: "svg" };
  }

  if (
    len >= 8 &&
    imageByteAt_(bytes, 0) === 0x89 &&
    imageByteAt_(bytes, 1) === 0x50 &&
    imageByteAt_(bytes, 2) === 0x4e &&
    imageByteAt_(bytes, 3) === 0x47 &&
    imageByteAt_(bytes, 4) === 0x0d &&
    imageByteAt_(bytes, 5) === 0x0a &&
    imageByteAt_(bytes, 6) === 0x1a &&
    imageByteAt_(bytes, 7) === 0x0a
  ) {
    if (hintMime !== "image/png") return { ok: false, error: "image mime type does not match bytes" };
    if (len < 33) return { ok: false, error: "truncated PNG" };
    var poff = 8;
    var sawIHDR = false;
    var sawIDAT = false;
    var sawIEND = false;
    while (poff + 12 <= len) {
      var chunkLen = imageBe32_(bytes, poff);
      if (poff + 12 + chunkLen > len) return { ok: false, error: "truncated PNG chunk" };
      var chunkType = imageAsciiAt_(bytes, poff + 4, 4);
      if (!/^[A-Za-z]{4}$/.test(chunkType)) return { ok: false, error: "malformed PNG chunk" };
      if (poff === 8) {
        if (chunkType !== "IHDR" || chunkLen !== 13) return { ok: false, error: "malformed PNG header" };
        sawIHDR = true;
      }
      if (chunkType === "IDAT") sawIDAT = true;
      if (chunkType === "IEND") {
        if (chunkLen !== 0) return { ok: false, error: "malformed PNG end" };
        sawIEND = true;
        poff += 12;
        break;
      }
      poff += 12 + chunkLen;
    }
    if (!sawIHDR || !sawIDAT || !sawIEND || poff !== len) {
      return { ok: false, error: "truncated PNG" };
    }
    return { ok: true, mime: "image/png", ext: "png" };
  }

  if (
    len >= 3 &&
    imageByteAt_(bytes, 0) === 0xff &&
    imageByteAt_(bytes, 1) === 0xd8 &&
    imageByteAt_(bytes, 2) === 0xff
  ) {
    if (hintMime !== "image/jpeg") return { ok: false, error: "image mime type does not match bytes" };
    if (len < 20) return { ok: false, error: "truncated JPEG" };
    if (imageByteAt_(bytes, len - 2) !== 0xff || imageByteAt_(bytes, len - 1) !== 0xd9) {
      return { ok: false, error: "truncated JPEG" };
    }
    var sawSOS = false;
    for (var ji = 2; ji < len - 1; ji++) {
      if (imageByteAt_(bytes, ji) === 0xff && imageByteAt_(bytes, ji + 1) === 0xda) {
        sawSOS = true;
        break;
      }
    }
    if (!sawSOS) return { ok: false, error: "truncated JPEG" };
    return { ok: true, mime: "image/jpeg", ext: "jpg" };
  }

  var head6 = imageAsciiAt_(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    if (hintMime !== "image/gif") return { ok: false, error: "image mime type does not match bytes" };
    if (len < 14 || imageByteAt_(bytes, len - 1) !== 0x3b) {
      return { ok: false, error: "truncated GIF" };
    }
    return { ok: true, mime: "image/gif", ext: "gif" };
  }

  if (imageAsciiAt_(bytes, 0, 4) === "RIFF" && imageAsciiAt_(bytes, 8, 4) === "WEBP") {
    if (hintMime !== "image/webp") return { ok: false, error: "image mime type does not match bytes" };
    if (len < 20) return { ok: false, error: "truncated WebP" };
    var riffSize = imageLe32_(bytes, 4);
    var riffEnd = riffSize + 8;
    if (riffEnd !== len && riffEnd + 1 !== len) {
      return { ok: false, error: "truncated WebP" };
    }
    var woff = 12;
    var webpChunks = 0;
    var sawWebpImage = false;
    while (woff + 8 <= riffEnd) {
      var fourcc = imageAsciiAt_(bytes, woff, 4);
      if (!/^[A-Za-z0-9 ]{4}$/.test(fourcc)) return { ok: false, error: "malformed WebP chunk" };
      var wsize = imageLe32_(bytes, woff + 4);
      if (woff + 8 + wsize > riffEnd) return { ok: false, error: "truncated WebP chunk" };
      if (fourcc === "VP8 " || fourcc === "VP8L" || fourcc === "VP8X" || fourcc === "ANMF") {
        sawWebpImage = true;
      }
      webpChunks++;
      woff += 8 + wsize + (wsize & 1);
    }
    if (!webpChunks || !sawWebpImage) return { ok: false, error: "truncated WebP" };
    if (woff !== riffEnd && woff !== riffEnd + 1 && woff !== len) {
      return { ok: false, error: "malformed WebP chunks" };
    }
    return { ok: true, mime: "image/webp", ext: "webp" };
  }

  if (imageAsciiAt_(bytes, 0, 2) === "BM") {
    if (hintMime !== "image/bmp") return { ok: false, error: "image mime type does not match bytes" };
    if (len < 26) return { ok: false, error: "truncated BMP" };
    var bmpSize = imageLe32_(bytes, 2);
    var bmpDataOffset = imageLe32_(bytes, 10);
    var bmpDibSize = imageLe32_(bytes, 14);
    if (bmpSize !== len) return { ok: false, error: "truncated BMP" };
    if (bmpDataOffset < 26 || bmpDataOffset >= len || bmpDibSize < 12) {
      return { ok: false, error: "malformed BMP" };
    }
    return { ok: true, mime: "image/bmp", ext: "bmp" };
  }

  return { ok: false, error: "unrecognized image format" };
}

/* Parses and fully validates a data:image URL. Returns null on any invalid,
   truncated or oversized value; callers must never truncate or drop it. */
function parseDataImageUrl_(value) {
  if (typeof value !== "string") return null;
  var text = value.trim();
  if (!text || text.length > IMAGE_DATA_URL_MAX_CHARS_) return null;
  var comma = text.indexOf(",");
  if (comma < 0) return null;
  var header = text.slice(0, comma);
  var payload = text.slice(comma + 1);
  if (!/^data:image\/[A-Za-z0-9.+-]+(?:;[A-Za-z0-9=._-]+)*$/i.test(header)) return null;
  var parts = header.slice("data:image/".length).split(";");
  var subtype = String(parts.shift() || "").trim().toLowerCase();
  var isBase64 = false;
  for (var i = 0; i < parts.length; i++) {
    if (String(parts[i] || "").trim().toLowerCase() === "base64") isBase64 = true;
  }
  var bytes = null;
  var hashPayload = "";
  if (isBase64) {
    if (payload.length < 16 || payload.length % 4 === 1) return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
    if (payload.indexOf("=") !== -1 && payload.length % 4 !== 0) return null;
    var padded = payload;
    while (padded.length % 4 !== 0) padded += "=";
    try {
      bytes = Utilities.base64Decode(padded);
    } catch (err) {
      return null;
    }
    hashPayload = payload;
  } else {
    if (subtype !== "svg+xml") return null;
    if (!payload) return null;
    var svgText = "";
    try {
      svgText = decodeURIComponent(payload);
    } catch (err) {
      return null;
    }
    bytes = Utilities.newBlob(svgText, "image/svg+xml").getBytes();
    hashPayload = svgText;
  }
  if (!bytes || !bytes.length) return null;
  var checked = validateImageBytesComplete_(bytes, subtype);
  if (!checked || !checked.ok) return null;
  return {
    mime: checked.mime,
    ext: checked.ext,
    bytes: bytes,
    base64: isBase64 ? payload : "",
    hashPayload: checked.mime + ":" + hashPayload,
  };
}

/* A safe image candidate for the Products tab: a canonical verified path, a
   structurally complete Base64 data URL (up to ~2MB input), or a plain HTTPS
   URL. Dead folders, relative junk paths, inline scripts and truncated data
   URLs are rejected. */
function isSafeProductImageValue_(value) {
  if (typeof value !== "string") return false;
  var text = value.trim();
  if (!text) return false;
  if (canonicalVerifiedImage_(text)) return true;
  if (/^data:image\//i.test(text)) return !!parseDataImageUrl_(text);
  if (text.length <= 4096 && /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?(?:[\/?#][^\s"'<>]*)?$/i.test(text)) {
    return true;
  }
  return false;
}

function productImageFolder_() {
  var props = PropertiesService.getScriptProperties();
  var folderId = "";
  try {
    folderId = props.getProperty(PRODUCT_IMAGE_FOLDER_PROPERTY_) || "";
  } catch (err) {}
  if (folderId) {
    try {
      return DriveApp.getFolderById(folderId);
    } catch (err) {}
  }
  var folder = null;
  var existing = DriveApp.getFoldersByName(PRODUCT_IMAGE_FOLDER_NAME_);
  if (existing.hasNext()) folder = existing.next();
  else folder = DriveApp.createFolder(PRODUCT_IMAGE_FOLDER_NAME_);
  try {
    props.setProperty(PRODUCT_IMAGE_FOLDER_PROPERTY_, folder.getId());
  } catch (err) {}
  return folder;
}

/* Hosts one complete parsed image in the public product-image Drive folder and
   returns a stable public URL. Same bytes reuse the same hash-named file. */
function hostImageInDrive_(parsed) {
  if (!parsed || !parsed.bytes || !parsed.mime) throw new Error("Empty image payload.");
  var hash = sha256Hex_(parsed.hashPayload || parsed.base64 || "");
  var name = "lurei-" + hash + "." + parsed.ext;
  var cache = null;
  var cacheKey = "LUREI_IMG_URL_" + hash;
  try {
    cache = CacheService.getScriptCache();
    var cached = cache.get(cacheKey);
    if (cached) return cached;
  } catch (err) {
    cache = null;
  }
  var folder = productImageFolder_();
  var file = null;
  var it = folder.getFilesByName(name);
  while (it.hasNext()) {
    var candidate = it.next();
    try {
      if (!candidate.isTrashed()) {
        file = candidate;
        break;
      }
    } catch (err) {
      file = candidate;
      break;
    }
  }
  var createdNew = false;
  if (!file) {
    file = folder.createFile(Utilities.newBlob(parsed.bytes, parsed.mime, name));
    createdNew = true;
  }
  var fileId = file.getId();
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (shareError) {
    if (createdNew) {
      try {
        file.setTrashed(true);
      } catch (trashErr) {}
    }
    throw new Error(
      "Could not make hosted image public: " + String((shareError && shareError.message) || shareError)
    );
  }
  /* Thumbnail endpoint is a stable public image URL for Drive-hosted product
     photos (works with ANYONE_WITH_LINK sharing and avoids lh3 path quirks). */
  var url = "https://drive.google.com/thumbnail?id=" + fileId + "&sz=w1600";
  try {
    if (cache) cache.put(cacheKey, url, 21600);
  } catch (err) {}
  return url;
}

var PRODUCT_IMAGE_KEY_NORMS_ = {
  image: true, img: true, imageurl: true, photo: true, photourl: true,
  picture: true, mainimage: true, primaryimage: true, thumbnail: true,
  thumb: true, images: true, gallery: true,
};

/* Normalizes the product image/gallery before validation, persistence or
   backup. Long data URLs are hosted publicly in Drive; if Drive fails a
   complete inline value is retained only while it fits the safe Sheets cap,
   otherwise an explicit error is thrown (never truncated or silently dropped). */
function prepareProductImagesForWrite_(product) {
  if (!product || typeof product !== "object" || Array.isArray(product)) {
    throw new Error("Malformed product record.");
  }
  var candidates = collectProductImageCandidates_(product);
  var normalized = [];
  for (var i = 0; i < candidates.length; i++) {
    var raw = candidates[i];
    if (typeof raw !== "string") continue;
    var text = raw.trim();
    if (!text) continue;
    var item = "";
    var canonical = canonicalVerifiedImage_(text);
    if (canonical) {
      item = canonical;
    } else if (/^data:image\//i.test(text)) {
      var parsed = parseDataImageUrl_(text);
      if (!parsed) throw new Error("Invalid or truncated product image data URL.");
      if (text.length > IMAGE_DATA_URL_HOST_THRESHOLD_) {
        try {
          item = hostImageInDrive_(parsed);
        } catch (hostError) {
          if (text.length <= IMAGE_DATA_URL_FALLBACK_MAX_CHARS_) {
            item = text;
          } else {
            throw new Error(
              "Product image could not be hosted in Drive and is too large for a Google Sheets cell (" +
                text.length + " chars): " +
                String((hostError && hostError.message) || hostError)
            );
          }
        }
      } else {
        item = text;
      }
    } else if (isSafeProductImageValue_(text)) {
      item = text;
    } else {
      throw new Error(
        "Unsafe product image value: " + (text.length > 120 ? text.slice(0, 120) + "..." : text)
      );
    }
    if (item && normalized.indexOf(item) === -1) normalized.push(item);
  }

  var joined = normalized.join(" | ");
  if (joined.length > IMAGE_JOINED_CELL_LIMIT_) {
    for (var g = 0; g < normalized.length; g++) {
      if (!/^data:image\//i.test(normalized[g])) continue;
      var galleryParsed = parseDataImageUrl_(normalized[g]);
      if (!galleryParsed) throw new Error("Invalid or truncated product image data URL.");
      try {
        normalized[g] = hostImageInDrive_(galleryParsed);
      } catch (hostErr) {
        /* The joined-cell check below reports the explicit failure if the
           inline value still cannot fit a Sheets cell. */
      }
    }
    var deduped = [];
    for (var d = 0; d < normalized.length; d++) {
      if (normalized[d] && deduped.indexOf(normalized[d]) === -1) deduped.push(normalized[d]);
    }
    normalized = deduped;
    joined = normalized.join(" | ");
    if (joined.length > IMAGE_JOINED_CELL_LIMIT_) {
      throw new Error(
        "Product gallery exceeds the safe Google Sheets image cell limit (" +
          joined.length + " > " + IMAGE_JOINED_CELL_LIMIT_ +
          ") and its data URLs could not be hosted in Drive."
      );
    }
  }

  var primary = normalized.length ? normalized[0] : "";
  var out = {};
  for (var key in product) {
    if (!Object.prototype.hasOwnProperty.call(product, key)) continue;
    if (PRODUCT_IMAGE_KEY_NORMS_[normalizeKey_(key)]) continue;
    out[key] = product[key];
  }
  out.image = primary;
  out.images = normalized;
  return out;
}

function collectProductImageCandidates_(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return [];
  var candidates = [];
  var add = function (value) {
    if (typeof value !== "string") return;
    var text = value.trim();
    if (text && candidates.indexOf(text) === -1) candidates.push(text);
  };
  var addGallery = function (value) {
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) addGallery(value[i]);
      return;
    }
    if (typeof value !== "string") return;
    var parts = value.split(/\s*\|\s*/);
    for (var j = 0; j < parts.length; j++) add(parts[j]);
  };
  var primaryNames = [
    "image", "Image", "img", "image_url", "Image URL", "imageUrl",
    "ImageURL", "photo", "photoUrl", "picture", "mainImage", "thumbnail",
  ];
  var primaryValues = valuesByNames_(row, primaryNames);
  for (var p = 0; p < primaryValues.length; p++) {
    if (typeof primaryValues[p] === "string") add(primaryValues[p]);
  }
  var galleryNames = ["images", "Images", "gallery", "Gallery"];
  var galleryValues = valuesByNames_(row, galleryNames);
  for (var g = 0; g < galleryValues.length; g++) addGallery(galleryValues[g]);
  return candidates;
}

/* Resolve a product payload/row to the verified allowlist entry. An explicit
   ID always wins and a non-allowlisted ID is rejected outright; only rows
   with no ID fall back to their canonical image/gallery path. */
function resolveVerifiedRow_(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  var ex = extractProductId_(row);
  if (ex.hasId) {
    if (!/^\d+$/.test(ex.rawId)) return null;
    return verifiedRowById_(ex.rawId);
  }
  var candidates = collectProductImageCandidates_(row);
  for (var c = 0; c < candidates.length; c++) {
    var found = verifiedRowByImage_(candidates[c]);
    if (found) return found;
  }
  return null;
}

/* Resolves a payload/row to either a verified allowlist row or an
   admin-created product (integer id > 52). Returns
   { kind: "verified"|"admin", id, verified }. */
function resolveProductRef_(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  var ex = extractProductId_(row);
  if (ex.hasId) {
    return resolveProductRefById_(ex.rawId);
  }
  var candidates = collectProductImageCandidates_(row);
  for (var c = 0; c < candidates.length; c++) {
    var found = verifiedRowByImage_(candidates[c]);
    if (found) return { kind: "verified", id: String(found.id), verified: found };
  }
  return null;
}

function resolveProductRefById_(id) {
  if (id === null || id === undefined) return null;
  var raw = String(id).trim();
  var verified = verifiedRowById_(raw);
  if (verified) return { kind: "verified", id: String(verified.id), verified: verified };
  var adminId = parseAdminProductId_(raw);
  if (adminId) return { kind: "admin", id: adminId, verified: null };
  return null;
}

function parseCataloguePrice_(value) {
  if (value === null || value === undefined || value === "") return null;
  var num = null;
  if (typeof value === "number") {
    num = isFinite(value) ? value : null;
  } else if (typeof value === "string") {
    var text = value.trim();
    if (!text) return null;
    text = text
      .replace(/,/g, "")
      .replace(/^(?:AED|DHS)\s*/i, "")
      .replace(/\s*(?:AED|DHS)$/i, "")
      .trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
    num = Number(text);
  }
  if (num === null || !isFinite(num) || num <= 0 || num > MAX_CATALOGUE_PRICE_) return null;
  return Math.round(num * 100) / 100;
}

function parseCatalogueStock_(value) {
  if (value === null || value === undefined || value === "") {
    return { ok: true, value: null };
  }
  var num = null;
  if (typeof value === "number") {
    num = isFinite(value) ? value : NaN;
  } else if (typeof value === "string") {
    var text = value.trim();
    if (!text) return { ok: true, value: null };
    if (!/^\d+$/.test(text)) return { ok: false, value: null };
    num = Number(text);
  } else {
    return { ok: false, value: null };
  }
  if (!isFinite(num) || Math.floor(num) !== num) return { ok: false, value: null };
  if (num < 0 || num > MAX_CATALOGUE_STOCK_) return { ok: false, value: null };
  return { ok: true, value: num };
}

/* Full server-side schema + allowlist gate for a Products row/payload.
   Returns { ok: true, product } with canonical identity fields, or
   { ok: false, error } with the rejection reason. */
function parseOutOfStockFlag_(row) {
  var rawOut = pick_(
    row,
    ["outOfStock", "Out Of Stock", "Out of Stock", "OutOfStock", "out_of_stock"],
    false
  );
  if (rawOut === true) return { ok: true, value: true };
  if (rawOut === false || rawOut === null || rawOut === undefined || rawOut === "") {
    return { ok: true, value: false };
  }
  var outKey = String(rawOut).trim().toLowerCase();
  if (outKey === "true") return { ok: true, value: true };
  if (outKey === "false") return { ok: true, value: false };
  return { ok: false, value: false };
}

function validateProductRecord_(row, ref) {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return { ok: false, error: "malformed product record" };
  }
  if (!ref) ref = resolveProductRef_(row);
  if (!ref) {
    return { ok: false, error: "product is not in the verified catalogue" };
  }
  var kind = ref.kind || (ref.verified || (ref.title && ref.image && ref.type) ? "verified" : "");
  if (kind === "verified") {
    var verified = ref.verified || ref;
    var verifiedJunk = sheetsJunkReason_(row);
    if (verifiedJunk) return { ok: false, error: verifiedJunk };

    var title = sheetProductTitle_(row);
    if (!title) return { ok: false, error: "missing product title" };
    if (sheetNormalizeTitle_(title) !== sheetNormalizeTitle_(verified.title)) {
      return { ok: false, error: "title does not match verified product " + verified.id };
    }

    var rawType = pick_(row, PRODUCT_TYPE_ALIASES_, "");
    var typeText = String(rawType === null || rawType === undefined ? "" : rawType).trim();
    if (typeText && typeText.toLowerCase() !== String(verified.type).toLowerCase()) {
      return { ok: false, error: "type not in verified catalogue for product " + verified.id };
    }

    var rawCategory = pick_(row, PRODUCT_CATEGORY_ALIASES_, "");
    var categoryText = String(
      rawCategory === null || rawCategory === undefined ? "" : rawCategory
    ).trim();
    if (categoryText) {
      var categoryKey = categoryText.toLowerCase();
      if (
        categoryKey !== String(verified.category).toLowerCase() &&
        categoryKey !== String(verified.type).toLowerCase()
      ) {
        return { ok: false, error: "category not in verified catalogue for product " + verified.id };
      }
    }

    var imageCandidates = collectProductImageCandidates_(row);
    for (var c = 0; c < imageCandidates.length; c++) {
      var imageRow = verifiedRowByImage_(imageCandidates[c]);
      if (imageRow) {
        if (String(imageRow.id) !== String(verified.id)) {
          return { ok: false, error: "product image does not belong to verified product " + verified.id };
        }
      } else if (!isSafeProductImageValue_(imageCandidates[c])) {
        return { ok: false, error: "unverified product image path: " + imageCandidates[c] };
      }
    }

    var price = parseCataloguePrice_(pick_(row, PRODUCT_PRICE_ALIASES_, ""));
    if (price === null) {
      return { ok: false, error: "invalid or extreme product price" };
    }

    var stockParsed = parseCatalogueStock_(pick_(row, PRODUCT_STOCK_ALIASES_, ""));
    if (!stockParsed.ok) return { ok: false, error: "malformed stock value" };

    var outParsed = parseOutOfStockFlag_(row);
    if (!outParsed.ok) return { ok: false, error: "malformed out-of-stock flag" };

    var description = safeSheetText_(pick_(row, PRODUCT_DESCRIPTION_ALIASES_, ""));
    var badge = safeSheetText_(pick_(row, ["badge", "Badge", "tag", "Tag"], ""));
    var dateAdded = pick_(row, ["dateAdded", "Date Added", "date_added", "Added"], null);

    return {
      ok: true,
      product: {
        id: String(verified.id),
        title: verified.title,
        price: price,
        category: verified.category,
        type: verified.type,
        image: verified.image,
        images: [verified.image],
        description: description,
        badge: badge,
        stock: stockParsed.value,
        outOfStock: outParsed.value,
        dateAdded: dateAdded,
      },
    };
  }

  /* Admin-created catalogue product (integer id > 52). Schema/purity gates
     still apply, and every supplied image must be a safe complete value. */
  var adminId = parseAdminProductId_(ref.id);
  if (!adminId) return { ok: false, error: "invalid product id" };
  var adminJunk = sheetsJunkReason_(row);
  if (adminJunk) return { ok: false, error: adminJunk };

  var adminTitle = sheetProductTitle_(row);
  if (!adminTitle) return { ok: false, error: "missing product title" };
  if (adminTitle.length > 200) return { ok: false, error: "product title is too long" };

  var adminTypeRaw = pick_(
    row,
    PRODUCT_TYPE_ALIASES_.concat(PRODUCT_CATEGORY_ALIASES_),
    ""
  );
  var adminType = String(adminTypeRaw === null || adminTypeRaw === undefined ? "" : adminTypeRaw).trim();
  if (!isAllowedAdminProductType_(adminType)) {
    return { ok: false, error: "invalid product type" };
  }

  var adminCategoryRaw = pick_(row, PRODUCT_CATEGORY_ALIASES_, "");
  var adminCategory = String(
    adminCategoryRaw === null || adminCategoryRaw === undefined ? "" : adminCategoryRaw
  ).trim();
  if (!isAllowedAdminProductCategory_(adminCategory, adminType)) {
    return { ok: false, error: "invalid product category" };
  }

  var adminPrice = parseCataloguePrice_(pick_(row, PRODUCT_PRICE_ALIASES_, ""));
  if (adminPrice === null) return { ok: false, error: "invalid or extreme product price" };

  var adminStock = parseCatalogueStock_(pick_(row, PRODUCT_STOCK_ALIASES_, ""));
  if (!adminStock.ok) return { ok: false, error: "malformed stock value" };

  var adminOut = parseOutOfStockFlag_(row);
  if (!adminOut.ok) return { ok: false, error: "malformed out-of-stock flag" };

  var adminCandidates = collectProductImageCandidates_(row);
  var adminImages = [];
  var adminPrimary = "";
  for (var a = 0; a < adminCandidates.length; a++) {
    var candidate = adminCandidates[a];
    if (!isSafeProductImageValue_(candidate)) {
      return { ok: false, error: "unsafe product image path: " + candidate };
    }
    var normalizedImage = canonicalVerifiedImage_(candidate) || candidate;
    if (adminImages.indexOf(normalizedImage) === -1) adminImages.push(normalizedImage);
    if (!adminPrimary) adminPrimary = normalizedImage;
  }

  return {
    ok: true,
    product: {
      id: adminId,
      title: adminTitle,
      price: adminPrice,
      category: adminCategory || adminType,
      type: adminType,
      image: adminPrimary,
      images: adminImages,
      description: safeSheetText_(pick_(row, PRODUCT_DESCRIPTION_ALIASES_, "")),
      badge: safeSheetText_(pick_(row, ["badge", "Badge", "tag", "Tag"], "")),
      stock: adminStock.value,
      outOfStock: adminOut.value,
      dateAdded: pick_(row, ["dateAdded", "Date Added", "date_added", "Added"], null),
    },
  };
}

function isUsableProductRow_(row) {
  var ref = resolveProductRef_(row);
  if (!ref) return false;
  return validateProductRecord_(row, ref).ok;
}

function readProductsReport_() {
  var info = productsSheetInfo_();
  var sheet = info.sheet;
  var allTombstones = readTombstones_();
  var deletedSet = {};
  var deletedIds = [];
  for (var t = 0; t < allTombstones.length; t++) {
    if (allTombstones[t].type !== TOMBSTONE_TYPE_.PRODUCT) continue;
    deletedSet[allTombstones[t].normalizedId] = true;
    deletedIds.push(allTombstones[t].recordId);
  }
  var productTombstones = tombstoneMetadataFrom_(
    allTombstones,
    TOMBSTONE_TYPE_.PRODUCT,
    dataRevision_()
  ).tombstones;
  var report = {
    products: [],
    version: CODE_VERSION_,
    sheetName: info.sheetName || "",
    sheetMatchType: info.matchType || "",
    rowCount: 0,
    usableCount: 0,
    rejectedCount: 0,
    skippedInactiveCount: 0,
    skippedDeletedCount: 0,
    deletedIds: deletedIds,
    tombstones: productTombstones,
    revision: dataRevision_(),
    rejectedSamples: [],
    reason: "",
    message: "",
    source: "google-sheets",
    sheetNames: info.sheetNames || [],
    headers: [],
  };
  if (!sheet) {
    report.reason = "no-products-sheet";
    report.message =
      "No Products catalogue sheet was found in the spreadsheet (looked for Products, catalogue aliases, and product-like headers).";
    return report;
  }
  if (sheet.getLastRow() < 1) {
    report.reason = "empty-sheet";
    report.message = 'The "' + info.sheetName + '" sheet is empty (no header row).';
    return report;
  }
  var head = headers_(sheet);
  report.headers = head;
  if (!head.length) {
    report.reason = "missing-headers";
    report.message = 'The "' + info.sheetName + '" sheet has no readable header row.';
    return report;
  }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    report.reason = "empty-sheet";
    report.message = 'The "' + info.sheetName + '" sheet has headers but 0 product rows.';
    return report;
  }
  var data = sheet.getRange(2, 1, lastRow - 1, head.length).getValues();
  var result = [];
  var seen = {};
  var rejectedSamples = [];
  for (var i = 0; i < data.length; i++) {
    var blank = true;
    for (var j = 0; j < data[i].length; j++) {
      if (data[i][j] !== "" && data[i][j] !== null) {
        blank = false;
        break;
      }
    }
    if (blank) continue;
    report.rowCount++;
    var row = rowObject_(head, data[i]);
    var rowTitle = sheetProductTitle_(row);
    var rowId = "";
    try {
      rowId = extractProductId_(row).rawId || "";
    } catch (err) {}
    /* Tombstones take precedence over every sheet row: a deleted product
       stays deleted even if a stale copy/seed row remains in Products. */
    if (rowId && deletedSet[normalizeId_(rowId)]) {
      report.skippedDeletedCount++;
      continue;
    }
    var inactiveReason = productInactiveReason_(row);
    if (inactiveReason) {
      report.skippedInactiveCount++;
      continue;
    }
    var ref = resolveProductRef_(row);
    if (ref && deletedSet[normalizeId_(String(ref.id))]) {
      report.skippedDeletedCount++;
      continue;
    }
    if (!ref) {
      report.rejectedCount++;
      if (rejectedSamples.length < 5) {
        rejectedSamples.push({
          row: i + 2,
          id: rowId,
          title: rowTitle,
          reason: "not in verified catalogue",
        });
      }
      continue;
    }
    var checked = validateProductRecord_(row, ref);
    if (!checked.ok) {
      report.rejectedCount++;
      if (rejectedSamples.length < 5) {
        rejectedSamples.push({
          row: i + 2,
          id: String(ref.id),
          title: rowTitle,
          reason: checked.error,
        });
      }
      continue;
    }
    var idKey = String(checked.product.id);
    if (seen[idKey]) {
      report.rejectedCount++;
      if (rejectedSamples.length < 5) {
        rejectedSamples.push({
          row: i + 2,
          id: idKey,
          title: rowTitle,
          reason: "duplicate product id",
        });
      }
      continue;
    }
    seen[idKey] = true;
    result.push(checked.product);
  }
  report.products = result;
  report.usableCount = result.length;
  report.rejectedSamples = rejectedSamples;
  if (!report.rowCount) {
    report.reason = "empty-sheet";
    report.message = 'The "' + info.sheetName + '" sheet has headers but 0 non-blank product rows.';
  } else if (!result.length && report.rejectedCount) {
    report.reason = "all-rows-rejected";
    report.message =
      'The "' + info.sheetName + '" sheet has ' + report.rowCount +
      " row(s) but none passed catalogue validation (" + report.rejectedCount + " rejected).";
  } else if (!result.length && report.skippedDeletedCount) {
    report.reason = "all-rows-deleted";
    report.message =
      'The "' + info.sheetName + '" sheet has ' + report.rowCount +
      " row(s) but all are tombstoned/deleted (" + report.skippedDeletedCount + " skipped).";
  } else if (!result.length && report.skippedInactiveCount) {
    report.reason = "all-rows-inactive";
    report.message =
      'The "' + info.sheetName + '" sheet has ' + report.rowCount +
      " row(s) but all are marked inactive (" + report.skippedInactiveCount + " skipped).";
  } else if (!result.length) {
    report.reason = "no-usable-products";
    report.message = 'The "' + info.sheetName + '" sheet returned 0 usable products.';
  } else {
    report.reason = "";
    report.message = "ok";
  }
  return report;
}

function readProducts_() {
  return readProductsReport_().products;
}

/* Maps any client payload (flat sheet row or full storefront product object)
   onto the canonical Products-tab column names. Category/Type/title/image/
   gallery are locked to the verified allowlist row; only operational fields
   come from the validated payload. */
/* Google Sheets caps a single cell at 50,000 characters. Metadata fields are
   kept below the safe cap; product images are normalized before writes so a
   long data URL is either hosted in Drive or rejected explicitly, never
   truncated into broken-image poison or silently blanked. */
var SHEETS_TEXT_LIMIT = 45000;

function safeSheetText_(value) {
  if (value === null || value === undefined) return "";
  var text = String(value);
  return text.length > SHEETS_TEXT_LIMIT ? "" : text;
}

function safeSheetValue_(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Object.prototype.toString.call(value) === "[object Date]") return value;
  return safeSheetText_(value);
}

function imageSheetCellTextOrThrow_(value, label) {
  if (value === null || value === undefined) return "";
  var text = String(value);
  if (text.length > SHEETS_TEXT_LIMIT) {
    throw new Error(
      label + " exceeds the safe Google Sheets cell limit (" +
        text.length + " > " + SHEETS_TEXT_LIMIT + ")."
    );
  }
  return text;
}

function canonicalValueForHeader_(product, header) {
  var norm = normalizeKey_(header);
  switch (norm) {
    case "productid":
    case "id":
    case "sku":
    case "productsku":
    case "itemid":
    case "code":
      return product.id;
    case "title":
    case "name":
    case "productname":
    case "producttitle":
    case "itemname":
      return product.title;
    case "price":
    case "priceaed":
    case "aed":
    case "amount":
    case "cost":
    case "unitprice":
      return product.price;
    case "category":
    case "filter":
    case "collection":
    case "group":
      return product.category;
    case "type":
    case "kind":
    case "producttype":
      return product.type;
    case "image":
    case "img":
    case "imageurl":
    case "photo":
    case "picture":
    case "mainimage":
    case "primaryimage":
    case "thumbnail":
    case "thumb":
      return product.image;
    case "images":
    case "gallery":
      return Array.isArray(product.images)
        ? product.images.join(" | ")
        : product.image || "";
    case "description":
    case "desc":
    case "details":
      return product.description;
    case "badge":
    case "tag":
      return product.badge;
    case "stock":
    case "stockcount":
    case "quantity":
    case "qty":
    case "inventory":
      return product.stock === null || product.stock === undefined ? "" : product.stock;
    case "outofstock":
      return product.outOfStock === true ? "TRUE" : "";
    case "dateadded":
    case "added":
      /* Never stamp "now" onto an existing row: undefined lets updateProduct
         fall back to the proposed (existing) cell value. */
      return product.dateAdded ? product.dateAdded : undefined;
    default:
      return undefined;
  }
}

function safeProductHeaderValue_(header, value) {
  var norm = normalizeKey_(header);
  if (
    PRODUCT_IMAGE_KEY_NORMS_[norm] &&
    value !== null &&
    value !== undefined &&
    typeof value !== "number" &&
    typeof value !== "boolean" &&
    Object.prototype.toString.call(value) !== "[object Date]"
  ) {
    return imageSheetCellTextOrThrow_(value, "Product image cell '" + header + "'");
  }
  return safeSheetValue_(value);
}

/* Header-aware row writer for add/restore/seed: canonical alias matches first
   (so SKU/Name/Price AED/Image URL etc. work), then record-key variant. */
function productRowValuesForHeaders_(product, head) {
  var record = buildProductRow_(product);
  return head.map(function (h) {
    var value = canonicalValueForHeader_(product, h);
    if (value === undefined) value = matchRecordKey_(record, h);
    return value === undefined || value === null ? "" : safeProductHeaderValue_(h, value);
  });
}

function buildProductRow_(product) {
  var images =
    Array.isArray(product.images) && product.images.length
      ? product.images.join(" | ")
      : product.image;
  return {
    "Product ID": String(product.id),
    Title: product.title,
    Price: product.price,
    Category: product.category,
    Image: imageSheetCellTextOrThrow_(product.image, "Product image"),
    Description: safeSheetText_(product.description),
    "Date Added": product.dateAdded || new Date().toISOString(),
    /* Extras — appended as columns only when the product actually carries
       them, so the base schema above stays exactly as documented. */
    Type: product.type,
    Badge: safeSheetText_(product.badge || ""),
    Stock: product.stock === null || product.stock === undefined ? "" : product.stock,
    "Out Of Stock": product.outOfStock === true ? "TRUE" : "",
    Images: imageSheetCellTextOrThrow_(images, "Product images"),
  };
}

/* Resolves an existing Products-tab row for a Product ID, trying the
   canonical header first and then the legacy spellings. Returns the row
   number or null. Mirrors findOrderRow_'s normalized comparison. */
function findProductRow_(sheet, id) {
  var names = [
    "Product ID", "ID", "id", "product_id", "ProductID", "productId",
    "SKU", "sku", "product_sku", "Product SKU", "itemId", "Item ID",
  ];
  return findRowByNames_(sheet, names, id);
}

function addProduct_(product) {
  return withLock_(function () {
    return addProductUnlocked_(product);
  });
}

function addProductUnlocked_(product, skipTombstoneCheck) {
  if (!product || typeof product !== "object" || Array.isArray(product)) {
    throw new Error("addProduct rejected (malformed product record).");
  }
  product = prepareProductImagesForWrite_(product);
  var ref = resolveProductRef_(product);
  if (!ref) {
    throw new Error("addProduct rejected (product is not in the verified catalogue).");
  }
  var checked = validateProductRecord_(product, ref);
  if (!checked.ok) {
    throw new Error("addProduct rejected (" + checked.error + ").");
  }
  /* Deliberately distinct from "No product with id": the client must not
     treat this as "missing row, fall back to addProduct". Deleted pieces are
     restored explicitly from the Storage Vault instead. */
  if (!skipTombstoneCheck && tombstoneFor_(TOMBSTONE_TYPE_.PRODUCT, ref.id)) {
    throw new Error(
      "Product id " + ref.id + " is deleted; restore it from Storage Vault first."
    );
  }
  var sheet = ensureProductsSheet_();
  var record = buildProductRow_(checked.product);

  /* Extra columns for non-empty extras, so a re-fetch from Sheets restores
     the full record (badge, stock, gallery, sold-out flag) instead of a
     lossy 7-field row. Only columns that carry data are created. */
  var extras = ["Type", "Badge", "Stock", "Out Of Stock", "Images"];
  for (var i = 0; i < extras.length; i++) {
    var value = record[extras[i]];
    if (value === undefined || value === null || value === "") continue;
    ensureProductColumn_(sheet, extras[i]);
  }

  var head = headers_(sheet);
  if (!head.length) {
    sheet
      .getRange(1, 1, 1, PRODUCT_HEADERS.length)
      .setValues([PRODUCT_HEADERS]);
    sheet.getRange(1, 1, 1, PRODUCT_HEADERS.length).setFontWeight("bold");
    invalidateHeaderCache_();
    head = PRODUCT_HEADERS.slice();
  }
  var row = productRowValuesForHeaders_(checked.product, head);

  /* Idempotent by Product ID (the SYNC CONTRACT in the file header): a
     retried request updates the one row instead of duplicating it. A blank
     Product ID always appends — there is nothing to dedupe against. */
  var existingRow = record["Product ID"]
    ? findProductRow_(sheet, record["Product ID"])
    : null;
  if (existingRow) {
    sheet.getRange(existingRow, 1, 1, head.length).setValues([row]);
    SpreadsheetApp.flush();
    bumpRevision_();
    return rowObject_(head, sheet.getRange(existingRow, 1, 1, head.length).getValues()[0]);
  }
  sheet.appendRow(row);
  SpreadsheetApp.flush();
  bumpRevision_();
  return rowObject_(head, row);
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
    var ref = resolveProductRefById_(raw);
    if (!ref) {
      throw new Error("deleteProduct rejected: product id is not addressable.");
    }
    /* Do not create a Products tab just to delete nothing; a missing row or
       missing tab still gets a persistent tombstone so it cannot resurrect. */
    var sheet = productsSheet_();
    var row = sheet ? findProductRow_(sheet, ref.id) : null;
    if (row) {
      sheet.deleteRow(row);
      SpreadsheetApp.flush();
    }
    registerTombstone_(TOMBSTONE_TYPE_.PRODUCT, String(ref.id), "deleteProduct", row || "");
    return String(ref.id);
  });
}

function updateProduct_(product) {
  return withLock_(function () {
    return updateProductUnlocked_(product);
  });
}

function updateProductUnlocked_(product, skipTombstoneCheck) {
    if (!product || typeof product !== "object" || Array.isArray(product)) {
      throw new Error("updateProduct rejected (malformed product record).");
    }
    var ref = resolveProductRef_(product);
    if (!ref) {
      throw new Error("updateProduct rejected: product is not in the verified catalogue.");
    }
    var id = String(ref.id);
    if (!skipTombstoneCheck && tombstoneFor_(TOMBSTONE_TYPE_.PRODUCT, id)) {
      throw new Error(
        "Product id " + id + " is deleted; restore it from Storage Vault first."
      );
    }
    var sheet = requireProducts_();
    var row = findProductRow_(sheet, id);
    if (!row) throw new Error("No product with id " + id);
    /* Ensure any extra column supplied by the payload exists before composing
       the post-update row, so stock/badge/type/gallery updates and their
       schema validation are never silently dropped on a fresh tab. */
    var payloadExtras = {
      type: "Type",
      kind: "Type",
      badge: "Badge",
      tag: "Badge",
      stock: "Stock",
      stockcount: "Stock",
      quantity: "Stock",
      qty: "Stock",
      inventory: "Stock",
      outofstock: "Out Of Stock",
      images: "Images",
      gallery: "Images",
    };
    for (var eKey in product) {
      if (!Object.prototype.hasOwnProperty.call(product, eKey)) continue;
      var extraColumn = payloadExtras[normalizeKey_(eKey)];
      if (extraColumn) ensureProductColumn_(sheet, extraColumn);
    }
    var writeHead = headers_(sheet);
    /* Compose the row's post-update state against the verified allowlist and
       run the same schema/purity gate as addProduct/readProducts so an update
       can never write an off-catalogue/apparel/placeholder/extreme/malformed
       row or clobber canonical identity fields. */
    var currentValues = sheet.getRange(row, 1, 1, writeHead.length).getValues()[0];
    var proposed = rowObject_(writeHead, currentValues);
    for (var pKey in product) {
      if (!Object.prototype.hasOwnProperty.call(product, pKey)) continue;
      var pNorm = normalizeKey_(pKey);
      if (
        pNorm === "productid" ||
        pNorm === "id" ||
        pNorm === "sku" ||
        pNorm === "productsku"
      ) {
        continue;
      }
      for (var pCol = 0; pCol < writeHead.length; pCol++) {
        if (normalizeKey_(writeHead[pCol]) === pNorm) {
          proposed[writeHead[pCol]] = product[pKey];
          break;
        }
      }
    }
    var preparedProposed = prepareProductImagesForWrite_(proposed);
    var checked = validateProductRecord_(preparedProposed, ref);
    if (!checked.ok) {
      throw new Error("updateProduct rejected (" + checked.error + ").");
    }
    var canonical = checked.product;
    for (var c = 0; c < writeHead.length; c++) {
      var nextValue = canonicalValueForHeader_(canonical, writeHead[c]);
      if (nextValue === undefined) nextValue = preparedProposed[writeHead[c]];
      if (nextValue === undefined) nextValue = proposed[writeHead[c]];
      /* Image cells are normalized and explicitly checked, never silently
         blanked or truncated at the Sheets cell cap. */
      sheet.getRange(row, c + 1).setValue(safeProductHeaderValue_(writeHead[c], nextValue));
    }
    SpreadsheetApp.flush();
    bumpRevision_();
    var values = sheet.getRange(row, 1, 1, writeHead.length).getValues()[0];
    return rowObject_(writeHead, values);
}

function updateStock_(id, stock) {
  return withLock_(function () {
    if (id === undefined || id === null || id === "") throw new Error("updateStock needs an id.");
    var ref = resolveProductRefById_(id);
    if (!ref) {
      throw new Error("updateStock rejected: product id is not addressable.");
    }
    var parsed = parseCatalogueStock_(stock);
    if (!parsed.ok || parsed.value === null) {
      throw new Error("Stock must be an integer between 0 and 1000000.");
    }
    if (tombstoneFor_(TOMBSTONE_TYPE_.PRODUCT, ref.id)) {
      throw new Error(
        "Product id " + ref.id + " is deleted; restore it from Storage Vault first."
      );
    }
    var sheet = requireProducts_();
    var row = findProductRow_(sheet, ref.id);
    if (!row) throw new Error("No product with id " + ref.id);
    if (columnByNames_(sheet, ["Stock", "Stock Count", "quantity", "Qty", "inventory"]) === -1) {
      ensureProductColumn_(sheet, "Stock");
    }
    if (
      !setCellByNames_(
        sheet,
        row,
        [
          "Stock",
          "stock",
          "Stock Count",
          "stockCount",
          "quantity",
          "Quantity",
          "Qty",
          "inventory",
          "Inventory",
        ],
        parsed.value
      )
    ) {
      throw new Error("No stock column on the Products sheet.");
    }
    SpreadsheetApp.flush();
    bumpRevision_();
    return { id: ref.id, stock: parsed.value };
  });
}

/* Extras (Type, Badge, Stock, Out Of Stock, Images) get a column only when
   at least one supplied row actually carries that value. Runs before the
   sheet is read so syncProducts can merge those fields into existing rows. */
function ensureSeedPayloadExtraColumns_(sheet, rows) {
  var needType = false;
  var needBadge = false;
  var needStock = false;
  var needOut = false;
  var needImages = false;
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (!row || typeof row !== "object") continue;
    if (!needType && String(pick_(row, PRODUCT_TYPE_ALIASES_, "")).trim()) needType = true;
    if (!needBadge && String(pick_(row, ["badge", "Badge", "tag", "Tag"], "")).trim()) needBadge = true;
    var stock = pick_(row, PRODUCT_STOCK_ALIASES_, "");
    if (!needStock && stock !== "" && stock !== null && stock !== undefined) needStock = true;
    var out = parseOutOfStockFlag_(row);
    if (!needOut && out.ok && out.value === true) needOut = true;
    if (!needImages) {
      var imgs = pick_(row, ["images", "Images", "gallery", "Gallery"], null);
      if (Array.isArray(imgs) && imgs.length) needImages = true;
      else if (!Array.isArray(imgs) && typeof imgs === "string" && imgs.trim()) needImages = true;
      else if (String(pick_(row, ["image", "Image", "imageUrl", "Image URL"], "")).trim()) needImages = true;
    }
    if (needType && needBadge && needStock && needOut && needImages) break;
  }
  if (needType) ensureProductColumn_(sheet, "Type");
  if (needBadge) ensureProductColumn_(sheet, "Badge");
  if (needStock) ensureProductColumn_(sheet, "Stock");
  if (needOut) ensureProductColumn_(sheet, "Out Of Stock");
  if (needImages) ensureProductColumn_(sheet, "Images");
}

function productIdColumnIndexForHeaders_(head) {
  var names = [
    "Product ID", "ID", "id", "product_id", "ProductID", "productId",
    "SKU", "sku", "product_sku", "Product SKU", "itemId", "Item ID",
  ];
  for (var n = 0; n < names.length; n++) {
    var exact = head.indexOf(names[n]);
    if (exact !== -1) return exact;
  }
  var wanted = [];
  for (var w = 0; w < names.length; w++) wanted.push(normalizeKey_(names[w]));
  for (var c = 0; c < head.length; c++) {
    if (wanted.indexOf(normalizeKey_(head[c])) !== -1) return c;
  }
  return -1;
}

function mergedExistingProductValues_(head, existingValues, product) {
  var out = existingValues.slice();
  for (var c = 0; c < head.length; c++) {
    var next = canonicalValueForHeader_(product, head[c]);
    /* canonicalValueForHeader_ returns undefined for Date Added when the
       payload does not carry one; keep the already-persisted timestamp. */
    if (next === undefined) continue;
    out[c] = safeSheetValue_(next);
  }
  return out;
}

/* Explicit admin-only catalogue restore helpers. Never invoked automatically:
   seedProducts adds missing verified rows only (existing rows untouched);
   syncProducts upserts verified rows (updates existing, adds missing). Both
   validate every row through validateProductRecord_ and never write fake,
   dummy or unverified products.

   Batched read + single Range.setValues write: the earlier per-row
   appendRow/flush loop exceeded the Apps Script execution ceiling halfway
   through the 50-product catalogue (and every relay call's 20s upstream
   timeout), leaving a partial sheet and no revision bump. */
function seedOrSyncProducts_(payload, mode) {
  return withLock_(function () {
    payload = payload && typeof payload === "object" ? payload : {};
    var actionName = mode === "sync" ? "syncProducts" : "seedProducts";
    var supplied = null;
    if (Array.isArray(payload.products)) supplied = payload.products;
    else if (Array.isArray(payload.rows)) supplied = payload.rows;
    var rows = supplied !== null ? supplied : verifiedSeedRows_();
    var origin = supplied !== null ? "payload" : "verified-catalogue";
    if (!rows.length) {
      throw new Error(actionName + " requires at least one product row.");
    }
    var sheet = ensureProductsSheet_();
    ensureSeedPayloadExtraColumns_(sheet, rows);
    var head = headers_(sheet);
    if (!head.length) {
      ensureProductHeaders_(sheet);
      head = headers_(sheet);
    }
    var idCol = productIdColumnIndexForHeaders_(head);
    var lastRow = sheet.getLastRow();
    var existingData = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, head.length).getValues() : [];
    var existingIndex = {};
    if (idCol !== -1) {
      for (var r = 0; r < existingData.length; r++) {
        var existingKey = normalizeId_(existingData[r][idCol]);
        if (existingKey && existingIndex[existingKey] === undefined) existingIndex[existingKey] = r;
      }
    }
    var workingRows = existingData.slice();
    var workingKeys = {};
    for (var k in existingIndex) {
      if (Object.prototype.hasOwnProperty.call(existingIndex, k)) workingKeys[k] = true;
    }
    var added = [];
    var updated = [];
    var skippedExisting = [];
    var skippedTombstoned = [];
    var rejected = [];
    var tombstoneList = readTombstones_();
    var deletedSet = {};
    var deletedIds = [];
    for (var t = 0; t < tombstoneList.length; t++) {
      if (tombstoneList[t].type !== TOMBSTONE_TYPE_.PRODUCT) continue;
      deletedSet[tombstoneList[t].normalizedId] = true;
      deletedIds.push(tombstoneList[t].recordId);
    }
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var ref = resolveProductRef_(row);
      if (!ref) {
        rejected.push({
          index: i,
          id: row && typeof row === "object" ? extractProductId_(row).rawId || "" : "",
          reason: "product is not in the verified catalogue",
        });
        continue;
      }
      var canonicalId = String(ref.id);
      /* Tombstoned products are never resurrected by seed/sync; restore
         them explicitly from Storage Vault instead. */
      if (deletedSet[normalizeId_(canonicalId)]) {
        skippedTombstoned.push(canonicalId);
        continue;
      }
      var checked = validateProductRecord_(row, ref);
      if (!checked.ok) {
        rejected.push({
          index: i,
          id: canonicalId,
          reason: checked.error,
        });
        continue;
      }
      var canonical = checked.product;
      var key = normalizeId_(canonicalId);
      if (workingKeys[key]) {
        if (mode === "seed") {
          skippedExisting.push(canonicalId);
          continue;
        }
        workingRows[existingIndex[key]] = mergedExistingProductValues_(
          head,
          workingRows[existingIndex[key]],
          canonical
        );
        updated.push(canonicalId);
      } else {
        var newRow = productRowValuesForHeaders_(canonical, head);
        existingIndex[key] = workingRows.length;
        workingKeys[key] = true;
        workingRows.push(newRow);
        added.push(canonicalId);
      }
    }
    if (added.length || updated.length) {
      if (updated.length) {
        sheet.getRange(2, 1, workingRows.length, head.length).setValues(workingRows);
      } else {
        var firstNewRow = existingData.length + 2;
        sheet
          .getRange(firstNewRow, 1, added.length, head.length)
          .setValues(workingRows.slice(existingData.length));
      }
      SpreadsheetApp.flush();
      bumpRevision_();
    }
    var result = {
      ok: true,
      mode: mode === "sync" ? "sync" : "seed",
      origin: origin,
      sheetName: sheet.getName(),
      totalRequested: rows.length,
      addedCount: added.length,
      updatedCount: updated.length,
      skippedCount: skippedExisting.length,
      skippedTombstonedCount: skippedTombstoned.length,
      rejectedCount: rejected.length,
      added: added,
      updated: updated,
      skippedExisting: skippedExisting,
      skippedTombstoned: skippedTombstoned,
      rejected: rejected.slice(0, 20),
      deletedIds: deletedIds,
      revision: dataRevision_(),
    };
    if (
      rejected.length &&
      !added.length &&
      !updated.length &&
      !skippedExisting.length &&
      !skippedTombstoned.length
    ) {
      result.ok = false;
      result.reason = "all-rows-rejected";
      result.message = actionName + " rejected every supplied row.";
    } else {
      result.reason = "";
      result.message =
        actionName + " completed: " + added.length + " added, " +
        updated.length + " updated, " + skippedExisting.length + " skipped, " +
        skippedTombstoned.length + " tombstoned skipped, " +
        rejected.length + " rejected.";
    }
    return result;
  });
}

/* ============================ product backups =========================== */

function tryJsonStringify_(value) {
  try {
    var text = JSON.stringify(value);
    return text === undefined || text === null ? "" : String(text);
  } catch (err) {
    return "";
  }
}

function dedupeBackupImages_(images, primary) {
  var out = [];
  var list = Array.isArray(images) ? images : [];
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (typeof item !== "string") continue;
    item = item.trim();
    if (!item || item === primary) continue;
    if (out.indexOf(item) === -1) out.push(item);
  }
  return out;
}

/* Serializes a backup product WITHOUT ever stripping or truncating its valid
   image. Oversized payloads are compacted in steps while preserving the
   primary image; if even the minimal image-bearing record cannot fit the
   Sheets cell cap an explicit error is thrown. */
function serializeBackupProduct_(product) {
  if (!product || typeof product !== "object" || Array.isArray(product)) {
    throw new Error("Cannot serialize an invalid backup product.");
  }
  var clone = {};
  for (var key in product) {
    if (!Object.prototype.hasOwnProperty.call(product, key)) continue;
    clone[key] = product[key];
  }
  var text = tryJsonStringify_(clone);
  if (text && text.length <= SHEETS_TEXT_LIMIT) return text;

  var canonical = {};
  var fields = [
    "id", "title", "price", "category", "type", "description", "badge",
    "stock", "outOfStock", "dateAdded", "image", "images",
  ];
  for (var f = 0; f < fields.length; f++) {
    var field = fields[f];
    if (product[field] !== undefined) canonical[field] = product[field];
  }
  canonical.image = typeof canonical.image === "string" ? canonical.image.trim() : "";
  canonical.images = dedupeBackupImages_(canonical.images, canonical.image);
  text = tryJsonStringify_(canonical);
  if (text && text.length <= SHEETS_TEXT_LIMIT) return text;

  var hostInlineBackupImage = function (value) {
    if (typeof value !== "string") return value;
    var trimmed = value.trim();
    if (!/^data:image\//i.test(trimmed)) return trimmed;
    var parsed = parseDataImageUrl_(trimmed);
    if (!parsed) throw new Error("Backup contains an invalid or truncated product image data URL.");
    try {
      return hostImageInDrive_(parsed);
    } catch (hostError) {
      return trimmed;
    }
  };
  canonical.image = hostInlineBackupImage(canonical.image);
  canonical.images = dedupeBackupImages_(
    (canonical.images || []).map(function (item) {
      return hostInlineBackupImage(item);
    }),
    canonical.image
  );
  text = tryJsonStringify_(canonical);
  if (text && text.length <= SHEETS_TEXT_LIMIT) return text;

  if (typeof canonical.description === "string" && canonical.description.length > 1000) {
    canonical.description = canonical.description.slice(0, 1000);
  }
  if (typeof canonical.badge === "string" && canonical.badge.length > 200) {
    canonical.badge = canonical.badge.slice(0, 200);
  }
  text = tryJsonStringify_(canonical);
  if (text && text.length <= SHEETS_TEXT_LIMIT) return text;

  /* Drop extra gallery angles before ever dropping the primary image. */
  if (canonical.image) {
    canonical.images = [];
  } else if (canonical.images && canonical.images.length) {
    canonical.image = canonical.images[0];
    canonical.images = [];
  }
  text = tryJsonStringify_(canonical);
  if (text && text.length <= SHEETS_TEXT_LIMIT) return text;

  var minimal = {
    id: product.id,
    title: product.title,
    price: product.price,
    category: product.category,
    type: product.type,
    stock: product.stock,
    outOfStock: product.outOfStock,
    dateAdded: product.dateAdded,
    image: canonical.image,
    images: [],
  };
  text = tryJsonStringify_(minimal);
  if (text && text.length <= SHEETS_TEXT_LIMIT) return text;

  throw new Error(
    "Backup snapshot for product #" + String(product.id === undefined ? "" : product.id) +
      " exceeds the safe Google Sheets cell limit (" +
      String(text ? text.length : 0) + " > " + SHEETS_TEXT_LIMIT +
      "); host or shorten the product image before retrying."
  );
}

function parseBackupProductJson_(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    var parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    return null;
  }
}

function backupRowObjectToSnapshot_(row, includeProduct) {
  var snapshot = {
    snapshotId: String(pick_(row, ["Snapshot ID", "snapshotId", "id"], "")).trim(),
    timestamp: String(pick_(row, ["Timestamp", "timestamp", "createdAt"], "")).trim(),
    action: String(pick_(row, ["Action", "action"], "")).trim(),
    productId: String(pick_(row, ["Product ID", "productId"], "")).trim(),
    productTitle: String(pick_(row, ["Product Title", "productTitle", "title"], "")).trim(),
    actor: String(pick_(row, ["Actor", "actor"], "")).trim(),
    schemaVersion: String(
      pick_(row, ["Schema Version", "schemaVersion"], PRODUCT_BACKUP_SCHEMA_VERSION_)
    ).trim(),
  };
  if (includeProduct !== false) {
    snapshot.product = parseBackupProductJson_(
      pick_(row, ["Product JSON", "productJson", "product"], "")
    );
  }
  return snapshot;
}

function backupRowToSnapshot_(head, values, includeProduct) {
  return backupRowObjectToSnapshot_(rowObject_(head, values), includeProduct);
}

/* Reads only the requested 1-based columns from rows 2..N and returns row
   objects keyed by header name. Groups adjacent columns into contiguous
   getValues() calls while skipping giant columns such as Product JSON. */
function readProjectedRows_(sheet, columns) {
  var head = headers_(sheet);
  var lastRow = sheet.getLastRow();
  if (!head.length || lastRow < 2) return [];
  var cols = [];
  for (var c = 0; c < columns.length; c++) {
    var col = Number(columns[c]);
    if (isFinite(col) && col >= 1 && col <= head.length && cols.indexOf(col) === -1) {
      cols.push(col);
    }
  }
  if (!cols.length) return [];
  cols.sort(function (a, b) { return a - b; });
  var runs = [];
  var current = null;
  for (var i = 0; i < cols.length; i++) {
    if (!current || cols[i] !== current.start + current.length) {
      current = { start: cols[i], length: 1 };
      runs.push(current);
    } else {
      current.length++;
    }
  }
  var rowCount = lastRow - 1;
  var blocks = [];
  for (var r = 0; r < runs.length; r++) {
    blocks.push(sheet.getRange(2, runs[r].start, rowCount, runs[r].length).getValues());
  }
  var result = [];
  for (var rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    var rowObj = {};
    for (var b = 0; b < runs.length; b++) {
      var run = runs[b];
      var values = blocks[b][rowIndex];
      for (var j = 0; j < run.length; j++) {
        rowObj[head[run.start - 1 + j]] = values[j];
      }
    }
    result.push(rowObj);
  }
  return result;
}

function backupMetaColumns_(sheet, includeProduct) {
  var groups = [
    ["Snapshot ID", "snapshotId", "id"],
    ["Timestamp", "timestamp", "createdAt"],
    ["Action", "action"],
    ["Product ID", "productId"],
    ["Product Title", "productTitle", "title"],
    ["Actor", "actor"],
    ["Schema Version", "schemaVersion"],
  ];
  if (includeProduct) groups.push(["Product JSON", "productJson", "product"]);
  var cols = [];
  for (var g = 0; g < groups.length; g++) {
    var col = columnByNames_(sheet, groups[g]);
    if (col !== -1) cols.push(col);
  }
  return cols;
}

/* Append-only: a snapshot id that already exists is returned verbatim and
   never overwritten; every new call appends a new immutable row. */
function recordProductBackup_(payload) {
  return withLock_(function () {
    payload = payload && typeof payload === "object" ? payload : {};
    var snap =
      payload.snapshot && typeof payload.snapshot === "object" && !Array.isArray(payload.snapshot)
        ? payload.snapshot
        : payload;
    var product = parseBackupProductJson_(
      snap.product !== undefined ? snap.product : payload.product
    );
    if (!product) {
      /* Some callers pass the product fields flat alongside `action`. */
      if (snap.id !== undefined || snap.title !== undefined) {
        product = {};
        var copyKeys = [
          "id", "title", "price", "category", "type", "image", "images",
          "description", "badge", "stock", "outOfStock", "dateAdded",
        ];
        for (var k = 0; k < copyKeys.length; k++) {
          var ck = copyKeys[k];
          if (snap[ck] !== undefined) product[ck] = snap[ck];
        }
      }
    }
    if (!product || typeof product !== "object" || Array.isArray(product)) {
      throw new Error("recordProductBackup requires a product snapshot.");
    }
    product = prepareProductImagesForWrite_(product);
    var action = String(pick_(snap, ["action", "Action"], payload.action || "")).trim() || "snapshot";
    var productId = String(
      pick_(snap, ["productId", "product_id", "Product ID"], product.id !== undefined ? product.id : "")
    ).trim();
    var productTitle = String(
      pick_(snap, ["productTitle", "product_title", "Product Title"], product.title !== undefined ? product.title : "")
    ).trim();
    if (!productId) {
      throw new Error("recordProductBackup requires a product id.");
    }
    var backupJunkReason = sheetsJunkReason_(product);
    if (backupJunkReason) {
      throw new Error("recordProductBackup rejected (" + backupJunkReason + ").");
    }
    var snapshotId = String(
      pick_(snap, ["snapshotId", "snapshot_id", "Snapshot ID"], pick_(payload, ["snapshotId", "snapshot_id"], ""))
    ).trim();
    if (!snapshotId) {
      snapshotId =
        "BK-" + Date.now() + "-" + String(Math.floor(1000 + Math.random() * 9000));
    }
    var timestamp = String(pick_(snap, ["timestamp", "createdAt", "Timestamp"], "")).trim() || new Date().toISOString();
    var actor = String(pick_(snap, ["actor", "Actor"], payload.actor || "admin")).trim() || "admin";
    var schemaVersion = String(
      pick_(snap, ["schemaVersion", "Schema Version"], PRODUCT_BACKUP_SCHEMA_VERSION_)
    ).trim() || PRODUCT_BACKUP_SCHEMA_VERSION_;

    var sheet = ensureBackupsSheet_();
    var head = headers_(sheet);
    if (!head.length) {
      ensureBackupHeaders_(sheet);
      head = headers_(sheet);
    }
    var existingRow = findRowByNames_(sheet, ["Snapshot ID", "snapshotId", "id"], snapshotId);
    if (existingRow) {
      return backupRowToSnapshot_(
        head,
        sheet.getRange(existingRow, 1, 1, head.length).getValues()[0],
        true
      );
    }
    var record = {};
    record["Snapshot ID"] = snapshotId;
    record["Timestamp"] = timestamp;
    record["Action"] = action;
    record["Product ID"] = productId;
    record["Product Title"] = productTitle;
    record["Product JSON"] = serializeBackupProduct_(product);
    record["Actor"] = actor;
    record["Schema Version"] = schemaVersion;
    appendByHeaders_(sheet, record);
    SpreadsheetApp.flush();
    bumpRevision_();
    return {
      snapshotId: snapshotId,
      timestamp: timestamp,
      action: action,
      productId: productId,
      productTitle: productTitle,
      product: product,
      actor: actor,
      schemaVersion: schemaVersion,
    };
  });
}

function listProductBackups_(payload) {
  payload = payload && typeof payload === "object" ? payload : {};
  var sheet = backupsSheet_();
  if (!sheet || sheet.getLastRow() < 2) return [];
  var head = headers_(sheet);
  if (!head.length) return [];
  var filterId = String(pick_(payload, ["productId", "product_id", "id"], "")).trim();
  var filterSnapshotId = String(pick_(payload, ["snapshotId", "snapshot_id"], "")).trim();
  var includeProducts =
    payload.includeProducts === true || payload.include_products === true;
  var rawLimit = Number(pick_(payload, ["limit"], 0));
  var limit = isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;
  var rows = readProjectedRows_(sheet, backupMetaColumns_(sheet, includeProducts));
  var result = [];
  for (var i = 0; i < rows.length; i++) {
    var snapshot = backupRowObjectToSnapshot_(rows[i], includeProducts);
    if (!snapshot.snapshotId) continue;
    if (filterId && normalizeId_(snapshot.productId) !== normalizeId_(filterId)) continue;
    if (
      filterSnapshotId &&
      normalizeId_(snapshot.snapshotId) !== normalizeId_(filterSnapshotId)
    ) {
      continue;
    }
    result.push(snapshot);
    if (limit && result.length >= limit) break;
  }
  return result;
}

/* Explicit admin Permanent Delete from the Storage Vault.
   Removes the requested snapshot (and every sibling snapshot carrying the
   same Product ID), then removes every active Products row and product
   tombstone for that Product ID so no ghost copy can survive in the active
   catalogue, Product Backups or Deleted Records tabs. This is the only server
   path that deletes Product Backups rows; it never runs during sync/cleanup
   and is idempotent so a stale client can safely retry after the rows are
   already gone. */
function deleteProductBackup_(payload) {
  return withLock_(function () {
    payload = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    var nested =
      payload.snapshot && typeof payload.snapshot === "object" && !Array.isArray(payload.snapshot)
        ? payload.snapshot
        : null;
    var snapshotId = String(
      pick_(payload, ["snapshotId", "snapshot_id", "id", "Snapshot ID"], "") ||
        (nested ? pick_(nested, ["snapshotId", "snapshot_id", "id", "Snapshot ID"], "") : "")
    ).trim();
    var requestedProductId = String(
      pick_(payload, ["productId", "product_id", "Product ID"], "") ||
        (nested ? pick_(nested, ["productId", "product_id", "Product ID"], "") : "")
    ).trim();
    if (!snapshotId && !requestedProductId) {
      throw new Error("deleteProductBackup needs a snapshotId.");
    }
    var sheet = backupsSheet_();
    var snapshotRows = [];
    var foundSnapshotProductId = "";
    var snapshotAction = "";
    var snapshotProductTitle = "";
    if (sheet && sheet.getLastRow() >= 2) {
      var projectedRows = readProjectedRows_(sheet, backupMetaColumns_(sheet, false));
      for (var i = 0; i < projectedRows.length; i++) {
        var rowObj = projectedRows[i];
        snapshotRows.push({
          rowNumber: i + 2,
          snapshotId: String(pick_(rowObj, ["Snapshot ID", "snapshotId", "id"], "")).trim(),
          productId: String(pick_(rowObj, ["Product ID", "productId"], "")).trim(),
          action: String(pick_(rowObj, ["Action", "action"], "")).trim(),
          productTitle: String(pick_(rowObj, ["Product Title", "productTitle", "title"], "")).trim(),
        });
      }
    }
    var exactSnapshot = null;
    for (var s = 0; s < snapshotRows.length; s++) {
      if (snapshotId && normalizeId_(snapshotRows[s].snapshotId) === normalizeId_(snapshotId)) {
        exactSnapshot = snapshotRows[s];
        break;
      }
    }
    if (exactSnapshot) {
      foundSnapshotProductId = exactSnapshot.productId;
      snapshotAction = exactSnapshot.action;
      snapshotProductTitle = exactSnapshot.productTitle;
    }
    var targetProductId = foundSnapshotProductId || requestedProductId;
    var backupRowsToDelete = [];
    for (var b = 0; b < snapshotRows.length; b++) {
      var candidate = snapshotRows[b];
      var exactMatch = snapshotId && normalizeId_(candidate.snapshotId) === normalizeId_(snapshotId);
      var productMatch =
        targetProductId &&
        candidate.productId &&
        normalizeId_(candidate.productId) === normalizeId_(targetProductId);
      if (exactMatch || productMatch) backupRowsToDelete.push(candidate.rowNumber);
    }
    var removedSnapshots = 0;
    if (sheet && backupRowsToDelete.length) {
      removedSnapshots = deleteRowsBatched_(sheet, backupRowsToDelete);
      SpreadsheetApp.flush();
    }
    var removedActiveRows = 0;
    var removedTombstones = 0;
    if (targetProductId) {
      var productsSheet = productsSheet_();
      if (productsSheet && productsSheet.getLastRow() >= 2) {
        var idCol = columnByNames_(productsSheet, [
          "Product ID", "ID", "id", "product_id", "ProductID", "productId",
          "SKU", "sku", "product_sku", "Product SKU", "itemId", "Item ID",
        ]);
        if (idCol !== -1) {
          var idValues = productsSheet.getRange(2, idCol, productsSheet.getLastRow() - 1, 1).getValues();
          var activeRowsToDelete = [];
          for (var r = 0; r < idValues.length; r++) {
            if (normalizeId_(idValues[r][0]) === normalizeId_(targetProductId)) {
              activeRowsToDelete.push(r + 2);
            }
          }
          removedActiveRows = deleteRowsBatched_(productsSheet, activeRowsToDelete);
          if (removedActiveRows) SpreadsheetApp.flush();
        }
      }
      if (clearTombstone_(TOMBSTONE_TYPE_.PRODUCT, targetProductId)) {
        removedTombstones = 1;
      }
    }
    if (removedSnapshots || removedActiveRows || removedTombstones) {
      bumpRevision_();
    }
    return {
      snapshotId: snapshotId,
      deleted: removedSnapshots > 0,
      alreadyGone: !(removedSnapshots || removedActiveRows || removedTombstones),
      productId: targetProductId,
      action: snapshotAction,
      productTitle: snapshotProductTitle,
      removedSnapshots: removedSnapshots,
      removedActiveRows: removedActiveRows,
      removedTombstones: removedTombstones,
    };
  });
}

function verifyProduct_(payload) {
  payload = payload && typeof payload === "object" ? payload : {};
  var rawId = pick_(payload, ["id", "productId", "product_id", "Product ID"], "");
  if ((rawId === "" || rawId === null || rawId === undefined) && payload.product) {
    var nested = extractProductId_(payload.product);
    if (nested.hasId) rawId = nested.rawId;
  }
  var raw = String(rawId === null || rawId === undefined ? "" : rawId).trim();
  if (!raw) throw new Error("verifyProduct needs an id.");
  var ref = resolveProductRefById_(raw);
  if (!ref) throw new Error("verifyProduct rejected: product id is not addressable.");
  /* Tombstoned products are absent by definition; keep the canonical
     "No product with id" message so delete-absence verification succeeds. */
  if (tombstoneFor_(TOMBSTONE_TYPE_.PRODUCT, ref.id)) {
    throw new Error("No product with id " + ref.id);
  }
  var sheet = productsSheet_();
  if (!sheet) throw new Error("No product with id " + ref.id);
  var row = findProductRow_(sheet, ref.id);
  if (!row) throw new Error("No product with id " + ref.id);
  var head = headers_(sheet);
  var rowObj = rowObject_(head, sheet.getRange(row, 1, 1, head.length).getValues()[0]);
  var checked = validateProductRecord_(rowObj, ref);
  if (!checked.ok) {
    throw new Error("Product verification failed for id " + ref.id + " (" + checked.error + ").");
  }
  return checked.product;
}

function restoreProductBackup_(payload) {
  return withLock_(function () {
    payload = payload && typeof payload === "object" ? payload : {};
    var nested =
      payload.snapshot && typeof payload.snapshot === "object" && !Array.isArray(payload.snapshot)
        ? payload.snapshot
        : null;
    var snapshotId = String(
      pick_(payload, ["snapshotId", "snapshot_id", "id", "Snapshot ID"], "") ||
        (nested ? pick_(nested, ["snapshotId", "snapshot_id", "id", "Snapshot ID"], "") : "")
    ).trim();
    if (!snapshotId) throw new Error("restoreProductBackup needs a snapshotId.");
    var sheet = backupsSheet_();
    if (!sheet) throw new Error("Backup snapshot not found: " + snapshotId);
    var head = headers_(sheet);
    var row = findRowBy_(sheet, "Snapshot ID", snapshotId);
    if (!row) throw new Error("Backup snapshot not found: " + snapshotId);
    var snapshot = backupRowToSnapshot_(head, sheet.getRange(row, 1, 1, head.length).getValues()[0]);
    var product = parseBackupProductJson_(snapshot.product);
    if (!product) throw new Error("Backup snapshot has no valid product JSON: " + snapshotId);
    if (product.id === undefined || product.id === null || String(product.id).trim() === "") {
      product.id = snapshot.productId;
    }
    if (!product.title && snapshot.productTitle) product.title = snapshot.productTitle;
    product = prepareProductImagesForWrite_(product);
    var ref = resolveProductRef_(product);
    if (!ref) {
      throw new Error("Backup snapshot product id is not addressable: " + snapshotId);
    }
    var checked = validateProductRecord_(product, ref);
    if (!checked.ok) {
      throw new Error("Backup snapshot failed validation (" + checked.error + ").");
    }
    var verifiedProduct = writeRestoredProductRow_(checked.product, ref);
    /* Explicit admin restore is the only path that clears a product
       tombstone. The live row is already written and verified before the
       tombstone is lifted, so a crash mid-restore can never expose a
       half-restored product. */
    if (!clearTombstone_(TOMBSTONE_TYPE_.PRODUCT, String(verifiedProduct.id))) {
      bumpRevision_();
    }
    return {
      snapshotId: snapshotId,
      product: verifiedProduct,
    };
  });
}

/* Writes a validated catalogue product into the live Products tab (upsert by
   id) and verifies the persisted row through the same schema/allowlist gate.
   Caller must hold the script lock and clear the product tombstone only after
   this succeeds. */
function writeRestoredProductRow_(canonical, ref) {
  var productsSheet = ensureProductsSheet_();
  var record = buildProductRow_(canonical);
  var extras = ["Type", "Badge", "Stock", "Out Of Stock", "Images"];
  for (var i = 0; i < extras.length; i++) {
    var extraValue = record[extras[i]];
    if (extraValue === undefined || extraValue === null || extraValue === "") continue;
    ensureProductColumn_(productsSheet, extras[i]);
  }
  var writeHead = headers_(productsSheet);
  if (!writeHead.length) {
    ensureProductHeaders_(productsSheet);
    writeHead = headers_(productsSheet);
  }
  var valuesRow = productRowValuesForHeaders_(canonical, writeHead);
  var existingRow = findProductRow_(productsSheet, canonical.id);
  if (existingRow) {
    productsSheet.getRange(existingRow, 1, 1, writeHead.length).setValues([valuesRow]);
  } else {
    productsSheet.appendRow(valuesRow);
    existingRow = productsSheet.getLastRow();
  }
  SpreadsheetApp.flush();
  var storedRow = rowObject_(
    writeHead,
    productsSheet.getRange(existingRow, 1, 1, writeHead.length).getValues()[0]
  );
  var verifiedStored = validateProductRecord_(storedRow, ref);
  if (!verifiedStored.ok) {
    throw new Error(
      "Restored product failed persistence verification (" + verifiedStored.error + ")."
    );
  }
  return verifiedStored.product;
}

/* Direct admin restore (Recycle Bin / Storage Vault): atomically upserts the
   supplied verified product payload into the live Products tab, verifies the
   persisted row, then clears the product tombstone. When given a snapshotId
   (or nested snapshot) it delegates to the immutable server backup vault. */
function restoreProduct_(payload) {
  payload = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  var snapshotId = String(
    pick_(payload, ["snapshotId", "snapshot_id", "Snapshot ID"], "") || ""
  ).trim();
  var nestedSnapshot =
    payload.snapshot && typeof payload.snapshot === "object" && !Array.isArray(payload.snapshot)
      ? payload.snapshot
      : null;
  var hasProductPayload =
    payload.product && typeof payload.product === "object" && !Array.isArray(payload.product);
  /* A product payload is a direct restore; its nested snapshot is backup
     metadata for the auto-snapshot, not the restore source. Only delegate to
     the immutable backup vault when no direct product was supplied. */
  if (!hasProductPayload && (snapshotId || nestedSnapshot)) {
    return restoreProductBackup_(payload);
  }
  return withLock_(function () {
    var product =
      payload.product && typeof payload.product === "object" && !Array.isArray(payload.product)
        ? payload.product
        : null;
    if (!product) {
      /* Flat payload: copy only the product fields so unrelated action/auth
         keys can never leak into the row. */
      product = {};
      var copyKeys = [
        "id", "productId", "product_id", "Product ID", "title", "Title",
        "price", "Price", "category", "Category", "type", "Type",
        "image", "Image", "images", "Images", "description", "Description",
        "badge", "Badge", "stock", "Stock", "outOfStock", "Out Of Stock",
        "dateAdded", "Date Added",
      ];
      for (var k = 0; k < copyKeys.length; k++) {
        var ck = copyKeys[k];
        if (payload[ck] !== undefined) product[ck] = payload[ck];
      }
    }
    product = prepareProductImagesForWrite_(product);
    var ref = resolveProductRef_(product);
    if (!ref) {
      throw new Error("restoreProduct rejected: product is not in the verified catalogue.");
    }
    var checked = validateProductRecord_(product, ref);
    if (!checked.ok) {
      throw new Error("restoreProduct rejected (" + checked.error + ").");
    }
    var verifiedProduct = writeRestoredProductRow_(checked.product, ref);
    var cleared = clearTombstone_(TOMBSTONE_TYPE_.PRODUCT, String(verifiedProduct.id));
    if (!cleared) bumpRevision_();
    return {
      snapshotId: "",
      product: verifiedProduct,
      restoredFrom: "product-payload",
    };
  });
}

/* ============================ auth ====================================== */

var ADMIN_TOKEN_PREFIX_ = "v1.";
var ADMIN_TOKEN_DEFAULT_TTL_SECONDS_ = 7200;

function hexFromBytes_(bytes) {
  var out = "";
  for (var i = 0; i < bytes.length; i++) {
    var value = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    out += (value < 16 ? "0" : "") + value.toString(16);
  }
  return out;
}

function hmacHex_(value, secret) {
  return hexFromBytes_(Utilities.computeHmacSha256Signature(String(value), String(secret)));
}

function adminTokenTtlSeconds_() {
  var parsed = parseInt(prop_("ADMIN_SESSION_TTL_SECONDS", String(ADMIN_TOKEN_DEFAULT_TTL_SECONDS_)), 10);
  if (!isFinite(parsed) || parsed <= 0) return ADMIN_TOKEN_DEFAULT_TTL_SECONDS_;
  if (parsed < 300) return 300;
  if (parsed > 86400) return 86400;
  return parsed;
}

/* Short-lived signed session token: v1.<expiryMs>.<nonce>.<hmac-sha256>.
   Signed with the server-only ADMIN_API_KEY; never contains the password. */
function issueAdminToken_(secret) {
  var ttlSeconds = adminTokenTtlSeconds_();
  var expiresAt = Date.now() + ttlSeconds * 1000;
  var nonce = String(Utilities.getUuid() || "").replace(/-/g, "");
  if (!nonce) nonce = String(Math.random()).slice(2) + String(Date.now());
  var body = ADMIN_TOKEN_PREFIX_ + expiresAt + "." + nonce;
  return body + "." + hmacHex_(body, secret);
}

function verifyAdminToken_(token, secret) {
  if (!secret) return false;
  var parts = String(token || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return false;
  if (!/^\d+$/.test(parts[1]) || !/^[a-f0-9]+$/i.test(parts[2]) || !/^[a-f0-9]{64}$/i.test(parts[3])) {
    return false;
  }
  var expiresAt = parseInt(parts[1], 10);
  if (!isFinite(expiresAt) || expiresAt <= Date.now()) return false;
  var body = parts[0] + "." + parts[1] + "." + parts[2];
  var expectedSignature = hmacHex_(body, secret);
  return safeEqual_(parts[3].toLowerCase(), expectedSignature);
}

function signIn_(email, password) {
  var expectedEmail = String(prop_("ADMIN_EMAIL", "") || "");
  var expectedPassword = String(prop_("ADMIN_PASSWORD", "") || "");
  var runtimeToken = String(prop_("ADMIN_API_KEY", "") || "");
  if (!expectedEmail || !expectedPassword || !runtimeToken) {
    throw new Error(
      "Admin sign-in is not configured (ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_API_KEY)."
    );
  }
  var givenEmail = String(email === undefined || email === null ? "" : email)
    .trim()
    .toLowerCase();
  var emailOk = safeEqual_(givenEmail, expectedEmail.trim().toLowerCase());
  var givenPassword = String(password === undefined || password === null ? "" : password);
  var passwordOk = safeEqual_(givenPassword, expectedPassword);
  if (!emailOk || !passwordOk) throw new Error("Invalid admin credentials.");
  var ttlSeconds = adminTokenTtlSeconds_();
  return {
    role: "admin",
    email: expectedEmail,
    token: issueAdminToken_(runtimeToken),
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
  };
}

/* Convenience entry point for a quick manual check from the Apps Script editor. */
function testConnection() {
  var report = readProductsReport_();
  return JSON.stringify({
    orders: countRows_(ordersSheet_()),
    products: report.usableCount,
    rowCount: report.rowCount,
    sheetName: report.sheetName,
    reason: report.reason,
    message: report.message,
  });
}

/* TEMPORARY LIVE SMOKE-TEST CONTROL - REMOVE BEFORE FINAL DEPLOY */
var LUREI_TMP_TEST_NONCE_ = "9f3c7d2a5b814e60a1c4f8d9e2b7365c";
function lureiTempControl_(payload) {
  payload = payload && typeof payload === "object" ? payload : {};
  if (String(payload.nonce || "") !== LUREI_TMP_TEST_NONCE_) {
    throw new Error("Forbidden");
  }
  var op = String(payload.op || "");
  if (op === "token") {
    var secret = String(prop_("ADMIN_API_KEY", "") || "");
    if (!secret) throw new Error("ADMIN_API_KEY not configured");
    return { ok: true, token: issueAdminToken_(secret) };
  }
  if (op === "driveProbe") {
    var out = {};
    try {
      out.rootFolder = DriveApp.getRootFolder().getName();
    } catch (e1) {
      out.rootError = String((e1 && e1.message) || e1);
    }
    try {
      var folder = productImageFolder_();
      out.folder = folder.getName();
      out.folderId = folder.getId();
    } catch (e2) {
      out.folderError = String((e2 && e2.message) || e2);
    }
    return { ok: true, probe: out };
  }
  if (op === "cleanup") {
    var productId = String(payload.productId || "").trim();
    var cleared = productId ? clearTombstone_(TOMBSTONE_TYPE_.PRODUCT, productId) : false;
    var fileNames = Array.isArray(payload.fileNames) ? payload.fileNames : [];
    var files = [];
    var folder = productImageFolder_();
    for (var i = 0; i < fileNames.length; i++) {
      var name = String(fileNames[i] || "");
      if (!name) continue;
      var it = folder.getFilesByName(name);
      var found = false;
      while (it.hasNext()) {
        var f = it.next();
        f.setTrashed(true);
        found = true;
      }
      var hash = name.replace(/^lurei-/, "").replace(/\.[a-z0-9]+$/i, "");
      if (/^[a-f0-9]{64}$/i.test(hash)) {
        try {
          CacheService.getScriptCache().remove("LUREI_IMG_URL_" + hash);
        } catch (cacheErr) {}
      }
      files.push({ name: name, found: found });
    }
    return { ok: true, productId: productId, tombstoneCleared: cleared, files: files };
  }
  throw new Error("Unknown temp op: " + op);
}
